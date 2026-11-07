import 'server-only';

import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { auditEvent } from '../../database/audit';
import { filingRequestSupportGrant, filingRequest } from '../../database/filing-requests';
import {
  accessDenied, accountId, boundedText, changed, handlesSupport,
  inputObject, invalidInput, requireManager, revision, uuid, withFilingRequest,
} from './context';
import type { FilingRequestContext } from './context';

type AssignmentReceipt = { grantId: string; filingRequestRevision: number };

async function previousOperation(context: FilingRequestContext, requestId: string) {
  return context.transaction.select().from(auditEvent).where(and(
    eq(auditEvent.filingRequestId, context.filing.id), eq(auditEvent.actorUserId, context.actor.userId),
    eq(auditEvent.requestId, requestId), inArray(auditEvent.action, ['support.granted', 'support.revoked']),
  ));
}

async function advanceFilingRequest(context: FilingRequestContext): Promise<number> {
  if (context.filing.revision === 2147483647) changed('FILING_REQUEST_REVISION_LIMIT');
  const [updated] = await context.transaction.update(filingRequest).set({
    revision: sql`${filingRequest.revision} + 1`, updatedAt: sql`clock_timestamp()`,
  }).where(eq(filingRequest.id, context.filing.id)).returning({ revision: filingRequest.revision });
  return updated.revision;
}

export async function assignSupport(headers: Headers, value: unknown): Promise<AssignmentReceipt> {
  const input = inputObject(value, ['filingRequestId', 'staffUserId', 'kind', 'expectedFilingRequestRevision', 'reason', 'requestId']);
  const filingRequestId = uuid(input.filingRequestId);
  const staffUserId = accountId(input.staffUserId);
  const requestId = uuid(input.requestId);
  const expectedRevision = revision(input.expectedFilingRequestRevision);
  const reason = boundedText(input.reason, 1024);
  if (input.kind !== 'primary' && input.kind !== 'escalation') invalidInput();
  const kind = input.kind;

  return withFilingRequest(headers, filingRequestId, { write: true, targetUserId: staffUserId, planAssignments: true }, async (context) => {
    requireManager(context);
    const target = context.staff.get(staffUserId);
    if (!handlesSupport(target)) accessDenied();
    // Authorization always precedes retry lookup, including founder eligibility.
    const previous = await previousOperation(context, requestId);
    if (previous.length) {
      const saved = previous.find((event) => event.action === 'support.granted');
      if (!saved?.resourceId || !saved.revision) changed('REQUEST_KEY_REUSED');
      const [grant] = await context.transaction.select().from(filingRequestSupportGrant)
        .where(eq(filingRequestSupportGrant.id, saved.resourceId));
      if (!grant || saved.previousRevision !== expectedRevision || grant.staffUserId !== staffUserId
        || grant.kind !== kind || grant.grantReason !== reason) changed('REQUEST_KEY_REUSED');
      return { grantId: grant.id, filingRequestRevision: saved.revision };
    }
    if (context.filing.revision !== expectedRevision) changed();
    const existing = await context.transaction.select().from(filingRequestSupportGrant).where(and(
      eq(filingRequestSupportGrant.filingRequestId, filingRequestId), isNull(filingRequestSupportGrant.revokedAt),
    ));
    // Revoke stale primary/target slots before inserting. Historical grants are
    // never revived, even when a founder picks themselves up again.
    const replaced = existing.filter((grant) => grant.staffUserId === staffUserId
      || (kind === 'primary' && grant.kind === 'primary'));
    await context.assertLive();
    const filingRequestRevision = await advanceFilingRequest(context);
    for (const grant of replaced) {
      await context.transaction.update(filingRequestSupportGrant).set({
        revokedAt: sql`clock_timestamp()`, revokedByUserId: context.actor.userId, revocationReason: reason,
      }).where(eq(filingRequestSupportGrant.id, grant.id));
      await context.transaction.insert(auditEvent).values({
        actorKind: 'user', actorUserId: context.actor.userId, actorSessionId: context.actor.sessionId,
        subjectUserId: grant.staffUserId, filingRequestId, resourceId: grant.id, action: 'support.revoked',
        requestId, previousRevision: expectedRevision, revision: filingRequestRevision, grantKind: grant.kind,
      });
    }
    const [granted] = await context.transaction.insert(filingRequestSupportGrant).values({
      filingRequestId, staffUserId, staffRevision: target.revision, kind,
      grantedByUserId: context.actor.userId, grantReason: reason,
    }).returning({ id: filingRequestSupportGrant.id });
    await context.transaction.insert(auditEvent).values({
      actorKind: 'user', actorUserId: context.actor.userId, actorSessionId: context.actor.sessionId,
      subjectUserId: staffUserId, filingRequestId, resourceId: granted.id, action: 'support.granted',
      requestId, previousRevision: expectedRevision, revision: filingRequestRevision, grantKind: kind,
    });
    return { grantId: granted.id, filingRequestRevision };
  });
}

export async function revokeSupport(headers: Headers, value: unknown): Promise<AssignmentReceipt> {
  const input = inputObject(value, ['filingRequestId', 'grantId', 'expectedFilingRequestRevision', 'reason', 'requestId']);
  const filingRequestId = uuid(input.filingRequestId);
  const grantId = uuid(input.grantId);
  const requestId = uuid(input.requestId);
  const expectedRevision = revision(input.expectedFilingRequestRevision);
  const reason = boundedText(input.reason, 1024);

  return withFilingRequest(headers, filingRequestId, { write: true, planAssignments: true, retainedGrantId: grantId }, async (context) => {
    requireManager(context);
    const [grant] = await context.transaction.select().from(filingRequestSupportGrant).where(and(
      eq(filingRequestSupportGrant.id, grantId), eq(filingRequestSupportGrant.filingRequestId, filingRequestId),
    ));
    if (!grant) accessDenied();
    const previous = await previousOperation(context, requestId);
    if (previous.length) {
      const saved = previous.length === 1 ? previous[0] : undefined;
      if (saved?.action !== 'support.revoked' || saved.resourceId !== grantId
        || saved.previousRevision !== expectedRevision || !saved.revision
        || grant.revocationReason !== reason) changed('REQUEST_KEY_REUSED');
      return { grantId, filingRequestRevision: saved.revision };
    }
    if (context.filing.revision !== expectedRevision || grant.revokedAt) changed();
    await context.assertLive();
    const filingRequestRevision = await advanceFilingRequest(context);
    await context.transaction.update(filingRequestSupportGrant).set({
      revokedAt: sql`clock_timestamp()`, revokedByUserId: context.actor.userId, revocationReason: reason,
    }).where(eq(filingRequestSupportGrant.id, grantId));
    await context.transaction.insert(auditEvent).values({
      actorKind: 'user', actorUserId: context.actor.userId, actorSessionId: context.actor.sessionId,
      subjectUserId: grant.staffUserId, filingRequestId, resourceId: grantId, action: 'support.revoked',
      requestId, previousRevision: expectedRevision, revision: filingRequestRevision, grantKind: grant.kind,
    });
    return { grantId, filingRequestRevision };
  });
}
