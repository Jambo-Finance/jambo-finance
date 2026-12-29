import 'server-only';

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { APIError } from 'better-auth/api';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { getAuthenticationOrigin } from '../../configuration/authentication-access';
import { auditEvent } from '../../database/audit-events';
import { user } from '../../database/authentication';
import { taxFilingCaseGuidedIntake, taxFilingCaseGuidedIntakeCommand } from '../../database/tax-filing-case-guided-intake';
import { taxFilingCaseIntakeCommand } from '../../database/tax-filing-case-intake';
import { taxFilingCase, taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import { currentGuidedQuestionnaireVersion } from '../../features/client-account/intake-contracts';
import { isUuidV4 } from '../../lib/route-identifiers';
import { resolveCurrentSession } from '../authentication/current-session';
import { lockDashboardSessionAccess } from '../authentication/session-access';
import { getDatabase } from '../database';
import { createIntakeDocumentSafetyService, documentSafetyPolicy } from './document-safety';
import { lockIntakeAccount } from './intake';
import { createIntakeCaseRuntime, getConfiguredIntakeMockCaseIds, getIntakeMockConfiguration,
  getIntakeMockRuntime } from './intake-mock-runtime';

const processorProfileSha256 = '31ff1d316c193bf0b52f97a6b6f3177e74d1e88203a546f46c042c0369d616ab';
type DocumentRuntimeOptions = Readonly<{ processorProfilePath: string; processorProfileSha256?: string; root: string;
  storage: Parameters<typeof createIntakeCaseRuntime>[1] }>;
type CaseDocumentScope = Readonly<{ caseId: string; clientUserId: string; clientAccessRevision: number }>;
type IntakeReadinessReader = NonNullable<Parameters<typeof createIntakeCaseRuntime>[2]['readReadiness']>;
export type IntakeCaseDocumentRuntime = ReturnType<typeof createIntakeCaseRuntime>;

function unavailable(): never {
  throw new APIError('SERVICE_UNAVAILABLE', { code: 'INTAKE_UNAVAILABLE' });
}
function forbidden(): never { throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' }); }
const exactUuid = (value: string) => typeof value === 'string' && isUuidV4(value) && value === value.toLowerCase();

async function assertPinnedProcessorProfile(path: string, expectedSha256 = processorProfileSha256) {
  if (!path || !isAbsolute(path) || path.includes('\0') || !/^[0-9a-f]{64}$/.test(expectedSha256)) unavailable();
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const state = await file.stat();
      if (!state.isFile() || state.size < 1 || state.size > 2_097_152) unavailable();
      const bytes = await file.readFile();
      if (bytes.length !== state.size || createHash('sha256').update(bytes).digest('hex') !== expectedSha256) unavailable();
      return bytes;
    } finally { await file.close(); }
  } catch { unavailable(); }
}

/** An explicit server caller supplies custody, the native Case grant and its
 * readiness reader. This composition has no environment or route activation. */
export async function createCheckedCaseDocumentRuntime({ processorProfilePath, root, storage, scope, versions,
  readReadiness }: DocumentRuntimeOptions & Readonly<{
    scope: CaseDocumentScope;
    versions: Readonly<{ ruleSetVersionId: string; taxSlayerMappingVersionId: string }>;
    readReadiness: IntakeReadinessReader;
  }>) {
  const { caseId, clientUserId, clientAccessRevision } = scope;
  const { ruleSetVersionId, taxSlayerMappingVersionId } = versions;
  if (!isAbsolute(root) || root.includes('\0') || ![caseId, ruleSetVersionId, taxSlayerMappingVersionId]
    .every(exactUuid)
    || typeof clientUserId !== 'string' || !clientUserId.trim() || clientUserId !== clientUserId.trim() || clientUserId.length > 256
    || !Number.isSafeInteger(clientAccessRevision) || clientAccessRevision < 1 || clientAccessRevision > 2_147_483_647
    || typeof readReadiness !== 'function' || !storage || storage.cloudCustody && !storage.usesCloudCustody(caseId)) unavailable();
  await assertPinnedProcessorProfile(processorProfilePath);
  return bindDocumentRuntime(Object.freeze({ root, caseIds: Object.freeze([caseId]),
    ruleSetVersionId, taxSlayerMappingVersionId }), storage, { caseId, clientUserId, clientAccessRevision }, readReadiness);
}

/** Opt in one saved primary W-2. No draft, practice setting or incoming
 * request can select the case, approval or custody for this correction. */
export async function createJointReplacementRuntime({ processorProfilePath, processorProfileSha256: pin,
  root, storage, scope: owner, profile, wakeAfterCommit = false }: DocumentRuntimeOptions & Readonly<{
    wakeAfterCommit?: boolean;
    scope: CaseDocumentScope & { submissionId: string; sourceId: string; documentVersionId: string };
    profile: import('./ordinary-intake-review-runtime').OrdinaryIntakeReleaseProfile;
  }>) {
  const { caseId, submissionId, sourceId, documentVersionId, clientUserId, clientAccessRevision } = owner;
  if (![caseId, submissionId, sourceId, documentVersionId].every(exactUuid)
    || !clientUserId?.trim() || !Number.isSafeInteger(clientAccessRevision) || clientAccessRevision < 1
    || !isAbsolute(root) || root.includes('\0') || !storage || storage.cloudCustody && !storage.usesCloudCustody(caseId)) unavailable();
  await assertPinnedProcessorProfile(processorProfilePath, pin);
  const { createOrdinaryReplacementReview } = await import('./ordinary-intake-review-runtime');
  const { ordinaryReplacementAuthority } = await import('./ordinary-intake-authority');
  const review = createOrdinaryReplacementReview(profile);
  const { approvalId } = profile;
  const scope = Object.freeze({ taxFilingCaseId: caseId, submissionId, sourceId, documentVersionId });
  const documents = bindDocumentRuntime({ root, caseIds: [caseId] }, storage, { caseId, clientUserId, clientAccessRevision },
    undefined, wakeAfterCommit);
  return Object.freeze({ scope, approvalId, documents, review,
    authority: (phase: 'requested' | 'uploaded' | 'sent', requestId?: string, childId?: string) =>
      ordinaryReplacementAuthority(approvalId, scope, phase, requestId, childId) });
}
export type JointReplacementRuntime = Awaited<ReturnType<typeof createJointReplacementRuntime>>
  & Readonly<{ documentWakeSocketPath?: string }>;

// The local preparation pilot has already verified the private database directory.
// A missing listener leaves the committed job for the worker's recovery sweep.
async function localReplacementWakeSocket(storageRoot: string) {
  const path = `${dirname(storageRoot)}/doc-wake.sock`;
  if (process.env.JAMBO_DOCUMENT_WAKE_SOCKET_PATH !== path || process.env.MAIL_WAKE_SOCKET_PATH === path) return;
  const socket = await lstat(path).catch(() => undefined);
  if (socket?.isSocket() && socket.uid === process.getuid?.() && (socket.mode & 0o077) === 0) return path;
}

/** Resolve only the server-selected parent. Never grant access from these
 * settings. The owning handlers still check each actor and current evidence. */
export async function getLocalJointReplacementRuntime(origin: string, caseId?: string) {
  if (!process.env.JAMBO_LOCAL_JOINT_W2_REPLACEMENT) return;
  const { getLocalJointReplacementSettings } = await import('./staff-intake-submission-policy');
  const local = getLocalJointReplacementSettings(origin);
  if (!local || caseId !== undefined && caseId !== local.selection.taxFilingCaseId) return;
  const { approvalId, processorProfilePath, processorProfileSha256, ...scope } = local.selection;
  const { readCurrentOrdinaryIntakeApproval, readJointReplacementOwner, originalJointAuthority } =
    await import('./ordinary-intake-authority');
  const { readOrdinaryIntakeReleaseProfile } = await import('./ordinary-intake-review-runtime');
  const { digest } = await import('./document-model');
  const selected = await getDatabase().transaction(async transaction => {
    const current = await readCurrentOrdinaryIntakeApproval(transaction, approvalId);
    const profile = readOrdinaryIntakeReleaseProfile(current?.profile);
    if (!current || !profile || profile.approvalId !== approvalId || profile.approvalRevision !== current.revision
      || digest(profile) !== current.profileSha256) return;
    const owner = await readJointReplacementOwner(transaction, approvalId, scope);
    if (owner) return { profile, owner };
  });
  if (!selected) return;
  const { createIntakeDocumentStorage } = await import('./intake-document-storage');
  const storage = await createIntakeDocumentStorage(local.storageRoot);
  const runtime = await createJointReplacementRuntime({ root: local.storageRoot, processorProfilePath, processorProfileSha256,
    storage, profile: selected.profile, wakeAfterCommit: true, scope: { ...scope, ...selected.owner, caseId: scope.taxFilingCaseId } });
  const ordinaryPickup: import('./preparation-pickup').OrdinaryPreparationPickupPolicy = {
    approvalId, currentCaseAuthority: (_tx, id, submissionId) => id === scope.taxFilingCaseId && submissionId === scope.submissionId
      ? originalJointAuthority(approvalId, scope) : sql<boolean>`false`,
  };
  const preview = Object.freeze({ readDerivative: storage.readDerivative });
  const documentWakeSocketPath = await localReplacementWakeSocket(local.storageRoot);
  return Object.freeze({ ...runtime, ordinaryPickup, getOrdinaryPreviewStorage: async () => preview,
    ...(documentWakeSocketPath ? { documentWakeSocketPath } : {}) });
}

function currentCaseOwner({ caseId, clientUserId, clientAccessRevision }: CaseDocumentScope) {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${taxFilingCase}
    JOIN ${taxFilingCaseClientAccess} ON ${taxFilingCaseClientAccess.taxFilingCaseId} = ${taxFilingCase.id}
    JOIN ${user} ON ${user.id} = ${taxFilingCaseClientAccess.userId}
    WHERE ${taxFilingCase.id} = ${caseId} AND ${taxFilingCase.createdByUserId} = ${clientUserId}
      AND ${taxFilingCaseClientAccess.userId} = ${clientUserId}
      AND ${taxFilingCaseClientAccess.revision} = ${clientAccessRevision}
      AND ${taxFilingCaseClientAccess.revokedAt} IS NULL AND ${user.emailVerified} = true)`;
}

function bindDocumentRuntime<Config extends Parameters<typeof createIntakeCaseRuntime>[0]>(configuration: Config,
  storage: DocumentRuntimeOptions['storage'], scope: CaseDocumentScope, readReadiness?: IntakeReadinessReader,
  wakeAfterCommit = false) {
  const { caseId, clientUserId } = scope;
  const caseAccess = currentCaseOwner(scope);
  const accessPredicate = ({ taxFilingCaseId, userId }: { taxFilingCaseId: string; userId: string }) =>
    taxFilingCaseId === caseId && userId === clientUserId ? caseAccess : sql<boolean>`false`;
  return createIntakeCaseRuntime(configuration, storage, {
    accessPredicate, ...(readReadiness ? { readReadiness } : {}),
    async assertCase({ transaction, ...binding }) {
      const result = await transaction.execute<{ admitted: boolean }>(sql`SELECT ${accessPredicate(binding)} AS admitted`);
      if (result.rows[0]?.admitted !== true) forbidden();
    },
  }, createIntakeDocumentSafetyService({ wakeAfterCommit, processingStoreId: storage.processingStoreId }));
}

/** The owning server installs an explicit custody and processor. Case scope
 * comes from the active native session and the current saved owner grant. */
export async function createOrdinaryDraftDocumentRuntime({ processorProfilePath, processorProfileSha256: expectedSha256,
  root, storage, reservedPracticeCaseIds, wakeAfterCommit, hostedDraftId }:
  DocumentRuntimeOptions & Readonly<{ reservedPracticeCaseIds: readonly string[]; wakeAfterCommit?: true; hostedDraftId?: string }>) {
  if (!isAbsolute(root) || root.includes('\0') || !storage || !reservedPracticeCaseIds.every(exactUuid)) unavailable();
  const reserved = new Set([...reservedPracticeCaseIds, ...(getConfiguredIntakeMockCaseIds() ?? [])]);
  const bytes = await assertPinnedProcessorProfile(processorProfilePath, expectedSha256);
  let validUntil = Infinity;
  if (hostedDraftId !== undefined) {
    if (!exactUuid(hostedDraftId) || reserved.has(hostedDraftId) || !wakeAfterCommit
      || !expectedSha256 || !storage.cloudCustody || !storage.processingStoreId || !storage.usesCloudCustody(hostedDraftId)) unavailable();
    const { signatures } = JSON.parse(bytes.toString('utf8'));
    const now = Date.now();
    for (const date of [signatures?.publishedAt, signatures?.verifiedAt]) {
      const time = Date.parse(date);
      if (!Number.isFinite(time) || time > now) unavailable();
      validUntil = Math.min(validUntil, time + documentSafetyPolicy.maximumEvidenceHours * 3_600_000);
    }
    if (now >= validUntil) unavailable();
  }
  return Object.freeze({
    previewStorage: hostedDraftId ? undefined : Object.freeze({ readDerivative: storage.readDerivative }),
    requestedFileStorage(caseId: string) {
      if (hostedDraftId || !exactUuid(caseId) || reserved.has(caseId) || !storage.usesCloudCustody(caseId)) return;
      return Object.freeze({ usesCloudCustody: storage.usesCloudCustody, readDerivative: storage.readDerivative,
        stageReceive: storage.stageReceive, stageRetry: storage.stageRetry, receive: storage.receive, retry: storage.retry });
    },
    async forOwnDraft(headers: Headers, caseId: string, signal?: AbortSignal) {
      if (hostedDraftId && caseId !== hostedDraftId) return null;
      if (Date.now() >= validUntil) unavailable();
      if (!exactUuid(caseId) || reserved.has(caseId) || storage.cloudCustody && !storage.usesCloudCustody(caseId)) return null;
      signal?.throwIfAborted();
      const binding = await resolveCurrentSession(headers);
      const scope = await getDatabase().transaction(async transaction => {
        await lockIntakeAccount(transaction, binding, false);
        const { assertCurrent } = await lockDashboardSessionAccess(transaction, binding);
        if (!assertCurrent) forbidden();
        const { userId } = binding;
        const command = taxFilingCaseIntakeCommand, guidedCommand = taxFilingCaseGuidedIntakeCommand;
        const questionnaireVersion = String(currentGuidedQuestionnaireVersion);
        const editableDraft = and(eq(taxFilingCase.id, caseId), eq(taxFilingCase.workflowState, 'DRAFT'),
          eq(taxFilingCase.taxYear, 2026), eq(taxFilingCase.serviceCode, 'individual_return'),
          sql`${taxFilingCaseGuidedIntake.guidedAnswers}->>'questionnaireVersion' = ${questionnaireVersion}`);
        const createdByIntake = sql<boolean>`EXISTS (SELECT 1 FROM ${command}
          JOIN ${guidedCommand} ON ${guidedCommand.actorUserId} = ${command.actorUserId}
            AND ${guidedCommand.requestId} = ${command.requestId}
          JOIN ${auditEvent} ON ${auditEvent.actorUserId} = ${command.actorUserId}
            AND ${auditEvent.requestId} = ${command.requestId}
            AND ${auditEvent.taxFilingCaseId} = ${command.taxFilingCaseId}
          WHERE ${command.taxFilingCaseId} = ${caseId} AND ${command.actorUserId} = ${userId}
            AND ${command.operation} = 'create-or-resume' AND ${command.resultRevision} = 1
            AND ${auditEvent.action} = 'intake.created' AND ${auditEvent.subjectUserId} = ${userId}
            AND ${guidedCommand.guidedAnswers}->>'questionnaireVersion' = ${questionnaireVersion})`;
        const access = taxFilingCaseClientAccess;
        const [grant] = await transaction.select({ revision: access.revision }).from(taxFilingCase)
          .innerJoin(access, and(eq(access.taxFilingCaseId, taxFilingCase.id), eq(access.userId, userId)))
          .innerJoin(user, and(eq(user.id, access.userId), eq(user.emailVerified, true)))
          .innerJoin(taxFilingCaseGuidedIntake, eq(taxFilingCaseGuidedIntake.taxFilingCaseId, taxFilingCase.id))
          .where(and(editableDraft, eq(taxFilingCase.createdByUserId, userId), isNull(access.revokedAt), createdByIntake))
          .limit(1).for('share', { of: taxFilingCase });
        signal?.throwIfAborted();
        const selected = grant ? { caseId, clientUserId: userId, clientAccessRevision: grant.revision } : null;
        await assertCurrent(selected ? sql<boolean>`(${currentCaseOwner(selected)}) AND EXISTS (
          SELECT 1 FROM ${taxFilingCase}
          JOIN ${taxFilingCaseGuidedIntake} ON ${taxFilingCaseGuidedIntake.taxFilingCaseId} = ${taxFilingCase.id}
          WHERE ${editableDraft})` : undefined);
        return selected;
      }, { isolationLevel: 'read committed' });
      signal?.throwIfAborted();
      if (!scope) return null;
      if (Date.now() >= validUntil) unavailable();
      const configuration = Object.freeze({ root, caseIds: Object.freeze([caseId]) });
      return { viewerUserId: scope.clientUserId,
        runtime: bindDocumentRuntime(configuration, storage, scope, undefined, wakeAfterCommit) };
    },
  });
}

let deployedDocuments: { settings: string; hostedDraftId?: string;
  runtime: ReturnType<typeof createOrdinaryDraftDocumentRuntime> } | undefined;

// Share only the client for this one storage configuration. Every request
// checks the signed profile, current invitation and viewer separately.
let spouseStorage: { settings: string; pending: ReturnType<typeof import('./intake-document-storage').createHostedReleaseIntakeDocumentStorage> } | undefined;

// The existing invitation is the only entry. Never hand this runtime to
// the owner, ordinary file-request, preparation or submission handlers.
export async function getHostedSpouseRuntime(origin: string | undefined, caseId: string, invitationId: string) {
  const { readHostedSpouseTarget } = await import('../../configuration/customer-release');
  const target = readHostedSpouseTarget(origin);
  if (!target || target.taxFilingCaseId !== caseId || target.invitationId !== invitationId) return;
  const { readIntakeDocumentDeployment, documentWakeSocketPath } = await import('../../configuration/intake-document-deployment');
  const settings = process.env.JAMBO_INTAKE_DOCUMENT_DEPLOYMENT;
  if (!settings) return;
  const profile = readIntakeDocumentDeployment(settings);
  if (!profile?.processorProfileSha256 || profile.root !== '/var/lib/jambo-finance-intake'
    || profile.processorProfilePath !== '/run/jambo-scanner-check/profile.json'
    || !profile.storage.bucket.startsWith('jambo-finance-leaseweb-test-')
    || !profile.storage.workloadRoleArn.endsWith(':role/jambo-finance-leaseweb-test-web')
    || process.env.JAMBO_DOCUMENT_WAKE_SOCKET_PATH !== documentWakeSocketPath
    || process.env.MAIL_WAKE_SOCKET_PATH === documentWakeSocketPath) unavailable();
  await assertPinnedProcessorProfile(profile.processorProfilePath, profile.processorProfileSha256);
  const { createHostedReleaseIntakeDocumentStorage } = await import('./intake-document-storage');
  if (spouseStorage?.settings !== settings) {
    const pending = createHostedReleaseIntakeDocumentStorage(profile.root, profile.storage);
    spouseStorage = { settings, pending };
    void pending.catch(() => { if (spouseStorage?.pending === pending) spouseStorage = undefined; });
  }
  const storage = await spouseStorage.pending;
  if (storage.processingStoreId !== target.hostedSpouseStoreId) unavailable();
  return createIntakeCaseRuntime({ root: profile.root, caseIds: [caseId] }, storage,
    { hostedSpouseOnly: true, developmentDraft: target, async assertCase() { forbidden(); } },
    createIntakeDocumentSafetyService({ wakeAfterCommit: true, processingStoreId: target.hostedSpouseStoreId }));
}

/** Release origin and database selection precede any provider construction.
 * The development website also requires its exact selected draft. */
export async function getOrdinaryIntakeDocumentRuntime(origin: string, caseId?: string) {
  const settings = process.env.JAMBO_INTAKE_DOCUMENT_DEPLOYMENT;
  if (!settings || origin !== getAuthenticationOrigin()) return;
  const [{ readCustomerReleaseStatus, readDevelopmentUploadTarget }, { readIntakeDocumentDeployment, documentWakeSocketPath }] = await Promise.all([
    import('../../configuration/customer-release'), import('../../configuration/intake-document-deployment'),
  ]);
  let hostedDraftId: string | undefined;
  if (process.env.JAMBO_DEVELOPMENT_UPLOAD_TARGET !== undefined) {
    hostedDraftId = readDevelopmentUploadTarget(origin)?.taxFilingCaseId;
    if (!hostedDraftId || hostedDraftId !== caseId) return;
  } else if (readCustomerReleaseStatus() !== 'ready') return;
  if (process.env.JAMBO_DOCUMENT_WAKE_SOCKET_PATH !== documentWakeSocketPath
    || process.env.MAIL_WAKE_SOCKET_PATH === documentWakeSocketPath) return;
  if (deployedDocuments?.settings === settings && deployedDocuments.hostedDraftId === hostedDraftId) return deployedDocuments.runtime;
  const profile = readIntakeDocumentDeployment(settings);
  if (!profile || process.platform === 'linux' && !profile.processorProfileSha256) return;
  if (hostedDraftId && (!profile.processorProfileSha256 || profile.root !== '/var/lib/jambo-finance-intake'
    || profile.processorProfilePath !== '/run/jambo-scanner-check/profile.json')) return;
  const runtime = (async () => {
    // Verify the pinned bytes before constructing any hosted credential provider.
    await assertPinnedProcessorProfile(profile.processorProfilePath, profile.processorProfileSha256);
    const { createHostedReleaseIntakeDocumentStorage } = await import('./intake-document-storage');
    const storage = await createHostedReleaseIntakeDocumentStorage(profile.root, profile.storage);
    return createOrdinaryDraftDocumentRuntime({ processorProfilePath: profile.processorProfilePath,
      processorProfileSha256: profile.processorProfileSha256, root: profile.root,
      storage, hostedDraftId, reservedPracticeCaseIds: getConfiguredIntakeMockCaseIds() ?? [], wakeAfterCommit: true });
  })();
  deployedDocuments = { settings, hostedDraftId, runtime };
  try { return await runtime; }
  catch {
    if (deployedDocuments?.runtime === runtime) deployedDocuments = undefined;
    return unavailable();
  }
}

/** Only for the protected Staff preview handler. The caller admits the exact
 * saved page in the database before and after accessing private custody. */
export async function getOrdinaryIntakePreviewStorage(origin: string) {
  return (await getOrdinaryIntakeDocumentRuntime(origin))?.previewStorage;
}

/** Call only after the private request service admits the named recipient and
 * exact slot. Submitted case files use deployed custody without reopening Intake. */
export async function getOrdinaryIntakeRequestedFileStorage(origin: string, caseId: string) {
  return (await getOrdinaryIntakeDocumentRuntime(origin))?.requestedFileStorage(caseId);
}

/** A server-owned, pinned processor profile selects the integrated development
 * capability. It supplies no request identity, permission or clean-file claim. */
export async function getIntakeDocumentRuntime() {
  const path = process.env.JAMBO_DOCUMENT_PROCESSOR_PROFILE;
  if (path === undefined) return getIntakeMockRuntime();
  if (!getAuthenticationOrigin() || !getIntakeMockConfiguration()
    || process.env.GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED !== 'false'
    || process.env.CASE_SUPPORT_QUEUE_NOTICE_ENABLED !== 'false'
    || process.env.CASE_EMAIL_REFERENCE_CAPTURE_ENABLED !== undefined
      && process.env.CASE_EMAIL_REFERENCE_CAPTURE_ENABLED !== 'false') unavailable();
  try {
    await assertPinnedProcessorProfile(path);
    return await getIntakeMockRuntime({ documentSafety: createIntakeDocumentSafetyService() });
  } catch { return unavailable(); }
}
