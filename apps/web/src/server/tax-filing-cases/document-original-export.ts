import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { and, eq, getTableColumns, sql, type SQL } from 'drizzle-orm';
import { taxFilingCaseDocumentVersion as version } from '../../database/tax-filing-case-document-safety';
import {
  taxFilingCaseDocumentOriginalExportAuthorization as authorization,
  taxFilingCaseDocumentOriginalExportCustody as custody,
  taxFilingCaseDocumentOriginalExportGrant as grant,
} from '../../database/tax-filing-case-document-original-export';
import { guidedIntakeMaximumReceipts, isGuidedDocumentReceipts, type GuidedDocumentReceipt } from '../../features/client-account/intake-contracts';
import { recheckSessionAccessWithProof } from '../authentication/session-access';
import { founderExportFreshnessSeconds } from '../authentication/session-policy';
import { withWorkspaceActor, type WorkspaceContext } from '../staff-workspace/access';
import { selectApplicationSessionPolicy } from '../staff-session/policy-selection';
import { canonicalGuidedJson, checkedFile, sameVersion } from './document-model';
import { documentSafetyPredicate, readDocumentSafety } from './document-safety';
import type { createIntakeDocumentStorage, IntakeMockStoredUpload } from './intake-document-storage';
import type { CustodyLocator } from './intake-s3-custody';
import { accessDenied, accountId, boundedText, inputObject, lockTaxFilingCase, uuid } from './transactions';

type Source = typeof version.$inferSelect;
type OriginalExportPolicy = Readonly<{ caseIds: readonly string[] }>;
type OriginalExportStorage = Pick<Awaited<ReturnType<typeof createIntakeDocumentStorage>>, 'readSealedOriginal'>;

const viewerInputKeys = ['taxFilingCaseId', 'expectedViewerUserId', 'expectedViewerSessionId'] as const;

function viewerInput(input: Record<string, unknown>) {
  return {
    taxFilingCaseId: uuid(input.taxFilingCaseId),
    expectedViewer: { userId: accountId(input.expectedViewerUserId), sessionId: accountId(input.expectedViewerSessionId) },
  };
}

function exportInput(value: unknown) {
  const input = inputObject(value, [...viewerInputKeys, 'versionId', 'purpose', 'reason']);
  return {
    ...viewerInput(input),
    versionId: uuid(input.versionId),
    purpose: boundedText(input.purpose, 80).trim(),
    reason: boundedText(input.reason, 1024).trim(),
  };
}

type ExportInput = ReturnType<typeof exportInput>;

function activeGrants(caseId: string, userId: string, membershipRevision: number) {
  return and(eq(grant.taxFilingCaseId, caseId), eq(grant.userId, userId), eq(grant.membershipRevision, membershipRevision),
    sql`${grant.revokedAt} IS NULL AND ${grant.grantedAt} <= clock_timestamp() AND ${grant.expiresAt} > clock_timestamp()`);
}

function exportableCustody(caseId: string, versionId: string, revision?: number) {
  return and(eq(custody.taxFilingCaseId, caseId), eq(custody.versionId, versionId), eq(custody.retained, true),
    eq(custody.holdBlocksExport, false), revision === undefined ? undefined : eq(custody.revision, revision));
}

function exactDocument(source: Source | undefined): GuidedDocumentReceipt {
  const metadata = source?.sourceMetadata;
  if (!source || !metadata || typeof metadata !== 'object' || !('document' in metadata)) accessDenied();
  const files = [metadata.document];
  if (!isGuidedDocumentReceipts(files) || !sameVersion(source, source.taxFilingCaseId, files[0])) accessDenied();
  return checkedFile(files[0]);
}

async function admitExport(context: WorkspaceContext, input: ExportInput) {
  const { transaction, binding, membership } = context;
  if (!membership || membership.role !== 'admin' || membership.userId !== binding.userId) accessDenied();
  await lockTaxFilingCase(transaction, input.taxFilingCaseId, false);
  const grantFilter = and(activeGrants(input.taxFilingCaseId, binding.userId, membership.revision),
    eq(grant.versionId, input.versionId), eq(grant.purpose, input.purpose));
  const grants = await transaction.select({ id: grant.id }).from(grant).where(grantFilter).limit(2);
  if (grants.length !== 1) accessDenied();
  const grantId = grants[0].id;
  const [selection] = await transaction.select({ source: getTableColumns(version), custodyRevision: custody.revision }).from(version)
    .innerJoin(custody, and(eq(custody.taxFilingCaseId, version.taxFilingCaseId), eq(custody.versionId, version.id)))
    .where(exportableCustody(input.taxFilingCaseId, input.versionId));
  if (!selection) accessDenied();
  const { source, custodyRevision } = selection;
  const file = exactDocument(source);
  // exactDocument checks the immutable binding, including any provider locator.
  const metadata = source.sourceMetadata as { custody?: CustodyLocator; spousePersonBindingHash: string | null; replacesVersionId: string | null };
  const [safety] = await readDocumentSafety(transaction, input.taxFilingCaseId, [file]);
  if (!safety || safety.current !== true || safety.status !== 'safe' || !safety.preview) accessDenied();
  const retention = exportableCustody(input.taxFilingCaseId, input.versionId, custodyRevision);
  const access = await recheckSessionAccessWithProof(transaction, binding,
    { policy: selectApplicationSessionPolicy, action: 'founder-original-export' });
  const verifiedAt = access.proof?.verifiedAt;
  if (!verifiedAt || !access.status.signInId || access.status.policy !== 'admin') accessDenied();
  const freshUntil = new Date(verifiedAt.getTime() + founderExportFreshnessSeconds * 1000);
  const predicate = sql<boolean>`EXISTS (SELECT 1 FROM ${grant} WHERE ${grant.id} = ${grantId} AND ${grantFilter})
    AND (${documentSafetyPredicate(input.taxFilingCaseId, file, safety)})
    AND EXISTS (SELECT 1 FROM ${custody} WHERE ${retention})
    AND ${verifiedAt.toISOString()}::timestamptz <= clock_timestamp()
    AND ${freshUntil.toISOString()}::timestamptz >= clock_timestamp()`;
  const pin = canonicalGuidedJson({ grantId, custodyRevision, membershipRevision: membership.revision, signInId: access.status.signInId,
    verifiedAt: verifiedAt.toISOString(), source, safety });
  return { grantId, source, file, metadata, predicate, pin, membershipRevision: membership.revision };
}

/** Options expose only current exact grants and eligible sources. Fresh
 * verification is checked when bytes are requested. */
export async function readOriginalDocumentExportOptions(headers: Headers, value: unknown, policy: OriginalExportPolicy) {
  const { taxFilingCaseId, expectedViewer } = viewerInput(inputObject(value, viewerInputKeys));
  if (!policy.caseIds.includes(taxFilingCaseId)) accessDenied();
  let completion: SQL<boolean> | undefined;
  return withWorkspaceActor(headers, { admin: true, expectedViewer, completionCheck() {
    if (!completion) accessDenied();
    return Promise.resolve(completion);
  } }, async ({ transaction, binding, membership }) => {
    if (!membership || membership.role !== 'admin' || membership.userId !== binding.userId) accessDenied();
    await lockTaxFilingCase(transaction, taxFilingCaseId, false);
    const active = activeGrants(taxFilingCaseId, binding.userId, membership.revision);
    const options = await transaction.select({ grantId: grant.id, purpose: grant.purpose,
      source: getTableColumns(version), custodyRevision: custody.revision }).from(grant)
      .innerJoin(version, and(eq(version.taxFilingCaseId, grant.taxFilingCaseId), eq(version.id, grant.versionId)))
      .innerJoin(custody, and(eq(custody.taxFilingCaseId, version.taxFilingCaseId), eq(custody.versionId, version.id),
        eq(custody.retained, true), eq(custody.holdBlocksExport, false)))
      .where(active).orderBy(grant.versionId, grant.purpose).limit(guidedIntakeMaximumReceipts);
    const documents = new Map(options.map(({ source }) => [source.id, exactDocument(source)]));
    const safety = await readDocumentSafety(transaction, taxFilingCaseId, [...documents.values()]);
    const byVersion = new Map(safety.map(state => [state.versionId, state]));
    const files = new Map<string, string[]>();
    const checks: SQL<boolean>[] = [];
    for (const option of options) {
      const versionId = option.source.id, document = documents.get(versionId), state = byVersion.get(versionId);
      if (!document || state?.status !== 'safe' || state.current !== true || !state.preview) continue;
      const purposes = files.get(versionId) ?? [];
      purposes.push(option.purpose);
      files.set(versionId, purposes);
      checks.push(sql<boolean>`EXISTS (SELECT 1 FROM ${grant}
        WHERE ${grant.id} = ${option.grantId} AND ${active}
          AND ${grant.versionId} = ${versionId} AND ${grant.purpose} = ${option.purpose})
        AND EXISTS (SELECT 1 FROM ${custody} WHERE ${exportableCustody(taxFilingCaseId, versionId, option.custodyRevision)})
        AND (${documentSafetyPredicate(taxFilingCaseId, document, state)})`);
    }
    completion = sql<boolean>`${and(...checks) ?? sql`true`}`;
    return { taxFilingCaseId, viewer: { userId: binding.userId, sessionId: binding.sessionId },
      files: [...files].map(([versionId, purposes]) => ({ versionId, purposes })) };
  });
}

function matchesStoredOriginal(stored: IntakeMockStoredUpload, admitted: Awaited<ReturnType<typeof admitExport>>) {
  const { file, source, metadata } = admitted;
  return stored.taxFilingCaseId === source.taxFilingCaseId && stored.userId === source.uploaderUserId
    && stored.uploadRequestId === source.storageReference
    && canonicalGuidedJson(stored.documentReceipt) === canonicalGuidedJson(file)
    && canonicalGuidedJson(stored.custody ?? null) === canonicalGuidedJson(metadata.custody ?? null)
    && (stored.spousePersonBindingHash ?? null) === metadata.spousePersonBindingHash
    && (stored.replacesVersionId ?? null) === metadata.replacesVersionId
    && Buffer.isBuffer(stored.bytes) && stored.bytes.length === source.sizeBytes
    && createHash('sha256').update(stored.bytes).digest('hex') === source.sha256;
}

/** A caller must separately select a supported practice case and verified
 * private storage before exposing this service. Each
 * response is authorized and recorded after the exact sealed storage read. */
export async function authorizeOriginalDocumentExport(headers: Headers, value: unknown, policy: OriginalExportPolicy,
  storage: OriginalExportStorage, signal: AbortSignal) {
  const input = exportInput(value);
  if (!policy.caseIds.includes(input.taxFilingCaseId)) accessDenied();
  signal.throwIfAborted();
  const options = { admin: true, expectedViewer: input.expectedViewer };
  let completion: SQL<boolean> | undefined;
  const completionCheck = () => {
    signal.throwIfAborted();
    if (!completion) accessDenied();
    return Promise.resolve(completion);
  };
  const before = await withWorkspaceActor(headers, { ...options, completionCheck }, async context => {
    const admitted = await admitExport(context, input);
    completion = admitted.predicate;
    return admitted;
  });
  signal.throwIfAborted();
  const stored = await storage.readSealedOriginal(before.source.storageReference,
    { taxFilingCaseId: input.taxFilingCaseId, userId: before.source.uploaderUserId,
      documentReceipt: before.file, custody: before.metadata.custody });
  let authorized = false;
  try {
    signal.throwIfAborted();
    if (!matchesStoredOriginal(stored, before)) accessDenied();
    completion = undefined;
    const id = await withWorkspaceActor(headers, { ...options, write: true, completionCheck }, async context => {
      const after = await admitExport(context, input);
      if (after.pin !== before.pin) accessDenied();
      signal.throwIfAborted();
      const exportId = randomUUID();
      await context.transaction.insert(authorization).values({ id: exportId, grantId: after.grantId,
        taxFilingCaseId: input.taxFilingCaseId, versionId: input.versionId, userId: context.binding.userId,
        membershipRevision: after.membershipRevision, actorSessionId: context.binding.sessionId, purpose: input.purpose,
        reason: input.reason, sourceSha256: after.source.sha256 });
      completion = after.predicate;
      return exportId;
    });
    signal.throwIfAborted();
    authorized = true;
    return { authorizationId: id, bytes: stored.bytes, contentType: before.source.contentType };
  } finally {
    if (!authorized && Buffer.isBuffer(stored.bytes)) stored.bytes.fill(0);
  }
}
