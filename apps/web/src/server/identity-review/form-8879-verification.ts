import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { identityPracticeVerificationEvent as event } from '../../database/identity-practice-verification';
import type { TaxFilingCaseTransaction } from '../tax-filing-cases/transactions';
import { practiceAdultInputDecision, type PracticeAdultInputs } from './policy';
import { simulateModletQuiz } from './modlet-client';
import type { PracticeAnswer, PracticeAuthorizationExpected, PracticeCity, PracticeVerification }
  from '../../features/client-identity/practice-authorization-contracts';

type ExactSigningBinding = Readonly<{
  taxFilingCaseId: string;
  taxYear: number;
  taxpayerSubjectId: string;
  actorUserId: string;
  signerGrantId: string;
  signerGrantRevision: number;
  identityInputRevision: number;
  identitySubjectRevision: number;
  approvalEventId: string;
  returnVersionId: string;
  reviewRevision: number;
  form8879ArtifactVersionId: string;
}>;

type VerificationMode = 'practice' | 'live';
type CheckOutcome = 'matched' | 'mismatch' | 'unavailable';
type CheckReceipt = Readonly<{
  source: string;
  evidenceReference: string;
}>;

type SigningVerificationPolicy = Readonly<{
  mode: VerificationMode;
  version: string;
  recordsSource: string;
  quizSource: string;
  signerProofSource: string;
}>;

type SigningVerificationAttempt = Readonly<{
  id: string;
  binding: ExactSigningBinding;
  actorSessionId: string;
  policyVersion: string;
  openedAt: Date;
  expiresAt: Date;
}>;

type SigningVerificationEvidence = Readonly<{
  mode: VerificationMode;
  attemptId: string;
  binding: ExactSigningBinding;
  actorSessionId: string;
  policyVersion: string;
  checkedAt: Date;
  records: (CheckReceipt & Readonly<{
    legalName: CheckOutcome;
    ssn: CheckOutcome;
    dateOfBirth: CheckOutcome;
    address: CheckOutcome;
  }>) | null;
  quiz: (CheckReceipt & Readonly<{ outcome: 'passed' | 'failed' | 'unavailable' }>) | null;
  signerProof: (CheckReceipt & Readonly<{ outcome: 'verified' | 'failed' | 'unavailable' }>) | null;
}>;

function matchesBinding(expected: ExactSigningBinding, result: ExactSigningBinding) {
  return expected.taxFilingCaseId === result.taxFilingCaseId && expected.taxYear === result.taxYear
    && expected.taxpayerSubjectId === result.taxpayerSubjectId && expected.actorUserId === result.actorUserId
    && expected.signerGrantId === result.signerGrantId && expected.signerGrantRevision === result.signerGrantRevision
    && expected.identityInputRevision === result.identityInputRevision && expected.identitySubjectRevision === result.identitySubjectRevision
    && expected.approvalEventId === result.approvalEventId && expected.returnVersionId === result.returnVersionId
    && expected.reviewRevision === result.reviewRevision && expected.form8879ArtifactVersionId === result.form8879ArtifactVersionId;
}

function hasReceipt(receipt: CheckReceipt | null, source: string): boolean {
  return Boolean(source.trim() && receipt?.source === source
    && typeof receipt.evidenceReference === 'string' && receipt.evidenceReference.trim());
}

/** Only use facts obtained by the server after resolving the current signer,
 * grant and approved return. This decision never issues a signing grant. */
export function form8879VerificationDecision(input: Readonly<{
  binding: ExactSigningBinding;
  actorSessionId: string;
  policy: SigningVerificationPolicy | null;
  attempt: SigningVerificationAttempt;
  evidence: SigningVerificationEvidence | null;
  now: Date;
}>) {
  const { binding, actorSessionId, policy, attempt, evidence, now } = input;
  if (!policy?.version.trim() || attempt.policyVersion !== policy.version) return 'method-unavailable';
  if (!actorSessionId || actorSessionId !== attempt.actorSessionId || !matchesBinding(binding, attempt.binding)) return 'attempt-changed';
  if (!(attempt.openedAt <= now && now < attempt.expiresAt)) return 'attempt-expired';
  if (!evidence) return 'evidence-unavailable';
  if (evidence.mode !== policy.mode || evidence.policyVersion !== policy.version || evidence.attemptId !== attempt.id
    || evidence.actorSessionId !== actorSessionId || !matchesBinding(binding, evidence.binding)
    || !(attempt.openedAt <= evidence.checkedAt && evidence.checkedAt <= now)) return 'evidence-changed';

  const records = evidence.records;
  if (!records || !hasReceipt(records, policy.recordsSource)) return 'records-unavailable';
  const fields = [records.legalName, records.ssn, records.dateOfBirth, records.address];
  if (fields.includes('mismatch')) return 'records-mismatch';
  if (!fields.every(value => value === 'matched')) return 'records-unavailable';

  if (!evidence.quiz || !hasReceipt(evidence.quiz, policy.quizSource)) return 'quiz-unavailable';
  if (evidence.quiz.outcome === 'failed') return 'quiz-failed';
  if (evidence.quiz.outcome !== 'passed') return 'quiz-unavailable';

  if (!evidence.signerProof || !hasReceipt(evidence.signerProof, policy.signerProofSource)) return 'signer-proof-unavailable';
  if (evidence.signerProof.outcome === 'failed') return 'signer-proof-failed';
  if (evidence.signerProof.outcome !== 'verified') return 'signer-proof-unavailable';
  return policy.mode === 'practice' ? 'practice-ready' : 'evidence-accepted';
}

type PracticeActor = Readonly<{ userId: string; sessionId: string }>;
type Tx = TaxFilingCaseTransaction;
type PracticeInputReader = (tx: Tx, scope: Parameters<typeof practiceAdultInputDecision>[0]) =>
  Promise<PracticeAdultInputs | null>;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
// The only enabled practice profile. It is server-selected and has no network transport.
const policy = { version: 'fictional-v1', provider: 'modlet', mode: 'simulation', revision: 1 } as const;

// Session and exact approved contents constrain positive progress. Failures
// instead follow the person on this case, even after a grant or copy changes.
function scope(actor: PracticeActor, expected: PracticeAuthorizationExpected, references?: readonly (string | number)[]) {
  const { taxFilingCaseId, taxpayerSubjectId, signerGrantId, signerGrantRevision,
    identityInputRevision, approvalEventId, returnVersionId, reviewRevision } = expected;
  const sessionHash = hash(actor.sessionId);
  const bindingHash = hash(JSON.stringify([policy, actor.userId, sessionHash, expected, ...(references ?? [])]));
  const columns = { taxFilingCaseId, taxpayerSubjectId, signerGrantId, signerGrantRevision, actorUserId: actor.userId,
    sessionHash, bindingHash, identityInputRevision, approvalEventId, returnVersionId, reviewRevision,
    returnCopyVersionId: expected.returnCopy.artifactVersionId, returnCopySha256: expected.returnCopy.sha256,
    formVersionId: expected.form8879.artifactVersionId, formSha256: expected.form8879.sha256, method: policy.version };
  return columns;
}

// The caller already holds the Case lock. Never use a default connection
// here. Reads, retries and their final authorization checks share that lock.
async function current(tx: Tx, actor: PracticeActor, expected: PracticeAuthorizationExpected, readInputs?: PracticeInputReader) {
  const selection = { taxFilingCaseId: expected.taxFilingCaseId, taxYear: expected.taxYear,
    taxpayerSubjectId: expected.taxpayerSubjectId, taxpayerUserId: actor.userId,
    identityInputRevision: expected.identityInputRevision, signerGrantId: expected.signerGrantId };
  // Revision zero is the original no-data demonstration only. Once a source
  // is selected, absence or refusal never falls back to that demonstration.
  const inputs = readInputs ? practiceAdultInputDecision(selection, await readInputs(tx, selection)) : undefined;
  if (inputs ? inputs.state !== 'practice-only' : selection.identityInputRevision !== 0) return null;
  const columns = scope(actor, expected, inputs?.references);
  const rows = await tx.select({ id: event.id, kind: event.kind, bindingHash: event.bindingHash,
    attemptId: event.attemptId, failureNumber: event.failureNumber, recordedAt: event.recordedAt,
    expiresAt: event.expiresAt, now: sql`clock_timestamp()`.mapWith(event.recordedAt) }).from(event)
    .where(and(eq(event.taxFilingCaseId, columns.taxFilingCaseId), eq(event.taxpayerSubjectId, columns.taxpayerSubjectId),
      or(isNotNull(event.failureNumber), and(eq(event.bindingHash, columns.bindingHash),
        or(isNull(event.attemptId), sql`${event.recordedAt} > clock_timestamp() - interval '10 minutes'`)))))
    .orderBy(desc(event.recordedAt));
  const failures = rows.reduce((max, row) => Math.max(max, row.failureNumber ?? 0), 0);
  const exact = rows.filter(row => row.bindingHash === columns.bindingHash);
  const find = (kind: typeof event.$inferSelect.kind) => exact.find(row => row.kind === kind);
  const review = find('review-started');
  const returnOpened = Boolean(find('return-delivered')), formOpened = Boolean(find('form-delivered'));
  const reviewed = Boolean(review && returnOpened && formOpened && find('reviewed'));
  const start = find('attempt-started');
  const active = reviewed && start?.attemptId && start.expiresAt
    && start.recordedAt <= start.now && start.now < start.expiresAt ? start : undefined;
  const outcome = active && exact.find(row => row.attemptId === active.attemptId
    && (row.kind === 'failed' || row.kind === 'passed'));
  const passed = failures < 3 && outcome?.kind === 'passed';
  return { columns, failures, review, returnOpened, formOpened, reviewed, passed, passedEventId: passed ? outcome?.id : undefined,
    pending: outcome ? undefined : active };
}

/** All methods are for the isolated practice pilot. The server creates
 * simulated evidence, stores only the resulting decision and never grants
 * an actual signature. A fresh instance needs no process-local state. */
export function createFictionalPracticeVerification(readInputs?: PracticeInputReader, collectDetails = false) {
  async function filing(tx: Tx, actor: PracticeActor, expected: PracticeAuthorizationExpected, save?: { details: unknown }) {
    if (!collectDetails) return;
    const { localFilingDetails } = await import('./local-filing-details');
    return localFilingDetails(tx, actor.userId, expected, save);
  }
  async function savedInputs(tx: Tx, actor: PracticeActor, expected: PracticeAuthorizationExpected) {
    if (!collectDetails) return true;
    return (await filing(tx, actor, expected))?.step === 'saved';
  }
  async function readCurrent(tx: Tx, actor: PracticeActor, expected: PracticeAuthorizationExpected) {
    const record = await filing(tx, actor, expected);
    if (record?.step === 'details') return null;
    return current(tx, actor, expected, record ? async () => record.source : readInputs);
  }
  async function opened(tx: Tx, actor: PracticeActor, expected: PracticeAuthorizationExpected, artifactVersionId: string) {
    const state = await readCurrent(tx, actor, expected);
    if (!state?.review || state.reviewed || state.failures >= 3) return;
    const kind = artifactVersionId === expected.returnCopy.artifactVersionId ? 'return-delivered'
      : artifactVersionId === expected.form8879.artifactVersionId ? 'form-delivered' : null;
    if (kind && !(kind === 'return-delivered' ? state.returnOpened : state.formOpened)) {
      await tx.insert(event).values({ ...state.columns, kind });
    }
  }
  async function check(tx: Tx, actor: PracticeActor, expected: PracticeAuthorizationExpected) {
    return (await readCurrent(tx, actor, expected))?.passed === true;
  }
  async function currentPass(tx: Tx, actor: PracticeActor, expected: PracticeAuthorizationExpected) {
    if (!collectDetails) return;
    return (await readCurrent(tx, actor, expected))?.passedEventId;
  }
  async function progress(tx: Tx, actor: PracticeActor, expected: PracticeAuthorizationExpected,
    action?: Pick<PracticeAnswer, 'attemptId' | 'answer'> | { reviewId: string } | { details: unknown }): Promise<PracticeVerification | null> {
    const save = action && 'details' in action ? action : undefined;
    if (save && !collectDetails) return null;
    const record = await filing(tx, actor, expected, save);
    if (record?.step === 'details') return action ? null : record;
    const state = await current(tx, actor, expected, record ? async () => record.source : readInputs);
    if (!state) return { step: 'blocked' };
    const { columns, review, reviewed, returnOpened, formOpened, pending, passed, failures } = state;
    const answer = action && 'attemptId' in action ? action : undefined;
    if (answer && pending?.attemptId !== answer.attemptId) return null;
    if (failures >= 3) return { step: 'locked' };
    if (action && 'reviewId' in action) {
      if (review?.id !== action.reviewId || !returnOpened || !formOpened) return null;
      if (!reviewed) await tx.insert(event).values({ ...columns, kind: 'reviewed' });
    } else if (!reviewed) {
      if (answer) return null;
      const reviewId = review?.id ?? record?.firstReviewId ?? randomUUID();
      if (!review) await tx.insert(event).values({ ...columns, kind: 'review-started', id: reviewId });
      return { step: 'review', reviewId, returnOpened, formOpened };
    }
    if (passed) return { step: 'passed' };
    const city: PracticeCity = Number.parseInt(columns.taxpayerSubjectId[0], 16) % 2 === 0 ? 'Austin' : 'Dallas';
    let nextFailures = failures;
    if (answer) {
      if (!pending?.attemptId || !pending.expiresAt) return null;
      // A simulated quiz may advance a rehearsal. It supplies none of the
      // record matches or signer proof required by form8879VerificationDecision.
      const result = simulateModletQuiz({ attemptId: pending.attemptId,
        openedAt: pending.recordedAt, expiresAt: pending.expiresAt }, answer.answer === city, pending.now);
      if (result !== 'practice-ready' && result !== 'failed') return { step: 'blocked' };
      if (result === 'failed') nextFailures++;
      await tx.insert(event).values({ ...columns, attemptId: pending.attemptId,
        kind: result === 'practice-ready' ? 'passed' : 'failed',
        failureNumber: result === 'failed' ? nextFailures : null });
      if (result === 'practice-ready') return { step: 'passed' };
      if (nextFailures >= 3) return { step: 'locked' };
    } else if (pending?.attemptId) return { step: 'question', city, failures, attemptId: pending.attemptId };
    const attemptId = randomUUID();
    await tx.insert(event).values({ ...columns, kind: 'attempt-started', attemptId,
      expiresAt: sql`statement_timestamp() + interval '10 minutes'` });
    return { step: 'question', attemptId, city, failures: nextFailures };
  }
  return { opened, progress, check, currentPass, savedInputs, collectDetails };
}

export function localPracticeVerification(readInputs?: PracticeInputReader) {
  return createFictionalPracticeVerification(readInputs,
    !readInputs && process.env.JAMBO_LOCAL_PRACTICE_ADULTS !== undefined);
}
