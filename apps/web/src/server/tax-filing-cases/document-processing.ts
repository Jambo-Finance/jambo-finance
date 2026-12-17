import { createHash } from 'node:crypto';
import { and, desc, eq, or, sql } from 'drizzle-orm';
import { armMailWorker, fromDrizzle } from '@jambo-finance/mail/queue';
import { taxFilingCaseDocumentVersion as version, taxFilingCaseDocumentCurrent as current, taxFilingCaseDocumentProcessingAttempt as attempt,
  taxFilingCaseDocumentProcessingResult as result } from '../../database/tax-filing-case-document-safety.ts';
import type { GuidedDocumentReceipt } from '../../features/client-account/intake-contracts.ts';
import { accessDenied, changed, invalidInput, canonicalGuidedJson, derivatives, digest, documentSafetyPolicy, object,
  documentSafetyPolicySha256, evidence, isDocumentCustodyLocator, lockProcessingTaxFilingCase as lockTaxFilingCase, sameVersion, uuid,
  type DocumentDerivative, type DocumentTransaction, type Version, type Attempt, type Result } from './document-model.ts';
import type { CustodyLocator } from './intake-s3-custody.ts';
function unavailable(): never { return accessDenied(); }

const localQueue = 'case-document-processing';
const hostedQueue = 'case-document-processing-hosted';

/** The server derives this from the storage it opened. Never take it from a job or a wake. */
export function documentProcessingQueue(storeId?: string): typeof localQueue | typeof hostedQueue {
  if (storeId === undefined || /^s3-development-[0-9a-f]{64}$/.test(storeId)) return localQueue;
  if (/^s3-intake-[0-9a-f]{64}$/.test(storeId)) return hostedQueue;
  return unavailable();
}

function savedStoreId(source: Version) {
  if (!object(source.sourceMetadata)) unavailable();
  const { custody } = source.sourceMetadata;
  if (custody === undefined) return;
  if (!isDocumentCustodyLocator(custody, { kind: 'original', id: source.id, sha256: source.sha256,
    sizeBytes: source.sizeBytes, contentType: source.contentType })) unavailable();
  return custody.storeId;
}

// The development store can also read retained disk originals. A hosted
// worker can only read originals sealed for its exact bucket, owner and key.
function processingScope(storeId?: string, caseId?: string) {
  const hosted = documentProcessingQueue(storeId) === hostedQueue;
  const disk = sql`${version.sourceMetadata}->'custody' IS NULL`;
  const sealed = storeId && sql`${version.sourceMetadata}->'custody'->>'storeId' = ${storeId}
    AND ${version.sourceMetadata}->'custody'->>'provider' = ${hosted ? 's3-intake' : 's3-development'}`;
  return and(caseId ? eq(version.taxFilingCaseId, uuid(caseId)) : undefined,
    !sealed ? disk : hosted ? sealed : or(disk, sealed));
}

/** Worker-only append boundary. The worker must hold Case UPDATE, use a fresh
 * post-wait statement, and pass the exact consumed attempt. No engine/storage I/O
 * occurs here. Absent/late/conflicting attempts cannot publish a safe result. */
export async function recordDocumentProcessingResult(transaction: DocumentTransaction, input: Readonly<{
  taxFilingCaseId: string; attemptId: string; leaseToken: string; outcome: 'safe' | 'blocked' | 'failed';
  reason: string; provenance: unknown; derivativeManifest: readonly DocumentDerivative[]; validUntil: Date;
}>): Promise<void> {
  if (!(input.validUntil instanceof Date) || !Number.isFinite(input.validUntil.getTime())) invalidInput();
  await lockTaxFilingCase(transaction, uuid(input.taxFilingCaseId), true);
  const rows = await transaction.select({ source: version, run: attempt,
    live: sql<boolean>`${attempt.deadlineAt} > clock_timestamp()` }).from(version)
    .innerJoin(attempt, eq(attempt.versionId, version.id)).where(and(eq(version.taxFilingCaseId, input.taxFilingCaseId),
      eq(attempt.id, uuid(input.attemptId)), eq(attempt.leaseToken, uuid(input.leaseToken))));
  if (rows.length !== 1 || rows[0].source.policySha256 !== documentSafetyPolicySha256) unavailable();
  const { source, run, live } = rows[0];
  const [later] = await transaction.select({ id: attempt.id }).from(attempt).where(and(eq(attempt.versionId, source.id),
    sql`${attempt.attemptNumber} > ${run.attemptNumber}`)).limit(1);
  if (later || live !== true) unavailable();
  const pages = input.outcome === 'safe' ? derivatives(input.derivativeManifest) : input.derivativeManifest;
  if (input.outcome === 'safe' ? !pages || !evidence(input.provenance, source, pages) || input.reason !== 'clean'
    : input.derivativeManifest.length !== 0 || !['unsupported', 'encrypted', 'malware', 'timeout', 'unavailable', 'integrity'].includes(input.reason)) invalidInput();
  const values = { attemptId: run.id, versionId: source.id, sourceSha256: source.sha256,
    sourceBindingSha256: source.sourceBindingSha256, policySha256: run.policySha256,
    processorId: run.processorId, leaseToken: run.leaseToken, outcome: input.outcome, reason: input.reason,
    provenance: input.provenance, derivativeManifest: input.derivativeManifest, validUntil: input.validUntil };
  await transaction.insert(result).values(values).onConflictDoNothing();
  const [saved] = await transaction.select().from(result).where(eq(result.attemptId, run.id));
  if (!saved || Object.entries(values).some(([key, value]) => {
    const retained = saved[key as keyof Result];
    return key === 'validUntil' ? saved.validUntil.getTime() !== input.validUntil.getTime()
      : canonicalGuidedJson(retained) !== canonicalGuidedJson(value);
  })) changed('DOCUMENT_PROCESSING_CHANGED');
  // Current database time is evaluated after the result INSERT/replay wait.
  const [{ allowed }] = await transaction.select({ allowed: sql<boolean>`${attempt.deadlineAt} > clock_timestamp()
    AND ${result.validUntil} > clock_timestamp()` }).from(attempt).innerJoin(result, eq(result.attemptId, attempt.id)).where(eq(attempt.id, run.id));
  if (allowed !== true) unavailable();
}

/** Stable task retry identity: a native retry never renews its consumed deadline. */
export async function consumeDocumentProcessingAttempt(transaction: DocumentTransaction, input: Readonly<{
  taxFilingCaseId: string; versionId: string; attemptId: string; attemptNumber: number; leaseToken: string; processorId: string;
}>, scope?: ReturnType<typeof processingScope>): Promise<Readonly<{ source: Version; run: Attempt }>> {
  if (!Number.isInteger(input.attemptNumber) || input.attemptNumber < 1 || input.attemptNumber > documentSafetyPolicy.maximumAttempts
    || typeof input.processorId !== 'string' || !/^[!-~]{1,128}$/.test(input.processorId)) invalidInput();
  await lockTaxFilingCase(transaction, uuid(input.taxFilingCaseId), true);
  const [source] = await transaction.select().from(version).where(and(eq(version.id, uuid(input.versionId)),
    eq(version.taxFilingCaseId, input.taxFilingCaseId), scope));
  if (!source || source.policySha256 !== documentSafetyPolicySha256) unavailable();
  savedStoreId(source);
  const history = await transaction.select({ run: attempt, outcome: result,
    expired: sql<boolean>`${attempt.deadlineAt} <= clock_timestamp()`,
    evidenceExpired: sql<boolean>`${result.validUntil} <= clock_timestamp()` })
    .from(attempt).leftJoin(result, eq(result.attemptId, attempt.id)).where(eq(attempt.versionId, source.id))
    .orderBy(desc(attempt.attemptNumber));
  const previous = history[0];
  if (previous?.run.id !== input.attemptId && (input.attemptNumber !== (previous?.run.attemptNumber ?? 0) + 1
    || previous && !(previous.outcome?.outcome === 'failed' && ['timeout', 'unavailable'].includes(previous.outcome.reason)
      || previous.outcome?.outcome === 'safe' && previous.evidenceExpired === true
      || !previous.outcome && previous.expired === true))) unavailable();
  const first = history.at(-1)?.run.startedAt;
  const values = { id: uuid(input.attemptId), versionId: source.id, sourceSha256: source.sha256,
    sourceBindingSha256: source.sourceBindingSha256, attemptNumber: input.attemptNumber, policySha256: source.policySha256,
    processorId: input.processorId, leaseToken: uuid(input.leaseToken),
    deadlineAt: first ? sql`least(clock_timestamp() + interval '120 seconds', ${first}::timestamptz + interval '5 minutes')`
      : sql`clock_timestamp() + interval '120 seconds'` };
  await transaction.insert(attempt).values(values).onConflictDoNothing();
  const runs = await transaction.select({ run: attempt, live: sql<boolean>`${attempt.deadlineAt} > clock_timestamp()` })
    .from(attempt).where(eq(attempt.versionId, source.id)).orderBy(desc(attempt.attemptNumber));
  const row = runs[0];
  if (!row || row.run.id !== input.attemptId || row.live !== true
    || row.run.leaseToken !== input.leaseToken || row.run.processorId !== input.processorId
    || row.run.attemptNumber !== input.attemptNumber || row.run.policySha256 !== source.policySha256
    || row.run.sourceSha256 !== source.sha256 || row.run.sourceBindingSha256 !== source.sourceBindingSha256) unavailable();
  return { source, run: row.run };
}

export type DocumentProcessingTask = Readonly<{ caseId: string; versionId: string; attemptId: string }>;
type Database = { transaction<R>(work: (transaction: DocumentTransaction) => Promise<R>): Promise<R> };
type ProcessingStorage = { readonly processingStoreId?: string; read(id: string, context: { taxFilingCaseId: string; userId: string }): Promise<{
  documentReceipt: GuidedDocumentReceipt; bytes: Buffer; custody?: CustodyLocator;
}> };
type Processor = { process(source: { bytes: Buffer; sha256: string; sizeBytes: number; contentType: Version['contentType']; custody?: CustodyLocator },
  attemptId: string, signal: AbortSignal, budgetMilliseconds: number): Promise<{
    outcome: 'safe' | 'blocked' | 'failed'; reason: string; provenance: unknown;
    derivativeManifest: readonly DocumentDerivative[]; validUntil: Date;
  }> };
type ProcessingRuntime = Readonly<{ database: Database; storage: ProcessingStorage; processor: Processor; processorId: string }>;

async function processConsumedDocument(runtime: Pick<ProcessingRuntime, 'storage' | 'processor'>, caseId: string, source: Version,
  run: Attempt, signal: AbortSignal, remainingMilliseconds: number, started: number) {
  const retained = await runtime.storage.read(source.storageReference, { taxFilingCaseId: caseId, userId: source.uploaderUserId });
  try {
    signal.throwIfAborted();
    if (!sameVersion(source, caseId, retained.documentReceipt) || retained.bytes.length !== source.sizeBytes
      || !object(source.sourceMetadata)
      || canonicalGuidedJson(source.sourceMetadata.custody ?? null) !== canonicalGuidedJson(retained.custody ?? null)
      || createHash('sha256').update(retained.bytes).digest('hex') !== source.sha256) throw new Error('Document integrity unavailable.');
    const budget = Math.floor(Math.min(documentSafetyPolicy.maximumAttemptMilliseconds,
      remainingMilliseconds - (performance.now() - started), run.deadlineAt.getTime() - Date.now()));
    if (!(budget > 0)) throw new Error('Document processing deadline expired.');
    return await runtime.processor.process({ bytes: retained.bytes, sha256: source.sha256,
      sizeBytes: source.sizeBytes, contentType: source.contentType, ...(retained.custody ? { custody: retained.custody } : {}) }, run.id, signal, budget);
  } finally { retained.bytes.fill(0); }
}

export type ExactExpiredDocumentRecheck = Readonly<{ caseId: string; versionId: string; previousAttemptId: string;
  sourceSha256: string; sourceBindingSha256: string }>;
export type DocumentRecheckSignatures = Readonly<{ sha256: string; receiptSha256: string; publishedAt: string; verifiedAt: string }>;

async function readCurrentRecheckSource(transaction: DocumentTransaction, input: ExactExpiredDocumentRecheck, storeId?: string) {
  await lockTaxFilingCase(transaction, input.caseId, true);
  const [selected] = await transaction.select({ source: version }).from(version).innerJoin(current,
    and(eq(current.taxFilingCaseId, version.taxFilingCaseId), eq(current.documentId, version.documentId), eq(current.versionId, version.id)))
    .where(and(eq(version.taxFilingCaseId, input.caseId), eq(version.id, input.versionId), eq(version.sha256, input.sourceSha256),
      eq(version.sourceBindingSha256, input.sourceBindingSha256), eq(version.policySha256, documentSafetyPolicySha256),
      processingScope(storeId)));
  if (!selected) unavailable();
  savedStoreId(selected.source);
  return selected.source;
}

function matchesRecheckSignatures(saved: Result['provenance'], source: Version, pages: readonly DocumentDerivative[],
  signatures: DocumentRecheckSignatures, validUntil: Date) {
  return evidence(saved, source, pages) && saved.scanner.signatureSha256 === signatures.sha256
    && saved.scanner.signatureReceiptSha256 === signatures.receiptSha256
    && saved.scanner.signaturePublishedAt === signatures.publishedAt && saved.scanner.signatureVerifiedAt === signatures.verifiedAt
    && validUntil.getTime() <= Math.min(Date.parse(signatures.publishedAt), Date.parse(signatures.verifiedAt))
      + documentSafetyPolicy.maximumEvidenceHours * 3_600_000;
}

/** One explicit worker recheck within the existing per-version attempt cap.
 * The release worker supplies its pinned signature profile, never request input.
 * A failed or interrupted recheck consumes the slot without renewing its lease. */
export async function recheckExpiredDocument(runtime: ProcessingRuntime, input: ExactExpiredDocumentRecheck, signal: AbortSignal,
  releaseSignatures?: DocumentRecheckSignatures) {
  signal.throwIfAborted();
  if (![input.sourceSha256, input.sourceBindingSha256].every(hash => /^[0-9a-f]{64}$/.test(hash))
    || !/^[!-~]{1,128}$/.test(runtime.processorId)) invalidInput();
  const signatures = releaseSignatures && { ...releaseSignatures };
  const storeId = runtime.storage.processingStoreId;
  if ((documentProcessingQueue(storeId) === hostedQueue) !== Boolean(signatures)) unavailable();
  if (signatures) {
    const now = Date.now();
    if (![signatures.sha256, signatures.receiptSha256].every(hash => /^[0-9a-f]{64}$/.test(hash))
      || [signatures.publishedAt, signatures.verifiedAt].some(value => {
        const date = Date.parse(value);
        return !Number.isFinite(date) || date > now || now - date >= documentSafetyPolicy.maximumEvidenceHours * 3_600_000;
      })) unavailable();
  }
  const requested = { ...input, caseId: uuid(input.caseId), versionId: uuid(input.versionId), previousAttemptId: uuid(input.previousAttemptId) };
  const attemptId = claimId(requested.previousAttemptId, 0, 'expired-safe-recheck');
  const leaseToken = claimId(requested.previousAttemptId, 0, 'expired-safe-recheck-claim');
  const started = performance.now();
  const owned = await runtime.database.transaction(async transaction => {
    const source = await readCurrentRecheckSource(transaction, requested, storeId);
    const history = await transaction.select({ run: attempt, saved: result,
      expired: sql<boolean>`${result.validUntil} <= clock_timestamp()` }).from(attempt)
      .leftJoin(result, eq(result.attemptId, attempt.id)).where(eq(attempt.versionId, source.id)).orderBy(desc(attempt.attemptNumber)).limit(3);
    const position = history.findIndex(row => row.run.id === requested.previousAttemptId);
    const previous = history[position];
    if (!previous || position > 1 || previous.expired !== true || previous.saved?.outcome !== 'safe' || previous.saved.reason !== 'clean'
      || previous.run.attemptNumber >= documentSafetyPolicy.maximumAttempts || !signatures && previous.run.attemptNumber !== 1) unavailable();
    const previousPages = derivatives(previous.saved.derivativeManifest);
    if (!previousPages || !evidence(previous.saved.provenance, source, previousPages)) unavailable();
    if (signatures && (Date.parse(signatures.publishedAt) <= Date.parse(previous.saved.provenance.scanner.signaturePublishedAt)
      || signatures.sha256 === previous.saved.provenance.scanner.signatureSha256
      || signatures.receiptSha256 === previous.saved.provenance.scanner.signatureReceiptSha256
      || history.slice(position + 1).some(row => previous.run.id === claimId(row.run.id, 0, 'expired-safe-recheck')))) unavailable();
    const nextAttemptNumber = previous.run.attemptNumber + 1;
    if (position === 1) {
      const [latest] = history;
      if (latest.run.id !== attemptId || latest.run.leaseToken !== leaseToken || latest.run.processorId !== runtime.processorId
        || latest.run.attemptNumber !== nextAttemptNumber || !latest.saved || latest.expired === true) unavailable();
      if (signatures && latest.saved.outcome === 'safe') {
        const pages = derivatives(latest.saved.derivativeManifest);
        if (!pages || !matchesRecheckSignatures(latest.saved.provenance, source, pages, signatures, latest.saved.validUntil)) unavailable();
      }
      return { completed: latest.saved.outcome } as const;
    }
    signal.throwIfAborted();
    const [run] = await transaction.insert(attempt).values({ id: attemptId, versionId: source.id, sourceSha256: source.sha256,
      sourceBindingSha256: source.sourceBindingSha256, attemptNumber: nextAttemptNumber, policySha256: source.policySha256,
      processorId: runtime.processorId, leaseToken, deadlineAt: sql`clock_timestamp() + interval '120 seconds'` }).returning();
    signal.throwIfAborted();
    return { source, run } as const;
  });
  signal.throwIfAborted();
  if ('completed' in owned) return { attemptId, outcome: owned.completed, replayed: true } as const;
  const processed = await processConsumedDocument(runtime, requested.caseId, owned.source, owned.run, signal,
    documentSafetyPolicy.maximumAttemptMilliseconds, started);
  if (signatures && processed.outcome === 'safe') {
    const pages = derivatives(processed.derivativeManifest);
    if (!pages || !matchesRecheckSignatures(processed.provenance, owned.source, pages, signatures, processed.validUntil)) unavailable();
  }
  await runtime.database.transaction(async transaction => {
    await readCurrentRecheckSource(transaction, requested, storeId);
    signal.throwIfAborted();
    await recordDocumentProcessingResult(transaction, { taxFilingCaseId: requested.caseId, attemptId, leaseToken, ...processed });
    signal.throwIfAborted();
  });
  return { attemptId, outcome: processed.outcome, replayed: false } as const;
}

function claimId(taskId: string, retryCount: number, purpose: string): string {
  const bytes = Buffer.from(digest([taskId, retryCount, purpose]), 'hex').subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Explicit composition only. The web never gets worker credentials or a clean
 * command. The actual pg-boss producer supplies enqueue on THIS transaction;
 * reconciliation is bounded and repairs a missing queue intent after restart. */
export function createDocumentProcessingPorts(options: ProcessingRuntime & Readonly<{
  caseId?: string;
  enqueue: (transaction: DocumentTransaction, task: DocumentProcessingTask) => Promise<boolean>;
}>) {
  const { database, storage, processor, processorId, enqueue } = options;
  if (!database || !storage || !processor || typeof enqueue !== 'function'
    || typeof processorId !== 'string' || !/^[!-~]{1,128}$/.test(processorId)) throw new TypeError('Explicit document processing composition required.');
  const active = (signal: AbortSignal) => signal.throwIfAborted();
  const scope = processingScope(storage.processingStoreId, options.caseId);
  const processing = { storage: { read: storage.read.bind(storage) }, processor: { process: processor.process.bind(processor) } };
  const transact = database.transaction.bind(database);
  const unstarted = and(scope, eq(version.policySha256, documentSafetyPolicySha256),
    sql`NOT EXISTS (SELECT 1 FROM ${attempt} WHERE ${attempt.versionId} = ${version.id})`);
  return Object.freeze({
    queueName: documentProcessingQueue(storage.processingStoreId),
    async reconcile(signal: AbortSignal): Promise<boolean> {
      active(signal);
      const sources = await transact(transaction => transaction.select({ id: version.id, caseId: version.taxFilingCaseId })
        .from(version).where(unstarted)
        .orderBy(version.createdAt, version.id).limit(25));
      let scheduled = false;
      for (const source of sources) {
        active(signal);
        const added = await transact(async transaction => {
          await lockTaxFilingCase(transaction, source.caseId, true);
          active(signal);
          const [eligible] = await transaction.select().from(version).where(and(unstarted,
            eq(version.id, source.id), eq(version.taxFilingCaseId, source.caseId)));
          if (!eligible) return false;
          savedStoreId(eligible);
          const result = await enqueue(transaction, { caseId: source.caseId, versionId: source.id, attemptId: source.id });
          active(signal);
          return result;
        });
        scheduled = scheduled || added;
      }
      active(signal);
      return scheduled;
    },
    async process(task: DocumentProcessingTask, claim: Readonly<{ jobId: string; retryCount: number }>,
      remainingMilliseconds: number, signal: AbortSignal): Promise<void> {
      active(signal);
      const started = performance.now();
      const caseId = uuid(task.caseId), versionId = uuid(task.versionId), taskId = uuid(task.attemptId);
      if (claim.jobId !== taskId || !Number.isInteger(claim.retryCount) || claim.retryCount < 0 || claim.retryCount > 2
        || !Number.isFinite(remainingMilliseconds) || remainingMilliseconds <= 0) invalidInput();
      const runId = claimId(taskId, claim.retryCount, 'execution'), leaseToken = claimId(taskId, claim.retryCount, 'claim');
      const owned = await transact(async transaction => {
        active(signal);
        const previous = await transaction.select({ saved: result, source: version }).from(result)
          .innerJoin(version, eq(version.id, result.versionId)).where(and(scope, eq(result.attemptId, runId), eq(version.id, versionId),
            eq(version.taxFilingCaseId, caseId), eq(result.leaseToken, leaseToken), eq(result.processorId, processorId)));
        if (previous.length === 1) {
          savedStoreId(previous[0].source);
          return { completed: previous[0].saved.outcome } as const;
        }
        const consumed = await consumeDocumentProcessingAttempt(transaction, { taxFilingCaseId: caseId, versionId,
          attemptId: runId, attemptNumber: claim.retryCount + 1, leaseToken, processorId }, scope);
        active(signal);
        return consumed;
      });
      active(signal);
      if ('completed' in owned) {
        if (owned.completed === 'failed') throw new Error('Document processing attempt failed.');
        return; // Reconcile a committed result after an uncertain completion acknowledgement.
      }
      const { source, run } = owned;
      const processed = await processConsumedDocument(processing, caseId, source, run, signal, remainingMilliseconds, started);
      active(signal);
      await transact(async transaction => {
        active(signal);
        await recordDocumentProcessingResult(transaction, { taxFilingCaseId: caseId, attemptId: run.id, leaseToken, ...processed });
        active(signal);
      });
      active(signal);
      if (processed.outcome === 'failed') throw new Error('Document processing attempt failed.');
    },
  });
}

/** Existing pg-boss schema46 producer API. The upload/version and this ID-only
 * intent share the caller's transaction; queue installation is an operator step. */
export async function enqueueDocumentProcessing(transaction: DocumentTransaction,
  input: DocumentProcessingTask, { wakeMailWorker = true, processingStoreId }: {
    wakeMailWorker?: boolean; processingStoreId?: string;
  } = {}): Promise<boolean> {
  const task = { caseId: uuid(input.caseId), versionId: uuid(input.versionId), attemptId: uuid(input.attemptId) };
  if (task.attemptId !== task.versionId) invalidInput();
  const [source] = await transaction.select().from(version).where(and(eq(version.id, task.versionId),
    eq(version.taxFilingCaseId, task.caseId), eq(version.policySha256, documentSafetyPolicySha256)));
  if (!source) changed('DOCUMENT_PROCESSING_CHANGED');
  const storeId = savedStoreId(source);
  const queue = documentProcessingQueue(storeId);
  if (processingStoreId !== undefined && (documentProcessingQueue(processingStoreId) !== queue
    || storeId !== undefined && storeId !== processingStoreId)) unavailable();
  const other = queue === hostedQueue ? localQueue : hostedQueue;
  const database = fromDrizzle(transaction, sql);
  const inserted = await database.executeSql(`INSERT INTO application_jobs.job
    (id,name,data,policy,retry_limit,retry_delay,retry_backoff,retry_delay_max,
     expire_seconds,heartbeat_seconds,deletion_seconds,keep_until,start_after)
    SELECT $1,$3,$2::jsonb,'singleton',2,5,true,15,
      180,60,604800,clock_timestamp()+interval '7 days',clock_timestamp()
    WHERE NOT EXISTS (SELECT 1 FROM application_jobs.job WHERE name=$4 AND id=$1)
    ON CONFLICT (name,id) DO NOTHING RETURNING id`, [task.attemptId, JSON.stringify(task), queue, other]);
  if (inserted.rows.length === 1) {
    if (wakeMailWorker && queue === localQueue) await armMailWorker(database);
    return true;
  }
  // A conflicting INSERT can wait. This fresh statement observes its committed
  // row and refuses a different payload, policy or native retry contract.
  const saved = await database.executeSql(`SELECT data,policy,state,retry_limit,retry_delay,
    retry_backoff,retry_delay_max,expire_seconds,heartbeat_seconds,deletion_seconds,
    singleton_key,singleton_on,group_id,group_tier,dead_letter
    FROM application_jobs.job WHERE name=$2 AND id=$1`, [task.attemptId, queue]);
  const row = saved.rows[0];
  const hasNativeOrActiveSlot = row && (row.singleton_key === null
    || queue === localQueue && row.state === 'active' && row.singleton_key === 'document-check-slot-2');
  if (saved.rows.length !== 1 || canonicalGuidedJson(row.data) !== canonicalGuidedJson(task)
    || row.policy !== 'singleton' || row.retry_limit !== 2 || row.retry_delay !== 5
    || row.retry_backoff !== true || row.retry_delay_max !== 15 || row.expire_seconds !== 180
    || row.heartbeat_seconds !== 60 || row.deletion_seconds !== 604800
    || !hasNativeOrActiveSlot || row.singleton_on !== null || row.group_id !== null
    || row.group_tier !== null || row.dead_letter !== null) changed('DOCUMENT_PROCESSING_CHANGED');
  return false;
}

