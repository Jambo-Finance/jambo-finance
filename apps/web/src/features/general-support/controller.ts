import { contiguousMessageEnd, mergeMessages } from '../../lib/message-sequence';
import { isGeneralSupportCategory, supportCategoryRequiresDetails, type GeneralSupportCategory } from '../../lib/general-support-topics';
import type { AccessMember, AccessPage, AccessReceipt, Binding, Claim, ClaimDecisionReceipt, ClaimPage, ClaimRequestReceipt, Operation, Receipt,
  Message, StaffIdentity, StaffPage, StaffQueue, SupportClient, Ticket, TicketList, TicketView, Viewer } from './contracts';

export type SupportNotice = 'unavailable' | 'accessLost' | 'sessionEnded' | 'changed' | 'invalid' | 'saved';
type Channel = 'list' | 'read' | 'staff' | 'claims' | 'access' | 'write';
type Request = { epoch: number; abort: AbortController };
type Command = Readonly<{ operation: Operation; input: Readonly<Record<string, unknown>> }>;
export type SupportSnapshot = Readonly<{
  phase: 'idle' | 'loading' | 'ready' | 'concealed' | 'unavailable' | 'error';
  binding: Binding | null; ticketId: string | null; tickets: Ticket[]; nextAfterId: string | null;
  queue: StaffQueue; queueStatus: 'loading' | 'ready' | 'unavailable' | null;
  claims: ClaimPage | null; claimStatus: 'loading' | 'ready' | 'unavailable' | null;
  history: 'loading' | 'ready' | 'unavailable' | null;
  view: TicketView | null; staff: StaffIdentity[]; nextStaff: string | null; staffOpen: boolean;
  access: AccessPage | null; accessOpen: boolean;
  subject: string; body: string; category: GeneralSupportCategory | null; selectedStaff: string;
  busy: boolean; loadingMore: boolean; uncertain: boolean; refreshRequired: boolean; notice: SupportNotice | null;
}>;
const initial = (): SupportSnapshot => ({ phase: 'idle', binding: null, ticketId: null, tickets: [], nextAfterId: null, history: null,
  queue: 'all', queueStatus: null, claims: null, claimStatus: null,
  view: null, staff: [], nextStaff: null, staffOpen: false, access: null, accessOpen: false,
  subject: '', body: '', category: null, selectedStaff: '', busy: false, loadingMore: false, uncertain: false, refreshRequired: false, notice: null });
const canonical = (value: string, maximum: number): string | null => {
  const result = value.replace(/\r\n?/g, '\n').trim();
  return result && !result.includes('\u0000') && result === result.toWellFormed()
    && new TextEncoder().encode(result).length <= maximum ? result : null;
};
const unique = <T,>(rows: T[], key: (row: T) => string) => [...new Map(rows.map(row => [key(row), row])).values()];
const uuid = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const statusOf = (error: unknown) => error && typeof error === 'object'
  ? Number('statusCode' in error ? error.statusCode : 'status' in error ? error.status : 0) : 0;
const requesterAccessDenied = (error: unknown) => statusOf(error) === 403
  && error !== null && typeof error === 'object' && 'code' in error && error.code === 'GENERAL_SUPPORT_ACCESS_DENIED';

/** Memory-only presentation state. Server services authorize every operation. */
export function createGeneralSupportController(port: SupportClient, options: {
  newRequestId?: () => string; onViewerChanged?: () => void; onSessionEnded?: () => void; onConceal?: () => void;
  onRequesterRead?: (binding: Binding, ticketId: string | null, result: 'available' | 'denied') => void;
} = {}) {
  let state = initial(), epoch = 0;
  let pending: Command | null = null;
  const listeners = new Set<() => void>();
  const requests = new Map<Channel, Request>();
  const newId = options.newRequestId ?? (() => crypto.randomUUID());
  function update(patch: Partial<SupportSnapshot>) {
    state = Object.freeze({ ...state, ...patch }); listeners.forEach(listener => listener());
  }
  function cancel() {
    epoch++;
    for (const request of requests.values()) request.abort.abort();
    requests.clear();
  }
  function conceal() {
    cancel(); pending = null;
    // Clear facts and unsent text before a reentrant parent observer runs.
    update({ ...initial(), phase: 'concealed' }); options.onConceal?.();
  }
  function invalidate(notice: SupportNotice = 'accessLost') {
    conceal(); update({ phase: 'unavailable', notice });
  }
  function start(channel: Channel): Request {
    requests.get(channel)?.abort.abort();
    const request = { epoch, abort: new AbortController() }; requests.set(channel, request); return request;
  }
  const active = (channel: Channel, request: Request) => requests.get(channel) === request
    && request.epoch === epoch && !request.abort.signal.aborted;
  function sameViewer(value: Viewer): boolean {
    if (!state.binding || value.viewerUserId !== state.binding.userId || value.viewerSessionId !== state.binding.sessionId) {
      invalidate(); options.onViewerChanged?.(); return false;
    }
    return true;
  }
  function failure(error: unknown, operation: 'read' | 'history' | 'write' = 'read') {
    const status = statusOf(error);
    const write = operation === 'write';
    if (status === 401 || status === 403) {
      invalidate(status === 401 ? 'sessionEnded' : 'accessLost');
      if (status === 401) options.onSessionEnded?.();
    } else if (operation === 'history') {
      update({ history: 'unavailable' });
    } else if (status === 409 || status === 400) {
      pending = null;
      update({ busy: false, uncertain: false, loadingMore: false, notice: status === 409 ? 'changed' : 'invalid' });
    } else update({ busy: false, loadingMore: false, uncertain: write,
      notice: write ? null : 'unavailable', ...(state.phase === 'loading' ? { phase: 'error' as const } : {}) });
  }
  function readyToWrite() { return state.phase === 'ready' && state.binding && !state.busy
    && !state.loadingMore && !state.refreshRequired && !pending && state.notice !== 'changed'; }
  function actorInput() {
    return { expectedViewerUserId: state.binding!.userId, requestId: newId() };
  }
  function staffInput() {
    const permissions = state.view?.permissions;
    return permissions?.staffRevision && permissions.membershipRevision
      ? { staffRevision: permissions.staffRevision, membershipRevision: permissions.membershipRevision } : null;
  }
  function isAdmin() {
    return state.binding?.mode === 'staff' && state.binding.manageAccess && state.view?.permissions.assign === true;
  }
  function available() { return state.view?.ticket.status === 'open' && state.view.ticket.assignee === null; }
  async function requestClaims(ticketId: string, admin: boolean, request: Request, afterId?: string | null) {
    try {
      return await port.request<ClaimPage>('listClaims', {
        ticketId, pendingOnly: admin, ...(afterId && { afterId }),
      }, request.abort.signal);
    } catch (error) {
      if (active('claims', request) && [401, 403].includes(statusOf(error))) failure(error);
      return null;
    }
  }
  async function receiveClaims(ticketId: string, admin: boolean, request: Request,
    response: ReturnType<typeof requestClaims>, previous?: ClaimPage) {
    const data = await response;
    if (!active('claims', request) || state.phase !== 'ready' || state.view?.ticket.id !== ticketId) return;
    if (!data) { update({ claimStatus: 'unavailable', claims: null }); return; }
    if (!sameViewer(data) || !active('claims', request)) return;
    if (admin !== isAdmin() || data.claims.some(row => row.ticketId !== ticketId || (row.requester !== undefined) !== admin)) {
      invalidate('unavailable'); return;
    }
    update({ claimStatus: 'ready', claims: { ...data,
      claims: previous ? unique([...previous.claims, ...data.claims], row => row.claimId) : data.claims } });
  }
  async function loadClaims(more = false) {
    const { binding, view, claims } = state;
    if (state.phase !== 'ready' || binding?.mode !== 'staff' || !view || state.busy || pending
      || (more && !claims?.nextAfterId)) return;
    const admin = isAdmin(), request = start('claims');
    const ticketId = view.ticket.id, previous = more ? claims! : undefined;
    update({ claimStatus: 'loading', claims: previous ?? null });
    if (!active('claims', request)) return;
    await receiveClaims(ticketId, admin, request, requestClaims(ticketId, admin, request, previous?.nextAfterId), previous);
  }
  async function read(more = false, overlapClaims = false) {
    const { ticketId: id, binding } = state;
    if (!id || !binding || (more && !state.view?.nextAfter)) return;
    const report = !more && binding.mode === 'requester' ? options.onRequesterRead : undefined;
    const request = start('read');
    const previous = state.view;
    if (more) update({ loadingMore: true });
    else {
      requests.get('claims')?.abort.abort();
      update({ phase: 'loading', view: null, staff: [], staffOpen: false, selectedStaff: '', claims: null, claimStatus: null });
    }
    if (!active('read', request)) return;
    const admin = binding.manageAccess;
    let claimRequest: Request | undefined;
    try {
      const detail = port.request<TicketView>(binding.mode === 'staff' ? 'readStaff' : 'read', {
        ticketId: id, ...(more ? { after: previous!.nextAfter } : {}),
      }, request.abort.signal);
      // Claims can start under admitted Staff scope, but their response stays
      // outside the snapshot until this exact ticket independently authorizes.
      const claimPage = overlapClaims && !more && binding.mode === 'staff' && active('read', request)
        ? requestClaims(id, admin, claimRequest = start('claims')) : null;
      const result = await detail;
      if (!active('read', request) || !sameViewer(result) || !active('read', request)) return;
      if (!uuid(result.ticket.id) || result.ticket.id !== id
        || (state.binding?.mode === 'requester' && !result.permissions.requester)) { invalidate(); return; }
      const messages = more ? mergeMessages(previous?.messages ?? [], result.messages) : result.messages;
      const stagedClaims = claimRequest && claimPage && admin === (binding.manageAccess && result.permissions.assign)
        ? { request: claimRequest, page: claimPage } : null;
      if (!stagedClaims) claimRequest?.abort.abort();
      update({ phase: 'ready', view: { ...result, messages }, loadingMore: false,
        ...(stagedClaims && { claimStatus: 'loading' as const }) });
      if (!more && binding.mode === 'staff' && active('read', request)) {
        if (stagedClaims) await receiveClaims(id, admin, stagedClaims.request, stagedClaims.page);
        else await loadClaims();
      }
    } catch (error) {
      claimRequest?.abort.abort();
      if (!active('read', request)) return;
      failure(error);
      if (requesterAccessDenied(error)) report?.(binding, id, 'denied');
      return;
    }
    if (active('read', request)) report?.(binding, id, 'available');
  }
  async function list(more = false) {
    const { binding, ticketId, queue } = state;
    if (!binding || (more && !state.nextAfterId)) return;
    const ownHistory = binding.mode === 'requester';
    const report = ownHistory && !more ? options.onRequesterRead : undefined;
    const request = start('list');
    const previous = state.tickets;
    const after = state.nextAfterId;
    if (!ownHistory) update({ queueStatus: 'loading', ...(more ? {} : { tickets: [], nextAfterId: null }) });
    else if (more) update({ loadingMore: true });
    else update({ phase: 'ready', history: 'loading', tickets: [], nextAfterId: null, loadingMore: false });
    if (!active('list', request)) return;
    try {
      const result = await port.request<TicketList>(ownHistory ? 'listOwn' : 'listStaff',
        { ...(more ? { afterId: after } : {}), ...(!ownHistory && queue !== 'all' ? { queue } : {}) }, request.abort.signal);
      if (!active('list', request) || !sameViewer(result) || !active('list', request)) return;
      update({ ...(!ticketId && { phase: 'ready' as const }), tickets: more ? unique([...previous, ...result.tickets], row => row.id) : result.tickets,
        nextAfterId: result.nextAfterId, ...(ownHistory ? { loadingMore: false, history: 'ready' as const } : { queueStatus: 'ready' as const }) });
    } catch (error) {
      if (!active('list', request)) return;
      if (!ownHistory && ![401, 403].includes(statusOf(error))) {
        update({ queueStatus: 'unavailable', ...(!ticketId && { phase: 'ready' as const }) });
      } else failure(error, ownHistory && !more ? 'history' : 'read');
      if (requesterAccessDenied(error)) report?.(binding, null, 'denied');
      return;
    }
    if (active('list', request)) report?.(binding, null, 'available');
  }
  async function refreshAfterReply(previous: TicketView, acknowledged: Message) {
    if (!state.binding) return;
    const request = start('read');
    const after = previous.nextAfter ?? contiguousMessageEnd(mergeMessages(previous.messages));
    // The acknowledged reply stays visible even when it is beyond the next page.
    // The cursor still points to unread history; the UI marks that sequence gap.
    update({ view: { ...previous, messages: mergeMessages(previous.messages, [acknowledged]) },
      loadingMore: true, refreshRequired: true });
    if (!active('read', request)) return;
    try {
      const result = await port.request<TicketView>(state.binding.mode === 'staff' ? 'readStaff' : 'read', {
        ticketId: previous.ticket.id, after,
      }, request.abort.signal);
      if (!active('read', request) || !sameViewer(result) || !active('read', request)) return;
      if (result.ticket.id !== previous.ticket.id
        || (state.binding?.mode === 'requester' && !result.permissions.requester)) { invalidate(); return; }
      update({ view: { ...result, messages: mergeMessages(previous.messages, result.messages, [acknowledged]) },
        loadingMore: false, refreshRequired: false, notice: 'saved' });
      if (state.binding?.mode === 'staff' && state.claimStatus === null && active('read', request)) await loadClaims();
    } catch (error) {
      if (!active('read', request)) return;
      failure(error); // The write is confirmed; a failed refresh is not an uncertain write.
    }
  }
  async function open(binding: Binding, ticketId?: string, queue: StaffQueue = 'all') {
    cancel(); pending = null;
    const started = epoch;
    if ((queue === 'needsApproval' && !binding.manageAccess) || (queue === 'myRequests' && binding.manageAccess)) queue = 'all';
    const phase = binding.mode === 'requester' && !ticketId ? 'ready' : 'loading';
    update({ ...initial(), phase, queue, binding: Object.freeze({ ...binding }), ticketId: ticketId ?? null });
    if (state.phase !== phase || epoch !== started || pending) return;
    if (ticketId) await read(false, true); else await list();
  }
  async function showQueue() {
    if ((state.phase === 'ready' || state.phase === 'loading' && state.ticketId)
      && state.binding?.mode === 'staff' && !state.busy && !pending && !state.queueStatus) await list();
  }
  async function changeQueue(queue: StaffQueue) {
    const { binding } = state;
    if (state.phase !== 'ready' || binding?.mode !== 'staff' || state.busy || pending
      || (queue === 'needsApproval' && !binding.manageAccess) || (queue === 'myRequests' && binding.manageAccess)) return;
    update({ queue });
    await list();
  }
  async function refresh() {
    if (!state.binding || state.busy) return;
    const binding = state.binding, ticketId = state.ticketId;
    if (binding.mode === 'requester' && !ticketId && state.phase === 'ready' && !pending && state.notice !== 'changed') {
      await list(); return;
    }
    await open(binding, ticketId ?? undefined, state.queue);
  }
  async function loadStaff(more = false) {
    if (state.phase !== 'ready' || !isAdmin()
      || state.busy || pending || (more && !state.nextStaff)) return;
    const request = start('staff'), previous = state.staff, after = state.nextStaff;
    update({ loadingMore: true, staffOpen: true, notice: null });
    if (!active('staff', request)) return;
    try {
      const result = await port.request<StaffPage>('staff', more ? { afterUserId: after } : {}, request.abort.signal);
      if (!active('staff', request) || !sameViewer(result) || !active('staff', request)) return;
      update({ staff: more ? unique([...previous, ...result.staff], row => row.userId) : result.staff,
        nextStaff: result.nextAfterUserId, loadingMore: false });
    } catch (error) { if (active('staff', request)) failure(error); }
  }
  async function loadAccess(more = false) {
    if (state.phase !== 'ready' || !state.binding?.manageAccess || state.busy || pending
      || (more && !state.access?.nextAfterUserId)) return;
    const request = start('access'), previous = state.access;
    update({ loadingMore: true, accessOpen: true, notice: null });
    if (!active('access', request)) return;
    try {
      const result = await port.request<AccessPage>('listAccess', more ? { afterUserId: previous!.nextAfterUserId } : {}, request.abort.signal);
      if (!active('access', request) || !sameViewer(result) || !active('access', request)) return;
      update({ access: { ...result, members: more
        ? unique([...(previous?.members ?? []), ...result.members], row => row.userId) : result.members }, loadingMore: false });
    } catch (error) { if (active('access', request)) failure(error); }
  }
  async function execute(command: Command): Promise<string | null> {
    if (state.phase !== 'ready' || !state.binding || state.busy) return null;
    const originalBinding = state.binding;
    for (const [channel, request] of requests) if (channel !== 'write') { request.abort.abort(); requests.delete(channel); }
    pending = command;
    const request = start('write');
    update({ busy: true, uncertain: false, notice: null, loadingMore: false,
      ...(state.queueStatus === 'loading' && { queueStatus: null }),
      ...(state.claimStatus === 'loading' && { claimStatus: null }),
      ...(state.history === 'loading' && { history: 'unavailable' }) });
    if (!active('write', request)) return null;
    try {
      const result = await port.request<Receipt | AccessReceipt | ClaimRequestReceipt | ClaimDecisionReceipt>(command.operation, command.input, request.abort.signal);
      if (!active('write', request) || !sameViewer(result) || !active('write', request)) return null;
      if (command.operation === 'setAccess') {
        if (!('targetUserId' in result) || result.targetUserId !== command.input.targetUserId
          || result.approved !== command.input.approved || result.membershipRevision !== command.input.targetMembershipRevision
          || result.action !== (command.input.approved ? 'staff.approved' : 'staff.revoked')) {
          invalidate('unavailable'); return null;
        }
      } else if (command.operation === 'requestClaim' || command.operation === 'decideClaim') {
        if (!('claimId' in result) || !uuid(result.claimId) || result.ticketId !== command.input.ticketId
          || (command.operation === 'requestClaim' ? !('initialState' in result) || result.initialState !== 'pending'
            : !('state' in result) || result.claimId !== command.input.claimId || result.state !== command.input.decision)) {
          invalidate('unavailable'); return null;
        }
      } else {
        const generatedPresetBody = command.operation === 'create' && command.input.body === undefined
          && isGeneralSupportCategory(command.input.category) && !supportCategoryRequiresDetails(command.input.category);
        const expectedAction = command.operation === 'create' ? 'ticket.created'
          : ['assign', 'claimForSelf'].includes(command.operation) ? 'ticket.assigned' : command.operation === 'resolve' ? 'ticket.resolved'
            : command.operation === 'reopen' ? 'ticket.reopened' : 'message.created';
        if (!('ticketId' in result) || !uuid(result.ticketId) || !('action' in result) || result.action !== expectedAction
          || (command.operation !== 'create' && result.ticketId !== command.input.ticketId)
          || (['create', 'replyRequester', 'replyStaff'].includes(command.operation)
            && (!('message' in result) || !result.message || (generatedPresetBody
              ? !canonical(result.message.body, 32768) : result.message.body !== command.input.body)))) { invalidate('unavailable'); return null; }
      }
      const created = command.operation === 'create' && 'ticketId' in result ? result.ticketId : null;
      pending = null;
      const wroteText = ['create', 'replyRequester', 'replyStaff'].includes(command.operation);
      update({ busy: false, uncertain: false, ...(wroteText && { body: '', subject: '' }),
        ...(created && { category: null }), selectedStaff: '', notice: 'saved' });
      if (!active('write', request) || state.phase !== 'ready' || state.binding !== originalBinding) return null;
      if (created) return created;
      if (['replyRequester', 'replyStaff'].includes(command.operation) && state.view && 'message' in result && result.message) {
        await refreshAfterReply(state.view, result.message);
      } else if (command.operation === 'setAccess') await loadAccess();
      else if (state.ticketId) {
        const refreshQueue = state.queueStatus !== null;
        await Promise.all([read(), ...(refreshQueue ? [list()] : [])]);
      } else await list();
      return null;
    } catch (error) { if (active('write', request)) failure(error, 'write'); return null; }
  }
  const command = (operation: Operation, input: Record<string, unknown>) =>
    execute(Object.freeze({ operation, input: Object.freeze({ ...input }) }));
  return {
    getSnapshot: () => state, getServerSnapshot: () => serverSnapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    open, conceal, invalidate, refresh, loadStaff, loadAccess, showQueue, changeQueue, loadClaims,
    moreTickets: () => state.phase === 'ready' && !state.busy && !pending && !state.loadingMore && state.queueStatus !== 'loading' ? list(true) : Promise.resolve(),
    moreMessages: () => state.phase === 'ready' && !state.busy && !pending && !state.loadingMore && !state.refreshRequired ? read(true) : Promise.resolve(),
    edit(fields: Partial<Pick<SupportSnapshot, 'subject' | 'body' | 'category' | 'selectedStaff'>>) {
      if (!readyToWrite()) return;
      const { category, ...draft } = fields;
      if (category !== undefined && (state.binding!.mode !== 'requester' || state.ticketId
        || (category !== null && !isGeneralSupportCategory(category)))) return;
      // A topic changes classification only. Keep the customer's deliberate wording intact.
      update({ ...draft, ...(category !== undefined && { category }), notice: null });
    },
    closeAccess() { if (!state.busy && !pending) { requests.get('access')?.abort.abort(); update({ accessOpen: false, access: null, loadingMore: false }); } },
    async create() {
      if (!readyToWrite() || state.binding!.mode !== 'requester' || state.ticketId) return null;
      const subject = canonical(state.subject, 512), body = canonical(state.body, 32768), category = state.category;
      if ((state.subject.trim() && !subject) || (state.body.trim() && !body)
        || ((!category || supportCategoryRequiresDetails(category)) && (!subject || !body))) {
        update({ notice: 'invalid' }); return null;
      }
      return command('create', { ...actorInput(), ...(category && { category }), ...(subject && { subject }), ...(body && { body }) });
    },
    async reply() {
      if (!readyToWrite() || !state.view) return;
      const body = canonical(state.body, 32768);
      if (!body) { update({ notice: 'invalid' }); return; }
      const identity = state.binding!.mode === 'staff' ? staffInput() : {};
      if (!identity || (state.binding!.mode === 'requester' && !state.view.permissions.requester)) return;
      await command(state.binding!.mode === 'staff' ? 'replyStaff' : 'replyRequester', {
        ...actorInput(), ...identity, ticketId: state.view.ticket.id, body,
      });
    },
    async requestClaim() {
      if (!readyToWrite() || state.binding?.mode !== 'staff' || state.binding.manageAccess
        || !available() || state.claimStatus !== 'ready' || state.claims?.claims.some(claim => claim.state === 'pending')) return;
      const identity = staffInput(); if (!identity || !state.view) return;
      await command('requestClaim', { ...actorInput(), ...identity, ticketId: state.view.ticket.id, expectedRevision: state.view.ticket.revision });
    },
    async claimForSelf() {
      if (!readyToWrite() || !isAdmin() || !available()) return;
      const identity = staffInput(); if (!identity || !state.view) return;
      await command('claimForSelf', { ...actorInput(), ...identity, ticketId: state.view.ticket.id, expectedRevision: state.view.ticket.revision });
    },
    async decideClaim(claim: Claim, decision: 'approved' | 'declined') {
      if (!readyToWrite() || !isAdmin() || !available() || state.claimStatus !== 'ready' || !state.claims?.claims.includes(claim)
        || !claim.requester || claim.state !== 'pending' || (decision === 'approved' && !claim.eligibleToApprove)) return;
      const identity = staffInput(); if (!identity || !state.view) return;
      await command('decideClaim', { ...actorInput(), ...identity, ticketId: state.view.ticket.id,
        expectedRevision: state.view.ticket.revision, claimId: claim.claimId, targetUserId: claim.requester.userId, decision });
    },
    async assign() {
      if (!readyToWrite() || !isAdmin() || !state.view) return;
      const identity = staffInput(), target = state.staff.find(row => row.userId === state.selectedStaff);
      if (!identity || !target) { update({ notice: 'invalid' }); return; }
      await command('assign', { ...actorInput(), ...identity, ticketId: state.view.ticket.id,
        expectedRevision: state.view.ticket.revision, targetUserId: target.userId,
        targetStaffRevision: target.staffRevision, targetMembershipRevision: target.membershipRevision });
    },
    async resolve() {
      if (!readyToWrite() || state.binding!.mode !== 'staff' || !state.view?.permissions.resolve || state.view.ticket.status !== 'open') return;
      const identity = staffInput(); if (!identity) return;
      await command('resolve', { ...actorInput(), ...identity, ticketId: state.view.ticket.id, expectedRevision: state.view.ticket.revision });
    },
    async reopen() {
      if (!readyToWrite() || !state.view?.permissions.requester || state.view.ticket.status !== 'resolved'
        || state.binding!.mode !== 'requester') return;
      await command('reopen', { ...actorInput(), ticketId: state.view.ticket.id, expectedRevision: state.view.ticket.revision });
    },
    async setAccess(target: AccessMember) {
      if (!readyToWrite() || !state.binding!.manageAccess || !state.access) return;
      const current = state.access.members.find(row => row.userId === target.userId);
      if (!current || current !== target) return;
      await command('setAccess', { ...actorInput(), targetUserId: target.userId,
        targetMembershipRevision: target.membershipRevision, expectedRevision: target.accessRevision,
        approved: !target.approved, staffRevision: state.access.staff.revision,
        membershipRevision: state.access.staff.membershipRevision });
    },
    retry() { return pending && !state.busy ? execute(pending) : Promise.resolve(null); },
  };
}
const serverSnapshot = Object.freeze(initial());
export type GeneralSupportController = ReturnType<typeof createGeneralSupportController>;
