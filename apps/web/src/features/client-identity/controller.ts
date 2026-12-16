import type { IdentityClient, IdentityErrorCode, IdentityStatusResult } from './contracts';
import { IdentityRequestError, validIdentityStatus } from './http-client';
import type { PracticeFilingDetails } from './practice-filing-details';
import { practiceAuthorizationExpectedKey, validConfirmPracticeAuthorization, validPracticeAuthorizationResult,
  validPracticeAuthorizationStatus, validReadPracticeAuthorization, type ConfirmPracticeAuthorization,
  type PracticeAuthorizationClient, type PracticeAuthorizationStatus, type PracticeCity,
  type ReadPracticeAuthorization } from './practice-authorization-contracts';

export type IdentitySnapshot = Readonly<{
  phase: 'concealed' | 'checking' | 'ready' | 'unavailable';
  status: IdentityStatusResult | null;
  error: IdentityErrorCode | null;
}>;
const initial: IdentitySnapshot = Object.freeze({ phase: 'concealed', status: null, error: null });

/** Memory-only status reader. It never collects identity inputs or grants access. */
export function createIdentityController(client: IdentityClient, options: { onAccessDenied?: () => void } = {}) {
  let state = initial, generation = 0, disposed = false;
  let onAccessDenied = options.onAccessDenied;
  let binding: { viewerUserId: string; taxFilingCaseId: string } | null = null;
  let request: AbortController | null = null;
  const listeners = new Set<() => void>();
  function update(next: IdentitySnapshot) {
    if (disposed) return;
    state = Object.freeze(next); listeners.forEach(listener => listener());
  }
  function conceal() {
    generation++; request?.abort(); request = null; binding = null; update(initial);
  }
  function denied() { conceal(); onAccessDenied?.(); }
  async function open(viewerUserId: string, taxFilingCaseId: string) {
    if (disposed) return;
    generation++; request?.abort();
    const epoch = generation, active = request = new AbortController();
    binding = { viewerUserId, taxFilingCaseId };
    const current = () => !disposed && epoch === generation && !active.signal.aborted;
    update({ phase: 'checking', status: null, error: null });
    if (!current()) return;
    if (!viewerUserId.trim() || viewerUserId.length > 256) {
      update({ phase: 'unavailable', status: null, error: 'INVALID_REQUEST' }); return;
    }
    try {
      const result = await client.read(taxFilingCaseId, active.signal);
      if (!current()) return;
      if (!validIdentityStatus(result)) throw new IdentityRequestError('IDENTITY_UNAVAILABLE', 502);
      if (result.viewerUserId !== viewerUserId || result.taxFilingCaseId !== taxFilingCaseId) { denied(); return; }
      update({ phase: 'ready', status: Object.freeze({ ...result,
        submission: result.submission ? Object.freeze({ ...result.submission }) : null }), error: null });
    } catch (error) {
      if (!current()) return;
      if (error instanceof IdentityRequestError && [401, 403].includes(error.statusCode)) { denied(); return; }
      update({ phase: 'unavailable', status: null, error: error instanceof IdentityRequestError ? error.code : 'IDENTITY_UNAVAILABLE' });
    }
  }
  return {
    getSnapshot: () => state,
    getServerSnapshot: () => initial,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setOnAccessDenied(callback: (() => void) | undefined) { if (!disposed) onAccessDenied = callback; },
    open,
    async refresh() { if (binding) await open(binding.viewerUserId, binding.taxFilingCaseId); },
    conceal,
    dispose() {
      if (disposed) return;
      generation++; request?.abort(); request = null; binding = null;
      state = initial; disposed = true; onAccessDenied = undefined;
      listeners.forEach(listener => listener()); listeners.clear();
    },
  };
}

export type PracticeAuthorizationSnapshot = Readonly<{
  phase: 'concealed' | 'checking' | 'ready' | 'saving' | 'uncertain' | 'unavailable';
  binding: ReadPracticeAuthorization | null;
  status: PracticeAuthorizationStatus | null;
  confirmed: boolean;
  error: IdentityErrorCode | null;
}>;
const initialPractice: PracticeAuthorizationSnapshot = Object.freeze({
  phase: 'concealed', binding: null, status: null, confirmed: false, error: null,
});
const practiceBindingKey = (input: ReadPracticeAuthorization) => JSON.stringify([
  input.expectedViewer.userId, input.expectedViewer.sessionId, input.taxFilingCaseId, input.returnVersionId, input.reviewRevision,
]);
function frozenPractice<T>(value: T): T {
  const result = structuredClone(value);
  function freeze(item: unknown) {
    if (!item || typeof item !== 'object' || Object.isFrozen(item)) return;
    Object.freeze(item);
    Object.values(item).forEach(freeze);
  }
  freeze(result);
  return result;
}

/** The host supplies current Account admission. This controller never issues
 * a grant and retains an uncertain request only inside its current binding. */
export function createPracticeAuthorizationController(client: PracticeAuthorizationClient, options: {
  onAccessDenied?: () => void;
  requestId?: () => string;
} = {}) {
  let state = initialPractice, generation = 0, disposed = false;
  let onAccessDenied = options.onAccessDenied;
  let binding: ReadPracticeAuthorization | null = null;
  let request: AbortController | null = null;
  let pending: ConfirmPracticeAuthorization | null = null;
  const listeners = new Set<() => void>();
  function update(next: PracticeAuthorizationSnapshot) {
    if (disposed) return;
    state = Object.freeze(next); listeners.forEach(listener => listener());
  }
  function conceal() {
    generation++; request?.abort(); request = null; binding = null; pending = null; update(initialPractice);
  }
  function begin() {
    const epoch = ++generation;
    request?.abort();
    const active = request = new AbortController();
    return { active, current: () => !disposed && epoch === generation && !active.signal.aborted };
  }
  function sameStatus(result: PracticeAuthorizationStatus, input: ReadPracticeAuthorization) {
    return result.viewerUserId === input.expectedViewer.userId && result.taxFilingCaseId === input.taxFilingCaseId
      && (!result.expected || result.expected.returnVersionId === input.returnVersionId
        && result.expected.reviewRevision === input.reviewRevision);
  }
  function unavailable(error: unknown) {
    if (error instanceof IdentityRequestError && error.statusCode === 401) {
      conceal(); onAccessDenied?.(); return;
    }
    pending = null;
    update({ phase: 'unavailable', binding, status: null, confirmed: false,
      error: error instanceof IdentityRequestError ? error.code : 'PRACTICE_AUTHORIZATION_UNAVAILABLE' });
  }
  async function open(input: ReadPracticeAuthorization) {
    if (disposed) return;
    const prior = binding && validReadPracticeAuthorization(input)
      && practiceBindingKey(binding) === practiceBindingKey(input) ? state.status : null;
    const { active, current } = begin();
    if (!validReadPracticeAuthorization(input)) {
      binding = null; unavailable(new IdentityRequestError('INVALID_REQUEST', 400)); return;
    }
    if (!binding || practiceBindingKey(binding) !== practiceBindingKey(input)) pending = null;
    binding = frozenPractice(input);
    const admitted = binding;
    update({ phase: 'checking', binding, status: null, confirmed: false, error: null });
    try {
      const result = await client.read(admitted, active.signal);
      if (!current()) return;
      if (!validPracticeAuthorizationStatus(result)) throw new IdentityRequestError('PRACTICE_AUTHORIZATION_UNAVAILABLE', 502);
      if (!sameStatus(result, admitted)) throw new IdentityRequestError('FORBIDDEN', 403);
      const status = frozenPractice(result);
      if (pending) {
        const expected = practiceAuthorizationExpectedKey(pending.expected);
        if (status.currentReceipt && practiceAuthorizationExpectedKey(status.currentReceipt.expected) === expected) pending = null;
        else if (!status.expected || practiceAuthorizationExpectedKey(status.expected) !== expected) pending = null;
      }
      update({ phase: pending ? 'uncertain' : 'ready', binding, status, confirmed: pending !== null,
        error: pending ? 'PRACTICE_AUTHORIZATION_UNAVAILABLE' : null });
    } catch (error) {
      if (!current()) return;
      if (pending && !(error instanceof IdentityRequestError && error.statusCode < 500)) {
        update({ phase: 'uncertain', binding, status: prior, confirmed: true, error: 'PRACTICE_AUTHORIZATION_UNAVAILABLE' });
      } else unavailable(error);
    }
  }
  async function submit() {
    if (disposed || !binding || !pending) return;
    const admitted = binding, intent = pending, prior = state.status;
    const { active, current } = begin();
    update({ phase: 'saving', binding, status: prior, confirmed: true, error: null });
    try {
      const result = await client.confirm(intent, active.signal);
      if (!current()) return;
      if (!validPracticeAuthorizationResult(result) || result.requestId !== intent.requestId
        || practiceAuthorizationExpectedKey(result.receipt.expected) !== practiceAuthorizationExpectedKey(intent.expected)) {
        throw new IdentityRequestError('PRACTICE_AUTHORIZATION_UNAVAILABLE', 502);
      }
      if (!sameStatus(result.status, admitted)) throw new IdentityRequestError('FORBIDDEN', 403);
      const currentReceipt = result.status.currentReceipt;
      if (!currentReceipt || practiceAuthorizationExpectedKey(currentReceipt.expected) !== practiceAuthorizationExpectedKey(intent.expected)) {
        unavailable(new IdentityRequestError('PRACTICE_AUTHORIZATION_CHANGED', 409)); return;
      }
      if (currentReceipt.id !== result.receipt.id) throw new IdentityRequestError('PRACTICE_AUTHORIZATION_UNAVAILABLE', 502);
      pending = null;
      update({ phase: 'ready', binding, status: frozenPractice(result.status), confirmed: false, error: null });
    } catch (error) {
      if (!current()) return;
      if (error instanceof IdentityRequestError && error.statusCode < 500) { unavailable(error); return; }
      // The server may already have committed. Keep the exact payload and ID
      // until retry, a fresh read resolves it, or the host conceals this binding.
      update({ phase: 'uncertain', binding, status: prior, confirmed: true, error: 'PRACTICE_AUTHORIZATION_UNAVAILABLE' });
    }
  }
  async function advanceVerification(answer?: PracticeCity | PracticeFilingDetails) {
    const step = state.status?.verification;
    const expected = state.status?.expected;
    if (disposed || !binding || state.phase !== 'ready' || !expected) return;
    const entry = binding;
    const send = typeof answer === 'object' && step?.step === 'details' && client.saveDetails
      ? (signal: AbortSignal) => client.saveDetails!({ entry, expected, details: answer }, signal)
      : answer === undefined && step?.step === 'review' && step.returnOpened && step.formOpened && client.review
      ? (signal: AbortSignal) => client.review!({ entry, reviewId: step.reviewId, reviewed: true }, signal)
      : typeof answer === 'string' && step?.step === 'question' && client.verify
        ? (signal: AbortSignal) => client.verify!({ entry, attemptId: step.attemptId, answer }, signal)
        : null;
    if (!send) return;
    const { active, current } = begin();
    update({ ...state, phase: 'checking', confirmed: false });
    try {
      const status = await send(active.signal);
      if (!current()) return;
      if (!validPracticeAuthorizationStatus(status) || !status.verification || !sameStatus(status, entry)
        || !status.expected || practiceAuthorizationExpectedKey(status.expected) !== practiceAuthorizationExpectedKey(expected)) {
        throw new IdentityRequestError('PRACTICE_AUTHORIZATION_CHANGED', 409);
      }
      update({ ...state, phase: 'ready', status: frozenPractice(status) });
    } catch (error) {
      if (current()) unavailable(error);
    }
  }
  function canConfirm() {
    return state.phase === 'ready' && binding && state.status?.expected && state.status.currentReceipt === null
      && (!state.status.verification || state.status.verification.step === 'passed');
  }
  return {
    getSnapshot: () => state,
    getServerSnapshot: () => initialPractice,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setOnAccessDenied(callback: (() => void) | undefined) { if (!disposed) onAccessDenied = callback; },
    open,
    async refresh() { if (binding && state.phase !== 'saving') await open(binding); },
    // Only a decoded page for this exact, still-visible review updates the
    // controls. The server independently requires both persisted deliveries.
    previewDisplayed(reviewId: string, kind: 'return' | 'form') {
      const status = state.status, review = status?.verification;
      if (state.phase !== 'ready' || !status || review?.step !== 'review' || review.reviewId !== reviewId) return;
      const field = kind === 'return' ? 'returnOpened' : 'formOpened';
      if (!review[field]) update({ ...state, status: frozenPractice({
        ...status, verification: { ...review, [field]: true },
      }) });
    },
    acknowledgeReview: () => advanceVerification(),
    saveDetails: (details: PracticeFilingDetails) => advanceVerification(details),
    answerQuiz: (answer: PracticeCity) => advanceVerification(answer),
    setConfirmed(value: boolean) { if (canConfirm()) update({ ...state, confirmed: value === true }); },
    async confirm() {
      if (!canConfirm() || !state.confirmed || !binding || !state.status?.expected) return;
      const expected = state.status.expected;
      let requestId: string;
      try { requestId = (options.requestId ?? (() => crypto.randomUUID()))(); }
      catch { unavailable(new IdentityRequestError('PRACTICE_AUTHORIZATION_UNAVAILABLE', 503)); return; }
      const intent = { taxFilingCaseId: binding.taxFilingCaseId, taxpayerSubjectId: expected.taxpayerSubjectId,
        expectedViewer: binding.expectedViewer, requestId, expected, confirmed: true };
      if (!validConfirmPracticeAuthorization(intent)) { unavailable(new IdentityRequestError('INVALID_REQUEST', 400)); return; }
      pending = frozenPractice(intent);
      await submit();
    },
    async retry() { if (state.phase === 'uncertain' && pending) await submit(); },
    conceal,
    dispose() {
      if (disposed) return;
      generation++; request?.abort(); request = null; binding = null; pending = null;
      state = initialPractice; disposed = true; onAccessDenied = undefined;
      listeners.forEach(listener => listener()); listeners.clear();
    },
  };
}
