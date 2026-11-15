import { createHash } from 'node:crypto';
import type { Db } from 'pg-boss';
export { fromDrizzle } from 'pg-boss';
import { canonicalEmail, canonicalOrigin, requireLocale, requireUuid } from './config.js';
import { decryptProofCode, encryptProofCode, encryptCaseReply, hashCaseReply } from './crypto.js';
import { deliveryMaximumAttempts, deliveryQueueName, deliveryReviewReason, supportQueueAddress, type ProofCodeInput, type SupportNoticeInput, type CaseReplyInput, type CaseSupportQueueNoticeInput } from './contracts.js';
import { mailWakeLock, readMailWakeTarget, requestMailWake } from './wake.js';

export type QueueDependencies = Readonly<{ deliveryKey: Buffer; now?: () => Date }>;

/** UUIDv8 from a purpose-separated digest; this is correlation, never a secret. */
function derivedJobId(purpose: string, deliveryId: string): string {
  const bytes = createHash('sha256').update(`jambo-finance-mail:${purpose}:${deliveryId}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 128; bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

/** pg-boss documents direct job INSERT as a supported producer API. This pins
 * schema46/pg-boss12.38.1; only normal job creation uses it, never queue lifecycle
 * mutation. The caller's adapter is the sole connection and transaction. */
async function schedule(db: Db, jobId: string, deliveryId: string, startAfter?: Date, prioritize = false) {
  const result = await db.executeSql(`INSERT INTO application_jobs.job
    (id,name,data,policy,retry_limit,retry_delay,retry_backoff,retry_delay_max,expire_seconds,deletion_seconds,keep_until,start_after${prioritize ? ',priority' : ''})
    VALUES ($1,$2,$3::jsonb,'standard',$4,30,true,900,120,604800,
      COALESCE($5::timestamptz,clock_timestamp())+interval '7 days',COALESCE($5::timestamptz,clock_timestamp())${prioritize ? ',10' : ''})
    ON CONFLICT (name,id) DO NOTHING RETURNING id`,
  [jobId, deliveryQueueName, JSON.stringify({ deliveryId }), deliveryMaximumAttempts - 1, startAfter ?? null]);
  if (result.rows.length === 1) {
    if (startAfter === undefined) await armMailWorker(db);
    return jobId;
  }
  const existing = await db.executeSql(`SELECT data,policy,retry_limit,retry_delay,retry_backoff,retry_delay_max,
    expire_seconds,deletion_seconds,start_after FROM application_jobs.job WHERE name=$1 AND id=$2`, [deliveryQueueName, jobId]);
  const row = existing.rows[0];
  if (!row || !row.data || Object.keys(row.data).length !== 1 || row.data.deliveryId !== deliveryId
    || row.policy !== 'standard' || row.retry_limit !== deliveryMaximumAttempts - 1 || row.retry_delay !== 30 || row.retry_backoff !== true
    || row.retry_delay_max !== 900 || row.expire_seconds !== 120 || row.deletion_seconds !== 604800
    || (startAfter && new Date(row.start_after).getTime() !== startAfter.getTime())) throw new Error('Durable mail job correlation conflicts.');
  return jobId;
}

export async function armMailWorker(db: Db, environment = process.env) {
  const target = readMailWakeTarget(environment);
  if (!target) return;
  // The worker acknowledges in memory and waits for this transaction to
  // settle before scanning. The shared lock survives until commit/rollback.
  // A transaction-local marker coalesces a Case reply's recipient copies.
  const result = await db.executeSql("SELECT current_setting('jambo_finance.mail_worker_armed', true) AS armed");
  if (result.rows[0]?.armed === 'true') return;
  await db.executeSql('SELECT pg_advisory_xact_lock_shared($1::bigint)', [mailWakeLock]);
  await requestMailWake(target);
  await db.executeSql("SELECT set_config('jambo_finance.mail_worker_armed', 'true', true)");
}

/** db MUST be the caller's fromDrizzle(tx, sql) adapter, never a default
 * connection: delivery metadata and the ID-only job share the domain transaction. */
export async function enqueueProofCode(db: Db, input: ProofCodeInput, dependencies: QueueDependencies): Promise<string> {
  const id = requireUuid(input.deliveryId);
  const sourceId = requireUuid(input.challengeId);
  const ticketId = requireUuid(input.ticketId);
  const guestId = requireUuid(input.guestId);
  const recipientEmail = canonicalEmail(input.recipientEmail);
  const locale = requireLocale(input.locale);
  const origin = canonicalOrigin(input.origin);
  if (!Number.isSafeInteger(input.generation) || input.generation < 1
    || !(input.expiresAt instanceof Date) || !Number.isFinite(input.expiresAt.getTime())) throw new Error('Invalid proof delivery generation or expiry.');
  const encrypted = encryptProofCode(input.code, { id, sourceId, ticketId, requesterGuestId: guestId,
    challengeGeneration: input.generation, recipientEmail, expiresAt: input.expiresAt }, dependencies.deliveryKey);
  const result = await db.executeSql(`INSERT INTO mail_delivery
    (id,kind,source_id,ticket_id,requester_guest_id,recipient_email,locale,origin,challenge_generation,encrypted_payload,expires_at)
    VALUES ($1,'proof-code',$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT (kind,source_id) DO NOTHING RETURNING id`,
  [id, sourceId, ticketId, guestId, recipientEmail, locale, origin, input.generation, encrypted, input.expiresAt]);
  if (result.rows.length !== 1) {
    const previous = await db.executeSql(`SELECT id,ticket_id,requester_guest_id,recipient_email,locale,origin,
      challenge_generation,encrypted_payload,expires_at FROM mail_delivery WHERE kind='proof-code' AND source_id=$1`, [sourceId]);
    const row = previous.rows[0];
    if (!row || row.id !== id || row.ticket_id !== ticketId || row.requester_guest_id !== guestId
      || row.recipient_email !== recipientEmail || row.locale !== locale || row.origin !== origin
      || row.challenge_generation !== input.generation || new Date(row.expires_at).getTime() !== input.expiresAt.getTime()) throw new Error('Proof delivery correlation conflicts.');
    if (row.encrypted_payload && decryptProofCode(row.encrypted_payload, { id, sourceId, ticketId,
      requesterGuestId: guestId, challengeGeneration: input.generation, recipientEmail, expiresAt: input.expiresAt }, dependencies.deliveryKey) !== input.code) throw new Error('Proof delivery payload conflicts.');
    return id;
  }
  await schedule(db, id, id, undefined, true);
  // A separate, ID-only delayed job scrubs expired ciphertext after recovery even
  // when the send job failed. It does not establish a second delivery intent.
  await schedule(db, derivedJobId('expire', id), id, input.expiresAt);
  return id;
}

export async function enqueueSupportNotice(db: Db, input: SupportNoticeInput): Promise<string> {
  const id = requireUuid(input.deliveryId);
  const sourceId = requireUuid(input.eventId);
  const ticketId = requireUuid(input.ticketId);
  if (!['received', 'staff-reply', 'resolved'].includes(input.kind)) throw new Error('Unsupported support notice.');
  const { userId, guestId } = input.recipient;
  if ((userId === null) === (guestId === null) || (userId !== null && (!userId.trim() || userId.length > 512))) throw new Error('One ticket requester is required.');
  if (guestId !== null) requireUuid(guestId);
  const recipientEmail = canonicalEmail(input.recipientEmail);
  const locale = requireLocale(input.locale);
  const origin = canonicalOrigin(input.origin);
  const result = await db.executeSql(`INSERT INTO mail_delivery
    (id,kind,source_id,ticket_id,requester_user_id,requester_guest_id,recipient_email,locale,origin)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (kind,source_id) DO NOTHING RETURNING id`,
  [id, input.kind, sourceId, ticketId, userId, guestId, recipientEmail, locale, origin]);
  if (result.rows.length !== 1) {
    const previous = await db.executeSql(`SELECT id,ticket_id,requester_user_id,requester_guest_id,recipient_email,locale,origin
      FROM mail_delivery WHERE kind=$1 AND source_id=$2`, [input.kind, sourceId]);
    const row = previous.rows[0];
    if (!row || row.id !== id || row.ticket_id !== ticketId || row.requester_user_id !== userId
      || row.requester_guest_id !== guestId || row.recipient_email !== recipientEmail || row.locale !== locale || row.origin !== origin) throw new Error('Support notice correlation conflicts.');
    return id;
  }
  await schedule(db, id, id);
  return id;
}

/** Case correlation is message plus recipient, never a reusable access secret.
 * A regrant must not create a second copy of an old message. */
export function caseReplySourceId(messageId: string, recipientUserId: string): string {
  return derivedJobId('case-reply-source', JSON.stringify([messageId, recipientUserId]));
}
function strictCaseUuid(value: string): string {
  const match = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.exec(value);
  if (match?.[0] !== value) throw new Error('Invalid case mail correlation.');
  return value.toLowerCase();
}
/** Source is the case, so the first eligible message keeps its correlation even
 * when another client submits concurrently or the same request is retried. */
export async function enqueueCaseSupportQueueNotice(db: Db, input: CaseSupportQueueNoticeInput): Promise<void> {
  const taxFilingCaseId = strictCaseUuid(input.taxFilingCaseId), messageId = strictCaseUuid(input.messageId);
  const locale = requireLocale(input.locale), origin = canonicalOrigin(input.origin);
  const deliveryId = derivedJobId('case-support-queue', taxFilingCaseId);
  const result = await db.executeSql(`INSERT INTO mail_delivery
    (id,kind,source_id,tax_filing_case_id,case_message_id,recipient_email,locale,origin)
    VALUES ($1,'case-support-queue',$2,$2,$3,$4,$5,$6)
    ON CONFLICT (kind,source_id) DO NOTHING RETURNING id`,
  [deliveryId, taxFilingCaseId, messageId, supportQueueAddress, locale, origin]);
  if (result.rows.length === 1) await schedule(db, deliveryId, deliveryId);
}

export async function enqueueCaseReply(db: Db, input: CaseReplyInput, dependencies: QueueDependencies): Promise<string> {
  const id = strictCaseUuid(input.deliveryId), taxFilingCaseId = strictCaseUuid(input.taxFilingCaseId), caseMessageId = strictCaseUuid(input.messageId);
  const requesterUserId = input.recipientUserId;
  if (typeof requesterUserId !== 'string' || !requesterUserId || requesterUserId.trim() !== requesterUserId
    || Buffer.byteLength(requesterUserId, 'utf8') > 512 || /[\u0000-\u001f\u007f-\u009f]/u.test(requesterUserId)
    || !Number.isSafeInteger(input.membershipRevision) || input.membershipRevision < 1 || input.membershipRevision > 2_147_483_647) throw new Error('An exact case recipient generation is required.');
  const recipientEmail = canonicalEmail(input.recipientEmail), locale = requireLocale(input.locale), origin = canonicalOrigin(input.origin);
  const now = dependencies.now?.() ?? new Date();
  if (!(input.expiresAt instanceof Date) || !Number.isFinite(input.expiresAt.getTime())
    || input.expiresAt <= now || input.expiresAt.getTime() > now.getTime() + 604_800_000) throw new Error('Case payload expiry must be within seven days.');
  const sourceId = caseReplySourceId(caseMessageId, requesterUserId), casePayloadHash = hashCaseReply(input.rendered);
  const context = { id, sourceId, taxFilingCaseId, caseMessageId, requesterUserId, membershipRevision: input.membershipRevision,
    casePayloadHash, recipientEmail, locale, origin, expiresAt: input.expiresAt };
  const encrypted = encryptCaseReply(input.rendered, context, dependencies.deliveryKey);
  const result = await db.executeSql(`INSERT INTO mail_delivery
    (id,kind,source_id,ticket_id,requester_user_id,recipient_email,locale,origin,
      tax_filing_case_id,case_message_id,membership_revision,case_payload_hash,encrypted_payload,expires_at)
    VALUES ($1,'case-reply',$2,NULL,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
    ON CONFLICT (kind,source_id) DO NOTHING RETURNING id`,
  [id, sourceId, requesterUserId, recipientEmail, locale, origin, taxFilingCaseId, caseMessageId,
    input.membershipRevision, casePayloadHash, encrypted, input.expiresAt]);
  if (result.rows.length !== 1) {
    const previous = await db.executeSql(`SELECT id,tax_filing_case_id,case_message_id,requester_user_id,
      recipient_email,locale,origin,membership_revision,case_payload_hash,expires_at
      FROM mail_delivery WHERE kind='case-reply' AND source_id=$1`, [sourceId]);
    const row = previous.rows[0];
    if (!row || row.tax_filing_case_id !== taxFilingCaseId || row.case_message_id !== caseMessageId
      || row.requester_user_id !== requesterUserId || row.recipient_email !== recipientEmail || row.locale !== locale
      || row.origin !== origin || row.membership_revision !== input.membershipRevision
      || row.case_payload_hash !== casePayloadHash || new Date(row.expires_at).getTime() !== input.expiresAt.getTime()) throw new Error('Case delivery correlation conflicts.');
    return row.id;
  }
  await schedule(db, id, id);
  await schedule(db, derivedJobId('case-expire', id), id, input.expiresAt);
  return id;
}

export function createDeliveryQueue(dependencies: QueueDependencies) {
  return {
    enqueueProofCode: (db: Db, input: ProofCodeInput) => enqueueProofCode(db, input, dependencies),
    enqueueSupportNotice: (db: Db, input: SupportNoticeInput) => enqueueSupportNotice(db, input),
    enqueueCaseReply: (db: Db, input: CaseReplyInput) => enqueueCaseReply(db, input, dependencies),
  };
}

/** A replay is an explicit reviewed operation on failed metadata. Normal domain
 * retries never call it. The review ID records acknowledgement of duplicate risk. */
export async function replayDelivery(db: Db, input: {
  deliveryId: string; expectedRevision: number; reviewId: string; acknowledgeDuplicateRisk: true;
}) {
  requireUuid(input.deliveryId); requireUuid(input.reviewId);
  if (input.acknowledgeDuplicateRisk !== true || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) throw new Error('Reviewed replay acknowledgement required.');
  const result = await db.executeSql(`UPDATE mail_delivery SET state='pending', attempts=0,
    failed_at=NULL,last_failure_code=NULL,attempt_token=NULL,lease_expires_at=NULL,
    replay_count=replay_count+1,replay_review_id=$3,
    revision=revision+1,updated_at=clock_timestamp()
    WHERE id=$1 AND revision=$2 AND kind!='proof-code'
      AND (kind!='case-reply' OR (payload_purged_at IS NULL AND expires_at>clock_timestamp()))
      AND (state='failed' OR (state='sending' AND lease_expires_at<=clock_timestamp()))
      AND EXISTS(SELECT 1 FROM application_jobs.job j WHERE j.name='application-mail'
        AND j.data->>'deliveryId'=mail_delivery.id::text
        AND (j.state='failed' OR (j.state='completed' AND j.output->>'reason'=$5
          AND mail_delivery.state='failed' AND mail_delivery.last_failure_code='transport-failed'))
        AND (mail_delivery.kind!='case-reply' OR j.id<>$4::uuid))
      AND NOT EXISTS(SELECT 1 FROM application_jobs.job j WHERE j.name='application-mail'
        AND j.data->>'deliveryId'=mail_delivery.id::text AND j.state IN ('created','retry','active')
        AND (mail_delivery.kind!='case-reply' OR j.id<>$4::uuid))
    RETURNING replay_count`, [input.deliveryId, input.expectedRevision, input.reviewId,
    derivedJobId('case-expire', input.deliveryId.toLowerCase()), deliveryReviewReason]);
  if (result.rows.length !== 1) throw new Error('Delivery is not eligible for reviewed replay.');
  // The original settled job remains as review evidence.
  return schedule(db, derivedJobId(`replay:${input.reviewId}`, input.deliveryId), input.deliveryId);
}
