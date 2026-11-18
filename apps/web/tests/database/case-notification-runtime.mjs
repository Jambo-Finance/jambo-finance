import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { buildGeneralSupportMailGrantStatements } from '../../scripts/general-support-mail-permissions.mjs';
import { buildCaseNotificationGrantStatements } from '../../scripts/case-notification-permissions.mjs';
import { loadSources } from './client-case-conversation-runtime.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const repository = path.resolve(app, '../..');
const require = createRequire(path.join(app, 'package.json'));
const { Pool } = require('pg');
const { generateDrizzleJson, generateMigration } = require('drizzle-kit/api');
export const caseNotificationFixtureOrigin = 'https://tax-filing-case-fixture.example.test';

/** A caller may select an isolated reviewed source snapshot. Only its declared
 * app/mail/worker packages and explicit built engine files are consumed; no env,
 * connection string, credentials or arbitrary source path is loaded. */
export async function loadCaseNotificationEngine(sourceRoot = repository) {
  const root = await realpath(sourceRoot), sourceApp = path.join(root, 'apps/web');
  for (const [relative, expected] of [['apps/web', '@jambo-finance/web'], ['packages/mail', '@jambo-finance/mail'], ['apps/worker', '@jambo-finance/worker']]) {
    assert.equal(JSON.parse(await readFile(path.join(root, relative, 'package.json'), 'utf8')).name, expected);
  }
  const mail = new Map();
  for (const name of ['types', 'components/guiding-thread-email', 'config', 'contracts', 'crypto', 'delivery-schema', 'migrations', 'queue']) {
    mail.set(`@jambo-finance/mail/${name}`, await import(pathToFileURL(path.join(root, 'packages/mail/dist', `${name}.js`)).href));
  }
  assert.equal(typeof mail.get('@jambo-finance/mail/queue').enqueueCaseReply, 'function', 'Build the reviewed case-enabled shared package before this fixture');
  const { PostgresDeliveryRepository } = await import(pathToFileURL(path.join(root, 'apps/worker/dist/postgres-repository.js')).href);
  const { createDeliveryProcessor } = await import(pathToFileURL(path.join(root, 'apps/worker/dist/process-delivery.js')).href);
  const { PostgresStaffNoticeDeliveryRepository, createStaffNoticeProcessor } =
    await import(pathToFileURL(path.join(root, 'apps/worker/dist/staff-notice-delivery.js')).href);
  const engineRequire = createRequire(path.join(root, 'packages/mail/package.json'));
  const { PgBoss } = await import(pathToFileURL(engineRequire.resolve('pg-boss')).href);
  assert.equal(typeof PostgresDeliveryRepository, 'function'); assert.equal(typeof createDeliveryProcessor, 'function');
  assert.equal(typeof PgBoss, 'function');
  return { root, sourceApp, mail, PgBoss, PostgresDeliveryRepository, createDeliveryProcessor,
    PostgresStaffNoticeDeliveryRepository, createStaffNoticeProcessor };
}

export async function loadCaseNotificationServices(engine, origin = caseNotificationFixtureOrigin) {
  const sourceFile = name => path.join(engine.sourceApp, 'src', `${name}.ts`);
  const copy = await readFile(sourceFile('email/copy'), 'utf8');
  const catalogs = [...copy.matchAll(/from\s+['"]([^'"]+\.json)['"]/g)].map(match =>
    path.relative(path.join(engine.sourceApp, 'src'), path.resolve(engine.sourceApp, 'src/email', match[1])));
  const names = ['database/authentication', 'database/staff-access', 'database/tax-filing-cases',
    'database/tax-filing-case-messages', 'database/tax-filing-case-notifications', 'database/tax-filing-case-staff-notices',
    'server/tax-filing-cases/notifications', 'server/tax-filing-cases/notification-content', 'server/tax-filing-cases/notification-state',
    'email/copy', 'email/render.tsx', 'email/types', 'email/templates/index.tsx', 'email/components/guiding-thread-email.tsx', ...catalogs];
  // notification-content directly imports the selected case catalogs as well.
  for (const locale of ['en', 'sw']) names.push(`../message-catalogs/emails/case-reply/${locale}.json`);
  const load = await loadSources([...new Set(names)], new Map([
    [sourceFile('configuration/authentication-access'), { getAuthenticationOrigin: () => origin }],
  ]), origin, { appDirectory: engine.sourceApp, bareReplacements: engine.mail });
  return { ...load('server/tax-filing-cases/notifications'),
    ...load('server/tax-filing-cases/notification-content'), ...load('server/tax-filing-cases/notification-state'),
    preferenceSchema: load('database/tax-filing-case-notifications'),
    staffNoticeSchema: load('database/tax-filing-case-staff-notices') };
}

async function applyNewFixtureTables(owner, engine, services, staffNotices = false) {
  const general = await import(pathToFileURL(path.join(engine.sourceApp, 'tests/database/general-support-mail-fixture.mjs')).href);
  if ((await owner.query("SELECT to_regclass('public.mail_delivery') AS name")).rows[0].name === null) {
    const { baseline, snapshot } = await general.currentGeneralSupportMailSnapshot();
    for (const statement of await generateMigration(baseline, snapshot)) {
      assert.match(statement, /^\s*(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE)/);
      await owner.query(statement);
    }
  }
  const expectedColumns = ['tax_filing_case_id', 'case_message_id', 'membership_revision', 'case_payload_hash'];
  const { rows: columns } = await owner.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='mail_delivery'");
  for (const column of expectedColumns) assert.ok(columns.some(row => row.column_name === column), 'The fresh fixture must contain the reviewed case delivery schema');
  const caseTables = { ...services.preferenceSchema, ...(staffNotices ? services.staffNoticeSchema : {}) };
  for (const [name, schema] of Object.entries(caseTables)) {
    assert.ok(['taxFilingCaseNotificationPreference', 'taxFilingCaseStaffNotice'].includes(name));
    const snapshot = generateDrizzleJson({ [name]: schema });
    const [table] = Object.keys(snapshot.tables);
    assert.ok(['public.tax_filing_case_notification_preference', 'public.tax_filing_case_staff_notice'].includes(table));
    if ((await owner.query('SELECT to_regclass($1) AS name', [table])).rows[0].name !== null) continue;
    for (const statement of await generateMigration(generateDrizzleJson({}), snapshot)) {
      assert.match(statement, /^(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE)/); await owner.query(statement);
    }
  }
  const queue = engine.mail.get('@jambo-finance/mail/migrations');
  if ((await owner.query("SELECT to_regclass('application_jobs.job') AS name")).rows[0].name === null) {
    await owner.query(queue.renderQueueConstruction());
  }
  const queueName = engine.mail.get('@jambo-finance/mail/contracts').deliveryQueueName;
  await owner.query('SELECT application_jobs.create_queue($1,$2::jsonb)', [queueName, JSON.stringify({ policy: 'standard', notify: false })]);
  if (staffNotices) {
    const { staffNoticeDelivery } = engine.mail.get('@jambo-finance/mail/delivery-schema');
    const snapshot = generateDrizzleJson({ staffNoticeDelivery });
    assert.deepEqual(Object.keys(snapshot.tables), ['public.staff_notice_delivery']);
    for (const statement of await generateMigration(generateDrizzleJson({}), snapshot)) {
      assert.match(statement, /^(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE)/); await owner.query(statement);
    }
    const name = engine.mail.get('@jambo-finance/mail/contracts').staffNoticeQueueName;
    await owner.query('SELECT application_jobs.create_queue($1,$2::jsonb)', [name, JSON.stringify({ policy: 'standard', notify: false })]);
  }
}

/** Consumed by the PG suite and the maintained browser fixture. All roles, DDL
 * and pools are constrained to the already-owned fixture before use. There is
 * no pg-boss startup/background producer lifecycle and no SES client here. */
export async function prepareCaseNotificationMail({ owner, runtimeRole }, options = {}) {
  assert.match(owner.options.host, /^\/tmp\/tax-filing-case-schema-[A-Za-z0-9]+$/);
  assert.equal(owner.options.user, 'tax_filing_case_schema_fixture');
  assert.equal((await owner.query('SELECT inet_server_addr() AS address')).rows[0].address, null);
  assert.match(runtimeRole, /^[a-z_][a-z0-9_]{0,55}$/);
  const origin = options.origin ?? caseNotificationFixtureOrigin;
  const engine = options.engine ?? await loadCaseNotificationEngine(options.sourceRoot);
  const services = await loadCaseNotificationServices(engine, origin);
  const deliveryKey = randomBytes(32);
  let workerPool, ended = false;
  try {
    await applyNewFixtureTables(owner, engine, services, options.staffNotices === true);
    for (const statement of buildGeneralSupportMailGrantStatements(runtimeRole, 'web')) await owner.query(statement);
    for (const statement of buildCaseNotificationGrantStatements(runtimeRole, 'web', { staffNotices: options.staffNotices === true })) await owner.query(statement);
    const workerRole = `${runtimeRole}_worker`;
    await owner.query(`CREATE ROLE "${workerRole}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    for (const statement of buildGeneralSupportMailGrantStatements(workerRole, 'worker')) await owner.query(statement);
    for (const statement of buildCaseNotificationGrantStatements(workerRole, 'worker', { staffNotices: options.staffNotices === true })) await owner.query(statement);
    workerPool = new Pool({ ...owner.options, user: workerRole, max: 2, application_name: 'case_notification_worker_fixture' });
    const { rows: [identity] } = await workerPool.query(`SELECT current_user AS role,session_user AS login,inet_server_addr() AS address,
      r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,r.rolinherit,
      has_schema_privilege(current_user,'public','CREATE') AS can_create,
      pg_has_role(current_user,'tax_filing_case_schema_fixture','MEMBER') AS owner_member
      FROM pg_roles r WHERE r.rolname=current_user`);
    assert.equal(identity.role, workerRole); assert.equal(identity.login, workerRole); assert.equal(identity.address, null);
    for (const key of ['rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolreplication', 'rolbypassrls', 'rolinherit', 'can_create', 'owner_member']) assert.equal(identity[key], false, key);
    const repository = new engine.PostgresDeliveryRepository(workerPool);
    const captured = [], safeLogs = [];
    let transport = async message => { captured.push(message); return `synthetic-ses-${captured.length}`; };
    const processor = engine.createDeliveryProcessor({ repository, deliveryKey, origin,
      send: (message, signal) => transport(message, signal), log: entry => safeLogs.push(entry),
      ...(options.now ? { now: options.now } : {}) });
    const staffCaptured = [], staffSafeLogs = [];
    const staffRepository = options.staffNotices ? new engine.PostgresStaffNoticeDeliveryRepository(workerPool) : null;
    let staffTransport = async message => { staffCaptured.push(message); return `synthetic-staff-${staffCaptured.length}`; };
    const staffProcessor = staffRepository && engine.createStaffNoticeProcessor({
      repository: staffRepository, origin, send: (message, signal) => staffTransport(message, signal),
      emailPace: (work) => work(() => {}), pushPace: (work) => work(() => {}),
      push: null, invalidPushConfiguration: false, log: entry => staffSafeLogs.push(entry),
    });
    const writer = services.createCaseReplyNotificationWriter({ origin, deliveryKey });
    async function inspect() {
      const { rows } = await workerPool.query(`SELECT id,kind,state,attempts,last_failure_code AS "failureCode",
        skip_reason AS "skipReason" FROM mail_delivery WHERE kind='case-reply' ORDER BY created_at,id LIMIT 100`);
      return { fakeTransportCalls: captured.length, deliveries: rows };
    }
    async function step() {
      const { rows } = await workerPool.query("SELECT id FROM mail_delivery WHERE kind='case-reply' AND state='pending' ORDER BY created_at,id LIMIT 50");
      const outcomes = [];
      for (const row of rows) outcomes.push(await processor(row.id));
      return { outcomes, ...await inspect() };
    }
    async function close() { if (ended) return; ended = true; await workerPool.end(); deliveryKey.fill(0); }
    return { liveEmail: false, engine, services, repository, processor, workerPool, workerRole,
      deliveryKey, captured, safeLogs, setTransport(value) { assert.equal(typeof value, 'function'); transport = value; },
      staffRepository, staffProcessor, staffCaptured, staffSafeLogs,
      setStaffTransport(value) { assert.equal(typeof value, 'function'); staffTransport = value; },
      runtimeOptions: { caseNotifications: { enqueueCaseReplyNotification: writer,
        readCaseEmailDelivery: services.readCaseEmailDelivery, caseEmailDeliveryStates: services.caseEmailDeliveryStates },
      ...(options.staffNotices ? { caseStaffNotices: true } : {}) },
      async connect() {}, step, inspect, close };
  } catch (error) {
    if (workerPool) await workerPool.end(); deliveryKey.fill(0); throw error;
  }
}
