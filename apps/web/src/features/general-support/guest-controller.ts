import { contiguousMessageEnd, mergeMessages } from '../../lib/message-sequence';
import { supportCategoryRequiresDetails } from '../../lib/general-support-topics';
import type { GuestBinding, GuestChallenge, GuestClient, GuestInput, GuestMessage, GuestOperation, GuestReceipt,
  GuestResults, GuestStatus, GuestView } from './guest-contracts';
import { GuestSupportRequestError, sameGuestBinding } from './guest-http-client';

type WriteOperation = Exclude<GuestOperation, 'status' | 'read'>;
export const signInIssues = ['lostAuthenticator', 'lostEmail', 'forgotPassword', 'missingCode', 'passkeyTrouble', 'otherAccount'] as const;
type SignInIssue = typeof signInIssues[number];
type Command = { [Operation in WriteOperation]: Readonly<{ operation: Operation; input: Readonly<GuestInput[Operation]> }> }[WriteOperation];
export type GuestNotice = 'codeNotice' | 'chooseRecoveryTopic' | 'savedRequest' | 'savedReply' | 'savedReopen' | 'closed' | 'expired' | 'codeExpired'
  | 'codeInvalid' | 'codeNotQueued' | 'attemptsExhausted' | 'limited' | 'invalid' | 'changed' | 'unavailable' | 'refreshFailed' | 'accessRequired' | 'bindingChanged';
export type GuestSnapshot = Readonly<{
  phase: 'checking' | 'required' | 'challenge' | 'compose' | 'ticket' | 'mismatch' | 'closing' | 'concealed' | 'unavailable';
  generation: number; binding: GuestBinding | null; challenge: GuestChallenge | null; ticketCreated: boolean;
  mode: 'new' | 'existing' | 'signIn'; issue: SignInIssue | null; requestedAuthenticatorHelp: boolean;
  reference: string; email: string; code: string; subject: string; body: string; bodyEdited: boolean;
  view: GuestView | null; busy: boolean; loadingMore: boolean; uncertain: boolean; refreshRequired: boolean;
  notice: GuestNotice | null; pendingOperation: WriteOperation | null; resendReady: boolean; codeExpired: boolean; clockRevision: number;
}>;
export type GuestOutcome = Readonly<{ operation: GuestOperation; generation: number; binding: GuestBinding | null;
  challengeId?: string; ticketId?: string }>;
type Request = { generation: number; abort: AbortController; started: number };
const uuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const canonical = (value: string, maximum: number): string | null => {
  const text = value.replace(/\r\n?/g, '\n').trim();
  return text && !text.includes('\u0000') && text === text.toWellFormed() && new TextEncoder().encode(text).length <= maximum ? text : null;
};
const monotonicNow = () => performance.now();

/** Ticket-only presentation state. It neither creates nor consumes a native Auth session. */
export function createGuestSupportController(port: GuestClient, options: {
  locale: 'en' | 'sw'; ticketId?: string; now?: () => number; requestId?: () => string;
  issueSubjects: Readonly<Record<'en' | 'sw', Record<SignInIssue | 'authenticatorRequest', string>>>;
  onConceal?: () => void; onContextChanged?: () => void;
}) {
  const now = options.now ?? monotonicNow, requestId = options.requestId ?? (() => crypto.randomUUID());
  let generation = 0, targetTicketId = options.ticketId, challengeBlocked = false;
  const initial = (): GuestSnapshot => ({ phase: 'checking', generation, binding: null, challenge: null, ticketCreated: false,
    mode: targetTicketId ? 'existing' : 'new', issue: null, requestedAuthenticatorHelp: false,
    reference: targetTicketId ?? '', email: '', code: '', subject: '', body: '', bodyEdited: false,
    view: null, busy: false, loadingMore: false, uncertain: false, refreshRequired: false, notice: null, pendingOperation: null,
    resendReady: false, codeExpired: false, clockRevision: 0 });
  let state = Object.freeze(initial()), pending: Command | null = null;
  // Retain only the preset choice and edit flag across concealment, never the customer's text.
  // Restore it only after the server confirms the same challenge or ticket proof.
  let hiddenChoice: { issue: SignInIssue; challengeId?: string; binding: GuestBinding | null; requestedAuthenticatorHelp: boolean; bodyEdited: boolean } | null = null;
  let proofDeadline: number | null = null, codeDeadline: number | null = null, resendDeadline: number | null = null, rateDeadline: number | null = null;
  const requests = new Map<'status' | 'read' | 'write', Request>(), listeners = new Set<() => void>();
  const contextListeners = new Set<() => void>();
  function contextChanged() { options.onContextChanged?.(); contextListeners.forEach(listener => listener()); }
  const serverSnapshot = state;
  function update(patch: Partial<GuestSnapshot>) {
    const next = { ...state, ...patch, generation };
    // Only an untouched, verified new request gets a suggestion. Send always uses the visible draft.
    if (next.phase === 'compose' && !next.ticketCreated && !next.bodyEdited) {
      next.body = next.mode === 'signIn' && next.issue === 'lostAuthenticator' && next.requestedAuthenticatorHelp
        ? options.issueSubjects[options.locale].authenticatorRequest : '';
    }
    state = Object.freeze(next); listeners.forEach(listener => listener());
  }
  function cancel() {
    generation++; for (const request of requests.values()) request.abort.abort(); requests.clear();
  }
  function clear(phase: GuestSnapshot['phase'], notice: GuestNotice | null = null) {
    if ((phase === 'checking' || phase === 'concealed') && !notice) {
      if (state.phase !== 'concealed' && state.phase !== 'checking') {
        hiddenChoice = state.mode === 'signIn' && state.issue && (state.phase === 'challenge' || state.phase === 'compose')
          ? { issue: state.issue, challengeId: state.challenge?.id, binding: state.binding,
            requestedAuthenticatorHelp: state.requestedAuthenticatorHelp, bodyEdited: state.bodyEdited } : null;
      }
    } else hiddenChoice = null;
    cancel(); pending = null; proofDeadline = null; codeDeadline = null; resendDeadline = null; rateDeadline = null; challengeBlocked = false;
    update({ ...initial(), phase, notice }); options.onConceal?.();
  }
  function conceal(notice: GuestNotice | null = null) { clear('concealed', notice); }
  function expire() {
    if (!state.ticketCreated && !options.ticketId) targetTicketId = undefined;
    clear('concealed', 'expired');
  }
  function tick() {
    if (proofDeadline !== null && now() >= proofDeadline) { expire(); return; }
    const expired = challengeBlocked || (codeDeadline !== null && now() >= codeDeadline);
    const ready = resendDeadline !== null && now() >= resendDeadline && (rateDeadline === null || now() >= rateDeadline);
    update({ codeExpired: expired, resendReady: ready, clockRevision: state.clockRevision + 1, ...(expired && state.phase === 'challenge'
      && !state.busy && state.notice !== 'attemptsExhausted'
      ? { notice: 'codeExpired' as const } : {}) });
  }
  function nextDelay() {
    const next = [proofDeadline, codeDeadline, resendDeadline, rateDeadline].filter((value): value is number => value !== null && value > now());
    return next.length ? Math.max(0, Math.min(...next) - now()) : null;
  }
  function start(channel: 'status' | 'read' | 'write'): Request {
    requests.get(channel)?.abort.abort(); const request = { generation, abort: new AbortController(), started: now() };
    requests.set(channel, request); return request;
  }
  function active(channel: 'status' | 'read' | 'write', request: Request) {
    return request.generation === generation && requests.get(channel) === request && !request.abort.signal.aborted;
  }
  function currentBinding(binding: GuestBinding) {
    return sameGuestBinding(state.binding, binding) && proofDeadline !== null && now() < proofDeadline;
  }
  function installClock(status: GuestStatus, started: number) {
    if (status.state === 'active' && status.binding) {
      const deadline = started + Math.max(0, Math.min(1_800_000, Date.parse(status.binding.expiresAt) - Date.parse(status.serverNow)));
      proofDeadline = sameGuestBinding(state.binding, status.binding) && proofDeadline !== null ? Math.min(proofDeadline, deadline) : deadline;
      if (now() >= proofDeadline) { expire(); return false; }
    }
    if (status.state === 'challenge' && status.challenge) {
      if (state.challenge?.id !== status.challenge.id) challengeBlocked = false;
      codeDeadline = started + Math.max(0, Math.min(600_000, Date.parse(status.challenge.expiresAt) - Date.parse(status.serverNow)));
      resendDeadline = started + Math.max(0, Date.parse(status.challenge.resendAt) - Date.parse(status.serverNow));
    }
    update({ clockRevision: state.clockRevision + 1 }); return true;
  }
  function denied(notice: GuestNotice = 'accessRequired') { clear('required', notice); }
  function failure(error: unknown, write = false) {
    const status = error instanceof GuestSupportRequestError ? error.statusCode : 0;
    const code = error instanceof GuestSupportRequestError ? error.code : '';
    if (code === 'GENERAL_GUEST_CODE_INVALID' || code === 'GENERAL_GUEST_CODE_EXPIRED' || code === 'GENERAL_GUEST_CODE_EXHAUSTED') {
      pending = null; challengeBlocked = code !== 'GENERAL_GUEST_CODE_INVALID';
      update({ busy: false, uncertain: false, pendingOperation: null, code: '', codeExpired: challengeBlocked, notice: code.endsWith('EXHAUSTED')
        ? 'attemptsExhausted' : code.endsWith('EXPIRED') ? 'codeExpired' : 'codeInvalid' }); return;
    }
    if (code === 'GENERAL_GUEST_CONTEXT_CHANGED' || code === 'GENERAL_GUEST_CHALLENGE_CHANGED') { denied('bindingChanged'); return; }
    if (code === 'GENERAL_GUEST_ACCESS_REQUIRED' || code === 'GENERAL_GUEST_BROWSER_REQUIRED' || status === 401 || status === 403) { denied(); return; }
    if (status === 429) {
      pending = null; const retry = error instanceof GuestSupportRequestError ? error.retryAfterMs : null;
      rateDeadline = now() + (retry ?? 60_000);
      update({ busy: false, loadingMore: false, uncertain: false, pendingOperation: null, notice: 'limited', resendReady: false,
        clockRevision: state.clockRevision + 1 }); return;
    }
    if (status === 400 || status === 409) {
      pending = null; update({ busy: false, loadingMore: false, uncertain: false, pendingOperation: null,
        refreshRequired: status === 409, notice: status === 409 ? 'changed' : 'invalid' }); return;
    }
    update({ busy: false, loadingMore: false, uncertain: write,
      ...(write ? {} : { phase: state.binding && state.view ? 'ticket' as const : 'unavailable' as const }),
      notice: write ? null : state.refreshRequired ? 'refreshFailed' : 'unavailable' });
  }
  function outcome(operation: GuestOperation, ticketId?: string): GuestOutcome {
    return Object.freeze({ operation, generation, binding: state.binding,
      ...(state.challenge ? { challengeId: state.challenge.id } : {}), ...(ticketId ? { ticketId } : {}) });
  }
  function isCurrent(value: GuestOutcome) {
    return value.generation === generation && (value.binding === null ? state.binding === null : currentBinding(value.binding))
      && (!value.challengeId || state.challenge?.id === value.challengeId);
  }
  function readyToWrite() { tick(); return (state.phase === 'compose' || state.phase === 'ticket') && !!state.binding
    && !state.busy && !state.loadingMore && !state.uncertain && !state.refreshRequired && !pending; }
  async function read(more = false, acknowledged?: GuestMessage): Promise<void> {
    const bound = state.binding;
    if (!bound || !currentBinding(bound) || !state.ticketCreated || (more && !state.view?.nextAfter)) return;
    const previous = state.view, request = start('read');
    const after = more ? previous!.nextAfter! : acknowledged && previous
      ? previous.nextAfter ?? contiguousMessageEnd(mergeMessages(previous.messages)) : '0';
    if (more || acknowledged) update({ loadingMore: true, ...(acknowledged && previous
      ? { view: { ...previous, messages: mergeMessages(previous.messages, [acknowledged]) }, refreshRequired: true } : {}) });
    else update({ phase: 'checking', view: null });
    if (!active('read', request)) return;
    try {
      const value = await port.request('read', { ticketId: bound.ticketId, after }, request.abort.signal);
      if (!active('read', request)) return;
      if (!sameGuestBinding(value.binding, bound) || value.ticket.id !== bound.ticketId) { denied('bindingChanged'); return; }
      if (!installClock(value, request.started) || !active('read', request) || !currentBinding(bound)) return;
      if (value.nextAfter !== null && BigInt(value.nextAfter) <= BigInt(after)) { clear('unavailable', 'unavailable'); return; }
      const messages = more || acknowledged
        ? mergeMessages(previous?.messages ?? [], value.messages, acknowledged ? [acknowledged] : []) : value.messages;
      update({ phase: 'ticket', view: { ...value, messages }, loadingMore: false, refreshRequired: false });
    } catch (error) { if (active('read', request)) failure(error); }
  }
  async function adopt(value: GuestStatus | GuestView, started: number, isActive: () => boolean, bundledTicketId?: string) {
    const view = 'ticket' in value ? value : null;
    if (view && (!bundledTicketId || view.state !== 'active' || !view.ticketCreated
      || view.binding?.ticketId !== bundledTicketId || view.ticket.id !== bundledTicketId)) { denied('bindingChanged'); return; }
    if (!installClock(value, started) || !isActive()) return;
    const choice = hiddenChoice;
    hiddenChoice = null;
    const restore = choice && !options.ticketId && !value.ticketCreated && (
      (value.state === 'challenge' && value.challenge && value.challenge.id === choice.challengeId)
      || (value.state === 'active' && choice.binding && sameGuestBinding(choice.binding, value.binding))
    ) ? { mode: 'signIn' as const, issue: choice.issue, requestedAuthenticatorHelp: choice.requestedAuthenticatorHelp,
      bodyEdited: choice.bodyEdited } : null;
    if (value.state === 'required') { update({ phase: 'required', binding: null, challenge: null, ticketCreated: false }); return; }
    if (value.state === 'challenge') {
      update({ phase: 'challenge', binding: null, challenge: value.challenge, ticketCreated: false, ...restore,
        resendReady: resendDeadline !== null && now() >= resendDeadline, codeExpired: codeDeadline !== null && now() >= codeDeadline }); return;
    }
    if (!value.binding) { denied(); return; }
    codeDeadline = null; resendDeadline = null; challengeBlocked = false;
    if (targetTicketId && targetTicketId !== value.binding.ticketId) {
      update({ phase: 'mismatch', binding: value.binding, challenge: null, ticketCreated: value.ticketCreated,
        view: null, email: '', code: '', subject: '', body: '', notice: 'bindingChanged' }); return;
    }
    targetTicketId = value.binding.ticketId;
    if (view?.nextAfter === '0') { clear('unavailable', 'unavailable'); return; }
    update({ phase: view ? 'ticket' : value.ticketCreated ? 'checking' : 'compose', binding: value.binding, challenge: null,
      ...(restore ?? (!options.ticketId && !value.ticketCreated && state.mode === 'existing' ? { mode: 'new' as const } : {})),
      ticketCreated: value.ticketCreated, view, code: '' });
    if (value.ticketCreated && !view && isActive()) await read();
  }
  async function refresh(): Promise<GuestOutcome | null> {
    clear('checking'); const request = start('status');
    const isActive = () => active('status', request);
    try {
      const input: GuestInput['status'] = options.ticketId ? { ticketId: options.ticketId, includeThread: true }
        : targetTicketId ? { ticketId: targetTicketId } : {};
      const value = await port.request('status', input, request.abort.signal);
      if (!isActive()) return null;
      await adopt(value, request.started, isActive, options.ticketId);
      return isActive() && state.phase !== 'checking' ? outcome('status') : null;
    } catch (error) { if (isActive()) failure(error); return null; }
  }
  async function acceptChallenge(value: GuestStatus, write: Request, started = write.started): Promise<GuestOutcome | null> {
    pending = null;
    update({ busy: false, uncertain: false, pendingOperation: null, code: '', notice: 'codeNotice' });
    if (!active('write', write)) return null;
    await adopt(value, started, () => active('write', write));
    if (active('write', write)) contextChanged();
    return active('write', write) ? outcome('challenge') : null;
  }
  async function recoverChallenge(input: GuestInput['challenge'], write: Request): Promise<GuestOutcome | null> {
    const { ticketId, requestId: challengeRequestId } = input;
    for (const delayMs of [0, 250, 750, 1500]) {
      if (delayMs) await new Promise<void>(resolve => setTimeout(resolve, delayMs));
      if (!active('write', write)) return null;
      const started = now();
      const signal = AbortSignal.any([write.abort.signal, AbortSignal.timeout(1500)]);
      let value: GuestStatus;
      try {
        value = await port.request('status', { ...(ticketId ? { ticketId } : {}), challengeRequestId }, signal);
      } catch {
        continue;
      }
      if (!active('write', write)) return null;
      if (!signal.aborted && value.state === 'challenge' && value.challenge) return acceptChallenge(value, write, started);
    }
    return null;
  }
  async function execute(command: Command): Promise<GuestOutcome | null> {
    if (state.busy) return null;
    if (command.operation === 'create' || command.operation === 'reply' || command.operation === 'reopen') {
      if (!currentBinding(command.input.expectedBinding)) { denied('expired'); return null; }
    }
    for (const [channel, request] of requests) if (channel !== 'write') { request.abort.abort(); requests.delete(channel); }
    pending = command; const request = start('write');
    update({ busy: true, loadingMore: false, uncertain: false, notice: null, pendingOperation: command.operation });
    if (!active('write', request)) return null;
    try {
      const value: GuestResults[WriteOperation] = await port.request(command.operation, command.input, request.abort.signal);
      if (!active('write', request)) return null;
      if (command.operation === 'close') {
        pending = null; targetTicketId = options.ticketId; proofDeadline = null; codeDeadline = null; resendDeadline = null;
        update({ ...initial(), phase: 'checking', notice: 'closed' }); contextChanged();
        // Close removes its cookie. Bootstrap only the stateless anonymous cookie
        // before accepting another email; this never allocates a database identity.
        const bootstrap = start('status');
        try {
          const status = await port.request('status', targetTicketId ? { ticketId: targetTicketId } : {}, bootstrap.abort.signal);
          if (!active('write', request) || !active('status', bootstrap)) return null;
          if (status.state === 'active' && status.binding) {
            if (!installClock(status, bootstrap.started)) return null;
            update({ phase: 'mismatch', binding: status.binding, ticketCreated: status.ticketCreated, notice: 'bindingChanged' });
          } else {
            await adopt(status, bootstrap.started, () => active('write', request) && active('status', bootstrap));
            if (active('status', bootstrap) && status.state === 'required') update({ notice: 'closed' });
          }
        } catch {
          if (!active('write', request) || !active('status', bootstrap)) return null;
          update({ phase: 'unavailable', notice: 'closed', refreshRequired: true });
        }
        return active('write', request) ? outcome('close') : null;
      }
      if (command.operation === 'challenge') {
        return acceptChallenge(value, request);
      }
      if (command.operation === 'verify') {
        pending = null; update({ busy: false, uncertain: false, pendingOperation: null, code: '', email: '', notice: null,
          requestedAuthenticatorHelp: state.mode === 'signIn' && state.issue === 'lostAuthenticator' });
        await adopt(value, request.started, () => active('write', request));
        if (active('write', request)) contextChanged();
        return active('write', request) && state.phase !== 'mismatch' ? outcome('verify') : null;
      }
      const receipt = value as GuestReceipt, expected = command.input.expectedBinding;
      if (!sameGuestBinding(receipt.binding, expected) || receipt.ticketId !== expected.ticketId
        || ((command.operation === 'create' || command.operation === 'reply')
          && (!receipt.message || (command.input.body !== undefined && receipt.message.body !== command.input.body)
            || receipt.message.author.role !== 'guest'))) {
        denied('bindingChanged'); return null;
      }
      if (!installClock(receipt, request.started) || !active('write', request)) return null;
      pending = null;
      update({ busy: false, uncertain: false, pendingOperation: null, code: '', subject: '', body: '', ticketCreated: true,
        notice: command.operation === 'create' ? 'savedRequest' : command.operation === 'reply' ? 'savedReply' : 'savedReopen', refreshRequired: true });
      // The destination mounts with a fresh, exact ticket-bound read after create.
      if (command.operation !== 'create' && active('write', request)) {
        if (command.operation === 'reply' && receipt.message) await read(false, receipt.message); else await read();
      }
      if (!active('write', request) || !currentBinding(expected)) return null;
      return outcome(command.operation, receipt.ticketId);
    } catch (error) {
      if (!active('write', request)) return null;
      if (command.operation === 'challenge' && error instanceof GuestSupportRequestError
        && error.statusCode === 503 && error.code === 'GENERAL_GUEST_CODE_NOT_QUEUED') {
        pending = null;
        update({ busy: false, uncertain: false, pendingOperation: null, notice: 'codeNotQueued' });
        return null;
      }
      if (command.operation === 'challenge'
        && (!(error instanceof GuestSupportRequestError) || error.statusCode === 0 || error.statusCode === 408 || error.statusCode >= 500)) {
        const recovered = await recoverChallenge(command.input, request);
        if (recovered || !active('write', request)) return recovered;
      }
      failure(error, true);
      return null;
    }
  }
  const command = <Operation extends WriteOperation>(operation: Operation, input: GuestInput[Operation]) =>
    execute(Object.freeze({ operation, input: Object.freeze({ ...input }) }) as Command);
  return {
    getSnapshot: () => state, getServerSnapshot: () => serverSnapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    subscribeContext(listener: () => void) { contextListeners.add(listener); return () => { contextListeners.delete(listener); }; },
    refresh, conceal, tick, nextDelay, isCurrent,
    edit(fields: Partial<Pick<GuestSnapshot, 'mode' | 'issue' | 'reference' | 'email' | 'code' | 'subject' | 'body'>>) {
      if (state.busy || state.uncertain || state.refreshRequired || pending) return;
      if (state.phase === 'required') update({ ...fields, ...(options.ticketId ? { mode: 'existing' as const, reference: options.ticketId } : {}), notice: null });
      else if (state.phase === 'challenge') update({ code: fields.code ?? state.code, notice: null });
      else if (state.phase === 'compose' && !options.ticketId && fields.mode !== 'existing') {
        update({ mode: fields.mode ?? state.mode, issue: fields.issue ?? state.issue,
          subject: fields.subject ?? state.subject, body: fields.body ?? state.body,
          bodyEdited: state.bodyEdited || fields.body !== undefined, notice: null });
      } else if (state.phase === 'compose' || state.phase === 'ticket') update({ subject: fields.subject ?? state.subject, body: fields.body ?? state.body, notice: null });
    },
    async sendCode() {
      tick(); if (state.busy || pending || state.uncertain || (state.phase !== 'required' && state.phase !== 'challenge')) return null;
      if (state.phase === 'challenge' && !state.resendReady) return null;
      if (state.mode === 'signIn' && (!state.issue || state.issue === 'forgotPassword')) return null;
      if (rateDeadline !== null && now() < rateDeadline) { update({ notice: 'limited' }); return null; }
      const email = canonical(state.email, 254), reference = state.reference.trim().toLowerCase();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || (state.mode === 'existing' && !uuid(reference))) { update({ notice: 'invalid' }); return null; }
      targetTicketId = state.mode === 'existing' ? reference : undefined;
      return command('challenge', { email, ...(targetTicketId ? { ticketId: targetTicketId } : {}), requestId: requestId(), locale: options.locale });
    },
    async verify() {
      tick(); if (state.phase !== 'challenge' || !state.challenge || state.codeExpired || state.busy || state.uncertain || pending) return null;
      if (!/^[0-9]{6}$/.test(state.code)) { update({ notice: 'invalid' }); return null; }
      return command('verify', { challengeId: state.challenge.id, code: state.code, requestId: requestId() });
    },
    async create() {
      if (!readyToWrite() || state.phase !== 'compose' || state.ticketCreated) return null;
      if (state.mode === 'signIn' && (!state.issue || state.issue === 'forgotPassword')) return null;
      const issue = state.mode === 'signIn' ? state.issue : null;
      // Changing a topic after verifying another contact is not a recovery request.
      if (issue === 'lostAuthenticator' && !state.requestedAuthenticatorHelp) return null;
      const category = issue ?? 'generalQuestion';
      const subject = canonical(issue && issue !== 'otherAccount'
        ? options.issueSubjects[options.locale][issue] : state.subject, 512);
      const body = state.body.trim() ? canonical(state.body, 32768) : undefined;
      if (!subject || (state.body.trim() && !body) || ((supportCategoryRequiresDetails(category)
        || (issue === 'lostAuthenticator' && state.bodyEdited)) && !body)) {
        update({ notice: 'invalid' }); return null;
      }
      if (issue !== 'lostAuthenticator' && Object.values(options.issueSubjects).some(labels => labels.lostAuthenticator === subject)) {
        update({ mode: 'signIn', issue: null, notice: 'chooseRecoveryTopic' });
        return null;
      }
      return command('create', { subject, ...(body ? { body } : {}), category,
        requestId: requestId(), expectedBinding: Object.freeze({ ...state.binding! }),
        ...(issue === 'lostAuthenticator' ? { issue } : {}) });
    },
    async reply() {
      if (!readyToWrite() || state.phase !== 'ticket' || !state.view) return null;
      const body = canonical(state.body, 32768); if (!body) { update({ notice: 'invalid' }); return null; }
      return command('reply', { ticketId: state.binding!.ticketId, body, requestId: requestId(), expectedBinding: Object.freeze({ ...state.binding! }) });
    },
    async reopen() {
      if (!readyToWrite() || state.phase !== 'ticket' || state.view?.ticket.status !== 'resolved') return null;
      return command('reopen', { ticketId: state.binding!.ticketId, expectedRevision: state.view.ticket.revision,
        requestId: requestId(), expectedBinding: Object.freeze({ ...state.binding! }) });
    },
    async close() {
      if (state.busy) return null;
      const expectedBinding = state.binding ? Object.freeze({ ...state.binding }) : null;
      clear('closing'); return command('close', { requestId: requestId(), expectedBinding });
    },
    async moreMessages() { if (state.phase === 'ticket' && !state.busy && !state.loadingMore && !pending && !state.refreshRequired) await read(true); },
    retry() { return pending && !state.busy ? execute(pending) : Promise.resolve(null); },
  };
}
export type GuestSupportController = ReturnType<typeof createGuestSupportController>;
