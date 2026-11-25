import { normalizeCaseEmailAddress, normalizeCaseMessageId } from './inspection.js';
import type { CaseMailboxTransaction, CaseNoticeBinding, CaseNoticeLookup, CaseRawMailReceipt } from './importer.js';
import type { CaseMailboxConnection } from './state.js';
import { withCaseMailboxBoundary } from './boundary.js';

/** Evidence is produced by trusted outbound capture, never an incoming header.
 * The API branch carries independently verified Zoho RFC facts, not a converted
 * request ID or a fabricated outbound MIME/custody receipt. */
export type CaseDeliveredReference = Readonly<{
  kind: 'delivered-rfc'; mailbox: string; messageId: string; rawSha256: string;
  deliveryId: string; recipientEmail: string; expiresAt: Date;
}> | Readonly<{
  kind: 'zeptomail-api-rfc'; mailbox: string; messageId: string;
  deliveryId: string; recipientEmail: string; expiresAt: Date;
  providerMessageId: string; sourceProfileId: string; providerEmailReference: string;
  mailAgentKey: string; fromAddress: string; processedAt: Date; deliveredAt: Date;
}>;
type ReferenceInput = Readonly<{ mailbox: string; parent: string }>;
type NativeQuery = CaseMailboxConnection['query'];
type Options = Readonly<{
  scope: Readonly<{ mailbox: string; folder: 'INBOX' }>;
  openConnection: () => Promise<CaseMailboxConnection>;
  providerReference?: Readonly<{ sourceProfileId: string; mailAgentKey: string; fromAddress: string }>;
  references: Readonly<{
    lookup(input: ReferenceInput, signal?: AbortSignal): Promise<readonly CaseDeliveredReference[]>;
    /** Local bounded index reads on the supplied native transaction only.
     * This port performs no provider I/O or transaction lifecycle operations. */
    lookupInTransaction?(input: ReferenceInput, query: NativeQuery, signal?: AbortSignal): Promise<readonly CaseDeliveredReference[]>;
  }>;
}>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha = /^[a-f0-9]{64}$/;
const profileId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const agentKey = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const providerReceipt = /^zeptomail:[A-Za-z0-9._:-]{1,502}$/;
const rawKeys = ['rawSha256', 'rawStoreId', 'rawObjectKey', 'rawObjectVersion', 'rawByteCount', 'raw', 'custody', 'rawReceipt'];
const missing: CaseNoticeLookup = Object.freeze({ state: 'missing' });
const rejected: CaseNoticeLookup = Object.freeze({ state: 'rejected' });
function copyDate(value: unknown) {
  const timestamp = value instanceof Date ? value.getTime() : NaN;
  return Number.isFinite(timestamp) ? new Date(timestamp) : null;
}

/** Short Case-owned reads only. The caller supplies a separately restricted
 * connection; this module has no default pool, credentials or schema copy. */
export function createCaseMailboxRecords(options: Options) {
  const mailbox = options?.scope?.mailbox;
  const provider = options?.providerReference;
  if (typeof mailbox !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(mailbox)
    || options.scope.folder !== 'INBOX' || typeof options.openConnection !== 'function'
    || typeof options.references?.lookup !== 'function'
    || (options.references.lookupInTransaction !== undefined && typeof options.references.lookupInTransaction !== 'function')
    || (provider !== undefined && (!provider || typeof provider.sourceProfileId !== 'string'
      || !profileId.test(provider.sourceProfileId) || typeof provider.mailAgentKey !== 'string'
      || !agentKey.test(provider.mailAgentKey) || typeof provider.fromAddress !== 'string'
      || normalizeCaseEmailAddress(provider.fromAddress) !== provider.fromAddress
      || typeof options.references.lookupInTransaction !== 'function'))) throw new Error('Invalid Case mailbox record configuration.');
  const providerReference = provider ? Object.freeze({ sourceProfileId: provider.sourceProfileId,
    mailAgentKey: provider.mailAgentKey, fromAddress: provider.fromAddress }) : undefined;
  const openConnection = options.openConnection;
  const lookup = options.references.lookup.bind(options.references);
  const lookupInTransaction = options.references.lookupInTransaction?.bind(options.references);
  async function read<T>(work: (connection: CaseMailboxConnection) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const connection = await openConnection();
    try {
      signal?.throwIfAborted();
      await connection.query('BEGIN READ ONLY');
      await connection.query("SELECT set_config('lock_timeout','5s',true),set_config('statement_timeout','10s',true)");
      const result = await work(connection);
      signal?.throwIfAborted();
      await connection.query('COMMIT');
      return result;
    } catch {
      try { await connection.query('ROLLBACK'); } catch { /* Retain a generic private failure. */ }
      throw new Error('Case mailbox records are unavailable.');
    } finally { await connection.close(); }
  }

  function referenceInput(input: ReferenceInput): ReferenceInput | null {
    const suppliedMailbox = input?.mailbox, parent = normalizeCaseMessageId(input?.parent);
    return suppliedMailbox === mailbox && parent ? Object.freeze({ mailbox, parent }) : null;
  }
  function copyReference(value: unknown, parent: string): CaseDeliveredReference | null {
    try {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const supplied = value as Record<string, unknown>;
      const kind = supplied.kind, recordMailbox = supplied.mailbox, messageId = supplied.messageId;
      const deliveryId = supplied.deliveryId, recipientEmail = supplied.recipientEmail;
      const expiresAt = copyDate(supplied.expiresAt);
      if (recordMailbox !== mailbox || messageId !== parent || normalizeCaseMessageId(messageId) !== messageId
        || typeof deliveryId !== 'string' || !uuid.test(deliveryId) || typeof recipientEmail !== 'string'
        || normalizeCaseEmailAddress(recipientEmail) !== recipientEmail || !expiresAt) return null;
      const common = { mailbox, messageId: parent, deliveryId, recipientEmail, expiresAt };
      if (kind === 'delivered-rfc') {
        const rawSha256 = supplied.rawSha256;
        return typeof rawSha256 === 'string' && sha.test(rawSha256)
          ? Object.freeze({ kind, ...common, rawSha256 }) : null;
      }
      if (kind !== 'zeptomail-api-rfc' || !providerReference || rawKeys.some(key => key in supplied)) return null;
      const providerMessageId = supplied.providerMessageId, sourceProfileId = supplied.sourceProfileId;
      const providerEmailReference = supplied.providerEmailReference, mailAgentKey = supplied.mailAgentKey;
      const fromAddress = supplied.fromAddress, processedAt = copyDate(supplied.processedAt), deliveredAt = copyDate(supplied.deliveredAt);
      if (typeof providerMessageId !== 'string' || !providerReceipt.test(providerMessageId)
        || sourceProfileId !== providerReference.sourceProfileId || mailAgentKey !== providerReference.mailAgentKey
        || fromAddress !== providerReference.fromAddress || providerEmailReference !== parent.slice(1, -1)
        || !processedAt || !deliveredAt) return null;
      return Object.freeze({ kind, ...common, providerMessageId, sourceProfileId: providerReference.sourceProfileId,
        providerEmailReference: parent.slice(1, -1), mailAgentKey: providerReference.mailAgentKey,
        fromAddress: providerReference.fromAddress, processedAt, deliveredAt });
    } catch { return null; }
  }
  function copyReferences(supplied: unknown, parent: string): readonly CaseDeliveredReference[] | null {
    try {
      if (!Array.isArray(supplied) || supplied.length > 2) return null;
      const candidates = Array.from(supplied, value => copyReference(value, parent));
      return candidates.some(value => value === null) ? null : candidates as CaseDeliveredReference[];
    } catch { return null; }
  }
  async function findAccepted(candidates: readonly CaseDeliveredReference[], query: NativeQuery,
    signal?: AbortSignal): Promise<CaseNoticeLookup> {
    const bindings: CaseNoticeBinding[] = [];
    for (const candidate of candidates) {
      signal?.throwIfAborted();
      const api = candidate.kind === 'zeptomail-api-rfc';
      const { rows } = await query(`SELECT id FROM mail_delivery
        WHERE id=$1::uuid AND kind='case-reply' AND state='accepted' AND recipient_email=$2
          AND expires_at=$3::timestamptz${api ? ' AND provider_message_id=$4' : ''}`,
      api ? [candidate.deliveryId, candidate.recipientEmail, candidate.expiresAt, candidate.providerMessageId]
        : [candidate.deliveryId, candidate.recipientEmail, candidate.expiresAt]);
      signal?.throwIfAborted();
      // Invalid evidence must never disappear and leave another apparent match.
      if (rows.length !== 1 || rows[0].id !== candidate.deliveryId) return rejected;
      bindings.push(Object.freeze({ deliveryId: candidate.deliveryId, expiresAt: new Date(candidate.expiresAt),
        ...(api ? { providerMessageId: candidate.providerMessageId } : {}) }));
    }
    return Object.freeze({ state: 'found', bindings: Object.freeze(bindings) });
  }
  return Object.freeze({
    async lookupReceipt(input: Readonly<{ mailbox: string; sha256: string }>): Promise<CaseRawMailReceipt | null> {
      const hash = input?.sha256;
      if (input?.mailbox !== mailbox || typeof hash !== 'string' || !sha.test(hash)) throw new Error('Invalid Case raw lookup.');
      return read(async connection => {
        const { rows } = await connection.query(`SELECT DISTINCT raw_store_id,raw_object_key,raw_object_version,raw_byte_count,raw_sha256
          FROM (
            SELECT raw_store_id,raw_object_key,raw_object_version,raw_byte_count,raw_sha256
            FROM tax_filing_case_email_import WHERE mailbox=$1 AND raw_sha256=$2
            UNION ALL
            SELECT raw_store_id,raw_object_key,raw_object_version,raw_byte_count,raw_sha256
            FROM tax_filing_case_email_pending_reference WHERE mailbox=$1 AND raw_sha256=$2
          ) AS receipts LIMIT 2`, [mailbox, hash]);
        if (rows.length > 1) throw new Error('Conflicting Case raw receipts.');
        if (!rows.length) return null;
        const row = rows[0];
        if (typeof row.raw_store_id !== 'string' || typeof row.raw_object_key !== 'string'
          || typeof row.raw_object_version !== 'string' || typeof row.raw_byte_count !== 'number'
          || row.raw_sha256 !== hash) throw new Error('Invalid Case raw receipt.');
        return Object.freeze({ storeId: row.raw_store_id, objectKey: row.raw_object_key,
          objectVersion: row.raw_object_version, byteCount: row.raw_byte_count, sha256: hash });
      });
    },
    async findNoticeBindings(input: Readonly<{ mailbox: string; parent: string }>, signal?: AbortSignal): Promise<readonly CaseNoticeBinding[]> {
      signal?.throwIfAborted();
      const requested = referenceInput(input);
      if (!requested) return [];
      let candidates: readonly CaseDeliveredReference[] | null;
      try {
        const supplied = await withCaseMailboxBoundary(signal, activeSignal => lookup(requested, activeSignal));
        candidates = copyReferences(supplied, requested.parent);
      } catch {
        throw new Error('Case reference evidence is unavailable.');
      }
      if (!candidates?.length) return [];
      const result = await read(connection => findAccepted(candidates, connection.query.bind(connection), signal), signal);
      return result.state === 'found' ? result.bindings : [];
    },
    async findNoticeBindingsInTransaction(transaction: CaseMailboxTransaction, input: ReferenceInput,
      signal?: AbortSignal): Promise<CaseNoticeLookup> {
      signal?.throwIfAborted();
      const requested = referenceInput(input), transactionQuery = transaction?.query;
      const query = typeof transactionQuery === 'function' ? transactionQuery.bind(transaction) : undefined;
      if (!requested) return rejected;
      if (!query || !lookupInTransaction) throw new Error('Case reference evidence is unavailable.');
      let candidates: readonly CaseDeliveredReference[] | null = null;
      let acceptingQueries = false, lookupFailed = false, queryFailed = false;
      let disposeSignal: (() => void) | undefined;
      const inFlight = new Set<ReturnType<NativeQuery>>();
      const sealQueries = () => {
        acceptingQueries = false;
        disposeSignal?.();
        disposeSignal = undefined;
      };
      try {
        const supplied = await withCaseMailboxBoundary(signal, async activeSignal => {
          acceptingQueries = true;
          const onAbort = () => { acceptingQueries = false; };
          activeSignal.addEventListener('abort', onAbort, { once: true });
          disposeSignal = () => activeSignal.removeEventListener('abort', onAbort);
          const evidenceQuery: NativeQuery = (text, values) => {
            if (!acceptingQueries || activeSignal.aborted) {
              const denied = Promise.reject(new Error('Case reference evidence is unavailable.'));
              void denied.catch(() => {});
              return denied;
            }
            const pending = (async () => {
              try {
                const result = await query(text, values);
                activeSignal.throwIfAborted();
                return result;
              } catch { throw new Error('Case reference evidence is unavailable.'); }
            })();
            inFlight.add(pending);
            void pending.then(() => { inFlight.delete(pending); }, () => {
              queryFailed = true;
              inFlight.delete(pending);
            });
            return pending;
          };
          try { return await lookupInTransaction(requested, evidenceQuery, activeSignal); }
          finally { sealQueries(); }
        });
        candidates = copyReferences(supplied, requested.parent);
      } catch { lookupFailed = true; }
      finally {
        sealQueries();
        // Let commands already sent on this native client settle before its
        // owner may roll back/reuse it. The callback cannot enqueue new ones.
        await Promise.allSettled([...inFlight]);
      }
      if (lookupFailed || queryFailed || signal?.aborted) throw new Error('Case reference evidence is unavailable.');
      if (!candidates) return rejected;
      if (!candidates.length) return missing;
      try { return await findAccepted(candidates, query, signal); }
      catch { throw new Error('Case mailbox records are unavailable.'); }
    },
  });
}
