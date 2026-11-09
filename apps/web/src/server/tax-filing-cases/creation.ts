import 'server-only';

import { and, eq, isNull } from 'drizzle-orm';
import { auditEvent } from '../../database/audit-events';
import { taxFilingCaseClientAccess, taxFilingCase } from '../../database/tax-filing-cases';
import { resolveCurrentSession } from '../authentication/current-session';
import { getDatabase } from '../database';
import { accessDenied, taxFilingCaseOperationFailed, changed, inputObject, invalidInput, lockActor, uuid } from './transactions';
import type { TaxFilingCaseOperationPolicy } from './transactions';

// Draft initialization for the current account only. No represented taxpayer,
// spouse, document, preparer or signing authority is inferred from creation.
export async function createTaxFilingCase(headers: Headers, value: unknown, policy: TaxFilingCaseOperationPolicy = {}) {
  const input = inputObject(value, ['taxYear', 'serviceCode', 'creationRequestId']);
  const taxYear = input.taxYear;
  const serviceCode = 'individual_return';
  if (typeof taxYear !== 'number' || !Number.isInteger(taxYear) || taxYear < 1900 || taxYear > 9999
    || input.serviceCode !== serviceCode) invalidInput();
  const creationRequestId = uuid(input.creationRequestId);
  const requestPolicy = { recheckResourceAccess: policy.recheckResourceAccess };

  try {
    const binding = await resolveCurrentSession(headers);
    return await getDatabase().transaction(async (transaction) => {
      const { actor, assertSessionAccess } = await lockActor(transaction, binding, [], requestPolicy);
      const [created] = await transaction.insert(taxFilingCase).values({
        taxYear, serviceCode, createdByUserId: actor.userId, creationRequestId,
      }).onConflictDoNothing({ target: [taxFilingCase.createdByUserId, taxFilingCase.creationRequestId] })
        .returning({ id: taxFilingCase.id });

      // The unique key coordinates simultaneous retries. On a conflict this
      // statement gets a fresh READ COMMITTED snapshot after the insert wait.
      const [filing] = await transaction.select({
        id: taxFilingCase.id, taxYear: taxFilingCase.taxYear, serviceCode: taxFilingCase.serviceCode,
        workflowState: taxFilingCase.workflowState, revision: taxFilingCase.revision,
      }).from(taxFilingCase).where(and(
        eq(taxFilingCase.createdByUserId, actor.userId), eq(taxFilingCase.creationRequestId, creationRequestId),
      )).for('update');
      await assertSessionAccess();
      if (!filing) changed();

      let membershipRevision: number;
      if (created) {
        const [membership] = await transaction.insert(taxFilingCaseClientAccess).values({
          taxFilingCaseId: filing.id, userId: actor.userId, grantedByUserId: actor.userId,
        }).returning({ revision: taxFilingCaseClientAccess.revision });
        membershipRevision = membership.revision;
        await transaction.insert(auditEvent).values([
          { actorKind: 'user', actorUserId: actor.userId, actorSessionId: actor.sessionId,
            subjectUserId: actor.userId, taxFilingCaseId: filing.id, resourceId: filing.id,
            action: 'tax_filing_case.created', requestId: creationRequestId, revision: filing.revision },
          { actorKind: 'user', actorUserId: actor.userId, actorSessionId: actor.sessionId,
            subjectUserId: actor.userId, taxFilingCaseId: filing.id, action: 'client.granted',
            requestId: creationRequestId, revision: membershipRevision },
        ]);
      } else {
        const [membership] = await transaction.select({ revision: taxFilingCaseClientAccess.revision })
          .from(taxFilingCaseClientAccess).where(and(eq(taxFilingCaseClientAccess.taxFilingCaseId, filing.id),
            eq(taxFilingCaseClientAccess.userId, actor.userId), isNull(taxFilingCaseClientAccess.revokedAt)));
        // A retry is never a membership repair or reactivation operation.
        if (!membership) accessDenied();
        if (filing.taxYear !== taxYear || filing.serviceCode !== serviceCode) changed('REQUEST_KEY_REUSED');
        membershipRevision = membership.revision;
      }
      await assertSessionAccess();
      return { taxFilingCase: { id: filing.id, taxYear: filing.taxYear,
        workflowState: filing.workflowState, revision: filing.revision },
      access: { kind: 'client' as const, membershipRevision } };
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    taxFilingCaseOperationFailed(error);
  }
}
