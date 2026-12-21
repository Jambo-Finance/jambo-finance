import 'server-only';

import { is, SQL, sql } from 'drizzle-orm';
import { isAPIError } from 'better-auth/api';
import { getAuthenticationOrigin } from '../../configuration/authentication-access';
import { readCustomerReleaseStatus } from '../../configuration/customer-release';
import { isUuidV4 } from '../../lib/route-identifiers';
import { digest } from './document-model';
import { withOwnIntakeRead } from './intake';
import type { GuidedIntakeAdapter } from './intake-guided';
import { getOrdinaryIntakeDocumentRuntime } from './intake-document-runtime';
import { createOrdinaryIntakeReviewAdapter, createOrdinaryIntakeReviewPreflight, readOrdinaryDraftReviewProof,
  resolveOrdinaryReplacementReview,
  type OrdinaryIntakeEvidenceReaders, type OrdinaryIntakeEvidenceScope,
  type OrdinaryIntakeReviewPolicy, type OrdinaryReplacementReviewInput } from './ordinary-intake-review';
import type { OrdinaryPreparationPickupPolicy } from './preparation-pickup';
import { accessDenied, type TaxFilingCaseTransaction } from './transactions';

type TaxpayerRole = 'primary' | 'spouse';
type AcceptanceKind = 'engagement' | 'consent';
type ProtectedProof = Readonly<{ scopeSha256: string; proof: SQL<boolean> }>;
type AuthorizationReference = Readonly<{ id: string; revision: number }>;
type ConsentPolicy = OrdinaryIntakeReviewPolicy[AcceptanceKind] & Readonly<{
  requiredAssenters: readonly TaxpayerRole[];
}>;

export type OrdinaryIntakeReleaseProfile = Readonly<{
  approvalId: string;
  approvalRevision: number;
  ruleSetVersionId: string;
  ruleSha256: string;
  identityUsePolicyVersion: string;
  engagement: ConsentPolicy;
  consent: ConsentPolicy;
}>;

type AcceptanceReceipt = AuthorizationReference & Readonly<{
  role: TaxpayerRole;
  userId: string;
}>;

type Acceptance = NonNullable<Awaited<ReturnType<OrdinaryIntakeEvidenceReaders['readAcceptance']>>>;
type Identity = NonNullable<Awaited<ReturnType<OrdinaryIntakeEvidenceReaders['readTaxpayerIdentity']>>>;
type AcceptedPackage = Acceptance & Readonly<{ receipts: readonly AcceptanceReceipt[] }>;
type IdentityUse = Identity & Readonly<{
  useAuthorization: AuthorizationReference;
  usePolicyVersion: string;
  representedPerson: Readonly<{ id: string; bindingSha256: string }> | null;
}>;

/** Owning services return only exact references and SQL predicates on the
 * supplied transaction. The release proof binds the active signed-off policy;
 * an acceptance proof binds each current, unwithdrawn receipt in its immutable
 * set; an Identity proof binds permitted use, current subject/input/decision,
 * safe retained evidence, the verified account and the current hold decision. */
export type OrdinaryIntakeReleaseEvidenceReader = (
  transaction: TaxFilingCaseTransaction, scope: OrdinaryIntakeEvidenceScope,
  expected: Readonly<{ profile: OrdinaryIntakeReleaseProfile; profileSha256: string }>,
) => Promise<Readonly<{
  release: ProtectedProof & Readonly<{ profileSha256: string }>;
  engagement: AcceptedPackage;
  consent: AcceptedPackage;
  primary: IdentityUse;
  spouse: IdentityUse;
}> | null>;

const uuid = (value: unknown): value is string => typeof value === 'string' && isUuidV4(value) && value === value.toLowerCase();
const sha256 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const revision = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value)
  && value >= 1 && value <= 2_147_483_647;
const policyVersion = (value: unknown): value is string => typeof value === 'string'
  && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
  && !/^(?:mock|fixture|local-rehearsal|guided-local)(?:[.:-]|$)/i.test(value);

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function readConsentPolicy(input: unknown): ConsentPolicy | undefined {
  if (!exact(input, ['policyVersion', 'contentSha256', 'requiredAssenters'])) return;
  const { policyVersion: version, contentSha256, requiredAssenters } = input;
  if (!policyVersion(version) || !sha256(contentSha256) || !Array.isArray(requiredAssenters)
    || requiredAssenters.length < 1 || requiredAssenters.length > 2
    || requiredAssenters.some(role => role !== 'primary' && role !== 'spouse')
    || new Set(requiredAssenters).size !== requiredAssenters.length) return;
  return Object.freeze({ policyVersion: version, contentSha256,
    requiredAssenters: Object.freeze([...requiredAssenters].sort()) });
}

/** Parse only the exact server-owned policy snapshot. This does not approve it:
 * the owning durable release/evidence predicates must also hold at completion. */
export function readOrdinaryIntakeReleaseProfile(input: unknown): OrdinaryIntakeReleaseProfile | undefined {
  if (!exact(input, ['approvalId', 'approvalRevision', 'ruleSetVersionId', 'ruleSha256',
    'identityUsePolicyVersion', 'engagement', 'consent'])) return;
  const { approvalId, approvalRevision, ruleSetVersionId, ruleSha256, identityUsePolicyVersion } = input;
  if (!uuid(approvalId) || !revision(approvalRevision) || !uuid(ruleSetVersionId) || !sha256(ruleSha256)
    || !policyVersion(identityUsePolicyVersion)) return;
  const engagement = readConsentPolicy(input.engagement), consent = readConsentPolicy(input.consent);
  // Joint engagement always requires both adults. Separate consent has its own approved scope.
  if (engagement?.requiredAssenters.length !== 2 || !consent) return;
  return Object.freeze({ approvalId, approvalRevision, ruleSetVersionId, ruleSha256, identityUsePolicyVersion, engagement, consent });
}

function pinnedReleaseProfile(input: OrdinaryIntakeReleaseProfile): OrdinaryIntakeReleaseProfile {
  const profile = readOrdinaryIntakeReleaseProfile(input);
  if (!profile) throw new Error('Invalid Intake release policy.');
  return profile;
}

type Evidence = NonNullable<Awaited<ReturnType<OrdinaryIntakeReleaseEvidenceReader>>>;

function matchesCurrentEvidence(evidence: Evidence, scope: OrdinaryIntakeEvidenceScope,
  profile: OrdinaryIntakeReleaseProfile, profileSha256: string): boolean {
  const { release, engagement, consent, primary, spouse } = evidence;
  if (release.profileSha256 !== profileSha256 || primary.role !== 'primary' || spouse.role !== 'spouse'
    || primary.taxpayerUserId !== scope.actorUserId || spouse.taxpayerUserId === scope.actorUserId
    || primary.representedPerson !== null || spouse.representedPerson?.id !== scope.spousePersonId
    || spouse.representedPerson.bindingSha256 !== scope.spouseBindingSha256
    || primary.useAuthorization.id === spouse.useAuthorization.id || engagement.id === consent.id) return false;
  if (![release, engagement, consent, primary, spouse].every(item => item.scopeSha256 === scope.scopeSha256 && is(item.proof, SQL))
    || ![primary, spouse].every(item => item.usePolicyVersion === profile.identityUsePolicyVersion
      && uuid(item.useAuthorization.id) && revision(item.useAuthorization.revision))) return false;
  const allReceipts = [...engagement.receipts, ...consent.receipts];
  if (new Set(allReceipts.map(receipt => receipt.id)).size !== allReceipts.length) return false;
  return (['engagement', 'consent'] as const).every(kind => {
    const bundle = evidence[kind], policy = profile[kind];
    return bundle.kind === kind && bundle.policyVersion === policy.policyVersion && bundle.contentSha256 === policy.contentSha256
      && bundle.receipts.length === policy.requiredAssenters.length
      && new Set(bundle.receipts.map(receipt => receipt.role)).size === bundle.receipts.length
      && bundle.receipts.every(receipt => uuid(receipt.id) && revision(receipt.revision)
        && policy.requiredAssenters.includes(receipt.role) && receipt.userId === evidence[receipt.role].taxpayerUserId);
  });
}

function bindEvidenceReaders(readEvidence: OrdinaryIntakeReleaseEvidenceReader, profile: OrdinaryIntakeReleaseProfile,
  profileSha256: string): OrdinaryIntakeEvidenceReaders {
  let current: { transaction: TaxFilingCaseTransaction; scopeSha256: string; read: Promise<Evidence | null> } | undefined;
  function read(transaction: TaxFilingCaseTransaction, scope: OrdinaryIntakeEvidenceScope) {
    if (!current) current = { transaction, scopeSha256: scope.scopeSha256,
      read: readEvidence(transaction, scope, { profile, profileSha256 }).then(evidence =>
        evidence && matchesCurrentEvidence(evidence, scope, profile, profileSha256) ? evidence : null) };
    return current.transaction === transaction && current.scopeSha256 === scope.scopeSha256 ? current.read : null;
  }
  return {
    async readAcceptance(transaction, scope, kind) {
      const evidence = await read(transaction, scope);
      if (!evidence) return null;
      const item = evidence[kind];
      const receipts = [...item.receipts].sort((left, right) => left.role.localeCompare(right.role));
      return { ...item, authoritySha256: digest({ profileSha256, receipts }),
        proof: sql<boolean>`(${evidence.release.proof}) AND (${item.proof})` };
    },
    async readTaxpayerIdentity(transaction, scope, role) {
      const evidence = await read(transaction, scope);
      if (!evidence) return null;
      const identity = evidence[role];
      return { ...identity, authoritySha256: digest({ profileSha256, useAuthorization: identity.useAuthorization }) };
    },
  };
}

export type OrdinaryStaffHandoffInput = Readonly<{
  caseId: string; submissionId: string; scopeSha256: string; authoritySha256: string;
}>;
export type OrdinaryStaffHandoffPublisher = (
  transaction: TaxFilingCaseTransaction, input: OrdinaryStaffHandoffInput,
) => Promise<SQL<boolean>>;

/** Every Review and Send gets fresh evidence from its own locked transaction. */
export function createOrdinaryReplacementReview(profile: OrdinaryIntakeReleaseProfile) {
  const pinned = pinnedReleaseProfile(profile);
  const profileSha256 = digest(pinned);
  return Object.freeze({
    async resolve(input: OrdinaryReplacementReviewInput) {
      const { readOrdinaryIntakeReleaseEvidence } = await import('./ordinary-intake-authority');
      const readers = bindEvidenceReaders(readOrdinaryIntakeReleaseEvidence, pinned, profileSha256);
      return resolveOrdinaryReplacementReview(pinned, readers, input);
    },
  });
}

function reviewCapability(viewerUserId: string, caseId: string,
  guided: GuidedIntakeAdapter,
  profile: OrdinaryIntakeReleaseProfile, readEvidence: OrdinaryIntakeReleaseEvidenceReader) {
  const profileSha256 = digest(profile);
  const readOwnEvidence: OrdinaryIntakeReleaseEvidenceReader = (transaction, scope, expected) =>
    scope.taxFilingCaseId === caseId && scope.actorUserId === viewerUserId
      ? readEvidence(transaction, scope, expected) : Promise.resolve(null);
  const preflight = createOrdinaryIntakeReviewPreflight(profile, bindEvidenceReaders(readOwnEvidence, profile, profileSha256));
  const publishStaffHandoff: OrdinaryStaffHandoffPublisher = async (transaction, input) => {
    if (input.caseId !== caseId) accessDenied();
    const { publishOrdinaryStaffHandoff } = await import('./ordinary-intake-authority');
    return publishOrdinaryStaffHandoff(transaction, { ...input,
      approvalId: profile.approvalId, approvalRevision: profile.approvalRevision });
  };
  return Object.freeze({ viewerUserId, guided, ordinaryReview: createOrdinaryIntakeReviewAdapter(preflight, true), publishStaffHandoff });
}

/** No route or environment flag can establish Intake authority on its own.
 * A release owner composes this with the approved profile and owning readers. */
export function createOrdinaryIntakeReviewRuntime(input: {
  origin: string;
  profile: OrdinaryIntakeReleaseProfile;
  readEvidence: OrdinaryIntakeReleaseEvidenceReader;
}) {
  const { origin, readEvidence } = input;
  if (typeof readEvidence !== 'function') throw new Error('The Intake release requires protected evidence readers.');
  const profile = pinnedReleaseProfile(input.profile);
  return Object.freeze({
    async forOwnReview(headers: Headers, caseId: string, signal: AbortSignal) {
      signal.throwIfAborted();
      if (!uuid(caseId) || origin !== getAuthenticationOrigin() || readCustomerReleaseStatus() !== 'ready') return null;
      const documents = await getOrdinaryIntakeDocumentRuntime(origin);
      const own = await documents?.forOwnDraft(headers, caseId, signal);
      signal.throwIfAborted();
      return own ? reviewCapability(own.viewerUserId, caseId, own.runtime.guided, profile, readEvidence) : null;
    },
  });
}

export function getSelectedOrdinaryIntakeApprovalId(origin: string | undefined): string | undefined {
  const approvalId = process.env.JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID;
  if (!origin || !uuid(approvalId) || origin !== getAuthenticationOrigin() || readCustomerReleaseStatus() !== 'ready') return;
  return approvalId;
}

export function isOrdinaryPreparationPickupConfigured(origin: string | undefined): boolean {
  return Boolean(getSelectedOrdinaryIntakeApprovalId(origin));
}

async function readApprovedProfile(transaction: TaxFilingCaseTransaction, approvalId: string) {
  const { readCurrentOrdinaryIntakeApproval } = await import('./ordinary-intake-authority');
  const current = await readCurrentOrdinaryIntakeApproval(transaction, approvalId);
  if (!current || current.id !== approvalId) return null;
  const profile = readOrdinaryIntakeReleaseProfile(current.profile);
  return profile && profile.approvalId === approvalId && profile.approvalRevision === current.revision
    && digest(profile) === current.profileSha256 ? profile : null;
}

/** The setting selects a durable approval; it cannot supply approval, terms,
 * identity decisions or permission to reuse evidence. Missing authority leaves
 * ordinary question editing and checked uploads on their existing paths. */
export async function getOrdinaryIntakeReviewRuntime(origin: string) {
  const approvalId = getSelectedOrdinaryIntakeApprovalId(origin);
  if (!approvalId) return;
  async function ownDraft(headers: Headers, caseId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!uuid(caseId) || getSelectedOrdinaryIntakeApprovalId(origin) !== approvalId) return null;
    const documents = await getOrdinaryIntakeDocumentRuntime(origin);
    const own = await documents?.forOwnDraft(headers, caseId, signal);
    signal.throwIfAborted();
    return own;
  }
  return Object.freeze({
    // Separate server-only observation. It neither offers Review nor establishes
    // file eligibility. A positive answer is valid only for this locked read.
    async readOwnJointReadiness(headers: Headers, caseId: string, signal: AbortSignal) {
      const own = await ownDraft(headers, caseId, signal);
      if (!own) return null;
      const { readOrdinaryIntakeReleaseEvidence } = await import('./ordinary-intake-authority');
      let proof: SQL<boolean> | null = null;
      const result = await withOwnIntakeRead(headers, caseId, { guided: own.runtime.guided }, async context => {
        signal.throwIfAborted();
        const { transaction, userId, intake } = context;
        if (userId !== own.viewerUserId || intake.taxFilingCaseId !== caseId) accessDenied();
        const profile = await readApprovedProfile(transaction, approvalId);
        if (profile) {
          const readers = bindEvidenceReaders(readOrdinaryIntakeReleaseEvidence, profile, digest(profile));
          try {
            proof = await readOrdinaryDraftReviewProof(transaction, intake, userId, profile, readers);
          } catch (error) {
            if (!isAPIError(error) || error.statusCode !== 409 || error.body?.code !== 'INTAKE_CHANGED') throw error;
          }
        }
        return { viewerUserId: userId, taxFilingCaseId: caseId, revision: intake.revision, ready: proof !== null };
      }, () => proof ?? sql<boolean>`true`);
      signal.throwIfAborted();
      return result;
    },
    async forOwnReview(headers: Headers, caseId: string, signal: AbortSignal) {
      const own = await ownDraft(headers, caseId, signal);
      if (!own) return null;
      const { readOrdinaryIntakeReleaseEvidence } = await import('./ordinary-intake-authority');
      const profile = await withOwnIntakeRead(headers, caseId, { guided: own.runtime.guided }, async context => {
        signal.throwIfAborted();
        if (context.userId !== own.viewerUserId) accessDenied();
        return readApprovedProfile(context.transaction, approvalId);
      });
      signal.throwIfAborted();
      return profile ? reviewCapability(own.viewerUserId, caseId, own.runtime.guided, profile, readOrdinaryIntakeReleaseEvidence) : null;
    },
  });
}

/** Pickup still owns current native Staff admission, enrollment and assignment.
 * This adds only the exact durable Intake release/source authority predicate. */
export async function getOrdinaryPreparationPickupPolicy(origin: string): Promise<OrdinaryPreparationPickupPolicy | undefined> {
  const approvalId = getSelectedOrdinaryIntakeApprovalId(origin);
  if (!approvalId) return;
  const { ordinaryPreparationCaseAuthority } = await import('./ordinary-intake-authority');
  return Object.freeze({ approvalId, currentCaseAuthority: (_transaction: TaxFilingCaseTransaction, caseId: string | SQL<unknown>, submissionId?: string) =>
    ordinaryPreparationCaseAuthority(approvalId, caseId, submissionId === undefined ? undefined : sql`${submissionId}`) });
}
