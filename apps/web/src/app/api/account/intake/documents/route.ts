import { after } from 'next/server';
import { sendMailWorkerArm } from '@jambo-finance/mail/wake';
import { createIntakeDocumentsHandler } from '@/server/tax-filing-cases/intake-documents-handler';
import { getAuthenticationOrigin } from '@/configuration/authentication-access';
import { documentWakeSocketPath } from '@/configuration/intake-document-deployment';
import { getConfiguredIntakeMockCaseIds } from '@/server/tax-filing-cases/intake-mock-runtime';
import { getIntakeDocumentRuntime, getOrdinaryIntakeDocumentRuntime,
  getOrdinaryIntakeRequestedFileStorage } from '@/server/tax-filing-cases/intake-document-runtime';

let lastDocumentWake = Number.NEGATIVE_INFINITY;

async function wakeDocumentWorker(socketPath: string) {
  try { await sendMailWorkerArm(socketPath); }
  catch { console.warn('Document worker wake unavailable. The saved job is pending recovery.'); }
}

const handleIntakeDocuments = createIntakeDocumentsHandler({
  getRuntime: caseId => process.env.JAMBO_DEVELOPMENT_UPLOAD_TARGET === undefined
    && (getConfiguredIntakeMockCaseIds()?.includes(caseId)
      || !process.env.JAMBO_INTAKE_DOCUMENT_DEPLOYMENT && !process.env.JAMBO_DEVELOPMENT_PRACTICE_TARGET)
    ? getIntakeDocumentRuntime() : Promise.resolve(undefined),
  async getHostedSpouseRuntime(caseId, invitationId) {
    const { getHostedSpouseRuntime } = await import('@/server/tax-filing-cases/intake-document-runtime');
    return getHostedSpouseRuntime(getAuthenticationOrigin(), caseId, invitationId);
  },
  async forOwnDraft(headers, caseId, signal) {
    const origin = getAuthenticationOrigin();
    if (!origin) return;
    const runtime = await getOrdinaryIntakeDocumentRuntime(origin, caseId);
    return runtime?.forOwnDraft(headers, caseId, signal);
  },
  async forOrdinaryFileRequest(origin, caseId) {
    if (process.env.JAMBO_DEVELOPMENT_UPLOAD_TARGET !== undefined) return;
    const { getOrdinaryPrivateFileRequestPolicy } = await import('@/server/tax-filing-cases/private-file-requests');
    const policy = await getOrdinaryPrivateFileRequestPolicy(origin);
    if (policy) return { policy, getStorage: () => getOrdinaryIntakeRequestedFileStorage(origin, caseId) };
  },
  async resolveJointReplacement(origin, caseId, signal) {
    if (process.env.JAMBO_DEVELOPMENT_UPLOAD_TARGET !== undefined || process.env.JAMBO_LOCAL_JOINT_W2_REPLACEMENT === undefined) return;
    const { getLocalJointReplacementRuntime } = await import('@/server/tax-filing-cases/intake-document-runtime');
    signal.throwIfAborted();
    return getLocalJointReplacementRuntime(origin, caseId);
  },
  wakeAfterUpload(reason, source, localSocketPath) {
    if (source === 'joint-replacement') {
      if (localSocketPath) after(() => wakeDocumentWorker(localSocketPath));
      return;
    }
    const socket = source === 'development' ? localSocketPath : documentWakeSocketPath;
    if (!socket) return;
    after(async () => {
      const now = performance.now();
      if (reason === 'pending' && now - lastDocumentWake < 5000) return;
      lastDocumentWake = now;
      await wakeDocumentWorker(socket);
    });
  },
});

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export { handleIntakeDocuments as GET, handleIntakeDocuments as POST };
