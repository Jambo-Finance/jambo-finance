import { captureCaseMailboxBatch } from '@jambo-finance/case-mailbox/capture';
import { createCaseMailInspection, type CaseMailInspectionOptions } from '@jambo-finance/case-mailbox/inspection';
import { validateCaseReferenceWaitPolicy, type CaseMailboxDatabase, type CaseReferenceWaitPolicy } from '@jambo-finance/case-mailbox/importer';
import { createLarkCaseMailbox, CaseMailboxEpochChangedError, CaseMailboxOversizeError } from '@jambo-finance/case-mailbox/lark';
import { createCaseRawCustody, type CaseRawCustodyConfiguration } from '@jambo-finance/case-mailbox/raw-custody';
import { createCaseMailboxRecords } from '@jambo-finance/case-mailbox/records';
import { createCaseMailboxStateRepository, type CaseMailboxConnection } from '@jambo-finance/case-mailbox/state';

export type CaseMailboxCursor = Readonly<{
  mailbox: string; folder: 'INBOX'; uidValidity: number; lastUid: number; fencingGeneration: number;
}>;
export type CaseMailboxState = Readonly<{
  cursor: CaseMailboxCursor; enabled: boolean; parkedReason: string | null;
}>;
export type CaseMailboxSnapshot = Readonly<{
  mailbox: string; folder: 'INBOX'; uidValidity: number; upperUid: number; uids: readonly number[];
}>;
export type CaseMailboxRepository = Readonly<{
  load(): Promise<CaseMailboxState | null>;
  claim(expected: CaseMailboxCursor): Promise<
    | Readonly<{ state: 'claimed'; cursor: CaseMailboxCursor }>
    | Readonly<{ state: 'busy' | 'changed' | 'unavailable' }>>;
  renew(cursor: CaseMailboxCursor): Promise<boolean>;
  advance(expected: CaseMailboxCursor, next: CaseMailboxCursor, receipt: Readonly<{ id: string }>): Promise<boolean>;
  release(cursor: CaseMailboxCursor): Promise<boolean>;
  park(cursor: CaseMailboxCursor, reason: 'epoch-changed' | 'oversize', observedUidValidity?: number): Promise<boolean>;
}>;
export type CaseMailboxCapture = (input: Readonly<{
  checkpoint: CaseMailboxCursor; snapshot: CaseMailboxSnapshot;
  advance: CaseMailboxRepository['advance']; signal: AbortSignal;
}>) => Promise<
  | Readonly<{ state: 'complete'; cursor: CaseMailboxCursor }>
  | Readonly<{ state: 'epoch-changed'; observedUidValidity: number }>
  | Readonly<{ state: 'blocked'; reason: 'oversize'; uid: number }>
  | Readonly<{ state: 'waiting-reference'; cursor: CaseMailboxCursor; uid: number; nextAttemptAt: Date; deadlineAt: Date }>>;
export type CaseMailboxOutcome =
  | Readonly<{ state: 'disabled' | 'uninitialized' | 'busy' | 'changed' | 'unavailable' | 'aborted' | 'retry' }>
  | Readonly<{ state: 'ready' | 'idle' | 'complete'; cursor: CaseMailboxCursor; processed?: number }>
  | Readonly<{ state: 'waiting-reference'; cursor: CaseMailboxCursor; uid: number;
    nextAttemptAt: Date; deadlineAt: Date; processed: number }>
  | Readonly<{ state: 'parked'; cursor: CaseMailboxCursor; reason: string }>;

type EnabledOptions = Readonly<{
  enabled: true;
  scope: Readonly<{ mailbox: string; folder: 'INBOX' }>;
  repository: CaseMailboxRepository;
  mailbox: Readonly<{
    probe(input: Readonly<{ cursor: CaseMailboxCursor; afterUid: number; limit: 25 }>, signal: AbortSignal): Promise<CaseMailboxSnapshot>;
    close(): Promise<void>;
  }>;
  capture: CaseMailboxCapture;
}>;
const uid = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= 0xffff_ffff;
const validCursor = (value: CaseMailboxCursor) => value && typeof value.mailbox === 'string'
  && /^[a-z0-9][a-z0-9-]{0,79}$/.test(value.mailbox) && value.folder === 'INBOX' && uid(value.uidValidity)
  && (value.lastUid === 0 || uid(value.lastUid))
  && Number.isSafeInteger(value.fencingGeneration) && value.fencingGeneration >= 0;
const equalCursor = (a: CaseMailboxCursor, b: CaseMailboxCursor) => a.mailbox === b.mailbox
  && a.folder === b.folder && a.uidValidity === b.uidValidity && a.lastUid === b.lastUid
  && a.fencingGeneration === b.fencingGeneration;
const copyCursor = (value: CaseMailboxCursor): CaseMailboxCursor => Object.freeze({
  mailbox: value.mailbox, folder: value.folder, uidValidity: value.uidValidity,
  lastUid: value.lastUid, fencingGeneration: value.fencingGeneration,
});

/** Staged coordinator only. The production supervisor does not assemble it.
 * Ports own connections, current database authority and exact Case receipts.
 * No timer, credentials, environment lookup or production fallback lives here. */
export function createCaseMailboxCoordinator(options: Readonly<{ enabled: false }> | EnabledOptions) {
  if (!options || typeof options.enabled !== 'boolean') throw new Error('Invalid Case mailbox coordinator options.');
  const lifetime = new AbortController();
  let starting: Promise<CaseMailboxOutcome> | undefined;
  let active: Promise<CaseMailboxOutcome> | undefined;
  let stopping: Promise<void> | undefined;
  if (!options.enabled) return Object.freeze({
    start: () => starting ??= Promise.resolve<CaseMailboxOutcome>({ state: 'disabled' }),
    pollOnce: (signal?: AbortSignal) => Promise.resolve<CaseMailboxOutcome>({ state: lifetime.signal.aborted || signal?.aborted ? 'aborted' : 'disabled' }),
    stop: () => stopping ??= Promise.resolve().then(() => { lifetime.abort(); }),
  });

  const { repository, mailbox, capture } = options;
  if (!options.scope || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(options.scope.mailbox)
    || options.scope.folder !== 'INBOX' || typeof capture !== 'function'
    || !repository || ['load', 'claim', 'renew', 'advance', 'release', 'park'].some(
      key => typeof repository[key as keyof CaseMailboxRepository] !== 'function')
    || !mailbox || typeof mailbox.probe !== 'function' || typeof mailbox.close !== 'function') {
    throw new Error('Invalid Case mailbox coordinator options.');
  }
  const scope = Object.freeze({ ...options.scope });
  // Retain the reviewed methods rather than looking up a mutable caller object
  // again after a network wait.
  const ports = {
    load: repository.load.bind(repository), claim: repository.claim.bind(repository), renew: repository.renew.bind(repository),
    advance: repository.advance.bind(repository), release: repository.release.bind(repository), park: repository.park.bind(repository),
    probe: mailbox.probe.bind(mailbox), close: mailbox.close.bind(mailbox), capture,
  };
  let state: CaseMailboxState | null = null;
  let needsReload = false;
  let emptyCeiling = 0;
  let waiting: Readonly<{ cursor: CaseMailboxCursor; uid: number; nextAt: number; deadline: number; processed: number }> | undefined;
  const waitingOutcome = (value: NonNullable<typeof waiting>): CaseMailboxOutcome => ({ state: 'waiting-reference',
    cursor: value.cursor, uid: value.uid, nextAttemptAt: new Date(value.nextAt), deadlineAt: new Date(value.deadline), processed: value.processed });
  const scoped = (cursor: CaseMailboxCursor) => validCursor(cursor)
    && cursor.mailbox === scope.mailbox && cursor.folder === scope.folder;
  const outcome = (): CaseMailboxOutcome => !state ? { state: 'uninitialized' }
    : !state.enabled ? { state: 'disabled' }
      : state.parkedReason ? { state: 'parked', reason: state.parkedReason, cursor: state.cursor }
        : { state: 'ready', cursor: state.cursor };

  async function load(): Promise<CaseMailboxOutcome> {
    try {
      const loaded = await ports.load();
      if (loaded !== null && (!scoped(loaded.cursor) || typeof loaded.enabled !== 'boolean'
        || !(loaded.parkedReason === null || typeof loaded.parkedReason === 'string' && loaded.parkedReason.length > 0))) {
        throw new Error('Invalid Case mailbox state.');
      }
      state = loaded && Object.freeze({ cursor: copyCursor(loaded.cursor), enabled: loaded.enabled, parkedReason: loaded.parkedReason });
      emptyCeiling = state?.cursor.lastUid ?? 0;
      waiting = undefined;
      needsReload = false;
      return outcome();
    } catch {
      needsReload = true;
      return { state: 'unavailable' };
    }
  }
  function start(): Promise<CaseMailboxOutcome> {
    if (lifetime.signal.aborted) return Promise.resolve({ state: 'aborted' });
    return starting ??= load();
  }

  async function run(signal: AbortSignal): Promise<CaseMailboxOutcome> {
    let held: CaseMailboxCursor | undefined;
    let pendingAdvance: Promise<boolean> | undefined;
    let result: CaseMailboxOutcome;
    const execute = async (): Promise<CaseMailboxOutcome> => {
      signal.throwIfAborted();
      if (!starting) {
        const first = await start();
        if (first.state === 'unavailable') return first;
      } else {
        await starting;
        if (needsReload) {
          const reloaded = await load();
          if (reloaded.state === 'unavailable') return reloaded;
        }
      }
      signal.throwIfAborted();
      const admission = outcome();
      if (admission.state !== 'ready' || !state) return admission;
      const before = state.cursor;
      // A scheduling hint only: no transaction or timer remains open between
      // attempts. Restart reloads the durable pending budget during capture.
      if (waiting && equalCursor(waiting.cursor, before) && Date.now() < waiting.nextAt) return waitingOutcome(waiting);
      waiting = undefined;
      const afterUid = Math.max(before.lastUid, emptyCeiling);
      const observed = await ports.probe(Object.freeze({ cursor: before, afterUid, limit: 25 }), signal);
      signal.throwIfAborted();
      if (!observed || observed.mailbox !== scope.mailbox || observed.folder !== scope.folder
        || !uid(observed.uidValidity) || !(observed.upperUid === 0 || uid(observed.upperUid))
        || !Array.isArray(observed.uids) || observed.uids.length > 25) throw new Error('Invalid Case mailbox probe.');
      const snapshot: CaseMailboxSnapshot = Object.freeze({ mailbox: observed.mailbox, folder: observed.folder,
        uidValidity: observed.uidValidity, upperUid: observed.upperUid, uids: Object.freeze([...observed.uids]) });
      if (snapshot.uids.some((value, index) => !uid(value) || value > snapshot.upperUid
        || value <= (index ? snapshot.uids[index - 1] : snapshot.uidValidity === before.uidValidity ? afterUid : 0))
        || snapshot.uidValidity === before.uidValidity && snapshot.upperUid < afterUid) throw new Error('Invalid Case mailbox probe.');
      if (snapshot.uidValidity === before.uidValidity && snapshot.uids.length === 0) {
        // UID holes are a probe hint only. Restart still loads the committed UID.
        emptyCeiling = snapshot.upperUid;
        return { state: 'idle', cursor: before };
      }
      const claim = await ports.claim(before);
      if (claim.state !== 'claimed') {
        needsReload = true;
        if (!['busy', 'changed', 'unavailable'].includes(claim.state)) throw new Error('Invalid Case mailbox claim.');
        return { state: claim.state };
      }
      if (!scoped(claim.cursor) || claim.cursor.uidValidity !== before.uidValidity || claim.cursor.lastUid !== before.lastUid
        || claim.cursor.fencingGeneration <= before.fencingGeneration) throw new Error('Invalid Case mailbox claim.');
      held = copyCursor(claim.cursor);
      state = Object.freeze({ ...state, cursor: held });
      emptyCeiling = held.lastUid;
      signal.throwIfAborted();
      async function park(reason: 'epoch-changed' | 'oversize', epoch?: number): Promise<CaseMailboxOutcome> {
        if (!held || !await ports.park(held, reason, epoch)) {
          needsReload = true;
          return { state: 'changed' };
        }
        const parkedCursor = held;
        state = Object.freeze({ ...state!, cursor: parkedCursor, parkedReason: reason });
        held = undefined; // park already clears the exact lease atomically.
        return { state: 'parked', cursor: parkedCursor, reason };
      }
      if (snapshot.uidValidity !== held.uidValidity) return park('epoch-changed', snapshot.uidValidity);
      let settled = 0;
      let advancing = false;
      let acceptingAdvances = true;
      const advance: CaseMailboxRepository['advance'] = (expected, next, receipt) => {
        signal.throwIfAborted();
        if (!acceptingAdvances || advancing || !held || !scoped(expected) || !scoped(next) || !equalCursor(expected, held)
          || !equalCursor({ ...next, lastUid: expected.lastUid }, expected) || next.lastUid !== snapshot.uids[settled]
          || !receipt || typeof receipt.id !== 'string' || receipt.id.length === 0 || receipt.id.length > 254) {
          throw new Error('Invalid Case mailbox checkpoint.');
        }
        advancing = true;
        const expectedCursor = held, frozenNext = copyCursor(next), receiptId = receipt.id;
        pendingAdvance = (async () => {
          try {
            if (!await ports.renew(expectedCursor)) { needsReload = true; return false; }
            signal.throwIfAborted();
            if (!await ports.advance(expectedCursor, frozenNext, Object.freeze({ id: receiptId }))) {
              needsReload = true;
              return false;
            }
            held = frozenNext;
            state = Object.freeze({ ...state!, cursor: held });
            settled++;
            return true;
          } finally { advancing = false; }
        })();
        // A broken capture port must not leave an unobserved database operation
        // running after this batch releases its lease or the worker stops.
        void pendingAdvance.catch(() => {});
        return pendingAdvance;
      };
      let captured: Awaited<ReturnType<CaseMailboxCapture>>;
      try { captured = await ports.capture(Object.freeze({ checkpoint: held, snapshot, advance, signal })); }
      finally { acceptingAdvances = false; }
      signal.throwIfAborted();
      if (advancing) throw new Error('Incomplete Case mailbox capture.');
      if (captured.state === 'epoch-changed') {
        if (!uid(captured.observedUidValidity) || captured.observedUidValidity === held.uidValidity) throw new Error('Invalid Case mailbox epoch.');
        return park('epoch-changed', captured.observedUidValidity);
      }
      if (captured.state === 'blocked') {
        if (captured.reason !== 'oversize' || captured.uid !== snapshot.uids[settled]) throw new Error('Invalid Case mailbox block.');
        return park('oversize');
      }
      if (captured.state === 'waiting-reference') {
        const nextAt = captured.nextAttemptAt instanceof Date ? captured.nextAttemptAt.getTime() : NaN;
        const deadline = captured.deadlineAt instanceof Date ? captured.deadlineAt.getTime() : NaN;
        if (!scoped(captured.cursor) || !equalCursor(captured.cursor, held) || captured.uid !== snapshot.uids[settled]
          || !Number.isFinite(nextAt) || !Number.isFinite(deadline) || nextAt > deadline) {
          throw new Error('Invalid Case reference wait.');
        }
        waiting = Object.freeze({ cursor: held, uid: captured.uid, nextAt, deadline, processed: settled });
        return waitingOutcome(waiting);
      }
      if (captured.state !== 'complete' || !scoped(captured.cursor) || !equalCursor(captured.cursor, held)
        || settled !== snapshot.uids.length || advancing) throw new Error('Incomplete Case mailbox capture.');
      return { state: 'complete', cursor: held, processed: settled };
    };
    try { result = await execute(); }
    catch {
      needsReload = true;
      result = { state: signal.aborted ? 'aborted' : 'retry' };
    } finally {
      if (pendingAdvance) {
        try { await pendingAdvance; }
        catch { needsReload = true; result = { state: signal.aborted ? 'aborted' : 'retry' }; }
      }
      if (held) {
        try { if (!await ports.release(held)) needsReload = true; }
        catch { needsReload = true; result = { state: signal.aborted ? 'aborted' : 'retry' }; }
      }
    }
    return result;
  }
  function pollOnce(signal?: AbortSignal): Promise<CaseMailboxOutcome> {
    if (lifetime.signal.aborted) return Promise.resolve({ state: 'aborted' });
    if (active) return active;
    const combined = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
    active = run(combined).finally(() => { active = undefined; });
    return active;
  }
  function stop(): Promise<void> {
    return stopping ??= (async () => {
      lifetime.abort();
      // Closing the mailbox also interrupts an adapter waiting on network I/O.
      const closed = await Promise.allSettled([starting, active, Promise.resolve().then(ports.close)]);
      if (closed.some(value => value.status === 'rejected')) throw new Error('Case mailbox shutdown failed.');
    })();
  }
  return Object.freeze({ start, pollOnce, stop });
}

type CaseMailboxImportOptions = Readonly<{
  enabled: true;
  scope: Readonly<{ mailbox: string; folder: 'INBOX' }>;
  owner: string;
  leaseSeconds: number;
  // The host must supply separately restricted ingress connections. There is
  // deliberately no default Web/worker pool or environment fallback here.
  database: CaseMailboxDatabase;
  openStateConnection: () => Promise<CaseMailboxConnection>;
  openRecordConnection: () => Promise<CaseMailboxConnection>;
  lark: Omit<Parameters<typeof createLarkCaseMailbox>[0], 'scope'>;
  larkClientFactory?: Parameters<typeof createLarkCaseMailbox>[1];
  receiverEvidence: CaseMailInspectionOptions['receiverEvidence'];
  references: Parameters<typeof createCaseMailboxRecords>[0]['references'];
  providerReference?: Parameters<typeof createCaseMailboxRecords>[0]['providerReference'];
  referenceWait?: CaseReferenceWaitPolicy;
  custody: Omit<CaseRawCustodyConfiguration, 'scope'>;
  storageClients: Pick<Parameters<typeof createCaseRawCustody>[1], 's3' | 'kms'>;
}>;

/** Explicit, staged composition for the real adapters. main/settings do not
 * call this. Disabled construction touches no credentials, database or client.
 * Trusted receiver and delivered-RFC evidence have no permissive fallback. */
export function createCaseMailboxImportPipeline(options: Readonly<{ enabled: false }> | CaseMailboxImportOptions) {
  if (!options || options.enabled === false) return createCaseMailboxCoordinator({ enabled: false });
  if (options.providerReference !== undefined && options.referenceWait === undefined) {
    throw new Error('Case provider references require an explicit retry policy.');
  }
  const scope = Object.freeze({ mailbox: options.scope.mailbox, folder: options.scope.folder });
  const referenceWait = options.referenceWait === undefined ? undefined : validateCaseReferenceWaitPolicy(options.referenceWait);
  const lockedReferences = options.providerReference !== undefined || referenceWait !== undefined
    || options.references?.lookupInTransaction !== undefined;
  if (lockedReferences && typeof options.references?.lookupInTransaction !== 'function') {
    throw new Error('Case reference composition requires a native transaction lookup.');
  }
  const records = createCaseMailboxRecords({ scope, openConnection: options.openRecordConnection,
    references: options.references, providerReference: options.providerReference });
  const custody = createCaseRawCustody({ ...options.custody, scope },
    { ...options.storageClients, lookupReceipt: records.lookupReceipt });
  const inspection = createCaseMailInspection({ scope, receiverEvidence: options.receiverEvidence });
  const repository = createCaseMailboxStateRepository({ scope, owner: options.owner,
    leaseSeconds: options.leaseSeconds, openConnection: options.openStateConnection });
  const mailbox = createLarkCaseMailbox({ ...options.lark, scope }, options.larkClientFactory);
  const database = options.database;
  return createCaseMailboxCoordinator({ enabled: true, scope, repository, mailbox,
    async capture({ checkpoint, snapshot, advance, signal }) {
      try {
        return await captureCaseMailboxBatch({ mailbox: scope.mailbox,
          uidValidity: snapshot.uidValidity, upperUid: snapshot.upperUid,
          nextUids: async () => snapshot.uids,
          fetchRaw: uid => mailbox.fetchRaw(uid, snapshot, signal),
        }, checkpoint, advance, { scope, database, signal, authorizeSource: repository.authorizeSource,
          inspect: (raw, source) => inspection.inspect(raw, source, signal),
          findNoticeBindings: input => records.findNoticeBindings(input, signal),
          ...(lockedReferences ? { referenceWait,
            findNoticeBindingsInTransaction: (transaction, input, activeSignal) =>
              records.findNoticeBindingsInTransaction(transaction, input, activeSignal) } : {}),
          preserveRaw: input => custody.preserveRaw(input, signal),
        }, signal);
      } catch (error) {
        if (error instanceof CaseMailboxEpochChangedError) return { state: 'epoch-changed', observedUidValidity: error.observedUidValidity };
        if (error instanceof CaseMailboxOversizeError) return { state: 'blocked', reason: 'oversize', uid: error.uid };
        throw error;
      }
    },
  });
}
