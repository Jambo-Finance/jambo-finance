import 'server-only';

import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { auditEvent } from '../../database/audit-events';
import { taxFilingCaseSupportGrant, taxFilingCase } from '../../database/tax-filing-cases';
import {
  accessDenied, accountId, boundedText, changed, handlesSupport,
  inputObject, invalidInput, requireManager, revision, uuid, withTaxFilingCase,
} from './transactions';
import type { TaxFilingCaseContext, TaxFilingCaseOperationPolicy } from './transactions';
import { canPickSupportStaff } from './support-team';
import { recordCaseSupportAssignment } from './staff-notices';

type SupportAssignmentReceipt = { grantId: string; taxFilingCaseRevision: number };

async function authorizeFounder(context: Pick<TaxFilingCaseContext, 'staff' | 'actor' | 'transaction'>) {
  if (!await canPickSupportStaff(context)) accessDenied();
}

async function previousOperation(context: TaxFilingCaseContext, requestId: string) {
  return context.transaction.select().from(auditEvent).where(and(
    eq(auditEvent.taxFilingCaseId, context.taxFilingCase.id), eq(auditEvent.actorUserId, context.actor.userId),
    eq(auditEvent.requestId, requestId), inArray(auditEvent.action, ['support.granted', 'support.revoked']),
  ));
}

async function advanceTaxFilingCase(context: TaxFilingCaseContext): Promise<number> {
  if (context.taxFilingCase.revision === 2147483647) changed('TAX_FILING_CASE_REVISION_LIMIT');
  const [updated] = await context.transaction.update(taxFilingCase).set({
    revision: sql`${taxFilingCase.revision} + 1`, updatedAt: sql`clock_timestamp()`,
  }).where(eq(taxFilingCase.id, context.taxFilingCase.id)).returning({ revision: taxFilingCase.revision });
  return updated.revision;
}

export async function assignSupport(headers: Headers, value: unknown, policy: TaxFilingCaseOperationPolicy = {}): Promise<SupportAssignmentReceipt> {
  const input = inputObject(value, ['taxFilingCaseId', 'staffUserId', 'kind', 'expectedTaxFilingCaseRevision', 'reason', 'requestId']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const staffUserId = accountId(input.staffUserId);
  const requestId = uuid(input.requestId);
  const expectedRevision = revision(input.expectedTaxFilingCaseRevision);
  const reason = boundedText(input.reason, 1024);
  if (input.kind !== 'primary' && input.kind !== 'escalation') invalidInput();
  const kind = input.kind;

  return withTaxFilingCase(headers, taxFilingCaseId, { ...policy, write: true, targetStaffUserId: staffUserId,
    includeSupportGrantOwners: true, authorizeManagement: authorizeFounder }, async (context) => {
    requireManager(context);
    if (!await canPickSupportStaff(context)) accessDenied();
    const target = context.staff.get(staffUserId);
    if (!handlesSupport(target)) accessDenied();
    // Authorization always precedes retry lookup, including founder eligibility.
    const previous = await previousOperation(context, requestId);
    if (previous.length) {
      const saved = previous.find((event) => event.action === 'support.granted');
      if (!saved?.resourceId || !saved.revision) changed('REQUEST_KEY_REUSED');
      const [grant] = await context.transaction.select().from(taxFilingCaseSupportGrant)
        .where(eq(taxFilingCaseSupportGrant.id, saved.resourceId));
      if (!grant || saved.previousRevision !== expectedRevision || grant.staffUserId !== staffUserId
        || grant.kind !== kind || grant.grantReason !== reason) changed('REQUEST_KEY_REUSED');
      return { grantId: grant.id, taxFilingCaseRevision: saved.revision };
    }
    if (context.taxFilingCase.revision !== expectedRevision) changed();
    const existing = await context.transaction.select().from(taxFilingCaseSupportGrant).where(and(
      eq(taxFilingCaseSupportGrant.taxFilingCaseId, taxFilingCaseId), isNull(taxFilingCaseSupportGrant.revokedAt),
    ));
    // Revoke stale primary/target slots before inserting. Historical grants are
    // never revived, even when a founder picks themselves up again.
    const replaced = existing.filter((grant) => grant.staffUserId === staffUserId
      || (kind === 'primary' && grant.kind === 'primary'));
    await context.assertSessionAccess();
    const taxFilingCaseRevision = await advanceTaxFilingCase(context);
    for (const grant of replaced) {
      await context.transaction.update(taxFilingCaseSupportGrant).set({
        revokedAt: sql`clock_timestamp()`, revokedByUserId: context.actor.userId, revocationReason: reason,
      }).where(eq(taxFilingCaseSupportGrant.id, grant.id));
      await context.transaction.insert(auditEvent).values({
        actorKind: 'user', actorUserId: context.actor.userId, actorSessionId: context.actor.sessionId,
        subjectUserId: grant.staffUserId, taxFilingCaseId, resourceId: grant.id, action: 'support.revoked',
        requestId, previousRevision: expectedRevision, revision: taxFilingCaseRevision, grantKind: grant.kind,
      });
    }
    const [granted] = await context.transaction.insert(taxFilingCaseSupportGrant).values({
      taxFilingCaseId, staffUserId, staffRevision: target.revision, kind,
      grantedByUserId: context.actor.userId, grantReason: reason,
    }).returning({ id: taxFilingCaseSupportGrant.id });
    await context.transaction.insert(auditEvent).values({
      actorKind: 'user', actorUserId: context.actor.userId, actorSessionId: context.actor.sessionId,
      subjectUserId: staffUserId, taxFilingCaseId, resourceId: granted.id, action: 'support.granted',
      requestId, previousRevision: expectedRevision, revision: taxFilingCaseRevision, grantKind: kind,
    });
    await recordCaseSupportAssignment(context, granted.id);
    return { grantId: granted.id, taxFilingCaseRevision };
  });
}

export async function revokeSupport(headers: Headers, value: unknown, policy: TaxFilingCaseOperationPolicy = {}): Promise<SupportAssignmentReceipt> {
  const input = inputObject(value, ['taxFilingCaseId', 'grantId', 'expectedTaxFilingCaseRevision', 'reason', 'requestId']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const grantId = uuid(input.grantId);
  const requestId = uuid(input.requestId);
  const expectedRevision = revision(input.expectedTaxFilingCaseRevision);
  const reason = boundedText(input.reason, 1024);

  return withTaxFilingCase(headers, taxFilingCaseId, { ...policy, write: true, includeSupportGrantOwners: true,
    retainedGrantId: grantId, authorizeManagement: authorizeFounder }, async (context) => {
    requireManager(context);
    if (!await canPickSupportStaff(context)) accessDenied();
    const [grant] = await context.transaction.select().from(taxFilingCaseSupportGrant).where(and(
      eq(taxFilingCaseSupportGrant.id, grantId), eq(taxFilingCaseSupportGrant.taxFilingCaseId, taxFilingCaseId),
    ));
    if (!grant) accessDenied();
    const previous = await previousOperation(context, requestId);
    if (previous.length) {
      const saved = previous.length === 1 ? previous[0] : undefined;
      if (saved?.action !== 'support.revoked' || saved.resourceId !== grantId
        || saved.previousRevision !== expectedRevision || !saved.revision
        || grant.revocationReason !== reason) changed('REQUEST_KEY_REUSED');
      return { grantId, taxFilingCaseRevision: saved.revision };
    }
    if (context.taxFilingCase.revision !== expectedRevision || grant.revokedAt) changed();
    await context.assertSessionAccess();
    const taxFilingCaseRevision = await advanceTaxFilingCase(context);
    await context.transaction.update(taxFilingCaseSupportGrant).set({
      revokedAt: sql`clock_timestamp()`, revokedByUserId: context.actor.userId, revocationReason: reason,
    }).where(eq(taxFilingCaseSupportGrant.id, grantId));
    await context.transaction.insert(auditEvent).values({
      actorKind: 'user', actorUserId: context.actor.userId, actorSessionId: context.actor.sessionId,
      subjectUserId: grant.staffUserId, taxFilingCaseId, resourceId: grantId, action: 'support.revoked',
      requestId, previousRevision: expectedRevision, revision: taxFilingCaseRevision, grantKind: grant.kind,
    });
    return { grantId, taxFilingCaseRevision };
  });
}
