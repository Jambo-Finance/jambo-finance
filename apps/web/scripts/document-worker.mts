import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { startWorker } from '@jambo-finance/worker';
import { documentWakeSocketPath, readIntakeDocumentWorkerDeployment } from '../src/configuration/intake-document-deployment.ts';
import { createDocumentProcessingDatabase, documentSafetyPolicy } from '../src/server/tax-filing-cases/document-model.ts';
import { createDocumentProcessingPorts, documentProcessingQueue, enqueueDocumentProcessing, recheckExpiredDocument,
  type ExactExpiredDocumentRecheck } from '../src/server/tax-filing-cases/document-processing.ts';
import { assertDocumentProcessorHost, createDocumentProcessor, type DocumentProcessorToolProfile }
  from '../src/server/tax-filing-cases/document-processor-node.ts';
import { createConfiguredIntakeDocumentStorage, createHostedReleaseIntakeDocumentStorage,
  createReleaseIntakeDocumentStorage } from '../src/server/tax-filing-cases/intake-document-storage.ts';
import type { IntakeS3ReleaseSdk } from '../src/server/tax-filing-cases/intake-s3-custody.ts';

// The selected processor and queue policy are owned by the operator.
export const documentProcessorProfileSha256 = '31ff1d316c193bf0b52f97a6b6f3177e74d1e88203a546f46c042c0369d616ab';
const policy = Object.freeze({ policy: 'singleton',
  expireInSeconds: 180, heartbeatSeconds: 60, touchIntervalSeconds: 20,
  processorBudgetMilliseconds: 120000, retryLimit: 2, retryDelay: 5,
  retryBackoff: true, retryDelayMax: 15, maxAgeMilliseconds: 300000 } as const);
const processorId = 'actual-native-clamav-poppler-libvips';
const safeLog = (event: Readonly<{ event: string }>) => { process.stdout.write(`${JSON.stringify(event)}\n`); };

function configuration(environment: NodeJS.ProcessEnv) {
  const queue = environment.DATABASE_URL, domain = environment.DOCUMENT_PROCESSOR_DATABASE_URL;
  const selectedRelease = environment.JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT;
  const release = readIntakeDocumentWorkerDeployment(selectedRelease);
  if (environment.JAMBO_INTAKE_DOCUMENT_DEPLOYMENT !== undefined
    || selectedRelease !== undefined && (!release || environment.NODE_ENV !== 'production'
      || environment.JAMBO_DOCUMENT_WAKE_SOCKET_PATH !== documentWakeSocketPath
      || environment.MAIL_WAKE_SOCKET_PATH !== undefined || environment.MAIL_WAKE_RELAY_SECRET !== undefined
      || environment.JAMBO_INTAKE_MOCK_STORAGE_DIRECTORY !== undefined || environment.JAMBO_DOCUMENT_PROCESSOR_PROFILE !== undefined
      || environment.JAMBO_INTAKE_STORAGE_BACKEND !== undefined || environment.JAMBO_INTAKE_MOCK_ENABLED === 'true'
      || Object.keys(environment).some(key => key.startsWith('JAMBO_INTAKE_S3_')))) {
    throw new Error('Select one document worker custody configuration.');
  }
  const root = release?.root ?? environment.JAMBO_INTAKE_MOCK_STORAGE_DIRECTORY;
  const profilePath = release?.processorProfilePath ?? environment.JAMBO_DOCUMENT_PROCESSOR_PROFILE;
  if (!queue || !domain || !root || !isAbsolute(root) || root.includes('\0')
    || !profilePath || !isAbsolute(profilePath) || profilePath.includes('\0')) throw new Error('Document worker configuration is unavailable.');
  const queueUrl = new URL(queue), domainUrl = new URL(domain);
  // pg accepts query credentials/host/port over URL authority. This operator
  // accepts only the selected transport options, so separate capabilities and
  // the shared target cannot be silently replaced by query parameters.
  for (const candidate of [queueUrl, domainUrl]) {
    for (const key of candidate.searchParams.keys()) {
      if (!['sslmode', 'channel_binding'].includes(key) || candidate.searchParams.getAll(key).length !== 1) {
        throw new Error('Document database URL overrides are unavailable.');
      }
    }
  }
  const queueUser = decodeURIComponent(queueUrl.username), domainUser = decodeURIComponent(domainUrl.username);
  if (!['postgres:', 'postgresql:'].includes(queueUrl.protocol) || !['postgres:', 'postgresql:'].includes(domainUrl.protocol)
    || !queueUser || !domainUser || queueUser === domainUser
    || queueUrl.hostname !== domainUrl.hostname || (queueUrl.port || '5432') !== (domainUrl.port || '5432')
    || queueUrl.pathname !== domainUrl.pathname || domainUrl.pathname === '/' || domainUrl.hash || queueUrl.hash) {
    throw new Error('Separate document processing and queue capabilities are required.');
  }
  if (release && (queueUser !== 'jambo_document_queue' || domainUser !== 'jambo_document_processor'
    || [queueUrl, domainUrl].some(candidate => candidate.searchParams.get('sslmode') !== 'verify-full'))) {
    throw new Error('The restricted release document worker connections are required.');
  }
  return { queue, domain, root, profilePath, release };
}

/** Validate the same two connections as startup without loading the scanner or storage. */
export function documentQueueForRecovery(environment: NodeJS.ProcessEnv) {
  const configured = configuration(environment);
  if (!configured.release) throw new Error('The ordinary document worker configuration is required.');
  return configured.queue;
}

async function readProfile(path: string, scratchRoot: string, expectedSha256 = documentProcessorProfileSha256): Promise<DocumentProcessorToolProfile> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const state = await handle.stat();
    if (!state.isFile() || ![0, process.getuid?.()].includes(state.uid) || state.nlink !== 1
      || (state.mode & 0o022) !== 0 || state.size < 1 || state.size > 65_536) {
      throw new Error('The pinned document processor profile is unavailable.');
    }
    const bytes = await handle.readFile();
    if (createHash('sha256').update(bytes).digest('hex') !== expectedSha256) {
      throw new Error('The pinned document processor profile changed.');
    }
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid document processor profile.');
    return { ...parsed as DocumentProcessorToolProfile, scratchRoot };
  } finally { await handle.close(); }
}

function requireCurrentSignatures(profile: DocumentProcessorToolProfile) {
  const now = Date.now();
  const signatureDates = [Date.parse(profile.signatures.publishedAt), Date.parse(profile.signatures.verifiedAt)];
  if (signatureDates.some(date => !Number.isFinite(date) || date > now
    || now - date >= documentSafetyPolicy.maximumEvidenceHours * 3_600_000)) throw new Error('Current scanner definitions required.');
}

async function readWorkerProfile(configured: ReturnType<typeof configuration>) {
  const { release, root, profilePath } = configured;
  if (release && process.platform !== 'darwin'
    && (process.platform !== 'linux' || !release.processorProfileSha256)) throw new Error('An approved scanner profile for the host is required.');
  const profile = await readProfile(profilePath, join(root, 'processor-scratch'), release?.processorProfileSha256);
  if (release) {
    requireCurrentSignatures(profile);
    await assertDocumentProcessorHost(profile);
  }
  return profile;
}

export async function createDocumentWorkerStorage(configured: Pick<ReturnType<typeof configuration>, 'root' | 'release'>,
  environment: NodeJS.ProcessEnv, fixtureSdk?: IntakeS3ReleaseSdk) {
  const { root, release } = configured;
  if (release) return fixtureSdk ? createReleaseIntakeDocumentStorage(root, release.storage, fixtureSdk)
    : createHostedReleaseIntakeDocumentStorage(root, release.storage);
  if (fixtureSdk) throw new Error('Release custody is required for the fixture SDK.');
  return createConfiguredIntakeDocumentStorage(root, environment);
}

/** Ordinary app-owned composition; no fixture loader or browser processing bridge. */
export async function startDocumentWorker(environment: NodeJS.ProcessEnv, log = safeLog) {
  const configured = configuration(environment);
  const profile = await readWorkerProfile(configured);
  const storage = await createDocumentWorkerStorage(configured, environment);
  const { processingStoreId } = storage;
  const queueName = documentProcessingQueue(processingStoreId);
  if (Boolean(configured.release) !== (queueName === 'case-document-processing-hosted')) {
    throw new Error('Document storage and worker queue do not match.');
  }
  const hosted = configured.release;
  const hostedSpouseSignatures = process.platform === 'linux' && hosted?.processorProfileSha256
    && hosted.storage.bucket.startsWith('jambo-finance-leaseweb-test-')
    && hosted.storage.workloadRoleArn.endsWith(':role/jambo-finance-leaseweb-test-scanner')
    ? profile.signatures : undefined;
  const processor = createDocumentProcessor(profile, storage);
  const pool = new Pool({ connectionString: configured.domain, enableChannelBinding: true, max: 1,
    idleTimeoutMillis: 5000, connectionTimeoutMillis: 5000,
    application_name: 'jambo-finance-document-processing' });
  pool.on('connect', client => {
    client.on('error', () => { log({ event: 'document.database-unavailable' }); });
  });
  pool.on('error', () => { log({ event: 'document.database-unavailable' }); });
  try {
    const database = createDocumentProcessingDatabase(pool);
    const ports = createDocumentProcessingPorts({ database, storage, processor, processorId, hostedSpouseSignatures,
      // Reconciliation already runs inside an active document drain.
      enqueue: (transaction, task) => enqueueDocumentProcessing(transaction, task, { wakeMailWorker: false, processingStoreId }) });
    const documentProcessing = { ports, policy: { ...policy, queueName },
      requireCurrentSignatures: configured.release ? () => requireCurrentSignatures(profile) : undefined };
    const worker = await startWorker(environment, log, { documentProcessingOnly: true, documentProcessing });
    let stopped: Promise<void> | undefined;
    return Object.freeze({ snapshot: worker.snapshot, stop() {
      stopped ??= (async () => { try { await worker.stop(); } finally { await pool.end(); } })();
      return stopped;
    } });
  } catch (error) { await pool.end(); throw error; }
}

async function runDocumentRecheck(configured: ReturnType<typeof configuration>, profile: DocumentProcessorToolProfile,
  environment: NodeJS.ProcessEnv, plan: ExactExpiredDocumentRecheck, signal: AbortSignal) {
  signal.throwIfAborted();
  const storage = await createDocumentWorkerStorage(configured, environment);
  const processor = createDocumentProcessor(profile, storage);
  const pool = new Pool({ connectionString: configured.domain, enableChannelBinding: true, max: 1,
    idleTimeoutMillis: 5000, connectionTimeoutMillis: 5000, application_name: 'jambo-finance-exact-document-recheck' });
  pool.on('connect', client => { client.on('error', () => {}); });
  pool.on('error', () => {});
  try {
    return await recheckExpiredDocument({ database: createDocumentProcessingDatabase(pool), storage, processor, processorId },
      plan, signal, configured.release ? profile.signatures : undefined);
  } finally { await pool.end(); }
}

/** Explicit private operation on the selected ordinary worker. It does not start
 * a queue or accept a scanner/custody override from the recovery plan. */
export async function runOrdinaryDocumentRecheck(environment: NodeJS.ProcessEnv, plan: ExactExpiredDocumentRecheck, signal: AbortSignal) {
  signal.throwIfAborted();
  const configured = configuration(environment);
  if (!configured.release) throw new Error('The ordinary document worker configuration is required.');
  const profile = await readWorkerProfile(configured);
  return runDocumentRecheck(configured, profile, environment, plan, signal);
}

/** The private exact-case operator calls this with the standard document-worker
 * configuration. Importing this module does not start the worker or its queue. */
export async function runLocalDocumentRecheck(environment: NodeJS.ProcessEnv, plan: ExactExpiredDocumentRecheck, signal: AbortSignal) {
  if (environment.NODE_ENV !== 'development' || environment.JAMBO_INTAKE_MOCK_ENABLED !== 'true'
    || environment.JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT !== undefined
    || environment.JAMBO_INTAKE_SECOND_PRACTICE_CASE_ID !== plan.caseId
    || !(environment.JAMBO_INTAKE_MOCK_CASE_IDS ?? '').split(',').includes(plan.caseId)) throw new Error('Exact local recheck unavailable.');
  const configured = configuration(environment);
  const domain = new URL(configured.domain);
  if (decodeURIComponent(domain.username) !== 'jambo_document_processor'
    || !['require', 'verify-full'].includes(domain.searchParams.get('sslmode') ?? '')) throw new Error('Exact local document role unavailable.');
  const profile = await readProfile(configured.profilePath, join(configured.root, 'processor-scratch'));
  requireCurrentSignatures(profile);
  return runDocumentRecheck(configured, profile, environment, plan, signal);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const worker = await startDocumentWorker(process.env);
    const stop = () => { void worker.stop().catch(() => {
      safeLog({ event: 'document.worker-shutdown-failed' }); process.exitCode = 1;
    }); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
  } catch {
    safeLog({ event: 'document.worker-startup-failed' }); process.exitCode = 1;
  }
}
