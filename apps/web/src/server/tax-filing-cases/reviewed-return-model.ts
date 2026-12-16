import type { PreparedReturnVersion, RecordPreparedReturn, ReturnArtifact, ReturnArtifactSelection,
  ReturnOutcome, ReturnResult, ReturnReviewAction, ReturnReviewCommand, ReturnReviewEvent,
  ReturnReviewPhase, ReturnReviewSnapshot, ReturnSourceBinding } from '../../features/tax-filing-cases/reviewed-return-contract';
import { residenceStates } from '../../features/client-account/residence-states';

/** The domain model does not resolve a request actor or grant access. Only a
 * case-locked service may call it with authority-checked, current facts. */
export type ReturnReviewFailureCode = 'INVALID_RETURN' | 'RETURN_CHANGED' | 'RETURN_NOT_READY' | 'RETURN_ACTION_DENIED';
export class ReturnReviewFailure extends Error {
  constructor(readonly code: ReturnReviewFailureCode) { super(code); }
}
function fail(code: ReturnReviewFailureCode): never { throw new ReturnReviewFailure(code); }
const stateCodes = new Set<string>(residenceStates.map(([code]) => code));
const actions = new Set<ReturnReviewAction>(['record', 'submit-review', 'approve', 'request-changes', 'decline']);
const outcomes = new Set<ReturnOutcome>(['refund', 'due', 'even', 'unknown']);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digestPattern = /^[0-9a-f]{64}$/;
const positiveInt = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const cents = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const uuid = (value: unknown): value is string => typeof value === 'string' && uuidPattern.test(value);
const opaque = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256
  && value.trim() === value && value.isWellFormed() && [...value].every(character => {
    const code = character.charCodeAt(0);
    return code >= 32 && code !== 127;
  });

function exact(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_RETURN');
  const row = value as Record<string, unknown>;
  if (required.some(key => !Object.hasOwn(row, key)) || Object.keys(row).some(key => !required.includes(key) && !optional.includes(key))) {
    fail('INVALID_RETURN');
  }
  return row;
}

export function validateReturnResults(value: unknown, requiredStateCodes?: readonly string[]): readonly ReturnResult[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > residenceStates.length + 1) fail('INVALID_RETURN');
  const rows: ReturnResult[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const row = exact(item, ['jurisdiction', 'outcome', 'amountCents'], ['stateCode']);
    if (row.jurisdiction !== 'federal' && row.jurisdiction !== 'state') fail('INVALID_RETURN');
    if (typeof row.outcome !== 'string' || !outcomes.has(row.outcome as ReturnOutcome)) fail('INVALID_RETURN');
    const outcome = row.outcome as ReturnOutcome;
    const amount = row.amountCents;
    if (!(outcome === 'unknown' ? amount === null : cents(amount) && (outcome === 'even' ? amount === 0 : amount > 0))) {
      fail('INVALID_RETURN');
    }
    if (row.jurisdiction === 'federal') {
      if (Object.hasOwn(row, 'stateCode') || seen.has('federal')) fail('INVALID_RETURN');
      seen.add('federal');
      rows.push({ jurisdiction: 'federal', outcome, amountCents: amount as number | null });
    } else {
      const stateCode = row.stateCode;
      if (typeof stateCode !== 'string' || !stateCodes.has(stateCode) || seen.has(stateCode)) fail('INVALID_RETURN');
      seen.add(stateCode);
      rows.push({ jurisdiction: 'state', stateCode, outcome, amountCents: amount as number | null });
    }
  }
  if (!seen.has('federal')) fail('INVALID_RETURN');
  // The required jurisdictions come from the admitted case's approved scope,
  // never a residence answer or a client-submitted list of required returns.
  if (requiredStateCodes !== undefined) {
    if (new Set(requiredStateCodes).size !== requiredStateCodes.length
      || requiredStateCodes.some(code => !stateCodes.has(code))) fail('INVALID_RETURN');
    if (seen.size !== requiredStateCodes.length + 1 || requiredStateCodes.some(code => !seen.has(code))) fail('INVALID_RETURN');
  }
  return rows.sort((a, b) => a.jurisdiction === 'federal' ? -1 : b.jurisdiction === 'federal' ? 1
    : a.stateCode.localeCompare(b.stateCode));
}

function selection(value: unknown): ReturnArtifactSelection | null {
  if (value === null) return null;
  const row = exact(value, ['artifactId', 'artifactVersionId']);
  if (!uuid(row.artifactId) || !uuid(row.artifactVersionId)) fail('INVALID_RETURN');
  return { artifactId: row.artifactId, artifactVersionId: row.artifactVersionId };
}

export function parseReturnReviewCommand(value: unknown): ReturnReviewCommand {
  const core = ['action', 'taxFilingCaseId', 'expectedViewerUserId', 'expectedViewerSessionId', 'expectedCaseRevision',
    'expectedReviewRevision', 'expectedReturnVersionId', 'requestId'];
  const envelope = exact(value, core, ['sourceSubmissionId', 'returnCopy', 'form8879', 'results', 'agreedPreparationFeeCents', 'reason']);
  if (typeof envelope.action !== 'string' || !actions.has(envelope.action as ReturnReviewAction)
    || !uuid(envelope.taxFilingCaseId) || !uuid(envelope.requestId) || !positiveInt(envelope.expectedCaseRevision)
    || !opaque(envelope.expectedViewerUserId) || !opaque(envelope.expectedViewerSessionId)
    || (envelope.expectedCaseRevision as number) > 2147483647
    || !Number.isSafeInteger(envelope.expectedReviewRevision) || (envelope.expectedReviewRevision as number) < 0
    || (envelope.expectedReviewRevision as number) >= 2147483647
    || !(envelope.expectedReturnVersionId === null || uuid(envelope.expectedReturnVersionId))) fail('INVALID_RETURN');
  const expected = { taxFilingCaseId: envelope.taxFilingCaseId, expectedViewerUserId: envelope.expectedViewerUserId,
    expectedViewerSessionId: envelope.expectedViewerSessionId, expectedCaseRevision: envelope.expectedCaseRevision,
    expectedReviewRevision: envelope.expectedReviewRevision as number, expectedReturnVersionId: envelope.expectedReturnVersionId,
    requestId: envelope.requestId };
  if ((expected.expectedReviewRevision === 0) !== (expected.expectedReturnVersionId === null)) fail('INVALID_RETURN');
  if (envelope.action === 'record') {
    exact(value, [...core, 'sourceSubmissionId', 'returnCopy', 'form8879', 'results', 'agreedPreparationFeeCents']);
    if (!uuid(envelope.sourceSubmissionId) || !(envelope.agreedPreparationFeeCents === null || cents(envelope.agreedPreparationFeeCents))) {
      fail('INVALID_RETURN');
    }
    return { ...expected, action: 'record', sourceSubmissionId: envelope.sourceSubmissionId,
      returnCopy: selection(envelope.returnCopy), form8879: selection(envelope.form8879),
      results: validateReturnResults(envelope.results), agreedPreparationFeeCents: envelope.agreedPreparationFeeCents };
  }
  const action = envelope.action as Exclude<ReturnReviewAction, 'record'>;
  if (expected.expectedReturnVersionId === null) fail('INVALID_RETURN');
  if (action === 'request-changes' || action === 'decline') {
    exact(value, action === 'request-changes' ? [...core, 'reason'] : core, action === 'decline' ? ['reason'] : []);
    if (action === 'decline' && !Object.hasOwn(envelope, 'reason')) return { ...expected, action };
    if (typeof envelope.reason !== 'string' || !envelope.reason.trim() || !envelope.reason.isWellFormed()
      || new TextEncoder().encode(envelope.reason).length > 1024 || envelope.reason.includes('\0')) fail('INVALID_RETURN');
    return { ...expected, action, reason: envelope.reason.trim() };
  }
  exact(value, core);
  return { ...expected, action };
}

type TrustedRecord = Readonly<{
  taxYear: number; source: ReturnSourceBinding; requiredStateCodes: readonly string[];
  returnCopy: ReturnArtifact | null; form8879: ReturnArtifact | null; returnVersionId: string;
}>;

function sameSelection(selected: ReturnArtifactSelection | null, verified: ReturnArtifact | null): boolean {
  return selected === null ? verified === null : verified !== null && selected.artifactId === verified.artifactId
    && selected.artifactVersionId === verified.artifactVersionId && digestPattern.test(verified.sha256)
    && positiveInt(verified.sizeBytes) && verified.contentType === 'application/pdf';
}

function sameSource(a: ReturnSourceBinding, b: ReturnSourceBinding): boolean {
  return a.sourceSubmissionId === b.sourceSubmissionId && a.sourceReviewToken === b.sourceReviewToken
    && a.sourceDocumentVersionIds.length === b.sourceDocumentVersionIds.length
    && a.sourceDocumentVersionIds.every((id, index) => id === b.sourceDocumentVersionIds[index]);
}

export function buildPreparedReturnVersion(command: RecordPreparedReturn, previous: ReturnReviewSnapshot | null,
  trusted: TrustedRecord): PreparedReturnVersion {
  const source = trusted.source;
  if (!uuid(trusted.returnVersionId) || !positiveInt(trusted.taxYear) || source.sourceSubmissionId !== command.sourceSubmissionId
    || !uuid(source.sourceSubmissionId) || !digestPattern.test(source.sourceReviewToken)
    || !source.sourceDocumentVersionIds.length || source.sourceDocumentVersionIds.some(id => !uuid(id))
    || new Set(source.sourceDocumentVersionIds).size !== source.sourceDocumentVersionIds.length
    || !sameSelection(command.returnCopy, trusted.returnCopy) || !sameSelection(command.form8879, trusted.form8879)
    || (trusted.returnCopy && trusted.form8879 && trusted.returnCopy.artifactId === trusted.form8879.artifactId)
    || previous?.version.returnVersionId === trusted.returnVersionId) fail('RETURN_CHANGED');
  return { taxFilingCaseId: command.taxFilingCaseId, taxYear: trusted.taxYear,
    returnVersionId: trusted.returnVersionId, returnRevision: (previous?.version.returnRevision ?? 0) + 1,
    source: { ...source, sourceDocumentVersionIds: [...source.sourceDocumentVersionIds] },
    returnCopy: trusted.returnCopy ? { ...trusted.returnCopy } : null, form8879: trusted.form8879 ? { ...trusted.form8879 } : null,
    results: validateReturnResults(command.results, trusted.requiredStateCodes), agreedPreparationFeeCents: command.agreedPreparationFeeCents };
}

/** This is a prerequisite calculation, not an authorization to sign. A current
 * signer binding, identity/authorization checks and approved method remain
 * the signing owner's responsibility. A missing amount is never zero. */
export function returnContentsReadyForSigning(record: ReturnReviewSnapshot, currentSource: ReturnSourceBinding): boolean {
  return record.phase === 'approved' && record.approval?.returnVersionId === record.version.returnVersionId
    && sameSource(record.version.source, currentSource) && !!record.version.returnCopy && !!record.version.form8879
    && record.version.results.length > 0 && record.version.results.every(row => row.outcome !== 'unknown');
}

type TrustedTransition = Readonly<{
  currentCaseRevision: number; currentSource: ReturnSourceBinding; allowedActions: readonly ReturnReviewAction[];
  eventId: string; actorKind: 'staff' | 'client'; actorUserId: string; recordedAt: string; newVersion?: PreparedReturnVersion;
}>;

/** Produce the next immutable event and projection. A transactional caller
 * checks authorization first, exact request replay, source/artifact freshness,
 * then writes the event and rereads those facts at completion. */
export function advanceReturnReview(previous: ReturnReviewSnapshot | null, command: ReturnReviewCommand,
  trusted: TrustedTransition): ReturnReviewSnapshot {
  if (!trusted.allowedActions.includes(command.action)) fail('RETURN_ACTION_DENIED');
  if ((trusted.actorKind === 'staff' && command.action === 'decline')
    || (trusted.actorKind === 'client' && command.action !== 'request-changes' && command.action !== 'decline')) fail('RETURN_ACTION_DENIED');
  if (command.expectedCaseRevision !== trusted.currentCaseRevision || command.expectedReviewRevision !== (previous?.reviewRevision ?? 0)
    || command.expectedReturnVersionId !== (previous?.version.returnVersionId ?? null)
    || previous && previous.taxFilingCaseId !== command.taxFilingCaseId) fail('RETURN_CHANGED');
  if (!uuid(trusted.eventId) || !opaque(trusted.actorUserId) || !Number.isFinite(Date.parse(trusted.recordedAt))) fail('INVALID_RETURN');

  let version: PreparedReturnVersion;
  let phase: ReturnReviewPhase;
  if (command.action === 'record') {
    const next = trusted.newVersion;
    if (!next || next.taxFilingCaseId !== command.taxFilingCaseId || !sameSource(next.source, trusted.currentSource)
      || next.returnRevision !== (previous?.version.returnRevision ?? 0) + 1
      || next.returnVersionId === previous?.version.returnVersionId || previous?.phase === 'declined') fail('RETURN_CHANGED');
    version = next;
    phase = 'draft';
  } else {
    if (!previous || trusted.newVersion || !sameSource(previous.version.source, trusted.currentSource)) fail('RETURN_CHANGED');
    version = previous.version;
    switch (command.action) {
      case 'submit-review':
        if (previous.phase !== 'draft' || !version.returnCopy) fail('RETURN_NOT_READY');
        phase = 'in-review'; break;
      case 'approve':
        if (previous.phase !== 'in-review' || !version.returnCopy) fail('RETURN_NOT_READY');
        phase = 'approved'; break;
      case 'request-changes':
        if (trusted.actorKind === 'client' ? previous.phase !== 'approved' : previous.phase !== 'in-review') fail('RETURN_NOT_READY');
        phase = 'changes-requested'; break;
      case 'decline':
        if (previous.phase !== 'approved') fail('RETURN_NOT_READY');
        phase = 'declined'; break;
    }
  }
  const event: ReturnReviewEvent = { eventId: trusted.eventId, requestId: command.requestId, taxFilingCaseId: command.taxFilingCaseId,
    returnVersionId: version.returnVersionId, reviewRevision: (previous?.reviewRevision ?? 0) + 1,
    action: command.action, phase, actorKind: trusted.actorKind, actorUserId: trusted.actorUserId,
    reason: 'reason' in command ? command.reason ?? null : null, recordedAt: trusted.recordedAt };
  return { taxFilingCaseId: command.taxFilingCaseId, taxYear: version.taxYear,
    reviewRevision: event.reviewRevision, phase, version,
    approval: command.action === 'approve' ? event : null, lastEvent: event };
}
