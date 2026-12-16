import 'server-only';

import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  taxFilingCaseDocumentOriginalExportCustody as custody,
  taxFilingCaseDocumentOriginalExportGrant as grant,
} from '../../database/tax-filing-case-document-original-export';
import { taxFilingCaseDocumentVersion as version } from '../../database/tax-filing-case-document-safety';
import { accessDenied, accountId, boundedText, changed, invalidInput, lockTaxFilingCase, revision, uuid,
  type TaxFilingCaseTransaction } from './transactions';

type RecordOriginalExportCustodyInput = Readonly<{
  taxFilingCaseId: string;
  versionId: string;
  actorUserId: string;
  expectedRevision: number;
  retained: boolean;
  holdBlocksExport: boolean;
  reason: string;
}>;

type RevokeOriginalExportGrantInput = Readonly<{
  taxFilingCaseId: string;
  versionId: string;
  grantId: string;
  actorUserId: string;
  reason: string;
}>;

/** The trusted operator supplies the actor and transaction. The Case lock
 * serializes this decision with final export authorization. */
export async function recordOriginalExportCustody(transaction: TaxFilingCaseTransaction, input: RecordOriginalExportCustodyInput) {
  const taxFilingCaseId = uuid(input.taxFilingCaseId), versionId = uuid(input.versionId);
  const changedByUserId = accountId(input.actorUserId), reason = boundedText(input.reason, 1024);
  const expectedRevision = input.expectedRevision === 0 ? 0 : revision(input.expectedRevision);
  const { retained, holdBlocksExport } = input;
  if (typeof retained !== 'boolean' || typeof holdBlocksExport !== 'boolean') invalidInput();

  await lockTaxFilingCase(transaction, taxFilingCaseId, true);
  const [source] = await transaction.select({ id: version.id }).from(version)
    .where(and(eq(version.taxFilingCaseId, taxFilingCaseId), eq(version.id, versionId)));
  if (!source) accessDenied();

  const decision = { retained, holdBlocksExport, changedByUserId, reason };
  if (expectedRevision === 0) {
    const [created] = await transaction.insert(custody).values({ taxFilingCaseId, versionId, ...decision })
      .onConflictDoNothing({ target: [custody.taxFilingCaseId, custody.versionId] }).returning();
    if (!created) changed('DOCUMENT_EXPORT_CUSTODY_CHANGED');
    return created;
  }
  if (expectedRevision === 2147483647) changed('DOCUMENT_EXPORT_CUSTODY_CHANGED');
  const [updated] = await transaction.update(custody).set({ ...decision, revision: expectedRevision + 1,
    changedAt: sql`clock_timestamp()` }).where(and(eq(custody.taxFilingCaseId, taxFilingCaseId),
    eq(custody.versionId, versionId), eq(custody.revision, expectedRevision))).returning();
  if (!updated) changed('DOCUMENT_EXPORT_CUSTODY_CHANGED');
  return updated;
}

/** A repeat of the same revocation returns the original recorded decision. */
export async function revokeOriginalExportGrant(transaction: TaxFilingCaseTransaction, input: RevokeOriginalExportGrantInput) {
  const taxFilingCaseId = uuid(input.taxFilingCaseId), versionId = uuid(input.versionId), grantId = uuid(input.grantId);
  const actorUserId = accountId(input.actorUserId), reason = boundedText(input.reason, 1024);
  await lockTaxFilingCase(transaction, taxFilingCaseId, true);
  const scope = and(eq(grant.taxFilingCaseId, taxFilingCaseId), eq(grant.versionId, versionId), eq(grant.id, grantId));
  const receipt = { grantId: grant.id, taxFilingCaseId: grant.taxFilingCaseId, versionId: grant.versionId,
    revokedAt: grant.revokedAt, revokedByUserId: grant.revokedByUserId, revocationReason: grant.revocationReason };
  const [revoked] = await transaction.update(grant).set({ revokedAt: sql`clock_timestamp()`,
    revokedByUserId: actorUserId, revocationReason: reason }).where(and(scope, isNull(grant.revokedAt))).returning(receipt);
  if (revoked) return revoked;

  const [previous] = await transaction.select(receipt).from(grant).where(scope);
  if (!previous) accessDenied();
  if (!previous.revokedAt || previous.revokedByUserId !== actorUserId || previous.revocationReason !== reason) {
    changed('DOCUMENT_EXPORT_GRANT_CHANGED');
  }
  return previous;
}
