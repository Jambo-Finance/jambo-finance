import 'server-only';

import { randomUUID } from 'node:crypto';
import { canonicalOrigin } from '@jambo-finance/mail/config';
import { and, asc, desc, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { workspaceMembership } from '../../database/staff-workspace';
import { taxFilingCaseFileRequest as requests, taxFilingCaseFileRequestSlot as slots } from '../../database/tax-filing-case-file-requests';
import { taxFilingCaseGuidedIntakeHandoff as sends } from '../../database/tax-filing-case-guided-intake';
import { taxFilingCaseIntakeReviewGrant as staffReviewGrant } from '../../database/tax-filing-case-intake-submissions';
import { preparationCase, preparationPickup } from '../../database/tax-filing-case-preparation';
import { taxFilingCase, taxFilingCaseClientAccess as clients } from '../../database/tax-filing-cases';
import { clientRequestedFilesPath } from '../../features/tax-filing-cases/client-routes';
import { isUuidV4 } from '../../lib/route-identifiers';
import { resolveCurrentSession, type CurrentSessionBinding } from '../authentication/current-session';
import { lockDashboardSessionAccess } from '../authentication/session-access';
import { getDatabase } from '../database';
import { withWorkspaceActor } from '../staff-workspace/access';
import { createIntakeDocumentSafetyService, documentSafetyPredicate, readDocumentDerivative, readDocumentSafety,
  readReplacementDocument } from './document-safety';
import { canonicalGuidedJson, createTaxFilingCaseLockQuery } from './document-model';
import { privateRequestedFileCaption, type IntakeMockReceiveInput, type IntakeMockUploadReference,
  type createIntakeDocumentStorage } from './intake-document-storage';
import { assertIntakeReviewGrant, readPreparationIntakeSubmissionInTransaction } from './intake-submissions';
import { assertPreparationFactAssignment, currentSeniorPreparationQualification, readPreparationFactEnrollment,
  type OrdinaryPreparationPickupPolicy } from './preparation-pickup';
import type { getIntakeMockConfiguration } from './intake-mock-runtime';
import { accessDenied, accountId, boundedText, changed, inputObject, invalidInput, lockTaxFilingCase, uuid,
  type TaxFilingCaseTransaction } from './transactions';

type RequestRow = typeof requests.$inferSelect;
type RequestAuthority = Omit<RequestRow, 'id' | 'createdAt' | 'staffSessionId' | 'instruction'>;
type Slot = typeof slots.$inferSelect;
type ContentType = Slot['allowedContentTypes'][number];
type ClientAssertion = (predicate?: SQL<boolean>) => Promise<unknown>;
export type DocumentRequestNoticePublication = Readonly<{
  fileRequestId: string;
  taxFilingCaseId: string;
  recipientUserId: string;
  membershipRevision: number;
  recipientEmail: string;
  locale: 'en' | 'sw';
  origin: string;
}>;
type DocumentRequestNoticeCapture = Readonly<{ origin: string; enqueue: (transaction: TaxFilingCaseTransaction,
  publication: DocumentRequestNoticePublication) => Promise<unknown> }>;
export type OrdinaryPrivateFileRequestPolicy = OrdinaryPreparationPickupPolicy & Readonly<{
  origin: string;
  reservedPracticeCaseIds: readonly string[];
  canCreate: boolean;
}>;
type NoticePolicy = Readonly<{ caseId: string; origin: string }> | OrdinaryPrivateFileRequestPolicy;
const fileTypes: readonly ContentType[] = ['application/pdf', 'image/jpeg', 'image/png'];
const tags: readonly Slot['tag'][] = ['business-income', 'business-expenses', 'supporting-document'];

export async function getOrdinaryPrivateFileRequestPolicy(origin: string): Promise<OrdinaryPrivateFileRequestPolicy | undefined> {
  const { getOrdinaryPreparationPickupPolicy } = await import('./ordinary-intake-review-runtime');
  const approval = await getOrdinaryPreparationPickupPolicy(origin);
  if (!approval) return;
  const { getConfiguredIntakeMockCaseIds } = await import('./intake-mock-runtime');
  return Object.freeze({ ...approval, origin, reservedPracticeCaseIds: Object.freeze([...(getConfiguredIntakeMockCaseIds() ?? [])]),
    canCreate: process.env.JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED === 'true' });
}

export function configuredPrivateFileRequestCaseId(origin: string, localOrigin: string | undefined,
  caseIds: readonly string[], environment = process.env): string | undefined {
  const id = environment.JAMBO_LOCAL_PRIVATE_FILE_REQUEST_CASE_ID;
  return environment.NODE_ENV === 'development' && localOrigin === origin && id && isUuidV4(id) && id === id.toLowerCase()
    && caseIds.includes(id) ? id : undefined;
}

function localNoticeOrigin(origin: string) {
  if (!URL.canParse(origin)) return false;
  const local = new URL(origin);
  return local.origin === origin && local.protocol === 'http:' && local.hostname === 'localhost' && Boolean(local.port);
}

export function localDocumentRequestNoticeCapture(configuration: ReturnType<typeof getIntakeMockConfiguration>,
  caseId: string, origin: string, localOrigin: string | undefined, environment = process.env): DocumentRequestNoticeCapture | undefined {
  const practice = configuration?.secondPractice;
  if (environment.JAMBO_LOCAL_DOCUMENT_REQUEST_NOTICE_CAPTURE_CASE_ID !== caseId || practice?.caseId !== caseId
    || configuredPrivateFileRequestCaseId(origin, localOrigin, configuration?.caseIds ?? [], environment) !== caseId
    || !localNoticeOrigin(origin) || environment.MAIL_WAKE_SOCKET_PATH || environment.MAIL_WAKE_RELAY_SECRET) return undefined;
  return { origin, async enqueue(transaction, publication) {
    if (publication.taxFilingCaseId !== caseId || publication.origin !== origin || publication.recipientEmail !== practice.clientEmail) {
      throw new Error('Exact fictional document request capture scope required.');
    }
    const { enqueueDocumentRequestNotice, fromDrizzle } = await import('@jambo-finance/mail/queue');
    return enqueueDocumentRequestNotice(fromDrizzle(transaction, sql), publication, 'capture-only');
  } };
}

function exact(value: unknown, keys: readonly string[]) {
  const result = inputObject(value, keys);
  if (Object.keys(result).length !== keys.length) invalidInput();
  return result;
}

function parseSlots(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 4) invalidInput();
  return value.map(entry => {
    const { tag, allowedContentTypes } = exact(entry, ['tag', 'allowedContentTypes']);
    if (!tags.includes(tag as Slot['tag']) || !Array.isArray(allowedContentTypes) || !allowedContentTypes.length
      || allowedContentTypes.length > fileTypes.length || new Set(allowedContentTypes).size !== allowedContentTypes.length
      || allowedContentTypes.some(type => !fileTypes.includes(type))) invalidInput();
    return { tag: tag as Slot['tag'], allowedContentTypes: fileTypes.filter(type => allowedContentTypes.includes(type)) };
  });
}

function readSlots(transaction: TaxFilingCaseTransaction, request: RequestRow) {
  return transaction.select().from(slots).where(and(eq(slots.taxFilingCaseId, request.taxFilingCaseId),
    eq(slots.requestId, request.id))).orderBy(asc(slots.position)).limit(4);
}

function requestSummary(request: RequestRow, files: readonly Slot[]) {
  if (!files.length) accessDenied();
  const receivedFileCount = files.filter(file => file.versionId !== null).length;
  return { requestId: request.id, status: receivedFileCount === files.length ? 'files-received' : 'awaiting-files',
    requestedFileCount: files.length, receivedFileCount } as const;
}

function protectedRequestSummary(request: RequestRow, files: readonly Slot[]) {
  return { ...requestSummary(request, files), ...(request.instruction !== null ? { instruction: request.instruction } : {}) };
}

function latestSend(transaction: TaxFilingCaseTransaction, taxFilingCaseId: string) {
  return transaction.select({ id: sends.id, userId: sends.actorUserId }).from(sends)
    .where(eq(sends.taxFilingCaseId, taxFilingCaseId)).orderBy(desc(sends.createdAt), desc(sends.id)).limit(1);
}

function requestReviewGrant(request: RequestAuthority, ordinary = false): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${staffReviewGrant}
    WHERE ${staffReviewGrant.taxFilingCaseId} = ${request.taxFilingCaseId}
      AND ${staffReviewGrant.reviewerUserId} = ${request.staffUserId}
      AND ${staffReviewGrant.membershipRevision} = ${request.staffMembershipRevision}
      AND ${staffReviewGrant.revokedAt} IS NULL
      ${ordinary ? sql`AND ${staffReviewGrant.grantedAt} <= clock_timestamp()` : sql``})`;
}

function requestCurrent(transaction: TaxFilingCaseTransaction, request: RequestAuthority, ordinary?: OrdinaryPrivateFileRequestPolicy) {
  if (ordinary?.reservedPracticeCaseIds.includes(request.taxFilingCaseId)) return sql<boolean>`false`;
  const phase = ordinary
    ? sql`${taxFilingCase.workflowState} IN ('STAFF_REVIEW', 'READY_FOR_MANUAL_PREP', 'PREP_IN_PROGRESS')`
    : sql`${taxFilingCase.workflowState} = 'PREP_IN_PROGRESS'`;
  const ordinaryAuthority = ordinary ? sql`
    AND ${workspaceMembership.role} = 'staff'
    AND ${currentSeniorPreparationQualification(request.staffUserId, request.staffMembershipRevision, sql`${preparationCase.scopeKey}`)}
    AND ${requestReviewGrant(request, true)}
    AND ${ordinary.currentCaseAuthority(transaction, request.taxFilingCaseId, request.submissionId)}` : sql``;
  // These Case and assignment rows are protected by the existing Case lock.
  // Recheck the exact current memberships in the final native session read.
  return sql<boolean>`EXISTS (SELECT 1 FROM ${taxFilingCase}
    JOIN ${clients} ON ${clients.taxFilingCaseId} = ${taxFilingCase.id}
    JOIN ${preparationCase} ON ${preparationCase.caseId} = ${taxFilingCase.id}
    JOIN ${preparationPickup} ON ${preparationPickup.caseId} = ${taxFilingCase.id}
    JOIN ${workspaceMembership} ON ${workspaceMembership.userId} = ${preparationPickup.workerId}
    WHERE ${taxFilingCase.id} = ${request.taxFilingCaseId} AND ${taxFilingCase.createdByUserId} = ${request.clientUserId}
      AND ${taxFilingCase.taxYear} = 2026 AND ${taxFilingCase.serviceCode} = 'individual_return'
      AND ${phase}
      AND ${clients.userId} = ${request.clientUserId} AND ${clients.revision} = ${request.clientAccessRevision}
      AND ${clients.revokedAt} IS NULL
      AND ${preparationCase.readinessCurrent} AND ${preparationCase.consentCurrent}
      AND ${preparationPickup.id} = ${request.assignmentId} AND ${preparationPickup.state} = 'assigned'
      AND ${preparationPickup.endedAt} IS NULL AND ${preparationPickup.workerId} = ${request.staffUserId}
      AND ${preparationPickup.workerRevision} = ${request.staffMembershipRevision}
      AND ${workspaceMembership.state} = 'active' AND ${workspaceMembership.revision} = ${request.staffMembershipRevision}
      ${ordinaryAuthority}
      AND (${request.submissionId}, ${request.clientUserId}) = (SELECT ${sends.id}, ${sends.actorUserId} FROM ${sends}
        WHERE ${sends.taxFilingCaseId} = ${taxFilingCase.id} ORDER BY ${sends.createdAt} DESC, ${sends.id} DESC LIMIT 1))`;
}

async function requestAuthority(transaction: TaxFilingCaseTransaction,
  scope: Omit<RequestAuthority, 'clientUserId' | 'clientAccessRevision'>): Promise<RequestAuthority | null> {
  const [send] = await latestSend(transaction, scope.taxFilingCaseId);
  if (!send || send.id !== scope.submissionId || send.userId === scope.staffUserId) return null;
  const [client] = await transaction.select({ revision: clients.revision }).from(clients)
    .innerJoin(taxFilingCase, and(eq(taxFilingCase.id, clients.taxFilingCaseId), eq(taxFilingCase.createdByUserId, clients.userId)))
    .innerJoin(user, and(eq(user.id, clients.userId), eq(user.emailVerified, true)))
    .where(and(eq(clients.taxFilingCaseId, scope.taxFilingCaseId), eq(clients.userId, send.userId), isNull(clients.revokedAt)));
  return client ? { ...scope, clientUserId: send.userId, clientAccessRevision: client.revision } : null;
}

async function documentRequestPublication(transaction: TaxFilingCaseTransaction, request: RequestAuthority & { id: string },
  origin: string, ordinary?: OrdinaryPrivateFileRequestPolicy): Promise<DocumentRequestNoticePublication | null> {
  const { readPrimaryCaseNoticeRecipientInTransaction } = await import('./replacement-notices');
  const pending = sql<boolean>`EXISTS (SELECT 1 FROM ${slots}
    WHERE ${slots.taxFilingCaseId} = ${request.taxFilingCaseId} AND ${slots.requestId} = ${request.id}
      AND ${slots.versionId} IS NULL)`;
  const admittedStaff = ordinary ? sql<boolean>`true` : requestReviewGrant(request);
  const recipient = await readPrimaryCaseNoticeRecipientInTransaction(transaction, request.taxFilingCaseId, request.clientUserId,
    sql<boolean>`(${requestCurrent(transaction, request, ordinary)}) AND ${pending} AND ${admittedStaff}`);
  if (!recipient || recipient.membershipRevision !== request.clientAccessRevision) return null;
  return { fileRequestId: request.id, taxFilingCaseId: request.taxFilingCaseId, ...recipient, origin };
}

/** The worker separately checks the saved delivery and its exact current lease. */
export async function readDocumentRequestLinkInTransaction(transaction: TaxFilingCaseTransaction,
  expected: DocumentRequestNoticePublication, policy: NoticePolicy): Promise<string | null> {
  const caseId = expected.taxFilingCaseId;
  const ordinary = 'currentCaseAuthority' in policy ? policy : undefined;
  if (expected.origin !== policy.origin || 'caseId' in policy && caseId !== policy.caseId
    || ordinary?.reservedPracticeCaseIds.includes(caseId)) return null;
  try { canonicalOrigin(policy.origin); } catch { return null; }
  const href = clientRequestedFilesPath(caseId, expected.fileRequestId);
  if (!href) return null;
  const [filing] = await createTaxFilingCaseLockQuery(transaction, caseId, false);
  if (!filing) return null;
  const [request] = await transaction.select({ id: requests.id, taxFilingCaseId: requests.taxFilingCaseId,
    submissionId: requests.submissionId, assignmentId: requests.assignmentId, staffUserId: requests.staffUserId,
    staffMembershipRevision: requests.staffMembershipRevision, clientUserId: requests.clientUserId,
    clientAccessRevision: requests.clientAccessRevision }).from(requests).where(and(eq(requests.taxFilingCaseId, caseId),
    eq(requests.id, expected.fileRequestId), eq(requests.clientUserId, expected.recipientUserId))).limit(1);
  if (!request) return null;
  const current = await documentRequestPublication(transaction, request, policy.origin, ordinary);
  if (!current || current.membershipRevision !== expected.membershipRevision
    || current.recipientEmail !== expected.recipientEmail || current.locale !== expected.locale) return null;
  return new URL(`/${current.locale}${href}`, policy.origin).href;
}

export async function requestPrivateCaseFiles(headers: Headers, value: unknown, policy: string | OrdinaryPrivateFileRequestPolicy,
  notice?: DocumentRequestNoticeCapture) {
  const fields = ['expectedViewerUserId', 'expectedViewerSessionId', 'taxFilingCaseId', 'submissionId', 'requestId', 'slots'];
  const input = inputObject(value, [...fields, 'instruction']);
  if (fields.some(field => !Object.hasOwn(input, field))) invalidInput();
  const taxFilingCaseId = uuid(input.taxFilingCaseId), submissionId = uuid(input.submissionId), id = uuid(input.requestId);
  const definitions = parseSlots(input.slots);
  const instruction = Object.hasOwn(input, 'instruction') ? boundedText(input.instruction, 240) : null;
  if (instruction && /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(instruction)) invalidInput();
  const ordinary = typeof policy === 'string' ? undefined : policy;
  if (typeof policy === 'string' ? taxFilingCaseId !== policy
    : !policy.canCreate || policy.reservedPracticeCaseIds.includes(taxFilingCaseId)) accessDenied();
  let completion: SQL<boolean> | undefined;
  return withWorkspaceActor(headers, { write: true,
    expectedViewer: { userId: accountId(input.expectedViewerUserId), sessionId: accountId(input.expectedViewerSessionId) },
    ...(ordinary ? { completionCheck: async () => {
      if (!completion) accessDenied();
      return completion;
    } } : {}),
  }, async context => {
    const { transaction, binding } = context;
    const enrollment = await readPreparationFactEnrollment(context);
    await lockTaxFilingCase(transaction, taxFilingCaseId, true);
    if (ordinary && enrollment.kind !== 'enrolled-senior') accessDenied();
    const { assignmentId } = await assertPreparationFactAssignment(context, taxFilingCaseId, enrollment,
      ordinary ? undefined : 'PREP_IN_PROGRESS');
    if (ordinary) {
      await readPreparationIntakeSubmissionInTransaction(context, taxFilingCaseId, submissionId, { ordinaryCaseId: taxFilingCaseId, assignmentId });
    } else {
      await readPreparationIntakeSubmissionInTransaction(context, taxFilingCaseId, submissionId);
    }
    const authority = await requestAuthority(transaction, { taxFilingCaseId, submissionId, assignmentId,
      staffUserId: binding.userId, staffMembershipRevision: enrollment.membershipRevision });
    if (!authority) accessDenied();
    const current = requestCurrent(transaction, authority, ordinary);
    if (ordinary && (await transaction.execute(sql`SELECT ${current} AS current`)).rows[0]?.current !== true) accessDenied();
    const [previous] = await transaction.select().from(requests).where(eq(requests.taxFilingCaseId, taxFilingCaseId));
    const values = { ...authority, id, staffSessionId: binding.sessionId, instruction };
    if (!previous) {
      // Leave the server-default time and empty version out of the INSERT
      // column lists. The restricted Web role cannot insert either column.
      const inserted = await transaction.execute(sql`INSERT INTO ${requests}
        (id, tax_filing_case_id, submission_id, assignment_id, staff_user_id, staff_session_id,
          staff_membership_revision, client_user_id, client_access_revision, instruction)
        VALUES (${id}, ${taxFilingCaseId}, ${submissionId}, ${assignmentId}, ${values.staffUserId}, ${values.staffSessionId},
          ${values.staffMembershipRevision}, ${values.clientUserId}, ${values.clientAccessRevision}, ${instruction})
        ON CONFLICT DO NOTHING RETURNING id`);
      if (inserted.rows.length !== 1) changed('CASE_FILE_REQUEST_CHANGED');
      const entries = definitions.map(({ tag, allowedContentTypes }, index) =>
        sql`(${randomUUID()}, ${taxFilingCaseId}, ${id}, ${index + 1}, ${tag}, ${sql.param(allowedContentTypes)}::text[])`);
      await transaction.execute(sql`INSERT INTO ${slots} (id, tax_filing_case_id, request_id, position, tag, allowed_content_types)
        VALUES ${sql.join(entries, sql`, `)}`);
    }
    const [request] = previous ? [previous] : await transaction.select().from(requests).where(eq(requests.taxFilingCaseId, taxFilingCaseId));
    if (!request) changed('CASE_FILE_REQUEST_CHANGED');
    if (Object.entries(values).some(([key, entry]) => key !== 'staffSessionId' && request[key as keyof RequestRow] !== entry)) {
      changed('CASE_FILE_REQUEST_CHANGED');
    }
    const files = await readSlots(transaction, request);
    if (canonicalGuidedJson(files.map(({ tag, allowedContentTypes }) => ({ tag, allowedContentTypes }))) !== canonicalGuidedJson(definitions)) {
      changed('CASE_FILE_REQUEST_CHANGED');
    }
    await assertIntakeReviewGrant(context, [taxFilingCaseId]);
    if ((await transaction.execute(sql`SELECT ${current} AS current`)).rows[0]?.current !== true) accessDenied();
    if (!previous && ordinary) {
      const publication = await documentRequestPublication(transaction, request, ordinary.origin, ordinary);
      if (!publication) accessDenied();
      const { enqueueDocumentRequestNotice, fromDrizzle } = await import('@jambo-finance/mail/queue');
      await enqueueDocumentRequestNotice(fromDrizzle(transaction, sql), publication);
      if (canonicalGuidedJson(await documentRequestPublication(transaction, request, ordinary.origin, ordinary))
        !== canonicalGuidedJson(publication)) changed('CASE_FILE_REQUEST_CHANGED');
    } else if (!previous && notice) {
      const publication = await documentRequestPublication(transaction, request, notice.origin);
      if (publication) {
        await notice.enqueue(transaction, publication);
        const current = await documentRequestPublication(transaction, request, notice.origin);
        if (canonicalGuidedJson(current) !== canonicalGuidedJson(publication)) changed('CASE_FILE_REQUEST_CHANGED');
      }
    }
    completion = current;
    return { viewer: { userId: binding.userId, sessionId: binding.sessionId }, taxFilingCaseId, submissionId,
      request: protectedRequestSummary(request, files) };
  });
}

async function findClientRequest(transaction: TaxFilingCaseTransaction, binding: CurrentSessionBinding,
  caseId: string, requestId?: string) {
  const [request] = await transaction.select().from(requests).where(and(eq(requests.taxFilingCaseId, caseId),
    eq(requests.clientUserId, binding.userId), requestId === undefined ? undefined : eq(requests.id, requestId))).limit(1);
  return request;
}

export async function readDashboardPrivateFileRequestInTransaction(transaction: TaxFilingCaseTransaction,
  binding: CurrentSessionBinding, assertCurrent: ClientAssertion, enabledCaseId: string, ordinary?: OrdinaryPrivateFileRequestPolicy) {
  if (ordinary?.reservedPracticeCaseIds.includes(enabledCaseId)) return null;
  // A cheap recipient-only lookup avoids locking the Case for unrelated viewers.
  if (!await findClientRequest(transaction, binding, enabledCaseId)) return null;
  await lockTaxFilingCase(transaction, enabledCaseId, false);
  const request = await findClientRequest(transaction, binding, enabledCaseId);
  if (!request) return null;
  const current = requestCurrent(transaction, request, ordinary);
  if ((await transaction.execute(sql`SELECT ${current} AS current`)).rows[0]?.current !== true) return null;
  const files = await readSlots(transaction, request);
  await assertCurrent(current);
  return { viewerUserId: binding.userId, taxFilingCaseId: enabledCaseId, ...requestSummary(request, files) };
}

async function withClientRequest<Result>(binding: CurrentSessionBinding, taxFilingCaseId: string, requestId: string, write: boolean,
  work: (transaction: TaxFilingCaseTransaction, request: RequestRow, files: readonly Slot[]) => Promise<Result>,
  completion?: (result: Result) => SQL<boolean>, ordinary?: OrdinaryPrivateFileRequestPolicy) {
  if (ordinary?.reservedPracticeCaseIds.includes(taxFilingCaseId)) accessDenied();
  return getDatabase().transaction(async transaction => {
    await transaction.execute(sql`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`);
    await transaction.select({ id: user.id }).from(user).where(eq(user.id, binding.userId)).for('share');
    const { assertCurrent } = await lockDashboardSessionAccess(transaction, binding);
    if (!assertCurrent || !await findClientRequest(transaction, binding, taxFilingCaseId, requestId)) accessDenied();
    await lockTaxFilingCase(transaction, taxFilingCaseId, write);
    const request = await findClientRequest(transaction, binding, taxFilingCaseId, requestId);
    if (!request) accessDenied();
    const current = requestCurrent(transaction, request, ordinary);
    await assertCurrent(current);
    const result = await work(transaction, request, await readSlots(transaction, request));
    await assertCurrent(completion ? sql<boolean>`${current} AND (${completion(result)})` : current);
    return result;
  });
}

async function slotDocument(transaction: TaxFilingCaseTransaction, request: RequestRow, slot: Slot) {
  if (!slot.versionId) accessDenied();
  const document = await readReplacementDocument(transaction, { taxFilingCaseId: request.taxFilingCaseId,
    userId: request.clientUserId, versionId: slot.versionId, uploadRequestId: slot.id });
  if (document.kind !== 'support' || document.owner !== 'primary' || document.uploadedBy !== 'primary'
    || document.source || document.formNumber !== 1 || document.part !== 'whole'
    || document.caption !== privateRequestedFileCaption(slot.id, slot.tag)
    || !slot.allowedContentTypes.includes(document.contentType)) accessDenied();
  return document;
}

/** Called after Staff case/assignment and exact saved-package admission. */
export async function readRequestedAttachmentsInTransaction(transaction: TaxFilingCaseTransaction,
  scope: Readonly<Omit<RequestAuthority, 'clientUserId' | 'clientAccessRevision'>>, ordinary?: OrdinaryPrivateFileRequestPolicy) {
  if (ordinary?.reservedPracticeCaseIds.includes(scope.taxFilingCaseId)) return null;
  const [request] = await transaction.select().from(requests).where(eq(requests.taxFilingCaseId, scope.taxFilingCaseId)).limit(1);
  if (!request) {
    if (ordinary && !ordinary.canCreate) return null;
    const authority = await requestAuthority(transaction, scope);
    if (!authority) return null;
    const current = requestCurrent(transaction, authority, ordinary);
    if ((await transaction.execute(sql`SELECT ${current} AS current`)).rows[0]?.current !== true) return null;
    return { canRequestFiles: true as const, attachments: [], ...(ordinary ? { current } : {}) };
  }
  const current = requestCurrent(transaction, request, ordinary);
  if (request.submissionId !== scope.submissionId || request.assignmentId !== scope.assignmentId
    || request.staffUserId !== scope.staffUserId || request.staffMembershipRevision !== scope.staffMembershipRevision
    || (await transaction.execute(sql`SELECT ${current} AS current`)).rows[0]?.current !== true) return null;
  const files = await readSlots(transaction, request);
  const attachments = await Promise.all(files.filter(file => file.versionId).map(async file => ({
    tag: file.tag, document: await slotDocument(transaction, request, file),
  })));
  return { request: protectedRequestSummary(request, files), attachments, ...(ordinary ? { current } : {}) };
}

export async function readPrivateCaseFileRequest(headers: Headers, taxFilingCaseId: string, requestId: string,
  ordinary?: OrdinaryPrivateFileRequestPolicy) {
  const binding = await resolveCurrentSession(headers);
  return withClientRequest(binding, taxFilingCaseId, requestId, false, async (transaction, request, files) => {
    const documents = await Promise.all(files.map(file => file.versionId ? slotDocument(transaction, request, file) : null));
    const checks = await readDocumentSafety(transaction, taxFilingCaseId, documents.filter(document => document !== null));
    const safety = new Map(checks.map(check => [check.versionId, check]));
    return { viewerUserId: binding.userId, taxFilingCaseId, ...protectedRequestSummary(request, files), slots: files.map((file, index) => {
      const document = documents[index];
      return { slotId: file.id, tag: file.tag, allowedContentTypes: file.allowedContentTypes,
        receipt: document?.receipt ?? null, safety: document ? safety.get(document.versionId) ?? null : null };
    }) };
  }, undefined, ordinary);
}

type Storage = Pick<Awaited<ReturnType<typeof createIntakeDocumentStorage>>,
  'usesCloudCustody' | 'readDerivative' | 'stageReceive' | 'stageRetry' | 'receive' | 'retry'>;
export type GetOrdinaryRequestedFileStorage = () => Promise<Storage | undefined>;
type Upload = Pick<IntakeMockReceiveInput, 'contentType' | 'sizeBytes' | 'sha256' | 'fileData'>;
type Preview = Readonly<{ slotId: string; versionId: string; previewId: string; page: number }>;

async function admittedRequestStorage(getStorage: GetOrdinaryRequestedFileStorage, caseId: string): Promise<Storage> {
  const storage = await getStorage();
  if (!storage?.usesCloudCustody(caseId)) accessDenied();
  return storage;
}

export async function readPrivateCaseFilePreview(headers: Headers, taxFilingCaseId: string, requestId: string,
  preview: Preview, custody: Pick<Storage, 'readDerivative'> | GetOrdinaryRequestedFileStorage, signal: AbortSignal,
  ordinary?: OrdinaryPrivateFileRequestPolicy): Promise<Buffer> {
  if (Boolean(ordinary) !== (typeof custody === 'function')) accessDenied();
  const binding = await resolveCurrentSession(headers);
  const select = () => withClientRequest(binding, taxFilingCaseId, requestId, false, async (transaction, request, files) => {
    signal.throwIfAborted();
    const slot = files.find(file => file.id === preview.slotId);
    if (!slot || slot.versionId !== preview.versionId) accessDenied();
    const document = await slotDocument(transaction, request, slot);
    const [safety] = await readDocumentSafety(transaction, taxFilingCaseId, [document]);
    if (safety?.status !== 'safe' || safety.current !== true || safety.preview?.id !== preview.previewId) accessDenied();
    const derivative = await readDocumentDerivative(transaction, taxFilingCaseId, document, safety, preview.page);
    return { derivative, authority: canonicalGuidedJson({ document, safety, derivative }), proof: documentSafetyPredicate(taxFilingCaseId, document, safety) };
  }, result => result.proof, ordinary);
  const before = await select();
  signal.throwIfAborted();
  const storage = typeof custody === 'function' ? await admittedRequestStorage(custody, taxFilingCaseId) : custody;
  signal.throwIfAborted();
  // Private storage I/O takes place after the Case and native session locks are released.
  const loaded = await storage.readDerivative(before.derivative.id);
  try {
    signal.throwIfAborted();
    const after = await select();
    if (before.authority !== after.authority || canonicalGuidedJson(loaded.receipt) !== canonicalGuidedJson(after.derivative)) accessDenied();
    signal.throwIfAborted();
    return loaded.bytes;
  } catch (error) {
    loaded.bytes.fill(0);
    throw error;
  }
}

function uploadedSlot(files: readonly Slot[], slotId: string, upload?: Upload): Slot {
  const slot = files.find(file => file.id === slotId);
  if (!slot || upload && !slot.allowedContentTypes.includes(upload.contentType)) accessDenied();
  return slot;
}

/** Intake's normal custody owns exact bytes and retry validation. Never hold
 * a Case lock during cloud I/O. Commit the slot, immutable receipt and job together. */
export async function uploadPrivateCaseFile(headers: Headers, taxFilingCaseId: string, requestId: string,
  slotId: string, custody: Storage | GetOrdinaryRequestedFileStorage, signal: AbortSignal, upload?: Upload,
  ordinary?: OrdinaryPrivateFileRequestPolicy) {
  if (Boolean(ordinary) !== (typeof custody === 'function')) accessDenied();
  const binding = await resolveCurrentSession(headers);
  const scopedSlotId = uuid(slotId);
  const native = { taxFilingCaseId, userId: binding.userId };
  const receiveInput = (slot: Slot, selected: Upload): IntakeMockReceiveInput => ({ ...selected, ...native,
    sessionId: binding.sessionId, requestId: slot.id, kind: 'support', owner: 'primary', formNumber: 1, part: 'whole',
    caption: privateRequestedFileCaption(slot.id, slot.tag) });
  const slotForStaging = () => withClientRequest(binding, taxFilingCaseId, requestId, false,
    async (_transaction, _request, files) => uploadedSlot(files, scopedSlotId, upload), undefined, ordinary);
  const stagedSlot = typeof custody === 'function' || custody.usesCloudCustody(taxFilingCaseId) ? await slotForStaging() : undefined;
  signal.throwIfAborted();
  const storage = typeof custody === 'function' ? await admittedRequestStorage(custody, taxFilingCaseId) : custody;
  let staged: IntakeMockUploadReference | undefined;
  if (stagedSlot) {
    signal.throwIfAborted();
    staged = upload ? await storage.stageReceive(receiveInput(stagedSlot, upload), undefined, 'case-file-request')
      : await storage.stageRetry(stagedSlot.id, native, 'case-file-request');
  }
  return withClientRequest(binding, taxFilingCaseId, requestId, true, async (transaction, request, files) => {
    const slot = uploadedSlot(files, scopedSlotId, upload);
    const service = createIntakeDocumentSafetyService(ordinary ? { wakeAfterCommit: true } : undefined);
    signal.throwIfAborted();
    const stored = upload ? await storage.receive(receiveInput(slot, upload), undefined, documentId =>
      service.assertDocumentWriteSlot(transaction, taxFilingCaseId, documentId).then(() => {}), 'case-file-request')
      : await storage.retry(slot.id, native, 'case-file-request');
    if (stagedSlot && canonicalGuidedJson(stored) !== canonicalGuidedJson(staged)) changed('CASE_FILE_REQUEST_CHANGED');
    const document = stored.documentReceipt;
    if (stored.uploadRequestId !== slot.id || stored.replacesVersionId || stored.spousePersonBindingHash
      || document.kind !== 'support' || document.owner !== 'primary' || document.source
      || document.caption !== privateRequestedFileCaption(slot.id, slot.tag)
      || document.part !== 'whole' || document.formNumber !== 1 || !slot.allowedContentTypes.includes(document.contentType)) accessDenied();
    if (slot.versionId) {
      if (slot.versionId !== document.versionId || canonicalGuidedJson(await slotDocument(transaction, request, slot))
        !== canonicalGuidedJson(document)) changed('CASE_FILE_REQUEST_CHANGED');
    } else {
      signal.throwIfAborted();
      await service.registerDocumentVersion(transaction, { ...stored, taxFilingCaseId, uploaderUserId: binding.userId });
      const saved = await transaction.update(slots).set({ versionId: document.versionId })
        .where(and(eq(slots.id, slot.id), eq(slots.requestId, requestId), eq(slots.taxFilingCaseId, taxFilingCaseId), isNull(slots.versionId)))
        .returning({ id: slots.id });
      if (saved.length !== 1) changed('CASE_FILE_REQUEST_CHANGED');
    }
    signal.throwIfAborted();
    return { viewerUserId: binding.userId, taxFilingCaseId, requestId, slotId: slot.id, receipt: document.receipt };
  }, undefined, ordinary);
}
