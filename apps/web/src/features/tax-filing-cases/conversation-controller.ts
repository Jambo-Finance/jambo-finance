import type { SupportAssignmentInput, Notice, SupportPickerState, StaffReplyInput, ConversationResponse,
  ConversationOperations, ConversationState, SupportRevocationInput, SupportRevocationState } from './conversation-contracts';

const emptyPicker = (): SupportPickerState => ({ open: false, loading: false, submitting: false, uncertain: false,
  staff: [], nextAfterUserId: null, selectedUserId: null, kind: 'escalation', reason: '', error: null });
const emptyRevocation = (): SupportRevocationState => ({ target: null, reason: '', submitting: false, uncertain: false, error: null });
const initial = (): ConversationState => ({ phase: 'idle', taxFilingCaseId: null, viewerUserId: null,
  workspace: null, draft: '', sending: false, replyUncertain: false, loadingMessages: false,
  loadingTeam: false, notice: null, picker: emptyPicker(), revocation: emptyRevocation() });
type Channel = 'read' | 'messages' | 'newMessages' | 'team' | 'staff' | 'reply' | 'assignment' | 'revocation';
type Ticket = { epoch: number; abort: AbortController };
type QuietRefreshPilot = {
  caseId: string;
  viewer: { userId: string; sessionId: string };
  intervalMs: number;
  backoffLimitMs: number;
  hasCurrentAdmission: () => boolean;
};

function statusOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return;
  const value = error as { statusCode?: number; status?: number };
  return value.statusCode ?? value.status;
}
function canonical(value: string, maximum: number): string | undefined {
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (!text || text.includes('\u0000') || text !== text.toWellFormed()
    || new TextEncoder().encode(text).length > maximum) return;
  return text;
}
function internal(envelope: ConversationResponse, caseId: string): boolean {
  return !!envelope.viewerUserId && envelope.workspace.taxFilingCase.id === caseId
    && envelope.workspace.access.kind !== 'client' && !!envelope.workspace.supportTeam;
}
function unique<T>(rows: T[], key: (row: T) => string): T[] {
  return [...new Map(rows.map((row) => [key(row), row])).values()];
}

function mergeMessages(first: ConversationResponse['workspace']['messages'], second: typeof first) {
  return unique([...first, ...second], row => row.id)
    .sort((a, b) => BigInt(a.number) < BigInt(b.number) ? -1 : BigInt(a.number) > BigInt(b.number) ? 1 : 0);
}

function contiguousMessageEnd(messages: ConversationResponse['workspace']['messages']) {
  let cursor = BigInt(0);
  for (const message of messages) {
    const number = BigInt(message.number);
    if (number !== cursor + BigInt(1)) break;
    cursor = number;
  }
  return cursor.toString();
}

/** Presentation state only. All real permissions remain in server services. */
export function createConversationController(port: ConversationOperations, options: { newId?: () => string } = {}) {
  const newId = options.newId ?? (() => crypto.randomUUID());
  let state = initial();
  const listeners = new Set<() => void>();
  const requests = new Map<Channel, Ticket>();
  let epoch = 0;
  let retainedDraft = '';
  let retainedViewer: string | null = null;
  let pendingReply: StaffReplyInput | null = null;
  let pendingAssignment: SupportAssignmentInput | null = null;
  let retainedPicker = emptyPicker();
  let pendingRevocation: SupportRevocationInput | null = null;
  let retainedRevocation = emptyRevocation();

  function update(patch: Partial<ConversationState>) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }
  function cancelAll() {
    epoch += 1;
    for (const ticket of requests.values()) ticket.abort.abort();
    requests.clear();
  }
  function start(channel: Channel): Ticket {
    if (channel !== 'newMessages') stopNewMessages();
    requests.get(channel)?.abort.abort();
    const ticket = { epoch, abort: new AbortController() };
    requests.set(channel, ticket);
    return ticket;
  }
  const active = (channel: Channel, ticket: Ticket) =>
    ticket.epoch === epoch && requests.get(channel) === ticket && !ticket.abort.signal.aborted;
  function stopNewMessages() {
    requests.get('newMessages')?.abort.abort();
  }
  function forget() {
    retainedDraft = ''; retainedViewer = null; pendingReply = null;
    pendingAssignment = null; retainedPicker = emptyPicker();
    pendingRevocation = null; retainedRevocation = emptyRevocation();
  }
  function invalidate(reason: 'accessLost' | 'sessionExpired' = 'accessLost') {
    cancelAll(); forget();
    update({ ...initial(), taxFilingCaseId: state.taxFilingCaseId, phase: 'unavailable', notice: reason });
  }
  function failure(error: unknown, notice: Notice): boolean {
    const status = statusOf(error);
    if (status === 401 || status === 403) { invalidate(status === 401 ? 'sessionExpired' : 'accessLost'); return true; }
    update({ notice: status === 409 ? 'changed' : notice });
    return false;
  }
  function sameViewer(response: { viewerUserId: string }): boolean {
    if (!response.viewerUserId || response.viewerUserId !== state.viewerUserId) {
      // Do not merge another account's facts or retry its mutation through the
      // old account's retained intent. A fresh read/admission is required.
      invalidate();
      // The parent shell can observe the changed native viewer and conceal its
      // own admission. Only the identifier survives; all case content is gone.
      if (response.viewerUserId) update({ viewerUserId: response.viewerUserId });
      return false;
    }
    return true;
  }
  function accept(envelope: ConversationResponse, caseId: string): boolean {
    if (!internal(envelope, caseId)) { invalidate(); return false; }
    if (retainedViewer && retainedViewer !== envelope.viewerUserId) forget();
    retainedViewer = envelope.viewerUserId;
    // A refresh cannot silently move an uncertain old send onto a new grant.
    if (pendingReply && pendingReply.grantId !== envelope.workspace.permissions.staffReply?.grantId) {
      pendingReply = null; retainedDraft = ''; update({ notice: 'changed' });
    }
    if (!envelope.workspace.permissions.pickSupportStaff) {
      pendingAssignment = null; retainedPicker = emptyPicker();
      pendingRevocation = null; retainedRevocation = emptyRevocation();
    }
    return true;
  }
  async function load(caseId: string, preserve: boolean, read = port.read) {
    if (!preserve) forget();
    else if (state.phase === 'ready') {
      retainedDraft = state.draft; retainedViewer = state.viewerUserId;
      retainedPicker = state.picker;
      retainedRevocation = state.revocation;
    }
    cancelAll();
    update({ ...initial(), phase: 'loading', taxFilingCaseId: caseId });
    const ticket = start('read');
    try {
      const envelope = await read({ taxFilingCaseId: caseId }, ticket.abort.signal);
      if (!active('read', ticket) || !accept(envelope, caseId) || !active('read', ticket)) return;
      const picker = pendingAssignment ? { ...retainedPicker, open: true, loading: false,
        submitting: false, uncertain: true, error: 'assignmentFailed' as const } : emptyPicker();
      const revocation = pendingRevocation ? { ...retainedRevocation,
        submitting: false, uncertain: true, error: 'revocationFailed' as const } : emptyRevocation();
      update({ phase: 'ready', viewerUserId: envelope.viewerUserId, workspace: envelope.workspace,
        draft: retainedDraft, replyUncertain: !!pendingReply, picker, revocation });
    } catch (error) {
      if (!active('read', ticket)) return;
      if (!failure(error, 'loadFailed')) update({ phase: 'error', workspace: null });
    }
  }
  async function open(taxFilingCaseId: string, read?: ConversationOperations['read']) { await load(taxFilingCaseId, false, read); }
  async function refresh(read?: ConversationOperations['read']) {
    if (state.taxFilingCaseId && !state.sending && !state.picker.submitting && !state.revocation.submitting) await load(state.taxFilingCaseId, true, read);
  }
  function conceal() {
    if (!state.taxFilingCaseId || state.phase === 'unavailable') return;
    if (state.phase === 'ready') {
      retainedDraft = state.draft; retainedViewer = state.viewerUserId; retainedPicker = state.picker;
      retainedRevocation = state.revocation;
    }
    cancelAll();
    update({ ...initial(), taxFilingCaseId: state.taxFilingCaseId, phase: 'concealed' });
  }
  async function refreshNewMessages(viewer: { userId: string; sessionId: string }, canPublish = () => true) {
    const view = state.workspace;
    const grantId = view?.permissions.staffReply?.grantId;
    if (!port.readNewMessages || !view || !grantId || !viewer.sessionId || viewer.userId !== state.viewerUserId
      || state.phase !== 'ready' || state.sending || state.loadingMessages || state.loadingTeam
      || state.picker.open || state.revocation.target || requests.has('newMessages')) return 'paused';
    const after = contiguousMessageEnd(view.messages);
    const ticket = start('newMessages');
    try {
      const page = await port.readNewMessages({ taxFilingCaseId: view.taxFilingCase.id, after, grantId,
        expectedViewerUserId: viewer.userId, expectedViewerSessionId: viewer.sessionId }, ticket.abort.signal);
      if (!active('newMessages', ticket) || state.workspace !== view || !canPublish()) return 'paused';
      if (!sameViewer(page)) return 'paused';
      if (page.taxFilingCaseId !== view.taxFilingCase.id) { invalidate(); return 'paused'; }
      if (page.messages.length === 0) return 'empty';
      update({ workspace: { ...view, messages: mergeMessages(view.messages, page.messages), nextAfter: page.nextAfter } });
      return 'updated';
    } catch (error) {
      if (!active('newMessages', ticket) || !canPublish()) return 'paused';
      const status = statusOf(error);
      if (status === 401 || status === 403) {
        invalidate(status === 401 ? 'sessionExpired' : 'accessLost');
        return 'paused';
      }
      return 'failed';
    } finally {
      if (requests.get('newMessages') === ticket) requests.delete('newMessages');
    }
  }

  /** Only a selected, freshly admitted Staff route opts into the trial. */
  function startQuietRefresh(pilot: QuietRefreshPilot) {
    const { caseId, viewer, intervalMs, backoffLimitMs, hasCurrentAdmission } = pilot;
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1_000
      || !Number.isSafeInteger(backoffLimitMs) || backoffLimitMs < intervalMs || backoffLimitMs > 300_000) {
      throw new RangeError('The Case refresh trial requires a bounded interval.');
    }
    let stopped = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const admitted = () => !stopped && hasCurrentAdmission() && state.phase === 'ready'
      && state.taxFilingCaseId === caseId && state.viewerUserId === viewer.userId && !!state.workspace?.permissions.staffReply;
    const eligible = () => admitted() && document.visibilityState === 'visible' && document.hasFocus();
    function pause() {
      clearTimeout(timer);
      timer = undefined;
      stopNewMessages();
    }
    function schedule(delay: number) {
      if (timer !== undefined || inFlight || !eligible()) return;
      timer = setTimeout(async () => {
        timer = undefined;
        if (!eligible()) return;
        inFlight = true;
        const result = await refreshNewMessages(viewer, eligible);
        inFlight = false;
        const next = result === 'empty' || result === 'failed' ? Math.min(delay * 2, backoffLimitMs) : intervalMs;
        schedule(next);
      }, delay);
    }
    function reconcile() {
      if (eligible()) schedule(intervalMs);
      else pause();
    }
    listeners.add(reconcile);
    document.addEventListener('visibilitychange', reconcile);
    window.addEventListener('focus', reconcile);
    window.addEventListener('blur', reconcile);
    reconcile();
    return () => {
      stopped = true;
      listeners.delete(reconcile);
      document.removeEventListener('visibilitychange', reconcile);
      window.removeEventListener('focus', reconcile);
      window.removeEventListener('blur', reconcile);
      pause();
    };
  }
  async function loadMoreMessages() {
    const view = state.workspace;
    if (state.phase !== 'ready' || !view?.nextAfter || state.loadingMessages || state.sending
      || state.picker.submitting || state.revocation.submitting) return;
    const ticket = start('messages');
    update({ loadingMessages: true, notice: null });
    try {
      const envelope = await port.read({ taxFilingCaseId: view.taxFilingCase.id, after: view.nextAfter }, ticket.abort.signal);
      if (!active('messages', ticket)) return;
      if (!sameViewer(envelope)) return;
      if (!accept(envelope, view.taxFilingCase.id) || !active('messages', ticket)) return;
      const messages = mergeMessages(state.workspace?.messages ?? [], envelope.workspace.messages);
      // Conversation pagination refreshes permission hints, but does not replace
      // a separately paged team with the workspace endpoint's first25 members.
      // Team rows remain display facts from their last read; explicit workspace
      // refresh replaces them. They are never used to authorize a mutation.
      update({ workspace: { ...envelope.workspace, messages,
        supportTeam: state.workspace?.supportTeam ?? envelope.workspace.supportTeam }, loadingMessages: false,
        draft: retainedDraft, replyUncertain: !!pendingReply,
        ...(!envelope.workspace.permissions.pickSupportStaff ? { picker: emptyPicker(), revocation: emptyRevocation() } : {}) });
    } catch (error) {
      if (!active('messages', ticket)) return;
      if (!failure(error, 'moreMessagesFailed')) update({ loadingMessages: false });
    }
  }
  async function loadMoreTeam() {
    const view = state.workspace;
    if (state.phase !== 'ready' || !view?.supportTeam?.nextCursor || state.loadingTeam) return;
    const ticket = start('team');
    update({ loadingTeam: true, notice: null });
    try {
      const page = await port.team({ taxFilingCaseId: view.taxFilingCase.id, cursor: view.supportTeam.nextCursor }, ticket.abort.signal);
      if (!active('team', ticket) || state.phase !== 'ready' || !state.workspace?.supportTeam) return;
      if (!sameViewer(page)) return;
      update({ workspace: { ...state.workspace, supportTeam: { ...page,
        members: unique([...state.workspace.supportTeam.members, ...page.members], (row) => row.userId) } }, loadingTeam: false });
    } catch (error) {
      if (!active('team', ticket)) return;
      if (!failure(error, 'teamFailed')) update({ loadingTeam: false });
    }
  }
  async function staffPage(more: boolean) {
    const view = state.workspace;
    if (state.phase !== 'ready' || !view?.permissions.pickSupportStaff || state.picker.loading
      || state.picker.submitting || state.picker.uncertain || pendingRevocation || state.revocation.target
      || (more && !state.picker.nextAfterUserId)) return;
    const ticket = start('staff');
    update({ picker: { ...state.picker, open: true, loading: true, error: null } });
    try {
      const page = await port.staff({ taxFilingCaseId: view.taxFilingCase.id,
        ...(more ? { afterUserId: state.picker.nextAfterUserId! } : {}) }, ticket.abort.signal);
      if (!active('staff', ticket) || !state.workspace?.permissions.pickSupportStaff || !state.picker.open) return;
      if (!sameViewer(page)) return;
      update({ picker: { ...state.picker, loading: false, staff: more
        ? unique([...state.picker.staff, ...page.staff], (row) => row.userId) : page.staff,
      nextAfterUserId: page.nextAfterUserId } });
    } catch (error) {
      if (!active('staff', ticket)) return;
      if (!failure(error, 'staffFailed')) update({ picker: { ...state.picker, loading: false, error: 'staffFailed' } });
    }
  }
  function closePicker() {
    if (state.picker.submitting || state.picker.uncertain) return;
    requests.get('staff')?.abort.abort(); requests.delete('staff');
    update({ picker: emptyPicker() });
  }
  const editablePicker = () => state.picker.open && !state.picker.submitting && !state.picker.uncertain;
  function selectStaff(userId: string) {
    if (editablePicker() && state.picker.staff.some((row) => row.userId === userId)) {
      update({ picker: { ...state.picker, selectedUserId: userId } });
    }
  }
  function setAssignmentKind(kind: 'primary' | 'escalation') {
    if (editablePicker() && (kind === 'primary' || kind === 'escalation')) update({ picker: { ...state.picker, kind } });
  }
  function setAssignmentReason(reason: string) {
    if (editablePicker()) update({ picker: { ...state.picker, reason } });
  }
  function setDraft(draft: string) {
    if (state.phase !== 'ready' || state.sending || pendingReply) return;
    retainedDraft = draft; update({ draft });
  }
  async function performReply(input: StaffReplyInput) {
    const ticket = start('reply');
    update({ sending: true, replyUncertain: false, notice: null });
    try {
      const receipt = await port.reply(input, ticket.abort.signal);
      if (!active('reply', ticket) || state.phase !== 'ready' || !state.workspace) return;
      if (!sameViewer(receipt)) return;
      pendingReply = null; retainedDraft = '';
      update({ draft: '', sending: false, replyUncertain: false, notice: 'sent',
        workspace: { ...state.workspace, messages: mergeMessages(state.workspace.messages, [receipt]) } });
    } catch (error) {
      if (!active('reply', ticket)) return;
      const status = statusOf(error);
      if (failure(error, status === 400 ? 'replyRejected' : 'sendFailed')) return;
      if (status === 409 || status === 400) pendingReply = null;
      update({ sending: false, replyUncertain: !!pendingReply });
    }
  }
  async function sendReply() {
    const view = state.workspace;
    if (state.phase !== 'ready' || !view?.permissions.staffReply || state.sending || state.loadingMessages
      || state.picker.submitting || state.revocation.target || pendingAssignment || pendingRevocation || pendingReply) return;
    const body = canonical(state.draft, 32768);
    if (!body) return;
    pendingReply = { taxFilingCaseId: view.taxFilingCase.id, grantId: view.permissions.staffReply.grantId,
      clientRequestId: newId(), body };
    await performReply(pendingReply);
  }
  async function retryReply() {
    if (state.phase !== 'ready' || state.sending || state.loadingMessages || state.picker.submitting
      || state.revocation.target || pendingAssignment || pendingRevocation || !pendingReply) return;
    if (pendingReply.grantId !== state.workspace?.permissions.staffReply?.grantId) {
      pendingReply = null; retainedDraft = ''; update({ draft: '', replyUncertain: false, notice: 'changed' }); return;
    }
    await performReply(pendingReply);
  }
  async function performAssignment(input: SupportAssignmentInput) {
    const ticket = start('assignment');
    update({ picker: { ...state.picker, submitting: true, uncertain: false, error: null }, notice: null });
    try {
      const receipt = await port.assign(input, ticket.abort.signal);
      if (!active('assignment', ticket)) return;
      if (!sameViewer(receipt)) return;
      pendingAssignment = null; retainedPicker = emptyPicker();
      update({ picker: emptyPicker(), notice: null });
      // A known saved assignment must not be submitted again if refresh fails.
      const refreshEpoch = epoch + 1;
      await load(input.taxFilingCaseId, true);
      if (epoch !== refreshEpoch || state.taxFilingCaseId !== input.taxFilingCaseId) return;
      if (state.phase === 'error') update({ notice: 'assignmentSavedRefreshFailed' });
      else if (state.phase === 'ready') update({ notice: 'assigned' });
    } catch (error) {
      if (!active('assignment', ticket)) return;
      const status = statusOf(error);
      const notice = status === 400 ? 'assignmentRejected' : 'assignmentFailed';
      if (failure(error, notice)) return;
      if (status === 409 || status === 400) pendingAssignment = null;
      update({ picker: { ...state.picker, submitting: false, uncertain: !!pendingAssignment,
        error: status === 409 ? 'changed' : notice } });
    }
  }
  async function assignSupportStaff() {
    const view = state.workspace;
    const picker = state.picker;
    if (state.phase !== 'ready' || !view?.permissions.pickSupportStaff || !editablePicker()
      || state.sending || state.loadingMessages || state.revocation.target || pendingReply || pendingRevocation || pendingAssignment) return;
    const reason = canonical(picker.reason, 1024);
    if (!reason || !picker.selectedUserId || !picker.staff.some((row) => row.userId === picker.selectedUserId)) return;
    // Adding help cannot accidentally demote the primary through a target-slot
    // replacement. Explicit primary replacement remains a separate visible choice.
    if (picker.kind === 'escalation' && view.supportTeam?.members.some((row) =>
      row.userId === picker.selectedUserId && row.supportRole === 'primary')) return;
    pendingAssignment = { taxFilingCaseId: view.taxFilingCase.id, staffUserId: picker.selectedUserId,
      kind: picker.kind, expectedTaxFilingCaseRevision: view.taxFilingCase.revision, reason, requestId: newId() };
    retainedPicker = picker;
    await performAssignment(pendingAssignment);
  }
  async function retryAssignment() {
    if (state.phase !== 'ready' || state.picker.submitting || state.sending || state.loadingMessages
      || state.revocation.target || pendingReply || pendingRevocation || !pendingAssignment) return;
    if (!state.workspace?.permissions.pickSupportStaff) { invalidate(); return; }
    await performAssignment(pendingAssignment);
  }
  function chooseRevocation(grantId: string) {
    const view = state.workspace;
    if (state.phase !== 'ready' || !view?.permissions.pickSupportStaff || state.sending || state.loadingMessages
      || state.picker.open || pendingReply || pendingAssignment || pendingRevocation || state.revocation.submitting) return;
    const target = view.supportTeam?.members.find((member) => member.grantId === grantId);
    if (target) update({ revocation: { ...emptyRevocation(), target } });
  }
  function cancelRevocation() {
    if (!state.revocation.submitting && !pendingRevocation) update({ revocation: emptyRevocation() });
  }
  function setRevocationReason(reason: string) {
    if (state.revocation.target && !state.revocation.submitting && !pendingRevocation) {
      update({ revocation: { ...state.revocation, reason } });
    }
  }
  async function performRevocation(input: SupportRevocationInput) {
    const ticket = start('revocation');
    update({ revocation: { ...state.revocation, submitting: true, uncertain: false, error: null }, notice: null });
    try {
      const receipt = await port.revoke(input, ticket.abort.signal);
      if (!active('revocation', ticket)) return;
      if (!sameViewer(receipt)) return;
      pendingRevocation = null; retainedRevocation = emptyRevocation();
      update({ revocation: emptyRevocation(), notice: null });
      const refreshEpoch = epoch + 1;
      await load(input.taxFilingCaseId, true);
      if (epoch !== refreshEpoch || state.taxFilingCaseId !== input.taxFilingCaseId) return;
      if (state.phase === 'error') update({ notice: 'revocationSavedRefreshFailed' });
      else if (state.phase === 'ready') update({ notice: 'revoked' });
    } catch (error) {
      if (!active('revocation', ticket)) return;
      const status = statusOf(error);
      const notice = status === 400 ? 'revocationRejected' : 'revocationFailed';
      if (failure(error, notice)) return;
      if (status === 409 || status === 400) pendingRevocation = null;
      update({ revocation: { ...state.revocation, submitting: false, uncertain: !!pendingRevocation,
        error: status === 409 ? 'changed' : notice } });
    }
  }
  async function revokeSupportAssignment() {
    const view = state.workspace;
    const removal = state.revocation;
    if (state.phase !== 'ready' || !view?.permissions.pickSupportStaff || !removal.target || removal.submitting
      || state.sending || state.loadingMessages || state.picker.open || pendingReply || pendingAssignment || pendingRevocation) return;
    const reason = canonical(removal.reason, 1024);
    if (!reason || !view.supportTeam?.members.some((member) => member.grantId === removal.target?.grantId)) return;
    pendingRevocation = { taxFilingCaseId: view.taxFilingCase.id, grantId: removal.target.grantId,
      expectedTaxFilingCaseRevision: view.taxFilingCase.revision, reason, requestId: newId() };
    retainedRevocation = removal;
    await performRevocation(pendingRevocation);
  }
  async function retryRevocation() {
    if (state.phase !== 'ready' || state.revocation.submitting || state.sending || state.loadingMessages
      || pendingReply || pendingAssignment || !pendingRevocation) return;
    if (!state.workspace?.permissions.pickSupportStaff) { invalidate(); return; }
    await performRevocation(pendingRevocation);
  }
  return { getSnapshot: () => state, subscribe: (listener: () => void) => {
    listeners.add(listener); return () => { listeners.delete(listener); };
  }, open, refresh, refreshNewMessages, startQuietRefresh, conceal, invalidate, loadMoreMessages, loadMoreTeam,
  openPicker: () => staffPage(false), loadMoreStaff: () => staffPage(true), selectStaff,
  setAssignmentKind, setAssignmentReason, closePicker, assignSupportStaff, retryAssignment,
  chooseRevocation, cancelRevocation, setRevocationReason, revokeSupportAssignment, retryRevocation,
  setDraft, sendReply, retryReply, dispose: () => { cancelAll(); forget(); update(initial()); listeners.clear(); } };
}

export type ConversationController = ReturnType<typeof createConversationController>;
