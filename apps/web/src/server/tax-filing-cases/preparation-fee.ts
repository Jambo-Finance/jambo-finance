import 'server-only';

import { isAPIError } from 'better-auth/api';
import { and, desc, eq, exists, gt, inArray, isNotNull, isNull, ne, notExists, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { user } from '../../database/authentication';
import { preparationFeeAgreement, preparationFeeEvent, preparationFeeEvidence, preparationFeeGrant, preparationFeeInvoice }
  from '../../database/tax-filing-case-preparation-fee';
import { taxFilingCase, taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import { selectAccountSessionPolicy } from '../authentication/account-session-policy';
import type { CurrentSessionBinding } from '../authentication/current-session';
import { lockResourceSessionAccess, type lockDashboardSessionAccess } from '../authentication/session-access';
import { selectApplicationSessionPolicy } from '../staff-session/policy-selection';
import { databaseNow, lockActiveMembershipForRead, withWorkspaceActor, type WorkspaceContext } from '../staff-workspace/access';
import { readApprovedReturnInTransaction, readCurrentReviewedReturnClientGrantInTransaction,
  reviewedReturnClientGrantPredicate, type ReviewedReturnPolicy } from './reviewed-return';
import { accessDenied, accountId, changed, inputObject, invalidInput, lockTaxFilingCase, revision, uuid, withTaxFilingCase,
  type TaxFilingCaseTransaction } from './transactions';

type Tx = TaxFilingCaseTransaction;
type Agreement = typeof preparationFeeAgreement.$inferSelect;
type Invoice = typeof preparationFeeInvoice.$inferSelect;
type Event = typeof preparationFeeEvent.$inferSelect;
type Evidence = typeof preparationFeeEvidence.$inferSelect;
type Grant = typeof preparationFeeGrant.$inferSelect;
type Approved = Awaited<ReturnType<typeof readApprovedReturnInTransaction>>;
type Viewer = { userId: string; sessionId: string };
type ClientGuard = NonNullable<Awaited<ReturnType<typeof lockDashboardSessionAccess>>['assertCurrent']>;
type Money = Readonly<{ amountCents: number; currency: 'USD' }>;
type FeeApproval = Readonly<{ taxFilingCaseId: string; returnVersionId: string; reviewRevision: number }>;
type FeeStatus = Event['status'] | 'issued';
type ProviderInvoice = Readonly<{ providerAccountId: string; providerInvoiceRef: string }>;
type InvoiceEvidenceScope = ProviderInvoice & Readonly<{ agreementId: string }>;
type VerifiedInvoice = InvoiceEvidenceScope & Money & Readonly<{ issuedAt: Date }>;
type VerifiedEvent = ProviderInvoice & Money & Readonly<{
  providerEvidenceRef: string; status: Event['status']; occurredAt: Date;
}>;
type OfficeEvidenceAuthority = Readonly<{ caseId: string }>;
type SettlementReview = Readonly<{
  /** Confirm the recorded issuer and rule out exceptions and holds from the
   * retained provider records under the Case lock. Never contact a provider. */
  isRoutineSettlement?(transaction: Tx, selection: FeeApproval & CheckoutInvoice & Readonly<{
    termsId: string; payerUserId: string; issuerUserId: string; providerEvidenceRef: string; occurredAt: Date;
  }>): Promise<boolean>;
}>;

/** The two readers examine already verified evidence on this transaction. The
 * caller supplies no status or payment destination. Neither reader contacts a
 * provider while locks are held. Missing evidence closes the operation. */
export type PreparationFeePolicy = SettlementReview & Readonly<{
  reviewedReturn: ReviewedReturnPolicy;
  termsId: string;
  providerAccountId: string;
  officeEvidence?: OfficeEvidenceAuthority;
  readVerifiedInvoice?(transaction: Tx, source: InvoiceEvidenceScope): Promise<VerifiedInvoice | null>;
  readVerifiedEvent?(transaction: Tx, source: ProviderInvoice & { providerEvidenceRef: string }): Promise<VerifiedEvent | null>;
}>;

/** An office composition appoints its own trusted terms and merchant IDs.
 * Those identifiers must be distinct from the rehearsal selections. */
export type PreparationFeeReadPolicy = Pick<PreparationFeePolicy, 'reviewedReturn' | 'termsId' | 'providerAccountId' | 'officeEvidence'>
  & Readonly<{ caseId: string; lane: 'office' | 'rehearsal' }>;
export type StaffPreparationFeePolicy = PreparationFeeReadPolicy & SettlementReview;

type CheckoutInvoice = InvoiceEvidenceScope & Money & Readonly<{ invoiceId: string }>;
type VerifiedCheckout = CheckoutInvoice & Readonly<{ checkoutUrl: string; verifiedAt: Date; expiresAt: Date }>;

/** The terms ID identifies immutable approved text. The checkout reader may
 * read previously verified evidence only, without contacting a provider. */
export type PreparationFeeCheckoutPolicy = PreparationFeeReadPolicy & Readonly<{
  termsText: string;
  checkoutOrigin: string;
  readVerifiedCheckout?(transaction: Tx, source: CheckoutInvoice): Promise<VerifiedCheckout | null>;
  resolveOfficeCheckout?(source: CheckoutInvoice & { checkoutLocator: string }): string | null;
  readOfficeCheckoutDestination?: OfficeCheckoutDestinationReader;
}>;

const viewerKeys = ['taxFilingCaseId', 'expectedViewerUserId', 'expectedViewerSessionId'] as const;
const approvalKeys = [...viewerKeys, 'returnVersionId', 'reviewRevision'] as const;

function viewer(row: Record<string, unknown>) {
  const userId = accountId(row.expectedViewerUserId);
  const sessionId = accountId(row.expectedViewerSessionId);
  if (!sessionId.isWellFormed() || Buffer.byteLength(sessionId) > 256) invalidInput();
  return { taxFilingCaseId: uuid(row.taxFilingCaseId), expectedViewer: { userId, sessionId } };
}

function approval(row: Record<string, unknown>) {
  return { ...viewer(row), returnVersionId: uuid(row.returnVersionId), reviewRevision: revision(row.reviewRevision) };
}

function agreementCommand(value: unknown) {
  const row = inputObject(value, [...approvalKeys, 'requestId', 'termsId', 'amountCents', 'currency', 'accepted']);
  const input = approval(row), requestId = uuid(row.requestId);
  const amountCents = row.amountCents;
  if (row.accepted !== true || row.currency !== 'USD' || typeof amountCents !== 'number'
    || !Number.isSafeInteger(amountCents) || amountCents <= 0) invalidInput();
  return { ...input, requestId, termsId: uuid(row.termsId), amountCents };
}

function providerReference(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(value)) invalidInput();
  return value;
}

function payerWhere(caseId: string, userId?: string) {
  return and(eq(taxFilingCase.id, caseId), eq(taxFilingCase.createdByUserId, taxFilingCaseClientAccess.userId),
    eq(taxFilingCaseClientAccess.taxFilingCaseId, taxFilingCase.id),
    userId === undefined ? undefined : eq(taxFilingCaseClientAccess.userId, userId), isNull(taxFilingCaseClientAccess.revokedAt));
}

async function namedPayer(transaction: Tx, caseId: string, payerUserId?: string) {
  const [access] = await transaction.select({ userId: taxFilingCaseClientAccess.userId, revision: taxFilingCaseClientAccess.revision })
    .from(taxFilingCase).innerJoin(taxFilingCaseClientAccess, payerWhere(caseId, payerUserId));
  if (!access) accessDenied();
  const grantId = await readCurrentReviewedReturnClientGrantInTransaction(transaction, caseId, access.userId);
  if (!grantId) accessDenied();
  const predicate = sql<boolean>`EXISTS (SELECT 1 FROM ${taxFilingCase} JOIN ${taxFilingCaseClientAccess}
    ON ${payerWhere(caseId, access.userId)}
    AND ${taxFilingCaseClientAccess.revision} = ${access.revision})
    AND (${reviewedReturnClientGrantPredicate(caseId, access.userId, grantId)})`;
  return { ...access, predicate };
}

type PayerContext = { transaction: Tx; current: Approved; actor: Viewer; payerAccessRevision: number;
  requireCurrent(predicate: SQL<boolean>): void };

function withPayer<T>(headers: Headers, input: ReturnType<typeof approval>, policy: ReviewedReturnPolicy,
  write: boolean, operation: (context: PayerContext) => Promise<T>) {
  let guard: Awaited<ReturnType<typeof lockResourceSessionAccess>> | undefined;
  return withTaxFilingCase(headers, input.taxFilingCaseId, { write, async recheckResourceAccess(transaction, binding) {
    guard ??= await lockResourceSessionAccess(transaction, binding, selectAccountSessionPolicy);
    await guard.assertCurrent();
  } }, async ({ transaction, actor }) => {
    if (!guard || actor.userId !== input.expectedViewer.userId || actor.sessionId !== input.expectedViewer.sessionId) accessDenied();
    const payer = await namedPayer(transaction, input.taxFilingCaseId, actor.userId);
    const current = await readApprovedReturnInTransaction(transaction, input, policy);
    const predicate = sql<boolean>`(${payer.predicate}) AND (${current.currentSourcePredicate})`;
    await guard.assertCurrent(predicate);
    let completion = predicate;
    const result = await operation({ transaction, actor, current, payerAccessRevision: payer.revision, requireCurrent(extra) {
      completion = sql<boolean>`(${completion}) AND (${extra})`;
    } });
    await guard.assertCurrent(completion);
    return result;
  });
}

function activeFeeGrant(caseId: string, userId: string, membershipRevision: number) {
  return and(eq(preparationFeeGrant.caseId, caseId), eq(preparationFeeGrant.userId, userId),
    eq(preparationFeeGrant.membershipRevision, membershipRevision),
    isNull(preparationFeeGrant.revokedAt), sql`${preparationFeeGrant.grantedAt} <= clock_timestamp()
      AND ${preparationFeeGrant.expiresAt} > clock_timestamp()`);
}

function grantScope(caseId: string, grantId: string, userId: string, membershipRevision: number, scope: Grant['scope']) {
  return and(activeFeeGrant(caseId, userId, membershipRevision), eq(preparationFeeGrant.id, grantId), eq(preparationFeeGrant.scope, scope));
}

function withFeeStaff<T>(headers: Headers, input: ReturnType<typeof viewer> & { grantId: string }, scope: Grant['scope'],
  operation: (context: WorkspaceContext, requireCurrent: (predicate: SQL<boolean>) => void) => Promise<T>) {
  let staffPredicate: SQL<boolean> | undefined, paymentPredicate: SQL<boolean> | undefined;
  return withWorkspaceActor(headers, { expectedViewer: input.expectedViewer, async completionCheck() {
    if (!staffPredicate) accessDenied();
    return paymentPredicate ? sql<boolean>`(${staffPredicate}) AND (${paymentPredicate})` : staffPredicate;
  } }, async context => {
    const tx = context.transaction;
    await lockTaxFilingCase(tx, input.taxFilingCaseId, true);
    await context.assertLive();
    if (!context.membership) accessDenied();
    const where = grantScope(input.taxFilingCaseId, input.grantId, context.binding.userId, context.membership.revision, scope);
    const [grant] = await tx.select({ id: preparationFeeGrant.id }).from(preparationFeeGrant).where(where);
    if (!grant) accessDenied();
    staffPredicate = sql<boolean>`EXISTS (SELECT 1 FROM ${preparationFeeGrant} WHERE ${where})`;
    return operation(context, predicate => { paymentPredicate = predicate; });
  });
}

function assertFee(current: Approved, amountCents: number) {
  if (current.record.version.agreedPreparationFeeCents !== amountCents) changed('PREPARATION_FEE_CHANGED');
}

type AgreedFee = Pick<Agreement, 'termsId' | 'payerUserId' | 'payerAccessRevision' | 'returnVersionId' | 'reviewRevision'
  | 'amountCents' | 'currency'>;

async function currentAgreement(transaction: Tx, caseId: string, agreement: AgreedFee, policy: PreparationFeePolicy) {
  if (agreement.termsId !== uuid(policy.termsId)) changed('PREPARATION_FEE_TERMS_CHANGED');
  const payer = await namedPayer(transaction, caseId, agreement.payerUserId);
  if (payer.revision !== agreement.payerAccessRevision) changed('PREPARATION_FEE_PAYER_CHANGED');
  const current = await readApprovedReturnInTransaction(transaction, { taxFilingCaseId: caseId,
    returnVersionId: agreement.returnVersionId, reviewRevision: agreement.reviewRevision }, policy.reviewedReturn);
  assertFee(current, agreement.amountCents);
  return sql<boolean>`(${payer.predicate}) AND (${current.currentSourcePredicate})`;
}

function actorMatches(userId: string, sessionId: string, actor: Viewer) {
  return userId === actor.userId && sessionId === actor.sessionId;
}

function agreementReceipt(row: Agreement) {
  return { agreementId: row.id, returnVersionId: row.returnVersionId, reviewRevision: row.reviewRevision,
    amountCents: row.amountCents, currency: row.currency, acceptedAt: row.acceptedAt.toISOString() };
}

function invoiceReceipt(row: Invoice, agreement: Agreement, event?: Event) {
  return { invoiceId: row.id, agreementId: agreement.id, amountCents: agreement.amountCents, currency: agreement.currency,
    issuedAt: row.issuedAt.toISOString(), status: event?.status ?? ('issued' as const) };
}

function eventReceipt(row: Event) {
  return { eventId: row.id, invoiceId: row.invoiceId, status: row.status, occurredAt: row.occurredAt.toISOString() };
}

async function latestEvent(transaction: Tx, invoiceId: string) {
  const [event] = await transaction.select().from(preparationFeeEvent).where(eq(preparationFeeEvent.invoiceId, invoiceId))
    .orderBy(desc(preparationFeeEvent.sequence)).limit(1);
  return event;
}

function matchesFeeReadScope(caseId: string, policy: PreparationFeeReadPolicy) {
  return caseId === policy.caseId && (policy.lane === 'office' && Boolean(policy.reviewedReturn.deployment)
    && policy.officeEvidence?.caseId === caseId
    || policy.lane === 'rehearsal' && !policy.reviewedReturn.deployment && !policy.officeEvidence);
}

type OfficeEvidenceBinding = ProviderInvoice & Readonly<{
  kind: Evidence['kind']; agreementId: string; invoiceId: string | null; providerEvidenceRef?: string;
}>;

function officeEvidenceScope(binding: OfficeEvidenceBinding) {
  return and(eq(preparationFeeEvidence.kind, binding.kind), eq(preparationFeeEvidence.agreementId, binding.agreementId),
    binding.invoiceId ? eq(preparationFeeEvidence.invoiceId, binding.invoiceId) : isNull(preparationFeeEvidence.invoiceId),
    eq(preparationFeeEvidence.providerAccountId, binding.providerAccountId),
    eq(preparationFeeEvidence.providerInvoiceRef, binding.providerInvoiceRef),
    binding.providerEvidenceRef === undefined ? undefined : eq(preparationFeeEvidence.providerEvidenceRef, binding.providerEvidenceRef));
}

function currentOfficeEvidenceQuery(transaction: Tx, scope: SQL | undefined) {
  const successor = alias(preparationFeeEvidence, 'fee_evidence_successor');
  return transaction.select({
    id: preparationFeeEvidence.id, action: preparationFeeEvidence.action, kind: preparationFeeEvidence.kind,
    invoiceId: preparationFeeEvidence.invoiceId, providerAccountId: preparationFeeEvidence.providerAccountId,
    providerInvoiceRef: preparationFeeEvidence.providerInvoiceRef,
    providerEvidenceRef: preparationFeeEvidence.providerEvidenceRef, amountCents: preparationFeeEvidence.amountCents,
    currency: preparationFeeEvidence.currency, status: preparationFeeEvidence.status,
    occurredAt: preparationFeeEvidence.occurredAt, verifiedAt: preparationFeeEvidence.verifiedAt,
    checkoutOrigin: preparationFeeEvidence.checkoutOrigin, checkoutLocator: preparationFeeEvidence.checkoutLocator,
    checkoutExpiresAt: preparationFeeEvidence.checkoutExpiresAt,
  }).from(preparationFeeEvidence).where(and(scope,
    notExists(transaction.select({ id: successor.id }).from(successor).where(eq(successor.previousId, preparationFeeEvidence.id)))));
}

async function currentOfficeEvidence(transaction: Tx, binding: OfficeEvidenceBinding) {
  const rows = await currentOfficeEvidenceQuery(transaction, officeEvidenceScope(binding)).limit(2);
  return rows.length === 1 ? rows[0] : null;
}

type OfficeInvoiceRecord = CheckoutInvoice & Readonly<{ issuedAt: Date }>;
type OfficeResultRecord = Money & Pick<Event, 'providerEvidenceRef' | 'status' | 'occurredAt'>;

function isCurrentOfficeProof(proof: Awaited<ReturnType<typeof currentOfficeEvidence>>, expected: Money) {
  return proof?.action === 'verify' && proof.verifiedAt !== null
    && proof.amountCents === expected.amountCents && proof.currency === expected.currency;
}

async function hasCurrentOfficeFeeEvidence(transaction: Tx, invoice: OfficeInvoiceRecord, event?: OfficeResultRecord | null) {
  const invoiceProof = await currentOfficeEvidence(transaction, { ...invoice, invoiceId: null,
    kind: 'invoice', providerEvidenceRef: invoice.providerInvoiceRef });
  if (!isCurrentOfficeProof(invoiceProof, invoice) || invoiceProof?.occurredAt.getTime() !== invoice.issuedAt.getTime()) return false;
  if (!event) return true;
  const eventProof = await currentOfficeEvidence(transaction, { ...invoice, kind: 'event', providerEvidenceRef: event.providerEvidenceRef });
  return isCurrentOfficeProof(eventProof, event) && eventProof?.status === event.status
    && eventProof.occurredAt.getTime() === event.occurredAt.getTime();
}

type IssuedInvoice = Pick<Invoice, 'id' | 'agreementId' | 'providerAccountId' | 'providerInvoiceRef' | 'issuedAt' | 'issuedByUserId'>;

async function clearedSettlement(transaction: Tx, policy: SettlementReview, taxFilingCaseId: string,
  agreement: AgreedFee, invoice: IssuedInvoice, event: Pick<Evidence, 'providerEvidenceRef' | 'occurredAt'>) {
  return typeof policy.isRoutineSettlement === 'function' && await policy.isRoutineSettlement(transaction, {
    taxFilingCaseId, returnVersionId: agreement.returnVersionId, reviewRevision: agreement.reviewRevision,
    termsId: agreement.termsId, payerUserId: agreement.payerUserId, issuerUserId: invoice.issuedByUserId,
    agreementId: invoice.agreementId, invoiceId: invoice.id, providerAccountId: invoice.providerAccountId,
    providerInvoiceRef: invoice.providerInvoiceRef, amountCents: agreement.amountCents, currency: agreement.currency,
    providerEvidenceRef: event.providerEvidenceRef, occurredAt: new Date(event.occurredAt),
  }) === true;
}

// Only a first, unambiguous settlement can be recorded by its invoice issuer.
// Replacements, competing reports and withdrawals need a different reviewer.
async function issuerSettlement(transaction: Tx, policy: PreparationFeePolicy, taxFilingCaseId: string,
  agreement: AgreedFee, invoice: IssuedInvoice & Partial<Pick<Invoice, 'grantId'>>,
  membershipRevision: number, evidenceId: string, event: Pick<Evidence, 'providerEvidenceRef' | 'status' | 'occurredAt'>) {
  if (event.status !== 'settled' || !policy.isRoutineSettlement || !policy.reviewedReturn.deployment) accessDenied();
  const { id: invoiceId, agreementId, providerAccountId, providerInvoiceRef, issuedByUserId } = invoice;
  const source = { agreementId, invoiceId, providerAccountId, providerInvoiceRef,
    amountCents: agreement.amountCents, currency: agreement.currency };
  // The registrar sees the issuer and the single active issue permission.
  // When saving the ledger entry Web also matches the original permission ID.
  const [issue] = await transaction.select({ id: preparationFeeGrant.id }).from(preparationFeeGrant)
    .where(and(activeFeeGrant(taxFilingCaseId, issuedByUserId, membershipRevision), eq(preparationFeeGrant.scope, 'issue'),
      invoice.grantId ? eq(preparationFeeGrant.id, invoice.grantId) : undefined));
  if (!issue || !await hasCurrentOfficeFeeEvidence(transaction, { ...source, issuedAt: invoice.issuedAt })) accessDenied();
  const [conflict] = await transaction.select({ id: preparationFeeEvidence.id }).from(preparationFeeEvidence)
    .where(and(eq(preparationFeeEvidence.agreementId, agreementId), or(
      and(eq(preparationFeeEvidence.kind, 'invoice'), ne(preparationFeeEvidence.providerInvoiceRef, providerInvoiceRef)),
      and(eq(preparationFeeEvidence.kind, 'event'), ne(preparationFeeEvidence.id, evidenceId))))).limit(1);
  if (conflict) accessDenied();
  const current = await currentAgreement(transaction, taxFilingCaseId, agreement, policy);
  if (!await clearedSettlement(transaction, policy, taxFilingCaseId, agreement, invoice, event)) accessDenied();
  return sql<boolean>`(${current}) AND EXISTS (SELECT 1 FROM ${preparationFeeGrant}
    WHERE ${grantScope(taxFilingCaseId, issue.id, issuedByUserId, membershipRevision, 'issue')})`;
}

/** The caller holds the Case lock. No provider references enter this view. */
async function readFeeInvoiceView(tx: Tx, approval: FeeApproval, payer: Awaited<ReturnType<typeof namedPayer>>,
  policy: PreparationFeeReadPolicy): Promise<(Money & { status: FeeStatus; issuedAt: string }) | null> {
  const latest = tx.select({ status: preparationFeeEvent.status, amountCents: preparationFeeEvent.amountCents,
    currency: preparationFeeEvent.currency, providerEvidenceRef: preparationFeeEvent.providerEvidenceRef,
    occurredAt: preparationFeeEvent.occurredAt }).from(preparationFeeEvent)
    .where(and(eq(preparationFeeEvent.invoiceId, preparationFeeInvoice.id),
      eq(preparationFeeEvent.providerAccountId, preparationFeeInvoice.providerAccountId)))
    .orderBy(desc(preparationFeeEvent.sequence)).limit(1).as('latest_preparation_fee_event');
  const [invoice] = await tx.select({ amountCents: preparationFeeAgreement.amountCents, currency: preparationFeeAgreement.currency,
    agreementId: preparationFeeAgreement.id, invoiceId: preparationFeeInvoice.id, providerAccountId: preparationFeeInvoice.providerAccountId,
    providerInvoiceRef: preparationFeeInvoice.providerInvoiceRef, issuedAt: preparationFeeInvoice.issuedAt,
    event: { status: latest.status, amountCents: latest.amountCents, currency: latest.currency,
      providerEvidenceRef: latest.providerEvidenceRef, occurredAt: latest.occurredAt } })
    .from(preparationFeeInvoice).innerJoin(preparationFeeAgreement, eq(preparationFeeAgreement.id, preparationFeeInvoice.agreementId))
    .leftJoinLateral(latest, sql`true`).where(and(eq(preparationFeeAgreement.caseId, approval.taxFilingCaseId),
      eq(preparationFeeAgreement.returnVersionId, approval.returnVersionId), eq(preparationFeeAgreement.reviewRevision, approval.reviewRevision),
      eq(preparationFeeAgreement.payerUserId, payer.userId), eq(preparationFeeAgreement.payerAccessRevision, payer.revision),
      eq(preparationFeeAgreement.termsId, uuid(policy.termsId)), eq(preparationFeeInvoice.providerAccountId, uuid(policy.providerAccountId))))
    .orderBy(desc(preparationFeeInvoice.recordedAt), desc(preparationFeeInvoice.id)).limit(1);
  if (!invoice) return null;
  if (invoice.event && (invoice.event.amountCents !== invoice.amountCents || invoice.event.currency !== invoice.currency)) {
    changed('PREPARATION_FEE_EVENT_UNVERIFIED');
  }
  if (policy.lane === 'office' && !await hasCurrentOfficeFeeEvidence(tx, invoice, invoice.event)) return null;
  return { amountCents: invoice.amountCents, currency: invoice.currency, status: invoice.event?.status ?? 'issued',
    issuedAt: invoice.issuedAt.toISOString() };
}

type FeeGrant = Pick<Grant, 'id' | 'scope'>;
type ApprovedStaffFee = {
  transaction: Tx; payer: Awaited<ReturnType<typeof namedPayer>>; approved: Approved; founder: boolean;
  grants: FeeGrant[]; requireGrant(grant: FeeGrant): void;
};

function withApprovedStaffFee<T>(headers: Headers, input: ReturnType<typeof approval>, policy: PreparationFeeReadPolicy,
  write: boolean, work: (current: ApprovedStaffFee) => Promise<T>) {
  const { taxFilingCaseId, expectedViewer } = input;
  if (!matchesFeeReadScope(taxFilingCaseId, policy)) accessDenied();
  let completion: SQL<boolean> | undefined;
  return withWorkspaceActor(headers, { expectedViewer, async completionCheck() {
    if (!completion) accessDenied();
    return completion;
  } }, async ({ transaction, binding, membership, assertLive }) => {
    await lockTaxFilingCase(transaction, taxFilingCaseId, write);
    await assertLive();
    if (!membership) accessDenied();
    const scope = and(activeFeeGrant(taxFilingCaseId, binding.userId, membership.revision),
      inArray(preparationFeeGrant.scope, ['issue', 'reconcile']));
    const grants = await transaction.select({ id: preparationFeeGrant.id, scope: preparationFeeGrant.scope })
      .from(preparationFeeGrant).where(scope);
    if (!grants.length) accessDenied();
    const payer = await namedPayer(transaction, taxFilingCaseId);
    const approved = await readApprovedReturnInTransaction(transaction, input, policy.reviewedReturn);
    completion = sql<boolean>`EXISTS (SELECT 1 FROM ${preparationFeeGrant} WHERE ${scope})
      AND (${payer.predicate}) AND (${approved.currentSourcePredicate})`;
    return work({ transaction, payer, approved, founder: membership.role === 'admin', grants, requireGrant(grant) {
      const exact = grantScope(taxFilingCaseId, grant.id, binding.userId, membership.revision, grant.scope);
      completion = sql<boolean>`(${completion}) AND EXISTS (SELECT 1 FROM ${preparationFeeGrant} WHERE ${exact})`;
    } });
  });
}

function staffFeeBinding(input: ReturnType<typeof approval>, policy: PreparationFeeReadPolicy) {
  const { taxFilingCaseId, returnVersionId, reviewRevision, expectedViewer } = input;
  return { viewer: expectedViewer, taxFilingCaseId, returnVersionId, reviewRevision, lane: policy.lane };
}

export function readStaffPreparationFee(headers: Headers, value: unknown, policy: PreparationFeeReadPolicy) {
  const input = approval(inputObject(value, approvalKeys));
  return withApprovedStaffFee(headers, input, policy, false, async ({ transaction, payer, approved }) => {
    const invoice = await readFeeInvoiceView(transaction, input, payer, policy);
    if (invoice) assertFee(approved, invoice.amountCents);
    return { ...staffFeeBinding(input, policy), invoice };
  });
}

/** Use the Dashboard transaction and its already acquired native session guard. */
export async function readDashboardPreparationFeeInTransaction(tx: Tx, binding: CurrentSessionBinding, assertCurrent: ClientGuard,
  expected: FeeApproval, policy?: PreparationFeeReadPolicy): Promise<(Money & { status: FeeStatus }) | undefined> {
  if (!policy || policy.lane !== 'office' || !matchesFeeReadScope(expected.taxFilingCaseId, policy)) return;
  const selection = { taxFilingCaseId: uuid(expected.taxFilingCaseId), returnVersionId: uuid(expected.returnVersionId),
    reviewRevision: revision(expected.reviewRevision) };
  try {
    await lockTaxFilingCase(tx, selection.taxFilingCaseId, false);
    const payer = await namedPayer(tx, selection.taxFilingCaseId, binding.userId);
    await assertCurrent(payer.predicate);
    const invoice = await readFeeInvoiceView(tx, selection, payer, policy);
    if (!invoice) return;
    const approved = await readApprovedReturnInTransaction(tx, selection, policy.reviewedReturn);
    assertFee(approved, invoice.amountCents);
    await assertCurrent(sql<boolean>`(${payer.predicate}) AND (${approved.currentSourcePredicate})`);
    return { amountCents: invoice.amountCents, currency: invoice.currency, status: invoice.status };
  } catch (error) {
    if (!isAPIError(error) || ![403, 409].includes(error.statusCode)) throw error;
  }
}

async function hasOutstandingFee(transaction: Tx, caseId: string, agreementId: string, office: boolean, exceptInvoiceId?: string) {
  const closed = alias(preparationFeeEvent, 'closed_fee_event');
  const later = alias(preparationFeeEvent, 'later_fee_event');
  // Retry an unpaid invoice only after verified closure. An agreement used for
  // a settled and later refunded or returned payment cannot issue again.
  const permitsNewInvoice = or(inArray(closed.status, ['failed', 'cancelled']),
    and(ne(preparationFeeInvoice.agreementId, agreementId), inArray(closed.status, ['refunded', 'returned'])));
  // A withdrawn office report leaves its ledger entry intact and the invoice unresolved for further collection.
  const verifiedClosure = office ? exists(currentOfficeEvidenceQuery(transaction, and(
    eq(preparationFeeEvidence.kind, 'event'), eq(preparationFeeEvidence.action, 'verify'), isNotNull(preparationFeeEvidence.verifiedAt),
    eq(preparationFeeEvidence.agreementId, preparationFeeInvoice.agreementId), eq(preparationFeeEvidence.invoiceId, closed.invoiceId),
    eq(preparationFeeEvidence.providerAccountId, preparationFeeInvoice.providerAccountId),
    eq(preparationFeeEvidence.providerInvoiceRef, preparationFeeInvoice.providerInvoiceRef),
    eq(preparationFeeEvidence.providerEvidenceRef, closed.providerEvidenceRef), eq(preparationFeeEvidence.status, closed.status),
    eq(preparationFeeEvidence.amountCents, closed.amountCents), eq(preparationFeeEvidence.currency, closed.currency),
    eq(preparationFeeEvidence.occurredAt, closed.occurredAt),
  ))) : undefined;
  const terminal = transaction.select({ id: closed.id }).from(closed).where(and(eq(closed.invoiceId, preparationFeeInvoice.id),
    permitsNewInvoice, verifiedClosure, notExists(transaction.select({ id: later.id }).from(later)
      .where(and(eq(later.invoiceId, closed.invoiceId), gt(later.sequence, closed.sequence))))));
  const [outstanding] = await transaction.select({ id: preparationFeeInvoice.id }).from(preparationFeeInvoice)
    .innerJoin(preparationFeeAgreement, eq(preparationFeeAgreement.id, preparationFeeInvoice.agreementId))
    .where(and(eq(preparationFeeAgreement.caseId, caseId), notExists(terminal),
      exceptInvoiceId ? ne(preparationFeeInvoice.id, exceptInvoiceId) : undefined)).limit(1);
  return Boolean(outstanding);
}

function acceptsTransition(previous: Event['status'] | undefined, next: Event['status']): boolean {
  if (previous === next) return false;
  if (!previous || previous === 'pending') return ['pending', 'settled', 'failed', 'cancelled'].includes(next);
  if (previous === 'settled') return next === 'refunded' || next === 'returned';
  // A trusted late settlement is retained on the original invoice, including
  // after it was reported closed. It cannot update a replacement invoice.
  return (previous === 'failed' || previous === 'cancelled') && next === 'settled';
}

function validTime(value: Date, earliest: Date, now: Date) {
  return value instanceof Date && Number.isFinite(value.getTime()) && value >= earliest && value <= now;
}

function admitCheckoutPolicy(caseId: string, policy?: PreparationFeeCheckoutPolicy): PreparationFeeCheckoutPolicy {
  if (!policy || !matchesFeeReadScope(caseId, policy)
    || (policy.lane === 'office'
      ? typeof policy.readOfficeCheckoutDestination !== 'function' && typeof policy.resolveOfficeCheckout !== 'function'
      : typeof policy.readVerifiedCheckout !== 'function')
    || typeof policy.termsText !== 'string' || !policy.termsText.trim() || !policy.termsText.isWellFormed()) accessDenied();
  const origin = URL.parse(policy.checkoutOrigin);
  if (!origin || origin.protocol !== 'https:' || origin.origin !== policy.checkoutOrigin) accessDenied();
  return policy;
}

/** Read the current agreement even before invoice issuance. The invoice and
 * last event remain private and are narrowed again for each payer response. */
async function readCheckoutRecord(transaction: Tx, input: FeeApproval, payer: PayerContext, policy: PreparationFeeCheckoutPolicy) {
  const invoice = transaction.select({ invoiceId: preparationFeeInvoice.id, providerAccountId: preparationFeeInvoice.providerAccountId,
    providerInvoiceRef: preparationFeeInvoice.providerInvoiceRef, issuedAt: preparationFeeInvoice.issuedAt })
    .from(preparationFeeInvoice).where(and(eq(preparationFeeInvoice.agreementId, preparationFeeAgreement.id),
      eq(preparationFeeInvoice.providerAccountId, uuid(policy.providerAccountId))))
    .orderBy(desc(preparationFeeInvoice.recordedAt), desc(preparationFeeInvoice.id)).limit(1).as('checkout_fee_invoice');
  const event = transaction.select({ status: preparationFeeEvent.status, amountCents: preparationFeeEvent.amountCents,
    currency: preparationFeeEvent.currency, occurredAt: preparationFeeEvent.occurredAt,
    providerEvidenceRef: preparationFeeEvent.providerEvidenceRef }).from(preparationFeeEvent)
    .where(and(eq(preparationFeeEvent.invoiceId, invoice.invoiceId), eq(preparationFeeEvent.providerAccountId, invoice.providerAccountId)))
    .orderBy(desc(preparationFeeEvent.sequence)).limit(1).as('checkout_fee_event');
  const [record] = await transaction.select({ agreementId: preparationFeeAgreement.id, amountCents: preparationFeeAgreement.amountCents,
    currency: preparationFeeAgreement.currency, acceptedAt: preparationFeeAgreement.acceptedAt,
    invoice: { invoiceId: invoice.invoiceId, providerAccountId: invoice.providerAccountId, providerInvoiceRef: invoice.providerInvoiceRef,
      issuedAt: invoice.issuedAt },
    event: { status: event.status, amountCents: event.amountCents, currency: event.currency, occurredAt: event.occurredAt,
      providerEvidenceRef: event.providerEvidenceRef } })
    .from(preparationFeeAgreement).leftJoinLateral(invoice, sql`true`).leftJoinLateral(event, sql`true`)
    .where(and(eq(preparationFeeAgreement.caseId, input.taxFilingCaseId), eq(preparationFeeAgreement.returnVersionId, input.returnVersionId),
      eq(preparationFeeAgreement.reviewRevision, input.reviewRevision), eq(preparationFeeAgreement.payerUserId, payer.actor.userId),
      eq(preparationFeeAgreement.payerAccessRevision, payer.payerAccessRevision), eq(preparationFeeAgreement.termsId, uuid(policy.termsId))))
    .limit(1);
  if (!record) return;
  assertFee(payer.current, record.amountCents);
  if (record.event && (record.event.amountCents !== record.amountCents || record.event.currency !== record.currency)) {
    changed('PREPARATION_FEE_EVENT_UNVERIFIED');
  }
  if (policy.lane === 'office' && record.invoice && !await hasCurrentOfficeFeeEvidence(transaction,
    { ...record.invoice, agreementId: record.agreementId, amountCents: record.amountCents, currency: record.currency }, record.event)) return null;
  return record;
}

async function readOfficeCheckout(transaction: Tx, source: CheckoutInvoice, policy: PreparationFeeCheckoutPolicy): Promise<VerifiedCheckout | null> {
  const proof = await currentOfficeEvidence(transaction, { ...source, kind: 'checkout' });
  if (!proof || !isCurrentOfficeProof(proof, source) || !proof.verifiedAt || !proof.checkoutLocator
    || proof.checkoutOrigin !== policy.checkoutOrigin || !proof.checkoutExpiresAt) return null;
  const checkoutUrl = policy.resolveOfficeCheckout?.({ ...source, checkoutLocator: proof.checkoutLocator });
  return checkoutUrl ? { ...source, checkoutUrl, verifiedAt: proof.verifiedAt, expiresAt: proof.checkoutExpiresAt } : null;
}

type OfficeCheckoutDestinationSelection = CheckoutInvoice & Readonly<{ checkoutEvidenceId: string; checkoutLocator: string }>;

export type OfficeCheckoutDestinationReader = (transaction: Tx, selection: OfficeCheckoutDestinationSelection) =>
  Promise<(OfficeCheckoutDestinationSelection & Readonly<{ checkoutUrl: string }>) | null>;

function checkoutHref(value: unknown, origin: string): string | null {
  if (typeof value !== 'string' || value.trim() !== value || /\p{Cc}/u.test(value) || !value.startsWith(`${origin}/`)) return null;
  const url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.origin !== origin || url.username || url.password || url.href.includes('#')) return null;
  return url.href;
}

/** For an invoice already admitted under the Case lock. The trusted reader
 * returns one retained destination for this evidence row, or null. It must
 * never contact the payment provider or construct a URL from the locator. */
export async function resolveOfficeCheckoutFromEvidence(transaction: Tx, source: OfficeInvoiceRecord, policy: Readonly<{
  providerAccountId: string; checkoutOrigin: string; readDestination: OfficeCheckoutDestinationReader;
}>): Promise<{ href: string; expiresAt: Date } | null> {
  if (source.providerAccountId !== policy.providerAccountId) return null;
  const proof = await currentOfficeEvidence(transaction, { ...source, kind: 'checkout' });
  if (!proof || !isCurrentOfficeProof(proof, source) || !proof.verifiedAt || !proof.checkoutLocator
    || proof.checkoutOrigin !== policy.checkoutOrigin || !proof.checkoutExpiresAt) return null;

  const selection = { agreementId: source.agreementId, invoiceId: source.invoiceId, providerAccountId: source.providerAccountId,
    providerInvoiceRef: source.providerInvoiceRef, amountCents: source.amountCents, currency: source.currency,
    checkoutEvidenceId: proof.id, checkoutLocator: proof.checkoutLocator };
  const destination = await policy.readDestination(transaction, selection);
  if (!destination || destination.agreementId !== selection.agreementId || destination.invoiceId !== selection.invoiceId
    || destination.providerAccountId !== selection.providerAccountId || destination.providerInvoiceRef !== selection.providerInvoiceRef
    || destination.amountCents !== selection.amountCents || destination.currency !== selection.currency
    || destination.checkoutEvidenceId !== selection.checkoutEvidenceId || destination.checkoutLocator !== selection.checkoutLocator) return null;
  const href = checkoutHref(destination.checkoutUrl, policy.checkoutOrigin);
  if (!href || href !== destination.checkoutUrl) return null;
  const now = await databaseNow(transaction);
  if (!validTime(proof.verifiedAt, source.issuedAt, now) || !Number.isFinite(proof.checkoutExpiresAt.getTime())
    || proof.checkoutExpiresAt <= now) return null;
  return { href, expiresAt: proof.checkoutExpiresAt };
}

async function verifiedCheckoutUrl(transaction: Tx, caseId: string, record: Awaited<ReturnType<typeof readCheckoutRecord>>,
  policy: PreparationFeeCheckoutPolicy): Promise<{ href: string; expiresAt: Date } | null> {
  if (!record?.invoice || record.event
    || await hasOutstandingFee(transaction, caseId, record.agreementId, policy.lane === 'office', record.invoice.invoiceId)) return null;
  const { invoice, agreementId, amountCents, currency } = record;
  const { invoiceId, providerAccountId, providerInvoiceRef, issuedAt } = invoice;
  const source = { invoiceId, agreementId, providerAccountId, providerInvoiceRef, amountCents, currency };
  if (policy.lane === 'office' && policy.readOfficeCheckoutDestination) {
    return resolveOfficeCheckoutFromEvidence(transaction, { ...source, issuedAt }, {
      providerAccountId: policy.providerAccountId, checkoutOrigin: policy.checkoutOrigin, readDestination: policy.readOfficeCheckoutDestination,
    });
  }
  const evidence = policy.lane === 'office' ? await readOfficeCheckout(transaction, source, policy)
    : await policy.readVerifiedCheckout?.(transaction, source);
  if (!evidence || evidence.invoiceId !== invoiceId || evidence.agreementId !== agreementId
    || evidence.providerAccountId !== providerAccountId || evidence.providerInvoiceRef !== providerInvoiceRef
    || evidence.amountCents !== amountCents || evidence.currency !== currency) return null;
  const href = checkoutHref(evidence.checkoutUrl, policy.checkoutOrigin);
  if (!href) return null;
  const now = await databaseNow(transaction);
  if (!validTime(evidence.verifiedAt, issuedAt, now) || !(evidence.expiresAt instanceof Date)
    || !Number.isFinite(evidence.expiresAt.getTime()) || evidence.expiresAt <= now) return null;
  return { href, expiresAt: evidence.expiresAt };
}

export function readOwnPreparationFeeCheckout(headers: Headers, value: unknown, suppliedPolicy?: PreparationFeeCheckoutPolicy) {
  const input = approval(inputObject(value, approvalKeys));
  const policy = admitCheckoutPolicy(input.taxFilingCaseId, suppliedPolicy);
  return withPayer(headers, input, policy.reviewedReturn, false, async payer => {
    const amountCents = payer.current.record.version.agreedPreparationFeeCents;
    if (amountCents === null || amountCents <= 0) return null;
    const record = await readCheckoutRecord(payer.transaction, input, payer, policy);
    if (record === null) return null;
    const event = record?.event;
    const receipt = event && (event.status === 'settled' || event.status === 'refunded' || event.status === 'returned')
      ? { status: event.status, amountCents: event.amountCents, currency: event.currency, occurredAt: event.occurredAt.toISOString() } : null;
    const checkout = record?.invoice ? await verifiedCheckoutUrl(payer.transaction, input.taxFilingCaseId, record, policy) : null;
    if (policy.lane === 'office' && checkout) payer.requireCurrent(sql<boolean>`clock_timestamp() < ${checkout.expiresAt.toISOString()}::timestamptz`);
    return { amountCents, currency: 'USD' as const, terms: { id: uuid(policy.termsId), text: policy.termsText },
      agreement: record ? { acceptedAt: record.acceptedAt.toISOString() } : null,
      invoice: record?.invoice ? { invoiceId: record.invoice.invoiceId, status: event?.status ?? ('issued' as const), receipt,
        canOpenCheckout: Boolean(checkout) } : null };
  });
}

export function openOwnPreparationFeeCheckout(headers: Headers, value: unknown, suppliedPolicy?: PreparationFeeCheckoutPolicy) {
  const row = inputObject(value, [...approvalKeys, 'invoiceId']);
  const input = approval(row), invoiceId = uuid(row.invoiceId);
  const policy = admitCheckoutPolicy(input.taxFilingCaseId, suppliedPolicy);
  return withPayer(headers, input, policy.reviewedReturn, false, async payer => {
    const record = await readCheckoutRecord(payer.transaction, input, payer, policy);
    if (record?.invoice?.invoiceId !== invoiceId) changed('PREPARATION_FEE_INVOICE_CHANGED');
    const checkout = await verifiedCheckoutUrl(payer.transaction, input.taxFilingCaseId, record, policy);
    if (!checkout) changed('PREPARATION_FEE_CHECKOUT_UNAVAILABLE');
    if (policy.lane === 'office') payer.requireCurrent(sql<boolean>`clock_timestamp() < ${checkout.expiresAt.toISOString()}::timestamptz`);
    return { checkoutUrl: checkout.href };
  });
}

function acceptAgreement(headers: Headers, input: ReturnType<typeof agreementCommand>,
  policy: Pick<PreparationFeePolicy, 'termsId' | 'reviewedReturn'>) {
  const { taxFilingCaseId: caseId, returnVersionId, reviewRevision, amountCents, requestId, termsId } = input;
  if (termsId !== uuid(policy.termsId)) changed('PREPARATION_FEE_TERMS_CHANGED');
  return withPayer(headers, input, policy.reviewedReturn, true, async ({ transaction, actor, current, payerAccessRevision }) => {
    assertFee(current, amountCents);
    const [prior] = await transaction.select().from(preparationFeeAgreement).where(eq(preparationFeeAgreement.id, requestId));
    if (prior) {
      if (prior.caseId !== caseId || prior.returnVersionId !== returnVersionId || prior.reviewRevision !== reviewRevision
        || prior.payerAccessRevision !== payerAccessRevision || prior.termsId !== termsId || prior.amountCents !== amountCents
        || !actorMatches(prior.payerUserId, prior.payerSessionId, actor)) changed('REQUEST_KEY_REUSED');
      return agreementReceipt(prior);
    }
    const [saved] = await transaction.insert(preparationFeeAgreement).values({ id: requestId, caseId, returnVersionId, reviewRevision,
      payerUserId: actor.userId, payerAccessRevision, payerSessionId: actor.sessionId, amountCents, currency: 'USD', termsId,
      acceptedAt: await databaseNow(transaction) }).onConflictDoNothing().returning();
    if (!saved) changed('PREPARATION_FEE_AGREEMENT_CONFLICT');
    return agreementReceipt(saved);
  });
}

export function acceptOwnPreparationFeeCheckout(headers: Headers, value: unknown, suppliedPolicy?: PreparationFeeCheckoutPolicy) {
  const input = agreementCommand(value);
  return acceptAgreement(headers, input, admitCheckoutPolicy(input.taxFilingCaseId, suppliedPolicy));
}

// Call only after checking the grant, proof and prior history under the Case write lock.
async function appendInvoice(transaction: Tx, actor: Viewer, grantId: string, requestId: string,
  source: InvoiceEvidenceScope, issuedAt: Date, recordedAt: Date) {
  const [saved] = await transaction.insert(preparationFeeInvoice).values({ id: requestId, agreementId: source.agreementId,
    providerAccountId: source.providerAccountId, providerInvoiceRef: source.providerInvoiceRef,
    issuedByUserId: actor.userId, issuedBySessionId: actor.sessionId, grantId, issuedAt, recordedAt,
  }).onConflictDoNothing().returning();
  if (!saved) changed('PREPARATION_FEE_INVOICE_CONFLICT');
  return saved;
}

async function appendFeeEvent(transaction: Tx, actor: Viewer, grantId: string, requestId: string,
  invoice: Invoice, evidence: OfficeResultRecord, sequence: number, recordedAt: Date) {
  const [saved] = await transaction.insert(preparationFeeEvent).values({ id: requestId, invoiceId: invoice.id,
    providerAccountId: invoice.providerAccountId, providerEvidenceRef: evidence.providerEvidenceRef, sequence,
    status: evidence.status, amountCents: evidence.amountCents, currency: evidence.currency, occurredAt: evidence.occurredAt,
    recordedAt, actorUserId: actor.userId, actorSessionId: actor.sessionId, grantId,
  }).onConflictDoNothing().returning();
  if (!saved) changed('PREPARATION_FEE_EVENT_CONFLICT');
  return saved;
}

type StaffFeeAction = 'record-invoice' | 'record-settlement';
type StaffFeeCommand = { action: StaffFeeAction; evidenceId: string; expectedGrantId: string; requestId: string };
type StaffFeeOffer = Omit<StaffFeeCommand, 'requestId'> & Money;

// A provider reference uniquely identifies one verified proof per merchant
// and kind. The browser only sees that proof's internal ID. Resolve the offer
// again on write, including on retries, while the same Case is locked.
async function routineStaffFee(current: ApprovedStaffFee, input: ReturnType<typeof approval>,
  policy: StaffPreparationFeePolicy, command?: StaffFeeCommand): Promise<StaffFeeOffer | null> {
  const { transaction: tx, payer, approved, grants, founder, requireGrant } = current;
  const { taxFilingCaseId, returnVersionId, reviewRevision, expectedViewer } = input;
  const issue = grants.find(grant => grant.scope === 'issue');
  const reconcile = grants.find(grant => grant.scope === 'reconcile');
  if (payer.userId === expectedViewer.userId || command && command.expectedGrantId !==
    (command.action === 'record-invoice' ? issue : reconcile)?.id) accessDenied();
  const [agreement] = await tx.select().from(preparationFeeAgreement).where(and(
    eq(preparationFeeAgreement.caseId, taxFilingCaseId), eq(preparationFeeAgreement.returnVersionId, returnVersionId),
    eq(preparationFeeAgreement.reviewRevision, reviewRevision), eq(preparationFeeAgreement.payerUserId, payer.userId),
    eq(preparationFeeAgreement.payerAccessRevision, payer.revision), eq(preparationFeeAgreement.termsId, uuid(policy.termsId))));
  if (!agreement) return null;
  assertFee(approved, agreement.amountCents);

  const proofs = await currentOfficeEvidenceQuery(tx, and(eq(preparationFeeEvidence.agreementId, agreement.id),
    inArray(preparationFeeEvidence.kind, ['invoice', 'event']))).limit(3);
  const issued = proofs.find(row => row.kind === 'invoice');
  const payment = proofs.find(row => row.kind === 'event');
  if (!issued || proofs.length !== (payment ? 2 : 1) || issued.providerAccountId !== uuid(policy.providerAccountId)
    || issued.providerEvidenceRef !== issued.providerInvoiceRef || !isCurrentOfficeProof(issued, agreement)) return null;
  const now = await databaseNow(tx);
  if (!validTime(issued.occurredAt, agreement.acceptedAt, now) || !issued.verifiedAt
    || !validTime(issued.verifiedAt, issued.occurredAt, now)) return null;
  const [invoice, competing] = await tx.select().from(preparationFeeInvoice)
    .where(eq(preparationFeeInvoice.agreementId, agreement.id)).limit(2);
  if (competing || invoice && (invoice.providerAccountId !== issued.providerAccountId
    || invoice.providerInvoiceRef !== issued.providerInvoiceRef || invoice.issuedAt.getTime() !== issued.occurredAt.getTime())
    || await hasOutstandingFee(tx, taxFilingCaseId, agreement.id, true, invoice?.id)) return null;

  const previous = invoice && await latestEvent(tx, invoice.id);
  const replay = command && (await tx.execute(sql`SELECT 1 FROM ${preparationFeeInvoice}
      WHERE ${preparationFeeInvoice.id} = ${command.requestId}
    UNION ALL SELECT 1 FROM ${preparationFeeEvent} WHERE ${preparationFeeEvent.id} = ${command.requestId}`)).rows.length;
  if (command && replay) {
    const matches = command.action === 'record-invoice'
      ? invoice?.id === command.requestId && invoice.grantId === command.expectedGrantId && issued.id === command.evidenceId
        && actorMatches(invoice.issuedByUserId, invoice.issuedBySessionId, expectedViewer)
      : previous?.id === command.requestId && previous.grantId === command.expectedGrantId
        && payment?.id === command.evidenceId && previous.providerEvidenceRef === payment.providerEvidenceRef
        && actorMatches(previous.actorUserId, previous.actorSessionId, expectedViewer);
    if (replay !== 1 || !matches) changed('REQUEST_KEY_REUSED');
  }
  const money = { amountCents: agreement.amountCents, currency: agreement.currency };
  if (!invoice || command?.action === 'record-invoice') {
    if (!issue || invoice && !replay || !invoice && payment
      || command && (command.action !== 'record-invoice' || command.evidenceId !== issued.id)) return null;
    requireGrant(issue);
    if (command && !replay) await appendInvoice(tx, expectedViewer, issue.id, command.requestId,
      { ...issued, agreementId: agreement.id }, issued.occurredAt, now);
    return { action: 'record-invoice', evidenceId: issued.id, expectedGrantId: issue.id, ...money };
  }
  if (!reconcile || !payment || payment.status !== 'settled' || !isCurrentOfficeProof(payment, agreement)
    || payment.providerAccountId !== invoice.providerAccountId || payment.providerInvoiceRef !== invoice.providerInvoiceRef
    || payment.invoiceId !== invoice.id || !validTime(payment.occurredAt, invoice.issuedAt, now)
    || !payment.verifiedAt || !validTime(payment.verifiedAt, payment.occurredAt, now)
    || command && command.evidenceId !== payment.id
    || previous && (!replay || previous.sequence !== 1 || previous.status !== 'settled'
      || previous.amountCents !== agreement.amountCents || previous.currency !== agreement.currency
      || previous.occurredAt.getTime() !== payment.occurredAt.getTime())) return null;
  if (invoice.issuedByUserId === expectedViewer.userId) {
    if (!founder || !issue || issue.id !== invoice.grantId) {
      if (command) accessDenied();
      return null;
    }
    requireGrant(issue);
  }
  if (!await clearedSettlement(tx, policy, taxFilingCaseId, agreement, invoice, payment)) {
    if (command) accessDenied();
    return null;
  }
  requireGrant(reconcile);
  if (command && !replay) await appendFeeEvent(tx, expectedViewer, reconcile.id, command.requestId, invoice,
    { ...money, status: 'settled', providerEvidenceRef: payment.providerEvidenceRef, occurredAt: payment.occurredAt }, 1, now);
  return { action: 'record-settlement', evidenceId: payment.id, expectedGrantId: reconcile.id, ...money };
}

export function readStaffPreparationFeeOffers(headers: Headers, value: unknown, policy?: StaffPreparationFeePolicy) {
  const input = approval(inputObject(value, approvalKeys));
  if (policy?.lane !== 'office') accessDenied();
  return withApprovedStaffFee(headers, input, policy, false, async current => {
    const offer = await routineStaffFee(current, input, policy);
    return { ...staffFeeBinding(input, policy), offers: offer ? [offer] : [] };
  });
}

export function writeStaffPreparationFee(headers: Headers, value: unknown, policy?: StaffPreparationFeePolicy) {
  const row = inputObject(value, [...approvalKeys, 'action', 'evidenceId', 'expectedGrantId', 'requestId']);
  const input = approval(row), { action } = row;
  if (action !== 'record-invoice' && action !== 'record-settlement') invalidInput();
  const command: StaffFeeCommand = { action, requestId: uuid(row.requestId),
    evidenceId: uuid(row.evidenceId), expectedGrantId: uuid(row.expectedGrantId) };
  if (policy?.lane !== 'office') accessDenied();
  return withApprovedStaffFee(headers, input, policy, true, async current => {
    const offer = await routineStaffFee(current, input, policy, command);
    if (!offer) changed('PREPARATION_FEE_EVIDENCE_CHANGED');
    return { ...staffFeeBinding(input, policy), requestId: command.requestId, action, evidenceId: offer.evidenceId,
      amountCents: offer.amountCents, currency: offer.currency };
  });
}

export function createPreparationFeeService(policy: PreparationFeePolicy) {
  const termsId = uuid(policy.termsId);
  const issuingAccountId = uuid(policy.providerAccountId);
  const office = Boolean(policy.reviewedReturn.deployment);

  function requireScope(caseId: string) {
    if (office ? policy.officeEvidence?.caseId !== caseId : policy.officeEvidence) accessDenied();
  }

  function acceptOwnAgreement(headers: Headers, value: unknown) {
    const input = agreementCommand(value);
    requireScope(input.taxFilingCaseId);
    return acceptAgreement(headers, input, policy);
  }

  function recordIssuedInvoice(headers: Headers, value: unknown) {
    const row = inputObject(value, [...viewerKeys, 'requestId', 'agreementId', 'grantId', 'providerAccountId', 'providerInvoiceRef']);
    const input = { ...viewer(row), grantId: uuid(row.grantId) };
    const caseId = input.taxFilingCaseId, requestId = uuid(row.requestId), agreementId = uuid(row.agreementId);
    requireScope(caseId);
    const source = { providerAccountId: uuid(row.providerAccountId), providerInvoiceRef: providerReference(row.providerInvoiceRef) };
    return withFeeStaff(headers, input, 'issue', async ({ transaction, binding }, requireCurrent) => {
      const [agreement] = await transaction.select().from(preparationFeeAgreement).where(and(eq(preparationFeeAgreement.id, agreementId),
        eq(preparationFeeAgreement.caseId, caseId)));
      if (!agreement || agreement.payerUserId === binding.userId) accessDenied();
      requireCurrent(await currentAgreement(transaction, caseId, agreement, policy));

      const [prior] = await transaction.select().from(preparationFeeInvoice).where(eq(preparationFeeInvoice.id, requestId));
      if (prior) {
        if (prior.agreementId !== agreementId || prior.grantId !== input.grantId
          || prior.providerAccountId !== source.providerAccountId || prior.providerInvoiceRef !== source.providerInvoiceRef
          || !actorMatches(prior.issuedByUserId, prior.issuedBySessionId, binding)) changed('REQUEST_KEY_REUSED');
        return invoiceReceipt(prior, agreement);
      }
      if (source.providerAccountId !== issuingAccountId) changed('PREPARATION_FEE_PROVIDER_CHANGED');
      if (await hasOutstandingFee(transaction, caseId, agreementId, office)) changed('PREPARATION_FEE_INVOICE_OUTSTANDING');
      const officeProof = office ? await currentOfficeEvidence(transaction, { ...source, agreementId, invoiceId: null,
        kind: 'invoice', providerEvidenceRef: source.providerInvoiceRef }) : null;
      const evidence = office ? (officeProof && officeProof.action === 'verify' && officeProof.verifiedAt ?
        { ...source, agreementId, amountCents: officeProof.amountCents, currency: officeProof.currency, issuedAt: officeProof.occurredAt } : null)
        : await policy.readVerifiedInvoice?.(transaction, { ...source, agreementId });
      const now = await databaseNow(transaction);
      if (!evidence || evidence.providerAccountId !== source.providerAccountId || evidence.providerInvoiceRef !== source.providerInvoiceRef
        || evidence.agreementId !== agreementId || evidence.amountCents !== agreement.amountCents || evidence.currency !== agreement.currency
        || !validTime(evidence.issuedAt, agreement.acceptedAt, now)) changed('PREPARATION_FEE_INVOICE_UNVERIFIED');
      const saved = await appendInvoice(transaction, binding, input.grantId, requestId, { ...source, agreementId }, evidence.issuedAt, now);
      return invoiceReceipt(saved, agreement);
    });
  }

  function reconcileInvoice(headers: Headers, value: unknown) {
    const row = inputObject(value, [...viewerKeys, 'requestId', 'invoiceId', 'grantId', 'providerEvidenceRef']);
    const input = { ...viewer(row), grantId: uuid(row.grantId) };
    const invoiceId = uuid(row.invoiceId), requestId = uuid(row.requestId), providerEvidenceRef = providerReference(row.providerEvidenceRef);
    requireScope(input.taxFilingCaseId);
    return withFeeStaff(headers, input, 'reconcile', async ({ transaction, binding, membership }, requireCurrent) => {
      const [found] = await transaction.select({ invoice: preparationFeeInvoice, agreement: preparationFeeAgreement })
        .from(preparationFeeInvoice).innerJoin(preparationFeeAgreement, eq(preparationFeeInvoice.agreementId, preparationFeeAgreement.id))
        .where(and(eq(preparationFeeInvoice.id, invoiceId), eq(preparationFeeAgreement.caseId, input.taxFilingCaseId)));
      if (!found || !membership || found.agreement.payerUserId === binding.userId) accessDenied();
      const { invoice, agreement } = found;
      const issuer = invoice.issuedByUserId === binding.userId;
      if (issuer && (!office || membership.role !== 'admin' || !policy.isRoutineSettlement)) accessDenied();
      if (office && invoice.providerAccountId !== issuingAccountId) accessDenied();
      const [prior] = await transaction.select().from(preparationFeeEvent).where(eq(preparationFeeEvent.id, requestId));
      if (prior) {
        if (prior.invoiceId !== invoiceId || prior.providerEvidenceRef !== providerEvidenceRef || prior.grantId !== input.grantId
          || !actorMatches(prior.actorUserId, prior.actorSessionId, binding)) changed('REQUEST_KEY_REUSED');
        if (!issuer) return eventReceipt(prior);
      }
      const previous = await latestEvent(transaction, invoiceId);
      if (issuer && previous && (previous.id !== prior?.id || previous.sequence !== 1)) accessDenied();
      const source = { providerAccountId: invoice.providerAccountId, providerInvoiceRef: invoice.providerInvoiceRef, providerEvidenceRef };
      const officeProof = office ? await currentOfficeEvidence(transaction, { ...source, agreementId: agreement.id, invoiceId,
        kind: 'event' }) : null;
      const evidence = office ? (officeProof?.action === 'verify' && officeProof.verifiedAt && officeProof.status ?
        { ...source, amountCents: officeProof.amountCents, currency: officeProof.currency, status: officeProof.status,
          occurredAt: officeProof.occurredAt } : null) : await policy.readVerifiedEvent?.(transaction, source);
      const now = await databaseNow(transaction);
      const lateSettlement = evidence?.status === 'settled' && (previous?.status === 'failed' || previous?.status === 'cancelled');
      const earliest = previous && !lateSettlement ? previous.occurredAt : invoice.issuedAt;
      if (!evidence || evidence.providerAccountId !== invoice.providerAccountId || evidence.providerInvoiceRef !== invoice.providerInvoiceRef
        || evidence.providerEvidenceRef !== providerEvidenceRef || evidence.currency !== agreement.currency
        || evidence.amountCents !== agreement.amountCents || !validTime(evidence.occurredAt, earliest, now)
        || (prior ? prior.status !== evidence.status || prior.occurredAt.getTime() !== evidence.occurredAt.getTime()
          : !acceptsTransition(previous?.status, evidence.status))) changed('PREPARATION_FEE_EVENT_UNVERIFIED');
      if (issuer) {
        if (!officeProof) accessDenied();
        requireCurrent(await issuerSettlement(transaction, policy, input.taxFilingCaseId, agreement, invoice,
          membership.revision, officeProof.id, evidence));
      }
      if (prior) return eventReceipt(prior);
      const saved = await appendFeeEvent(transaction, binding, input.grantId, requestId, invoice, evidence,
        (previous?.sequence ?? 0) + 1, now);
      return eventReceipt(saved);
    });
  }

  function readOwnInvoice(headers: Headers, value: unknown) {
    const input = approval(inputObject(value, approvalKeys));
    requireScope(input.taxFilingCaseId);
    return withPayer(headers, input, policy.reviewedReturn, false, async ({ transaction, actor, current, payerAccessRevision }) => {
      const [found] = await transaction.select({ invoice: preparationFeeInvoice, agreement: preparationFeeAgreement })
        .from(preparationFeeInvoice).innerJoin(preparationFeeAgreement, eq(preparationFeeInvoice.agreementId, preparationFeeAgreement.id))
        .where(and(eq(preparationFeeAgreement.caseId, input.taxFilingCaseId), eq(preparationFeeAgreement.payerUserId, actor.userId),
          eq(preparationFeeAgreement.payerAccessRevision, payerAccessRevision), eq(preparationFeeAgreement.termsId, termsId),
          eq(preparationFeeAgreement.returnVersionId, input.returnVersionId), eq(preparationFeeAgreement.reviewRevision, input.reviewRevision),
          office ? eq(preparationFeeInvoice.providerAccountId, issuingAccountId) : undefined))
        .orderBy(desc(preparationFeeInvoice.recordedAt), desc(preparationFeeInvoice.id)).limit(1);
      if (!found) return null;
      assertFee(current, found.agreement.amountCents);
      const event = await latestEvent(transaction, found.invoice.id);
      if (office && !await hasCurrentOfficeFeeEvidence(transaction,
        { ...found.invoice, invoiceId: found.invoice.id, amountCents: found.agreement.amountCents, currency: found.agreement.currency }, event)) return null;
      return invoiceReceipt(found.invoice, found.agreement, event);
    });
  }

  return { acceptOwnAgreement, recordIssuedInvoice, reconcileInvoice, readOwnInvoice };
}

type OfficeEvidenceSelection = OfficeEvidenceBinding & FeeApproval & Readonly<{
  providerEvidenceRef: string; termsId: string;
}>;
type VerifiedOfficeEvidence = OfficeEvidenceSelection & Money & Readonly<{
  occurredAt: Date; verifiedAt: Date; status: Event['status'] | null;
  checkout: Readonly<{ origin: string; locator: string; expiresAt: Date }> | null;
}>;
export type OfficePreparationFeeRegistrarPolicy = PreparationFeeReadPolicy & SettlementReview & Readonly<{
  lane: 'office';
  checkoutOrigin: string;
  readVerifiedEvidence(transaction: Tx, evidence: OfficeEvidenceSelection): Promise<VerifiedOfficeEvidence | null>;
}>;

function officeEvidenceCommand(value: unknown) {
  const row = inputObject(value, ['taxFilingCaseId', 'requestId', 'grantId', 'kind', 'action', 'previousId',
    'agreementId', 'invoiceId', 'providerInvoiceRef', 'providerEvidenceRef']);
  const { kind, action } = row;
  if ((kind !== 'invoice' && kind !== 'checkout' && kind !== 'event') || (action !== 'verify' && action !== 'withdraw')) invalidInput();
  const invoiceId = row.invoiceId === null ? null : uuid(row.invoiceId);
  const previousId = row.previousId === null ? null : uuid(row.previousId);
  const providerInvoiceRef = providerReference(row.providerInvoiceRef), providerEvidenceRef = providerReference(row.providerEvidenceRef);
  if ((kind === 'invoice') !== (invoiceId === null) || action === 'withdraw' && previousId === null
    || action === 'verify' && kind !== 'checkout' && previousId !== null
    || kind === 'invoice' && providerInvoiceRef !== providerEvidenceRef) invalidInput();
  return { kind, action, invoiceId, previousId, providerInvoiceRef, providerEvidenceRef,
    taxFilingCaseId: uuid(row.taxFilingCaseId), requestId: uuid(row.requestId), agreementId: uuid(row.agreementId), grantId: uuid(row.grantId) } as const;
}

function matchingOfficeProof(proof: VerifiedOfficeEvidence | null, source: OfficeEvidenceSelection,
  agreement: Money, earliest: Date, now: Date, checkoutOrigin: string) {
  if (!proof || proof.taxFilingCaseId !== source.taxFilingCaseId || proof.returnVersionId !== source.returnVersionId
    || proof.reviewRevision !== source.reviewRevision || proof.agreementId !== source.agreementId || proof.termsId !== source.termsId
    || proof.kind !== source.kind || proof.invoiceId !== source.invoiceId || proof.providerAccountId !== source.providerAccountId
    || proof.providerInvoiceRef !== source.providerInvoiceRef || proof.providerEvidenceRef !== source.providerEvidenceRef
    || proof.amountCents !== agreement.amountCents || proof.currency !== agreement.currency
    || !validTime(proof.occurredAt, earliest, now) || !validTime(proof.verifiedAt, proof.occurredAt, now)) return false;
  if (source.kind === 'event') return proof.checkout === null && (['pending', 'settled', 'failed', 'cancelled', 'refunded', 'returned'] as const)
    .some(status => status === proof.status);
  if (proof.status !== null) return false;
  if (source.kind === 'invoice') return proof.checkout === null;
  return Boolean(proof.checkout && proof.checkout.origin === checkoutOrigin && proof.checkout.expiresAt instanceof Date
    && Number.isFinite(proof.checkout.expiresAt.getTime()) && proof.checkout.expiresAt > now
    && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(proof.checkout.locator));
}

/** The private finance registrar supplies its transaction and the unchanged native session
 * binding resolved before that transaction. Its reader supplies verified, retained provider
 * evidence. Both are intentionally absent from the customer and Staff route composition. */
export async function registerOfficePreparationFeeEvidenceInTransaction(transaction: Tx, binding: CurrentSessionBinding,
  value: unknown, policy?: OfficePreparationFeeRegistrarPolicy) {
  const input = officeEvidenceCommand(value);
  const { taxFilingCaseId, kind, action, agreementId, invoiceId, providerInvoiceRef, providerEvidenceRef, requestId, grantId, previousId } = input;
  if (!policy || !matchesFeeReadScope(taxFilingCaseId, policy) || typeof policy.readVerifiedEvidence !== 'function') accessDenied();
  const checkoutOrigin = URL.parse(policy.checkoutOrigin);
  if (!checkoutOrigin || checkoutOrigin.protocol !== 'https:' || checkoutOrigin.origin !== policy.checkoutOrigin
    || Buffer.byteLength(policy.checkoutOrigin) > 253) accessDenied();
  uuid(policy.termsId);
  const providerAccountId = uuid(policy.providerAccountId);
  const [actor] = await transaction.select({ id: user.id }).from(user).where(eq(user.id, binding.userId)).for('share');
  if (!actor) accessDenied();
  const guard = await lockResourceSessionAccess(transaction, binding, selectApplicationSessionPolicy);
  await guard.assertCurrent();
  const membership = await lockActiveMembershipForRead(transaction, binding.userId, guard.lockAndAssertCurrent);
  await lockTaxFilingCase(transaction, taxFilingCaseId, true);
  const grantWhere = grantScope(taxFilingCaseId, grantId, binding.userId, membership.revision, kind === 'event' ? 'reconcile' : 'issue');
  const grant = sql<boolean>`EXISTS (SELECT 1 FROM ${preparationFeeGrant} WHERE ${grantWhere})`;
  await guard.assertCurrent(grant);
  const [agreement] = await transaction.select({ returnVersionId: preparationFeeAgreement.returnVersionId,
    reviewRevision: preparationFeeAgreement.reviewRevision, payerUserId: preparationFeeAgreement.payerUserId,
    payerAccessRevision: preparationFeeAgreement.payerAccessRevision, termsId: preparationFeeAgreement.termsId,
    amountCents: preparationFeeAgreement.amountCents, currency: preparationFeeAgreement.currency,
    acceptedAt: preparationFeeAgreement.acceptedAt }).from(preparationFeeAgreement)
    .where(and(eq(preparationFeeAgreement.id, agreementId), eq(preparationFeeAgreement.caseId, taxFilingCaseId))).limit(1);
  if (!agreement || agreement.payerUserId === binding.userId) accessDenied();
  const [invoice] = invoiceId ? await transaction.select({ id: preparationFeeInvoice.id,
    agreementId: preparationFeeInvoice.agreementId, providerAccountId: preparationFeeInvoice.providerAccountId,
    providerInvoiceRef: preparationFeeInvoice.providerInvoiceRef, issuedByUserId: preparationFeeInvoice.issuedByUserId,
    issuedAt: preparationFeeInvoice.issuedAt }).from(preparationFeeInvoice)
    .where(and(eq(preparationFeeInvoice.id, invoiceId), eq(preparationFeeInvoice.agreementId, agreementId),
      eq(preparationFeeInvoice.providerAccountId, providerAccountId), eq(preparationFeeInvoice.providerInvoiceRef, providerInvoiceRef))).limit(1) : [];
  if (invoiceId && !invoice) accessDenied();
  const issuer = kind === 'event' && invoice?.issuedByUserId === binding.userId;
  if (issuer && (membership.role !== 'admin' || action !== 'verify' || !policy.isRoutineSettlement)) accessDenied();
  const selection = { taxFilingCaseId, returnVersionId: agreement.returnVersionId, reviewRevision: agreement.reviewRevision,
    termsId: agreement.termsId, kind, agreementId, invoiceId, providerAccountId, providerInvoiceRef, providerEvidenceRef };
  let completion = grant;
  if (action === 'verify' && kind !== 'event') {
    completion = sql<boolean>`(${grant}) AND (${await currentAgreement(transaction, taxFilingCaseId, agreement, policy)})`;
  }
  const receipt = (row: Pick<Evidence, 'id' | 'kind' | 'action' | 'recordedAt'>) => ({
    evidenceId: row.id, kind: row.kind, action: row.action, recordedAt: row.recordedAt.toISOString(),
  });
  const [prior] = await transaction.select().from(preparationFeeEvidence).where(eq(preparationFeeEvidence.id, requestId)).limit(1);
  if (prior) {
    if (prior.kind !== kind || prior.action !== action || prior.previousId !== previousId || prior.invoiceId !== invoiceId
      || prior.agreementId !== agreementId || prior.providerAccountId !== providerAccountId || prior.providerInvoiceRef !== providerInvoiceRef
      || prior.providerEvidenceRef !== providerEvidenceRef || prior.grantId !== grantId
      || !actorMatches(prior.actorUserId, prior.actorSessionId, binding)) changed('REQUEST_KEY_REUSED');
    if (issuer) completion = sql<boolean>`(${grant}) AND (${await issuerSettlement(transaction, policy,
      taxFilingCaseId, agreement, invoice, membership.revision, requestId, prior)})`;
    await guard.assertCurrent(completion);
    return receipt(prior);
  }
  const previous = await currentOfficeEvidence(transaction, { ...selection, providerEvidenceRef: kind === 'checkout' ? undefined : providerEvidenceRef });
  if ((previous?.id ?? null) !== previousId || action === 'withdraw' && (previous?.action !== 'verify'
    || previous.providerEvidenceRef !== providerEvidenceRef)
    || previous && (previous.amountCents !== agreement.amountCents || previous.currency !== agreement.currency)) {
    changed('PREPARATION_FEE_EVIDENCE_CHANGED');
  }
  if (action === 'verify' && kind === 'checkout') {
    if (!invoice) changed('PREPARATION_FEE_CHECKOUT_UNAVAILABLE');
    const [existingEvent] = await transaction.select({ present: sql<number>`1` }).from(preparationFeeEvent)
      .where(eq(preparationFeeEvent.invoiceId, invoice.id)).limit(1);
    if (existingEvent || !await hasCurrentOfficeFeeEvidence(transaction, {
      ...invoice, invoiceId: invoice.id, amountCents: agreement.amountCents, currency: agreement.currency,
    })) changed('PREPARATION_FEE_CHECKOUT_UNAVAILABLE');
  }
  if (action === 'verify' && kind === 'event' && invoice) {
    // Keep reconciliation bound to its original office invoice, even after
    // approval changes or the old invoice evidence is withdrawn.
    const [originalOfficeProof] = await transaction.select({ id: preparationFeeEvidence.id }).from(preparationFeeEvidence)
      .where(and(officeEvidenceScope({ ...selection, kind: 'invoice', invoiceId: null, providerEvidenceRef: providerInvoiceRef }),
        eq(preparationFeeEvidence.action, 'verify'), eq(preparationFeeEvidence.occurredAt, invoice.issuedAt),
        eq(preparationFeeEvidence.amountCents, agreement.amountCents), eq(preparationFeeEvidence.currency, agreement.currency))).limit(1);
    if (!originalOfficeProof) changed('PREPARATION_FEE_INVOICE_UNVERIFIED');
  }
  const proof = action === 'verify' ? await policy.readVerifiedEvidence(transaction, selection) : null;
  const now = await databaseNow(transaction);
  if (action === 'verify' && !matchingOfficeProof(proof, selection, agreement, invoice?.issuedAt ?? agreement.acceptedAt,
    now, policy.checkoutOrigin)) changed('PREPARATION_FEE_EVIDENCE_UNVERIFIED');
  if (issuer) {
    const [existing] = await transaction.select({ id: preparationFeeEvent.invoiceId }).from(preparationFeeEvent)
      .where(eq(preparationFeeEvent.invoiceId, invoice.id)).limit(1);
    if (existing || !proof) accessDenied();
    completion = sql<boolean>`(${grant}) AND (${await issuerSettlement(transaction, policy,
      taxFilingCaseId, agreement, invoice, membership.revision, requestId, proof)})`;
  }
  const [saved] = await transaction.insert(preparationFeeEvidence).values({ id: requestId, kind, action, previousId, agreementId,
    invoiceId, providerAccountId, providerInvoiceRef, providerEvidenceRef, amountCents: agreement.amountCents, currency: agreement.currency,
    status: proof?.status ?? previous?.status ?? null, occurredAt: proof?.occurredAt ?? now, verifiedAt: proof?.verifiedAt ?? null,
    checkoutOrigin: proof?.checkout?.origin ?? null, checkoutLocator: proof?.checkout?.locator ?? null,
    checkoutExpiresAt: proof?.checkout?.expiresAt ?? null, recordedAt: now, actorUserId: binding.userId, actorSessionId: binding.sessionId,
    grantId }).onConflictDoNothing().returning({ id: preparationFeeEvidence.id, kind: preparationFeeEvidence.kind,
    action: preparationFeeEvidence.action, recordedAt: preparationFeeEvidence.recordedAt });
  if (!saved) changed('PREPARATION_FEE_EVIDENCE_CONFLICT');
  await guard.assertCurrent(completion);
  return receipt(saved);
}
