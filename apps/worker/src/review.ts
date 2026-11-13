import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import type { Db } from 'pg-boss';
import { requireUuid } from '@jambo-finance/mail/config';
import { deliveryReviewReason } from '@jambo-finance/mail/contracts';
import { replayDelivery } from '@jambo-finance/mail/queue';

/** Privileged, explicit operator CLI. Not imported by web or worker startup.
 * Output is correlation metadata only; never email, code, ticket text or provider errors. */
export async function reviewDeliveries(args: string[], databaseUrl: string | undefined) {
  if (!databaseUrl?.trim()) throw new Error('Explicit operator database configuration required.');
  const [operation, deliveryId, revision, reviewId, acknowledgement] = args;
  if (operation !== 'inspect' && operation !== 'replay') throw new Error('Choose inspect or reviewed replay.');
  if (operation === 'inspect' && args.length > 1) throw new Error('Inspect takes no arguments.');
  if (operation === 'replay' && (args.length !== 5 || acknowledgement !== '--acknowledge-duplicate-risk')) throw new Error('Replay requires delivery ID, expected revision, review UUID and duplicate-risk acknowledgement.');
  const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5000,
    query_timeout: 5000, statement_timeout: 5000, application_name: 'jambo-finance-mail-review' });
  try {
    if (operation === 'inspect') {
      const result = await pool.query(`SELECT d.id,d.kind,d.state,d.attempts,d.revision,d.replay_count,d.last_failure_code,
        d.last_attempt_at,d.updated_at,
        COALESCE(d.last_failure_code='transport-failed'
          OR (d.state='sending' AND d.lease_expires_at<=clock_timestamp()),false) AS provider_acceptance_uncertain,
        EXISTS(SELECT 1 FROM application_jobs.job j WHERE j.name='application-mail' AND j.state='failed'
          AND j.data->>'deliveryId'=d.id::text) AS failed_queue_job,
        EXISTS(SELECT 1 FROM application_jobs.job j WHERE j.name='application-mail' AND j.state='completed'
          AND j.data->>'deliveryId'=d.id::text AND j.output->>'reason'=$1) AS held_queue_job
        FROM mail_delivery d WHERE d.state='failed'
          OR (d.state='pending' AND d.last_failure_code='transport-failed')
          OR (d.state='sending' AND d.lease_expires_at<=clock_timestamp())
          OR EXISTS(SELECT 1 FROM application_jobs.job j WHERE j.name='application-mail' AND j.state='failed'
            AND j.data->>'deliveryId'=d.id::text)
        ORDER BY d.updated_at,d.id LIMIT 100`, [deliveryReviewReason]);
      return result.rows;
    }
    requireUuid(deliveryId); requireUuid(reviewId);
    const expectedRevision = Number(revision);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error('Expected delivery revision required.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const db: Db = { executeSql: (text, values) => client.query(text, values) };
      const jobId = await replayDelivery(db, {
        deliveryId, expectedRevision, reviewId, acknowledgeDuplicateRisk: true,
      });
      await client.query('COMMIT');
      return [{ deliveryId, jobId, state: 'pending' }];
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  } finally { await pool.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.stdout.write(`${JSON.stringify(await reviewDeliveries(process.argv.slice(2), process.env.DATABASE_URL))}\n`); }
  catch { process.stderr.write('Mail review failed. Check the command and approved operator configuration.\n'); process.exitCode = 1; }
}
