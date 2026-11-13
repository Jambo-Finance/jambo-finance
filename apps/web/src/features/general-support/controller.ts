import type { AccessMember, AccessPage, AccessReceipt, Binding, Operation, Receipt,
  Message, StaffIdentity, StaffPage, SupportClient, Ticket, TicketList, TicketView, Viewer } from './contracts';

export type SupportNotice = 'unavailable' | 'accessLost' | 'sessionEnded' | 'changed' | 'invalid' | 'saved';
type Channel = 'list' | 'read' | 'staff' | 'access' | 'write';
type Request = { epoch: number; abort: AbortController };
type Command = Readonly<{ operation: Operation; input: Readonly<Record<string, unknown>> }>;
export type SupportSnapshot = Readonly<{
  phase: 'idle' | 'loading' | 'ready' | 'concealed' | 'unavailable' | 'error';
  binding: Binding | null; ticketId: string | null; tickets: Ticket[]; nextAfterId: string | null;
  history: 'loading' | 'ready' | 'unavailable' | null;
  view: TicketView | null; staff: StaffIdentity[]; nextStaff: string | null; staffOpen: boolean;
  access: AccessPage | null; accessOpen: boolean;
  subject: string; body: string; selectedStaff: string;
  busy: boolean; loadingMore: boolean; uncertain: boolean; refreshRequired: boolean; notice: SupportNotice | null;
}>;
const initial = (): SupportSnapshot => ({ phase: 'idle', binding: null, ticketId: null, tickets: [], nextAfterId: null, history: null,
  view: null, staff: [], nextStaff: null, staffOpen: false, access: null, accessOpen: false,
  subject: '', body: '', selectedStaff: '', busy: false, loadingMore: false, uncertain: false, refreshRequired: false, notice: null });
const canonical = (value: string, maximum: number): string | null => {
  const result = value.replace(/\r\n?/g, '\n').trim();
  return result && !result.includes('\u0000') && result === result.toWellFormed()
    && new TextEncoder().encode(result).length <= maximum ? result : null;
};
const unique = <T,>(rows: T[], key: (row: T) => string) => [...new Map(rows.map(row => [key(row), row])).values()];
const orderedMessages = (messages: Message[]) => unique(messages, row => row.id)
  .sort((a, b) => BigInt(a.number) < BigInt(b.number) ? -1 : BigInt(a.number) > BigInt(b.number) ? 1 : 0);
function contiguousEnd(messages: Message[]): string {
  let last = BigInt(0);
  for (const message of orderedMessages(messages)) {
    if (BigInt(message.number) !== last + BigInt(1)) break;
    last = BigInt(message.number);
  }
  return last.toString();
}
const uuid = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

/** Memory-only presentation state. Server services authorize every operation. */
export function createGeneralSupportController(port: SupportClient, options: {
  newRequestId?: () => string; onViewerChanged?: () => void; onSessionEnded?: () => void; onConceal?: () => void;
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
    const status = error && typeof error === 'object'
      ? Number('statusCode' in error ? error.statusCode : 'status' in error ? error.status : 0) : 0;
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
  async function read(more = false) {
    const id = state.ticketId;
    if (!id || !state.binding || (more && !state.view?.nextAfter)) return;
    const request = start('read');
    const previous = state.view;
    if (more) update({ loadingMore: true });
    else update({ phase: 'loading', view: null, staff: [], staffOpen: false, selectedStaff: '' });
    if (!active('read', request)) return;
    try {
      const result = await port.request<TicketView>(state.binding.mode === 'staff' ? 'readStaff' : 'read', {
        ticketId: id, ...(more ? { after: previous!.nextAfter } : {}),
      }, request.abort.signal);
      if (!active('read', request) || !sameViewer(result) || !active('read', request)) return;
      if (!uuid(result.ticket.id) || result.ticket.id !== id
        || (state.binding?.mode === 'requester' && !result.permissions.requester)) { invalidate(); return; }
      const messages = more ? unique([...(previous?.messages ?? []), ...result.messages], row => row.id)
        .sort((a, b) => BigInt(a.number) < BigInt(b.number) ? -1 : BigInt(a.number) > BigInt(b.number) ? 1 : 0) : result.messages;
      update({ phase: 'ready', view: { ...result, messages }, loadingMore: false });
    } catch (error) { if (active('read', request)) failure(error); }
  }
  async function list(more = false) {
    const binding = state.binding;
    if (!binding || (more && !state.nextAfterId)) return;
    const ownHistory = binding.mode === 'requester';
    const request = start('list');
    const previous = state.tickets;
    const after = state.nextAfterId;
    if (more) update({ loadingMore: true });
    else update({ phase: ownHistory ? 'ready' : 'loading', history: ownHistory ? 'loading' : null,
      tickets: [], nextAfterId: null, loadingMore: false });
    if (!active('list', request)) return;
    try {
      const result = await port.request<TicketList>(ownHistory ? 'listOwn' : 'listStaff',
        more ? { afterId: after } : {}, request.abort.signal);
      if (!active('list', request) || !sameViewer(result) || !active('list', request)) return;
      update({ phase: 'ready', tickets: more ? unique([...previous, ...result.tickets], row => row.id) : result.tickets,
        nextAfterId: result.nextAfterId, loadingMore: false, history: ownHistory ? 'ready' : null });
    } catch (error) { if (active('list', request)) failure(error, ownHistory && !more ? 'history' : 'read'); }
  }
  async function refreshAfterReply(previous: TicketView, acknowledged: Message) {
    if (!state.binding) return;
    const request = start('read');
    const after = previous.nextAfter ?? contiguousEnd(previous.messages);
    // The acknowledged reply stays visible even when it is beyond the next page.
    // The cursor still points to unread history; the UI marks that sequence gap.
    update({ view: { ...previous, messages: orderedMessages([...previous.messages, acknowledged]) },
      loadingMore: true, refreshRequired: true });
    if (!active('read', request)) return;
    try {
      const result = await port.request<TicketView>(state.binding.mode === 'staff' ? 'readStaff' : 'read', {
        ticketId: previous.ticket.id, after,
      }, request.abort.signal);
      if (!active('read', request) || !sameViewer(result) || !active('read', request)) return;
      if (result.ticket.id !== previous.ticket.id
        || (state.binding?.mode === 'requester' && !result.permissions.requester)) { invalidate(); return; }
      update({ view: { ...result, messages: orderedMessages([...previous.messages, ...result.messages, acknowledged]) },
        loadingMore: false, refreshRequired: false, notice: 'saved' });
    } catch (error) {
      if (!active('read', request)) return;
      failure(error); // The write is confirmed; a failed refresh is not an uncertain write.
    }
  }
  async function open(binding: Binding, ticketId?: string) {
    cancel(); pending = null;
    const started = epoch;
    const phase = binding.mode === 'requester' && !ticketId ? 'ready' : 'loading';
    update({ ...initial(), phase, binding: Object.freeze({ ...binding }), ticketId: ticketId ?? null });
    if (state.phase !== phase || epoch !== started || pending) return;
    if (ticketId) await read(); else await list();
  }
  async function refresh() {
    if (!state.binding || state.busy) return;
    const binding = state.binding, ticketId = state.ticketId;
    if (binding.mode === 'requester' && !ticketId && state.phase === 'ready' && !pending && state.notice !== 'changed') {
      await list(); return;
    }
    await open(binding, ticketId ?? undefined);
  }
  async function loadStaff(more = false) {
    if (state.phase !== 'ready' || state.binding?.mode !== 'staff' || !state.view?.permissions.assign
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
      ...(state.history === 'loading' && { history: 'unavailable' }) });
    if (!active('write', request)) return null;
    try {
      const result = await port.request<Receipt | AccessReceipt>(command.operation, command.input, request.abort.signal);
      if (!active('write', request) || !sameViewer(result) || !active('write', request)) return null;
      if (command.operation === 'setAccess') {
        if (!('targetUserId' in result) || result.targetUserId !== command.input.targetUserId
          || result.approved !== command.input.approved || result.membershipRevision !== command.input.targetMembershipRevision
          || result.action !== (command.input.approved ? 'staff.approved' : 'staff.revoked')) {
          invalidate('unavailable'); return null;
        }
      } else {
        const expectedAction = command.operation === 'create' ? 'ticket.created'
          : command.operation === 'assign' ? 'ticket.assigned' : command.operation === 'resolve' ? 'ticket.resolved'
            : command.operation === 'reopen' ? 'ticket.reopened' : 'message.created';
        if (!('ticketId' in result) || !uuid(result.ticketId) || result.action !== expectedAction
          || (command.operation !== 'create' && result.ticketId !== command.input.ticketId)
          || (['create', 'replyRequester', 'replyStaff'].includes(command.operation)
            && (!result.message || result.message.body !== command.input.body))) { invalidate('unavailable'); return null; }
      }
      const created = command.operation === 'create' && 'ticketId' in result ? result.ticketId : null;
      pending = null;
      update({ busy: false, uncertain: false, body: '', subject: '', selectedStaff: '', notice: 'saved' });
      if (!active('write', request) || state.phase !== 'ready' || state.binding !== originalBinding) return null;
      if (created) return created;
      if (['replyRequester', 'replyStaff'].includes(command.operation) && state.view && 'message' in result && result.message) {
        await refreshAfterReply(state.view, result.message);
      } else if (command.operation === 'setAccess') await loadAccess();
      else if (state.ticketId) await read();
      else await list();
      return null;
    } catch (error) { if (active('write', request)) failure(error, 'write'); return null; }
  }
  const command = (operation: Operation, input: Record<string, unknown>) =>
    execute(Object.freeze({ operation, input: Object.freeze({ ...input }) }));
  return {
    getSnapshot: () => state, getServerSnapshot: () => serverSnapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    open, conceal, invalidate, refresh, loadStaff, loadAccess,
    moreTickets: () => state.phase === 'ready' && !state.busy && !pending && !state.loadingMore ? list(true) : Promise.resolve(),
    moreMessages: () => state.phase === 'ready' && !state.busy && !pending && !state.loadingMore && !state.refreshRequired ? read(true) : Promise.resolve(),
    edit(fields: Partial<Pick<SupportSnapshot, 'subject' | 'body' | 'selectedStaff'>>) {
      if (readyToWrite()) update({ ...fields, notice: null });
    },
    closeAccess() { if (!state.busy && !pending) { requests.get('access')?.abort.abort(); update({ accessOpen: false, access: null, loadingMore: false }); } },
    async create() {
      if (!readyToWrite() || state.binding!.mode !== 'requester' || state.ticketId) return null;
      const subject = canonical(state.subject, 512), body = canonical(state.body, 32768);
      if (!subject || !body) { update({ notice: 'invalid' }); return null; }
      return command('create', { ...actorInput(), subject, body });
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
    async assign() {
      if (!readyToWrite() || state.binding!.mode !== 'staff' || !state.view?.permissions.assign) return;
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
