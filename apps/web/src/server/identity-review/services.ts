import 'server-only';

import { createHmac } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { user } from '../../database/authentication';
import {
  identityReviewSubject as subjects, identityReviewCaseAssociation as associations,
  identityReviewInput as inputs, identityReviewEvidenceVersion as evidence,
  identityReviewSubmission as submissions, identityReviewReviewerGrant as grants,
  identityReviewClaim as claims, identityReviewDecision as decisions,
  identityReviewCommand as commands, identityReviewEvent as events,
} from '../../database/identity-review';
import { taxFilingCase, taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import { workspaceMembership } from '../../database/staff-workspace';
import type { IdentityStatusResult } from '../../features/client-identity/contracts';
import { getDatabase } from '../database';
import { resolveCurrentSession, type CurrentSessionBinding } from '../authentication/current-session';
import { selectAccountSessionPolicy } from '../authentication/account-session-policy';
import { lockResourceSessionAccess, recheckSessionAccess } from '../authentication/session-access';
import { lockActiveMembershipForRead, recheckWorkspaceMembership } from '../staff-workspace/access';
import { lockActor, type ActorContext, type TaxFilingCaseTransaction } from '../tax-filing-cases/transactions';
import { unavailableIdentityCustody, type IdentityEvidenceCustody, type ReadyIdentityArtifact } from './custody';
import { fail, fields, id, identityOperationFailed, revision, text } from './errors';
import { inputRevisionDecision, uploadStartDecision, uploadCompletionDecision } from './policy';
import type { IdentityApprovalContext, IdentityUploadIntent } from './contracts';

type Subject = typeof subjects.$inferSelect;
type Submission = typeof submissions.$inferSelect;
type Evidence = typeof evidence.$inferSelect;
type Decision = typeof decisions.$inferSelect;
type ReviewerGrant = typeof grants.$inferSelect;
type Claim = typeof claims.$inferSelect;
type ExpectedViewer = { userId: string; sessionId: string };
type Filing = typeof taxFilingCase.$inferSelect;
type Context = ActorContext & { filing: Filing; assertAccess(): Promise<void>; reviewer?: {
  grant: ReviewerGrant; membershipRevision: number;
} };
const purpose = 'document_collection' as const;
const reviewQueueLimit = 50;

export type IdentityReviewQueueItem = Readonly<{
  taxFilingCaseId: string; taxYear: number; taxpayerSubjectId: string;
  submissionId: string; inputRevision: number; submissionRevision: number;
  submittedAt: string; claim: null | { id: string; revision: number; mine: boolean };
}>;
export type IdentityReviewQueue = { viewerUserId: string; items: IdentityReviewQueueItem[]; hasMore: boolean };

/** No native credential, identity or role is injectable through a request. The
 * optional custody dependency supports the eventual tested private vault and
 * isolated synthetic fixtures; the mounted application uses the closed adapter. */
export function createIdentityReviewService(options: {
  custody?: IdentityEvidenceCustody;
  receiptSecret?: () => string | undefined;
} = {}) {
  const custody = options.custody ?? unavailableIdentityCustody;

  async function collectionReady(): Promise<boolean> {
    const ready = await custody.readiness();
    return ready.ready === true && typeof ready.policyVersion === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(ready.policyVersion);
  }
  async function requireCollection() {
    if (!await collectionReady()) fail('IDENTITY_COLLECTION_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  }
  function hash(value: unknown) {
    const secret = (options.receiptSecret ?? (() => process.env.BETTER_AUTH_SECRET))();
    if (!secret || secret.length < 32) fail('IDENTITY_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
    // Keyed to avoid an offline birthday/name dictionary from a command digest.
    return createHmac('sha256', secret).update('identity-review.v1\0').update(JSON.stringify(value)).digest('hex');
  }
  async function assertReviewer(actor: ActorContext) {
    const membership = await recheckWorkspaceMembership(actor.transaction, actor.actor, true);
    // The actor user SHARE/NO KEY UPDATE lock protects grant writers. Runtime
    // needs no grant UPDATE privilege merely for SELECT FOR SHARE.
    const [grant] = await actor.transaction.select().from(grants).where(and(
      eq(grants.userId, actor.actor.userId), isNull(grants.revokedAt),
      eq(grants.membershipRevision, membership.revision),
    ));
    if (!grant) fail('FORBIDDEN');
    return { grant, membershipRevision: membership.revision };
  }
  async function ownCase(actor: ActorContext, filing: Filing) {
    const [membership] = await actor.transaction.select({ id: taxFilingCaseClientAccess.userId })
      .from(taxFilingCaseClientAccess).where(and(
        eq(taxFilingCaseClientAccess.taxFilingCaseId, filing.id),
        eq(taxFilingCaseClientAccess.userId, actor.actor.userId), isNull(taxFilingCaseClientAccess.revokedAt),
      ));
    if (!membership || filing.createdByUserId !== actor.actor.userId) fail('FORBIDDEN');
  }
  async function noOwnCase(actor: ActorContext, filing: Filing) {
    if (filing.createdByUserId === actor.actor.userId) fail('FORBIDDEN');
    // Deliberately include revoked client rows and all subjects. A removed
    // membership or a spouse's submission cannot erase this conflict.
    const [client] = await actor.transaction.select({ id: taxFilingCaseClientAccess.userId })
      .from(taxFilingCaseClientAccess).where(and(eq(taxFilingCaseClientAccess.taxFilingCaseId, filing.id), eq(taxFilingCaseClientAccess.userId, actor.actor.userId)));
    const [retained] = await actor.transaction.select({ id: associations.userId }).from(associations)
      .where(and(eq(associations.taxFilingCaseId, filing.id), eq(associations.userId, actor.actor.userId)));
    const [taxpayer] = await actor.transaction.select({ id: subjects.id }).from(subjects)
      .where(and(eq(subjects.taxFilingCaseId, filing.id), eq(subjects.taxpayerUserId, actor.actor.userId)));
    if (client || retained || taxpayer) fail('FORBIDDEN');
  }
  async function actor(transaction: TaxFilingCaseTransaction, binding: CurrentSessionBinding, write: boolean) {
    await transaction.execute(sql`SET LOCAL lock_timeout = '5s'`);
    await transaction.execute(sql`SET LOCAL statement_timeout = '10s'`);
    const [account] = await transaction.select({ id: user.id }).from(user).where(eq(user.id, binding.userId))
      .for(write ? 'no key update' : 'share');
    if (!account) fail('UNAUTHORIZED', 'UNAUTHORIZED');
    return lockActor(transaction, binding, [], { recheckResourceAccess: async (connection, current) => {
      const policy = await selectAccountSessionPolicy(connection, current.userId);
      await recheckSessionAccess(connection, current, { policy, action: 'resource' });
    } });
  }
  function expectedViewer(value: unknown): ExpectedViewer {
    const input = fields(value, ['userId', 'sessionId']);
    const userId = text(input.userId, 256), sessionId = text(input.sessionId, 512);
    if (input.userId !== userId || input.sessionId !== sessionId) fail('INVALID_REQUEST', 'BAD_REQUEST');
    return { userId, sessionId };
  }
  async function run<T>(headers: Headers, caseId: string, write: boolean, reviewer: boolean, work: (context: Context) => Promise<T>, expected?: ExpectedViewer): Promise<T> {
    try {
      const binding = await resolveCurrentSession(new Headers(headers));
      if (expected && (binding.userId !== expected.userId || binding.sessionId !== expected.sessionId)) fail('FORBIDDEN');
      return await getDatabase().transaction(async transaction => {
        const current = await actor(transaction, binding, write);
        // Workspace/grant locks precede the case; never enter a case wrapper
        // after acquiring an identity row, nor discover earlier locks late.
        const eligibility = reviewer ? await assertReviewer(current) : undefined;
        const [filing] = await transaction.select().from(taxFilingCase).where(eq(taxFilingCase.id, caseId)).for(write ? 'update' : 'share');
        await current.assertSessionAccess();
        if (!filing) fail('FORBIDDEN');
        const context: Context = { ...current, filing, reviewer: eligibility,
          async assertAccess() {
            await current.assertSessionAccess();
            if (reviewer) {
              const next = await assertReviewer(current);
              if (next.grant.id !== eligibility?.grant.id || next.grant.revision !== eligibility.grant.revision
                || next.membershipRevision !== eligibility.membershipRevision) fail('FORBIDDEN');
              await noOwnCase(current, filing);
            } else await ownCase(current, filing);
          },
        };
        await context.assertAccess();
        const result = await work(context);
        await context.assertAccess();
        return result;
      }, { isolationLevel: 'read committed' });
    } catch (error) { identityOperationFailed(error); }
  }
  async function readSubject(context: Context, subjectId?: string) {
    const [subject] = await context.transaction.select().from(subjects).where(and(
      eq(subjects.taxFilingCaseId, context.filing.id), eq(subjects.purpose, purpose),
      subjectId ? eq(subjects.id, subjectId) : eq(subjects.taxpayerUserId, context.actor.userId),
    )).for('share');
    if (subjectId && !subject) fail('FORBIDDEN');
    if (!context.reviewer && subject && subject.taxpayerUserId !== context.actor.userId) fail('FORBIDDEN');
    await context.assertAccess();
    return subject;
  }
  async function currentSubmission(context: Context, subject: Subject) {
    const [submission] = await context.transaction.select().from(submissions)
      .where(eq(submissions.taxpayerSubjectId, subject.id)).orderBy(desc(submissions.submissionRevision)).limit(1);
    if (!submission || submission.inputRevision !== subject.currentInputRevision) return undefined;
    if (submission.taxFilingCaseId !== context.filing.id || submission.purpose !== purpose) fail('IDENTITY_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
    return submission;
  }
  async function decision(context: Context, submission: Submission): Promise<Decision | undefined> {
    const [row] = await context.transaction.select().from(decisions).where(eq(decisions.submissionId, submission.id));
    return row;
  }
  async function status(context: Context): Promise<IdentityStatusResult> {
    const subject = await readSubject(context);
    const submission = subject ? await currentSubmission(context, subject) : undefined;
    const reviewed = submission ? await decision(context, submission) : undefined;
    await context.assertAccess();
    return {
      viewerUserId: context.actor.userId, taxFilingCaseId: context.filing.id, taxYear: context.filing.taxYear,
      subjectId: subject?.id ?? null, inputRevision: subject?.currentInputRevision ?? 0,
      state: !submission ? 'not-submitted' : reviewed?.outcome === 'approved' ? 'approved'
        : reviewed?.outcome === 'changes-requested' ? 'corrections-requested' : 'pending',
      submission: submission ? { id: submission.id, revision: submission.submissionRevision,
        submittedAt: submission.submittedAt.toISOString(), correctionReason: reviewed?.outcome === 'changes-requested' ? reviewed.clientMessage : null } : null,
      collectionEnabled: await collectionReady(),
      // This application has no configured tax-document custody adapter. A
      // historical identity approval alone never advertises an available upload.
      taxDocumentUploadEnabled: false,
    };
  }
  async function audit(context: Context, requestId: string, action: typeof events.$inferInsert['action'], subject: Subject, resourceId: string, value: number, before?: number) {
    await context.transaction.insert(events).values({ actorUserId: context.actor.userId, actorSessionId: context.actor.sessionId,
      requestId, action, taxFilingCaseId: context.filing.id, taxpayerSubjectId: subject.id, resourceId,
      revision: value, previousRevision: before ?? null });
  }
  async function replay(context: Context, requestId: string, operation: typeof commands.$inferInsert['operation'], payloadHash: string) {
    await context.assertAccess();
    const [receipt] = await context.transaction.select().from(commands).where(and(eq(commands.actorUserId, context.actor.userId), eq(commands.requestId, requestId)));
    if (!receipt) return undefined;
    if (receipt.operation !== operation || receipt.payloadHash !== payloadHash) fail('REQUEST_KEY_REUSED', 'CONFLICT');
    return receipt;
  }
  async function receipt(context: Context, requestId: string, operation: typeof commands.$inferInsert['operation'], payloadHash: string, resourceId: string, resultRevision: number) {
    await context.transaction.insert(commands).values({ actorUserId: context.actor.userId, requestId, operation, payloadHash, resultResourceId: resourceId, resultRevision });
  }
  async function safeArtifact(context: Context, subject: Subject, submission: Submission): Promise<Evidence> {
    const ready = await custody.readiness();
    if (ready.ready !== true || ready.policyVersion !== submission.policyVersion) fail('IDENTITY_COLLECTION_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
    const [version] = await context.transaction.select().from(evidence).where(eq(evidence.id, submission.evidenceVersionId));
    if (!version || version.taxFilingCaseId !== context.filing.id || version.taxpayerSubjectId !== subject.id
      || version.inputRevision !== subject.currentInputRevision || version.policyVersion !== submission.policyVersion
      || version.purpose !== purpose || version.custodyState !== 'active' || version.retentionState !== 'active' || version.safetyState !== 'safe') fail('IDENTITY_COLLECTION_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
    const inspected = await custody.inspect({ taxFilingCaseId: context.filing.id, taxpayerSubjectId: subject.id,
      inputRevision: subject.currentInputRevision, uploaderUserId: version.createdByUserId!, purpose }, version);
    assertArtifact(inspected, { taxFilingCaseId: context.filing.id, taxpayerSubjectId: subject.id,
      inputRevision: subject.currentInputRevision, uploaderUserId: version.createdByUserId!, purpose }, version);
    if (inspected!.sha256 !== version.sha256 || inspected!.contentType !== version.contentType || inspected!.sizeBytes !== version.sizeBytes
      || inspected!.policyVersion !== version.policyVersion) fail('IDENTITY_CHANGED', 'CONFLICT');
    const current = await custody.readiness();
    if (current.ready !== true || current.policyVersion !== version.policyVersion) fail('IDENTITY_COLLECTION_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
    await context.assertAccess();
    return version;
  }
  function assertArtifact(artifact: ReadyIdentityArtifact | null, binding: {
    taxFilingCaseId: string; taxpayerSubjectId: string; inputRevision: number; uploaderUserId: string; purpose: typeof purpose;
  }, reference: { artifactId: string; artifactVersion: string }) {
    if (!artifact || Object.entries(binding).some(([key, value]) => artifact[key as keyof ReadyIdentityArtifact] !== value)
      || artifact.artifactId !== reference.artifactId || artifact.artifactVersion !== reference.artifactVersion
      || !/^[a-f0-9]{64}$/.test(artifact.sha256) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(artifact.policyVersion)
      || !Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes <= 0
      || !artifact.contentType || artifact.contentType.length > 128) fail('IDENTITY_COLLECTION_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  }

  async function readOwnIdentityAccess(headers: Headers, value: unknown) {
    const input = fields(value, ['taxFilingCaseId']);
    return run(headers, id(input.taxFilingCaseId), false, false, status);
  }
  async function bindOwnTaxpayer(headers: Headers, value: unknown) {
    await requireCollection();
    const input = fields(value, ['taxFilingCaseId', 'requestId', 'expectedViewer', 'bindSelf']);
    if (input.bindSelf !== true) fail('INVALID_REQUEST', 'BAD_REQUEST');
    const caseId = id(input.taxFilingCaseId), requestId = id(input.requestId), expected = expectedViewer(input.expectedViewer);
    const payloadHash = hash(['bind-self', caseId, expected]);
    return run(headers, caseId, true, false, async context => {
      await requireCollection();
      const prior = await replay(context, requestId, 'bind-self', payloadHash);
      let subject = await readSubject(context);
      if (prior && (!subject || subject.id !== prior.resultResourceId)) fail('IDENTITY_CHANGED', 'CONFLICT');
      if (!subject) {
        [subject] = await context.transaction.insert(subjects).values({ taxFilingCaseId: caseId,
          taxpayerUserId: context.actor.userId, createdByUserId: context.actor.userId }).returning();
        await context.transaction.insert(associations).values({ taxFilingCaseId: caseId, userId: context.actor.userId,
          kind: 'taxpayer', recordedByUserId: context.actor.userId }).onConflictDoNothing();
        await audit(context, requestId, 'subject.bound', subject, subject.id, subject.revision);
      }
      if (!prior) await receipt(context, requestId, 'bind-self', payloadHash, subject.id, subject.revision);
      await requireCollection();
      return { ...await status(context), acknowledgement: { subjectId: subject.id, revision: prior?.resultRevision ?? subject.revision } };
    }, expected);
  }
  async function submitOwnIdentity(headers: Headers, value: unknown) {
    // Check readiness BEFORE parsing or accepting personal input; the mounted
    // transport also rejects the body before consuming it while disabled.
    await requireCollection();
    const input = fields(value, ['taxFilingCaseId', 'taxpayerSubjectId', 'requestId', 'expectedViewer', 'expectedRevision', 'dateOfBirth', 'artifactId', 'artifactVersion', 'bindSelf']);
    if (input.bindSelf !== true) fail('INVALID_REQUEST', 'BAD_REQUEST');
    const caseId = id(input.taxFilingCaseId), requestId = id(input.requestId), artifactId = id(input.artifactId);
    const expectedRevision = revision(input.expectedRevision, true);
    if (typeof input.artifactVersion !== 'string' || !input.artifactVersion.trim()
      || !input.artifactVersion.isWellFormed() || /\p{Cc}/u.test(input.artifactVersion)
      || Buffer.byteLength(input.artifactVersion) > 1024) fail('INVALID_REQUEST', 'BAD_REQUEST');
    const artifactVersion = input.artifactVersion; // Opaque exact version: never normalize it.
    const subjectId = id(input.taxpayerSubjectId), expected = expectedViewer(input.expectedViewer);
    if (typeof input.dateOfBirth !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.dateOfBirth)) fail('INVALID_REQUEST', 'BAD_REQUEST');
    const dateOfBirth = input.dateOfBirth;
    const calendar = new Date(`${dateOfBirth}T00:00:00Z`);
    if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== dateOfBirth || dateOfBirth < '0001-01-01') fail('INVALID_REQUEST', 'BAD_REQUEST');
    const payloadHash = hash(['submit', caseId, subjectId, expected, expectedRevision, dateOfBirth, artifactId, artifactVersion, true]);
    return run(headers, caseId, true, false, async context => {
      await requireCollection();
      const previous = await replay(context, requestId, 'submit', payloadHash);
      if (previous) return { ...await status(context), acknowledgement: { submissionId: previous.resultResourceId, revision: previous.resultRevision } };
      const subject = (await readSubject(context, subjectId))!;
      if (subject.currentInputRevision !== expectedRevision) fail('IDENTITY_CHANGED', 'CONFLICT');
      const [clock] = await context.transaction.select({ today: sql<string>`to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD')` }).from(user).where(eq(user.id, context.actor.userId));
      if (!clock || dateOfBirth > clock.today) fail('INVALID_REQUEST', 'BAD_REQUEST');
      const [account] = await context.transaction.select({ name: user.name }).from(user).where(eq(user.id, context.actor.userId));
      const legalName = text(account?.name, 1024); // Account names stay read-only.
      if (/\p{Cc}/u.test(legalName)) fail('INVALID_REQUEST', 'BAD_REQUEST');
      const next = subject.currentInputRevision + 1;
      revision(next);
      const [accepted] = await context.transaction.select({ id: decisions.id }).from(decisions)
        .where(and(eq(decisions.taxpayerSubjectId, subject.id), eq(decisions.outcome, 'approved'))).limit(1);
      const readiness = await custody.readiness();
      const canRevise = inputRevisionDecision({ policy: { policyVersion: readiness.policyVersion,
        custodyActive: readiness.ready, retentionActive: readiness.ready, fileSafetyActive: readiness.ready },
      currentSession: true, canManageSubject: true, currentInputRevision: subject.currentInputRevision,
      nextInputRevision: next, hasApprovedHistory: Boolean(accepted), correctionRequested: false });
      // Post-approval name/DOB changes require the separately controlled
      // affected-scope correction writer. This endpoint cannot bypass it.
      if (!canRevise.allowed) fail('IDENTITY_CHANGED', 'CONFLICT');
      const binding = { taxFilingCaseId: caseId, taxpayerSubjectId: subject.id, inputRevision: next,
        uploaderUserId: context.actor.userId, purpose };
      const inspected = await custody.inspect(binding, { artifactId, artifactVersion });
      assertArtifact(inspected, binding, { artifactId, artifactVersion });
      const active = await custody.readiness();
      if (active.ready !== true || active.policyVersion !== inspected!.policyVersion) fail('IDENTITY_COLLECTION_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
      await context.assertAccess();
      await context.transaction.insert(inputs).values({ taxpayerSubjectId: subject.id, taxFilingCaseId: caseId,
        inputRevision: next, legalName, dateOfBirth, createdByUserId: context.actor.userId });
      const [version] = await context.transaction.insert(evidence).values({ taxFilingCaseId: caseId,
        taxpayerSubjectId: subject.id, inputRevision: next, artifactId, artifactVersion, policyVersion: inspected!.policyVersion,
        sha256: inspected!.sha256, contentType: inspected!.contentType, sizeBytes: inspected!.sizeBytes,
        custodyState: 'active', retentionState: 'active', safetyState: 'safe', createdByUserId: context.actor.userId }).returning();
      const [prior] = await context.transaction.select().from(submissions).where(eq(submissions.taxpayerSubjectId, subject.id))
        .orderBy(desc(submissions.submissionRevision)).limit(1);
      const submissionRevision = (prior?.submissionRevision ?? 0) + 1;
      revision(submissionRevision);
      const [submitted] = await context.transaction.insert(submissions).values({ taxFilingCaseId: caseId,
        taxpayerSubjectId: subject.id, inputRevision: next, submissionRevision, evidenceVersionId: version.id,
        policyVersion: inspected!.policyVersion, submittedByUserId: context.actor.userId }).returning();
      if (prior) await context.transaction.update(claims).set({ endedAt: sql`clock_timestamp()`, endedByUserId: context.actor.userId,
        endReason: 'superseded', revision: sql`${claims.revision} + 1` }).where(and(eq(claims.submissionId, prior.id), isNull(claims.endedAt)));
      const [updated] = await context.transaction.update(subjects).set({ currentInputRevision: next,
        revision: subject.revision + 1, updatedAt: sql`clock_timestamp()` }).where(and(eq(subjects.id, subject.id), eq(subjects.revision, subject.revision))).returning();
      if (!updated) fail('IDENTITY_CHANGED', 'CONFLICT');
      await audit(context, requestId, 'input.revised', updated, subject.id, next, subject.currentInputRevision || undefined);
      await audit(context, requestId, 'evidence.recorded', updated, version.id, version.revision);
      await audit(context, requestId, 'submission.created', updated, submitted.id, submitted.submissionRevision);
      await receipt(context, requestId, 'submit', payloadHash, submitted.id, submitted.submissionRevision);
      await safeArtifact(context, updated, submitted);
      return { ...await status(context), acknowledgement: { submissionId: submitted.id, revision: submitted.submissionRevision } };
    }, expected);
  }

  async function reviewTarget(context: Context, taxpayerSubjectId: string, submissionId: string, expected: number) {
    const subject = (await readSubject(context, taxpayerSubjectId))!;
    const submission = await currentSubmission(context, subject);
    if (!submission || submission.id !== submissionId || submission.submissionRevision !== expected) fail('IDENTITY_CHANGED', 'CONFLICT');
    return { subject, submission };
  }
  async function currentClaim(context: Context, submission: Submission): Promise<Claim | undefined> {
    const [claim] = await context.transaction.select().from(claims).where(and(eq(claims.submissionId, submission.id), isNull(claims.endedAt)));
    return claim;
  }
  function queueItem(context: Context, subject: Subject, submission: Submission, claim?: Claim): IdentityReviewQueueItem {
    return { taxFilingCaseId: context.filing.id, taxYear: context.filing.taxYear, taxpayerSubjectId: subject.id,
      submissionId: submission.id, inputRevision: submission.inputRevision, submissionRevision: submission.submissionRevision,
      submittedAt: submission.submittedAt.toISOString(), claim: claim ? { id: claim.id, revision: claim.revision, mine: claim.reviewerUserId === context.actor.userId } : null };
  }
  function reviewerMayReviewCase(userId: string) {
    // Any retained link to any taxpayer on the case disqualifies the reviewer.
    return sql`
      ${taxFilingCase.createdByUserId} <> ${userId}
      AND NOT EXISTS (SELECT 1 FROM ${taxFilingCaseClientAccess} c WHERE c.tax_filing_case_id = ${taxFilingCase.id} AND c.user_id = ${userId})
      AND NOT EXISTS (SELECT 1 FROM ${associations} a WHERE a.tax_filing_case_id = ${taxFilingCase.id} AND a.user_id = ${userId})
      AND NOT EXISTS (SELECT 1 FROM ${subjects} s WHERE s.tax_filing_case_id = ${taxFilingCase.id} AND s.taxpayer_user_id = ${userId})
    `;
  }
  const currentPendingSubmission = sql`
    ${submissions.inputRevision} = ${subjects.currentInputRevision}
    AND NOT EXISTS (SELECT 1 FROM ${submissions} later WHERE later.taxpayer_subject_id = ${submissions.taxpayerSubjectId}
      AND later.submission_revision > ${submissions.submissionRevision})
    AND NOT EXISTS (SELECT 1 FROM ${decisions} WHERE ${decisions.submissionId} = ${submissions.id})
  `;

  async function listIdentityReviews(headers: Headers): Promise<IdentityReviewQueue> {
    try {
      const binding = await resolveCurrentSession(new Headers(headers));
      return await getDatabase().transaction(async transaction => {
        await transaction.execute(sql`SELECT set_config('lock_timeout', '5s', true),
          set_config('statement_timeout', '10s', true)`);
        const [account] = await transaction.select({ id: user.id }).from(user)
          .where(eq(user.id, binding.userId)).for('share');
        if (!account) fail('UNAUTHORIZED', 'UNAUTHORIZED');
        const session = await lockResourceSessionAccess(transaction, binding, selectAccountSessionPolicy);
        await session.assertCurrent();
        const membership = await lockActiveMembershipForRead(transaction, binding.userId);
        if (membership.role !== 'admin') fail('FORBIDDEN');
        const [grant] = await transaction.select({ id: grants.id, revision: grants.revision }).from(grants).where(and(
          eq(grants.userId, binding.userId), eq(grants.membershipRevision, membership.revision), isNull(grants.revokedAt),
        ));
        if (!grant) fail('FORBIDDEN');

        // The user and membership locks serialize approved permission writers.
        // Check the exact grant and Admin generation with the fresh session clock.
        const currentReviewer = sql<boolean>`EXISTS (
          SELECT 1 FROM ${grants} JOIN ${workspaceMembership} ON ${workspaceMembership.userId} = ${grants.userId}
          WHERE ${grants.id} = ${grant.id} AND ${grants.userId} = ${binding.userId}
            AND ${grants.revision} = ${grant.revision} AND ${grants.revokedAt} IS NULL
            AND ${workspaceMembership.revision} = ${membership.revision} AND ${grants.membershipRevision} = ${workspaceMembership.revision}
            AND ${workspaceMembership.role} = 'admin' AND ${workspaceMembership.state} = 'active'
        )`;
        const mayReview = reviewerMayReviewCase(binding.userId);
        const { rows: [page] } = await transaction.execute<{ candidate_ids: string[]; locked_ids: string[] }>(sql`
          WITH candidates AS MATERIALIZED (
            SELECT ${taxFilingCase.id} AS id FROM ${taxFilingCase}
            WHERE ${mayReview} AND EXISTS (
              SELECT 1 FROM ${subjects} JOIN ${submissions} ON ${submissions.taxpayerSubjectId} = ${subjects.id}
              WHERE ${subjects.taxFilingCaseId} = ${taxFilingCase.id} AND ${currentPendingSubmission}
            )
            ORDER BY ${taxFilingCase.id} LIMIT ${reviewQueueLimit + 1}
          ), locked AS MATERIALIZED (
            SELECT ${taxFilingCase.id} AS id FROM ${taxFilingCase}
            JOIN (SELECT id FROM candidates ORDER BY id LIMIT ${reviewQueueLimit}) selected ON selected.id = ${taxFilingCase.id}
            ORDER BY ${taxFilingCase.id} FOR SHARE OF ${taxFilingCase}
          )
          SELECT ARRAY(SELECT id FROM candidates ORDER BY id) AS candidate_ids,
            ARRAY(SELECT id FROM locked ORDER BY id) AS locked_ids
        `);
        const selected = page.candidate_ids.slice(0, reviewQueueLimit);
        // Use a new READ COMMITTED snapshot after the ordered Case locks. A
        // newly conflicted selected case rejects the whole page, even without a visible item.
        await session.assertCurrent(selected.length ? sql<boolean>`${currentReviewer} AND NOT EXISTS (
          SELECT 1 FROM ${taxFilingCase} WHERE ${inArray(taxFilingCase.id, selected)} AND NOT (${mayReview})
        )` : currentReviewer);
        if (selected.length !== page.locked_ids.length || selected.some((id, index) => id !== page.locked_ids[index])) {
          fail('IDENTITY_CHANGED', 'CONFLICT');
        }
        if (!selected.length) return { viewerUserId: binding.userId, items: [], hasMore: false };

        const rows = await transaction.select({
          taxFilingCaseId: taxFilingCase.id, taxYear: taxFilingCase.taxYear, taxpayerSubjectId: subjects.id,
          submissionId: submissions.id, inputRevision: submissions.inputRevision, submissionRevision: submissions.submissionRevision,
          submittedAt: submissions.submittedAt, claim: { id: claims.id, revision: claims.revision, reviewerUserId: claims.reviewerUserId },
        }).from(taxFilingCase)
          .innerJoin(subjects, eq(subjects.taxFilingCaseId, taxFilingCase.id))
          .innerJoin(submissions, eq(submissions.taxpayerSubjectId, subjects.id))
          .leftJoin(claims, and(eq(claims.submissionId, submissions.id), isNull(claims.endedAt)))
          .where(and(inArray(taxFilingCase.id, selected), currentPendingSubmission))
          .orderBy(asc(taxFilingCase.id), asc(subjects.id)).limit(reviewQueueLimit + 1);
        const items = rows.slice(0, reviewQueueLimit).map(({ submittedAt, claim, ...item }) => ({
          ...item, submittedAt: submittedAt.toISOString(),
          claim: claim ? { id: claim.id, revision: claim.revision, mine: claim.reviewerUserId === binding.userId } : null,
        }));
        const extra = page.candidate_ids[reviewQueueLimit];
        // The extra case is never locked or projected. Check its eligibility
        // again before its presence can affect the pagination hint.
        const [extraAllowed] = extra ? await transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
          .where(and(eq(taxFilingCase.id, extra), mayReview)).limit(1) : [];
        await session.assertCurrent(currentReviewer);
        return { viewerUserId: binding.userId, items, hasMore: Boolean(extraAllowed) || rows.length > reviewQueueLimit };
      }, { isolationLevel: 'read committed' });
    } catch (error) { identityOperationFailed(error); }
  }
  async function readIdentityReview(headers: Headers, value: unknown) {
    const input = fields(value, ['taxFilingCaseId', 'taxpayerSubjectId', 'submissionId', 'expectedRevision', 'expectedViewer']);
    return run(headers, id(input.taxFilingCaseId), false, true, async context => {
      const { subject, submission } = await reviewTarget(context, id(input.taxpayerSubjectId), id(input.submissionId), revision(input.expectedRevision));
      const version = await safeArtifact(context, subject, submission);
      const [snapshot] = await context.transaction.select().from(inputs).where(and(eq(inputs.taxpayerSubjectId, subject.id), eq(inputs.inputRevision, submission.inputRevision)));
      if (!snapshot) fail('IDENTITY_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
      const claim = await currentClaim(context, submission), reviewed = await decision(context, submission);
      await safeArtifact(context, subject, submission);
      return { viewerUserId: context.actor.userId, item: queueItem(context, subject, submission, claim),
        legalName: snapshot.legalName, dateOfBirth: snapshot.dateOfBirth,
        evidenceVersionId: version.id, decision: reviewed?.outcome ?? null };
    }, expectedViewer(input.expectedViewer));
  }
  async function claimIdentityReview(headers: Headers, value: unknown) {
    const input = fields(value, ['taxFilingCaseId', 'taxpayerSubjectId', 'submissionId', 'expectedRevision', 'requestId', 'expectedViewer']);
    const caseId = id(input.taxFilingCaseId), subjectId = id(input.taxpayerSubjectId), submissionId = id(input.submissionId), requestId = id(input.requestId), expected = revision(input.expectedRevision);
    const viewer = expectedViewer(input.expectedViewer);
    const payloadHash = hash(['claim', caseId, subjectId, submissionId, expected, viewer]);
    return run(headers, caseId, true, true, async context => {
      const prior = await replay(context, requestId, 'claim', payloadHash);
      if (prior) return { viewerUserId: context.actor.userId, acknowledgement: { claimId: prior.resultResourceId, revision: prior.resultRevision } };
      const { subject, submission } = await reviewTarget(context, subjectId, submissionId, expected);
      if (await decision(context, submission) || await currentClaim(context, submission)) fail('IDENTITY_CHANGED', 'CONFLICT');
      const grant = context.reviewer!.grant;
      const [claim] = await context.transaction.insert(claims).values({ submissionId, submissionRevision: submission.submissionRevision,
        inputRevision: submission.inputRevision, reviewerUserId: context.actor.userId, reviewerGrantId: grant.id, reviewerGrantRevision: grant.revision }).returning();
      await audit(context, requestId, 'review.claimed', subject, claim.id, claim.revision);
      await receipt(context, requestId, 'claim', payloadHash, claim.id, claim.revision);
      return { viewerUserId: context.actor.userId, acknowledgement: { claimId: claim.id, revision: claim.revision } };
    }, viewer);
  }
  async function decideIdentityReview(headers: Headers, value: unknown) {
    const input = fields(value, ['taxFilingCaseId', 'taxpayerSubjectId', 'submissionId', 'expectedRevision', 'claimId', 'claimRevision', 'requestId', 'outcome', 'clientMessage', 'governmentPhotoIdCurrent', 'nameAndDateOfBirthMatch', 'expectedViewer']);
    const caseId = id(input.taxFilingCaseId), subjectId = id(input.taxpayerSubjectId), submissionId = id(input.submissionId), requestId = id(input.requestId);
    const expected = revision(input.expectedRevision), claimId = id(input.claimId), claimRevision = revision(input.claimRevision);
    const outcome = input.outcome;
    if (outcome !== 'approved' && outcome !== 'changes-requested') fail('INVALID_REQUEST', 'BAD_REQUEST');
    const clientMessage = input.clientMessage === null ? null : text(input.clientMessage);
    if (outcome === 'changes-requested' && !clientMessage) fail('INVALID_REQUEST', 'BAD_REQUEST');
    if (outcome === 'approved' && (input.governmentPhotoIdCurrent !== true || input.nameAndDateOfBirthMatch !== true)) fail('INVALID_REQUEST', 'BAD_REQUEST');
    if (outcome === 'changes-requested' && (input.governmentPhotoIdCurrent !== null || input.nameAndDateOfBirthMatch !== null)) fail('INVALID_REQUEST', 'BAD_REQUEST');
    const viewer = expectedViewer(input.expectedViewer);
    const payloadHash = hash(['decide', caseId, subjectId, submissionId, expected, claimId, claimRevision, outcome, clientMessage, input.governmentPhotoIdCurrent, input.nameAndDateOfBirthMatch, viewer]);
    return run(headers, caseId, true, true, async context => {
      const prior = await replay(context, requestId, 'decide', payloadHash);
      if (prior) return { viewerUserId: context.actor.userId, acknowledgement: { decisionId: prior.resultResourceId, revision: prior.resultRevision } };
      const { subject, submission } = await reviewTarget(context, subjectId, submissionId, expected);
      const claim = await currentClaim(context, submission), grant = context.reviewer!.grant;
      if (await decision(context, submission) || !claim || claim.id !== claimId || claim.revision !== claimRevision
        || claim.reviewerUserId !== context.actor.userId || claim.reviewerGrantId !== grant.id || claim.reviewerGrantRevision !== grant.revision) fail('IDENTITY_CHANGED', 'CONFLICT');
      await safeArtifact(context, subject, submission);
      await context.assertAccess();
      const [reviewed] = await context.transaction.insert(decisions).values({ submissionId, submissionRevision: expected,
        inputRevision: submission.inputRevision, taxFilingCaseId: caseId, taxpayerSubjectId: subjectId,
        claimId, claimRevision, reviewerUserId: context.actor.userId, reviewerGrantId: grant.id, reviewerGrantRevision: grant.revision,
        reviewerMembershipRevision: context.reviewer!.membershipRevision, outcome, clientMessage, requestId,
        governmentPhotoIdCurrent: outcome === 'approved' ? true : null, nameAndDateOfBirthMatch: outcome === 'approved' ? true : null }).returning();
      await context.transaction.update(claims).set({ endedAt: sql`clock_timestamp()`, endedByUserId: context.actor.userId,
        endReason: 'decided', revision: claim.revision + 1 }).where(and(eq(claims.id, claimId), eq(claims.revision, claimRevision), isNull(claims.endedAt)));
      await audit(context, requestId, 'review.decided', subject, reviewed.id, expected);
      await receipt(context, requestId, 'decide', payloadHash, reviewed.id, expected);
      await safeArtifact(context, subject, submission);
      return { viewerUserId: context.actor.userId, acknowledgement: { decisionId: reviewed.id, revision: expected } };
    }, viewer);
  }
  async function releaseIdentityReview(headers: Headers, value: unknown) {
    const input = fields(value, ['taxFilingCaseId', 'taxpayerSubjectId', 'submissionId', 'expectedRevision', 'claimId', 'claimRevision', 'requestId', 'expectedViewer']);
    const caseId = id(input.taxFilingCaseId), subjectId = id(input.taxpayerSubjectId), submissionId = id(input.submissionId), requestId = id(input.requestId);
    const expected = revision(input.expectedRevision), claimId = id(input.claimId), claimRevision = revision(input.claimRevision), viewer = expectedViewer(input.expectedViewer);
    const payloadHash = hash(['release-claim', caseId, subjectId, submissionId, expected, claimId, claimRevision, viewer]);
    return run(headers, caseId, true, true, async context => {
      const previous = await replay(context, requestId, 'release-claim', payloadHash);
      if (previous) return { viewerUserId: context.actor.userId, acknowledgement: { claimId: previous.resultResourceId, revision: previous.resultRevision } };
      const { subject, submission } = await reviewTarget(context, subjectId, submissionId, expected);
      const claim = await currentClaim(context, submission), grant = context.reviewer!.grant;
      if (!claim || claim.id !== claimId || claim.revision !== claimRevision || claim.reviewerUserId !== context.actor.userId
        || claim.reviewerGrantId !== grant.id || claim.reviewerGrantRevision !== grant.revision) fail('IDENTITY_CHANGED', 'CONFLICT');
      await context.transaction.update(claims).set({ endedAt: sql`clock_timestamp()`, endedByUserId: context.actor.userId,
        endReason: 'released', revision: claimRevision + 1 }).where(and(eq(claims.id, claimId), eq(claims.revision, claimRevision), isNull(claims.endedAt)));
      await audit(context, requestId, 'review.released', subject, claimId, claimRevision + 1, claimRevision);
      await receipt(context, requestId, 'release-claim', payloadHash, claimId, claimRevision + 1);
      return { viewerUserId: context.actor.userId, acknowledgement: { claimId, revision: claimRevision + 1 } };
    }, viewer);
  }
  /** Actual service/transaction boundary for a private tax-document adapter.
   * Both issuing an intent and completing its exact stored intent enter here.
   * The callback runs under current case/session locks and cannot be authorized
   * by a client-supplied approval flag. No browser route exposes this callback.
   * The document adapter must atomically record its own command/audit/job intent
   * on context.transaction, with durable recovery for external storage effects. */
  async function withApprovedIdentityCollection<T>(headers: Headers, input: {
    taxFilingCaseId: string; taxpayerSubjectId: string; expectedViewer: ExpectedViewer;
    stage: 'issue' | 'complete'; storedIntent?: IdentityUploadIntent;
  }, work: (context: { transaction: TaxFilingCaseTransaction; intent: IdentityUploadIntent }) => Promise<T>): Promise<T> {
    if (input.stage !== 'issue' && input.stage !== 'complete') fail('INVALID_REQUEST', 'BAD_REQUEST');
    const caseId = id(input.taxFilingCaseId), subjectId = id(input.taxpayerSubjectId), viewer = expectedViewer(input.expectedViewer);
    return run(headers, caseId, true, false, async context => {
      const subject = (await readSubject(context, subjectId))!;
      const submission = await currentSubmission(context, subject);
      if (!submission) fail('FORBIDDEN');
      const reviewed = await decision(context, submission);
      if (!reviewed || reviewed.outcome !== 'approved') fail('FORBIDDEN');
      const version = await safeArtifact(context, subject, submission);
      const ready = await custody.readiness();
      const scope = { taxFilingCaseId: caseId, taxYear: context.filing.taxYear, taxpayerSubjectId: subject.id, purpose };
      const policy = { policyVersion: ready.policyVersion, custodyActive: ready.ready, retentionActive: ready.ready, fileSafetyActive: ready.ready };
      const approval: IdentityApprovalContext = { scope, currentInputRevision: subject.currentInputRevision,
        currentSubmissionRevision: submission.submissionRevision, submission: { ...submission, taxYear: context.filing.taxYear },
        evidence: { ...version, taxYear: context.filing.taxYear }, policy, hasIdentityHold: false,
        decision: { ...reviewed, taxYear: context.filing.taxYear, attestation: reviewed.governmentPhotoIdCurrent !== null && reviewed.nameAndDateOfBirthMatch !== null
          ? { governmentPhotoIdCurrent: reviewed.governmentPhotoIdCurrent, nameAndDateOfBirthMatch: reviewed.nameAndDateOfBirthMatch } : null } };
      const upload = { scope, actorUserId: context.actor.userId, currentSession: true, canUpload: true,
        currentInputRevision: subject.currentInputRevision, currentSubmissionRevision: submission.submissionRevision, policy, approval };
      const gate = input.stage === 'issue' ? uploadStartDecision(upload, 'tax_document')
        : input.storedIntent ? uploadCompletionDecision(upload, input.storedIntent) : { allowed: false };
      if (!gate.allowed || (input.stage === 'complete' && input.storedIntent?.purposeOfUpload !== 'tax_document')) fail('FORBIDDEN');
      const intent: IdentityUploadIntent = { ...scope, uploaderUserId: context.actor.userId, purposeOfUpload: 'tax_document',
        inputRevision: subject.currentInputRevision, submissionRevision: submission.submissionRevision, policyVersion: submission.policyVersion };
      const result = await work({ transaction: context.transaction, intent });
      // External work may have taken time; late policy/safety/session failure
      // rolls back protected completion. This is not an external-effect rollback.
      await requireCollection();
      await safeArtifact(context, subject, submission);
      await context.assertAccess();
      return result;
    }, viewer);
  }
  return { collectionReady, readOwnIdentityAccess, bindOwnTaxpayer, submitOwnIdentity, listIdentityReviews,
    readIdentityReview, claimIdentityReview, releaseIdentityReview, decideIdentityReview, withApprovedIdentityCollection };
}

export const identityReviewService = createIdentityReviewService();
