import { createHash, randomUUID } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { withCaseMailboxBoundary } from './boundary.js';
import type { CaseMailboxConnection } from './state.js';

export type CaseMailboxTransaction = {
  execute<T extends Record<string, unknown> = Record<string, unknown>>(statement: SQL): PromiseLike<{ rows: T[] }>;
  // The host binds this to the same native connection as execute. No adapter
  // may recover a private client or open a second transaction for this port.
  query?: CaseMailboxConnection['query'];
};
export type CaseMailboxDatabase = {
  transaction<T>(work: (transaction: CaseMailboxTransaction) => Promise<T>,
    options: { isolationLevel: 'read committed' }): Promise<T>;
};
export type CaseEmailSource = Readonly<{
  mailbox: string; folder: 'INBOX'; uidValidity: number; uid: number; fencingGeneration: number;
}>;
export type CaseEmailCapture = CaseEmailSource & { receivedAt: Date; raw: Buffer };
export type CaseEmailInspection = {
  messageId: string | null; inReplyTo: string | null; plainReply: string | null;
  attachments: boolean; authenticatedDirectSender: string | null;
};
export type CaseNoticeBinding = { deliveryId: string; expiresAt: Date; providerMessageId?: string };
export type CaseNoticeLookup = Readonly<{ state: 'missing' } | { state: 'rejected' }
  | { state: 'found'; bindings: readonly CaseNoticeBinding[] }>;
export type CaseReferenceWaitPolicy = Readonly<{ maxWaitMs: number; maxAttempts: number; retryDelayMs: number }>;
export type CaseRawMailReceipt = {
  storeId: string; objectKey: string; objectVersion: string; byteCount: number; sha256: string;
};
export type CaseEmailImportPorts = {
  database: CaseMailboxDatabase;
  signal?: AbortSignal;
  scope: Readonly<{ mailbox: string; folder: 'INBOX' }>;
  authorizeSource: (transaction: CaseMailboxTransaction, source: CaseEmailSource,
    phase: 'before-preservation' | 'before-write' | 'before-commit') => Promise<boolean>;
  inspect: (raw: Buffer, source: CaseEmailSource, signal?: AbortSignal) => Promise<CaseEmailInspection>;
  findNoticeBindings: (input: { mailbox: string; parent: string }, signal?: AbortSignal) => Promise<readonly CaseNoticeBinding[]>;
  // Database-only evidence resolution under the already-held mailbox fence.
  findNoticeBindingsInTransaction?: (transaction: CaseMailboxTransaction,
    input: { mailbox: string; parent: string }, signal?: AbortSignal) => Promise<CaseNoticeLookup>;
  referenceWait?: CaseReferenceWaitPolicy;
  preserveRaw: (input: { mailbox: string; sha256: string; bytes: Buffer }) => Promise<CaseRawMailReceipt>;
};
type ReviewReason = 'uid-conflict' | 'message-id-conflict' | 'attachments' | 'unsupported-reply'
  | 'untrusted-sender' | 'unmatched-reference' | 'ambiguous-reference' | 'expired-reference' | 'stale-recipient' | 'closed-case'
  | 'reference-wait-exhausted' | 'pending-copy-exhausted';
export type CaseEmailImportReceipt = {
  id: string; outcome: 'imported' | 'duplicate' | 'review'; reviewReason: string | null; caseMessageId: string | null;
};
export type CaseEmailPendingReference = Readonly<{
  id: string; outcome: 'pending-reference'; nextAttemptAt: Date; deadlineAt: Date; attempts: number; maxAttempts: number;
}>;
export type CaseEmailImportResult = CaseEmailImportReceipt | CaseEmailPendingReference;
const terminalStates = new Set(['COMPLETED', 'CANCELLED', 'OUT_OF_SCOPE']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const maximumCaseEmailBytes = 1024 * 1024;
export const validCaseEmailUid = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= 0xffff_ffff;
const messageId = (value: string | null) => value && value.length <= 254
  && /^<[\x21-\x3b\x3d\x3f\x41-\x7e]+@[\x21-\x3b\x3d\x3f\x41-\x7e]+>$/.test(value) ? value : null;
type Notice = { case_id: string; recipient_id: string; address: string; generation: number;
  provider_message_id: string | null; expires_at: Date | string | null };
type Pending = {
  id: string; mailbox: string; folder: 'INBOX'; uid_validity: number | string; uid: number | string;
  raw_sha256: string; raw_byte_count: number; raw_store_id: string; raw_object_key: string;
  raw_object_version: string; received_at: Date | string; internet_message_id: string; in_reply_to: string;
  first_observed_at: Date | string; deadline_at: Date | string; next_attempt_at: Date | string;
  attempts: number; max_attempts: number; max_wait_ms: number; retry_delay_ms: number;
  resolved_receipt_id: string | null; resolution_kind: 'terminal' | 'uid-conflict' | null;
};
const timestamp = (value: Date | string | null) => value instanceof Date ? value.getTime()
  : typeof value === 'string' ? new Date(value).getTime() : NaN;
const positiveStoredInteger = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647;

/** No live defaults. The caller selects a bounded policy before composition. */
export function validateCaseReferenceWaitPolicy(value: CaseReferenceWaitPolicy): CaseReferenceWaitPolicy {
  if (!value || !positiveStoredInteger(value.maxWaitMs) || !positiveStoredInteger(value.maxAttempts)
    || !positiveStoredInteger(value.retryDelayMs) || value.retryDelayMs > value.maxWaitMs) {
    throw new Error('Invalid bounded Case reference wait policy.');
  }
  return Object.freeze({ maxWaitMs: value.maxWaitMs, maxAttempts: value.maxAttempts, retryDelayMs: value.retryDelayMs });
}

async function eligibleNotice(transaction: CaseMailboxTransaction, deliveryId: string) {
  const { rows: [notice] } = await transaction.execute<Notice>(sql`
    SELECT d.tax_filing_case_id AS case_id, d.requester_user_id AS recipient_id,
      d.recipient_email AS address, d.membership_revision AS generation,d.provider_message_id,d.expires_at
    FROM mail_delivery d JOIN tax_filing_case_message m
      ON m.id=d.case_message_id AND m.tax_filing_case_id=d.tax_filing_case_id
    WHERE d.id=${deliveryId}::uuid AND d.kind='case-reply' AND d.state='accepted'`);
  return notice;
}

/** The sole Case email write implementation. Canonical tables stay in Web;
 * this Node port owns the same parameterized transaction and lock policy. */
export async function importTaxFilingCaseEmail(capture: CaseEmailCapture, ports: CaseEmailImportPorts): Promise<CaseEmailImportResult> {
  const signal = ports.signal;
  signal?.throwIfAborted();
  const { mailbox, folder, uidValidity, uid, fencingGeneration } = capture;
  const receivedAt = new Date(capture.receivedAt?.getTime());
  const lockedLookup = ports.findNoticeBindingsInTransaction?.bind(ports);
  const waitPolicy = ports.referenceWait === undefined ? undefined : validateCaseReferenceWaitPolicy(ports.referenceWait);
  if (ports.findNoticeBindingsInTransaction !== undefined && typeof ports.findNoticeBindingsInTransaction !== 'function'
    || waitPolicy && !lockedLookup) throw new Error('Case reference waiting requires a locked evidence resolver.');
  if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(mailbox) || folder !== 'INBOX' || !validCaseEmailUid(uidValidity) || !validCaseEmailUid(uid)
    || !Number.isSafeInteger(fencingGeneration) || fencingGeneration < 1
    || ports.scope?.mailbox !== mailbox || ports.scope.folder !== folder || typeof ports.authorizeSource !== 'function'
    || !Number.isFinite(receivedAt.getTime()) || !Buffer.isBuffer(capture.raw) || !capture.raw.length
    || capture.raw.length > maximumCaseEmailBytes) throw new Error('Invalid bounded mail capture.');
  const source = Object.freeze({ mailbox, folder, uidValidity, uid, fencingGeneration });
  const raw = Buffer.from(capture.raw), rawSha256 = createHash('sha256').update(raw).digest('hex');
  const authorizeSource = ports.authorizeSource.bind(ports);
  async function requireSourceFor(transaction: CaseMailboxTransaction, admittedSource: CaseEmailSource,
    phase: Parameters<typeof authorizeSource>[2]) {
    signal?.throwIfAborted();
    const permitted = await authorizeSource(transaction, admittedSource, phase);
    signal?.throwIfAborted();
    if (permitted !== true) throw new Error('Case mailbox source is not currently authorized.');
  }
  const requireSource = (transaction: CaseMailboxTransaction, phase: Parameters<typeof authorizeSource>[2]) =>
    requireSourceFor(transaction, source, phase);
  async function begin(transaction: CaseMailboxTransaction) {
    signal?.throwIfAborted();
    if (lockedLookup && typeof transaction.query !== 'function') {
      throw new Error('Case reference evidence requires the native transaction connection.');
    }
    await transaction.execute(sql`SELECT set_config('lock_timeout','5s',true),set_config('statement_timeout','10s',true)`);
    signal?.throwIfAborted();
    await transaction.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'case-email:' + mailbox},0))`);
    signal?.throwIfAborted();
  }
  await ports.database.transaction(async transaction => {
    await begin(transaction); await requireSource(transaction, 'before-preservation');
  }, { isolationLevel: 'read committed' });
  // No Case/source transaction remains open across custody or inspection I/O.
  signal?.throwIfAborted();
  const custody = await ports.preserveRaw({ mailbox, sha256: rawSha256, bytes: Buffer.from(raw) });
  signal?.throwIfAborted();
  if (!custody || typeof custody.storeId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(custody.storeId)
    || typeof custody.objectKey !== 'string' || !/^[A-Za-z0-9/_-]{1,240}$/.test(custody.objectKey)
    || typeof custody.objectVersion !== 'string' || !/^[\x21-\x7e]{1,1024}$/.test(custody.objectVersion)
    || custody.objectVersion === 'null' || custody.byteCount !== raw.length || custody.sha256 !== rawSha256) {
    throw new Error('Invalid private raw mail receipt.');
  }
  const inspected = await withCaseMailboxBoundary(signal,
    activeSignal => ports.inspect(Buffer.from(raw), source, activeSignal));
  const internetMessageId = messageId(inspected.messageId), inReplyTo = messageId(inspected.inReplyTo);
  const sender = inspected.authenticatedDirectSender?.toLowerCase();
  const body = inspected.plainReply?.replace(/\r\n?/g, '\n').trim();
  let reason: ReviewReason | undefined, binding: CaseNoticeBinding | undefined;
  function selectBinding(matches: readonly CaseNoticeBinding[]) {
    if (!Array.isArray(matches) || matches.length > 2) {
      if (lockedLookup) { reason = 'unmatched-reference'; return; }
      throw new Error('Invalid bounded Case reference evidence.');
    }
    if (matches.length > 1) { reason = 'ambiguous-reference'; return; }
    const found = matches[0];
    if (!found || !uuid.test(found.deliveryId) || !(found.expiresAt instanceof Date)
      || !Number.isFinite(found.expiresAt.getTime()) || found.providerMessageId !== undefined
        && (typeof found.providerMessageId !== 'string' || !/^zeptomail:[A-Za-z0-9._:-]{1,502}$/.test(found.providerMessageId))) {
      reason = 'unmatched-reference'; return;
    }
    if (found.providerMessageId !== undefined && !lockedLookup) {
      throw new Error('Case provider references require a native transaction resolver.');
    }
    binding = { deliveryId: found.deliveryId, expiresAt: new Date(found.expiresAt),
      ...(found.providerMessageId === undefined ? {} : { providerMessageId: found.providerMessageId }) };
  }
  if (inspected.attachments) reason = 'attachments';
  else if (!internetMessageId || !body || body.includes('\u0000') || !body.isWellFormed()
    || Buffer.byteLength(body, 'utf8') > 32768) reason = 'unsupported-reply';
  else if (!sender) reason = 'untrusted-sender';
  else if (!lockedLookup) {
    const matches = inReplyTo ? await withCaseMailboxBoundary(signal,
      activeSignal => ports.findNoticeBindings({ mailbox, parent: inReplyTo }, activeSignal)) : [];
    selectBinding(matches);
  }
  signal?.throwIfAborted();
  return ports.database.transaction(async transaction => {
    await begin(transaction); await requireSource(transaction, 'before-write');
    let pending: Pending | undefined;
    async function finish<T extends CaseEmailImportResult>(receipt: T | Promise<T>): Promise<T> {
      const completed = await receipt;
      await requireSource(transaction, 'before-commit');
      signal?.throwIfAborted();
      return completed;
    }
    async function appendReceipt(outcome: CaseEmailImportReceipt['outcome'], reviewReason: ReviewReason | null = null,
      deliveryId: string | null = null, caseMessageId: string | null = null) {
      const { rows: [row] } = await transaction.execute<CaseEmailImportReceipt>(sql`
        INSERT INTO tax_filing_case_email_import(mailbox,folder,uid_validity,uid,received_at,raw_sha256,raw_byte_count,
          raw_store_id,raw_object_key,raw_object_version,internet_message_id,in_reply_to,outcome,review_reason,outbound_delivery_id,case_message_id)
        VALUES(${mailbox},${folder},${uidValidity},${uid},${receivedAt},${rawSha256},${raw.length},
          ${custody.storeId},${custody.objectKey},${custody.objectVersion},${internetMessageId},${inReplyTo},
          ${outcome},${reviewReason},${deliveryId}::uuid,${caseMessageId}::uuid)
        RETURNING id,outcome,review_reason AS "reviewReason",case_message_id AS "caseMessageId"`);
      if (!row) throw new Error('Case mail disposition was not retained.');
      if (pending && pending.resolved_receipt_id === null) {
        const resolved = await transaction.execute(sql`UPDATE tax_filing_case_email_pending_reference
          SET resolved_receipt_id=${row.id}::uuid,resolved_at=clock_timestamp(),
            resolution_kind=${pending.raw_sha256 === rawSha256 ? 'terminal' : 'uid-conflict'}
          WHERE id=${pending.id}::uuid AND resolved_receipt_id IS NULL RETURNING id`);
        if (resolved.rows.length !== 1) throw new Error('Case reference wait resolution was not retained.');
      }
      return row;
    }
    if (lockedLookup) {
      // A vanished IMAP UID cannot let a later receipt jump past an unresolved
      // source. Only expire its saved evidence into restricted review; never
      // recover a Case association or import an older body through this gate.
      for (let resolved = 0; ; resolved++) {
        const { rows: [earlier] } = await transaction.execute<Pending>(sql`SELECT *
          FROM tax_filing_case_email_pending_reference WHERE mailbox=${mailbox} AND folder=${folder}
            AND uid_validity=${uidValidity} AND uid<${uid} AND resolved_receipt_id IS NULL
          ORDER BY uid LIMIT 1 FOR UPDATE`);
        if (!earlier) break;
        const earlierUid = Number(earlier.uid);
        if (earlier.mailbox !== mailbox || earlier.folder !== folder || Number(earlier.uid_validity) !== uidValidity
          || !validCaseEmailUid(earlierUid) || earlierUid >= uid) throw new Error('Invalid earlier Case mail source.');
        const { rows: [clock] } = await transaction.execute<{ exhausted: boolean }>(sql`SELECT
          clock_timestamp()>=deadline_at OR attempts>=max_attempts AS exhausted
          FROM tax_filing_case_email_pending_reference WHERE id=${earlier.id}::uuid`);
        if (clock?.exhausted === false) {
          const waiting = pendingReceipt(earlier);
          return finish(Object.freeze({ ...waiting, nextAttemptAt: new Date(waiting.deadlineAt) }));
        }
        if (clock?.exhausted !== true) throw new Error('Case reference wait clock is unavailable.');
        // Each pass resolves at most one source. A bounded batch may return a
        // due waiting result so the next invocation continues finite cleanup.
        if (resolved === 25) return finish(pendingReceipt(earlier));
        const savedSource = Object.freeze({ ...source, uid: earlierUid });
        await requireSourceFor(transaction, savedSource, 'before-write');
        const { rows: [review] } = await transaction.execute<CaseEmailImportReceipt>(sql`
          INSERT INTO tax_filing_case_email_import(mailbox,folder,uid_validity,uid,received_at,raw_sha256,raw_byte_count,
            raw_store_id,raw_object_key,raw_object_version,internet_message_id,in_reply_to,outcome,review_reason,
            outbound_delivery_id,case_message_id)
          SELECT mailbox,folder,uid_validity,uid,received_at,raw_sha256,raw_byte_count,raw_store_id,raw_object_key,
            raw_object_version,internet_message_id,in_reply_to,'review','reference-wait-exhausted',NULL,NULL
          FROM tax_filing_case_email_pending_reference WHERE id=${earlier.id}::uuid AND resolved_receipt_id IS NULL
            AND (clock_timestamp()>=deadline_at OR attempts>=max_attempts)
          RETURNING id,outcome,review_reason AS "reviewReason",case_message_id AS "caseMessageId"`);
        if (!review) throw new Error('Earlier Case reference wait review was not retained.');
        const resolution = await transaction.execute(sql`UPDATE tax_filing_case_email_pending_reference
          SET resolved_receipt_id=${review.id}::uuid,resolved_at=clock_timestamp(),resolution_kind='terminal'
          WHERE id=${earlier.id}::uuid AND resolved_receipt_id IS NULL RETURNING id`);
        if (resolution.rows.length !== 1) throw new Error('Earlier Case reference wait resolution was not retained.');
        await requireSourceFor(transaction, savedSource, 'before-commit');
        // The source guard retains one exact admission per transaction. Restore
        // this invocation's source before any current replay/write/completion.
        await requireSource(transaction, 'before-write');
      }
    }
    const { rows: [replay] } = await transaction.execute<CaseEmailImportReceipt>(sql`
      SELECT id,outcome,review_reason AS "reviewReason",case_message_id AS "caseMessageId" FROM tax_filing_case_email_import
      WHERE mailbox=${mailbox} AND folder=${folder} AND uid_validity=${uidValidity} AND uid=${uid} AND raw_sha256=${rawSha256} LIMIT 1`);
    if (replay) return finish(replay);
    if (lockedLookup) {
      const { rows: [waiting] } = await transaction.execute<Pending>(sql`SELECT *
        FROM tax_filing_case_email_pending_reference WHERE mailbox=${mailbox} AND folder=${folder}
          AND uid_validity=${uidValidity} AND uid=${uid} FOR UPDATE`);
      pending = waiting;
      if (pending?.resolved_receipt_id) {
        if (pending.resolution_kind === 'uid-conflict') {
          // The retained conflict receipt may describe different bytes. Give
          // this capture its own review without changing that original link.
          pending = undefined;
          return finish(appendReceipt('review', 'uid-conflict'));
        }
        throw new Error('Case reference wait has an inconsistent terminal receipt.');
      }
      if (pending && pending.raw_sha256 !== rawSha256) return finish(appendReceipt('review', 'uid-conflict'));
      if (pending && (pending.raw_byte_count !== raw.length || pending.raw_store_id !== custody.storeId
        || pending.raw_object_key !== custody.objectKey || pending.raw_object_version !== custody.objectVersion
        || timestamp(pending.received_at) !== receivedAt.getTime()
        || pending.internet_message_id !== internetMessageId || pending.in_reply_to !== inReplyTo)) {
        throw new Error('Case reference wait capture pins changed.');
      }
      const { rows: [otherPending] } = await transaction.execute<Pending>(sql`SELECT *
        FROM tax_filing_case_email_pending_reference WHERE mailbox=${mailbox} AND raw_sha256=${rawSha256}
          AND resolved_receipt_id IS NULL AND NOT (folder=${folder} AND uid_validity=${uidValidity} AND uid=${uid}) LIMIT 1`);
      if (otherPending && !reason) {
        const { rows: [clock] } = await transaction.execute<{ exhausted: boolean }>(sql`SELECT
          clock_timestamp()>=deadline_at OR attempts>=max_attempts AS exhausted
          FROM tax_filing_case_email_pending_reference WHERE id=${otherPending.id}::uuid`);
        if (clock?.exhausted === true) return finish(appendReceipt('review', 'pending-copy-exhausted'));
        if (clock?.exhausted !== false) throw new Error('Case reference wait clock is unavailable.');
        // A copied source cannot consume another UID's retry budget or receipt.
        // Its next useful deadline is the original fixed bound, never a new one.
        const waiting = pendingReceipt(otherPending);
        return finish(Object.freeze({ ...waiting, nextAttemptAt: new Date(waiting.deadlineAt) }));
      }
    }
    const { rows: conflicting } = await transaction.execute(sql`SELECT id FROM tax_filing_case_email_import
      WHERE mailbox=${mailbox} AND folder=${folder} AND uid_validity=${uidValidity} AND uid=${uid} LIMIT 1`);
    if (conflicting.length) return finish(appendReceipt('review', 'uid-conflict'));
    const { rows: duplicate } = await transaction.execute(sql`SELECT id FROM tax_filing_case_email_import
      WHERE mailbox=${mailbox} AND raw_sha256=${rawSha256}
        AND (${pending !== undefined} IS FALSE OR outcome='imported') LIMIT 1`);
    if (duplicate.length) return finish(appendReceipt('duplicate'));
    if (internetMessageId) {
      const { rows: sameId } = await transaction.execute(sql`SELECT id FROM tax_filing_case_email_import
        WHERE mailbox=${mailbox} AND internet_message_id=${internetMessageId}
          AND (${pending !== undefined} IS FALSE OR raw_sha256<>${rawSha256}) LIMIT 1`);
      if (sameId.length) return finish(appendReceipt('review', 'message-id-conflict'));
      if (lockedLookup) {
        const { rows: pendingSameId } = await transaction.execute(sql`SELECT id
          FROM tax_filing_case_email_pending_reference WHERE mailbox=${mailbox} AND internet_message_id=${internetMessageId}
            AND raw_sha256<>${rawSha256} AND resolved_receipt_id IS NULL LIMIT 1`);
        if (pendingSameId.length) return finish(appendReceipt('review', 'message-id-conflict'));
      }
    }
    function pendingReceipt(value: Pending | undefined = pending): CaseEmailPendingReference {
      if (!value || !Number.isFinite(timestamp(value.next_attempt_at)) || !Number.isFinite(timestamp(value.deadline_at))
        || !positiveStoredInteger(value.attempts) || !positiveStoredInteger(value.max_attempts)
        || value.attempts > value.max_attempts) {
        throw new Error('Invalid persisted Case reference wait.');
      }
      return Object.freeze({ id: value.id, outcome: 'pending-reference', nextAttemptAt: new Date(timestamp(value.next_attempt_at)),
        deadlineAt: new Date(timestamp(value.deadline_at)), attempts: value.attempts, maxAttempts: value.max_attempts });
    }
    if (!reason && lockedLookup) {
      if (!inReplyTo) reason = 'unmatched-reference';
      else {
        if (pending) {
          const { rows: [clock] } = await transaction.execute<{ exhausted: boolean; due: boolean }>(sql`
            SELECT clock_timestamp()>=deadline_at OR attempts>=max_attempts AS exhausted,
              clock_timestamp()>=next_attempt_at AS due FROM tax_filing_case_email_pending_reference WHERE id=${pending.id}::uuid`);
          if (clock?.exhausted) return finish(appendReceipt('review', 'reference-wait-exhausted'));
          if (clock?.due === false) return finish(pendingReceipt());
          if (clock?.due !== true) throw new Error('Case reference wait clock is unavailable.');
          const { rows: [attempted] } = await transaction.execute<Pending>(sql`UPDATE tax_filing_case_email_pending_reference
            SET attempts=attempts+1,next_attempt_at=LEAST(deadline_at,clock_timestamp()+retry_delay_ms*interval '1 millisecond')
            WHERE id=${pending.id}::uuid AND resolved_receipt_id IS NULL AND attempts<max_attempts RETURNING *`);
          if (!attempted) throw new Error('Case reference wait attempt was not retained.');
          pending = attempted;
        }
        // This resolver uses transaction.query on this same native connection;
        // no provider, custody or inspection I/O occurs while holding the fence.
        const lookup = await withCaseMailboxBoundary(signal,
          activeSignal => lockedLookup(transaction, { mailbox, parent: inReplyTo }, activeSignal));
        signal?.throwIfAborted();
        if (lookup?.state === 'found') selectBinding(lookup.bindings);
        else if (lookup?.state === 'missing') {
          if (!pending && waitPolicy) {
            const { rows: [created] } = await transaction.execute<Pending>(sql`WITH observed AS (SELECT clock_timestamp() AS now)
              INSERT INTO tax_filing_case_email_pending_reference(mailbox,folder,uid_validity,uid,received_at,
                raw_sha256,raw_byte_count,raw_store_id,raw_object_key,raw_object_version,internet_message_id,in_reply_to,
                first_observed_at,deadline_at,next_attempt_at,attempts,max_attempts,max_wait_ms,retry_delay_ms)
              SELECT ${mailbox},${folder},${uidValidity},${uid},${receivedAt},${rawSha256},${raw.length},
                ${custody.storeId},${custody.objectKey},${custody.objectVersion},${internetMessageId},${inReplyTo},
                now,now+${waitPolicy.maxWaitMs}*interval '1 millisecond',
                now+${waitPolicy.retryDelayMs}*interval '1 millisecond',1,${waitPolicy.maxAttempts},
                ${waitPolicy.maxWaitMs},${waitPolicy.retryDelayMs} FROM observed RETURNING *`);
            if (!created) throw new Error('Case reference wait was not retained.');
            pending = created;
          }
          if (pending) {
            const { rows: [clock] } = await transaction.execute<{ exhausted: boolean }>(sql`SELECT
              clock_timestamp()>=deadline_at OR attempts>=max_attempts AS exhausted
              FROM tax_filing_case_email_pending_reference WHERE id=${pending.id}::uuid`);
            if (clock?.exhausted === false) return finish(pendingReceipt());
            if (clock?.exhausted !== true) throw new Error('Case reference wait clock is unavailable.');
            reason = 'reference-wait-exhausted';
          } else reason = 'unmatched-reference';
        } else reason = 'unmatched-reference';
      }
    }
    if (reason || !binding || !sender || !body) return finish(appendReceipt('review', reason ?? 'unmatched-reference'));
    const { deliveryId, expiresAt } = binding;
    const notice = await eligibleNotice(transaction, deliveryId);
    if (!notice) return finish(appendReceipt('review', 'unmatched-reference'));
    const { rows: [account] } = await transaction.execute<{ email: string; verified: boolean }>(sql`
      SELECT email,email_verified AS verified FROM "user" WHERE id=${notice.recipient_id} FOR SHARE`);
    if (!account?.verified || account.email.toLowerCase() !== sender || notice.address !== sender) {
      return finish(appendReceipt('review', 'stale-recipient'));
    }
    const { rows: [filing] } = await transaction.execute<{ state: string }>(sql`
      SELECT workflow_state AS state FROM tax_filing_case WHERE id=${notice.case_id}::uuid FOR UPDATE`);
    if (!filing || terminalStates.has(filing.state)) return finish(appendReceipt('review', 'closed-case'));
    const current = await eligibleNotice(transaction, deliveryId);
    const { rows: [membership] } = await transaction.execute<{ revision: number; revoked_at: Date | string | null }>(sql`
      SELECT revision,revoked_at FROM tax_filing_case_client_access
      WHERE tax_filing_case_id=${notice.case_id}::uuid AND user_id=${notice.recipient_id}`);
    if (!current || current.case_id !== notice.case_id || current.recipient_id !== notice.recipient_id
      || current.address !== sender || current.generation !== notice.generation || !membership
      || membership.revoked_at || membership.revision !== notice.generation) return finish(appendReceipt('review', 'stale-recipient'));
    if (pending) {
      const { rows: [waitClock] } = await transaction.execute<{ expired: boolean }>(sql`SELECT
        clock_timestamp()>=deadline_at AS expired FROM tax_filing_case_email_pending_reference WHERE id=${pending.id}::uuid`);
      if (waitClock?.expired === true) return finish(appendReceipt('review', 'reference-wait-exhausted'));
      if (waitClock?.expired !== false) throw new Error('Case reference wait clock is unavailable.');
    }
    const { rows: [clock] } = await transaction.execute<{ expired: boolean }>(sql`
      SELECT clock_timestamp()>=${expiresAt.toISOString()}::timestamptz AS expired`);
    if (clock?.expired !== false) return finish(appendReceipt('review', 'expired-reference'));
    if (lockedLookup && (timestamp(current.expires_at) !== expiresAt.getTime()
      || current.provider_message_id !== notice.provider_message_id
      || binding.providerMessageId !== undefined && current.provider_message_id !== binding.providerMessageId)) {
      return finish(appendReceipt('review', 'unmatched-reference'));
    }
    const { rows: [counter] } = await transaction.execute<{ number: string | bigint }>(sql`
      UPDATE tax_filing_case SET last_message_number=last_message_number+1,updated_at=clock_timestamp()
      WHERE id=${notice.case_id}::uuid RETURNING last_message_number AS number`);
    if (!counter) throw new Error('Case mail sequence was not retained.');
    const { rows: [message] } = await transaction.execute<{ id: string }>(sql`
      INSERT INTO tax_filing_case_message(tax_filing_case_id,message_number,author_user_id,client_request_id,body)
      VALUES(${notice.case_id}::uuid,${counter.number},${notice.recipient_id},${randomUUID()}::uuid,${body}) RETURNING id`);
    if (!message) throw new Error('Case mail message was not retained.');
    return finish(appendReceipt('imported', null, deliveryId, message.id));
  }, { isolationLevel: 'read committed' });
}
