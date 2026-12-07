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

type SessionControllerOptions = { now?: () => number; onConceal?: () => void; broadcastRoutineActivity?: boolean;
  canRenewActivity?: () => boolean };
type ActivityIntent = { signInId: string; policy: SessionPolicyStatus['policy']; observedAt: number; force: boolean; retry: boolean };
const activityIntervalMs = 30_000;
const activityIntentLifetimeMs = 60_000;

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
  let pendingActivity: ActivityIntent | undefined;
  let activeActivity: ActivityIntent | undefined;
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
  function clearActivity() { pendingActivity = undefined; activeActivity = undefined; }
  function sameActivitySession(intent: ActivityIntent, status: SessionPolicyStatus | null) {
    return status?.signInId === intent.signInId && status.policy === intent.policy;
  }
  function recentActivity(intent: ActivityIntent) {
    return now() - intent.observedAt <= activityIntentLifetimeMs;
  }
  function retainActivity(intent: ActivityIntent) {
    if (!visible || lockIntent || !recentActivity(intent) || !sameActivitySession(intent, state.status)) return;
    const previous = pendingActivity && sameActivitySession(pendingActivity, state.status) && recentActivity(pendingActivity)
      ? pendingActivity : undefined;
    if (!previous || previous.observedAt <= intent.observedAt) {
      pendingActivity = { ...intent, force: intent.force || Boolean(previous?.force) };
    }
  }
  function recoverActivity(intent: ActivityIntent | undefined) {
    if (intent?.retry) retainActivity({ ...intent, retry: false });
  }
  function hide(phase: StaffSessionPhase = 'concealed', preserveActivity = false) {
    if (!preserveActivity) clearActivity();
    stopPending();
    deadlineCheckAt = null;
    update({ phase, busy: false, sessionRequired: false });
    options.onConceal?.(); // Invalidate pending case results before any await.
  }
  function serverTime() { return anchor.server + Math.max(0, now() - anchor.local); }
  function apply(status: SessionPolicyStatus, requestedAt: number, retryDeadline = !acceptClient) {
    const value = Object.freeze({ ...status });
    if (state.status?.signInId !== value.signInId || state.status?.policy !== value.policy) {
      clearActivity(); lastActivity = -Infinity;
    }
    if (!['admin', 'staff'].includes(value.policy) && !(acceptClient && value.policy === 'client')) {
      clearActivity(); lockIntent = null; options.onConceal?.();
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
    if (!admitted(phase)) { clearActivity(); options.onConceal?.(); }
    update({ status: value, phase, busy: false, sessionRequired: value.state === 'signed-out' && value.reason === 'SESSION_REQUIRED' });
  }
  function failed(error: unknown) {
    clearActivity();
    const code = (error as { statusCode?: number })?.statusCode;
    update({ phase: lockIntent ? 'lock-unconfirmed' : code === 401 ? 'reauthenticate' : code === 403 ? 'denied' : 'unavailable', busy: false,
      sessionRequired: code === 401 });
    options.onConceal?.();
  }
  async function refresh(retryDeadline = !acceptClient) {
    if (disposed || !visible) return;
    if (locking) { await locking; if (!disposed && visible) await refresh(retryDeadline); return; }
    // A foreground admission can supersede a pending renewal, for example
    // when the same click navigates to another page. Reconcile its genuine
    // intent only after the new read confirms the same active sign-in.
    recoverActivity(activeActivity);
    activeActivity = undefined;
    hide('checking', true);
    const started = epoch;
    const requestedAt = now();
    request = new AbortController(); const signal = request.signal;
    update({ busy: true });
    try {
      const status = await port.status(signal);
      if (started === epoch && !disposed) {
        apply(status, requestedAt, retryDeadline);
        await flushActivity();
      }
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
    if (disposed || !visible || lockIntent || (!admitted(state.phase) && state.phase !== 'checking')) return;
    const status = state.status;
    if (!status?.signInId || !status.revision || !['active', 'warning'].includes(status.state)) return;
    const observedAt = now();
    if (!force && observedAt <= lastActivity) return;
    const alreadyPending = Boolean(pendingActivity);
    retainActivity({ signInId: status.signInId, policy: status.policy, observedAt, force, retry: true });
    if (!pendingActivity) return;
    if (state.busy || !admitted(state.phase)) return;
    if (routineActivityDeferred(pendingActivity) || !pendingActivity.force && now() - lastActivity < activityIntervalMs) {
      if (!alreadyPending) update({}); // Schedule once, not on every scroll event.
      return;
    }
    await flushActivity();
  }
  function routineActivityDeferred(intent: ActivityIntent) {
    const delay = nextCheckDelay();
    return !intent.force && state.phase === 'ready' && delay !== null && delay > 1_000
      && options.canRenewActivity?.() === false;
  }
  async function flushPendingActivity() {
    if (!pendingActivity || !admitted(state.phase) || state.busy || !visible) return;
    // A foreground operation has settled. If still throttled, re-arm the
    // existing panel timer instead of starting a separate retry timer.
    await flushActivity();
    if (pendingActivity && admitted(state.phase) && !state.busy) update({});
  }
  function confirmActivity(intent: ActivityIntent, value: SessionPolicyStatus, requestedAt: number) {
    // Only a confirmed renewal consumes the throttle. An aborted or
    // conflicted request is not proof that the activity was recorded.
    const renewed = sameActivitySession(intent, value) && (value.state === 'active' || value.state === 'warning');
    const explicit = intent.force || Boolean(renewed && pendingActivity?.force && recentActivity(pendingActivity));
    if (renewed) {
      lastActivity = requestedAt;
      // A successful in-flight renewal also satisfies a Keep working press
      // received while waiting. Keep only its later input for coalescing.
      if (pendingActivity?.force) pendingActivity = { ...pendingActivity, force: false };
    }
    if (pendingActivity && !pendingActivity.force && pendingActivity.observedAt <= requestedAt) pendingActivity = undefined;
    return explicit;
  }
  async function flushActivity() {
    const intent = pendingActivity;
    if (!intent || disposed || !visible || !admitted(state.phase) || state.busy || lockIntent) return;
    const status = state.status;
    if (!status?.signInId || !status.revision || !sameActivitySession(intent, status) || !recentActivity(intent)) {
      pendingActivity = undefined;
      update({}); // Restore the normal deadline timer after dropping stale intent.
      return;
    }
    if (serverTime() >= Math.min(Date.parse(status.idleExpiresAt ?? ''), Date.parse(status.absoluteExpiresAt ?? ''))) {
      await refresh(); return; // Only current server admission can permit renewal.
    }
    if (routineActivityDeferred(intent) || !intent.force && now() - lastActivity < activityIntervalMs) return;
    pendingActivity = undefined; activeActivity = intent;
    const started = ++epoch;
    const requestedAt = now();
    request?.abort(); request = new AbortController(); const signal = request.signal;
    update({ busy: true });
    try {
      const value = await port.activity({ signInId: status.signInId, revision: status.revision }, signal);
      if (started === epoch && !disposed) {
        activeActivity = undefined;
        const explicit = confirmActivity(intent, value, requestedAt);
        apply(value, requestedAt);
        if (explicit || options.broadcastRoutineActivity === true || !admitted(state.phase)
          || value.signInId !== status.signInId || value.policy !== status.policy) changed();
        await flushActivity();
      }
    } catch (error) {
      if (started !== epoch || disposed) return;
      const code = (error as { statusCode?: number })?.statusCode;
      activeActivity = undefined;
      // A current read distinguishes a conflicting peer renewal, expiry or
      // revoked access. Retry a recent intent once, only for the same group.
      if (code === 409 || code === 403 || code === 502 || code === 503) {
        recoverActivity(intent);
        await refresh();
      }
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
  function nextTimerDelay(): number | null {
    const policyDelay = nextCheckDelay();
    if (policyDelay === null || !admitted(state.phase)) return policyDelay;
    if (!pendingActivity || state.busy || routineActivityDeferred(pendingActivity)) return policyDelay;
    const activityDelay = pendingActivity.force ? 1 : Math.max(1, Math.ceil(lastActivity + activityIntervalMs - now()));
    return Math.min(policyDelay, activityDelay);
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
    } else {
      if (serverTime() >= Date.parse(status.warningAt ?? '') && state.phase !== 'warning') update({ phase: 'warning' });
      await flushActivity();
    }
  }
  function dispose() {
    if (disposed) return;
    hide(); update({ status: null }); disposed = true; listeners.clear(); changeListeners.clear();
  }
  return { getSnapshot: () => state, getServerSnapshot: () => initial,
    subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
    subscribeChanges(listener: () => void) { changeListeners.add(listener); return () => changeListeners.delete(listener); },
    refresh: () => refresh(), resume, conceal, invalidate, activity, keepWorking: () => activity(true), lockNow,
    nextCheckDelay, nextTimerDelay, flushPendingActivity, tick, dispose };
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
