import 'server-only';

import { isAPIError } from 'better-auth/api';
import { eq, sql } from 'drizzle-orm';
import { user } from '../../database/authentication';
import type { SessionPolicyStatus } from '../../features/authentication/session-policy-contract';
import type { DashboardAdmission } from '../../features/client-dashboard/dashboard-contract';
import { projectDashboardPrivateFileRequest, projectDashboardRequestedPage, projectDashboardReviewedCase,
  projectDashboardSentSubmission } from '../../features/client-dashboard/case-view-contract';
import { getDatabase } from '../database';
import { lockWorkspaceMembershipForAdmittedDashboard } from '../staff-workspace/access';
import { listOwnDashboardDrafts, readDashboardRequestedPageInTransaction, readDashboardSubmissionReceiptInTransaction } from '../tax-filing-cases/intake';
import { createQuestionsOnlyGuidedIntakeAdapter } from '../tax-filing-cases/intake-guided';
import { isLocalPreparationPilotEnabled } from '../tax-filing-cases/preparation-pilot';
import type { OrdinaryPrivateFileRequestPolicy } from '../tax-filing-cases/private-file-requests';
import type { getReviewedReturnRuntime } from '../tax-filing-cases/reviewed-return-handler';
import { resolveCurrentSession, type CurrentSessionBinding } from './current-session';
import { readAccountSessionStatus, readOwnAccountProfileInTransaction } from './own-account';
import { lockDashboardSessionAccess } from './session-access';

type DashboardProjections = { staffAccess: boolean; drafts: boolean; caseView: boolean; requestedPage: boolean;
  sentSubmission: boolean; privateFileRequest: boolean };
type DashboardReviewedReturnRuntime = Awaited<ReturnType<typeof getReviewedReturnRuntime>>;

class DashboardProjectionError extends Error {
  constructor(readonly projection: keyof DashboardProjections, cause: unknown) {
    super('Dashboard projection failed.', { cause });
  }
}

function concealedDashboard(session: SessionPolicyStatus): DashboardAdmission {
  return { session, profile: null, drafts: null, staffAccess: false };
}

function lockTimedOut(error: unknown): boolean {
  const failure = error as { code?: unknown; cause?: { code?: unknown } } | null | undefined;
  return (failure?.cause?.code ?? failure?.code) === '55P03';
}

async function privateFileRequestCaseForOrigin(origin: string | undefined): Promise<string | undefined> {
  if (!origin || process.env.NODE_ENV !== 'development' || !process.env.JAMBO_LOCAL_PRIVATE_FILE_REQUEST_CASE_ID) return;
  const { getLocalAuthenticationOrigin } = await import('../../configuration/authentication-access');
  const localOrigin = getLocalAuthenticationOrigin();
  if (origin !== localOrigin) return;
  const { getIntakeDocumentRuntime } = await import('../tax-filing-cases/intake-document-runtime');
  const runtime = await getIntakeDocumentRuntime().catch(() => undefined);
  if (!runtime?.documentSafety) return;
  const { configuredPrivateFileRequestCaseId } = await import('../tax-filing-cases/private-file-requests');
  return configuredPrivateFileRequestCaseId(origin, localOrigin, runtime.configuration.caseIds);
}

async function readDashboard(binding: CurrentSessionBinding, projections: DashboardProjections,
  pilot: boolean, reviewedReturn: DashboardReviewedReturnRuntime, privateFileRequestCaseId: string | undefined,
  ordinaryPrivateFileRequest: OrdinaryPrivateFileRequestPolicy | undefined): Promise<DashboardAdmission> {
  return getDatabase().transaction(async transaction => {
    await transaction.execute(sql`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`);
    await transaction.select({ id: user.id }).from(user).where(eq(user.id, binding.userId)).for('share');
    const { status, assertCurrent } = await lockDashboardSessionAccess(transaction, binding);
    if (!assertCurrent) return concealedDashboard(status);

    // The draft entry check and the final profile check still run after the
    // membership wait. A normal membership denial needs no rollback.
    const staffAccess = projections.staffAccess && status.policy !== 'client'
      && await lockWorkspaceMembershipForAdmittedDashboard(transaction, binding).then(() => true, error => {
        if (isAPIError(error) && error.statusCode === 403 && error.body?.code === 'WORKSPACE_REQUIRED') return false;
        throw new DashboardProjectionError('staffAccess', error);
      });
    let drafts = projections.drafts
      ? await listOwnDashboardDrafts(transaction, binding, assertCurrent,
        createQuestionsOnlyGuidedIntakeAdapter(process.env)).catch(error => {
        throw new DashboardProjectionError('drafts', error);
      })
      : null;
    let caseView: DashboardAdmission['caseView'];
    let caseViewId: string | undefined;
    // The draft read may already hold Case locks. Only look for a replacement
    // after a successful empty draft read, as required by the Case lock order.
    if (projections.requestedPage && drafts?.drafts.length === 0 && process.env.JAMBO_INTAKE_REPLACEMENT_REQUESTS_ENABLED === 'true') {
      try {
        const { getIntakeDocumentRuntime } = await import('../tax-filing-cases/intake-document-runtime');
        const runtime = await getIntakeDocumentRuntime();
        if (runtime?.configuration.replacementReceipts === true && runtime.documentSafety) {
          const requested = await readDashboardRequestedPageInTransaction(transaction, binding, assertCurrent, {
            caseIds: runtime.configuration.caseIds, guided: runtime.guided,
            replacementReceipts: runtime.configuration.replacementReceipts,
          });
          caseView = projectDashboardRequestedPage(requested, {
            viewerUserId: binding.userId, taxYear: 2026, replacementEnabled: runtime.configuration.replacementReceipts,
          }) ?? undefined;
          if (caseView && requested) caseViewId = requested.taxFilingCaseId;
        }
      } catch (error) {
        throw new DashboardProjectionError('requestedPage', error);
      }
    }
    // The regular capture path still requires a successful no-draft read.
    if (!caseView && projections.caseView && reviewedReturn && (pilot || reviewedReturn.policy.deployment || drafts?.drafts.length === 0)) {
      try {
        const { readDashboardReviewedReturnInTransaction } = await import('../tax-filing-cases/reviewed-return');
        const { officePreparationFee, policy } = reviewedReturn;
        const current = await readDashboardReviewedReturnInTransaction(transaction, binding, assertCurrent, policy,
          officePreparationFee && ((caseId, scopeKey) => {
            const office = officePreparationFee.forCase(caseId, policy);
            if (!office?.reviewedReturn.deployment?.scopes.some(scope => scope.scopeKey === scopeKey)) return;
            return { read: { ...office.policy, reviewedReturn: office.reviewedReturn }, checkoutAvailable: Boolean(office.checkout) };
          }));
        if (current) {
          const { taxFilingCaseId, returnVersionId, reviewRevision, phase, published } = current.review;
          const preparationFeeCheckout = current.preparationFeeCheckoutReady && officePreparationFee
            && phase === 'approved' && published && returnVersionId ? { taxFilingCaseId, returnVersionId, reviewRevision } : undefined;
          caseView = projectDashboardReviewedCase(current, reviewedReturn.policy.deployment ? { customer: {
            filingSummary: current.verifiedFiling,
            preparationFee: current.preparationFee,
            preparationFeeCheckout,
          } } : {
            practiceAuthorizationEnabled: pilot,
            practiceNextStepsEnabled: pilot && process.env.JAMBO_LOCAL_REVIEWED_RETURN_NEXT_STEPS === 'true',
          });
          caseViewId = current.review.taxFilingCaseId;
        }
      } catch (error) {
        throw new DashboardProjectionError('caseView', error);
      }
    }
    if (!caseView && drafts?.drafts.length === 0) {
      if (!projections.sentSubmission) {
        // A failed receipt lookup cannot establish that the client has never started.
        drafts = null;
      } else {
        try {
          const sent = await readDashboardSubmissionReceiptInTransaction(transaction, binding, assertCurrent);
          if (sent) {
            caseView = projectDashboardSentSubmission(sent);
            caseViewId = sent.confirmation.taxFilingCaseId;
          }
        } catch (error) {
          throw new DashboardProjectionError('sentSubmission', error);
        }
      }
    }
    // Earlier projections may hold Case locks. Only join the already selected Case.
    if (projections.privateFileRequest && caseView && caseViewId && (caseViewId === privateFileRequestCaseId || ordinaryPrivateFileRequest)) {
      try {
        const { readDashboardPrivateFileRequestInTransaction } = await import('../tax-filing-cases/private-file-requests');
        const request = await readDashboardPrivateFileRequestInTransaction(transaction, binding, assertCurrent, caseViewId,
          caseViewId === privateFileRequestCaseId ? undefined : ordinaryPrivateFileRequest);
        const privateFileRequest = projectDashboardPrivateFileRequest(request, { viewerUserId: binding.userId, taxFilingCaseId: caseViewId });
        if (privateFileRequest) caseView = { ...caseView, privateFileRequest };
      } catch (error) {
        throw new DashboardProjectionError('privateFileRequest', error);
      }
    }
    const profile = await readOwnAccountProfileInTransaction(transaction, binding, assertCurrent);
    return { session: profile.session, profile, drafts, staffAccess, ...(caseView && { caseView }) };
  }, { isolationLevel: 'read committed' });
}

export async function readOwnDashboard(headers: Headers, signal: AbortSignal, origin?: string): Promise<DashboardAdmission> {
  try {
    // Native lookup can clean expired sessions. Resolve once before taking any locks.
    const binding = await resolveCurrentSession(headers);
    const pilot = isLocalPreparationPilotEnabled();
    // The checked Intake runtime and private directory are resolved outside
    // the native session and Case transaction.
    const reviewedReturn = pilot || origin && (process.env.JAMBO_LOCAL_REVIEWED_RETURN_CAPTURE_CASE_ID || process.env.JAMBO_REVIEWED_RETURN_DEPLOYMENT)
      ? await (await import('../tax-filing-cases/reviewed-return-handler')).getReviewedReturnRuntime(origin) : undefined;
    const privateFileRequestCaseId = await privateFileRequestCaseForOrigin(origin);
    const ordinaryPrivateFileRequest = origin && process.env.JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID
      ? await import('../tax-filing-cases/private-file-requests')
        .then(({ getOrdinaryPrivateFileRequestPolicy }) => getOrdinaryPrivateFileRequestPolicy(origin)).catch(() => undefined)
      : undefined;
    const projections: DashboardProjections = { staffAccess: true, drafts: true, caseView: true, requestedPage: true,
      sentSubmission: true, privateFileRequest: true };
    let retryOnLockTimeout = true;
    for (;;) {
      signal.throwIfAborted();
      try {
        return await readDashboard(binding, projections, pilot, reviewedReturn, privateFileRequestCaseId, ordinaryPrivateFileRequest);
      } catch (error) {
        const optional = error instanceof DashboardProjectionError ? error : null;
        if (retryOnLockTimeout && optional?.projection !== 'staffAccess' && lockTimedOut(optional ? optional.cause : error)) {
          retryOnLockTimeout = false;
          continue;
        }
        if (!optional) throw error;
        // The failed transaction has rolled back. Re-admit the same binding
        // before serving the unaffected projections and the safe fallback.
        projections[optional.projection] = false;
      }
    }
  } catch (error) {
    if (isAPIError(error) && (error.statusCode === 401 || error.statusCode === 403)) {
      // Reclassify a session that expired or was revoked during a resource wait.
      // The original transaction has already released its locks.
      signal.throwIfAborted();
      const status = await readAccountSessionStatus(headers);
      if (status.reason !== null) return concealedDashboard(status);
    }
    throw error;
  }
}
