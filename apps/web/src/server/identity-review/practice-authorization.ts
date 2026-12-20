import 'server-only';

import { createHash } from 'node:crypto';
import { and, desc, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { identityReviewSubject } from '../../database/identity-review';
import { identityPracticeAuthorization, identityPracticeAuthorizationCommand, identityPracticeSignerGrant } from '../../database/identity-practice-authorizations';
import { taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import type { ReturnArtifact, ReturnReviewSnapshot, ReturnSourceBinding } from '../../features/tax-filing-cases/reviewed-return-contract';
import type { ConfirmPracticeAuthorization, PracticeAuthorizationBinding, PracticeAuthorizationExpected, PracticeAuthorizationReceipt,
  PracticeAuthorizationResult, PracticeAuthorizationStatus, PracticeAnswer } from '../../features/client-identity/practice-authorization-contracts';
import { selectAccountSessionPolicy } from '../authentication/account-session-policy';
import { lockResourceSessionAccess } from '../authentication/session-access';
import { returnContentsReadyForSigning } from '../tax-filing-cases/reviewed-return-model';
import { accessDenied, changed, withTaxFilingCase, type TaxFilingCaseContext } from '../tax-filing-cases/transactions';
import { fail, fields, id, revision, text } from './errors';
import type { createFictionalPracticeVerification, form8879VerificationDecision } from './form-8879-verification';

/** Server composition supplies this reader after Journey's transaction handoff.
 * It never receives credentials, an actor, or a ready flag from the browser. */
export type PracticeReviewedReturnRead = Readonly<{
  practice: boolean;
  snapshot: ReturnReviewSnapshot | null;
  currentSource: ReturnSourceBinding | null;
  currentSourcePredicate: SQL<boolean>;
}>;
export type PracticeReviewedReturnReader = Readonly<{
  read(context: TaxFilingCaseContext, expected: { returnVersionId: string; reviewRevision?: number }): Promise<PracticeReviewedReturnRead>;
  assertCurrent(context: TaxFilingCaseContext, previous: PracticeReviewedReturnRead): Promise<void>;
}>;

type Saved = typeof identityPracticeAuthorization.$inferSelect;
type PracticeContext = TaxFilingCaseContext & { assertFinalResource(check: SQL<boolean>): Promise<void> };
type ScopeInput = Readonly<{ taxFilingCaseId: string; taxpayerSubjectId: string; signerGrantId: string;
  expectedViewer: Readonly<{ userId: string; sessionId: string }> }>;
type PracticeVerificationReader = (context: TaxFilingCaseContext, expected: PracticeAuthorizationExpected) =>
Promise<ReturnType<typeof form8879VerificationDecision>>;

function exactText(value: unknown, maximum = 512): string {
  const result = text(value, maximum);
  if (result !== value) fail('INVALID_REQUEST', 'BAD_REQUEST');
  return result;
}
function artifact(value: unknown): ReturnArtifact {
  const row = fields(value, ['artifactId', 'artifactVersionId', 'sha256', 'sizeBytes', 'contentType']);
  if (typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256)
    || !Number.isSafeInteger(row.sizeBytes) || (row.sizeBytes as number) <= 0 || row.contentType !== 'application/pdf') fail('INVALID_REQUEST', 'BAD_REQUEST');
  return { artifactId: id(row.artifactId), artifactVersionId: id(row.artifactVersionId), sha256: row.sha256,
    sizeBytes: row.sizeBytes as number, contentType: row.contentType };
}
function source(value: unknown): ReturnSourceBinding {
  const row = fields(value, ['sourceSubmissionId', 'sourceReviewToken', 'sourceDocumentVersionIds']);
  if (typeof row.sourceReviewToken !== 'string' || !/^[a-f0-9]{64}$/.test(row.sourceReviewToken)
    || !Array.isArray(row.sourceDocumentVersionIds) || !row.sourceDocumentVersionIds.length) fail('INVALID_REQUEST', 'BAD_REQUEST');
  const versions = row.sourceDocumentVersionIds.map(id);
  if (new Set(versions).size !== versions.length) fail('INVALID_REQUEST', 'BAD_REQUEST');
  return { sourceSubmissionId: id(row.sourceSubmissionId), sourceReviewToken: row.sourceReviewToken,
    sourceDocumentVersionIds: versions };
}

export function parsePracticeAuthorizationExpected(value: unknown): PracticeAuthorizationExpected {
  const row = fields(value, ['taxFilingCaseId', 'taxYear', 'returnVersionId', 'returnRevision', 'reviewRevision',
    'approvalEventId', 'source', 'returnCopy', 'form8879', 'taxpayerSubjectId', 'signerGrantId',
    'signerGrantRevision', 'identityInputRevision', 'identitySubjectRevision', 'jurisdiction']);
  if (!Number.isInteger(row.taxYear) || (row.taxYear as number) < 1900 || (row.taxYear as number) > 9999
    || row.jurisdiction !== 'federal') fail('INVALID_REQUEST', 'BAD_REQUEST');
  const returnCopy = artifact(row.returnCopy), form8879 = artifact(row.form8879);
  if (returnCopy.artifactId === form8879.artifactId || returnCopy.artifactVersionId === form8879.artifactVersionId) fail('INVALID_REQUEST', 'BAD_REQUEST');
  return { taxFilingCaseId: id(row.taxFilingCaseId), taxYear: row.taxYear as number,
    returnVersionId: id(row.returnVersionId), returnRevision: revision(row.returnRevision),
    reviewRevision: revision(row.reviewRevision), approvalEventId: id(row.approvalEventId),
    source: source(row.source), returnCopy, form8879, taxpayerSubjectId: id(row.taxpayerSubjectId),
    signerGrantId: id(row.signerGrantId), signerGrantRevision: revision(row.signerGrantRevision),
    identityInputRevision: revision(row.identityInputRevision, true), identitySubjectRevision: revision(row.identitySubjectRevision),
    jurisdiction: row.jurisdiction };
}
function viewer(value: unknown): ScopeInput['expectedViewer'] {
  const row = fields(value, ['userId', 'sessionId']);
  return { userId: exactText(row.userId, 256), sessionId: exactText(row.sessionId) };
}
function scope(value: unknown): ScopeInput {
  const row = fields(value, ['taxFilingCaseId', 'taxpayerSubjectId', 'signerGrantId', 'expectedViewer']);
  return { taxFilingCaseId: id(row.taxFilingCaseId), taxpayerSubjectId: id(row.taxpayerSubjectId),
    signerGrantId: id(row.signerGrantId), expectedViewer: viewer(row.expectedViewer) };
}
function confirmation(value: unknown): ConfirmPracticeAuthorization {
  const row = fields(value, ['taxFilingCaseId', 'taxpayerSubjectId', 'expectedViewer', 'requestId', 'expected', 'confirmed']);
  const expected = parsePracticeAuthorizationExpected(row.expected);
  if (row.confirmed !== true || expected.taxFilingCaseId !== id(row.taxFilingCaseId)
    || expected.taxpayerSubjectId !== id(row.taxpayerSubjectId)) fail('INVALID_REQUEST', 'BAD_REQUEST');
  return { taxFilingCaseId: expected.taxFilingCaseId, taxpayerSubjectId: expected.taxpayerSubjectId,
    expectedViewer: viewer(row.expectedViewer), requestId: id(row.requestId), expected, confirmed: true };
}
const digest = (expected: PracticeAuthorizationExpected) => createHash('sha256').update(JSON.stringify(expected)).digest('hex');

/** The only result created here is a practice acknowledgement. There is no
 * identity-provider result, signature file, signing route or grant issuer. */
export function createPracticeAuthorizationService(reviewedReturns: PracticeReviewedReturnReader,
  rehearseVerification?: PracticeVerificationReader | ReturnType<typeof createFictionalPracticeVerification>) {
  const quiz = typeof rehearseVerification === 'object' ? rehearseVerification : undefined;
  async function requirePracticeVerification(context: TaxFilingCaseContext, expected: PracticeAuthorizationExpected) {
    if (quiz && !await quiz.check(context.transaction, context.actor, expected)
      || typeof rehearseVerification === 'function' && await rehearseVerification(context, expected) !== 'practice-ready') {
      changed('PRACTICE_VERIFICATION_UNAVAILABLE');
    }
  }
  async function signer(context: PracticeContext, input: ScopeInput) {
    if (context.actor.userId !== input.expectedViewer.userId || context.actor.sessionId !== input.expectedViewer.sessionId) accessDenied();
    const [current] = await context.transaction.select({ grant: identityPracticeSignerGrant, subject: identityReviewSubject })
      .from(identityPracticeSignerGrant)
      .innerJoin(identityReviewSubject, and(eq(identityReviewSubject.id, identityPracticeSignerGrant.taxpayerSubjectId),
        eq(identityReviewSubject.taxFilingCaseId, identityPracticeSignerGrant.taxFilingCaseId)))
      .innerJoin(taxFilingCaseClientAccess, and(eq(taxFilingCaseClientAccess.taxFilingCaseId, identityPracticeSignerGrant.taxFilingCaseId),
        eq(taxFilingCaseClientAccess.userId, identityPracticeSignerGrant.actorUserId), isNull(taxFilingCaseClientAccess.revokedAt)))
      .where(and(eq(identityPracticeSignerGrant.id, input.signerGrantId), eq(identityPracticeSignerGrant.taxFilingCaseId, input.taxFilingCaseId),
        eq(identityPracticeSignerGrant.taxpayerSubjectId, input.taxpayerSubjectId), eq(identityPracticeSignerGrant.actorUserId, context.actor.userId),
        eq(identityReviewSubject.taxpayerUserId, context.actor.userId), isNull(identityPracticeSignerGrant.revokedAt),
        sql`${identityPracticeSignerGrant.grantedAt} <= clock_timestamp()`));
    await context.assertSessionAccess();
    if (!current || current.grant.jurisdiction !== 'federal'
      || current.grant.identityInputRevision !== current.subject.currentInputRevision) accessDenied();
    return current;
  }
  async function current(context: PracticeContext, input: ScopeInput, reviewRevision?: number) {
    const admitted = await signer(context, input);
    const read = await reviewedReturns.read(context, { returnVersionId: admitted.grant.returnVersionId, reviewRevision });
    await context.assertSessionAccess();
    if (read.practice !== true) accessDenied();
    const record = read.snapshot;
    if (record && (record.taxFilingCaseId !== context.taxFilingCase.id || record.taxYear !== context.taxFilingCase.taxYear
      || record.version.taxFilingCaseId !== record.taxFilingCaseId || record.version.taxYear !== record.taxYear)) accessDenied();
    const ready = record && read.currentSource && returnContentsReadyForSigning(record, read.currentSource)
      && (reviewRevision === undefined || record.reviewRevision === reviewRevision)
      && record.approval?.taxFilingCaseId === record.taxFilingCaseId && record.approval.phase === 'approved'
      && record.approval.action === 'approve' && record.approval.reviewRevision === record.reviewRevision
      && admitted.grant.returnVersionId === record.version.returnVersionId
      && admitted.grant.authorizationDocumentVersionId === record.version.form8879?.artifactVersionId;
    const expected = ready ? parsePracticeAuthorizationExpected({ taxFilingCaseId: record.taxFilingCaseId, taxYear: record.taxYear,
      returnVersionId: record.version.returnVersionId, returnRevision: record.version.returnRevision,
      reviewRevision: record.reviewRevision, approvalEventId: record.approval!.eventId, source: record.version.source,
      returnCopy: record.version.returnCopy, form8879: record.version.form8879, taxpayerSubjectId: admitted.subject.id,
      signerGrantId: admitted.grant.id, signerGrantRevision: admitted.grant.revision,
      identityInputRevision: admitted.subject.currentInputRevision, identitySubjectRevision: admitted.subject.revision,
      jurisdiction: admitted.grant.jurisdiction }) : null;
    return { admitted, read, expected };
  }
  type Current = Awaited<ReturnType<typeof current>>;
  async function assertCurrent(context: PracticeContext, input: ScopeInput, before: Current, reviewRevision?: number) {
    await reviewedReturns.assertCurrent(context, before.read);
    const after = await current(context, input, reviewRevision);
    if (after.admitted.grant.revision !== before.admitted.grant.revision
      || after.admitted.subject.revision !== before.admitted.subject.revision
      || JSON.stringify(after.expected) !== JSON.stringify(before.expected)) changed('PRACTICE_AUTHORIZATION_CHANGED');
    const grant = after.admitted.grant, subject = after.admitted.subject;
    await context.assertFinalResource(sql<boolean>`(${after.read.currentSourcePredicate}) AND EXISTS (
      SELECT 1 FROM ${identityPracticeSignerGrant}
      INNER JOIN ${identityReviewSubject} ON ${identityReviewSubject.id} = ${identityPracticeSignerGrant.taxpayerSubjectId}
        AND ${identityReviewSubject.taxFilingCaseId} = ${identityPracticeSignerGrant.taxFilingCaseId}
      INNER JOIN ${taxFilingCaseClientAccess} ON ${taxFilingCaseClientAccess.taxFilingCaseId} = ${identityPracticeSignerGrant.taxFilingCaseId}
        AND ${taxFilingCaseClientAccess.userId} = ${identityPracticeSignerGrant.actorUserId}
      WHERE ${identityPracticeSignerGrant.id} = ${grant.id}
        AND ${identityPracticeSignerGrant.taxFilingCaseId} = ${input.taxFilingCaseId}
        AND ${identityPracticeSignerGrant.taxpayerSubjectId} = ${input.taxpayerSubjectId}
        AND ${identityPracticeSignerGrant.actorUserId} = ${context.actor.userId}
        AND ${identityPracticeSignerGrant.revision} = ${grant.revision}
        AND ${identityPracticeSignerGrant.returnVersionId} = ${grant.returnVersionId}
        AND ${identityPracticeSignerGrant.authorizationDocumentVersionId} = ${grant.authorizationDocumentVersionId}
        AND ${identityPracticeSignerGrant.identityInputRevision} = ${subject.currentInputRevision}
        AND ${identityPracticeSignerGrant.jurisdiction} = 'federal'
        AND ${identityPracticeSignerGrant.grantedAt} <= clock_timestamp()
        AND ${identityPracticeSignerGrant.revokedAt} IS NULL
        AND ${identityReviewSubject.taxpayerUserId} = ${context.actor.userId}
        AND ${identityReviewSubject.revision} = ${subject.revision}
        AND ${identityReviewSubject.currentInputRevision} = ${subject.currentInputRevision}
        AND ${taxFilingCaseClientAccess.revokedAt} IS NULL
    )`);
  }
  function receipt(row: Saved): PracticeAuthorizationReceipt {
    if (row.kind !== 'practice-only' || row.identityProofing !== 'not-performed' || row.signature !== 'not-created') {
      throw new Error('Invalid practice acknowledgement state.');
    }
    const expected = parsePracticeAuthorizationExpected(row.expected);
    if (digest(expected) !== row.bindingHash || expected.taxFilingCaseId !== row.taxFilingCaseId
      || expected.taxYear !== row.taxYear || expected.taxpayerSubjectId !== row.taxpayerSubjectId
      || expected.signerGrantId !== row.signerGrantId) throw new Error('Invalid retained practice binding.');
    return { id: row.id, requestId: row.firstRequestId, confirmedAt: row.confirmedAt.toISOString(),
      kind: row.kind, identityProofing: row.identityProofing, signature: row.signature, expected };
  }
  async function status(context: TaxFilingCaseContext, input: ScopeInput, selected: Current): Promise<PracticeAuthorizationStatus> {
    const conditions = and(eq(identityPracticeAuthorization.taxFilingCaseId, input.taxFilingCaseId),
      eq(identityPracticeAuthorization.taxpayerSubjectId, input.taxpayerSubjectId), eq(identityPracticeAuthorization.actorUserId, context.actor.userId));
    const [latest] = await context.transaction.select().from(identityPracticeAuthorization).where(conditions)
      .orderBy(desc(identityPracticeAuthorization.confirmedAt), desc(identityPracticeAuthorization.id)).limit(1);
    let exact: Saved | undefined;
    if (selected.expected) {
      const hash = digest(selected.expected);
      [exact] = await context.transaction.select().from(identityPracticeAuthorization)
        .where(and(conditions, eq(identityPracticeAuthorization.bindingHash, hash))).limit(1);
      if (exact && quiz && !await quiz.savedInputs(context.transaction, context.actor, selected.expected)) {
        changed('PRACTICE_VERIFICATION_UNAVAILABLE');
      }
    }
    return { viewerUserId: context.actor.userId, taxFilingCaseId: input.taxFilingCaseId, taxpayerSubjectId: input.taxpayerSubjectId,
      state: exact ? 'practice-recorded' : latest ? 'return-changed' : selected.expected ? 'ready' : 'return-not-ready',
      expected: selected.expected, currentReceipt: exact ? receipt(exact) : null, latestReceipt: latest ? receipt(latest) : null };
  }
  function run<T>(headers: Headers, taxFilingCaseId: string, write: boolean,
    operation: (context: PracticeContext) => Promise<T>) {
    let guard: Awaited<ReturnType<typeof lockResourceSessionAccess>> | undefined;
    return withTaxFilingCase(headers, taxFilingCaseId, { write, recheckResourceAccess: async (transaction, binding) => {
      guard ??= await lockResourceSessionAccess(transaction, binding, selectAccountSessionPolicy);
      await guard.assertCurrent();
    } }, context => operation({ ...context, async assertFinalResource(check) {
      if (!guard) accessDenied();
      await guard.assertCurrent(check);
    } }));
  }
  async function readOwnPracticeAuthorization(headers: Headers, value: unknown): Promise<PracticeAuthorizationStatus> {
    const input = scope(value);
    return run(headers, input.taxFilingCaseId, false, async context => {
      const selected = await current(context, input);
      const result = await status(context, input, selected);
      await assertCurrent(context, input, selected);
      return result;
    });
  }
  async function entryScope(context: PracticeContext, entry: PracticeAuthorizationBinding): Promise<ScopeInput> {
    const { userId, sessionId } = context.actor;
    // Discover only a permission already issued to this native account. A
    // Case participant, viewing grant or family relationship cannot issue it.
    const grants = await context.transaction.select({ id: identityPracticeSignerGrant.id,
      taxpayerSubjectId: identityPracticeSignerGrant.taxpayerSubjectId }).from(identityPracticeSignerGrant)
      .innerJoin(identityReviewSubject, and(eq(identityReviewSubject.id, identityPracticeSignerGrant.taxpayerSubjectId),
        eq(identityReviewSubject.taxFilingCaseId, identityPracticeSignerGrant.taxFilingCaseId)))
      .innerJoin(taxFilingCaseClientAccess, and(eq(taxFilingCaseClientAccess.taxFilingCaseId, identityPracticeSignerGrant.taxFilingCaseId),
        eq(taxFilingCaseClientAccess.userId, identityPracticeSignerGrant.actorUserId), isNull(taxFilingCaseClientAccess.revokedAt)))
      .where(and(eq(identityPracticeSignerGrant.taxFilingCaseId, entry.taxFilingCaseId),
        eq(identityPracticeSignerGrant.returnVersionId, entry.returnVersionId), eq(identityPracticeSignerGrant.actorUserId, userId),
        eq(identityReviewSubject.taxpayerUserId, userId),
        eq(identityPracticeSignerGrant.identityInputRevision, identityReviewSubject.currentInputRevision),
        eq(identityPracticeSignerGrant.jurisdiction, 'federal'), isNull(identityPracticeSignerGrant.revokedAt),
        sql`${identityPracticeSignerGrant.grantedAt} <= clock_timestamp()`)).limit(2);
    await context.assertSessionAccess();
    if (grants.length !== 1) accessDenied();
    const [grant] = grants;
    return { taxFilingCaseId: entry.taxFilingCaseId, taxpayerSubjectId: grant.taxpayerSubjectId,
      signerGrantId: grant.id, expectedViewer: { userId, sessionId } };
  }
  async function entryStatus(headers: Headers, value: unknown,
    action?: Pick<PracticeAnswer, 'attemptId' | 'answer'> | { reviewId: string }
      | { expected: PracticeAuthorizationExpected; details: unknown }): Promise<PracticeAuthorizationStatus> {
    const row = fields(value, ['taxFilingCaseId', 'returnVersionId', 'reviewRevision', 'expectedViewer']);
    const entry = { taxFilingCaseId: id(row.taxFilingCaseId), returnVersionId: id(row.returnVersionId),
      reviewRevision: revision(row.reviewRevision), expectedViewer: viewer(row.expectedViewer) };
    return run(headers, entry.taxFilingCaseId, Boolean(quiz), async context => {
      if (context.actor.userId !== entry.expectedViewer.userId || context.actor.sessionId !== entry.expectedViewer.sessionId) accessDenied();
      const input = await entryScope(context, entry);
      const selected = await current(context, input, entry.reviewRevision);
      const result = await status(context, input, selected);
      if (action && 'details' in action && (!selected.expected || digest(action.expected) !== digest(selected.expected))) {
        changed('PRACTICE_AUTHORIZATION_CHANGED');
      }
      const verification = quiz && selected.expected && !result.currentReceipt
        ? await quiz.progress(context.transaction, context.actor, selected.expected, action) : undefined;
      if (verification === null || (action && !verification)) changed('PRACTICE_VERIFICATION_UNAVAILABLE');
      await assertCurrent(context, input, selected, entry.reviewRevision);
      return verification ? { ...result, verification } : result;
    });
  }
  function readOwnPracticeAuthorizationEntry(headers: Headers, value: unknown) {
    return entryStatus(headers, value);
  }
  function saveFilingDetails(headers: Headers, value: unknown) {
    const row = fields(value, ['entry', 'expected', 'details']);
    return entryStatus(headers, row.entry, { expected: parsePracticeAuthorizationExpected(row.expected), details: row.details });
  }
  function acknowledgePracticeReview(headers: Headers, value: unknown) {
    const row = fields(value, ['entry', 'reviewId', 'reviewed']);
    if (!quiz || row.reviewed !== true) fail('INVALID_REQUEST', 'BAD_REQUEST');
    return entryStatus(headers, row.entry, { reviewId: id(row.reviewId) });
  }
  function answerPracticeQuiz(headers: Headers, value: unknown) {
    const row = fields(value, ['entry', 'attemptId', 'answer']);
    if (!quiz || row.answer !== 'Austin' && row.answer !== 'Dallas') fail('INVALID_REQUEST', 'BAD_REQUEST');
    return entryStatus(headers, row.entry, { attemptId: id(row.attemptId), answer: row.answer });
  }
  /** Read trusted artifact metadata under the signer lock. Custody I/O takes place after this transaction. */
  async function withOwnPracticeAuthorizationArtifact<T>(headers: Headers, selection: PracticeAuthorizationBinding,
    read: (transaction: TaxFilingCaseContext['transaction'], expected: PracticeAuthorizationExpected,
      viewer: ScopeInput['expectedViewer'], context: TaxFilingCaseContext) => Promise<T>, write = false): Promise<T> {
    const row = fields(selection, ['taxFilingCaseId', 'returnVersionId', 'reviewRevision']);
    const entry = { taxFilingCaseId: id(row.taxFilingCaseId), returnVersionId: id(row.returnVersionId),
      reviewRevision: revision(row.reviewRevision) };
    return run(headers, entry.taxFilingCaseId, write, async context => {
      const input = await entryScope(context, entry);
      const selected = await current(context, input, entry.reviewRevision);
      if (!selected.expected) changed('PRACTICE_AUTHORIZATION_CHANGED');
      const result = await read(context.transaction, selected.expected, input.expectedViewer, context);
      await assertCurrent(context, input, selected, entry.reviewRevision);
      return result;
    });
  }
  /** Operator rehearsal only. No route invokes the capture writer. The current
   * signer must still have permission for the exact unsigned Form 8879. */
  async function withOwnPracticeSigningRequest<T>(headers: Headers, selection: PracticeAuthorizationBinding,
    record: (transaction: TaxFilingCaseContext['transaction'], expected: PracticeAuthorizationExpected,
      recipientUserId: string) => Promise<T>): Promise<T | null> {
    const row = fields(selection, ['taxFilingCaseId', 'returnVersionId', 'reviewRevision']);
    const entry = { taxFilingCaseId: id(row.taxFilingCaseId), returnVersionId: id(row.returnVersionId),
      reviewRevision: revision(row.reviewRevision) };
    return run(headers, entry.taxFilingCaseId, true, async context => {
      const input = await entryScope(context, entry);
      const selected = await current(context, input, entry.reviewRevision);
      if (!selected.expected) changed('PRACTICE_AUTHORIZATION_CHANGED');
      const existing = await status(context, input, selected);
      const result = existing.currentReceipt ? null : await record(context.transaction, selected.expected, context.actor.userId);
      await assertCurrent(context, input, selected, entry.reviewRevision);
      return result;
    });
  }
  async function confirmOwnPracticeAuthorization(headers: Headers, value: unknown): Promise<PracticeAuthorizationResult> {
    const command = confirmation(value);
    const input: ScopeInput = { ...command, signerGrantId: command.expected.signerGrantId };
    const payloadHash = digest(command.expected);
    return run(headers, input.taxFilingCaseId, true, async context => {
      const selected = await current(context, input, command.expected.reviewRevision);
      const [previous] = await context.transaction.select().from(identityPracticeAuthorizationCommand)
        .where(and(eq(identityPracticeAuthorizationCommand.actorUserId, context.actor.userId), eq(identityPracticeAuthorizationCommand.requestId, command.requestId)));
      let saved: Saved;
      let newConfirmation: PracticeAuthorizationExpected | undefined;
      if (previous) {
        if (previous.payloadHash !== payloadHash) changed('REQUEST_KEY_REUSED');
        const [retained] = await context.transaction.select().from(identityPracticeAuthorization)
          .where(and(eq(identityPracticeAuthorization.id, previous.authorizationId), eq(identityPracticeAuthorization.actorUserId, context.actor.userId),
            eq(identityPracticeAuthorization.taxFilingCaseId, input.taxFilingCaseId), eq(identityPracticeAuthorization.taxpayerSubjectId, input.taxpayerSubjectId)));
        if (!retained) throw new Error('A retained practice acknowledgement is unavailable.');
        saved = retained;
      } else {
        if (!selected.expected || JSON.stringify(selected.expected) !== JSON.stringify(command.expected)) changed('PRACTICE_AUTHORIZATION_CHANGED');
        const [existing] = await context.transaction.select().from(identityPracticeAuthorization)
          .where(and(eq(identityPracticeAuthorization.taxFilingCaseId, input.taxFilingCaseId),
            eq(identityPracticeAuthorization.taxpayerSubjectId, input.taxpayerSubjectId), eq(identityPracticeAuthorization.bindingHash, payloadHash))).limit(1);
        if (existing && existing.actorUserId !== context.actor.userId) accessDenied();
        if (existing) saved = existing;
        else {
          newConfirmation = selected.expected;
          await requirePracticeVerification(context, newConfirmation);
          const [inserted] = await context.transaction.insert(identityPracticeAuthorization).values({ taxFilingCaseId: input.taxFilingCaseId,
            taxYear: selected.expected.taxYear, taxpayerSubjectId: input.taxpayerSubjectId, signerGrantId: input.signerGrantId,
            actorUserId: context.actor.userId, actorSessionId: context.actor.sessionId, firstRequestId: command.requestId,
            bindingHash: payloadHash, expected: selected.expected, kind: 'practice-only', identityProofing: 'not-performed', signature: 'not-created' })
            .onConflictDoNothing().returning();
          // Another Case can use this account's request ID while holding a
          // different Case lock. The unique first-request key must produce the
          // same conflict response as the command alias, never a partial save.
          if (!inserted) changed('REQUEST_KEY_REUSED');
          saved = inserted;
        }
        const [recorded] = await context.transaction.insert(identityPracticeAuthorizationCommand).values({ actorUserId: context.actor.userId,
          requestId: command.requestId, payloadHash, authorizationId: saved.id }).onConflictDoNothing().returning();
        if (!recorded) {
          const [raced] = await context.transaction.select().from(identityPracticeAuthorizationCommand).where(and(
            eq(identityPracticeAuthorizationCommand.actorUserId, context.actor.userId),
            eq(identityPracticeAuthorizationCommand.requestId, command.requestId)));
          if (!raced || raced.payloadHash !== payloadHash || raced.authorizationId !== saved.id) changed('REQUEST_KEY_REUSED');
        }
      }
      if (saved.bindingHash !== payloadHash) throw new Error('Invalid retained practice request binding.');
      const result = { requestId: command.requestId, receipt: receipt(saved), status: await status(context, input, selected) };
      if (newConfirmation) await requirePracticeVerification(context, newConfirmation);
      await assertCurrent(context, input, selected, command.expected.reviewRevision);
      return result;
    });
  }
  return { readOwnPracticeAuthorization, readOwnPracticeAuthorizationEntry,
    saveFilingDetails: quiz?.collectDetails ? saveFilingDetails : undefined,
    acknowledgePracticeReview, answerPracticeQuiz, withOwnPracticeAuthorizationArtifact,
    withOwnPracticeSigningRequest, confirmOwnPracticeAuthorization };
}
