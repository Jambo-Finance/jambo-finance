import { createHash } from 'node:crypto';
import type { Db } from 'pg-boss';
export { fromDrizzle } from 'pg-boss';
import { canonicalEmail, canonicalOrigin, requireLocale, requireUuid } from './config.js';
import { decryptProofCode, encryptProofCode, encryptCaseReply, hashCaseReply } from './crypto.js';
import { deliveryMaximumAttempts, deliveryQueueName, deliveryReviewReason, generalSupportQueueAddress, supportQueueAddress, staffNoticeMaximumAttempts,
  staffNoticeQueueName, type ProofCodeInput, type SupportNoticeInput, type SupportQueueNoticeInput, type CaseReplyInput, type CaseSupportQueueNoticeInput,
  type MailLocale, type StaffNoticeDeliveryInput, type StaffPushTestInput, type StaffNoticeScope, type CaseStaffNoticeDeliveryInput,
  type ReviewReadyNoticeInput, type ReplacementNeededNoticeInput, type DocumentRequestNoticeInput, type FilingUpdateNoticeInput } from './contracts.js';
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
  const { rows: [barrier] } = await db.executeSql(`SELECT CASE
    WHEN current_setting('jambo_finance.mail_worker_armed', true) = 'true' THEN false
    ELSE (SELECT true FROM pg_advisory_xact_lock_shared($1::bigint))
  END AS needed`, [mailWakeLock]);
  if (barrier?.needed === false) return;
  if (barrier?.needed !== true) throw new Error('Mail worker commit barrier unavailable.');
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

export async function enqueueSupportQueueNotice(db: Db, input: SupportQueueNoticeInput): Promise<string> {
  const id = requireUuid(input.deliveryId), sourceId = requireUuid(input.eventId), ticketId = strictCaseUuid(input.ticketId);
  const locale = requireLocale(input.locale), origin = canonicalOrigin(input.origin);
  const result = await db.executeSql(`INSERT INTO mail_delivery (id,kind,source_id,ticket_id,recipient_email,locale,origin)
    VALUES ($1,'support-queue',$2,$3,$4,$5,$6) ON CONFLICT (kind,source_id) DO NOTHING RETURNING id`,
  [id, sourceId, ticketId, generalSupportQueueAddress, locale, origin]);
  if (result.rows.length === 1) return schedule(db, id, id);
  const [previous] = (await db.executeSql(`SELECT id,ticket_id,recipient_email,locale,origin
    FROM mail_delivery WHERE kind='support-queue' AND source_id=$1`, [sourceId])).rows;
  if (!previous || previous.id !== id || previous.ticket_id !== ticketId || previous.recipient_email !== generalSupportQueueAddress
    || previous.locale !== locale || previous.origin !== origin) throw new Error('Support queue notice correlation conflicts.');
  return id;
}

type StaffNoticeDestination = { channel: 'email' | 'push'; email: string | null; subscriptionId: string | null; locale: MailLocale };

async function enqueueStaffNoticeDeliveries(db: Db, noticeId: string | null, testRequestId: string | null,
  destinations: readonly StaffNoticeDestination[], noticeScope: StaffNoticeScope = 'general-support') {
  const requested = new Map<string, StaffNoticeDestination>();
  for (const destination of destinations) {
    const namespace = noticeScope === 'tax-filing-case' ? 'case-staff-notice-delivery' : 'staff-notice-delivery';
    const id = derivedJobId(namespace, JSON.stringify([noticeId, testRequestId, destination.channel, destination.subscriptionId]));
    const previous = requested.get(id);
    if (previous && previous.locale !== destination.locale) throw new Error('Staff notice delivery correlation conflicts.');
    requested.set(id, destination);
  }
  if (requested.size === 0) return [];
  const rows = Array.from(requested, ([id, destination]) => ({ id, channel: destination.channel,
    subscription_id: destination.subscriptionId, recipient_email: destination.email, locale: destination.locale }));

  // The pinned direct-insert contract lets the same statement carry only
  // newly inserted delivery IDs into the queue. Conflicts are exact replays
  // only after a fresh statement can see the retained row.
  const inserted = await db.executeSql(`WITH inserted_staff_deliveries AS (
    INSERT INTO staff_notice_delivery (id,notice_id,test_request_id,channel,subscription_id,recipient_email,locale,notice_scope)
    SELECT id,$1::uuid,$2::uuid,channel,subscription_id,recipient_email,locale,$6
    FROM jsonb_to_recordset($3::jsonb) AS destination(id uuid,channel text,subscription_id uuid,recipient_email text,locale text)
    ORDER BY id ON CONFLICT (id) DO NOTHING RETURNING id
  )
  INSERT INTO application_jobs.job
    (id,name,data,policy,retry_limit,retry_delay,retry_backoff,retry_delay_max,expire_seconds,deletion_seconds,keep_until,start_after)
    SELECT id,$4,jsonb_build_object('deliveryId',id),'standard',$5,30,true,120,120,604800,
      clock_timestamp()+interval '1 day',clock_timestamp()
    FROM inserted_staff_deliveries RETURNING id`,
  [noticeId, testRequestId, JSON.stringify(rows), staffNoticeQueueName, staffNoticeMaximumAttempts - 1, noticeScope]);
  const insertedIds = new Set(inserted.rows.map(row => row.id));
  const conflicts = Array.from(requested.keys()).filter(id => !insertedIds.has(id));
  if (conflicts.length) {
    const saved = await db.executeSql(`SELECT id,notice_id,test_request_id,channel,subscription_id,recipient_email,locale,notice_scope
      FROM staff_notice_delivery WHERE id=ANY($1::uuid[])`, [conflicts]);
    if (saved.rows.length !== conflicts.length || saved.rows.some(row => {
      const destination = requested.get(row.id);
      return !destination || row.notice_id !== noticeId || row.notice_scope !== noticeScope || row.test_request_id !== testRequestId || row.channel !== destination.channel
        || row.subscription_id !== destination.subscriptionId || row.recipient_email !== destination.email || row.locale !== destination.locale;
    })) throw new Error('Staff notice delivery correlation conflicts.');
  }
  if (insertedIds.size) await armMailWorker(db);
  return Array.from(requested.keys());
}

/** A new authorized notice and its delivery jobs use the same caller transaction. */
export async function enqueueGeneralSupportStaffNotice(db: Db, input: StaffNoticeDeliveryInput): Promise<void> {
  const noticeId = requireUuid(input.noticeId).toLowerCase();
  const locale = requireLocale(input.locale);
  if (input.subscriptions.length > 10) throw new Error('Staff notice subscription limit exceeded.');
  const destinations: StaffNoticeDestination[] = input.subscriptions.map(subscription => ({
    channel: 'push', email: null, subscriptionId: requireUuid(subscription.id).toLowerCase(), locale: requireLocale(subscription.locale),
  }));
  if (input.recipientEmail !== null) destinations.unshift({
    channel: 'email', email: canonicalEmail(input.recipientEmail), subscriptionId: null, locale,
  });
  await enqueueStaffNoticeDeliveries(db, noticeId, null, destinations);
}

/** The caller's Case transaction owns the notice, recipient and atomic job intent. */
export async function enqueueCaseStaffNotice(db: Db, input: CaseStaffNoticeDeliveryInput): Promise<void> {
  const noticeId = requireUuid(input.noticeId).toLowerCase(), locale = requireLocale(input.locale);
  if (input.recipientEmail === null) return;
  await enqueueStaffNoticeDeliveries(db, noticeId, null, [{ channel: 'email',
    email: canonicalEmail(input.recipientEmail), subscriptionId: null, locale }], 'tax-filing-case');
}

export class StaffPushTestRateLimitError extends Error {
  constructor() { super('A test notification was recently queued for this device.'); }
}

/** The caller serializes test actions for this authorized subscription. */
export async function enqueueStaffPushTest(db: Db, input: StaffPushTestInput): Promise<string> {
  const requestId = requireUuid(input.requestId).toLowerCase();
  const subscriptionId = requireUuid(input.subscriptionId).toLowerCase(), locale = requireLocale(input.locale);
  const recent = await db.executeSql(`SELECT 1 FROM staff_notice_delivery rec
    WHERE rec.subscription_id=$1 AND rec.test_request_id IS NOT NULL
      AND rec.created_at > clock_timestamp()-interval '1 minute'
      AND NOT EXISTS (SELECT 1 FROM staff_notice_delivery previous WHERE previous.subscription_id=$1 AND previous.test_request_id=$2)
    LIMIT 1`, [subscriptionId, requestId]);
  if (recent.rows.length) throw new StaffPushTestRateLimitError();
  const [id] = await enqueueStaffNoticeDeliveries(db, null, requestId, [{ channel: 'push', email: null, subscriptionId, locale }]);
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

function requireCaseRecipient(userId: string, membershipRevision: number): void {
  if (typeof userId !== 'string' || !userId || userId.trim() !== userId
    || Buffer.byteLength(userId, 'utf8') > 512 || /[\u0000-\u001f\u007f-\u009f]/u.test(userId)
    || !Number.isSafeInteger(membershipRevision) || membershipRevision < 1
    || membershipRevision > 2_147_483_647) throw new Error('An exact case recipient generation is required.');
}

export function reviewReadySourceId(eventId: string, recipientUserId: string): string {
  return derivedJobId('review-ready-source', JSON.stringify([strictCaseUuid(eventId), recipientUserId]));
}

/** Record an admitted approval and its ID-only job in the owning transaction. */
type CaseNoticeDeliveryMode = 'queue' | 'capture-only';

function requireCaseNoticeDeliveryMode(delivery: CaseNoticeDeliveryMode): void {
  if (delivery !== 'queue' && delivery !== 'capture-only') throw new Error('Invalid case notice delivery mode.');
}

export async function enqueueReviewReadyNotice(db: Db, input: ReviewReadyNoticeInput,
  delivery: CaseNoticeDeliveryMode = 'queue'): Promise<string> {
  requireCaseNoticeDeliveryMode(delivery);
  const { event, recipientUserId, membershipRevision } = input;
  const { action, phase, actorKind, reviewRevision } = event;
  if (action !== 'approve' || phase !== 'approved' || actorKind !== 'staff' || !Number.isSafeInteger(reviewRevision)
    || reviewRevision < 1 || reviewRevision > 2_147_483_647) throw new Error('A saved return approval is required.');
  const eventId = strictCaseUuid(event.eventId);
  const taxFilingCaseId = strictCaseUuid(event.taxFilingCaseId);
  const returnVersionId = strictCaseUuid(event.returnVersionId);
  const clientGrantId = strictCaseUuid(input.clientGrantId);
  requireCaseRecipient(recipientUserId, membershipRevision);
  const recipientEmail = canonicalEmail(input.recipientEmail);
  const locale = requireLocale(input.locale);
  const origin = canonicalOrigin(input.origin);
  const sourceId = reviewReadySourceId(eventId, recipientUserId);
  const id = derivedJobId('review-ready-delivery', sourceId);
  const result = await db.executeSql(`INSERT INTO mail_delivery
    (id,kind,source_id,tax_filing_case_id,case_return_review_event_id,case_return_version_id,case_return_review_revision,
      case_return_client_grant_id,requester_user_id,membership_revision,recipient_email,locale,origin)
    VALUES ($1,'review-ready',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
    ON CONFLICT (kind,source_id) DO NOTHING RETURNING id`,
  [id, sourceId, taxFilingCaseId, eventId, returnVersionId, reviewRevision, clientGrantId, recipientUserId,
    membershipRevision, recipientEmail, locale, origin]);
  if (result.rows.length !== 1) {
    const previous = await db.executeSql(`SELECT id,tax_filing_case_id,case_return_review_event_id,case_return_version_id,
      case_return_review_revision,case_return_client_grant_id,requester_user_id,membership_revision,recipient_email,locale,origin
      FROM mail_delivery WHERE kind='review-ready' AND source_id=$1`, [sourceId]);
    const row = previous.rows[0];
    if (!row || row.id !== id || row.tax_filing_case_id !== taxFilingCaseId || row.case_return_review_event_id !== eventId
      || row.case_return_version_id !== returnVersionId || row.case_return_review_revision !== reviewRevision
      || row.case_return_client_grant_id !== clientGrantId
      || row.requester_user_id !== recipientUserId || row.membership_revision !== membershipRevision
      || row.recipient_email !== recipientEmail || row.locale !== locale || row.origin !== origin) {
      throw new Error('Return review notice correlation conflicts.');
    }
    return id;
  }
  if (delivery === 'queue') await schedule(db, id, id);
  return id;
}

export function replacementNeededSourceId(replacementRequestId: string, recipientUserId: string): string {
  return derivedJobId('replacement-needed-source', JSON.stringify([strictCaseUuid(replacementRequestId), recipientUserId]));
}

/** The capture lane retains the same intent without making it available to any Mail worker. */
export async function enqueueReplacementNeededNotice(db: Db, input: ReplacementNeededNoticeInput,
  delivery: CaseNoticeDeliveryMode = 'queue'): Promise<string> {
  requireCaseNoticeDeliveryMode(delivery);
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !['replacementRequestId', 'taxFilingCaseId', 'recipientUserId',
      'membershipRevision', 'recipientEmail', 'locale', 'origin'].includes(key))) {
    throw new Error('Only admitted replacement notice fields are allowed.');
  }
  const replacementRequestId = strictCaseUuid(input.replacementRequestId);
  const taxFilingCaseId = strictCaseUuid(input.taxFilingCaseId);
  const { recipientUserId, membershipRevision } = input;
  requireCaseRecipient(recipientUserId, membershipRevision);
  const recipientEmail = canonicalEmail(input.recipientEmail);
  const locale = requireLocale(input.locale), origin = canonicalOrigin(input.origin);
  const sourceId = replacementNeededSourceId(replacementRequestId, recipientUserId);
  const id = derivedJobId('replacement-needed-delivery', sourceId);
  const result = await db.executeSql(`INSERT INTO mail_delivery
    (id,kind,source_id,tax_filing_case_id,case_replacement_request_id,requester_user_id,membership_revision,
      recipient_email,locale,origin)
    VALUES ($1,'replacement-needed',$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (kind,source_id) DO NOTHING RETURNING id`,
  [id, sourceId, taxFilingCaseId, replacementRequestId, recipientUserId, membershipRevision, recipientEmail, locale, origin]);
  if (result.rows.length === 0) {
    const existing = await db.executeSql(`SELECT id,tax_filing_case_id,case_replacement_request_id,
      requester_user_id,membership_revision,recipient_email,locale,origin
      FROM mail_delivery WHERE kind='replacement-needed' AND source_id=$1`, [sourceId]);
    const row = existing.rows[0];
    if (existing.rows.length !== 1 || row.id !== id || row.tax_filing_case_id !== taxFilingCaseId
      || row.case_replacement_request_id !== replacementRequestId || row.requester_user_id !== recipientUserId
      || row.membership_revision !== membershipRevision || row.recipient_email !== recipientEmail
      || row.locale !== locale || row.origin !== origin) throw new Error('Replacement notice correlation conflicts.');
    return id;
  }
  if (delivery === 'queue') await schedule(db, id, id);
  return id;
}

/** One saved private request retains one recipient binding and no private request content. */
export async function enqueueDocumentRequestNotice(db: Db, input: DocumentRequestNoticeInput,
  delivery: CaseNoticeDeliveryMode = 'queue'): Promise<string> {
  requireCaseNoticeDeliveryMode(delivery);
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !['fileRequestId', 'taxFilingCaseId', 'recipientUserId',
      'membershipRevision', 'recipientEmail', 'locale', 'origin'].includes(key))) {
    throw new Error('Only admitted document request notice fields are allowed.');
  }
  const fileRequestId = strictCaseUuid(input.fileRequestId), taxFilingCaseId = strictCaseUuid(input.taxFilingCaseId);
  const { recipientUserId, membershipRevision } = input;
  requireCaseRecipient(recipientUserId, membershipRevision);
  const recipientEmail = canonicalEmail(input.recipientEmail);
  const locale = requireLocale(input.locale), origin = canonicalOrigin(input.origin);
  const id = derivedJobId('document-request-delivery', fileRequestId);
  const result = await db.executeSql(`INSERT INTO mail_delivery
    (id,kind,source_id,tax_filing_case_id,requester_user_id,membership_revision,recipient_email,locale,origin)
    VALUES ($1,'document-request',$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT (kind,source_id) DO NOTHING RETURNING id`,
  [id, fileRequestId, taxFilingCaseId, recipientUserId, membershipRevision, recipientEmail, locale, origin]);
  if (result.rows.length === 0) {
    const existing = await db.executeSql(`SELECT id,tax_filing_case_id,requester_user_id,membership_revision,
      recipient_email,locale,origin FROM mail_delivery WHERE kind='document-request' AND source_id=$1`, [fileRequestId]);
    const row = existing.rows[0];
    if (existing.rows.length !== 1 || row.id !== id || row.tax_filing_case_id !== taxFilingCaseId
      || row.requester_user_id !== recipientUserId || row.membership_revision !== membershipRevision
      || row.recipient_email !== recipientEmail || row.locale !== locale || row.origin !== origin) {
      throw new Error('Document request notice correlation conflicts.');
    }
    return id;
  }
  if (delivery === 'queue') await schedule(db, id, id);
  return id;
}

/** One saved federal acceptance has one current Client publication, never a message snapshot. */
export async function enqueueFilingUpdateNotice(db: Db, input: FilingUpdateNoticeInput,
  delivery: CaseNoticeDeliveryMode = 'queue'): Promise<string> {
  requireCaseNoticeDeliveryMode(delivery);
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !['filingEventId', 'taxFilingCaseId', 'clientGrantId', 'recipientUserId',
      'membershipRevision', 'recipientEmail', 'locale', 'origin'].includes(key))) {
    throw new Error('Only admitted filing notice fields are allowed.');
  }
  const filingEventId = strictCaseUuid(input.filingEventId), taxFilingCaseId = strictCaseUuid(input.taxFilingCaseId);
  const clientGrantId = strictCaseUuid(input.clientGrantId);
  const { recipientUserId, membershipRevision } = input;
  requireCaseRecipient(recipientUserId, membershipRevision);
  const recipientEmail = canonicalEmail(input.recipientEmail);
  const locale = requireLocale(input.locale), origin = canonicalOrigin(input.origin);
  const id = derivedJobId('filing-update-delivery', filingEventId);
  const result = await db.executeSql(`INSERT INTO mail_delivery
    (id,kind,source_id,tax_filing_case_id,case_return_client_grant_id,requester_user_id,membership_revision,
      recipient_email,locale,origin)
    VALUES ($1,'filing-update',$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (kind,source_id) DO NOTHING RETURNING id`,
  [id, filingEventId, taxFilingCaseId, clientGrantId, recipientUserId, membershipRevision, recipientEmail, locale, origin]);
  if (result.rows.length === 0) {
    const existing = await db.executeSql(`SELECT id,tax_filing_case_id,case_return_client_grant_id,
      requester_user_id,membership_revision,recipient_email,locale,origin
      FROM mail_delivery WHERE kind='filing-update' AND source_id=$1`, [filingEventId]);
    const row = existing.rows[0];
    if (existing.rows.length !== 1 || row.id !== id || row.tax_filing_case_id !== taxFilingCaseId
      || row.case_return_client_grant_id !== clientGrantId || row.requester_user_id !== recipientUserId
      || row.membership_revision !== membershipRevision || row.recipient_email !== recipientEmail
      || row.locale !== locale || row.origin !== origin) throw new Error('Filing notice correlation conflicts.');
    return id;
  }
  if (delivery === 'queue') await schedule(db, id, id);
  return id;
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
  requireCaseRecipient(requesterUserId, input.membershipRevision);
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
    WHERE id=$1 AND revision=$2 AND kind NOT IN ('proof-code','review-ready','replacement-needed','filing-update','document-request')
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
