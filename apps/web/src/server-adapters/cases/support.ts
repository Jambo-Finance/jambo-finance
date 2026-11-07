import 'server-only';

import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { auditEvent } from '../../database/audit';
import { caseSupportGrant, filingCase } from '../../database/cases';
import {
  accessDenied, accountId, boundedText, changed, handlesSupport,
  inputObject, invalidInput, requireManager, revision, uuid, withCase,
} from './context';
import type { CaseContext } from './context';

type AssignmentReceipt = { grantId: string; caseRevision: number };

async function previousOperation(context: CaseContext, requestId: string) {
  return context.transaction.select().from(auditEvent).where(and(
    eq(auditEvent.caseId, context.filing.id), eq(auditEvent.actorUserId, context.actor.userId),
    eq(auditEvent.requestId, requestId), inArray(auditEvent.action, ['support.granted', 'support.revoked']),
  ));
}

async function advanceCase(context: CaseContext): Promise<number> {
  if (context.filing.revision === 2147483647) changed('CASE_REVISION_LIMIT');
  const [updated] = await context.transaction.update(filingCase).set({
    revision: sql`${filingCase.revision} + 1`, updatedAt: sql`clock_timestamp()`,
  }).where(eq(filingCase.id, context.filing.id)).returning({ revision: filingCase.revision });
  return updated.revision;
}

export async function assignSupport(headers: Headers, value: unknown): Promise<AssignmentReceipt> {
  const input = inputObject(value, ['caseId', 'staffUserId', 'kind', 'expectedCaseRevision', 'reason', 'requestId']);
  const caseId = uuid(input.caseId);
  const staffUserId = accountId(input.staffUserId);
  const requestId = uuid(input.requestId);
  const expectedRevision = revision(input.expectedCaseRevision);
  const reason = boundedText(input.reason, 1024);
  if (input.kind !== 'primary' && input.kind !== 'escalation') invalidInput();
  const kind = input.kind;

  return withCase(headers, caseId, { write: true, targetUserId: staffUserId, planAssignments: true }, async (context) => {
    requireManager(context);
    const target = context.staff.get(staffUserId);
    if (!handlesSupport(target)) accessDenied();
    // Authorization always precedes retry lookup, including founder eligibility.
    const previous = await previousOperation(context, requestId);
    if (previous.length) {
      const saved = previous.find((event) => event.action === 'support.granted');
      if (!saved?.resourceId || !saved.revision) changed('REQUEST_KEY_REUSED');
      const [grant] = await context.transaction.select().from(caseSupportGrant)
        .where(eq(caseSupportGrant.id, saved.resourceId));
      if (!grant || saved.previousRevision !== expectedRevision || grant.staffUserId !== staffUserId
        || grant.kind !== kind || grant.grantReason !== reason) changed('REQUEST_KEY_REUSED');
      return { grantId: grant.id, caseRevision: saved.revision };
    }
    if (context.filing.revision !== expectedRevision) changed();
    const existing = await context.transaction.select().from(caseSupportGrant).where(and(
      eq(caseSupportGrant.caseId, caseId), isNull(caseSupportGrant.revokedAt),
    ));
    // Revoke stale primary/target slots before inserting. Historical grants are
    // never revived, even when a founder picks themselves up again.
    const replaced = existing.filter((grant) => grant.staffUserId === staffUserId
      || (kind === 'primary' && grant.kind === 'primary'));
    await context.assertLive();
    const caseRevision = await advanceCase(context);
    for (const grant of replaced) {
      await context.transaction.update(caseSupportGrant).set({
        revokedAt: sql`clock_timestamp()`, revokedByUserId: context.actor.userId, revocationReason: reason,
      }).where(eq(caseSupportGrant.id, grant.id));
      await context.transaction.insert(auditEvent).values({
        actorKind: 'user', actorUserId: context.actor.userId, actorSessionId: context.actor.sessionId,
        subjectUserId: grant.staffUserId, caseId, resourceId: grant.id, action: 'support.revoked',
        requestId, previousRevision: expectedRevision, revision: caseRevision, grantKind: grant.kind,
      });
    }
    const [granted] = await context.transaction.insert(caseSupportGrant).values({
      caseId, staffUserId, staffRevision: target.revision, kind,
      grantedByUserId: context.actor.userId, grantReason: reason,
    }).returning({ id: caseSupportGrant.id });
    await context.transaction.insert(auditEvent).values({
      actorKind: 'user', actorUserId: context.actor.userId, actorSessionId: context.actor.sessionId,
      subjectUserId: staffUserId, caseId, resourceId: granted.id, action: 'support.granted',
      requestId, previousRevision: expectedRevision, revision: caseRevision, grantKind: kind,
    });
    return { grantId: granted.id, caseRevision };
  });
}

export async function revokeSupport(headers: Headers, value: unknown): Promise<AssignmentReceipt> {
  const input = inputObject(value, ['caseId', 'grantId', 'expectedCaseRevision', 'reason', 'requestId']);
  const caseId = uuid(input.caseId);
  const grantId = uuid(input.grantId);
  const requestId = uuid(input.requestId);
  const expectedRevision = revision(input.expectedCaseRevision);
  const reason = boundedText(input.reason, 1024);

  return withCase(headers, caseId, { write: true, planAssignments: true, retainedGrantId: grantId }, async (context) => {
    requireManager(context);
    const [grant] = await context.transaction.select().from(caseSupportGrant).where(and(
      eq(caseSupportGrant.id, grantId), eq(caseSupportGrant.caseId, caseId),
    ));
    if (!grant) accessDenied();
    const previous = await previousOperation(context, requestId);
    if (previous.length) {
      const saved = previous.length === 1 ? previous[0] : undefined;
      if (saved?.action !== 'support.revoked' || saved.resourceId !== grantId
        || saved.previousRevision !== expectedRevision || !saved.revision
        || grant.revocationReason !== reason) changed('REQUEST_KEY_REUSED');
      return { grantId, caseRevision: saved.revision };
    }
    if (context.filing.revision !== expectedRevision || grant.revokedAt) changed();
    await context.assertLive();
    const caseRevision = await advanceCase(context);
    await context.transaction.update(caseSupportGrant).set({
      revokedAt: sql`clock_timestamp()`, revokedByUserId: context.actor.userId, revocationReason: reason,
    }).where(eq(caseSupportGrant.id, grantId));
    await context.transaction.insert(auditEvent).values({
      actorKind: 'user', actorUserId: context.actor.userId, actorSessionId: context.actor.sessionId,
      subjectUserId: grant.staffUserId, caseId, resourceId: grantId, action: 'support.revoked',
      requestId, previousRevision: expectedRevision, revision: caseRevision, grantKind: grant.kind,
    });
    return { grantId, caseRevision };
  });
}
