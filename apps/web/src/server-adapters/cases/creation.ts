import 'server-only';

import { and, eq, isNull } from 'drizzle-orm';
import { auditEvent } from '../../database/audit';
import { caseClientAccess, filingCase } from '../../database/cases';
import { resolveCurrentSession } from '../authentication/current-session';
import { getDatabase } from '../database';
import { accessDenied, caseOperationFailed, changed, inputObject, invalidInput, lockActor, uuid } from './context';

// Draft initialization for the current account only. No represented taxpayer,
// spouse, document, preparer or signing authority is inferred from creation.
export async function createCase(headers: Headers, value: unknown) {
  const input = inputObject(value, ['taxYear', 'serviceCode', 'creationRequestId']);
  const taxYear = input.taxYear;
  const serviceCode = 'individual_return';
  if (typeof taxYear !== 'number' || !Number.isInteger(taxYear) || taxYear < 1900 || taxYear > 9999
    || input.serviceCode !== serviceCode) invalidInput();
  const creationRequestId = uuid(input.creationRequestId);

  try {
    const binding = await resolveCurrentSession(headers);
    return await getDatabase().transaction(async (transaction) => {
      const { actor, assertLive } = await lockActor(transaction, binding);
      const [created] = await transaction.insert(filingCase).values({
        taxYear, serviceCode, createdByUserId: actor.userId, creationRequestId,
      }).onConflictDoNothing({ target: [filingCase.createdByUserId, filingCase.creationRequestId] })
        .returning({ id: filingCase.id });

      // The unique key coordinates simultaneous retries. On a conflict this
      // statement gets a fresh READ COMMITTED snapshot after the insert wait.
      const [filing] = await transaction.select({
        id: filingCase.id, taxYear: filingCase.taxYear, serviceCode: filingCase.serviceCode,
        workflowState: filingCase.workflowState, revision: filingCase.revision,
      }).from(filingCase).where(and(
        eq(filingCase.createdByUserId, actor.userId), eq(filingCase.creationRequestId, creationRequestId),
      )).for('update');
      await assertLive();
      if (!filing) changed();

      let membershipRevision: number;
      if (created) {
        const [membership] = await transaction.insert(caseClientAccess).values({
          caseId: filing.id, userId: actor.userId, grantedByUserId: actor.userId,
        }).returning({ revision: caseClientAccess.revision });
        membershipRevision = membership.revision;
        await transaction.insert(auditEvent).values([
          { actorKind: 'user', actorUserId: actor.userId, actorSessionId: actor.sessionId,
            subjectUserId: actor.userId, caseId: filing.id, resourceId: filing.id,
            action: 'case.created', requestId: creationRequestId, revision: filing.revision },
          { actorKind: 'user', actorUserId: actor.userId, actorSessionId: actor.sessionId,
            subjectUserId: actor.userId, caseId: filing.id, action: 'client.granted',
            requestId: creationRequestId, revision: membershipRevision },
        ]);
      } else {
        const [membership] = await transaction.select({ revision: caseClientAccess.revision })
          .from(caseClientAccess).where(and(eq(caseClientAccess.caseId, filing.id),
            eq(caseClientAccess.userId, actor.userId), isNull(caseClientAccess.revokedAt)));
        // A retry is never a membership repair or reactivation operation.
        if (!membership) accessDenied();
        if (filing.taxYear !== taxYear || filing.serviceCode !== serviceCode) changed('REQUEST_KEY_REUSED');
        membershipRevision = membership.revision;
      }
      await assertLive();
      return { case: { id: filing.id, taxYear: filing.taxYear,
        workflowState: filing.workflowState, revision: filing.revision },
      access: { kind: 'client' as const, membershipRevision } };
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    caseOperationFailed(error);
  }
}
