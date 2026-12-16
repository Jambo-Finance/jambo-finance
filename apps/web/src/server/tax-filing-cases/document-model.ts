import { createHash } from 'node:crypto';
import { APIError } from 'better-auth/api';
import { eq } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import * as authenticationSchema from '../../database/authentication.ts';
import { taxFilingCase } from '../../database/tax-filing-cases.ts';
import type { taxFilingCaseDocumentVersion as version, taxFilingCaseDocumentProcessingAttempt as attempt,
  taxFilingCaseDocumentProcessingResult as result } from '../../database/tax-filing-case-document-safety.ts';
import { guidedIntakeMaximumBytes, isGuidedDocumentReceipts, orderSubmittedFiles } from '../../features/client-account/intake-contracts.ts';
import type { GuidedDocumentReceipt } from '../../features/client-account/intake-contracts.ts';
import type { CustodyIdentity, CustodyLocator } from './intake-s3-custody.ts';

// The Node processing boundary shares domain data and locks, never request identity.
export type DocumentDatabase = NodePgDatabase<typeof authenticationSchema>;
export type DocumentTransaction = Parameters<Parameters<DocumentDatabase['transaction']>[0]>[0];

/** Keep Drizzle's CJS declaration/runtime identity on the model side of the ESM operator boundary. */
export function createDocumentProcessingDatabase(pool: Pool): DocumentDatabase {
  return drizzle({ client: pool, schema: authenticationSchema });
}

export function invalidInput(): never {
  throw new APIError('BAD_REQUEST', { code: 'TAX_FILING_CASE_INVALID_INPUT', message: 'Check the tax filing case and try again.' });
}

export function accessDenied(): never {
  // Do not distinguish a missing tax filing case from a tax filing case the person cannot access.
  throw new APIError('FORBIDDEN', { code: 'TAX_FILING_CASE_ACCESS_DENIED', message: 'This tax filing case is not available to you.' });
}

export function changed(code = 'TAX_FILING_CASE_CHANGED'): never {
  throw new APIError('CONFLICT', { code, message: 'The tax filing case changed. Refresh it before trying again.' });
}

export function uuid(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) invalidInput();
  return value.toLowerCase();
}

function invalidGuidedInput(): never { throw new APIError('BAD_REQUEST', { code: 'INVALID_REQUEST' }); }

/** Objects are ordered for retry fingerprints. Array order and stable source
 * identifiers retain the client's partial draft, including hidden branches. */
function canonicalValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (!value.isWellFormed() || value.includes('\0')) invalidGuidedInput();
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([, entry]) => entry !== undefined).sort(([first], [second]) => first < second ? -1 : first > second ? 1 : 0)
    .map(([key, entry]) => [key, canonicalValue(entry)]));
  return value;
}

export function canonicalGuidedJson(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined || Buffer.byteLength(serialized, 'utf8') > guidedIntakeMaximumBytes) invalidGuidedInput();
  return JSON.stringify(canonicalValue(value));
}


/** Finite LOCAL/SYNTHETIC policy, not approval of production sizes or custody.
 * A hash identifies validation semantics; it does not certify an engine/build. */
export const documentSafetyPolicy = Object.freeze({
  id: 'synthetic-quarantine-v1', maximumSourceBytes: 256 * 1024,
  maximumPages: 20, maximumPageBytes: 4 * 1024 * 1024,
  maximumAttemptMilliseconds: 120_000, maximumAttempts: 3, maximumEvidenceHours: 24,
});
export const digest = (value: unknown) => createHash('sha256').update(canonicalGuidedJson(value)).digest('hex');

/** A selected submission retains only the files sent. Its digest still binds
 * the entire draft, including files the client kept out of this submission. */
export function submissionFilesMatchDraft(draft: readonly GuidedDocumentReceipt[],
  submitted: readonly GuidedDocumentReceipt[], draftFilesHash?: string): boolean {
  if (draftFilesHash === undefined) return canonicalGuidedJson(draft) === canonicalGuidedJson(submitted);
  if (!submitted.length || digest(draft) !== draftFilesHash) return false;
  const selectedIds = new Set(submitted.map(file => file.versionId));
  const matches = orderSubmittedFiles(draft.filter(file => selectedIds.has(file.versionId)));
  return matches !== null && selectedIds.size === submitted.length && canonicalGuidedJson(matches) === canonicalGuidedJson(submitted);
}
export const documentSafetyPolicySha256 = digest(documentSafetyPolicy);
export const hash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
export type Version = typeof version.$inferSelect;
export type Attempt = typeof attempt.$inferSelect;
export type Result = typeof result.$inferSelect;
export type DocumentDerivative = Readonly<{ id: string; page: number; sha256: string; sizeBytes: number; contentType: 'image/png';
  custody?: CustodyLocator }>;

/** The ledger binds the exact provider version without exposing it to the UI. */
export function isDocumentCustodyLocator(value: unknown, identity: CustodyIdentity): value is CustodyLocator {
  const fields = ['provider', 'storeId', 'key', 'versionId', 'sha256', 'sizeBytes', 'contentType'];
  return object(value) && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))
    && typeof value.storeId === 'string'
    && (value.provider === 's3-development' && /^s3-development-[0-9a-f]{64}$/.test(value.storeId)
        && value.key === `synthetic/quarantine/${identity.kind}/${identity.id}`
      || value.provider === 's3-intake' && /^s3-intake-[0-9a-f]{64}$/.test(value.storeId)
        && value.key === `intake/quarantine/${identity.kind}/${identity.id}`)
    && typeof value.versionId === 'string' && value.versionId !== 'null'
    && value.versionId.length > 0 && value.versionId.length <= 1024 && !/[^!-~]/.test(value.versionId)
    && value.sha256 === identity.sha256 && value.sizeBytes === identity.sizeBytes && value.contentType === identity.contentType;
}

export function checkedFile(file: GuidedDocumentReceipt): GuidedDocumentReceipt {
  if (!isGuidedDocumentReceipts([file]) || file.receipt.sizeBytes > documentSafetyPolicy.maximumSourceBytes) invalidInput();
  return JSON.parse(canonicalGuidedJson(file)) as GuidedDocumentReceipt;
}
export function sameVersion(saved: Version, caseId: string, file: GuidedDocumentReceipt): boolean {
  const metadata = saved.sourceMetadata;
  return saved.id === file.versionId && saved.taxFilingCaseId === caseId && saved.documentId === file.receipt.documentId
    && saved.sha256 === file.receipt.sha256 && saved.sizeBytes === file.receipt.sizeBytes
    && saved.contentType === file.contentType && saved.policySha256 === documentSafetyPolicySha256
    && canonicalGuidedJson(saved.receipt) === canonicalGuidedJson(file.receipt)
    && object(metadata) && metadata.taxFilingCaseId === caseId && metadata.uploaderUserId === saved.uploaderUserId
    && canonicalGuidedJson(metadata.document) === canonicalGuidedJson(file) && digest(metadata) === saved.sourceBindingSha256
    && (metadata.custody === undefined || isDocumentCustodyLocator(metadata.custody, { kind: 'original', id: file.versionId,
      sha256: file.receipt.sha256, sizeBytes: file.receipt.sizeBytes, contentType: file.contentType }));
}

export function derivatives(value: unknown): readonly DocumentDerivative[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > documentSafetyPolicy.maximumPages) return null;
  const keys = ['id', 'page', 'sha256', 'sizeBytes', 'contentType'];
  if (!value.every((page, index) => object(page) && Object.keys(page).length === keys.length + (Object.hasOwn(page, 'custody') ? 1 : 0)
    && keys.every(key => Object.hasOwn(page, key)) && hash(page.id) && hash(page.sha256)
    && page.page === index + 1 && page.contentType === 'image/png'
    && typeof page.sizeBytes === 'number' && Number.isSafeInteger(page.sizeBytes)
    && page.sizeBytes > 0 && page.sizeBytes <= documentSafetyPolicy.maximumPageBytes
    && (page.custody === undefined || isDocumentCustodyLocator(page.custody, { kind: 'derivative', id: page.id as string,
      sha256: page.sha256 as string, sizeBytes: page.sizeBytes, contentType: 'image/png' })))
    || new Set(value.map(page => page.id)).size !== value.length) return null;
  return value as readonly DocumentDerivative[];
}

/** Evidence is emitted by the separately scoped actual processor, never the web
 * body or camera code. Presence alone is not engine acceptance: worker composition
 * must pin the build and verified signature receipt before it may publish. */
export type DocumentProcessingEvidence = Readonly<{
  schema: 1;
  inputSha256: string;
  inputSizeBytes: number;
  sourceContentType: GuidedDocumentReceipt['contentType'];
  content: Readonly<{ verdict: 'valid'; encrypted: false }>;
  scanner: Readonly<{ engine: 'clamav'; version: string; executableSha256: string;
    signatureSha256: string; signatureReceiptSha256: string; signatureVerifiedAt: string; signaturePublishedAt: string;
    verdict: 'clean' }>;
  renderer: Readonly<{ name: string; version: string; executableSha256: string }>;
  pages: readonly Readonly<{ id: string; sha256: string; verdict: 'clean'; parsed: true }>[];
}>;
export function evidence(value: unknown, source: Version, pages: readonly DocumentDerivative[]): value is DocumentProcessingEvidence {
  if (!object(value) || value.schema !== 1 || value.inputSha256 !== source.sha256 || value.inputSizeBytes !== source.sizeBytes
    || value.sourceContentType !== source.contentType || !object(value.content)
    || value.content.verdict !== 'valid' || value.content.encrypted !== false
    || !object(value.scanner) || value.scanner.engine !== 'clamav' || value.scanner.verdict !== 'clean'
    || typeof value.scanner.version !== 'string' || !value.scanner.version.length || value.scanner.version.length > 128
    || !hash(value.scanner.executableSha256) || !hash(value.scanner.signatureSha256) || !hash(value.scanner.signatureReceiptSha256)
    || typeof value.scanner.signatureVerifiedAt !== 'string' || !Number.isFinite(Date.parse(value.scanner.signatureVerifiedAt))
    || typeof value.scanner.signaturePublishedAt !== 'string' || !Number.isFinite(Date.parse(value.scanner.signaturePublishedAt))
    || !object(value.renderer) || typeof value.renderer.name !== 'string' || !value.renderer.name.length
    || typeof value.renderer.version !== 'string' || !value.renderer.version.length || !hash(value.renderer.executableSha256)
    || !Array.isArray(value.pages) || value.pages.length !== pages.length) return false;
  const originalCustody = object(source.sourceMetadata) ? source.sourceMetadata.custody : undefined;
  if (!pages.every(page => originalCustody === undefined ? page.custody === undefined
    : object(originalCustody) && page.custody?.storeId === originalCustody.storeId)) return false;
  return value.pages.every((page, index) => object(page) && page.id === pages[index].id
    && page.sha256 === pages[index].sha256 && page.verdict === 'clean' && page.parsed === true);
}


/** The same owning Case row query is consumed by request and processing locks. */
export function createTaxFilingCaseLockQuery(transaction: DocumentTransaction, taxFilingCaseId: string, write: boolean) {
  return transaction.select({
    id: taxFilingCase.id, taxYear: taxFilingCase.taxYear,
    workflowState: taxFilingCase.workflowState, revision: taxFilingCase.revision,
  }).from(taxFilingCase).where(eq(taxFilingCase.id, taxFilingCaseId)).for(write ? 'update' : 'share');
}

/** Processing has no native principal; its restricted role only takes Case UPDATE. */
export async function lockProcessingTaxFilingCase(transaction: DocumentTransaction, taxFilingCaseId: string, write: boolean) {
  const [filing] = await createTaxFilingCaseLockQuery(transaction, taxFilingCaseId, write);
  if (!filing) accessDenied();
  return filing;
}
