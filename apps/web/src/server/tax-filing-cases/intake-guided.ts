import 'server-only';

import { canonicalGuidedJson, digest } from './document-model';
export { canonicalGuidedJson } from './document-model';

import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { APIError } from 'better-auth/api';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { taxFilingCaseGuidedIntake, taxFilingCaseGuidedIntakeCommand, taxFilingCaseGuidedIntakeHandoff } from '../../database/tax-filing-case-guided-intake';
import { taxFilingCaseIntake, taxFilingCaseIntakeCommand } from '../../database/tax-filing-case-intake';
import { guidedIntakeMaximumBytes, isGuidedDocumentReceipts, isGuidedIntakeAnswers, isGuidedIntakeReviewFacts,
  isIntakeDocumentSnapshot, orderSubmittedFiles } from '../../features/client-account/intake-contracts';
import type { GuidedDocumentReceipt, GuidedIntakeAnswers, GuidedIntakeReviewFacts, IntakeDocumentSafety, IntakeDocumentSnapshot, IntakeRecord, IntakeReviewConfirmation,
  IntakeReviewVersionSelection } from '../../features/client-account/intake-contracts';
import type { TaxFilingCaseTransaction } from './transactions';
import type { ApprovedIntakeRuleSelection, IntakeRuleSelection } from './intake-versions';
import type { OrdinaryIntakeReviewAdapter } from './ordinary-intake-review';
import { isGuidedDocumentRequested } from '../../features/client-account/intake-review-model';

type DocumentContext = { taxFilingCaseId: string; userId: string };
export type LocalGuidedIntakeOptions = {
  environment: NodeJS.ProcessEnv;
  resolveDocuments: (context: DocumentContext) => Promise<readonly GuidedDocumentReceipt[]>;
  resolveReview?: (context: { intake: IntakeRecord; userId: string; files: readonly GuidedDocumentReceipt[] }) => Promise<GuidedIntakeReviewFacts>;
};
export type LocalGuidedIntakeAdapter = Omit<LocalGuidedIntakeOptions, 'environment'>;
export type CompletedIntakeUploadContext = DocumentContext & {
  uploadRequestId: string;
  /** An owned copy of the currently locked draft, never client-supplied answers. */
  intake: IntakeRecord;
  /** Supplied only to the normal mock capability, never serialized by local fixtures. */
  transaction?: TaxFilingCaseTransaction;
};
type MockIntakeDocuments = Readonly<{
  mode: 'mock-local' | 'mock-development';
  /** Verify immutable bytes/receipt and current upload permission on every call. */
  resolveCompletedUpload: (context: CompletedIntakeUploadContext) => Promise<GuidedDocumentReceipt>;
}>;
type MockIntakeReadContext = { intake: IntakeRecord; userId: string; transaction: TaxFilingCaseTransaction;
  /** Only the owning service supplies this after its retained current-session,
   * own-case and mock predicate check on this same locked connection. */
  scopeChecked?: true };
export type MockIntakeReviewContext = MockIntakeReadContext & {
  files: readonly GuidedDocumentReceipt[]; selection: IntakeRuleSelection; selectedPackage?: true };
export type MockQuestionsOnlyGuidedIntakeOptions = Readonly<{
  developmentDraft?: import('./preparation-pickup').DevelopmentDraftTarget |
    (import('./intake-spouse-invitations').DevelopmentDraft & Readonly<{ invitationId: string; hostedSpouseStoreId: string }>);
  initialVersions?: Readonly<{ ruleSetVersionId: string; taxSlayerMappingVersionId: string }>;
  assertCase: (context: DocumentContext & { transaction: TaxFilingCaseTransaction }) => Promise<void>;
  /** Trusted server SQL only; undefined leaves ordinary non-mock cases alone. */
  accessPredicate?: (context: DocumentContext) => SQL<boolean> | undefined;
  resolveCompletedUpload: (context: CompletedIntakeUploadContext & { transaction: TaxFilingCaseTransaction }) => Promise<GuidedDocumentReceipt>;
  resolveReview: (context: MockIntakeReviewContext) => Promise<GuidedIntakeReviewFacts>;
  readDocuments?: (context: MockIntakeReadContext) => Promise<IntakeDocumentSnapshot | undefined>;
  assertStaffReadPrintedDetailsSubject?: (context: MockIntakeReadContext & { document: GuidedDocumentReceipt }) => Promise<void>;
  documentSafetyPredicate?: (caseId: string, file: GuidedDocumentReceipt, proof: IntakeDocumentSafety) => SQL<boolean>;
}>;
type MockIntakeReview = Readonly<{ mode: 'mock-development';
  developmentDraft?: MockQuestionsOnlyGuidedIntakeOptions['developmentDraft'];
  initialVersions?: MockQuestionsOnlyGuidedIntakeOptions['initialVersions'];
  assertCase: MockQuestionsOnlyGuidedIntakeOptions['assertCase'];
  accessPredicate?: MockQuestionsOnlyGuidedIntakeOptions['accessPredicate'];
  resolveReview: MockQuestionsOnlyGuidedIntakeOptions['resolveReview'];
  readDocuments?: MockQuestionsOnlyGuidedIntakeOptions['readDocuments'];
  assertStaffReadPrintedDetailsSubject?: MockQuestionsOnlyGuidedIntakeOptions['assertStaffReadPrintedDetailsSubject'];
  documentSafetyPredicate?: MockQuestionsOnlyGuidedIntakeOptions['documentSafetyPredicate'] }>;
const normalMockAdapters = new WeakSet<object>();
const ordinaryReviewAdapters = new WeakSet<OrdinaryIntakeReviewAdapter>();

export function registerOrdinaryIntakeReviewAdapter(adapter: OrdinaryIntakeReviewAdapter): OrdinaryIntakeReviewAdapter {
  ordinaryReviewAdapters.add(adapter);
  return adapter;
}

export function isOrdinaryIntakeReviewAdapter(adapter: OrdinaryIntakeReviewAdapter): boolean {
  return ordinaryReviewAdapters.has(adapter);
}
export type LocalQuestionsOnlyGuidedIntakeOptions = LocalGuidedIntakeOptions & {
  resolveCompletedUpload: MockIntakeDocuments['resolveCompletedUpload'];
};
export type QuestionsOnlyGuidedIntakeAdapter = Readonly<{
  questionnaireMode: 'questions-only';
  /** The activated normal version-catalogue schema/grants, independent of upload authority. */
  versionSelections?: true;
  mockDocuments?: MockIntakeDocuments;
  mockReview?: MockIntakeReview;
}>;
export type GuidedIntakeAdapter = LocalGuidedIntakeAdapter | QuestionsOnlyGuidedIntakeAdapter;

/** Activation follows the separately reviewed schema/runtime-grant change.
 * Runtime mode never changes the selected development data environment. */
export function createQuestionsOnlyGuidedIntakeAdapter(environment: NodeJS.ProcessEnv): QuestionsOnlyGuidedIntakeAdapter | undefined {
  return environment.JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED === 'true'
    ? Object.freeze({ questionnaireMode: 'questions-only',
      ...(environment.JAMBO_INTAKE_MOCK_ENABLED === 'true' || environment.JAMBO_INTAKE_MOCK_CASE_IDS !== undefined
        ? { versionSelections: true as const } : {}) }) : undefined;
}

export function isQuestionsOnlyGuidedIntakeAdapter(adapter?: GuidedIntakeAdapter): adapter is QuestionsOnlyGuidedIntakeAdapter {
  return adapter !== undefined && 'questionnaireMode' in adapter && adapter.questionnaireMode === 'questions-only';
}

export function questionsOnlyIntakeEligible(intake: Pick<IntakeRecord, 'taxYear' | 'answers'>): boolean {
  return intake.taxYear === 2026 && (intake.answers.filingStatus === null
    || intake.answers.filingStatus === 'single' || intake.answers.filingStatus === 'headOfHousehold'
    || intake.answers.filingStatus === 'marriedFilingJointly' && intake.answers.guided?.questionnaireVersion === 3);
}

export function projectQuestionsOnlyIntake(intake: IntakeRecord): IntakeRecord {
  return questionsOnlyIntakeEligible(intake) ? { ...intake, questionnaireMode: 'questions-only' } : intake;
}

/** The application route never supplies this capability. Only an owned local
 * fixture can opt in, independently of ordinary three-answer intake. */
export function createLocalGuidedIntakeAdapter(options: LocalGuidedIntakeOptions): LocalGuidedIntakeAdapter {
  const env = options.environment;
  if (env.NODE_ENV !== 'development' || env.JAMBO_LOCAL_AUTH_ENABLED !== 'true'
    || env.JAMBO_LOCAL_GUIDED_INTAKE_ENABLED !== 'true'
    || env.GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED !== 'false' || env.CASE_SUPPORT_QUEUE_NOTICE_ENABLED !== 'false'
    || typeof options.resolveDocuments !== 'function') throw new Error('A local guided intake fixture is required.');
  const origin = new URL(env.BETTER_AUTH_URL ?? '');
  const database = new URL(env.DATABASE_URL ?? '');
  const socketDirectory = database.searchParams.get('host');
  if (!['http:', 'https:'].includes(origin.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
    || origin.origin !== env.BETTER_AUTH_URL || !['postgres:', 'postgresql:'].includes(database.protocol)
    || database.hostname !== 'localhost' || database.pathname !== '/postgres' || database.hash
    || database.searchParams.getAll('host').length !== 1
    || [...database.searchParams.keys()].some(key => !['host', 'sslmode'].includes(key))
    || !/^\/tmp\/tax-filing-case-schema-[a-zA-Z0-9]+$/.test(socketDirectory ?? '')) {
    throw new Error('An exact loopback origin and owned database socket are required.');
  }
  const directory = lstatSync(socketDirectory!);
  const socket = lstatSync(`${socketDirectory}/.s.PGSQL.${database.port || '5432'}`);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0
    || !socket.isSocket() || socket.uid !== directory.uid) throw new Error('The database fixture is not private.');
  return { resolveDocuments: options.resolveDocuments, resolveReview: options.resolveReview };
}

/** Adds mock completion only to the same exact owned loopback/socket boundary.
 * The ordinary application factory above never supplies this capability. */
export function createLocalQuestionsOnlyGuidedIntakeAdapter(options: LocalQuestionsOnlyGuidedIntakeOptions): QuestionsOnlyGuidedIntakeAdapter {
  createLocalGuidedIntakeAdapter(options);
  if (typeof options.resolveCompletedUpload !== 'function') throw new Error('A verified mock upload resolver is required.');
  return Object.freeze({ questionnaireMode: 'questions-only', mockDocuments: Object.freeze({
    mode: 'mock-local', resolveCompletedUpload: options.resolveCompletedUpload,
  }) });
}

export function mockIntakeDocuments(adapter?: GuidedIntakeAdapter): MockIntakeDocuments | undefined {
  return isQuestionsOnlyGuidedIntakeAdapter(adapter) ? adapter.mockDocuments : undefined;
}

/** Normal native-Auth composition supplies these server-owned callbacks only
 * after its explicit development/mock configuration has been admitted. This
 * does not relax or reuse the separate localhost/private-socket fixture guard. */
export function createMockQuestionsOnlyGuidedIntakeAdapter(options: MockQuestionsOnlyGuidedIntakeOptions): QuestionsOnlyGuidedIntakeAdapter {
  if (typeof options.assertCase !== 'function' || typeof options.resolveReview !== 'function'
    || typeof options.resolveCompletedUpload !== 'function') throw new Error('A configured mock intake capability is required.');
  const adapter = Object.freeze({ questionnaireMode: 'questions-only' as const, versionSelections: true as const,
    mockDocuments: Object.freeze({ mode: 'mock-development' as const,
      resolveCompletedUpload: async (context: CompletedIntakeUploadContext) => {
        if (!context.transaction) unavailable();
        const current = { ...context, transaction: context.transaction };
        await options.assertCase(current);
        const receipt = await options.resolveCompletedUpload(current);
        await options.assertCase(current);
        return receipt;
      } }),
    mockReview: Object.freeze({ mode: 'mock-development' as const,
      ...(options.developmentDraft ? { developmentDraft: options.developmentDraft } : {}),
      ...(options.initialVersions ? { initialVersions: Object.freeze({ ...options.initialVersions }) } : {}),
      assertCase: options.assertCase, resolveReview: options.resolveReview,
      ...(options.documentSafetyPredicate ? { documentSafetyPredicate: options.documentSafetyPredicate } : {}),
      ...(options.accessPredicate ? { accessPredicate: options.accessPredicate } : {}),
      ...(options.assertStaffReadPrintedDetailsSubject
        ? { assertStaffReadPrintedDetailsSubject: options.assertStaffReadPrintedDetailsSubject } : {}),
      ...(options.readDocuments ? { readDocuments: options.readDocuments } : {}) }),
  });
  normalMockAdapters.add(adapter);
  return adapter;
}

export function mockIntakeReview(adapter?: GuidedIntakeAdapter): MockIntakeReview | undefined {
  return adapter && normalMockAdapters.has(adapter) && isQuestionsOnlyGuidedIntakeAdapter(adapter)
    ? adapter.mockReview : undefined;
}

/** Storage metadata can seed a freshly admitted view without recovering writes
 * while its caller still holds the case SHARE lock. */
export function projectIntakeDocumentState({ intake, userId, stored, onBehalfAllowed, spouseBinding }: {
  intake: IntakeRecord; userId: string; onBehalfAllowed: boolean;
  spouseBinding: { spousePersonId: string; personBindingHash: string } | null;
  stored: readonly { uploadRequestId: string; documentReceipt: GuidedDocumentReceipt; spousePersonBindingHash?: string }[];
}) {
  const indexed = new Map((intake.documentReceipts ?? []).map(file => [file.versionId, file]));
  const items = stored.map(row => row.documentReceipt).filter(file => indexed.has(file.versionId));
  const unindexed = stored.filter(row => !indexed.has(row.documentReceipt.versionId)
    && isGuidedDocumentRequested(intake, row.documentReceipt));
  const pendingUploads = unindexed.filter(row => row.documentReceipt.owner !== 'spouse'
    || onBehalfAllowed && spouseBinding !== null && row.documentReceipt.source?.personId === spouseBinding.spousePersonId
      && row.spousePersonBindingHash === spouseBinding.personBindingHash);
  const complete = unindexed.length === 0 && items.length === indexed.size
    && items.every(file => canonicalGuidedJson(file) === canonicalGuidedJson(indexed.get(file.versionId)));
  return { complete, pendingUploads, snapshot: {
    viewerUserId: userId, taxFilingCaseId: intake.taxFilingCaseId, revision: intake.revision,
    actor: 'primary' as const, onBehalfAllowed, items, failedUpload: null,
  } satisfies IntakeDocumentSnapshot };
}

function unavailable(): never { throw new APIError('SERVICE_UNAVAILABLE', { code: 'INTAKE_UNAVAILABLE' }); }
function invalid(): never { throw new APIError('BAD_REQUEST', { code: 'INVALID_REQUEST' }); }

export function parseGuidedIntakeAnswers(value: unknown): GuidedIntakeAnswers {
  if (!isGuidedIntakeAnswers(value)) invalid();
  return JSON.parse(canonicalGuidedJson(value)) as GuidedIntakeAnswers;
}

function receipts(value: unknown): readonly GuidedDocumentReceipt[] {
  if (!isGuidedDocumentReceipts(value)) unavailable();
  return JSON.parse(canonicalGuidedJson(value)) as GuidedDocumentReceipt[];
}

export async function resolveGuidedDocuments(adapter: LocalGuidedIntakeAdapter, context: DocumentContext) {
  return receipts(await adapter.resolveDocuments(context));
}

/** Shared columns for a current companion read, including missing-history protection. */
export function guidedIntakeProjection(taxFilingCaseId: string) {
  return {
    taxFilingCaseId: taxFilingCaseGuidedIntake.taxFilingCaseId,
    guidedAnswers: taxFilingCaseGuidedIntake.guidedAnswers,
    documentReceipts: taxFilingCaseGuidedIntake.documentReceipts,
    hasGuidedCommand: sql<boolean>`EXISTS (SELECT 1 FROM ${taxFilingCaseGuidedIntakeCommand}
      INNER JOIN ${taxFilingCaseIntakeCommand} ON
        ${taxFilingCaseIntakeCommand.actorUserId} = ${taxFilingCaseGuidedIntakeCommand.actorUserId}
        AND ${taxFilingCaseIntakeCommand.requestId} = ${taxFilingCaseGuidedIntakeCommand.requestId}
      WHERE ${taxFilingCaseIntakeCommand.taxFilingCaseId} = ${taxFilingCaseId}
        AND ${taxFilingCaseIntakeCommand.resultRevision} > 0)`,
  };
}

export function projectGuidedIntake(intake: IntakeRecord,
  row: { taxFilingCaseId?: string | null; guidedAnswers: unknown; documentReceipts: unknown; hasGuidedCommand?: boolean } | undefined,
  options: { required?: boolean } = {}): IntakeRecord {
  if (!row || row.taxFilingCaseId === null) {
    if (options.required || row?.hasGuidedCommand) unavailable();
    return intake;
  }
  if (row.guidedAnswers !== null && !isGuidedIntakeAnswers(row.guidedAnswers)) unavailable();
  const guided = row.guidedAnswers === null ? undefined : parseGuidedIntakeAnswers(row.guidedAnswers);
  return { ...intake, answers: { ...intake.answers, ...(guided ? { guided } : {}) }, documentReceipts: receipts(row.documentReceipts) };
}

export async function readGuidedIntake(transaction: TaxFilingCaseTransaction, intake: IntakeRecord,
  command?: { actorUserId: string; requestId: string }, options: { required?: boolean; checkCurrentCompanion?: boolean } = {}): Promise<IntakeRecord> {
  const [row] = command
    ? await transaction.select().from(taxFilingCaseGuidedIntakeCommand).where(and(
      eq(taxFilingCaseGuidedIntakeCommand.actorUserId, command.actorUserId),
      eq(taxFilingCaseGuidedIntakeCommand.requestId, command.requestId)))
    : options.checkCurrentCompanion ? await transaction.select(guidedIntakeProjection(intake.taxFilingCaseId))
      .from(taxFilingCaseIntake).leftJoin(taxFilingCaseGuidedIntake,
      eq(taxFilingCaseGuidedIntake.taxFilingCaseId, taxFilingCaseIntake.taxFilingCaseId))
      .where(eq(taxFilingCaseIntake.taxFilingCaseId, intake.taxFilingCaseId))
      : await transaction.select().from(taxFilingCaseGuidedIntake)
        .where(eq(taxFilingCaseGuidedIntake.taxFilingCaseId, intake.taxFilingCaseId));
  return projectGuidedIntake(intake, row, options);
}

export async function saveGuidedIntake(transaction: TaxFilingCaseTransaction, intake: IntakeRecord) {
  await transaction.insert(taxFilingCaseGuidedIntake).values({ taxFilingCaseId: intake.taxFilingCaseId,
    guidedAnswers: intake.answers.guided ?? null, documentReceipts: intake.documentReceipts ?? [] })
    .onConflictDoUpdate({ target: taxFilingCaseGuidedIntake.taxFilingCaseId,
      set: { guidedAnswers: intake.answers.guided ?? null, documentReceipts: intake.documentReceipts ?? [] } });
}

/** The caller holds the case/intake locks and has admitted only its pristine
 * initial filing classification. Never overwrite answers or receipt history. */
export async function clearInitialGuidedIntake(transaction: TaxFilingCaseTransaction, taxFilingCaseId: string): Promise<boolean> {
  const cleared = await transaction.update(taxFilingCaseGuidedIntake).set({ guidedAnswers: null }).where(and(
    eq(taxFilingCaseGuidedIntake.taxFilingCaseId, taxFilingCaseId),
    sql`${taxFilingCaseGuidedIntake.guidedAnswers} IN ('{"questionnaireVersion":2}'::jsonb, '{"questionnaireVersion":3}'::jsonb)`,
    sql`${taxFilingCaseGuidedIntake.documentReceipts} = '[]'::jsonb`,
  )).returning({ taxFilingCaseId: taxFilingCaseGuidedIntake.taxFilingCaseId });
  return cleared.length === 1;
}

export async function saveGuidedCommand(transaction: TaxFilingCaseTransaction, actorUserId: string,
  requestId: string, intake: IntakeRecord) {
  await transaction.insert(taxFilingCaseGuidedIntakeCommand).values(guidedCommandValues(actorUserId, requestId, intake));
}

export function guidedCommandValues(actorUserId: string, requestId: string, intake: IntakeRecord) {
  return { actorUserId, requestId, guidedAnswers: intake.answers.guided ?? null, documentReceipts: intake.documentReceipts ?? [] };
}

export async function resolveGuidedReview(adapter: LocalGuidedIntakeAdapter, intake: IntakeRecord, userId: string) {
  if (!adapter.resolveReview) unavailable();
  const files = await resolveGuidedDocuments(adapter, { taxFilingCaseId: intake.taxFilingCaseId, userId });
  const facts = await adapter.resolveReview({ intake, userId, files });
  if (!isGuidedIntakeReviewFacts(facts, files) || facts.checklistVersion === 'guided-office-v3') unavailable();
  const snapshot = { taxFilingCaseId: intake.taxFilingCaseId, taxYear: intake.taxYear, revision: intake.revision,
    answers: intake.answers, files, ...facts };
  const serialized = canonicalGuidedJson(snapshot);
  // The remaining response envelope must also fit the agreed transport cap.
  if (Buffer.byteLength(serialized, 'utf8') > guidedIntakeMaximumBytes - 2_048) unavailable();
  // Own the exact facts that were hashed even if the fixture later changes its
  // published checklist object while the transaction is waiting for a guard.
  const bound = JSON.parse(serialized) as typeof snapshot;
  return { ...bound, reviewToken: createHash('sha256').update(serialized).digest('hex') };
}

export function projectIntakeReviewVersions(selection: IntakeRuleSelection | ApprovedIntakeRuleSelection): IntakeReviewVersionSelection {
  const { ruleSetVersion, taxSlayerMappingVersion } = selection.snapshot;
  return { id: selection.id, ruleSetVersionId: selection.ruleSetVersionId,
    taxSlayerMappingVersionId: selection.taxSlayerMappingVersionId,
    ruleKey: ruleSetVersion.key, ruleVersion: ruleSetVersion.version,
    questionnaireVersion: ruleSetVersion.questionnaireVersion as 1 | 2 | 3,
    mappingKey: taxSlayerMappingVersion?.key ?? null, mappingVersion: taxSlayerMappingVersion?.version ?? null };
}

function selectionChanged(): never { throw new APIError('CONFLICT', { code: 'INTAKE_CHANGED' }); }

export async function readCheckedIntakeReviewFiles(adapter: MockIntakeReview, context: MockIntakeReadContext,
  allFiles: readonly GuidedDocumentReceipt[], ids: readonly string[]) {
  const { intake, userId } = context;
  const documents = await adapter.readDocuments?.(context);
  if (intake.answers.guided?.questionnaireVersion !== 3
    || !adapter.documentSafetyPredicate || !isIntakeDocumentSnapshot(documents, { viewerUserId: userId, intake })
    || !documents.safety) selectionChanged();
  const selected = new Set(ids);
  const files = orderSubmittedFiles(allFiles.filter(file => selected.has(file.versionId)));
  const checks = new Map(documents.safety.map(check => [check.versionId, check]));
  const currentDocuments = new Set(documents.safety.filter(check => check.current).map(check => check.documentId));
  const proof: SQL<boolean>[] = [];
  if (!files || files.length !== ids.length) selectionChanged();
  const selectedSpouse = adapter.developmentDraft;
  const channel = intake.answers.guided?.joint?.uploadChoice;
  const selfUpload = selectedSpouse?.taxFilingCaseId === intake.taxFilingCaseId
    && selectedSpouse.primaryUserId === userId && channel === 'spouse';
  if (selectedSpouse?.taxFilingCaseId === intake.taxFilingCaseId && files.some(file => file.owner === 'spouse')) {
    if (selectedSpouse.primaryUserId !== userId || (channel !== 'primary' && channel !== 'spouse')) selectionChanged();
    const { developmentDocumentAccess } = await import('./intake-spouse-invitations');
    proof.push((await developmentDocumentAccess(context.transaction, selectedSpouse, channel)).invitationPredicate);
  }
  for (const [index, file] of files.entries()) {
    const check = checks.get(file.versionId);
    const allowed = file.owner === 'spouse' && selfUpload ? file.uploadedBy === 'spouse'
      : file.uploadedBy === documents.actor && (file.owner === documents.actor || documents.onBehalfAllowed);
    if (ids[index] !== file.versionId || !allowed
      || !isGuidedDocumentRequested(intake, file) || check?.current !== true || check.status !== 'safe') selectionChanged();
    proof.push(adapter.documentSafetyPredicate(intake.taxFilingCaseId, file, check));
    if (file.kind !== 'w2') continue;
    // A missing ledger pointer is unresolved. Only a proven current successor
    // for that same document can remove an earlier receipt from the form.
    const members = allFiles.filter(item => item.kind === 'w2' && item.owner === file.owner
      && item.source?.id === file.source?.id && item.source?.personId === file.source?.personId
      && item.formNumber === file.formNumber
      && (checks.get(item.versionId)?.current === true || !currentDocuments.has(item.receipt.documentId)));
    if (members.some(item => !selected.has(item.versionId))) selectionChanged();
  }
  return { files, proof: sql<boolean>`${sql.join(proof, sql` AND `)}` };
}

export async function resolveMockGuidedReview(adapter: NonNullable<ReturnType<typeof mockIntakeReview>>,
  intake: IntakeRecord, userId: string, selection: IntakeRuleSelection, transaction: TaxFilingCaseTransaction,
  scopeChecked?: true, selectedVersionIds?: readonly string[]) {
  if (!scopeChecked) await adapter.assertCase({ taxFilingCaseId: intake.taxFilingCaseId, userId, transaction });
  const allFiles = receipts(intake.documentReceipts ?? []);
  const context = { intake, userId, transaction, ...(scopeChecked ? { scopeChecked } : {}) };
  const selected = selectedVersionIds ? await readCheckedIntakeReviewFiles(adapter, context, allFiles, selectedVersionIds) : undefined;
  const files = selected?.files ?? allFiles;
  const facts = await adapter.resolveReview({ ...context, files, selection, ...(selectedVersionIds ? { selectedPackage: true } : {}) });
  if (!isGuidedIntakeReviewFacts(facts, files) || facts.checklistVersion === 'guided-office-v3') unavailable();
  if (selectedVersionIds && facts.requirements.some(requirement => requirement.status !== 'complete')) selectionChanged();
  const snapshot = { taxFilingCaseId: intake.taxFilingCaseId, taxYear: intake.taxYear, revision: intake.revision,
    answers: intake.answers, files, ...(selectedVersionIds ? { draftFilesHash: digest(allFiles) } : {}),
    ...facts, versionSelection: projectIntakeReviewVersions(selection) };
  const serialized = canonicalGuidedJson(snapshot);
  if (Buffer.byteLength(serialized, 'utf8') > guidedIntakeMaximumBytes - 2_048) unavailable();
  const bound = JSON.parse(serialized) as typeof snapshot;
  const fingerprint = canonicalGuidedJson({ review: bound, ruleSetVersion: selection.snapshot.ruleSetVersion,
    taxSlayerMappingVersion: selection.snapshot.taxSlayerMappingVersion });
  return { review: { ...bound, reviewToken: createHash('sha256').update(fingerprint).digest('hex') }, proof: selected?.proof };
}

type HandoffRow = typeof taxFilingCaseGuidedIntakeHandoff.$inferSelect;
type HandoffMode = IntakeReviewConfirmation['mode'];

export function hasOrdinaryIntakeAuthority(snapshot: unknown): boolean {
  return snapshot !== null && typeof snapshot === 'object' && Object.hasOwn(snapshot, 'ordinaryAuthority');
}

export function readOrdinaryIntakeAuthority(snapshot: unknown): Readonly<{
  sha256: string; clientAccessRevision: number; staffHandoff?: true;
}> {
  if (!snapshot || typeof snapshot !== 'object' || !('ordinaryAuthority' in snapshot)
    || !('checklistVersion' in snapshot) || snapshot.checklistVersion !== 'guided-office-v3') unavailable();
  const marker = snapshot.ordinaryAuthority;
  if (!marker || typeof marker !== 'object'
    || !Object.hasOwn(marker, 'sha256') || !('sha256' in marker) || typeof marker.sha256 !== 'string'
    || !/^[a-f0-9]{64}$/.test(marker.sha256) || !Object.hasOwn(marker, 'clientAccessRevision')
    || !('clientAccessRevision' in marker) || typeof marker.clientAccessRevision !== 'number'
    || !Number.isInteger(marker.clientAccessRevision) || marker.clientAccessRevision < 1
    || marker.clientAccessRevision > 2_147_483_647) unavailable();
  const staffHandoff = Object.hasOwn(marker, 'staffHandoff') && 'staffHandoff' in marker && marker.staffHandoff === true;
  if (Object.keys(marker).length !== (staffHandoff ? 3 : 2)) unavailable();
  return { sha256: marker.sha256, clientAccessRevision: marker.clientAccessRevision,
    ...(staffHandoff ? { staffHandoff: true as const } : {}) };
}

function projectHandoffConfirmation<Mode extends HandoffMode>(row: HandoffRow, mode: Mode) {
  return { id: row.id, requestId: row.requestId, taxFilingCaseId: row.taxFilingCaseId,
    revision: row.revision, reviewToken: row.reviewToken, sentAt: row.createdAt.toISOString(),
    mode, caseStatus: 'DRAFT' as const };
}

export function projectIntakeHandoffConfirmation(row: HandoffRow) {
  if (hasOrdinaryIntakeAuthority(row.snapshot)) unavailable();
  return projectHandoffConfirmation(row, 'local-rehearsal');
}

export function projectOrdinaryIntakeHandoffConfirmation(row: HandoffRow) {
  const { staffHandoff } = readOrdinaryIntakeAuthority(row.snapshot);
  return { ...projectHandoffConfirmation(row, 'ordinary'), caseStatus: staffHandoff ? 'READY_FOR_STAFF' as const : 'DRAFT' as const };
}
