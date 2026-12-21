import 'server-only';

import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { isAPIError } from 'better-auth/api';
import { sql } from 'drizzle-orm';
import type { OfficePreparationFeeProfile } from '../../configuration/reviewed-return-deployment';
import { residenceStates } from '../../features/client-account/residence-states';
import { isUuidV4 } from '../../lib/route-identifiers';
import { isLocalPreparationPilotEnabled } from './preparation-pilot';
import { readRequestBody } from './request';
import type { ManualFilingPolicy } from './manual-filing';
import type { OfficeCheckoutDestinationReader, PreparationFeeCheckoutPolicy, PreparationFeeReadPolicy,
  StaffPreparationFeePolicy } from './preparation-fee';
import { readClientReviewedReturn, readClientReviewedReturnCopy, readPracticeReviewedReturnCopy, readStaffReviewedReturn,
  recordStaffReviewedReturn, respondToReviewedReturn, type ReviewedReturnCopyCustody, type ReviewedReturnPolicy,
  type ReviewedReturnPracticeArtifactReader } from './reviewed-return';

const path = '/api/tax-filing-cases/reviewed-return';
const maximumBytes = 8_192;
const responseHeaders = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
  Vary: 'Cookie, Origin, Sec-Fetch-Site' };
const uuid = (value: unknown): value is string => typeof value === 'string'
  && value === value.toLowerCase() && isUuidV4(value);
const opaque = (value: unknown): value is string => typeof value === 'string' && value.length > 0
  && value.length <= 256 && value.trim() === value && value.isWellFormed()
  && ![...value].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
function exact(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  return Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key)) ? row : undefined;
}
const failure = (code: string, status: number) => Response.json({ code }, { status, headers: responseHeaders });

async function privateReviewedReturnDirectory(root: string): Promise<string> {
  const directory = join(root, 'reviewed-return');
  for (const candidate of [root, directory]) {
    const state = await lstat(candidate);
    if (!state.isDirectory() || state.uid !== process.getuid?.() || (state.mode & 0o077) !== 0) {
      throw new Error('Private return copy unavailable');
    }
  }
  return directory;
}

/** First practice copy only: no provider URLs or arbitrary browser paths.
 * The operator-owned registry and dedicated private directory must both exist.
 * This reader never writes custody or grants and is not the Intake S3 reader. */
function localCopyCustody(root: string): ReviewedReturnCopyCustody {
  return { async readExact(artifact, signal) {
    signal?.throwIfAborted();
    const locator = exact(artifact.storageLocator, ['provider', 'artifactVersionId']);
    if (locator?.provider !== 'local-reviewed-return' || locator.artifactVersionId !== artifact.artifactVersionId
      || !uuid(artifact.artifactVersionId) || !Number.isSafeInteger(artifact.sizeBytes)
      || artifact.sizeBytes < 5 || artifact.sizeBytes > 16 * 1024 * 1024) throw new Error('Private return copy unavailable');
    const directory = await privateReviewedReturnDirectory(root);
    const file = await open(join(directory, `${artifact.artifactVersionId}.pdf`),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat();
      if (!before.isFile() || before.uid !== process.getuid?.() || (before.mode & 0o077) !== 0
        || before.nlink !== 1 || before.size !== artifact.sizeBytes) throw new Error('Private return copy unavailable');
      const bytes = Buffer.alloc(artifact.sizeBytes);
      let offset = 0;
      while (offset < bytes.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new Error('Private return copy unavailable');
        offset += bytesRead;
      }
      const after = await file.stat();
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
        throw new Error('Private return copy unavailable');
      }
      signal?.throwIfAborted();
      return bytes;
    } finally { await file.close(); }
  } };
}

function configuredReviewedReturnCases(raw: string | undefined, caseIds: readonly string[]): ReviewedReturnPolicy['practiceCases'] | undefined {
  if (!raw || raw.length > maximumBytes) return;
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value) || value.length < 1 || value.length > caseIds.length) return;
  const states = new Set<string>(residenceStates.map(([code]) => code));
  const seen = new Set<string>();
  const practiceCases: ReviewedReturnPolicy['practiceCases'][number][] = [];
  for (const item of value) {
    const row = exact(item, ['taxFilingCaseId', 'requiredStateCodes']);
    if (!row || !uuid(row.taxFilingCaseId) || !caseIds.includes(row.taxFilingCaseId)
      || seen.has(row.taxFilingCaseId) || !Array.isArray(row.requiredStateCodes)
      || row.requiredStateCodes.some(code => typeof code !== 'string' || !states.has(code))
      || new Set(row.requiredStateCodes).size !== row.requiredStateCodes.length) return;
    seen.add(row.taxFilingCaseId);
    practiceCases.push({ taxFilingCaseId: row.taxFilingCaseId, requiredStateCodes: [...row.requiredStateCodes] });
  }
  return practiceCases;
}

type StaffOperations = Readonly<{
  manualFiling?: Omit<ManualFilingPolicy, 'reviewedReturn'>;
  preparationFee?: Omit<StaffPreparationFeePolicy, 'reviewedReturn'>;
}>;
type ClientOperations = Readonly<{
  preparationFee?: Omit<PreparationFeeCheckoutPolicy, 'reviewedReturn'>;
}>;
type OfficePreparationFee = Readonly<{
  policy: Omit<PreparationFeeReadPolicy, 'reviewedReturn'>;
  checkout: Omit<PreparationFeeCheckoutPolicy, 'reviewedReturn'>;
}>;
type OfficePreparationFeeBinding = Readonly<{
  forCase(caseId: string, reviewedReturn: ReviewedReturnPolicy): Readonly<{
    policy: OfficePreparationFee['policy']; reviewedReturn: ReviewedReturnPolicy; checkout?: OfficePreparationFee['checkout'];
  }> | undefined;
}>;
type ReviewedReturnRuntime = { policy: ReviewedReturnPolicy; custody: ReviewedReturnCopyCustody;
  onPracticeCopy?: Parameters<typeof readPracticeReviewedReturnCopy>[6];
  readPracticeArtifact?: ReviewedReturnPracticeArtifactReader; staffOperations?: StaffOperations; clientOperations?: ClientOperations;
  officePreparationFee?: OfficePreparationFeeBinding };

async function localManualFilingPolicy(practiceCases: ReviewedReturnPolicy['practiceCases']): Promise<StaffOperations['manualFiling']> {
  const raw = process.env.JAMBO_LOCAL_MANUAL_FILING_SCOPE;
  if (!raw || raw.length > 196) return;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return; }
  const scope = exact(value, ['caseId', 'officeId']);
  if (!scope || !uuid(scope.caseId) || !uuid(scope.officeId)) return;
  const practice = practiceCases.find(item => item.taxFilingCaseId === scope.caseId);
  if (!practice) return;
  const { readyPracticeFilingArtifact } = await import('./filing-attempts');
  return { caseId: scope.caseId, officeId: scope.officeId, lane: 'rehearsal', jurisdictions: ['federal', ...practice.requiredStateCodes],
    async readSignerAuthority(_transaction, { caseId, jurisdiction, returnVersionId, reviewRevision, artifactVersionId, artifactSha256, authorizationReference }) {
      return readyPracticeFilingArtifact({ caseId, jurisdiction, returnVersionId, reviewRevision, artifactVersionId,
        sha256: artifactSha256, authorizationReference });
    } };
}

export function composeOfficePreparationFee(profile?: OfficePreparationFeeProfile,
  readDestination?: OfficeCheckoutDestinationReader): OfficePreparationFee | OfficePreparationFeeBinding | undefined {
  if (!profile) return;
  const { termsId, providerAccountId, termsText, checkoutOrigin } = profile;
  const policyFor = (caseId: string) => ({ lane: 'office', caseId, termsId, providerAccountId, officeEvidence: { caseId } }) as const;
  if ('scopeKeys' in profile) {
    const scopeKeys = new Set(profile.scopeKeys);
    return { forCase(caseId, reviewedReturn) {
      if (!uuid(caseId) || !reviewedReturn.deployment) return;
      const scopes = reviewedReturn.deployment.scopes.filter(scope => scopeKeys.has(scope.scopeKey));
      if (scopes.length !== scopeKeys.size || !scopes.length) return;
      // The owning fee service checks the persisted preparation scope under
      // the Case lock, then uses the same scope in its completion guard.
      const policy = policyFor(caseId);
      return { policy, ...(typeof readDestination === 'function' && {
        checkout: { ...policy, termsText, checkoutOrigin, readOfficeCheckoutDestination: readDestination } }),
        reviewedReturn: { ...reviewedReturn, deployment: { ...reviewedReturn.deployment, scopes } } };
    } };
  }
  const policy = policyFor(profile.caseId);
  const checkout: OfficePreparationFee['checkout'] = { ...policy, termsText, checkoutOrigin,
    resolveOfficeCheckout(source) {
      if (source.providerAccountId !== providerAccountId) return null;
      const link = profile.checkoutLinks.find(candidate => candidate.invoiceId === source.invoiceId
        && candidate.agreementId === source.agreementId && candidate.providerInvoiceRef === source.providerInvoiceRef
        && candidate.checkoutLocator === source.checkoutLocator);
      return link?.checkoutUrl ?? null;
    },
  };
  return { policy, checkout };
}

let deployedRuntime: { settings: string; reviewReadyEnabled: boolean; readDestination?: OfficeCheckoutDestinationReader;
  runtime: ReviewedReturnRuntime } | undefined;

async function getDeployedReviewedReturnRuntime(origin: string,
  readDestination?: OfficeCheckoutDestinationReader): Promise<ReviewedReturnRuntime | undefined> {
  const settings = process.env.JAMBO_REVIEWED_RETURN_DEPLOYMENT;
  if (!settings) return;
  const [{ readCustomerReleaseStatus }, { getAuthenticationOrigin }, { readReviewedReturnDeploymentProfile }] = await Promise.all([
    import('../../configuration/customer-release'), import('../../configuration/authentication-access'),
    import('../../configuration/reviewed-return-deployment'),
  ]);
  if (origin !== getAuthenticationOrigin() || readCustomerReleaseStatus() !== 'ready') return;
  const reviewReadyEnabled = process.env.JAMBO_REVIEW_READY_MAIL_ENABLED === 'true'
    && process.env.CASE_NOTICE_READER_SOCKET_PATH === '/run/jambo-finance-case-notice/reader.sock';
  const cached = () => deployedRuntime?.settings === settings && deployedRuntime.reviewReadyEnabled === reviewReadyEnabled
    && deployedRuntime.readDestination === readDestination ? deployedRuntime.runtime : undefined;
  const active = cached();
  if (active) return active;
  const profile = readReviewedReturnDeploymentProfile(settings);
  if (!profile) return;
  const [{ S3Client }, { createReviewedReturnS3Custody }] = await Promise.all([
    import('@aws-sdk/client-s3'), import('./reviewed-return-custody'),
  ]);
  let reviewReadyNotice: ReviewedReturnPolicy['reviewReadyNotice'];
  if (reviewReadyEnabled) {
    const { enqueueReviewReadyNotice, fromDrizzle } = await import('@jambo-finance/mail/queue');
    reviewReadyNotice = { origin, enqueue: (transaction, publication) =>
      enqueueReviewReadyNotice(fromDrizzle(transaction, sql), publication) };
  }
  const existing = cached();
  if (existing) return existing;
  const reader = new S3Client({ region: profile.storage.region, ignoreConfiguredEndpointUrls: true,
    responseChecksumValidation: 'WHEN_REQUIRED' });
  const custody = createReviewedReturnS3Custody(profile.storage, reader);
  const fee = composeOfficePreparationFee(profile.officePreparationFee, readDestination);
  const singleCaseFee = fee && 'policy' in fee ? fee : undefined;
  const officePreparationFee = fee && 'forCase' in fee ? fee : undefined;
  const runtime = { policy: { practiceCases: [], deployment: { scopes: profile.scopes, admitsArtifact: custody.admitsArtifact },
    ...(profile.officeFilingRelease ? { officeFilingRelease: profile.officeFilingRelease } : {}),
    ...(reviewReadyNotice ? { reviewReadyNotice } : {}),
    ...(singleCaseFee ? { dashboardOffice: { preparationFee: singleCaseFee.policy } } : {}) }, custody,
    // A saved case setting can identify ledger history. It cannot open checkout.
    // Only the office-wide policy with a direct provider reader can do that.
    ...(singleCaseFee && { staffOperations: { preparationFee: singleCaseFee.policy } }),
    ...(officePreparationFee && { officePreparationFee }) };
  deployedRuntime = { settings, reviewReadyEnabled, readDestination, runtime };
  return runtime;
}

/** An admitted origin is supplied by the mounted route. The fixtures keep their explicit local settings. */
export async function getReviewedReturnRuntime(origin?: string,
  readOfficeCheckoutDestination?: OfficeCheckoutDestinationReader): Promise<ReviewedReturnRuntime | undefined> {
  if (isLocalPreparationPilotEnabled()) return getLocalReviewedReturnRuntime();
  if (!origin) return;
  if (process.env.JAMBO_REVIEWED_RETURN_DEPLOYMENT !== undefined) {
    return getDeployedReviewedReturnRuntime(origin, readOfficeCheckoutDestination);
  }
  if (process.env.JAMBO_LOCAL_REVIEWED_RETURN_CAPTURE_CASE_ID) return getLocalReviewedReturnCaptureRuntime(origin);
}

/** Explicit jurisdiction scope, restricted to the existing isolated local
 * preparation pilot and already configured mock cases. Never infer a required
 * state return from the client's residence or a request body. */
export async function getLocalReviewedReturnRuntime(): Promise<ReviewedReturnRuntime | undefined> {
  if (!isLocalPreparationPilotEnabled()) return;
  const { getIntakeMockConfiguration } = await import('./intake-mock-runtime');
  const configuration = getIntakeMockConfiguration();
  if (!configuration) return;
  try {
    const practiceCases = configuredReviewedReturnCases(process.env.JAMBO_LOCAL_REVIEWED_RETURN_CASES, configuration.caseIds);
    if (!practiceCases) return;
    const filingPracticeEnabled = process.env.JAMBO_LOCAL_PRACTICE_FILING_ENABLED === 'true';
    let reviewReadyNotice: ReviewedReturnPolicy['reviewReadyNotice'];
    let filingUpdateNotice: ReviewedReturnPolicy['filingUpdateNotice'];
    // The explicit socket-only practice may test durable intent with a capture
    // sender. Never enable the ordinary Mail worker or any wake relay here.
    if (process.env.JAMBO_LOCAL_REVIEWED_RETURN_NOTICE_ENABLED === 'true'
      && !process.env.MAIL_WAKE_SOCKET_PATH && !process.env.MAIL_WAKE_RELAY_SECRET) {
      const { enqueueReviewReadyNotice, fromDrizzle } = await import('@jambo-finance/mail/queue');
      const origin = process.env.BETTER_AUTH_URL!; // exact local origin already checked by the preparation pilot
      reviewReadyNotice = { origin, enqueue: (transaction, publication) =>
        enqueueReviewReadyNotice(fromDrizzle(transaction, sql), publication) };
    }
    if (filingPracticeEnabled && process.env.JAMBO_LOCAL_PRACTICE_FILING_NOTICE_ENABLED === 'true'
      && !process.env.MAIL_WAKE_SOCKET_PATH && !process.env.MAIL_WAKE_RELAY_SECRET) {
      const { enqueueFilingUpdateNotice, fromDrizzle } = await import('@jambo-finance/mail/queue');
      filingUpdateNotice = { origin: process.env.BETTER_AUTH_URL!, enqueue: (transaction, publication) =>
        enqueueFilingUpdateNotice(fromDrizzle(transaction, sql), publication) };
    }
    const policy = { practiceCases, ...(reviewReadyNotice ? { reviewReadyNotice } : {}),
      ...(filingPracticeEnabled && { filingPracticeEnabled: true as const }),
      ...(filingUpdateNotice ? { filingUpdateNotice } : {}) };
    const manualFiling = await localManualFilingPolicy(practiceCases);
    const { localPracticeVerification } = await import('../identity-review/form-8879-verification');
    return { policy, custody: localCopyCustody(configuration.root), ...(manualFiling ? { staffOperations: { manualFiling } } : {}),
      // The joint signing rehearsal counts only a successful in-app preview.
      // Other isolated exercises still use the original PDF download.
      onPracticeCopy: process.env.JAMBO_LOCAL_PRACTICE_SIGNING ? undefined : localPracticeVerification().opened,
      async readPracticeArtifact(headers, selection, read, recordDelivery) {
        const { createPracticeAuthorizationService } = await import('../identity-review/practice-authorization');
        const { createPracticeReviewedReturnReader } = await import('../identity-review/practice-reviewed-return');
        const practice = createPracticeAuthorizationService(createPracticeReviewedReturnReader(policy));
        return practice.withOwnPracticeAuthorizationArtifact(headers, selection, read, recordDelivery);
      } };
  } catch { return; }
}

/** Regular development Web can capture notices for one independently bound
 * practice case. The original socket runtime still owns practice signing. */
export async function getLocalReviewedReturnCaptureRuntime(origin: string): Promise<ReviewedReturnRuntime | undefined> {
  const caseId = process.env.JAMBO_LOCAL_REVIEWED_RETURN_CAPTURE_CASE_ID;
  const reviewReady = process.env.JAMBO_LOCAL_REVIEWED_RETURN_NOTICE_ENABLED === 'true';
  const filingPracticeEnabled = process.env.JAMBO_LOCAL_PRACTICE_FILING_ENABLED === 'true'
    && process.env.JAMBO_LOCAL_PRACTICE_FILING_NOTICE_ENABLED === 'true';
  if (process.env.NODE_ENV !== 'development' || !uuid(caseId) || (!reviewReady && !filingPracticeEnabled)
    || !process.env.JAMBO_DOCUMENT_PROCESSOR_PROFILE || process.env.MAIL_WAKE_RELAY_SECRET) return;
  const { getLocalAuthenticationOrigin } = await import('../../configuration/authentication-access');
  if (origin !== getLocalAuthenticationOrigin()) return;
  const local = new URL(origin);
  if (local.protocol !== 'http:' || local.hostname !== 'localhost' || !local.port) return;
  try {
    const { getIntakeDocumentRuntime } = await import('./intake-document-runtime');
    const intake = await getIntakeDocumentRuntime();
    const practice = intake?.configuration.secondPractice;
    if (!intake?.documentSafety || practice?.caseId !== caseId) return;
    const expectedEmail = practice.clientEmail;
    const { caseIds, root } = intake.configuration;
    const practiceCases = configuredReviewedReturnCases(process.env.JAMBO_LOCAL_REVIEWED_RETURN_CASES, caseIds);
    if (practiceCases?.length !== 1 || practiceCases[0].taxFilingCaseId !== caseId) return;
    await privateReviewedReturnDirectory(root);
    const { enqueueReviewReadyNotice, enqueueFilingUpdateNotice, fromDrizzle } = await import('@jambo-finance/mail/queue');
    function assertCaptureScope(targetCaseId: string, recipientEmail: string, targetOrigin: string) {
      if (targetCaseId !== caseId || recipientEmail !== expectedEmail || targetOrigin !== origin) {
        throw new Error('Exact fictional return notice capture scope required.');
      }
    }
    const policy: ReviewedReturnPolicy = { practiceCases,
      ...(reviewReady && { reviewReadyNotice: { origin, async enqueue(transaction, publication) {
        assertCaptureScope(publication.event.taxFilingCaseId, publication.recipientEmail, publication.origin);
        return enqueueReviewReadyNotice(fromDrizzle(transaction, sql), publication, 'capture-only');
      } } }),
      ...(filingPracticeEnabled && { filingPracticeEnabled: true, filingUpdateNotice: { origin, async enqueue(transaction, publication) {
        assertCaptureScope(publication.taxFilingCaseId, publication.recipientEmail, publication.origin);
        return enqueueFilingUpdateNotice(fromDrizzle(transaction, sql), publication, 'capture-only');
      } } }),
    };
    return { policy, custody: localCopyCustody(root) };
  } catch { return; }
}

/** The route separately applies the existing Auth ingress before this owning
 * operation parser. Every operation uses the current locked native service. */
export function createReviewedReturnRequestHandler({ origin, policy, custody, readPracticeArtifact, onPracticeCopy,
  measureProtectedFile, staffOperations, clientOperations, officePreparationFee }:
  ReviewedReturnRuntime & {
  origin: string;
  measureProtectedFile?: import('../authentication/database-trace').MeasureProtectedFile;
}) {
  if (new URL(origin).origin !== origin) throw new Error('Exact reviewed-return origin required');
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const suppliedOrigin = request.headers.get('origin');
    const fetchSite = request.headers.get('sec-fetch-site');
    const sameOriginRead = request.method === 'GET' && suppliedOrigin === null && fetchSite === 'same-origin';
    if (url.origin !== origin || url.pathname !== path || url.hash || request.headers.get('host') !== url.host
      || suppliedOrigin !== origin && !sameOriginRead || fetchSite !== null && fetchSite !== 'same-origin') return failure('FORBIDDEN', 403);
    try {
      request.signal.throwIfAborted();
      if (request.method === 'GET') {
        const keys = ['taxFilingCaseId', 'returnVersionId', 'reviewRevision', 'artifactVersionId'];
        const practice = url.searchParams.has('practice');
        if (practice) keys.push('practice');
        if ([...url.searchParams].length !== keys.length || keys.some(key => url.searchParams.getAll(key).length !== 1)) {
          return failure('INVALID_REQUEST', 400);
        }
        if (practice && url.searchParams.get('practice') !== '1') return failure('INVALID_REQUEST', 400);
        const taxFilingCaseId = url.searchParams.get('taxFilingCaseId'), returnVersionId = url.searchParams.get('returnVersionId');
        const artifactVersionId = url.searchParams.get('artifactVersionId'), revision = url.searchParams.get('reviewRevision');
        if (!uuid(taxFilingCaseId) || !uuid(returnVersionId) || !uuid(artifactVersionId) || !revision
          || !/^[1-9][0-9]{0,9}$/.test(revision) || Number(revision) > 2_147_483_647) return failure('INVALID_REQUEST', 400);
        const input = {
          taxFilingCaseId, returnVersionId, artifactVersionId, reviewRevision: Number(revision),
        };
        if (practice && !readPracticeArtifact) return failure('FORBIDDEN', 403);
        const result = practice && readPracticeArtifact
          ? await readPracticeReviewedReturnCopy(request.headers, input, readPracticeArtifact, custody, request.signal, measureProtectedFile, onPracticeCopy)
          : await readClientReviewedReturnCopy(request.headers, input, policy, custody, request.signal, measureProtectedFile);
        const documentName = 'kind' in result && result.kind === 'form-8879' ? 'unsigned-form-8879.pdf' : 'reviewed-return.pdf';
        const filename = practice || !policy.deployment ? `fictional-${documentName}` : documentName;
        try {
          request.signal.throwIfAborted();
          return new Response(new Uint8Array(result.bytes), { headers: { ...responseHeaders,
            'Content-Type': result.contentType, 'Content-Length': String(result.bytes.length),
            'Content-Disposition': `attachment; filename="${filename}"`,
            'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'; sandbox" } });
        } finally { result.bytes.fill(0); }
      }
      if (request.method !== 'POST') return failure('INVALID_REQUEST', 405);
      if (url.search || request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
        || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure('INVALID_REQUEST', 400);
      const length = request.headers.get('content-length');
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBytes)) return failure('INVALID_REQUEST', 413);
      let payload: unknown;
      try { payload = await readRequestBody(request, maximumBytes); } catch { return failure('INVALID_REQUEST', 400); }
      const envelope = exact(payload, ['operation', 'input']);
      if (!envelope) return failure('INVALID_REQUEST', 400);
      const { operation, input } = envelope;
      request.signal.throwIfAborted();
      let data: unknown;
      if (operation === 'staffRead') {
        const expected = exact(input, ['taxFilingCaseId', 'expectedViewerUserId', 'expectedViewerSessionId']);
        if (!expected || !uuid(expected.taxFilingCaseId) || !opaque(expected.expectedViewerUserId)
          || !opaque(expected.expectedViewerSessionId)) return failure('INVALID_REQUEST', 400);
        data = await readStaffReviewedReturn(request.headers, { taxFilingCaseId: expected.taxFilingCaseId,
          expectedViewerUserId: expected.expectedViewerUserId, expectedViewerSessionId: expected.expectedViewerSessionId }, policy);
      } else if (operation === 'staffWrite') data = await recordStaffReviewedReturn(request.headers, input, policy);
      else if (operation === 'clientRead') {
        const expected = exact(input, ['taxFilingCaseId']);
        if (!expected || !uuid(expected.taxFilingCaseId)) return failure('INVALID_REQUEST', 400);
        data = await readClientReviewedReturn(request.headers, expected.taxFilingCaseId, policy);
      } else if (operation === 'clientRespond') data = await respondToReviewedReturn(request.headers, input, policy);
      else if (policy.filingPracticeEnabled === true && (operation === 'filingStaffRead' || operation === 'filingStaffWrite')) {
        const { readStaffFilingHistory, recordPracticeFilingEvent } = await import('./filing-attempts');
        data = operation === 'filingStaffRead'
          ? await readStaffFilingHistory(request.headers, input, policy)
          : await recordPracticeFilingEvent(request.headers, input, policy);
      } else if (operation === 'manualFilingStaffEntry' || operation === 'manualFilingStaffRead' || operation === 'manualFilingStaffWrite') {
        const manual = staffOperations?.manualFiling;
        if (!manual) return failure('FORBIDDEN', 403);
        const { readStaffManualFilingEntry, readStaffManualFiling, recordManualFilingEvidence } = await import('./manual-filing');
        const manualPolicy = { ...manual, reviewedReturn: policy };
        if (operation === 'manualFilingStaffEntry') data = await readStaffManualFilingEntry(request.headers, input, manualPolicy);
        else if (operation === 'manualFilingStaffRead') data = await readStaffManualFiling(request.headers, input, manualPolicy);
        else data = await recordManualFilingEvidence(request.headers, input, manualPolicy);
      } else if (operation === 'preparationFeeStaffRead' || operation === 'preparationFeeStaffOffers'
        || operation === 'preparationFeeStaffWrite' || operation === 'preparationFeeClientRead'
        || operation === 'preparationFeeClientAccept' || operation === 'preparationFeeClientOpen') {
        let office: ReturnType<OfficePreparationFeeBinding['forCase']>;
        if (officePreparationFee) {
          const caseId = input && typeof input === 'object' && 'taxFilingCaseId' in input ? input.taxFilingCaseId : undefined;
          if (!uuid(caseId)) return failure('INVALID_REQUEST', 400);
          office = officePreparationFee.forCase(caseId, policy);
          if (!office) return failure('FORBIDDEN', 403);
        }
        const reviewedReturn = office?.reviewedReturn ?? policy;
        if (operation === 'preparationFeeStaffRead' || operation === 'preparationFeeStaffOffers' || operation === 'preparationFeeStaffWrite') {
          const fee = office?.policy ?? staffOperations?.preparationFee;
          if (!fee) return failure('FORBIDDEN', 403);
          const { readStaffPreparationFee, readStaffPreparationFeeOffers, writeStaffPreparationFee } = await import('./preparation-fee');
          const handleFee = operation === 'preparationFeeStaffRead' ? readStaffPreparationFee
            : operation === 'preparationFeeStaffOffers' ? readStaffPreparationFeeOffers : writeStaffPreparationFee;
          data = await handleFee(request.headers, input, { ...fee, reviewedReturn });
        } else {
          const fee = office ? office.checkout : clientOperations?.preparationFee;
          if (!fee) return failure('FORBIDDEN', 403);
          const { readOwnPreparationFeeCheckout, acceptOwnPreparationFeeCheckout, openOwnPreparationFeeCheckout } = await import('./preparation-fee');
          const handleFee = operation === 'preparationFeeClientRead' ? readOwnPreparationFeeCheckout
            : operation === 'preparationFeeClientAccept' ? acceptOwnPreparationFeeCheckout : openOwnPreparationFeeCheckout;
          data = await handleFee(request.headers, input, { ...fee, reviewedReturn });
        }
      } else return failure('INVALID_REQUEST', 400);
      request.signal.throwIfAborted();
      return Response.json({ data }, { headers: responseHeaders });
    } catch (error) {
      if (isAPIError(error) && [400, 401, 403, 409, 429].includes(error.statusCode)) {
        const code = typeof error.body?.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.body.code)
          ? error.body.code : 'REVIEWED_RETURN_UNAVAILABLE';
        return failure(code, error.statusCode);
      }
      return failure('REVIEWED_RETURN_UNAVAILABLE', 503);
    }
  };
}
