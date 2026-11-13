import type { ClientConversationBinding, ClientConversationMessage, ClientConversationNotice, ClientConversationPort,
  ClientConversationReply, ClientConversationState } from './client-conversation-contracts';

const initial = (): ClientConversationState => ({ phase: 'idle', taxFilingCaseId: null, binding: null,
  workspace: null, draft: '', sending: false, uncertain: false, loadingMore: false, notice: null });
const serverSnapshot = initial();
export const sameClientConversationBinding = (a: ClientConversationBinding | null, b: ClientConversationBinding | null) =>
  !!a && !!b && a.userId === b.userId && a.sessionId === b.sessionId && a.generation === b.generation;
const sameSignIn = (a: ClientConversationBinding | null, b: ClientConversationBinding | null) =>
  !!a && !!b && a.userId === b.userId && a.sessionId === b.sessionId;
const statusOf = (error: unknown) => error && typeof error === 'object' && 'statusCode' in error ? error.statusCode : undefined;
const ordered = (messages: readonly ClientConversationMessage[]) => [...new Map(messages.map(message => [message.id, message])).values()]
  .sort((a, b) => BigInt(a.number) < BigInt(b.number) ? -1 : BigInt(a.number) > BigInt(b.number) ? 1 : 0);

/** In-memory presentation state. Server transactions enforce every permission. */
export function createClientConversationController(port: ClientConversationPort, options: {
  newId?: () => string; onViewerChanged?: () => void; onSessionEnded?: () => void;
  onResourceRead?: (binding: ClientConversationBinding, caseId: string, result: 'available' | 'denied') => void;
} = {}) {
  let state = initial(), epoch = 0;
  let request: AbortController | undefined, pageRequest: AbortController | undefined;
  let retained: { caseId: string; binding: ClientConversationBinding; draft: string } | null = null;
  let pending: ClientConversationReply | null = null;
  const listeners = new Set<() => void>();
  function update(patch: Partial<ClientConversationState>) { state = Object.freeze({ ...state, ...patch }); listeners.forEach(listener => listener()); }
  function cancel() { epoch++; request?.abort(); pageRequest?.abort(); request = undefined; pageRequest = undefined; }
  function forget() { retained = null; pending = null; }
  function invalidate(notice: ClientConversationNotice = 'accessLost') {
    cancel(); forget(); update({ ...initial(), taxFilingCaseId: state.taxFilingCaseId, phase: 'unavailable', notice });
  }
  function failed(error: unknown, fallback: ClientConversationNotice): boolean {
    const status = statusOf(error);
    if (status === 401 || status === 403) {
      invalidate(status === 401 ? 'sessionExpired' : 'accessLost');
      if (status === 401) options.onSessionEnded?.();
      return true;
    }
    update({ notice: status === 409 ? 'changed' : fallback }); return false;
  }
  function acceptViewer(value: { viewerUserId: string; viewerSessionId: string }, binding: ClientConversationBinding) {
    if (value.viewerUserId === binding.userId && value.viewerSessionId === binding.sessionId) return true;
    invalidate(); options.onViewerChanged?.(); return false;
  }
  const active = (started: number, abort: AbortController) => started === epoch && !abort.signal.aborted;
  function conceal() {
    if (state.binding && state.taxFilingCaseId && state.phase === 'ready') retained = {
      caseId: state.taxFilingCaseId, binding: state.binding, draft: state.draft,
    };
    // Abort cannot undo a reply that may already have committed. Retain the same
    // request privately for an explicit retry after rechecking the same sign-in.
    if (state.sending && pending && retained) retained.draft = pending.body;
    cancel(); update({ ...initial(), phase: 'concealed' });
  }
  async function open(caseId: string, binding: ClientConversationBinding, force = false) {
    if (!force && state.phase === 'ready' && state.taxFilingCaseId === caseId && sameClientConversationBinding(state.binding, binding)) return;
    if (!force && state.phase === 'loading' && state.taxFilingCaseId === caseId && sameClientConversationBinding(state.binding, binding)) return;
    const keep = retained?.caseId === caseId && sameSignIn(retained.binding, binding);
    if (!keep) forget();
    cancel(); const abort = request = new AbortController(), started = epoch;
    update({ ...initial(), taxFilingCaseId: caseId, binding, phase: 'loading' });
    if (!active(started, abort)) return;
    try {
      const value = await port.read({ taxFilingCaseId: caseId, expectedViewerUserId: binding.userId,
        expectedViewerSessionId: binding.sessionId }, abort.signal);
      if (!active(started, abort) || !acceptViewer(value, binding) || !active(started, abort)) return;
      if (value.workspace.taxFilingCase.id !== caseId) { invalidate(); return; }
      let notice: ClientConversationNotice | null = null;
      if (pending && pending.membershipRevision !== value.workspace.membershipRevision) { forget(); notice = 'changed'; }
      retained = { caseId, binding, draft: retained?.draft ?? '' };
      update({ phase: 'ready', workspace: value.workspace, draft: retained.draft, uncertain: !!pending, notice });
    } catch (error) {
      if (!active(started, abort)) return;
      if (!failed(error, 'loadFailed')) update({ phase: 'error', workspace: null });
      if (statusOf(error) === 403 && error && typeof error === 'object' && 'resourceDenied' in error && error.resourceDenied === true) {
        options.onResourceRead?.(binding, caseId, 'denied');
      }
      return;
    }
    if (active(started, abort)) options.onResourceRead?.(binding, caseId, 'available');
  }
  async function refresh() {
    const caseId = state.taxFilingCaseId, binding = state.binding;
    if (!caseId || !binding || state.sending || state.uncertain) return;
    if (state.phase === 'ready') retained = { caseId, binding, draft: state.draft };
    await open(caseId, binding, true);
  }
  async function more() {
    const { workspace, binding, taxFilingCaseId: caseId } = state;
    if (state.phase !== 'ready' || !workspace?.nextAfter || !binding || !caseId || state.loadingMore || state.sending) return;
    const after = workspace.nextAfter, started = epoch, abort = pageRequest = new AbortController();
    update({ loadingMore: true, notice: null });
    if (!active(started, abort)) return;
    try {
      const value = await port.read({ taxFilingCaseId: caseId, after, expectedViewerUserId: binding.userId,
        expectedViewerSessionId: binding.sessionId }, abort.signal);
      if (!active(started, abort) || !acceptViewer(value, binding) || !active(started, abort)) return;
      if (value.workspace.taxFilingCase.id !== caseId || value.workspace.membershipRevision !== workspace.membershipRevision) {
        invalidate('changed'); return;
      }
      update({ workspace: { ...workspace, messages: ordered([...workspace.messages, ...value.workspace.messages]), nextAfter: value.workspace.nextAfter }, loadingMore: false });
    } catch (error) {
      if (!active(started, abort)) return;
      if (!failed(error, 'moreFailed')) update({ loadingMore: false });
    }
  }
  async function send() {
    const { workspace, binding, taxFilingCaseId: caseId } = state;
    if (state.phase !== 'ready' || !workspace || !binding || !caseId || state.sending || state.loadingMore) return;
    if (!pending) {
      const body = state.draft.replace(/\r\n?/g, '\n').trim();
      if (!body || body.includes('\0') || body !== body.toWellFormed() || new TextEncoder().encode(body).length > 32768) {
        update({ notice: 'invalidReply' }); return;
      }
      pending = Object.freeze({ taxFilingCaseId: caseId, membershipRevision: workspace.membershipRevision,
        clientRequestId: (options.newId ?? (() => crypto.randomUUID()))(), body,
        expectedViewerUserId: binding.userId, expectedViewerSessionId: binding.sessionId });
    }
    const input = pending, started = epoch, abort = request = new AbortController();
    retained = { caseId, binding, draft: state.draft };
    update({ sending: true, notice: null });
    if (!active(started, abort)) return;
    try {
      const value = await port.reply(input, abort.signal);
      if (!active(started, abort) || !acceptViewer(value, binding) || !active(started, abort)) return;
      if (value.message.authorUserId !== binding.userId || value.message.body !== input.body) { invalidate(); return; }
      pending = null; retained = { caseId, binding, draft: '' };
      update({ workspace: { ...workspace, messages: ordered([...workspace.messages, value.message]) }, draft: '',
        sending: false, uncertain: false, notice: 'replySaved' });
    } catch (error) {
      if (!active(started, abort)) return;
      const status = statusOf(error);
      if (failed(error, 'replyUnconfirmed')) return;
      if (status === 400 || status === 409) {
        pending = null; update({ sending: false, uncertain: false, notice: status === 409 ? 'changed' : 'replyRejected' });
      } else update({ sending: false, uncertain: true, notice: 'replyUnconfirmed' });
    }
  }
  return {
    getSnapshot: () => state, getServerSnapshot: () => serverSnapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    open, refresh, more, send, conceal, invalidate,
    setDraft(draft: string) {
      if (state.phase !== 'ready' || state.sending || state.uncertain || pending) return;
      update({ draft, notice: null });
      if (retained) retained.draft = draft;
    },
    async checkConversation() {
      if (!state.binding || !state.taxFilingCaseId || state.sending) return;
      const caseId = state.taxFilingCaseId, binding = state.binding;
      // A first-page read cannot prove that an uncertain reply did not commit
      // later in the conversation. Keep its exact request and frozen composer.
      retained = { caseId, binding, draft: state.draft };
      await open(caseId, binding, true);
    },
  };
}
export type ClientConversationController = ReturnType<typeof createClientConversationController>;
