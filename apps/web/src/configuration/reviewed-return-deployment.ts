import { residenceStates } from '../features/client-account/residence-states.ts';

export type ReviewedReturnStorage = Readonly<{
  bucket: string;
  expectedBucketOwner: string;
  region: 'us-east-2';
  kmsKeyArn: string;
}>;

type OfficePreparationFeeSettings = Readonly<{
  termsId: string;
  providerAccountId: string;
  termsText: string;
  checkoutOrigin: string;
}>;

export type OfficePreparationFeeProfile = OfficePreparationFeeSettings & (Readonly<{
  caseId: string;
  checkoutLinks: readonly Readonly<{
    invoiceId: string;
    agreementId: string;
    providerInvoiceRef: string;
    checkoutLocator: string;
    checkoutUrl: string;
  }>[];
}> | Readonly<{ scopeKeys: readonly string[] }>);

type ReviewedReturnDeploymentProfile = Readonly<{
  scopes: readonly Readonly<{ scopeKey: string; taxYear: number; requiredStateCodes: readonly string[] }>[];
  storage: ReviewedReturnStorage;
  officeFilingRelease?: Readonly<{ officeId: string }>;
  officePreparationFee?: OfficePreparationFeeProfile;
}>;

function exact(value: unknown, keys: readonly string[], optional: readonly string[] = []): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  return keys.every(key => Object.hasOwn(row, key)) && Object.keys(row).every(key => keys.includes(key) || optional.includes(key))
    ? row : undefined;
}

function uuid(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[a-f0-9]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

function providerReference(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(value);
}

function readOfficePreparationFee(value: unknown, usedScopes: ReadonlySet<string>): OfficePreparationFeeProfile | undefined {
  const settingsKeys = ['termsId', 'providerAccountId', 'termsText', 'checkoutOrigin'];
  const office = exact(value, [...settingsKeys, 'scopeKeys']);
  const fee = office ?? exact(value, [...settingsKeys, 'caseId', 'checkoutLinks']);
  if (!fee || !uuid(fee.termsId) || !uuid(fee.providerAccountId)
    || typeof fee.termsText !== 'string' || !fee.termsText.trim() || !fee.termsText.isWellFormed()
    || Buffer.byteLength(fee.termsText) > 2_048 || /\p{Cc}/u.test(fee.termsText.replaceAll('\n', ''))
    || typeof fee.checkoutOrigin !== 'string' || Buffer.byteLength(fee.checkoutOrigin) > 253) return;
  const origin = URL.parse(fee.checkoutOrigin);
  if (origin?.protocol !== 'https:' || origin.origin !== fee.checkoutOrigin) return;
  const settings = { termsId: fee.termsId, providerAccountId: fee.providerAccountId,
    termsText: fee.termsText, checkoutOrigin: fee.checkoutOrigin };
  if (office) {
    const { scopeKeys } = office;
    if (!Array.isArray(scopeKeys) || !scopeKeys.length || new Set(scopeKeys).size !== scopeKeys.length
      || !scopeKeys.every((key): key is string => typeof key === 'string' && usedScopes.has(key))) return;
    return { ...settings, scopeKeys: [...scopeKeys] };
  }
  if (!uuid(fee.caseId) || !Array.isArray(fee.checkoutLinks)) return;
  const checkoutLinks: Extract<OfficePreparationFeeProfile, { caseId: string }>['checkoutLinks'][number][] = [];
  const locators = new Set<string>();
  for (const item of fee.checkoutLinks) {
    const link = exact(item, ['invoiceId', 'agreementId', 'providerInvoiceRef', 'checkoutLocator', 'checkoutUrl']);
    if (!link || !uuid(link.invoiceId) || !uuid(link.agreementId) || !providerReference(link.providerInvoiceRef)
      || !providerReference(link.checkoutLocator) || locators.has(link.checkoutLocator) || typeof link.checkoutUrl !== 'string'
      || Buffer.byteLength(link.checkoutUrl) > 2_048 || /\p{Cc}/u.test(link.checkoutUrl)) return;
    const url = URL.parse(link.checkoutUrl);
    if (url?.protocol !== 'https:' || url.origin !== origin.origin || url.href !== link.checkoutUrl
      || url.username || url.password || url.href.includes('#')) return;
    locators.add(link.checkoutLocator);
    checkoutLinks.push({ invoiceId: link.invoiceId, agreementId: link.agreementId, providerInvoiceRef: link.providerInvoiceRef,
      checkoutLocator: link.checkoutLocator, checkoutUrl: link.checkoutUrl });
  }
  return { ...settings, caseId: fee.caseId, checkoutLinks };
}

/** The app and the release checker validate the same settings without opening a connection. */
export function readReviewedReturnDeploymentProfile(raw: string | undefined): ReviewedReturnDeploymentProfile | undefined {
  if (!raw || raw.length > 8_192) return;
  try {
    const value: unknown = JSON.parse(raw);
    const profile = exact(value, ['scopes', 'storage'], ['officeFilingRelease', 'officePreparationFee']);
    const storage = exact(profile?.storage, ['bucket', 'expectedBucketOwner', 'region', 'kmsKeyArn']);
    if (!storage || typeof storage.bucket !== 'string' || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(storage.bucket)
      || storage.bucket.startsWith('jambo-finance-tax-dev-') || storage.region !== 'us-east-2'
      || typeof storage.expectedBucketOwner !== 'string' || !/^\d{12}$/.test(storage.expectedBucketOwner)
      || typeof storage.kmsKeyArn !== 'string') return;
    const key = /^arn:aws:kms:us-east-2:(\d{12}):key\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.exec(storage.kmsKeyArn);
    if (!key || key[1] !== storage.expectedBucketOwner) return;
    let officeFilingRelease: ReviewedReturnDeploymentProfile['officeFilingRelease'];
    if (profile && Object.hasOwn(profile, 'officeFilingRelease')) {
      const office = exact(profile.officeFilingRelease, ['officeId']);
      if (!uuid(office?.officeId)) return;
      officeFilingRelease = { officeId: office.officeId };
    }
    if (!Array.isArray(profile?.scopes) || !profile.scopes.length || profile.scopes.length > 32) return;
    const jurisdictionCodes = new Set<string>(residenceStates.map(([code]) => code));
    const usedScopes = new Set<string>();
    const scopes: ReviewedReturnDeploymentProfile['scopes'][number][] = [];
    for (const entry of profile.scopes) {
      const scope = exact(entry, ['scopeKey', 'taxYear', 'requiredStateCodes']);
      if (!scope || typeof scope.scopeKey !== 'string' || !scope.scopeKey || scope.scopeKey.trim() !== scope.scopeKey
        || !scope.scopeKey.isWellFormed() || Buffer.byteLength(scope.scopeKey) > 128
        || [...scope.scopeKey].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
        || scope.scopeKey.startsWith('mock:') || usedScopes.has(scope.scopeKey) || scope.taxYear !== 2026
        || !Array.isArray(scope.requiredStateCodes) || new Set(scope.requiredStateCodes).size !== scope.requiredStateCodes.length
        || !scope.requiredStateCodes.every((code): code is string => typeof code === 'string' && jurisdictionCodes.has(code))) return;
      usedScopes.add(scope.scopeKey);
      scopes.push({ scopeKey: scope.scopeKey, taxYear: scope.taxYear, requiredStateCodes: [...scope.requiredStateCodes] });
    }
    const officePreparationFee = readOfficePreparationFee(profile.officePreparationFee, usedScopes);
    if (Object.hasOwn(profile, 'officePreparationFee') && !officePreparationFee) return;
    return { scopes, storage: { bucket: storage.bucket, expectedBucketOwner: storage.expectedBucketOwner,
      region: storage.region, kmsKeyArn: storage.kmsKeyArn }, ...(officeFilingRelease && { officeFilingRelease }),
    ...(officePreparationFee && { officePreparationFee }) };
  } catch { return; }
}
