import { createStore } from 'zustand/vanilla';
import { PasskeyManagementError, readPasskeyMutationReceipt, readPasskeyPage, type PasskeyManagementClient } from './passkey-management-client';
import type { PasskeyManagementViewer, SavedPasskey } from './passkey-management-contract';

export type PasskeyManagerSnapshot = Readonly<{
  phase: 'idle' | 'loading' | 'ready' | 'unavailable' | 'reauthenticate';
  passkeys: readonly SavedPasskey[];
  nextCursor: string | null;
  busy: boolean;
  error: string | null;
  notice: 'renamed' | 'removed' | null;
  uncertain: boolean;
}>;
const initial: PasskeyManagerSnapshot = Object.freeze({ phase: 'idle', passkeys: Object.freeze([]),
  nextCursor: null, busy: false, error: null, notice: null, uncertain: false });

/** Page-local memory only. Concealment invalidates work before any late publication. */
export function createPasskeyManagerController(options: {
  viewer: PasskeyManagementViewer;
  client: PasskeyManagementClient;
  onChanged?(): Promise<boolean>;
  onAccessDenied?(): void | Promise<void>;
}) {
  const viewer = Object.freeze({ ...options.viewer });
  // The envelope preserves the public frozen snapshot and reset notifications;
  // Zustand owns storage and subscriptions inside this controller instance.
  const managerState = createStore<{ snapshot: PasskeyManagerSnapshot }>(() => ({ snapshot: initial }));
  const getSnapshot = () => managerState.getState().snapshot;
  let epoch = 0;
  let request: AbortController | undefined;
  function update(patch: Partial<PasskeyManagerSnapshot>) {
    managerState.setState(current => ({ snapshot: Object.freeze({ ...current.snapshot, ...patch }) }), true);
  }
  function conceal() {
    epoch++; request?.abort(); request = undefined;
    managerState.setState({ snapshot: initial }, true);
  }
  function failure(error: unknown, mutation: boolean) {
    const known = error instanceof PasskeyManagementError;
    const code = known ? error.code : mutation ? 'PASSKEY_OPERATION_UNCONFIRMED' : 'PASSKEY_MANAGEMENT_UNAVAILABLE';
    const freshnessOnly = ['FRESH_SIGN_IN_REQUIRED', 'SESSION_NOT_FRESH'].includes(code);
    const reauthenticate = known && (error.statusCode === 401 || code === 'SESSION_CHANGED' || freshnessOnly);
    const accessDenied = known && !freshnessOnly && (error.statusCode === 401 || code === 'SESSION_CHANGED' && error.statusCode === 409);
    const failureEpoch = epoch;
    update({ phase: reauthenticate ? 'reauthenticate' : 'unavailable', busy: false, error: code,
      passkeys: Object.freeze([]), nextCursor: null, uncertain: mutation && (!known || error.uncertain) });
    if (accessDenied && failureEpoch === epoch) {
      // Clear this list first, then let the existing account boundary conceal
      // synchronously before it awaits authoritative session status.
      try { void Promise.resolve(options.onAccessDenied?.()).catch(() => {}); } catch { /* The list remains concealed and recoverable. */ }
    }
  }
  async function read(append: boolean) {
    if (getSnapshot().busy) return false;
    if (append && (!getSnapshot().nextCursor || getSnapshot().phase !== 'ready' || getSnapshot().uncertain)) return false;
    const after = append ? getSnapshot().nextCursor : null;
    request?.abort(); const active = request = new AbortController(), started = ++epoch;
    const previous = getSnapshot().passkeys;
    update({ phase: 'loading', busy: true, error: null, notice: null, uncertain: false,
      ...(append ? {} : { passkeys: Object.freeze([]), nextCursor: null }) });
    try {
      const page = readPasskeyPage(await options.client.list(viewer, after, active.signal), viewer);
      if (active.signal.aborted || started !== epoch) return false;
      if (append && page.passkeys.some(key => previous.some(existing => existing.id === key.id))) {
        throw new PasskeyManagementError('PASSKEY_MANAGEMENT_UNAVAILABLE', 502);
      }
      update({ phase: 'ready', passkeys: Object.freeze(append ? [...previous, ...page.passkeys] : [...page.passkeys]),
        nextCursor: page.nextCursor, busy: false, error: null, uncertain: false });
      return true;
    } catch (error) {
      if (active.signal.aborted || started !== epoch) return false;
      failure(error, false); return false;
    }
  }
  async function mutate(operation: 'rename' | 'remove', id: string, name?: string) {
    if (getSnapshot().phase !== 'ready' || getSnapshot().busy || getSnapshot().uncertain || !getSnapshot().passkeys.some(key => key.id === id)) return false;
    request?.abort(); const active = request = new AbortController(), started = ++epoch;
    update({ busy: true, error: null, notice: null, uncertain: false });
    let confirmed = false;
    try {
      const receipt = operation === 'rename'
        ? await options.client.rename(viewer, id, name ?? '', active.signal)
        : await options.client.remove(viewer, id, active.signal);
      readPasskeyMutationReceipt(receipt, viewer, id, operation);
      confirmed = true;
      if (active.signal.aborted || started !== epoch) return false;
      // The host rechecks its current identity/policy before another private list.
      // Removal of the current proof's key may deliberately conceal that host.
      if (options.onChanged && !await options.onChanged()) {
        if (active.signal.aborted || started !== epoch) return false;
        update({ phase: 'reauthenticate', passkeys: Object.freeze([]), nextCursor: null, busy: false,
          error: 'SESSION_REQUIRED', notice: null, uncertain: false });
        return false;
      }
      if (active.signal.aborted || started !== epoch) return false;
      const page = readPasskeyPage(await options.client.list(viewer, null, active.signal), viewer);
      if (active.signal.aborted || started !== epoch) return false;
      update({ phase: 'ready', passkeys: Object.freeze([...page.passkeys]), nextCursor: page.nextCursor,
        busy: false, error: null, notice: operation === 'rename' ? 'renamed' : 'removed', uncertain: false });
      return true;
    } catch (error) {
      if (active.signal.aborted || started !== epoch) return false;
      failure(error, !confirmed);
      if (active.signal.aborted || started !== epoch) return false;
      // A confirmed native write stays confirmed if only its following read failed.
      if (confirmed && getSnapshot().phase !== 'reauthenticate') update({ notice: operation === 'rename' ? 'renamed' : 'removed' });
      return false;
    }
  }
  return {
    subscribe(listener: () => void) { return managerState.subscribe(listener); },
    getSnapshot,
    getServerSnapshot: () => initial,
    refresh: () => read(false),
    loadMore: () => read(true),
    rename: (id: string, name: string) => mutate('rename', id, name),
    remove: (id: string) => mutate('remove', id),
    conceal,
  };
}
export type PasskeyManagerController = ReturnType<typeof createPasskeyManagerController>;
