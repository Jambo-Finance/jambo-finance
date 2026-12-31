import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { canonicalEmail, requireUuid } from '@jambo-finance/mail/config';
import { staffNoticeMaximumAttempts, type MailLocale, type StaffNoticeKind, type StaffNoticeScope,
  type CaseStaffNoticeKind } from '@jambo-finance/mail/contracts';
import { renderCaseStaffNotice, renderGeneralSupportStaffNotice } from '@jambo-finance/mail/render';
import type { MailSender, SafeLog } from './contracts.js';
import type { SendPacer } from './rate-limit.js';
import type { StaffPushSender, StaffPushSubscription } from './staff-push.js';

type Attempt = {
  id: string; noticeId: string | null; subscriptionId: string | null; channel: 'email' | 'push';
  noticeScope: StaffNoticeScope; recipientEmail: string | null; locale: MailLocale; attempts: number; attemptToken: string;
};
type Eligibility = { ticketId: string | null; kind: StaffNoticeKind | null; email: string | null; verified: boolean | null;
  id: string | null; sessionId: string | null; endpoint: string | null; p256dh: string | null; auth: string | null };
type State = 'accepted' | 'skipped' | 'failed' | 'pending';
type Target = { channel: 'email'; noticeScope: 'general-support'; ticketId: string; kind: StaffNoticeKind; email: string }
  | { channel: 'email'; noticeScope: 'tax-filing-case'; taxFilingCaseId: string; kind: CaseStaffNoticeKind; email: string }
  | { channel: 'push'; subscription: StaffPushSubscription };

export interface StaffNoticeDeliveryRepository {
  claim(deliveryId: string): Promise<Attempt | null>;
  target(attempt: Attempt): Promise<Target | null>;
  finish(attempt: Attempt, state: State, reason?: string): Promise<void>;
  discardSubscription(subscription: StaffPushSubscription): Promise<void>;
}

// The same reviewed bootstrap evidence used by the Web General Support gate.
// No audit bodies, credentials or unrestricted session columns are read.
const adminEvidence = `EXISTS (SELECT 1 FROM audit_event e
  WHERE e.subject_user_id=m.user_id AND e.action='staff.bootstrap' AND e.actor_kind='bootstrap'
    AND e.actor_user_id IS NULL AND e.actor_session_id IS NULL AND e.tax_filing_case_id IS NULL
    AND e.resource_id IS NULL AND e.previous_revision IS NULL AND e.revision=1 AND e.staff_status='active'
    AND e.can_handle_support AND e.can_manage_support AND e.grant_kind IS NULL AND e.message_number IS NULL)`;

export class PostgresStaffNoticeDeliveryRepository implements StaffNoticeDeliveryRepository {
  constructor(private readonly pool: Pool) {}

  async claim(deliveryId: string): Promise<Attempt | null> {
    // An expired in-flight attempt might already have reached a provider. Hold
    // it as failed without another submission; the Next actions notice remains.
    await this.pool.query(`UPDATE staff_notice_delivery SET state='failed',reason='provider-acceptance-uncertain',
      completed_at=clock_timestamp(),attempt_token=NULL,lease_expires_at=NULL
      WHERE id=$1 AND state='sending' AND lease_expires_at<=clock_timestamp()`, [deliveryId]);
    const { rows } = await this.pool.query<Attempt>(`UPDATE staff_notice_delivery SET state='sending',attempts=attempts+1,
      attempt_token=$2,lease_expires_at=clock_timestamp()+interval '60 seconds'
      WHERE id=$1 AND state='pending' AND attempts<$3
      RETURNING id,notice_id AS "noticeId",notice_scope AS "noticeScope",subscription_id AS "subscriptionId",channel,
        recipient_email AS "recipientEmail",locale,attempts,attempt_token AS "attemptToken"`,
    [deliveryId, randomUUID(), staffNoticeMaximumAttempts]);
    if (rows[0]) return rows[0];
    const state = await this.pool.query(`SELECT state FROM staff_notice_delivery WHERE id=$1`, [deliveryId]);
    if (state.rows[0]?.state === 'sending' || state.rows[0]?.state === 'pending') throw new Error('Staff alert attempt is unsettled.');
    return null;
  }

  async target(attempt: Attempt): Promise<Target | null> {
    if (attempt.noticeScope === 'tax-filing-case') return this.caseTarget(attempt);
    if (attempt.noticeScope !== 'general-support') return null;
    const { rows } = await this.pool.query<Eligibility>(`WITH eligible_notice AS MATERIALIZED (
        SELECT t.id AS "ticketId", n.kind, u.email, u.email_verified AS verified, n.recipient_user_id, n.membership_revision
        FROM general_support_staff_notice n
        JOIN general_support_ticket t ON t.id=n.ticket_id
        JOIN staff_workspace_membership m ON m.user_id=n.recipient_user_id
          AND m.state='active' AND m.revision=n.membership_revision AND m.role=n.recipient_role
        JOIN "user" u ON u.id=m.user_id
        LEFT JOIN general_support_staff_access a ON a.user_id=m.user_id
        LEFT JOIN general_support_claim_request c ON c.id=n.claim_id AND c.ticket_id=t.id
        LEFT JOIN general_support_event source ON source.id=n.source_id AND source.ticket_id=t.id
        LEFT JOIN general_support_message message ON message.id=source.message_id AND message.ticket_id=t.id
        WHERE n.id=$1::uuid
        AND ((m.role='admin' AND n.staff_revision=m.revision AND ${adminEvidence})
          OR (m.role='staff' AND a.status='active' AND a.membership_revision=m.revision AND a.revision=n.staff_revision))
        AND (
          (n.kind='claim-requested' AND m.role='admin' AND c.id=n.source_id AND c.state='pending'
            AND t.status='open' AND t.assignee_user_id IS NULL AND EXISTS (
              SELECT 1 FROM staff_workspace_membership cm JOIN general_support_staff_access ca ON ca.user_id=cm.user_id
              WHERE cm.user_id=c.requester_user_id AND cm.role='staff' AND cm.state='active'
                AND cm.revision=c.membership_revision AND ca.status='active'
                AND ca.membership_revision=cm.revision AND ca.revision=c.staff_revision))
          OR (n.kind IN ('claim-approved','claim-declined','claim-superseded') AND m.role='staff'
            AND c.id=n.source_id AND c.requester_user_id=n.recipient_user_id AND c.staff_revision=n.staff_revision
            AND c.membership_revision=n.membership_revision AND c.state=substring(n.kind FROM 7))
          OR (n.kind IN ('assigned','requester-reply')
            AND (t.status='open' OR (n.kind='requester-reply' AND t.status='resolved'))
            AND t.assignee_user_id=m.user_id
            AND t.assignee_role=m.role AND t.assignee_membership_revision=m.revision AND t.assignee_staff_revision=n.staff_revision
            AND ((n.kind='assigned' AND source.action='ticket.assigned' AND source.target_staff_user_id=m.user_id
              AND source.target_staff_revision=n.staff_revision AND source.target_membership_revision=m.revision)
              OR (n.kind='requester-reply' AND source.action='message.created' AND message.author_role IN ('requester','guest')
                AND t.requester_user_id IS DISTINCT FROM m.user_id AND lower(t.requester_email)<>lower(u.email)))
            AND NOT EXISTS (SELECT 1 FROM general_support_event later WHERE later.ticket_id=t.id
              AND later.action IN ('ticket.assigned','ticket.resolved') AND later.revision>source.revision))
        )
      ), eligible_push AS (
        SELECT p.id,p.session_id AS "sessionId",p.endpoint,p.p256dh,p.auth
        FROM staff_push_subscription p
        JOIN "user" u ON u.id=p.user_id AND u.email_verified
        JOIN "session" s ON s.id=p.session_id AND s.user_id=p.user_id AND s.expires_at>clock_timestamp()
        JOIN session_reference ref ON ref.native_session_id=s.id AND ref.user_id=s.user_id
        JOIN sign_in_policy policy ON policy.sign_in_id=ref.sign_in_id AND policy.user_id=s.user_id
          AND policy.locked_at IS NULL AND policy.absolute_expires_at>clock_timestamp()
        JOIN staff_workspace_membership m ON m.user_id=p.user_id AND m.state='active' AND m.revision=p.membership_revision
        LEFT JOIN general_support_staff_access a ON a.user_id=m.user_id
        LEFT JOIN eligible_notice n ON n.recipient_user_id=p.user_id AND n.membership_revision=p.membership_revision
        JOIN staff_notice_delivery d ON d.id=$3 AND d.created_at>clock_timestamp()-interval '5 minutes'
        WHERE p.id=$2::uuid AND ($1 IS NULL OR n.recipient_user_id IS NOT NULL)
          AND ((m.role='admin' AND ${adminEvidence})
            OR (m.role='staff' AND a.status='active' AND a.membership_revision=m.revision))
      )
      SELECT "ticketId",kind,email,verified,NULL::uuid AS id,NULL::text AS "sessionId",
        NULL::text AS endpoint,NULL::text AS p256dh,NULL::text AS auth FROM eligible_notice WHERE $2 IS NULL
      UNION ALL SELECT NULL,NULL,NULL,NULL,id,"sessionId",endpoint,p256dh,auth FROM eligible_push`,
    [attempt.noticeId, attempt.subscriptionId, attempt.id]);
    const row = rows[0];
    if (!row) return null;
    if (attempt.channel === 'email') {
      const email = attempt.recipientEmail;
      try {
        if (!email || !row.email || !row.ticketId || !row.kind || !row.verified || canonicalEmail(row.email) !== email) return null;
      } catch { return null; }
      return { channel: 'email', noticeScope: 'general-support', ticketId: row.ticketId, kind: row.kind, email };
    }
    const { id, sessionId, endpoint, p256dh, auth } = row;
    return id && sessionId && endpoint && p256dh && auth ? { channel: 'push', subscription: { id, sessionId, endpoint, p256dh, auth } } : null;
  }

  private async caseTarget(attempt: Attempt): Promise<Target | null> {
    if (attempt.channel !== 'email' || !attempt.noticeId || attempt.subscriptionId !== null) return null;
    const { rows } = await this.pool.query<{
      taxFilingCaseId: string; kind: CaseStaffNoticeKind; email: string; verified: boolean;
    }>(`SELECT n.tax_filing_case_id AS "taxFilingCaseId",n.kind,u.email,u.email_verified AS verified
      FROM tax_filing_case_staff_notice n
      JOIN tax_filing_case_support_grant g ON g.id=n.grant_id AND g.tax_filing_case_id=n.tax_filing_case_id
        AND g.staff_user_id=n.recipient_user_id AND g.staff_revision=n.staff_revision AND g.revoked_at IS NULL
      JOIN staff_access a ON a.user_id=n.recipient_user_id AND a.status='active'
        AND a.can_handle_support AND a.revision=n.staff_revision
      JOIN staff_workspace_membership m ON m.user_id=n.recipient_user_id AND m.state='active'
        AND m.role=n.recipient_role AND m.revision=n.membership_revision
      JOIN "user" u ON u.id=n.recipient_user_id
      LEFT JOIN tax_filing_case_message message ON message.id=n.message_id AND message.tax_filing_case_id=n.tax_filing_case_id
      WHERE n.id=$1 AND (m.role<>'admin' OR ${adminEvidence})
        AND ((n.kind='assigned' AND n.source_id=g.id AND n.message_id IS NULL AND EXISTS (
          SELECT 1 FROM audit_event e WHERE e.tax_filing_case_id=n.tax_filing_case_id AND e.resource_id=g.id
            AND e.action='support.granted' AND e.subject_user_id=n.recipient_user_id))
          OR (n.kind='client-reply' AND n.source_id=message.id AND message.author_user_id<>n.recipient_user_id AND EXISTS (
            SELECT 1 FROM audit_event e WHERE e.tax_filing_case_id=n.tax_filing_case_id AND e.resource_id=message.id
              AND e.action='message.created' AND e.actor_user_id=message.author_user_id AND e.message_number=message.message_number)))`,
    [attempt.noticeId]);
    const row = rows[0], email = attempt.recipientEmail;
    try {
      if (!row || !email || !row.verified || canonicalEmail(row.email) !== email
        || !['assigned', 'client-reply'].includes(row.kind)) return null;
    } catch { return null; }
    return { channel: 'email', noticeScope: 'tax-filing-case', taxFilingCaseId: row.taxFilingCaseId, kind: row.kind, email };
  }

  async finish(attempt: Attempt, state: State, reason?: string) {
    const result = await this.pool.query(`UPDATE staff_notice_delivery SET state=$3,reason=$4,
      completed_at=CASE WHEN $3='pending' THEN NULL ELSE clock_timestamp() END,attempt_token=NULL,lease_expires_at=NULL
      WHERE id=$1 AND state='sending' AND attempt_token=$2`, [attempt.id, attempt.attemptToken, state, reason ?? null]);
    if (result.rowCount !== 1) throw new Error('Staff alert attempt no longer owns the lease.');
  }

  async discardSubscription(subscription: StaffPushSubscription) {
    await this.pool.query(`DELETE FROM staff_push_subscription WHERE id=$1 AND session_id=$2 AND endpoint=$3`,
      [subscription.id, subscription.sessionId, subscription.endpoint]);
  }
}

export function createStaffNoticeProcessor(options: {
  repository: StaffNoticeDeliveryRepository; origin: string; send: MailSender; emailPace: SendPacer;
  push: StaffPushSender | null; pushPace: SendPacer; invalidPushConfiguration: boolean; log: SafeLog;
}) {
  const { repository } = options;
  return async (deliveryId: string, signal: AbortSignal, finalQueueAttempt: boolean) => {
    requireUuid(deliveryId);
    signal.throwIfAborted();
    const attempt = await repository.claim(deliveryId);
    if (!attempt) return;
    const final = finalQueueAttempt || attempt.attempts >= staffNoticeMaximumAttempts;
    const finish = async (state: State, reason?: string) => {
      await repository.finish(attempt, state, reason);
      if (state !== 'pending') options.log({ event: 'staff-notice.outcome', deliveryId, state, reason });
    };
    const retry = async (reason: string) => {
      if (final) return finish('failed', reason);
      await finish('pending');
      throw new Error('Staff alert delivery needs another attempt.');
    };
    if (attempt.channel === 'push' && !options.push) {
      return options.invalidPushConfiguration
        ? finish('failed', 'push-configuration-unavailable') : finish('skipped', 'push-disabled');
    }
    const pace = attempt.channel === 'email' ? options.emailPace : options.pushPace;
    let entered = false;
    const readTarget = async () => {
      try { return await repository.target(attempt); }
      catch { await retry('eligibility-unavailable'); return undefined; }
    };
    try {
      await pace(async markStarted => {
        entered = true;
        if (signal.aborted) return retry('interrupted');
        const target = await readTarget();
        if (target === undefined) return;
        if (target === null) return finish('skipped', 'recipient-unavailable');
        if (target.channel === 'email') {
          let rendered;
          try {
            rendered = target.noticeScope === 'tax-filing-case'
              ? await renderCaseStaffNotice({ ...target, origin: options.origin, locale: attempt.locale, sentAt: new Date() })
              : await renderGeneralSupportStaffNotice({ ...target, origin: options.origin, locale: attempt.locale, sentAt: new Date() });
          }
          catch { return finish('failed', 'payload-invalid'); }
          const current = await readTarget();
          if (current === undefined) return;
          if (!current || current.channel !== 'email' || current.email !== target.email || current.noticeScope !== target.noticeScope
            || current.kind !== target.kind || (current.noticeScope === 'tax-filing-case'
              ? target.noticeScope !== 'tax-filing-case' || current.taxFilingCaseId !== target.taxFilingCaseId
              : target.noticeScope !== 'general-support' || current.ticketId !== target.ticketId)) return finish('skipped', 'recipient-unavailable');
          if (signal.aborted) return retry('interrupted');
          try {
            markStarted();
            const receipt = await options.send({ ...rendered, to: current.email, clientReference: deliveryId, omitReplyTo: true },
              AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
            if (!receipt || receipt.length > 512 || /[\u0000-\u001f\u007f]/.test(receipt)) throw new Error('No verified Staff email receipt.');
          } catch { return finish('failed', 'provider-acceptance-uncertain'); }
          return finish('accepted');
        }
        if (signal.aborted) return retry('interrupted');
        let result;
        try {
          markStarted();
          result = await options.push!(target.subscription, { id: deliveryId, locale: attempt.locale,
            ...(attempt.noticeId === null ? { test: true } : {}) }, AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
        } catch { return finish('failed', 'provider-acceptance-uncertain'); }
        if (result === 'accepted') return finish('accepted');
        if (result === 'retry') return retry('provider-temporary');
        if (result === 'endpoint-expired') {
          try { await repository.discardSubscription(target.subscription); }
          catch { return retry('subscription-cleanup-unavailable'); }
        }
        return finish('skipped', result);
      }, signal);
    } catch (failure) {
      if (!entered && signal.aborted) return retry('interrupted');
      throw failure;
    }
  };
}
