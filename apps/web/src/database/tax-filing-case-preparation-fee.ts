import { sql } from 'drizzle-orm';
import { bigint, check, foreignKey, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCase } from './tax-filing-cases';
import { reviewedReturnEvent, reviewedReturnVersion } from './tax-filing-case-reviewed-return';

const instant = (name: string) => timestamp(name, { withTimezone: true });
const userRef = (name: string) => text(name).notNull();
const caseRef = () => uuid('case_id').notNull();

export const preparationFeeGrant = pgTable('tax_filing_case_preparation_fee_grant', {
  id: uuid('id').primaryKey(),
  caseId: caseRef(),
  userId: userRef('user_id'),
  membershipRevision: integer('membership_revision').notNull(),
  scope: text('scope', { enum: ['issue', 'reconcile'] }).notNull(),
  grantedByUserId: userRef('granted_by_user_id'),
  grantedAt: instant('granted_at').notNull(),
  expiresAt: instant('expires_at').notNull(),
  revokedAt: instant('revoked_at'),
}, t => [
  foreignKey({ name: 'prep_fee_grant_case_fk', columns: [t.caseId], foreignColumns: [taxFilingCase.id] }).onDelete('restrict'),
  foreignKey({ name: 'prep_fee_grant_user_fk', columns: [t.userId], foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'prep_fee_grant_issuer_fk', columns: [t.grantedByUserId], foreignColumns: [user.id] }).onDelete('restrict'),
  uniqueIndex('prep_fee_grant_active_uq').on(t.caseId, t.userId, t.scope).where(sql`${t.revokedAt} IS NULL`),
  check('prep_fee_grant_scope_ck', sql`${t.scope} IN ('issue', 'reconcile') AND ${t.membershipRevision} > 0`),
  check('prep_fee_grant_time_ck', sql`isfinite(${t.grantedAt}) AND isfinite(${t.expiresAt}) AND ${t.expiresAt} > ${t.grantedAt}
    AND (${t.revokedAt} IS NULL OR (isfinite(${t.revokedAt}) AND ${t.revokedAt} >= ${t.grantedAt}))`),
]);

// The named payer accepts separately from return review or signing. The terms
// ID refers to the offer approved and supplied by server composition.
export const preparationFeeAgreement = pgTable('tax_filing_case_preparation_fee_agreement', {
  id: uuid('id').primaryKey(),
  caseId: caseRef(),
  returnVersionId: uuid('return_version_id').notNull(),
  reviewRevision: integer('review_revision').notNull(),
  payerUserId: userRef('payer_user_id'),
  payerAccessRevision: integer('payer_access_revision').notNull(),
  payerSessionId: text('payer_session_id').notNull(),
  termsId: uuid('terms_id').notNull(),
  amountCents: bigint('amount_cents', { mode: 'number' }).notNull(),
  currency: text('currency', { enum: ['USD'] }).notNull(),
  acceptedAt: instant('accepted_at').notNull(),
}, t => [
  foreignKey({ name: 'prep_fee_agreement_case_fk', columns: [t.caseId], foreignColumns: [taxFilingCase.id] }).onDelete('restrict'),
  foreignKey({ name: 'prep_fee_agreement_payer_fk', columns: [t.payerUserId], foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'prep_fee_agreement_version_fk', columns: [t.caseId, t.returnVersionId],
    foreignColumns: [reviewedReturnVersion.caseId, reviewedReturnVersion.id] }).onDelete('restrict'),
  foreignKey({ name: 'prep_fee_agreement_review_fk', columns: [t.caseId, t.reviewRevision],
    foreignColumns: [reviewedReturnEvent.caseId, reviewedReturnEvent.reviewRevision] }).onDelete('restrict'),
  uniqueIndex('prep_fee_agreement_scope_uq').on(t.caseId, t.returnVersionId, t.reviewRevision, t.payerUserId,
    t.payerAccessRevision, t.termsId),
  check('prep_fee_agreement_details_ck', sql`${t.reviewRevision} > 0 AND ${t.payerAccessRevision} > 0
    AND octet_length(${t.payerSessionId}) BETWEEN 1 AND 256 AND isfinite(${t.acceptedAt})
    AND ${t.amountCents} BETWEEN 1 AND 9007199254740991 AND ${t.currency} = 'USD'`),
]);

// The provider account is an internal opaque ID, never a credential. No card
// details, bank details, tax facts, or checkout URL belong on the invoice.
export const preparationFeeInvoice = pgTable('tax_filing_case_preparation_fee_invoice', {
  id: uuid('id').primaryKey(),
  agreementId: uuid('agreement_id').notNull(),
  providerAccountId: uuid('provider_account_id').notNull(),
  providerInvoiceRef: text('provider_invoice_ref').notNull(),
  issuedByUserId: userRef('issued_by_user_id'),
  issuedBySessionId: text('issued_by_session_id').notNull(),
  grantId: uuid('grant_id').notNull(),
  issuedAt: instant('issued_at').notNull(),
  recordedAt: instant('recorded_at').notNull(),
}, t => [
  foreignKey({ name: 'prep_fee_invoice_agreement_fk', columns: [t.agreementId], foreignColumns: [preparationFeeAgreement.id] }).onDelete('restrict'),
  foreignKey({ name: 'prep_fee_invoice_issuer_fk', columns: [t.issuedByUserId], foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'prep_fee_invoice_grant_fk', columns: [t.grantId], foreignColumns: [preparationFeeGrant.id] }).onDelete('restrict'),
  index('prep_fee_invoice_agreement_ix').on(t.agreementId),
  uniqueIndex('prep_fee_invoice_provider_uq').on(t.providerAccountId, t.providerInvoiceRef),
  uniqueIndex('prep_fee_invoice_account_uq').on(t.id, t.providerAccountId),
  check('prep_fee_invoice_details_ck', sql`${t.providerInvoiceRef} COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
    AND octet_length(${t.issuedBySessionId}) BETWEEN 1 AND 256
    AND isfinite(${t.issuedAt}) AND isfinite(${t.recordedAt}) AND ${t.issuedAt} <= ${t.recordedAt}`),
]);

export const preparationFeeEvent = pgTable('tax_filing_case_preparation_fee_event', {
  id: uuid('id').primaryKey(),
  invoiceId: uuid('invoice_id').notNull(),
  providerAccountId: uuid('provider_account_id').notNull(),
  providerEvidenceRef: text('provider_evidence_ref').notNull(),
  sequence: integer('sequence').notNull(),
  status: text('status', { enum: ['pending', 'settled', 'failed', 'cancelled', 'refunded', 'returned'] }).notNull(),
  amountCents: bigint('amount_cents', { mode: 'number' }).notNull(),
  currency: text('currency', { enum: ['USD'] }).notNull(),
  occurredAt: instant('occurred_at').notNull(),
  recordedAt: instant('recorded_at').notNull(),
  actorUserId: userRef('actor_user_id'),
  actorSessionId: text('actor_session_id').notNull(),
  grantId: uuid('grant_id').notNull(),
}, t => [
  foreignKey({ name: 'prep_fee_event_actor_fk', columns: [t.actorUserId], foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'prep_fee_event_grant_fk', columns: [t.grantId], foreignColumns: [preparationFeeGrant.id] }).onDelete('restrict'),
  foreignKey({ name: 'prep_fee_event_invoice_fk', columns: [t.invoiceId, t.providerAccountId],
    foreignColumns: [preparationFeeInvoice.id, preparationFeeInvoice.providerAccountId] }).onDelete('restrict'),
  uniqueIndex('prep_fee_event_invoice_sequence_uq').on(t.invoiceId, t.sequence),
  uniqueIndex('prep_fee_event_provider_evidence_uq').on(t.providerAccountId, t.providerEvidenceRef),
  check('prep_fee_event_details_ck', sql`${t.providerEvidenceRef} COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
    AND ${t.sequence} > 0 AND ${t.status} IN ('pending', 'settled', 'failed', 'cancelled', 'refunded', 'returned')
    AND ${t.amountCents} BETWEEN 1 AND 9007199254740991 AND ${t.currency} = 'USD'
    AND octet_length(${t.actorSessionId}) BETWEEN 1 AND 256
    AND isfinite(${t.occurredAt}) AND isfinite(${t.recordedAt}) AND ${t.occurredAt} <= ${t.recordedAt}`),
]);

// Private office attestations. The existing invoice and fee event tables
// retain the resulting records independently of an attestation's withdrawal.
export const preparationFeeEvidence = pgTable('tax_filing_case_preparation_fee_evidence', {
  id: uuid('id').primaryKey(),
  kind: text('kind', { enum: ['invoice', 'checkout', 'event'] }).notNull(),
  action: text('action', { enum: ['verify', 'withdraw'] }).notNull(),
  previousId: uuid('previous_id'),
  agreementId: uuid('agreement_id').notNull(),
  invoiceId: uuid('invoice_id'),
  providerAccountId: uuid('provider_account_id').notNull(),
  providerInvoiceRef: text('provider_invoice_ref').notNull(),
  providerEvidenceRef: text('provider_evidence_ref').notNull(),
  amountCents: bigint('amount_cents', { mode: 'number' }).notNull(),
  currency: text('currency', { enum: ['USD'] }).notNull(),
  status: text('status', { enum: ['pending', 'settled', 'failed', 'cancelled', 'refunded', 'returned'] }),
  occurredAt: instant('occurred_at').notNull(),
  verifiedAt: instant('verified_at'),
  recordedAt: instant('recorded_at').notNull(),
  checkoutOrigin: text('checkout_origin'),
  checkoutLocator: text('checkout_locator'),
  checkoutExpiresAt: instant('checkout_expires_at'),
  actorUserId: userRef('actor_user_id'),
  actorSessionId: text('actor_session_id').notNull(),
  grantId: uuid('grant_id').notNull(),
}, t => [
  foreignKey({ name: 'prep_fee_evidence_previous_fk', columns: [t.previousId], foreignColumns: [t.id] }).onDelete('restrict'),
  foreignKey({ name: 'prep_fee_evidence_agreement_fk', columns: [t.agreementId],
    foreignColumns: [preparationFeeAgreement.id] }).onDelete('restrict'),
  foreignKey({ name: 'prep_fee_evidence_invoice_fk', columns: [t.invoiceId, t.providerAccountId],
    foreignColumns: [preparationFeeInvoice.id, preparationFeeInvoice.providerAccountId] }).onDelete('restrict'),
  foreignKey({ name: 'prep_fee_evidence_actor_fk', columns: [t.actorUserId], foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'prep_fee_evidence_grant_fk', columns: [t.grantId], foreignColumns: [preparationFeeGrant.id] }).onDelete('restrict'),
  uniqueIndex('prep_fee_evidence_successor_uq').on(t.previousId).where(sql`${t.previousId} IS NOT NULL`),
  uniqueIndex('prep_fee_evidence_provider_uq').on(t.providerAccountId, t.kind, t.providerEvidenceRef)
    .where(sql`${t.action} = 'verify'`),
  uniqueIndex('prep_fee_evidence_checkout_root_uq').on(t.invoiceId)
    .where(sql`${t.kind} = 'checkout' AND ${t.previousId} IS NULL`),
  index('prep_fee_evidence_checkout_ix').on(t.invoiceId).where(sql`${t.kind} = 'checkout'`),
  check('prep_fee_evidence_type_ck', sql`
    ${t.kind} IN ('invoice', 'checkout', 'event') AND ${t.action} IN ('verify', 'withdraw')
    AND (${t.previousId} IS NULL OR ${t.previousId} <> ${t.id})
    AND ((${t.kind} = 'invoice' AND ${t.invoiceId} IS NULL) OR (${t.kind} <> 'invoice' AND ${t.invoiceId} IS NOT NULL))
    AND ((${t.action} = 'withdraw') = (${t.verifiedAt} IS NULL))
    AND (${t.action} <> 'withdraw' OR ${t.previousId} IS NOT NULL)
    AND (${t.kind} = 'checkout' OR ${t.action} = 'withdraw' OR ${t.previousId} IS NULL)
    AND ((${t.kind} = 'event' AND ${t.status} IS NOT NULL AND ${t.status} IN ('pending', 'settled', 'failed', 'cancelled', 'refunded', 'returned'))
      OR (${t.kind} <> 'event' AND ${t.status} IS NULL))
    AND (${t.kind} <> 'invoice' OR ${t.providerEvidenceRef} = ${t.providerInvoiceRef})
  `),
  check('prep_fee_evidence_value_ck', sql`
    ${t.providerInvoiceRef} COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
    AND ${t.providerEvidenceRef} COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
    AND ${t.amountCents} BETWEEN 1 AND 9007199254740991 AND ${t.currency} = 'USD'
    AND octet_length(${t.actorSessionId}) BETWEEN 1 AND 256
    AND isfinite(${t.occurredAt}) AND isfinite(${t.recordedAt}) AND ${t.occurredAt} <= ${t.recordedAt}
    AND (${t.verifiedAt} IS NULL OR (isfinite(${t.verifiedAt}) AND ${t.verifiedAt} BETWEEN ${t.occurredAt} AND ${t.recordedAt}))
  `),
  check('prep_fee_evidence_checkout_ck', sql`
    ((${t.kind} = 'checkout' AND ${t.action} = 'verify')
      AND ${t.checkoutOrigin} IS NOT NULL AND octet_length(${t.checkoutOrigin}) BETWEEN 9 AND 253
      AND ${t.checkoutOrigin} LIKE 'https://%'
      AND ${t.checkoutLocator} IS NOT NULL AND ${t.checkoutLocator} COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'
      AND ${t.checkoutExpiresAt} IS NOT NULL AND isfinite(${t.checkoutExpiresAt}) AND ${t.checkoutExpiresAt} > ${t.recordedAt})
    OR ((${t.kind} <> 'checkout' OR ${t.action} <> 'verify')
      AND ${t.checkoutOrigin} IS NULL AND ${t.checkoutLocator} IS NULL AND ${t.checkoutExpiresAt} IS NULL)
  `),
]);
