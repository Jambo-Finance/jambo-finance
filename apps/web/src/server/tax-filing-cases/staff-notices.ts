import 'server-only';

import { and, desc, eq, isNull, ne, or, sql } from 'drizzle-orm';
import { canonicalEmail } from '@jambo-finance/mail/config';
import { enqueueCaseStaffNotice, fromDrizzle } from '@jambo-finance/mail/queue';
import { user } from '../../database/authentication';
import { staffAccess } from '../../database/staff-access';
import { workspaceMembership } from '../../database/staff-workspace';
import { taxFilingCaseSupportGrant as grant } from '../../database/tax-filing-cases';
import { taxFilingCaseStaffNotice as notice } from '../../database/tax-filing-case-staff-notices';
import type { taxFilingCaseMessage } from '../../database/tax-filing-case-messages';
import { supportFounderEvidence } from './support-team';
import { accessDenied, handlesSupport, inputObject, invalidInput, uuid } from './transactions';
import type { ActorContext, StaffAccess, TaxFilingCaseContext } from './transactions';

type Membership = { role: 'admin' | 'staff'; revision: number };
type Message = typeof taxFilingCaseMessage.$inferSelect;

function enabled() { return process.env.CASE_STAFF_NOTICES_ENABLED === 'true'; }

/** Use the source transaction's snapshot without taking earlier-order recipient
 * locks beneath the case lock. Dispatch independently cancels stale recipients. */
async function recordNotices(context: TaxFilingCaseContext, source:
  { kind: 'assigned'; sourceId: string; messageId: null } | { kind: 'client-reply'; sourceId: string; messageId: string }) {
  const { transaction } = context;
  const recipients = await transaction.select({ grantId: grant.id, userId: user.id, email: user.email,
    role: workspaceMembership.role, membershipRevision: workspaceMembership.revision, staffRevision: staffAccess.revision,
  }).from(grant)
    .innerJoin(staffAccess, and(eq(staffAccess.userId, grant.staffUserId), eq(staffAccess.status, 'active'),
      eq(staffAccess.canHandleSupport, true), eq(staffAccess.revision, grant.staffRevision)))
    .innerJoin(workspaceMembership, and(eq(workspaceMembership.userId, grant.staffUserId), eq(workspaceMembership.state, 'active')))
    .innerJoin(user, and(eq(user.id, grant.staffUserId), eq(user.emailVerified, true)))
    .where(and(eq(grant.taxFilingCaseId, context.taxFilingCase.id), isNull(grant.revokedAt),
      or(eq(workspaceMembership.role, 'staff'), supportFounderEvidence),
      source.kind === 'assigned' ? eq(grant.id, source.sourceId) : ne(user.id, context.actor.userId)))
    .orderBy(grant.id).limit(51);
  if (recipients.length > 50) throw new Error('The Case staff notice recipient batch exceeds its reviewed bound.');
  for (const recipient of recipients) {
    const [inserted] = await transaction.insert(notice).values({ taxFilingCaseId: context.taxFilingCase.id,
      grantId: recipient.grantId, kind: source.kind, sourceId: source.sourceId, messageId: source.messageId,
      recipientUserId: recipient.userId, recipientRole: recipient.role, staffRevision: recipient.staffRevision,
      membershipRevision: recipient.membershipRevision,
    }).onConflictDoNothing({ target: [notice.kind, notice.sourceId, notice.recipientUserId] }).returning({ id: notice.id });
    if (inserted && process.env.STAFF_NOTICE_DELIVERY_ENABLED === 'true') {
      // Account email language has no stored preference yet. Do not borrow a
      // client's case language for a staff member's notification preference.
      await enqueueCaseStaffNotice(fromDrizzle(transaction, sql), {
        noticeId: inserted.id, recipientEmail: canonicalEmail(recipient.email), locale: 'en',
      });
    }
  }
}

export async function recordCaseSupportAssignment(context: TaxFilingCaseContext, grantId: string) {
  if (!enabled()) return;
  // Founder self-assignment is intentional: confirmation reaches the assignee.
  await recordNotices(context, { kind: 'assigned', sourceId: grantId, messageId: null });
}

export async function recordCaseClientReply(context: TaxFilingCaseContext, message: Message) {
  if (!enabled()) return;
  if (message.taxFilingCaseId !== context.taxFilingCase.id || message.authorUserId !== context.actor.userId) {
    throw new Error('The Case staff alert must belong to this client contribution.');
  }
  // Only the authorized new-client-message path calls this writer. Exact message
  // retries return before it; retained message/audit rows prove the source later.
  await recordNotices(context, { kind: 'client-reply', sourceId: message.id, messageId: message.id });
}

function retainedSource() {
  return sql`(
    (${notice.kind} = 'assigned' AND EXISTS (SELECT 1 FROM audit_event source
      WHERE source.tax_filing_case_id=${notice.taxFilingCaseId} AND source.action='support.granted'
        AND source.resource_id=${notice.grantId} AND source.subject_user_id=${notice.recipientUserId}))
    OR (${notice.kind} = 'client-reply' AND EXISTS (SELECT 1 FROM tax_filing_case_message message
      JOIN audit_event source ON source.resource_id=message.id AND source.tax_filing_case_id=message.tax_filing_case_id
        AND source.action='message.created' AND source.actor_user_id=message.author_user_id
        AND source.message_number=message.message_number
      WHERE message.id=${notice.messageId} AND message.tax_filing_case_id=${notice.taxFilingCaseId}
        AND message.author_user_id<>${notice.recipientUserId}))
  )`;
}

/** Staff owns session/membership admission before this domain projection. Its
 * same-connection locks and final session check remain in effect through return. */
export async function readWorkspaceCaseStaffNotices(actor: ActorContext, eligibility: StaffAccess,
  membership: Membership, value: unknown = {}) {
  const input = inputObject(value, ['afterId', 'limit']);
  const afterId = input.afterId === undefined ? undefined : uuid(input.afterId);
  const limit = input.limit ?? 10;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 25) invalidInput();
  if (eligibility.userId !== actor.actor.userId || !handlesSupport(eligibility)) accessDenied();
  await actor.assertSessionAccess();
  const viewer = { viewerUserId: actor.actor.userId, viewerSessionId: actor.actor.sessionId };
  if (!enabled()) return { ...viewer, notices: [], nextAfterId: null };
  const scope = and(eq(notice.recipientUserId, actor.actor.userId), eq(notice.recipientRole, membership.role),
    eq(notice.staffRevision, eligibility.revision), eq(notice.membershipRevision, membership.revision),
    eq(grant.id, notice.grantId), eq(grant.taxFilingCaseId, notice.taxFilingCaseId),
    eq(grant.staffUserId, notice.recipientUserId), eq(grant.staffRevision, notice.staffRevision), isNull(grant.revokedAt),
    retainedSource());
  if (afterId && !(await actor.transaction.select({ id: notice.id }).from(notice)
    .innerJoin(grant, eq(grant.id, notice.grantId)).where(and(scope, eq(notice.id, afterId)))
    .for('share', { of: grant }))[0]) accessDenied();
  const rows = await actor.transaction.select({ id: notice.id, taxFilingCaseId: notice.taxFilingCaseId,
    kind: notice.kind, createdAt: notice.createdAt }).from(notice).innerJoin(grant, eq(grant.id, notice.grantId))
    .where(and(scope, afterId ? sql`(${notice.createdAt},${notice.id}) <
      (SELECT created_at,id FROM ${notice} WHERE id=${afterId})` : undefined))
    .orderBy(desc(notice.createdAt), desc(notice.id)).limit(limit + 1).for('share', { of: grant });
  await actor.assertSessionAccess();
  const notices = rows.slice(0, limit).map(row => ({ ...row, createdAt: row.createdAt.toISOString() }));
  return { ...viewer, notices, nextAfterId: rows.length > limit ? notices.at(-1)!.id : null };
}
