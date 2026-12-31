import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import process from 'node:process';
import { promisify } from 'node:util';
import { createECDH, createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import test, { describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { encryptProofCode, encryptCaseReply, hashCaseReply } from '@jambo-finance/mail/crypto';
import { createZeptoMailSender, readZeptoMailSettings, ZeptoMailAcknowledgmentError } from '@jambo-finance/mail/transport';
import { createDeliveryProcessor } from '../dist/process-delivery.js';
import { createCaseNoticeReader } from '../dist/case-notice-reader.js';
import { readWorkerSettings, requireCaseReferenceDatabaseUrl } from '../dist/settings.js';
import { drainMail } from '../dist/drain.js';
import { startWorker } from '../dist/main.js';
import { ZeptoMailReferenceError } from '../dist/zeptomail-reference.js';
import { caseReferenceQueueName, caseReferenceQueueOptions, createCaseReferenceJobs, validateCaseReferenceQueue, createCaseReferenceRateLimitSettlement } from '../dist/case-reference-jobs.js';
import { PostgresDeliveryRepository } from '../dist/postgres-repository.js';
import { createSendPacer } from '../dist/rate-limit.js';
import { caseReplySourceId, replacementNeededSourceId, reviewReadySourceId } from '@jambo-finance/mail/queue';
import { createStaffNoticeProcessor, PostgresStaffNoticeDeliveryRepository } from '../dist/staff-notice-delivery.js';
import { createStaffPushSender } from '../dist/staff-push.js';
import { createCaseOutboundReferenceCapture, createCaseProviderExportSource } from '../dist/case-outbound-reference.js';
import { createDocumentProcessingJobs } from '../dist/document-processing-jobs.js';
import { inspectCaseOutboundMime } from '@jambo-finance/case-mailbox/inspection';
import { readCaseLarkImapPassword } from '@jambo-finance/case-mailbox/lark';

const key = Buffer.alloc(32, 17);

const documentPolicy = Object.freeze({ queueName: 'case-document-processing', policy: 'singleton',
  expireInSeconds: 180, heartbeatSeconds: 60, touchIntervalSeconds: 20, processorBudgetMilliseconds: 120000,
  retryLimit: 2, retryDelay: 5, retryBackoff: true, retryDelayMax: 15, maxAgeMilliseconds: 300000 });

test('parked document worker recovers a job without a wake', {
  skip: process.env.JAMBO_TEST_SECTION !== 'document-missed-wake', timeout: 165_000,
}, async t => {
  const { createFixture } = await import('../../web/tests/database/fixture.mjs');
  const { PgBoss } = await import('pg-boss');
  const { renderQueueConstruction } = await import('@jambo-finance/mail/migrations');
  const { buildPgBossQueueGrantStatements } = await import('../../web/scripts/general-support-mail-permissions.mjs');
  const { pool, directory, close } = await createFixture({ schema: 'empty' });
  t.after(close);
  const role = 'document_wake_fixture_worker';
  const { queueName, touchIntervalSeconds: _touch, processorBudgetMilliseconds: _budget,
    maxAgeMilliseconds: _age, ...nativePolicy } = documentPolicy;
  await pool.query(renderQueueConstruction());
  await pool.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
  for (const statement of buildPgBossQueueGrantStatements(role)) await pool.query(statement);
  const producer = new PgBoss({ db: { executeSql: (sql, values) => pool.query(sql, values) }, schema: 'application_jobs',
    migrate: false, createSchema: false, schedule: false, supervise: false, registerInstance: false,
    useListenNotify: false, persistWarnings: false, persistQueueStats: false });
  let worker;
  const socketPath = join(directory, 'documents.sock');
  const databaseUrl = `postgresql://${role}@localhost/postgres?host=${encodeURIComponent(directory)}&port=${pool.options.port}`;
  const versionId = randomUUID();
  const task = { caseId: randomUUID(), versionId, attemptId: versionId };
  const calls = [], logs = [];
  const waitFor = async (check, timeout, description) => {
    const deadline = performance.now() + timeout;
    while (performance.now() < deadline) {
      const result = await check();
      if (result) return result;
      await delay(100);
    }
    assert.fail(description);
  };
  const awaitIdle = () => waitFor(() => {
    const status = worker.snapshot();
    return status.phase === 'idle' && status.queuedCount === 0 && status.observedAt && status;
  }, 5000, 'The dedicated worker must park with an empty queue');
  try {
    await producer.start();
    await producer.createQueue(queueName, { ...nativePolicy, partition: false, notify: false });
    worker = await startWorker({ DATABASE_URL: databaseUrl, PUBLIC_APP_ORIGIN: 'https://example.invalid',
      JAMBO_DOCUMENT_WAKE_SOCKET_PATH: socketPath, MAIL_POLL_SECONDS: '1', MAIL_WORKER_CONCURRENCY: '1' },
    event => logs.push(event.event), { documentProcessingOnly: true,
      documentProcessing: { policy: documentPolicy, ports: {
        async reconcile() { return false; },
        async process(value, claim, remaining, signal) {
          signal.throwIfAborted();
          assert.deepEqual(value, task);
          assert.deepEqual(claim, { jobId: versionId, retryCount: 0 });
          assert.ok(remaining > 0 && remaining <= documentPolicy.processorBudgetMilliseconds);
          calls.push(performance.now());
        },
      } },
    });
    await awaitIdle();
    const parkedAt = performance.now();
    const { rows: [parked] } = await pool.query('SELECT count(*)::integer AS connections FROM pg_stat_activity WHERE usename=$1', [role]);
    assert.equal(parked.connections, 0, 'The idle worker must release both database pools');
    // Native queue, no producer notification, no socket arm and no restarted worker.
    assert.equal(await producer.send(queueName, task, { id: versionId }), versionId);
    const enqueuedAt = performance.now();
    const [saved] = await producer.findJobs(queueName, { id: versionId, limit: 1 });
    assert.equal(saved?.state, 'created');
    assert.equal(worker.snapshot().phase, 'idle');
    const settled = await waitFor(async () => {
      const [job] = await producer.findJobs(queueName, { id: versionId, limit: 1 });
      assert.notEqual(job?.state, 'failed');
      return job?.state === 'completed' && job;
    }, 140_000, 'The idle recovery sweep must complete the unsignaled job');
    assert.equal(settled.retryCount, 0);
    assert.equal(calls.length, 1);
    assert.ok(calls[0] - parkedAt >= 115_000, 'An immediate claim would bypass the missed-wake path');
    assert.deepEqual(logs, ['document-processing.worker-started']);
    await awaitIdle();
    t.diagnostic(`Unsignaled job claimed after ${((calls[0] - enqueuedAt) / 1000).toFixed(3)}s. Completed once on its first attempt.`);
  } finally {
    try { await worker?.stop(); } finally { await producer.stop(); }
  }
  await assert.rejects(lstat(socketPath), { code: 'ENOENT' });
});

describe('Document processing jobs', () => {
  const policy = documentPolicy;
  const task = Object.freeze({ caseId: '10000000-0000-4000-8000-000000000001',
    versionId: '10000000-0000-4000-8000-000000000002', attemptId: '10000000-0000-4000-8000-000000000002' });
  const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
  };
  const copy = value => ({ ...value, data: { ...value.data } });
  function documentFixture(fixtureTask = task, selectedPolicy = policy) {
    const clock = new Date();
    const state = { row: { name: selectedPolicy.queueName, id: fixtureTask.attemptId, data: { ...fixtureTask }, state: 'active',
      policy: 'singleton', retryCount: 0, retryLimit: 2, retryDelay: 5, retryBackoff: true, retryDelayMax: 15,
      expireInSeconds: 180, heartbeatSeconds: 60, heartbeatOn: new Date(clock), startedOn: new Date(clock),
      createdOn: new Date(clock.getTime() - 1000), singletonKey: null, singletonOn: null,
      groupId: null, groupTier: null, blocked: false, blocking: false, pendingDependencies: 0, deadLetter: null },
      queue: { name: selectedPolicy.queueName, ...selectedPolicy, partition: false, notify: false, deadLetter: null },
      active: 0, opened: 0, released: 0, ended: 0, touches: 0, completes: 0, failures: 0,
      callbacks: [], reconciles: 0, events: [], hookErrors: [], claimExclusions: [] };
    const behavior = {};
    async function guarded(work) {
      try { return await work(); } catch (error) { state.hookErrors.push(error); throw error; }
    }
    const pool = {
      async connect() {
        state.opened++;
        let working, action, released = false, claiming = false;
        const client = {
          async query(text, values) {
            return guarded(async () => {
              assert.equal(released, false, 'A released checkout cannot issue SQL');
              state.events.push(['query', text]);
              if (text === 'BEGIN') { assert.equal(working, undefined); working = copy(state.row); state.active++; return { rows: [] }; }
              if (text === 'COMMIT') {
                assert.ok(working); state.row = working; working = undefined; state.active--;
                if (action === 'complete' && behavior.completeAckLost) throw new Error('synthetic lost completion COMMIT');
                return { rows: [] };
              }
              if (text === 'ROLLBACK') { if (working) state.active--; working = undefined; return { rows: [] }; }
              assert.ok(working, 'Every claim and native command uses its owned transaction');
              if (text.startsWith('SELECT set_config')) return { rows: [] };
              if (text.startsWith('SELECT pg_catalog.has_function_privilege')) return { rows: [{ allowed: behavior.claimInstalled === true }] };
              if (text.includes('FROM application_jobs.claim_document_processing_job(')) {
                claiming = true;
                assert.deepEqual(values, [values[0]], 'The claim receives exactly one exclusion array');
                assert.ok(Array.isArray(values[0]) && values[0].length <= 2);
                state.claimExclusions.push([...values[0]]);
                return { rows: behavior.claimed ?? [] };
              }
              if (text.includes('FROM application_jobs.job')) {
                const [name, id, retryCount] = values;
                return { rows: working.name === name && working.id === id && working.retryCount === retryCount
                  && working.state === 'active' ? [{ id }] : [] };
              }
              if (text.startsWith('SELECT clock_timestamp')) {
                if (behavior.preflight) await behavior.preflight();
                return { rows: [{ now: new Date() }] };
              }
              if (text === 'fixture:find') {
                if (claiming) await behavior.beforeClaimRead?.();
                return { rows: [copy(working)] };
              }
              if (text === 'fixture:touch' || text === 'fixture:complete' || text === 'fixture:fail') {
                const [id, retryCount] = values;
                const matches = working.id === id && working.retryCount === retryCount && working.state === 'active';
                if (!matches) return { rows: [{ affected: 0, settled: [] }] };
                action = text.slice('fixture:'.length);
                if (action === 'touch') { state.touches++; working.heartbeatOn = new Date(); behavior.onTouch?.(); }
                if (action === 'complete') { state.completes++; working.state = 'completed'; }
                if (action === 'fail') { state.failures++; working.state = 'retry'; }
                return { rows: [{ affected: 1, settled: [id] }] };
              }
              assert.fail('Unexpected document fixture query');
            });
          },
          release(destroy) {
            assert.equal(released, false); released = true; state.released++;
            if (working) { state.active--; working = undefined; }
            state.events.push(['release', destroy]);
          },
        };
        return client;
      },
      async end() { state.ended++; assert.fail('The adapter must not end a borrowed pool'); },
    };
    const boss = {
      async getQueue(name) { state.events.push(['queue', name]); return { ...state.queue }; },
      async findJobs(name, options) {
        assert.equal(name, selectedPolicy.queueName); assert.ok(options.db); assert.equal(options.limit, 1);
        return (await options.db.executeSql('fixture:find', [options.id])).rows;
      },
      async touch(name, attempt, options) {
        assert.equal(name, selectedPolicy.queueName); assert.ok(options.db);
        return (await options.db.executeSql('fixture:touch', [attempt.id, attempt.retryCount])).rows[0];
      },
      async complete(name, attempt, data, options) {
        assert.equal(name, selectedPolicy.queueName); assert.equal(data, undefined); assert.ok(options.db);
        return (await options.db.executeSql('fixture:complete', [attempt.id, attempt.retryCount])).rows[0];
      },
      async fail(name, attempt, data, options) {
        assert.equal(name, selectedPolicy.queueName); assert.deepEqual(data, { reason: 'document-processing-failed' }); assert.ok(options.db);
        return (await options.db.executeSql('fixture:fail', [attempt.id, attempt.retryCount])).rows[0];
      },
    };
    const ports = {
      async reconcile(signal) { state.reconciles++; assert.ok(signal instanceof AbortSignal);
        return behavior.reconcile ? behavior.reconcile(signal) : false; },
      async process(value, claim, remaining, signal) {
        state.callbacks.push({ value, claim, remaining, signal });
        state.events.push(['callback']);
        if (behavior.process) return behavior.process(value, claim, remaining, signal);
      },
    };
    return { state, behavior, boss, pool, ports, job: () => copy(state.row),
      create: (changes = {}) => createDocumentProcessingJobs({ boss, queuePool: pool, ports, policy: selectedPolicy, ...changes }),
      clean() { assert.equal(state.active, 0); assert.equal(state.opened, state.released); assert.equal(state.ended, 0); } };
  }

  test('document readiness rejects a clock-only sample, a failed drain and expired scanner definitions', async t => {
    const { PgBoss } = await import('pg-boss');
    const { Pool } = await import('pg');
    const { readMailWorkerSnapshot, sendMailWorkerArm } = await import('@jambo-finance/mail/wake');
    const { state, ports } = documentFixture();
    const release = deferred();
    const expiresAt = Date.parse('2026-12-16T12:00:00Z');
    let now = expiresAt - 1, available = false, samples = 0, fail = false, fetching = false;
    function requireCurrentSignatures() { if (now >= expiresAt) throw new Error('expired'); }
    t.mock.method(PgBoss.prototype, 'start', async () => { if (fail) throw new Error('failed drain'); });
    t.mock.method(PgBoss.prototype, 'stop', async () => {});
    t.mock.method(PgBoss.prototype, 'getQueue', async () => available ? state.queue : null);
    t.mock.method(PgBoss.prototype, 'supervise', async () => {});
    t.mock.method(PgBoss.prototype, 'fetch', async () => { fetching = true; await release.promise; return []; });
    t.mock.method(Pool.prototype, 'query', async () => {
      samples++;
      return { rows: [{ observedAt: new Date(), queueCount: 1, queuedCount: 0, oldestQueuedAt: null, nextDueAt: null }] };
    });
    const directory = await mkdtemp('/tmp/jambo-document-ready-');
    const socket = join(directory, 'status.sock');
    let worker;
    const phase = async expected => {
      const deadline = performance.now() + 2000;
      while (worker.snapshot().phase !== expected && performance.now() < deadline) await delay(5);
      const status = await readMailWorkerSnapshot(socket);
      assert.equal(status.phase, expected);
      return status;
    };
    try {
      worker = await startWorker({ DATABASE_URL: 'postgresql://synthetic.invalid/documents',
        PUBLIC_APP_ORIGIN: 'https://example.invalid', JAMBO_DOCUMENT_WAKE_SOCKET_PATH: socket, MAIL_POLL_SECONDS: '5' },
      () => {}, { documentProcessingOnly: true, documentProcessing: { policy, ports, requireCurrentSignatures } });
      assert.equal((await phase('degraded')).observedAt, null);
      assert.ok(samples > 0);
      available = true;
      await sendMailWorkerArm(socket);
      const deadline = performance.now() + 2000;
      while (!fetching && performance.now() < deadline) await delay(5);
      assert.ok(fetching);
      assert.equal((await phase('draining')).observedAt, null);
      release.resolve();
      assert.ok((await phase('idle')).observedAt);
      fail = true;
      await sendMailWorkerArm(socket);
      const failed = await phase('degraded');
      assert.equal(failed.observedAt, null);
      assert.equal(failed.queuedCount, null);
      fail = false;
      await sendMailWorkerArm(socket);
      assert.ok((await phase('idle')).observedAt);
      const beforeExpiry = samples;
      now = expiresAt;
      const expired = await readMailWorkerSnapshot(socket);
      assert.equal(expired.phase, 'degraded');
      assert.equal(expired.observedAt, null);
      assert.equal(expired.queuedCount, null);
      assert.equal(samples, beforeExpiry);
      assert.equal(state.callbacks.length, 0);
    } finally {
      release.resolve();
      await worker?.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('document rollback requires an empty queue in a single read-only transaction', async t => {
    const { Client } = await import('pg');
    const { requireEmptyDocumentQueue } = await import('../dist/main.js');
    const check = () => requireEmptyDocumentQueue('postgresql://jambo_document_queue@synthetic.invalid/documents?sslmode=verify-full');
    const calls = [];
    let rows;
    t.mock.method(Client.prototype, 'connect', async function () { calls.push(this.user); });
    t.mock.method(Client.prototype, 'end', async () => { calls.push('end'); });
    t.mock.method(Client.prototype, 'query', async (sql, values) => {
      if (!sql.startsWith('SELECT')) { calls.push(sql); return; }
      calls.push('read');
      assert.deepEqual(values, ['case-document-processing']);
      assert.match(sql, /current_user = 'jambo_document_queue' AND session_user = current_user/);
      assert.match(sql, /NOT pg_catalog\.pg_is_in_recovery\(\)/);
      assert.match(sql, /NOT pg_catalog\.row_security_active\('application_jobs\.job'::regclass\)/);
      assert.match(sql, /FROM application_jobs\.queue WHERE name = \$1$/);
      assert.match(sql, /NOT EXISTS \(SELECT 1 FROM application_jobs\.job WHERE name = \$1\s+AND state IN \('created', 'retry', 'active'\)\)/);
      if (!rows) throw new Error('unavailable');
      return { rows };
    });
    for (const result of [[{ empty: true }], [], [{ empty: false }], [{ empty: 'true' }], undefined]) {
      rows = result;
      if (rows?.[0]?.empty === true) await check();
      else await assert.rejects(check(), /unavailable/);
      assert.deepEqual(calls.splice(0), ['jambo_document_queue', 'BEGIN READ ONLY', "SET LOCAL statement_timeout = '5s'", 'read', 'ROLLBACK', 'end']);
    }
  });

  test('document-only settings read no Mail, push, capture, Lark or delivery-key configuration', () => {
    const expected = { DATABASE_URL: 'postgresql://synthetic.invalid/documents', PUBLIC_APP_ORIGIN: 'https://example.invalid',
      MAIL_POLL_SECONDS: '5', MAIL_WAKE_SOCKET_PATH: '/tmp/isolated-documents.sock' };
    const reads = [];
    const readDocuments = values => readWorkerSettings(new Proxy(values, { get(target, name) {
      assert.ok(['DATABASE_URL', 'PUBLIC_APP_ORIGIN', 'MAIL_POLL_SECONDS', 'MAIL_WORKER_CONCURRENCY', 'MAIL_WAKE_SOCKET_PATH',
        'CASE_NOTICE_READER_SOCKET_PATH', 'JAMBO_DOCUMENT_WAKE_SOCKET_PATH', 'JAMBO_LOCAL_DOCUMENT_CHECK_CONCURRENCY'].includes(name),
        `Unexpected setting read in document-only mode: ${String(name)}`);
      reads.push(name); return target[name];
    } }), { documentProcessingOnly: true });
    const settings = readDocuments(expected);
    assert.deepEqual(settings, { databaseUrl: expected.DATABASE_URL, pollSeconds: 5, concurrency: 1,
      socketPath: expected.MAIL_WAKE_SOCKET_PATH, origin: expected.PUBLIC_APP_ORIGIN, documentProcessingOnly: true });
    assert.equal(reads.includes('MAIL_WORKER_CONCURRENCY'), true);
    const documentSocket = '/tmp/document-wake.sock';
    const dedicated = { ...expected, MAIL_WAKE_SOCKET_PATH: undefined, JAMBO_DOCUMENT_WAKE_SOCKET_PATH: documentSocket };
    assert.deepEqual(readDocuments(dedicated), { ...settings, socketPath: documentSocket, recoverMissedDocumentWake: true });
    assert.throws(() => readDocuments({ ...expected, JAMBO_DOCUMENT_WAKE_SOCKET_PATH: documentSocket }),
      /requires its own wake socket/);
    assert.throws(() => readDocuments({ ...dedicated, CASE_NOTICE_READER_SOCKET_PATH: '/tmp/case-notices.sock' }),
      /cannot use a Case notice reader/);
    assert.deepEqual(readWorkerSettings({ ...expected, NODE_ENV: 'development', JAMBO_LOCAL_DOCUMENT_CHECK_CONCURRENCY: '2' },
      { documentProcessingOnly: true }), { ...settings, parallelDocumentChecks: true });
    assert.deepEqual(readWorkerSettings({ ...expected, NODE_ENV: 'production', JAMBO_LOCAL_DOCUMENT_CHECK_CONCURRENCY: '1' },
      { documentProcessingOnly: true }), settings);
    assert.throws(() => readWorkerSettings(expected), /ZEPTOMAIL|MAIL_DELIVERY_KEY/,
      'Ordinary startup must keep requiring its real delivery credentials');
    for (const changes of [{ MAIL_POLL_SECONDS: '0' }, { MAIL_WORKER_CONCURRENCY: '0' }, { MAIL_WAKE_SOCKET_PATH: 'relative' },
      { PUBLIC_APP_ORIGIN: 'invalid' }, { DATABASE_URL: '' }, { JAMBO_LOCAL_DOCUMENT_CHECK_CONCURRENCY: '2' },
      { NODE_ENV: 'production', JAMBO_LOCAL_DOCUMENT_CHECK_CONCURRENCY: '2' },
      { NODE_ENV: 'development', JAMBO_LOCAL_DOCUMENT_CHECK_CONCURRENCY: '3' }]) {
      assert.throws(() => readWorkerSettings({ ...expected, ...changes }, { documentProcessingOnly: true }));
    }
  });

  test('document-only mode requires an explicit service and matching settings before any I/O', async () => {
    const environment = new Proxy({}, { get() { assert.fail('Missing composition must fail before configuration is read'); } });
    await assert.rejects(startWorker(environment, () => assert.fail('No startup log before admission'),
      { documentProcessingOnly: true }), /requires its composed service/);
    for (const value of ['true', 1, null]) {
      await assert.rejects(startWorker(environment, () => assert.fail('No startup log before admission'),
        { documentProcessingOnly: value }), /Invalid document worker mode/);
      assert.throws(() => readWorkerSettings(environment, { documentProcessingOnly: value }), /Invalid document worker mode/);
    }
    const f = documentFixture();
    await assert.rejects(drainMail({ settings: { documentProcessingOnly: true,
      get databaseUrl() { assert.fail('Missing document ports must precede pool construction'); } },
    documentProcessingOnly: true, signal: new AbortController().signal }), /requires its settings and composed service/);
    await assert.rejects(drainMail({ settings: { concurrency: 1,
      get databaseUrl() { assert.fail('Mode mismatch must precede pool construction'); } },
    documentProcessingOnly: true, documentProcessing: { ports: f.ports, policy }, signal: new AbortController().signal }),
    /requires its settings and composed service/);
    assert.equal(f.state.opened, 0); assert.equal(f.state.callbacks.length, 0); f.clean();
  });

  test('construction is inert and readiness rejects a different concurrency or recovery policy', async () => {
    const f = documentFixture(), adapter = f.create(); assert.deepEqual(f.state.events, []);
    assert.equal(adapter.queueName, policy.queueName); await adapter.validate();
    for (const delta of [{ policy: 'standard' }, { heartbeatSeconds: null }, { retryLimit: 3 }, { notify: true }, { deadLetter: 'other' }]) {
      const original = f.state.queue; f.state.queue = { ...original, ...delta };
      try { await assert.rejects(adapter.validate(), /unavailable/); } finally { f.state.queue = original; }
    }
    assert.throws(() => f.create({ policy: { ...policy, processorBudgetMilliseconds: 180000 } }), /unavailable/);
    await assert.rejects(drainMail({ settings: { concurrency: 1,
      get databaseUrl() { assert.fail('Lane admission must precede pool configuration'); } },
    documentProcessing: { ports: f.ports, policy }, signal: new AbortController().signal }), /requires two existing worker lanes/);
    assert.equal(f.state.reconciles, 0);
    assert.equal(f.state.opened, 0); assert.equal(f.state.callbacks.length, 0); f.clean();
  });

  test('a job admits only its exact three IDs and configured ungrouped singleton attempt', async () => {
    const f = documentFixture(), adapter = f.create();
    for (const delta of [{ data: { ...task, raw: 'forbidden' } }, { data: { ...task, caseId: 'invalid' } },
      { data: { ...task, attemptId: task.caseId }, id: task.caseId }, { id: task.caseId },
      { singletonKey: 'another-lane' }, { groupId: 'group' }, { retryCount: 3 }]) {
      await assert.rejects(adapter.process({ ...f.job(), ...delta }, performance.now(), new AbortController().signal), /unavailable/);
    }
    assert.equal(f.state.opened, 0); assert.equal(f.state.callbacks.length, 0); f.clean();
  });

  test('hosted document queue isolates claim, observation and settlement from the local queue', async t => {
    const hostedPolicy = { ...policy, queueName: 'case-document-processing-hosted' };
    const local = documentFixture(), hosted = documentFixture(task, hostedPolicy);
    const signal = new AbortController().signal;
    const adapters = [local.create(), hosted.create()];
    await assert.rejects(adapters[0].process(hosted.job(), performance.now(), signal), /unavailable/);
    await assert.rejects(adapters[1].process(local.job(), performance.now(), signal), /unavailable/);
    assert.equal(local.state.opened + hosted.state.opened, 0);
    assert.throws(() => hosted.create({ concurrency: 2 }), /unavailable/);
    assert.throws(() => hosted.create({ policy: { ...hostedPolicy, queueName: 'arbitrary-queue' } }), /unavailable/);

    const { PgBoss } = await import('pg-boss');
    const { Pool } = await import('pg');
    const operations = [];
    let selected, installed = true, closed = 0;
    t.mock.method(PgBoss.prototype, 'start', async () => {});
    t.mock.method(PgBoss.prototype, 'stop', async () => {});
    t.mock.method(PgBoss.prototype, 'getQueue', async name => {
      operations.push(['readiness', name]);
      return installed ? { ...selected, name: selected.queueName, partition: false, notify: false, deadLetter: null } : null;
    });
    t.mock.method(PgBoss.prototype, 'supervise', async name => { operations.push(['supervise', name]); });
    t.mock.method(PgBoss.prototype, 'fetch', async name => { operations.push(['claim', name]); return []; });
    t.mock.method(Pool.prototype, 'connect', () => assert.fail('The isolated selection check does not open a database'));
    t.mock.method(Pool.prototype, 'end', async () => { closed++; });
    t.mock.method(Pool.prototype, 'query', async (_sql, values) => {
      if (values) operations.push(['observe', ...values[0]]);
      return { rows: [{ observedAt: new Date(), queueCount: 1, queuedCount: 0, oldestQueuedAt: null, nextDueAt: null }] };
    });
    const settings = { databaseUrl: 'postgresql://fixture.invalid/documents', pollSeconds: 1, concurrency: 1,
      documentProcessingOnly: true, recoverMissedDocumentWake: true, origin: 'https://example.invalid' };
    const drains = [];
    const drain = ports => drainMail({ settings, documentProcessingOnly: true, documentProcessing: { ports, policy: selected },
      log() {}, signal, generation: () => 0, observe: value => drains.push(value),
      startupCleanup: () => assert.fail('Document selection must not start Mail cleanup') });

    for (const [index, fixture] of [local, hosted].entries()) {
      selected = [policy, hostedPolicy][index];
      const before = drains.length;
      let renewals = 0;
      const renewExpired = async signal => {
        signal.throwIfAborted();
        assert.ok(drains.slice(before).some(Boolean), 'Report readiness after an empty fetch before renewing');
        assert.ok(operations.some(([action]) => action === 'claim'));
        renewals++;
        return true;
      };
      if (!index) assert.throws(() => local.create({ ports: { ...fixture.ports, renewExpired } }), /unavailable/);
      await drain(index ? { ...fixture.ports, renewExpired } : fixture.ports);
      assert.equal(renewals, index);
      assert.ok(operations.some(([action]) => action === 'claim'));
      assert.ok(operations.some(([action]) => action === 'supervise'));
      assert.ok(operations.some(([action]) => action === 'observe'));
      assert.ok(operations.every(([, name]) => name === selected.queueName));
      operations.length = 0;
      const other = index === 0 ? hostedPolicy.queueName : policy.queueName;
      const originalQueue = fixture.state.queue;
      fixture.state.queue = { ...originalQueue, name: other };
      await assert.rejects(adapters[index].validate(signal), /unavailable/);
      fixture.state.queue = originalQueue;
      await adapters[index].validate(signal);
      await adapters[index].process(fixture.job(), performance.now(), signal);
      assert.equal(fixture.state.callbacks.length, 1);
      assert.equal(fixture.state.completes, 1);
      assert.equal(fixture.state.failures, 0);
      fixture.clean();
    }
    assert.equal(closed, 4);
    installed = false;
    selected = hostedPolicy;
    const before = drains.length, beforeReconcile = hosted.state.reconciles;
    await drain(hosted.ports);
    assert.equal(drains.filter(Boolean).length, drains.slice(0, before).filter(Boolean).length);
    assert.equal(hosted.state.reconciles, beforeReconcile);
    assert.ok(operations.every(([action, name]) => action === 'readiness' && name === hostedPolicy.queueName));
    assert.equal(closed, 6);
    for (const unsafeSettings of [{ ...settings, parallelDocumentChecks: true }, { ...settings, recoverMissedDocumentWake: undefined }]) {
      if (unsafeSettings.recoverMissedDocumentWake === undefined) delete unsafeSettings.recoverMissedDocumentWake;
      await assert.rejects(drainMail({ settings: unsafeSettings, documentProcessingOnly: true,
        documentProcessing: { ports: hosted.ports, policy: hostedPolicy }, signal }), /dedicated singleton worker/);
    }
    await assert.rejects(drainMail({ settings: { concurrency: 2 }, documentProcessing: { ports: hosted.ports, policy: hostedPolicy },
      signal }), /dedicated singleton worker/);
    assert.equal(closed, 6);
  });

  test('hosted document queue recovery checks the selected name without changing the local default', async t => {
    const { Client } = await import('pg');
    const { requireEmptyDocumentQueue } = await import('../dist/main.js');
    const connection = 'postgresql://jambo_document_queue@fixture.invalid/documents?sslmode=verify-full';
    const hosted = 'case-document-processing-hosted';
    const checked = [];
    let connects = 0, ends = 0;
    t.mock.method(Client.prototype, 'connect', async () => { connects++; });
    t.mock.method(Client.prototype, 'end', async () => { ends++; });
    t.mock.method(Client.prototype, 'query', async (sql, values) => {
      if (!sql.startsWith('SELECT')) return;
      assert.match(sql, /WHERE name = \$1/);
      checked.push(values[0]);
      return { rows: [{ empty: values[0] === policy.queueName }] };
    });
    await requireEmptyDocumentQueue(connection);
    await assert.rejects(requireEmptyDocumentQueue(connection, hosted), /unavailable/);
    await assert.rejects(requireEmptyDocumentQueue(connection, 'arbitrary-queue'), /unavailable/);
    assert.deepEqual(checked, [policy.queueName, hosted]);
    assert.equal(connects, 2);
    assert.equal(ends, 2);
  });

  test('parallel mode admits only the reviewed alternate slot and the database claim’s exact native retry', async () => {
    const f = documentFixture(), ordinary = f.create(), adapter = f.create({ concurrency: 2 });
    const signal = new AbortController().signal;
    await assert.rejects(ordinary.claim(signal), /unavailable/);
    await assert.rejects(adapter.validate(), /unavailable/);
    f.behavior.claimInstalled = true;
    await adapter.validate();
    assert.equal(await adapter.claim(signal), undefined);
    f.state.row.singletonKey = 'document-check-slot-2';
    f.behavior.claimed = [{ id: task.attemptId, retryCount: 1 }];
    await assert.rejects(adapter.claim(signal), /unavailable/);
    f.state.row.retryCount = 1;
    assert.deepEqual(await adapter.claim(signal), f.job());
    await assert.rejects(ordinary.process(f.job(), performance.now(), signal), /unavailable/);
    await adapter.process(f.job(), performance.now(), signal);
    assert.equal(f.state.completes, 1);
    assert.deepEqual(f.state.callbacks[0].claim, { jobId: task.attemptId, retryCount: 1 });
    assert.deepEqual(f.state.hookErrors, []); f.clean();
  });

  test('two independent files run together, while a version cannot own two local slots', async () => {
    const otherTask = { ...task, versionId: '10000000-0000-4000-8000-000000000004',
      attemptId: '10000000-0000-4000-8000-000000000004' };
    const first = documentFixture(), second = documentFixture(otherTask);
    second.state.row.singletonKey = 'document-check-slot-2';
    const firstEntered = deferred(), secondEntered = deferred(), firstRelease = deferred(), secondRelease = deferred();
    first.behavior.process = async () => { firstEntered.resolve(); await firstRelease.promise; };
    second.behavior.process = async () => { secondEntered.resolve(); await secondRelease.promise; };
    const connections = [first.pool, second.pool, first.pool, second.pool];
    const adapter = first.create({ concurrency: 2, queuePool: { connect: () => connections.shift().connect() },
      ports: { reconcile: first.ports.reconcile, process: (...args) =>
        (args[0].versionId === task.versionId ? first.ports : second.ports).process(...args) } });
    const signal = new AbortController().signal;
    const running = [adapter.process(first.job(), performance.now(), signal)];
    try {
      await firstEntered.promise;
      const sameVersion = { ...first.job(), singletonKey: 'document-check-slot-2', retryCount: 1 };
      await assert.rejects(adapter.process(sameVersion, performance.now(), signal), /unavailable/);
      running.push(adapter.process(second.job(), performance.now(), signal));
      await secondEntered.promise;
      assert.equal(first.state.completes + second.state.completes, 0, 'Both checks entered before either finished');
      await assert.rejects(adapter.reconcile(signal), /unavailable/);
      const thirdTask = { ...task, versionId: '10000000-0000-4000-8000-000000000006',
        attemptId: '10000000-0000-4000-8000-000000000006' };
      await assert.rejects(adapter.process(documentFixture(thirdTask).job(), performance.now(), signal), /unavailable/);
      firstRelease.resolve(); await running[0];
      assert.equal(second.state.completes, 0);
      secondRelease.resolve(); await running[1];
      assert.equal(first.state.completes, 1); assert.equal(second.state.completes, 1);
      assert.deepEqual(connections, []);
    } finally { firstRelease.resolve(); secondRelease.resolve(); await Promise.allSettled(running); }
    first.clean(); second.clean();
  });

  test('parallel claim rolls back if its exact callback starts during native readback', async () => {
    const f = documentFixture(), adapter = f.create({ concurrency: 2 }), signal = new AbortController().signal;
    const reading = deferred(), finishRead = deferred(), entered = deferred(), finishCallback = deferred();
    f.behavior.claimed = [{ id: task.attemptId, retryCount: 0 }];
    f.behavior.beforeClaimRead = async () => { reading.resolve(); await finishRead.promise; };
    f.behavior.process = async () => { entered.resolve(); await finishCallback.promise; };
    const pendingClaim = assert.rejects(adapter.claim(signal), /unavailable/);
    let callback;
    try {
      await reading.promise;
      assert.deepEqual(f.state.claimExclusions, [[]]);
      callback = adapter.process(f.job(), performance.now(), signal);
      await entered.promise;
      finishRead.resolve(); await pendingClaim;
      assert.equal(f.state.events.filter(([kind]) => kind === 'query').at(-1)[1], 'ROLLBACK');
      assert.equal(f.state.callbacks.length, 1);
      assert.equal(f.state.completes, 0);
      finishCallback.resolve(); await callback;
      assert.equal(f.state.completes, 1);
    } finally {
      finishRead.resolve(); finishCallback.resolve(); await Promise.allSettled([pendingClaim, callback]);
    }
    f.clean();
  });

  test('a stale retry or changed stored task cannot start processing or settle a newer claim', async () => {
    const f = documentFixture(), adapter = f.create(), fetched = f.job();
    f.state.row.retryCount = 1;
    await adapter.process(fetched, performance.now(), new AbortController().signal);
    assert.equal(f.state.callbacks.length, 0); assert.equal(f.state.touches, 0);
    f.state.row.retryCount = 0; f.state.row.data = { ...task, versionId: task.caseId };
    await assert.rejects(adapter.process(fetched, performance.now(), new AbortController().signal), /unavailable/);
    assert.equal(f.state.callbacks.length, 0); assert.equal(f.state.completes + f.state.failures, 0); f.clean();
  });

  test('successful exact work runs without a transaction and settles through its native attempt', async () => {
    const f = documentFixture(), fetched = f.job(); let callbackError;
    f.behavior.process = async (value, claim, remaining, signal) => {
      try {
        assert.equal(f.state.active, 0); assert.deepEqual(value, task);
        assert.deepEqual(claim, { jobId: task.attemptId, retryCount: 0 });
        assert.ok(Object.isFrozen(value)); assert.ok(Object.isFrozen(claim));
        assert.ok(remaining > 0 && remaining <= 120000); assert.equal(signal.aborted, false);
        fetched.id = task.caseId; fetched.retryCount = 99; fetched.data.caseId = task.versionId;
        assert.deepEqual(value, task); assert.deepEqual(claim, { jobId: task.attemptId, retryCount: 0 });
      } catch (error) { callbackError = error; throw error; }
    };
    await f.create().process(fetched, performance.now(), new AbortController().signal);
    assert.ifError(callbackError); assert.equal(f.state.callbacks.length, 1);
    assert.equal(f.state.touches, 1); assert.equal(f.state.completes, 1); assert.equal(f.state.failures, 0);
    assert.equal(f.state.row.id, task.attemptId); assert.equal(f.state.row.retryCount, 0);
    assert.equal(f.state.row.state, 'completed'); assert.deepEqual(f.state.hookErrors, []); f.clean();
  });

  test('a settled processor failure fails the same native attempt once without exposing its error', async () => {
    const f = documentFixture(); f.behavior.process = async () => { throw new Error('Synthetic engine private diagnostic'); };
    await f.create().process(f.job(), performance.now(), new AbortController().signal);
    assert.equal(f.state.callbacks.length, 1); assert.equal(f.state.failures, 1); assert.equal(f.state.completes, 0);
    assert.equal(f.state.row.state, 'retry'); assert.ok(!JSON.stringify(f.state.events).includes('private diagnostic')); f.clean();
  });

  test('a lost completion acknowledgement never converts accepted processing into another failure', async () => {
    const f = documentFixture(); f.behavior.completeAckLost = true;
    await assert.rejects(f.create().process(f.job(), performance.now(), new AbortController().signal), /unavailable/);
    assert.equal(f.state.row.state, 'completed'); assert.equal(f.state.completes, 1); assert.equal(f.state.failures, 0);
    assert.equal(f.state.callbacks.length, 1); f.clean();
  });

  test('the callback budget includes fetch age and preflight time, and an exhausted fetch cannot run', async () => {
    const f = documentFixture(); f.behavior.preflight = () => delay(25);
    await f.create().process(f.job(), performance.now() - 50000, new AbortController().signal);
    assert.equal(f.state.callbacks.length, 1);
    assert.ok(f.state.callbacks[0].remaining < 69990, 'Preflight latency must reduce the already-aged budget');
    assert.ok(f.state.callbacks[0].remaining > 0); f.clean();
    const exhausted = documentFixture();
    await assert.rejects(exhausted.create().process(exhausted.job(), performance.now() - 120001, new AbortController().signal), /unavailable/);
    assert.equal(exhausted.state.opened, 0); assert.equal(exhausted.state.callbacks.length, 0); exhausted.clean();
  });

  test('caller cancellation leaves the claim for expiry and retains the cross-factory gate until an ignored callback settles', async () => {
    const f = documentFixture(), entered = deferred(), release = deferred(), controller = new AbortController();
    f.behavior.process = async () => { entered.resolve(); await release.promise; };
    const adapter = f.create({ concurrency: 2 });
    const pending = adapter.process(f.job(), performance.now(), controller.signal);
    const refused = assert.rejects(pending, /unavailable/);
    try {
      await entered.promise; controller.abort(); await refused;
      assert.equal(f.state.row.state, 'active'); assert.equal(f.state.failures + f.state.completes, 0); f.clean();
      const restarted = f.create();
      await assert.rejects(restarted.validate(), /unavailable/);
      await assert.rejects(restarted.process(f.job(), performance.now(), new AbortController().signal), /unavailable/);
      assert.equal(await adapter.claim(new AbortController().signal), undefined);
      assert.deepEqual(f.state.claimExclusions, [[task.attemptId]], 'A callback retains its native job ID even after cancellation');
      assert.equal(f.state.callbacks.length, 1);
    } finally { controller.abort(); release.resolve(); await Promise.allSettled([pending]); await delay(0); }
    assert.equal(await adapter.claim(new AbortController().signal), undefined);
    assert.deepEqual(f.state.claimExclusions, [[task.attemptId], []]);
    await f.create().validate(); f.clean();
  });

  test('heartbeat work uses fenced transactions and leaves no scheduled touch after settlement', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = documentFixture(), entered = deferred(), release = deferred(), touched = deferred();
    f.behavior.process = async () => { entered.resolve(); await release.promise; };
    f.behavior.onTouch = () => { if (f.state.touches === 2) touched.resolve(); };
    const pending = f.create().process(f.job(), performance.now(), new AbortController().signal);
    try {
      await entered.promise; t.mock.timers.tick(20000); await touched.promise;
      release.resolve(); await pending;
      const touches = f.state.touches; t.mock.timers.tick(200000); await Promise.resolve();
      assert.equal(f.state.touches, touches); assert.equal(f.state.completes, 1);
      assert.deepEqual(f.state.hookErrors, []); f.clean();
    } finally { release.resolve(); await Promise.allSettled([pending]); t.mock.timers.reset(); }
  });

  test('reconciliation delegates without database work and bounds an ignored callback without reopening the gate', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = documentFixture(), entered = deferred(), release = deferred();
    f.behavior.reconcile = async () => { entered.resolve(); return release.promise; };
    const pending = f.create().reconcile(new AbortController().signal), refused = assert.rejects(pending, /unavailable/);
    try {
      await entered.promise; t.mock.timers.tick(120000); await refused;
      await assert.rejects(f.create().validate(), /unavailable/);
      await assert.rejects(f.create().reconcile(new AbortController().signal), /unavailable/);
      assert.equal(f.state.reconciles, 1); assert.equal(f.state.opened, 0);
    } finally { release.resolve(false); await Promise.allSettled([pending]); t.mock.timers.reset(); await delay(0); }
    delete f.behavior.reconcile;
    assert.equal(await f.create().reconcile(new AbortController().signal), false); f.clean();
  });

  test('the automatic two-file worker fills open slots and the database bounds independent claimants',
    { skip: !process.env.JAMBO_CASE_REFERENCE_TEST_SOCKET, timeout: 45_000 }, async () => {
      const socket = process.env.JAMBO_CASE_REFERENCE_TEST_SOCKET;
      assert.match(socket, /^\/private\/tmp\/jambo-case-reference-fixture-[a-z0-9]+$/);
      const { default: { Client, Pool } } = await import('pg');
      const { PgBoss } = await import('pg-boss');
      const { renderQueueConstruction } = await import('@jambo-finance/mail/migrations');
      const { buildPgBossQueueGrantStatements, buildDocumentProcessingClaimGrantStatements } = await import(
        '../../web/scripts/general-support-mail-permissions.mjs');
      const suffix = randomBytes(5).toString('hex'), database = `document_parallel_${suffix}`, role = `document_worker_${suffix}`;
      const root = { host: socket, port: 55435, database: 'postgres', user: 'case_reference_fixture_owner' };
      const bootstrap = new Client(root);
      const records = Array.from({ length: 4 }, () => {
        const versionId = randomUUID();
        return { task: { caseId: randomUUID(), versionId, attemptId: versionId }, release: deferred() };
      });
      const [first, second, third, fourth] = records;
      const seen = [], logs = [], peers = [];
      let admin, native, peer, worker, createdDatabase = false, createdRole = false;
      const workerSocket = join(socket, `documents-parallel-${suffix}.sock`);
      const { queueName, touchIntervalSeconds: _touch, processorBudgetMilliseconds: _budget,
        maxAgeMilliseconds: _age, ...nativePolicy } = policy;
      const wait = async (description, check, timeout = 8000) => {
        const deadline = performance.now() + timeout;
        while (performance.now() < deadline) {
          const value = await check();
          if (value) return value;
          await delay(20);
        }
        assert.fail(description);
      };
      try {
        await bootstrap.connect();
        const guard = (await bootstrap.query("SELECT current_user AS owner,current_setting('listen_addresses') AS listen")).rows[0];
        assert.deepEqual(guard, { owner: root.user, listen: '' });
        await bootstrap.query(`CREATE DATABASE ${database}`); createdDatabase = true;
        await bootstrap.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
        createdRole = true;
        admin = new Client({ ...root, database }); await admin.connect();
        await admin.query(renderQueueConstruction());
        const boss = new PgBoss({ db: { executeSql: (sql, values) => admin.query(sql, values) }, schema: 'application_jobs',
          migrate: false, createSchema: false, schedule: false, supervise: false, registerInstance: false,
          useListenNotify: false, persistWarnings: false, persistQueueStats: false });
        await boss.start(); native = boss;
        await boss.createQueue(queueName, { ...nativePolicy, partition: false, notify: false });
        const enqueue = async ({ task: value }) => {
          assert.equal(await boss.send(queueName, value, { id: value.attemptId }), value.attemptId);
          const [job] = await boss.findJobs(queueName, { id: value.attemptId, limit: 1 });
          assert.equal(job.singletonKey, null, 'Previously queued jobs use the original null key');
        };
        // Prove the queued records are usable without rewriting them during setup.
        await enqueue(first); await enqueue(second); await enqueue(third);
        const secondId = second.task.attemptId, thirdId = third.task.attemptId;
        const fourthId = fourth.task.attemptId;
        const sql = await readFile(new URL('../../web/migrations/drafts/case-document-processing-two-files.sql', import.meta.url), 'utf8');
        await admin.query(sql);
        for (const statement of [...buildPgBossQueueGrantStatements(role), ...buildDocumentProcessingClaimGrantStatements(role)]) await admin.query(statement);
        const databaseUrl = `postgresql://${role}@localhost/${database}?host=${encodeURIComponent(socket)}&port=${root.port}`;
        peer = new Pool({ connectionString: databaseUrl, max: 2, application_name: `document-parallel-peer-${suffix}` });
        // Hold two separate connections, without borrowing the worker's pool.
        peers.push(await peer.connect()); peers.push(await peer.connect());
        const eventuallyActive = versionId => seen.find(row => row.versionId === versionId);
        const observe = id => boss.findJobs(queueName, { id, limit: 1 }).then(([job]) => job);
        const assertClaim = async (versionId, singletonKey) => {
          const job = await observe(versionId);
          assert.equal(job.state, 'active'); assert.equal(job.singletonKey, singletonKey);
        };
        try {
          worker = await startWorker({ NODE_ENV: 'development', JAMBO_LOCAL_DOCUMENT_CHECK_CONCURRENCY: '2',
            DATABASE_URL: databaseUrl, PUBLIC_APP_ORIGIN: base.origin, MAIL_POLL_SECONDS: '1', MAIL_WAKE_SOCKET_PATH: workerSocket },
          event => logs.push(event), { documentProcessingOnly: true, documentProcessing: { policy, ports: {
            async reconcile() { return false; },
            async process(value, claim, remaining, signal) {
              assert.equal(value.attemptId, claim.jobId); assert.equal(value.versionId, claim.jobId);
              assert.ok(remaining > 0 && remaining <= 120000); signal.throwIfAborted();
              const record = records.find(candidate => candidate.task.attemptId === value.attemptId);
              assert.ok(record); seen.push({ versionId: claim.jobId, retryCount: claim.retryCount });
              await record.release.promise;
              if (claim.jobId === secondId && claim.retryCount === 0) throw new Error('Synthetic test retry');
            },
          } } });
          assert.equal(worker.snapshot().concurrency, 2);
          await wait('The first two original jobs must process together', () => seen.length === 2);
          await assertClaim(first.task.attemptId, null);
          await assertClaim(secondId, 'document-check-slot-2');
          assert.equal((await observe(thirdId)).state, 'created');
          const refused = await Promise.all(peers.map(connection => connection.query('SELECT * FROM application_jobs.claim_document_processing_job()')));
          assert.deepEqual(refused.map(result => result.rows), [[], []], 'Independent connections cannot claim a third active file');
          first.release.resolve();
          await wait('A free slot is reused while the other file is still checking', () => eventuallyActive(thirdId));
          await assertClaim(thirdId, null);
          assert.equal((await observe(secondId)).state, 'active');
          await enqueue(fourth);
          second.release.resolve();
          const retried = await wait('Native fail must make the second slot available', async () => {
            const job = await observe(secondId); return job.state === 'retry' && job;
          });
          assert.equal(retried.singletonKey, null);
          assert.equal(retried.retryCount, 0);
          await wait('The second slot is independently reusable after failure', () => eventuallyActive(fourthId));
          await assertClaim(fourthId, 'document-check-slot-2');
          fourth.release.resolve();
          await wait('Native completion resets the alternate slot', async () => {
            const job = await observe(fourthId); return job.state === 'completed' && job.singletonKey === null;
          });
          third.release.resolve();
          await wait('The same second file retries with one new native generation', async () => {
            const job = await observe(secondId); return job.state === 'completed' && job.retryCount === 1 && job.singletonKey === null;
          }, 12_000);
          await wait('The automatic worker returns to idle', () => worker.snapshot().phase === 'idle');
          assert.deepEqual(seen.filter(row => row.versionId === secondId).map(row => row.retryCount), [0, 1]);
          assert.equal(seen.length, 5);
          assert.equal(logs.some(row => row.event.endsWith('.unavailable') || row.event === 'mail.outcome'), false);
        } finally { for (const connection of peers.splice(0)) connection.release(); }
      } finally {
        for (const connection of peers) connection.release();
        for (const record of records) record.release.resolve();
        const cleanup = await Promise.allSettled([worker?.stop(), peer?.end(), native?.stop({ graceful: false })]);
        try {
          await admin?.end();
          if (createdDatabase) await bootstrap.query(`DROP DATABASE ${database} WITH (FORCE)`);
          if (createdRole) await bootstrap.query(`DROP ROLE ${role}`);
        } finally { await bootstrap.end(); }
        assert.ok(cleanup.every(result => result.status === 'fulfilled'), 'The owned worker and queue connections close');
      }
      await assert.rejects(lstat(workerSocket), { code: 'ENOENT' });
    });
});

const now = new Date('2030-01-01T00:00:00Z');
const base = {
  id: '11111111-1111-4111-8111-111111111111', kind: 'staff-reply',
  sourceId: '22222222-2222-4222-8222-222222222222', ticketId: '33333333-3333-4333-8333-333333333333',
  requesterUserId: 'synthetic-user', requesterGuestId: null,
  recipientEmail: 'synthetic@example.invalid', locale: 'en', origin: 'https://example.invalid',
  challengeGeneration: null, encryptedPayload: null, expiresAt: null,
  state: 'sending', attempts: 1, revision: 2,
  attemptToken: '44444444-4444-4444-8444-444444444444', leaseExpiresAt: new Date('2030-01-01T00:01:00Z'), replayCount: 0,
};

function captureZeptoMail(fixture, respond = () => Response.json({ data: [{ code: 'EM_104' }], request_id: 'req-worker-fixture' })) {
  const requests = [];
  const settings = readZeptoMailSettings({ ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
    ZEPTOMAIL_FROM_ADDRESS: 'worker@example.invalid', ZEPTOMAIL_SEND_TOKEN: 'synthetic-key',
    ZEPTOMAIL_REPLY_TO_ADDRESS: 'replies@example.invalid' });
  fixture.setSend(createZeptoMailSender(settings, async (_, init) => {
    requests.push(JSON.parse(init.body));
    return respond();
  }));
  return requests;
}

function fixture(changes = {}, processorOptions = {}) {
  let record = { ...base, ...changes };
  const calls = { sent: [], eligibility: 0, accepted: [], skipped: [], failed: [], logs: [] };
  let eligibility = async () => null;
  let send = async () => 'synthetic-provider-id';
  let acceptance = async () => true;
  let saveFailure = async () => true;
  const repository = {
    async claim(id) { assert.equal(id, base.id); return record; },
    async eligibility(value) { assert.equal(value, record); calls.eligibility++; return eligibility(); },
    async accepted(value, id) { calls.accepted.push({ value, id }); const saved = await acceptance(); if (saved) record = null; return saved; },
    async skipped(value, reason) { calls.skipped.push(reason); record = null; return true; },
    async failed(value, code, terminal) {
      calls.failed.push({ code, terminal });
      const saved = await saveFailure();
      if (saved && terminal && code === 'transport-failed') record = 'review-required';
      return saved;
    },
  };
  const process = createDeliveryProcessor({ repository, origin: base.origin, deliveryKey: key, now: () => now,
    async send(message, signal) { calls.sent.push(message); assert.ok(signal); return send(message, signal); },
    log(event) { calls.logs.push(event); }, ...processorOptions });
  return { process, calls, repository,
    setEligibility(value) { eligibility = value; }, setSend(value) { send = value; },
    setAcceptance(value) { acceptance = value; }, setFailure(value) { saveFailure = value; } };
}

test('authorized notice saves ZeptoMail acceptance, then boss acknowledgement retry does not resend', async () => {
  const f = fixture();
  const requests = captureZeptoMail(f);
  assert.equal((await f.process(base.id)).state, 'accepted');
  assert.equal((await f.process(base.id)).state, 'already-terminal');
  assert.equal(f.calls.sent.length, 1);
  assert.equal(f.calls.eligibility, 2);
  assert.equal(f.calls.accepted[0].id, 'zeptomail:req-worker-fixture');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].client_reference, base.id);
  assert.deepEqual(requests[0].reply_to, [{ address: 'support@jambofinance.com' }]);
  const logs = JSON.stringify(f.calls.logs);
  assert.ok(!logs.includes(base.recipientEmail));
  assert.ok(!logs.includes('req-worker-fixture'));
  assert.ok(!logs.includes(base.ticketId));
});

test('all General Support notices use the support mailbox with the configured From', async () => {
  for (const kind of ['received', 'staff-reply', 'resolved']) {
    const f = fixture({ kind });
    const requests = captureZeptoMail(f);
    assert.equal((await f.process(base.id)).state, 'accepted');
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].from, { address: 'worker@example.invalid' });
    assert.deepEqual(requests[0].reply_to, [{ address: 'support@jambofinance.com' }]);
    assert.deepEqual(requests[0].to, [{ email_address: { address: base.recipientEmail } }]);
    assert.equal(requests[0].client_reference, base.id);
  }
});

test('the internal queue notice uses the exact staff ticket link and fixed mailbox', async t => {
  const taxFilingCaseId = '55555555-5555-4555-8555-555555555555';
  for (const locale of ['en', 'sw']) {
    const readCatalog = async family => JSON.parse(await readFile(new URL(
      `../../../packages/mail/src/message-catalogs/${family}/${locale}.json`, import.meta.url), 'utf8'));
    const general = await readCatalog('general-support');
    const caseSupport = await readCatalog('case-support');
    assert.notEqual(general.queueNotice.subject, caseSupport.subject);
    const cases = [
      { record: { kind: 'support-queue' }, route: `general-support/${base.ticketId}`, subject: general.queueNotice.subject },
      { record: { kind: 'support-queue', supportQueueReply: true }, route: `general-support/${base.ticketId}`, subject: general.queueReplyNotice.subject },
      { record: { kind: 'case-support-queue', ticketId: null, taxFilingCaseId },
        route: `conversations/${taxFilingCaseId}`, subject: caseSupport.subject },
    ];
    for (const { record, route, subject } of cases) {
      const f = fixture({ ...record, locale, requesterUserId: null, recipientEmail: 'support@jambofinance.com',
        subject: 'Synthetic private ticket subject', body: 'Synthetic private ticket body' });
      const requests = captureZeptoMail(f);
      assert.equal((await f.process(base.id)).state, 'accepted');
      assert.equal((await f.process(base.id)).state, 'already-terminal');
      assert.equal(requests.length, 1);
      const [request] = requests;
      const url = `${base.origin}/${locale}/staff/work/${route}`;
      assert.deepEqual(request.from, { address: 'support@jambofinance.com' });
      assert.deepEqual(request.to, [{ email_address: { address: 'support@jambofinance.com' } }]);
      assert.equal(request.client_reference, base.id);
      assert.equal(request.subject, subject);
      assert.equal(Object.hasOwn(request, 'reply_to'), false);
      assert.ok(request.htmlbody.includes(url));
      assert.ok(request.textbody.includes(url));
      assert.ok(!JSON.stringify(request).includes('Synthetic private ticket'));
    }
  }
  await t.test('requester-reply source and current unassigned ticket are both required before the fake send', async () => {
    const record = { ...base, kind: 'support-queue', requesterUserId: null,
      recipientEmail: 'support@jambofinance.com', supportQueueReply: true };
    let current = true, ticketStatus = 'open', queries = 0;
    const repository = new PostgresDeliveryRepository({ async query(statement, values) {
      queries++;
      if (values.length === 2) {
        assert.match(statement, /action='ticket.created'/);
        assert.doesNotMatch(statement, /assignee_user_id|general_support_message/);
        return { rowCount: 1 };
      }
      assert.deepEqual(values, [record.sourceId, record.ticketId, record.recipientEmail]);
      assert.match(statement, /e\.id=\$1 AND e\.ticket_id=\$2 AND e\.action='message.created'/);
      assert.match(statement, /m\.id=e\.message_id AND m\.ticket_id=e\.ticket_id/);
      assert.match(statement, /m\.author_role IN \('requester','guest'\).*t\.status IN \('open','resolved'\) AND t\.assignee_user_id IS NULL/);
      assert.match(statement, /lower\(t\.requester_email\)<>\$3/);
      assert.match(statement, /later\.action IN \('ticket.assigned','ticket.resolved'\) AND later\.revision>e\.revision/);
      return { rowCount: current && ['open', 'resolved'].includes(ticketStatus) ? 1 : 0 };
    } });
    assert.equal(await repository.eligibility({ ...record, supportQueueReply: false }), null);
    for (const status of ['open', 'resolved']) {
      ticketStatus = status;
      const ready = fixture(record);
      ready.setEligibility(() => repository.eligibility(record));
      const requests = captureZeptoMail(ready);
      assert.equal((await ready.process(record.id)).state, 'accepted');
      assert.equal((await ready.process(record.id)).state, 'already-terminal');
      assert.equal(requests.length, 1);
      assert.equal(ready.calls.eligibility, 2);
      assert.equal(ticketStatus, status, 'Sending a reply notice cannot change ticket status.');
    }
    const beforeStale = queries;
    const f = fixture(record);
    f.setEligibility(async () => {
      const result = await repository.eligibility(record);
      current = false; // A newer assignment or resolution supersedes the saved source before the final read.
      return result;
    });
    const requests = captureZeptoMail(f);
    assert.equal((await f.process(record.id)).reason, 'source-unavailable');
    assert.equal(queries, beforeStale + 2);
    assert.equal(requests.length, 0);
    assert.equal(await repository.eligibility({ ...record, recipientEmail: 'unrelated@example.invalid' }), 'recipient-unavailable');
    assert.equal(queries, beforeStale + 2);
  });
});

describe('Staff notices', () => {
  const staff = { id: base.id, noticeId: base.sourceId, noticeScope: 'general-support', subscriptionId: null, channel: 'email',
    recipientEmail: base.recipientEmail, locale: 'sw', attempts: 1, attemptToken: base.attemptToken };
  const emailTarget = { channel: 'email', noticeScope: 'general-support', ticketId: base.ticketId, kind: 'assigned', email: base.recipientEmail };
  const subscription = { id: base.sourceId, sessionId: 'synthetic-session', endpoint: 'https://fcm.googleapis.com/fcm/send/synthetic',
    p256dh: 'fixture-public-key', auth: 'fixture-auth-secret' };

  function staffFixture({ channel = 'email', noticeScope = 'general-support', read = async () => emailTarget, push, invalidPushConfiguration = false,
    send = async () => 'accepted-provider-fixture' } = {}) {
    const attempt = channel === 'email' ? { ...staff, noticeScope }
      : { ...staff, noticeScope, noticeId: null, subscriptionId: subscription.id, channel, recipientEmail: null };
    const seen = { finish: [], send: [], push: [], discarded: [] };
    let claimed = false;
    const process = createStaffNoticeProcessor({ origin: base.origin, emailPace: work => work(() => {}), pushPace: work => work(() => {}),
      invalidPushConfiguration,
      log(event) { assert.ok(!JSON.stringify(event).includes(staff.recipientEmail)); },
      repository: {
        async claim() { if (claimed) return null; claimed = true; return attempt; }, target: read,
        async finish(_attempt, state, reason) { seen.finish.push([state, reason]); },
        async discardSubscription(value) { seen.discarded.push(value.id); },
      },
      async send(message, signal) { seen.send.push(message); return send(message, signal); },
      push: push && (async (device, data) => { assert.deepEqual(device, subscription); seen.push.push(data); return push(device, data); }),
    });
    return { seen, run: (final = false) => process(staff.id, new AbortController().signal, final) };
  }

  test('email needs a current second eligibility read and ambiguity sends only once', async () => {
    let reads = 0;
    const revoked = staffFixture({ read: async () => ++reads === 1 ? emailTarget : null });
    await revoked.run();
    assert.equal(reads, 2);
    assert.deepEqual(revoked.seen.finish, [['skipped', 'recipient-unavailable']]);
    assert.deepEqual(revoked.seen.send, []);

    const uncertain = staffFixture({ send: async () => { throw new Error('Provider outcome unknown.'); } });
    await uncertain.run();
    await uncertain.run();
    assert.deepEqual(uncertain.seen.finish, [['failed', 'provider-acceptance-uncertain']]);
    assert.equal(uncertain.seen.send.length, 1);
    const [message] = uncertain.seen.send;
    assert.equal(message.omitReplyTo, true);
    assert.equal(message.clientReference, staff.id);
    assert.ok(message.text.includes(`${base.origin}/sw/staff/work/general-support/${base.ticketId}`));
  });

  test('resolved requester-reply email keeps both eligibility reads and the exact current recipient', async () => {
    const row = { ticketId: base.ticketId, kind: 'requester-reply', email: base.recipientEmail, verified: true };
    let current = true;
    const repository = new PostgresStaffNoticeDeliveryRepository({ async query(statement, values) {
      assert.deepEqual(values, [staff.noticeId, staff.subscriptionId, staff.id]);
      assert.match(statement, /t\.status='open' OR \(n\.kind='requester-reply' AND t\.status='resolved'\)/);
      assert.match(statement, /n\.kind='assigned' AND source\.action='ticket.assigned'/);
      assert.match(statement, /n\.kind='requester-reply' AND source\.action='message.created' AND message\.author_role IN \('requester','guest'\)/);
      assert.match(statement, /message\.id=source\.message_id AND message\.ticket_id=t\.id/);
      assert.match(statement, /later\.action IN \('ticket.assigned','ticket.resolved'\) AND later\.revision>source\.revision/);
      assert.match(statement, /m\.state='active' AND m\.revision=n\.membership_revision AND m\.role=n\.recipient_role/);
      assert.match(statement, /lower\(t\.requester_email\)<>lower\(u\.email\)/);
      return { rows: current ? [row] : [] };
    } });
    const ready = staffFixture({ read: () => repository.target(staff) });
    await ready.run();
    await ready.run();
    assert.deepEqual(ready.seen.finish, [['accepted', undefined]]);
    assert.equal(ready.seen.send.length, 1);
    assert.equal(ready.seen.send[0].to, base.recipientEmail);

    for (const change of ['newer-resolution', 'newer-assignment', 'changed-email', 'unverified-email']) {
      current = true; row.email = base.recipientEmail; row.verified = true;
      let reads = 0;
      const stale = staffFixture({ read: async () => {
        const target = await repository.target(staff);
        if (++reads === 1) {
          if (change === 'changed-email') row.email = 'changed@example.invalid';
          else if (change === 'unverified-email') row.verified = false;
          else current = false;
        }
        return target;
      } });
      await stale.run();
      assert.equal(reads, 2);
      assert.deepEqual(stale.seen.finish, [['skipped', 'recipient-unavailable']]);
      assert.equal(stale.seen.send.length, 0);
    }
  });

  test('Case assignment and reply alerts recheck authority after rendering and keep source scope exact', async () => {
    const target = { channel: 'email', noticeScope: 'tax-filing-case', taxFilingCaseId: base.ticketId,
      kind: 'assigned', email: base.recipientEmail };
    for (const kind of ['assigned', 'client-reply']) {
      const f = staffFixture({ noticeScope: 'tax-filing-case', read: async () => ({ ...target, kind }) });
      await f.run();
      assert.deepEqual(f.seen.finish, [['accepted', undefined]]);
      assert.equal(f.seen.send.length, 1);
      assert.equal(f.seen.send[0].omitReplyTo, true);
      assert.ok(f.seen.send[0].text.includes(`${base.origin}/sw/staff/work/conversations/${base.ticketId}`));
      assert.doesNotMatch(f.seen.send[0].text, /general-support\//);
    }
    for (const next of [null, { ...target, taxFilingCaseId: base.sourceId }, emailTarget, { ...target, kind: 'client-reply' }]) {
      let reads = 0;
      const f = staffFixture({ noticeScope: 'tax-filing-case', read: async () => ++reads === 1 ? target : next });
      await f.run();
      assert.equal(reads, 2);
      assert.deepEqual(f.seen.finish, [['skipped', 'recipient-unavailable']]);
      assert.equal(f.seen.send.length, 0);
    }
    const unavailable = staffFixture({ noticeScope: 'tax-filing-case', read: async () => { throw new Error('Synthetic database failure'); } });
    await assert.rejects(unavailable.run(), /another attempt/);
    assert.deepEqual(unavailable.seen.finish, [['pending', undefined]]);
    assert.equal(unavailable.seen.send.length, 0);
  });

  test('Case targets require a verified unchanged email and reject unsupported Push without a domain query', async () => {
    const row = { taxFilingCaseId: base.ticketId, kind: 'assigned', email: base.recipientEmail, verified: true };
    const attempt = { ...staff, noticeScope: 'tax-filing-case' };
    const pool = { async query() { return { rows: [row] }; } };
    const repository = new PostgresStaffNoticeDeliveryRepository(pool);
    assert.deepEqual(await repository.target(attempt), { channel: 'email', noticeScope: 'tax-filing-case',
      taxFilingCaseId: base.ticketId, kind: 'assigned', email: base.recipientEmail });
    row.verified = false;
    assert.equal(await repository.target(attempt), null);
    row.verified = true;
    row.email = 'changed@example.invalid';
    assert.equal(await repository.target(attempt), null);
    pool.query = () => assert.fail('Case Push must not read General Support or subscriptions.');
    assert.equal(await repository.target({ ...attempt, channel: 'push', subscriptionId: subscription.id }), null);
    assert.equal(await repository.target({ ...attempt, noticeScope: 'unrecognized' }), null);
  });

  test('a test push carries only generic metadata and removes its exact expired destination', async () => {
    const f = staffFixture({ channel: 'push', read: async () => ({ channel: 'push', subscription }), push: async () => 'endpoint-expired' });
    await f.run();
    assert.deepEqual(f.seen.push, [{ id: staff.id, locale: 'sw', test: true }]);
    assert.deepEqual(f.seen.discarded, [subscription.id]);
    assert.deepEqual(f.seen.finish, [['skipped', 'endpoint-expired']]);
  });

  test('only known temporary push failures retry within the attempt bound', async () => {
    const push = async () => 'retry';
    const read = async () => ({ channel: 'push', subscription });
    const active = staffFixture({ channel: 'push', read, push });
    await assert.rejects(active.run(), /another attempt/);
    assert.deepEqual(active.seen.finish, [['pending', undefined]]);
    const final = staffFixture({ channel: 'push', read, push });
    await final.run(true);
    assert.deepEqual(final.seen.finish, [['failed', 'provider-temporary']]);
  });

  test('malformed enabled Web Push is recorded as unavailable without blocking email or attempting Push', async () => {
    const malformed = staffFixture({ channel: 'push', invalidPushConfiguration: true, read: () => assert.fail('Push is paused') });
    await malformed.run();
    assert.deepEqual(malformed.seen.finish, [['failed', 'push-configuration-unavailable']]);
    const disabled = staffFixture({ channel: 'push', read: () => assert.fail('Push is disabled') });
    await disabled.run();
    assert.deepEqual(disabled.seen.finish, [['skipped', 'push-disabled']]);
    const email = staffFixture({ invalidPushConfiguration: true });
    await email.run();
    assert.deepEqual(email.seen.finish, [['accepted', undefined]]);
    assert.equal(email.seen.send.length, 1);
  });

  test('Web Push transport encrypts with VAPID and prohibits unrecognized destinations and redirects', async () => {
    const vapid = createECDH('prime256v1'), browser = createECDH('prime256v1');
    const publicKey = vapid.generateKeys('base64url'), privateKey = vapid.getPrivateKey('base64url');
    const p256dh = browser.generateKeys('base64url'), auth = randomBytes(16).toString('base64url');
    const signal = new AbortController().signal, requests = [];
    const send = createStaffPushSender({ publicKey, privateKey, subject: 'mailto:synthetic@example.invalid' }, async (url, init) => {
      requests.push({ url, init });
      return new Response(null, { status: 410 });
    });
    const payload = { id: staff.id, locale: 'en' };
    assert.equal(await send({ ...subscription, endpoint: 'https://private.example.invalid/synthetic', p256dh, auth }, payload, signal), 'rejected');
    assert.equal(await send({ ...subscription, p256dh, auth }, payload, signal), 'endpoint-expired');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].init.redirect, 'error');
    assert.equal(requests[0].init.signal, signal);
    assert.equal(new Headers(requests[0].init.headers).get('content-encoding'), 'aes128gcm');
    assert.equal(Buffer.from(requests[0].init.body).includes(Buffer.from(payload.id)), false);
  });
});

test('current recipient is rechecked after rendering and loss prevents external send', async () => {
  const f = fixture();
  let calls = 0;
  f.setEligibility(async () => ++calls === 1 ? null : 'recipient-unavailable');
  assert.deepEqual(await f.process(base.id), { deliveryId: base.id, state: 'skipped', reason: 'recipient-unavailable' });
  assert.equal(f.calls.sent.length, 0);
});

test('a malformed saved recipient cannot reach ZeptoMail even with an eligible notice', async () => {
  for (const recipientEmail of ['one@example.invalid,two@example.invalid', 'one@example.invalid;two@example.invalid',
    'one@example.invalid\nBcc:two@example.invalid', 'one@@example.invalid', '@example.invalid', 'one@',
    'one@example', '<one@example.invalid>', '', null]) {
    const f = fixture({ recipientEmail });
    const requests = captureZeptoMail(f);
    assert.deepEqual(await f.process(base.id), { deliveryId: base.id, state: 'skipped', reason: 'recipient-unavailable' });
    assert.equal(f.calls.eligibility, 0);
    assert.deepEqual(f.calls.sent, []);
    assert.deepEqual(f.calls.accepted, []);
    assert.deepEqual(requests, []);
  }
  const address = 'fictional+launch@example.invalid';
  const valid = fixture({ recipientEmail: address });
  const requests = captureZeptoMail(valid);
  assert.equal((await valid.process(base.id)).state, 'accepted');
  assert.deepEqual(requests.map(request => request.to), [[{ email_address: { address } }]]);
});

test('an ordinary notice whose attempt expires during pacing cannot reach ZeptoMail', async () => {
  let time = now;
  const f = fixture({}, { now: () => time, async pace(submit) {
    time = base.leaseExpiresAt;
    return submit();
  } });
  const requests = captureZeptoMail(f);
  await assert.rejects(() => f.process(base.id), /requires retry or review/);
  assert.equal(f.calls.eligibility, 2);
  assert.deepEqual(f.calls.failed, [{ code: 'interrupted', terminal: false }]);
  assert.deepEqual(f.calls.accepted, []);
  assert.deepEqual(f.calls.sent, []);
  assert.deepEqual(requests, []);
});

test('origin mismatch and revoked guest challenge never submit mail', async () => {
  const wrong = fixture({ origin: 'https://other.invalid' });
  assert.equal((await wrong.process(base.id)).reason, 'origin-mismatch');
  assert.equal(wrong.calls.sent.length, 0);
  for (const reason of ['expired', 'superseded', 'consumed', 'revoked']) {
    const f = fixture(); f.setEligibility(async () => reason);
    assert.equal((await f.process(base.id)).reason, reason);
    assert.equal(f.calls.sent.length, 0);
  }
});

test('proof code decrypts only after current eligibility and is absent from metadata logs', async () => {
  const proof = { ...base, kind: 'proof-code', requesterUserId: null,
    requesterGuestId: '55555555-5555-4555-8555-555555555555', challengeGeneration: 1,
    expiresAt: new Date('2030-01-01T00:10:00Z') };
  proof.encryptedPayload = encryptProofCode('987654', proof, key);
  const f = fixture(proof);
  const requests = captureZeptoMail(f);
  assert.equal((await f.process(base.id)).state, 'accepted');
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].from, { address: 'worker@example.invalid' });
  assert.equal(Object.hasOwn(requests[0], 'reply_to'), false);
  assert.ok(requests[0].htmlbody.includes('987654'));
  assert.ok(!JSON.stringify(f.calls.logs).includes('987654'));
  const expired = fixture({ ...proof, expiresAt: new Date('2029-12-31T23:59:59Z') });
  assert.equal((await expired.process(base.id)).reason, 'expired');
  assert.equal(expired.calls.sent.length, 0);
});

test('tampered encrypted code is terminally failed without sending or leaking error details', async () => {
  const f = fixture({ kind: 'proof-code', requesterUserId: null,
    requesterGuestId: '55555555-5555-4555-8555-555555555555', challengeGeneration: 1,
    expiresAt: new Date('2030-01-01T00:10:00Z'), encryptedPayload: 'invalid' });
  await assert.rejects(f.process(base.id), /requires retry or review/);
  assert.deepEqual(f.calls.failed, [{ code: 'payload-invalid', terminal: true }]);
  assert.equal(f.calls.sent.length, 0);
});

test('consumed proof with an already-purged payload is skipped before decryption', async () => {
  const f = fixture({ kind: 'proof-code', requesterUserId: null,
    requesterGuestId: '55555555-5555-4555-8555-555555555555', challengeGeneration: 1,
    expiresAt: new Date('2030-01-01T00:10:00Z'), encryptedPayload: null });
  f.setEligibility(async () => 'consumed');
  assert.equal((await f.process(base.id)).reason, 'consumed');
  assert.equal(f.calls.sent.length, 0);
  assert.equal(f.calls.failed.length, 0);
});

test('timeout, unconfirmed receipt and missing receipt each hold after one provider call', async () => {
  for (const [send, reason] of [
    [async () => { throw new Error(`private provider detail ${base.recipientEmail}`); }, 'unconfirmed-acknowledgment'],
    [async () => { throw new ZeptoMailAcknowledgmentError('private detail', base.recipientEmail, 200); }, 'unconfirmed-acknowledgment'],
    [async () => 'malformed\nreceipt', 'invalid-acknowledgment'],
    [async () => undefined, 'invalid-acknowledgment'],
  ]) {
    const f = fixture();
    f.setSend(send);
    for (let job = 0; job < 2; job++) {
      assert.deepEqual(await f.process(base.id), { deliveryId: base.id, state: 'failed', reason: 'transport-failed' });
    }
    assert.equal(f.calls.sent.length, 1);
    assert.deepEqual(f.calls.failed, [{ code: 'transport-failed', terminal: true }]);
    assert.equal(f.calls.accepted.length, 0);
    assert.ok(!JSON.stringify(f.calls.logs).includes(base.recipientEmail));
    assert.deepEqual(f.calls.logs.filter(event => event.event === 'mail.attempt-failed'), [
      { event: 'mail.attempt-failed', deliveryId: base.id, reason },
    ]);
    assert.equal(f.calls.logs.filter(event => event.event === 'mail.outcome' && event.reason === 'provider-acceptance-uncertain').length, 2);
  }
});

test('ZeptoMail acknowledgment failures log only the delivery ID, fixed reason and observed HTTP status', async () => {
  const privateMarker = 'synthetic-private-marker';
  for (const [respond, reason, httpStatus] of [
    [() => { throw new Error(privateMarker); }, 'http-request', undefined],
    [() => new Response(privateMarker, { status: 429 }), 'http-status', 429],
    [() => new Response(privateMarker), 'unreadable-acknowledgment', 200],
    [() => Response.json({ data: [{ code: 'EM_104' }], request_id: `${privateMarker}\n` }), 'invalid-acknowledgment', 200],
  ]) {
    const f = fixture();
    const requests = captureZeptoMail(f, respond);
    assert.equal((await f.process(base.id)).state, 'failed');
    assert.equal((await f.process(base.id)).state, 'failed');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].client_reference, base.id);
    assert.equal(f.calls.accepted.length, 0);
    assert.deepEqual(f.calls.failed, [{ code: 'transport-failed', terminal: true }]);
    assert.deepEqual(f.calls.logs, [
      { event: 'mail.attempt-failed', deliveryId: base.id, reason, ...(httpStatus === undefined ? {} : { httpStatus }) },
      { event: 'mail.outcome', deliveryId: base.id, state: 'failed', reason: 'provider-acceptance-uncertain' },
      { event: 'mail.outcome', deliveryId: base.id, state: 'failed', reason: 'provider-acceptance-uncertain' },
    ]);
  }
});

test('a lost receipt write holds the delivery without sending again', async () => {
  for (const [save, reason] of [
    [async () => { throw new Error(`synthetic database interruption for ${base.recipientEmail}`); }, 'receipt-write-error'],
    [async () => false, 'receipt-write-no-match'],
  ]) {
    const f = fixture();
    const requests = captureZeptoMail(f);
    f.setAcceptance(save);
    assert.equal((await f.process(base.id)).state, 'failed');
    assert.equal((await f.process(base.id)).state, 'failed');
    assert.equal(requests.length, 1);
    assert.equal(f.calls.accepted.length, 1);
    assert.equal(f.calls.accepted[0].id, 'zeptomail:req-worker-fixture');
    assert.deepEqual(f.calls.failed, [{ code: 'transport-failed', terminal: true }]);
    assert.deepEqual(f.calls.logs.filter(event => event.event === 'mail.attempt-failed'), [
      { event: 'mail.attempt-failed', deliveryId: base.id, reason },
    ]);
    assert.ok(!f.calls.logs.some(event => event.state === 'accepted'));
    assert.doesNotMatch(JSON.stringify(f.calls.logs), /synthetic database|req-worker-fixture|@example\.invalid/);
  }
});

test('eligibility outage releases its token, with final queue attempt recorded for review', async () => {
  for (const finalQueueAttempt of [false, true]) {
    const f = fixture(); f.setEligibility(async () => { throw new Error('synthetic database outage'); });
    await assert.rejects(f.process(base.id, undefined, finalQueueAttempt), /requires retry or review/);
    assert.deepEqual(f.calls.failed, [{ code: 'eligibility-unavailable', terminal: finalQueueAttempt }]);
    assert.equal(f.calls.sent.length, 0);
  }
});

test('replaced attempt token cannot confirm success and aborted jobs do not send', async () => {
  const stale = fixture();
  stale.setAcceptance(async () => false);
  stale.setFailure(async () => false);
  await assert.rejects(stale.process(base.id), /requires retry or review/);
  assert.deepEqual(stale.calls.logs, [{ event: 'mail.attempt-failed', deliveryId: base.id, reason: 'receipt-write-no-match' }]);
  assert.ok(!stale.calls.logs.some(event => event.state === 'accepted'));
  const cancelled = fixture();
  const controller = new globalThis.AbortController(); controller.abort();
  await assert.rejects(cancelled.process(base.id, controller.signal));
  assert.equal(cancelled.calls.sent.length, 0);
});

test('claim recovery holds expired sends and older pending transport failures before another token can be issued', async () => {
  for (const row of [
    { ...base, databaseNow: new Date('2030-01-01T00:02:00Z'), lastFailureCode: null },
    { ...base, state: 'pending', attemptToken: null, leaseExpiresAt: null, databaseNow: now, lastFailureCode: 'transport-failed' },
  ]) {
    const sql = [];
    const client = {
      async query(statement) { sql.push(statement); return { rows: [row], rowCount: 1 }; },
      release() {},
    };
    const repository = new PostgresDeliveryRepository({ async connect() { return client; } });
    assert.equal(await repository.claim(base.id), 'review-required');
    assert.match(sql[1], /FOR UPDATE/);
    assert.match(sql[2], /state='failed'.*last_failure_code='transport-failed'/);
    assert.match(sql[2], /attempt_token=NULL,lease_expires_at=NULL/);
    assert.doesNotMatch(sql[2], /encrypted_payload|attempts=attempts\+1/);
    assert.equal(sql.at(-1), 'COMMIT');
  }
});

function workerSettingsEnvironment() {
  return { DATABASE_URL: 'postgresql://synthetic.invalid/test', PUBLIC_APP_ORIGIN: base.origin,
    MAIL_DELIVERY_KEY: key.toString('base64'), MAIL_POLL_SECONDS: '5',
    ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
    ZEPTOMAIL_FROM_ADDRESS: 'synthetic@example.invalid', ZEPTOMAIL_SEND_TOKEN: 'synthetic-key',
    MAIL_WAKE_SOCKET_PATH: '/tmp/isolated-worker.sock', MAIL_WORKER_CONCURRENCY: '2', MAIL_SEND_STARTS_PER_SECOND: '4' };
}

test('worker validates its private socket, polling policy, pacing and isolated delivery key', () => {
  const env = workerSettingsEnvironment();
  const settings = readWorkerSettings(env);
  assert.equal(settings.pollSeconds, 5);
  assert.equal(settings.concurrency, 2);
  assert.equal(settings.sendStartsPerSecond, 4);
  assert.equal(settings.socketPath, '/tmp/isolated-worker.sock');
  assert.equal(settings.zeptoMail.apiUrl, env.ZEPTOMAIL_API_URL);
  assert.throws(() => readWorkerSettings({ ...env, ZEPTOMAIL_SEND_TOKEN: undefined }), /ZEPTOMAIL_SEND_TOKEN/);
  assert.throws(() => readWorkerSettings({ ...env, MAIL_POLL_SECONDS: undefined }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_POLL_SECONDS: '0' }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_DELIVERY_KEY: undefined }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_WAKE_SOCKET_PATH: 'relative.sock' }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_WORKER_CONCURRENCY: '1.5' }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_WORKER_CONCURRENCY: '33' }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_SEND_STARTS_PER_SECOND: '0' }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_SEND_STARTS_PER_SECOND: '101' }));
  const vapid = createECDH('prime256v1');
  const publicKey = vapid.generateKeys('base64url'), privateKey = vapid.getPrivateKey('base64url');
  const requested = { ...env, STAFF_NOTICE_DELIVERY_ENABLED: 'true', STAFF_WEB_PUSH_ENABLED: 'true',
    STAFF_WEB_PUSH_PUBLIC_KEY: publicKey, STAFF_WEB_PUSH_PRIVATE_KEY: privateKey,
    STAFF_WEB_PUSH_SUBJECT: 'mailto:synthetic@example.invalid' };
  assert.deepEqual(readWorkerSettings(requested).push, { publicKey, privateKey, subject: requested.STAFF_WEB_PUSH_SUBJECT });
  const bad = readWorkerSettings({ ...requested, STAFF_WEB_PUSH_PRIVATE_KEY: Buffer.alloc(32, 9).toString('base64url') });
  assert.equal(bad.push, null);
  assert.equal(bad.invalidPushConfiguration, true);
  assert.equal(bad.staffNotices, true);
  assert.equal(bad.zeptoMail.apiUrl, env.ZEPTOMAIL_API_URL);
  assert.equal(readWorkerSettings({ ...env, STAFF_WEB_PUSH_ENABLED: 'true' }).invalidPushConfiguration, false);
});

test('worker validates optional Lark credentials as exact canonical UTF-8 without normalizing the password', () => {
  const name = 'CASE_LARK_IMAP_PASSWORD_BASE64';
  const encode = value => Buffer.from(value, 'utf8').toString('base64');
  assert.equal(readCaseLarkImapPassword({}), undefined);
  assert.equal(readCaseLarkImapPassword({ [name]: undefined }), undefined);
  for (const password of ['SYNTHETIC_APP_PASSWORD_ONLY', ' literal spaces ', '\t', '\ufeffSYNTHETIC',
    'a'.repeat(4096), '\u754c'.repeat(4096), '\ud83d\ude00'.repeat(2048), '\ufffd']) {
    assert.equal(readCaseLarkImapPassword({ [name]: encode(password) }), password,
      'The supported password must retain every literal character');
  }
  const invalid = ['', ' ', 'not-base64!', 'Zg', 'Zg=', 'Zg===', 'Zh==', 'Zm9=', 'Zm_/',
    ' Zg==', 'Zg==\n', Buffer.from([0xc0, 0xaf]).toString('base64'),
    Buffer.from([0xed, 0xa0, 0x80]).toString('base64'), Buffer.from([0xf0, 0x9f]).toString('base64'),
    ...['\0', '\r', '\n', 'a'.repeat(4097), '\u754c'.repeat(4097), '\ud83d\ude00'.repeat(2049)].map(encode),
    'A'.repeat(16388), null, 1];
  for (const value of invalid) assert.throws(() => readCaseLarkImapPassword({ [name]: value }));
  for (const alias of ['', 'SYNTHETIC_RAW_ALIAS_MUST_NOT_BE_READ']) {
    assert.throws(() => readCaseLarkImapPassword({ CASE_LARK_IMAP_PASSWORD: alias }));
    assert.throws(() => readCaseLarkImapPassword({ CASE_LARK_IMAP_PASSWORD: alias, [name]: encode('synthetic') }));
  }
  const rejected = 'SYNTHETIC_PRIVATE_INVALID_PASSWORD\rDO_NOT_LOG';
  const encoded = encode(rejected);
  assert.throws(() => readCaseLarkImapPassword({ [name]: encoded }), error => {
    assert.equal(String(error).includes(rejected), false);
    assert.equal(String(error).includes(encoded), false);
    return true;
  });
});

test('worker validates a staged Lark credential without returning it or changing inactive settings', () => {
  const password = 'SYNTHETIC_STAGED_PRIVATE_PASSWORD_7x';
  const encoded = Buffer.from(password, 'utf8').toString('base64');
  const env = workerSettingsEnvironment();
  const baseline = readWorkerSettings(env);
  const staged = readWorkerSettings({ ...env, CASE_LARK_IMAP_PASSWORD_BASE64: encoded });
  try {
    assert.deepEqual(staged, baseline, 'Staging does not add clients, flags, secrets or authority to worker settings');
    const visible = JSON.stringify(staged);
    for (const forbidden of [password, encoded, 'CASE_LARK_IMAP_PASSWORD', 'lark']) assert.equal(visible.includes(forbidden), false);
    assert.throws(() => readWorkerSettings({ ...env, CASE_LARK_IMAP_PASSWORD_BASE64: '' }));
    assert.throws(() => readWorkerSettings({ ...env, CASE_LARK_IMAP_PASSWORD_BASE64: 'not-canonical!' }));
    assert.throws(() => readWorkerSettings({ ...env, CASE_LARK_IMAP_PASSWORD: password }));
  } finally {
    baseline.deliveryKey.fill(0); staged.deliveryKey.fill(0);
  }
});

test('worker validates its silent Case mailbox capability without loading startup or socket ports', async t => {
  const temporaryRoot = fileURLToPath(new URL('../../../docs/output/.tmp/', import.meta.url));
  await mkdir(temporaryRoot, { recursive: true });
  const fixture = await mkdtemp(join(temporaryRoot, 'case-mailbox-config-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const source = await readFile(new URL('../../../infrastructure/check-mail-worker.mjs', import.meta.url), 'utf8');
  const casePackage = fileURLToPath(new URL('../../../packages/case-mailbox/', import.meta.url));
  const workerSettingsModule = new URL('../dist/settings.js', import.meta.url).href;
  async function setup(name, legacy = false) {
    const directory = join(fixture, name);
    await mkdir(join(directory, 'mail-wake'), { recursive: true });
    await mkdir(join(directory, 'dist'), { recursive: true });
    await mkdir(join(directory, 'node_modules/@jambo-finance'), { recursive: true });
    await writeFile(join(directory, 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(join(directory, 'check-mail-worker.mjs'), source);
    await writeFile(join(directory, 'mail-wake/wake.js'),
      'throw new Error("Socket module must not load"); export function readMailWorkerSnapshot(){throw new Error("Socket must not run");}');
    await writeFile(join(directory, 'dist/settings.js'),
      `export { readWorkerSettings } from ${JSON.stringify(workerSettingsModule)};`);
    const target = join(directory, 'node_modules/@jambo-finance/case-mailbox');
    if (legacy) {
      await mkdir(target);
      await writeFile(join(target, 'package.json'), JSON.stringify({ name: '@jambo-finance/case-mailbox', type: 'module', exports: { './lark': './lark.js' } }));
      await writeFile(join(target, 'lark.js'), 'export const oldImageWithoutCredentialReader = true;');
    } else await symlink(casePackage, target, 'dir');
    return directory;
  }
  const modern = await setup('modern');
  const legacy = await setup('legacy', true);
  const encoded = Buffer.from('SYNTHETIC_CAPABILITY_PASSWORD_ONLY', 'utf8').toString('base64');
  const bootstrap = `import net from 'node:net'; import tls from 'node:tls'; import {pathToFileURL} from 'node:url';
    let contacted=false; const deny=()=>{contacted=true;throw new Error('Network forbidden');};
    net.connect=deny;net.createConnection=deny;net.Socket.prototype.connect=deny;tls.connect=deny;globalThis.fetch=deny;
    await import(pathToFileURL(process.argv[1]).href);if(contacted)process.exitCode=1;`;
  const execute = promisify(execFile);
  async function run(directory, args, fields) {
    const options = { cwd: directory, env: { PATH: process.env.PATH ?? '', NODE_ENV: 'production', ...workerSettingsEnvironment(), ...fields },
      timeout: 5000, maxBuffer: 65536 };
    try {
      const result = await execute(process.execPath, ['--input-type=module', '--eval', bootstrap,
        join(directory, 'check-mail-worker.mjs'), ...args], options);
      return { code: 0, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      assert.equal(typeof error.code, 'number', 'The bounded synthetic capability process must exit normally');
      return { code: error.code, stdout: error.stdout, stderr: error.stderr };
    }
  }
  for (const { directory, args, fields, code } of [
    { directory: modern, args: ['case-mailbox-config'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: encoded }, code: 0 },
    { directory: modern, args: ['case-mailbox-config'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: encoded,
      STAFF_NOTICE_DELIVERY_ENABLED: 'true', STAFF_WEB_PUSH_ENABLED: 'true' }, code: 1 },
    { directory: modern, args: ['case-mailbox-config'], fields: {}, code: 1 },
    { directory: modern, args: ['case-mailbox-config'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: '' }, code: 1 },
    { directory: modern, args: ['case-mailbox-config'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: 'not-canonical!' }, code: 1 },
    { directory: modern, args: ['case-mailbox-config'], fields: { CASE_LARK_IMAP_PASSWORD: 'SYNTHETIC_RAW_ALIAS' }, code: 1 },
    { directory: modern, args: ['case-mailbox-config'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: encoded, MAIL_POLL_SECONDS: '0' }, code: 1 },
    { directory: modern, args: ['case-mailbox-config'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: encoded, MAIL_DELIVERY_KEY: undefined }, code: 1 },
    { directory: legacy, args: ['case-mailbox-config'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: encoded }, code: 1 },
    { directory: modern, args: ['unknown-mode'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: encoded }, code: 1 },
    { directory: modern, args: ['case-mailbox-config', 'extra'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: encoded }, code: 1 },
  ]) {
    const result = await run(directory, args, fields);
    assert.equal(result.code, code);
    assert.equal(result.stdout, '', 'Capability checks must not print credentials or diagnostic payloads');
    assert.equal(result.stderr, '', 'Failures must remain silent');
  }
});

test('parallel jobs space actual send starts while allowing provider requests to overlap', async () => {
  const pace = createSendPacer(20);
  const preparation = Promise.withResolvers();
  const firstProvider = Promise.withResolvers();
  const firstEntered = Promise.withResolvers();
  const deadline = new globalThis.AbortController();
  const starts = [];
  const first = pace(async markStarted => {
    firstEntered.resolve();
    await preparation.promise;
    markStarted();
    starts.push({ job: 1, time: performance.now() });
    await firstProvider.promise;
  });
  const rest = [2, 3].map(job => pace(async markStarted => {
    markStarted();
    starts.push({ job, time: performance.now() });
  }));
  try {
    await firstEntered.promise;
    await delay(10);
    assert.deepEqual(starts, [], 'Later requests cannot pass an unstarted first admission');
    preparation.resolve();
    const othersSent = await Promise.race([
      Promise.all(rest).then(() => true),
      delay(2000, false, { signal: deadline.signal }),
    ]);
    assert.ok(othersSent, 'Later starts must be possible while the first provider request remains open');
    assert.deepEqual(starts.map(value => value.job), [1, 2, 3]);
    for (let i = 1; i < starts.length; i++) {
      assert.ok(starts[i].time - starts[i - 1].time >= 45, 'Start pacing must not release a burst together');
    }
  } finally {
    deadline.abort();
    preparation.resolve();
    firstProvider.resolve();
    await Promise.all([first, ...rest]);
  }
});

test('pending guest access with no verified-session expiry can receive its current code', async () => {
  const proof = { ...base, kind: 'proof-code', requesterUserId: null,
    requesterGuestId: '55555555-5555-4555-8555-555555555555', challengeGeneration: 1 };
  const row = { generation: 1, recipient_email: base.recipientEmail,
    expires_at: new Date('2030-01-01T00:10:00Z'), consumed_at: null, superseded_at: null, eligible: true,
    ticket_id: base.ticketId, guest_id: proof.requesterGuestId, email: base.recipientEmail,
    state: 'pending', challenge_generation: 1, access_expires_at: null, now };
  const repository = new PostgresDeliveryRepository({ async query() { return { rows: [row] }; } });
  assert.equal(await repository.eligibility(proof), null);
  row.access_expires_at = new Date('2029-12-31T23:59:59Z');
  assert.equal(await repository.eligibility(proof), 'expired');
  row.access_expires_at = null; row.expires_at = new Date('2029-12-31T23:59:59Z');
  assert.equal(await repository.eligibility(proof), 'expired');
});

describe('Review-ready worker', () => {
  const approvedAt = new Date('2030-01-01T00:00:00Z');
  const notice = {
    id: '11111111-1111-4111-8111-111111111111', kind: 'review-ready', ticketId: null,
    taxFilingCaseId: '22222222-2222-4222-8222-222222222222', caseMessageId: null,
    caseReturnReviewEventId: '33333333-3333-4333-8333-333333333333',
    caseReturnVersionId: '44444444-4444-4444-8444-444444444444', caseReturnReviewRevision: 5,
    caseReturnClientGrantId: '55555555-5555-4555-8555-555555555555',
    requesterUserId: 'synthetic-review-client', requesterGuestId: null, membershipRevision: 3,
    recipientEmail: 'review-client@example.invalid', locale: 'sw', origin: 'https://example.invalid',
    state: 'sending', attempts: 1, revision: 2, replayCount: 0, challengeGeneration: null,
    casePayloadHash: null, encryptedPayload: null, expiresAt: null,
    attemptToken: '66666666-6666-4666-8666-666666666666', leaseExpiresAt: new Date('2030-01-01T00:01:00Z'),
  };
  notice.sourceId = reviewReadySourceId(notice.caseReturnReviewEventId, notice.requesterUserId);
  const link = `${notice.origin}/sw/dashboard/tax-filing-cases/${notice.taxFilingCaseId}/conversation`;

  test('synthetic startup refuses live defaults and a network database before starting the worker', async () => {
    const environment = {
      NODE_ENV: 'test', DATABASE_URL: 'postgresql://fixture_review_ready_mail@localhost/postgres?host=%2Ftmp%2Ffixture',
      PUBLIC_APP_ORIGIN: notice.origin, MAIL_POLL_SECONDS: '1', MAIL_WAKE_SOCKET_PATH: '/tmp/review-ready-test.sock',
      MAIL_DELIVERY_KEY: key.toString('base64'), ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
      ZEPTOMAIL_SEND_TOKEN: 'synthetic-key', ZEPTOMAIL_FROM_ADDRESS: 'worker@example.invalid',
    };
    const dependencies = {
      readReviewReadyLink: async () => assert.fail('Refused startup must not read a publication.'),
      send: async () => assert.fail('Refused startup must not call the sender.'),
    };
    const log = () => assert.fail('Refused startup must not start the worker.');
    await assert.rejects(startWorker({ ...environment, NODE_ENV: 'production' }, log, dependencies), /test caller/);
    await assert.rejects(startWorker(environment, log, { ...dependencies, send: undefined }), /synthetic sender/);
    await assert.rejects(startWorker(environment, log, { ...dependencies, documentProcessingOnly: true }), /test caller/);
    await assert.rejects(startWorker({ ...environment, STAFF_NOTICE_DELIVERY_ENABLED: 'true' }, log, dependencies), /isolated mail lane/);
    for (const database of [
      'postgresql://fixture_review_ready_mail@localhost/postgres',
      'postgresql://fixture_review_ready_mail@external.example.invalid/postgres?host=%2Ftmp%2Ffixture',
      environment.DATABASE_URL + '&host=external.example.invalid',
      environment.DATABASE_URL + '&user=override',
    ]) {
      await assert.rejects(startWorker({ ...environment, DATABASE_URL: database }, log, dependencies), /local PostgreSQL socket/);
    }
  });

  function fixture(options = {}) {
    const { record = notice, ...overrides } = options;
    const calls = { sources: [], messages: [], accepted: [], skipped: [], failed: [] };
    const repository = {
      async claim() {
        if (calls.accepted.length) return null;
        return calls.failed.some(([reason]) => reason === 'transport-failed') ? 'review-required' : record;
      },
      async eligibility() { assert.fail('Review-ready must not use ordinary mail eligibility.'); },
      async accepted(claimed, receipt) { calls.accepted.push([claimed.id, receipt]); return true; },
      async skipped(_claimed, reason) { calls.skipped.push(reason); return true; },
      async failed(_claimed, reason, terminal) { calls.failed.push([reason, terminal]); return true; },
    };
    async function readReviewReadyLink(source) {
      assert.ok(Object.isFrozen(source));
      calls.sources.push(source);
      return link;
    }
    const process = createDeliveryProcessor({ repository, origin: notice.origin, deliveryKey: key,
      now: () => approvedAt, readReviewReadyLink, async send(message) {
        calls.messages.push(message);
        return 'zeptomail:synthetic-review-ready';
      }, ...overrides });
    return { process, calls };
  }

  test('checks the pinned approval and client grant before and after rendering, then records one receipt', async () => {
    const { process, calls } = fixture();
    assert.equal((await process(notice.id)).state, 'accepted');
    assert.equal((await process(notice.id)).state, 'already-terminal');
    const expected = { deliveryId: notice.id, attemptToken: notice.attemptToken, eventId: notice.caseReturnReviewEventId,
      taxFilingCaseId: notice.taxFilingCaseId, returnVersionId: notice.caseReturnVersionId,
      reviewRevision: notice.caseReturnReviewRevision, clientGrantId: notice.caseReturnClientGrantId,
      recipientUserId: notice.requesterUserId, membershipRevision: notice.membershipRevision,
      recipientEmail: notice.recipientEmail, locale: notice.locale, origin: notice.origin };
    assert.deepEqual(calls.sources, [expected, expected]);
    assert.deepEqual(calls.accepted, [[notice.id, 'zeptomail:synthetic-review-ready']]);
    assert.equal(calls.messages.length, 1);
    const [sent] = calls.messages;
    assert.equal(sent.clientReference, notice.id);
    assert.equal(sent.to, notice.recipientEmail);
    assert.ok(sent.html.includes(link) && sent.text.includes(link));
    assert.equal(sent.omitReplyTo, true);
    assert.equal(sent.caseDeliveryId, undefined);
    assert.ok(!sent.text.includes(notice.caseReturnVersionId) && !sent.text.includes(notice.caseReturnClientGrantId));
  });

  test('a replaced approval, replaced grant or changed link during pacing stops delivery', async t => {
    for (const change of ['approval', 'grant', 'link']) {
      await t.test(change, async () => {
        let currentApproval = notice.caseReturnReviewEventId;
        let currentGrant = notice.caseReturnClientGrantId;
        let currentLink = link;
        const { process, calls } = fixture({
          async readReviewReadyLink(source) {
            return source.eventId === currentApproval && source.clientGrantId === currentGrant ? currentLink : null;
          },
          async pace(submit) {
            if (change === 'approval') currentApproval = '77777777-7777-4777-8777-777777777777';
            else if (change === 'grant') currentGrant = '77777777-7777-4777-8777-777777777777';
            else currentLink = link + '?changed=1';
            return submit();
          },
        });
        const result = await process(notice.id);
        assert.equal(result.state, 'skipped');
        assert.equal(result.reason, change === 'link' ? 'superseded' : 'source-unavailable');
        assert.deepEqual(calls.messages, []);
      });
    }
  });

  test('missing binding, unavailable lookup and an invalid destination never reach the sender', async () => {
    const malformed = fixture({ record: { ...notice, caseReturnClientGrantId: null } });
    assert.equal((await malformed.process(notice.id)).reason, 'source-unavailable');
    assert.deepEqual(malformed.calls.sources, []);
    const uncomposed = fixture({ readReviewReadyLink: undefined });
    await assert.rejects(uncomposed.process(notice.id), /requires retry or review/);
    assert.deepEqual(uncomposed.calls.failed, [['eligibility-unavailable', false]]);
    const unsafe = fixture({ async readReviewReadyLink() { return 'https://other.example.invalid/'; } });
    await assert.rejects(unsafe.process(notice.id), /requires retry or review/);
    assert.deepEqual(unsafe.calls.failed, [['payload-invalid', true]]);
    for (const rejected of [malformed, uncomposed, unsafe]) assert.deepEqual(rejected.calls.messages, []);
  });

  test('an expired attempt cannot send after waiting, even if the approval still appears current', async () => {
    let time = approvedAt;
    const { process, calls } = fixture({ now: () => time, async pace(submit) {
      time = notice.leaseExpiresAt;
      return submit();
    } });
    await assert.rejects(process(notice.id), /requires retry or review/);
    assert.deepEqual(calls.messages, []);
    assert.deepEqual(calls.failed, [['interrupted', false]]);
  });

  test('the private review-ready reader can recover before submission and the retry sends once', async t => {
    const directory = await mkdtemp('/tmp/jambo-case-notice-');
    const socketPath = join(directory, 'web.sock');
    const connections = new Set(), requests = [];
    const server = createServer(socket => {
      connections.add(socket);
      socket.once('close', () => connections.delete(socket));
      socket.on('error', () => socket.destroy());
      socket.setEncoding('utf8');
      let frame = '';
      socket.on('data', chunk => {
        frame += chunk;
        if (!frame.endsWith('\n')) return;
        requests.push(JSON.parse(frame));
        socket.end(requests.length === 2 ? '{"ok":false}\n' : `${JSON.stringify({ ok: true, href: link })}\n`);
      });
    });
    t.after(async () => {
      for (const socket of connections) socket.destroy();
      if (server.listening) await new Promise(resolve => server.close(resolve));
      await rm(directory, { recursive: true });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    const record = { ...notice };
    const readCurrent = createCaseNoticeReader(socketPath, notice.origin);
    const { process, calls } = fixture({ record, readReviewReadyLink: (source, signal) => readCurrent('review-ready', source, signal) });

    await assert.rejects(process(record.id), /requires retry or review/);
    assert.deepEqual(calls.failed, [['eligibility-unavailable', false]]);
    assert.deepEqual(calls.messages, []);
    assert.deepEqual(calls.accepted, []);

    const firstAttempt = { kind: 'review-ready', deliveryId: record.id, attemptToken: record.attemptToken };
    record.attemptToken = '77777777-7777-4777-8777-777777777777';
    record.attempts++;
    const retry = { ...firstAttempt, attemptToken: record.attemptToken };
    assert.equal((await process(record.id)).state, 'accepted');
    assert.equal((await process(record.id)).state, 'already-terminal');
    assert.deepEqual(requests, [firstAttempt, firstAttempt, retry, retry]);
    assert.equal(calls.messages.length, 1);
    assert.equal(calls.messages[0].clientReference, record.id);
    assert.deepEqual(calls.accepted, [[record.id, 'zeptomail:synthetic-review-ready']]);
  });

  test('an uncertain review-ready send is held and an exact queue retry does not send again', async () => {
    let sends = 0;
    const { process, calls } = fixture({ async send() {
      sends++;
      throw new Error('Synthetic acceptance uncertainty');
    } });
    assert.equal((await process(notice.id)).reason, 'transport-failed');
    assert.equal((await process(notice.id)).reason, 'transport-failed');
    assert.equal(sends, 1);
    assert.deepEqual(calls.failed, [['transport-failed', true]]);
    assert.deepEqual(calls.accepted, []);
  });

  test('only the new kind reads the new claim columns', async () => {
    for (const kind of ['staff-reply', 'review-ready']) {
      const queries = [];
      const client = { release() {}, async query(sql) {
        queries.push(sql);
        if (sql.startsWith('SELECT')) return { rows: [{
          ...notice, kind, state: 'pending', databaseNow: approvedAt, lastFailureCode: null,
        }] };
        return { rows: [notice] };
      } };
      const repository = new PostgresDeliveryRepository({ async connect() { return client; } });
      await repository.claim(notice.id);
      assert.doesNotMatch(queries[1], /case_return_client_grant_id/);
      assert.equal(queries[2].includes('case_return_client_grant_id'), kind === 'review-ready');
      assert.equal(await repository.eligibility(notice), 'source-unavailable');
    }
  });
});

describe('Replacement-needed worker', () => {
  const requestId = '33333333-3333-4333-8333-333333333333';
  const caseId = '22222222-2222-4222-8222-222222222222';
  const notice = { kind: 'replacement-needed', ticketId: null, caseMessageId: null, taxFilingCaseId: caseId,
    caseReplacementRequestId: requestId, sourceId: replacementNeededSourceId(requestId, base.requesterUserId), membershipRevision: 3 };
  const link = `${base.origin}/en/dashboard/tax-filing-cases/${caseId}/intake?replacementRequestId=${requestId}`;

  test('checks the exact request twice and captures one notice without Reply-To', async () => {
    const readings = [];
    const f = fixture(notice, { async readReplacementNeededLink(source, signal) {
      assert.ok(Object.isFrozen(source));
      signal?.throwIfAborted();
      readings.push(source);
      return link;
    } });
    const requests = captureZeptoMail(f);
    assert.equal((await f.process(base.id)).state, 'accepted');
    assert.equal((await f.process(base.id)).state, 'already-terminal');
    const expected = { deliveryId: base.id, attemptToken: base.attemptToken, replacementRequestId: requestId,
      taxFilingCaseId: caseId, recipientUserId: base.requesterUserId, membershipRevision: 3,
      recipientEmail: base.recipientEmail, locale: base.locale, origin: base.origin };
    assert.deepEqual(readings, [expected, expected]);
    assert.equal(f.calls.eligibility, 0);
    assert.equal(f.calls.accepted.length, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].reply_to, undefined);
    assert.ok(requests[0].htmlbody.includes(link) && requests[0].textbody.includes(link));
  });

  test('a completed request, changed link or expired attempt during pacing never sends', async t => {
    for (const change of ['completed', 'link', 'lease']) await t.test(change, async () => {
      let clock = now, destination = link, readings = 0;
      const f = fixture(notice, { now: () => clock,
        async readReplacementNeededLink() { readings++; return destination; }, async pace(submit) {
          if (change === 'completed') destination = null;
          else if (change === 'link') destination = link + '#changed';
          else clock = base.leaseExpiresAt;
          return submit();
        } });
      if (change === 'lease') {
        await assert.rejects(f.process(base.id), /requires retry or review/);
        assert.deepEqual(f.calls.failed, [{ code: 'interrupted', terminal: false }]);
      } else {
        const result = await f.process(base.id);
        assert.equal(result.reason, change === 'completed' ? 'source-unavailable' : 'superseded');
      }
      assert.equal(readings, 2);
      assert.deepEqual(f.calls.sent, []);
    });
  });

  test('a mismatched binding, missing reader or other request URL fails closed', async () => {
    const wrong = '55555555-5555-4555-8555-555555555555';
    const malformed = fixture({ ...notice, caseReplacementRequestId: wrong }, {
      async readReplacementNeededLink() { assert.fail('The request must match the saved source before lookup.'); },
    });
    assert.equal((await malformed.process(base.id)).reason, 'source-unavailable');
    const uncomposed = fixture(notice);
    await assert.rejects(uncomposed.process(base.id), /requires retry or review/);
    assert.deepEqual(uncomposed.calls.failed, [{ code: 'eligibility-unavailable', terminal: false }]);
    const differentLink = fixture(notice, { async readReplacementNeededLink() { return link.replace(requestId, wrong); } });
    await assert.rejects(differentLink.process(base.id), /requires retry or review/);
    assert.deepEqual(differentLink.calls.failed, [{ code: 'payload-invalid', terminal: true }]);
    for (const rejected of [malformed, uncomposed, differentLink]) assert.deepEqual(rejected.calls.sent, []);
  });

  test('the new claim column is limited to replacement notices and generic eligibility refuses them', async () => {
    for (const kind of ['staff-reply', 'review-ready', 'replacement-needed']) {
      const queries = [];
      const record = { ...base, ...notice, kind, state: 'pending', databaseNow: now, lastFailureCode: null };
      const client = { release() {}, async query(sql) { queries.push(sql); return { rows: [record] }; } };
      const repository = new PostgresDeliveryRepository({ async connect() { return client; } });
      await repository.claim(base.id);
      assert.doesNotMatch(queries[1], /case_replacement_request_id/);
      assert.equal(queries[2].includes('case_replacement_request_id'), kind === 'replacement-needed');
      assert.equal(queries[2].includes('case_return_review_event_id'), kind === 'review-ready');
      if (kind === 'replacement-needed') assert.equal(await repository.eligibility(record), 'source-unavailable');
    }
  });

  test('replacement capture startup rejects live, mixed-lane and network settings', async () => {
    const environment = {
      NODE_ENV: 'test', DATABASE_URL: 'postgresql://fixture_replacement_mail@localhost/postgres?host=%2Ftmp%2Ffixture',
      PUBLIC_APP_ORIGIN: base.origin, MAIL_POLL_SECONDS: '1', MAIL_WAKE_SOCKET_PATH: '/tmp/replacement-needed-test.sock',
      MAIL_DELIVERY_KEY: key.toString('base64'), ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
      ZEPTOMAIL_SEND_TOKEN: 'synthetic-key', ZEPTOMAIL_FROM_ADDRESS: 'worker@example.invalid',
    };
    const dependencies = {
      readReplacementNeededLink: async () => assert.fail('Refused startup must not read a request.'),
      send: async () => assert.fail('Refused startup must not call a sender.'),
    };
    const log = () => assert.fail('Refused startup must not start the worker.');
    await assert.rejects(startWorker({ ...environment, NODE_ENV: 'production' }, log, dependencies), /test caller/);
    await assert.rejects(startWorker(environment, log, { ...dependencies, send: undefined }), /synthetic sender/);
    await assert.rejects(startWorker({ ...environment, STAFF_NOTICE_DELIVERY_ENABLED: 'true' }, log, dependencies), /isolated mail lane/);
    await assert.rejects(startWorker({ ...environment, DATABASE_URL: 'postgresql://fixture_replacement_mail@localhost/postgres' },
      log, dependencies), /local PostgreSQL socket/);
  });
});

describe('Filing-update worker', () => {
  const caseId = '22222222-2222-4222-8222-222222222222';
  const filingEventId = '33333333-3333-4333-8333-333333333333';
  const clientGrantId = '55555555-5555-4555-8555-555555555555';
  const notice = { kind: 'filing-update', sourceId: filingEventId, ticketId: null, caseMessageId: null,
    taxFilingCaseId: caseId, caseReturnClientGrantId: clientGrantId, membershipRevision: 3 };
  const link = `${base.origin}/en/dashboard/tax-filing-cases/${caseId}/conversation`;

  test('checks the exact event and publication grant twice and captures one private case link', async () => {
    const reads = [];
    const f = fixture(notice, { async readFilingUpdateLink(source) {
      assert.ok(Object.isFrozen(source));
      reads.push(source);
      return link;
    } });
    const requests = captureZeptoMail(f);
    assert.equal((await f.process(base.id)).state, 'accepted');
    assert.equal((await f.process(base.id)).state, 'already-terminal');
    const expected = { deliveryId: base.id, attemptToken: base.attemptToken, filingEventId, taxFilingCaseId: caseId,
      clientGrantId, recipientUserId: base.requesterUserId, membershipRevision: 3,
      recipientEmail: base.recipientEmail, locale: base.locale, origin: base.origin };
    assert.deepEqual(reads, [expected, expected]);
    assert.equal(f.calls.eligibility, 0);
    assert.equal(f.calls.accepted.length, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].reply_to, undefined);
    for (const body of [requests[0].htmlbody, requests[0].textbody]) {
      assert.ok(body.includes(link));
      assert.ok(!body.includes(filingEventId) && !body.includes(clientGrantId));
    }
  });

  test('a changed filing event, revoked grant or expired attempt prevents capture after pacing', async t => {
    for (const change of ['event', 'grant', 'lease']) await t.test(change, async () => {
      let event = filingEventId, grant = clientGrantId, clock = now, reads = 0;
      const f = fixture(notice, { now: () => clock, async readFilingUpdateLink(source) {
        reads++;
        return source.filingEventId === event && source.clientGrantId === grant ? link : null;
      }, async pace(submit) {
        if (change === 'event') event = null;
        else if (change === 'grant') grant = null;
        else clock = base.leaseExpiresAt;
        return submit();
      } });
      if (change === 'lease') {
        await assert.rejects(f.process(base.id), /requires retry or review/);
        assert.deepEqual(f.calls.failed, [{ code: 'interrupted', terminal: false }]);
      } else {
        assert.equal((await f.process(base.id)).reason, 'source-unavailable');
      }
      assert.equal(reads, 2);
      assert.deepEqual(f.calls.sent, []);
    });
  });

  test('a missing grant, missing reader or another case link never reaches the sender', async () => {
    const noGrant = fixture({ ...notice, caseReturnClientGrantId: null }, {
      async readFilingUpdateLink() { assert.fail('A malformed row must not read the filing event.'); },
    });
    assert.equal((await noGrant.process(base.id)).reason, 'source-unavailable');
    const uncomposed = fixture(notice);
    await assert.rejects(uncomposed.process(base.id), /requires retry or review/);
    assert.deepEqual(uncomposed.calls.failed, [{ code: 'eligibility-unavailable', terminal: false }]);
    const wrongCase = fixture(notice, { async readFilingUpdateLink() { return link.replace(caseId, filingEventId); } });
    await assert.rejects(wrongCase.process(base.id), /requires retry or review/);
    assert.deepEqual(wrongCase.calls.failed, [{ code: 'payload-invalid', terminal: true }]);
    for (const rejected of [noGrant, uncomposed, wrongCase]) assert.deepEqual(rejected.calls.sent, []);
  });

  test('filing claims read the publication grant alone and never query ticket eligibility', async () => {
    const queries = [];
    const record = { ...base, ...notice, state: 'pending', databaseNow: now, lastFailureCode: null };
    const client = { release() {}, async query(sql) { queries.push(sql); return { rows: [record] }; } };
    const repository = new PostgresDeliveryRepository({ async connect() { return client; } });
    await repository.claim(base.id);
    assert.doesNotMatch(queries[1], /case_return_client_grant_id/);
    assert.match(queries[2], /case_return_client_grant_id/);
    assert.doesNotMatch(queries[2], /case_return_review_event_id|case_replacement_request_id/);
    assert.equal(await repository.eligibility(record), 'source-unavailable');
  });

  test('filing capture refuses production or an ordinary sender at startup', async () => {
    const environment = {
      NODE_ENV: 'test', DATABASE_URL: 'postgresql://fixture_filing_mail@localhost/postgres?host=%2Ftmp%2Ffixture',
      PUBLIC_APP_ORIGIN: base.origin, MAIL_POLL_SECONDS: '1', MAIL_WAKE_SOCKET_PATH: '/tmp/filing-update-test.sock',
      MAIL_DELIVERY_KEY: key.toString('base64'), ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
      ZEPTOMAIL_SEND_TOKEN: 'synthetic-key', ZEPTOMAIL_FROM_ADDRESS: 'worker@example.invalid',
    };
    const dependencies = {
      readFilingUpdateLink: async () => assert.fail('Refused startup must not read the filing event.'),
      send: async () => assert.fail('Refused startup must not call the sender.'),
    };
    const log = () => assert.fail('Refused startup must not start the worker.');
    await assert.rejects(startWorker({ ...environment, NODE_ENV: 'production' }, log, dependencies), /test caller/);
    await assert.rejects(startWorker(environment, log, { ...dependencies, send: undefined }), /synthetic sender/);
    await assert.rejects(startWorker({ ...environment, STAFF_NOTICE_DELIVERY_ENABLED: 'true' }, log, dependencies), /isolated mail lane/);
    await assert.rejects(startWorker({ ...environment, DATABASE_URL: 'postgresql://fixture_filing_mail@localhost/postgres' },
      log, dependencies), /local PostgreSQL socket/);
  });
});

describe('Document-request worker', () => {
  const caseId = '22222222-2222-4222-8222-222222222222';
  const fileRequestId = '44444444-4444-4444-8444-444444444444';
  const notice = { kind: 'document-request', sourceId: fileRequestId, ticketId: null, caseMessageId: null,
    taxFilingCaseId: caseId, membershipRevision: 3, locale: 'sw' };
  const link = `${base.origin}/sw/dashboard/tax-filing-cases/${caseId}/requested-files/${fileRequestId}`;

  test('checks the saved request and recipient twice, then captures only the exact private link', async () => {
    const reads = [];
    const f = fixture(notice, { async readDocumentRequestLink(source) { reads.push(source); return link; } });
    const requests = captureZeptoMail(f);
    assert.equal((await f.process(base.id)).state, 'accepted');
    assert.equal((await f.process(base.id)).state, 'already-terminal');
    const publication = { deliveryId: base.id, attemptToken: base.attemptToken, taxFilingCaseId: caseId, fileRequestId,
      recipientUserId: base.requesterUserId, recipientEmail: base.recipientEmail, membershipRevision: 3, locale: 'sw', origin: base.origin };
    assert.deepEqual(reads, [publication, publication]);
    assert.equal(f.calls.eligibility, 0);
    assert.equal(f.calls.accepted.length, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].reply_to, undefined);
    assert.ok(requests[0].htmlbody.includes(link) && requests[0].textbody.includes(link));
  });

  test('completion or access change while waiting prevents capture', async () => {
    let current = true, reads = 0;
    const f = fixture(notice, {
      async readDocumentRequestLink() { reads++; return current ? link : null; },
      async pace(submit) { current = false; return submit(); },
    });
    assert.equal((await f.process(base.id)).reason, 'source-unavailable');
    assert.equal(reads, 2);
    assert.deepEqual(f.calls.sent, []);
  });

  test('a malformed request, missing Case reader or another request link cannot send', async () => {
    const invalid = fixture({ ...notice, sourceId: 'not-a-request' }, {
      async readDocumentRequestLink() { assert.fail('A malformed request cannot reach Case.'); },
    });
    assert.equal((await invalid.process(base.id)).reason, 'source-unavailable');
    const missing = fixture(notice);
    await assert.rejects(missing.process(base.id), /requires retry or review/);
    assert.deepEqual(missing.calls.failed, [{ code: 'eligibility-unavailable', terminal: false }]);
    const different = fixture(notice, { async readDocumentRequestLink() { return link.replace(fileRequestId, caseId); } });
    await assert.rejects(different.process(base.id), /requires retry or review/);
    assert.deepEqual(different.calls.failed, [{ code: 'payload-invalid', terminal: true }]);
    for (const f of [invalid, missing, different]) assert.deepEqual(f.calls.sent, []);
  });

  test('refuses a mismatched or malformed document claim before a protected read', async () => {
    let reads = 0;
    const readDocumentRequestLink = async () => { reads++; return link; };
    const mismatched = fixture({ ...notice, id: '55555555-5555-4555-8555-555555555555' }, { readDocumentRequestLink });
    await assert.rejects(mismatched.process(base.id), /requires retry or review/);
    assert.deepEqual(mismatched.calls.sent, []);
    assert.deepEqual(mismatched.calls.accepted, []);
    assert.deepEqual(mismatched.calls.failed, []);
    assert.deepEqual(mismatched.calls.skipped, []);

    for (const malformed of [
      { sourceId: '44444444-4444-1444-8444-444444444444' },
      { taxFilingCaseId: '22222222-2222-4222-C222-222222222222' },
      { attemptToken: '44444444-4444-4444-8444-44444444444A' },
    ]) {
      const f = fixture({ ...notice, ...malformed }, { readDocumentRequestLink });
      assert.equal((await f.process(base.id)).reason, 'source-unavailable');
      assert.equal(f.calls.eligibility, 0);
      assert.deepEqual(f.calls.sent, []);
      assert.deepEqual(f.calls.accepted, []);
    }
    assert.equal(reads, 0);
  });

  test('the composed document-request reader requires a synthetic sender and an isolated socket', async () => {
    const environment = {
      NODE_ENV: 'test', DATABASE_URL: 'postgresql://fixture_document_mail@localhost/postgres?host=%2Ftmp%2Ffixture',
      PUBLIC_APP_ORIGIN: base.origin, MAIL_POLL_SECONDS: '1', MAIL_WAKE_SOCKET_PATH: '/tmp/document-request-test.sock',
      MAIL_DELIVERY_KEY: key.toString('base64'), ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
      ZEPTOMAIL_SEND_TOKEN: 'synthetic-key', ZEPTOMAIL_FROM_ADDRESS: 'worker@example.invalid',
    };
    const dependencies = {
      readDocumentRequestLink: async () => assert.fail('Refused startup must not read the request.'),
      send: async () => assert.fail('Refused startup must not call the sender.'),
    };
    const log = () => assert.fail('Refused startup must not start the worker.');
    await assert.rejects(startWorker({ ...environment, NODE_ENV: 'production' }, log, dependencies), /test caller/);
    await assert.rejects(startWorker(environment, log, { ...dependencies, send: undefined }), /synthetic sender/);
    await assert.rejects(startWorker({ ...environment, DATABASE_URL: 'postgresql://fixture_document_mail@localhost/postgres' },
      log, dependencies), /local PostgreSQL socket/);
    assert.equal(readWorkerSettings(environment).caseNoticeReaderSocketPath, undefined);
    const caseNoticeReaderSocketPath = '/tmp/private-case-notice-test.sock';
    const staged = { ...environment, CASE_NOTICE_READER_SOCKET_PATH: caseNoticeReaderSocketPath };
    assert.equal(readWorkerSettings(staged).caseNoticeReaderSocketPath, caseNoticeReaderSocketPath);
    assert.throws(() => readWorkerSettings({ ...staged, CASE_NOTICE_READER_SOCKET_PATH: environment.MAIL_WAKE_SOCKET_PATH }), /separate private socket/);
    await assert.rejects(startWorker(staged, log, dependencies), /cannot use the private reader socket/);
  });

  test('the private Unix reader sends only the current attempt and refuses revocation or invalid framing', async t => {
    const directory = await mkdtemp('/tmp/jambo-case-notice-');
    const socketPath = join(directory, 'web.sock');
    const sockets = new Set(), requests = [];
    let answer = socket => socket.end(`${JSON.stringify({ ok: true, href: link })}\n`);
    const server = createServer(socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
      let frame = '';
      socket.setEncoding('utf8');
      socket.on('data', bytes => {
        frame += bytes;
        if (!frame.endsWith('\n')) return;
        requests.push(JSON.parse(frame));
        answer(socket);
      });
    });
    t.after(async () => {
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise(resolve => server.close(resolve));
      await rm(directory, { recursive: true });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    const readCurrent = createCaseNoticeReader(socketPath, base.origin);
    const readDocumentRequestLink = (source, signal) => readCurrent('document-request', source, signal);
    const admitted = fixture(notice, { readDocumentRequestLink });
    assert.equal((await admitted.process(base.id)).state, 'accepted');
    const request = { kind: 'document-request', deliveryId: base.id, attemptToken: base.attemptToken };
    assert.deepEqual(requests, [request, request]);
    assert.equal(admitted.calls.sent.length, 1);

    const revoked = fixture(notice, { readDocumentRequestLink, async pace(submit) {
      answer = socket => socket.end('{"ok":true,"href":null}\n');
      return submit();
    } });
    assert.equal((await revoked.process(base.id)).reason, 'source-unavailable');
    assert.deepEqual(revoked.calls.sent, []);

    answer = socket => {
      socket.write(`${JSON.stringify({ ok: true, href: link })}\n`);
      setImmediate(() => socket.end('{"ok":true,"href":null}\n'));
    };
    const malformed = fixture(notice, { readDocumentRequestLink });
    await assert.rejects(malformed.process(base.id), /requires retry or review/);
    assert.deepEqual(malformed.calls.sent, []);

    const cancellation = new AbortController();
    answer = () => cancellation.abort();
    await assert.rejects(readCurrent('document-request', request, cancellation.signal), /unavailable/);
  });
});

test('Ordinary document request wakes a parked Mail worker', {
  skip: process.env.JAMBO_TEST_SECTION !== 'document-request-wake', timeout: 120_000,
}, async t => {
  const { Socket } = await import('node:net');
  const { readdir, realpath } = await import('node:fs/promises');
  const { Pool } = await import('pg');
  const { loadSources } = await import('../../web/tests/database/client-case-conversation-runtime.mjs');
  const { startSavedOrdinaryStaffIntakeBackend } = await import('../../web/tests/database/tax-filing-case-intake-fixture.mjs');
  const netConnect = Socket.prototype.connect;
  t.mock.method(Socket.prototype, 'connect', function (...args) {
    const address = Array.isArray(args[0]) ? args[0][0] : args[0];
    const path = typeof address === 'string' ? address : address?.path;
    assert.match(path ?? '', /^(?:\/private)?\/tmp\/tax-filing-case-schema-[A-Za-z0-9]+\/[^/]+$/,
      'The Mail check only connects to its private fixture sockets');
    return netConnect.apply(this, args);
  });
  t.mock.method(globalThis, 'fetch', () => assert.fail('Outbound requests are unavailable in the Mail check'));
  assert.equal(process.env.MAIL_WAKE_SOCKET_PATH, undefined);
  assert.equal(process.env.MAIL_WAKE_RELAY_SECRET, undefined);
  const origin = 'http://localhost:43891';
  const archive = new URL('../../../docs/output/.tmp/account-browser/run-4ivty0/review.json', import.meta.url);
  const report = JSON.parse(await readFile(archive, 'utf8'));
  const listenerName = 'server/mail-worker/protected-notice-listener';
  const load = await loadSources([listenerName], new Map());
  const { listenForProtectedNoticeReader } = load(listenerName);

  async function waitFor(check, description) {
    const end = performance.now() + 10_000;
    do {
      const value = await check();
      if (value) return value;
      await delay(20);
    } while (performance.now() < end);
    assert.fail(description);
  }

  for (const revoke of [false, true]) await t.test(revoke ? 'withdrawal between reads prevents capture' : 'one wake captures one notice', async () => {
    const saved = await startSavedOrdinaryStaffIntakeBackend({ publicOrigin: origin, report,
      preassignedEligibility: true, ordinaryFileRequest: true });
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await saved.close();
      await assert.rejects(lstat(saved.fixtureDirectory), { code: 'ENOENT' });
    });
    const [postgresSocket, ...others] = (await readdir(saved.fixtureDirectory)).filter(name => /^\.s\.PGSQL\.\d+$/.test(name));
    assert.ok(postgresSocket && !others.length);
    const port = Number(postgresSocket.split('.').at(-1));
    const owner = new Pool({ host: saved.fixtureDirectory, port, database: 'postgres', user: 'tax_filing_case_schema_fixture', max: 1 });
    cleanup.defer(() => owner.end());
    const workerDatabase = new URL(`postgresql://fixture_document_request_mail@localhost:${port}/postgres`);
    workerDatabase.searchParams.set('host', saved.fixtureDirectory);
    const directory = await realpath(saved.fixtureDirectory);
    const wakeSocket = join(directory, 'request-mail.sock');
    const readerSocket = join(directory, 'request-reader.sock');
    const requestId = randomUUID();
    const command = { operation: 'requestFiles', input: { requestId, taxFilingCaseId: saved.taxFilingCaseId,
      submissionId: saved.submissionId, expectedViewerUserId: saved.viewer.userId, expectedViewerSessionId: saved.viewer.sessionId,
      slots: [{ tag: 'supporting-document', allowedContentTypes: ['application/pdf'] }] } };
    const href = `${origin}/en/dashboard/tax-filing-cases/${saved.taxFilingCaseId}/requested-files/${requestId}`;
    const reads = [], captures = [];
    const listener = await listenForProtectedNoticeReader(readerSocket, async (input) => {
      const destination = await saved.readNotice(input);
      reads.push({ input, destination });
      if (revoke && reads.length === 1 && destination === href) await saved.withdrawAuthority();
      return destination;
    });
    cleanup.defer(async () => { await listener.close(); await assert.rejects(lstat(readerSocket), { code: 'ENOENT' }); });
    const receipt = 'zeptomail:fictional-document-request';
    const worker = await startWorker({ NODE_ENV: 'test', DATABASE_URL: workerDatabase.href, PUBLIC_APP_ORIGIN: origin,
      MAIL_POLL_SECONDS: '60', MAIL_WAKE_SOCKET_PATH: wakeSocket, CASE_NOTICE_READER_SOCKET_PATH: readerSocket,
      MAIL_DELIVERY_KEY: Buffer.alloc(32, 73).toString('base64'), ZEPTOMAIL_SEND_TOKEN: 'fictional-token',
      ZEPTOMAIL_FROM_ADDRESS: 'fixture@example.invalid', ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
    }, () => {}, { async send(message) { captures.push(message); return receipt; } });
    cleanup.defer(async () => { await worker.stop(); await assert.rejects(lstat(wakeSocket), { code: 'ENOENT' }); });
    await waitFor(() => {
      const status = worker.snapshot();
      assert.notEqual(status.phase, 'degraded');
      return status.phase === 'idle' && status.observedAt && status.queuedCount === 0 && status.nextDueAt === null;
    }, 'Mail Worker did not park on the empty queue');
    const create = () => saved.request({ pathname: '/api/staff-workspace/preparation', method: 'POST',
      headers: { cookie: saved.browserCookie }, body: command });
    process.env.MAIL_WAKE_SOCKET_PATH = wakeSocket;
    try {
      const response = await create();
      assert.equal(response.status, 200, JSON.stringify(response.value));
      assert.equal(response.value.data.request.status, 'awaiting-files');
      if (!revoke) assert.deepEqual(await create(), response);
    } finally { delete process.env.MAIL_WAKE_SOCKET_PATH; }
    const row = await waitFor(async () => {
      assert.notEqual(worker.snapshot().phase, 'degraded');
      const { rows } = await owner.query(`SELECT d.id, d.state, d.attempts, d.recipient_email, d.provider_message_id,
        d.skip_reason, j.state AS job_state, j.data FROM mail_delivery d
        JOIN application_jobs.job j ON j.name='application-mail' AND j.id=d.id
        WHERE d.kind='document-request' AND d.source_id=$1`, [requestId]);
      assert.equal(rows.length, 1);
      return rows[0].job_state === 'completed' && worker.snapshot().phase === 'idle' ? rows[0] : null;
    }, 'The queued notice did not settle after the Staff request woke Mail');
    assert.deepEqual(row.data, { deliveryId: row.id });
    assert.equal(row.attempts, 1);
    assert.equal(row.state, revoke ? 'skipped' : 'accepted');
    assert.equal(row.provider_message_id, revoke ? null : receipt);
    assert.equal(row.skip_reason, revoke ? 'source-unavailable' : null);
    assert.equal(reads.length, 2);
    assert.deepEqual(reads.map(read => read.destination), [href, revoke ? null : href]);
    assert.deepEqual(reads[0].input, reads[1].input);
    assert.deepEqual(reads[0].input, { kind: 'document-request', deliveryId: row.id, attemptToken: reads[0].input.attemptToken });
    assert.equal(captures.length, revoke ? 0 : 1);
    if (!revoke) {
      assert.equal(captures[0].clientReference, row.id);
      assert.equal(captures[0].to, row.recipient_email);
      assert.ok(captures[0].html.includes(href) && captures[0].text.includes(href));
    }
    await saved.verify();
  });
});

describe('Case delivery', () => {
  test('practice signing capture keeps both named signers on one approved package', {
    skip: process.env.JAMBO_WORKER_PRACTICE_SIGNING_PAIR !== '1',
  }, async t => {
    const { createPracticeSigningRequestCapture } = await import('../../web/tests/database/case-notification-runtime.mjs');
    t.mock.method(globalThis, 'fetch', () => assert.fail('Practice signing capture cannot make an outbound request'));
    const origin = 'https://portal.example.invalid';
    const taxFilingCaseId = randomUUID(), returnVersionId = randomUUID(), reviewRevision = 3;
    const protectedPath = `/dashboard?practiceReturn=${taxFilingCaseId}&returnVersionId=${returnVersionId}&reviewRevision=${reviewRevision}`;
    const approval = { taxFilingCaseId, approvalEventId: randomUUID(), returnVersionId, reviewRevision,
      form8879ArtifactVersionId: randomUUID(), protectedPath, deliveryMode: 'capture-only' };
    const signers = ['en', 'sw'].map((locale, index) => ({
      saved: { ...approval, id: randomUUID(), recipientUserId: `fictional-signer-${index + 1}`,
        taxpayerSubjectId: randomUUID(), signerGrantId: randomUUID(), signerGrantRevision: index + 1,
        identityInputRevision: 2, identitySubjectRevision: 3, membershipRevision: index + 1, locale },
      recipientEmail: `signer-${index + 1}@example.invalid`,
    }));
    const [primary, spouse] = signers;
    const publication = signer => ({ ...signer.saved, recipientEmail: signer.recipientEmail });
    const admitted = new Map(signers.map(signer => [signer.saved.id, publication(signer)]));
    const invite = (signer, readCurrent = async () => admitted.get(signer.saved.id) ?? null) =>
      createPracticeSigningRequestCapture({ saved: signer.saved, origin, sentAt: new Date('2026-12-16T20:00:00Z'), readCurrent });

    const crossed = invite(primary, async () => publication(spouse));
    await assert.rejects(() => crossed.capture(), /exact saved request/);
    assert.equal(crossed.count, 0);
    let reads = 0;
    const changedPackage = invite(primary, async () => ++reads === 1 ? publication(primary)
      : { ...publication(primary), form8879ArtifactVersionId: randomUUID() });
    await assert.rejects(() => changedPackage.capture(), /changed while its message was rendering/);
    assert.equal(changedPackage.count, 0);

    for (const signer of signers) {
      const invitation = invite(signer);
      const [captured, replay] = await Promise.all([invitation.capture(), invitation.capture()]);
      const { id, locale } = signer.saved;
      assert.deepEqual(captured, { eventId: id, href: `${origin}/${locale}${protectedPath}`, liveMail: false });
      assert.equal(replay, captured);
      assert.equal(await invitation.capture(), captured);
      assert.equal(invitation.count, 1);
    }

    let spouseReads = 0;
    const withdrawn = invite(spouse, async () => {
      if (++spouseReads === 2) admitted.delete(spouse.saved.id);
      return admitted.get(spouse.saved.id) ?? null;
    });
    assert.equal(await withdrawn.capture(), null);
    assert.equal(spouseReads, 2);
    assert.equal(withdrawn.count, 0);
    assert.equal(admitted.get(primary.saved.id).recipientUserId, primary.saved.recipientUserId);
  });

  const key = Buffer.alloc(32, 31), now = new Date('2030-01-01T00:00:00Z');
  const base = { id: '11111111-1111-4111-8111-111111111111', kind: 'case-reply', ticketId: null,
    taxFilingCaseId: '22222222-2222-4222-8222-222222222222', caseMessageId: '33333333-3333-4333-8333-333333333333',
    requesterUserId: 'synthetic-client', requesterGuestId: null, membershipRevision: 3,
    recipientEmail: 'synthetic+client@example.invalid', locale: 'sw', origin: 'https://example.invalid',
    challengeGeneration: null, expiresAt: new Date('2030-01-02T00:00:00Z'), state: 'sending', attempts: 1, revision: 2,
    attemptToken: '44444444-4444-4444-8444-444444444444', leaseExpiresAt: new Date('2030-01-01T00:01:00Z'), replayCount: 0 };
  base.sourceId = caseReplySourceId(base.caseMessageId, base.requesterUserId);
  const action = `${base.origin}/${base.locale}/account/tax-filing-cases/${base.taxFilingCaseId}/conversation`;
  const payload = { subject: 'Synthetic case reply', html: `<p>Private message</p><a href="${action}">Open</a>`, text: `Private message\n${action}` };
  base.casePayloadHash = hashCaseReply(payload);
  base.encryptedPayload = encryptCaseReply(payload, base, key);
  function fixture(changes = {}) {
    let record = { ...base, ...changes }, eligibility = async () => null, send = async () => 'synthetic-provider';
    const calls = { sent: [], skipped: [], failed: [], logs: [], eligibility: 0 };
    const process = createDeliveryProcessor({ origin: base.origin, deliveryKey: key, now: () => now,
      repository: { async claim() { return record; }, async eligibility() { calls.eligibility++; return eligibility(); },
        async accepted() { record = null; return true; }, async skipped(_record, reason) { calls.skipped.push(reason); record = null; return true; },
        async failed(_record, code, terminal) { calls.failed.push({ code, terminal }); return true; } },
      async send(message, signal) { calls.sent.push(message); return send(message, signal); }, log(value) { calls.logs.push(value); } });
    return { process, calls, setEligibility(value) { eligibility = value; }, setSend(value) { send = value; } };
  }

  test('case worker sends authenticated snapshot and accepted acknowledgement retry cannot resend', async () => {
    const f = fixture();
    const requests = [];
    f.setSend(createZeptoMailSender(readZeptoMailSettings({
      ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email', ZEPTOMAIL_SEND_TOKEN: 'synthetic-key',
      ZEPTOMAIL_FROM_ADDRESS: 'worker@example.invalid', ZEPTOMAIL_REPLY_TO_ADDRESS: 'replies@example.invalid',
    }), async (_, init) => {
      requests.push(JSON.parse(init.body));
      return Response.json({ data: [{ code: 'EM_104' }], request_id: 'req-case-fixture' });
    }));
    assert.equal((await f.process(base.id)).state, 'accepted');
    assert.equal((await f.process(base.id)).state, 'already-terminal');
    assert.deepEqual(f.calls.sent, [{ to: base.recipientEmail, ...payload, clientReference: base.id, omitReplyTo: false,
      replyToAddress: 'taxfilings@jambofinance.com', caseDeliveryId: base.id }]);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].from, { address: 'worker@example.invalid' });
    assert.deepEqual(requests[0].reply_to, [{ address: 'taxfilings@jambofinance.com' }]);
    assert.equal(requests[0].client_reference, base.id);
    assert.deepEqual(requests[0].mime_headers, { 'X-Jambo-Finance-Delivery-ID': base.id });
    assert.equal(f.calls.eligibility, 2);
    const logs = JSON.stringify(f.calls.logs);
    for (const privateValue of [base.recipientEmail, 'Private message', base.taxFilingCaseId, base.encryptedPayload, 'synthetic-provider']) assert.ok(!logs.includes(privateValue));
  });

  test('case recipient revocation after snapshot preparation cancels before the external handoff', async () => {
    const f = fixture(); let checks = 0;
    f.setEligibility(async () => ++checks === 1 ? null : 'revoked');
    assert.equal((await f.process(base.id)).reason, 'revoked');
    assert.equal(f.calls.sent.length, 0);
  });

  test('expired or differently bound case payload never reaches the sender', async () => {
    const expired = fixture({ expiresAt: new Date('2029-12-31T23:59:59Z') });
    assert.equal((await expired.process(base.id)).reason, 'expired');
    assert.equal(expired.calls.sent.length, 0);
    for (const update of [{ membershipRevision: 4 }, { requesterUserId: 'another-client' }, { caseMessageId: '55555555-5555-4555-8555-555555555555' }]) {
      const f = fixture(update);
      await assert.rejects(f.process(base.id), /requires retry or review/);
      assert.deepEqual(f.calls.failed, [{ code: 'payload-invalid', terminal: true }]);
      assert.equal(f.calls.sent.length, 0);
    }
  });

  test('ambiguous case transport failure holds the delivery for review', async () => {
    const f = fixture(); f.setSend(async () => { throw new Error('Synthetic acceptance timeout'); });
    assert.equal((await f.process(base.id)).state, 'failed');
    assert.deepEqual(f.calls.failed, [{ code: 'transport-failed', terminal: true }]);
    assert.ok(!f.calls.logs.some(value => value.state === 'accepted'));
  });

  test('case eligibility checks current message, client generation and verified address without a browser session', async () => {
    const queries = [], row = { revision: 3, revoked_at: null, email: base.recipientEmail, email_verified: true, databaseNow: now };
    const repo = new PostgresDeliveryRepository({ async query(sql, values) { queries.push({ sql, values }); return { rows: [row] }; } });
    assert.equal(await repo.eligibility(base), null);
    assert.deepEqual(queries[0].values, [base.taxFilingCaseId, base.caseMessageId, base.requesterUserId]);
    assert.ok(queries[0].sql.includes('m.tax_filing_case_id=$1 AND m.id=$2'));
    assert.ok(!queries[0].sql.includes('session'));
    assert.ok(!queries[0].sql.includes('staff_access'));
    row.revision = 4; assert.equal(await repo.eligibility(base), 'revoked');
    row.revision = 3; row.revoked_at = now; assert.equal(await repo.eligibility(base), 'revoked');
    row.revoked_at = null; row.email_verified = false; assert.equal(await repo.eligibility(base), 'recipient-unavailable');
    row.email_verified = true; row.email = 'changed@example.invalid'; assert.equal(await repo.eligibility(base), 'recipient-unavailable');
  });

  test('case source absence and malformed correlations cannot fall through to General notice eligibility', async () => {
    let queries = 0;
    const repo = new PostgresDeliveryRepository({ async query() { queries++; return { rows: [] }; } });
    assert.equal(await repo.eligibility(base), 'source-unavailable');
    assert.equal(await repo.eligibility({ ...base, taxFilingCaseId: null }), 'source-unavailable');
    assert.equal(queries, 1);
  });

  test('expired failed case payload is scrubbed on recovery without reopening the failed record', async () => {
    const queries = []; let released = false;
    const row = { ...base, state: 'failed', encryptedPayload: base.encryptedPayload,
      expiresAt: new Date('2029-12-31T23:59:59Z'), databaseNow: now };
    const client = { async query(sql) { queries.push(sql); return { rows: sql.includes('FROM mail_delivery') ? [row] : [], rowCount: 1 }; }, release() { released = true; } };
    const repo = new PostgresDeliveryRepository({ async connect() { return client; } });
    assert.equal(await repo.claim(base.id), null);
    assert.ok(queries.some(sql => sql.includes("payload_purge_reason='expired'")));
    assert.ok(!queries.some(sql => sql.includes("state='sending'")));
    assert.equal(queries.at(-1), 'COMMIT');
    assert.equal(released, true);
  });

  test('case acceptance and skip metadata purge ciphertext under the guarded attempt token', async () => {
    const calls = [], repo = new PostgresDeliveryRepository({ async query(sql, values) { calls.push({ sql, values }); return { rowCount: 1 }; } });
    assert.equal(await repo.accepted(base, 'synthetic-provider'), true);
    assert.equal(await repo.skipped(base, 'revoked'), true);
    for (const call of calls) {
      assert.ok(call.sql.includes('encrypted_payload=NULL'));
      assert.ok(call.sql.includes("kind IN ('proof-code','case-reply')"));
      assert.ok(call.sql.includes("state='sending' AND attempt_token=$2"));
    }
  });


  test('case recovery scrubs bounded expired payloads even when delayed cleanup jobs no longer exist', async () => {
    const calls = [], repo = new PostgresDeliveryRepository({ async query(sql, values) { calls.push({ sql, values }); return { rows: [{ id: base.id }] }; } });
    assert.equal(await repo.purgeExpiredCasePayloads(100), 1);
    assert.deepEqual(calls[0].values, [100]);
    assert.ok(calls[0].sql.includes("kind='case-reply' AND encrypted_payload IS NOT NULL"));
    assert.ok(calls[0].sql.includes('expires_at<=clock_timestamp()'));
    assert.ok(calls[0].sql.includes('FOR UPDATE SKIP LOCKED LIMIT $1'));
    assert.ok(!calls[0].sql.includes('application_jobs'));
    await assert.rejects(repo.purgeExpiredCasePayloads(101));
    await assert.rejects(repo.purgeExpiredCasePayloads(0));
  });


  test('database expiry blocks case send when the worker clock lags behind database time', async () => {
    const row = { revision: base.membershipRevision, revoked_at: null, email: base.recipientEmail,
      email_verified: true, databaseNow: new Date('2030-01-03T00:00:00Z') };
    const queries = [], repo = new PostgresDeliveryRepository({ async query(sql) { queries.push(sql); return { rows: [row] }; } });
    const f = fixture();
    f.setEligibility(() => repo.eligibility(base));
    assert.equal((await f.process(base.id)).reason, 'expired');
    assert.equal(f.calls.sent.length, 0);
    assert.ok(queries[0].includes('clock_timestamp() AS "databaseNow"'));
    row.databaseNow = new Date('invalid');
    await assert.rejects(repo.eligibility(base), /Database case time/);
  });
});

describe('Case outbound references', () => {
  const scope = { mailbox: 'taxfilings', folder: 'INBOX' };
  const profileId = 'zeptomail-provider-export-v1';
  const parent = '<case-original@bounce-zem.jambofinance.com>';
  const originalExpiry = new Date('2030-01-02T00:00:00Z');
  const accepted = { deliveryId: base.id, providerMessageId: 'zeptomail:req-worker-fixture',
    recipientEmail: 'synthetic+client@example.invalid', expiresAt: originalExpiry };
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const copyRecord = row => ({ ...row, expiresAt: new Date(row.expiresAt) });
  const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
  };
  function original(delivery = accepted, changes = {}) {
    const headers = { Date: 'Tue, 01 Jan 2030 00:00:00 +0000', 'Message-ID': parent,
      From: 'accounts@jambofinance.com', To: delivery.recipientEmail,
      'Reply-To': 'taxfilings@jambofinance.com', 'X-Jambo-Finance-Delivery-ID': delivery.deliveryId,
      'MIME-Version': '1.0', 'Content-Type': 'text/plain; charset=utf-8', ...changes };
    return Buffer.from(Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')
      + '\r\n\r\nSynthetic original email. No customer or tax data.\r\n');
  }
  function captureFixture({ state = { rows: [], blobs: new Map() }, delivery = accepted, bytes = original(delivery), source } = {}) {
    const calls = { read: 0, source: 0, preserve: 0, restore: 0, record: 0, lookup: 0 };
    const behavior = {};
    const repository = {
      async readAccepted(id, signal) {
        calls.read++; assert.equal(id, delivery.deliveryId); assert.ok(signal);
        return behavior.read ? behavior.read(id, signal) : copyRecord(delivery);
      },
      async record(row, signal) {
        calls.record++; assert.ok(signal);
        if (behavior.record) return behavior.record(row, signal);
        const existing = state.rows.find(value => value.mailbox === row.mailbox && value.deliveryId === row.deliveryId);
        if (existing) assert.equal(existing.rawSha256, row.rawSha256, 'conflicting originals cannot replace the first receipt');
        else state.rows.push(copyRecord(row));
        return copyRecord(existing ?? row);
      },
      async lookup(input, signal) {
        calls.lookup++; assert.ok(signal);
        return behavior.lookup ? behavior.lookup(input, signal)
          : state.rows.filter(row => row.mailbox === input.mailbox && row.messageId === input.parent).map(copyRecord);
      },
    };
    const custody = {
      async preserveRaw(input, signal) {
        calls.preserve++; assert.ok(signal); assert.equal(input.mailbox, scope.mailbox);
        if (behavior.preserve) return behavior.preserve(input, signal);
        const receipt = { storeId: 'case-raw', objectKey: `mail/raw/${scope.mailbox}/${input.sha256}`,
          objectVersion: 'version-1', byteCount: input.bytes.length, sha256: input.sha256 };
        state.blobs.set(receipt.objectKey, Buffer.from(input.bytes));
        return receipt;
      },
      async restoreRaw(receipt, signal) {
        calls.restore++; assert.ok(signal);
        if (behavior.restore) return behavior.restore(receipt, signal);
        assert.equal(receipt.objectVersion, 'version-1');
        const saved = state.blobs.get(receipt.objectKey);
        if (!saved) throw new Error('Synthetic missing original');
        return Buffer.from(saved);
      },
    };
    const options = { scope, fromAddress: 'accounts@jambofinance.com', sourceProfileId: profileId,
      repository, custody, source: source ?? { profileId, async readOriginal(row, signal) {
        calls.source++; assert.ok(signal);
        return behavior.source ? behavior.source(row, signal) : { bytes: Buffer.from(bytes), sha256: digest(bytes) };
      } } };
    return { state, calls, behavior, options, create: () => createCaseOutboundReferenceCapture(options) };
  }
  async function withPrivateExport(work) {
    const directoryRoot = fileURLToPath(new URL('../../../docs/output/.tmp/', import.meta.url));
    await mkdir(directoryRoot, { recursive: true });
    const directory = await mkdtemp(join(directoryRoot, 'case-reference-export-'));
    await chmod(directory, 0o700);
    const bytes = original(), paths = { eml: join(directory, `${accepted.deliveryId}.eml`),
      manifest: join(directory, `${accepted.deliveryId}.json`) };
    const manifest = { deliveryId: accepted.deliveryId, providerMessageId: accepted.providerMessageId, sha256: digest(bytes) };
    try {
      await writeFile(paths.eml, bytes, { mode: 0o600 });
      await writeFile(paths.manifest, JSON.stringify(manifest), { mode: 0o600 });
      return await work({ directory, bytes, paths, manifest });
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  test('a private provider export captures exact MIME and a fresh factory restores the persisted reference', async () => {
    await withPrivateExport(async ({ directory, bytes }) => {
      const source = createCaseProviderExportSource({ directory, profileId });
      const f = captureFixture({ source });
      const inspected = await inspectCaseOutboundMime(bytes, { deliveryId: accepted.deliveryId,
        fromAddress: f.options.fromAddress, recipientEmail: accepted.recipientEmail, replyToAddress: 'taxfilings@jambofinance.com' });
      const expected = { kind: 'delivered-rfc', mailbox: scope.mailbox, messageId: parent,
        rawSha256: inspected.rawSha256, deliveryId: accepted.deliveryId,
        recipientEmail: accepted.recipientEmail, expiresAt: originalExpiry };
      assert.deepEqual(await f.create().captureDelivery(accepted.deliveryId), expected);
      assert.deepEqual(await f.create().captureDelivery(accepted.deliveryId), expected);
      assert.equal(f.state.rows.length, 1);
      assert.equal(f.state.blobs.size, 1);
      assert.deepEqual(await f.create().lookup({ mailbox: scope.mailbox, parent }), [expected]);
      assert.deepEqual([...f.state.blobs.values()][0], bytes);
      assert.equal(f.calls.record, 2);
    });
  });

  test('wrong, duplicate and non-RFC outbound identity headers never reach custody or the index', async () => {
    const cases = [
      original(accepted, { To: 'another@example.invalid' }),
      original(accepted, { From: 'another@jambofinance.com' }),
      original(accepted, { 'Reply-To': 'accounts@jambofinance.com' }),
      original(accepted, { 'X-Jambo-Finance-Delivery-ID': '22222222-2222-4222-8222-222222222222' }),
      original(accepted, { 'Message-ID': 'zeptomail:req-worker-fixture' }),
      Buffer.from(original().toString().replace('From:', `Message-ID: ${parent}\r\nFrom:`)),
      original(accepted, { 'In-Reply-To': '<customer@sender.example>' }),
    ];
    for (const bytes of cases) {
      const f = captureFixture({ bytes });
      await assert.rejects(f.create().captureDelivery(accepted.deliveryId), /CASE_OUTBOUND_REFERENCE_MIME/);
      assert.equal(f.calls.preserve, 0);
      assert.equal(f.calls.record, 0);
    }
  });

  test('unaccepted deliveries and mismatched source hashes stop before preservation', async () => {
    const absent = captureFixture(); absent.behavior.read = async () => null;
    await assert.rejects(absent.create().captureDelivery(accepted.deliveryId), /NOT_ACCEPTED/);
    assert.deepEqual([absent.calls.source, absent.calls.preserve, absent.calls.record], [0, 0, 0]);
    const stale = captureFixture();
    stale.behavior.source = async () => ({ bytes: original(), sha256: 'a'.repeat(64) });
    await assert.rejects(stale.create().captureDelivery(accepted.deliveryId), /SOURCE/);
    assert.equal(stale.calls.preserve, 0);
    assert.equal(stale.calls.record, 0);
  });

  test('source Date mutation cannot extend the accepted delivery expiry', async () => {
    const f = captureFixture();
    f.behavior.source = async row => {
      row.expiresAt.setUTCFullYear(2099);
      return { bytes: original(), sha256: digest(original()) };
    };
    const result = await f.create().captureDelivery(accepted.deliveryId);
    assert.equal(result.expiresAt.getTime(), originalExpiry.getTime());
    assert.equal(f.state.rows[0].expiresAt.getTime(), originalExpiry.getTime());
    assert.equal(accepted.expiresAt.getUTCFullYear(), 2030);
    const changed = captureFixture();
    changed.behavior.record = async row => ({ ...row, expiresAt: new Date('2099-01-01T00:00:00Z') });
    await assert.rejects(changed.create().captureDelivery(accepted.deliveryId), /INDEX/);
  });

  test('failed capture retries independently and never resends accepted Case mail', async () => {
    const caseId = '22222222-2222-4222-8222-222222222222';
    const action = `${base.origin}/${base.locale}/account/tax-filing-cases/${caseId}/conversation`;
    const payload = { subject: 'Synthetic Case notice', text: `Synthetic Case message\n${action}`,
      html: `<p>Synthetic Case message</p><a href="${action}">Open</a>` };
    const record = { ...base, kind: 'case-reply', ticketId: null, recipientEmail: accepted.recipientEmail,
      taxFilingCaseId: caseId, caseMessageId: '33333333-3333-4333-8333-333333333333',
      membershipRevision: 3, expiresAt: originalExpiry, casePayloadHash: hashCaseReply(payload) };
    record.sourceId = caseReplySourceId(record.caseMessageId, record.requesterUserId);
    record.encryptedPayload = encryptCaseReply(payload, record, key);
    const outgoing = fixture(record), submitted = captureZeptoMail(outgoing);
    assert.equal((await outgoing.process(record.id)).state, 'accepted');
    const f = captureFixture();
    f.behavior.preserve = async () => { throw new Error('Synthetic storage outage'); };
    await assert.rejects(f.create().captureDelivery(record.id));
    assert.equal(f.state.rows.length, 0);
    f.behavior.preserve = undefined;
    assert.equal((await f.create().captureDelivery(record.id)).messageId, parent);
    assert.equal((await outgoing.process(record.id)).state, 'already-terminal');
    assert.equal(submitted.length, 1);
    assert.equal(outgoing.calls.accepted.length, 1);
    assert.equal(outgoing.calls.failed.length, 0);
  });

  test('exact custody readback is required before recording and on every lookup', async () => {
    const f = captureFixture();
    f.behavior.restore = async () => Buffer.from('Synthetic corrupt storage bytes');
    await assert.rejects(f.create().captureDelivery(accepted.deliveryId), /CUSTODY/);
    assert.equal(f.calls.record, 0);
    f.behavior.restore = undefined;
    await f.create().captureDelivery(accepted.deliveryId);
    f.state.blobs.set(f.state.rows[0].rawObjectKey, Buffer.from('Synthetic changed original'));
    await assert.rejects(f.create().lookup({ mailbox: scope.mailbox, parent }), /CUSTODY/);
  });

  test('lookup preserves two real references and refuses malformed or excessive ambiguity', async () => {
    const first = captureFixture(); await first.create().captureDelivery(accepted.deliveryId);
    const secondDelivery = { ...accepted, deliveryId: '22222222-2222-4222-8222-222222222222', providerMessageId: 'zeptomail:req-second' };
    const second = captureFixture({ state: first.state, delivery: secondDelivery });
    await second.create().captureDelivery(secondDelivery.deliveryId);
    const references = await first.create().lookup({ mailbox: scope.mailbox, parent });
    assert.deepEqual(references.map(value => value.deliveryId), [accepted.deliveryId, secondDelivery.deliveryId]);
    const valid = copyRecord(first.state.rows[1]);
    first.state.rows[1].recipientEmail = 'Malformed Address';
    await assert.rejects(first.create().lookup({ mailbox: scope.mailbox, parent }), /INDEX/);
    first.state.rows[1] = valid;
    first.state.rows.push({ ...valid, deliveryId: '33333333-3333-4333-8333-333333333333' });
    await assert.rejects(first.create().lookup({ mailbox: scope.mailbox, parent }), /INDEX/);
  });

  test('lookup rejects wrong scope, profile and pinned object version', async () => {
    const f = captureFixture(); await f.create().captureDelivery(accepted.deliveryId);
    assert.deepEqual(await f.create().lookup({ mailbox: 'another-scope', parent }), []);
    assert.deepEqual(await f.create().lookup({ mailbox: scope.mailbox, parent: accepted.providerMessageId }), []);
    const row = f.state.rows[0];
    row.sourceProfileId = 'another-profile';
    await assert.rejects(f.create().lookup({ mailbox: scope.mailbox, parent }), /INDEX/);
    row.sourceProfileId = profileId; row.rawObjectVersion = 'wrong-version';
    await assert.rejects(f.create().lookup({ mailbox: scope.mailbox, parent }));
  });

  test('aborting a stalled source or restore rejects promptly and late results cannot record', { timeout: 3000 }, async () => {
    for (const phase of ['source', 'restore']) {
      const f = captureFixture(), started = deferred(), late = deferred(), controller = new AbortController();
      f.behavior[phase] = async () => { started.resolve(); return late.promise; };
      const pending = f.create().captureDelivery(accepted.deliveryId, controller.signal);
      await started.promise;
      const stoppedAt = performance.now(); controller.abort();
      await assert.rejects(pending, /ABORTED/);
      assert.ok(performance.now() - stoppedAt < 1000);
      late.resolve(phase === 'source' ? { bytes: original(), sha256: digest(original()) } : original());
      await delay(0);
      assert.equal(f.calls.record, 0);
      if (phase === 'source') assert.equal(f.calls.preserve, 0);
    }
  });

  test('aborting a stalled lookup restore cannot return a late reference', { timeout: 3000 }, async () => {
    const f = captureFixture(); await f.create().captureDelivery(accepted.deliveryId);
    const started = deferred(), late = deferred(), controller = new AbortController();
    f.behavior.restore = async () => { started.resolve(); return late.promise; };
    const pending = f.create().lookup({ mailbox: scope.mailbox, parent }, controller.signal);
    await started.promise; controller.abort();
    await assert.rejects(pending, /ABORTED/);
    late.resolve(original()); await delay(0);
    assert.equal(f.state.rows.length, 1);
    assert.equal(f.calls.record, 1);
  });

  test('private export permissions, symlinks and manifest binding are enforced', async () => {
    const faults = [
      async ({ directory }) => chmod(directory, 0o755),
      async ({ paths }) => chmod(paths.eml, 0o644),
      async ({ paths }) => chmod(paths.manifest, 0o644),
      async ({ paths, bytes }) => { await writeFile(`${paths.eml}.target`, bytes, { mode: 0o600 });
        await rm(paths.eml); await symlink(`${paths.eml}.target`, paths.eml); },
      async ({ paths, manifest }) => writeFile(paths.manifest, JSON.stringify({ ...manifest, sha256: 'a'.repeat(64) })),
      async ({ paths, manifest }) => writeFile(paths.manifest, JSON.stringify({ ...manifest, providerMessageId: 'zeptomail:another-receipt' })),
      async ({ paths, manifest }) => writeFile(paths.manifest, JSON.stringify({ ...manifest, deliveryId: '22222222-2222-4222-8222-222222222222' })),
    ];
    for (const fault of faults) await withPrivateExport(async input => {
      await fault(input);
      const source = createCaseProviderExportSource({ directory: input.directory, profileId });
      await assert.rejects(source.readOriginal(copyRecord(accepted), new AbortController().signal), /SOURCE/);
    });
    await withPrivateExport(async ({ directory }) => {
      const link = `${directory}-link`;
      try {
        await symlink(directory, link);
        const source = createCaseProviderExportSource({ directory: link, profileId });
        await assert.rejects(source.readOriginal(copyRecord(accepted), new AbortController().signal), /SOURCE/);
      } finally { await rm(link, { force: true }); }
    });
  });

  function providerRecord(changes = {}) {
    return { ...accepted, evidenceKind: 'zeptomail-api-rfc', mailbox: scope.mailbox, messageId: parent,
      sourceProfileId: profileId, providerEmailReference: parent.slice(1, -1), mailAgentKey: 'synthetic-agent',
      fromAddress: 'accounts@jambofinance.com', processedAt: new Date('2030-01-01T00:00:01Z'),
      deliveredAt: new Date('2030-01-01T00:00:02Z'), acceptedAt: new Date('2030-01-01T00:00:03Z'),
      createdAt: new Date('2030-01-01T00:00:00Z'), ...changes };
  }
  function providerRow(record = providerRecord(), changes = {}) {
    return { mailbox: record.mailbox, delivery_id: record.deliveryId, provider_message_id: record.providerMessageId,
      recipient_email: record.recipientEmail, expires_at: record.expiresAt, internet_message_id: record.messageId,
      raw_sha256: null, raw_store_id: null, raw_object_key: null, raw_object_version: null, raw_byte_count: null,
      source_profile_id: record.sourceProfileId, evidence_kind: record.evidenceKind,
      provider_email_reference: record.providerEmailReference, provider_mailagent_key: record.mailAgentKey,
      provider_from_address: record.fromAddress, provider_processed_at: record.processedAt,
      provider_delivered_at: record.deliveredAt, delivery_accepted_at: record.acceptedAt,
      delivery_created_at: record.createdAt, delivery_matches: true, ...changes };
  }
  async function providerRepositoryFixture(changes = {}) {
    const { createCaseOutboundReferenceRepository } = await import('../dist/case-outbound-reference-repository.js');
    const calls = [], state = { rows: [], opens: 0, closes: 0, lostCommit: false, rejectFinal: false, ...changes };
    const delivery = providerRecord();
    const query = async (text, values = []) => {
      calls.push({ text, values });
      let rows = [];
      if (text.startsWith('INSERT INTO')) {
        if (!state.rows.length) state.rows.push(providerRow(providerRecord({
          deliveryId: values[1], providerMessageId: values[2], recipientEmail: values[3], expiresAt: values[4],
          messageId: values[5], sourceProfileId: values[6], providerEmailReference: values[7], mailAgentKey: values[8],
          fromAddress: values[9], processedAt: values[10], deliveredAt: values[11], acceptedAt: values[12], createdAt: values[13],
        })));
      } else if (text.startsWith('SELECT id FROM public.mail_delivery')) rows = state.rejectFinal ? [] : [{ id: accepted.deliveryId }];
      else if (text.includes(' AS database_now')) rows = state.inventory ?? [{ id: delivery.deliveryId,
        provider_message_id: delivery.providerMessageId, recipient_email: delivery.recipientEmail, expires_at: delivery.expiresAt,
        accepted_at: delivery.acceptedAt, created_at: delivery.createdAt, database_now: new Date('2030-01-01T00:00:04Z') }];
      else if (text.includes('SELECT DISTINCT raw_store_id')) rows = [];
      else if (text.includes('FROM public.tax_filing_case_email_reference')) rows = state.rows;
      if (text === 'COMMIT' && state.lostCommit) { state.lostCommit = false; throw new Error('Synthetic lost COMMIT acknowledgement'); }
      return { rows, rowCount: rows.length };
    };
    const repository = createCaseOutboundReferenceRepository({ scope, sourceProfileId: profileId,
      activationSince: new Date('2029-12-31T00:00:00Z'), async openConnection() {
        state.opens++; return { query, async close() { state.closes++; } };
      } });
    return { repository, calls, state, query };
  }

  test('provider references retain real metadata without masquerading as original MIME', async () => {
    const f = await providerRepositoryFixture(), input = providerRecord();
    assert.deepEqual(await f.repository.recordProvider(input), input);
    assert.deepEqual(await f.repository.lookupReferences({ mailbox: scope.mailbox, parent }), [input]);
    assert.equal(await f.repository.lookupRawReceipt({ mailbox: scope.mailbox, sha256: 'a'.repeat(64) }), null);
    await assert.rejects(f.repository.lookup({ mailbox: scope.mailbox, parent }));
    const stored = f.state.rows[0];
    for (const key of ['raw_sha256', 'raw_store_id', 'raw_object_key', 'raw_object_version', 'raw_byte_count']) assert.equal(stored[key], null);
    const lock = f.calls.findIndex(call => call.text.includes('pg_advisory_xact_lock'));
    const write = f.calls.findIndex(call => call.text.startsWith('INSERT INTO'));
    assert.ok(lock >= 0 && lock < write);
    assert.deepEqual(f.calls[lock].values, ['case-email:taxfilings']);
    assert.equal(f.state.opens, f.state.closes);
  });

  test('invalid provider metadata is refused before opening a connection', async () => {
    for (const changes of [{ evidenceKind: 'delivered-rfc' }, { providerEmailReference: 'wrong@example.invalid' },
      { messageId: null }, { fromAddress: null }, { fromAddress: 'Bad@EXAMPLE.INVALID' }, { mailAgentKey: '' },
      { rawSha256: 'a'.repeat(64) }, { deliveredAt: null }, { processedAt: new Date(NaN) },
      { deliveredAt: new Date('2029-01-01T00:00:00Z') }, { acceptedAt: new Date('2029-01-01T00:00:00Z') },
      { expiresAt: new Date('2030-01-01T00:00:03Z') }]) {
      const f = await providerRepositoryFixture();
      await assert.rejects(f.repository.recordProvider(providerRecord(changes)));
      assert.equal(f.state.opens, 0);
    }
  });

  test('provider exact retry survives lost acknowledgement and final accepted-row recheck is mandatory', async () => {
    const f = await providerRepositoryFixture({ lostCommit: true }), input = providerRecord();
    await assert.rejects(f.repository.recordProvider(input));
    assert.deepEqual(await f.repository.recordProvider(input), input);
    assert.equal(f.state.rows.length, 1);
    await assert.rejects(f.repository.recordProvider(providerRecord({ deliveredAt: new Date('2030-01-01T00:00:05Z') })));
    f.state.rejectFinal = true;
    await assert.rejects(f.repository.recordProvider(input));
    const recheck = f.calls.find(call => call.text.startsWith('SELECT id FROM public.mail_delivery'));
    assert.ok(recheck.text.includes('expires_at>clock_timestamp()'));
    assert.ok(recheck.text.includes('accepted_at=$5::timestamptz AND created_at=$6::timestamptz'));
    assert.deepEqual(recheck.values.slice(4, 6), [input.acceptedAt, input.createdAt]);
    assert.equal(f.state.opens, f.state.closes);
  });

  test('mixed MIME and provider references preserve ambiguity and reject a malformed second candidate', async () => {
    const mime = { ...providerRow(), evidence_kind: 'delivered-rfc',
      delivery_id: '77777777-7777-4777-8777-777777777777', raw_sha256: 'a'.repeat(64), raw_store_id: 'case-raw',
      raw_object_key: 'mail/raw/taxfilings/' + 'a'.repeat(64), raw_object_version: 'version-1', raw_byte_count: 100,
      provider_email_reference: null, provider_mailagent_key: null, provider_from_address: null,
      provider_processed_at: null, provider_delivered_at: null, delivery_accepted_at: null, delivery_created_at: null };
    const f = await providerRepositoryFixture({ rows: [providerRow(), mime] });
    const found = await f.repository.lookupReferences({ mailbox: scope.mailbox, parent });
    assert.equal(found.length, 2); assert.equal(found[0].evidenceKind, 'zeptomail-api-rfc');
    assert.equal('evidenceKind' in found[1], false);
    mime.source_profile_id = 'wrong-profile';
    await assert.rejects(f.repository.lookupReferences({ mailbox: scope.mailbox, parent }));
  });

  test('transaction-owned provider lookup uses only the supplied query and never opens or settles another transaction', async () => {
    const f = await providerRepositoryFixture({ rows: [providerRow()] });
    assert.deepEqual(await f.repository.lookupReferencesInTransaction({ mailbox: scope.mailbox, parent }, f.query), [providerRecord()]);
    assert.equal(f.state.opens, 0); assert.equal(f.state.closes, 0); assert.equal(f.calls.length, 1);
    assert.ok(f.calls[0].text.includes('LEFT JOIN public.mail_delivery'));
    assert.ok(f.calls[0].text.includes('m.accepted_at=r.delivery_accepted_at'));
    const controller = new AbortController(); controller.abort();
    await assert.rejects(f.repository.lookupReferencesInTransaction({ mailbox: scope.mailbox, parent }, f.query, controller.signal));
    assert.equal(f.calls.length, 1);
  });

  test('provider discovery binds a bounded activation window, current expiry and stable keyset', async () => {
    const f = await providerRepositoryFixture(), since = new Date('2030-01-01T00:00:00Z');
    const after = { acceptedAt: new Date('2030-01-01T00:00:02Z'), id: accepted.deliveryId };
    const found = await f.repository.listMissingAccepted({ since, after, limit: 25 });
    assert.equal(found.length, 1); assert.deepEqual(found[0].acceptedAt, providerRecord().acceptedAt);
    assert.deepEqual(await f.repository.readAcceptedProvider(accepted.deliveryId), found[0]);
    const discovery = f.calls.find(call => call.text.startsWith('SELECT m.id'));
    assert.deepEqual(discovery.values, [scope.mailbox, since, after.acceptedAt, after.id, 25]);
    for (const guard of ["m.kind='case-reply'", "m.state='accepted'", 'm.expires_at>clock_timestamp()',
      '(m.accepted_at,m.id)>', 'NOT EXISTS', 'ORDER BY m.accepted_at,m.id LIMIT $5']) assert.ok(discovery.text.includes(guard));
    for (const bad of [{ since, limit: 0 }, { since, limit: 101 }, { since: new Date(NaN), limit: 1 },
      { since: new Date('2029-01-01T00:00:00Z'), limit: 1 }, { since, after: { ...after, id: 'bad' }, limit: 1 }]) {
      await assert.rejects(f.repository.listMissingAccepted(bad));
    }
    assert.equal(f.state.opens, f.state.closes);
  });

  test('native reference SQL preserves accepted mail, exact retries, conflicts and restricted authority',
    { skip: !process.env.JAMBO_CASE_REFERENCE_TEST_SOCKET }, async () => {
      const socket = process.env.JAMBO_CASE_REFERENCE_TEST_SOCKET;
      assert.match(socket, /^\/private\/tmp\/jambo-case-reference-fixture-[a-z0-9]+$/);
      const { default: { Client } } = await import('pg');
      const { createRequire } = await import('node:module');
      const { createCaseOutboundReferenceRepository } = await import('../dist/case-outbound-reference-repository.js');
      const { createCaseMailboxRecords } = await import('@jambo-finance/case-mailbox/records');
      const { mailDelivery } = await import('@jambo-finance/mail/delivery-schema');
      const mailRequire = createRequire(new URL('../../../packages/mail/package.json', import.meta.url));
      const webRequire = createRequire(new URL('../../web/package.json', import.meta.url));
      const ts = mailRequire('typescript');
      const { generateDrizzleJson, generateMigration } = webRequire('drizzle-kit/api');
      const rootConfig = { host: socket, port: 55435, user: 'case_reference_fixture_owner', database: 'postgres' };
      const bootstrap = new Client(rootConfig);
      const suffix = randomBytes(5).toString('hex'), database = `case_reference_${suffix}`, role = `case_capture_${suffix}`;
      let admin, databaseCreated = false, roleCreated = false, connections = 0;
      const appName = `case-reference-${suffix}`;
      try {
        await bootstrap.connect();
        const guard = (await bootstrap.query("SELECT current_user AS owner,current_setting('listen_addresses') AS listen")).rows[0];
        assert.equal(guard.owner, 'case_reference_fixture_owner'); assert.equal(guard.listen, '');
        await bootstrap.query(`CREATE DATABASE ${database}`); databaseCreated = true;
        admin = new Client({ ...rootConfig, database }); await admin.connect();
        const source = await readFile(new URL('../../web/src/database/tax-filing-case-email-references.ts', import.meta.url), 'utf8');
        const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022 } }).outputText;
        const loaded = { exports: {} };
        new Function('require', 'module', 'exports', compiled)(name => name === '@jambo-finance/mail/delivery-schema'
          ? { mailDelivery } : mailRequire(name), loaded, loaded.exports);
        const snapshot = generateDrizzleJson({ mailDelivery, ...loaded.exports });
        const ddl = await generateMigration(generateDrizzleJson({}), snapshot);
        for (const statement of ddl) await admin.query(statement);
        const describeReference = async () => ({
          columns: (await admin.query(`SELECT a.attname,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull,
            pg_get_expr(d.adbin,d.adrelid) AS default_value FROM pg_attribute a LEFT JOIN pg_attrdef d
            ON d.adrelid=a.attrelid AND d.adnum=a.attnum
            WHERE a.attrelid='public.tax_filing_case_email_reference'::regclass AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`)).rows,
          constraints: (await admin.query(`SELECT conname,contype,pg_get_constraintdef(oid) AS definition FROM pg_constraint
            WHERE conrelid='public.tax_filing_case_email_reference'::regclass ORDER BY conname`)).rows,
          indexes: (await admin.query(`SELECT indexname,indexdef FROM pg_indexes WHERE schemaname='public'
            AND tablename='tax_filing_case_email_reference' ORDER BY indexname`)).rows,
        });
        const canonical = await describeReference();
        await admin.query('DROP TABLE public.tax_filing_case_email_reference');
        await admin.query(await readFile(new URL('../../web/migrations/drafts/tax-filing-case-email-references.sql', import.meta.url), 'utf8'));
        assert.deepEqual(await describeReference(), canonical, 'canonical Drizzle schema and unregistered draft must agree');
        await admin.query(`CREATE ROLE ${role} LOGIN`); roleCreated = true;
        await admin.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
        await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
        await admin.query(`GRANT SELECT(id,kind,state,provider_message_id,recipient_email,expires_at,accepted_at,created_at) ON public.mail_delivery TO ${role}`);
        await admin.query(`GRANT SELECT ON public.tax_filing_case_email_reference TO ${role}`);
        await admin.query(`GRANT INSERT(mailbox,delivery_id,provider_message_id,recipient_email,expires_at,internet_message_id,
          raw_sha256,raw_store_id,raw_object_key,raw_object_version,raw_byte_count,source_profile_id,evidence_kind,
          provider_email_reference,provider_mailagent_key,provider_from_address,provider_processed_at,provider_delivered_at,delivery_accepted_at,delivery_created_at)
          ON public.tax_filing_case_email_reference TO ${role}`);
        async function connection({ loseCommit = false } = {}) {
          const client = new Client({ ...rootConfig, database, user: role, application_name: appName });
          await client.connect(); connections++;
          let closed = false, wroteReference = false;
          return { async query(text, values) {
            const result = await client.query(text, values);
            if (/^INSERT INTO public.tax_filing_case_email_reference/.test(text)) wroteReference = true;
            if (loseCommit && wroteReference && text === 'COMMIT') throw new Error('Synthetic lost acknowledgement, private details');
            return result;
          }, async close() { if (!closed) { closed = true; await client.end(); connections--; } } };
        }
        const options = { scope, sourceProfileId: profileId, openConnection: () => connection() };
        const repository = createCaseOutboundReferenceRepository(options);
        async function seed(delivery) {
          const caseMessageId = randomBytes(16).toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
          await admin.query(`INSERT INTO public.mail_delivery(id,kind,source_id,tax_filing_case_id,case_message_id,membership_revision,
            case_payload_hash,requester_user_id,recipient_email,locale,origin,expires_at,state,attempts,revision,provider_message_id,
            accepted_at,payload_purged_at,payload_purge_reason,created_at,updated_at)
            VALUES($1,'case-reply',$2,$3,$4,1,$5,'synthetic-client',$6,'en','https://example.invalid',$7,'accepted',1,2,$8,
              $9::timestamptz,$9::timestamptz,'accepted',$10::timestamptz,$9::timestamptz)`,
          [delivery.deliveryId, caseReplySourceId(caseMessageId, 'synthetic-client'),
            '55555555-5555-4555-8555-555555555555', caseMessageId, 'a'.repeat(64), delivery.recipientEmail,
            delivery.expiresAt, delivery.providerMessageId, delivery.acceptedAt ?? new Date('2030-01-01T00:00:00Z'),
            delivery.createdAt ?? new Date('2030-01-01T00:00:00Z')]);
        }
        await seed(accepted);
        await withPrivateExport(async ({ directory }) => {
          const f = captureFixture({ source: createCaseProviderExportSource({ directory, profileId }) });
          f.options.repository = repository;
          const capture = f.create(), first = await capture.captureDelivery(accepted.deliveryId);
          const stored = (await repository.lookup({ mailbox: scope.mailbox, parent }))[0];
          await Promise.all([capture.captureDelivery(accepted.deliveryId), capture.captureDelivery(accepted.deliveryId)]);
          for (const assignment of ["expires_at='infinity'", "raw_object_version=repeat('v',1025)",
            "recipient_email='bad;@example.invalid'", 'raw_byte_count=0', "raw_object_key='mail//invalid'"]) {
            await assert.rejects(admin.query(`UPDATE public.tax_filing_case_email_reference SET ${assignment} WHERE delivery_id=$1`,
              [accepted.deliveryId]), error => error.code === '23514');
          }
          assert.equal((await admin.query('SELECT count(*)::int AS n FROM public.tax_filing_case_email_reference')).rows[0].n, 1);
          assert.deepEqual(await repository.lookupRawReceipt({ mailbox: scope.mailbox, sha256: first.rawSha256 }), {
            storeId: stored.rawStoreId, objectKey: stored.rawObjectKey, objectVersion: stored.rawObjectVersion,
            byteCount: stored.rawByteCount, sha256: stored.rawSha256,
          });
          const restarted = createCaseOutboundReferenceCapture({ ...f.options,
            repository: createCaseOutboundReferenceRepository(options) });
          assert.deepEqual(await restarted.lookup({ mailbox: scope.mailbox, parent }), [first]);
          const inbound = createCaseMailboxRecords({ scope, openConnection: () => connection(), references: restarted });
          assert.deepEqual(await inbound.findNoticeBindings({ mailbox: scope.mailbox, parent }), [
            { deliveryId: accepted.deliveryId, expiresAt: originalExpiry },
          ]);
          await assert.rejects(repository.record({ ...stored, expiresAt: new Date(originalExpiry.getTime() + 1000) }));
          await assert.rejects(repository.record({ ...stored, rawObjectVersion: 'conflicting-version' }));
          const rights = await connection();
          try {
            for (const text of ["UPDATE public.mail_delivery SET state='failed'", 'SELECT encrypted_payload FROM public.mail_delivery',
              'DELETE FROM public.tax_filing_case_email_reference', "UPDATE public.tax_filing_case_email_reference SET source_profile_id='changed'"]) {
              await assert.rejects(rights.query(text), error => error.code === '42501');
            }
          } finally { await rights.close(); }
          const second = { ...accepted, deliveryId: '77777777-7777-4777-8777-777777777777', providerMessageId: 'zeptomail:second' };
          await seed(second);
          const other = captureFixture({ state: f.state, delivery: second }); other.options.repository = repository;
          await other.create().captureDelivery(second.deliveryId);
          assert.equal((await restarted.lookup({ mailbox: scope.mailbox, parent })).length, 2);
          assert.equal((await inbound.findNoticeBindings({ mailbox: scope.mailbox, parent })).length, 2);
          await admin.query("UPDATE public.tax_filing_case_email_reference SET source_profile_id='other-profile' WHERE delivery_id=$1", [second.deliveryId]);
          await assert.rejects(repository.lookup({ mailbox: scope.mailbox, parent }));
          await admin.query('UPDATE public.tax_filing_case_email_reference SET source_profile_id=$1 WHERE delivery_id=$2', [profileId, second.deliveryId]);
          const recovery = { ...accepted, deliveryId: '88888888-8888-4888-8888-888888888888', providerMessageId: 'zeptomail:recovery' };
          await seed(recovery);
          const recover = captureFixture({ delivery: recovery, state: f.state,
            bytes: original(recovery, { 'Message-ID': '<recovery@bounce-zem.jambofinance.com>' }) });
          recover.options.repository = createCaseOutboundReferenceRepository({ ...options, openConnection: () => connection({ loseCommit: true }) });
          await assert.rejects(recover.create().captureDelivery(recovery.deliveryId));
          assert.equal((await admin.query('SELECT count(*)::int AS n FROM public.tax_filing_case_email_reference WHERE delivery_id=$1', [recovery.deliveryId])).rows[0].n, 1);
          recover.options.repository = repository;
          await recover.create().captureDelivery(recovery.deliveryId);
          assert.equal((await admin.query('SELECT count(*)::int AS n FROM public.tax_filing_case_email_reference WHERE delivery_id=$1', [recovery.deliveryId])).rows[0].n, 1);
          const blocked = { ...accepted, deliveryId: '99999999-9999-4999-8999-999999999999', providerMessageId: 'zeptomail:blocked' };
          await seed(blocked);
          const blockedRecord = { ...stored, ...blocked };
          const columns = 'mailbox,delivery_id,provider_message_id,recipient_email,expires_at,internet_message_id,raw_sha256,raw_store_id,raw_object_key,raw_object_version,raw_byte_count,source_profile_id';
          const values = [scope.mailbox, blocked.deliveryId, blocked.providerMessageId, blocked.recipientEmail, blocked.expiresAt,
            stored.messageId, stored.rawSha256, stored.rawStoreId, stored.rawObjectKey, stored.rawObjectVersion, stored.rawByteCount, profileId];
          await admin.query('BEGIN');
          try {
            await admin.query(`INSERT INTO public.tax_filing_case_email_reference(${columns}) VALUES(${values.map((_, i) => '$' + (i + 1)).join(',')})`, values);
            const controller = new AbortController();
            const waiting = repository.record(blockedRecord, controller.signal);
            const rejected = assert.rejects(waiting);
            void rejected.catch(() => {});
            let observed = false;
            for (let i = 0; i < 100; i++) {
              await admin.query('SELECT pg_stat_clear_snapshot()');
              if ((await admin.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'", [appName])).rowCount) {
                observed = true; break;
              }
              await delay(10);
            }
            assert.ok(observed, 'native unique-index wait must be exercised');
            controller.abort();
            await Promise.race([rejected, delay(1500).then(() => { throw new Error('Cancellation did not close the waiting capture.'); })]);
          } finally { await admin.query('ROLLBACK'); }
          await delay(30);
          assert.equal((await admin.query('SELECT count(*)::int AS n FROM public.tax_filing_case_email_reference WHERE delivery_id=$1', [blocked.deliveryId])).rows[0].n, 0);
          const delivery = (await admin.query('SELECT state,provider_message_id,expires_at FROM public.mail_delivery WHERE id=$1', [accepted.deliveryId])).rows[0];
          assert.deepEqual(delivery, { state: 'accepted', provider_message_id: accepted.providerMessageId, expires_at: originalExpiry });
          const databaseNow = (await admin.query('SELECT clock_timestamp() AS now')).rows[0].now;
          const apiInput = providerRecord({ deliveryId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', providerMessageId: 'zeptomail:native-provider',
            messageId: '<native-provider@bounce-zem.jambofinance.com>', providerEmailReference: 'native-provider@bounce-zem.jambofinance.com',
            mailAgentKey: '2d6f.synthetic.primary',
            createdAt: new Date(databaseNow.getTime() - 30_000), acceptedAt: new Date(databaseNow.getTime() - 20_000),
            processedAt: new Date(databaseNow.getTime() - 25_000), deliveredAt: new Date(databaseNow.getTime() - 15_000),
            expiresAt: new Date(databaseNow.getTime() + 86_400_000) });
          await seed(apiInput);
          const since = new Date(databaseNow.getTime() - 60_000);
          const apiRepository = createCaseOutboundReferenceRepository({ ...options, activationSince: since });
          const discovered = await apiRepository.listMissingAccepted({ since, limit: 25 });
          assert.deepEqual(discovered.map(value => value.deliveryId), [apiInput.deliveryId]);
          const readApi = await apiRepository.readAcceptedProvider(apiInput.deliveryId);
          assert.equal(readApi.deliveryId, apiInput.deliveryId); assert.deepEqual(readApi.acceptedAt, apiInput.acceptedAt);
          await Promise.all([apiRepository.recordProvider(apiInput), apiRepository.recordProvider(apiInput)]);
          assert.deepEqual(await apiRepository.lookupReferences({ mailbox: scope.mailbox, parent: apiInput.messageId }), [apiInput]);
          const { createCaseProviderReferenceCapture } = await import('../dist/case-outbound-reference.js');
          const apiCapture = createCaseProviderReferenceCapture({ scope, sourceProfileId: profileId,
            fromAddress: apiInput.fromAddress, mailAgentKey: apiInput.mailAgentKey, since, repository: apiRepository,
            reader: { async read() { throw new Error('A locked index lookup must not contact the provider.'); } } });
          const apiRecords = createCaseMailboxRecords({ scope,
            providerReference: { sourceProfileId: profileId, mailAgentKey: apiInput.mailAgentKey, fromAddress: apiInput.fromAddress },
            references: apiCapture, async openConnection() { throw new Error('A locked lookup must keep the caller connection.'); } });
          const locked = await connection();
          try {
            await locked.query('BEGIN');
            await locked.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['case-email:' + scope.mailbox]);
            assert.equal(connections, 1);
            const result = await apiRecords.findNoticeBindingsInTransaction({ query: locked.query,
              async execute() { throw new Error('Reference lookup uses the supplied native query only.'); } },
            { mailbox: scope.mailbox, parent: apiInput.messageId });
            assert.deepEqual(result, { state: 'found', bindings: [{ deliveryId: apiInput.deliveryId,
              expiresAt: apiInput.expiresAt, providerMessageId: apiInput.providerMessageId }] });
            assert.equal(connections, 1, 'Provider capture and Case records share exactly the caller transaction');
            await locked.query('ROLLBACK');
          } finally { await locked.close(); }
          await assert.rejects(apiRepository.lookup({ mailbox: scope.mailbox, parent: apiInput.messageId }));
          assert.deepEqual(await apiRepository.listMissingAccepted({ since, limit: 25 }), []);
          const storedApi = (await admin.query('SELECT * FROM public.tax_filing_case_email_reference WHERE delivery_id=$1', [apiInput.deliveryId])).rows[0];
          assert.equal(storedApi.evidence_kind, 'zeptomail-api-rfc');
          for (const key of ['raw_sha256', 'raw_store_id', 'raw_object_key', 'raw_object_version', 'raw_byte_count']) assert.equal(storedApi[key], null);
          for (const assignment of ['provider_delivered_at=NULL', "raw_sha256='" + 'a'.repeat(64) + "'", "evidence_kind='delivered-rfc'",
            "provider_email_reference='another@example.invalid'", "provider_processed_at=delivery_created_at-interval '6 minutes'",
            "provider_delivered_at=provider_processed_at-interval '6 minutes'", 'delivery_accepted_at=NULL']) {
            await assert.rejects(admin.query(`UPDATE public.tax_filing_case_email_reference SET ${assignment} WHERE delivery_id=$1`,
              [apiInput.deliveryId]), error => error.code === '23514');
          }
          await assert.rejects(apiRepository.recordProvider({ ...apiInput, acceptedAt: new Date(apiInput.acceptedAt.getTime() + 1) }));
          await admin.query("UPDATE public.mail_delivery SET accepted_at=accepted_at+interval '1 second' WHERE id=$1", [apiInput.deliveryId]);
          await assert.rejects(apiRepository.lookupReferences({ mailbox: scope.mailbox, parent: apiInput.messageId }));
          await admin.query('UPDATE public.mail_delivery SET accepted_at=$2 WHERE id=$1', [apiInput.deliveryId, apiInput.acceptedAt]);
          assert.deepEqual(await apiRepository.lookupReferences({ mailbox: scope.mailbox, parent: apiInput.messageId }), [apiInput]);
          assert.equal((await admin.query('SELECT count(*)::int AS n FROM public.tax_filing_case_email_reference WHERE delivery_id=$1', [apiInput.deliveryId])).rows[0].n, 1);
          assert.equal(connections, 0);
        });
      } finally {
        if (admin) await admin.end();
        if (databaseCreated) await bootstrap.query(`DROP DATABASE ${database} WITH (FORCE)`);
        if (roleCreated) await bootstrap.query(`DROP ROLE ${role}`);
        await bootstrap.end();
      }
    });
});

describe('Case provider references', async () => {
  const { readZeptoMailReferenceSettings, createZeptoMailReferenceReader, ZeptoMailReferenceError } = await import('../dist/zeptomail-reference.js');
  const settings = { clientId: 'synthetic-client', clientSecret: 'synthetic-secret', refreshToken: 'synthetic-refresh',
    mailAgentKey: '2d6f.synthetic.primary', fromAddress: 'accounts@example.invalid' };
  const environment = { ZEPTOMAIL_REFERENCE_CLIENT_ID: settings.clientId,
    ZEPTOMAIL_REFERENCE_CLIENT_SECRET: settings.clientSecret, ZEPTOMAIL_REFERENCE_REFRESH_TOKEN: settings.refreshToken };
  const source = () => ({ deliveryId: '11111111-1111-4111-8111-111111111111',
    providerMessageId: 'zeptomail:synthetic-request', recipientEmail: 'synthetic+client@example.invalid',
    createdAt: new Date('2030-01-01T00:00:00Z'), acceptedAt: new Date('2030-01-01T00:10:00Z'),
    databaseNow: new Date('2030-01-01T00:20:00Z'), expiresAt: new Date('2030-01-01T01:00:00Z') });
  const parent = '<synthetic.case@bounce-zem.example.invalid>';
  const log = () => ({ request_id: 'synthetic-request', email_info: {
    email_reference: parent.slice(1, -1), message_id: parent, from: { address: settings.fromAddress },
    to: [{ address: source().recipientEmail }], reply_to: [{ address: 'taxfilings@jambofinance.com' }],
    processed_time: '2030-01-01T00:03:00Z', mailagent_key: settings.mailAgentKey, status: 'processed',
    client_reference: source().deliveryId }, email_tracking_details: {}, email_delivery_details: {
      delivery: [{ recipient: source().recipientEmail, delivery_time: '2030-01-01T00:04:00Z' }] } });
  const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
  function fixture() {
    const calls = [], controls = {}, bodies = [];
    let clock = new Date('2030-01-01T00:20:00Z');
    const reader = createZeptoMailReferenceReader(settings, { now: () => clock, async fetch(url, init) {
      const parsed = new URL(url); calls.push({ url: parsed, init });
      assert.equal(init.redirect, 'error'); assert.equal(init.cache, 'no-store'); assert.ok(init.signal instanceof AbortSignal);
      if (parsed.hostname === 'accounts.zoho.com') {
        assert.equal(parsed.pathname, '/oauth/v2/token'); assert.equal(init.method, 'POST');
        const body = new URLSearchParams(init.body); assert.equal(body.get('grant_type'), 'refresh_token');
        assert.equal(body.get('refresh_token'), settings.refreshToken); assert.equal(body.get('client_secret'), settings.clientSecret);
        return controls.token ? controls.token(init) : Response.json({ access_token: 'synthetic-access', expires_in: 3600, scope: 'Zeptomail.email.READ' });
      }
      assert.equal(parsed.hostname, 'zeptomail.zoho.com'); assert.equal(init.method, 'GET');
      assert.equal(init.headers.Authorization, 'Zoho-oauthtoken synthetic-access');
      if (parsed.pathname === '/v1.1/email') {
        assert.equal(parsed.searchParams.get('request_id'), 'synthetic-request');
        assert.equal(parsed.searchParams.get('client_reference'), source().deliveryId);
        assert.equal(parsed.searchParams.get('mailagent_key'), settings.mailAgentKey);
        assert.equal(parsed.searchParams.get('to'), source().recipientEmail);
        assert.equal(parsed.searchParams.get('limit'), '3'); assert.equal(parsed.searchParams.get('offset'), '0');
        return controls.list ? controls.list(init) : Response.json({ metadata: { offset: 0, count: 1 }, data: { logs: [log()] }, status: 'success' });
      }
      assert.equal(parsed.pathname, '/v1.1/email/email-reference/' + encodeURIComponent(parent.slice(1, -1)));
      return controls.detail ? controls.detail(init) : Response.json({ data: log(), status: 'success' });
    } });
    return { reader, calls, controls, bodies, setClock: value => { clock = value; } };
  }
  const failure = (reason, retryable) => error => {
    assert.ok(error instanceof ZeptoMailReferenceError); assert.equal(error.reason, reason);
    if (retryable !== undefined) assert.equal(error.retryable, retryable);
    for (const secret of [settings.clientSecret, settings.refreshToken, 'synthetic-access', 'provider-private-detail']) assert.ok(!String(error).includes(secret));
    return true;
  };

  test('preparation is optional, validates every partial value and leaves Agent readiness to activation', () => {
    assert.equal(readZeptoMailReferenceSettings({}), null);
    assert.deepEqual(readZeptoMailReferenceSettings(environment), { clientId: settings.clientId, clientSecret: settings.clientSecret,
      refreshToken: settings.refreshToken, mailAgentKey: null });
    assert.equal(readZeptoMailReferenceSettings({ ...environment, ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY: settings.mailAgentKey }).mailAgentKey, settings.mailAgentKey);
    for (const change of [{ ZEPTOMAIL_REFERENCE_CLIENT_ID: 'synthetic-client' }, { ...environment, ZEPTOMAIL_REFERENCE_REFRESH_TOKEN: '' },
      { ...environment, ZEPTOMAIL_REFERENCE_CLIENT_SECRET: 'invalid\nsecret' }, { ...environment, ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY: 'short-ui-id' }])
      assert.throws(() => readZeptoMailReferenceSettings(change), failure('CONFIGURATION', false));
    assert.throws(() => createZeptoMailReferenceReader({ ...settings, mailAgentKey: null }), failure('CONFIGURATION'));
    assert.throws(() => createZeptoMailReferenceReader({ ...settings, fromAddress: null }), failure('CONFIGURATION'));
  });
  test('verified API references bind exact accepted delivery and observed receiving-server evidence without fabricating MIME', async () => {
    const f = fixture(), input = source(), result = await f.reader.read(input);
    assert.equal(f.calls.length, 3); assert.equal(result.kind, 'zeptomail-api-rfc');
    assert.equal(result.messageId, parent); assert.equal(result.emailReference, parent.slice(1, -1));
    assert.equal(result.deliveryId, input.deliveryId); assert.equal(result.providerMessageId, input.providerMessageId);
    assert.equal(result.recipientEmail, input.recipientEmail); assert.equal(result.fromAddress, settings.fromAddress);
    assert.equal(result.mailAgentKey, settings.mailAgentKey); assert.equal(result.replyToVerified, true);
    assert.deepEqual(result.expiresAt, input.expiresAt); assert.notEqual(result.expiresAt, input.expiresAt);
    assert.equal(result.processedAt.toISOString(), '2030-01-01T00:03:00.000Z');
    assert.equal(result.deliveredAt.toISOString(), '2030-01-01T00:04:00.000Z');
    assert.ok(!('rawSha256' in result)); assert.ok(!('rawObjectKey' in result));
    assert.ok(!JSON.stringify(result).includes(settings.clientSecret));
  });
  test('legacy delivered/time evidence is supported, but processed status alone stays pending', async () => {
    const f = fixture(); f.controls.detail = async () => {
      const value = log(); value.email_delivery_details = { delivered: [{ recipient: source().recipientEmail, time: '2030-01-01T00:04:00Z' }] };
      return Response.json({ data: value, status: 'success' });
    };
    assert.equal((await f.reader.read(source())).deliveredAt.toISOString(), '2030-01-01T00:04:00.000Z');
    f.controls.detail = async () => { const value = log(); value.email_delivery_details = {}; return Response.json({ data: value, status: 'success' }); };
    await assert.rejects(f.reader.read(source()), failure('NOT_READY', true));
  });
  test('list and detail identity, optional echo and new Case Reply-To cannot be substituted', async () => {
    for (const mutation of [value => { value.request_id = 'different-request'; },
      value => { value.email_info.mailagent_key = '2d6f.other.agent'; },
      value => { value.email_info.from.address = 'other@example.invalid'; },
      value => { value.email_info.to.push({ address: 'extra@example.invalid' }); },
      value => { value.email_info.to[0].address = 'other@example.invalid'; },
      value => { value.email_info.client_reference = '22222222-2222-4222-8222-222222222222'; },
      value => { value.email_info.message_id = '<different@example.invalid>'; },
      value => { value.email_info.reply_to[0].address = 'accounts@jambofinance.com'; },
      value => { value.email_info.cc = [{ address: 'extra@example.invalid' }]; }]) {
      const f = fixture(); f.controls.detail = async () => { const value = log(); mutation(value); return Response.json({ data: value, status: 'success' }); };
      await assert.rejects(f.reader.read(source()), failure('MISMATCH', false));
    }
    const f = fixture(); f.controls.list = async () => { const value = log(); value.email_info.reply_to[0].address = 'wrong@example.invalid'; return Response.json({ data: { logs: [value] }, status: 'success' }); };
    await assert.rejects(f.reader.read(source()), failure('MISMATCH')); assert.equal(f.calls.length, 2);
  });
  test('omitted optional provider echo is accepted without claiming Reply-To was verified', async () => {
    const f = fixture(); const value = () => { const row = log(); delete row.email_info.client_reference; delete row.email_info.reply_to; return row; };
    f.controls.list = async () => Response.json({ data: { logs: [value()] }, status: 'success' });
    f.controls.detail = async () => Response.json({ data: value(), status: 'success' });
    assert.equal((await f.reader.read(source())).replyToVerified, false);
  });
  test('missing logs retry capture and duplicated logs remain ambiguous', async () => {
    const f = fixture(); f.controls.list = async () => Response.json({ data: { logs: [] }, status: 'success' });
    await assert.rejects(f.reader.read(source()), failure('NOT_READY', true)); assert.equal(f.calls.length, 2);
    f.controls.list = async () => Response.json({ data: { logs: [log(), log()] }, status: 'success' });
    await assert.rejects(f.reader.read(source()), failure('AMBIGUOUS', false)); assert.equal(f.calls.length, 3);
  });
  test('provider timestamps bind creation through acceptance with explicit clock tolerance', async () => {
    for (const value of ['2029-12-31T23:54:59Z', '2030-01-01T00:15:01Z', 'not-a-date', '2030-01-01T00:03:00']) {
      const f = fixture(); f.controls.detail = async () => { const row = log(); row.email_info.processed_time = value; return Response.json({ data: row, status: 'success' }); };
      await assert.rejects(f.reader.read(source()), failure('MISMATCH', false));
    }
    const f = fixture(); f.controls.detail = async () => { const row = log(); row.email_info.processed_time = '2030-01-01T00:04:00Z'; return Response.json({ data: row, status: 'success' }); };
    await assert.rejects(f.reader.read(source()), failure('MISMATCH'));
  });
  test('wrong, malformed, future and conflicting receiving-server evidence cannot authorize capture', async () => {
    for (const details of [{ delivery: [{ recipient: 'other@example.invalid', delivery_time: '2030-01-01T00:04:00Z' }] },
      { delivery: [{ recipient: source().recipientEmail, delivery_time: '2030-01-01T00:25:01Z' }] },
      { delivery: [{}] }, { delivery: {} }, { delivery: Array.from({ length: 9 }, () => ({ recipient: source().recipientEmail, delivery_time: '2030-01-01T00:04:00Z' })) }]) {
      const f = fixture(); f.controls.detail = async () => { const value = log(); value.email_delivery_details = details; return Response.json({ data: value, status: 'success' }); };
      await assert.rejects(f.reader.read(source()), error => { assert.ok(error instanceof ZeptoMailReferenceError); return true; });
    }
    const f = fixture(); f.controls.detail = async () => { const value = log(); value.email_delivery_details.delivery.push({ recipient: source().recipientEmail, delivery_time: '2030-01-01T00:04:01Z' }); return Response.json({ data: value, status: 'success' }); };
    await assert.rejects(f.reader.read(source()), failure('AMBIGUOUS', false));
  });
  test('input dates are snapshotted before an asynchronous token refresh', async () => {
    const f = fixture(), token = deferred(), input = source(); f.controls.token = () => token.promise;
    const pending = f.reader.read(input); await delay(0);
    input.createdAt.setUTCFullYear(1900); input.acceptedAt.setUTCFullYear(2099); input.expiresAt.setUTCFullYear(2099);
    token.resolve(Response.json({ access_token: 'synthetic-access', expires_in: 3600, scope: 'Zeptomail.email.READ' }));
    const result = await pending; assert.equal(result.createdAt.toISOString(), '2030-01-01T00:00:00.000Z');
    assert.equal(result.expiresAt.toISOString(), '2030-01-01T01:00:00.000Z');
  });
  test('expired and malformed accepted deliveries stop before any provider call', async () => {
    for (const input of [{ ...source(), expiresAt: source().databaseNow }, { ...source(), acceptedAt: new Date('invalid') },
      { ...source(), providerMessageId: 'untrusted-request' }, { ...source(), createdAt: new Date('2030-01-01T00:11:00Z') }]) {
      const f = fixture(); await assert.rejects(f.reader.read(input), error => { assert.ok(error instanceof ZeptoMailReferenceError); return true; });
      assert.equal(f.calls.length, 0);
    }
  });
  test('concurrent reads share one memory-only refresh and cache expiry causes a new refresh', async () => {
    const f = fixture(); await Promise.all([f.reader.read(source()), f.reader.read(source())]);
    assert.equal(f.calls.filter(call => call.url.hostname === 'accounts.zoho.com').length, 1);
    f.setClock(new Date('2030-01-01T01:20:00Z')); await f.reader.read(source());
    assert.equal(f.calls.filter(call => call.url.hostname === 'accounts.zoho.com').length, 2);
  });
  test('one cancelled refresh waiter does not cancel another reader', async () => {
    const f = fixture(), gate = deferred(), controller = new AbortController(); f.controls.token = () => gate.promise;
    const cancelled = assert.rejects(f.reader.read(source(), controller.signal), failure('ABORTED', false));
    const active = f.reader.read(source()); await delay(0); controller.abort(); await cancelled;
    gate.resolve(Response.json({ access_token: 'synthetic-access', expires_in: 3600, scope: 'Zeptomail.email.READ' }));
    assert.equal((await active).messageId, parent);
    assert.equal(f.calls.filter(call => call.url.hostname === 'accounts.zoho.com').length, 1);
  });
  test('cancellation rejects a stalled stream and closes its body without returning a late record', async () => {
    const f = fixture(), controller = new AbortController(), ready = deferred(); let cancelled = 0;
    f.controls.list = async () => { ready.resolve(); return new Response(new ReadableStream({ cancel() { cancelled++; } }), { headers: { 'content-type': 'application/json' } }); };
    const pending = assert.rejects(f.reader.read(source(), controller.signal), failure('ABORTED', false));
    await ready.promise; await delay(0); controller.abort(); await pending; await delay(0); assert.equal(cancelled, 1);
  });
  test('a late fetch result after cancellation closes its body and cannot poison the next refresh', async () => {
    const f = fixture(), controller = new AbortController(), gate = deferred(), ready = deferred(); let cancelled = 0;
    f.controls.token = async () => { ready.resolve(); return gate.promise; };
    const pending = assert.rejects(f.reader.read(source(), controller.signal), failure('ABORTED', false));
    await ready.promise; controller.abort(); await pending;
    gate.resolve(new Response(new ReadableStream({ cancel() { cancelled++; } }), { headers: { 'content-type': 'application/json' } }));
    await delay(0); delete f.controls.token; assert.equal((await f.reader.read(source())).messageId, parent); assert.equal(cancelled, 1);
  });
  test('bounded JSON, native errors and auth scope failures expose only typed sanitized categories', async () => {
    for (const response of [() => new Response('x'.repeat(65537), { headers: { 'content-type': 'application/json' } }),
      () => new Response('{malformed', { headers: { 'content-type': 'application/json' } }),
      () => Response.json({ data: [] }), () => Response.json({}, { headers: { 'content-length': '65537' } })]) {
      const f = fixture(); f.controls.list = async () => response(); await assert.rejects(f.reader.read(source()), failure('RESPONSE', false));
    }
    const f = fixture(); f.controls.list = async () => { throw new Error('provider-private-detail ' + settings.clientSecret); };
    await assert.rejects(f.reader.read(source()), failure('UNAVAILABLE', true));
    const g = fixture(); g.controls.token = async () => Response.json({ access_token: 'synthetic-access', expires_in: 3600, scope: 'Zeptomail.email.ALL' });
    await assert.rejects(g.reader.read(source()), failure('AUTHENTICATION', false));
    const h = fixture(); h.controls.list = async () => new Response(new ReadableStream({ start(controller) {
      controller.error(new TypeError('provider-private-detail truncated response'));
    } }), { headers: { 'content-type': 'application/json' } });
    await assert.rejects(h.reader.read(source()), failure('UNAVAILABLE', true));
    const timeout = new AbortController(); timeout.abort(new DOMException('private timer detail', 'TimeoutError'));
    const j = fixture(); await assert.rejects(j.reader.read(source(), timeout.signal), failure('TIMEOUT', true)); assert.equal(j.calls.length, 0);
  });
  test('server retry deadlines preserve delta seconds and HTTP dates while excessive delays hold safely', async () => {
    for (const [header, milliseconds] of [['600', 600000], ['86400', 86400000], ['0', 1000],
      ['Tue, 01 Jan 2030 00:30:00 GMT', 600000], ['Tue, 01 Jan 2030 00:10:00 GMT', 1000],
      ['not-an-http-date', 30000], ['-10', 30000], ['1.5', 30000], [null, 30000]]) {
      const f = fixture(); f.controls.list = async () => new Response('provider-private-detail', {
        status: 429, headers: header === null ? {} : { 'retry-after': header } });
      await assert.rejects(f.reader.read(source()), error => {
        failure('RATE_LIMITED', true)(error); assert.equal(error.retryAfterMs, milliseconds); return true;
      });
    }
    for (const header of ['86401', '999999999999999999999', 'Wed, 02 Jan 2030 00:20:01 GMT']) {
      const f = fixture(); f.controls.list = async () => new Response('provider-private-detail', { status: 429,
        headers: { 'retry-after': header } });
      await assert.rejects(f.reader.read(source()), failure('RESPONSE', false));
    }
  });
  test('HTTP missing, rate and service failures classify independently without reading private error bodies', async () => {
    for (const [status, reason, retryable] of [[404, 'NOT_READY', true], [429, 'RATE_LIMITED', true], [503, 'UNAVAILABLE', true], [400, 'RESPONSE', false], [302, 'RESPONSE', false], [403, 'AUTHENTICATION', false]]) {
      const f = fixture(); f.controls.list = async () => new Response('provider-private-detail', { status, headers: { 'retry-after': '900' } });
      await assert.rejects(f.reader.read(source()), error => { failure(reason, retryable)(error); if (status === 429) assert.equal(error.retryAfterMs, 900000); return true; });
    }
    const f = fixture(); f.controls.list = async () => new Response('provider-private-detail', { status: 401 });
    await assert.rejects(f.reader.read(source()), failure('AUTHENTICATION')); delete f.controls.list; await f.reader.read(source());
    assert.equal(f.calls.filter(call => call.url.hostname === 'accounts.zoho.com').length, 2);
  });
});

describe('Case reference capture', () => {
  const scope = { mailbox: 'taxfilings', folder: 'INBOX' };
  const sourceProfileId = 'zeptomail-api-reference-v1', mailAgentKey = '2d6f.synthetic.agent';
  const fromAddress = 'accounts@jambofinance.com', parent = '<automatic-reference@bounce-zem.jambofinance.com>';
  const since = new Date('2029-12-31T00:00:00Z');
  const accepted = { deliveryId: base.id, providerMessageId: 'zeptomail:automatic-reference',
    recipientEmail: 'synthetic+client@example.invalid', expiresAt: new Date('2030-01-02T00:00:00Z'),
    createdAt: new Date('2030-01-01T00:00:00Z'), acceptedAt: new Date('2030-01-01T00:00:03Z'),
    databaseNow: new Date('2030-01-01T00:00:04Z') };
  const copy = value => Object.fromEntries(Object.entries(value).map(([key, item]) => [key, item instanceof Date ? new Date(item) : item]));
  const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
  const evidence = changes => ({ ...copy(accepted), kind: 'zeptomail-api-rfc', messageId: parent,
    emailReference: parent.slice(1, -1), mailAgentKey, fromAddress,
    processedAt: new Date('2030-01-01T00:00:01Z'), deliveredAt: new Date('2030-01-01T00:00:02Z'), ...changes });
  async function fixture(changes = {}) {
    const { createCaseProviderReferenceCapture } = await import('../dist/case-outbound-reference.js');
    const state = { accepted: copy(accepted), rows: [], ...changes }, behavior = {};
    const calls = { read: 0, provider: 0, append: 0, lookup: 0, transactionLookup: 0 };
    const repository = {
      async readAcceptedProvider(id, signal) {
        calls.read++; assert.equal(id, accepted.deliveryId); assert.ok(signal);
        return behavior.read ? behavior.read(id, signal) : state.accepted;
      },
      async recordProvider(record, signal) {
        calls.append++; assert.ok(signal);
        if (behavior.append) return behavior.append(record, signal);
        const found = state.rows.find(row => row.deliveryId === record.deliveryId);
        if (!found) state.rows.push(copy(record));
        return copy(found ?? record);
      },
      async lookupReferences(input, signal) {
        calls.lookup++; assert.ok(signal);
        return behavior.lookup ? behavior.lookup(input, signal) : state.rows.map(copy);
      },
      async lookupReferencesInTransaction(input, query, signal) {
        calls.transactionLookup++; assert.ok(signal);
        return behavior.transactionLookup ? behavior.transactionLookup(input, query, signal) : state.rows.map(copy);
      },
    };
    const reader = { async read(delivery, signal) {
      calls.provider++; assert.ok(signal);
      return behavior.provider ? behavior.provider(delivery, signal) : evidence();
    } };
    const options = { scope, sourceProfileId, mailAgentKey, fromAddress, since: new Date(since), repository, reader };
    return { options, repository, behavior, state, calls, create: () => createCaseProviderReferenceCapture(options) };
  }
  const richReference = row => ({ kind: 'zeptomail-api-rfc', mailbox: scope.mailbox, messageId: parent,
    deliveryId: accepted.deliveryId, providerMessageId: accepted.providerMessageId, recipientEmail: accepted.recipientEmail,
    expiresAt: new Date(accepted.expiresAt), sourceProfileId, providerEmailReference: parent.slice(1, -1), mailAgentKey,
    fromAddress, processedAt: new Date(row.processedAt), deliveredAt: new Date(row.deliveredAt) });

  test('an exact accepted tuple produces rich provider evidence with original expiry and no fabricated raw custody', async () => {
    const f = await fixture(), capture = f.create(), result = await capture.captureDelivery(accepted.deliveryId);
    assert.deepEqual(result, richReference(evidence()));
    assert.deepEqual(await capture.lookup({ mailbox: scope.mailbox, parent }), [result]);
    assert.equal(f.calls.provider, 1); assert.equal(f.calls.append, 1);
    assert.deepEqual(f.state.rows[0].acceptedAt, accepted.acceptedAt);
    assert.deepEqual(f.state.rows[0].createdAt, accepted.createdAt);
    assert.equal(f.state.rows[0].sourceProfileId, sourceProfileId);
    for (const key of ['rawSha256', 'rawStoreId', 'rawObjectKey', 'rawObjectVersion', 'rawByteCount', 'raw', 'custody']) {
      assert.equal(key in result, false); assert.equal(key in f.state.rows[0], false);
    }
    for (const key of ['send', 'resend', 'replay', 'accepted', 'failed']) assert.equal(key in capture, false);
  });

  test('held, expired and otherwise ineligible delivery reads cannot contact the provider or append evidence', async () => {
    for (const state of ['held', 'expired', 'failed', 'skipped']) {
      const f = await fixture({ accepted: null, reason: state });
      assert.equal(await f.create().captureDelivery(accepted.deliveryId), null);
      assert.equal(f.calls.provider, 0); assert.equal(f.calls.append, 0);
    }
  });

  test('the activation boundary is copied and excludes earlier accepted mail without acquisition', async () => {
    const f = await fixture({ accepted: { ...copy(accepted), createdAt: new Date('2029-12-29T00:00:00Z'),
      acceptedAt: new Date('2029-12-30T00:00:00Z') } });
    const capture = f.create(); f.options.since.setUTCFullYear(2000);
    assert.equal(await capture.captureDelivery(accepted.deliveryId), null);
    assert.equal(f.calls.provider, 0); assert.equal(f.calls.append, 0);
  });

  test('wrong reader identity, recipient, time, Agent, sender or RFC facts stop before appending', async () => {
    const changed = date => new Date(date.getTime() + 1);
    for (const change of [{ kind: 'delivered-rfc' }, { deliveryId: '77777777-7777-4777-8777-777777777777' },
      { providerMessageId: 'zeptomail:another-request' }, { recipientEmail: 'another@example.invalid' },
      { expiresAt: changed(accepted.expiresAt) }, { acceptedAt: changed(accepted.acceptedAt) },
      { createdAt: changed(accepted.createdAt) }, { mailAgentKey: '2d6f.another.agent' },
      { fromAddress: 'support@jambofinance.com' }, { emailReference: 'wrong@example.invalid' },
      { messageId: '<different@bounce-zem.jambofinance.com>' }, { processedAt: new Date(NaN) }, { deliveredAt: new Date(NaN) }]) {
      const f = await fixture(); f.behavior.provider = async () => evidence(change);
      await assert.rejects(f.create().captureDelivery(accepted.deliveryId));
      assert.equal(f.calls.append, 0);
    }
  });

  test('accepted timestamps are snapshotted before an acquisition callback can mutate its inputs', async () => {
    const f = await fixture();
    f.behavior.provider = async delivery => {
      delivery.expiresAt.setUTCFullYear(2099); delivery.acceptedAt.setUTCFullYear(2099);
      f.state.accepted.expiresAt.setUTCFullYear(2099); f.state.accepted.createdAt.setUTCFullYear(2099);
      return evidence();
    };
    const result = await f.create().captureDelivery(accepted.deliveryId);
    assert.deepEqual(result.expiresAt, accepted.expiresAt);
    assert.deepEqual(f.state.rows[0].acceptedAt, accepted.acceptedAt);
    assert.deepEqual(f.state.rows[0].createdAt, accepted.createdAt);
  });

  test('a changed repository receipt or mutation of the intended dates cannot extend or redirect the reference', async () => {
    for (const change of [{ sourceProfileId: 'another-profile' }, { recipientEmail: 'another@example.invalid' },
      { providerMessageId: 'zeptomail:another-request' }, { fromAddress: 'support@jambofinance.com' },
      { expiresAt: new Date('2099-01-01T00:00:00Z') }, { deliveredAt: new Date('2030-01-01T00:00:05Z') }]) {
      const f = await fixture(); f.behavior.append = async intended => ({ ...intended, ...change });
      await assert.rejects(f.create().captureDelivery(accepted.deliveryId));
    }
    const f = await fixture();
    f.behavior.append = async intended => { intended.expiresAt.setUTCFullYear(2099); return intended; };
    await assert.rejects(f.create().captureDelivery(accepted.deliveryId));
  });

  test('lookup results own their timestamp copies rather than exposing mutable repository objects', async () => {
    const f = await fixture(), capture = f.create(); await capture.captureDelivery(accepted.deliveryId);
    f.behavior.lookup = async () => f.state.rows;
    const [result] = await capture.lookup({ mailbox: scope.mailbox, parent });
    const expiry = result.expiresAt.getTime(), processed = result.processedAt.getTime();
    f.state.rows[0].expiresAt.setUTCFullYear(2099); f.state.rows[0].processedAt.setUTCFullYear(2099);
    assert.equal(result.expiresAt.getTime(), expiry); assert.equal(result.processedAt.getTime(), processed);
  });

  test('a lost append acknowledgement retries reference capture and recovers one saved reference', async () => {
    const f = await fixture(), capture = f.create();
    f.behavior.append = async intended => {
      f.state.rows.push(copy(intended)); f.behavior.append = undefined;
      throw new Error('Synthetic lost append acknowledgement');
    };
    await assert.rejects(capture.captureDelivery(accepted.deliveryId));
    assert.equal(f.state.rows.length, 1);
    const recovered = await capture.captureDelivery(accepted.deliveryId);
    assert.deepEqual(await capture.lookup({ mailbox: scope.mailbox, parent }), [recovered]);
    assert.equal(f.state.rows.length, 1); assert.equal(f.calls.provider, 2);
  });

  test('transaction lookup preserves the supplied connection, retains real ambiguity and rejects mixed MIME evidence', async () => {
    const f = await fixture(), capture = f.create(); await capture.captureDelivery(accepted.deliveryId);
    const query = async () => { throw new Error('Only the repository may use this fixture query.'); };
    f.behavior.transactionLookup = async (input, supplied) => {
      assert.equal(supplied, query); assert.deepEqual(input, { mailbox: scope.mailbox, parent });
      return f.state.rows;
    };
    assert.deepEqual(await capture.lookupInTransaction({ mailbox: scope.mailbox, parent }, query), [richReference(evidence())]);
    assert.equal(f.calls.lookup, 0); assert.equal(f.calls.provider, 1);
    f.state.rows.push({ ...copy(f.state.rows[0]), deliveryId: '77777777-7777-4777-8777-777777777777' });
    assert.equal((await capture.lookup({ mailbox: scope.mailbox, parent })).length, 2);
    f.state.rows[1] = { kind: 'delivered-rfc', mailbox: scope.mailbox, messageId: parent, rawSha256: 'a'.repeat(64) };
    await assert.rejects(capture.lookup({ mailbox: scope.mailbox, parent }));
    await assert.rejects(capture.lookupInTransaction({ mailbox: scope.mailbox, parent }, query));
  });

  test('cancellation settles ignored reads promptly and their late results cannot start an append', { timeout: 5000 }, async () => {
    for (const phase of ['read', 'provider', 'lookup']) {
      const f = await fixture(), capture = f.create(), started = deferred(), late = deferred(), controller = new AbortController();
      f.behavior[phase] = async () => { started.resolve(); return late.promise; };
      const pending = phase === 'lookup' ? capture.lookup({ mailbox: scope.mailbox, parent }, controller.signal)
        : capture.captureDelivery(accepted.deliveryId, controller.signal);
      await started.promise; controller.abort();
      const deadline = delay(1000).then(() => { throw new Error('Cancelled capture did not settle.'); });
      await Promise.race([assert.rejects(pending), deadline]);
      late.resolve(phase === 'read' ? copy(accepted) : phase === 'provider' ? evidence() : []);
      await delay(0);
      assert.equal(f.calls.append, 0);
      if (phase === 'read' || phase === 'lookup') assert.equal(f.calls.provider, 0);
    }
  });

  const readinessSettings = () => ({ databaseUrl: 'postgresql://mail_worker:synthetic@localhost/reference-fixture',
    referenceCapture: { databaseUrl: 'postgresql://capture_reader:synthetic@localhost/reference-fixture?sslmode=verify-full',
      clientId: '1000.SYNTHETICCLIENTID', clientSecret: 'synthetic-client-secret', refreshToken: 'synthetic-refresh-token',
      mailAgentKey, fromAddress, since: new Date(since) } });

  test('disabled reference readiness opens no connection', async () => {
    const { checkCaseProviderReferenceReadiness } = await import('../dist/case-outbound-reference.js');
    let opened = 0;
    await checkCaseProviderReferenceReadiness({ databaseUrl: 'not-used', referenceCapture: null }, undefined,
      { async openConnection() { opened++; throw new Error('Disabled capture must not connect.'); } });
    assert.equal(opened, 0);
  });

  test('a missing reference schema fails readiness and closes its opened connection', async () => {
    const { checkCaseProviderReferenceReadiness } = await import('../dist/case-outbound-reference.js');
    let opened = 0, closed = 0;
    await assert.rejects(checkCaseProviderReferenceReadiness(readinessSettings(), undefined, { async openConnection() {
      opened++; return { async query() { return { rows: [], rowCount: 0 }; }, async close() { closed++; } };
    } }));
    assert.equal(opened, 1); assert.equal(closed, 1);
  });

  test('readiness cancellation closes a connection returned after the caller has already stopped', { timeout: 5000 }, async () => {
    const { checkCaseProviderReferenceReadiness } = await import('../dist/case-outbound-reference.js');
    const started = deferred(), late = deferred(), controller = new AbortController();
    let closed = 0, queried = 0;
    const pending = checkCaseProviderReferenceReadiness(readinessSettings(), controller.signal,
      { async openConnection() { started.resolve(); return late.promise; } });
    await started.promise; controller.abort();
    await Promise.race([assert.rejects(pending), delay(1000).then(() => { throw new Error('Readiness cancellation did not settle.'); })]);
    late.resolve({ async query() { queried++; return { rows: [], rowCount: 0 }; }, async close() { closed++; } });
    await delay(0); assert.equal(closed, 1); assert.equal(queried, 0);
  });

  test('readiness cleanup has its own deadline when closing ignores cancellation', { timeout: 5000 }, async () => {
    const { checkCaseProviderReferenceReadiness } = await import('../dist/case-outbound-reference.js');
    let closed = 0;
    const pending = checkCaseProviderReferenceReadiness(readinessSettings(), undefined, { async openConnection() {
      return { async query() { return { rows: [], rowCount: 0 }; }, async close() { closed++; return new Promise(() => {}); } };
    } });
    await Promise.race([assert.rejects(pending), delay(3500).then(() => { throw new Error('Readiness cleanup exceeded its independent deadline.'); })]);
    assert.equal(closed, 1);
  });
});


test('worker validates private reference preparation without enabling capture or returning its credentials', () => {
  const env = workerSettingsEnvironment();
  const bundle = { ZEPTOMAIL_REFERENCE_CLIENT_ID: 'synthetic-client',
    ZEPTOMAIL_REFERENCE_CLIENT_SECRET: 'synthetic-secret', ZEPTOMAIL_REFERENCE_REFRESH_TOKEN: 'synthetic-refresh' };
  const baseline = readWorkerSettings(env), staged = readWorkerSettings({ ...env, ...bundle });
  try {
    assert.deepEqual(staged, baseline);
    assert.equal(staged.referenceCapture, null);
    for (const value of Object.values(bundle)) assert.equal(JSON.stringify(staged).includes(value), false);
    assert.throws(() => readWorkerSettings({ ...env, ZEPTOMAIL_REFERENCE_CLIENT_ID: bundle.ZEPTOMAIL_REFERENCE_CLIENT_ID }));
    assert.throws(() => readWorkerSettings({ ...env, ...bundle, CASE_EMAIL_REFERENCE_CAPTURE_ENABLED: 'true' }));
    assert.throws(() => readWorkerSettings({ ...env, ...bundle, CASE_EMAIL_REFERENCE_CAPTURE_ENABLED: 'yes' }));
  } finally { baseline.deliveryKey.fill(0); staged.deliveryKey.fill(0); }
});

test('worker validates an enabled complete reference bundle against the same resource and a separate database role', () => {
  const env = { ...workerSettingsEnvironment(), DATABASE_URL: 'postgresql://mail-worker:synthetic@db.example.invalid:5432/app?sslmode=require',
    ZEPTOMAIL_REFERENCE_CLIENT_ID: 'synthetic-client', ZEPTOMAIL_REFERENCE_CLIENT_SECRET: 'synthetic-secret',
    ZEPTOMAIL_REFERENCE_REFRESH_TOKEN: 'synthetic-refresh', ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY: 'synthetic.account.agent',
    CASE_EMAIL_REFERENCE_CAPTURE_ENABLED: 'true', CASE_EMAIL_REFERENCE_CAPTURE_SINCE: '2030-01-01T00:00:00Z',
    CASE_EMAIL_REFERENCE_DATABASE_URL: 'postgresql://case-reference:synthetic@db.example.invalid/app?sslmode=verify-full&channel_binding=require' };
  const settings = readWorkerSettings(env);
  try {
    assert.equal(settings.referenceCapture.databaseUrl, env.CASE_EMAIL_REFERENCE_DATABASE_URL);
    assert.equal(settings.referenceCapture.since.toISOString(), '2030-01-01T00:00:00.000Z');
    assert.equal(settings.referenceCapture.fromAddress, env.ZEPTOMAIL_FROM_ADDRESS);
    assert.equal(settings.staffNotices, false);
    assert.equal(requireCaseReferenceDatabaseUrl(env.CASE_EMAIL_REFERENCE_DATABASE_URL), env.CASE_EMAIL_REFERENCE_DATABASE_URL);
    for (const insecure of ['postgresql://case-reference:synthetic@db.example.invalid/app',
      'postgresql://case-reference:synthetic@db.example.invalid/app?sslmode=require']) {
      assert.throws(() => requireCaseReferenceDatabaseUrl(insecure));
      assert.throws(() => readWorkerSettings({ ...env, CASE_EMAIL_REFERENCE_CAPTURE_ENABLED: 'false',
        CASE_EMAIL_REFERENCE_DATABASE_URL: insecure }));
    }
    for (const key of ['ZEPTOMAIL_REFERENCE_CLIENT_ID', 'ZEPTOMAIL_REFERENCE_CLIENT_SECRET', 'ZEPTOMAIL_REFERENCE_REFRESH_TOKEN',
      'ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY', 'CASE_EMAIL_REFERENCE_CAPTURE_SINCE', 'CASE_EMAIL_REFERENCE_DATABASE_URL']) {
      assert.throws(() => readWorkerSettings({ ...env, [key]: undefined }));
    }
    for (const since of ['2030-02-30T00:00:00Z', '2030-01-01', '2030-01-01T00:00:00+00:00', 'not-a-date']) {
      assert.throws(() => readWorkerSettings({ ...env, CASE_EMAIL_REFERENCE_CAPTURE_SINCE: since }));
    }
    for (const url of [
      'postgresql://mail-worker:synthetic@db.example.invalid/app?sslmode=require',
      'postgresql://mail%2Dworker:synthetic@db.example.invalid/app?sslmode=require',
      'postgresql://case-reference:synthetic@other.example.invalid/app',
      'postgresql://case-reference:synthetic@db.example.invalid/other',
      'postgresql://case-reference:synthetic@db.example.invalid:5433/app',
      'postgresql://case-reference:synthetic@db.example.invalid/app?sslmode=require',
      'postgresql://case-reference:synthetic@db.example.invalid/app',
      ...['user=mail-worker', 'host=other.example.invalid', 'options=-crole%3Dmail-worker',
        'sslmode=disable', 'channel_binding=disable', 'sslmode=require&sslmode=verify-full']
        .map(query => 'postgresql://case-reference:synthetic@db.example.invalid/app?' + query),
    ]) {
      assert.throws(() => readWorkerSettings({ ...env, CASE_EMAIL_REFERENCE_DATABASE_URL: url }), error => {
        assert.equal(String(error).includes(url), false); return true;
      });
    }
  } finally { settings.deliveryKey.fill(0); }
});

describe('Case reference jobs', () => {
  const since = new Date('2030-01-01T00:00:00Z');
  const signal = () => new AbortController().signal;
  const identity = n => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
  function job(id, changes = {}) {
    return { id, name: caseReferenceQueueName, data: { deliveryId: id }, policy: 'standard',
      retryCount: 0, ...caseReferenceQueueOptions, heartbeatSeconds: null, deadLetter: null,
      createdOn: new Date(since), keepUntil: new Date(since.getTime() + 691_200_000),
      blocked: false, blocking: false, pendingDependencies: 0, state: 'created', ...changes };
  }
  function fixture(rows = []) {
    const stored = new Map(), events = [], seenPages = [], captured = new Set();
    const behavior = {};
    const boss = {
      async getQueue(name) { events.push(['queue', name]); return { name, ...caseReferenceQueueOptions, heartbeatSeconds: null, deadLetter: null }; },
      async send(name, data, options) {
        events.push(['send', name, data, options]);
        if (behavior.send) return behavior.send(name, data, options);
        if (stored.has(options.id)) return null;
        stored.set(options.id, job(options.id)); return options.id;
      },
      async findJobs(name, options) { events.push(['find', name, options]); return stored.has(options.id) ? [stored.get(options.id)] : []; },
      async complete(name, attempt, data) { events.push(['complete', name, attempt, ...(data === undefined ? [] : [data])]); if (behavior.complete) return behavior.complete(name, attempt); },
      async fail(name, attempt, data) { events.push(['fail', name, attempt, data]); },
    };
    const ports = {
      async listMissingAccepted(input, active) {
        assert.ok(active); seenPages.push(input);
        if (behavior.list) return behavior.list(input, active);
        return rows.filter(row => !input.after || row.acceptedAt > input.after.acceptedAt
          || row.acceptedAt.getTime() === input.after.acceptedAt.getTime() && row.deliveryId > input.after.id).slice(0, input.limit);
      },
      async captureDelivery(id, active) { assert.ok(active); events.push(['capture', id]);
        if (behavior.capture) return behavior.capture(id, active); captured.add(id); },
    };
    return { boss, ports, stored, events, seenPages, captured, behavior,
      create: (options = {}) => createCaseReferenceJobs({ boss, ports, since, ...options }) };
  }

  test('queue readiness refuses changed recovery or retention policy without creating anything', async () => {
    const valid = { name: caseReferenceQueueName, ...caseReferenceQueueOptions, heartbeatSeconds: null, deadLetter: null };
    assert.doesNotThrow(() => validateCaseReferenceQueue(valid));
    for (const delta of [null, { retentionSeconds: 60 }, { deleteAfterSeconds: 60 }, { retryLimit: 99 },
      { retryBackoff: false }, { retryDelayMax: 1 }, { expireInSeconds: 45 }, { partition: true },
      { notify: true }, { heartbeatSeconds: 10 }, { deadLetter: 'other-queue' }]) {
      assert.throws(() => validateCaseReferenceQueue(delta === null ? null : { ...valid, ...delta }), /unavailable/);
    }
    const f = fixture(); await f.create().validate();
    assert.deepEqual(f.events, [['queue', caseReferenceQueueName]]);
  });

  test('paged discovery reaches new accepted rows beyond a page of retained failed jobs', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => ({ deliveryId: identity(i + 1), acceptedAt: new Date(since) }));
    const f = fixture(rows), jobs = f.create();
    for (const row of rows.slice(0, 100)) f.stored.set(row.deliveryId, job(row.deliveryId, { state: 'failed', retryCount: 11 }));
    assert.equal(await jobs.reconcile(signal()), true);
    assert.equal(await jobs.reconcile(signal()), false);
    assert.equal(f.stored.size, 101);
    assert.equal(f.seenPages[1].after.id, rows[99].deliveryId);
    const queued = f.events.filter(e => e[0] === 'send');
    assert.equal(queued.length, 101);
    assert.deepEqual(queued[100].slice(1, 3), [caseReferenceQueueName, { deliveryId: rows[100].deliveryId }]);
    assert.equal(queued[100][3].id, rows[100].deliveryId);
    assert.equal(queued[100][3].deleteAfterSeconds, 691_200);
    assert.equal(queued[100][3].retentionSeconds, 691_200);
    assert.equal(f.stored.get(rows[0].deliveryId).retryCount, 11);
  });

  test('lost producer acknowledgement recovers the same native ID after restart without resetting attempts', async () => {
    const row = { deliveryId: identity(1), acceptedAt: new Date(since) }, f = fixture([row]);
    f.behavior.send = async (name, data, options) => {
      f.stored.set(options.id, job(options.id, { retryCount: 4, state: 'retry' }));
      throw new Error('synthetic lost acknowledgement');
    };
    await assert.rejects(f.create().reconcile(signal()));
    delete f.behavior.send;
    assert.equal(await f.create().reconcile(signal()), false);
    assert.equal(f.stored.size, 1);
    assert.equal(f.stored.get(row.deliveryId).retryCount, 4);
    assert.equal(f.events.filter(e => e[0] === 'capture').length, 0);
  });

  test('a conflicting retained job refuses discovery without replacing or replaying it', async () => {
    const row = { deliveryId: identity(1), acceptedAt: new Date(since) }, f = fixture([row]);
    const conflict = job(row.deliveryId, { data: { deliveryId: identity(2) }, state: 'failed', retryCount: 11 });
    f.stored.set(row.deliveryId, conflict);
    await assert.rejects(f.create().reconcile(signal()), /unavailable/);
    assert.equal(f.stored.get(row.deliveryId), conflict);
    assert.equal(f.events.filter(e => ['capture', 'fail', 'complete'].includes(e[0])).length, 0);
  });

  test('discovery validates the complete bounded ordered page before producing any job', async () => {
    for (const rows of [
      [{ deliveryId: identity(2), acceptedAt: new Date(since) }, { deliveryId: identity(1), acceptedAt: new Date(since) }],
      Array.from({ length: 101 }, (_, i) => ({ deliveryId: identity(i + 1), acceptedAt: new Date(since) })),
      [{ deliveryId: identity(1), acceptedAt: new Date(since.getTime() - 1) }],
    ]) {
      const f = fixture(); f.behavior.list = async () => rows;
      await assert.rejects(f.create().reconcile(signal()), /unavailable/);
      assert.equal(f.events.filter(e => e[0] === 'send').length, 0);
    }
  });

  test('capture success completes the fetched native attempt with no outbound sender capability', async () => {
    const f = fixture(), active = job(identity(1), { state: 'active', retryCount: 2 });
    await f.create().process(active, performance.now(), signal());
    assert.deepEqual(f.events.map(e => e[0]), ['capture', 'complete']);
    assert.deepEqual(f.events[1], ['complete', caseReferenceQueueName, { id: active.id, retryCount: 2 }]);
    assert.equal(f.captured.size, 1);
  });

  test('capture failure fails only the same queue attempt and preserves native bounded retries', async () => {
    const f = fixture(), active = job(identity(1), { state: 'active', retryCount: 7 });
    f.behavior.capture = async () => { throw new Error('synthetic provider unavailable'); };
    await f.create().process(active, performance.now(), signal());
    assert.deepEqual(f.events.map(e => e[0]), ['capture', 'fail']);
    assert.deepEqual(f.events[1], ['fail', caseReferenceQueueName, { id: active.id, retryCount: 7 }, { reason: 'reference-unavailable' }]);
  });

  test('lost completion acknowledgement retries append-only capture without producing another job', async () => {
    const f = fixture(), active = job(identity(1), { state: 'active' });
    f.behavior.complete = async () => { throw new Error('synthetic lost queue acknowledgement'); };
    await assert.rejects(f.create().process(active, performance.now(), signal()));
    delete f.behavior.complete;
    await f.create().process({ ...active, retryCount: 1 }, performance.now(), signal());
    assert.equal(f.captured.size, 1);
    assert.equal(f.events.filter(e => e[0] === 'send').length, 0);
    assert.equal(f.events.filter(e => e[0] === 'fail').length, 0);
    assert.equal(f.events.filter(e => e[0] === 'complete').length, 2);
  });

  test('provider rate limits preserve the full supplied retry deadline through the settlement port', async () => {
    for (const delay of [600_000, 86_400_000]) {
      const f = fixture(), active = job(identity(1), { state: 'active', retryCount: 3 });
      f.behavior.capture = async () => { throw new ZeptoMailReferenceError('RATE_LIMITED', delay); };
      const deadlines = [];
      await f.create({ now: () => new Date(since), async settleRateLimited(attempt, notBefore) {
        deadlines.push({ attempt, notBefore });
      } }).process(active, performance.now(), signal());
      assert.deepEqual(deadlines, [{ attempt: { id: active.id, retryCount: 3 }, notBefore: new Date(since.getTime() + delay) }]);
      assert.equal(f.events.filter(e => ['complete', 'fail'].includes(e[0])).length, 0);
    }
  });

  test('nonretryable provider errors retain a review outcome while caller shutdown remains recoverable', async () => {
    for (const reason of ['MISMATCH', 'AMBIGUOUS', 'AUTHENTICATION', 'RESPONSE']) {
      const f = fixture(), events = [], active = job(identity(1), { state: 'active', retryCount: 3 });
      f.behavior.capture = async () => { throw new ZeptoMailReferenceError(reason); };
      await f.create({ log: event => events.push(event) }).process(active, performance.now(), signal());
      assert.deepEqual(f.events.at(-1), ['complete', caseReferenceQueueName, { id: active.id, retryCount: 3 }, { reason: 'reference-review-required' }]);
      assert.deepEqual(events, [{ event: 'case-reference.review-required' }]);
      assert.equal(f.events.filter(e => e[0] === 'fail').length, 0);
    }
    const f = fixture(), controller = new AbortController();
    f.behavior.capture = async () => { controller.abort(); throw new ZeptoMailReferenceError('AUTHENTICATION'); };
    await assert.rejects(f.create().process(job(identity(1), { state: 'active' }), performance.now(), controller.signal));
    assert.equal(f.events.filter(e => ['complete', 'fail'].includes(e[0])).length, 0);
  });

  test('lost atomic cooldown acknowledgement does not fall back to an earlier native failure', async () => {
    const f = fixture(), active = job(identity(1), { state: 'active' });
    f.behavior.capture = async () => { throw new ZeptoMailReferenceError('RATE_LIMITED', 600_000); };
    await assert.rejects(f.create({ async settleRateLimited() { throw new Error('synthetic lost COMMIT acknowledgement'); } })
      .process(active, performance.now(), signal()));
    assert.equal(f.events.filter(e => ['complete', 'fail'].includes(e[0])).length, 0);
  });

  test('cancellation and an already expired claim leave native recovery in control', async () => {
    const f = fixture(), controller = new AbortController(); controller.abort();
    await assert.rejects(f.create().reconcile(controller.signal));
    assert.equal(f.seenPages.length, 0);
    await f.create().process(job(identity(1), { state: 'active' }), performance.now() - 121_000, signal());
    assert.equal(f.events.length, 0);
    f.behavior.capture = async (_id, active) => { controller.abort(); active.throwIfAborted(); };
    const fresh = new AbortController(); f.behavior.capture = async () => { fresh.abort(); throw new Error('synthetic stop'); };
    await assert.rejects(f.create().process(job(identity(1), { state: 'active' }), performance.now(), fresh.signal));
    assert.equal(f.events.filter(e => ['complete', 'fail'].includes(e[0])).length, 0);
  });
  test('native reference drain preserves sending, fairness, cooldown, review and idle connection boundaries',
    { skip: !process.env.JAMBO_CASE_REFERENCE_TEST_SOCKET, timeout: 120_000 }, async t => {
      const socket = process.env.JAMBO_CASE_REFERENCE_TEST_SOCKET;
      assert.match(socket, /^\/private\/tmp\/jambo-case-reference-fixture-[a-z0-9]+$/);
      const { default: { Client, Pool } } = await import('pg');
      const { PgBoss } = await import('pg-boss');
      const { createRequire } = await import('node:module');
      const { mailDelivery } = await import('@jambo-finance/mail/delivery-schema');
      const { renderQueueConstruction } = await import('@jambo-finance/mail/migrations');
      const { deliveryQueueName } = await import('@jambo-finance/mail/contracts');
      const webRequire = createRequire(new URL('../../web/package.json', import.meta.url));
      const { generateDrizzleJson, generateMigration } = webRequire('drizzle-kit/api');
      const suffix = randomBytes(5).toString('hex'), database = `case_reference_runtime_${suffix}`, role = `case_runtime_${suffix}`;
      const rootConfig = { host: socket, port: 55435, user: 'case_reference_fixture_owner', database: 'postgres' };
      const bootstrap = new Client(rootConfig);
      let admin, boss, nativePool, databaseCreated = false, roleCreated = false;
      const env = workerSettingsEnvironment();
      const ordinarySettings = readWorkerSettings(env);
      const privateSettings = { clientId: 'synthetic-client', clientSecret: 'synthetic-secret',
        refreshToken: 'synthetic-refresh', mailAgentKey: 'synthetic.account.agent',
        fromAddress: env.ZEPTOMAIL_FROM_ADDRESS, since: new Date(Date.now() - 86_400_000), databaseUrl: 'synthetic-injected-ports' };
      const events = [], logs = [], observations = [];
      let lists = 0, mode = 'disabled';
      const referenceId = identity(1), reviewId = identity(2), atomicId = identity(3), shorterId = identity(4);
      const acceptedAt = new Date();
      const references = {
        async listMissingAccepted(input) {
          lists++;
          assert.equal(input.limit, 100);
          if (mode === 'disabled') throw new Error('disabled capture must not read');
          if (mode === 'discovery-failure') throw new Error('synthetic restricted database unavailable');
          return [{ deliveryId: mode === 'review' ? reviewId : referenceId, acceptedAt }];
        },
        async captureDelivery(id) {
          events.push(['reference', id]);
          if (mode === 'review') throw new ZeptoMailReferenceError('MISMATCH');
          throw new ZeptoMailReferenceError('RATE_LIMITED', 600_000);
        },
      };
      const fakeSend = async message => { events.push(['send', message.clientReference]); return `zeptomail:synthetic-${message.clientReference}`; };
      async function assertNoWorkerConnections() {
        let remaining;
        for (let attempt = 0; attempt < 20; attempt++) {
          await admin.query('SELECT pg_stat_clear_snapshot()');
          const result = await admin.query(`SELECT count(*)::integer AS count FROM pg_stat_activity
            WHERE datname=current_database() AND application_name IN ('jambo-finance-mail-delivery','jambo-finance-mail-queue')`);
          remaining = result.rows[0].count;
          if (remaining === 0) return;
          // Pool.end has closed the owned sockets; allow bounded server-side
          // disconnect processing through the fixture's Unix relay.
          await delay(10);
        }
        assert.equal(remaining, 0, 'A completed drain must close both ordinary and queue pools');
      }
      async function run(referenceCapture) {
        const result = await drainMail({ settings: { ...ordinarySettings, databaseUrl: workerUrl, concurrency: 1,
          referenceCapture, staffNotices: false }, references,
          send: fakeSend, pace: action => action(), push: null, pushPace: action => action(),
          signal: AbortSignal.timeout(60_000), generation: () => 0,
          startupCleanup: async () => {}, log: event => logs.push(event), observe: value => observations.push(value) });
        assert.ok(result); await assertNoWorkerConnections(); return result;
      }
      async function enqueueOrdinary(index) {
        const id = identity(1000 + index), source = identity(10000 + index), ticket = identity(20000 + index);
        await admin.query('INSERT INTO general_support_event(id,ticket_id,action) VALUES($1,$2,$3)', [source, ticket, 'ticket.created']);
        await admin.query(`INSERT INTO mail_delivery(id,kind,source_id,ticket_id,recipient_email,locale,origin)
          VALUES($1,'support-queue',$2,$3,'support@jambofinance.com','en',$4)`, [id, source, ticket, base.origin]);
        await boss.send(deliveryQueueName, { deliveryId: id }, { id, expireInSeconds: 120 });
        return id;
      }
      let workerUrl;
      try {
        await bootstrap.connect();
        const guard = (await bootstrap.query("SELECT current_user AS owner,current_setting('listen_addresses') AS listen")).rows[0];
        assert.equal(guard.owner, 'case_reference_fixture_owner'); assert.equal(guard.listen, '');
        await bootstrap.query(`CREATE DATABASE ${database}`); databaseCreated = true;
        admin = new Client({ ...rootConfig, database, application_name: `case-reference-runtime-test-${suffix}` });
        await admin.connect();
        for (const ddl of await generateMigration(generateDrizzleJson({}), generateDrizzleJson({ mailDelivery }))) await admin.query(ddl);
        await admin.query('CREATE TABLE general_support_event(id uuid PRIMARY KEY,ticket_id uuid NOT NULL,action text NOT NULL)');
        await admin.query(renderQueueConstruction());
        await admin.query(`CREATE ROLE ${role} LOGIN`); roleCreated = true;
        await admin.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
        await admin.query(`GRANT USAGE ON SCHEMA public,application_jobs TO ${role}`);
        await admin.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public,application_jobs TO ${role}`);
        await admin.query(`GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public,application_jobs TO ${role}`);
        workerUrl = `postgresql://${role}@localhost/${database}?host=${encodeURIComponent(socket)}&port=55435`;
        boss = new PgBoss({ db: { executeSql: (statement, values) => admin.query(statement, values) },
          schema: 'application_jobs', migrate: false, createSchema: false, schedule: false, supervise: false,
          registerInstance: false, useListenNotify: false, persistWarnings: false, persistQueueStats: false,
          openTelemetry: { enabled: false } });
        await boss.start();
        await boss.createQueue(deliveryQueueName, { policy: 'standard', partition: false, notify: false,
          retryLimit: 5, retryDelay: 30, retryBackoff: true,
          retryDelayMax: 900, expireInSeconds: 120, retentionSeconds: 691_200, deleteAfterSeconds: 691_200 });

        await t.test('disabled capture performs no reference I/O and parks an empty ordinary drain', async () => {
          const result = await run(null);
          assert.equal(lists, 0); assert.equal(events.length, 0);
          assert.equal(result.observation.queuedCount, 0); assert.equal(result.observation.oldestQueuedAt, null);
          assert.equal(result.observation.nextDueAt, null); assert.equal(result.nextDueAt, null);
        });

        await t.test('a missing capture queue still permits an ordinary accepted email', async () => {
          const id = await enqueueOrdinary(1), result = await run(privateSettings);
          assert.equal(lists, 0);
          assert.ok(events.some(event => event[0] === 'send' && event[1] === id));
          assert.equal((await admin.query('SELECT state FROM mail_delivery WHERE id=$1', [id])).rows[0].state, 'accepted');
          assert.equal(result.observation.queuedCount, 0);
          assert.ok(result.nextDueAt > result.observation.observedAt);
          assert.ok(logs.some(event => event.event === 'case-reference.unavailable'));
        });

        await boss.createQueue(caseReferenceQueueName, caseReferenceQueueOptions);
        await t.test('fair native draining honors provider cooldown without counting references as outgoing email', async () => {
          events.length = 0; observations.length = 0; mode = 'rate-limit';
          for (let i = 2; i <= 66; i++) await enqueueOrdinary(i);
          const before = Date.now(), result = await run(privateSettings);
          assert.equal(events.filter(event => event[0] === 'send').length, 65);
          const firstReference = events.findIndex(event => event[0] === 'reference');
          assert.ok(firstReference > 0 && firstReference < 65, 'Reference capture must progress during the ordinary queue burst');
          const native = (await boss.findJobs(caseReferenceQueueName, { id: referenceId, limit: 1 }))[0];
          assert.equal(native.state, 'retry'); assert.equal(native.retryCount, 0);
          assert.equal(native.retryLimit, 11); assert.equal(native.retryDelay, 30);
          assert.ok(native.startAfter.getTime() >= before + 600_000);
          assert.ok(result.nextDueAt.getTime() >= before + 600_000);
          assert.equal(result.observation.nextDueAt, null);
          assert.deepEqual(observations.map(value => value.queuedCount), [2, 0], 'Only the two remaining ordinary jobs are counted at the fair round boundary');
          assert.ok(observations[0].oldestQueuedAt instanceof Date);
          assert.equal(observations.at(-1).oldestQueuedAt, null);
        });

        await t.test('discovery errors preserve ordinary progress and nonretryable evidence is retained for review', async () => {
          mode = 'discovery-failure'; const id = await enqueueOrdinary(67), before = events.length;
          const result = await run(privateSettings);
          assert.ok(events.slice(before).some(event => event[0] === 'send' && event[1] === id));
          assert.equal(result.observation.queuedCount, 0); assert.ok(result.nextDueAt > result.observation.observedAt);
          mode = 'review'; await run(privateSettings);
          const review = (await boss.findJobs(caseReferenceQueueName, { id: reviewId, limit: 1 }))[0];
          assert.equal(review.state, 'completed'); assert.deepEqual(review.output, { reason: 'reference-review-required' });
          assert.equal(review.retryCount, 0); assert.equal(review.deleteAfterSeconds, 691_200);
          assert.ok(logs.some(event => event.event === 'case-reference.review-required'));
        });

        await t.test('atomic native settlement has no visible fail/defer gap and fences stale or final attempts', async () => {
          nativePool = new Pool({ connectionString: workerUrl, max: 2, application_name: `case-reference-atomic-test-${suffix}` });
          const visible = [], chosenDeadlines = [];
          const settlementBoss = {
            findJobs: (...args) => boss.findJobs(...args), fail: (...args) => boss.fail(...args),
            async update(name, data, options) {
              visible.push((await admin.query('SELECT state FROM application_jobs.job WHERE name=$1 AND id=$2', [name, options.id])).rows[0].state);
              const inside = (await boss.findJobs(name, { id: options.id, limit: 1, db: options.db }))[0];
              chosenDeadlines.push({ native: inside.startAfter, chosen: options.startAfter });
              return boss.update(name, data, options);
            },
          };
          const settle = createCaseReferenceRateLimitSettlement({ boss: settlementBoss, queuePool: nativePool });
          const newClaim = async id => {
            await boss.send(caseReferenceQueueName, { deliveryId: id }, { id, ...caseReferenceQueueOptions });
            const [claim] = await boss.fetch(caseReferenceQueueName, { includeMetadata: true });
            assert.equal(claim.id, id); return claim;
          };
          const claim = await newClaim(atomicId), deadline = new Date(Date.now() + 600_000);
          await settle({ id: claim.id, retryCount: claim.retryCount }, deadline);
          const deferred = (await boss.findJobs(caseReferenceQueueName, { id: claim.id, limit: 1 }))[0];
          assert.equal(deferred.state, 'retry'); assert.equal(deferred.retryCount, claim.retryCount);
          assert.ok(deferred.startAfter >= deadline);
          assert.deepEqual(visible, ['active'], 'The separate observer must never see an early ready retry');
          assert.equal(chosenDeadlines[0].chosen.getTime(), Math.max(chosenDeadlines[0].native.getTime(), deadline.getTime()));
          await settle({ id: claim.id, retryCount: claim.retryCount }, new Date(Date.now() + 600_000));
          assert.equal(visible.length, 1, 'A settled attempt is not failed again');
          await admin.query("UPDATE application_jobs.job SET state='active',retry_count=11,started_on=application_jobs.job_now() WHERE name=$1 AND id=$2", [caseReferenceQueueName, claim.id]);
          await settle({ id: claim.id, retryCount: 11 }, new Date(Date.now() + 600_000));
          const terminal = (await boss.findJobs(caseReferenceQueueName, { id: claim.id, limit: 1 }))[0];
          assert.equal(terminal.state, 'failed'); assert.equal(terminal.retryCount, 11); assert.equal(visible.length, 1);

          const short = await newClaim(shorterId);
          await settle({ id: short.id, retryCount: short.retryCount }, new Date(Date.now() + 1000));
          assert.ok(chosenDeadlines[1].native > new Date(Date.now() + 1000));
          assert.equal(chosenDeadlines[1].chosen.getTime(), chosenDeadlines[1].native.getTime(), 'Provider delay cannot shorten native backoff');
          await admin.query("UPDATE application_jobs.job SET state='active',retry_count=1,started_on=application_jobs.job_now() WHERE name=$1 AND id=$2", [caseReferenceQueueName, short.id]);
          const before = (await boss.findJobs(caseReferenceQueueName, { id: short.id, limit: 1 }))[0];
          await settle({ id: short.id, retryCount: 0 }, new Date(Date.now() + 600_000));
          const after = (await boss.findJobs(caseReferenceQueueName, { id: short.id, limit: 1 }))[0];
          assert.equal(after.state, before.state); assert.equal(after.retryCount, before.retryCount);
          assert.equal(after.startAfter.getTime(), before.startAfter.getTime()); assert.equal(visible.length, 2);

          const lost = await newClaim(identity(5)), lostDeadline = new Date(Date.now() + 600_000);
          let loseCommit = true;
          const lossyPool = { async connect() {
            const connection = await nativePool.connect();
            return { async query(statement, values) {
              const result = await connection.query(statement, values);
              if (statement === 'COMMIT' && loseCommit) { loseCommit = false; throw new Error('synthetic lost committed acknowledgement'); }
              return result;
            }, release: broken => connection.release(broken) };
          } };
          const lossySettle = createCaseReferenceRateLimitSettlement({ boss: settlementBoss, queuePool: lossyPool });
          await assert.rejects(lossySettle({ id: lost.id, retryCount: lost.retryCount }, lostDeadline), /unavailable/);
          const committed = (await boss.findJobs(caseReferenceQueueName, { id: lost.id, limit: 1 }))[0];
          assert.equal(committed.state, 'retry'); assert.equal(committed.retryCount, lost.retryCount);
          assert.ok(committed.startAfter >= lostDeadline);
          await settle({ id: lost.id, retryCount: lost.retryCount }, new Date(Date.now() + 600_000));
          const restarted = (await boss.findJobs(caseReferenceQueueName, { id: lost.id, limit: 1 }))[0];
          assert.equal(restarted.startAfter.getTime(), committed.startAfter.getTime());
          assert.equal(restarted.retryCount, committed.retryCount);
          await nativePool.end(); nativePool = null;
          await assertNoWorkerConnections();
        });

        await t.test('document-only drain processes its native queue without claiming or changing ordinary Mail', { timeout: 30_000 }, async recovery => {
          const { queueName, touchIntervalSeconds: _touch, processorBudgetMilliseconds: _budget,
            maxAgeMilliseconds: _age, ...nativePolicy } = documentPolicy;
          await boss.createQueue(queueName, { ...nativePolicy, partition: false, notify: false });
          const task = { caseId: identity(800), versionId: identity(801), attemptId: identity(801) };
          const ordinaryId = await enqueueOrdinary(69);
          const queued = (await boss.findJobs(deliveryQueueName, { id: ordinaryId, limit: 1 }))[0];
          const delivery = (await admin.query('SELECT * FROM mail_delivery WHERE id=$1', [ordinaryId])).rows[0];
          const before = { lists, events: events.length, logs: logs.length };
          const flowClock = (await admin.query('SELECT flow_on FROM application_jobs.version')).rows;
          const seen = [], retries = [];
          const releaseEmpty = Promise.withResolvers();
          let emptyChecks = 0, observedBeforeEmpty;
          await boss.send(queueName, task, { id: task.attemptId });
          const socketPath = join(socket, `documents-${suffix}.sock`);
          const nativeConnect = Pool.prototype.connect;
          let injected = false, borrowedEnded = false, worker;
          const connectionFault = recovery.mock.method(Pool.prototype, 'connect', function (...args) {
            const pending = Reflect.apply(nativeConnect, this, args);
            // pool.query uses callback checkout; fail only the document adapter's
            // real borrowed connection, after pg-pool has removed its idle handler.
            if (args.length !== 0 || this.options.application_name !== 'jambo-finance-mail-queue') return pending;
            return pending.then(client => {
              if (!injected) {
                injected = true;
                client.once('end', () => { borrowedEnded = true; });
                client.connection.stream.destroy(Object.assign(new Error('Synthetic borrowed document connection loss'), { code: 'EHOSTUNREACH' }));
              }
              return client;
            });
          });
          try {
            worker = await startWorker({ DATABASE_URL: workerUrl, PUBLIC_APP_ORIGIN: base.origin,
            MAIL_POLL_SECONDS: '5', MAIL_WORKER_CONCURRENCY: '1', MAIL_WAKE_SOCKET_PATH: socketPath,
            STAFF_NOTICE_DELIVERY_ENABLED: 'true', STAFF_WEB_PUSH_ENABLED: 'true', CASE_EMAIL_REFERENCE_CAPTURE_ENABLED: 'true',
          }, event => logs.push(event), { documentProcessingOnly: true,
            documentProcessing: { policy: documentPolicy, ports: {
              async reconcile() {
                if (seen.length !== 1) return false;
                emptyChecks++;
                if (emptyChecks !== 1) throw new Error('An observed empty document lane must settle without another same-generation reconcile');
                observedBeforeEmpty = worker.snapshot().observedAt;
                await releaseEmpty.promise;
                return false;
              },
              async process(value, claim, remaining, active) {
                assert.deepEqual(value, task); assert.equal(claim.jobId, task.attemptId);
                assert.ok(remaining > 0 && remaining <= 120000); assert.equal(active.aborted, false); seen.push(value.attemptId); retries.push(claim.retryCount);
              },
            } },
            get send() { assert.fail('Document-only must not construct or use a sender'); },
            get push() { assert.fail('Document-only must not construct or use push'); },
            get referenceCapture() { assert.fail('Document-only must not construct or use reference capture'); },
          });
            const failureDeadline = performance.now() + 5000;
            const failureReported = () => logs.slice(before.logs).some(event =>
              event.event === 'document-processing.unavailable' || event.event === 'document-processing.drain-unavailable');
            while ((!injected || !failureReported()) && performance.now() < failureDeadline) await delay(10);
            assert.equal(injected, true, 'The native document connection must actually be interrupted');
            assert.equal(failureReported(), true, 'A lost borrowed connection must reach guarded failure reporting');
            assert.deepEqual(seen, [], 'Failed admission must not invoke the document processor');
            assert.equal((await boss.findJobs(queueName, { id: task.attemptId, limit: 1 }))[0].state, 'active');
            // Advance only this synthetic claim's age. The ordinary native
            // supervisor and unchanged retry policy must recover it themselves.
            const expired = await admin.query(`UPDATE application_jobs.job
              SET started_on=application_jobs.job_now()-interval '181 seconds',
                heartbeat_on=application_jobs.job_now()-interval '181 seconds'
              WHERE name=$1 AND id=$2 AND state='active'`, [queueName, task.attemptId]);
            assert.equal(expired.rowCount, 1);
            const deadline = performance.now() + 18000;
            while ((emptyChecks === 0 || worker.snapshot().observedAt === observedBeforeEmpty) && performance.now() < deadline) await delay(10);
            assert.equal(emptyChecks, 1, 'The recovered task must reach its first empty reconciliation');
            assert.notEqual(worker.snapshot().observedAt, observedBeforeEmpty,
              'A fresh queue observation must finish while the empty document reconciliation is still pending');
            assert.equal(worker.snapshot().phase, 'draining');
            assert.equal(worker.snapshot().queuedCount, 0);
            releaseEmpty.resolve();
            while (worker.snapshot().phase !== 'idle' && performance.now() < deadline) await delay(10);
            assert.equal(borrowedEnded, true, 'The broken native client must close');
            assert.equal(worker.snapshot().phase, 'idle');
            assert.equal(emptyChecks, 1, 'The same empty generation must park without another reconciliation');
            assert.equal(worker.snapshot().queuedCount, 0);
            assert.equal(worker.snapshot().lastOutcome, null);
            assert.deepEqual(seen, [task.attemptId]);
            assert.deepEqual(retries, [1], 'Only the recovered native attempt may process the document');
            const completed = (await boss.findJobs(queueName, { id: task.attemptId, limit: 1 }))[0];
            assert.equal(completed.state, 'completed'); assert.equal(completed.retryCount, 1);
            assert.deepEqual((await boss.findJobs(deliveryQueueName, { id: ordinaryId, limit: 1 }))[0], queued,
              'Native document supervision must not claim, fail or update an ordinary Mail job');
            assert.deepEqual((await admin.query('SELECT * FROM mail_delivery WHERE id=$1', [ordinaryId])).rows[0], delivery);
            assert.equal(lists, before.lists); assert.equal(events.length, before.events);
            assert.equal(logs.slice(before.logs).some(event => event.event === 'mail.outcome'), false);
            assert.deepEqual((await admin.query('SELECT flow_on FROM application_jobs.version')).rows, flowClock,
              'Document-only startup must not run the global native dependency-flow resolver');
            await assertNoWorkerConnections();
          } finally {
            releaseEmpty.resolve();
            try { if (worker) await worker.stop(); } finally { connectionFault.mock.restore(); }
          }
          await assert.rejects(lstat(socketPath), { code: 'ENOENT' });
          await assertNoWorkerConnections();
        });

        await t.test('document singleton keeps later Mail wakes moving and closes active-only waits', { timeout: 30_000 }, async () => {
          const { queueName, touchIntervalSeconds: _touch, processorBudgetMilliseconds: _budget,
            maxAgeMilliseconds: _age, ...nativePolicy } = documentPolicy;
          await boss.createQueue(queueName, { ...nativePolicy, partition: false, notify: false });
          const tasks = [90, 91].map(n => ({ caseId: identity(n + 100), versionId: identity(n + 200), attemptId: identity(n + 200) }));
          const seen = []; let generation = 0, entered, release;
          const started = new Promise(resolve => { entered = resolve; });
          const gate = new Promise(resolve => { release = resolve; });
          const stop = new AbortController();
          const ports = { async reconcile() { return false; }, async process(value, claim, remaining, active) {
            seen.push(value.attemptId); assert.equal(claim.jobId, value.attemptId);
            assert.ok(remaining > 0 && remaining <= 120000); assert.equal(active.aborted, false);
            entered(); await gate;
          } };
          nativePool = new Pool({ connectionString: workerUrl, max: 2, application_name: `document-second-consumer-${suffix}` });
          const peer = new PgBoss({ db: { executeSql: (sql, values) => nativePool.query(sql, values) },
            schema: 'application_jobs', migrate: false, createSchema: false, schedule: false, supervise: false,
            registerInstance: false, useListenNotify: false, persistWarnings: false, persistQueueStats: false });
          let running;
          try {
            await peer.start();
            await boss.send(queueName, tasks[0], { id: tasks[0].attemptId });
            running = drainMail({ settings: { ...ordinarySettings, databaseUrl: workerUrl, concurrency: 2,
              referenceCapture: null, staffNotices: false }, documentProcessing: { ports, policy: documentPolicy },
            send: fakeSend, pace: action => action(), push: null, pushPace: action => action(),
            signal: stop.signal, generation: () => generation, startupCleanup: async () => {},
            log: event => logs.push(event), observe: value => observations.push(value) });
            await Promise.race([started, running.then(() => { throw new Error('Document drain ended before the gate'); }),
              delay(5000, undefined, { signal: stop.signal }).then(() => { throw new Error('Document callback did not start'); })]);
            await boss.send(queueName, tasks[1], { id: tasks[1].attemptId });
            assert.deepEqual(await peer.fetch(queueName, { batchSize: 1, includeMetadata: true }), [],
              'A second real consumer cannot claim a different singleton task while the first is active');
            const id = await enqueueOrdinary(68); generation++;
            const until = performance.now() + 5000;
            while (!events.some(event => event[0] === 'send' && event[1] === id) && performance.now() < until) await delay(10);
            assert.ok(events.some(event => event[0] === 'send' && event[1] === id), 'New Mail progresses before the document gate is released');
            assert.deepEqual(seen, [tasks[0].attemptId]);
            assert.equal((await boss.findJobs(queueName, { id: tasks[0].attemptId, limit: 1 }))[0].state, 'active');
            release(); await running;
            assert.deepEqual(seen, tasks.map(value => value.attemptId));
            for (const value of tasks) assert.equal((await boss.findJobs(queueName, { id: value.attemptId, limit: 1 }))[0].state, 'completed');
            await assertNoWorkerConnections();
          } finally {
            stop.abort(); release(); if (running) await Promise.allSettled([running]);
            await peer.stop({ graceful: false }); await nativePool.end(); nativePool = null;
          }
        });
      } finally {
        ordinarySettings.deliveryKey.fill(0);
        if (nativePool) await nativePool.end();
        if (boss) await boss.stop({ graceful: false });
        if (admin) await admin.end();
        if (databaseCreated) await bootstrap.query(`DROP DATABASE ${database} WITH (FORCE)`);
        if (roleCreated) await bootstrap.query(`DROP ROLE ${role}`);
        await bootstrap.end();
      }
    });

});

describe('Case reference readiness', () => {
  test('native readiness requires the exact reference schema, narrow role and installed queue without writes',
    { skip: !process.env.JAMBO_CASE_REFERENCE_TEST_SOCKET }, async () => {
      const socket = process.env.JAMBO_CASE_REFERENCE_TEST_SOCKET;
      assert.match(socket, /^\/private\/tmp\/jambo-case-reference-fixture-[a-z0-9]+$/);
      const { default: { Client } } = await import('pg');
      const { PgBoss } = await import('pg-boss');
      const { createRequire } = await import('node:module');
      const { mailDelivery } = await import('@jambo-finance/mail/delivery-schema');
      const { renderQueueConstruction } = await import('@jambo-finance/mail/migrations');
      const { checkCaseProviderReferenceReadiness } = await import('../dist/case-outbound-reference.js');
      const webRequire = createRequire(new URL('../../web/package.json', import.meta.url));
      const { generateDrizzleJson, generateMigration } = webRequire('drizzle-kit/api');
      const suffix = randomBytes(5).toString('hex'), database = `reference_ready_${suffix}`, role = `reference_reader_${suffix}`;
      const root = { host: socket, port: 55435, database: 'postgres', user: 'case_reference_fixture_owner' };
      const bootstrap = new Client(root); let admin, databaseCreated = false, roleCreated = false, connections = 0;
      const appName = `reference-readiness-${suffix}`;
      try {
        await bootstrap.connect();
        const guard = (await bootstrap.query("SELECT current_user AS owner,current_setting('listen_addresses') AS listen")).rows[0];
        assert.deepEqual(guard, { owner: root.user, listen: '' });
        await bootstrap.query(`CREATE DATABASE ${database}`); databaseCreated = true;
        admin = new Client({ ...root, database }); await admin.connect();
        for (const ddl of await generateMigration(generateDrizzleJson({}), generateDrizzleJson({ mailDelivery }))) await admin.query(ddl);
        await admin.query(await readFile(new URL('../../web/migrations/drafts/tax-filing-case-email-references.sql', import.meta.url), 'utf8'));
        const constraints = (await admin.query(`SELECT conname,pg_get_constraintdef(oid,false) AS definition FROM pg_constraint
          WHERE conrelid='public.tax_filing_case_email_reference'::regclass ORDER BY conname`)).rows;
        await writeFile(new URL('../../../../readiness-schema.json', import.meta.url), JSON.stringify({ postgres: '18.6',
          constraints: Object.fromEntries(constraints.map(row => [row.conname, { definition: row.definition,
            sha256: createHash('sha256').update(row.definition).digest('hex') }])) }, null, 2)+'\n', { mode: 0o600 });
        await admin.query(renderQueueConstruction());
        const boss = new PgBoss({ db: { executeSql: (sql, values) => admin.query(sql, values) },
          schema: 'application_jobs', migrate: false, createSchema: false, schedule: false, supervise: false, registerInstance: false });
        await boss.createQueue(caseReferenceQueueName, caseReferenceQueueOptions);
        await admin.query(`CREATE ROLE ${role} LOGIN`); roleCreated = true;
        await admin.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
        await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
        await admin.query(`GRANT SELECT(id,kind,state,provider_message_id,recipient_email,expires_at,accepted_at,created_at)
          ON public.mail_delivery TO ${role}`);
        await admin.query(`GRANT SELECT ON public.tax_filing_case_email_reference TO ${role}`);
        await admin.query(`GRANT INSERT(mailbox,delivery_id,provider_message_id,recipient_email,expires_at,internet_message_id,
          source_profile_id,evidence_kind,provider_email_reference,provider_mailagent_key,provider_from_address,
          provider_processed_at,provider_delivered_at,delivery_accepted_at,delivery_created_at)
          ON public.tax_filing_case_email_reference TO ${role}`);
        const settings = { databaseUrl: `postgresql://${root.user}@localhost/${database}`, referenceCapture: {
          databaseUrl: `postgresql://${role}@localhost/${database}?sslmode=verify-full`, since: new Date(), fromAddress: 'accounts@example.invalid',
          clientId: 'synthetic-client', clientSecret: 'synthetic-secret', refreshToken: 'synthetic-refresh', mailAgentKey: '2d6f.synthetic.primary' } };
        const openConnection = async url => {
          const user = decodeURIComponent(new URL(url).username);
          const client = new Client({ ...root, database, user, application_name: appName }); await client.connect(); connections++;
          let closed = false;
          return { query: (sql, values) => client.query(sql, values), async close() {
            if (!closed) { closed = true; await client.end(); connections--; }
          } };
        };
        const verify = () => checkCaseProviderReferenceReadiness(settings, AbortSignal.timeout(10_000), { openConnection });
        assert.equal(await verify(), undefined); assert.equal(connections, 0);
        for (const [grant, revoke] of [
          [`GRANT SELECT(encrypted_payload) ON public.mail_delivery TO ${role}`, `REVOKE SELECT(encrypted_payload) ON public.mail_delivery FROM ${role}`],
          [`GRANT UPDATE(state) ON public.mail_delivery TO ${role}`, `REVOKE UPDATE(state) ON public.mail_delivery FROM ${role}`],
          [`GRANT INSERT(raw_sha256) ON public.tax_filing_case_email_reference TO ${role}`, `REVOKE INSERT(raw_sha256) ON public.tax_filing_case_email_reference FROM ${role}`],
          [`GRANT CREATE ON SCHEMA public TO ${role}`, `REVOKE CREATE ON SCHEMA public FROM ${role}`],
        ]) {
          await admin.query(grant); try { await assert.rejects(verify()); } finally { await admin.query(revoke); }
          assert.equal(connections, 0);
        }
        await admin.query('CREATE TABLE public.synthetic_private_data(id text)');
        await admin.query(`GRANT SELECT ON public.synthetic_private_data TO ${role}`);
        await assert.rejects(verify());
        await admin.query(`REVOKE SELECT ON public.synthetic_private_data FROM ${role}`);
        await admin.query('UPDATE application_jobs.version SET version=45');
        await assert.rejects(verify()); await admin.query('UPDATE application_jobs.version SET version=46');
        await boss.updateQueue(caseReferenceQueueName, { retryDelay: 1 });
        await assert.rejects(verify()); await boss.updateQueue(caseReferenceQueueName, { retryDelay: caseReferenceQueueOptions.retryDelay });
        await admin.query('ALTER TABLE public.tax_filing_case_email_reference ALTER COLUMN source_profile_id DROP NOT NULL');
        await assert.rejects(verify());
        await admin.query('ALTER TABLE public.tax_filing_case_email_reference ALTER COLUMN source_profile_id SET NOT NULL');
        const originalIdentity = constraints.find(row => row.conname === 'case_email_reference_identity_ck').definition;
        await admin.query('ALTER TABLE public.tax_filing_case_email_reference DROP CONSTRAINT case_email_reference_identity_ck');
        await admin.query('ALTER TABLE public.tax_filing_case_email_reference ADD CONSTRAINT case_email_reference_identity_ck CHECK(true)');
        await assert.rejects(verify(), 'a renamed CHECK(true) must not certify the source schema');
        await admin.query('ALTER TABLE public.tax_filing_case_email_reference DROP CONSTRAINT case_email_reference_identity_ck');
        await admin.query(`ALTER TABLE public.tax_filing_case_email_reference ADD CONSTRAINT case_email_reference_identity_ck ${originalIdentity}`);
        await boss.deleteQueue(caseReferenceQueueName); await assert.rejects(verify());
        await boss.createQueue(caseReferenceQueueName, caseReferenceQueueOptions);
        assert.equal(await verify(), undefined); assert.equal(connections, 0);
        const sessions = await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1 AND application_name=$2', [database, appName]);
        assert.equal(sessions.rows[0].n, 0);
        assert.equal((await admin.query('SELECT count(*)::int AS n FROM public.tax_filing_case_email_reference')).rows[0].n, 0);
        assert.equal((await admin.query('SELECT count(*)::int AS n FROM application_jobs.job')).rows[0].n, 0);
      } finally {
        if (admin) await admin.end();
        if (databaseCreated) await bootstrap.query(`DROP DATABASE ${database} WITH(FORCE)`);
        if (roleCreated) await bootstrap.query(`DROP ROLE ${role}`);
        await bootstrap.end();
      }
    });
});
