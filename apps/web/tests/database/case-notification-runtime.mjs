import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { access, readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { buildGeneralSupportMailGrantStatements, buildPgBossQueueGrantStatements } from '../../scripts/general-support-mail-permissions.mjs';
import { buildCaseNotificationGrantStatements } from '../../scripts/case-notification-permissions.mjs';
import { loadSources } from './client-case-conversation-runtime.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const repository = path.resolve(app, '../..');
const require = createRequire(path.join(app, 'package.json'));
const { Pool } = require('pg');
const { sql } = require('drizzle-orm');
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

const reviewReadyWorkerRole = 'fixture_review_ready_mail';
const filingUpdateWorkerRole = 'fixture_filing_update_mail';
const documentRequestWorkerRole = 'fixture_document_request_mail';

async function assertReviewReadyFixture(owner) {
  assert.ok(!process.env.MAIL_WAKE_SOCKET_PATH && !process.env.MAIL_WAKE_RELAY_SECRET);
  assert.match(owner.options.host, /^\/tmp\/tax-filing-case-schema-[A-Za-z0-9]+$/);
  assert.equal(owner.options.user, 'tax_filing_case_schema_fixture');
  assert.equal(owner.options.database, 'postgres');
  const { rows: [identity] } = await owner.query(`SELECT current_user AS role, current_database() AS database,
    inet_server_addr() AS address, current_setting('data_directory') AS data`);
  assert.equal(identity.role, owner.options.user);
  assert.equal(identity.database, owner.options.database);
  assert.equal(identity.address, null);
  assert.equal(await realpath(identity.data), await realpath(path.join(owner.options.host, 'data')));
  return identity.data;
}

export function prepareReviewReadyBrowserMail(options) {
  return prepareBrowserMail(options, 'review-ready', reviewReadyWorkerRole);
}

export function prepareFilingUpdateBrowserMail(options) {
  return prepareBrowserMail(options, 'filing-update', filingUpdateWorkerRole);
}

export async function prepareDocumentRequestBrowserMail(options) {
  return prepareBrowserMail(options, 'document-request', documentRequestWorkerRole);
}

export async function prepareReplacementNeededBrowserMail(options) {
  return prepareBrowserMail(options, 'replacement-needed', replacementNeededWorkerRole);
}

// Install only the migrations needed by this notice, in their registered order.
async function installBrowserMailSchema(connection, kind) {
  async function apply(name) {
    await connection.query(await readFile(new URL(`../../migrations/${name}.sql`, import.meta.url), 'utf8'));
  }
  if (kind === 'review-ready' || kind === 'filing-update') {
    const { rows: [schema] } = await connection.query(`SELECT EXISTS (SELECT 1 FROM pg_attribute
      WHERE attrelid = 'public.mail_delivery'::regclass AND attname = 'case_return_review_event_id' AND NOT attisdropped) AS installed,
      to_regclass('application_jobs.job') AS queue`);
    if (!schema.installed) await apply('0032_review_ready_mail');
    if (kind === 'filing-update') {
      // The review migration replaces the kind constraint. Check it afterwards.
      const { rows: [notices] } = await connection.query(`SELECT EXISTS (SELECT 1 FROM pg_attribute
        WHERE attrelid='public.mail_delivery'::regclass AND attname='case_replacement_request_id' AND NOT attisdropped) AS replacement,
        EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.mail_delivery'::regclass
          AND conname='mail_delivery_kind_ck' AND strpos(pg_get_constraintdef(oid), $1)>0) AS filing`, [kind]);
      if (!notices.replacement) await apply('0035_replacement_needed_mail');
      if (!notices.filing) await apply('0036_filing_update_mail');
    }
    return schema.queue;
  }

  const documentRequest = kind === 'document-request';
  const laterMigrations = documentRequest ? `
      EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.mail_delivery'::regclass
        AND conname='mail_delivery_kind_ck' AND strpos(pg_get_constraintdef(oid), 'filing-update')>0) AS filing_update,
      EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.mail_delivery'::regclass
        AND conname='mail_delivery_kind_ck' AND strpos(pg_get_constraintdef(oid), 'document-request')>0) AS installed,` : '';
  const { rows: [schema] } = await connection.query(`SELECT
      EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.mail_delivery'::regclass
        AND attname='case_return_review_event_id' AND NOT attisdropped) AS review_ready,
      EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.mail_delivery'::regclass
        AND attname='case_replacement_request_id' AND NOT attisdropped) AS replacement_needed,${laterMigrations}
      to_regclass('application_jobs.job') AS queue`);
  if (!documentRequest) {
    assert.ok(!schema.replacement_needed || schema.review_ready, 'Replacement notice schema requires the preceding Mail migration.');
  }
  if (!schema.review_ready) await apply('0032_review_ready_mail');
  if (!schema.replacement_needed) await apply('0035_replacement_needed_mail');
  if (documentRequest && !schema.filing_update) await apply('0036_filing_update_mail');
  if (documentRequest && !schema.installed) await apply('0041_document_request_mail');
  return schema.queue;
}

async function grantBrowserMailWebAccess(connection, kind, webRole) {
  const preferenceColumns = 'tax_filing_case_id,user_id,membership_revision,locale';
  if (kind === 'replacement-needed' || kind === 'document-request') {
    const requestColumn = kind === 'replacement-needed' ? 'case_replacement_request_id,' : '';
    const columns = `id,kind,source_id,tax_filing_case_id,${requestColumn}requester_user_id,membership_revision,recipient_email,locale,origin`;
    await connection.query(`GRANT INSERT (${columns}) ON public.mail_delivery TO "${webRole}"`);
    await connection.query(`GRANT SELECT (${columns},state,attempt_token,lease_expires_at) ON public.mail_delivery TO "${webRole}"`);
    await connection.query(`GRANT SELECT (${preferenceColumns})
      ON public.tax_filing_case_notification_preference TO "${webRole}"`);
    return;
  }

  const producerColumns = 'id,kind,source_id,tax_filing_case_id,case_return_client_grant_id,requester_user_id,'
    + 'membership_revision,recipient_email,locale,origin'
    + (kind === 'review-ready' ? ',case_return_review_event_id,case_return_version_id,case_return_review_revision' : '');
  await connection.query(`GRANT INSERT (${producerColumns}) ON mail_delivery TO "${webRole}"`);
  await connection.query(`GRANT SELECT (${producerColumns},case_message_id,state,attempt_token,lease_expires_at)
      ON mail_delivery TO "${webRole}"`);
  await connection.query(`GRANT SELECT (${preferenceColumns}), INSERT (${preferenceColumns},updated_at),
      UPDATE (membership_revision,locale,updated_at) ON public.tax_filing_case_notification_preference TO "${webRole}"`);
  const { rows: [preference] } = await connection.query(`SELECT bool_and(has_column_privilege($1,
      'public.tax_filing_case_notification_preference', preference_column, 'SELECT')) AS readable
      FROM unnest(string_to_array($2, ',')) AS preference_column`, [webRole, preferenceColumns]);
  assert.equal(preference.readable, true);
}

async function prepareBrowserMail({ owner, webRole }, kind, workerRole) {
  await assertReviewReadyFixture(owner);
  assert.match(webRole, /^fixture_[a-z_]{1,55}$/);
  assert.notEqual(webRole, workerRole);
  const { mail } = await loadCaseNotificationEngine();
  const { deliveryQueueName } = mail.get('@jambo-finance/mail/contracts');
  const { renderQueueConstruction } = mail.get('@jambo-finance/mail/migrations');
  const connection = await owner.connect();
  try {
    await connection.query('BEGIN');
    const queue = await installBrowserMailSchema(connection, kind);
    if (queue === null) await connection.query(renderQueueConstruction());
    await connection.query('SELECT application_jobs.create_queue($1,$2::jsonb)',
      [deliveryQueueName, JSON.stringify({ policy: 'standard', notify: false })]);

    await grantBrowserMailWebAccess(connection, kind, webRole);
    for (const grant of buildPgBossQueueGrantStatements(webRole, 'producer')) await connection.query(grant);
    const worker = await connection.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [workerRole]);
    if (worker.rowCount === 0) {
      await connection.query(`CREATE ROLE ${workerRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    }
    for (const grant of buildGeneralSupportMailGrantStatements(workerRole, 'worker')) await connection.query(grant);
    // Document requests check the file-request table with the actual worker login at capture.
    if (kind !== 'document-request') {
      const prohibited = kind === 'replacement-needed'
        ? `has_any_column_privilege(rolname, 'public.tax_filing_case_intake_page_request', 'SELECT')
      OR has_any_column_privilege(rolname, 'public.tax_filing_case_intake_page_response', 'SELECT')
      OR has_column_privilege(rolname, 'public.mail_delivery', 'case_replacement_request_id', 'UPDATE')`
        : "has_column_privilege(rolname, 'public.tax_filing_case_reviewed_return_event', 'snapshot', 'SELECT')";
      const { rows: [privilege] } = await connection.query(`SELECT NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolinherit
      OR rolreplication OR rolbypassrls OR has_schema_privilege(rolname, 'public', 'CREATE')
      OR pg_has_role(rolname, 'tax_filing_case_schema_fixture', 'MEMBER')
      OR ${prohibited}) AS restricted
      FROM pg_roles WHERE rolname=$1`, [workerRole]);
      assert.equal(privilege.restricted, true);
    }
    await connection.query('COMMIT');
  } catch (error) { await connection.query('ROLLBACK'); throw error; }
  finally { connection.release(); }
}

/** Capture the one approved-return notice in memory and let the browser follow only its actual link. */
export async function captureReviewReadyBrowserMail(options) {
  if (options.captureOnly !== true) return captureConversationNoticeBrowserMail(options, 'review-ready', reviewReadyWorkerRole);
  const { owner, database, origin, fixtureDirectory, caseId, userId, expected, policy, readProtectedNoticeLink } = options;
  await assertReviewReadyFixture(owner);
  assert.equal(fixtureDirectory, owner.options.host);
  assert.equal(typeof readProtectedNoticeLink, 'function');
  const { rows } = await owner.query(`SELECT lower(u.email) AS email,
    (SELECT count(*)::int FROM public.mail_delivery d WHERE d.tax_filing_case_id=c.id AND d.kind='review-ready') AS notices
    FROM public.tax_filing_case c JOIN public."user" u ON u.id=c.created_by_user_id AND u.email_verified
    WHERE c.id=$1 AND u.id=$2`, [caseId, userId]);
  assert.equal(rows.length, 1, 'The fictional Case must have the exact verified recipient.');
  assert.equal(rows[0].notices, 1, 'The approval and its replay must leave one notice for the Case.');
  const workerPool = new Pool({ ...owner.options, user: reviewReadyWorkerRole, max: 1 });
  try {
    return await captureLocalCaseNotice({ workerPool, database, origin, caseId, userId, kind: 'review-ready',
      expected, policy, readProtectedNoticeLink, approvedRecipientEmail: rows[0].email,
      disposable: { owner, webRole: database.$client.options.user, workerRole: reviewReadyWorkerRole } });
  } finally { await workerPool.end(); }
}

export function captureFilingUpdateBrowserMail({ owner, database, origin, caseId, eventId, policy, readFilingUpdateLinkInTransaction }) {
  return captureConversationNoticeBrowserMail({ owner, database, origin, caseId, expected: { eventId }, policy,
    fixtureDirectory: owner.options.host, readPublication: readFilingUpdateLinkInTransaction }, 'filing-update', filingUpdateWorkerRole);
}

async function captureConversationNoticeBrowserMail({ owner, database, readPublication, readProtectedNoticeLink, policy, origin, fixtureDirectory,
  caseId, userId, expected }, kind, workerRole) {
  await assertReviewReadyFixture(owner);
  const filingUpdate = kind === 'filing-update';
  if (readProtectedNoticeLink !== undefined) {
    assert.ok(!filingUpdate && typeof readProtectedNoticeLink === 'function');
    assert.equal(typeof expected.clientGrantId, 'string');
  }
  assert.equal(fixtureDirectory, owner.options.host);
  const browserOrigin = new URL(origin);
  assert.ok(browserOrigin.origin === origin && browserOrigin.protocol === 'http:' && browserOrigin.port
    && ['localhost', '127.0.0.1'].includes(browserOrigin.hostname) && !browserOrigin.username && !browserOrigin.password);
  const engine = await loadCaseNotificationEngine();
  const { deliveryQueueName } = engine.mail.get('@jambo-finance/mail/contracts');
  const { canonicalEmail } = engine.mail.get('@jambo-finance/mail/config');
  const { rows: deliveries } = await owner.query(`SELECT d.id, d.source_id, d.requester_user_id, d.case_return_review_event_id,
    d.case_return_version_id, d.case_return_review_revision, d.case_return_client_grant_id, d.membership_revision,
    d.recipient_email, d.locale, d.origin, d.state, u.email
    FROM mail_delivery d INNER JOIN "user" u ON u.id=d.requester_user_id AND u.email_verified
    INNER JOIN tax_filing_case c ON c.id=d.tax_filing_case_id AND c.created_by_user_id=u.id
    WHERE d.kind=$2 AND d.tax_filing_case_id=$1`, [caseId, kind]);
  assert.equal(deliveries.length, 1, 'The fixture must have exactly one notice for the verified Case owner');
  const [delivery] = deliveries;
  assert.ok(delivery.recipient_email === canonicalEmail(delivery.email) && delivery.origin === origin && delivery.state === 'pending');
  if (filingUpdate) {
    assert.equal(delivery.source_id, expected.eventId, 'The queued notice must point to the exact saved filing event');
  } else {
    assert.ok(delivery.requester_user_id === userId && delivery.case_return_review_event_id === expected.eventId
      && delivery.case_return_version_id === expected.returnVersionId && delivery.case_return_review_revision === expected.reviewRevision,
      'The queued notice must match the fictional Client and exact saved approval');
    if (readProtectedNoticeLink) assert.equal(delivery.case_return_client_grant_id, expected.clientGrantId);
  }
  assert.ok(['en', 'sw'].includes(delivery.locale));
  const filingCopy = filingUpdate ? JSON.parse(await readFile(path.join(engine.root,
    'packages/mail/src/message-catalogs/post-send/filing-update', `${delivery.locale}.json`), 'utf8')) : null;
  const pending = await owner.query(`SELECT data FROM application_jobs.job
    WHERE name=$1 AND state IN ('created','retry','active')`, [deliveryQueueName]);
  assert.deepEqual(pending.rows, [{ data: { deliveryId: delivery.id } }]);

  const { startWorker } = await import(pathToFileURL(path.join(engine.root, 'apps/worker/dist/main.js')).href);
  const workerDatabase = new URL(`postgresql://${workerRole}@localhost:${owner.options.port}/postgres`);
  workerDatabase.searchParams.set('host', fixtureDirectory);
  const socketPath = path.join(fixtureDirectory, `${kind}-mail.sock`);
  const caseHref = new URL(`/${delivery.locale}/dashboard/tax-filing-cases/${caseId}/conversation`, origin).href;
  const deliveryKey = randomBytes(32);
  const providerReceipt = `zeptomail:synthetic-${kind}`;
  let lookups = 0, href, capturedSubject, capturedText;
  const captures = [];
  const events = new Set();
  async function readCurrentLink(source, signal) {
    const { deliveryId, attemptToken, ...publication } = source;
    assert.ok(deliveryId === delivery.id && source.taxFilingCaseId === caseId
      && source.recipientUserId === delivery.requester_user_id && source.membershipRevision === delivery.membership_revision
      && source.recipientEmail === delivery.recipient_email && source.clientGrantId === delivery.case_return_client_grant_id
      && source.origin === origin && source.locale === delivery.locale);
    if (filingUpdate) assert.equal(source.filingEventId, expected.eventId);
    else assert.ok(source.eventId === expected.eventId && source.returnVersionId === expected.returnVersionId
      && source.reviewRevision === expected.reviewRevision);
    signal?.throwIfAborted();
    lookups++;
    if (readProtectedNoticeLink) {
      return readProtectedReviewReadyFixtureLink(readProtectedNoticeLink,
        { deliveryId, attemptToken, origin, policy, href: caseHref }, signal);
    }
    return database.transaction(async transaction => {
      await transaction.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await transaction.execute(sql`SET LOCAL statement_timeout = '5s'`);
      const current = await readPublication(transaction, publication, policy);
      if (!current) return null;
      if (filingUpdate) assert.equal(current, caseHref);
      const active = await transaction.execute(sql`SELECT id FROM mail_delivery
        WHERE id=${deliveryId} AND kind=${kind} AND source_id=${delivery.source_id} AND state='sending'
          AND attempt_token=${attemptToken} AND lease_expires_at>clock_timestamp()`);
      signal?.throwIfAborted();
      return active.rows.length === 1 ? caseHref : null;
    });
  }
  try {
    const worker = await startWorker({ NODE_ENV: 'test', DATABASE_URL: workerDatabase.href, PUBLIC_APP_ORIGIN: origin,
      MAIL_POLL_SECONDS: '1', MAIL_WAKE_SOCKET_PATH: socketPath, MAIL_DELIVERY_KEY: deliveryKey.toString('base64'),
      ZEPTOMAIL_FROM_ADDRESS: 'fixture@example.invalid', ZEPTOMAIL_SEND_TOKEN: 'synthetic-key',
      ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
    }, event => events.add(event.event), {
      ...(filingUpdate ? { readFilingUpdateLink: readCurrentLink } : { readReviewReadyLink: readCurrentLink }),
      async send(message) {
        captures.push(message);
        href = verifySingleCapturedCaseNotice(captures,
          { deliveryId: delivery.id, recipientEmail: delivery.recipient_email, href: caseHref });
        if (filingCopy) {
          assert.equal(message.subject, filingCopy.subject);
          for (const key of ['heading', 'intro', 'referenceLabel', 'cta', 'advisory', 'footer']) {
            assert.ok(message.text.includes(filingCopy[key]), `The captured plain text must contain the selected ${key}.`);
            const escaped = filingCopy[key].replace(/[&<>"]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[character]);
            assert.ok(message.html.includes(escaped), `The captured HTML must contain the selected ${key}.`);
          }
          capturedSubject = message.subject;
          capturedText = message.text;
        }
        return providerReceipt;
      },
    });
    try {
      const deadline = Date.now() + 12_000;
      for (;;) {
        const status = worker.snapshot();
        assert.notEqual(status.phase, 'degraded', `The fixture Mail worker failed after ${lookups} publication reads `
          + `and ${captures.length} captures. ${[...events].join(', ')}`);
        const { rows: [settled] } = await owner.query(`SELECT d.state AS delivery, d.provider_message_id AS receipt, j.state AS job
          FROM mail_delivery d INNER JOIN application_jobs.job j ON j.name=$2 AND j.id=d.id WHERE d.id=$1`,
        [delivery.id, deliveryQueueName]);
        if (settled?.job === 'completed' && status.phase === 'idle') {
          assert.equal(settled.delivery, 'accepted');
          assert.equal(settled.receipt, providerReceipt);
          assert.equal(status.lastOutcome?.state, 'accepted');
          break;
        }
        assert.ok(Date.now() < deadline, 'The fixture Mail worker did not settle the notice');
        await delay(20);
      }
      assert.ok(lookups === 2 && captures.length === 1 && href === caseHref);
    } finally { await worker.stop(); }
  } finally { deliveryKey.fill(0); }
  await assert.rejects(access(socketPath), { code: 'ENOENT' });
  const { rows: [resources] } = await owner.query(`SELECT count(*)::int AS count FROM pg_stat_activity
    WHERE usename=$1 AND application_name IN ('jambo-finance-mail-delivery','jambo-finance-mail-queue')`, [workerRole]);
  assert.equal(resources.count, 0);
  return { href, count: captures.length, ...(filingUpdate ? { locale: delivery.locale, subject: capturedSubject, text: capturedText } : {}) };
}

const replacementNeededWorkerRole = 'fixture_replacement_needed_mail';
const replacementNeededProviderReceipt = 'zeptomail:synthetic-replacement-needed';

export function verifySingleCapturedCaseNotice(captures, { deliveryId, recipientEmail, href }) {
  assert.equal(captures.length, 1, 'The fake sender must receive exactly one notice.');
  const [message] = captures;
  assert.equal(message.clientReference, deliveryId);
  assert.equal(message.to, recipientEmail);
  assert.equal(message.omitReplyTo, true);
  assert.equal(message.replyToAddress, undefined);
  return verifyCapturedCaseNoticeLink(message, href);
}

/** This receipt is scoped to one saved event and one disposable fixture run. */
export function createPracticeSigningRequestCapture({ saved, origin, sentAt, readCurrent }) {
  assert.equal(saved.deliveryMode, 'capture-only');
  assert.equal(typeof readCurrent, 'function');
  const expected = Object.freeze({ ...saved });
  const { id, deliveryMode, locale, taxFilingCaseId, returnVersionId, reviewRevision, protectedPath } = expected;
  const captures = [];
  let pending, receipt;
  async function captureAdmitted() {
    const admitted = await readCurrent();
    if (admitted === null) return null;
    const { recipientEmail, ...publication } = admitted;
    assert.deepEqual(publication, expected, 'The admitted invitation must identify the exact saved request.');
    assert.match(recipientEmail, /^[^\s@]+@example\.invalid$/, 'Use the exact verified fictional email.');
    if (receipt) {
      assert.equal(recipientEmail, captures[0].to);
      return receipt;
    }

    const { renderPracticeSigningRequestNotice } = await import('@jambo-finance/mail/render');
    const copy = await renderPracticeSigningRequestNotice({ deliveryMode, locale, taxFilingCaseId,
      returnVersionId, reviewRevision, protectedPath, origin, sentAt });
    const current = await readCurrent();
    if (current === null) return null;
    assert.deepEqual(current, admitted, 'The admitted invitation changed while its message was rendering.');

    const href = new URL(`/${locale}${protectedPath}`, origin).href;
    const message = { ...copy, clientReference: id, to: recipientEmail, omitReplyTo: true };
    verifySingleCapturedCaseNotice([message], { deliveryId: id, recipientEmail, href });
    captures.push(Object.freeze(message));
    receipt = Object.freeze({ eventId: id, href, liveMail: false });
    return receipt;
  }
  return Object.freeze({
    get count() { return captures.length; },
    get html() { return captures[0]?.html; },
    async capture() {
      if (pending) return await pending ? captureAdmitted() : null;
      pending = Promise.resolve().then(captureAdmitted);
      try { return await pending; }
      finally { pending = undefined; }
    },
  });
}

function verifyCapturedCaseNoticeLink(message, expectedHref) {
  const anchors = message.html.match(/<a\b[^>]*>/giu) ?? [];
  const hrefFor = className => anchors.find(anchor => className.test(anchor))?.match(/\bhref="([^"]+)"/iu)?.[1];
  const action = hrefFor(/\bclass="[^"]*\bmail-action\b[^"]*"/iu);
  const fallback = hrefFor(/\bclass="[^"]*\bmail-link\b[^"]*"/iu);
  const htmlHref = expectedHref.replaceAll('&', '&amp;');
  assert.ok(action === htmlHref && fallback === htmlHref,
    'The captured HTML must contain the exact protected case link.');
  const textLinks = message.text.match(/https?:\/\/[^\s<>\]]+/gu) ?? [];
  assert.ok(textLinks.includes(expectedHref), 'The captured plain text must contain the exact protected case link.');
  return expectedHref;
}

async function readProtectedReviewReadyFixtureLink(readProtectedNoticeLink, { deliveryId, attemptToken, origin, policy, href }, signal) {
  const current = await readProtectedNoticeLink({ kind: 'review-ready', deliveryId, attemptToken }, { reviewReady: { origin, policy } }, signal);
  signal?.throwIfAborted();
  if (current !== null) assert.equal(current, href);
  return current;
}

export function captureLocalReplacementNeededNotice({ replacementRequestId, ...options }) {
  return captureLocalCaseNotice({ ...options, kind: 'replacement-needed', expected: { replacementRequestId } });
}

export async function captureDocumentRequestBrowserMail({ owner, database, origin, caseId, fileRequestId,
  policy, readDocumentRequestLinkInTransaction }) {
  await assertReviewReadyFixture(owner);
  const { rows } = await owner.query(`SELECT c.created_by_user_id AS user_id,lower(u.email) AS email
    FROM public.tax_filing_case c JOIN public."user" u ON u.id=c.created_by_user_id AND u.email_verified
    WHERE c.id=$1`, [caseId]);
  assert.equal(rows.length, 1, 'The fictional Case must have one verified recipient.');
  const workerPool = new Pool({ ...owner.options, user: documentRequestWorkerRole, max: 1 });
  try {
    return await captureLocalCaseNotice({ workerPool, database, origin, caseId, userId: rows[0].user_id,
      approvedRecipientEmail: rows[0].email, kind: 'document-request', expected: { fileRequestId },
      policy, readPublication: readDocumentRequestLinkInTransaction,
      disposable: { owner, webRole: database.$client.options.user, workerRole: documentRequestWorkerRole } });
  } finally { await workerPool.end(); }
}

/** The caller verifies both Neon TLS connections against the pinned local-development target and owns their shutdown.
 * An explicitly owned disposable socket database may exercise the same exact-ID path. */
export async function captureLocalCaseNotice({ workerPool, database, readPublication, readProtectedNoticeLink, policy, origin,
  caseId, userId, kind, expected, approvedRecipientEmail, disposable }) {
  assert.ok(['replacement-needed', 'review-ready', 'filing-update', 'document-request'].includes(kind));
  const replacement = kind === 'replacement-needed', reviewReady = kind === 'review-ready';
  const documentRequest = kind === 'document-request';
  const useProtectedReader = readProtectedNoticeLink !== undefined;
  if (useProtectedReader) assert.ok(reviewReady && disposable && typeof readProtectedNoticeLink === 'function');
  const browserOrigin = new URL(origin);
  assert.ok(browserOrigin.origin === origin && browserOrigin.protocol === 'http:' && browserOrigin.port
    && ['localhost', '127.0.0.1'].includes(browserOrigin.hostname));
  if (documentRequest) assert.ok(disposable && policy?.caseId === caseId && policy?.origin === origin);
  if (documentRequest || useProtectedReader) assert.equal(typeof approvedRecipientEmail, 'string');
  else assert.ok(['codex+user2@placeq.com', 'codex+user3@placeq.com'].includes(approvedRecipientEmail),
    'Use the selected, approved fictional client.');
  if (useProtectedReader) assert.ok(policy?.deployment || (policy?.practiceCases?.length === 1
    && policy.practiceCases[0].taxFilingCaseId === caseId));
  else if (replacement) assert.ok(policy?.origin === origin && policy.replacementReceipts === true
    && Array.isArray(policy.caseIds) && policy.caseIds.length === 1 && policy.caseIds[0] === caseId);
  else if (!documentRequest) {
    assert.ok(Array.isArray(policy?.practiceCases) && policy.practiceCases.length === 1
      && policy.practiceCases[0].taxFilingCaseId === caseId);
    if (reviewReady) assert.equal(policy.reviewReadyNotice?.origin, origin);
    else assert.ok(policy.filingPracticeEnabled === true && policy.filingUpdateNotice?.origin === origin);
  }
  if (!useProtectedReader) assert.equal(typeof readPublication, 'function');

  const engine = await loadCaseNotificationEngine();
  const { deliveryQueueName } = engine.mail.get('@jambo-finance/mail/contracts');
  const { requireUuid } = engine.mail.get('@jambo-finance/mail/config');
  const { replacementNeededSourceId, reviewReadySourceId } = engine.mail.get('@jambo-finance/mail/queue');
  requireUuid(caseId);
  assert.deepEqual(Object.keys(expected ?? {}).sort(), documentRequest ? ['fileRequestId']
    : replacement ? ['replacementRequestId'] : reviewReady
      ? ['clientGrantId', 'eventId', 'returnVersionId', 'reviewRevision'] : ['clientGrantId', 'filingEventId']);
  const { replacementRequestId, eventId, returnVersionId, reviewRevision, filingEventId, clientGrantId, fileRequestId } = expected;
  for (const [key, value] of Object.entries(expected)) {
    if (key === 'reviewRevision') assert.ok(Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647);
    else requireUuid(value);
  }
  const sourceId = documentRequest ? fileRequestId : replacement ? replacementNeededSourceId(replacementRequestId, userId)
    : reviewReady ? reviewReadySourceId(eventId, userId) : filingEventId;
  const deliveryBinding = documentRequest ? sql`d.source_id=${fileRequestId}` : replacement ? sql`d.case_replacement_request_id=${replacementRequestId}`
    : reviewReady ? sql`d.case_return_review_event_id=${eventId} AND d.case_return_version_id=${returnVersionId}
      AND d.case_return_review_revision=${reviewRevision} AND d.case_return_client_grant_id=${clientGrantId}`
    : sql`d.case_return_client_grant_id=${clientGrantId}`;
  const fixtureWorkerRole = documentRequest ? documentRequestWorkerRole
    : replacement ? replacementNeededWorkerRole : reviewReady ? reviewReadyWorkerRole : filingUpdateWorkerRole;
  const prohibitedWorkerRead = documentRequest
    ? "has_any_column_privilege(current_user,'public.tax_filing_case_file_request','SELECT')"
    : replacement
    ? "has_any_column_privilege(current_user,'public.tax_filing_case_intake_page_request','SELECT')"
    : "has_column_privilege(current_user,'public.tax_filing_case_reviewed_return_event','snapshot','SELECT')";

  let databaseName = 'neondb', webRole = 'jambo_web', workerRole = 'jambo_mail_worker', postgresStartedAt = null;
  if (disposable !== undefined) {
    const { owner, webRole: stockWebRole, workerRole: stockWorkerRole } = disposable;
    assert.match(stockWebRole, /^fixture_[a-z_]{1,55}$/);
    assert.equal(stockWorkerRole, fixtureWorkerRole);
    assert.notEqual(stockWebRole, stockWorkerRole);
    await assertReviewReadyFixture(owner);
    for (const [pool, role] of [[workerPool, stockWorkerRole], [database.$client, stockWebRole]]) {
      assert.equal(pool.options.host, owner.options.host);
      assert.equal(pool.options.port, owner.options.port);
      assert.equal(pool.options.database, owner.options.database);
      assert.equal(pool.options.user, role);
    }
    // Only the fixture owner can read data_directory. The already-pinned
    // socket and server start identity are enough for the restricted logins.
    postgresStartedAt = (await owner.query('SELECT pg_postmaster_start_time()::text AS started_at')).rows[0].started_at;
    assert.ok(postgresStartedAt);
    databaseName = owner.options.database;
    webRole = stockWebRole;
    workerRole = stockWorkerRole;
  }
  const webTarget = sql`current_user=${webRole} AND session_user=current_user AND current_database()=${databaseName}
    ${postgresStartedAt === null ? sql`` : sql`AND inet_server_addr() IS NULL AND pg_postmaster_start_time()=${postgresStartedAt}::timestamptz
      AND NOT pg_has_role(current_user,'tax_filing_case_schema_fixture','MEMBER')`}`;

  const delivery = await database.transaction(async transaction => {
    await transaction.execute(sql`SET TRANSACTION READ ONLY`);
    const { rows } = await transaction.execute(sql`SELECT d.id, d.membership_revision, d.locale
      FROM public.mail_delivery d
      JOIN public.tax_filing_case c ON c.id=d.tax_filing_case_id AND c.created_by_user_id=d.requester_user_id
      JOIN public."user" u ON u.id=c.created_by_user_id AND u.email_verified AND lower(u.email)=d.recipient_email
      WHERE ${webTarget}
        AND d.kind=${kind} AND d.source_id=${sourceId} AND d.tax_filing_case_id=${caseId}
        AND ${deliveryBinding} AND d.requester_user_id=${userId}
        AND d.recipient_email=${approvedRecipientEmail} AND d.origin=${origin} AND d.state='pending'
        AND d.locale IN ('en','sw') AND NOT EXISTS (
          SELECT 1 FROM application_jobs.job j WHERE j.name=${deliveryQueueName} AND j.id=d.id)`);
    assert.equal(rows.length, 1, 'Expected one unscheduled notice for the exact saved fictional event.');
    return rows[0];
  });
  const { rows: [restricted] } = await workerPool.query(`SELECT d.id FROM pg_roles r
    JOIN public.mail_delivery d ON d.id=$1 AND d.source_id=$2 AND d.kind=$7 AND d.state='pending' AND d.attempts=0
    WHERE r.rolname=current_user AND current_user=$3 AND session_user=current_user
      AND current_database()=$4 AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole
        OR r.rolreplication OR r.rolbypassrls OR r.rolinherit OR has_schema_privilege(current_user,'public','CREATE')
        OR pg_has_role(current_user,$5::name,'MEMBER')
        OR ${prohibitedWorkerRead})
      AND ($6::timestamptz IS NULL OR (inet_server_addr() IS NULL AND pg_postmaster_start_time()=$6::timestamptz
        AND NOT pg_has_role(current_user,'tax_filing_case_schema_fixture','MEMBER')))`,
  [delivery.id, sourceId, workerRole, databaseName, webRole, postgresStartedAt, kind]);
  assert.equal(restricted?.id, delivery.id, 'The exact delivery must be visible to the restricted Mail login.');

  const destination = documentRequest ? `requested-files/${fileRequestId}` : replacement ? 'intake' : 'conversation';
  const href = new URL(`/${delivery.locale}/dashboard/tax-filing-cases/${caseId}/${destination}`, origin);
  if (replacement) href.searchParams.set('replacementRequestId', replacementRequestId);
  const providerReceipt = `local-capture:${kind}`;
  const deliveryKey = randomBytes(32);
  let publicationReads = 0, capturedHref;
  const captures = [];
  async function readCurrentLink({ deliveryId, attemptToken, ...publication }, signal) {
    assert.ok(deliveryId === delivery.id && publication.taxFilingCaseId === caseId && publication.recipientUserId === userId
      && publication.recipientEmail === approvedRecipientEmail && publication.membershipRevision === delivery.membership_revision
      && publication.origin === origin && publication.locale === delivery.locale
      && Object.entries(expected).every(([key, value]) => publication[key] === value));
    signal?.throwIfAborted();
    publicationReads++;
    if (useProtectedReader) {
      return readProtectedReviewReadyFixtureLink(readProtectedNoticeLink,
        { deliveryId, attemptToken, origin, policy, href: href.href }, signal);
    }
    return database.transaction(async transaction => {
      await transaction.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await transaction.execute(sql`SET LOCAL statement_timeout = '5s'`);
      const activeDelivery = () => transaction.execute(sql`SELECT d.id FROM public.mail_delivery d
        WHERE ${webTarget} AND d.id=${deliveryId} AND d.kind=${kind} AND d.source_id=${sourceId} AND ${deliveryBinding}
          AND d.state='sending' AND d.attempt_token=${attemptToken} AND d.lease_expires_at>clock_timestamp()
          AND NOT EXISTS (SELECT 1 FROM application_jobs.job j WHERE j.name=${deliveryQueueName} AND j.id=d.id)`);
      if (documentRequest && (await activeDelivery()).rows.length !== 1) return null;
      const current = await readPublication(transaction, publication, policy);
      if (reviewReady ? current !== true : current === null) return null;
      if (!reviewReady) assert.ok(current === href.href);
      const active = await activeDelivery();
      signal?.throwIfAborted();
      return active.rows.length === 1 ? href.href : null;
    });
  }
  try {
    const processor = engine.createDeliveryProcessor({
      repository: new engine.PostgresDeliveryRepository(workerPool), deliveryKey, origin,
      ...(documentRequest ? { readDocumentRequestLink: readCurrentLink }
        : replacement ? { readReplacementNeededLink: readCurrentLink } : reviewReady
          ? { readReviewReadyLink: readCurrentLink } : { readFilingUpdateLink: readCurrentLink }),
      async send(message, signal) {
        signal?.throwIfAborted();
        captures.push(message);
        capturedHref = verifySingleCapturedCaseNotice(captures,
          { deliveryId: delivery.id, recipientEmail: approvedRecipientEmail, href: href.href });
        return providerReceipt;
      },
    });
    const outcome = await processor(delivery.id, globalThis.AbortSignal.timeout(30_000), true);
    assert.equal(outcome.state, 'accepted');
    assert.equal(publicationReads, 2);
    assert.equal(captures.length, 1);
    const { rows: [accepted] } = await workerPool.query(`SELECT state, provider_message_id, attempts
      FROM public.mail_delivery WHERE id=$1 AND source_id=$2`, [delivery.id, sourceId]);
    assert.deepEqual(accepted, { state: 'accepted', provider_message_id: providerReceipt, attempts: 1 });
    return { href: capturedHref, deliveryId: delivery.id, count: captures.length, publicationReads, liveMail: false };
  } finally { deliveryKey.fill(0); }
}

/** Follow only the captured link after the real worker checks the current request twice. */
export async function captureReplacementNeededBrowserMail({ owner, database, readPublication, protectedReader, policy, origin, fixtureDirectory,
  caseId, userId, expected }) {
  await assertReviewReadyFixture(owner);
  assert.equal(fixtureDirectory, owner.options.host);
  assert.equal(typeof (protectedReader ? protectedReader.read : readPublication), 'function');
  const browserOrigin = new URL(origin);
  assert.ok(browserOrigin.origin === origin && browserOrigin.protocol === 'http:' && browserOrigin.port
    && ['localhost', '127.0.0.1'].includes(browserOrigin.hostname) && !browserOrigin.username && !browserOrigin.password);
  const engine = await loadCaseNotificationEngine();
  const { deliveryQueueName } = engine.mail.get('@jambo-finance/mail/contracts');
  const { canonicalEmail, requireUuid } = engine.mail.get('@jambo-finance/mail/config');
  const { replacementNeededSourceId } = engine.mail.get('@jambo-finance/mail/queue');
  assert.equal(typeof replacementNeededSourceId, 'function', 'Build the replacement-enabled Mail package before the rehearsal.');
  const { replacementRequestId } = expected;
  requireUuid(caseId);
  const expectedSourceId = replacementNeededSourceId(replacementRequestId, userId);
  const { rows: deliveries } = await owner.query(`SELECT d.id,d.source_id,d.case_replacement_request_id,d.requester_user_id,
    d.membership_revision,d.recipient_email,d.locale,d.origin,d.state,u.email
    FROM mail_delivery d INNER JOIN "user" u ON u.id=d.requester_user_id AND u.email_verified
    WHERE d.kind='replacement-needed' AND d.tax_filing_case_id=$1`, [caseId]);
  assert.equal(deliveries.length, 1, 'Exactly one replacement notice may be queued for the fictional case.');
  const [delivery] = deliveries;
  assert.ok(delivery.source_id === expectedSourceId && delivery.case_replacement_request_id === replacementRequestId
    && delivery.requester_user_id === userId && delivery.recipient_email === canonicalEmail(delivery.email)
    && delivery.origin === origin && delivery.state === 'pending' && ['en', 'sw'].includes(delivery.locale),
    'The queued replacement notice must identify the exact saved request and verified recipient.');
  const pending = await owner.query(`SELECT id,data FROM application_jobs.job WHERE name=$1 AND state IN ('created','retry','active')`, [deliveryQueueName]);
  assert.deepEqual(pending.rows, [{ id: delivery.id, data: { deliveryId: delivery.id } }]);

  const { startWorker } = await import(pathToFileURL(path.join(engine.root, 'apps/worker/dist/main.js')).href);
  const workerDatabase = new URL(`postgresql://${replacementNeededWorkerRole}@localhost:${owner.options.port}/postgres`);
  workerDatabase.searchParams.set('host', fixtureDirectory);
  const socketPath = path.join(fixtureDirectory, 'replacement-needed-mail.sock');
  const expectedHref = new URL(`/${delivery.locale}/dashboard/tax-filing-cases/${caseId}/intake`, origin);
  expectedHref.searchParams.set('replacementRequestId', replacementRequestId);
  const deliveryKey = randomBytes(32), events = new Set();
  let lookups = 0, count = 0, href;
  const readerPath = protectedReader && path.join(await realpath(fixtureDirectory), 'w2-reader.sock');
  let listener;
  try {
    if (readerPath) listener = await protectedReader.listen(readerPath, async (input, signal) => {
      assert.deepEqual(Object.keys(input).sort(), ['attemptToken', 'deliveryId', 'kind']);
      assert.equal(input.kind, 'replacement-needed');
      assert.equal(input.deliveryId, delivery.id);
      lookups++;
      return protectedReader.read(input, signal);
    });
    const worker = await startWorker({ NODE_ENV: 'test', DATABASE_URL: workerDatabase.href, PUBLIC_APP_ORIGIN: origin,
      MAIL_POLL_SECONDS: '1', MAIL_WAKE_SOCKET_PATH: socketPath, MAIL_DELIVERY_KEY: deliveryKey.toString('base64'),
      CASE_NOTICE_READER_SOCKET_PATH: readerPath,
      ZEPTOMAIL_FROM_ADDRESS: 'fixture@example.invalid', ZEPTOMAIL_SEND_TOKEN: 'synthetic-key',
      ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
    }, event => events.add(event.event), {
      readReplacementNeededLink: readerPath ? undefined : async (source, signal) => {
        assert.ok(source.deliveryId === delivery.id && source.taxFilingCaseId === caseId && source.recipientUserId === userId
          && source.replacementRequestId === replacementRequestId && source.membershipRevision === delivery.membership_revision
          && source.recipientEmail === delivery.recipient_email && source.origin === origin && source.locale === delivery.locale);
        signal?.throwIfAborted();
        lookups++;
        return database.transaction(async transaction => {
          await transaction.execute(sql`SET LOCAL lock_timeout = '5s'`);
          await transaction.execute(sql`SET LOCAL statement_timeout = '5s'`);
          const currentHref = await readPublication(transaction, source, policy);
          if (currentHref === null) return null;
          assert.equal(currentHref, expectedHref.href);
          const active = await transaction.execute(sql`SELECT id FROM mail_delivery WHERE id=${source.deliveryId}
            AND kind='replacement-needed' AND case_replacement_request_id=${source.replacementRequestId}
            AND state='sending' AND attempt_token=${source.attemptToken} AND lease_expires_at>clock_timestamp()`);
          signal?.throwIfAborted();
          return active.rows.length === 1 ? currentHref : null;
        });
      },
      async send(message) {
        assert.ok(++count === 1 && message.clientReference === delivery.id && message.to === delivery.recipient_email,
          'The capture sender must receive only the exact fictional replacement notice.');
        href = verifyCapturedCaseNoticeLink(message, expectedHref.href);
        return replacementNeededProviderReceipt;
      },
    });
    try {
      const deadline = Date.now() + 12_000;
      for (;;) {
        const status = worker.snapshot();
        assert.notEqual(status.phase, 'degraded', `The replacement Mail worker failed after ${lookups} publication reads `
          + `and ${count} captures. ${[...events].join(', ')}`);
        const { rows: [settled] } = await owner.query(`SELECT d.state AS delivery,d.provider_message_id AS receipt,j.state AS job
          FROM mail_delivery d INNER JOIN application_jobs.job j ON j.name=$2 AND j.id=d.id WHERE d.id=$1`,
        [delivery.id, deliveryQueueName]);
        if (settled?.job === 'completed' && status.phase === 'idle') {
          assert.equal(settled.delivery, 'accepted');
          assert.equal(settled.receipt, replacementNeededProviderReceipt);
          assert.equal(status.lastOutcome?.state, 'accepted');
          break;
        }
        assert.ok(Date.now() < deadline, 'The fixture Mail worker did not settle the replacement notice.');
        await delay(20);
      }
      assert.ok(lookups === 2 && count === 1 && href === expectedHref.href);
    } finally { await worker.stop(); }
  } finally {
    deliveryKey.fill(0);
    await listener?.close();
  }
  if (readerPath) await assert.rejects(access(readerPath), { code: 'ENOENT' });
  await assert.rejects(access(socketPath), { code: 'ENOENT' });
  const { rows: [resources] } = await owner.query(`SELECT count(*)::int AS count FROM pg_stat_activity
    WHERE usename=$1 AND application_name IN ('jambo-finance-mail-delivery','jambo-finance-mail-queue')`, [replacementNeededWorkerRole]);
  assert.equal(resources.count, 0);
  return { href, count };
}
