import { normalizeCaseEmailAddress, normalizeCaseMessageId } from '@jambo-finance/case-mailbox/inspection';
import type { CaseMailboxConnection } from '@jambo-finance/case-mailbox/state';

export type AcceptedCaseDelivery = Readonly<{
  deliveryId: string; providerMessageId: string; recipientEmail: string; expiresAt: Date;
}>;
export type CaseOutboundReferenceRecord = AcceptedCaseDelivery & Readonly<{
  mailbox: string; messageId: string; rawSha256: string; rawStoreId: string;
  rawObjectKey: string; rawObjectVersion: string; rawByteCount: number; sourceProfileId: string;
}>;
export type AcceptedCaseProviderDelivery = AcceptedCaseDelivery & Readonly<{
  acceptedAt: Date; createdAt: Date; databaseNow: Date;
}>;
export type CaseProviderReferenceRecord = AcceptedCaseDelivery & Readonly<{
  evidenceKind: 'zeptomail-api-rfc'; mailbox: string; messageId: string;
  sourceProfileId: string; providerEmailReference: string; mailAgentKey: string;
  fromAddress: string; processedAt: Date; deliveredAt: Date;
  acceptedAt: Date; createdAt: Date;
}>;
export type CaseOutboundReferenceEvidence = CaseOutboundReferenceRecord | CaseProviderReferenceRecord;
export type CaseAcceptedDeliveryCursor = Readonly<{ acceptedAt: Date; id: string }>;
type Options = Readonly<{
  scope: Readonly<{ mailbox: string; folder: 'INBOX' }>;
  sourceProfileId: string;
  activationSince?: Date;
  openConnection: () => Promise<CaseMailboxConnection>;
}>;

const table = 'public.tax_filing_case_email_reference';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const opaqueId = /^[a-z0-9][a-z0-9-]{0,79}$/;
const profileId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const sha256 = /^[a-f0-9]{64}$/;
const providerReceipt = /^zeptomail:[A-Za-z0-9._:-]{1,502}$/;
const unavailable = () => new Error('Case outbound reference records are unavailable.');
const projection = `mailbox,delivery_id,provider_message_id,recipient_email,expires_at,
  internet_message_id,raw_sha256,raw_store_id,raw_object_key,raw_object_version,raw_byte_count,source_profile_id`;
const evidenceProjection = `${projection},evidence_kind,provider_email_reference,provider_mailagent_key,
  provider_from_address,provider_processed_at,provider_delivered_at,delivery_accepted_at,delivery_created_at`;
const joinedProjection = evidenceProjection.split(',').map(value => `r.${value.trim()}`).join(',');
const matchingDelivery = `m.id=r.delivery_id AND m.kind='case-reply' AND m.state='accepted'
  AND m.provider_message_id=r.provider_message_id AND m.recipient_email=r.recipient_email
  AND m.expires_at=r.expires_at AND (r.evidence_kind='delivered-rfc'
    OR (m.accepted_at=r.delivery_accepted_at AND m.created_at=r.delivery_created_at))`;

function accepted(value: AcceptedCaseDelivery): AcceptedCaseDelivery {
  const expiresAt = value?.expiresAt instanceof Date ? new Date(value.expiresAt.getTime()) : null;
  if (typeof value?.deliveryId !== 'string' || !uuid.test(value.deliveryId)
    || typeof value.providerMessageId !== 'string' || !providerReceipt.test(value.providerMessageId)
    || typeof value.recipientEmail !== 'string' || normalizeCaseEmailAddress(value.recipientEmail) !== value.recipientEmail
    || !expiresAt || !Number.isFinite(expiresAt.getTime())) throw unavailable();
  return Object.freeze({ deliveryId: value.deliveryId, providerMessageId: value.providerMessageId,
    recipientEmail: value.recipientEmail, expiresAt });
}

function finiteDate(value: unknown): Date | null {
  return value instanceof Date && Number.isFinite(value.getTime()) ? new Date(value.getTime()) : null;
}
function providerDelivery(value: AcceptedCaseProviderDelivery): AcceptedCaseProviderDelivery {
  const delivery = accepted(value), acceptedAt = finiteDate(value?.acceptedAt), createdAt = finiteDate(value?.createdAt);
  const databaseNow = finiteDate(value?.databaseNow);
  if (!acceptedAt || !createdAt || !databaseNow || acceptedAt < createdAt || acceptedAt > databaseNow
    || delivery.expiresAt <= databaseNow || delivery.expiresAt <= createdAt) throw unavailable();
  return Object.freeze({ ...delivery, acceptedAt, createdAt, databaseNow });
}

function bounded<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true; signal.removeEventListener('abort', abort); action();
    };
    const abort = () => finish(() => reject(unavailable()));
    signal.addEventListener('abort', abort, { once: true });
    operation.then(value => finish(() => resolve(value)), () => finish(() => reject(unavailable())));
    if (signal.aborted) abort();
  });
}

/** Append-only outbound proof. Credentials and schema activation belong to the
 * separately reviewed composition; this module never sends or updates mail. */
export function createCaseOutboundReferenceRepository(options: Options) {
  if (!options || typeof options.scope?.mailbox !== 'string' || !opaqueId.test(options.scope.mailbox)
    || options.scope.folder !== 'INBOX' || typeof options.sourceProfileId !== 'string'
    || !profileId.test(options.sourceProfileId) || typeof options.openConnection !== 'function') throw unavailable();
  const mailbox = options.scope.mailbox, sourceProfileId = options.sourceProfileId;
  const openConnection = options.openConnection;
  const activationSince = options.activationSince === undefined ? null : finiteDate(options.activationSince);
  if (options.activationSince !== undefined && !activationSince) throw unavailable();

  function recordValue(value: CaseOutboundReferenceRecord): CaseOutboundReferenceRecord {
    const delivery = accepted(value);
    if (('evidenceKind' in value && value.evidenceKind !== 'delivered-rfc')
      || value.mailbox !== mailbox || value.sourceProfileId !== sourceProfileId
      || typeof value.messageId !== 'string' || normalizeCaseMessageId(value.messageId) !== value.messageId
      || typeof value.rawSha256 !== 'string' || !sha256.test(value.rawSha256)
      || typeof value.rawStoreId !== 'string' || !opaqueId.test(value.rawStoreId)
      || typeof value.rawObjectKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9/_-]{0,239}$/.test(value.rawObjectKey)
      || value.rawObjectKey.includes('//') || value.rawObjectKey.endsWith('/')
      || typeof value.rawObjectVersion !== 'string' || value.rawObjectVersion === 'null'
      || !/^[\x21-\x7e]{1,1024}$/.test(value.rawObjectVersion)
      || !Number.isSafeInteger(value.rawByteCount) || value.rawByteCount < 1 || value.rawByteCount > 1048576) throw unavailable();
    return Object.freeze({ ...delivery, mailbox, sourceProfileId, messageId: value.messageId,
      rawSha256: value.rawSha256, rawStoreId: value.rawStoreId, rawObjectKey: value.rawObjectKey,
      rawObjectVersion: value.rawObjectVersion, rawByteCount: value.rawByteCount });
  }
  function fromRow(row: Record<string, unknown>): CaseOutboundReferenceRecord {
    if (row.evidence_kind !== undefined && row.evidence_kind !== 'delivered-rfc') throw unavailable();
    return recordValue({ mailbox: row.mailbox, deliveryId: row.delivery_id, providerMessageId: row.provider_message_id,
      recipientEmail: row.recipient_email, expiresAt: row.expires_at, messageId: row.internet_message_id,
      rawSha256: row.raw_sha256, rawStoreId: row.raw_store_id, rawObjectKey: row.raw_object_key,
      rawObjectVersion: row.raw_object_version, rawByteCount: row.raw_byte_count,
      sourceProfileId: row.source_profile_id } as CaseOutboundReferenceRecord);
  }
  function providerValue(value: CaseProviderReferenceRecord): CaseProviderReferenceRecord {
    const delivery = accepted(value), acceptedAt = finiteDate(value?.acceptedAt), createdAt = finiteDate(value?.createdAt);
    const processedAt = finiteDate(value?.processedAt), deliveredAt = finiteDate(value?.deliveredAt);
    const raw = value as unknown as Record<string, unknown>;
    if (value.evidenceKind !== 'zeptomail-api-rfc' || value.mailbox !== mailbox || value.sourceProfileId !== sourceProfileId
      || typeof value.messageId !== 'string' || normalizeCaseMessageId(value.messageId) !== value.messageId
      || value.providerEmailReference !== value.messageId.slice(1, -1)
      || typeof value.mailAgentKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value.mailAgentKey)
      || typeof value.fromAddress !== 'string' || normalizeCaseEmailAddress(value.fromAddress) !== value.fromAddress
      || !processedAt || !acceptedAt || !createdAt || acceptedAt < createdAt || delivery.expiresAt <= acceptedAt
      || processedAt.getTime() < createdAt.getTime() - 300_000 || processedAt.getTime() > acceptedAt.getTime() + 300_000
      || !deliveredAt || deliveredAt.getTime() < processedAt.getTime() - 300_000
      || activationSince !== null && acceptedAt < activationSince
      || ['rawSha256', 'rawStoreId', 'rawObjectKey', 'rawObjectVersion', 'rawByteCount'].some(key => raw[key] != null)) throw unavailable();
    return Object.freeze({ ...delivery, evidenceKind: 'zeptomail-api-rfc', mailbox, sourceProfileId,
      messageId: value.messageId, providerEmailReference: value.providerEmailReference, mailAgentKey: value.mailAgentKey,
      fromAddress: value.fromAddress, processedAt, deliveredAt, acceptedAt, createdAt });
  }
  function evidenceFromRow(row: Record<string, unknown>): CaseOutboundReferenceEvidence {
    if (row.evidence_kind === 'delivered-rfc') {
      if (['provider_email_reference', 'provider_mailagent_key', 'provider_from_address', 'provider_processed_at',
        'provider_delivered_at', 'delivery_accepted_at', 'delivery_created_at'].some(key => row[key] !== null)) throw unavailable();
      return fromRow(row);
    }
    if (row.evidence_kind !== 'zeptomail-api-rfc' || ['raw_sha256', 'raw_store_id', 'raw_object_key',
      'raw_object_version', 'raw_byte_count'].some(key => row[key] !== null)) throw unavailable();
    return providerValue({ evidenceKind: row.evidence_kind, mailbox: row.mailbox, deliveryId: row.delivery_id,
      providerMessageId: row.provider_message_id, recipientEmail: row.recipient_email, expiresAt: row.expires_at,
      messageId: row.internet_message_id, sourceProfileId: row.source_profile_id,
      providerEmailReference: row.provider_email_reference, mailAgentKey: row.provider_mailagent_key,
      fromAddress: row.provider_from_address, processedAt: row.provider_processed_at, deliveredAt: row.provider_delivered_at,
      acceptedAt: row.delivery_accepted_at, createdAt: row.delivery_created_at } as CaseProviderReferenceRecord);
  }
  function equivalent(left: CaseOutboundReferenceEvidence, right: CaseOutboundReferenceEvidence) {
    const rightValues = right as unknown as Record<string, unknown>;
    return Object.entries(left).every(([key, value]) => value instanceof Date
      ? rightValues[key] instanceof Date && value.getTime() === (rightValues[key] as Date).getTime()
      : value === rightValues[key]);
  }
  async function transaction<T>(readOnly: boolean,
    work: (query: CaseMailboxConnection['query']) => Promise<T>, suppliedSignal?: AbortSignal): Promise<T> {
    const signal = suppliedSignal ? AbortSignal.any([suppliedSignal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
    if (signal.aborted) throw unavailable();
    let connection: CaseMailboxConnection | undefined;
    const opening = Promise.resolve().then(openConnection);
    let outcome: { completed: false } | { completed: true; value: T } = { completed: false };
    try {
      try { connection = await bounded(opening, signal); }
      catch {
        // A late factory result is closed, not allowed to start a transaction.
        void opening.then(value => value.close()).catch(() => {});
        throw unavailable();
      }
      const current = connection;
      const query: CaseMailboxConnection['query'] = async (text, values) => {
        signal.throwIfAborted();
        const result = await bounded(Promise.resolve().then(() => {
          signal.throwIfAborted(); return current.query(text, values);
        }), signal);
        signal.throwIfAborted(); return result;
      };
      await query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      await query("SELECT set_config('lock_timeout','5s',true),set_config('statement_timeout','10s',true)");
      const result = await work(query);
      signal.throwIfAborted();
      await query('COMMIT');
      outcome = { completed: true, value: result };
    } catch {
      if (connection && !signal.aborted) {
        try { await bounded(connection.query('ROLLBACK'), AbortSignal.timeout(5_000)); } catch { /* Close the dedicated connection below. */ }
      }
    }
    if (connection) {
      try { await bounded(connection.close(), AbortSignal.timeout(5_000)); }
      catch { outcome = { completed: false }; }
    }
    if (!outcome.completed) throw unavailable();
    return outcome.value;
  }

  async function readAccepted(deliveryId: string, signal?: AbortSignal): Promise<AcceptedCaseDelivery | null> {
    if (typeof deliveryId !== 'string' || !uuid.test(deliveryId)) throw unavailable();
    return transaction(true, async query => {
      const { rows } = await query(`SELECT id,provider_message_id,recipient_email,expires_at FROM public.mail_delivery
        WHERE id=$1::uuid AND kind='case-reply' AND state='accepted' AND expires_at IS NOT NULL`, [deliveryId]);
      if (!rows.length) return null;
      if (rows.length !== 1) throw unavailable();
      const row = rows[0];
      return accepted({ deliveryId: row.id, providerMessageId: row.provider_message_id,
        recipientEmail: row.recipient_email, expiresAt: row.expires_at } as AcceptedCaseDelivery);
    }, signal);
  }
  function providerFromDeliveryRow(row: Record<string, unknown>): AcceptedCaseProviderDelivery {
    return providerDelivery({ deliveryId: row.id, providerMessageId: row.provider_message_id,
      recipientEmail: row.recipient_email, expiresAt: row.expires_at, acceptedAt: row.accepted_at,
      createdAt: row.created_at, databaseNow: row.database_now } as AcceptedCaseProviderDelivery);
  }
  async function readAcceptedProvider(deliveryId: string, signal?: AbortSignal): Promise<AcceptedCaseProviderDelivery | null> {
    if (typeof deliveryId !== 'string' || !uuid.test(deliveryId)) throw unavailable();
    return transaction(true, async query => {
      const { rows } = await query(`SELECT id,provider_message_id,recipient_email,expires_at,accepted_at,created_at,
        clock_timestamp() AS database_now FROM public.mail_delivery
        WHERE id=$1::uuid AND kind='case-reply' AND state='accepted' AND expires_at>clock_timestamp()
          AND accepted_at IS NOT NULL AND accepted_at<=clock_timestamp() AND ($2::timestamptz IS NULL OR accepted_at>=$2::timestamptz)`,
      [deliveryId, activationSince]);
      if (!rows.length) return null;
      if (rows.length !== 1) throw unavailable();
      return providerFromDeliveryRow(rows[0]);
    }, signal);
  }
  async function listMissingAccepted(input: Readonly<{ since: Date; after?: CaseAcceptedDeliveryCursor; limit: number }>,
    signal?: AbortSignal): Promise<readonly AcceptedCaseProviderDelivery[]> {
    const since = finiteDate(input?.since), afterAt = input?.after === undefined ? null : finiteDate(input.after.acceptedAt);
    const afterId = input?.after?.id ?? null;
    if (!since || activationSince !== null && since < activationSince
      || !Number.isInteger(input?.limit) || input.limit < 1 || input.limit > 100
      || input.after !== undefined && (!afterAt || typeof afterId !== 'string' || !uuid.test(afterId) || afterAt < since)) throw unavailable();
    const limit = input.limit;
    return transaction(true, async query => {
      const { rows } = await query(`SELECT m.id,m.provider_message_id,m.recipient_email,m.expires_at,m.accepted_at,m.created_at,
        clock_timestamp() AS database_now FROM public.mail_delivery m
        WHERE m.kind='case-reply' AND m.state='accepted' AND m.expires_at>clock_timestamp()
          AND m.accepted_at>=$2::timestamptz AND m.accepted_at<=clock_timestamp() AND m.provider_message_id ~ '^zeptomail:[A-Za-z0-9._:-]+$'
          AND char_length(m.provider_message_id)<=512
          AND ($3::timestamptz IS NULL OR (m.accepted_at,m.id)>($3::timestamptz,$4::uuid))
          AND NOT EXISTS (SELECT 1 FROM ${table} r WHERE r.mailbox=$1 AND r.delivery_id=m.id)
        ORDER BY m.accepted_at,m.id LIMIT $5`, [mailbox, since, afterAt, afterId, limit]);
      if (rows.length > limit) throw unavailable();
      return Object.freeze(rows.map(providerFromDeliveryRow));
    }, signal);
  }
  async function record(input: CaseOutboundReferenceRecord, signal?: AbortSignal): Promise<CaseOutboundReferenceRecord> {
    const value = recordValue(input); // Copy the Date before any connection wait.
    return transaction(false, async query => {
      await query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['case-email:' + mailbox]);
      const values = [mailbox, value.deliveryId, value.providerMessageId, value.recipientEmail, value.expiresAt,
        value.messageId, value.rawSha256, value.rawStoreId, value.rawObjectKey, value.rawObjectVersion,
        value.rawByteCount, sourceProfileId];
      await query(`INSERT INTO ${table} (${projection})
        SELECT $1,$2::uuid,$3,$4,$5::timestamptz,$6,$7,$8,$9,$10,$11,$12
        FROM public.mail_delivery m WHERE m.id=$2::uuid AND m.kind='case-reply' AND m.state='accepted'
          AND m.provider_message_id=$3 AND m.recipient_email=$4 AND m.expires_at=$5::timestamptz
        ON CONFLICT (mailbox,delivery_id) DO NOTHING`, values);
      const { rows } = await query(`SELECT ${projection} FROM ${table} WHERE mailbox=$1 AND delivery_id=$2::uuid`,
        [mailbox, value.deliveryId]);
      if (rows.length !== 1) throw unavailable();
      const saved = fromRow(rows[0]);
      if (!equivalent(saved, value)) throw unavailable();
      // INSERT may have waited for a competing exact/conflicting writer. Check
      // the accepted snapshot again on this transaction's connection afterward.
      const rechecked = await query(`SELECT id FROM public.mail_delivery WHERE id=$1::uuid AND kind='case-reply'
        AND state='accepted' AND provider_message_id=$2 AND recipient_email=$3 AND expires_at=$4::timestamptz`,
      [value.deliveryId, value.providerMessageId, value.recipientEmail, value.expiresAt]);
      if (rechecked.rows.length !== 1) throw unavailable();
      return saved;
    }, signal);
  }
  async function recordProvider(input: CaseProviderReferenceRecord, signal?: AbortSignal): Promise<CaseProviderReferenceRecord> {
    const value = providerValue(input);
    return transaction(false, async query => {
      await query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['case-email:' + mailbox]);
      const values = [mailbox, value.deliveryId, value.providerMessageId, value.recipientEmail, value.expiresAt,
        value.messageId, sourceProfileId, value.providerEmailReference, value.mailAgentKey, value.fromAddress,
        value.processedAt, value.deliveredAt, value.acceptedAt, value.createdAt, activationSince];
      await query(`INSERT INTO ${table} (mailbox,delivery_id,provider_message_id,recipient_email,expires_at,internet_message_id,
        source_profile_id,evidence_kind,provider_email_reference,provider_mailagent_key,provider_from_address,
        provider_processed_at,provider_delivered_at,delivery_accepted_at,delivery_created_at)
        SELECT $1,$2::uuid,$3,$4,$5::timestamptz,$6,$7,'zeptomail-api-rfc',$8,$9,$10,$11::timestamptz,$12::timestamptz,
          $13::timestamptz,$14::timestamptz FROM public.mail_delivery m
        WHERE m.id=$2::uuid AND m.kind='case-reply' AND m.state='accepted' AND m.provider_message_id=$3
          AND m.recipient_email=$4 AND m.expires_at=$5::timestamptz AND m.expires_at>clock_timestamp()
          AND m.accepted_at=$13::timestamptz AND m.created_at=$14::timestamptz AND m.accepted_at<=clock_timestamp()
          AND ($15::timestamptz IS NULL OR m.accepted_at>=$15::timestamptz)
          AND $12::timestamptz<=clock_timestamp()+interval '5 minutes'
        ON CONFLICT (mailbox,delivery_id) DO NOTHING`, values);
      const { rows } = await query(`SELECT ${evidenceProjection} FROM ${table} WHERE mailbox=$1 AND delivery_id=$2::uuid`,
        [mailbox, value.deliveryId]);
      if (rows.length !== 1) throw unavailable();
      const saved = evidenceFromRow(rows[0]);
      if (!('evidenceKind' in saved) || !equivalent(saved, value)) throw unavailable();
      const rechecked = await query(`SELECT id FROM public.mail_delivery WHERE id=$1::uuid AND kind='case-reply'
        AND state='accepted' AND provider_message_id=$2 AND recipient_email=$3 AND expires_at=$4::timestamptz
        AND expires_at>clock_timestamp() AND accepted_at<=clock_timestamp() AND accepted_at=$5::timestamptz AND created_at=$6::timestamptz
        AND ($7::timestamptz IS NULL OR accepted_at>=$7::timestamptz)
        AND $8::timestamptz<=clock_timestamp()+interval '5 minutes'`,
      [value.deliveryId, value.providerMessageId, value.recipientEmail, value.expiresAt, value.acceptedAt, value.createdAt, activationSince, value.deliveredAt]);
      if (rechecked.rows.length !== 1) throw unavailable();
      return saved;
    }, signal);
  }
  function lookupInput(input: Readonly<{ mailbox: string; parent: string }>) {
    if (input?.mailbox !== mailbox || typeof input.parent !== 'string'
      || normalizeCaseMessageId(input.parent) !== input.parent) throw unavailable();
    return Object.freeze({ mailbox, parent: input.parent });
  }
  /** Caller supplies its transaction connection after taking the Case mailbox
   * lock. This lookup never opens, commits, rolls back or closes that connection. */
  async function lookupReferencesInTransaction(input: Readonly<{ mailbox: string; parent: string }>,
    query: CaseMailboxConnection['query'], signal?: AbortSignal): Promise<readonly CaseOutboundReferenceEvidence[]> {
    const captured = lookupInput(input);
    if (typeof query !== 'function') throw unavailable();
    try {
      signal?.throwIfAborted();
      const { rows } = await query(`SELECT ${joinedProjection},m.id IS NOT NULL AS delivery_matches FROM ${table} r
        LEFT JOIN public.mail_delivery m ON ${matchingDelivery}
        WHERE r.mailbox=$1 AND r.internet_message_id=$2 ORDER BY r.delivery_id LIMIT 3`, [mailbox, captured.parent]);
      signal?.throwIfAborted();
      if (rows.length > 2 || rows.some(row => row.delivery_matches !== true)) throw unavailable();
      // Preserve invalid/mixed ambiguity rather than filtering it to one match.
      return Object.freeze(rows.map(evidenceFromRow));
    } catch { throw unavailable(); }
  }
  async function lookupReferences(input: Readonly<{ mailbox: string; parent: string }>, signal?: AbortSignal) {
    const captured = lookupInput(input);
    return transaction(true, query => lookupReferencesInTransaction(captured, query, signal), signal);
  }
  async function lookup(input: Readonly<{ mailbox: string; parent: string }>, signal?: AbortSignal): Promise<readonly CaseOutboundReferenceRecord[]> {
    const rows = await lookupReferences(input, signal);
    if (rows.some(row => 'evidenceKind' in row)) throw unavailable();
    return rows as readonly CaseOutboundReferenceRecord[];
  }
  async function lookupRawReceipt(input: Readonly<{ mailbox: string; sha256: string }>, signal?: AbortSignal) {
    if (input?.mailbox !== mailbox || typeof input.sha256 !== 'string' || !sha256.test(input.sha256)) throw unavailable();
    const hash = input.sha256;
    return transaction(true, async query => {
      const { rows } = await query(`SELECT DISTINCT raw_store_id,raw_object_key,raw_object_version,
        raw_byte_count,raw_sha256 FROM ${table}
        WHERE mailbox=$1 AND raw_sha256=$2 AND evidence_kind='delivered-rfc' LIMIT 2`, [mailbox, hash]);
      if (rows.length > 1) throw unavailable();
      if (!rows.length) return null;
      const row = rows[0];
      if (typeof row.raw_store_id !== 'string' || !opaqueId.test(row.raw_store_id)
        || typeof row.raw_object_key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9/_-]{0,239}$/.test(row.raw_object_key)
        || row.raw_object_key.includes('//') || row.raw_object_key.endsWith('/')
        || typeof row.raw_object_version !== 'string' || row.raw_object_version === 'null'
        || !/^[\x21-\x7e]{1,1024}$/.test(row.raw_object_version)
        || !Number.isSafeInteger(row.raw_byte_count) || Number(row.raw_byte_count) < 1 || Number(row.raw_byte_count) > 1048576
        || row.raw_sha256 !== hash) throw unavailable();
      return Object.freeze({ storeId: row.raw_store_id, objectKey: row.raw_object_key,
        objectVersion: row.raw_object_version, byteCount: row.raw_byte_count as number, sha256: hash });
    }, signal);
  }
  return Object.freeze({ readAccepted, readAcceptedProvider, listMissingAccepted, record, recordProvider, lookup, lookupReferences, lookupReferencesInTransaction, lookupRawReceipt });
}
