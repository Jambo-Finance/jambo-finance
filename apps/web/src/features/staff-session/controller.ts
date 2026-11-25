import type {
  SessionActivityInput, SessionLockInput, SessionPolicyStatus,
} from '../authentication/session-policy-contract';

export interface AccountSessionPort {
  status(signal: AbortSignal): Promise<SessionPolicyStatus>;
  activity(input: SessionActivityInput, signal: AbortSignal): Promise<SessionPolicyStatus>;
  lock(input: SessionLockInput, signal: AbortSignal): Promise<SessionPolicyStatus>;
}
export type StaffSessionPort = AccountSessionPort;

export type StaffSessionPhase = 'checking' | 'ready' | 'warning' | 'concealed'
  | 'locking' | 'lock-unconfirmed' | 'locked' | 'reauthenticate' | 'denied' | 'unavailable';
export type StaffSessionSnapshot = Readonly<{
  phase: StaffSessionPhase;
  status: SessionPolicyStatus | null;
  busy: boolean;
  changeSequence: number;
  /** A supported server response confirmed that the native session is absent. */
  sessionRequired: boolean;
}>;

const initial: StaffSessionSnapshot = Object.freeze({ phase: 'checking', status: null, busy: false, changeSequence: 0, sessionRequired: false });
const admitted = (phase: StaffSessionPhase) => phase === 'ready' || phase === 'warning';
// Preserve the existing same-origin hint channel across client/staff surfaces.
// It carries no account facts; each receiver reads its own server policy.
export const sessionChangeChannel = 'jambo-finance.staff-session.changed';

type SessionControllerOptions = { now?: () => number; onConceal?: () => void; broadcastRoutineActivity?: boolean };

/** Presentation only. Every protected request still needs current server policy. */
function createSessionController(port: AccountSessionPort, options: SessionControllerOptions, acceptClient: boolean) {
  const now = options.now ?? (() => performance.now());
  const listeners = new Set<() => void>();
  const changeListeners = new Set<() => void>();
  let state = initial;
  let epoch = 0, disposed = false, visible = true;
  let request: AbortController | undefined;
  let anchor = { server: 0, local: 0 };
  let deadlineCheckAt: number | null = null;
  let lastActivity = -Infinity;
  let lockIntent: SessionLockInput | null = null;
  let locking: Promise<void> | undefined;

  function update(patch: Partial<StaffSessionSnapshot>) {
    if (disposed) return;
    state = Object.freeze({ ...state, ...patch });
    listeners.forEach((listener) => listener());
  }
  function changed() {
    if (disposed) return;
    update({ changeSequence: state.changeSequence + 1 });
    changeListeners.forEach((listener) => listener());
  }
  function stopPending() { epoch++; request?.abort(); request = undefined; }
  function hide(phase: StaffSessionPhase = 'concealed') {
    stopPending();
    deadlineCheckAt = null;
    update({ phase, busy: false, sessionRequired: false });
    options.onConceal?.(); // Invalidate pending case results before any await.
  }
  function serverTime() { return anchor.server + Math.max(0, now() - anchor.local); }
  function apply(status: SessionPolicyStatus, requestedAt: number, retryDeadline = !acceptClient) {
    const value = Object.freeze({ ...status });
    if (!['admin', 'staff'].includes(value.policy) && !(acceptClient && value.policy === 'client')) {
      lockIntent = null; options.onConceal?.();
      update({ status: value, phase: 'denied', busy: false, sessionRequired: false }); return;
    }
    const receivedAt = now();
    const observedServerTime = Date.parse(value.serverNow ?? '');
    // Conservatively include the whole round trip. A delayed response must not
    // start a fresh local five-minute display interval from old server facts.
    anchor = { server: observedServerTime + Math.max(0, receivedAt - requestedAt), local: receivedAt };
    if (lockIntent && value.signInId !== null && value.signInId !== lockIntent.signInId) lockIntent = null;
    let phase: StaffSessionPhase;
    if (!visible) phase = 'concealed';
    else if (value.state === 'active' || value.state === 'warning') {
      const deadline = Math.min(Date.parse(value.idleExpiresAt ?? ''), Date.parse(value.absoluteExpiresAt ?? ''));
      if (lockIntent) phase = 'lock-unconfirmed';
      else if (anchor.server >= deadline) {
        phase = 'unavailable';
        const remaining = deadline - observedServerTime;
        // The server may have sampled just before expiry. Keep the workspace
        // covered and check once after the rest of that server interval.
        if (retryDeadline && remaining > 0) {
          deadlineCheckAt = receivedAt + remaining;
          phase = 'checking';
        }
      } else phase = value.state === 'warning' || Date.parse(value.warningAt ?? '') <= anchor.server ? 'warning' : 'ready';
    } else if (value.state === 'locked') { lockIntent = null; phase = 'locked'; }
    else if (value.state === 'unavailable') phase = 'unavailable';
    else { lockIntent = null; phase = 'reauthenticate'; }
    if (!admitted(phase)) options.onConceal?.();
    update({ status: value, phase, busy: false, sessionRequired: value.state === 'signed-out' && value.reason === 'SESSION_REQUIRED' });
  }
  function failed(error: unknown) {
    const code = (error as { statusCode?: number })?.statusCode;
    update({ phase: lockIntent ? 'lock-unconfirmed' : code === 401 ? 'reauthenticate' : code === 403 ? 'denied' : 'unavailable', busy: false,
      sessionRequired: code === 401 });
    options.onConceal?.();
  }
  async function refresh(retryDeadline = !acceptClient) {
    if (disposed || !visible) return;
    if (locking) { await locking; if (!disposed && visible) await refresh(retryDeadline); return; }
    hide('checking');
    const started = epoch;
    const requestedAt = now();
    request = new AbortController(); const signal = request.signal;
    update({ busy: true });
    try {
      const status = await port.status(signal);
      if (started === epoch && !disposed) apply(status, requestedAt, retryDeadline);
    } catch (error) { if (started === epoch && !disposed) failed(error); }
  }
  async function resume() { if (!disposed) { visible = true; await refresh(); } }
  function conceal() { if (!disposed) { visible = false; hide(); } }
  function invalidate() {
    if (disposed) return;
    lockIntent = null; lastActivity = -Infinity;
    hide('checking'); update({ status: null }); changed();
  }
  async function activity(force = false) {
    if (disposed || !visible || !admitted(state.phase) || state.busy || lockIntent) return;
    const status = state.status;
    if (!status?.signInId || !status.revision) return;
    if (serverTime() >= Math.min(Date.parse(status.idleExpiresAt ?? ''), Date.parse(status.absoluteExpiresAt ?? ''))) {
      await refresh(); return; // A timer or stale input cannot revive expiry.
    }
    if (!force && now() - lastActivity < 30_000) return;
    lastActivity = now();
    const started = ++epoch;
    const requestedAt = now();
    request?.abort(); request = new AbortController(); const signal = request.signal;
    update({ busy: true });
    try {
      const value = await port.activity({ signInId: status.signInId, revision: status.revision }, signal);
      if (started === epoch && !disposed) {
        apply(value, requestedAt);
        if (force || options.broadcastRoutineActivity !== false || !admitted(state.phase)
          || value.signInId !== status.signInId || value.policy !== status.policy) changed();
      }
    } catch (error) {
      if (started !== epoch || disposed) return;
      const code = (error as { statusCode?: number })?.statusCode;
      // The Staff activity endpoint returns the same 403 for expiry and for
      // access denial. A fresh guarded read determines which state applies.
      if (code === 409 || code === 403 && !acceptClient) await refresh();
      else { hide('checking'); failed(error); }
    }
  }
  async function lockNow() {
    if (disposed || locking) return locking;
    const signInId = lockIntent?.signInId ?? state.status?.signInId;
    if (!signInId) { await refresh(); return; }
    const input = Object.freeze({ signInId });
    lockIntent = input;
    hide('locking'); update({ busy: true }); changed();
    const started = epoch;
    const requestedAt = now();
    request = new AbortController(); const signal = request.signal;
    locking = Promise.resolve().then(async () => {
      try {
        const value = await port.lock(input, signal);
        if (started === epoch && !disposed) apply(value, requestedAt);
      } catch (error) { if (started === epoch && !disposed) failed(error); }
      finally { locking = undefined; changed(); }
    });
    return locking;
  }
  function nextCheckDelay(): number | null {
    if (disposed || !visible) return null;
    if (deadlineCheckAt !== null) return Math.max(1, Math.ceil(deadlineCheckAt - now()));
    if (!admitted(state.phase) || !state.status) return null;
    const status = state.status;
    const deadlines = [Date.parse(status.idleExpiresAt ?? ''), Date.parse(status.absoluteExpiresAt ?? '')];
    if (state.phase === 'ready') deadlines.push(Date.parse(status.warningAt ?? ''));
    const next = Math.min(...deadlines);
    return Number.isFinite(next) ? Math.max(1, Math.min(Math.ceil(next - serverTime()), 2_147_483_647)) : 1;
  }
  async function tick() {
    if (disposed || !visible) return;
    if (deadlineCheckAt !== null) {
      if (now() >= deadlineCheckAt) await refresh(false);
      return;
    }
    if (!admitted(state.phase) || !state.status) return;
    const status = state.status;
    if (serverTime() >= Math.min(Date.parse(status.idleExpiresAt ?? ''), Date.parse(status.absoluteExpiresAt ?? ''))) {
      await refresh(); // Read shared state; another tab may have kept working.
    } else if (serverTime() >= Date.parse(status.warningAt ?? '') && state.phase !== 'warning') update({ phase: 'warning' });
  }
  function dispose() {
    if (disposed) return;
    hide(); update({ status: null }); disposed = true; listeners.clear(); changeListeners.clear();
  }
  return { getSnapshot: () => state, getServerSnapshot: () => initial,
    subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
    subscribeChanges(listener: () => void) { changeListeners.add(listener); return () => changeListeners.delete(listener); },
    refresh: () => refresh(), resume, conceal, invalidate, activity, keepWorking: () => activity(true), lockNow,
    nextCheckDelay, tick, dispose };
}

/** Staff consumers retain their strict policy requirement. */
export function createStaffSessionController(port: StaffSessionPort, options: SessionControllerOptions = {}) {
  return createSessionController(port, options, false);
}

/** Own-account consumers accept whichever current policy the server selected. */
export function createAccountSessionController(port: AccountSessionPort, options: SessionControllerOptions = {}) {
  return createSessionController(port, options, true);
}

export type AccountSessionController = ReturnType<typeof createAccountSessionController>;
export type AccountSessionPhase = StaffSessionPhase;
export type AccountSessionSnapshot = StaffSessionSnapshot;
export type StaffSessionController = ReturnType<typeof createStaffSessionController>;
