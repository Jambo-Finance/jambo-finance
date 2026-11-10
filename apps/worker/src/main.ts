import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { PgBoss } from 'pg-boss';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { createSesSender } from '@jambo-finance/mail/transport';
import { deliveryMaximumAttempts, deliveryQueueName } from '@jambo-finance/mail/contracts';
import { mailQueueSchema } from '@jambo-finance/mail/migrations';
import { readWorkerSettings } from './settings.js';
import { PostgresDeliveryRepository } from './postgres-repository.js';
import { createDeliveryProcessor, DeliveryAttemptError } from './process-delivery.js';
import { paceSender } from './rate-limit.js';
import type { SafeLog } from './contracts.js';

const safeLog: SafeLog = event => { process.stdout.write(`${JSON.stringify(event)}\n`); };

export async function startWorker(environment: NodeJS.ProcessEnv, log: SafeLog = safeLog) {
  const settings = readWorkerSettings(environment);
  const pool = new Pool({ connectionString: settings.databaseUrl, max: 2, connectionTimeoutMillis: 5000,
    query_timeout: 5000, statement_timeout: 5000, application_name: 'jambo-finance-mail-delivery' });
  const boss = new PgBoss({ connectionString: settings.databaseUrl, schema: mailQueueSchema, max: 2,
    connectionTimeoutMillis: 5000, options: '-c statement_timeout=5000',
    migrate: false, createSchema: false, schedule: false, supervise: true,
    useListenNotify: false, persistWarnings: false, application_name: 'jambo-finance-mail-queue' });
  const client = new SESv2Client({ region: settings.ses.region, maxAttempts: 1,
    requestHandler: { connectionTimeout: 2000, requestTimeout: 10_000 } });
  const repository = new PostgresDeliveryRepository(pool);
  const processor = createDeliveryProcessor({ repository,
    deliveryKey: settings.deliveryKey, origin: settings.origin,
    send: paceSender(createSesSender(settings.ses, client)), log });
  let stopped: Promise<void> | undefined;
  const stop = () => {
    stopped ??= (async () => {
      try { await boss.stop({ graceful: true, timeout: 15_000 }); }
      finally {
        try { await pool.end(); }
        finally { client.destroy(); settings.deliveryKey.fill(0); }
        log({ event: 'mail.worker-stopped' });
      }
    })();
    return stopped;
  };
  // Do not log error objects, SQL arguments, job internals, addresses or payloads.
  boss.on('error', () => log({ event: 'mail.queue-error' }));
  boss.on('warning', () => log({ event: 'mail.queue-warning' }));
  pool.on('error', () => log({ event: 'mail.database-error' }));
  try {
    await boss.start({ attempts: 1 });
    if (await boss.schemaVersion() !== 46) throw new Error('Reviewed queue schema version is required.');
    const queue = await boss.getQueue(deliveryQueueName);
    if (!queue || queue.policy !== 'standard') throw new Error('Reviewed mail queue is not installed.');
    // Recover derived case ciphertext even when its cleanup job aged out during
    // an extended outage. Existing selected polling/wakeup behavior is unchanged.
    while (await repository.purgeExpiredCasePayloads() === 100) { /* Next bounded batch. */ }
    await boss.work<{ deliveryId: string }>(deliveryQueueName, {
      localConcurrency: 1, batchSize: 1, pollingIntervalSeconds: settings.pollSeconds,
    }, async jobs => {
      const job = jobs[0];
      if (!job || !job.data || Object.keys(job.data).length !== 1 || typeof job.data.deliveryId !== 'string') throw new DeliveryAttemptError();
      try { return await processor(job.data.deliveryId, job.signal, job.retryCount >= deliveryMaximumAttempts - 1); }
      catch { throw new DeliveryAttemptError(); }
    });
    log({ event: 'mail.worker-started' });
    return { stop };
  } catch {
    await stop();
    throw new Error('Mail worker startup failed.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const worker = await startWorker(process.env);
    const stop = () => { void worker.stop().catch(() => { process.exitCode = 1; }); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
  } catch {
    safeLog({ event: 'mail.worker-startup-failed' }); process.exitCode = 1;
  }
}
