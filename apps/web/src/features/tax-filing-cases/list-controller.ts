import type { ConversationListCursor, ConversationListOperations, ConversationListScope,
  ConversationListState } from './list-contracts';

/** Memory-only list state; the parent shell owns admission and content lifecycle. */
export function createConversationListController(port: ConversationListOperations, options: {
  onConceal?: () => void; onViewerChanged?: () => void;
} = {}) {
  const empty = (phase: ConversationListState['phase'], scope: ConversationListScope): ConversationListState =>
    ({ phase, scope, viewerUserId: null, rows: [], nextCursor: null, notice: null });
  let state = empty('idle', 'staff');
  let epoch = 0;
  let request: AbortController | undefined;
  let viewer: string | null = null;
  let cursor: ConversationListCursor | undefined;
  const listeners = new Set<() => void>();
  function update(next: ConversationListState) { state = next; for (const listener of listeners) listener(); }
  function cancel() { epoch++; request?.abort(); request = undefined; }
  async function load(scope: ConversationListScope, next?: ConversationListCursor, read = port.list) {
    cancel(); const generation = epoch; const current = request = new AbortController();
    cursor = next;
    options.onConceal?.();
    if (epoch !== generation || current.signal.aborted) return;
    update(empty('loading', scope));
    try {
      const page = await read({ scope, cursor: next }, current.signal);
      if (epoch !== generation || current.signal.aborted) return;
      if (page.scope !== scope || !page.viewerUserId) throw new Error('Invalid list response.');
      if (viewer !== null && viewer !== page.viewerUserId) {
        options.onViewerChanged?.();
        if (epoch !== generation || current.signal.aborted) return;
        // A cursor belongs to one viewer's result set, never the next account.
        cursor = undefined;
        if (next) { await load(scope); return; }
      }
      viewer = page.viewerUserId;
      update({ phase: 'ready', scope, viewerUserId: viewer, rows: page.taxFilingCases,
        nextCursor: page.nextCursor, notice: null });
    } catch (error) {
      if (epoch !== generation || current.signal.aborted) return;
      const status = error && typeof error === 'object' && 'statusCode' in error ? error.statusCode : undefined;
      const unavailable = status === 401 || status === 403;
      if (unavailable) {
        viewer = null; options.onViewerChanged?.();
        if (epoch !== generation || current.signal.aborted) return;
      }
      update({ ...empty(unavailable ? 'unavailable' : 'error', scope), notice:
        status === 401 ? 'sessionExpired' : status === 403 ? 'accessLost' : status === 409 ? 'changed' : 'loadFailed' });
    }
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    open: (scope: ConversationListScope = 'staff', read?: ConversationListOperations['list']) => load(scope, undefined, read),
    refresh: () => load(state.scope, cursor),
    nextPage: () => state.phase === 'ready' && state.nextCursor ? load(state.scope, state.nextCursor) : Promise.resolve(),
    firstPage: () => load(state.scope),
    conceal() { cancel(); options.onConceal?.(); update(empty('concealed', state.scope)); },
    invalidate() { cancel(); viewer = null; cursor = undefined; options.onConceal?.();
      options.onViewerChanged?.(); update(empty('unavailable', state.scope)); },
    dispose() { cancel(); viewer = null; cursor = undefined; update(empty('idle', 'staff')); listeners.clear(); },
  };
}
export type ConversationListController = ReturnType<typeof createConversationListController>;
