import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { canonicalEmail } from '@jambo-finance/mail/config';
import { deliveryMaximumAttempts, supportQueueAddress, type DeliveryRecord, type DeliverySkipReason, type DeliveryFailureCode } from '@jambo-finance/mail/contracts';
import type { DeliveryRepository } from './contracts.js';

const projection = `id,kind,source_id AS "sourceId",ticket_id AS "ticketId",requester_user_id AS "requesterUserId",
  requester_guest_id AS "requesterGuestId",tax_filing_case_id AS "taxFilingCaseId",
  case_message_id AS "caseMessageId",membership_revision AS "membershipRevision",case_payload_hash AS "casePayloadHash",recipient_email AS "recipientEmail",locale,origin,
  challenge_generation AS "challengeGeneration",encrypted_payload AS "encryptedPayload",expires_at AS "expiresAt",
  state,attempts,revision,attempt_token AS "attemptToken",lease_expires_at AS "leaseExpiresAt",replay_count AS "replayCount"`;
const reviewReadyProjection = `${projection},
  case_return_review_event_id AS "caseReturnReviewEventId",case_return_version_id AS "caseReturnVersionId",
  case_return_review_revision AS "caseReturnReviewRevision",case_return_client_grant_id AS "caseReturnClientGrantId"`;
const supportQueueProjection = `${projection},EXISTS(SELECT 1 FROM general_support_event source
  WHERE source.id=mail_delivery.source_id AND source.ticket_id=mail_delivery.ticket_id
    AND source.action='message.created') AS "supportQueueReply"`;
const replacementNeededProjection = `${projection},case_replacement_request_id AS "caseReplacementRequestId"`;
const filingUpdateProjection = `${projection},case_return_client_grant_id AS "caseReturnClientGrantId"`;

async function transaction<T>(pool: Pool, action: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const value = await action(client);
    await client.query('COMMIT');
    return value;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

export class PostgresDeliveryRepository implements DeliveryRepository {
  constructor(private readonly pool: Pool) {}

  /** Startup recovery cannot depend on a delayed job surviving a long outage.
   * Each query is bounded and erases only expired derived payloads. */
  async purgeExpiredCasePayloads(limit = 100): Promise<number> {
    return this.purgeExpiredPayloads('case-reply', limit);
  }

  async purgeExpiredProofPayloads(limit = 100): Promise<number> {
    return this.purgeExpiredPayloads('proof-code', limit);
  }

  private async purgeExpiredPayloads(kind: 'case-reply' | 'proof-code', limit: number): Promise<number> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('A bounded mail payload cleanup batch is required.');
    const result = await this.pool.query(`WITH expired AS (
      SELECT id FROM mail_delivery WHERE kind='${kind}' AND encrypted_payload IS NOT NULL
        AND expires_at<=clock_timestamp() ORDER BY expires_at,id FOR UPDATE SKIP LOCKED LIMIT $1
      ) UPDATE mail_delivery d SET encrypted_payload=NULL,payload_purged_at=clock_timestamp(),
        payload_purge_reason='expired',revision=d.revision+1,updated_at=clock_timestamp()
      FROM expired e WHERE d.id=e.id RETURNING d.id`, [limit]);
    return result.rows.length;
  }

  async claim(deliveryId: string): ReturnType<DeliveryRepository['claim']> {
    return transaction(this.pool, async client => {
      const found = await client.query<DeliveryRecord & { databaseNow: Date; lastFailureCode: DeliveryFailureCode | null }>(
        `SELECT ${projection},clock_timestamp() AS "databaseNow",last_failure_code AS "lastFailureCode"
        FROM mail_delivery WHERE id=$1 FOR UPDATE`, [deliveryId]);
      const row = found.rows[0];
      if (!row) return null;
      // Expiry cleanup runs before terminal handling. It clears only ciphertext,
      // never another live attempt's state/token or retained outcome metadata.
      if (['proof-code', 'case-reply'].includes(row.kind) && row.expiresAt && row.expiresAt <= row.databaseNow && row.encryptedPayload !== null) {
        await client.query(`UPDATE mail_delivery SET encrypted_payload=NULL,payload_purged_at=clock_timestamp(),payload_purge_reason='expired',
          revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`, [deliveryId]);
      }
      if (row.state === 'failed' && row.lastFailureCode === 'transport-failed') return 'review-required';
      if (['accepted', 'skipped', 'failed'].includes(row.state)) return null;
      if (['proof-code', 'case-reply'].includes(row.kind) && row.expiresAt && row.expiresAt <= row.databaseNow
        && row.state === 'sending' && row.leaseExpiresAt && row.leaseExpiresAt > row.databaseNow) return null;
      if (row.state === 'sending' && row.leaseExpiresAt && row.leaseExpiresAt > row.databaseNow) throw new Error('Mail delivery already has a live attempt.');
      // A crashed attempt has no trustworthy provider receipt. Older workers
      // also left ambiguous transport failures pending for automatic retry.
      if (row.state === 'sending' || row.lastFailureCode === 'transport-failed') {
        await client.query(`UPDATE mail_delivery SET state='failed',failed_at=clock_timestamp(),last_failure_code='transport-failed',
          attempt_token=NULL,lease_expires_at=NULL,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`, [deliveryId]);
        return 'review-required';
      }
      if (row.attempts >= deliveryMaximumAttempts) {
        await client.query(`UPDATE mail_delivery SET state='failed',failed_at=clock_timestamp(),last_failure_code='attempts-exhausted',
          attempt_token=NULL,lease_expires_at=NULL,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`, [deliveryId]);
        return null;
      }
      // Only the owning kind reads its additive columns, so older schemas still
      // support established delivery kinds after a worker update.
      let claimProjection = projection;
      if (row.kind === 'support-queue') claimProjection = supportQueueProjection;
      if (row.kind === 'review-ready') claimProjection = reviewReadyProjection;
      if (row.kind === 'replacement-needed') claimProjection = replacementNeededProjection;
      if (row.kind === 'filing-update') claimProjection = filingUpdateProjection;
      const claimed = await client.query<DeliveryRecord>(`UPDATE mail_delivery SET state='sending',attempt_token=$2,
        lease_expires_at=clock_timestamp()+interval '60 seconds',attempts=attempts+1,last_attempt_at=clock_timestamp(),
        revision=revision+1,updated_at=clock_timestamp() WHERE id=$1
        RETURNING ${claimProjection}`, [deliveryId, randomUUID()]);
      return claimed.rows[0];
    });
  }

  async eligibility(record: DeliveryRecord): Promise<DeliverySkipReason | null> {
    // The owning Case lookups recheck these notices and their exact live attempt.
    if (record.kind === 'review-ready' || record.kind === 'replacement-needed'
      || record.kind === 'filing-update' || record.kind === 'document-request') return 'source-unavailable';
    if (record.kind === 'support-queue') {
      if (record.recipientEmail !== supportQueueAddress || record.requesterUserId !== null || record.requesterGuestId !== null) return 'recipient-unavailable';
      const result = record.supportQueueReply === true
        ? await this.pool.query(`SELECT 1 FROM general_support_event e
            JOIN general_support_message m ON m.id=e.message_id AND m.ticket_id=e.ticket_id
            JOIN general_support_ticket t ON t.id=e.ticket_id
            WHERE e.id=$1 AND e.ticket_id=$2 AND e.action='message.created'
              AND m.author_role IN ('requester','guest') AND t.status IN ('open','resolved') AND t.assignee_user_id IS NULL
              AND lower(t.requester_email)<>$3
              AND NOT EXISTS (SELECT 1 FROM general_support_event later WHERE later.ticket_id=t.id
                AND later.action IN ('ticket.assigned','ticket.resolved') AND later.revision>e.revision)`,
          [record.sourceId, record.ticketId, record.recipientEmail])
        : await this.pool.query(`SELECT 1 FROM general_support_event
            WHERE id=$1 AND ticket_id=$2 AND action='ticket.created'`, [record.sourceId, record.ticketId]);
      return result.rowCount === 1 ? null : 'source-unavailable';
    }
    if (record.kind === 'case-support-queue') {
      if (record.recipientEmail !== supportQueueAddress || record.requesterUserId !== null || record.requesterGuestId !== null) return 'recipient-unavailable';
      if (!record.taxFilingCaseId || record.sourceId !== record.taxFilingCaseId || !record.caseMessageId || record.ticketId !== null) return 'source-unavailable';
      const result = await this.pool.query(`SELECT 1 FROM tax_filing_case_message
        WHERE tax_filing_case_id=$1 AND id=$2`, [record.taxFilingCaseId, record.caseMessageId]);
      return result.rowCount === 1 ? null : 'source-unavailable';
    }
    if (record.kind === 'case-reply') {
      if (!record.taxFilingCaseId || !record.caseMessageId || !record.requesterUserId || !record.membershipRevision) return 'source-unavailable';
      const result = await this.pool.query(`SELECT a.revision,a.revoked_at,u.email,u.email_verified,clock_timestamp() AS "databaseNow"
        FROM tax_filing_case_message m
        JOIN tax_filing_case_client_access a ON a.tax_filing_case_id=m.tax_filing_case_id AND a.user_id=$3
        JOIN "user" u ON u.id=a.user_id
        WHERE m.tax_filing_case_id=$1 AND m.id=$2 AND m.author_user_id<>a.user_id`, [record.taxFilingCaseId, record.caseMessageId, record.requesterUserId]);
      const row = result.rows[0];
      if (!row) return 'source-unavailable';
      if (!(row.databaseNow instanceof Date) || !Number.isFinite(row.databaseNow.getTime())) throw new Error('Database case time is unavailable.');
      if (!record.expiresAt || record.expiresAt <= row.databaseNow) return 'expired';
      if (row.revoked_at || row.revision !== record.membershipRevision) return 'revoked';
      try {
        if (!row.email_verified || canonicalEmail(row.email) !== record.recipientEmail) return 'recipient-unavailable';
      } catch { return 'recipient-unavailable'; }
      return null;
    }
    if (record.kind === 'proof-code') {
      const result = await this.pool.query(`SELECT c.generation,c.recipient_email,c.expires_at,c.consumed_at,c.superseded_at,c.eligible,
        a.ticket_id,a.guest_id,a.email,a.state,a.challenge_generation,a.expires_at AS access_expires_at,clock_timestamp() AS now
        FROM general_support_guest_challenge c JOIN general_support_guest_access a ON a.id=c.access_id WHERE c.id=$1`, [record.sourceId]);
      const row = result.rows[0];
      if (!row || row.ticket_id !== record.ticketId || row.guest_id !== record.requesterGuestId) return 'source-unavailable';
      if (row.consumed_at) return 'consumed';
      if (row.superseded_at || row.generation !== record.challengeGeneration || row.challenge_generation !== record.challengeGeneration) return 'superseded';
      if (row.expires_at <= row.now || (row.access_expires_at !== null && row.access_expires_at <= row.now)) return 'expired';
      if (row.state !== 'pending' || !row.eligible) return 'revoked';
      try {
        if (canonicalEmail(row.recipient_email) !== record.recipientEmail || canonicalEmail(row.email) !== record.recipientEmail) return 'recipient-unavailable';
      } catch { return 'recipient-unavailable'; }
      return null;
    }
    const result = await this.pool.query(`SELECT t.requester_user_id,t.requester_guest_id,t.requester_email,e.action,m.author_role,
      u.email,u.email_verified,
      EXISTS(SELECT 1 FROM general_support_guest_access a WHERE a.ticket_id=t.id
        AND a.guest_id=t.requester_guest_id AND a.email=t.requester_email AND a.verified_at IS NOT NULL) AS guest_verified
      FROM general_support_ticket t JOIN general_support_event e ON e.ticket_id=t.id AND e.id=$2
      LEFT JOIN general_support_message m ON m.ticket_id=t.id AND m.id=e.message_id
      LEFT JOIN "user" u ON u.id=t.requester_user_id WHERE t.id=$1`, [record.ticketId, record.sourceId]);
    const row = result.rows[0];
    if (!row) return 'source-unavailable';
    const validEvent = record.kind === 'received' ? row.action === 'ticket.created'
      : record.kind === 'resolved' ? row.action === 'ticket.resolved'
      : row.action === 'message.created' && ['staff', 'admin'].includes(row.author_role);
    if (!validEvent) return 'source-unavailable';
    if (row.requester_user_id !== record.requesterUserId || row.requester_guest_id !== record.requesterGuestId) return 'recipient-unavailable';
    try {
      if (canonicalEmail(row.requester_email) !== record.recipientEmail) return 'recipient-unavailable';
      if (record.requesterUserId) {
        if (!row.email_verified || canonicalEmail(row.email) !== record.recipientEmail) return 'recipient-unavailable';
      } else if (!row.guest_verified) return 'recipient-unavailable';
    } catch { return 'recipient-unavailable'; }
    return null;
  }

  async accepted(record: DeliveryRecord, providerMessageId: string) {
    const result = await this.pool.query(`UPDATE mail_delivery SET state='accepted',provider_message_id=$3,
      accepted_at=clock_timestamp(),encrypted_payload=NULL,
      payload_purged_at=CASE WHEN kind IN ('proof-code','case-reply') THEN clock_timestamp() ELSE NULL END,
      payload_purge_reason=CASE WHEN kind IN ('proof-code','case-reply') THEN 'accepted' ELSE NULL END,
      attempt_token=NULL,lease_expires_at=NULL,last_failure_code=NULL,revision=revision+1,updated_at=clock_timestamp()
      WHERE id=$1 AND state='sending' AND attempt_token=$2`, [record.id, record.attemptToken, providerMessageId]);
    return result.rowCount === 1;
  }
  async skipped(record: DeliveryRecord, reason: DeliverySkipReason) {
    const result = await this.pool.query(`UPDATE mail_delivery SET state='skipped',skip_reason=$3,
      skipped_at=clock_timestamp(),encrypted_payload=NULL,
      payload_purged_at=CASE WHEN kind IN ('proof-code','case-reply') THEN clock_timestamp() ELSE NULL END,
      payload_purge_reason=CASE WHEN kind IN ('proof-code','case-reply') THEN 'skipped' ELSE NULL END,
      attempt_token=NULL,lease_expires_at=NULL,revision=revision+1,updated_at=clock_timestamp()
      WHERE id=$1 AND state='sending' AND attempt_token=$2`, [record.id, record.attemptToken, reason]);
    return result.rowCount === 1;
  }
  async failed(record: DeliveryRecord, code: DeliveryFailureCode, terminal: boolean) {
    const result = await this.pool.query(`UPDATE mail_delivery SET state=CASE WHEN $4 THEN 'failed' ELSE 'pending' END,
      failed_at=CASE WHEN $4 THEN clock_timestamp() ELSE NULL END,last_failure_code=$3,
      attempt_token=NULL,lease_expires_at=NULL,revision=revision+1,updated_at=clock_timestamp()
      WHERE id=$1 AND state='sending' AND attempt_token=$2`, [record.id, record.attemptToken, code, terminal]);
    return result.rowCount === 1;
  }
}
