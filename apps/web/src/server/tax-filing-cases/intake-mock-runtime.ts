import 'server-only';

import { eq, sql } from 'drizzle-orm';
import { APIError } from 'better-auth/api';
import { user } from '../../database/authentication';
import { getAuthenticationOrigin } from '../../configuration/authentication-access';
import { isGuidedDocumentReceipts, type GuidedDocumentReceipt } from '../../features/client-account/intake-contracts';
import { getGuidedDocumentRequirements, isGuidedDocumentRequested, resolveGuidedIntakeReview } from '../../features/client-account/intake-review-model';
import { createMockQuestionsOnlyGuidedIntakeAdapter, projectIntakeDocumentState } from './intake-guided';
import { createIntakeMockStorage } from './intake-mock-storage';
import type { TaxFilingCaseTransaction } from './transactions';
import { assertMockSpouseUploadPermission, hasMockSpouseUploadPermission, mockSpousePersonBinding } from './intake-spouse-permissions';

const identifier = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const mockClientEmail = 'codex+user1@placeq.com';
type Configuration = Readonly<{ root: string; caseIds: readonly string[]; ruleSetVersionId: string; taxSlayerMappingVersionId: string }>;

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
  return Object.freeze({ root, caseIds: Object.freeze(caseIds), ruleSetVersionId, taxSlayerMappingVersionId });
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

export async function getIntakeMockRuntime() {
  const configuration = getIntakeMockConfiguration();
  if (!configuration) return undefined;
  const storage = await createIntakeMockStorage(configuration.root);
  const assertCase = async ({ taxFilingCaseId, userId, transaction }: {
    taxFilingCaseId: string; userId: string; transaction: TaxFilingCaseTransaction;
  }) => {
    if (!configuration.caseIds.includes(taxFilingCaseId)) forbidden();
    const [person] = await transaction.select({ email: user.email, emailVerified: user.emailVerified })
      .from(user).where(eq(user.id, userId));
    if (!person?.emailVerified || person.email.toLowerCase() !== mockClientEmail) forbidden();
  };
  const guided = createMockQuestionsOnlyGuidedIntakeAdapter({
    assertCase,
    accessPredicate: ({ taxFilingCaseId, userId }) => configuration.caseIds.includes(taxFilingCaseId)
      ? sql<boolean>`EXISTS (SELECT 1 FROM ${user} WHERE ${user.id} = ${userId}
          AND ${user.emailVerified} = true AND lower(${user.email}) = ${mockClientEmail})`
      : undefined,
    initialVersions: { ruleSetVersionId: configuration.ruleSetVersionId,
      taxSlayerMappingVersionId: configuration.taxSlayerMappingVersionId },
    resolveCompletedUpload: async ({ taxFilingCaseId, userId, uploadRequestId, intake, transaction }) => {
      // Own-case metadata access survives revocation; completion/retry authority
      // does not. The caller holds the case lock while this current check runs.
      const saved = await storage.read(uploadRequestId, { taxFilingCaseId, userId });
      if (saved.documentReceipt.owner === 'spouse') {
        if (!saved.documentReceipt.source?.personId || !saved.spousePersonBindingHash) unavailable();
        await assertMockSpouseUploadPermission(transaction, intake, userId, {
          spousePersonId: saved.documentReceipt.source.personId, personBindingHash: saved.spousePersonBindingHash });
      }
      return saved.documentReceipt;
    },
    readDocuments: async context => {
      if (!configuration.caseIds.includes(context.intake.taxFilingCaseId)) return;
      const { intake, userId, transaction } = context;
      const caseContext = { taxFilingCaseId: intake.taxFilingCaseId, userId, transaction };
      if (!context.scopeChecked) await assertCase(caseContext);
      const stored = await storage.listCase({ taxFilingCaseId: intake.taxFilingCaseId, userId });
      const needsSpousePermission = stored.some(row => row.documentReceipt.owner === 'spouse')
        || getGuidedDocumentRequirements(intake.answers).some(requirement => Boolean(requirement.source.personId));
      const state = projectIntakeDocumentState({ intake, userId,
        stored,
        onBehalfAllowed: needsSpousePermission && await hasMockSpouseUploadPermission(transaction, intake, userId),
        spouseBinding: mockSpousePersonBinding(intake) });
      if (!context.scopeChecked) await assertCase(caseContext);
      return state.complete ? state.snapshot : undefined;
    },
    resolveReview: async ({ intake, userId, files, transaction, selection }) => {
      if (selection.ruleSetVersionId !== configuration.ruleSetVersionId
        || selection.taxSlayerMappingVersionId !== configuration.taxSlayerMappingVersionId) {
        throw new APIError('CONFLICT', { code: 'INTAKE_CHANGED' });
      }
      const stored = await storage.listCase({ taxFilingCaseId: intake.taxFilingCaseId, userId });
      const spouseBinding = mockSpousePersonBinding(intake);
      const inactiveVersionIds = stored.filter(row => row.documentReceipt.owner === 'spouse'
        && (!spouseBinding || row.documentReceipt.source?.personId !== spouseBinding.spousePersonId
          || row.spousePersonBindingHash !== spouseBinding.personBindingHash)).map(row => row.documentReceipt.versionId);
      const inactive = new Set(inactiveVersionIds);
      if (!isGuidedDocumentReceipts(files)) unavailable();
      for (const file of files) {
        const original = stored.find(row => row.documentReceipt.versionId === file.versionId);
        if (!original || !sameReceipt(file, original.documentReceipt)) unavailable();
      }
      const indexed = new Set(files.map(file => file.versionId));
      const pendingActiveUpload = stored.some(row => !indexed.has(row.documentReceipt.versionId)
        && !inactive.has(row.documentReceipt.versionId) && isGuidedDocumentRequested(intake, row.documentReceipt));
      const needsSpousePermission = stored.some(row => row.documentReceipt.owner === 'spouse')
        || getGuidedDocumentRequirements(intake.answers).some(requirement => Boolean(requirement.source.personId));
      // These are explicitly mock-case checks, never live identity/consent/safety approval.
      return resolveGuidedIntakeReview({ intake, files, checks: { identityApproved: true, consentAccepted: true,
        failedUpload: pendingActiveUpload, spouseUploadAllowed: needsSpousePermission && await hasMockSpouseUploadPermission(transaction, intake, userId),
        inactiveVersionIds, fileChecks: Object.fromEntries(files.map(file => [file.versionId, 'simulated-safe'])) } });
    },
  });
  return { configuration, storage, guided };
}
