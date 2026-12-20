import { isUuidV4 } from '../../lib/route-identifiers';
import type { AccountProfile } from '../authentication/account-contract';
import type { IntakePageReplacementStatus, IntakeReviewConfirmation } from '../client-account/intake-contracts';
import { residenceStates } from '../client-account/residence-states';
import { validPracticeAuthorizationBinding, type PracticeAuthorizationBinding, type PracticeSigningStep } from '../client-identity/practice-authorization-contracts';
import { clientCaseConversationPath, clientIntakeReceiptPath, clientReplacementIntakePath, clientRequestedFilesPath,
  readClientCasePath, readIntakeReceiptSelection, readReplacementSelection } from '../tax-filing-cases/client-routes';
import type { ClientReviewedReturn, ClientReviewedReturnDashboard, ReturnResult, ReturnReviewCommand } from '../tax-filing-cases/reviewed-return-contract';
import type { ClientFilingSummary, FilingNextAction } from '../tax-filing-cases/filing-attempt-contract';

/** Display projection only. Case owns current admission, approval and exact-copy access. */
export type ClientReturnResult = Pick<ReturnResult, 'outcome' | 'amountCents'> &
  ({ jurisdiction: 'federal' } | { jurisdiction: 'state'; stateName: string });

export type ClientCaseAction = {
  kind: 'documents' | 'review' | 'correct' | 'decline' | 'sign' | 'conversation' | 'followUp';
  href: string;
};

export type ReturnCorrectionBinding = Readonly<{
  taxFilingCaseId: string;
  caseRevision: number;
  returnVersionId: string;
  reviewRevision: number;
}>;

export type ReturnCorrectionCommand = Extract<ReturnReviewCommand, { action: 'request-changes' }>;
export type PreparationFeeBinding = Pick<ReturnCorrectionBinding, 'taxFilingCaseId' | 'returnVersionId' | 'reviewRevision'>;

export type ClientPrivateFileRequest = Readonly<{
  taxFilingCaseId: string;
  requestId: string;
  status: 'awaiting-files' | 'files-received';
  requestedFileCount: number;
  receivedFileCount: number;
}>;

/** Case supplies this only from an authorized read of actual provider evidence. */
type VerifiedFilingSummary = Omit<ClientFilingSummary, 'jurisdictions'> & {
  source: 'verified-agency';
  jurisdictions: readonly (ClientFilingSummary['jurisdictions'][number] & {
    transmission: Readonly<{ returnVersionId: string; reviewRevision: number; transmittedAt: string }> | null;
  })[];
};

export const officialFilingReferences = {
  irsRefund: 'https://www.irs.gov/refunds',
  irsPayments: 'https://www.irs.gov/payments',
  californiaRefund: 'https://www.ftb.ca.gov/refund/index.asp',
  californiaPayments: 'https://www.ftb.ca.gov/pay/index.html',
} as const;
type OfficialFilingReference = keyof typeof officialFilingReferences;
type FilingApproval = NonNullable<ClientFilingSummary['jurisdictions'][number]['approval']>;

export type ClientFilingUpdate = {
  jurisdiction: 'federal' | 'state';
  stateName?: string;
  status: 'notFiled' | 'pending' | 'accepted' | 'rejected' | 'unknown';
  needsCorrection?: boolean;
  officialReference?: OfficialFilingReference;
  /** An index is projected only for the unique jurisdiction of the exact approved version. */
  resultIndex?: number;
  earlierVersion?: true;
  nextAction?: Exclude<FilingNextAction, 'none'>;
};

const feePaymentStatuses = ['issued', 'pending', 'settled', 'failed', 'cancelled', 'refunded', 'returned'] as const;
export type FeePaymentStatus = typeof feePaymentStatuses[number];

type VerifiedPreparationFee = Readonly<{ amountCents: number; currency: 'USD'; status: FeePaymentStatus }>;

export function isFeePaymentStatus(value: unknown): value is FeePaymentStatus {
  return feePaymentStatuses.some(status => status === value);
}

export function signingStepForApproval(binding: PracticeAuthorizationBinding, status: PracticeSigningStep | null): PracticeSigningStep['step'] | null {
  if (!status || status.taxFilingCaseId !== binding.taxFilingCaseId || status.returnVersionId !== binding.returnVersionId
    || status.reviewRevision !== binding.reviewRevision) return null;
  return ['review', 'verify', 'sign', 'waiting-spouse', 'waiting-officer', 'complete'].includes(status.step) ? status.step : null;
}

export type ClientReturnReview = {
  state: 'documents' | 'sent' | 'withdrawn' | 'unavailable' | 'replacement';
} | {
  state: 'changed';
  requestedChangeAt?: string;
} | {
  state: 'ready';
  /** Approval for client viewing of this exact return, supplied by Case. */
  approvedOn: string;
  results: readonly ClientReturnResult[];
  agreedPreparationFeeCents: number | null;
  feePaymentStatus?: FeePaymentStatus;
  preparationFeeCheckout?: PreparationFeeBinding;
  protectedCopyHref: string | null;
  practiceNextSteps?: true;
  practiceAuthorization?: PracticeAuthorizationBinding;
  correctionRequest?: ReturnCorrectionBinding;
};

export type ClientCaseViewRecord = {
  taxYear: number;
  nextAction: 'documents' | 'wait' | 'review' | 'correct' | 'sign' | 'followUp';
  /** Case projects the existing acknowledgment; this view creates no receipt. */
  savedSubmission: (Pick<IntakeReviewConfirmation, 'sentAt'> & {
    matchesCurrentPackage: boolean;
    receiptHref: string | null;
  }) | null;
  receivedFileCount?: number;
  privateFileRequest?: ClientPrivateFileRequest;
  returnReview: ClientReturnReview;
  actions: readonly ClientCaseAction[];
  filingMode?: 'practice' | 'customer';
  filingUpdates: readonly ClientFilingUpdate[];
};

/** Arrives with the same fresh Dashboard admission, including after concealment. */
export type ClientCaseViewAdmission = {
  viewer: AccountProfile['viewer'];
  session: Pick<AccountProfile['session'], 'signInId' | 'serverNow'>;
  record: ClientCaseViewRecord;
};

type AdmittedCopyLink = {
  taxFilingCaseId: string;
  returnVersionId: string;
  reviewRevision: number;
  artifactVersionId: string;
};

type SubmissionReceiptReference = Pick<IntakeReviewConfirmation, 'id' | 'taxFilingCaseId' | 'sentAt'>;

export const reviewedReturnPath = '/api/tax-filing-cases/reviewed-return';
const filingStatus = {
  NOT_CREATED: 'notFiled',
  VALIDATION_FAILED: 'notFiled',
  SUBMITTED: 'pending',
  ACCEPTED: 'accepted',
  REJECTED_RETRYABLE: 'rejected',
  REJECTED_FINAL: 'rejected',
} satisfies Record<ClientFilingSummary['jurisdictions'][number]['status'], ClientCaseViewRecord['filingUpdates'][number]['status']>;

export function isReviewedReturnCopyHref(href: string): boolean {
  const [pathname, search, extra] = href.split('?');
  if (pathname !== reviewedReturnPath || !search || extra !== undefined || search.includes('#')) return false;
  const params = new URLSearchParams(search);
  const revision = params.get('reviewRevision') ?? '';
  return params.size === 4 && /^[1-9]\d{0,9}$/u.test(revision) && Number(revision) <= 2_147_483_647
    && ['taxFilingCaseId', 'returnVersionId', 'artifactVersionId'].every(key => {
      const value = params.get(key) ?? '';
      return isUuidV4(value) && value === value.toLowerCase();
    });
}

export function isRequestedPageHref(href: string): boolean {
  const [path, search, extra] = href.split('?');
  if (!search || extra !== undefined) return false;
  const route = readClientCasePath(path);
  const selection = readReplacementSelection(new URLSearchParams(search));
  return route?.page === 'intake' && selection?.valid === true && selection.replacementRequestId !== 'current'
    && clientReplacementIntakePath(route.caseId, selection.replacementRequestId) === href;
}

export function isSubmissionReceiptHref(href: string): boolean {
  const [path, search, extra] = href.split('?');
  if (!search || extra !== undefined) return false;
  const route = readClientCasePath(path);
  const receipt = readIntakeReceiptSelection(new URLSearchParams(search));
  return route?.page === 'intake' && receipt?.valid === true && clientIntakeReceiptPath(route.caseId, receipt.receiptId) === href;
}

/** The case service supplies the current saved Send after admitting the Client. */
export function projectDashboardSentSubmission({ confirmation, receivedFileCount, taxYear }: {
  confirmation: SubmissionReceiptReference;
  receivedFileCount: number;
  taxYear: number;
}): ClientCaseViewRecord {
  return {
    taxYear, nextAction: 'wait', receivedFileCount,
    savedSubmission: { sentAt: confirmation.sentAt, matchesCurrentPackage: true,
      receiptHref: clientIntakeReceiptPath(confirmation.taxFilingCaseId, confirmation.id) },
    returnReview: { state: 'sent' }, actions: [], filingUpdates: [],
  };
}

/** Use only a Case-authorized read. The copy route must independently recheck
 * access and the current return, even if this projection supplied the link. */
export function projectClientReturnReview(review: ClientReviewedReturn, copy?: AdmittedCopyLink): ClientReturnReview | null {
  if (review.phase === 'not-prepared') return null;
  if (review.phase === 'changes-requested') return { state: 'changed',
    ...(instant(review.currentClientChangeRequestedAt) && { requestedChangeAt: review.currentClientChangeRequestedAt }) };
  if (review.phase === 'declined') return { state: 'withdrawn' };

  const { published } = review;
  if (review.phase !== 'approved' || !published || !review.returnVersionId
    || !Number.isSafeInteger(review.reviewRevision) || review.reviewRevision < 1) {
    return { state: 'unavailable' };
  }

  const protectedCopyHref = copy && copy.taxFilingCaseId === review.taxFilingCaseId && copy.returnVersionId === review.returnVersionId
    && copy.reviewRevision === review.reviewRevision && copy.artifactVersionId === published.returnCopy.artifactVersionId
    ? `${reviewedReturnPath}?${new URLSearchParams({
      taxFilingCaseId: copy.taxFilingCaseId, returnVersionId: copy.returnVersionId,
      reviewRevision: String(copy.reviewRevision), artifactVersionId: copy.artifactVersionId,
    })}` : null;
  const correctionRequest = { taxFilingCaseId: review.taxFilingCaseId, caseRevision: review.caseRevision,
    returnVersionId: review.returnVersionId, reviewRevision: review.reviewRevision };
  return {
    state: 'ready',
    approvedOn: published.approvedAt,
    results: published.results.map(result => result.jurisdiction === 'federal'
      ? { jurisdiction: 'federal', outcome: result.outcome, amountCents: result.amountCents }
      : { jurisdiction: 'state', stateName: residenceStates.find(([code]) => code === result.stateCode)?.[1] ?? result.stateCode,
        outcome: result.outcome, amountCents: result.amountCents }),
    agreedPreparationFeeCents: published.agreedPreparationFeeCents,
    protectedCopyHref,
    ...(protectedCopyHref && isReviewedReturnCopyHref(protectedCopyHref) && review.filingReleased !== true
      && review.allowedActions?.includes('request-changes') && validCorrectionBinding(correctionRequest) && { correctionRequest }),
  };
}

function filingUpdate({ jurisdiction, status, nextAction }: ClientFilingSummary['jurisdictions'][number]): ClientFilingUpdate {
  return {
    jurisdiction: jurisdiction.kind,
    ...(jurisdiction.kind === 'state' && { stateName: residenceStates.find(([code]) => code === jurisdiction.stateCode)?.[1]
      ?? jurisdiction.stateCode }),
    status: filingStatus[status],
    ...(nextAction === 'staff-correction' && { needsCorrection: true }),
  };
}

function validFilingApproval(value: unknown): value is FilingApproval {
  return isRecord(value) && typeof value.returnVersionId === 'string' && isUuidV4(value.returnVersionId)
    && nonnegativeInteger(value.reviewRevision) && value.reviewRevision > 0 && value.reviewRevision <= 2_147_483_647;
}

function sameFilingApproval(first: FilingApproval, second: FilingApproval): boolean {
  return first.returnVersionId === second.returnVersionId && first.reviewRevision === second.reviewRevision;
}

function filingUpdateForApproval(row: ClientFilingSummary['jurisdictions'][number], review: ClientReviewedReturn,
  exactCopy: boolean, approval: FilingApproval | undefined): ClientFilingUpdate {
  const update = filingUpdate(row);
  if (!approval || row.status === 'NOT_CREATED' || !review.returnVersionId) return update;
  if (!sameFilingApproval(approval, { returnVersionId: review.returnVersionId, reviewRevision: review.reviewRevision })) {
    return { ...update, earlierVersion: true };
  }
  if (!exactCopy || !review.published) return update;
  const results = review.published.results;
  const matches = results.flatMap((result, index) => result.jurisdiction === row.jurisdiction.kind
    && (result.jurisdiction === 'federal' || row.jurisdiction.kind === 'state' && result.stateCode === row.jurisdiction.stateCode)
    ? [index] : []);
  if (matches.length !== 1) return update;
  return { ...update, resultIndex: matches[0], ...(row.nextAction !== 'none' && { nextAction: row.nextAction }) };
}

function projectVerifiedFiling(summary: VerifiedFilingSummary | undefined, review: ClientReviewedReturn,
  exactCopy: boolean): ClientCaseViewRecord['filingUpdates'] {
  if (summary?.source !== 'verified-agency' || summary.taxFilingCaseId !== review.taxFilingCaseId) return [];
  return summary.jurisdictions.map(row => {
    const { transmission, status, jurisdiction } = row;
    const wasTransmitted = transmission && instant(transmission.transmittedAt) && validFilingApproval(transmission);
    const base = filingUpdate(row);
    if (base.status !== 'notFiled' && !wasTransmitted) return { jurisdiction: base.jurisdiction,
      ...(base.stateName && { stateName: base.stateName }), status: 'unknown' };
    const approval = row.approval === undefined ? wasTransmitted ? transmission : undefined
      : validFilingApproval(row.approval) && (!wasTransmitted || sameFilingApproval(row.approval, transmission))
        ? row.approval : undefined;
    const update = filingUpdateForApproval(row, review, exactCopy, approval);
    if (update.resultIndex === undefined || !wasTransmitted || (status !== 'SUBMITTED' && status !== 'ACCEPTED')) return update;

    const result = review.published?.results[update.resultIndex];
    if (!result || !nonnegativeInteger(result.amountCents) || result.amountCents === 0
      || (result.outcome !== 'refund' && result.outcome !== 'due')) return update;

    if (jurisdiction.kind === 'federal') return { ...update, officialReference: result.outcome === 'refund' ? 'irsRefund' : 'irsPayments' };
    if (jurisdiction.stateCode === 'CA') return { ...update, officialReference: result.outcome === 'refund' ? 'californiaRefund' : 'californiaPayments' };
    return update;
  });
}

/** Strip the Case and artifact records before sending the Dashboard response. */
export function projectDashboardReviewedCase({ review, submission, receivedFileCount, filingSummary }: ClientReviewedReturnDashboard,
  { practiceAuthorizationEnabled = false, practiceNextStepsEnabled = false, customer }: {
    practiceAuthorizationEnabled?: boolean;
    practiceNextStepsEnabled?: boolean;
    customer?: { filingSummary?: VerifiedFilingSummary; preparationFee?: VerifiedPreparationFee; preparationFeeCheckout?: PreparationFeeBinding };
  } = {}): ClientCaseViewRecord {
  const { published, returnVersionId } = review;
  const caseReview = projectClientReturnReview(review, published && returnVersionId ? {
    taxFilingCaseId: review.taxFilingCaseId, returnVersionId, reviewRevision: review.reviewRevision,
    artifactVersionId: published.returnCopy.artifactVersionId,
  } : undefined) ?? { state: 'sent' };
  const exactCopy = caseReview.state === 'ready' && caseReview.protectedCopyHref !== null && isReviewedReturnCopyHref(caseReview.protectedCopyHref);
  const fee = customer?.preparationFee;
  if (exactCopy && fee?.currency === 'USD' && nonnegativeInteger(fee.amountCents) && fee.amountCents > 0
    && fee.amountCents === caseReview.agreedPreparationFeeCents && isFeePaymentStatus(fee.status)) {
    caseReview.feePaymentStatus = fee.status;
  }
  const checkout = customer?.preparationFeeCheckout;
  if (exactCopy && checkout && checkout.taxFilingCaseId === review.taxFilingCaseId && checkout.returnVersionId === returnVersionId
    && checkout.reviewRevision === review.reviewRevision && (caseReview.agreedPreparationFeeCents ?? 0) > 0) {
    caseReview.preparationFeeCheckout = { taxFilingCaseId: checkout.taxFilingCaseId, returnVersionId, reviewRevision: review.reviewRevision };
  }
  if (!customer && practiceNextStepsEnabled && caseReview.state === 'ready' && review.filingReleased !== true
    && caseReview.protectedCopyHref && isReviewedReturnCopyHref(caseReview.protectedCopyHref)) {
    caseReview.practiceNextSteps = true;
  }
  if (!customer && practiceAuthorizationEnabled && caseReview.state === 'ready' && returnVersionId) {
    const binding = {
      taxFilingCaseId: review.taxFilingCaseId, returnVersionId, reviewRevision: review.reviewRevision,
    };
    if (validPracticeAuthorizationBinding(binding)) caseReview.practiceAuthorization = binding;
  }
  const filingUpdates = customer ? projectVerifiedFiling(customer.filingSummary, review, exactCopy)
    : filingSummary?.taxFilingCaseId === review.taxFilingCaseId ? filingSummary.jurisdictions.map(row =>
      filingUpdateForApproval(row, review, exactCopy, validFilingApproval(row.approval) ? row.approval : undefined)) : [];
  const hasFilingUpdates = filingUpdates.length > 0;
  const hasCurrentFiling = filingUpdates.some(update => update.resultIndex !== undefined);
  const actions: ClientCaseAction[] = [];
  if (hasFilingUpdates) actions.push({ kind: 'followUp', href: hasCurrentFiling ? '#dashboard-results-heading' : '#dashboard-filing-heading' });
  if (caseReview.state === 'ready') {
    actions.push({ kind: 'review', href: '#dashboard-results-heading' });
    if (review.filingReleased === true && isUuidV4(review.taxFilingCaseId)) {
      actions.push({ kind: 'conversation', href: clientCaseConversationPath(review.taxFilingCaseId) });
    }
  }
  return {
    taxYear: review.taxYear,
    nextAction: hasCurrentFiling || hasFilingUpdates && caseReview.state !== 'ready' ? 'followUp'
      : caseReview.state === 'ready' ? 'review' : 'wait',
    savedSubmission: { sentAt: submission.sentAt, matchesCurrentPackage: true,
      receiptHref: submission.taxFilingCaseId === review.taxFilingCaseId
        ? clientIntakeReceiptPath(submission.taxFilingCaseId, submission.id) : null },
    receivedFileCount,
    returnReview: caseReview,
    actions,
    ...(customer ? { filingMode: 'customer' as const } : hasFilingUpdates && { filingMode: 'practice' as const }),
    filingUpdates,
  };
}

/** The flag alone is insufficient. Only an exact, current Case response can
 * supply this action, and Intake must admit the request again on entry. */
export function projectDashboardRequestedPage(
  request: Pick<IntakePageReplacementStatus, 'viewerUserId' | 'taxFilingCaseId' | 'replacementRequestId' | 'status'> | null,
  admission: { viewerUserId: string; taxYear: number; replacementEnabled: boolean },
): ClientCaseViewRecord | null {
  if (!admission.replacementEnabled || !request || request.viewerUserId !== admission.viewerUserId
    || (request.status !== 'requested' && request.status !== 'received') || !isUuidV4(request.replacementRequestId)) return null;
  const href = clientReplacementIntakePath(request.taxFilingCaseId, request.replacementRequestId);
  if (!href) return null;
  return {
    taxYear: admission.taxYear, nextAction: 'correct', savedSubmission: null,
    returnReview: { state: 'replacement' }, actions: [{ kind: 'correct', href }], filingUpdates: [],
  };
}

/** The request accompanies the Case view already selected on this admission. */
export function projectDashboardPrivateFileRequest(request: (ClientPrivateFileRequest & { viewerUserId: string }) | null,
  { viewerUserId, taxFilingCaseId }: { viewerUserId: string; taxFilingCaseId: string }): ClientPrivateFileRequest | undefined {
  if (!request || request.viewerUserId !== viewerUserId || request.taxFilingCaseId !== taxFilingCaseId) return undefined;
  const { requestId, status, requestedFileCount, receivedFileCount } = request;
  const projection = { taxFilingCaseId, requestId, status, requestedFileCount, receivedFileCount };
  return validPrivateFileRequest(projection) ? projection : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function instant(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function validCorrectionBinding(value: unknown): value is ReturnCorrectionBinding {
  return isRecord(value) && Object.keys(value).length === 4
    && typeof value.taxFilingCaseId === 'string' && isUuidV4(value.taxFilingCaseId)
    && typeof value.returnVersionId === 'string' && isUuidV4(value.returnVersionId)
    && nonnegativeInteger(value.caseRevision) && value.caseRevision >= 1
    && value.caseRevision <= 2_147_483_647 && nonnegativeInteger(value.reviewRevision) && value.reviewRevision >= 1
    && value.reviewRevision < 2_147_483_647;
}

function validPreparationFeeBinding(value: unknown, copyHref: unknown): value is PreparationFeeBinding {
  if (!isRecord(value) || Object.keys(value).length !== 3 || typeof copyHref !== 'string' || !isReviewedReturnCopyHref(copyHref)) return false;
  const params = new URLSearchParams(copyHref.split('?')[1]);
  return value.taxFilingCaseId === params.get('taxFilingCaseId') && value.returnVersionId === params.get('returnVersionId')
    && value.reviewRevision === Number(params.get('reviewRevision'));
}

function validPrivateFileRequest(value: unknown): value is ClientPrivateFileRequest {
  if (!isRecord(value) || Object.keys(value).length !== 5) return false;
  const { taxFilingCaseId, requestId, status, requestedFileCount, receivedFileCount } = value;
  return typeof taxFilingCaseId === 'string' && typeof requestId === 'string'
    && clientRequestedFilesPath(taxFilingCaseId, requestId) !== null
    && nonnegativeInteger(requestedFileCount) && requestedFileCount > 0
    && nonnegativeInteger(receivedFileCount)
    && (status === 'awaiting-files' && receivedFileCount < requestedFileCount
      || status === 'files-received' && receivedFileCount === requestedFileCount);
}

function validFilingUpdate(update: unknown, review: Record<string, unknown>, filingMode: unknown,
  paired: Set<number>): boolean {
  if (!isRecord(update)
    || (update.jurisdiction !== 'federal' && (update.jurisdiction !== 'state' || typeof update.stateName !== 'string'))
    || !['notFiled', 'pending', 'accepted', 'rejected', 'unknown'].includes(update.status as string)
    || (update.needsCorrection !== undefined && typeof update.needsCorrection !== 'boolean')) return false;
  if (update.resultIndex === undefined) {
    return (update.earlierVersion === undefined || update.earlierVersion === true)
      && update.nextAction === undefined && update.officialReference === undefined;
  }
  if (!nonnegativeInteger(update.resultIndex) || paired.has(update.resultIndex) || update.earlierVersion !== undefined
    || review.state !== 'ready' || typeof review.protectedCopyHref !== 'string' || !isReviewedReturnCopyHref(review.protectedCopyHref)
    || !Array.isArray(review.results) || (filingMode !== 'practice' && filingMode !== 'customer')) return false;
  const result = review.results[update.resultIndex];
  if (!isRecord(result) || result.jurisdiction !== update.jurisdiction
    || (result.jurisdiction === 'state' && result.stateName !== update.stateName)
    || (update.nextAction !== undefined && !['await-acknowledgment', 'staff-correction', 'staff-follow-up'].includes(update.nextAction as string))) return false;
  paired.add(update.resultIndex);
  if (update.officialReference === undefined) return true;
  if (filingMode !== 'customer' || (update.status !== 'pending' && update.status !== 'accepted')
    || !nonnegativeInteger(result.amountCents) || result.amountCents === 0) return false;
  const reference = result.outcome === 'refund'
    ? result.jurisdiction === 'federal' ? 'irsRefund' : result.stateName === 'California' ? 'californiaRefund' : undefined
    : result.outcome === 'due'
      ? result.jurisdiction === 'federal' ? 'irsPayments' : result.stateName === 'California' ? 'californiaPayments' : undefined
      : undefined;
  return update.officialReference === reference;
}

export function isClientCaseViewRecord(value: unknown): value is ClientCaseViewRecord {
  if (!isRecord(value)) return false;
  const { taxYear, nextAction, savedSubmission, receivedFileCount, privateFileRequest, returnReview, actions, filingMode, filingUpdates } = value;
  if (!nonnegativeInteger(taxYear) || !['documents', 'wait', 'review', 'correct', 'sign', 'followUp'].includes(nextAction as string)
    || (receivedFileCount !== undefined && !nonnegativeInteger(receivedFileCount))
    || (Object.hasOwn(value, 'privateFileRequest') && !validPrivateFileRequest(privateFileRequest))
    || savedSubmission !== null && (!isRecord(savedSubmission) || !instant(savedSubmission.sentAt)
      || typeof savedSubmission.matchesCurrentPackage !== 'boolean'
      || savedSubmission.receiptHref !== null && (typeof savedSubmission.receiptHref !== 'string'
        || !isSubmissionReceiptHref(savedSubmission.receiptHref)))
    || !isRecord(returnReview) || !Array.isArray(actions) || !Array.isArray(filingUpdates)
    || (filingMode !== undefined && filingMode !== 'customer' && (filingMode !== 'practice' || filingUpdates.length === 0))) return false;
  const paired = new Set<number>();
  if (!actions.every(action => isRecord(action) && typeof action.href === 'string'
    && ['documents', 'review', 'correct', 'decline', 'sign', 'conversation', 'followUp'].includes(action.kind as string))
    || !filingUpdates.every(update => validFilingUpdate(update, returnReview, filingMode, paired))) return false;
  if (returnReview.state !== 'ready'
    && (Object.hasOwn(returnReview, 'practiceAuthorization') || Object.hasOwn(returnReview, 'correctionRequest')
      || Object.hasOwn(returnReview, 'practiceNextSteps') || Object.hasOwn(returnReview, 'feePaymentStatus')
      || Object.hasOwn(returnReview, 'preparationFeeCheckout'))) return false;
  if (Object.hasOwn(returnReview, 'requestedChangeAt')
    && (returnReview.state !== 'changed' || !instant(returnReview.requestedChangeAt))) return false;
  if (returnReview.state === 'replacement') return nextAction === 'correct'
    && actions.some(action => action.kind === 'correct' && isRequestedPageHref(action.href));
  if (returnReview.state !== 'ready') return ['documents', 'sent', 'changed', 'withdrawn', 'unavailable'].includes(returnReview.state as string);
  return instant(returnReview.approvedOn)
    && (filingMode !== 'customer' || !Object.hasOwn(returnReview, 'practiceNextSteps') && !Object.hasOwn(returnReview, 'practiceAuthorization'))
    && (!Object.hasOwn(returnReview, 'feePaymentStatus') || filingMode === 'customer'
      && isFeePaymentStatus(returnReview.feePaymentStatus) && typeof returnReview.protectedCopyHref === 'string'
      && nonnegativeInteger(returnReview.agreedPreparationFeeCents) && returnReview.agreedPreparationFeeCents > 0)
    && (!Object.hasOwn(returnReview, 'preparationFeeCheckout') || filingMode === 'customer'
      && validPreparationFeeBinding(returnReview.preparationFeeCheckout, returnReview.protectedCopyHref)
      && nonnegativeInteger(returnReview.agreedPreparationFeeCents) && returnReview.agreedPreparationFeeCents > 0)
    && (!Object.hasOwn(returnReview, 'practiceNextSteps') || returnReview.practiceNextSteps === true
      && typeof returnReview.protectedCopyHref === 'string')
    && (!Object.hasOwn(returnReview, 'practiceAuthorization') || validPracticeAuthorizationBinding(returnReview.practiceAuthorization))
    && (!Object.hasOwn(returnReview, 'correctionRequest') || validCorrectionBinding(returnReview.correctionRequest))
    && (returnReview.agreedPreparationFeeCents === null || nonnegativeInteger(returnReview.agreedPreparationFeeCents))
    && (returnReview.protectedCopyHref === null || typeof returnReview.protectedCopyHref === 'string'
      && isReviewedReturnCopyHref(returnReview.protectedCopyHref))
    && Array.isArray(returnReview.results) && returnReview.results.every(result => isRecord(result)
      && (result.jurisdiction === 'federal' || result.jurisdiction === 'state' && typeof result.stateName === 'string')
      && ['refund', 'due', 'even', 'unknown'].includes(result.outcome as string)
      && (result.amountCents === null || nonnegativeInteger(result.amountCents)));
}
