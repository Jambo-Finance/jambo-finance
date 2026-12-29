import 'server-only';

import { eq, sql } from 'drizzle-orm';
import { APIError } from 'better-auth/api';
import { user } from '../../database/authentication';
import { getAuthenticationOrigin, getLocalAuthenticationOrigin } from '../../configuration/authentication-access';
import { isGuidedDocumentReceipts, type GuidedDocumentReceipt, type IntakeRecord } from '../../features/client-account/intake-contracts';
import { getGuidedDocumentRequirements, isGuidedDocumentRequested, resolveGuidedIntakeReview,
  type GuidedIntakeReviewChecks } from '../../features/client-account/intake-review-model';
import { canonicalGuidedJson, createMockQuestionsOnlyGuidedIntakeAdapter, projectIntakeDocumentState,
  type MockIntakeReviewContext, type MockQuestionsOnlyGuidedIntakeOptions } from './intake-guided';
import { createIntakeMockStorage } from './intake-mock-storage';
import type { TaxFilingCaseTransaction } from './transactions';
import { assertMockSpouseUploadPermission, hasMockSpouseUploadPermission, mockSpousePersonBinding, readMockSpouseUploadAuthority } from './intake-spouse-permissions';

const identifier = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const mockClientEmail = 'codex+user1@placeq.com';
const secondPracticeClientEmails = new Set(['codex+user2@placeq.com', 'codex+user3@placeq.com']);
type Configuration = Readonly<{ root: string; caseIds: readonly string[]; ruleSetVersionId: string; taxSlayerMappingVersionId: string;
  /** This source composition is installed after the replacement migration. */
  replacementReceipts?: true;
  secondPractice?: Readonly<{ caseId: string; clientEmail: string }>;
}>;
type CaseRuntimeConfiguration = Omit<Configuration, 'ruleSetVersionId' | 'taxSlayerMappingVersionId'>
  & Partial<Pick<Configuration, 'ruleSetVersionId' | 'taxSlayerMappingVersionId'>>;

/** Trusted server composition only. Presence selects the exact-version safety
 * ledger; browser input, mock flags and stored receipts cannot supply it. */
export type IntakeDocumentSafetyService = Pick<typeof import('./document-safety'),
  'registerDocumentVersion' | 'readDocumentSafety' | 'readReplacementDocument' | 'assertDocumentWriteSlot'
  | 'assertDocumentSubject' | 'readDocumentDerivative' | 'documentSafetyPredicate'>;
type IntakeReviewReadiness = Pick<GuidedIntakeReviewChecks, 'identityApproved' | 'consentAccepted'>;
type IntakeDocumentAuthority = Pick<MockQuestionsOnlyGuidedIntakeOptions, 'assertCase' | 'accessPredicate'> & {
  developmentDraft?: MockQuestionsOnlyGuidedIntakeOptions['developmentDraft'];
  hostedSpouseOnly?: true;
  notifyDraftUpload?: (versionId: string, manual?: boolean) => Promise<boolean>;
  readReadiness?: (context: MockIntakeReviewContext) => Promise<IntakeReviewReadiness>;
};

/** A configured case remains reserved while the mock capability is suspended.
 * These server-owned identifiers grant no access or upload authority. */
export function getConfiguredIntakeMockCaseIds(environment = process.env): readonly string[] | undefined {
  const ids = environment.JAMBO_INTAKE_MOCK_CASE_IDS?.split(',');
  if (!ids?.length || ids.length > 10 || ids.some(id => !identifier.test(id)) || new Set(ids).size !== ids.length) return undefined;
  return Object.freeze(ids);
}

/** Explicit configuration never changes the database target, roles or Auth setup.
 * A public development demo uses normal account/case guards, not a fixture bridge. */
export function getIntakeMockConfiguration(environment = process.env): Configuration | undefined {
  if (environment.JAMBO_INTAKE_MOCK_ENABLED !== 'true'
    || environment.JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED !== 'true' || !getAuthenticationOrigin()) return undefined;
  const root = environment.JAMBO_INTAKE_MOCK_STORAGE_DIRECTORY;
  const caseIds = getConfiguredIntakeMockCaseIds(environment);
  const ruleSetVersionId = environment.JAMBO_INTAKE_MOCK_RULE_VERSION_ID;
  const taxSlayerMappingVersionId = environment.JAMBO_INTAKE_MOCK_MAPPING_VERSION_ID;
  if (!root?.startsWith('/') || root.includes('\0') || !caseIds
    || !ruleSetVersionId || !identifier.test(ruleSetVersionId)
    || !taxSlayerMappingVersionId || !identifier.test(taxSlayerMappingVersionId)) return undefined;
  const secondCaseId = environment.JAMBO_INTAKE_SECOND_PRACTICE_CASE_ID;
  const secondClientEmail = environment.JAMBO_INTAKE_SECOND_PRACTICE_CLIENT_EMAIL;
  let secondPractice: Configuration['secondPractice'];
  if (secondCaseId !== undefined || secondClientEmail !== undefined) {
    // The operator appends the new case so the existing first case keeps its Client.
    if (environment.NODE_ENV !== 'development' || !getLocalAuthenticationOrigin()
      || !secondCaseId || !secondClientEmail || !secondPracticeClientEmails.has(secondClientEmail)
      || caseIds.indexOf(secondCaseId) < 1 || caseIds.some(id => id !== id.toLowerCase())) return undefined;
    secondPractice = Object.freeze({ caseId: secondCaseId, clientEmail: secondClientEmail });
  }
  return Object.freeze({ root, caseIds: Object.freeze(caseIds), ruleSetVersionId, taxSlayerMappingVersionId,
    ...(secondPractice && { secondPractice }),
    ...(environment.JAMBO_INTAKE_REPLACEMENT_REQUESTS_ENABLED === 'true' ? { replacementReceipts: true as const } : {}) });
}

function configuredClientEmail(configuration: Configuration, caseId: string) {
  if (!configuration.caseIds.includes(caseId)) return undefined;
  const secondPractice = configuration.secondPractice;
  return secondPractice?.caseId === caseId ? secondPractice.clientEmail : mockClientEmail;
}

function unavailable(): never { throw new APIError('SERVICE_UNAVAILABLE', { code: 'INTAKE_UNAVAILABLE' }); }
function forbidden(): never { throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' }); }
function sameReceipt(first: GuidedDocumentReceipt, second: GuidedDocumentReceipt) {
  return first.versionId === second.versionId && first.receipt.documentId === second.receipt.documentId
    && first.receipt.sha256 === second.receipt.sha256 && first.receipt.sizeBytes === second.receipt.sizeBytes
    && first.kind === second.kind && first.owner === second.owner && first.uploadedBy === second.uploadedBy
    && first.formNumber === second.formNumber && first.part === second.part && first.caption === second.caption
    && first.contentType === second.contentType && first.source?.type === second.source?.type
    && first.source?.id === second.source?.id && first.source?.record === second.source?.record
    && first.source?.personId === second.source?.personId;
}

// Only the spouse's single current employer can request this hosted PDF.
export function hostedSpouseW2(intake: IntakeRecord, file: Record<string, unknown>) {
  const personId = intake.answers.guided?.joint?.spouseId;
  const employers = getGuidedDocumentRequirements(intake.answers)
    .filter(row => row.kind === 'w2' && row.source.personId === personId);
  return Boolean(personId) && employers.length === 1 && file.owner === 'spouse' && file.kind === 'w2'
    && file.contentType === 'application/pdf' && file.part === 'whole' && file.formNumber === 1 && file.caption === null
    && file.source !== null && typeof file.source === 'object'
    && canonicalGuidedJson(file.source) === canonicalGuidedJson(employers[0].source);
}

// Under the draft lock, admit only an acknowledged receipt. A pending file,
// original or preview cannot be obtained through this read.
export async function admittedHostedSpouseReceipt(transaction: TaxFilingCaseTransaction,
  target: NonNullable<IntakeDocumentAuthority['developmentDraft']>, intake: IntakeRecord,
  invitation?: { id: string; personBindingHash: string }) {
  const { hostedSpouseStoreId, spouseUserId, taxFilingCaseId } = target;
  const files = intake.documentReceipts?.filter(file => file.owner === 'spouse');
  if (!hostedSpouseStoreId || intake.taxFilingCaseId !== taxFilingCaseId || files?.length !== 1
    || files[0].uploadedBy !== 'spouse' || !hostedSpouseW2(intake, files[0])) unavailable();
  const { developmentDocumentAccess, currentDevelopmentInvitation } = await import('./intake-spouse-invitations');
  // The spouse's request already holds withDevelopmentSpouseDocuments.
  // The primary has to establish that same invitation independently.
  const access = invitation ? { personBindingHash: invitation.personBindingHash,
    predicate: currentDevelopmentInvitation(target, invitation.id) }
    : await developmentDocumentAccess(transaction, target, 'spouse');
  if (mockSpousePersonBinding(intake)?.personBindingHash !== access.personBindingHash) unavailable();
  const { readHostedSpouseReceipt } = await import('./document-safety');
  return readHostedSpouseReceipt(transaction, taxFilingCaseId, files[0], { hostedSpouseStoreId, spouseUserId }, access);
}

export async function getIntakeMockRuntime(options: Readonly<{ documentSafety?: IntakeDocumentSafetyService }
  & Pick<IntakeDocumentAuthority, 'developmentDraft' | 'notifyDraftUpload'>> = {}) {
  const configuration = getIntakeMockConfiguration();
  if (!configuration) return undefined;
  const storage = await createIntakeMockStorage(configuration.root);
  return createIntakeCaseRuntime(configuration, storage, {
    developmentDraft: options.developmentDraft, notifyDraftUpload: options.notifyDraftUpload,
    async assertCase({ taxFilingCaseId, userId, transaction }) {
      const clientEmail = configuredClientEmail(configuration, taxFilingCaseId);
      if (!clientEmail) forbidden();
      const [person] = await transaction.select({ email: user.email, emailVerified: user.emailVerified })
        .from(user).where(eq(user.id, userId));
      if (!person?.emailVerified || person.email.toLowerCase() !== clientEmail) forbidden();
    },
    accessPredicate({ taxFilingCaseId, userId }) {
      const clientEmail = configuredClientEmail(configuration, taxFilingCaseId);
      return clientEmail ? sql<boolean>`EXISTS (SELECT 1 FROM ${user} WHERE ${user.id} = ${userId}
        AND ${user.emailVerified} = true AND lower(${user.email}) = ${clientEmail})` : undefined;
    },
    async readReadiness() { return { identityApproved: true, consentAccepted: true }; },
  }, options.documentSafety);
}

/** Share the checked upload, receipt and review behavior across trusted
 * server compositions. The caller supplies its exact Case and readiness policy. */
export function createIntakeCaseRuntime<Config extends CaseRuntimeConfiguration>(
  configuration: Config, storage: Awaited<ReturnType<typeof createIntakeMockStorage>>,
  { assertCase, accessPredicate, readReadiness, developmentDraft, notifyDraftUpload, hostedSpouseOnly }: IntakeDocumentAuthority,
  documentSafety?: IntakeDocumentSafetyService) {
  if (developmentDraft && (!configuration.caseIds.includes(developmentDraft.taxFilingCaseId)
    || !documentSafety || storage.cloudCustody && !hostedSpouseOnly)) unavailable();
  if (hostedSpouseOnly) {
    if (hostedSpouseOnly !== true || !developmentDraft || !documentSafety || !storage.cloudCustody
      || configuration.caseIds.length !== 1 || !storage.usesCloudCustody(developmentDraft.taxFilingCaseId)
      || !developmentDraft.hostedSpouseStoreId || !/^s3-intake-[0-9a-f]{64}$/.test(developmentDraft.hostedSpouseStoreId)
      || storage.processingStoreId !== developmentDraft.hostedSpouseStoreId
      || !developmentDraft.primaryUserId || !developmentDraft.spouseUserId || developmentDraft.spouseUserId === developmentDraft.primaryUserId
      || configuration.ruleSetVersionId || configuration.taxSlayerMappingVersionId || configuration.replacementReceipts
      || configuration.secondPractice || readReadiness || notifyDraftUpload) unavailable();
    // recordDevelopmentSpouseUpload needs the selected draft and safety
    // predicate. The invitation check is its only admission path.
    const deny = async () => forbidden();
    const guided = createMockQuestionsOnlyGuidedIntakeAdapter({
      developmentDraft, documentSafetyPredicate: documentSafety.documentSafetyPredicate,
      assertCase: deny, accessPredicate: () => sql<boolean>`false`, resolveCompletedUpload: deny, resolveReview: deny,
    });
    return { configuration, storage, guided, documentSafety, listAdmittedStorage: deny, developmentDraft,
      hostedSpouseOnly, notifyDraftUpload: undefined };
  }
  const initialVersions = configuration.ruleSetVersionId && configuration.taxSlayerMappingVersionId && readReadiness
    ? { ruleSetVersionId: configuration.ruleSetVersionId, taxSlayerMappingVersionId: configuration.taxSlayerMappingVersionId }
    : undefined;
  async function listAdmittedStorage({ intake, userId, transaction }: {
    intake: Parameters<typeof projectIntakeDocumentState>[0]['intake']; userId: string; transaction: TaxFilingCaseTransaction;
  }) {
    const stored = await storage.listCase({ taxFilingCaseId: intake.taxFilingCaseId, userId }, intake.documentReceipts ?? []);
    if (developmentDraft?.taxFilingCaseId === intake.taxFilingCaseId && userId === developmentDraft.primaryUserId
      && intake.documentReceipts?.some(file => file.uploadedBy === 'spouse')) {
      // The primary only sees acknowledged receipt metadata. A spouse's private
      // pending files can only be recovered in that spouse's session.
      const acknowledged = new Set(intake.documentReceipts.filter(file => file.owner === 'spouse'
        && file.uploadedBy === 'spouse').map(file => file.versionId));
      const spouse = await storage.listCase({ taxFilingCaseId: intake.taxFilingCaseId, userId: developmentDraft.spouseUserId });
      const local = spouse.filter(row => acknowledged.has(row.documentReceipt.versionId));
      if (developmentDraft.hostedSpouseStoreId && local.length < acknowledged.size) {
        local.push(await admittedHostedSpouseReceipt(transaction, developmentDraft, intake));
      }
      return [...stored, ...local];
    }
    if (!storage.cloudCustody || !documentSafety) return stored;
    // Two cloud stages can finish before either reacquires Case UPDATE.
    // Retain their quarantine objects and local intent history, but never
    // let a losing unindexed candidate prevent the exact admitted package
    // from being read. This only filters a demonstrated current-slot clash.
    const indexed = new Set((intake.documentReceipts ?? []).map(file => file.versionId));
    const admitted = [];
    for (const row of stored) {
      if (row.custody && !indexed.has(row.documentReceipt.versionId) && isGuidedDocumentRequested(intake, row.documentReceipt)) {
        try {
          await documentSafety.assertDocumentWriteSlot(transaction, intake.taxFilingCaseId, row.documentReceipt.receipt.documentId, row.replacesVersionId);
        } catch (error) {
          if (error instanceof APIError && error.statusCode === 409 && error.body?.code === 'DOCUMENT_VERSION_CHANGED') continue;
          throw error;
        }
      }
      admitted.push(row);
    }
    return admitted;
  }
  const guided = createMockQuestionsOnlyGuidedIntakeAdapter({
    assertCase, accessPredicate, developmentDraft,
    documentSafetyPredicate: documentSafety?.documentSafetyPredicate,
    ...(initialVersions ? { initialVersions } : {}),
    resolveCompletedUpload: async ({ taxFilingCaseId, userId, uploadRequestId, intake, transaction }) => {
      // Own-case metadata access survives revocation; completion/retry authority
      // does not. The caller holds the case lock while this current check runs.
      const saved = await storage.readMetadata(uploadRequestId, { taxFilingCaseId, userId });
      if (saved.documentReceipt.owner === 'spouse') {
        if (!saved.documentReceipt.source?.personId || !saved.spousePersonBindingHash) unavailable();
        await assertMockSpouseUploadPermission(transaction, intake, userId, {
          spousePersonId: saved.documentReceipt.source.personId, personBindingHash: saved.spousePersonBindingHash }, developmentDraft);
      }
      if (documentSafety) await documentSafety.registerDocumentVersion(transaction, { taxFilingCaseId, uploaderUserId: userId, uploadRequestId,
        documentReceipt: saved.documentReceipt,
        ...(saved.custody ? { custody: saved.custody } : {}),
        ...(saved.spousePersonBindingHash ? { spousePersonBindingHash: saved.spousePersonBindingHash } : {}),
        ...(saved.replacesVersionId ? { replacesVersionId: saved.replacesVersionId } : {}) });
      return saved.documentReceipt;
    },
    readDocuments: async context => {
      if (!configuration.caseIds.includes(context.intake.taxFilingCaseId)) return;
      const { intake, userId, transaction } = context;
      const caseContext = { taxFilingCaseId: intake.taxFilingCaseId, userId, transaction };
      if (!context.scopeChecked) await assertCase(caseContext);
      const stored = await listAdmittedStorage({ intake, userId, transaction });
      const needsSpousePermission = stored.some(row => row.documentReceipt.owner === 'spouse')
        || getGuidedDocumentRequirements(intake.answers).some(requirement => Boolean(requirement.source.personId));
      const state = projectIntakeDocumentState({ intake, userId,
        stored,
        onBehalfAllowed: needsSpousePermission && await hasMockSpouseUploadPermission(transaction, intake, userId, developmentDraft),
        spouseBinding: mockSpousePersonBinding(intake) });
      if (!context.scopeChecked) await assertCase(caseContext);
      if (!state.complete) return undefined;
      return documentSafety ? { ...state.snapshot,
        safety: await documentSafety.readDocumentSafety(transaction, intake.taxFilingCaseId, state.snapshot.items, developmentDraft) } : state.snapshot;
    },
    ...(documentSafety ? { assertStaffReadPrintedDetailsSubject: async ({ intake, userId, transaction, document }) => {
      // A current-version pointer alone does not bind the represented spouse.
      // Reuse the recorded subject and current on-behalf grant, including the
      // current name-binding hash, without hiding old receipt history.
      const spouse = document.owner === 'spouse' ? await readMockSpouseUploadAuthority(transaction, intake, userId, developmentDraft) : null;
      if (document.owner === 'spouse' && !spouse) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
      await documentSafety.assertDocumentSubject(transaction, { taxFilingCaseId: intake.taxFilingCaseId, userId, document,
        spousePersonBindingHash: spouse?.personBindingHash ?? null });
    } } : {}),
    resolveReview: async context => {
      // Ordinary document collection grants no local-rehearsal review or Send.
      if (!initialVersions || !readReadiness) forbidden();
      const { intake, userId, files, transaction, selection, selectedPackage } = context;
      if (selection.ruleSetVersionId !== initialVersions.ruleSetVersionId
        || selection.taxSlayerMappingVersionId !== initialVersions.taxSlayerMappingVersionId) {
        throw new APIError('CONFLICT', { code: 'INTAKE_CHANGED' });
      }
      const stored = await listAdmittedStorage({ intake, userId, transaction });
      const spouseBinding = mockSpousePersonBinding(intake);
      if (!isGuidedDocumentReceipts(files)) unavailable();
      const safety = documentSafety ? await documentSafety.readDocumentSafety(transaction, intake.taxFilingCaseId, files, developmentDraft) : undefined;
      const selectedDraft = developmentDraft?.taxFilingCaseId === intake.taxFilingCaseId;
      const selectedDocuments = new Set(safety?.filter(file => file.current === true).map(file => file.documentId));
      const inactiveVersionIds = [...stored.filter(row => row.documentReceipt.owner === 'spouse'
        && (!spouseBinding || row.documentReceipt.source?.personId !== spouseBinding.spousePersonId
          || row.spousePersonBindingHash !== spouseBinding.personBindingHash)).map(row => row.documentReceipt.versionId),
      ...(safety?.filter(file => file.current === false && selectedDocuments.has(file.documentId)).map(file => file.versionId) ?? [])];
      const inactive = new Set(inactiveVersionIds);
      for (const file of files) {
        const original = stored.find(row => row.documentReceipt.versionId === file.versionId);
        if (!original || !sameReceipt(file, original.documentReceipt)) unavailable();
      }
      if (selectedPackage && files.some(file => inactive.has(file.versionId))) forbidden();
      const indexed = new Set((intake.documentReceipts ?? []).map(file => file.versionId));
      const pendingActiveUpload = stored.some(row => !indexed.has(row.documentReceipt.versionId)
        && !inactive.has(row.documentReceipt.versionId) && isGuidedDocumentRequested(intake, row.documentReceipt));
      const needsSpousePermission = stored.some(row => row.documentReceipt.owner === 'spouse')
        || getGuidedDocumentRequirements(intake.answers).some(requirement => Boolean(requirement.source.personId));
      const readiness = await readReadiness(context);
      const selfUpload = selectedDraft
        && userId === developmentDraft.primaryUserId && intake.answers.guided?.joint?.uploadChoice === 'spouse';
      const spouseUploadAllowed = needsSpousePermission && (selfUpload
        ? Boolean(await (await import('./intake-spouse-invitations')).developmentDocumentAccess(transaction, developmentDraft, 'spouse'))
        : await hasMockSpouseUploadPermission(transaction, intake, userId, developmentDraft));
      if (selectedDraft && documentSafety) {
        for (const file of files.filter(file => file.owner === 'spouse')) {
          if (!spouseUploadAllowed || !spouseBinding || file.uploadedBy !== (selfUpload ? 'spouse' : 'primary')) forbidden();
          await documentSafety.assertDocumentSubject(transaction, { taxFilingCaseId: intake.taxFilingCaseId,
            userId: selfUpload ? developmentDraft.spouseUserId : userId, document: file,
            spousePersonBindingHash: spouseBinding.personBindingHash });
        }
      }
      // The absent service preserves the existing rehearsal. Only explicit
      // server composition may replace its simulated checks with real evidence.
      return resolveGuidedIntakeReview({ intake, files, checks: { identityApproved: readiness.identityApproved,
        consentAccepted: readiness.consentAccepted,
        failedUpload: pendingActiveUpload, spouseUploadAllowed,
        inactiveVersionIds, ...(safety ? { currentVersionIds: safety.filter(file => file.current).map(file => file.versionId) } : {}),
        fileChecks: safety ? Object.fromEntries(safety.map(file => [file.versionId,
          file.status === 'safe' ? 'safe'
            : file.status === 'blocked' || (selectedDraft && file.status === 'failed') ? 'blocked' : 'pending']))
          : Object.fromEntries(files.map(file => [file.versionId, 'simulated-safe'])) } });
    },
  });
  return { configuration, storage, guided, documentSafety, listAdmittedStorage, developmentDraft, notifyDraftUpload,
    hostedSpouseOnly };
}
