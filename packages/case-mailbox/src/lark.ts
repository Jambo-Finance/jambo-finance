import { ImapFlow, type ImapFlowOptions } from 'imapflow';
import { Buffer } from 'node:buffer';

type Scope = Readonly<{ mailbox: string; folder: 'INBOX' }>;
type Cursor = Scope & Readonly<{ uidValidity: number; lastUid: number; fencingGeneration: number }>;
export type LarkCaseMailboxSnapshot = Scope & Readonly<{
  uidValidity: number;
  // The searched-through fence, never greater than the observed UIDNEXT - 1.
  upperUid: number;
  uids: readonly number[];
}>;
type Options = Readonly<{ scope: Scope; address: string; password: string }>;
type ClientFactory = (options: ImapFlowOptions) => ImapFlow;

export const maximumLarkCaseEmailBytes = 1024 * 1024;
const maximumUid = 0xffff_ffff;
const searchWindow = 4096;
const uid = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= maximumUid;
const zeroOrUid = (value: number) => value === 0 || uid(value);
const supportedPassword = (value: unknown): value is string => typeof value === 'string'
  && value.length > 0 && value.length <= 4096 && !/[\0\r\n]/.test(value);

/** Optional configuration only. Reading a credential creates no client or
 * import authority. Base64 avoids raw-env escaping; it is not encryption. */
export function readCaseLarkImapPassword(environment: Readonly<Record<string, string | undefined>>): string | undefined {
  const fail = () => { throw new Error('CASE_LARK_IMAP_PASSWORD_BASE64 must encode a supported Lark IMAP app password.'); };
  if (environment.CASE_LARK_IMAP_PASSWORD !== undefined) fail();
  const value = environment.CASE_LARK_IMAP_PASSWORD_BASE64;
  if (value === undefined) return undefined;
  // 4,096 UTF-16 units require at most 12,288 UTF-8 bytes / 16,384 base64 chars.
  if (typeof value !== 'string' || !value.length || value.length > 16384
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) fail();
  const bytes = Buffer.from(value, 'base64');
  try {
    if (bytes.toString('base64') !== value) fail();
    const password = bytes.toString('utf8');
    // Buffer's decoder substitutes malformed UTF-8; an exact round-trip denies
    // those inputs while preserving a literal leading BOM and all whitespace.
    const roundTrip = Buffer.from(password, 'utf8');
    try { if (!roundTrip.equals(bytes) || !supportedPassword(password)) fail(); }
    finally { roundTrip.fill(0); }
    return password;
  } finally { bytes.fill(0); }
}

export class CaseMailboxEpochChangedError extends Error {
  readonly code = 'CASE_MAILBOX_EPOCH_CHANGED';
  constructor(readonly observedUidValidity: number) {
    super('The Case mailbox epoch changed.');
    this.name = 'CaseMailboxEpochChangedError';
  }
}

export class CaseMailboxOversizeError extends Error {
  readonly code = 'CASE_MAILBOX_OVERSIZE';
  constructor(readonly uid: number, readonly literalSize: number) {
    super('The Case mailbox response exceeded its capture limit.');
    this.name = 'CaseMailboxOversizeError';
  }
}

/** A lazy read-only adapter. The supplied factory is a trusted composition/test
 * boundary; callers cannot configure a different production host or weaken TLS.
 * No credentials, raw protocol, message contents or library errors are logged. */
export function createLarkCaseMailbox(options: Options, factory: ClientFactory = value => new ImapFlow(value)) {
  if (!options || typeof options.scope?.mailbox !== 'string'
    || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(options.scope.mailbox) || options.scope.folder !== 'INBOX'
    || options.address !== 'taxfilings@jambofinance.com' || !supportedPassword(options.password)
    || typeof factory !== 'function') throw new Error('Invalid Case mailbox connection settings.');

  const scope = Object.freeze({ mailbox: options.scope.mailbox, folder: options.scope.folder });
  const address = options.address;
  let password: string | undefined = options.password;
  const lifetime = new AbortController();
  let current: ImapFlow | undefined;
  let connecting: Promise<ImapFlow> | undefined;
  let tail: Promise<void> = Promise.resolve();
  let stopping: Promise<void> | undefined;
  let stopped = false;
  let latest: LarkCaseMailboxSnapshot | undefined;
  const oversizedLiteral = new WeakMap<ImapFlow, number>();
  function literalLimit(error: unknown): number | undefined {
    const value = error as { code?: unknown; maxSize?: unknown; literalSize?: unknown };
    return value?.code === 'LiteralTooLarge' && value.maxSize === maximumLarkCaseEmailBytes
      && typeof value.literalSize === 'number' && value.literalSize > maximumLarkCaseEmailBytes
      ? value.literalSize : undefined;
  }

  function discard(connection: ImapFlow | undefined) {
    if (!connection) return;
    oversizedLiteral.delete(connection);
    if (current === connection) { current = undefined; connecting = undefined; latest = undefined; }
    connection.close();
  }

  function connect(): Promise<ImapFlow> {
    if (connecting) return connecting;
    if (current?.usable) return Promise.resolve(current);
    if (stopped || !password) return Promise.reject(new Error('The Case mailbox reader is stopped.'));
    const connection = factory({
      host: 'imap.larksuite.com', port: 993, secure: true, servername: 'imap.larksuite.com',
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2', servername: 'imap.larksuite.com' },
      auth: { user: address, pass: password },
      logger: false, logRaw: false, emitLogs: false,
      disableAutoIdle: true, disableCompression: true, disableAutoEnable: true,
      disableBinary: true, disableIMAP4rev2: true,
      connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 30_000,
      maxLiteralSize: maximumLarkCaseEmailBytes, maxLineLength: 65_536,
      maxResponseSize: maximumLarkCaseEmailBytes + 65_536, maxResponseTokens: 8192,
    });
    current = connection;
    // ImapFlow emits errors as well as rejecting the pending command. Observe
    // the event without serializing server text or protocol data.
    connection.on('error', error => {
      // Parser failure can emit here before fetchOne rejects with a generic
      // closed-connection error. Keep only the validated numeric diagnostic.
      const bytes = literalLimit(error);
      if (bytes !== undefined) oversizedLiteral.set(connection, bytes);
    });
    connection.once('close', () => {
      if (current === connection) { current = undefined; connecting = undefined; latest = undefined; }
    });
    const attempt = (async () => {
      try {
        await connection.connect();
        if (stopped || !connection.usable || !connection.secureConnection) throw new Error('Connection unavailable.');
        return connection;
      } catch {
        discard(connection);
        throw new Error('The Case mailbox connection could not be established.');
      } finally {
        if (current === connection) connecting = undefined;
      }
    })();
    connecting = attempt;
    return attempt;
  }

  function operation<T>(signal: AbortSignal | undefined, action: (connection: ImapFlow, signal: AbortSignal) => Promise<T>): Promise<T> {
    const combined = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
    const result = tail.then(async () => {
      combined.throwIfAborted();
      if (stopped) throw new Error('The Case mailbox reader is stopped.');
      const abort = () => current?.close();
      combined.addEventListener('abort', abort, { once: true });
      let connection: ImapFlow | undefined;
      try {
        connection = await connect();
        combined.throwIfAborted();
        return await action(connection, combined);
      } catch (error) {
        discard(connection ?? current);
        if (error instanceof CaseMailboxEpochChangedError || error instanceof CaseMailboxOversizeError) throw error;
        // Provider errors can retain credentials or raw protocol; never chain them into logs.
        // eslint-disable-next-line preserve-caught-error
        throw new Error(combined.aborted ? 'The Case mailbox operation was stopped.' : 'The Case mailbox operation could not complete.');
      } finally { combined.removeEventListener('abort', abort); }
    });
    tail = result.then(() => {}, () => {});
    return result;
  }

  function selectedReadOnly(connection: ImapFlow) {
    if (!connection.mailbox || connection.mailbox.path.toUpperCase() !== 'INBOX' || connection.mailbox.readOnly !== true) {
      throw new Error('The Case mailbox is not read-only.');
    }
  }

  async function status(connection: ImapFlow) {
    selectedReadOnly(connection);
    const observed = await connection.status('INBOX', { uidValidity: true, uidNext: true });
    selectedReadOnly(connection);
    if (!observed) throw new Error('Invalid Case mailbox status.');
    const uidValidity = Number(observed.uidValidity);
    const nextUid = observed.uidNext;
    if (!uid(uidValidity) || typeof nextUid !== 'number' || !Number.isSafeInteger(nextUid)
      || nextUid < 1 || nextUid > maximumUid + 1) throw new Error('Invalid Case mailbox status.');
    return { uidValidity, upperUid: nextUid - 1 };
  }

  function probe(input: Readonly<{ cursor: Cursor; afterUid: number; limit: 25 }>, signal?: AbortSignal) {
    const cursor = input?.cursor;
    const afterUid = input?.afterUid;
    if (!cursor || cursor.mailbox !== scope.mailbox || cursor.folder !== scope.folder || !uid(cursor.uidValidity)
      || !zeroOrUid(cursor.lastUid) || !Number.isSafeInteger(cursor.fencingGeneration) || cursor.fencingGeneration < 0
      || !zeroOrUid(afterUid) || afterUid < cursor.lastUid || input.limit !== 25) {
      return Promise.reject(new Error('Invalid Case mailbox probe.'));
    }
    const expectedEpoch = cursor.uidValidity;
    return operation(signal, async (connection, activeSignal) => {
      const lock = await connection.getMailboxLock('INBOX', { readOnly: true, acquireTimeout: 5000 });
      try {
        activeSignal.throwIfAborted();
        const observed = await status(connection);
        if (observed.uidValidity !== expectedEpoch) {
          latest = Object.freeze({ ...scope, ...observed, uids: Object.freeze([]) });
          return latest;
        }
        if (observed.upperUid < afterUid) throw new Error('The Case mailbox UID fence moved backwards.');
        const searchedThrough = Math.min(observed.upperUid, afterUid + searchWindow);
        // Never send a reversed IMAP range: it can select older messages.
        const found = searchedThrough === afterUid ? [] : await connection.search(
          { uid: `${afterUid + 1}:${searchedThrough}` }, { uid: true, strict: true });
        activeSignal.throwIfAborted();
        if (!Array.isArray(found) || found.length > searchWindow || found.some((value, index) =>
          !uid(value) || value > searchedThrough || value <= (index ? found[index - 1] : afterUid))) {
          throw new Error('Invalid Case mailbox UID search.');
        }
        const uids = Object.freeze(found.slice(0, 25));
        const fence = found.length > 25 ? uids[uids.length - 1] : searchedThrough;
        const finalStatus = await status(connection);
        if (finalStatus.uidValidity !== expectedEpoch) {
          latest = Object.freeze({ ...scope, ...finalStatus, uids: Object.freeze([]) });
          return latest;
        }
        latest = Object.freeze({ ...scope, uidValidity: expectedEpoch, upperUid: fence, uids });
        return latest;
      } finally { lock.release(); }
    });
  }

  function fetchRaw(requestedUid: number, snapshot: LarkCaseMailboxSnapshot, signal?: AbortSignal) {
    if (!snapshot || !Array.isArray(snapshot.uids)) return Promise.reject(new Error('Invalid Case mailbox capture request.'));
    const captured = Object.freeze({ mailbox: snapshot.mailbox, folder: snapshot.folder,
      uidValidity: snapshot.uidValidity, upperUid: snapshot.upperUid, uids: Object.freeze([...snapshot.uids]) });
    return operation(signal, async (connection, activeSignal) => {
      if (!uid(requestedUid) || !captured || !latest || captured.mailbox !== scope.mailbox || captured.folder !== scope.folder
        || captured.uidValidity !== latest.uidValidity || captured.upperUid !== latest.upperUid
        || captured.uids.length !== latest.uids.length || captured.uids.some((value, index) => value !== latest!.uids[index])
        || !captured.uids.includes(requestedUid)) throw new Error('Invalid Case mailbox capture request.');
      const lock = await connection.getMailboxLock('INBOX', { readOnly: true, acquireTimeout: 5000 });
      try {
        const before = await status(connection);
        if (before.uidValidity !== captured.uidValidity) throw new CaseMailboxEpochChangedError(before.uidValidity);
        activeSignal.throwIfAborted();
        let message;
        try {
          message = await connection.fetchOne(requestedUid, { uid: true, source: true, internalDate: true, size: true }, { uid: true });
        } catch (error) {
          const bytes = literalLimit(error) ?? oversizedLiteral.get(connection);
          if (bytes !== undefined) throw new CaseMailboxOversizeError(requestedUid, bytes);
          throw error;
        }
        activeSignal.throwIfAborted();
        const after = await status(connection);
        if (after.uidValidity !== captured.uidValidity) throw new CaseMailboxEpochChangedError(after.uidValidity);
        if (message && Buffer.isBuffer(message.source) && message.source.length > maximumLarkCaseEmailBytes) {
          throw new CaseMailboxOversizeError(requestedUid, message.source.length);
        }
        if (!message || message.uid !== requestedUid || !Buffer.isBuffer(message.source)
          || !message.source.length) throw new Error('Invalid Case mailbox message.');
        const receivedAt = message.internalDate instanceof Date ? new Date(message.internalDate) : new Date(String(message.internalDate));
        if (!Number.isFinite(receivedAt.getTime()) || (message.size !== undefined
          && (!Number.isSafeInteger(message.size) || message.size < 0))) throw new Error('Invalid Case mailbox metadata.');
        const raw = Buffer.from(message.source);
        async function* chunks() { activeSignal.throwIfAborted(); yield raw; }
        return Object.freeze({ uidValidity: captured.uidValidity, uid: requestedUid, receivedAt,
          literalBytes: raw.length, ...(message.size === undefined ? {} : { reportedSize: message.size }), chunks: chunks() });
      } finally { lock.release(); }
    });
  }

  function close(): Promise<void> {
    if (stopping) return stopping;
    stopped = true;
    const connection = current, pendingConnection = connecting;
    const disconnected = connection
      ? new Promise<void>(resolve => { connection.once('close', resolve); }) : Promise.resolve();
    lifetime.abort();
    connection?.close();
    password = undefined;
    stopping = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([tail, pendingConnection, disconnected]),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Case mailbox shutdown did not complete.')), 2000); }),
        ]);
      } finally { if (timer) clearTimeout(timer); }
    })();
    return stopping;
  }

  return Object.freeze({ probe, fetchRaw, close });
}
