import 'server-only';

import { and, eq, isNull, type SQL } from 'drizzle-orm';
import { auditEvent } from '../../database/audit-events';
import type { AuthenticationTransaction } from '../authentication/transaction-scope';

/** Controlled bootstrap provenance only. Current eligibility/admission is separate. */
export function retainedFounderEvidencePredicate(userId: string | SQL<string>) {
  return and(
    eq(auditEvent.subjectUserId, userId), eq(auditEvent.action, 'staff.bootstrap'), eq(auditEvent.actorKind, 'bootstrap'),
    isNull(auditEvent.actorUserId), isNull(auditEvent.actorSessionId), isNull(auditEvent.taxFilingCaseId),
    isNull(auditEvent.resourceId), isNull(auditEvent.previousRevision), eq(auditEvent.revision, 1),
    eq(auditEvent.staffStatus, 'active'), eq(auditEvent.canHandleSupport, true), eq(auditEvent.canManageSupport, true),
    isNull(auditEvent.grantKind), isNull(auditEvent.messageNumber));
}

export async function hasRetainedFounderEvidence(transaction: AuthenticationTransaction, userId: string): Promise<boolean> {
  const [event] = await transaction.select({ id: auditEvent.id }).from(auditEvent).where(retainedFounderEvidencePredicate(userId));
  return Boolean(event);
}
