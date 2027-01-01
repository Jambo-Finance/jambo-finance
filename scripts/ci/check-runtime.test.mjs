import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createECDH, createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test, { describe } from 'node:test';
import { checkReadiness, intakeDocumentDeploymentsMatch, validateRuntime } from '../../apps/web/scripts/check-runtime.mjs';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

const marker = 'DISPOSABLE_PRIVATE_MARKER_$"_not_a_real_secret_12345';
const valid = () => ({
  NODE_ENV: 'production', HOSTNAME: '0.0.0.0', PORT: '3000',
  BETTER_AUTH_URL: 'https://jambofinance.com', BETTER_AUTH_SECRET: marker,
  PUBLIC_APP_ORIGIN: 'https://jambofinance.com',
  MAIL_DELIVERY_KEY: Buffer.alloc(32, 7).toString('base64'),
  GENERAL_SUPPORT_PROOF_KEY: Buffer.alloc(32, 9).toString('base64'),
  DATABASE_URL: `postgresql://fixture_runtime:${encodeURIComponent(marker)}@ep-fixture-123-pooler.us-east-1.aws.neon.tech/fixture_db?sslmode=verify-full&channel_binding=require`,
  ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
  ZEPTOMAIL_FROM_ADDRESS: 'accounts@jambofinance.com',
  ZEPTOMAIL_SEND_TOKEN: marker,
});
function customerReleaseTarget(overrides = {}) {
  const env = valid();
  const database = new URL(env.DATABASE_URL);
  return JSON.stringify({ authOrigin: env.BETTER_AUTH_URL, databaseHost: database.hostname,
    databasePort: Number(database.port || 5432), databaseName: database.pathname.slice(1),
    databaseRole: database.username, ...overrides });
}
const caseNoticePath = '/run/jambo-finance-case-notice/reader.sock';
const reviewedReturnRelease = JSON.stringify({
  scopes: [{ scopeKey: 'fixture-federal-only', taxYear: 2026, requiredStateCodes: [] }],
  storage: { bucket: 'fixture-reviewed-return-custody', expectedBucketOwner: '123456789012', region: 'us-east-2',
    kmsKeyArn: 'arn:aws:kms:us-east-2:123456789012:key/01234567-89ab-cdef-0123-456789abcdef' },
});
const script = fileURLToPath(new URL('../../apps/web/scripts/check-runtime.mjs', import.meta.url));

function fixture({ failAt, row = {}, tls = true, closeFails = false, caseAlertSchema = false, guidedIntake = [],
  officeFilingGuard = false, reviewReadyMail, officePreparationFee, priceReads = { schema: true, privileges: true } } = {}) {
  const calls = [];
  let options;
  let errorHandler;
  const client = {
    ssl: { rejectUnauthorized: true },
    connection: { stream: { encrypted: tls, authorized: tls } },
    on(event, handler) { assert.equal(event, 'error'); errorHandler = handler; },
    async connect() { calls.push('CONNECT'); if (failAt === 'CONNECT') throw new Error(marker); },
    async query(sql, parameters) {
      const name = sql.startsWith('SELECT current_database') ? 'IDENTITY'
        : sql.includes('WITH price_reads AS') ? 'REVIEWED_RETURN_PRICE'
        : sql.includes('preparation_quote_price_uq') ? 'FOUNDER_OFFER_SCHEMA'
        : sql.includes("c.relname = 'tax_filing_case_manual_filing_event'") ? 'OFFICE_FILING_GUARD'
        : parameters?.[2] === 'review-ready' ? 'REVIEW_READY_MAIL'
        : sql.includes('WITH web_relations AS') && parameters[0].includes('tax_filing_case_preparation_fee_') ? 'OFFICE_PREPARATION_FEE'
        : sql.includes('AS constraints,') ? 'GUIDED_INTAKE_CATALOG'
        : sql.includes('pg_catalog.pg_constraint') ? 'CASE_ALERT_SCHEMA' : sql;
      calls.push(name);
      if (failAt === name) throw new Error(marker);
      if (failAt === 'IDLE_ERROR' && name === 'SELECT 1 AS ready') errorHandler(new Error(marker));
      if (name === 'SELECT 1 AS ready') return { rows: [{ ready: 1 }] };
      if (name === 'CASE_ALERT_SCHEMA') return { rows: [{ ready: caseAlertSchema }] };
      if (name === 'GUIDED_INTAKE_CATALOG') return { rows: guidedIntake };
      if (name === 'OFFICE_FILING_GUARD') return { rows: [{ ready: officeFilingGuard }] };
      if (name === 'REVIEWED_RETURN_PRICE') {
        assert.match(sql, /has_column_privilege\(oid, attnum, 'SELECT'\)/);
        assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|GRANT|FROM public\.)\b/i);
        assert.deepEqual(JSON.parse(parameters[0]), [
          { relation: 'tax_filing_preparation_action', columns: ['operation', 'input_id', 'pickup_id', 'actor_user_id'] },
          { relation: 'tax_filing_preparation_quote_event', columns: ['id', 'case_id', 'submission_id', 'assignment_id',
            'proposer_user_id', 'payer_user_id', 'revision', 'kind', 'previous_id', 'previous_kind', 'amount_cents'] },
          { relation: 'tax_filing_case', columns: ['id', 'created_by_user_id'] },
        ]);
        return { rows: priceReads ? [priceReads] : [] };
      }
      if (name === 'REVIEW_READY_MAIL') return { rows: reviewReadyMail ? [reviewReadyMail] : [] };
      if (name === 'OFFICE_PREPARATION_FEE') return { rows: officePreparationFee ? [officePreparationFee] : [] };
      if (name === 'IDENTITY') return { rows: [{ database_name: 'fixture_db', role_name: 'fixture_runtime',
        rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false,
        rolreplication: false, owns_database: false, ...row }] };
      return { rows: [] };
    },
    async end() { calls.push('END'); if (closeFails) throw new Error(marker); },
  };
  return { calls, client, get options() { return options; },
    dependencies: {
      createDatabaseClient(value) { options = value; return client; },
    },
  };
}

const runtimeClientFixture = fixture;

test('minimal config is valid but makes no network/readiness claim', () => {
  const result = validateRuntime(valid());
  assert.equal(result.checks.staffClaimGate, true);
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'config');
  assert.equal(result.checks.databaseConnection, undefined);
  assert.match(result.limits.join(' '), /do not prove/);
  assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER|fixture_runtime|ep-fixture/);
});

test('Customer registration hold is independent of customer database selection', async () => {
  const selected = { ...valid(), JAMBO_CUSTOMER_RELEASE_TARGET: customerReleaseTarget() };
  for (const flag of [undefined, 'false', 'true']) {
    const result = validateRuntime({ ...selected, JAMBO_CUSTOMER_REGISTRATION_ENABLED: flag });
    assert.equal(result.ok, true);
    assert.equal(result.checks.customerRegistrationConfig, true);
    assert.equal(result.checks.customerRegistrationHeld, flag === 'true' ? undefined : true);
    assert.equal(result.checks.customerRegistrationOpen, flag === 'true' ? true : undefined);
  }
  assert.equal(validateRuntime({ ...valid(), JAMBO_CUSTOMER_REGISTRATION_ENABLED: 'false' }).ok, true);
  for (const env of [
    { ...valid(), JAMBO_CUSTOMER_REGISTRATION_ENABLED: 'true' },
    { ...selected, JAMBO_CUSTOMER_REGISTRATION_ENABLED: 'yes' },
    { ...selected, JAMBO_CUSTOMER_REGISTRATION_ENABLED: '' },
    { ...selected, JAMBO_CUSTOMER_REGISTRATION_ENABLED: 'true',
      JAMBO_CUSTOMER_RELEASE_TARGET: customerReleaseTarget({ databaseRole: 'fixture_other' }) },
  ]) {
    const blocked = fixture();
    const result = await checkReadiness(env, blocked.dependencies);
    assert.equal(result.ok, false);
    assert.ok(result.errors.includes('CUSTOMER_REGISTRATION_INVALID'));
    assert.deepEqual(blocked.calls, []);
    assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER|fixture_db|fixture_runtime|ep-fixture/);
  }
});

test('Customer release target limits optional password reset to two account fields', async () => {
  const { buildNeonRuntimeGrantStatements: grants } = await import('../../apps/web/scripts/neon-runtime-profile.mjs');
  const { buildPasswordResetGrantStatements: reset } = await import('../../apps/web/scripts/password-reset-permissions.mjs');
  const role = 'fixture_web';
  const expected = ['GRANT UPDATE ("password", "updated_at") ON TABLE "public"."account" TO "fixture_web"'];
  assert.deepEqual(reset(role), expected);
  for (const baseline of [{}, { staffWorkspace: true, passkeyManagement: true }]) {
    const original = grants(role, baseline);
    assert.deepEqual(grants(role, { ...baseline, passwordReset: false }), original);
    assert.ok(!original.some(line => line.startsWith('GRANT UPDATE') && line.includes('"public"."account"')));
    const selected = grants(role, { ...baseline, passwordReset: true });
    assert.deepEqual(selected.filter(line => !original.includes(line)), expected);
    assert.deepEqual(selected.filter(line => !expected.includes(line)), original);
  }
  assert.throws(() => grants(role, { passwordReset: 'true' }), /INVALID_RUNTIME_PROFILE_OPTIONS/);
});

test('Customer release target must match before readiness opens a connection', async () => {
  const baseline = valid();
  assert.equal(validateRuntime(baseline).checks.customerReleaseTarget, undefined);
  const selected = { ...baseline, JAMBO_CUSTOMER_RELEASE_TARGET: customerReleaseTarget() };
  assert.equal(validateRuntime(selected).checks.customerReleaseTarget, true);
  const admitted = fixture();
  const ready = await checkReadiness(selected, admitted.dependencies);
  assert.equal(ready.ok, true);
  assert.equal(ready.checks.customerReleaseTarget, true);
  assert.equal(ready.checks.databaseIdentity, true);
  assert.doesNotMatch(JSON.stringify(ready), /DISPOSABLE_PRIVATE_MARKER|fixture_db|fixture_runtime|ep-fixture/);

  for (const env of [
    { ...selected, JAMBO_CUSTOMER_RELEASE_TARGET: '' },
    { ...selected, JAMBO_CUSTOMER_RELEASE_TARGET: '{invalid' },
    { ...selected, JAMBO_CUSTOMER_RELEASE_TARGET: customerReleaseTarget({ databaseRole: 'fixture_other' }) },
    { ...selected, JAMBO_CUSTOMER_RELEASE_TARGET: customerReleaseTarget({ databaseName: 'fixture_other' }) },
    { ...selected, JAMBO_CUSTOMER_RELEASE_TARGET: customerReleaseTarget({ authOrigin: 'https://test.example.invalid' }) },
    { ...selected, DATABASE_URL: baseline.DATABASE_URL.replace('sslmode=verify-full', 'sslmode=require') },
  ]) {
    const refused = fixture();
    const result = await checkReadiness(env, refused.dependencies);
    assert.equal(result.ok, false);
    assert.equal(result.checks.customerReleaseTarget, false);
    assert.ok(result.errors.includes('CUSTOMER_RELEASE_TARGET_INVALID'));
    assert.deepEqual(refused.calls, []);
    assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER|fixture_db|fixture_runtime|ep-fixture/);
  }
});

test('Customer release target checks saved Start and price history without enabling new offers', async () => {
  const settings = { ...valid(), JAMBO_CUSTOMER_RELEASE_TARGET: customerReleaseTarget() };
  const held = fixture({ priceReads: null });
  const unchanged = await checkReadiness(settings, held.dependencies);
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.checks.reviewedReturnPriceSchema, undefined);
  assert.ok(!held.calls.includes('REVIEWED_RETURN_PRICE'));

  const reviewed = { ...settings, JAMBO_REVIEWED_RETURN_DEPLOYMENT: reviewedReturnRelease };
  for (const priceReads of [null, { schema: false, privileges: true }, { schema: true, privileges: false },
    { schema: true, privileges: true }]) {
    const fake = fixture({ priceReads });
    const result = await checkReadiness(reviewed, fake.dependencies);
    const schema = priceReads?.schema === true;
    const ready = schema && priceReads.privileges;
    assert.equal(result.ok, ready);
    assert.equal(result.checks.reviewedReturnPriceSchema, schema);
    assert.equal(result.checks.reviewedReturnPricePrivileges, ready);
    assert.deepEqual(result.errors, !schema ? ['REVIEWED_RETURN_PRICE_SCHEMA_REQUIRED']
      : !ready ? ['REVIEWED_RETURN_PRICE_PRIVILEGES_REQUIRED'] : []);
    assert.equal(result.checks.preparationQuotePrivileges, undefined);
    assert.equal(fake.calls.includes('FOUNDER_OFFER_SCHEMA'), false);
    assert.equal(result.checks.customerRegistrationHeld, true);
    assert.deepEqual(fake.calls.slice(-3), ['REVIEWED_RETURN_PRICE', 'ROLLBACK', 'END']);
    assert.doesNotMatch(JSON.stringify(result), /tax_filing_|fixture_runtime|fixture-reviewed-return|123456789012/);
  }
});

test('Customer release target requires the office filing read only when selected', async () => {
  const env = { ...valid(), JAMBO_CUSTOMER_RELEASE_TARGET: customerReleaseTarget(),
    JAMBO_REVIEWED_RETURN_DEPLOYMENT: reviewedReturnRelease };
  const noOffice = fixture();
  const ordinary = await checkReadiness(env, noOffice.dependencies);
  assert.equal(ordinary.ok, true);
  assert.equal(ordinary.checks.officeFilingGuard, undefined);
  assert.ok(!noOffice.calls.includes('OFFICE_FILING_GUARD'));

  const profile = { ...JSON.parse(reviewedReturnRelease),
    officeFilingRelease: { officeId: '4bea01fc-27e7-4a59-9f36-8bc509abde7e' } };
  const selected = { ...env, JAMBO_REVIEWED_RETURN_DEPLOYMENT: JSON.stringify(profile) };
  for (const officeFilingGuard of [false, true]) {
    const fake = fixture({ officeFilingGuard });
    const result = await checkReadiness(selected, fake.dependencies);
    assert.equal(result.ok, officeFilingGuard);
    assert.equal(result.checks.officeFilingRelease, true);
    assert.equal(result.checks.officeFilingGuard, officeFilingGuard);
    assert.deepEqual(result.errors, officeFilingGuard ? [] : ['OFFICE_FILING_GUARD_REQUIRED']);
    assert.deepEqual(fake.calls.slice(-3), ['OFFICE_FILING_GUARD', 'ROLLBACK', 'END']);
    assert.doesNotMatch(JSON.stringify(result), /4bea01fc-27e7|fixture_runtime|123456789012/);
  }
});

test('Office preparation fee release makes the installed schema and exact privileges mandatory', async () => {
  const release = { ...valid(), JAMBO_CUSTOMER_RELEASE_TARGET: customerReleaseTarget(),
    JAMBO_REVIEWED_RETURN_DEPLOYMENT: reviewedReturnRelease };
  const baseline = fixture();
  assert.equal((await checkReadiness(release, baseline.dependencies)).ok, true);
  assert.ok(!baseline.calls.includes('OFFICE_PREPARATION_FEE'));
  const checkoutUrl = 'https://checkout.fixture.invalid/private-example-invoice';
  const settings = { ...JSON.parse(reviewedReturnRelease), officePreparationFee: {
    caseId: randomUUID(), termsId: randomUUID(), providerAccountId: randomUUID(),
    termsText: 'Fictional office fee terms.', checkoutOrigin: 'https://checkout.fixture.invalid',
    checkoutLinks: [{ invoiceId: randomUUID(), agreementId: randomUUID(), providerInvoiceRef: 'example-invoice',
      checkoutLocator: 'example-locator', checkoutUrl }],
  } };
  const selected = { ...release, JAMBO_REVIEWED_RETURN_DEPLOYMENT: JSON.stringify(settings) };
  for (const [schema, privileges] of [[false, false], [true, false], [true, true]]) {
    const fake = fixture({ officePreparationFee: { schema, privileges } });
    const result = await checkReadiness(selected, fake.dependencies);
    assert.equal(result.ok, schema && privileges);
    assert.equal(result.checks.officePreparationFee, true);
    assert.equal(result.checks.providerCheckoutOnly, true);
    assert.equal(result.checks.officePreparationFeeSchema, schema);
    assert.equal(result.checks.officePreparationFeePrivileges, privileges);
    assert.deepEqual(result.errors, !schema ? ['OFFICE_PREPARATION_FEE_SCHEMA_REQUIRED']
      : !privileges ? ['OFFICE_PREPARATION_FEE_PRIVILEGES_REQUIRED'] : []);
    assert.deepEqual(fake.calls.slice(-3), ['OFFICE_PREPARATION_FEE', 'ROLLBACK', 'END']);
    assert.ok(!JSON.stringify(result).includes(checkoutUrl));
  }
});

const documentWakePath = '/run/jambo-finance-document/worker.sock';
const intakeDocumentProfile = () => ({
    root: '/var/lib/jambo-finance-intake',
    processorProfilePath: '/run/jambo-scanner-check/profile.json',
    processorProfileSha256: 'a'.repeat(64),
    storage: {
      bucket: 'fixture-release-intake-custody', expectedBucketOwner: '123456789012', region: 'us-east-2',
      kmsKeyArn: 'arn:aws:kms:us-east-2:123456789012:key/01234567-89ab-cdef-0123-456789abcdef',
      keyPrefix: 'intake/quarantine/', workloadRoleArn: 'arn:aws:iam::123456789012:role/fixture-intake',
      workloadRoleId: 'AROA0123456789ABCDEF',
    },
});
const scannerDeployment = profile => ({ ...profile, webWorkloadRoleArn: profile.storage.workloadRoleArn,
  webWorkloadRoleId: profile.storage.workloadRoleId,
  storage: { ...profile.storage, workloadRoleArn: 'arn:aws:iam::123456789012:role/fixture-scanner',
    workloadRoleId: 'AROA0123456789ABCDFF' } });

test('Intake document wake config keeps the document socket separate and requires it with uploads', async () => {
  const env = { ...valid(), JAMBO_CUSTOMER_RELEASE_TARGET: customerReleaseTarget(),
    JAMBO_INTAKE_DOCUMENT_DEPLOYMENT: JSON.stringify(intakeDocumentProfile()),
    JAMBO_DOCUMENT_WAKE_SOCKET_PATH: documentWakePath };
  assert.equal(validateRuntime(env).checks.documentWakeConfig, true);
  assert.equal(validateRuntime(valid()).checks.documentWakeConfig, undefined);
  for (const input of [
    { ...env, JAMBO_DOCUMENT_WAKE_SOCKET_PATH: undefined },
    { ...env, JAMBO_DOCUMENT_WAKE_SOCKET_PATH: '/run/jambo-finance-mail/worker.sock' },
    { ...env, MAIL_WAKE_SOCKET_PATH: documentWakePath },
    { ...env, JAMBO_INTAKE_DOCUMENT_DEPLOYMENT: undefined },
  ]) {
    const fake = fixture();
    const refused = await checkReadiness(input, fake.dependencies);
    assert.equal(refused.checks.documentWakeConfig, false);
    assert.ok(refused.errors.includes('INTAKE_DOCUMENT_WAKE_CONFIG_INVALID'));
    assert.deepEqual(fake.calls, []);
  }
});

test('Intake document release config uses the mounted runtime parser without opening a provider', async t => {
  const profile = intakeDocumentProfile();
  const env = { ...valid(), JAMBO_CUSTOMER_RELEASE_TARGET: customerReleaseTarget(),
    JAMBO_INTAKE_DOCUMENT_DEPLOYMENT: JSON.stringify(profile), JAMBO_DOCUMENT_WAKE_SOCKET_PATH: documentWakePath };
  assert.equal(validateRuntime(valid()).checks.intakeDocumentConfig, undefined);
  assert.equal(validateRuntime(env).checks.intakeDocumentConfig, true);

  for (const input of [
    { ...env, JAMBO_CUSTOMER_RELEASE_TARGET: undefined },
    { ...env, JAMBO_INTAKE_DOCUMENT_DEPLOYMENT: '{bad' },
    { ...env, JAMBO_INTAKE_DOCUMENT_DEPLOYMENT: JSON.stringify({ ...profile, processorProfileSha256: undefined }) },
    { ...env, JAMBO_INTAKE_DOCUMENT_DEPLOYMENT: JSON.stringify({ ...profile, root: 'relative' }) },
    { ...env, JAMBO_INTAKE_DOCUMENT_DEPLOYMENT: JSON.stringify({
      ...profile, storage: { ...profile.storage, bucket: 'jambo-finance-tax-dev-fixture' },
    }) },
    { ...env, JAMBO_INTAKE_DOCUMENT_DEPLOYMENT: JSON.stringify({
      ...profile, storage: { ...profile.storage, workloadRoleArn: profile.storage.workloadRoleArn.replace('123456789012', '210987654321') },
    }) },
  ]) {
    const fake = fixture();
    const refused = await checkReadiness(input, fake.dependencies);
    assert.equal(refused.ok, false);
    assert.equal(refused.checks.intakeDocumentConfig, false);
    assert.ok(refused.errors.includes('INTAKE_DOCUMENT_CONFIG_INVALID'));
    assert.deepEqual(fake.calls, []);
    assert.doesNotMatch(JSON.stringify(refused), /fixture-release-intake|fixture-scan|123456789012/);
  }

  const packaged = mkdtempSync(join(realpathSync(tmpdir()), 'jambo-intake-release-config-'));
  t.after(() => rmSync(packaged, { force: true, recursive: true }));
  const configPath = join(packaged, 'src', 'configuration');
  mkdirSync(configPath, { recursive: true });
  for (const name of ['check-runtime.mjs', 'customer-release-target.mjs']) {
    cpSync(join(dirname(script), name), join(packaged, name));
  }
  const parser = 'intake-document-deployment.ts';
  const runPackaged = (mode = 'config', environment = env) => spawnSync(process.execPath, [join(packaged, 'check-runtime.mjs'), mode],
    { env: environment, encoding: 'utf8', timeout: 5000 });
  const missing = runPackaged();
  assert.equal(missing.status, 1, missing.stderr);
  assert.ok(JSON.parse(missing.stdout).errors.includes('INTAKE_DOCUMENT_CONFIG_INVALID'));
  cpSync(join(dirname(script), '../src/configuration', parser), join(configPath, parser));
  const ready = runPackaged();
  assert.equal(ready.status, 0, ready.stderr);
  assert.equal(JSON.parse(ready.stdout).checks.intakeDocumentConfig, true);
  assert.doesNotMatch(ready.stdout + ready.stderr, /fixture-release-intake|fixture-scan|123456789012/);

  const taxFilingCaseId = randomUUID();
  const development = { ...env, DATABASE_URL: env.DATABASE_URL.replace('fixture_runtime:', 'jambo_web:'),
    JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED: 'true', JAMBO_CUSTOMER_RELEASE_TARGET: undefined,
    JAMBO_DEVELOPMENT_UPLOAD_TARGET: customerReleaseTarget({ taxFilingCaseId, databaseRole: 'jambo_web' }) };
  const spouse = { taxFilingCaseId, databaseRole: 'jambo_web', primaryUserId: 'one', spouseUserId: 'two',
    invitationId: randomUUID(), hostedSpouseStoreId: 's3-intake-' + '1'.repeat(64) };
  for (const [name, change, allowed] of [
    ['one draft', {}, true],
    ['one invited spouse', { JAMBO_DEVELOPMENT_UPLOAD_TARGET: customerReleaseTarget(spouse) }, true],
    ['same account', { JAMBO_DEVELOPMENT_UPLOAD_TARGET: customerReleaseTarget({ ...spouse, spouseUserId: 'one' }) }, false],
    ['wrong store', { JAMBO_DEVELOPMENT_UPLOAD_TARGET: customerReleaseTarget({ ...spouse, hostedSpouseStoreId: 'local' }) }, false],
    ['Mac page login', { JAMBO_DEVELOPMENT_UPLOAD_TARGET: customerReleaseTarget(spouse),
      JAMBO_DEVELOPMENT_SPOUSE_PAGE_STORAGE: 'local' }, false],
    ['scanner only', { JAMBO_DEVELOPMENT_UPLOAD_TARGET: customerReleaseTarget({ databaseRole: 'jambo_web', scannerOnly: true }) }, true],
    ['mixed', { JAMBO_DEVELOPMENT_UPLOAD_TARGET: customerReleaseTarget({ databaseRole: 'jambo_web', scannerOnly: true, taxFilingCaseId }) }, false],
    ['invalid scanner setting', { JAMBO_DEVELOPMENT_UPLOAD_TARGET: customerReleaseTarget({ databaseRole: 'jambo_web', scannerOnly: 'true' }) }, false],
    ['explicitly restricted', { JAMBO_CUSTOMER_REGISTRATION_ENABLED: 'false' }, true],
    ['signup', { JAMBO_CUSTOMER_REGISTRATION_ENABLED: 'true' }, false],
    ['customer release', { JAMBO_CUSTOMER_RELEASE_TARGET: customerReleaseTarget({ databaseRole: 'jambo_web' }) }, false],
    ['practice', { JAMBO_DEVELOPMENT_PRACTICE_DIRECTORY: '/tmp/fictional' }, false],
    ['branch', { DATABASE_URL: development.DATABASE_URL.replace('ep-fixture-', 'ep-other-') }, false],
    ['draft', { JAMBO_DEVELOPMENT_UPLOAD_TARGET: customerReleaseTarget({ databaseRole: 'jambo_web' }) }, false],
    ['without wake', { JAMBO_DOCUMENT_WAKE_SOCKET_PATH: undefined }, false],
    ['without guided questions', { JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED: 'false' }, false],
  ]) {
    const result = runPackaged('config', { ...development, ...change });
    assert.equal(result.status, allowed ? 0 : 1, name);
    const { ok, checks } = JSON.parse(result.stdout);
    assert.equal(checks.developmentSpouseOnly, name === 'one invited spouse' ? true : undefined, name);
    assert.equal(ok, allowed, name);
    if (allowed) {
      for (const key of ['developmentUploadTarget', 'developmentRegistrationRestricted', 'intakeDocumentConfig', 'documentWakeConfig']) {
        assert.equal(checks[key], true, key);
      }
      assert.equal(checks.customerReleaseTarget, undefined);
    }
    assert.equal(checks.developmentScannerOnly === true, name === 'scanner only');
    const { readDevelopmentUploadTargetSettings } = await import('../../apps/web/scripts/customer-release-target.mjs');
    const target = readDevelopmentUploadTargetSettings({ ...development, ...change }, development.BETTER_AUTH_URL);
    assert.equal(target?.taxFilingCaseId, allowed && name !== 'scanner only' && name !== 'one invited spouse' ? taxFilingCaseId : undefined);
    assert.ok(!(result.stdout + result.stderr).includes(taxFilingCaseId));
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-release-intake|ep-fixture|123456789012|DISPOSABLE_PRIVATE/);
  }

  const web = env.JAMBO_INTAKE_DOCUMENT_DEPLOYMENT;
  const worker = scannerDeployment(profile);
  assert.equal(intakeDocumentDeploymentsMatch(web, JSON.stringify(worker)), true);
  // Agreeing on a folder outside the shared mounts still loses the handoff.
  for (const path of [{ root: '/var/lib/fixture-intake' }, { processorProfilePath: '/run/fixture-scan/profile.json' }]) {
    const misplaced = JSON.stringify({ ...profile, ...path });
    assert.equal(validateRuntime({ ...env, JAMBO_INTAKE_DOCUMENT_DEPLOYMENT: misplaced }).checks.intakeDocumentConfig, false);
    assert.equal(intakeDocumentDeploymentsMatch(misplaced, JSON.stringify({ ...worker, ...path })), false);
  }
  for (const mismatch of [
    { ...worker, root: '/var/lib/another-intake' },
    { ...worker, processorProfilePath: '/run/another-scan/profile.json' },
    { ...worker, processorProfileSha256: undefined },
    { ...worker, processorProfileSha256: 'b'.repeat(64) },
    { ...worker, webWorkloadRoleArn: 'arn:aws:iam::123456789012:role/other-web' },
    { ...worker, storage: { ...worker.storage, bucket: 'different-fixture-bucket' } },
  ]) {
    assert.equal(intakeDocumentDeploymentsMatch(web, JSON.stringify(mismatch)), false);
  }
  const pair = runPackaged('intake-document-pair', {
    JAMBO_INTAKE_DOCUMENT_DEPLOYMENT: web, JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT: JSON.stringify(worker),
  });
  assert.equal(pair.status, 0, pair.stderr);
  assert.deepEqual(JSON.parse(pair.stdout), {
    ok: true, mode: 'intake-document-pair', checks: { intakeDocumentPair: true }, errors: [],
  });
});

test('Native x86-64 packaged document scanner checks clean and blocked files offline', {
  skip: process.env.JAMBO_TEST_SECTION !== 'document-scanner-linux', timeout: 360_000,
}, async t => {
  assert.ok(process.platform === 'linux' && process.arch === 'x64',
    'A native x86-64 Linux host is required. An amd64 container on ARM does not qualify.');
  assert.ok(lstatSync('/var/run/docker.sock').isSocket(), 'The native check requires the local Docker engine.');
  const docker = (args, options = {}) => spawnSync('docker', ['--host', 'unix:///var/run/docker.sock', ...args], {
    encoding: 'utf8', timeout: 10_000, maxBuffer: 128 * 1024, ...options,
  });
  const host = docker(['info', '--format', '{{.OSType}}/{{.Architecture}}']);
  assert.equal(host.status, 0, 'The local Docker engine is unavailable.');
  assert.match(host.stdout.trim(), /^linux\/(amd64|x86_64)$/);
  const image = process.env.JAMBO_NATIVE_SCANNER_IMAGE ?? '';
  const root = process.env.JAMBO_NATIVE_SCANNER_PROFILE_DIR ?? '';
  const profileSha256 = process.env.JAMBO_NATIVE_SCANNER_PROFILE_SHA256 ?? '';
  assert.match(image, /^sha256:[0-9a-f]{64}$/);
  assert.match(profileSha256, /^[0-9a-f]{64}$/);
  assert.ok(isAbsolute(root) && !root.includes(',') && realpathSync(root) === root && lstatSync(root).isDirectory(),
    'Use an exact, private scanner input directory.');
  const inspected = docker(['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', image]);
  assert.equal(inspected.status, 0, 'Load the exact scanner image locally first.');
  assert.equal(inspected.stdout.trim(), 'linux/amd64');
  const { fictionalFixturePdf } = await import('../../apps/web/tests/database/tax-filing-case-intake-fixture.mjs');
  const lines = ['FICTIONAL DOCUMENT FOR THE NATIVE SCANNER CHECK'];
  const input = JSON.stringify({ profileSha256, cleanFictionalPdf: fictionalFixturePdf(lines).toString('base64'),
    blockedFictionalPdf: fictionalFixturePdf(lines, { attachAntivirusTest: true }).toString('base64') });
  const name = 'jambo-scanner-check-' + randomUUID();
  t.after(() => {
    const owned = docker(['container', 'inspect', '--format', '{{.Id}}', name]);
    if (owned.status === 0) assert.equal(docker(['rm', '--force', owned.stdout.trim()]).status, 0);
  });
  const result = docker(['run', '--rm', '--name', name, '--interactive', '--pull', 'never',
    '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
    '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,mode=0700,uid=1000,gid=1000,size=768m',
    '--mount', `type=bind,source=${root},target=/run/jambo-scanner-check,readonly`,
    '--entrypoint', 'node', image, '/app/check-mail-worker.mjs', 'document-smoke'],
  { input, timeout: 330_000 });
  assert.equal(result.error, undefined, 'The exact scanner image run could not complete.');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    host: 'linux/x64', sandbox: 'ready', cleanPdf: true, cleanPng: true, antivirusTestBlocked: true,
  });
  t.diagnostic(JSON.stringify({ image, profileSha256, ...JSON.parse(result.stdout) }));
});

test('Case notice reader release checks the same reviewed-return profile without network', async () => {
  const env = { ...valid(), JAMBO_CUSTOMER_RELEASE_TARGET: customerReleaseTarget(),
    JAMBO_REVIEWED_RETURN_DEPLOYMENT: reviewedReturnRelease, CASE_NOTICE_READER_SOCKET_PATH: caseNoticePath };
  const accepted = validateRuntime(env);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.checks.reviewedReturnDeployment, true);
  assert.equal(accepted.checks.caseNoticeReaderConfig, true);
  assert.doesNotMatch(JSON.stringify(accepted), /fixture-reviewed-return|123456789012|DISPOSABLE_PRIVATE_MARKER/);
  for (const override of [
    { JAMBO_CUSTOMER_RELEASE_TARGET: undefined },
    { JAMBO_REVIEWED_RETURN_DEPLOYMENT: undefined },
    { JAMBO_REVIEWED_RETURN_DEPLOYMENT: reviewedReturnRelease.replace('us-east-2', 'us-west-1') },
    { CASE_NOTICE_READER_SOCKET_PATH: '/run/jambo-finance-mail/worker.sock' },
  ]) {
    const refused = fixture();
    const result = await checkReadiness({ ...env, ...override }, refused.dependencies);
    assert.equal(result.ok, false);
    assert.equal(result.checks.caseNoticeReaderConfig, false);
    assert.deepEqual(refused.calls, []);
  }
});

test('Review-ready mail release requires explicit activation and the installed queue rights', async () => {
  const base = { ...valid(), JAMBO_CUSTOMER_RELEASE_TARGET: customerReleaseTarget(),
    JAMBO_REVIEWED_RETURN_DEPLOYMENT: reviewedReturnRelease, CASE_NOTICE_READER_SOCKET_PATH: caseNoticePath };
  for (const flag of [undefined, 'false']) {
    const fake = fixture();
    const result = await checkReadiness({ ...base, JAMBO_REVIEW_READY_MAIL_ENABLED: flag }, fake.dependencies);
    assert.equal(result.ok, true);
    assert.ok(!fake.calls.includes('REVIEW_READY_MAIL'));
  }
  const enabled = { ...base, JAMBO_REVIEW_READY_MAIL_ENABLED: 'true' };
  for (const override of [{ CASE_NOTICE_READER_SOCKET_PATH: undefined }, { JAMBO_REVIEW_READY_MAIL_ENABLED: 'yes' }]) {
    const fake = fixture();
    const refusal = await checkReadiness({ ...enabled, ...override }, fake.dependencies);
    assert.ok(refusal.errors.includes('REVIEW_READY_MAIL_CONFIG_INVALID'));
    assert.deepEqual(fake.calls, []);
  }
  for (const [schema, privileges] of [[false, false], [true, false], [true, true]]) {
    const fake = fixture({ reviewReadyMail: { schema, privileges } });
    const result = await checkReadiness(enabled, fake.dependencies);
    assert.equal(result.ok, schema && privileges);
    assert.equal(result.checks.reviewReadyMailSchema, schema);
    assert.equal(result.checks.reviewReadyMailPrivileges, privileges);
    assert.deepEqual(result.errors, !schema ? ['REVIEW_READY_MAIL_SCHEMA_REQUIRED']
      : !privileges ? ['REVIEW_READY_MAIL_PRIVILEGES_REQUIRED'] : []);
    assert.deepEqual(fake.calls.slice(-3), ['REVIEW_READY_MAIL', 'ROLLBACK', 'END']);
    assert.doesNotMatch(JSON.stringify(result), /fixture_runtime|fixture-reviewed-return|123456789012/);
  }
});

test('Case alert readiness refuses to switch Web until the database supports its delivery kind', async () => {
  for (const ready of [false, true]) {
    const fake = fixture({ caseAlertSchema: ready });
    const result = await checkReadiness({ ...valid(), CASE_SUPPORT_QUEUE_NOTICE_ENABLED: 'true' }, fake.dependencies);
    assert.equal(result.ok, ready);
    assert.equal(result.checks.caseAlertSchema, ready);
    assert.equal(result.errors.includes('CASE_ALERT_SCHEMA_REQUIRED'), !ready);
    assert.deepEqual(fake.calls.slice(-3), ['CASE_ALERT_SCHEMA', 'ROLLBACK', 'END']);
  }
  const flagsOff = fixture();
  assert.equal((await checkReadiness(valid(), flagsOff.dependencies)).ok, true);
  assert.equal(flagsOff.calls.includes('CASE_ALERT_SCHEMA'), false);
});

describe('Guided Intake runtime readiness', () => {
  const env = { ...valid(), JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED: 'true' };
  const columns = { guided_answers: ['jsonb', false, null], document_receipts: ['jsonb', true, "'[]'::jsonb"] };
  const answers = "CHECK (guided_answers IS NULL OR jsonb_typeof(guided_answers) = 'object'::text AND octet_length(guided_answers::text) <= 524288)";
  const receipts = "CHECK (jsonb_typeof(document_receipts) = 'array'::text AND octet_length(document_receipts::text) <= 524288)";
  const draft = {
    name: 'tax_filing_case_guided_intake', regular: true, privileges: true,
    columns: { tax_filing_case_id: ['uuid', true, null], ...columns },
    constraints: {
      tax_filing_case_guided_intake_pkey: 'PRIMARY KEY (tax_filing_case_id)',
      guided_intake_core_fk: 'FOREIGN KEY (tax_filing_case_id) REFERENCES tax_filing_case_intake(tax_filing_case_id) ON DELETE RESTRICT',
      guided_intake_answers_ck: answers, guided_intake_receipts_ck: receipts,
    },
  };
  const command = {
    name: 'tax_filing_case_guided_intake_command', regular: true, privileges: true,
    columns: { actor_user_id: ['text', true, null], request_id: ['uuid', true, null], ...columns },
    constraints: {
      guided_intake_command_pk: 'PRIMARY KEY (actor_user_id, request_id)',
      guided_intake_command_core_fk: 'FOREIGN KEY (actor_user_id, request_id) REFERENCES tax_filing_case_intake_command(actor_user_id, request_id) ON DELETE RESTRICT',
      guided_intake_command_answers_ck: answers, guided_intake_command_receipts_ck: receipts,
    },
  };

  test('Document worker release verifies ordinary Intake approval and document request mail independently',
    { skip: process.env.JAMBO_TEST_SECTION !== 'document-worker-release' }, async () => {
      const approvalId = randomUUID();
      const selected = { ...env, JAMBO_CUSTOMER_RELEASE_TARGET: customerReleaseTarget(),
        JAMBO_INTAKE_DOCUMENT_DEPLOYMENT: JSON.stringify(intakeDocumentProfile()),
        JAMBO_DOCUMENT_WAKE_SOCKET_PATH: documentWakePath, JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID: approvalId };
      const requested = { ...selected, JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED: 'true', CASE_NOTICE_READER_SOCKET_PATH: caseNoticePath };
      const termsText = 'Fictional terms for preparing this return.';
      const terms = { approvalId, founderUserId: 'fictional-approver', termsText, termsId: randomUUID(),
        termsSha256: createHash('sha256').update(termsText).digest('hex') };
      const quotes = { ...selected, JAMBO_PREPARATION_QUOTE_DEPLOYMENT: JSON.stringify(terms) };
      for (const mismatch of [{ approvalId: randomUUID() }, { termsText: 'Changed' }, { founderUserId: '' },
        { amountCents: 15_000 }, { termsId: 'invalid' }]) {
        assert.ok(validateRuntime({ ...selected, JAMBO_PREPARATION_QUOTE_DEPLOYMENT: JSON.stringify({ ...terms, ...mismatch }) })
          .errors.includes('PREPARATION_QUOTE_CONFIG_INVALID'));
      }
      for (const override of [
        { JAMBO_CUSTOMER_RELEASE_TARGET: undefined }, { JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED: 'false' },
        { JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID: 'bad' }, { JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID: undefined },
        { JAMBO_DOCUMENT_WAKE_SOCKET_PATH: undefined }, { CASE_NOTICE_READER_SOCKET_PATH: undefined },
        { JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED: '1' }, { JAMBO_REVIEW_READY_MAIL_ENABLED: 'true' },
      ]) {
        const fake = fixture();
        assert.equal((await checkReadiness({ ...requested, ...override }, fake.dependencies)).ok, false);
        assert.deepEqual(fake.calls, []);
      }
      const profile = { approvalId, approvalRevision: 2 };
      const saved = { revision: 2, profile, profile_sha256: createHash('sha256').update(JSON.stringify(profile)).digest('hex') };
      const reviewedQuotes = { ...quotes, JAMBO_REVIEWED_RETURN_DEPLOYMENT: reviewedReturnRelease };
      const predicate = "kind = ANY (ARRAY['proposal'::text, 'founder-offer'::text])";
      const rules = {
        preparation_quote_chain_ck: "WHEN 'founder-offer'::text THEN ... WHEN 'acceptance'::text THEN previous_kind = ANY (ARRAY['approval'::text, 'founder-offer'::text])",
        preparation_quote_terms_ck: `CASE WHEN ${predicate} THEN ...`,
      };
      const missingSchema = 'PREPARATION_QUOTE_SCHEMA_REQUIRED';
      for (const [settings, refusal, prices = [{ predicate, rules }]] of [
        [selected], [quotes], [quotes, 'PREPARATION_QUOTE_PRIVILEGES_REQUIRED'],
        [quotes, missingSchema, []], // 0051 has the same columns and rights, but lacks the new index.
        [quotes, missingSchema, [{ predicate: "kind = 'proposal'::text", rules }]],
        [quotes, missingSchema, [{ predicate, rules: { ...rules, preparation_quote_terms_ck: "kind = 'proposal'::text" } }]],
        [quotes, missingSchema, [{ predicate, rules: { ...rules, preparation_quote_chain_ck: "WHEN 'founder-offer'::text THEN ..." } }]],
        [reviewedQuotes], [reviewedQuotes, 'PREPARATION_QUOTE_PRIVILEGES_REQUIRED'],
        [requested], [requested, 'ORDINARY_INTAKE_PRIVILEGES_REQUIRED'],
        [requested, 'ORDINARY_INTAKE_APPROVAL_REQUIRED'], [requested, 'DOCUMENT_REQUEST_MAIL_SCHEMA_REQUIRED'],
        [requested, 'DOCUMENT_REQUEST_MAIL_PRIVILEGES_REQUIRED']]) {
        const fake = fixture({ guidedIntake: [draft, command] });
        const query = fake.client.query;
        let notice = false;
        let checkedOffers = false;
        fake.client.query = async (sql, parameters) => {
          if (sql.includes('preparation_quote_price_uq')) {
            checkedOffers = true;
            assert.match(sql, /k\.convalidated/);
            assert.match(sql, /i\.indisunique AND i\.indisvalid AND i\.indisready/);
            assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|GRANT|FROM public\.)\b/i);
            return { rows: prices };
          }
          if (sql.includes('WITH web_relations AS')) {
            const tables = JSON.parse(parameters[0]);
            const intake = tables.some(row => row.table_name === 'tax_filing_case_intake_staff_handoff');
            const quote = tables.some(row => row.table_name === 'tax_filing_preparation_quote_event');
            assert.equal(tables.length, intake || quote ? 3 : 2);
            if (quote) assert.ok(tables.find(row => row.table_name === 'tax_filing_preparation_quote_event')
              .appendable.includes('amount_cents'));
            return { rows: [{ schema: true, privileges: !(intake && refusal === 'ORDINARY_INTAKE_PRIVILEGES_REQUIRED'
              || quote && refusal === 'PREPARATION_QUOTE_PRIVILEGES_REQUIRED') }] };
          }
          if (sql.includes('FROM public.tax_filing_case_intake_release_approval')) {
            assert.deepEqual(parameters, [approvalId, settings.JAMBO_PREPARATION_QUOTE_DEPLOYMENT ? terms.founderUserId : null]);
            return { rows: refusal === 'ORDINARY_INTAKE_APPROVAL_REQUIRED' ? [] : [saved] };
          }
          if (parameters?.[2] === 'document-request') {
            notice = true;
            assert.ok(!parameters[0].includes('case_return_version_id'));
            return { rows: [{ schema: refusal !== 'DOCUMENT_REQUEST_MAIL_SCHEMA_REQUIRED',
              privileges: refusal !== 'DOCUMENT_REQUEST_MAIL_PRIVILEGES_REQUIRED' }] };
          }
          return query(sql, parameters);
        };
        const result = await checkReadiness(settings, fake.dependencies);
        assert.deepEqual(result.errors, refusal ? [refusal] : []);
        assert.equal(result.ok, !refusal);
        assert.equal(result.checks.customerRegistrationHeld, true);
        assert.equal(notice, settings === requested);
        assert.equal(checkedOffers, Boolean(settings.JAMBO_PREPARATION_QUOTE_DEPLOYMENT));
        assert.equal(fake.calls.includes('REVIEWED_RETURN_PRICE'), settings === reviewedQuotes);
        for (const privateValue of [approvalId, termsText, terms.founderUserId]) assert.equal(JSON.stringify(result).includes(privateValue), false);
        assert.deepEqual(fake.calls.slice(-2), ['ROLLBACK', 'END']);
      }
    });

  test('proves the registered tables and restricted grants before emitting the deployment flags', async () => {
    const fake = fixture({ guidedIntake: [command, draft], caseAlertSchema: true });
    const result = await checkReadiness({ ...env, CASE_SUPPORT_QUEUE_NOTICE_ENABLED: 'true' }, fake.dependencies);
    assert.equal(result.ok, true);
    assert.equal(result.checks.guidedIntakeSchema, true);
    assert.equal(result.checks.guidedIntakePrivileges, true);
    assert.equal(result.checks.caseAlertSchema, true);
    assert.deepEqual(fake.calls.slice(-4), ['CASE_ALERT_SCHEMA', 'GUIDED_INTAKE_CATALOG', 'ROLLBACK', 'END']);
    assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER|fixture_db|fixture_runtime|ep-fixture/);
  });

  test('does not claim readiness for a missing table, incompatible column, invalid constraint or view', async () => {
    for (const guidedIntake of [[], [draft], [draft, { ...command, regular: false }],
      [draft, { ...command, columns: { ...command.columns, guided_answers: ['text', false, null] } }],
      [{ ...draft, constraints: { ...draft.constraints, guided_intake_answers_ck: 'CHECK (true)' } }, command]]) {
      const fake = fixture({ guidedIntake });
      const result = await checkReadiness(env, fake.dependencies);
      assert.equal(result.ok, false);
      assert.equal(result.checks.guidedIntakeSchema, false);
      assert.equal(result.checks.guidedIntakePrivileges, false);
      assert.deepEqual(result.errors, ['GUIDED_INTAKE_SCHEMA_REQUIRED']);
      assert.deepEqual(fake.calls.slice(-3), ['GUIDED_INTAKE_CATALOG', 'ROLLBACK', 'END']);
    }
  });

  test('keeps schema evidence separate when a table has missing or inappropriate privileges', async () => {
    for (const guidedIntake of [[{ ...draft, privileges: false }, command], [draft, { ...command, privileges: false }]]) {
      const fake = fixture({ guidedIntake });
      const result = await checkReadiness(env, fake.dependencies);
      assert.equal(result.ok, false);
      assert.equal(result.checks.guidedIntakeSchema, true);
      assert.equal(result.checks.guidedIntakePrivileges, false);
      assert.deepEqual(result.errors, ['GUIDED_INTAKE_PRIVILEGES_REQUIRED']);
    }
  });

  test('does not query when disabled and fails closed on a catalog error', async () => {
    for (const enabled of [undefined, 'false']) {
      const fake = fixture();
      const result = await checkReadiness({ ...valid(), JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED: enabled }, fake.dependencies);
      assert.equal(result.ok, true);
      assert.equal(result.checks.guidedIntakeSchema, undefined);
      assert.equal(result.checks.guidedIntakePrivileges, undefined);
      assert.ok(!fake.calls.includes('GUIDED_INTAKE_CATALOG'));
    }
    assert.equal(validateRuntime(env).checks.guidedIntakeSchema, undefined);
    const fake = fixture({ failAt: 'GUIDED_INTAKE_CATALOG' });
    const result = await checkReadiness(env, fake.dependencies);
    assert.equal(result.ok, false);
    assert.equal(result.checks.guidedIntakeSchema, false);
    assert.equal(result.checks.guidedIntakePrivileges, false);
    assert.deepEqual(result.errors, ['DATABASE_READINESS_FAILED']);
    assert.deepEqual(fake.calls.slice(-3), ['GUIDED_INTAKE_CATALOG', 'ROLLBACK', 'END']);
    assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER/);
  });
});

for (const key of ['BETTER_AUTH_URL', 'BETTER_AUTH_SECRET', 'PUBLIC_APP_ORIGIN', 'MAIL_DELIVERY_KEY',
  'GENERAL_SUPPORT_PROOF_KEY', 'DATABASE_URL', 'ZEPTOMAIL_API_URL', 'ZEPTOMAIL_FROM_ADDRESS', 'ZEPTOMAIL_SEND_TOKEN']) {
  test(`missing ${key} is rejected without its value`, () => {
    const env = valid(); delete env[key];
    const result = validateRuntime(env);
    assert.equal(result.ok, false);
    assert.ok(result.errors.includes(key + '_INVALID'));
    assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER/);
  });
}

test('mail origin is explicit, canonical and never inferred from Auth', () => {
  for (const value of [undefined, '', 'https://jambofinance.com/', 'http://jambofinance.com',
    'https://www.jambofinance.com', 'https://jambofinance.com:443', 'https://jambofinance.com/path',
    'https://jambofinance.com?private=marker', 'https://user:password@jambofinance.com']) {
    const result = validateRuntime({ ...valid(), PUBLIC_APP_ORIGIN: value });
    assert.equal(result.checks.mailOrigin, false);
    assert.ok(result.errors.includes('PUBLIC_APP_ORIGIN_INVALID'));
    assert.doesNotMatch(JSON.stringify(result), /private=marker|user:password/);
  }
});

test('both purpose keys require exactly32 canonical base64 bytes without wrappers', () => {
  const good = valid().MAIL_DELIVERY_KEY;
  for (const key of ['MAIL_DELIVERY_KEY', 'GENERAL_SUPPORT_PROOF_KEY']) {
    for (const value of [undefined, '', marker, Buffer.alloc(31).toString('base64'),
      Buffer.alloc(33).toString('base64'), good.slice(0, -1), good + '=', `"${good}"`,
      `'${good}'`, ' ' + good, good + '\n', good + '\u0000', good.slice(0, -2) + 'd=']) {
      const result = validateRuntime({ ...valid(), [key]: value });
      assert.equal(result.ok, false);
      assert.ok(result.errors.includes(key + '_INVALID'));
      assert.equal(result.errors.includes('PURPOSE_KEYS_REUSED'), false);
      assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER/);
      assert.equal(JSON.stringify(result).includes(good), false);
    }
  }
});

test('valid but reused purpose/Auth key material is rejected', () => {
  const env = valid();
  for (const changes of [
    { GENERAL_SUPPORT_PROOF_KEY: env.MAIL_DELIVERY_KEY },
    { BETTER_AUTH_SECRET: env.MAIL_DELIVERY_KEY },
    { BETTER_AUTH_SECRET: env.GENERAL_SUPPORT_PROOF_KEY },
    { BETTER_AUTH_SECRET: 'a'.repeat(32), MAIL_DELIVERY_KEY: Buffer.from('a'.repeat(32)).toString('base64') },
    { BETTER_AUTH_SECRET: 'a'.repeat(32), GENERAL_SUPPORT_PROOF_KEY: Buffer.from('a'.repeat(32)).toString('base64') },
  ]) {
    const result = validateRuntime({ ...env, ...changes });
    assert.equal(result.ok, false);
    assert.ok(result.errors.includes('PURPOSE_KEYS_REUSED'));
  }
});

test('invalid mail configuration stops before any database or credential work', async () => {
  for (const key of ['PUBLIC_APP_ORIGIN', 'MAIL_DELIVERY_KEY', 'GENERAL_SUPPORT_PROOF_KEY']) {
    const fake = fixture();
    const result = await checkReadiness({ ...valid(), [key]: marker }, fake.dependencies);
    assert.equal(result.ok, false);
    assert.deepEqual(fake.calls, []);
    assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER/);
  }
});

for (const origin of ['http://jambofinance.com', 'https://www.jambofinance.com', 'https://jambofinance.com/',
  'https://jambofinance.com:443', 'https://jambofinance.com/path', 'https://jambofinance.com?callback=bad',
  'https://jambofinance.com.evil.example', ' https://jambofinance.com']) {
  test('noncanonical Auth origin is rejected: ' + origin, () => {
    assert.ok(validateRuntime({ ...valid(), BETTER_AUTH_URL: origin }).errors.includes('BETTER_AUTH_URL_INVALID'));
  });
}

test('raw dollar and quote characters are preserved as literal secret values', () => {
  const env = valid();
  const before = JSON.stringify(env);
  assert.equal(validateRuntime(env).ok, true);
  assert.equal(JSON.stringify(env), before);
});

for (const secret of ['short', 'x'.repeat(31), marker + '\n', '\t' + marker, marker + '\u0000']) {
  test('invalid Auth secret shape is rejected without echoing it', () => {
    const result = validateRuntime({ ...valid(), BETTER_AUTH_SECRET: secret });
    assert.ok(result.errors.includes('BETTER_AUTH_SECRET_INVALID'));
    assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER/);
  });
}

for (const change of [
  ['protocol', value => value.replace('postgresql:', 'https:')],
  ['unpooled endpoint', value => value.replace('-pooler.', '.')],
  ['unreviewed host', value => value.replace('ep-fixture-123-pooler.us-east-1.aws.neon.tech', 'localhost')],
  ['insecure TLS', value => value.replace('verify-full', 'disable')],
  ['missing TLS', value => value.replace('sslmode=verify-full&', '')],
  ['duplicate TLS', value => value + '&sslmode=disable'],
  ['extra connection option', value => value + '&options=private-marker'],
  ['disabled channel binding', value => value.replace('channel_binding=require', 'channel_binding=disable')],
  ['fragment', value => value + '#private-marker'],
  ['empty password', value => value.replace(encodeURIComponent(marker), '')],
]) {
  test('invalid database URL: ' + change[0], () => {
    const result = validateRuntime({ ...valid(), DATABASE_URL: change[1](valid().DATABASE_URL) });
    assert.ok(result.errors.includes('DATABASE_URL_INVALID'));
    assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER|fixture_runtime/);
  });
}

test('existing require TLS syntax remains accepted without libpq-compat weakening', () => {
  assert.equal(validateRuntime({ ...valid(), DATABASE_URL: valid().DATABASE_URL.replace('verify-full', 'require') }).ok, true);
});

for (const [key, value] of [['NODE_ENV', 'development'], ['HOSTNAME', 'localhost'], ['PORT', '8080']]) {
  test('runtime constant cannot be overridden: ' + key, () => {
    assert.ok(validateRuntime({ ...valid(), [key]: value }).errors.includes('RUNTIME_CONSTANTS_INVALID'));
  });
}

for (const key of ['JAMBO_LOCAL_AUTH_ENABLED', 'JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN', 'MIGRATION_DATABASE_URL',
  'DATABASE_URL_UNPOOLED', 'FOUNDER_PROVISION_PASSWORD', 'PGPASSWORD', 'NODE_OPTIONS', 'NODE_TLS_REJECT_UNAUTHORIZED']) {
  test('operator/local override rejected: ' + key, () => {
    assert.ok(validateRuntime({ ...valid(), [key]: marker }).errors.includes('FORBIDDEN_RUNTIME_OVERRIDE'));
  });
}

test('ZeptoMail configuration checks only the approved endpoint, sender and raw token shape', () => {
  for (const fields of [
    { ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email?secret=fixture' },
    { ZEPTOMAIL_API_URL: 'https://unapproved.example/v1.1/email' },
    { ZEPTOMAIL_FROM_ADDRESS: 'other@example.com' },
    { ZEPTOMAIL_SEND_TOKEN: 'Zoho-enczapikey ' + marker },
    { ZEPTOMAIL_SEND_TOKEN: marker + '\n' },
    { ZEPTOMAIL_REPLY_TO_ADDRESS: 'replies@example.com,other@example.com' },
    { ZEPTOMAIL_REPLY_TO_ADDRESS: 'replies@example.com\nBcc: other@example.com' },
  ]) {
    const result = validateRuntime({ ...valid(), ...fields });
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER|secret=fixture/);
  }
  const result = validateRuntime({ ...valid(), ZEPTOMAIL_REPLY_TO_ADDRESS: 'replies@example.com' });
  assert.equal(result.ok, true);
  assert.match(result.limits.join(' '), /ZeptoMail token authorization/);
});

test('readiness uses verified TLS, bounded read-only SQL and closes the database client', async () => {
  const fake = fixture();
  const result = await checkReadiness(valid(), fake.dependencies);
  assert.equal(result.ok, true);
  assert.deepEqual(fake.calls, ['CONNECT', 'BEGIN READ ONLY', 'SELECT 1 AS ready', 'IDENTITY', 'ROLLBACK', 'END']);
  assert.deepEqual(fake.options.ssl, { rejectUnauthorized: true, servername: 'ep-fixture-123-pooler.us-east-1.aws.neon.tech' });
  assert.equal(fake.options.connectionTimeoutMillis, 5000);
  assert.equal(fake.options.query_timeout, 5000);
  assert.equal(fake.options.statement_timeout, 5000);
  assert.equal(fake.options.enableChannelBinding, true);
  assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER|fixture_db|fixture_runtime|ep-fixture/);
});

test('invalid config stops before any database operation', async () => {
  const fake = fixture();
  const result = await checkReadiness({}, fake.dependencies);
  assert.equal(result.ok, false);
  assert.deepEqual(fake.calls, []);
});

for (const failAt of ['CONNECT', 'BEGIN READ ONLY', 'SELECT 1 AS ready', 'IDENTITY', 'ROLLBACK', 'IDLE_ERROR']) {
  test('database failure is sanitized and closes: ' + failAt, async () => {
    const fake = fixture({ failAt });
    const result = await checkReadiness(valid(), fake.dependencies);
    assert.equal(result.ok, false);
    assert.equal(fake.calls.at(-1), 'END');
    assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER/);
  });
}

for (const row of [{ database_name: 'unexpected_db' }, { role_name: 'unexpected_role' },
  ...['rolsuper', 'rolcreaterole', 'rolcreatedb', 'rolbypassrls', 'rolreplication', 'owns_database'].map(key => ({ [key]: true }))]) {
  test('database identity or elevated role prevents acceptance', async () => {
    const fake = fixture({ row });
    const result = await checkReadiness(valid(), fake.dependencies);
    assert.equal(result.ok, false);
    assert.ok(result.errors.includes('DATABASE_READINESS_FAILED'));
  });
}

test('unverified database TLS and cleanup failure cannot report readiness', async () => {
  for (const options of [{ tls: false }, { closeFails: true }]) {
    const fake = fixture(options);
    assert.equal((await checkReadiness(valid(), fake.dependencies)).ok, false);
  }
});

test('actual config CLI succeeds/fails with safe output and refuses arbitrary modes', () => {
  for (const mode of [[], ['config']]) {
    const result = spawnSync(process.execPath, [script, ...mode], { env: valid(), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).ok, true);
    assert.doesNotMatch(result.stdout + result.stderr, /DISPOSABLE_PRIVATE_MARKER|fixture_runtime/);
  }
  const missing = spawnSync(process.execPath, [script, 'config'], { env: {}, encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).ok, false);
  const refused = spawnSync(process.execPath, [script, marker], { env: {}, encoding: 'utf8' });
  assert.equal(refused.status, 2);
  assert.doesNotMatch(refused.stdout + refused.stderr, /DISPOSABLE_PRIVATE_MARKER/);
});

describe('Saved mail release and rollback', () => {
  const deploy = readFileSync(new URL('../../infrastructure/deploy.sh', import.meta.url), 'utf8');
  function helperFunction(name) {
    const signature = name + '() {';
    const start = deploy.indexOf(signature);
    assert.notEqual(start, -1, name);
    const firstLineEnd = deploy.indexOf('\n', start);
    if (deploy[firstLineEnd - 1] === '}') return deploy.slice(start, firstLineEnd);
    const end = deploy.indexOf('\n}', firstLineEnd);
    assert.notEqual(end, -1, name);
    return deploy.slice(start, end + 2);
  }
  const functions = ['value', 'read_fields', 'protected_paths', 'release_path', 'pointer', 'set_pointer', 'check_runtime_file',
    'same_runtime', 'has_documents', 'check_document_settings', 'check_document_pair', 'check_document_image',
    'stop_document_worker', 'compose_probe', 'finish_probe', 'running_service', 'require_checks', 'check_web_report',
    'has_customer_settings', 'same_document_target', 'check_registration_restore',
    'has_runtime', 'has_worker', 'has_case_reference_settings', 'check_mail_pair', 'check_staff_pair', 'staff_profile', 'release_staff_profile',
    'release_mail_transport', 'check_saved_runtime', 'has_zeptomail_feedback_settings', 'runtime_check', 'staff_worker_config', 'check_staff_transition', 'start_release',
    'stop_interrupted_web', 'finish_staff_rollback', 'recover_pending', 'check_document_sessions']
    .map(helperFunction).join('\n').replace('root=/run/jambo-finance-aws', 'root="$state/sessions"');

  const shared = 'PUBLIC_APP_ORIGIN=https://jambofinance.com\nMAIL_DELIVERY_KEY=' + Buffer.alloc(32, 7).toString('base64') + '\n';
  const legacy = 'AWS_REGION=us-east-2\nSES_FROM_ADDRESS=accounts@jambofinance.com\nSES_CONFIGURATION_SET=fixture\n';
  const legacyWorker = legacy + 'AWS_ACCESS_KEY_ID=fixture\nAWS_SECRET_ACCESS_KEY=fixture\n';
  const zeptomail = 'ZEPTOMAIL_API_URL=https://cpaas.zoho.com/v1.1/email\nZEPTOMAIL_FROM_ADDRESS=accounts@jambofinance.com\n'
    + 'ZEPTOMAIL_SEND_TOKEN=DISPOSABLE_TOKEN_MARKER\nZEPTOMAIL_REPLY_TO_ADDRESS=reply@example.com\n';
  const pooler = 'ep-fixture-pooler.us-east-1.aws.neon.tech/neondb';
  const web = shared + 'BETTER_AUTH_SECRET=disposable-auth-secret\nMAIL_WAKE_RELAY_SECRET='
    + Buffer.alloc(32, 9).toString('base64') + '\nDATABASE_URL=postgresql://jambo_web:fixture@' + pooler + '?sslmode=verify-full\n';
  const worker = shared + 'DATABASE_URL=postgresql://jambo_mail_worker:' + 'a'.repeat(43) + '@' + pooler + '?sslmode=verify-full\n';
  const digest = (service, digit = 'a') => 'ghcr.io/jambo-finance/' + service + '@sha256:' + digit.repeat(64);
  const staffConsumer = 'STAFF_NOTICE_DELIVERY_ENABLED=true\n';
  const staffProducer = 'GENERAL_SUPPORT_STAFF_NOTICES_ENABLED=true\n' + staffConsumer;
  const caseAlert = 'CASE_SUPPORT_QUEUE_NOTICE_ENABLED=true\n';
  const sharedAlerts = 'GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED=true\n' + caseAlert;
  const larkKey = 'CASE_LARK_IMAP_PASSWORD_BASE64';
  const larkPassword = 'SYNTHETIC_LARK_PASSWORD_$"_with_literal_whitespace ';
  const larkEncoded = Buffer.from(larkPassword).toString('base64');
  const larkLine = value => larkKey + '=' + value + '\n';
  const referenceKeys = ['ZEPTOMAIL_REFERENCE_CLIENT_ID', 'ZEPTOMAIL_REFERENCE_CLIENT_SECRET',
    'ZEPTOMAIL_REFERENCE_REFRESH_TOKEN', 'ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY',
    'CASE_EMAIL_REFERENCE_CAPTURE_ENABLED', 'CASE_EMAIL_REFERENCE_DATABASE_URL', 'CASE_EMAIL_REFERENCE_CAPTURE_SINCE'];
  const referenceCredentials = 'ZEPTOMAIL_REFERENCE_CLIENT_ID=SYNTHETIC_REFERENCE_CLIENT_ID\n'
    + 'ZEPTOMAIL_REFERENCE_CLIENT_SECRET=SYNTHETIC_REFERENCE_CLIENT_SECRET\n'
    + 'ZEPTOMAIL_REFERENCE_REFRESH_TOKEN=SYNTHETIC_REFERENCE_REFRESH_TOKEN\n';
  const referenceEnabled = referenceCredentials + 'ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY=0123456789abcdef\n'
    + 'CASE_EMAIL_REFERENCE_CAPTURE_ENABLED=true\n'
    + 'CASE_EMAIL_REFERENCE_DATABASE_URL=postgresql://jambo_case_reference_capture:SYNTHETIC_REFERENCE_DATABASE_PASSWORD@'
    + pooler + '?sslmode=verify-full\nCASE_EMAIL_REFERENCE_CAPTURE_SINCE=2026-11-20T00:00:00.000Z\n';

  function snapshot(state, name, transport, {
    webMail = transport === 'ses' ? legacy : zeptomail,
    workerMail = transport === 'ses' ? legacyWorker : zeptomail,
    profile, workerImage = digest('worker'),
  } = {}) {
    const directory = join(state, 'releases', name);
    mkdirSync(directory, { mode: 0o700 });
    const metadata = ['WEB_IMAGE=' + digest('web'), 'PROXY_IMAGE=' + digest('nginx'), 'WORKER_IMAGE=' + workerImage];
    if (transport !== 'ses') metadata.push('MAIL_TRANSPORT=' + transport);
    if (profile) metadata.push('STAFF_NOTICE_PROFILE=' + profile);
    writeFileSync(join(directory, 'release.env'), metadata.join('\n') + '\n', { mode: 0o600 });
    writeFileSync(join(directory, 'web.env'), web + webMail, { mode: 0o600 });
    writeFileSync(join(directory, 'worker.env'), worker + workerMail, { mode: 0o600 });
    return directory;
  }

  function fixture(t) {
    const state = mkdtempSync(join(realpathSync(tmpdir()), 'jambo-deploy-mail-'));
    t.after(() => rmSync(state, { recursive: true, force: true }));
    mkdirSync(join(state, 'releases'), { mode: 0o700 });
    return state;
  }

  function run(state, operation, ...arguments_) {
    const program = functions + String.raw`
state=$1
shift
export LC_ALL=C
STAFF_READY=true
CASE_ALERT_CAPABILITY=false
STAFF_CONFIG_CAPABILITY=true
CASE_MAILBOX_CAPABILITY=false
CASE_REFERENCE_CAPABILITY=false
CASE_REFERENCE_READY=false
CASE_REFERENCE_SUPPORTED_IMAGE=''
REFERENCE_IMAGE_MUST_BE_ENSURED=false
REFERENCE_EXPECTED_TOKEN=''
CASE_MAILBOX_SUPPORTED_IMAGE=''
MAILBOX_EXPECTED_ENCODED=''
MAILBOX_IMAGE_MUST_BE_ENSURED=false
ENSURED_WORKER_IMAGE=''
WEB_CASE_SCHEMA_CHECK=false
GUIDED_SCHEMA_CHECK=false
GUIDED_PRIVILEGES_CHECK=false
WEB_FEEDBACK_CONFIG_CHECK=false
WEB_CUSTOMER_TARGET_CHECK=false
WEB_REGISTRATION_REPORT=Held
WEB_DOCUMENT_REPORT=''
WEB_REVIEWED_RETURN_CHECK=false
WEB_CASE_NOTICE_CHECK=false
WEB_REVIEW_READY_CONFIG_CHECK=false
WEB_REVIEW_READY_SCHEMA_CHECK=false
WEB_REVIEW_READY_PRIVILEGES_CHECK=false
CASE_NOTICE_READER_CAPABILITY=false
WEB_FEEDBACK_SCHEMA_CHECK=false
WEB_FEEDBACK_WRITER_CHECK=false
# These disposable fixtures exercise provider decisions without host root access.
mv() { [ "$1" = '-Tf' ] || return 1; node --input-type=module -e 'import { renameSync } from "node:fs"; renameSync(process.argv[1], process.argv[2]);' "$2" "$3"; }
stat() {
  if [[ $1 == -c && $2 == '%u %g %a' && $4 == "$state/sessions/"* ]]; then
    printf '0 1000 750\n0 1000 440\n'; return
  fi
  [[ $1 == -c && $2 == '%u %a' && $3 == -- ]] || return 1
  shift 3
  local path
  for path; do
    if [[ $path == *.env ]]; then printf '0 600\n'; else printf '0 700\n'; fi
  done
}
ensure_image() {
  if [[ $1 == ghcr.io/jambo-finance/worker@sha256:* ]]; then ENSURED_WORKER_IMAGE=$1; fi
}
compose() {
  if [[ $3 == config && $4 == --hash ]]; then printf 'web %064d\n' 0; return; fi
  printf 'compose %s %s %s\n' "$(basename "$1")" "$2" "$3";
}
service_container() { printf '%s\n' "fixture-$1"; }
timeout() {
  local mode argument prior='' has_stdin_file=false override customer_target_check=''
  for argument in "$@"; do
    if [[ $prior == --file && $argument == - ]]; then has_stdin_file=true; fi
    prior=$argument
    mode=$argument
  done
  case $mode in
    *-config)
      [[ $has_stdin_file == true ]] || return 2
      override=$(cat)
      [[ $override == *'network_mode: none'* || $override == *'"network_mode":"none"'* ]] || return 2 ;;
    *) [[ $has_stdin_file == false ]] || return 2 ;;
  esac
  printf '%s:%s\n' "$(basename "$directory")" "$mode" >> "$state/preflight-trace"
  case "$mode" in
    intake-document-pair) fixture_document_pair "$@" ;;
    document-queue-empty)
      [[ "$*" == *" --env-file $directory/release.env "* && "$*" == *' --profile documents run --rm --no-deps --pull never '* &&
         "$*" == *' -T document-worker node /app/check-mail-worker.mjs document-queue-empty' ]] || return 2
      case "$queue_state" in empty) return 0 ;; busy) return 1 ;; *) return 127 ;; esac ;;
    readiness)
      if [[ $WEB_CUSTOMER_TARGET_CHECK == true ]]; then
        customer_target_check=',"customerReleaseTarget":true'
        if [[ -n $WEB_REGISTRATION_REPORT ]]; then
          customer_target_check+=',"customerRegistration'"$WEB_REGISTRATION_REPORT"'":true'
        fi
      fi
      customer_target_check+="$WEB_DOCUMENT_REPORT"
      printf '{"ok":true,"checks":{"staffClaimGate":true,"caseAlertSchema":%s,"guidedIntakeSchema":%s,"guidedIntakePrivileges":%s,"zeptomailFeedbackConfig":%s,"zeptomailFeedbackSchema":%s,"zeptomailFeedbackWriter":%s,"reviewedReturnDeployment":%s,"caseNoticeReaderConfig":%s,"reviewReadyMailConfig":%s,"reviewReadyMailSchema":%s,"reviewReadyMailPrivileges":%s%s}}\n' \
        "$WEB_CASE_SCHEMA_CHECK" "$GUIDED_SCHEMA_CHECK" "$GUIDED_PRIVILEGES_CHECK" \
        "$WEB_FEEDBACK_CONFIG_CHECK" "$WEB_FEEDBACK_SCHEMA_CHECK" "$WEB_FEEDBACK_WRITER_CHECK" \
        "$WEB_REVIEWED_RETURN_CHECK" "$WEB_CASE_NOTICE_CHECK" "$WEB_REVIEW_READY_CONFIG_CHECK" \
        "$WEB_REVIEW_READY_SCHEMA_CHECK" "$WEB_REVIEW_READY_PRIVILEGES_CHECK" "$customer_target_check" ;;
    staff-config) [[ $STAFF_CONFIG_CAPABILITY == true ]] ;;
    case-notice-reader-config) [[ $CASE_NOTICE_READER_CAPABILITY == true ]] ;;
    case-alert-config) [[ $CASE_ALERT_CAPABILITY == true ]] ;;
    case-mailbox-config)
      if [[ $CASE_MAILBOX_CAPABILITY != true ||
        ( -n $CASE_MAILBOX_SUPPORTED_IMAGE && $(value "$directory" WORKER_IMAGE) != "$CASE_MAILBOX_SUPPORTED_IMAGE" ) ||
        ( $MAILBOX_IMAGE_MUST_BE_ENSURED == true && $ENSURED_WORKER_IMAGE != $(value "$directory" WORKER_IMAGE) ) ||
        ( -n $MAILBOX_EXPECTED_ENCODED && $(sed -n 's/^CASE_LARK_IMAP_PASSWORD_BASE64=//p' "$directory/worker.env") != "$MAILBOX_EXPECTED_ENCODED" ) ]]; then
        printf 'SYNTHETIC_PRIVATE_CHECKER_FAILURE %s\n' "$(sed -n 's/^CASE_LARK_IMAP_PASSWORD_BASE64=//p' "$directory/worker.env")" >&2
        return 2
      fi ;;
    case-reference-config|case-reference-readiness)
      if [[ $CASE_REFERENCE_CAPABILITY != true ||
        ( $mode == case-reference-readiness && $CASE_REFERENCE_READY != true ) ||
        ( -n $CASE_REFERENCE_SUPPORTED_IMAGE && $(value "$directory" WORKER_IMAGE) != "$CASE_REFERENCE_SUPPORTED_IMAGE" ) ||
        ( $REFERENCE_IMAGE_MUST_BE_ENSURED == true && $ENSURED_WORKER_IMAGE != $(value "$directory" WORKER_IMAGE) ) ||
        ( -n $REFERENCE_EXPECTED_TOKEN && $(sed -n 's/^ZEPTOMAIL_REFERENCE_REFRESH_TOKEN=//p' "$directory/worker.env") != "$REFERENCE_EXPECTED_TOKEN" ) ]]; then
        printf 'SYNTHETIC_PRIVATE_CHECKER_FAILURE %s\n' "$(sed -n 's/^ZEPTOMAIL_REFERENCE_REFRESH_TOKEN=//p' "$directory/worker.env")" >&2
        return 2
      fi ;;
    *) return 2 ;;
  esac
}
docker() {
  case "$1" in
    inspect)
      [[ $2 != jambo-finance-worker-check-* && $2 != jambo-finance-runtime-check-* ]] || return 1
      if [[ $3 == *config-hash* ]]; then
        if [[ $SAME_SAFE_CONFIG == true ]]; then printf '%064d\n' 0; else printf '%064d\n' 1; fi
      else printf 'true|ghcr.io/jambo-finance/web@sha256:%064d\n' 0 | tr '0' 'a'; fi ;;
    stop) printf 'stopped %s\n' "$2" >&2 ;;
    exec) printf 'probe %s %s\n' "$2" "$5"; [[ $STAFF_READY != false ]] ;;
    *) return 1 ;;
  esac
}
check_release() { printf 'accept %s pause=%s\n' "$(basename "$1")" "$2"; }
` + operation;
    return spawnSync('bash', ['-euc', program, 'fixture', state, ...arguments_], {
      encoding: 'utf8', env: { ...process.env, PATH: dirname(process.execPath) + ':' + process.env.PATH, SAME_SAFE_CONFIG: 'false' },
    });
  }

  function quietLarkResult(result) {
    assert.doesNotMatch(result.stdout + result.stderr, /SYNTHETIC_(?:LARK_PASSWORD|REFERENCE_|PRIVATE_CHECKER_FAILURE)/);
    assert.equal((result.stdout + result.stderr).includes(larkEncoded), false);
  }
  function preflightTrace(state) {
    try { return readFileSync(join(state, 'preflight-trace'), 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
  }

  const unsupportedKey = 'Runtime settings contain an unsupported key.';
  const duplicateKey = 'Runtime settings contain a duplicate key.';
  // An invalid key stops check_saved_runtime in check_runtime_file. Exercise
  // that parser directly, once per file, without rebuilding unrelated releases.
  function checkRejectedSettings(state, scope, transport, cases) {
    const files = cases.map(([text], index) => {
      const file = join(state, `${scope}-${transport}-${index}.env`);
      writeFileSync(file, text, { mode: 0o600 });
      return file;
    });
    const result = run(state, `
      scope=$1; transport=$2; shift 2
      for file do
        if check_runtime_file "$file" "$scope" "$transport"; then exit 1; else [[ $? == 1 ]]; fi
      done
    `, scope, transport, ...files);
    quietLarkResult(result);
    assert.equal(result.status, 0, scope + ' ' + transport);
    assert.equal(result.stdout, '');
    assert.deepEqual(result.stderr.trimEnd().split('\n'), cases.map(([, reason]) => reason));
  }

  function checkStaffTransitions(state, transitions) {
    // Validate each immutable input once. A refusal must come from the
    // transition itself, never from a broken source or destination snapshot.
    const pairs = transitions.flatMap(([from, to]) => [from, to]);
    const inputs = run(state, 'for directory do check_saved_runtime "$directory"; done', ...new Set(pairs));
    assert.equal(inputs.status, 0, inputs.stderr);
    const result = run(state, `
      while (( $# )); do
        status=0
        check_staff_transition "$1" "$2" || status=$?
        printf '%s\\n' "$status"
        shift 2
      done
    `, ...pairs);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trimEnd().split('\n'), transitions.map(([, , accepted]) => accepted ? '0' : '1'));
  }

  test('Leaseweb skips release work only for verified Web changes', t => {
    const state = fixture(t);
    const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const scope = workflow.slice(workflow.indexOf('          options=()'), workflow.indexOf('          node --test "${options[@]}"'));
    assert.match(workflow, /needs\.validate\.outputs\.web_tests_only != 'true'/);
    assert.doesNotMatch(scope, /\b(?:curl|ssh|gh|docker|node)\b/);
    const dependabot = readFileSync(new URL('../../.github/dependabot.yml', import.meta.url), 'utf8');
    assert.match(dependabot, /package-ecosystem: "npm"\s+directory: "\/"/);
    assert.match(dependabot, /open-pull-requests-limit: 0\s+groups:\s+workspace-security:\s+applies-to: "security-updates"\s+patterns:\s+- "\*"/);
    const publish = workflow.indexOf('\n  publish:\n');
    const validation = workflow.slice(workflow.indexOf('\n  validate:\n'), publish);
    const release = workflow.slice(publish);
    assert.doesNotMatch(validation, /\bdocker (?:buildx?|run|push|pull|login)\b|\bsecrets\./);
    assert.match(validation, /PR_AUTHOR: \$\{\{ github\.event\.pull_request\.user\.login \}\}/);
    assert.match(validation, /pnpm install --frozen-lockfile --no-runtime/);
    assert.match(validation, /github\.event_name == 'pull_request' && github\.event\.pull_request\.user\.login == 'dependabot\[bot\]'\s+continue-on-error: true\s+run: pnpm audit/);
    assert.deepEqual([...validation.matchAll(/if: steps\.runtime\.outputs\.dependabot_lock_only != 'true'\s+run: pnpm --filter @jambo-finance\/web (\w+)/g)].map(m => m[1]), ['lint', 'typecheck']);
    assert.match(validation, /pnpm --filter @jambo-finance\/mail test\s+pnpm --filter @jambo-finance\/worker test/);
    assert.match(validation, /docker compose .* config --quiet/);
    assert.match(release, /github\.ref == 'refs\/heads\/main' && needs\.validate\.outputs\.web_tests_only != 'true'/);
    assert.equal(release.match(/docker buildx build --load /g)?.length, 4);
    assert.match(release, /smoke-containers\.sh/);
    assert.match(release, /smoke-mail-worker\.sh/);
    const env = { PATH: '/usr/bin:/bin', HOME: state, GIT_CONFIG_NOSYSTEM: '1', GITHUB_OUTPUT: join(state, 'output'),
      GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', PUSH_FORCED: 'false',
      GITHUB_SHA: 'a'.repeat(40), PUSH_BEFORE: 'b'.repeat(40), PR_BASE: 'b'.repeat(40), PR_HEAD: 'c'.repeat(40) };
    function simulate(program, values) {
      const result = spawnSync('bash', ['-eo', 'pipefail', '-c', program], {
        cwd: state, env: { ...env, ...values }, encoding: 'utf8', timeout: 4000,
      });
      assert.ifError(result.error);
      return result;
    }
    // Use real Git path filters on an empty local tree and a disposable index.
    // The event supplies fictional commit names. No commit or remote is needed.
    const setup = simulate('git init -q && git write-tree');
    assert.equal(setup.status, 0, setup.stderr);
    const empty = setup.stdout.trim();
    const view = 'apps/web/src/page.tsx', tests = 'apps/web/tests/view.mjs';
    const bot = { GITHUB_EVENT_NAME: 'pull_request', PR_AUTHOR: 'dependabot[bot]' };
    const lock = 'pnpm-lock.yaml';
    for (const [files, overrides, skip, noImages, lockOnly = false] of [
      [[lock], bot, false, false, true],
      [[lock], { ...bot, PR_AUTHOR: 'contributor' }, false, false],
      [[lock], { ...bot, PR_HEAD: '' }, false, false],
      [[lock], { ...bot, PR_BASE: '' }, false, false],
      [[lock], { PR_AUTHOR: bot.PR_AUTHOR }, false, false],
      [[lock, 'apps/web/package.json'], bot, false, false],
      [[lock, view], bot, false, false],
      [['pnpm-workspace.yaml'], bot, false, false],
      [['.github/dependabot.yml'], {}, false, false],
      [[view], {}, true, false], [[tests], {}, true, true],
      [[view, tests], { GITHUB_EVENT_NAME: 'pull_request' }, true, false],
      [[tests, 'infrastructure/deploy.sh'], {}, false, false],
      [[tests], { GITHUB_EVENT_NAME: 'workflow_dispatch' }, false, false],
      [[tests], { PUSH_FORCED: 'true' }, false, false],
      [[tests], { PUSH_BEFORE: 'd'.repeat(40) }, false, false],
      [[tests], { GITHUB_EVENT_NAME: 'pull_request', PR_HEAD: '' }, false, false],
      [[tests], { EXCEPTION: 'true' }, true, false],
    ]) {
      for (const file of files) {
        mkdirSync(dirname(join(state, file)), { recursive: true });
        writeFileSync(join(state, file), 'fixture');
      }
      writeFileSync(env.GITHUB_OUTPUT, '');
      writeFileSync(join(state, '.dockerignore'), '**/tests\n' + (overrides.EXCEPTION ? '!apps/web/tests/view.mjs\n' : ''));
      const result = simulate(`
        git read-tree "$EMPTY"
        git add -- ${files.join(' ')}
        git() {
          case "$1" in
            rev-list) echo "$GITHUB_SHA $PR_BASE $PR_HEAD" ;;
            rev-parse) if [[ $2 == HEAD ]]; then echo "$GITHUB_SHA"; else echo "$PR_BASE"; fi ;;
            diff) command git diff --cached "$EMPTY" "\${@:2:4}" "\${@:8}" ;;
            *) return 2 ;;
          esac
        }
      ` + scope, { ...overrides, EMPTY: empty });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.includes('Skipping saved release'), skip, files.join());
      const outputs = readFileSync(env.GITHUB_OUTPUT, 'utf8');
      assert.equal(outputs.includes('web_tests_only=true'), noImages, files.join());
      assert.equal(outputs.includes('dependabot_lock_only=true'), lockOnly, files.join());
    }
  });

  test('Leaseweb first release automatically sends only the tested images and confirms the result', t => {
    const state = fixture(t);
    const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const start = workflow.indexOf('          baseline=$(ssh ');
    assert.ok(start > workflow.indexOf('      - &restricted_connection') && start < workflow.indexOf('  vps:'));
    assert.doesNotMatch(workflow, /reviewed_release|LEASEWEB_RELEASE_OWNER|actions\/(?:down|up)load-artifact|repository\.private/);
    assert.match(workflow, /github\.repository == 'Jambo-Finance\/jambo-finance' &&\s+github\.ref == 'refs\/heads\/main' && needs\.validate/);
    assert.match(workflow, /metadata\.visibility !== 'private'/);
    assert.match(workflow, /steps\.package\.outputs\.sha/);
    assert.match(workflow, /\$host_pin != [a-f0-9]{64}/);
    assert.doesNotMatch(workflow, /\b(?!127\.0\.0\.1\b)(?:\d{1,3}\.){3}\d{1,3}\b/);
    assert.match(workflow, /StrictHostKeyChecking=yes/);
    assert.match(workflow, /\$\(gh api "repos\/\$GITHUB_REPOSITORY\/git\/ref\/heads\/main" --jq .object.sha\) == "\$GITHUB_SHA"/);
    const release = workflow.slice(workflow.indexOf('\n  publish:'), workflow.indexOf('      - &restricted_connection'));
    assert.doesNotMatch(release, /secrets\.|VPS_SSH/);
    assert.match(release, /SCANNER_TAG=ghcr\.io\/jambo-finance\/worker:document-/);
    assert.match(release, /Dockerfile\.document-worker \.[\s\S]*--network none --read-only --cap-drop ALL[\s\S]*check-mail-worker\.mjs document-package[\s\S]*docker push --platform linux\/amd64 "\$SCANNER_TAG"/);
    assert.match(release, /if \[\[ \$ref == "\$SCANNER" \]\]; then dest=Jambo\/document-worker; fi/);
    assert.match(release, /docker logout ghcr\.io/);
    assert.match(release, /- name: Bundle the exact[^\n]*\n        if: github\.event_name == 'push' \|\| inputs\.deploy/);
    assert.match(workflow, /- name: Clean up private delivery files\s+if: always\(\)/);
    // Only the policy and receiver response handling. No keys, clients, server or Docker.
    // Leaseweb checks the private and public routes before accepting the release.
    const cleanup = workflow.indexOf('      - name: Clean up private delivery files', start);
    assert.ok(cleanup > start);
    const clear = workflow.indexOf('      - name: Clear the two public homepages in Cloudflare');
    const login = workflow.indexOf('\n  vps:');
    assert.ok(clear > cleanup && login > clear);
    const purge = workflow.slice(clear, login);
    const otherSteps = workflow.slice(0, clear) + workflow.slice(login);
    assert.doesNotMatch(otherSteps.slice(start), /\b(?:curl|wget|fetch)\b|jambofinance\.com|codexchristi\.(?:org|shop)|steps\.deploy\.outputs/);
    assert.doesNotMatch(otherSteps, /CLOUDFLARE_PURGE_TOKEN/);
    assert.match(purge, /if: success\(\) && \(github\.event_name == 'push' \|\| inputs\.deploy\)/);
    assert.match(purge, /secrets\.CLOUDFLARE_PURGE_TOKEN/);
    assert.match(purge, /vars\.CLOUDFLARE_ZONE_ID/);
    assert.doesNotMatch(purge, /purge_everything|VPS_|\b(?:ssh|curl|wget)\b/);
    const code = purge.split("<<'PURGE'\n")[1].split('\n          PURGE')[0];
    const simulated = `
      const fetch = async (url, options) => {
        console.log(JSON.stringify([url, options.method, options.redirect, JSON.parse(options.body),
          options.headers.Authorization === 'Bearer ' + process.env.CLOUDFLARE_PURGE_TOKEN]));
        const mode = process.env.REPLY;
        if (mode === 'offline') throw Error(process.env.CLOUDFLARE_PURGE_TOKEN);
        return { ok: mode !== 'denied', json: async () => ({ success: mode !== 'refused' }) };
      };
    `;
    const zone = 'a'.repeat(32);
    for (const reply of ['accepted', 'offline', 'denied', 'refused', 'bad-zone', 'missing-token', 'missing-zone', 'unconfigured']) {
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', simulated + code], {
        encoding: 'utf8', timeout: 3000, env: { REPLY: reply,
          CLOUDFLARE_ZONE_ID: ['missing-zone', 'unconfigured'].includes(reply) ? '' : reply === 'bad-zone' ? '../other' : zone,
          CLOUDFLARE_PURGE_TOKEN: ['missing-token', 'unconfigured'].includes(reply) ? '' : marker },
      });
      if (reply === 'unconfigured') {
        assert.equal(result.status, 0);
        assert.match(result.stdout, /^::notice::Skipping homepage purge\.[^\n]+\n$/);
        assert.equal(result.stderr, '');
        continue;
      }
      assert.equal(result.status, reply === 'accepted' ? 0 : 1, reply);
      assert.ok(!(result.stdout + result.stderr).includes(marker));
      if (reply !== 'accepted') assert.match(result.stderr, /Leaseweb accepted the release.*Custom Purge/);
      if (['bad-zone', 'missing-token', 'missing-zone'].includes(reply)) assert.equal(result.stdout, '');
      else assert.deepEqual(JSON.parse(result.stdout.split('\n')[0]), [
        'https://api.cloudflare.com/client/v4/zones/' + zone + '/purge_cache', 'POST', 'error',
        { files: ['https://jambofinance.com/en', 'https://jambofinance.com/sw'] }, true,
      ]);
    }
    const policy = workflow.slice(start, cleanup)
      .replace(/^          /gm, '').replaceAll('ssh "${ssh_options[@]}"', 'fake_receiver');
    assert.doesNotMatch(policy, /\bssh\b|ssh-keygen|\bgh\s|\bdocker\b/);
    const gate = workflow.slice(workflow.indexOf('          [[ $GITHUB_REPOSITORY =='),
      workflow.indexOf('          for name in VPS_HOST'));
    assert.match(gate, /DEPLOY_REQUESTED/);
    assert.doesNotMatch(gate, /\bssh\s+-|\bdocker\b|\bgh\b/i);
    const first = '53c0ec3bc52b8f09ddbc56bd411f02ebcd87d148';
    const previous = '925fa695b183ba30fc53e6f2c81f7dd7c348c976';
    const sha = 'a'.repeat(40);
    const program = `
      fake_receiver() {
        if [[ $1 == install ]]; then
          [[ $(cat) == receiver && $FAIL != refused ]] || return 95
          touch "$RUNNER_TEMP/upgraded"
        elif [[ $1 == deliver\\ * ]]; then
          [[ $1 == "deliver \${WEB_IMAGE##*:} \${PROXY_IMAGE##*:} \${WORKER_IMAGE##*:} \${SCANNER_IMAGE##*:} $SOURCE_REVISION $LIVE 7 $DELIVERY_SHA" ]] || return 92
          [[ $(cat) == fixture ]] || return 93
          touch "$RUNNER_TEMP/sent"
          [[ $FAIL != deploy ]] || return 1
          if [[ $FAIL != receipt ]]; then echo "JAMBO_DELIVERED=$SOURCE_REVISION:$DELIVERY_SHA"; fi
          if [[ $FAIL != scanner-receipt ]]; then echo "JAMBO_DOCUMENT_DELIVERED=$local_scanner"; fi
          if [[ $FAIL != scanner-test && $FAIL != staged-untested ]]; then echo "JAMBO_SCANNER_TESTED=$local_scanner"; fi
          case "$FAIL" in
            staged*|pending|lost-active|both|wrong-scanner)
              if [[ $FAIL != staged-missing ]]; then echo JAMBO_SCANNER_STAGED=1; fi
              if [[ $FAIL == staged-verified ]]; then printf 'JAMBO_SCANNER_VERIFIED=%064d\n' 0; fi
              if [[ $FAIL == staged-timer ]]; then echo JAMBO_SCANNER_SCHEDULED=1; fi ;;
            *)
              if [[ $FAIL == active-staged ]]; then echo JAMBO_SCANNER_STAGED=1; fi
              if [[ $FAIL != scanner-refresh ]]; then printf 'JAMBO_SCANNER_VERIFIED=%064d\n' 0; fi
              if [[ $FAIL != timer ]]; then echo JAMBO_SCANNER_SCHEDULED=1; fi ;;
          esac
          touch "$RUNNER_TEMP/accepted"
        elif [[ $1 == check ]]; then
          if [[ -f "$RUNNER_TEMP/accepted" ]]; then
            if [[ $FAIL != revision ]]; then echo "JAMBO_BASELINE_REVISION=$SOURCE_REVISION"; fi
            if [[ $FAIL != web ]]; then echo "JAMBO_BASELINE_WEB_IMAGE=$WEB_IMAGE"; fi
            if [[ $FAIL != proxy ]]; then echo "JAMBO_BASELINE_PROXY_IMAGE=$PROXY_IMAGE"; fi
            if [[ $FAIL != worker ]]; then echo "JAMBO_BASELINE_WORKER_IMAGE=$WORKER_IMAGE"; fi
            case "$FAIL" in
              missing-scanner) ;;
              wrong-scanner) echo "JAMBO_BASELINE_STAGED_DOCUMENT_WORKER_IMAGE=$SCANNER_IMAGE" ;;
              staged*|pending|lost-active) echo "JAMBO_BASELINE_STAGED_DOCUMENT_WORKER_IMAGE=$local_scanner" ;;
              both) echo "JAMBO_BASELINE_DOCUMENT_WORKER_IMAGE=$local_scanner"
                    echo "JAMBO_BASELINE_STAGED_DOCUMENT_WORKER_IMAGE=$local_scanner" ;;
              *) echo "JAMBO_BASELINE_DOCUMENT_WORKER_IMAGE=$local_scanner" ;;
            esac
          else
            echo "JAMBO_BASELINE_REVISION=$LIVE"
            if [[ $FAIL == lost-active || $FAIL == active ]]; then echo "JAMBO_BASELINE_DOCUMENT_WORKER_IMAGE=$local_scanner"; fi
            if [[ $FAIL != old ]]; then echo JAMBO_TRANSFER=1; fi
            if [[ $FAIL == pending || $FAIL == refused ]]; then
              if [[ -f "$RUNNER_TEMP/upgraded" ]]; then echo JAMBO_DOCUMENT_TRANSFER=1; else echo JAMBO_DOCUMENT_TRANSFER=pending; fi
            elif [[ $FAIL != no-scanner-support ]]; then echo JAMBO_DOCUMENT_TRANSFER=1; fi
            if [[ $FAIL != old-scanner ]]; then echo JAMBO_SCANNER_REFRESH=1; fi
          fi
        else return 92; fi
      }
      ssh_directory=$RUNNER_TEMP
      local_scanner="ghcr.io/jambo-finance/document-worker@\${SCANNER_IMAGE#*@}"
      rm -f "$RUNNER_TEMP/accepted" "$RUNNER_TEMP/upgraded" "$RUNNER_TEMP/sent"
      : > "$GITHUB_STEP_SUMMARY"
    ` + gate + '\n' + policy;
    mkdirSync(join(state, 'delivery'));
    writeFileSync(join(state, 'delivery', 'release.bin'), 'fixture');
    writeFileSync(join(state, 'delivery', 'receiver.bin'), 'receiver');
    const defaults = {
      PATH: '/usr/bin:/bin:/sbin', HOME: state, GITHUB_STEP_SUMMARY: join(state, 'summary'), FAIL: '',
      RUNNER_TEMP: state, DELIVERY_SHA: createHash('sha256').update('fixture').digest('hex'),
      SOURCE_REVISION: sha, GITHUB_SHA: sha, GITHUB_RUN_ATTEMPT: '1',
      WEB_IMAGE: digest('web', 'b'), PROXY_IMAGE: digest('nginx', 'c'), WORKER_IMAGE: digest('worker', 'd'),
      SCANNER_IMAGE: digest('worker', 'e'),
      GITHUB_REPOSITORY: 'Jambo-Finance/jambo-finance', GITHUB_REF: 'refs/heads/main',
      GITHUB_EVENT_NAME: 'push', LIVE: first, DEPLOY_REQUESTED: 'true', SSH_MODE: 'deploy',
    };
    const manual = { GITHUB_EVENT_NAME: 'workflow_dispatch' };
    for (const [changes, success, sent] of [
      [{}, true, true], [{ LIVE: previous }, true, true], [{ LIVE: '7'.repeat(40) }, true, true],
      [{ ...manual, SSH_MODE: 'check', DEPLOY_REQUESTED: 'false' }, true, false],
      [manual, true, true], [{ ...manual, DEPLOY_REQUESTED: 'false' }, false, false],
      [{ GITHUB_REPOSITORY: 'outside/fork' }, false, false], [{ GITHUB_REF: 'refs/heads/topic' }, false, false],
      [{ GITHUB_EVENT_NAME: 'pull_request' }, false, false], [{ GITHUB_RUN_ATTEMPT: '2' }, false, false],
      [{ GITHUB_SHA: '8'.repeat(40) }, false, false], [{ LIVE: '' }, false, false],
      [{ WORKER_IMAGE: digest('web', 'f') }, false, false], [{ FAIL: 'old' }, false, false],
      [{ SCANNER_IMAGE: digest('document-worker', 'e') }, false, false],
      [{ SCANNER_IMAGE: defaults.WORKER_IMAGE }, false, false], [{ FAIL: 'no-scanner-support' }, false, false],
      [{ FAIL: 'scanner-receipt' }, false, true], [{ FAIL: 'missing-scanner' }, false, true],
      [{ FAIL: 'scanner-test' }, false, true],
      [{ FAIL: 'scanner-refresh' }, false, true], [{ FAIL: 'old-scanner' }, false, false],
      [{ FAIL: 'timer' }, false, true], [{ FAIL: 'staged' }, true, true],
      [{ FAIL: 'staged-untested' }, false, true], [{ FAIL: 'staged-missing' }, false, true],
      [{ FAIL: 'staged-verified' }, false, true], [{ FAIL: 'staged-timer' }, false, true],
      [{ FAIL: 'active-staged' }, false, true],
      [{ FAIL: 'wrong-scanner' }, false, true], [{ FAIL: 'both' }, false, true],
      [{ FAIL: 'active' }, true, true], [{ FAIL: 'lost-active' }, false, true],
      [{ FAIL: 'deploy' }, false, true], [{ FAIL: 'receipt' }, false, true],
      [{ FAIL: 'revision' }, false, true], [{ FAIL: 'web' }, false, true],
      [{ FAIL: 'proxy' }, false, true], [{ FAIL: 'worker' }, false, true],
      [{ FAIL: 'pending' }, true, true], [{ FAIL: 'refused' }, false, false],
      [{ FAIL: 'pending', LIVE: '7'.repeat(40) }, false, false],
      [{ DELIVERY_SHA: 'd'.repeat(64) }, false, false],
    ]) {
      const result = spawnSync('bash', ['-eu', '-o', 'pipefail', '-c', program], {
        encoding: 'utf8', env: { ...defaults, ...changes }, timeout: 4000,
      });
      assert.equal(result.status === 0, success, JSON.stringify(changes) + result.stderr);
      assert.equal(existsSync(join(state, 'sent')), sent, JSON.stringify(changes));
      const summary = readFileSync(defaults.GITHUB_STEP_SUMMARY, 'utf8');
      assert.equal(summary.includes('Leaseweb confirmed release `' + sha + '`'), success && sent, JSON.stringify(changes));
      assert.equal(existsSync(join(state, 'upgraded')), changes.FAIL === 'pending' && sent);
      const staged = changes.FAIL === 'staged' || changes.FAIL === 'pending';
      assert.equal(summary.includes('Scanner installed and tested.'), success && sent && staged);
      assert.equal(summary.includes('Document worker healthy and connected to Web. Hourly updates scheduled.'), success && sent && !staged);
    }
  });

  test('Leaseweb restricted login passes binary input intact only for a complete delivery header', t => {
    const state = fixture(t);
    const load = name => readFileSync(new URL('../../infrastructure/ssh/' + name, import.meta.url), 'utf8');
    const receive = load('receive.sh');
    const parse = receive.slice(receive.indexOf('# Check ends at EOF'), receive.indexOf('installation=/'));
    const arguments_ = receive.slice(receive.indexOf('images=('), receive.indexOf('/usr/bin/env -i'));
    const wrapper = load('command.sh').replaceAll('/usr/bin/sudo -n -H "$receiver"', 'parse_header');
    assert.doesNotMatch(wrapper + parse + arguments_, /\bsudo\b|\bdocker\b|\bssh\s/);
    const program = `
      parse_header() {
        ${parse}
        if [[ $mode == check ]]; then echo checked; else
          ${arguments_}
          printf '%s\\n' "\${images[@]}" -- "\${args[@]}" -- "$revision" "$baseline" "$bytes" "$checksum"
          cat
        fi
      }
    ` + wrapper;
    const hashes = ['a','b','c','f'].map(x => x.repeat(64));
    const revision = 'd'.repeat(40), baseline = 'e'.repeat(40);
    const input = Buffer.from([0, 255, 10, 1, 0, 31]);
    const hash = createHash('sha256').update(input).digest('hex');
    const headerFor = count => ['deliver', ...hashes.slice(0, count), revision, baseline, input.length, hash].join(' ');
    const run = command => spawnSync('bash', ['-c', program], {
      env: { HOME: state, SSH_ORIGINAL_COMMAND: command }, input, timeout: 3000,
    });
    for (const count of [3, 4]) {
      const result = run(headerFor(count));
      assert.equal(result.status, 0, result.stderr.toString());
      const images = [digest('web'), digest('nginx', 'b'), digest('worker', 'c'), digest('document-worker', 'f')].slice(0, count);
      const expected = [...images, '--', ...images.slice(0, 3), revision, ...images.slice(3), '--', revision, baseline, input.length, hash, ''];
      assert.deepEqual(result.stdout, Buffer.concat([Buffer.from(expected.join('\n')), input]));
    }
    const header = headerFor(4);
    assert.equal(run('check').stdout.toString(), 'checked\n');
    for (const invalid of ['install', 'deploy', 'other', 'check ', header + '\n', header + ' extra',
      headerFor(2), header.replace(hashes[3], 'outside'), header.replace(hashes[3], hashes[3] + ' ' + hashes[3]),
      header.replace(hashes[2], 'outside'), header.replace(' 6 ', ' 0 '), header.slice(0, -1)]) {
      assert.equal(run(invalid).status, 64);
    }
  });

  test('Leaseweb direct delivery preserves exact image references and refuses substitute content', t => {
    const dir = fixture(t);
    const file = name => fileURLToPath(new URL('../../' + name, import.meta.url));
    const workflow = readFileSync(file('.github/workflows/ci.yml'), 'utf8');
    const section = workflow.slice(workflow.indexOf('      - name: Bundle the exact'), workflow.indexOf('      - name: Reject a superseded main revision'));
    const pack = section.match(/python3 -I -B - <<'PY'\n([\s\S]+?)\n          PY/)[1].replace(/^          /gm, '');
    writeFileSync(join(dir, 'pack'), pack);
    const docker = process.env.JAMBO_TRANSFER_LOCAL_DOCKER === '1';
    const local = join(homedir(), '.docker/run/docker.sock');
    if (docker) assert.ok(process.platform === 'darwin' && lstatSync(local).isSocket());
    const result = spawnSync('python3', ['-IB', '-', file('infrastructure/ssh/transfer.py'), docker ? local : ''], {
      cwd: dir, env: { HOME: dir, DOCKER_CONFIG: dir, PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin' },
      encoding: 'utf8', timeout: 90000, input: String.raw`
import contextlib, gzip, hashlib, io, json, os, runpy, secrets, subprocess, sys, tarfile, types
from pathlib import Path
module = runpy.run_path(sys.argv[1])
receive = module['receive']
sha = lambda b: hashlib.sha256(b).hexdigest()
encode = lambda obj: json.dumps(obj).encode()
revision = secrets.token_hex(20)
roles = ('web','nginx','worker','document-worker')
commands = {'web':'apps/web/server.js', 'worker':'dist/main.js', 'document-worker':'dist/document-worker/scripts/document-worker.mjs'}
refs, tags, parts = [], [], []
# Real tar layer, fictional contents. One shared layer must transfer just once.
layer = io.BytesIO()
with tarfile.open(fileobj=layer, mode='w') as t:
    item = tarfile.TarInfo('jambo-fixture-' + revision)
    item.size = len(revision)
    t.addfile(item, io.BytesIO(revision.encode()))
data = layer.getvalue()
compressed = gzip.compress(data)
def desc(b,mt):
    (folder/sha(b)).write_bytes(b)
    return dict(digest='sha256:'+sha(b),size=len(b),mediaType=mt)
for role in roles:
    folder = Path('Jambo',role)
    folder.mkdir(parents=True)
    labels = {'org.opencontainers.image.revision':revision,
              'org.opencontainers.image.source':'https://github.com/Jambo-Finance/jambo-finance','fixture':role}
    cfg = encode(dict(os='linux',architecture='amd64',rootfs=dict(type='layers',diff_ids=['sha256:'+sha(data)]),
                      config=dict(User='nginx' if role=='nginx' else 'node',Labels=labels,
                                  Cmd=['node',commands[role]] if role in commands else ['nginx'])))
    raw = encode(dict(schemaVersion=2,mediaType='application/vnd.oci.image.manifest.v1+json',
      config=desc(cfg,'application/vnd.oci.image.config.v1+json'),
      layers=[desc(compressed,'application/vnd.oci.image.layer.v1.tar+gzip')]))
    (folder/'manifest.json').write_bytes(raw)
    refs.append('ghcr.io/jambo-finance/'+role+'@sha256:'+sha(raw))
    tags.append('ghcr.io/jambo-finance/'+role+':delivery-'+sha(raw))
    parts.append(len(raw).to_bytes(4,'big') + raw + cfg)
    assert sha(cfg)!=sha(raw)
inventory = encode(dict(registryDigest=refs[3].split('@')[1],imageId='sha256:'+sha(cfg)))
samples = encode(dict(cleanFictionalPdf='JVBERi0x',blockedFictionalPdf='JVBERi0y'))
Path('inventory.json').write_bytes(inventory)
Path('samples.json').write_bytes(samples)
exec(Path('pack').read_text(),{})
payload = Path('release.bin').read_bytes()
assert payload.count(compressed)==1
out = io.BytesIO()
receive(io.BytesIO(payload),out,revision,len(payload),sha(payload),refs)
with tarfile.open(fileobj=out) as t:
    index = json.load(t.extractfile('index.json'))
    assert [x['annotations']['io.containerd.image.name'] for x in index['manifests']]==tags
    assert len(t.getnames())==11
# The first delivery from the previous workflow still works with no scanner selected.
trailer = hashlib.sha256(inventory).digest()+len(inventory).to_bytes(4,'big')+inventory+len(samples).to_bytes(4,'big')+samples
assert payload.endswith(parts[2]+parts[3]+trailer)
legacy = payload[:-len(parts[3]+trailer)]
legacy_out = io.BytesIO()
receive(io.BytesIO(legacy),legacy_out,revision,len(legacy),sha(legacy),refs[:3])
# A shared registry repository must not allow the two workers to change roles,
# even with a valid checksum and the exact digest of the substituted program.
prefix = legacy[:-len(parts[2])]
wrong_cfg = cfg.replace(commands['document-worker'].encode(), commands['worker'].encode())
wrong_manifest = encode({**json.loads(raw), 'config':desc(wrong_cfg,'application/vnd.oci.image.config.v1+json')})
wrong_doc = len(wrong_manifest).to_bytes(4,'big')+wrong_manifest+wrong_cfg
for body, names, role in [
    (prefix+parts[3]+parts[2], [*refs[:2],refs[3].replace('/document-worker@','/worker@'),refs[2].replace('/worker@','/document-worker@')], 'worker'),
    (legacy+wrong_doc, [*refs[:3],'ghcr.io/jambo-finance/document-worker@sha256:'+sha(wrong_manifest)], 'document-worker')]:
    try: receive(io.BytesIO(body),io.BytesIO(),revision,len(body),sha(body),names)
    except SystemExit as error: assert 'wrong '+role+' command' in str(error)
    else: raise AssertionError('substituted command accepted')
for value, rev, names, signature in [
    (payload.replace(inventory,inventory.replace(sha(cfg).encode(),b'a'*64)),revision,refs,None),
    (payload.replace(samples,samples.replace(b'JVBERi0x',b'other123')),revision,refs,None),
    (payload[:-1],revision,refs,sha(payload)), (payload+b'x',revision,refs,sha(payload)),
    (payload,'0'*40,refs,sha(payload)), (payload,revision,refs[::-1],sha(payload)),
    (payload,revision,refs,'0'*64), (payload,revision,refs[:2],sha(payload)),
    (payload,revision,refs[:3],sha(payload)), (legacy,revision,refs,sha(legacy)),
    (payload,revision,[*refs[:3],refs[3].replace('/document-worker@','/worker@')],sha(payload)),
    (payload,revision,[refs[0].replace('web','outside'),*refs[1:]],sha(payload)),
    (payload.replace(compressed,b'X'*len(compressed)),revision,refs,None)]:
    try: receive(io.BytesIO(value),io.BytesIO(),rev,len(value),signature or sha(value),names)
    except SystemExit: pass
    else: raise AssertionError('unsafe transfer accepted')
# Simulate the root receiver with a disposable lock and a closed Docker interface.
state = Path.cwd()/'deploy'
saved = 'REVISION='+revision+'\n'+'\n'.join(k+'='+v for k,v in zip(('WEB_IMAGE','PROXY_IMAGE','WORKER_IMAGE'),refs))+'\n'
active = 'DOCUMENT_WORKER_IMAGE='+refs[3]+'\n'
staged = 'STAGED_'+active
for slot in ('current','previous'):
    path = state/'releases'/slot
    path.mkdir(parents=True)
    (state/slot).symlink_to('releases/'+slot)
def fake_run(args,**kw):
    if args[-2:]==['load','--quiet']:
        assert kw['stdin'].read()==archive.getvalue()
        calls.append('load')
    else:
        assert args[-3:-1]==['image','inspect'] and args[-1] in refs
        calls.append(args[-1])
        if len(calls)==missing: raise RuntimeError('missing image')
main = module['main']
main.__globals__.update(STATE=str(state),LOCK=str(state/'lock'),subprocess=types.SimpleNamespace(run=fake_run,DEVNULL=subprocess.DEVNULL),
  shutil=types.SimpleNamespace(disk_usage=lambda _: types.SimpleNamespace(free=2**35)),
  stat=types.SimpleNamespace(S_ISREG=lambda m:True),
  os=types.SimpleNamespace(**{**vars(os),'fstat':lambda fd:types.SimpleNamespace(st_mode=0o600,st_uid=0,st_nlink=1)}))
for condition in ('ok','legacy','stale','pending','missing-backup','missing-loaded-image','missing-loaded-scanner',
                  'staged','active','missing-staged-current','missing-staged-previous','mixed','legacy-active','legacy-configured'):
    was_legacy = condition.startswith('legacy')
    data, names, archive = (legacy,refs[:3],legacy_out) if was_legacy else (payload,refs,out)
    current = active if condition in ('active','legacy-active') else staged if 'staged' in condition else ''
    previous = staged if current else ''
    if condition=='mixed': current = staged+active
    (state/'current/release.env').write_text(saved+current)
    (state/'previous/release.env').write_text(saved+previous)
    if condition=='pending': (state/'pending').touch()
    if condition=='legacy-configured':
        Path('runtime').mkdir()
        Path('runtime/document-worker-image.env').touch()
    calls=[]
    missing={'missing-backup':6,'missing-loaded-image':10,'missing-loaded-scanner':11,
             'missing-staged-current':4,'missing-staged-previous':8}.get(condition)
    main.__globals__['sys']=types.SimpleNamespace(stdin=types.SimpleNamespace(buffer=io.BytesIO(data)))
    success = condition in ('ok','legacy','staged','active')
    receipt = io.StringIO()
    try:
        with contextlib.redirect_stdout(receipt):
            main(revision,'0'*40 if condition=='stale' else revision,len(data),sha(data),*names)
    except (SystemExit,RuntimeError):
        assert not success and not receipt.getvalue(), condition
        if missing: assert len(calls)==missing, condition
    else:
        retained = refs if current else refs[:3]
        assert success and calls==retained+retained+['load']+names, condition
        assert receipt.getvalue().splitlines()==['JAMBO_DELIVERED='+revision+':'+sha(data)] + (
            [] if was_legacy else ['JAMBO_DOCUMENT_DELIVERED='+refs[3]])
    assert ('load' in calls)==(success or condition.startswith('missing-loaded-')), condition
    if success and not was_legacy:
        stored = json.loads((state/('scanner-'+refs[3].split(':')[-1]+'.json')).read_bytes())
        assert stored == dict(inventory=inventory.decode(),inventorySha256=sha(inventory),samples=json.loads(samples))
    (state/'pending').unlink(missing_ok=True)
if sys.argv[2]:
    def docker(*args, data=None, check=True):
        return subprocess.run(['docker','--host','unix://'+sys.argv[2],'image',*args],
            input=data,capture_output=True,check=check,timeout=15)
    def absent():
        for name in refs + tags:
            result = docker('inspect',name,check=False)
            assert result.returncode and b'No such image' in result.stderr, result.stderr
    def exact():
        for ref in refs:
            image, = json.loads(docker('inspect',ref).stdout)
            assert ref in image['RepoDigests'] and image['Config']['Labels']['org.opencontainers.image.revision']==revision
    def cleanup():
        for name in tags:
            if docker('inspect',name,check=False).returncode==0: docker('rm','--no-prune',name)
    absent()
    try:
        docker('load','--quiet',data=out.getvalue())
        exact()
        saved = docker('save',*tags).stdout
        cleanup()
        absent()
        docker('load','--quiet',data=saved)
        exact()
    finally: cleanup()
    absent()
    print('Local Docker round trip and cleanup passed')
`,
    });
    assert.equal(result.status, 0, result.stderr);
    if (docker) assert.match(result.stdout, /round trip and cleanup passed/);
  });

  test('shared-edge acceptance requires both the authenticated private route and the public route', t => {
    const state = fixture(t);
    const url = 'https://jambofinance.com/healthz';
    const script = helperFunction('release_http_status') + `
      shared_edge=$1; edge_settings=$2; private_status=$3; public_status=$4
      curl() {
        printf '%s\\n' "$*" >&2
        if [[ " $* " == *' --cert '* ]]; then printf '%s' "$private_status"
        else printf '%s' "$public_status"; fi
      }
      release_http_status "$5"
    `;
    for (const [sharedEdge, privateStatus, publicStatus, expected, requests] of [
      ['true', '200', '200', '200', 2], ['true', '503', '200', '503', 1],
      ['true', '200', '502', '502', 2], ['false', '503', '200', '200', 1],
    ]) {
      const result = spawnSync('bash', ['-euc', script, 'fixture', sharedEdge, state, privateStatus, publicStatus, url], { encoding: 'utf8' });
      assert.equal(result.stdout, expected);
      assert.equal(result.status, sharedEdge === 'true' && privateStatus !== '200' ? 1 : 0);
      const calls = result.stderr.trim().split('\n');
      assert.equal(calls.length, requests);
      if (sharedEdge === 'true') {
        assert.ok(calls[0].includes('--connect-to jambofinance.com:443:127.0.0.1:18443'));
        for (const arg of ['--cacert ' + state + '/upstream-ca.pem', '--cert ' + state + '/probe.pem', '--key ' + state + '/probe.key']) {
          assert.ok(calls[0].includes(arg));
        }
      }
      if (sharedEdge === 'false' || requests === 2) assert.doesNotMatch(calls.at(-1), /--connect-to|--cert|--key|--insecure/);
    }
  });

  test('saved shared-edge releases use protected routing and the dedicated host TLS group', t => {
    const state = fixture(t);
    const script = ['compose', 'shared_edge_tls_gid'].map(helperFunction).join('\n') + `
      edge_compose=compose.nginx.leaseweb.yaml; shared_edge=$1; directory=$2; group_case=$3
      unset TLS_GID
      getent() {
        [[ $1 == group ]] || return 1
        case $2 in
          jambo-finance-tls)
            if [[ $group_case == missing ]]; then return 2; fi
            if [[ $group_case == collision ]]; then echo 'jambo-finance-tls:x:987:'; return; fi
            echo 'jambo-finance-tls:x:986:' ;;
          986) echo 'jambo-finance-tls:x:986:' ;;
          987) echo 'crontab:x:987:' ;;
          *) return 1 ;;
        esac
      }
      protected_edge_file() { test -f "$1" && test ! -L "$1"; }
      docker() {
        printf 'TLS_GID=%s\\n' "$(printenv TLS_GID || printf unset)"
        printf '%s\\n' "$@"
      }
      if [[ $shared_edge == true ]]; then edge_tls_gid=$(shared_edge_tls_gid); fi
      compose "$directory" nginx up
      printf 'After Compose TLS_GID=%s\\n' "$(printenv TLS_GID || printf unset)"
    `;
    // Compose receives a directory. Selecting current versus previous is
    // covered by the edge rollback and interruption checks below.
    const directory = snapshot(state, 'saved-copy', 'zeptomail');
    const metadata = join(directory, 'release.env');
    const saved = readFileSync(metadata, 'utf8') + 'TLS_GID=987\n';
    writeFileSync(metadata, saved);
    const runCompose = (sharedEdge, groupCase = 'ok') => spawnSync('bash', ['-euc', script, 'fixture', sharedEdge, directory, groupCase], { encoding: 'utf8' });
    assert.equal(runCompose('false').status, 0);
    const missing = runCompose('true');
    assert.notEqual(missing.status, 0);
    assert.equal(missing.stdout, '');
    const overlay = join(directory, 'compose.nginx.leaseweb.yaml');
    writeFileSync(overlay, '# synthetic fixture\n');
    const selected = runCompose('true');
    assert.equal(selected.status, 0, selected.stderr);
    assert.ok(selected.stdout.includes(['--file', join(directory, 'compose.nginx.yaml'), '--file', overlay, 'up'].join('\n')));
    assert.match(selected.stdout, /^TLS_GID=986\n/);
    assert.match(selected.stdout, /After Compose TLS_GID=unset/);
    assert.equal(readFileSync(metadata, 'utf8'), saved);
    const dedicated = runCompose('false', 'collision');
    assert.equal(dedicated.status, 0, dedicated.stderr);
    assert.match(dedicated.stdout, /^TLS_GID=unset\n/);
    assert.ok(!dedicated.stdout.includes(overlay));
    for (const groupCase of ['missing', 'collision']) {
      const unsafeGroup = runCompose('true', groupCase);
      assert.notEqual(unsafeGroup.status, 0);
      assert.equal(unsafeGroup.stdout, '');
    }

    // The real cleanup can remove files in this fixture only. Simulate Docker,
    // including one stopped container that may be needed for recovery.
    const profile = intakeDocumentProfile();
    const scanner = digest('document-worker', 'b'), staged = digest('document-worker', 'c');
    const stopped = digest('worker', 'd'), obsolete = digest('worker', 'e');
    const current = 'release-20261217t120000z-123', previous = 'release-20261216t120000z-122';
    const target = customerReleaseTarget({ databaseHost: pooler.split('/')[0], databaseName: 'neondb', databaseRole: 'jambo_web' });
    function savedRelease(name, settings = '', options) {
      const folder = snapshot(state, name, 'zeptomail', options);
      writeFileSync(join(folder, 'release.env'), 'REVISION=' + 'a'.repeat(40) + '\n' + settings, { flag: 'a' });
      for (const service of ['web', 'web-mail', 'worker', 'nginx', 'nginx.leaseweb']) {
        writeFileSync(join(folder, 'compose.' + service + '.yaml'), '# fixture\n', { mode: 0o600 });
      }
      return folder;
    }
    const active = savedRelease(current, `DOCUMENT_WORKER_IMAGE=${scanner}\nDOCUMENT_PROFILE_EXTERNAL=true\n` +
      `DOCUMENT_PROFILE_VOLUME=jambo-finance-scanner-${profile.processorProfileSha256}\n`, {
      webMail: zeptomail + `JAMBO_CUSTOMER_RELEASE_TARGET=${target}\n` +
        `JAMBO_INTAKE_DOCUMENT_DEPLOYMENT=${JSON.stringify(profile)}\nJAMBO_DOCUMENT_WAKE_SOCKET_PATH=${documentWakePath}\n`,
    });
    const login = role => `postgresql://jambo_document_${role}:fixture@${pooler}?sslmode=verify-full`;
    writeFileSync(join(active, 'document-worker.env'), `DATABASE_URL=${login('queue')}\n` +
      `DOCUMENT_PROCESSOR_DATABASE_URL=${login('processor')}\n` +
      `JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT=${JSON.stringify(scannerDeployment(profile))}\n`, { mode: 0o600 });
    const recovery = savedRelease(previous, `STAGED_DOCUMENT_WORKER_IMAGE=${staged}\n`);
    const old = savedRelease('release-20261215t12000000000001z-121', '', { workerImage: obsolete });
    const unknown = savedRelease('release-20261214t120000z-120');
    writeFileSync(join(unknown, '.owner-copy'), 'keep');
    const retained = [active, recovery, unknown, directory];
    const contents = retained.map(folder => readdirSync(folder).sort());
    const trace = join(state, 'docker-calls');
    const imageId = ref => ref.split('@')[1];
    const cleanup = ['cleanup_project_resources', 'cleanup_saved_release', 'cleanup_release_snapshots']
      .map(helperFunction).join('\n') + `
      shared_edge=true; edge_compose=compose.nginx.leaseweb.yaml
      fail=$1
      docker() {
        echo "$*" >> "$state/docker-calls"
        case "$*" in
          "image inspect --format {{.Id}} ghcr.io/jambo-finance/"*) echo "\${5#*@}" ;;
          "image ls --all --no-trunc --quiet")
            printf '%s\\n' ${[digest('web'), scanner, staged, stopped].map(imageId).join(' ')}
            [[ -f $state/removed ]] || echo '${imageId(obsolete)}' ;;
          "ps --all --quiet --filter ancestor=${imageId(stopped)}") echo stopped-container ;;
          "ps --all --quiet --filter ancestor=${imageId(obsolete)}") return 0 ;;
          "image inspect --format "*" ${imageId(obsolete)}") echo '${obsolete}' ;;
          "image rm --no-prune ${obsolete}") [[ $fail == no ]] || return 1; : > "$state/removed" ;;
          *) return 1 ;;
        esac
      }
      cleanup_release_snapshots
    `;
    const clean = (fail = 'no') => run(state, cleanup, fail);
    function refused() {
      const result = clean();
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Cleanup refused/);
      assert.equal(existsSync(trace), false);
      assert.ok(existsSync(old));
    }
    symlinkSync('releases/' + current, join(state, 'current'));
    refused();
    symlinkSync('releases/' + current, join(state, 'previous'));
    refused();
    rmSync(join(state, 'previous'));
    symlinkSync('releases/' + previous, join(state, 'previous'));
    writeFileSync(join(state, 'pending'), 'switch in progress');
    refused();
    rmSync(join(state, 'pending'));
    const route = join(recovery, 'compose.nginx.leaseweb.yaml');
    rmSync(route);
    refused();
    writeFileSync(route, '# fixture\n', { mode: 0o600 });
    const failure = clean('yes');
    assert.equal(failure.status, 1, failure.stderr);
    assert.match(failure.stderr, /retained unused image/);
    assert.ok(existsSync(join(old, 'release.env')));
    const success = clean();
    assert.equal(success.status, 0, success.stderr);
    assert.equal(existsSync(old), false, success.stderr);
    assert.deepEqual(retained.map(folder => readdirSync(folder).sort()), contents);
    const calls = readFileSync(trace, 'utf8').trim().split('\n');
    assert.ok(calls.includes('ps --all --quiet --filter ancestor=' + imageId(stopped)));
    for (const image of [scanner, staged]) assert.ok(calls.includes('image inspect --format {{.Id}} ' + image));
    assert.deepEqual(calls.filter(call => !/^(?:image (?:inspect|ls)|ps --all) /.test(call)),
      Array(2).fill('image rm --no-prune ' + obsolete));
  });

  test('reviewed Guided Intake guards survive the credential-helper integration', t => {
    const state = fixture(t);
    const good = snapshot(state, 'guided', 'zeptomail', {
      profile: 'gated', webMail: zeptomail + 'JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED=true\n',
    });
    assert.equal(run(state, 'check_saved_runtime "$1"', good).status, 0);
    for (const [schema, privileges] of [[false, false], [true, false], [false, true], [true, true]]) {
      const result = run(state, `GUIDED_SCHEMA_CHECK=${schema} GUIDED_PRIVILEGES_CHECK=${privileges} runtime_check "$1" readiness`, good);
      assert.equal(result.status, schema && privileges ? 0 : 1, result.stderr);
    }
    for (const [name, settings] of [
      ['worker', { workerMail: zeptomail + 'JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED=true\n' }],
      ['invalid', { webMail: zeptomail + 'JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED=yes\n' }],
    ]) {
      const bad = snapshot(state, name, 'zeptomail', settings);
      assert.equal(run(state, 'check_saved_runtime "$1"', bad).status, 1);
    }
  });

  const documentRelease = { skip: process.env.JAMBO_TEST_SECTION !== 'document-worker-release' };
  test('Document worker release stages verified hourly updates and keeps the previous pair on failure', documentRelease, t => {
    const state = fixture(t);
    const updater = fileURLToPath(new URL('../../infrastructure/refresh-scanner.py', import.meta.url));
    const result = spawnSync('python3', ['-IB', '-', updater], { cwd: state, encoding: 'utf8', timeout: 15000,
      input: String.raw`
import datetime, hashlib, json, os, runpy, sys, time, types
from pathlib import Path
from unittest.mock import patch
code = runpy.run_path(sys.argv[1])
refresh = code['refresh']
env = refresh.__globals__
root = Path.cwd()/'private'
root.mkdir(mode=0o700)
cache = root/'cache'
cache.mkdir(mode=0o700)
image, fingerprint = 'sha256:'+'a'*64, 'b'*64
ref = 'ghcr.io/jambo-finance/document-worker@sha256:'+fingerprint
identity = dict(registryDigest='sha256:'+fingerprint, imageId=image)
sha = code['digest']
inventory = json.dumps(identity).encode()
metadata = dict(inventory=inventory.decode(),inventorySha256=sha(inventory),samples={})
(root/('scanner-'+fingerprint+'.json')).write_text(json.dumps(metadata))
for name in ('daily','main','bytecode'):
    (cache/(name+'.cvd')).write_bytes(b'ClamAV-VDB:fixture:1:'.ljust(512))
    (cache/(name+'-1.cvd.sign')).write_bytes(b'marked')
(cache/'daily-2.cvd.sign').write_bytes(b'unrelated')
(cache/'freshclam.dat').write_bytes(b'cooldown')
events=[]
def docker(*args,**kw):
    if args[:2]==('image','inspect'): return displayed.encode()
    if args[:2]==('volume','create'):
        events.append('volume')
        return b''
    assert args[:2]==('volume','inspect')
    pin=args[-1][-64:]
    return json.dumps([dict(Driver='local',Labels={'jambo.finance.scanner':pin},
        Options={'device':str(root/pin),'type':'none','o':'bind,ro'})]).encode()
def container(i,mode,request=None,folder=None):
    assert i==ref
    events.append(mode)
    if mode=='freshclam': return
    if mode=='document-smoke':
        return dict(host='linux/x64',sandbox='ready',cleanPdf=True,cleanPng=True,antivirusTestBlocked=not reject)
    assert mode=='document-refresh' and len(list(folder.iterdir()))==6
    assert request['inventorySha256']==metadata['inventorySha256']
    if unchanged: return dict(status='unchanged')
    now=datetime.datetime.now(datetime.timezone.utc).isoformat()
    accepted=dict(inventorySha256=sha(inventory),manifestSha256='d'*64,publishedAt=now,verifiedAt=now,versions={})
    receipt=json.dumps(dict(identity,**accepted))
    files=[dict(name=p.name,sha256=sha(p.read_bytes())) for p in folder.iterdir()]
    profile=json.dumps(dict(signatures=dict(files=files, receiptSha256=sha(receipt.encode()))))
    return dict(status='candidate',profileSha256=sha(profile.encode()),profileJson=profile,receiptJson=receipt,accepted=accepted)
def refuse(action):
    try: action()
    except (OSError,ValueError): return
    raise AssertionError('accepted invalid update')
env.update(STATE=root,ROOT=root,docker=docker,container=container)
real=Path.stat
def ownership(self,*a,**kw):
    info=real(self,*a,**kw)
    if self not in (root,cache): return info
    return types.SimpleNamespace(st_uid=1000 if self==cache else 0,st_mode=info.st_mode)
with patch.object(Path,'stat',ownership):
    displayed='sha256:'+'c'*64
    refuse(lambda:refresh(ref))
    assert not events
    displayed=image
    unchanged=False
    reject=True
    refuse(lambda:refresh(ref))
    assert 'volume' not in events and not (root/'verified.json').exists()
    reject=False
    pin=refresh(ref)
    assert events[-3:]==['document-refresh','document-smoke','volume']
    saved=(root/'verified.json').read_bytes()
    unchanged=True
    displayed=identity['registryDigest']
    assert refresh(ref)==pin and events[-2:]==['document-refresh','volume']
    assert events.count('freshclam')==1 and (root/'verified.json').read_bytes()==saved
    (cache/'main-1.cvd.sign').unlink()
    (cache/'main-1.cvd.sign').symlink_to('daily-1.cvd.sign')
    refuse(lambda:refresh(ref))
    assert (root/'verified.json').read_bytes()==saved
    refuse(lambda: code['expiry'](json.loads(saved)['accepted'], time.time()+86400))
units = code['timer_units']('/installer')
assert b'OnUnitInactiveSec=1h' in units['jambo-finance-scanner-refresh.timer']
assert b'/installer/deploy.sh --refresh-scanner' in units['jambo-finance-scanner-refresh.service']
` });
    assert.equal(result.status, 0, result.stderr);
    const previous = 'a'.repeat(64), next = '2'.repeat(64);
    const release = snapshot(state, 'hourly', 'zeptomail');
    for (const [name, setting] of [['web', 'JAMBO_INTAKE_DOCUMENT_DEPLOYMENT'], ['document-worker', 'JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT']]) {
      writeFileSync(join(release, name + '.env'), setting + '={"processorProfileSha256":"' + previous + '"}\nOTHER=' + previous + '\n');
    }
    writeFileSync(join(release, 'release.env'), 'DOCUMENT_PROFILE_VOLUME=jambo-finance-scanner-' + previous + '\n', { flag: 'a' });
    const selected = run(state, helperFunction('select_scanner_profile') + '\nselect_scanner_profile "$1" "$2"', release, next);
    assert.equal(selected.status, 0, selected.stderr);
    for (const name of ['web', 'document-worker']) {
      const settings = readFileSync(join(release, name + '.env'), 'utf8');
      assert.ok(settings.includes('"processorProfileSha256":"' + next + '"') && settings.includes('OTHER=' + previous));
    }
    assert.ok(readFileSync(join(release, 'release.env'), 'utf8').includes('jambo-finance-scanner-' + next));
  });
  test('Document worker release refreshes only its mounted AWS session and checks the store identity', documentRelease, t => {
    const state = fixture(t), profile = intakeDocumentProfile();
    // Exercise signing in the installed AWS clients with in-memory responses.
    // Simulate the container's file ownership. No account or network is used.
    async function check(directory, web, worker) {
      const { default: assert } = await import('node:assert/strict');
      const { registerHooks } = await import('node:module');
      const { Readable } = await import('node:stream');
      const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
      const { S3Client, ListObjectVersionsCommand } = await import('@aws-sdk/client-s3');
      const { open, rename, symlink, unlink, writeFile } = await import('node:fs/promises');
      const file = directory + '/credentials.json';
      let refresh, role = web, owner = 0, calls = 0, stsCredentials;
      const requestHandler = {
        async handle(request) {
          assert.equal(request.hostname, 'sts.us-east-2.amazonaws.com');
          assert.match(request.headers.authorization, /^AWS4-HMAC-SHA256 /);
          assert.ok(request.headers['x-amz-security-token']);
          calls++;
          const arn = role.workloadRoleArn.replace(':iam:', ':sts:').replace(':role/', ':assumed-role/') + '/fixture';
          const body = '<GetCallerIdentityResponse><GetCallerIdentityResult><Account>' + role.expectedBucketOwner +
            '</Account><Arn>' + arn + '</Arn><UserId>' + role.workloadRoleId +
            ':fixture</UserId></GetCallerIdentityResult></GetCallerIdentityResponse>';
          return { response: { statusCode: 200, headers: { 'content-type': 'text/xml' }, body: Readable.from([Buffer.from(body)]) } };
        },
      };
      globalThis.ports = {
        async open(path, flags) {
          assert.equal(path, '/run/jambo-finance-aws/credentials.json');
          const handle = await open(file, flags);
          return { async stat() { return Object.assign(await handle.stat(), { uid: owner, gid: 1000 }); },
            readFile: encoding => handle.readFile(encoding), close: () => handle.close() };
        },
        GetCallerIdentityCommand,
        STSClient: class extends STSClient {
          constructor(options) {
            stsCredentials = options.credentials;
            super({ ...options, requestHandler });
          }
        },
        S3Client: class {
          constructor(options) { refresh = options.credentials; }
          send() { throw new Error('Unexpected storage call'); }
        },
      };
      const stub = source => ({ url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true });
      registerHooks({ resolve(name, context, next) {
        if (name === '@aws-sdk/client-sts') return stub('export const { STSClient, GetCallerIdentityCommand } = globalThis.ports;');
        if (name === '@aws-sdk/client-s3') return stub('export const { S3Client } = globalThis.ports; export class GetObjectCommand {} export class ListObjectVersionsCommand {} export class PutObjectCommand {}');
        if (name === 'node:fs/promises' && context.parentURL?.endsWith('/intake-document-storage.ts')) {
          return stub("export * from 'node:fs/promises'; export const { open } = globalThis.ports;");
        }
        return next(name, context);
      } });
      const { createHostedReleaseIntakeDocumentStorage: hosted, createIntakeDocumentStorage: local } =
        await import('./src/server/tax-filing-cases/intake-document-storage.ts');
      const replace = async (fields = {}, mode = 0o440) => {
        await writeFile(file + '.new', JSON.stringify({ Version: 1, AccessKeyId: 'fixture',
          SecretAccessKey: 'fixture', SessionToken: 'fixture', Expiration: new Date(Date.now() + 600000), ...fields }), { mode });
        await rename(file + '.new', file);
      };
      const root = directory + '/state';
      assert.equal((await local(root)).processingStoreId, undefined);
      await assert.rejects(hosted(root, web));
      await replace();
      const original = await hosted(root, web);
      assert.match(original.processingStoreId, /^s3-intake-[a-f0-9]{64}$/);
      const first = await refresh();
      assert.equal(first.sessionToken, 'fixture');
      assert.ok(Object.isExtensible(first));
      assert.notEqual(first.expiration, stsCredentials.expiration);
      assert.equal(calls, 1);
      await replace({ SessionToken: 'renewed' });
      const s3 = new S3Client({ region: web.region, credentials: refresh, maxAttempts: 1,
        requestHandler: { async handle(request) {
          assert.match(request.headers.authorization, /^AWS4-HMAC-SHA256 /);
          assert.equal(request.headers['x-amz-security-token'], 'renewed');
          return { response: { statusCode: 200, headers: {},
            body: Readable.from([Buffer.from('<ListVersionsResult/>')]) } };
        } } });
      try { await s3.send(new ListObjectVersionsCommand({ Bucket: web.bucket })); }
      finally { s3.destroy(); }
      assert.equal(first.sessionToken, 'fixture');
      assert.equal(calls, 2);
      role = worker;
      await replace({ SessionToken: 'another-role' });
      await assert.rejects(refresh(), /DENIED/);
      assert.equal((await hosted(root, worker)).processingStoreId, original.processingStoreId);
      for (const fields of [{ SessionToken: undefined }, { Version: 2 }, { Expiration: 'invalid' },
        { Expiration: new Date(0) }, { SecretAccessKey: 'x'.repeat(17000) }]) {
        await replace(fields);
        await assert.rejects(refresh());
      }
      await replace({}, 0o444);
      await assert.rejects(refresh());
      await replace();
      owner = 1000;
      await assert.rejects(refresh());
      owner = 0;
      await rename(file, file + '.old');
      await symlink(file + '.old', file);
      await assert.rejects(refresh());
      await unlink(file);
      await replace();
      process.env.AWS_PROFILE = 'fixture';
      await assert.rejects(hosted(root, worker));
    }
    const args = [state, profile.storage, scannerDeployment(profile).storage];
    const result = spawnSync(process.execPath, ['--experimental-transform-types', '--input-type=module'], {
      cwd: join(dirname(script), '..'), encoding: 'utf8', timeout: 10000,
      env: { NODE_ENV: 'production', HOME: state, AWS_EC2_METADATA_DISABLED: 'true' },
      input: `await (${check.toString()})(...${JSON.stringify(args)});`,
    });
    assert.equal(result.status, 0, result.stderr);
  });
  test('Document worker release binds two private sessions and keeps the same selected draft', documentRelease, t => {
    const state = fixture(t), profile = intakeDocumentProfile();
    const draft = randomUUID(), target = customerReleaseTarget({ databaseRole: 'jambo_web',
      databaseHost: pooler.split('/')[0], databaseName: 'neondb', taxFilingCaseId: draft });
    const development = 'JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED=true\n' +
      `JAMBO_DEVELOPMENT_UPLOAD_TARGET=${target}\nJAMBO_INTAKE_DOCUMENT_DEPLOYMENT=${JSON.stringify(profile)}\n` +
      `JAMBO_DOCUMENT_WAKE_SOCKET_PATH=${documentWakePath}\n`;
    const saved = (name, flags, active = true) => {
      const directory = snapshot(state, name, 'zeptomail', { webMail: zeptomail + flags });
      if (active) {
        writeFileSync(join(directory, 'release.env'), `DOCUMENT_WORKER_IMAGE=${digest('document-worker')}\n` +
          `DOCUMENT_PROFILE_VOLUME=jambo-finance-scanner-${profile.processorProfileSha256}\nDOCUMENT_PROFILE_EXTERNAL=true\n`, { flag: 'a' });
        const url = role => `postgresql://jambo_document_${role}:${'b'.repeat(43)}@${pooler}?sslmode=verify-full`;
        writeFileSync(join(directory, 'document-worker.env'), `DATABASE_URL=${url('queue')}\nDOCUMENT_PROCESSOR_DATABASE_URL=${url('processor')}\n` +
          `JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT=${JSON.stringify(scannerDeployment(profile))}\n`, { mode: 0o600 });
      }
      return directory;
    };
    const selected = saved('one', development), prior = saved('prior', development);
    const other = saved('other', development.replace(draft, randomUUID()));
    const inactive = saved('inactive', '', false);
    const pass = run(state, 'check_saved_runtime "$1"; check_registration_restore "$1" "$2"', selected, prior);
    assert.equal(pass.status, 0, pass.stderr);
    assert.equal(run(state, 'check_registration_restore "$1" "$2"', selected, inactive).status, 0);
    const wrongBranch = saved('wrong-branch', '', false);
    writeFileSync(join(wrongBranch, 'web.env'), web.replace('ep-fixture-', 'ep-other-') + zeptomail);
    const branch = run(state, 'baseline_directory="$1"; check_document_pair "$2"', wrongBranch, selected);
    assert.equal(branch.status, 1);
    assert.match(branch.stderr, /accepted development database/);
    const missing = run(state, 'runtime_check "$1" readiness', selected);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /separate protected/);
    for (const action of ['check_registration_restore "$1" "$2"', 'baseline_directory="$1"; check_document_pair "$2"']) {
      const refused = run(state, action, selected, other);
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /selected upload target/);
      assert.ok(!refused.stderr.includes(draft));
    }
    for (const invalid of [saved('missing', development, false),
      saved('mixed', development + 'JAMBO_CUSTOMER_RELEASE_TARGET={}\n'),
      saved('signup', development + 'JAMBO_CUSTOMER_REGISTRATION_ENABLED=true\n'),
      saved('unguided', development.replace('ENABLED=true', 'ENABLED=false'))]) {
      assert.equal(run(state, 'check_saved_runtime "$1"', invalid).status, 1);
    }
    const flags = { developmentUploadTarget: true, developmentRegistrationRestricted: true,
      intakeDocumentConfig: true, documentWakeConfig: true, guidedIntakeSchema: true, guidedIntakePrivileges: true };
    for (const mode of ['readiness', 'running']) {
      const verify = checks => run(state, 'check_web_report "$1" "$2" "$3" 0 failed',
        selected, mode, JSON.stringify({ ok: true, checks }));
      assert.equal(verify(flags).status, 0);
      for (const field of Object.keys(flags).slice(0, 4)) assert.equal(verify({ ...flags, [field]: undefined }).status, 1);
      assert.equal(verify({ ...flags, customerRegistrationOpen: true }).status, 1);
    }
    const mounts = directory => run(state, helperFunction('compose') + '\n' + String.raw`
      shared_edge=false
      docker() { if [[ "$*" == *' --file - --profile documents '* ]]; then cat; fi; }
      compose "$1" web config --quiet`, directory);
    assert.equal(mounts(inactive).stdout, '');
    const overlay = mounts(selected);
    assert.equal(overlay.status, 0, overlay.stderr);
    assert.match(overlay.stdout, /  web:\n[\s\S]*source: \/run\/jambo-finance-aws\/web\n[\s\S]*  document-worker:\n[\s\S]*source: \/run\/jambo-finance-aws\/scanner\n/);
    for (const field of ['target: /run/jambo-finance-aws', 'read_only: true', 'create_host_path: false']) {
      assert.equal(overlay.stdout.split(field).length, 3);
    }
  });
  test('Document worker release refuses fee images that can still open a stored checkout link', documentRelease, t => {
    const state = fixture(t);
    const directory = snapshot(state, 'fee-guard', 'zeptomail');
    const checks = { officePreparationFee: true, officePreparationFeeSchema: true, officePreparationFeePrivileges: true };
    for (const mode of ['config', 'readiness', 'running']) {
      const verify = fields => run(state, 'check_web_report "$1" "$2" "$3" 0 failed',
        directory, mode, JSON.stringify({ ok: true, checks: fields }));
      assert.equal(verify(checks).status, 1);
      assert.equal(verify({ ...checks, providerCheckoutOnly: true }).status, 0);
    }
  });
  test('Document worker release restores only a paired and approved Intake with document mail', documentRelease, t => {
    const state = fixture(t), profile = intakeDocumentProfile();
    const socket = 'CASE_NOTICE_READER_SOCKET_PATH=' + caseNoticePath + '\n';
    const approval = 'JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID=' + randomUUID() + '\n';
    const terms = 'JAMBO_PREPARATION_QUOTE_DEPLOYMENT={"synthetic":"checked-in-Web"}\n';
    const request = 'JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED=true\n';
    const selected = snapshot(state, 'ordinary', 'zeptomail', {
      webMail: zeptomail + 'JAMBO_CUSTOMER_RELEASE_TARGET=' + customerReleaseTarget({
        databaseHost: pooler.split('/')[0], databaseName: 'neondb', databaseRole: 'jambo_web' }) + '\n'
        + 'JAMBO_INTAKE_DOCUMENT_DEPLOYMENT=' + JSON.stringify(profile) + '\nJAMBO_DOCUMENT_WAKE_SOCKET_PATH='
        + documentWakePath + '\nJAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED=true\n' + approval + request + socket + terms,
      workerMail: zeptomail + socket,
    });
    const saved = () => run(state, 'check_saved_runtime "$1"', selected);
    assert.equal(saved().status, 1);
    writeFileSync(join(selected, 'release.env'), 'DOCUMENT_WORKER_IMAGE=' + digest('document-worker', 'c') +
      '\nDOCUMENT_PROFILE_VOLUME=jambo-finance-scanner-' + profile.processorProfileSha256 + '\nDOCUMENT_PROFILE_EXTERNAL=true\n', { flag: 'a' });
    const database = role => 'postgresql://jambo_document_' + role + ':' + 'b'.repeat(43) + '@' + pooler + '?sslmode=verify-full\n';
    writeFileSync(join(selected, 'document-worker.env'), 'DATABASE_URL=' + database('queue') +
      'DOCUMENT_PROCESSOR_DATABASE_URL=' + database('processor') +
      'JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT=' + JSON.stringify(scannerDeployment(profile)) + '\n', { mode: 0o600 });
    const ready = saved();
    assert.equal(ready.status, 0, ready.stderr);
    for (const [file, from, to] of [['web', approval, ''], ['web', approval, 'JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID=invalid\n'],
      ['worker', socket, socket + terms],
      ['web', request, request + 'JAMBO_REVIEW_READY_MAIL_ENABLED=true\n'], ['web', 'QUESTIONS_ENABLED=true', 'QUESTIONS_ENABLED=false'],
      ['worker', socket, ''], ['worker', socket, socket + request]]) {
      const path = join(selected, file + '.env'), previous = readFileSync(path, 'utf8');
      writeFileSync(path, previous.replace(from, to));
      assert.equal(saved().status, 1, file + ' ' + from.split('=')[0]);
      writeFileSync(path, previous);
    }
    const report = { ok: true, checks: { intakeDocumentConfig: true, documentWakeConfig: true, customerReleaseTarget: true,
      customerRegistrationHeld: true, guidedIntakeSchema: true, guidedIntakePrivileges: true, caseNoticeReaderConfig: true,
      ordinaryIntakeConfig: true, ordinaryIntakeSchema: true, ordinaryIntakePrivileges: true, ordinaryIntakeApproval: true,
      preparationQuoteConfig: true, preparationQuoteSchema: true, preparationQuotePrivileges: true,
      documentRequestMailConfig: true, documentRequestMailSchema: true, documentRequestMailPrivileges: true } };
    const verify = () => run(state, 'check_web_report "$1" readiness "$2" 0 failed', selected, JSON.stringify(report));
    assert.equal(verify().status, 0);
    for (const key of Object.keys(report.checks).filter(key => /^(ordinaryIntake|preparationQuote|documentRequest)/.test(key))) {
      report.checks[key] = false;
      assert.equal(verify().status, 1, key);
      report.checks[key] = true;
    }
  });
  test('Document worker release pins the scanner and restores the saved worker after interruption', documentRelease, t => {
    const state = fixture(t), profile = intakeDocumentProfile();
    const target = customerReleaseTarget({ databaseHost: pooler.split('/')[0], databaseName: 'neondb', databaseRole: 'jambo_web' });
    const source = snapshot(state, 'source', 'zeptomail', { webMail: zeptomail +
      `JAMBO_CUSTOMER_RELEASE_TARGET=${target}\nJAMBO_INTAKE_DOCUMENT_DEPLOYMENT=${JSON.stringify(profile)}\n` +
      `JAMBO_DOCUMENT_WAKE_SOCKET_PATH=${documentWakePath}\n` });
    const database = role => 'postgresql://jambo_document_' + role + ':' + 'b'.repeat(43) + '@' + pooler + '?sslmode=verify-full';
    const settings = `DATABASE_URL=${database('queue')}\nDOCUMENT_PROCESSOR_DATABASE_URL=${database('processor')}\n` +
      `JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT=${JSON.stringify(scannerDeployment(profile))}\n`;
    const volume = 'jambo-finance-scanner-' + profile.processorProfileSha256;
    const image = digest('document-worker', 'c'), next = digest('document-worker', 'd');
    const pin = reference => `DOCUMENT_WORKER_IMAGE=${reference}\nDOCUMENT_PROFILE_VOLUME=${volume}\n`;
    const files = join(source, 'document-worker.env'), selection = join(source, 'document-worker-image.env');
    for (const name of ['web', 'scanner']) {
      const directory = join(state, 'sessions', name);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'credentials.json'), name);
    }
    const saved = join(state, 'releases', 'saved'), changing = join(state, 'releases', 'changing');
    const journal = join(state, 'pending');
    const runRelease = (operation, ...args) => {
      // Use the real release functions, including the offline pair checker. Only
      // root file installation, Docker and database observations are simulated.
      const program = ['write_release', 'check_image', 'verify_document_package', 'check_release', 'finish_upload_test']
        .map(helperFunction).join('\n').replaceAll('/run/jambo-finance-aws', '"$state/sessions"')
        .replace('/etc/systemd/system/', '"$state"/') + String.raw`
shared_edge=false; tls_gid=986; revision=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
source_directory=$1; runtime_source=$2/web.env; worker_runtime_source=$2/worker.env
document_runtime_source=$2/document-worker.env; document_image_source=$2/document-worker-image.env
checker=$3; worker_image=$(value "$2" WORKER_IMAGE); web_image=$(value "$2" WEB_IMAGE); proxy_image=$(value "$2" PROXY_IMAGE)
shift 3
WEB_CUSTOMER_TARGET_CHECK=true; running_image=''; socket_ready=true; unhealthy=''
queue_state=unavailable; volume_exists=true; package_ready=true; delivered_document_image=''; baseline_directory=''
WEB_DOCUMENT_REPORT=',"intakeDocumentConfig":true,"documentWakeConfig":true'
install() { [[ "$*" == '-o root -g root -m 0600 -- '* ]] && cp -- "$8" "$9"; }
fixture_document_pair() {
  [[ "$*" == *' --network none '* && "$*" != *'--env-file'* && "$*" != *DATABASE_URL* &&
     "$*" == *' -e JAMBO_INTAKE_DOCUMENT_DEPLOYMENT '* && "$*" == *' -e JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT '* &&
     "$*" == *' -e DOCUMENT_PROFILE_VOLUME '* && "$*" == *" $(value "$directory" WEB_IMAGE) "* ]] || return 2
  node "$checker" intake-document-pair
}
ensure_image() { echo "ensure $1" >> "$state/images"; }
release_http_status() { printf '200'; }
service_container() {
  if [[ $1 == document-worker && -z $running_image ]]; then [[ $2 == true ]]; return; fi
  printf 'fixture-%s\n' "$1"
}
compose() {
  if [[ $3 == config && $4 == --hash ]]; then printf 'web %064d\n' 0; return; fi
  if [[ $* == *' document-worker' ]]; then
    case $3 in
      up) running_image=$(value "$1" DOCUMENT_WORKER_IMAGE) ;;
      rm) running_image='' ;;
    esac
  fi
  printf 'compose %s %s\n' "$(basename "$1")" "$*"
}
docker() {
  case "$1 $2" in
    'volume inspect') [[ $volume_exists == true && $3 == "$(value "$directory" DOCUMENT_PROFILE_VOLUME)" ]] ;;
    'image inspect')
      if [[ $3 == --format ]]; then printf 'linux/amd64|node|%s|https://github.com/Jambo-Finance/jambo-finance\n' "$revision"
      else echo "inspect $3" >> "$state/images"; fi ;;
    'run --rm')
      [[ $package_ready == true && "$*" == *' --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges '* &&
         "$*" != *'--env'* && "$*" != *'--volume'* && "$*" != *'--mount'* &&
         "$*" == *" $delivered_document_image node /app/check-mail-worker.mjs document-host" ]] ;;
    'inspect --format')
      local health=healthy
      if [[ $4 == "$unhealthy" ]]; then health=unhealthy; fi
      case "$3 $4" in
        *config-hash*) printf '%064d\n' 0 ;;
        '{{.Config.Image}} fixture-document-worker') printf '%s\n' "$running_image" ;;
        '{{.State.Running}}|{{.State.Health.Status}}|{{.Config.Image}} fixture-document-worker') printf 'true|%s|%s\n' "$health" "$running_image" ;;
        '{{.State.Running}}|{{.State.Health.Status}}|{{.Config.Image}} fixture-web') printf 'true|%s|%s\n' "$health" "$web_image" ;;
        '{{.State.Running}}|{{.State.Health.Status}}|{{.Config.Image}} fixture-worker') printf 'true|%s|%s\n' "$health" "$worker_image" ;;
        '{{.State.Running}}|{{.Config.Image}} fixture-web') printf 'true|%s\n' "$web_image" ;;
        '{{.State.Running}}|{{.Config.Image}} fixture-nginx') printf 'true|%s\n' "$proxy_image" ;;
        *) return 1 ;;
      esac ;;
    'exec fixture-nginx') [[ "$*" == *' nginx -t' ]] ;;
    'exec fixture-web')
      case "$*" in
        *' document-ready') [[ $socket_ready == true ]] ;;
        *' check-runtime.mjs config'|*'/check-runtime.mjs config')
          printf '{"ok":true,"checks":{"customerReleaseTarget":true,"customerRegistrationHeld":true%s}}\n' "$WEB_DOCUMENT_REPORT" ;;
        *'/check-mail-worker.mjs') return 0 ;;
        *) return 1 ;;
      esac ;;
    'stop '*) printf 'stopped %s\n' "$2" >&2 ;;
    *) return 1 ;;
  esac
}
save() { write_release "$1" "$web_image" "$proxy_image" "$revision" "$source_directory" "$runtime_source"; }
` + operation;
      const result = run(state, program, fileURLToPath(new URL('../../infrastructure', import.meta.url)), source, script, ...args);
      assert.doesNotMatch(result.stdout + result.stderr, /123456789012|fixture-release-intake|ep-fixture|DISPOSABLE_TOKEN_MARKER|postgresql:/);
      return result;
    };
    const inactive = snapshot(state, 'inactive', 'zeptomail');
    const staged = join(state, 'releases', 'staged');
    const offline = runRelease('delivered_document_image="$1"; runtime_source="$2/web.env"; verify_document_package "$1"; save "$3"', image, inactive, staged);
    assert.equal(offline.status, 0, offline.stderr);
    assert.equal(offline.stdout.trim(), 'JAMBO_SCANNER_TESTED=' + image);
    assert.deepEqual(readFileSync(join(staged, 'release.env'), 'utf8').split('\n').filter(line => line.includes('DOCUMENT_')),
      ['STAGED_DOCUMENT_WORKER_IMAGE=' + image]);
    assert.equal(existsSync(join(staged, 'document-worker.env')), false);
    const failedProbe = runRelease('package_ready=false; delivered_document_image="$1"; verify_document_package "$1"', image);
    assert.equal(failedProbe.status, 1);
    assert.doesNotMatch(failedProbe.stdout, /JAMBO_SCANNER_TESTED/);
    writeFileSync(selection, pin(image), { mode: 0o600 });
    const missing = runRelease('save "$state/releases/missing"');
    assert.equal(missing.status, 1, missing.stderr);
    writeFileSync(files, settings, { mode: 0o600 });
    const approved = 'a'.repeat(40);
    const restricted = snapshot(state, 'restricted', 'zeptomail', { webMail: zeptomail +
      'JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED=true\n' +
      'JAMBO_DEVELOPMENT_UPLOAD_TARGET=' + JSON.stringify({ ...JSON.parse(target), taxFilingCaseId: randomUUID() }) + '\n' +
      'JAMBO_INTAKE_DOCUMENT_DEPLOYMENT=' + JSON.stringify(profile) + '\n' +
      'JAMBO_DOCUMENT_WAKE_SOCKET_PATH=' + documentWakePath + '\n' });
    for (const [name, revision, runtime, extra, ok] of [
      ['exact', approved, restricted, '', true], ['wrong', 'b'.repeat(40), restricted, '', false],
      ['public', approved, source, '', false], ['mixed', approved, restricted, 'DOCUMENT_WORKER_IMAGE=' + image + '\n', false],
    ]) {
      writeFileSync(selection, 'DOCUMENT_APPROVED_REVISION=' + revision + '\nDOCUMENT_PROFILE_VOLUME=' + volume + '\n' + extra);
      const attempt = runRelease('baseline_directory="$1"; delivered_document_image="$2"; runtime_source="$3/web.env"; scanner_pin="$4"; save "$5"',
        inactive, image, runtime, profile.processorProfileSha256, join(state, 'releases', 'first-' + name));
      assert.equal(attempt.status === 0, ok, name + attempt.stderr);
    }
    writeFileSync(selection, pin(image));
    const wrongPin = runRelease('baseline_directory="$1"; delivered_document_image="$2"; save "$state/releases/wrong-pin"', staged, next);
    assert.equal(wrongPin.status, 1);
    assert.match(wrongPin.stderr, /First scanner image/);
    const first = runRelease('baseline_directory="$2"; delivered_document_image="$3"; save "$1"; runtime_check "$1" readiness; staff_worker_config "$1"; start_release "$1" false staged', saved, staged, image);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(readFileSync(join(saved, 'document-worker.env'), 'utf8'), settings);
    const metadata = readFileSync(join(saved, 'release.env'), 'utf8').trim().split('\n');
    for (const expected of [`DOCUMENT_WORKER_IMAGE=${image}`, `DOCUMENT_PROFILE_VOLUME=${volume}`, 'DOCUMENT_PROFILE_EXTERNAL=true']) {
      assert.ok(metadata.includes(expected), expected);
    }
    assert.match(first.stdout, /compose saved .* up .* document-worker\n[\s\S]*compose saved .* up .* web\n/);
    assert.equal(preflightTrace(state), 'saved:intake-document-pair\nsaved:readiness\n');
    const updated = join(state, 'releases', 'updated');
    const automatic = runRelease('baseline_directory="$1"; delivered_document_image="$2"; save "$3"', saved, next, updated);
    assert.equal(automatic.status, 0, automatic.stderr);
    assert.ok(readFileSync(join(updated, 'release.env'), 'utf8').split('\n').includes('DOCUMENT_WORKER_IMAGE=' + next));
    assert.equal(readFileSync(selection, 'utf8'), pin(image));
    // A fresh image may rotate signatures, but cannot silently repoint an existing queue.
    for (const [name, prior] of [['branch', target.replace('ep-fixture-', 'ep-prior-')], ['store', target]]) {
      const priorProfile = name === 'store' ? { ...profile, storage: { ...profile.storage, bucket: 'fixture-previous-intake' } } : profile;
      const old = snapshot(state, name, 'zeptomail', { webMail: zeptomail +
        `JAMBO_CUSTOMER_RELEASE_TARGET=${prior}\nJAMBO_INTAKE_DOCUMENT_DEPLOYMENT=${JSON.stringify(priorProfile)}\n` });
      writeFileSync(join(old, 'release.env'), pin(image), { flag: 'a' });
      const refused = runRelease('baseline_directory="$2"; check_document_pair "$1"', saved, old);
      assert.equal(refused.status, 1, name);
    }
    for (const service of ['web', 'worker', 'document-worker']) {
      const rejected = runRelease('running_image="$2"; unhealthy="$3"; check_release "$1"', saved, image, 'fixture-' + service);
      assert.equal(rejected.status, 1, 'unhealthy ' + service);
    }
    const unavailable = runRelease('running_image="$2"; socket_ready=false; check_release "$1"', saved, image);
    assert.equal(unavailable.status, 1);
    assert.match(unavailable.stderr, /private scanner queue/);
    writeFileSync(selection, pin(next));
    const refused = (name, content, prepare = '') => {
      writeFileSync(files, content);
      const result = runRelease(prepare + 'save "$1"; start_release "$1"', join(state, 'releases', name));
      assert.equal(result.status, 1, name + ': ' + result.stderr);
      assert.doesNotMatch(result.stdout + result.stderr, /compose |stopped /);
    };
    refused('crossed', settings.replace(pooler, pooler + '_other'));
    refused('roles', settings.replace('jambo_document_processor', 'jambo_document_queue'));
    refused('override', settings.replace('sslmode=verify-full', 'sslmode=verify-full&host=other'));
    refused('wrong-scope', settings + 'MAIL_DELIVERY_KEY=fixture\n');
    refused('unpaired', settings.replace(profile.processorProfileSha256, 'b'.repeat(64)));
    refused('missing-volume', settings, 'volume_exists=false; ');
    writeFileSync(selection, pin(next).replace(volume, 'jambo-finance-scanner-' + 'f'.repeat(64)));
    refused('mismatched-volume', settings);
    writeFileSync(selection, pin(next));
    refused('old', settings, "WEB_DOCUMENT_REPORT=''; ");
    const result = runRelease('save "$1"', changing);
    assert.equal(result.status, 0, result.stderr);
    writeFileSync(files, '# changed outside the accepted snapshot\n');
    writeFileSync(selection, '# changed outside the accepted snapshot\n');
    symlinkSync('releases/saved', join(state, 'current'));
    writeFileSync(journal, 'saved changing none\n');
    writeFileSync(join(state, 'images'), '');
    const restored = runRelease('running_image="$1"; recover_pending', next);
    assert.equal(restored.status, 0, restored.stderr);
    const restoredImages = readFileSync(join(state, 'images'), 'utf8');
    assert.ok(restoredImages.includes('inspect ' + image));
    assert.doesNotMatch(restoredImages, /ensure ghcr.io\/jambo-finance\/document-worker/);
    assert.match(restored.stdout, /compose saved .* up .* document-worker\n/);
    assert.equal(existsSync(journal), false);
    assert.equal(existsSync(changing), false);
    assert.equal(readFileSync(join(saved, 'document-worker.env'), 'utf8'), settings);

    // A refresh can be interrupted on either side of the switch. It must
    // never replace the last distinct app release or change the image.
    const refreshed = join(state, 'releases', 'refreshed');
    cpSync(saved, refreshed, { recursive: true });
    symlinkSync('releases/inactive', join(state, 'previous'));
    writeFileSync(journal, 'saved refreshed inactive scanner-refresh\n');
    const meta = join(refreshed, 'release.env');
    const original = readFileSync(meta, 'utf8');
    writeFileSync(meta, original.replace(image, next));
    assert.equal(runRelease('recover_pending').status, 1);
    assert.ok(existsSync(journal));
    writeFileSync(meta, original);
    const finished = runRelease('set_pointer current refreshed; recover_pending; test "$(pointer previous)" = inactive');
    assert.equal(finished.status, 0, finished.stderr);
    assert.equal(existsSync(journal), false);
    writeFileSync(journal, 'saved refreshed inactive scanner-refresh\n');
    const undone = runRelease('set_pointer current saved; running_image="$1"; recover_pending; test "$(pointer previous)" = inactive', image);
    assert.equal(undone.status, 0, undone.stderr);
    assert.ok(!existsSync(journal) && !existsSync(refreshed));

    // Close only the selected trial. Restore ordinary Web before testing
    // the hosted queue. A busy scanner keeps the journal and its access.
    const trial = join(state, 'releases', 'first-exact');
    writeFileSync(join(trial, 'release.env'), 'UPLOAD_TEST_PREVIOUS=inactive\n', { flag: 'a' });
    writeFileSync(journal, 'staged first-exact inactive upload-open\n');
    const interrupted = runRelease('set_pointer current first-exact; set_pointer previous staged; running_image="$1"; queue_state=empty; rm "$state/sessions/web/credentials.json"; recover_pending', image);
    assert.equal(interrupted.status, 0, interrupted.stderr);
    assert.ok(!existsSync(journal) && !existsSync(join(state, 'sessions/scanner/credentials.json')));
    for (const name of ['web', 'scanner']) writeFileSync(join(state, 'sessions', name, 'credentials.json'), name);
    writeFileSync(journal, 'first-exact staged none upload-close\n');
    const close = 'set_pointer current first-exact; set_pointer previous staged; running_image="$1"; queue_state="$2"; recover_pending';
    const busy = runRelease(close, image, 'busy');
    assert.equal(busy.status, 1, busy.stderr);
    assert.match(busy.stdout, /compose staged .* web up .* web/);
    assert.doesNotMatch(busy.stdout, /rm --stop/);
    assert.ok(existsSync(journal) && existsSync(join(state, 'sessions/web/credentials.json')));
    const closed = runRelease(close + '; test "$(pointer current)" = staged && test "$(pointer previous)" = inactive', image, 'empty');
    assert.equal(closed.status, 0, closed.stderr);
    writeFileSync(journal, 'first-exact staged none upload-close\n');
    const retry = runRelease('queue_state=empty; recover_pending');
    assert.equal(retry.status, 0, retry.stderr);
    assert.match(closed.stdout, /compose first-exact .* web rm --stop --force document-worker/);
    assert.ok(!existsSync(journal) && !existsSync(join(state, 'sessions/scanner/credentials.json'))
      && !existsSync(join(state, 'sessions/web/credentials.json')));

    // An interrupted first enable must leave unrelated containers alone.
    snapshot(state, 'disabled', 'zeptomail');
    writeFileSync(journal, 'disabled saved none\n');
    const wrong = runRelease('set_pointer current disabled; running_image="$1"; queue_state=empty; recover_pending', next);
    assert.equal(wrong.status, 1);
    assert.doesNotMatch(wrong.stdout, /compose /);
    assert.equal(readFileSync(journal, 'utf8'), 'disabled saved none\n');
    for (const [running, outcome] of [[image, 'busy'], [image, 'unavailable'], ['', 'busy']]) {
      const held = runRelease('running_image="$1"; queue_state="$2"; recover_pending', running, outcome);
      assert.equal(held.status, 1, outcome);
      assert.doesNotMatch(held.stdout, /compose /);
      assert.equal(readFileSync(journal, 'utf8'), 'disabled saved none\n');
    }
    const removed = runRelease('running_image="$1"; queue_state=empty; recover_pending', image);
    assert.equal(removed.status, 0, removed.stderr);
    assert.match(removed.stdout, /compose saved .* web rm --stop --force document-worker\n/);
    assert.doesNotMatch(removed.stdout, / down |--volumes| -v | up .* document-worker/);
    assert.equal(existsSync(journal), false);
  });

  test('Document worker release health requires a fresh queue observation from the private socket', documentRelease, t => {
    const state = fixture(t), checker = join(state, 'check-mail-worker.mjs');
    const mail = join(state, 'node_modules', '@jambo-finance', 'mail');
    mkdirSync(mail, { recursive: true });
    mkdirSync(join(state, 'mail-wake'));
    cpSync(new URL('../../infrastructure/check-mail-worker.mjs', import.meta.url), checker);
    writeFileSync(join(state, 'package.json'), '{"type":"module"}');
    const packagedWorker = join(state, 'dist/document-worker/scripts');
    const workerPackage = join(state, 'node_modules/@jambo-finance/worker');
    mkdirSync(packagedWorker, { recursive: true });
    mkdirSync(workerPackage, { recursive: true });
    writeFileSync(join(packagedWorker, 'document-worker.mjs'), 'export const documentQueueForRecovery = env => env.DATABASE_URL;');
    writeFileSync(join(workerPackage, 'package.json'), '{"type":"module","exports":"./worker.js"}');
    writeFileSync(join(workerPackage, 'worker.js'), `export function requireEmptyDocumentQueue(connection, queue) {
      if (connection !== 'fixture' || queue !== 'case-document-processing-hosted' || process.env.BUSY === 'true') throw new Error();
    }`);
    for (const busy of [false, true]) {
      const status = spawnSync(process.execPath, [checker, 'document-queue-empty'], {
        env: { DATABASE_URL: 'fixture', BUSY: String(busy) }, timeout: 5000, encoding: 'utf8' });
      assert.equal(status.status, busy ? 1 : 0);
    }
    writeFileSync(join(mail, 'package.json'), '{"type":"module","exports":{"./wake":"./wake.js"}}');
    // Keep both packaged import paths. The reader returns fictional snapshots
    // and enforces that each image uses its own copy. No socket is opened.
    const reader = name => `export function readMailWorkerSnapshot(path) {
      if (path !== '${documentWakePath}' || process.env.IMAGE !== '${name}') throw new Error('Wrong reader');
      const { age, ...value } = JSON.parse(process.env.OBSERVATION);
      return { ...value, observedAt: age == null ? null : new Date(Date.now() - age).toISOString() };
    }\n`;
    writeFileSync(join(state, 'mail-wake', 'wake.js'), reader('web'));
    writeFileSync(join(mail, 'wake.js'), reader('worker'));
    const webProfile = { JAMBO_INTAKE_DOCUMENT_DEPLOYMENT: 'fixture' };
    const workerProfile = { JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT: 'fixture' };
    for (const [name, image, overrides, observation, expected] of [
      ['healthy idle', 'web', {}, {}, 0],
      ['active drain', 'worker', {}, { phase: 'draining', queuedCount: 2 }, 0],
      ['never observed', 'worker', {}, { age: null }, 1],
      ['missing count', 'web', {}, { queuedCount: null }, 1],
      ['stale', 'worker', {}, { age: 180000 }, 1],
      ['future', 'web', {}, { age: -60000 }, 1],
      ['degraded', 'worker', {}, { phase: 'degraded' }, 1],
      ['wrong socket', 'web', { JAMBO_DOCUMENT_WAKE_SOCKET_PATH: '/run/jambo-finance-mail/worker.sock' }, {}, 1],
      ['both roles', 'worker', webProfile, {}, 1],
      ['empty profile', 'web', { JAMBO_INTAKE_DOCUMENT_DEPLOYMENT: ' ' }, {}, 1],
    ]) {
      const result = spawnSync(process.execPath, [checker, 'document-ready'], {
        env: { IMAGE: image, JAMBO_DOCUMENT_WAKE_SOCKET_PATH: documentWakePath,
          ...(image === 'web' ? webProfile : workerProfile), ...overrides,
          OBSERVATION: JSON.stringify({ phase: 'idle', queuedCount: 0, age: 1000, ...observation }) },
        encoding: 'utf8', timeout: 5000,
      });
      assert.equal(result.status, expected, name);
      assert.equal(result.stdout + result.stderr, '', name);
    }
  });

  test('Customer registration hold blocks incompatible startup and reopening on recovery', t => {
    const state = fixture(t);
    const target = 'JAMBO_CUSTOMER_RELEASE_TARGET=' + customerReleaseTarget() + '\n';
    const flag = 'JAMBO_CUSTOMER_REGISTRATION_ENABLED=';
    const saved = (name, settings) => snapshot(state, name, 'zeptomail', { webMail: zeptomail + settings });
    const held = saved('held', target);
    const off = saved('paused', target + flag + 'false\n');
    const open = saved('opened', target + flag + 'true\n');
    const worker = snapshot(state, 'worker-flag', 'zeptomail', { workerMail: zeptomail + flag + 'true\n' });
    for (const invalid of [worker, saved('unselected', flag + 'true\n'), saved('invalid', target + flag + 'on\n')]) {
      assert.equal(run(state, 'check_saved_runtime "$1"', invalid).status, 1);
    }
    for (const [directory, reported, allowed] of [
      [held, '', false], [held, 'Open', false], [off, 'Open', false], [open, 'Held', false],
      [held, 'Held', true], [off, 'Held', true], [open, 'Open', true],
    ]) {
      const result = run(state, 'WEB_CUSTOMER_TARGET_CHECK=true WEB_REGISTRATION_REPORT="$2" start_release "$1"', directory, reported);
      assert.equal(result.status, allowed ? 0 : 1, result.stderr);
      assert.equal(result.stdout.includes('compose '), allowed);
      if (!allowed) assert.match(result.stderr, /registration policy/);
    }
    symlinkSync('releases/opened', join(state, 'current'));
    const journal = 'opened paused none\n';
    writeFileSync(join(state, 'pending'), journal);
    const reopened = run(state, 'WEB_CUSTOMER_TARGET_CHECK=true WEB_REGISTRATION_REPORT=Open recover_pending');
    assert.equal(reopened.status, 1);
    assert.match(reopened.stderr, /reopen customer registration/);
    assert.doesNotMatch(reopened.stdout, /compose /);
    assert.equal(readFileSync(join(state, 'pending'), 'utf8'), journal);
    assert.equal(run(state, 'set_pointer current paused').status, 0);
    const incompatible = run(state, 'WEB_CUSTOMER_TARGET_CHECK=true WEB_REGISTRATION_REPORT= recover_pending');
    assert.equal(incompatible.status, 1);
    assert.match(incompatible.stderr, /registration policy/);
    assert.equal(readFileSync(join(state, 'pending'), 'utf8'), journal);
    const complete = run(state, 'WEB_CUSTOMER_TARGET_CHECK=true WEB_REGISTRATION_REPORT=Held recover_pending');
    assert.equal(complete.status, 0, complete.stderr);
    assert.throws(() => readFileSync(join(state, 'pending')), { code: 'ENOENT' });
  });

  test('Customer registration hold survives an interrupted Staff rollback', t => {
    const state = fixture(t);
    const target = 'JAMBO_CUSTOMER_RELEASE_TARGET=' + customerReleaseTarget() + '\n';
    const workerMail = zeptomail + staffConsumer;
    snapshot(state, 'live', 'zeptomail', { profile: 'live', webMail: zeptomail + caseAlert + target, workerMail });
    snapshot(state, 'opened', 'zeptomail', { profile: 'bridge',
      webMail: zeptomail + target + 'JAMBO_CUSTOMER_REGISTRATION_ENABLED=true\n', workerMail });
    snapshot(state, 'held', 'zeptomail', { profile: 'bridge', webMail: zeptomail + target, workerMail });
    symlinkSync('releases/live', join(state, 'current'));
    const pending = join(state, 'pending');
    writeFileSync(pending, 'live opened none staff-rollback\n');
    const refused = run(state, 'WEB_CUSTOMER_TARGET_CHECK=true WEB_REGISTRATION_REPORT=Open recover_pending');
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /reopen customer registration/);
    assert.doesNotMatch(refused.stdout, /compose /);
    assert.equal(readFileSync(pending, 'utf8'), 'live opened none staff-rollback\n');

    // The accepted pointer may already have advanced when the host stopped.
    assert.equal(run(state, 'set_pointer current held').status, 0);
    writeFileSync(pending, 'live held none staff-rollback\n');
    const obsolete = run(state, 'WEB_CUSTOMER_TARGET_CHECK=true WEB_REGISTRATION_REPORT= recover_pending');
    assert.equal(obsolete.status, 1);
    assert.match(obsolete.stderr, /registration policy/);
    assert.equal(readFileSync(pending, 'utf8'), 'live held none staff-rollback\n');
    const compatible = run(state, 'WEB_CUSTOMER_TARGET_CHECK=true WEB_REGISTRATION_REPORT=Held recover_pending');
    assert.equal(compatible.status, 0, compatible.stderr);
    assert.doesNotMatch(compatible.stdout, /compose /);
    assert.throws(() => readFileSync(pending), { code: 'ENOENT' });
  });

  test('Customer release target stays Web-only and rejects an image that cannot check it', t => {
    const state = fixture(t);
    const setting = `JAMBO_CUSTOMER_RELEASE_TARGET=${customerReleaseTarget()}\n`;
    const web = snapshot(state, 'customer-web', 'zeptomail', { webMail: zeptomail + setting });
    const worker = snapshot(state, 'customer-worker', 'zeptomail', { workerMail: zeptomail + setting });
    const baseline = snapshot(state, 'customer-unselected', 'zeptomail', { webMail: zeptomail });
    assert.equal(run(state, 'check_saved_runtime "$1"', web).status, 0);
    assert.equal(run(state, 'check_saved_runtime "$1"', worker).status, 1);
    assert.equal(run(state, 'runtime_check "$1" readiness', baseline).status, 0);
    const older = run(state, 'runtime_check "$1" readiness', web);
    assert.equal(older.status, 1);
    assert.match(older.stderr, /matching production data target/);
    assert.equal(run(state, 'WEB_CUSTOMER_TARGET_CHECK=true runtime_check "$1" readiness', web).status, 0);
    assert.doesNotMatch(older.stdout + older.stderr, /fixture_db|fixture_runtime|ep-fixture/);
  });

  test('Case notice reader release requires both socket settings and both compatible images', t => {
    const state = fixture(t);
    const profile = `JAMBO_REVIEWED_RETURN_DEPLOYMENT=${reviewedReturnRelease}\n`;
    const socket = `CASE_NOTICE_READER_SOCKET_PATH=${caseNoticePath}\n`;
    const ready = snapshot(state, 'notice-ready', 'zeptomail', {
      webMail: zeptomail + profile + socket, workerMail: zeptomail + socket,
    });
    assert.equal(run(state, 'check_saved_runtime "$1"', ready).status, 0);
    for (const [name, web, worker] of [
      ['without-web', profile, socket], ['without-worker', profile + socket, ''],
      ['without-profile', socket, socket], ['wrong-path', profile + socket, socket.replace('reader.sock', 'other.sock')],
      ['with-worker-profile', profile + socket, profile + socket],
    ]) {
      const incomplete = snapshot(state, name, 'zeptomail', { webMail: zeptomail + web, workerMail: zeptomail + worker });
      assert.equal(run(state, 'check_saved_runtime "$1"', incomplete).status, 1, name);
    }
    assert.equal(run(state, 'runtime_check "$1" readiness', ready).status, 1);
    assert.equal(run(state, 'WEB_REVIEWED_RETURN_CHECK=true runtime_check "$1" readiness', ready).status, 1);
    assert.equal(run(state, 'WEB_REVIEWED_RETURN_CHECK=true WEB_CASE_NOTICE_CHECK=true runtime_check "$1" readiness', ready).status, 0);
    assert.equal(run(state, 'staff_worker_config "$1"', ready).status, 1);
    assert.equal(run(state, 'CASE_NOTICE_READER_CAPABILITY=true staff_worker_config "$1"', ready).status, 0);
  });

  test('Review-ready mail release refuses an old image, Worker flag and missing readiness', t => {
    const state = fixture(t);
    const flag = 'JAMBO_REVIEW_READY_MAIL_ENABLED=true\n';
    const profile = `JAMBO_REVIEWED_RETURN_DEPLOYMENT=${reviewedReturnRelease}\n`;
    const socket = `CASE_NOTICE_READER_SOCKET_PATH=${caseNoticePath}\n`;
    const ready = snapshot(state, 'review-ready-mail', 'zeptomail', {
      webMail: zeptomail + profile + socket + flag, workerMail: zeptomail + socket,
    });
    assert.equal(run(state, 'check_saved_runtime "$1"', ready).status, 0);
    for (const [name, web, worker] of [
      ['review-ready-no-socket', profile + flag, ''],
      ['review-ready-unpaired', profile + socket + flag, ''],
      ['review-ready-worker-flag', profile + socket, socket + flag],
    ]) {
      const invalid = snapshot(state, name, 'zeptomail', { webMail: zeptomail + web, workerMail: zeptomail + worker });
      assert.equal(run(state, 'check_saved_runtime "$1"', invalid).status, 1);
    }
    const compatible = 'WEB_REVIEWED_RETURN_CHECK=true WEB_CASE_NOTICE_CHECK=true';
    assert.equal(run(state, `${compatible} runtime_check "$1" readiness`, ready).status, 1);
    for (const [schema, privileges] of [[false, false], [true, false], [false, true], [true, true]]) {
      const result = run(state, `${compatible} WEB_REVIEW_READY_CONFIG_CHECK=true WEB_REVIEW_READY_SCHEMA_CHECK=${schema} `
        + `WEB_REVIEW_READY_PRIVILEGES_CHECK=${privileges} runtime_check "$1" readiness`, ready);
      assert.equal(result.status, schema && privileges ? 0 : 1, result.stderr);
    }
  });

  test('ZeptoMail feedback settings stay Web-only and require the compatible image and writer', t => {
    const state = fixture(t);
    const bundle = 'ZEPTOMAIL_FEEDBACK_AGENT_KEY=fixture-agent\nZEPTOMAIL_FEEDBACK_SIGNING_KEY=PRIVATE_FIXTURE_SIGNING_KEY\n'
      + `ZEPTOMAIL_FEEDBACK_DATABASE_URL=postgresql://jambo_mail_feedback_writer:fixture@${pooler}?sslmode=verify-full\n`;
    const enabled = 'ZEPTOMAIL_FEEDBACK_ENABLED=true\n';
    const disabled = snapshot(state, 'feedback-held', 'zeptomail', { webMail: zeptomail + bundle + 'ZEPTOMAIL_FEEDBACK_ENABLED=false\n' });
    const ready = snapshot(state, 'feedback-ready', 'zeptomail', { webMail: zeptomail + bundle + enabled });
    for (const directory of [disabled, ready]) {
      const result = run(state, 'check_saved_runtime "$1"', directory);
      assert.equal(result.status, 0, result.stderr);
    }
    assert.equal(run(state, 'runtime_check "$1" readiness', disabled).status, 1, 'An old image must not silently accept saved settings.');
    assert.equal(run(state, 'WEB_FEEDBACK_CONFIG_CHECK=true runtime_check "$1" readiness', disabled).status, 0);
    for (const [schema, writer] of [[false, false], [true, false], [false, true], [true, true]]) {
      const result = run(state, `WEB_FEEDBACK_CONFIG_CHECK=true WEB_FEEDBACK_SCHEMA_CHECK=${schema} WEB_FEEDBACK_WRITER_CHECK=${writer} runtime_check "$1" readiness`, ready);
      assert.equal(result.status, schema && writer ? 0 : 1, result.stderr);
      assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_FIXTURE_SIGNING_KEY/);
    }
    const blockedRestore = run(state, 'WEB_FEEDBACK_CONFIG_CHECK=true WEB_FEEDBACK_SCHEMA_CHECK=true start_release "$1"', ready);
    assert.equal(blockedRestore.status, 1, blockedRestore.stderr);
    assert.doesNotMatch(blockedRestore.stdout, /^compose /m);
    for (const [label, options] of [
      ['feedback-worker', { workerMail: zeptomail + enabled }],
      ['feedback-partial', { webMail: zeptomail + enabled }],
      ['feedback-insecure', { webMail: zeptomail + bundle.replace('verify-full', 'require') + enabled }],
      ['feedback-other-role', { webMail: zeptomail + bundle.replace('jambo_mail_feedback_writer', 'jambo_web') + enabled }],
    ]) {
      const invalid = snapshot(state, label, 'zeptomail', options);
      const result = run(state, 'check_saved_runtime "$1"', invalid);
      assert.equal(result.status, 1, result.stderr);
      assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_FIXTURE_SIGNING_KEY/);
    }
  });

  test('ZeptoMail feedback reports only protected config and bounded writer readiness', async () => {
    const validEnvironment = valid();
    const enabled = { ...validEnvironment, ZEPTOMAIL_FEEDBACK_ENABLED: 'true', ZEPTOMAIL_FEEDBACK_AGENT_KEY: 'fixture-agent',
      ZEPTOMAIL_FEEDBACK_SIGNING_KEY: 'PRIVATE_FIXTURE_SIGNING_KEY',
      ZEPTOMAIL_FEEDBACK_DATABASE_URL: validEnvironment.DATABASE_URL.replace('fixture_runtime', 'jambo_mail_feedback_writer') };
    const held = { ...enabled, ZEPTOMAIL_FEEDBACK_ENABLED: 'false' };
    const off = runtimeClientFixture();
    assert.equal((await checkReadiness(held, off.dependencies)).ok, true);
    assert.equal(off.calls.filter(call => call === 'CONNECT').length, 1);
    assert.equal(validateRuntime({ ...validEnvironment, ZEPTOMAIL_FEEDBACK_ENABLED: 'false' }).ok, true);
    for (const changes of [
      { ZEPTOMAIL_FEEDBACK_AGENT_KEY: 'invalid key' }, { ZEPTOMAIL_FEEDBACK_ENABLED: 'yes' }, { ZEPTOMAIL_FEEDBACK_SIGNING_KEY: '' },
      { ZEPTOMAIL_FEEDBACK_DATABASE_URL: enabled.ZEPTOMAIL_FEEDBACK_DATABASE_URL.replace('verify-full', 'require') },
      { ZEPTOMAIL_FEEDBACK_DATABASE_URL: enabled.ZEPTOMAIL_FEEDBACK_DATABASE_URL.replace('fixture_db', 'another_target') },
      { ZEPTOMAIL_FEEDBACK_DATABASE_URL: validEnvironment.DATABASE_URL },
    ]) {
      const result = await checkReadiness({ ...enabled, ...changes }, {
        createDatabaseClient() { assert.fail('Invalid settings opened a connection.'); },
      });
      assert.deepEqual(result.errors, ['ZEPTOMAIL_FEEDBACK_CONFIG_INVALID']);
    }

    for (const [schema, writer, tls] of [[true, true, true], [false, false, true], [true, false, true], [true, true, false]]) {
      const app = runtimeClientFixture();
      const calls = [];
      const feedback = {
        ssl: { rejectUnauthorized: true }, connection: { stream: { encrypted: tls, authorized: tls } },
        on(event) { assert.equal(event, 'error'); },
        async connect() { calls.push('connect'); },
        async query(sql, values) {
          calls.push('catalog');
          assert.match(sql, /WITH feedback AS/);
          assert.deepEqual(values, ['fixture_db', 'jambo_mail_feedback_writer']);
          return { rows: [{ schema, writer }] };
        },
        async end() { calls.push('end'); },
      };
      const result = await checkReadiness(enabled, {
        createDatabaseClient(options) {
          if (options.user !== 'jambo_mail_feedback_writer') return app.dependencies.createDatabaseClient(options);
          assert.deepEqual(options.ssl, { rejectUnauthorized: true, servername: 'ep-fixture-123-pooler.us-east-1.aws.neon.tech' });
          return feedback;
        },
      });
      assert.equal(result.ok, schema && writer && tls);
      assert.equal(result.checks.zeptomailFeedbackWriter, schema && writer && tls);
      assert.deepEqual(calls, tls ? ['connect', 'catalog', 'end'] : ['connect', 'end']);
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FIXTURE_SIGNING_KEY|DISPOSABLE_PRIVATE_MARKER|fixture_db|jambo_mail_feedback_writer/);
    }
  });

  test('saved SES and ZeptoMail snapshots validate under their own provider contracts', t => {
    const state = fixture(t);
    const old = snapshot(state, 'old', 'ses');
    const current = snapshot(state, 'new', 'zeptomail');
    for (const path of [old, current]) {
      const result = run(state, 'check_saved_runtime "$1"', path);
      assert.equal(result.status, 0, result.stderr);
    }
    assert.notEqual(run(state, 'check_runtime_file "$1/web.env" web zeptomail', old).status, 0);
  });

  test('the optional Lark credential is worker-only and rejects raw, unknown and duplicate keys without values', t => {
    const state = fixture(t);
    for (const transport of ['ses', 'zeptomail']) {
      const credential = larkLine(larkEncoded);
      const workerMail = transport === 'ses' ? legacyWorker : zeptomail;
      const directory = snapshot(state, transport + '-lark', transport, { workerMail: workerMail + credential });
      const accepted = run(state, 'check_saved_runtime "$1"', directory);
      assert.equal(accepted.status, 0, accepted.stderr); assert.equal(accepted.stdout + accepted.stderr, '');
      checkRejectedSettings(state, 'web', transport, [[credential, unsupportedKey]]);
      checkRejectedSettings(state, 'worker', transport, [
        ['CASE_LARK_IMAP_PASSWORD=' + larkPassword + '\n', unsupportedKey],
        ['CASE_LARK_IMAP_PASSWORD_BASE64_UNKNOWN=' + larkEncoded + '\n', unsupportedKey],
        [credential + credential, duplicateKey],
      ]);
    }
  });

  test('saved profiles without a Lark key retain their existing capability checks', t => {
    const state = fixture(t);
    for (const profile of [undefined, 'gated', 'bridge']) {
      const name = profile ?? 'legacy';
      const directory = snapshot(state, name, 'zeptomail', { profile,
        workerMail: zeptomail + (profile === 'bridge' ? staffConsumer : '') });
      writeFileSync(join(state, 'preflight-trace'), '');
      const result = run(state, 'staff_worker_config "$1" && start_release "$1"', directory);
      assert.equal(result.status, 0, result.stderr); quietLarkResult(result);
      assert.equal(preflightTrace(state), profile === 'bridge' ? 'bridge:staff-config\n' : '');
      assert.match(result.stdout, new RegExp('compose ' + name + ' worker up'));
    }
  });

  test('a present Lark key rejects an old image before replacement in legacy, gated and bridge snapshots', t => {
    const state = fixture(t), supportedImage = digest('worker', 'b');
    for (const profile of [undefined, 'gated', 'bridge']) {
      const name = profile ?? 'legacy';
      const settings = { profile, workerMail: zeptomail + (profile === 'bridge' ? staffConsumer : '') + larkLine(larkEncoded) };
      const old = snapshot(state, name + '-old', 'zeptomail', settings);
      const current = snapshot(state, name + '-new', 'zeptomail', { ...settings, workerImage: supportedImage });
      for (const [directory, expected] of [[old, 1], [current, 0]]) {
        writeFileSync(join(state, 'preflight-trace'), '');
        const result = run(state, 'CASE_MAILBOX_CAPABILITY=true CASE_MAILBOX_SUPPORTED_IMAGE="$2" MAILBOX_IMAGE_MUST_BE_ENSURED=true start_release "$1"', directory, supportedImage);
        assert.equal(result.status, expected, result.stderr); quietLarkResult(result);
        const release = directory.split('/').at(-1);
        const modes = (profile === 'bridge' ? release + ':staff-config\n' : '') + release + ':case-mailbox-config\n';
        assert.equal(preflightTrace(state), modes);
        if (expected) {
          assert.equal(result.stdout, ''); assert.match(result.stderr, /^Worker configuration or image capability check failed\.\n$/);
        } else assert.match(result.stdout, new RegExp('^compose ' + release + ' worker up\\n'
          + (profile === 'bridge' ? 'probe fixture-worker staff-ready\\n' : '') + 'compose ' + release + ' web up'));
      }
    }
  });

  test('Staff, Case and Lark capabilities remain independent and all required checks must pass', t => {
    const state = fixture(t);
    const bridge = snapshot(state, 'lark-bridge', 'zeptomail', { profile: 'bridge',
      workerMail: zeptomail + staffConsumer + larkLine(larkEncoded) });
    const live = snapshot(state, 'lark-live', 'zeptomail', { profile: 'live', webMail: zeptomail + caseAlert,
      workerMail: zeptomail + staffConsumer + larkLine(larkEncoded) });
    for (const [directory, staff, caseReady, mailbox, expected, modes] of [
      [bridge, false, true, true, 1, ['staff-config']],
      [bridge, true, true, false, 1, ['staff-config', 'case-mailbox-config']],
      [bridge, true, true, true, 0, ['staff-config', 'case-mailbox-config']],
      [live, true, false, true, 1, ['case-alert-config']],
      [live, true, true, false, 1, ['case-alert-config', 'case-mailbox-config']],
      [live, true, true, true, 0, ['case-alert-config', 'case-mailbox-config']],
    ]) {
      writeFileSync(join(state, 'preflight-trace'), '');
      const result = run(state, `STAFF_CONFIG_CAPABILITY=${staff} CASE_ALERT_CAPABILITY=${caseReady} CASE_MAILBOX_CAPABILITY=${mailbox} staff_worker_config "$1"`, directory);
      assert.equal(result.status, expected, result.stderr); quietLarkResult(result);
      assert.equal(preflightTrace(state), modes.map(mode => directory.split('/').at(-1) + ':' + mode + '\n').join(''));
      assert.equal(result.stdout, '');
    }
  });

  test('interrupted recovery validates the saved Lark credential before starting and preserves exact bytes', t => {
    for (const withCredential of [false, true]) {
      const state = fixture(t);
      const savedEncoded = Buffer.from('SYNTHETIC_SAVED_LARK_PASSWORD_ \t').toString('base64');
      const rotatedEncoded = Buffer.from('SYNTHETIC_ROTATED_LARK_PASSWORD').toString('base64');
      const currentEncoded = Buffer.from('SYNTHETIC_MUTABLE_LARK_PASSWORD').toString('base64');
      const baseline = snapshot(state, 'baseline', 'zeptomail', { profile: 'gated',
        workerMail: zeptomail + (withCredential ? larkLine(savedEncoded) : '') });
      const candidate = snapshot(state, 'candidate', 'zeptomail', { profile: 'gated', workerMail: zeptomail + larkLine(rotatedEncoded) });
      const savedBytes = readFileSync(join(baseline, 'worker.env'));
      const mutable = join(state, 'worker.env'); writeFileSync(mutable, worker + zeptomail + larkLine(currentEncoded));
      const mutableBytes = readFileSync(mutable);
      symlinkSync('releases/baseline', join(state, 'current')); writeFileSync(join(state, 'pending'), 'baseline candidate none\n');
      if (withCredential) {
        const stopped = run(state, 'worker_runtime_source="$2"; recover_pending', baseline, mutable);
        assert.equal(stopped.status, 1, stopped.stderr); quietLarkResult(stopped);
        assert.doesNotMatch(stopped.stdout, /compose baseline (?:worker|web|nginx) up/);
        assert.equal(readFileSync(join(state, 'pending'), 'utf8'), 'baseline candidate none\n');
      }
      writeFileSync(join(state, 'preflight-trace'), '');
      const result = run(state, 'worker_runtime_source="$2"; CASE_MAILBOX_CAPABILITY=true MAILBOX_EXPECTED_ENCODED="$3" recover_pending', baseline, mutable, savedEncoded);
      assert.equal(result.status, 0, result.stderr); quietLarkResult(result);
      assert.equal(preflightTrace(state), withCredential ? 'baseline:case-mailbox-config\n' : '');
      assert.match(result.stdout, /compose baseline worker up\ncompose baseline web up/);
      assert.deepEqual(readFileSync(join(baseline, 'worker.env')), savedBytes);
      assert.deepEqual(readFileSync(mutable), mutableBytes);
      assert.throws(() => readFileSync(join(candidate, 'worker.env')), { code: 'ENOENT' });
      assert.throws(() => readFileSync(join(state, 'pending')), { code: 'ENOENT' });
    }
  });

  test('owner Staff rollback keeps each accepted Lark rotation in its exact saved snapshot', t => {
    const state = fixture(t), oldEncoded = Buffer.from('SYNTHETIC_OLD_LARK_PASSWORD ').toString('base64');
    const liveEncoded = Buffer.from('SYNTHETIC_LIVE_LARK_PASSWORD\t').toString('base64');
    const bridge = snapshot(state, 'bridge', 'zeptomail', { profile: 'bridge', workerMail: zeptomail + staffConsumer + larkLine(oldEncoded) });
    const live = snapshot(state, 'live', 'zeptomail', { profile: 'live', webMail: zeptomail + caseAlert,
      workerMail: zeptomail + staffConsumer + larkLine(liveEncoded) });
    const savedBridge = readFileSync(join(bridge, 'worker.env')), savedLive = readFileSync(join(live, 'worker.env'));
    symlinkSync('releases/live', join(state, 'current')); symlinkSync('releases/bridge', join(state, 'previous'));
    writeFileSync(join(state, 'pending'), 'live bridge none staff-rollback\n');
    const result = run(state, 'CASE_MAILBOX_CAPABILITY=true MAILBOX_EXPECTED_ENCODED="$1" recover_pending; pointer current; pointer previous', oldEncoded);
    assert.equal(result.status, 0, result.stderr); quietLarkResult(result);
    assert.match(result.stdout, /compose bridge worker up\nprobe fixture-worker staff-ready\ncompose bridge web up/);
    assert.match(result.stdout, /\nbridge\nlive\n$/);
    assert.equal(preflightTrace(state), 'bridge:staff-config\nbridge:case-mailbox-config\n');
    assert.deepEqual(readFileSync(join(bridge, 'worker.env')), savedBridge);
    assert.deepEqual(readFileSync(join(live, 'worker.env')), savedLive);
    assert.throws(() => readFileSync(join(state, 'pending')), { code: 'ENOENT' });
  });

  test('reference settings are ZeptoMail worker-only with literal flags and no duplicate or unknown keys', t => {
    const state = fixture(t);
    const accepted = snapshot(state, 'reference-allowed', 'zeptomail', { workerMail: zeptomail + referenceEnabled });
    assert.equal(run(state, 'check_saved_runtime "$1"', accepted).status, 0);
    const outsideWorker = referenceKeys.map(key => [
      key + '=' + (key === 'CASE_EMAIL_REFERENCE_CAPTURE_ENABLED' ? 'false' : 'SYNTHETIC_REFERENCE_VALUE') + '\n', unsupportedKey,
    ]);
    checkRejectedSettings(state, 'web', 'zeptomail', outsideWorker);
    checkRejectedSettings(state, 'worker', 'ses', outsideWorker);
    checkRejectedSettings(state, 'worker', 'zeptomail', [
      [referenceCredentials + 'ZEPTOMAIL_REFERENCE_CLIENT_ID=SYNTHETIC_REFERENCE_DUPLICATE\n', duplicateKey],
      ['ZEPTOMAIL_REFERENCE_REFRESH_TOKEN_UNKNOWN=SYNTHETIC_REFERENCE_UNKNOWN\n', unsupportedKey],
      ...['', 'yes', 'True', '1'].map(value =>
        ['CASE_EMAIL_REFERENCE_CAPTURE_ENABLED=' + value + '\n', 'Reference capture must use true or false.']),
    ]);
  });

  test('each present reference key forces the image check even when disabled or incomplete', t => {
    const state = fixture(t);
    const directories = referenceKeys.map((key, index) => {
      const value = key === 'CASE_EMAIL_REFERENCE_CAPTURE_ENABLED' ? 'false' : '';
      return snapshot(state, 'reference-present-' + index, 'zeptomail', {
        workerMail: zeptomail + key + '=' + value + '\n',
      });
    });
    const refused = run(state, `
      for directory do
        check_runtime_file "$directory/worker.env" worker zeptomail
        if staff_worker_config "$directory"; then exit 1; else [[ $? == 1 ]]; fi
      done
    `, ...directories);
    assert.equal(refused.status, 0, refused.stderr); quietLarkResult(refused);
    assert.equal(preflightTrace(state), referenceKeys.map((_, index) => 'reference-present-' + index + ':case-reference-config\n').join(''));
    assert.doesNotMatch(refused.stdout, /compose .* up/);
    const disabled = snapshot(state, 'reference-disabled', 'zeptomail', {
      workerMail: zeptomail + referenceCredentials + 'CASE_EMAIL_REFERENCE_CAPTURE_ENABLED=false\n',
    });
    writeFileSync(join(state, 'preflight-trace'), '');
    const result = run(state, 'CASE_REFERENCE_CAPABILITY=true staff_worker_config "$1"', disabled);
    assert.equal(result.status, 0, result.stderr); quietLarkResult(result);
    assert.equal(preflightTrace(state), 'reference-disabled:case-reference-config\n');
  });

  test('reference config and enabled readiness reject old images before any replacement in every Staff profile', t => {
    const state = fixture(t), supportedImage = digest('worker', 'c');
    for (const [index, profile] of [undefined, 'gated', 'bridge', 'live'].entries()) {
      const prefix = 'reference-profile-' + index;
      const staff = ['bridge', 'live'].includes(profile) ? staffConsumer : '';
      const options = { profile, workerMail: zeptomail + staff + referenceEnabled,
        webMail: zeptomail + (profile === 'live' ? caseAlert : '') };
      const directory = snapshot(state, prefix, 'zeptomail', { ...options, workerImage: supportedImage });
      // In the checker stub a missing capability and a different image both
      // return 2 at case-reference-config. Use the old image here. A missing
      // capability is checked separately with the other worker modes below.
      for (const [ready, image, expected] of [
        [false, supportedImage, 1], [true, digest('worker', 'd'), 1], [true, supportedImage, 0],
      ]) {
        writeFileSync(join(state, 'preflight-trace'), '');
        const result = run(state,
          `CASE_ALERT_CAPABILITY=true CASE_REFERENCE_CAPABILITY=true CASE_REFERENCE_READY=${ready} CASE_REFERENCE_SUPPORTED_IMAGE="$2" REFERENCE_IMAGE_MUST_BE_ENSURED=true start_release "$1"`,
          directory, image);
        assert.equal(result.status, expected, prefix + ':' + result.stderr); quietLarkResult(result);
        const previous = profile === 'live' ? [prefix + ':case-alert-config']
          : profile === 'bridge' ? [prefix + ':staff-config'] : [];
        const modes = [...previous, prefix + ':case-reference-config'];
        if (image === supportedImage) modes.push(prefix + ':case-reference-readiness');
        assert.equal(preflightTrace(state), modes.join('\n') + '\n');
        if (expected) assert.doesNotMatch(result.stdout, /compose .* (?:worker|web|nginx) up/);
        else assert.match(result.stdout, new RegExp('compose ' + prefix + ' worker up\\n'));
      }
    }
  });

  test('reference, Lark and Staff capabilities are independent and configuration checks are network-isolated', t => {
    const state = fixture(t);
    const directory = snapshot(state, 'reference-with-lark', 'zeptomail', { profile: 'bridge',
      workerMail: zeptomail + staffConsumer + larkLine(larkEncoded) + referenceCredentials });
    for (const [staff, lark, reference, expected, modes] of [
      [false, true, true, 1, ['staff-config']],
      [true, false, true, 1, ['staff-config', 'case-mailbox-config']],
      [true, true, false, 1, ['staff-config', 'case-mailbox-config', 'case-reference-config']],
      [true, true, true, 0, ['staff-config', 'case-mailbox-config', 'case-reference-config']],
    ]) {
      writeFileSync(join(state, 'preflight-trace'), '');
      const result = run(state,
        `STAFF_CONFIG_CAPABILITY=${staff} CASE_MAILBOX_CAPABILITY=${lark} CASE_REFERENCE_CAPABILITY=${reference} staff_worker_config "$1"`, directory);
      assert.equal(result.status, expected, result.stderr); quietLarkResult(result);
      assert.equal(preflightTrace(state), modes.map(mode => 'reference-with-lark:' + mode).join('\n') + '\n');
      assert.equal(result.stdout, '');
    }
  });

  test('interrupted reference recovery uses exact saved credentials instead of mutable or candidate rotations', t => {
    const state = fixture(t);
    const baseline = snapshot(state, 'reference-baseline', 'zeptomail', { profile: 'gated', workerMail: zeptomail + referenceEnabled });
    const candidate = snapshot(state, 'reference-candidate', 'zeptomail', { profile: 'gated',
      workerMail: zeptomail + referenceEnabled.replace('SYNTHETIC_REFERENCE_REFRESH_TOKEN', 'SYNTHETIC_REFERENCE_CANDIDATE_TOKEN') });
    const mutable = join(state, 'worker.env');
    writeFileSync(mutable, worker + zeptomail + referenceEnabled.replace('SYNTHETIC_REFERENCE_REFRESH_TOKEN', 'SYNTHETIC_REFERENCE_MUTABLE_TOKEN'));
    const baselineBytes = readFileSync(join(baseline, 'worker.env')), mutableBytes = readFileSync(mutable);
    symlinkSync('releases/reference-baseline', join(state, 'current'));
    writeFileSync(join(state, 'pending'), 'reference-baseline reference-candidate none\n');
    const stopped = run(state, 'worker_runtime_source="$2"; CASE_REFERENCE_CAPABILITY=true recover_pending', baseline, mutable);
    assert.equal(stopped.status, 1); quietLarkResult(stopped);
    assert.doesNotMatch(stopped.stdout, /compose .* (?:worker|web|nginx) up/);
    assert.equal(readFileSync(join(state, 'pending'), 'utf8'), 'reference-baseline reference-candidate none\n');
    writeFileSync(join(state, 'preflight-trace'), '');
    const result = run(state, 'worker_runtime_source="$2"; CASE_REFERENCE_CAPABILITY=true CASE_REFERENCE_READY=true REFERENCE_EXPECTED_TOKEN=SYNTHETIC_REFERENCE_REFRESH_TOKEN recover_pending', baseline, mutable);
    assert.equal(result.status, 0, result.stderr); quietLarkResult(result);
    assert.equal(preflightTrace(state), 'reference-baseline:case-reference-config\nreference-baseline:case-reference-readiness\n');
    assert.match(result.stdout, /compose reference-baseline worker up\ncompose reference-baseline web up/);
    assert.deepEqual(readFileSync(join(baseline, 'worker.env')), baselineBytes);
    assert.deepEqual(readFileSync(mutable), mutableBytes);
    assert.throws(() => readFileSync(join(candidate, 'worker.env')), { code: 'ENOENT' });
    assert.throws(() => readFileSync(join(state, 'pending')), { code: 'ENOENT' });
  });

  test('explicit Staff rollback preserves each release reference bundle and restores only the accepted snapshot', t => {
    const state = fixture(t);
    const bridge = snapshot(state, 'reference-bridge', 'zeptomail', { profile: 'bridge',
      workerMail: zeptomail + staffConsumer + referenceEnabled });
    const live = snapshot(state, 'reference-live', 'zeptomail', { profile: 'live', webMail: zeptomail + caseAlert,
      workerMail: zeptomail + staffConsumer + referenceEnabled.replace('SYNTHETIC_REFERENCE_REFRESH_TOKEN', 'SYNTHETIC_REFERENCE_LIVE_TOKEN') });
    const bridgeBytes = readFileSync(join(bridge, 'worker.env')), liveBytes = readFileSync(join(live, 'worker.env'));
    symlinkSync('releases/reference-live', join(state, 'current')); symlinkSync('releases/reference-bridge', join(state, 'previous'));
    writeFileSync(join(state, 'pending'), 'reference-live reference-bridge none staff-rollback\n');
    const result = run(state, 'CASE_REFERENCE_CAPABILITY=true CASE_REFERENCE_READY=true REFERENCE_EXPECTED_TOKEN=SYNTHETIC_REFERENCE_REFRESH_TOKEN recover_pending; pointer current; pointer previous');
    assert.equal(result.status, 0, result.stderr); quietLarkResult(result);
    assert.equal(preflightTrace(state), 'reference-bridge:staff-config\nreference-bridge:case-reference-config\nreference-bridge:case-reference-readiness\n');
    assert.match(result.stdout, /compose reference-bridge worker up\nprobe fixture-worker staff-ready\ncompose reference-bridge web up/);
    assert.match(result.stdout, /\nreference-bridge\nreference-live\n$/);
    assert.deepEqual(readFileSync(join(bridge, 'worker.env')), bridgeBytes);
    assert.deepEqual(readFileSync(join(live, 'worker.env')), liveBytes);
    assert.throws(() => readFileSync(join(state, 'pending')), { code: 'ENOENT' });
  });

  test('ZeptoMail snapshots reject missing or prefixed tokens, mixed providers and different Reply-To addresses', t => {
    const state = fixture(t);
    const badSettings = [
      zeptomail.replace(/^ZEPTOMAIL_SEND_TOKEN=.*\n/m, ''),
      zeptomail.replace('DISPOSABLE_TOKEN_MARKER', 'Zoho-enczapikey DISPOSABLE_TOKEN_MARKER'),
      zeptomail + 'SES_FROM_ADDRESS=accounts@jambofinance.com\n',
      zeptomail.replace('reply@example.com', 'other@example.com'),
    ];
    for (const [index, workerMail] of badSettings.entries()) {
      const path = snapshot(state, 'bad-' + index, 'zeptomail', { workerMail });
      const result = run(state, 'check_saved_runtime "$1"', path);
      assert.equal(result.status, 1);
      assert.doesNotMatch(result.stdout + result.stderr, /DISPOSABLE_TOKEN_MARKER/);
    }
    assert.notEqual(run(state, 'check_saved_runtime "$1"', snapshot(state, 'unknown', 'unknown')).status, 0);
  });

  for (const transport of ['ses', 'zeptomail']) {
    test('failed ZeptoMail candidate restores matching ' + transport + ' snapshot', t => {
      const state = fixture(t);
      snapshot(state, 'baseline', transport);
      snapshot(state, 'candidate', 'zeptomail');
      symlinkSync('releases/baseline', join(state, 'current'));
      writeFileSync(join(state, 'pending'), 'baseline candidate none\n');
      const result = run(state, 'recover_pending');
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /compose baseline web up\ncompose baseline nginx up/);
      if (transport === 'ses') {
        assert.match(result.stdout, /compose candidate worker rm/);
        assert.doesNotMatch(result.stdout, /compose baseline worker up/);
        assert.match(result.stdout, /accept baseline pause=true/);
      } else {
        assert.match(result.stdout, /compose baseline worker up/);
        assert.match(result.stdout, /accept baseline pause=false/);
      }
      assert.throws(() => readFileSync(join(state, 'pending')), { code: 'ENOENT' });
    });
  }

  test('Staff and optional Push settings are scoped and require a compatible consumer', t => {
    const state = fixture(t), vapid = createECDH('prime256v1');
    // P-256 scalar 1 yields the canonical generator public key with a
    // final base64url character outside the 64-byte tail alphabet.
    const privateBytes = Buffer.alloc(32);
    privateBytes[31] = 1;
    vapid.setPrivateKey(privateBytes);
    const publicKey = vapid.getPublicKey('base64url'), privateKey = privateBytes.toString('base64url');
    assert.doesNotMatch(publicKey, /[AQgw]$/);
    const pushPublic = 'STAFF_WEB_PUSH_ENABLED=true\nSTAFF_WEB_PUSH_PUBLIC_KEY=' + publicKey + '\n';
    const pushWorker = pushPublic + 'STAFF_WEB_PUSH_PRIVATE_KEY=' + privateKey + '\nSTAFF_WEB_PUSH_SUBJECT=mailto:worker@example.com\n';
    const cases = [
      { profile: 'bridge', workerMail: zeptomail + staffConsumer + pushWorker, expected: true },
      { profile: 'live', webMail: zeptomail + staffProducer + pushPublic, workerMail: zeptomail + staffConsumer + pushWorker, expected: true },
      { profile: 'live', webMail: zeptomail + staffProducer },
      { profile: 'live', webMail: zeptomail + staffConsumer, workerMail: zeptomail + staffConsumer },
      { profile: 'bridge', workerMail: zeptomail + staffConsumer + 'GENERAL_SUPPORT_STAFF_NOTICES_ENABLED=false\n' },
      { profile: 'bridge', workerMail: zeptomail + 'STAFF_NOTICE_DELIVERY_ENABLED=1\n' },
      { profile: 'bridge', workerMail: zeptomail + staffConsumer + 'STAFF_NOTICE_DELIVERY_ENABLED=false\n' },
      { profile: 'bridge', webMail: zeptomail + 'STAFF_WEB_PUSH_PRIVATE_KEY=' + privateKey + '\n', workerMail: zeptomail + staffConsumer },
      { profile: 'live', webMail: zeptomail + staffProducer + pushPublic.replace(publicKey, 'wrong'), workerMail: zeptomail + staffConsumer + pushWorker },
      { profile: 'bridge', workerMail: zeptomail + staffConsumer + pushWorker.replace('mailto:', 'https:') },
      { profile: 'bridge', workerMail: zeptomail + staffConsumer + pushWorker.replace(privateKey, 'bad') },
      { workerMail: zeptomail + staffConsumer },
    ];
    for (const [index, { expected = false, ...settings }] of cases.entries()) {
      const directory = snapshot(state, 'staff-' + index, 'zeptomail', settings);
      const result = run(state, 'check_saved_runtime "$1"', directory);
      assert.equal(result.status, expected ? 0 : 1, `case ${index}: ${result.stderr}`);
      assert.ok(!(result.stdout + result.stderr).includes(privateKey));
    }
  });

  test('a Case alert is a Web-only boolean and needs the compatible worker', t => {
    const state = fixture(t);
    const cases = [
      { profile: 'bridge', workerMail: zeptomail + staffConsumer, expected: true },
      { profile: 'bridge', webMail: zeptomail + caseAlert.replace('true', 'false'), workerMail: zeptomail + staffConsumer, expected: true },
      { profile: 'live', webMail: zeptomail + caseAlert, workerMail: zeptomail + staffConsumer, expected: true },
      { profile: 'live', webMail: zeptomail + sharedAlerts, workerMail: zeptomail + staffConsumer, expected: true },
      { profile: 'live', webMail: zeptomail + caseAlert },
      { profile: 'bridge', webMail: zeptomail + caseAlert, workerMail: zeptomail + staffConsumer },
      { profile: 'bridge', workerMail: zeptomail + staffConsumer + caseAlert.replace('true', 'false') },
      { profile: 'bridge', webMail: zeptomail + caseAlert.replace('true', 'yes'), workerMail: zeptomail + staffConsumer },
    ];
    for (const [index, { expected = false, ...settings }] of cases.entries()) {
      const directory = snapshot(state, 'case-' + index, 'zeptomail', settings);
      const result = run(state, 'check_saved_runtime "$1"', directory);
      assert.equal(result.status, expected ? 0 : 1, `case ${index}: ${result.stderr}`);
    }
  });

  test('first Case activation requires the accepted bridge worker and a quiet Case capability check', t => {
    const state = fixture(t);
    const workerMail = zeptomail + staffConsumer;
    const bridge = snapshot(state, 'bridge', 'zeptomail', { profile: 'bridge', workerMail });
    const gated = snapshot(state, 'gated', 'zeptomail', { profile: 'gated' });
    const general = snapshot(state, 'general', 'zeptomail', { profile: 'live', workerMail,
      webMail: zeptomail + 'GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED=true\n' });
    const live = snapshot(state, 'live', 'zeptomail', { profile: 'live', workerMail, webMail: zeptomail + caseAlert });
    const otherWorker = snapshot(state, 'other', 'zeptomail', { profile: 'live', workerMail, webMail: zeptomail + caseAlert,
      workerImage: digest('worker', 'b') });
    checkStaffTransitions(state, [[gated, live, false], [general, live, false], [bridge, otherWorker, false], [bridge, live, true]]);
    assert.equal(run(state, 'staff_worker_config "$1"', bridge).status, 0);
    assert.equal(run(state, 'staff_worker_config "$1"', live).status, 1);
    assert.equal(run(state, 'CASE_ALERT_CAPABILITY=true staff_worker_config "$1"', live).status, 0);
    assert.equal(run(state, 'runtime_check "$1" readiness', bridge).status, 0);
    assert.equal(run(state, 'runtime_check "$1" readiness', live).status, 1);
    assert.equal(run(state, 'WEB_CASE_SCHEMA_CHECK=true runtime_check "$1" readiness', live).status, 0);
  });

  test('Case worker preflight fails silently without the installed Case renderer', t => {
    const state = fixture(t);
    const checker = join(state, 'check-mail-worker.mjs');
    const mail = join(state, 'node_modules', '@jambo-finance', 'mail');
    mkdirSync(mail, { recursive: true });
    mkdirSync(join(state, 'dist'));
    mkdirSync(join(state, 'mail-wake'));
    writeFileSync(checker, readFileSync(new URL('../../infrastructure/check-mail-worker.mjs', import.meta.url)));
    writeFileSync(join(state, 'package.json'), '{"type":"module"}');
    writeFileSync(join(state, 'mail-wake', 'wake.js'), 'export function readMailWorkerSnapshot() { throw new Error("No fixture socket"); }\n');
    writeFileSync(join(state, 'dist', 'settings.js'),
      'export const readWorkerSettings = () => ({ deliveryKey: Buffer.alloc(32), staffNotices: true });\n');
    writeFileSync(join(mail, 'package.json'), '{"type":"module","exports":{"./render":"./render.js"}}');
    const render = join(mail, 'render.js');
    for (const [moduleSource, expected] of [['export {};', 1], ['export function renderCaseSupportQueueNotice() {}', 0]]) {
      writeFileSync(render, moduleSource);
      const result = spawnSync(process.execPath, [checker, 'case-alert-config'], { encoding: 'utf8' });
      assert.equal(result.status, expected, result.error?.message);
      assert.equal(result.stdout + result.stderr, '');
    }
  });

  test('Case notice reader release validates the worker client without opening the socket', t => {
    const state = fixture(t), checker = join(state, 'check-mail-worker.mjs'), dist = join(state, 'dist');
    mkdirSync(dist);
    writeFileSync(checker, readFileSync(new URL('../../infrastructure/check-mail-worker.mjs', import.meta.url)));
    writeFileSync(join(state, 'package.json'), '{"type":"module"}');
    writeFileSync(join(dist, 'settings.js'), `export function readWorkerSettings(env) {
      return { deliveryKey: Buffer.alloc(32), caseNoticeReaderSocketPath: env.CASE_NOTICE_READER_SOCKET_PATH };
    }`);
    for (const [exportSource, path, expected] of [
      ['export function createCaseNoticeReader() { throw new Error(); }', caseNoticePath, 0],
      ['export function createCaseNoticeReader() {}', '/tmp/fixture.sock', 1],
      ['export {};', caseNoticePath, 1],
    ]) {
      writeFileSync(join(dist, 'case-notice-reader.js'), exportSource);
      const result = spawnSync(process.execPath, [checker, 'case-notice-reader-config'], {
        encoding: 'utf8', env: { CASE_NOTICE_READER_SOCKET_PATH: path },
      });
      assert.equal(result.status, expected, result.error?.message);
      assert.equal(result.stdout + result.stderr, '');
    }
  });

  test('Lark worker capability validates ordinary settings quietly without requiring Staff or a socket', t => {
    const state = fixture(t), checker = join(state, 'check-mail-worker.mjs');
    const mailbox = join(state, 'node_modules', '@jambo-finance', 'case-mailbox');
    mkdirSync(mailbox, { recursive: true }); mkdirSync(join(state, 'dist')); mkdirSync(join(state, 'mail-wake'));
    writeFileSync(checker, readFileSync(new URL('../../infrastructure/check-mail-worker.mjs', import.meta.url)));
    writeFileSync(join(state, 'package.json'), '{"type":"module"}');
    writeFileSync(join(mailbox, 'package.json'), '{"type":"module","exports":{"./lark":"./lark.js"}}');
    const trace = join(state, 'mode-trace');
    writeFileSync(join(state, 'mail-wake', 'wake.js'), `import { appendFileSync } from 'node:fs';
      export function readMailWorkerSnapshot() { appendFileSync(process.env.JAMBO_FIXTURE_TRACE, 'socket\\n'); throw new Error('SYNTHETIC_PRIVATE_SOCKET_FAILURE'); }\n`);
    writeFileSync(join(state, 'dist', 'settings.js'), `import { appendFileSync } from 'node:fs';
      export function readWorkerSettings(env) {
        appendFileSync(env.JAMBO_FIXTURE_TRACE, 'settings\\n');
        if (env.JAMBO_FIXTURE_BAD_SETTINGS === 'true') throw new Error('SYNTHETIC_PRIVATE_SETTINGS_FAILURE');
        return { deliveryKey: Buffer.alloc(32), staffNotices: false, invalidPushConfiguration: env.JAMBO_FIXTURE_BAD_PUSH === 'true' };
      }\n`);
    const supportedReader = `import { appendFileSync } from 'node:fs';
      export function readCaseLarkImapPassword(env) {
        appendFileSync(env.JAMBO_FIXTURE_TRACE, 'lark\\n');
        if (env.JAMBO_FIXTURE_BAD_CREDENTIAL === 'true') throw new Error('SYNTHETIC_PRIVATE_CREDENTIAL_FAILURE');
        return env.CASE_LARK_IMAP_PASSWORD_BASE64 === '${larkEncoded}' ? 'SYNTHETIC_LARK_PASSWORD' : undefined;
      }\n`;
    // The maintained decoder's canonical/UTF-8/password-bound cases belong to
    // the Case/worker suite. These stubs exercise the real checker boundary.
    for (const [name, reader, environment, mode, expected, settingsRequired] of [
      ['supported reader with Staff off', supportedReader, {}, 'case-mailbox-config', 0, true],
      ['older package missing reader', 'export {};\n', {}, 'case-mailbox-config', 1, false],
      ['absent optional credential', supportedReader, { [larkKey]: '' }, 'case-mailbox-config', 1, false],
      ['rejected credential', supportedReader, { JAMBO_FIXTURE_BAD_CREDENTIAL: 'true' }, 'case-mailbox-config', 1, false],
      ['malformed ordinary settings', supportedReader, { JAMBO_FIXTURE_BAD_SETTINGS: 'true' }, 'case-mailbox-config', 1, true],
      ['invalid Push settings', supportedReader, { JAMBO_FIXTURE_BAD_PUSH: 'true' }, 'case-mailbox-config', 1, true],
      ['existing Staff mode still requires Staff enabled', supportedReader, {}, 'staff-config', 1, true],
    ]) {
      writeFileSync(join(mailbox, 'lark.js'), reader); writeFileSync(trace, '');
      const result = spawnSync(process.execPath, [checker, mode], { encoding: 'utf8', env: {
        JAMBO_FIXTURE_TRACE: trace, [larkKey]: larkEncoded, ...environment,
      } });
      assert.equal(result.status, expected, name); assert.equal(result.stdout + result.stderr, '', name);
      const calls = readFileSync(trace, 'utf8');
      assert.doesNotMatch(calls, /socket/, name);
      if (settingsRequired) assert.match(calls, /settings\n/, name);
      if (expected === 0) assert.match(calls, /lark\n/, name);
    }
  });

  test('reference worker capability is quiet, validates ordinary settings, and never opens readiness while disabled', t => {
    const state = fixture(t), checker = join(state, 'check-mail-worker.mjs'), dist = join(state, 'dist');
    mkdirSync(dist); mkdirSync(join(state, 'mail-wake'));
    writeFileSync(checker, readFileSync(new URL('../../infrastructure/check-mail-worker.mjs', import.meta.url)));
    writeFileSync(join(state, 'package.json'), '{"type":"module"}');
    const trace = join(state, 'reference-mode-trace');
    writeFileSync(join(state, 'mail-wake', 'wake.js'), "throw new Error('SYNTHETIC_REFERENCE_SOCKET_MODULE_IMPORTED');\n");
    const settings = `import { appendFileSync } from 'node:fs';
      export function readWorkerSettings(env) {
        const trace = text => appendFileSync(env.JAMBO_FIXTURE_TRACE, text + '\\n');
        trace('settings');
        if (env.JAMBO_FIXTURE_BAD_SETTINGS === 'true') throw new Error('SYNTHETIC_REFERENCE_SETTINGS_FAILURE');
        const result = { deliveryKey: { fill(value) { if (value !== 0) throw new Error(); trace('zero'); } },
          staffNotices: false, invalidPushConfiguration: env.JAMBO_FIXTURE_BAD_PUSH === 'true' };
        if (env.JAMBO_FIXTURE_OLD_SETTINGS !== 'true') result.referenceCapture = env.JAMBO_FIXTURE_CAPTURE === 'true' ? { enabled: true } : null;
        return result;
      }\n`;
    const reader = `import { appendFileSync } from 'node:fs';
      export function readZeptoMailReferenceSettings(env) {
        appendFileSync(env.JAMBO_FIXTURE_TRACE, 'reader\\n');
        if (env.JAMBO_FIXTURE_BAD_REFERENCE === 'true') throw new Error('SYNTHETIC_REFERENCE_READER_FAILURE');
        return env.ZEPTOMAIL_REFERENCE_CLIENT_ID ? { clientId: 'SYNTHETIC_REFERENCE_CLIENT_ID' } : null;
      }\n`;
    const readiness = `import { appendFileSync } from 'node:fs';
      export async function checkCaseProviderReferenceReadiness(settings, signal) {
        appendFileSync(process.env.JAMBO_FIXTURE_TRACE, 'readiness\\n');
        if (!(signal instanceof AbortSignal) || signal.aborted || !settings.referenceCapture) throw new Error('SYNTHETIC_REFERENCE_BAD_SIGNAL');
        if (process.env.JAMBO_FIXTURE_READINESS_FALSE === 'true') return false;
        if (process.env.JAMBO_FIXTURE_READINESS_ABORT === 'true') throw new DOMException('SYNTHETIC_REFERENCE_ABORT', 'AbortError');
        if (process.env.JAMBO_FIXTURE_BAD_READINESS === 'true') throw new Error('SYNTHETIC_REFERENCE_DATABASE_PASSWORD');
      }\n`;
    writeFileSync(join(dist, 'settings.js'), settings);
    for (const [name, mode, environment, moduleSource, readinessSource, expected, calls] of [
      ['credentials prepared while disabled', 'case-reference-config', {}, reader, "throw new Error('SYNTHETIC_REFERENCE_UNEXPECTED_READINESS');", 0, 'settings\nzero\nreader\n'],
      ['explicit false only', 'case-reference-config', { ZEPTOMAIL_REFERENCE_CLIENT_ID: undefined, CASE_EMAIL_REFERENCE_CAPTURE_ENABLED: 'false' }, reader, readiness, 0, 'settings\nzero\nreader\n'],
      ['no configured keys', 'case-reference-config', { ZEPTOMAIL_REFERENCE_CLIENT_ID: undefined }, reader, readiness, 1, 'settings\nzero\n'],
      ['missing reader export', 'case-reference-config', {}, 'export {};\n', readiness, 1, 'settings\nzero\n'],
      ['old settings ignores new config', 'case-reference-config', { JAMBO_FIXTURE_OLD_SETTINGS: 'true' }, reader, readiness, 1, 'settings\nzero\n'],
      ['malformed ordinary settings', 'case-reference-config', { JAMBO_FIXTURE_BAD_SETTINGS: 'true' }, reader, readiness, 1, 'settings\n'],
      ['invalid Push settings', 'case-reference-config', { JAMBO_FIXTURE_BAD_PUSH: 'true' }, reader, readiness, 1, 'settings\nzero\n'],
      ['canonical reader refuses bundle', 'case-reference-config', { JAMBO_FIXTURE_BAD_REFERENCE: 'true' }, reader, readiness, 1, 'settings\nzero\nreader\n'],
      ['readiness requires enabled config', 'case-reference-readiness', {}, reader, readiness, 1, 'settings\nzero\nreader\n'],
      ['readiness requires real export', 'case-reference-readiness', { JAMBO_FIXTURE_CAPTURE: 'true' }, reader, 'export {};\n', 1, 'settings\nzero\nreader\n'],
      ['enabled readiness', 'case-reference-readiness', { JAMBO_FIXTURE_CAPTURE: 'true' }, reader, readiness, 0, 'settings\nzero\nreader\nreadiness\n'],
      ['readiness false result cannot report success', 'case-reference-readiness', { JAMBO_FIXTURE_CAPTURE: 'true', JAMBO_FIXTURE_READINESS_FALSE: 'true' }, reader, readiness, 1, 'settings\nzero\nreader\nreadiness\n'],
      ['readiness refuses schema or privilege error', 'case-reference-readiness', { JAMBO_FIXTURE_CAPTURE: 'true', JAMBO_FIXTURE_BAD_READINESS: 'true' }, reader, readiness, 1, 'settings\nzero\nreader\nreadiness\n'],
      ['readiness cancellation is redacted', 'case-reference-readiness', { JAMBO_FIXTURE_CAPTURE: 'true', JAMBO_FIXTURE_READINESS_ABORT: 'true' }, reader, readiness, 1, 'settings\nzero\nreader\nreadiness\n'],
    ]) {
      writeFileSync(trace, ''); writeFileSync(join(dist, 'zeptomail-reference.js'), moduleSource);
      writeFileSync(join(dist, 'case-outbound-reference.js'), readinessSource);
      const environmentValues = { JAMBO_FIXTURE_TRACE: trace, ZEPTOMAIL_REFERENCE_CLIENT_ID: 'SYNTHETIC_REFERENCE_CLIENT_ID', ...environment };
      for (const [key, value] of Object.entries(environmentValues)) if (value === undefined) delete environmentValues[key];
      const result = spawnSync(process.execPath, [checker, mode], { env: environmentValues, encoding: 'utf8', timeout: 2000 });
      assert.equal(result.status, expected, name + ':' + result.error?.message);
      assert.equal(result.stdout + result.stderr, '', name);
      assert.equal(readFileSync(trace, 'utf8'), calls, name);
    }
  });

  test('a failed Staff producer restores its exact two-queue bridge before serving Web', t => {
    const state = fixture(t);
    const bridge = snapshot(state, 'bridge', 'zeptomail', { profile: 'bridge', workerMail: zeptomail + staffConsumer });
    const live = snapshot(state, 'live', 'zeptomail', { profile: 'live', webMail: zeptomail + staffProducer, workerMail: zeptomail + staffConsumer });
    symlinkSync('releases/bridge', join(state, 'current'));
    writeFileSync(join(state, 'pending'), 'bridge live none\n');
    assert.equal(run(state, 'check_staff_transition "$1" "$2"', bridge, live).status, 0);
    const result = run(state, 'recover_pending');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /compose bridge worker up\nprobe fixture-worker staff-ready\ncompose bridge web up\ncompose bridge nginx up/);
    assert.throws(() => readFileSync(join(state, 'pending')), { code: 'ENOENT' });
  });

  test('Staff recovery refuses unsafe or unhealthy baselines and stops the interrupted Web', t => {
    for (const failure of ['legacy', 'worker']) {
      const state = fixture(t);
      snapshot(state, 'baseline', 'zeptomail', failure === 'legacy' ? {} : { profile: 'bridge', workerMail: zeptomail + staffConsumer });
      snapshot(state, 'candidate', 'zeptomail', failure === 'legacy'
        ? { profile: 'gated' } : { profile: 'live', webMail: zeptomail + staffProducer, workerMail: zeptomail + staffConsumer });
      symlinkSync('releases/baseline', join(state, 'current'));
      writeFileSync(join(state, 'pending'), 'baseline candidate none\n');
      const result = run(state, 'STAFF_READY=false recover_pending');
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /stopped fixture-web/);
      assert.doesNotMatch(result.stdout, /compose baseline web up/);
      assert.equal(readFileSync(join(state, 'pending'), 'utf8'), 'baseline candidate none\n');
      if (failure === 'worker') {
        const retained = run(state, 'SAME_SAFE_CONFIG=true STAFF_READY=false recover_pending');
        assert.equal(retained.status, 1, retained.stderr);
        assert.doesNotMatch(retained.stderr, /stopped fixture-web/);
        assert.equal(readFileSync(join(state, 'pending'), 'utf8'), 'baseline candidate none\n');
      }
    }
  });

  test('owner rollback recovery keeps both accepted snapshots and activates the exact bridge', t => {
    for (const webFlags of [staffProducer, sharedAlerts]) {
      const state = fixture(t);
      snapshot(state, 'bridge', 'zeptomail', { profile: 'bridge', workerMail: zeptomail + staffConsumer });
      snapshot(state, 'live', 'zeptomail', { profile: 'live', webMail: zeptomail + webFlags, workerMail: zeptomail + staffConsumer });
      symlinkSync('releases/live', join(state, 'current'));
      symlinkSync('releases/bridge', join(state, 'previous'));
      writeFileSync(join(state, 'pending'), 'live bridge none staff-rollback\n');
      const result = run(state, 'recover_pending && pointer current && pointer previous');
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /compose bridge worker up\nprobe fixture-worker staff-ready\ncompose bridge web up\ncompose bridge nginx up/);
      assert.match(result.stdout, /\nbridge\nlive\n$/);
      assert.throws(() => readFileSync(join(state, 'pending')), { code: 'ENOENT' });
    }
  });

  test('shared-edge rehearsal validates the saved worker, images and protected routing before starting a release', t => {
    const state = fixture(t);
    const revision = 'b'.repeat(40);
    const directory = snapshot(state, 'bridge', 'zeptomail', { profile: 'bridge', workerMail: zeptomail + staffConsumer });
    const metadata = join(directory, 'release.env');
    const saved = readFileSync(metadata, 'utf8') + 'REVISION=' + revision + '\n';
    writeFileSync(metadata, saved);
    for (const filename of ['compose.web.yaml', 'compose.worker.yaml', 'compose.web-mail.yaml', 'compose.nginx.yaml', 'compose.nginx.leaseweb.yaml']) {
      writeFileSync(join(directory, filename), '# synthetic fixture\n');
    }
    const operation = helperFunction('check_edge_bridge') + `
      shared_edge=true; edge_compose=compose.nginx.leaseweb.yaml
      protected_edge_file() { [[ -f $1 && ! -L $1 ]]; }
      check_image() { echo "$2 image" >> "$state/images"; }
      check_edge_bridge "$1"
    `;
    const good = run(state, operation, directory);
    assert.equal(good.status, 0, good.stderr);
    assert.deepEqual(readFileSync(join(state, 'images'), 'utf8').trim().split('\n'), ['node image', 'node image', 'nginx image']);
    assert.ok(preflightTrace(state).includes('bridge:readiness'));
    assert.ok(preflightTrace(state).includes('bridge:staff-config'));
    writeFileSync(metadata, saved.replace(digest('worker'), 'ghcr.io/jambo-finance/worker:latest'));
    assert.notEqual(run(state, operation, directory).status, 0);
    writeFileSync(metadata, saved);
    rmSync(join(directory, 'compose.nginx.leaseweb.yaml'));
    assert.notEqual(run(state, operation, directory).status, 0);
  });

  test('shared-edge rehearsal restores current and retains both snapshots after failure or interruption', t => {
    // Exercise the same release selection with protected fictional folders and
    // the actual dependency-free reporter. No daemon or live service is used.
    const health = spawnSync('python3', ['-IB', '-', fileURLToPath(new URL('../../infrastructure/', import.meta.url)), process.execPath], {
      cwd: fixture(t), encoding: 'utf8', timeout: 12_000, input: String.raw`
import contextlib, datetime, hashlib, io, json, os, stat, subprocess, sys, time, types
from unittest.mock import patch
from pathlib import Path
base=Path.cwd()
root=Path(sys.argv[1])
src=(root/'engineering-health.py').read_text()
reporter=root/'engineering-health.mjs'
node=sys.argv[2]
report={'sha':lambda data:hashlib.sha256(data).hexdigest()}
selected=base/'status'
current=selected/'releases'/'release-fictional'
current.mkdir(parents=True)
(selected/'current').symlink_to('releases/release-fictional')
(selected/'previous').symlink_to('releases/release-previous')
(selected/'previous').resolve().mkdir()
(selected/'previous'/'release.env').touch()
scanner='c'*64
original_commit='a'*40
def delivery(commit):
    global revision,images,ref
    revision=commit
    images={role:'ghcr.io/jambo-finance/'+role+'@sha256:'+report['sha']((role+('prior' if role=='nginx' else commit)).encode())
            for role in ('web','nginx','worker','document-worker')}
    ref=images['document-worker']
def point_to(name,target):
    link=selected/name
    link.unlink()
    link.symlink_to(target.relative_to(selected))
def rotate_release(name,commit,initial,rollback=False):
    global current
    prior=current
    current=selected/'releases'/('release-'+name)
    current.mkdir(exist_ok=rollback)
    point_to('current',current)
    if rollback or commit!=revision: point_to('previous',prior)
    delivery(commit)
    prepare(initial)
delivery(original_commit)
ids={'web':'a'*64,'nginx':'b'*64,'worker':'d'*64}

def prepare(value):
    global mode,volume,receipt,pin
    mode=value
    now=time.time()
    stamp=lambda seconds:datetime.datetime.fromtimestamp(now-seconds,datetime.timezone.utc).isoformat()
    accepted=dict(publishedAt=stamp(86401 if mode=='expired' else 120),verifiedAt=stamp(60),inventorySha256='inventory',registryDigest=ref.split('@')[1])
    receipt=json.dumps(accepted).encode()
    profile=json.dumps(dict(signatures=dict(receiptSha256=report['sha'](receipt)))).encode()
    pin=report['sha'](profile)
    volume='jambo-finance-scanner-'+pin
    (selected/pin).mkdir(exist_ok=True)
    (selected/pin/'profile.json').write_bytes(profile)
    (selected/pin/'signature-verification.json').write_bytes(receipt)
    (selected/'verified.json').write_text(json.dumps(dict(pin='new' if mode=='ahead' else pin,accepted=accepted)))
    (current/'release.env').write_text('REVISION='+revision+'\nDOCUMENT_PROFILE_VOLUME='+volume+'\nWEB_IMAGE='+images['web']+
        '\nWORKER_IMAGE='+images['worker']+'\nPROXY_IMAGE='+images['nginx']+'\nDOCUMENT_WORKER_IMAGE='+ref)

    (selected/'pending').unlink(missing_ok=True)
    if mode=='pending': (selected/'pending').touch()

def check_health_snapshot():
    program={'__name__':'offline'}
    exec(src,program)
    program.update(state=selected,profiles=selected,trusted=lambda *a:None,selection=lambda:(False,ref,'inventory'))
    observed_images=[]
    crossed=[]
    available={images['web']:reporter}
    try: program['command'](sys.executable,'-c','import sys;sys.stdout.write("x"*65536)',data=b'test')
    except (ValueError,subprocess.CalledProcessError): pass
    else: raise AssertionError('unbounded report')
    assert program['command'](sys.executable,'-c','print(123)',data=b'test')==b'123\n'
    stamp=int(time.time())+15
    proc=base/'proc'
    groups=base/'groups'
    proc.mkdir()
    (proc/'stat').write_text('cpu 100 0 50 150 0 0 0 0\n')
    (proc/'meminfo').write_text('MemTotal: 2048 kB\nMemAvailable: 512 kB\n')
    handles={**ids,'document-worker':scanner}
    pids={name:i+101 for i,name in enumerate(handles)}
    for name,identifier in handles.items():
        c=proc/str(pids[name])
        c.mkdir()
        rel='system.slice/docker-'+identifier+'.scope'
        (c/'cgroup').write_text('0::/'+rel+'\n')
        d=groups/rel
        d.mkdir(parents=True)
        (d/'cpu.stat').write_text('usage_usec 300000\n')
        (d/'memory.current').write_text('123456\n')
        (d/'memory.max').write_text('max\n' if name=='worker' else '1000000\n')
    def step(delay):
        (proc/'stat').write_text('cpu 150 0 50 200 0 0 0 0\n')
        for path in groups.glob('*/*/cpu.stat'): path.write_text('usage_usec 425000\n')
        clock[0]+=delay
    def path(first,*tail):
        if first=='/proc': return proc.joinpath(*tail)
        if first.startswith('/proc/'): return proc/first[6:]
        assert first.startswith('/sys/fs/cgroup/')
        return groups/first[len('/sys/fs/cgroup/'):]
    def host(*args,**kw):
        if args[0]=='systemctl':
            assert args[2]=='show' and args[3].split('.')[0] in (program['renew'],program['refresh'])
            if args[3].endswith('.timer'):
                return b'LoadState=loaded\nActiveState=active\nUnitFileState=enabled'
            return ('LoadState=loaded\nActiveState='+service[0]+'\nResult='+service[1]).encode()
        if args[0]=='busctl':
            assert args[1]=='get-property'
            when={'LastTriggerUSec':stamp-90,'ExecMainExitTimestamp':stamp-70,'NextElapseUSecMonotonic':deadline[0]}[args[-1]]
            return ('t '+str(int(when*1000000))).encode()
        assert list(args[:3])==program['docker']
        if args[3]=='run':
            observed_images.append(args[-6])
            assert args[-6:]==(images['web'],'-k','1','8','/usr/local/bin/node','/app/engineering-health.mjs')
            assert set(args[4:-6])=={'--rm','--pull=never','--network=none','--read-only','--user=1000:1000',
                '--cap-drop=ALL','--security-opt=no-new-privileges','--memory=128m','--pids-limit=32',
                '--cpus=0.5','--log-driver=none','-i','--entrypoint=/usr/bin/timeout'}
            assert not any(v.encode() in kw['data'] for v in (revision,volume,'private-secret','/run/','ghcr.io','credentials'))
            if crossed: (selected/'pending').touch()
            if args[-6] not in available: raise subprocess.CalledProcessError(1,'no reporter')
            return subprocess.check_output([node,available[args[-6]]],input=kw['data'])
        if args[3]=='ps':
            role=next(s.split('=')[-1] for s in args if 'compose.service=' in s)
            return handles[role].encode()
        if args[3]=='inspect':
            name=next(k for k,v in handles.items() if v==args[-1])
            health='private-secret' if corrupt and name=='worker' else 'healthy'
            return f'running|{health}|2|false|{pids[name]}|{images[name]}|image|{volume}:false'.encode()
        if args[3]=='image': return b'image'
        assert args[3:]==('exec',ids['web'],'node','/app/check-mail-worker.mjs','document-ready')
        if broken: raise subprocess.CalledProcessError(1,'fixture')
        return b'private-secret'
    cryptic={'web':stamp+1450,'scanner':stamp+550}
    clock=[500]
    service=['inactive','success']
    deadline=[615]
    fake_os=types.SimpleNamespace(path=os.path,readlink=os.readlink,statvfs=lambda _:types.SimpleNamespace(f_frsize=512,f_bavail=100))
    fake_clock=types.SimpleNamespace(time=lambda:stamp+clock[0]-500,monotonic=lambda:clock[0],sleep=step)
    program.update(command=host,saved_expiry=lambda role:cryptic[role],Path=path,time=fake_clock,os=fake_os)
    broken=corrupt=False
    prepare('ok')
    data=program['health_snapshot']()
    sections=data['sections']
    assert sections['hostResources']['cpuPercent']==50 and sections['hostResources']['memoryUsedBytes']==1536*1024
    assert sections['hostResources']['diskFreeBytes']==51200
    assert sections['app'] is None and sections['documentWorker']['ready']
    assert sections['containers']['mailWorker']['resources']==dict(cpuPercent=50,memoryUsedBytes=123456,memoryLimitBytes=None)
    assert sections['containers']['web']['restartCount']==2 and sections['containers']['web']['outOfMemory'] is False
    assert sections['credentials']['webStorage']==dict(observedAt=data['generatedAt'],expiresAt=program['utc_ms'](stamp+1450),lastVerifiedAt=None)
    assert sections['scanner']['inventoryMatches'] is True
    times=sections['scanner']
    assert abs(program['expires'](times['definitionsExpireAt'])-program['expires'](times['definitionsPublishedAt'])-86400)<0.002
    assert sections['schedules']['scannerRefresh']['nextRunAt']==program['utc_ms'](stamp+115)
    assert sections['schedules']['storageRenewal']['lastResult']=='success'
    raw=json.dumps(data)
    assert all(word not in raw for word in ('private-secret','ghcr.io','/run/',revision,pin,ref,'jambo-finance','docker-','sessionToken'))
    contract=root.parent/'apps/web/src/server/engineering-settings/health-contracts.ts'
    if contract.is_file():
        check="""import { readFileSync } from 'node:fs';
        const { projectEngineeringHostHealth }=await import(process.argv[1]);
        const raw=JSON.parse(readFileSync(0,'utf8'));
        for (const [ms,expected] of [[0,'current'],[180000,'stale']]) {
          const time=new Date(Date.parse(raw.generatedAt)+ms);
          const r=projectEngineeringHostHealth(raw,time);
          for(const s of [r.hostResources,r.scanner,r.documentWorker,...Object.values(r.containers),
            ...Object.values(r.schedules),r.credentials.webStorage,r.credentials.documentWorkerStorage]){
            if(s.status!=='reported'||s.freshness!==expected)throw Error('Invalid observation');
          }
          for(const s of [r.app,r.credentials.mailProvider,r.providers.mail,r.providers.storage,r.archives,r.suppression]){
            if(s.reason!=='missing-report')throw Error('Unexpected evidence');
          }
        }"""
        subprocess.run([node,'--input-type=module','-e',check,contract.resolve().as_uri()],
                       text=True,input=raw,check=True)
    original_image=images['web']
    rotate_release('later','b'*40,'ok')
    later=images['web']
    alternate=base/'reporter.mjs'
    alternate.write_text(reporter.read_text().replace('memoryLimitBytes: reading(item.limit, count)','memoryLimitBytes: null'))
    available[later]=alternate
    assert program['health_snapshot']()['sections']['containers']['web']['resources']['memoryLimitBytes'] is None
    rotate_release('fictional',original_commit,'ok',rollback=True)
    assert program['health_snapshot']()['sections']['containers']['web']['resources']['memoryLimitBytes']==1000000
    assert later!=original_image and observed_images==[original_image,later,original_image]
    rotate_release('legacy','c'*40,'ok')
    try: program['health_snapshot']()
    except subprocess.CalledProcessError: pass
    else: raise AssertionError('legacy image produced a fresh report')
    rotate_release('fictional',original_commit,'ok',rollback=True)
    crossed.append(True)
    try: program['health_snapshot']()
    except ValueError: pass
    else: raise AssertionError('changed while container was running')
    crossed.clear()
    prepare('ok')
    for invalid in (b'{}',b'not-json',b' '*16385):
        other=subprocess.run([node,reporter],input=invalid,capture_output=True)
        assert other.returncode and not other.stdout and not other.stderr
    service[:]=['activating','success']
    assert program['query_timer'](program['renew'])['result']=='running'
    service[:]=['failed','exit-code']
    deadline[0]=0
    corrupt=broken=True
    cryptic['scanner']=0
    prepare('ahead')
    bad=program['health_snapshot']()['sections']
    assert not bad['scanner']['inventoryMatches'] and bad['containers']['mailWorker'] is None
    assert bad['credentials']['documentWorkerStorage'] is None and not bad['documentWorker']['ready']
    assert bad['schedules']['scannerRefresh']['lastResult']=='failed' and bad['schedules']['storageRenewal']['nextRunAt'] is None
    prepare('pending')
    try: program['health_snapshot']()
    except ValueError: pass
    else: raise AssertionError('report during release')
    prepare('ok')
    def release_change(delay):
        step(delay)
        (selected/'pending').write_text('next')
    fake_clock.sleep=release_change
    try: program['health_snapshot']()
    except ValueError: pass
    else: raise AssertionError('report crossed a deployment')
    fake_clock.sleep=step
    prepare('expired')
    expired=program['health_snapshot']()['sections']['scanner']
    assert expired['definitionsExpireAt']<expired['observedAt'] and expired['inventoryMatches']
    prepare('ok')
    # Test publication on a disposable folder with the real atomic writer.
    dest=base/'engineering'
    dest.mkdir(mode=0o750)
    dest.chmod(0o750)
    target=dest/'health.json'
    target.write_text('previous')
    target.chmod(0o640)
    def guard(p,kind=stat.S_ISREG):
        info=p.lstat()
        assert kind(info.st_mode)
        if kind==stat.S_ISREG: assert info.st_nlink==1
    before_stat=Path.stat
    def fake_stat(self,*args,**kw):
        info=before_stat(self,*args,**kw)
        if self in (dest,target):
            return os.stat_result((*info[:5],1000,*info[6:]))
        return info
    def reject(fn):
        try: fn()
        except (ValueError,AssertionError,OSError): return
        raise AssertionError('invalid report published')
    program.update(trusted=guard,Path=Path,os=os,health_snapshot=lambda:data)
    with patch.object(Path,'stat',fake_stat),patch.object(os,'fchown',lambda fd,uid,gid:None):
        write=lambda:program['publish_health'](dest)
        with target.open() as old:
            write()
            assert old.read()=='previous'
        assert json.loads(target.read_bytes())==data and stat.S_IMODE(target.stat().st_mode)==0o640
        assert sorted(dest.iterdir())==[target]
        dest.chmod(0o770)
        reject(write)
        dest.chmod(0o750)
        renamed=dest/'prior'
        target.rename(renamed)
        target.symlink_to(renamed)
        reject(write)
        target.unlink()
        os.link(renamed,target)
        reject(write)
        assert json.loads(renamed.read_bytes())==data

    # Real settings and instructions remain outside the trusted host measurement.
    install={'__name__':'offline','publisher':src.encode(),'expected_revision':revision,
             'expected_report':report['sha'](reporter.read_bytes())}
    exec(src,install)
    assert 'ReadWritePaths=/run/jambo-finance-aws/web/reports\n' in install['unit_service'].decode()
    assert b'OnUnitActiveSec=60s' in install['unit_timer'] and b'WantedBy=timers.target' in install['unit_timer']
    work=base/'release-report'
    units,script,startup,runtime=(work/name for name in ('units','tools','boot','run'))
    for path in (units,script,startup,runtime): path.mkdir(parents=True)
    runtime.chmod(0o700)
    web=runtime/'web'
    web.mkdir()
    web.chmod(0o750)
    health=web/'reports'
    fact=health/'health.json'
    credentials=web/'credentials.json'
    credentials.write_bytes(b'fictional only')
    timer,unit=install['timer'],install['service']
    parents=startup/'jambo-finance-aws.conf'
    parent_rules=b'd /run/jambo-finance-aws 0700 root root -\nd /run/jambo-finance-aws/web 0750 root 1000 -\nd /run/jambo-finance-aws/scanner 0750 root 1000 -\n'
    parents.write_bytes(parent_rules)
    parents.chmod(0o644)
    changes=[]
    starts=[]
    def call(*args,**kw):
        if args[0]=='show':
            name=args[1]
            assert name in (timer,unit)
            if not (units/name).exists(): return 'LoadState=not-found'
            state='active' if name==timer and (enabled[0]!=mixed[0]) else 'inactive'
            flag='enabled' if enabled[0] else 'disabled'
            return ('LoadState=loaded\nUnitFileState='+flag+'\nActiveState='+state+'\nResult=success\nFragmentPath='+
                    str(units/name)+'\nNeedDaemonReload=no\nDropInPaths='+override[0])
        assert args in (('daemon-reload',),('enable','--now',timer),('disable','--now',timer))
        if args[0]!='daemon-reload': enabled[0]=args[0]=='enable'
        changes.append(args)
    def bus(*args,**kw):
        assert args[0]=='busctl'
        if args[-1]=='LastTriggerUSecMonotonic': return ('t '+str(int((moment[0]-1)*1e6))).encode()
        assert args[-1]=='ExecMainStartTimestampMonotonic'
        starts.append(moment[0])
        if len(starts)==1: return b't 1'
        return ('t '+str(int((moment[0]-0.8)*1e6))).encode()
    def show(*args):
        if args[0]=='run':
            assert args[-2:]==(images['web'],'/app/engineering-health.mjs') and '--network=none' in args
            return report['sha'](reporter.read_bytes())+'  /app/engineering-health.mjs'
        if args[0]=='inspect':
            assert args[-1]=='jambo-finance-web' and '.RW' in args[2]
            return 'bind|/run/jambo-finance-aws/web|'+writable[0]
        assert args[:6]==('exec','--user','1000:1000','jambo-finance-web','node','-e')
        assert '/reports/health.json' in args[-1] and 'credentials' not in args[-1]
        if damaged[0]: return 'mismatch'
        return subprocess.check_output([node,'-e',
            args[-1].replace('/run/jambo-finance-aws/reports/health.json',str(fact)).replace('s.uid!==0','s.uid!==process.getuid()')],text=True).strip()
    def tick(_):
        moment[0]+=2
        if publish[0] and len(starts)>1:
            install['publish_health'](health)
            os.utime(fact,(moment[0],moment[0]))
    def simulated_stat(self,*args,**kw):
        st=before_stat(self,*args,**kw)
        if self in (runtime,web,health,fact) or self.parent in (units,script,startup):
            return os.stat_result((*st[:4],0,1000 if self in (web,health,fact) else 0,*st[6:]))
        return st
    mixed=[False]
    enabled,override,writable,damaged,publish=[False],[''],['false'],[False],[True]
    moment=[time.time()]
    install.update(container=lambda role,image:None,state=selected,units=units,startup=startup/'report.conf',collector=script/'report.py',
        runtime=runtime,reports=health,selection=lambda:(False,ref,'fixture'),trusted=guard,ctl=call,
        time=types.SimpleNamespace(time=lambda:moment[0],monotonic=lambda:moment[0],sleep=tick),command=bus,
        health_snapshot=lambda:dict(data,generatedAt=install['utc_ms'](moment[0])),docker_text=show)
    prepare('ok')
    output=io.StringIO()
    with patch.object(Path,'stat',simulated_stat),patch.object(os,'fchown',lambda *a:None),patch.object(os,'chown',lambda *a:None),contextlib.redirect_stdout(output):
        deploy=install['install_health']
        parents.write_bytes(b'changed')
        reject(deploy)
        assert parents.read_bytes()==b'changed'
        parents.write_bytes(parent_rules)
        install['expected_revision']='0'*40
        reject(deploy)
        install['expected_revision']=revision
        install['expected_report']='0'*64
        reject(deploy)
        install['expected_report']=report['sha'](reporter.read_bytes())
        writable[0]='true'
        reject(deploy)
        writable[0]='false'
        assert not changes and not health.exists()
        damaged[0]=True
        reject(deploy)
        assert len(starts)==3 and not enabled[0] and changes[-1]==('disable','--now',timer)
        damaged[0]=False
        mixed[0]=True
        for flag in (False,True):
            enabled[0]=flag
            previous=changes.count(('enable','--now',timer))
            reject(deploy)
            assert enabled[0]==flag and changes.count(('enable','--now',timer))==previous
        mixed[0]=enabled[0]=False
        deploy()
        assert enabled[0] and 'PASS: The website user read' in output.getvalue()
        ids_before=[p.stat().st_ino for p,_,_ in install['installed_files']()]
        deploy()
        assert ids_before==[p.stat().st_ino for p,_,_ in install['installed_files']()]
        publish[0]=False
        moment[0]+=10
        reject(deploy)
        assert enabled[0]
        last=list(changes)
        override[0]='unexpected'
        reject(deploy)
        override[0]=''
        (units/timer).write_text('foreign')
        reject(deploy)
        assert (units/timer).read_text()=='foreign' and changes==last
        assert credentials.read_bytes()==b'fictional only' and 'fictional only' not in output.getvalue()
        assert set(health.iterdir())=={fact} and parents.read_bytes()==parent_rules
check_health_snapshot()
` });
    assert.equal(health.status, 0, health.stderr || health.error?.message);
    const operations = ['pointer', 'release_path', 'same_runtime', 'write_pending', 'recover_pending', 'rehearse_edge_rollback'].map(helperFunction).join('\n');
    for (const scenario of ['both healthy', 'previous failed', 'current failed', 'resume', 'settings differ', 'wrong pair']) {
      const state = fixture(t);
      for (const name of ['new', 'old']) {
        snapshot(state, name, 'zeptomail', { profile: 'bridge', workerMail: zeptomail + staffConsumer });
      }
      symlinkSync('releases/new', join(state, 'current'));
      symlinkSync('releases/old', join(state, 'previous'));
      if (scenario === 'settings differ') writeFileSync(join(state, 'releases/old/worker.env'), 'SYNTHETIC_DIFFERENCE=yes\n');
      const journal = join(state, 'pending');
      if (scenario === 'resume') writeFileSync(journal, 'new old none edge-rehearsal\n');
      const program = operations + `
        shared_edge=true; state=$1; scenario=$2
        mv() { [[ $1 == -T ]] && command mv "$2" "$3"; }
        sync() { [[ $1 == -f && -f $2 ]]; }
        check_release() { [[ $1 == "$state/releases/new" ]]; }
        check_edge_bridge() { return 0; }
        start_release() {
          [[ $(cat "$state/pending") == 'new old none edge-rehearsal' ]] || return 1
          local name=$(basename "$1")
          echo "start $name"
          [[ $name != old || $scenario != 'previous failed' ]] && [[ $name != new || $scenario != 'current failed' ]]
        }
        case "$scenario" in
          resume) recover_pending ;;
          'wrong pair') rehearse_edge_rollback old new ;;
          *) rehearse_edge_rollback new old ;;
        esac
      `;
      const result = spawnSync('bash', ['-euc', program, 'fixture', state, scenario], { encoding: 'utf8' });
      assert.equal(result.status, ['both healthy', 'resume'].includes(scenario) ? 0 : 1, scenario + ': ' + result.stderr);
      const starts = result.stdout.split('\n').filter(line => line.startsWith('start '));
      const expected = scenario === 'resume' ? ['start new'] : ['settings differ', 'wrong pair'].includes(scenario) ? [] : ['start old', 'start new'];
      assert.deepEqual(starts, expected, scenario);
      assert.equal(existsSync(journal), scenario === 'current failed');
      for (const [pointer, name] of [['current', 'new'], ['previous', 'old']]) {
        assert.equal(realpathSync(join(state, pointer)), realpathSync(join(state, 'releases', name)));
      }
    }
  });

  test('Push is staged on a bridge before enabling its producer and the bridge settings survive rollback', t => {
    const state = fixture(t), vapid = createECDH('prime256v1');
    const publicKey = vapid.generateKeys('base64url');
    const pushPublic = 'STAFF_WEB_PUSH_ENABLED=true\nSTAFF_WEB_PUSH_PUBLIC_KEY=' + publicKey + '\n';
    const pushWorker = pushPublic + 'STAFF_WEB_PUSH_PRIVATE_KEY=' + vapid.getPrivateKey('base64url') + '\nSTAFF_WEB_PUSH_SUBJECT=mailto:worker@example.com\n';
    const mailBridge = snapshot(state, 'mail-bridge', 'zeptomail', { profile: 'bridge', workerMail: zeptomail + staffConsumer });
    const mailLive = snapshot(state, 'mail-live', 'zeptomail', { profile: 'live', webMail: zeptomail + staffProducer, workerMail: zeptomail + staffConsumer });
    const pushBridge = snapshot(state, 'push-bridge', 'zeptomail', { profile: 'bridge', workerMail: zeptomail + staffConsumer + pushWorker });
    const pushLive = snapshot(state, 'push-live', 'zeptomail', { profile: 'live', webMail: zeptomail + staffProducer + pushPublic, workerMail: zeptomail + staffConsumer + pushWorker });
    checkStaffTransitions(state, [[mailLive, pushLive, false], [mailBridge, pushLive, false],
      [mailBridge, pushBridge, true], [pushBridge, pushLive, true]]);
  });
});


test('actual compiled Case reference settings validate offline with silent output and no network attempts', {
  skip: !process.env.JAMBO_CASE_REFERENCE_COMPILED_ROOT,
}, t => {
  const graph = process.env.JAMBO_CASE_REFERENCE_COMPILED_ROOT;
  assert.ok(isAbsolute(graph), 'Use the explicitly selected absolute compiled graph.');
  const state = mkdtempSync(join(realpathSync(tmpdir()), 'jambo-reference-compiled-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const dist = join(state, 'dist'), scope = join(state, 'node_modules', '@jambo-finance');
  mkdirSync(dist); mkdirSync(scope, { recursive: true });
  const pins = {}, pin = path => createHash('sha256').update(readFileSync(path)).digest('hex');
  function publicPackagePins(directory) {
    const hashes = { 'package.json': pin(join(directory, 'package.json')) };
    function visit(relative) {
      for (const name of readdirSync(join(directory, relative))) {
        const path = join(relative, name), metadata = lstatSync(join(directory, path));
        assert.equal(metadata.isSymbolicLink(), false, 'Compiled public artifacts must not contain links.');
        if (metadata.isDirectory()) visit(path);
        else { assert.ok(metadata.isFile()); hashes[path] = pin(join(directory, path)); }
      }
    }
    visit('dist'); return hashes;
  }
  for (const name of ['settings.js', 'zeptomail-reference.js']) {
    const source = join(graph, 'apps', 'worker', 'dist', name);
    pins['worker/' + name] = pin(source); cpSync(source, join(dist, name));
  }
  for (const name of ['mail', 'case-mailbox']) {
    const source = join(graph, 'packages', name), destination = join(scope, name);
    pins[name] = publicPackagePins(source);
    mkdirSync(destination);
    cpSync(join(source, 'package.json'), join(destination, 'package.json'));
    cpSync(join(source, 'dist'), join(destination, 'dist'), { recursive: true });
    const sourceModules = join(source, 'node_modules'), targetModules = join(destination, 'node_modules');
    mkdirSync(targetModules);
    // Borrow only existing external dependency directories. Workspace packages
    // are the public-code copies above, never a writable link to the source graph.
    for (const entry of readdirSync(sourceModules)) {
      if (entry.startsWith('.') || entry === '@jambo-finance') continue;
      symlinkSync(realpathSync(join(sourceModules, entry)), join(targetModules, entry), 'dir');
    }
    assert.deepEqual(publicPackagePins(destination), pins[name]);
  }
  const checker = join(state, 'check-mail-worker.mjs');
  const checkerInput = fileURLToPath(new URL('../../infrastructure/check-mail-worker.mjs', import.meta.url));
  cpSync(checkerInput, checker); pins.checker = pin(checker);
  writeFileSync(join(state, 'package.json'), '{"type":"module"}');
  const preload = join(state, 'block-network.mjs'), trace = join(state, 'connection-attempts.json');
  writeFileSync(preload, `
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const counts = { fetch: 0, net: 0, tls: 0, http: 0, https: 0, dns: 0, childProcess: 0, privateFile: 0 };
const deny = kind => function () { counts[kind]++; throw new Error('Blocked synthetic external operation.'); };
const replace = (object, names, kind) => { for (const name of names) if (typeof object[name] === 'function') object[name] = deny(kind); };
globalThis.fetch = deny('fetch');
replace(net, ['connect', 'createConnection', 'createServer'], 'net');
replace(net.Socket.prototype, ['connect'], 'net'); replace(net.Server.prototype, ['listen'], 'net');
replace(tls, ['connect', 'createServer'], 'tls');
replace(http, ['request', 'get', 'createServer'], 'http'); replace(http.Agent.prototype, ['createConnection'], 'http');
replace(https, ['request', 'get', 'createServer'], 'https'); replace(https.Agent.prototype, ['createConnection'], 'https');
replace(dns, ['lookup', 'lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse'], 'dns');
replace(dns.promises, ['lookup', 'lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse'], 'dns');
for (const Resolver of [dns.Resolver, dns.promises.Resolver]) replace(Resolver.prototype, ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse'], 'dns');
replace(childProcess, ['exec', 'execFile', 'execSync', 'execFileSync', 'spawn', 'spawnSync', 'fork'], 'childProcess');
const privatePath = value => typeof value === 'string' && (value.startsWith('.env') || value.includes('/.env') ||
  ['web.env', 'worker.env', 'document-worker.env', 'document-worker-image.env'].some(name => value === name || value.endsWith('/' + name)));
for (const name of ['open', 'readFile', 'openSync', 'readFileSync', 'createReadStream']) {
  const original = fs[name]; fs[name] = function (path, ...args) { if (privatePath(path)) return deny('privateFile')(); return original.call(this, path, ...args); };
}
for (const name of ['open', 'readFile']) {
  const original = fs.promises[name]; fs.promises[name] = function (path, ...args) { if (privatePath(path)) return deny('privateFile')(); return original.call(this, path, ...args); };
}
syncBuiltinESMExports();
process.on('exit', () => fs.writeFileSync(process.env.JAMBO_REFERENCE_ATTEMPT_TRACE, JSON.stringify(counts)));
`);
  const blockerProof = spawnSync(process.execPath, ['--import', preload, '--input-type=module', '--eval', `
    import fs from 'node:fs'; import net from 'node:net'; import tls from 'node:tls'; import http from 'node:http';
    import https from 'node:https'; import dns from 'node:dns'; import childProcess from 'node:child_process';
    const calls = [() => fetch('https://blocked.invalid'), () => net.connect(1), () => tls.connect(1),
      () => http.get('http://blocked.invalid'), () => https.get('https://blocked.invalid'), () => dns.lookup('blocked.invalid'),
      () => childProcess.spawn('blocked-do-not-run'), () => fs.readFileSync('/.env.never-read')];
    for (const call of calls) { let stopped = false; try { call(); } catch { stopped = true; } if (!stopped) process.exitCode = 1; }
  `], { env: { JAMBO_REFERENCE_ATTEMPT_TRACE: trace }, encoding: 'utf8', timeout: 5000 });
  assert.equal(blockerProof.status, 0, blockerProof.error?.message); assert.equal(blockerProof.stdout + blockerProof.stderr, '');
  const blockerCounters = JSON.parse(readFileSync(trace, 'utf8'));
  assert.ok(Object.values(blockerCounters).every(value => value === 1), 'Every blocker must refuse before external work.');
  const pooler = 'ep-fixture-pooler.us-east-1.aws.neon.tech';
  const databaseUrl = 'postgresql://jambo_mail_worker:synthetic-worker-password@' + pooler + '/neondb?sslmode=verify-full';
  const referenceDatabaseUrl = 'postgresql://jambo_case_reference:synthetic-reference-password@' + pooler + '/neondb?sslmode=verify-full';
  const ordinary = { DATABASE_URL: databaseUrl, PUBLIC_APP_ORIGIN: 'https://jambofinance.com',
    MAIL_DELIVERY_KEY: Buffer.alloc(32, 7).toString('base64'), MAIL_WAKE_SOCKET_PATH: '/run/jambo-finance-mail/worker.sock',
    MAIL_POLL_SECONDS: '30', MAIL_WORKER_CONCURRENCY: '1', MAIL_SEND_STARTS_PER_SECOND: '1',
    ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email', ZEPTOMAIL_FROM_ADDRESS: 'accounts@jambofinance.com',
    ZEPTOMAIL_SEND_TOKEN: 'SYNTHETIC_SEND_TOKEN_NOT_REAL', STAFF_NOTICE_DELIVERY_ENABLED: 'false', STAFF_WEB_PUSH_ENABLED: 'false' };
  const credentials = { ZEPTOMAIL_REFERENCE_CLIENT_ID: 'synthetic.client-id', ZEPTOMAIL_REFERENCE_CLIENT_SECRET: 'synthetic.client-secret',
    ZEPTOMAIL_REFERENCE_REFRESH_TOKEN: 'synthetic.refresh-token' };
  const enabled = { ...credentials, ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY: 'fixture.account.agent',
    CASE_EMAIL_REFERENCE_CAPTURE_ENABLED: 'true', CASE_EMAIL_REFERENCE_DATABASE_URL: referenceDatabaseUrl,
    CASE_EMAIL_REFERENCE_CAPTURE_SINCE: '2026-11-20T00:00:00.000Z' };
  const cases = [
    ['credential preparation off', credentials, 0],
    ['explicit false only', { CASE_EMAIL_REFERENCE_CAPTURE_ENABLED: 'false' }, 0],
    ['full bundle disabled', { ...credentials, CASE_EMAIL_REFERENCE_CAPTURE_ENABLED: 'false' }, 0],
    ['full Agent while disabled', { ...credentials, ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY: 'fixture.account.agent' }, 0],
    ['enabled config-only', enabled, 0],
    ['optional valid Lark key', { ...credentials, CASE_LARK_IMAP_PASSWORD_BASE64: Buffer.from('synthetic Lark app password ').toString('base64') }, 0],
    ['no reference settings', {}, 1],
    ['ordinary polling invalid', { ...credentials, MAIL_POLL_SECONDS: '0' }, 1],
    ['enabled invalid Push', { ...credentials, STAFF_NOTICE_DELIVERY_ENABLED: 'true', STAFF_WEB_PUSH_ENABLED: 'true' }, 1],
  ];
  for (const key of Object.keys(credentials)) {
    const partial = { ...credentials }; delete partial[key]; cases.push(['partial bundle ' + key, partial, 1]);
    for (const [label, value] of [['empty', ''], ['padded', ' ' + credentials[key]], ['trailing padding', credentials[key] + ' '],
      ['control', credentials[key] + '\n'], ['oversized', 'a'.repeat(4097)], ['unsupported character', credentials[key] + '+']]) {
      cases.push([label + ' ' + key, { ...credentials, [key]: value }, 1]);
    }
  }
  for (const [label, value] of [['empty', ''], ['short UI Agent ID', '0123456789abcdef'], ['padded', 'fixture.account.agent '], ['oversized', 'a'.repeat(257)]]) {
    cases.push(['invalid Agent ' + label, { ...credentials, ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY: value }, 1]);
  }
  for (const value of ['', 'yes', 'True', '1', 'true ']) cases.push(['invalid enabled flag ' + JSON.stringify(value), { ...credentials, CASE_EMAIL_REFERENCE_CAPTURE_ENABLED: value }, 1]);
  for (const value of ['', '2026-02-30T00:00:00Z', '2026-11-20T00:00:00+00:00', '2026-11-20', ' 2026-11-20T00:00:00Z']) {
    cases.push(['invalid since ' + JSON.stringify(value), { ...credentials, CASE_EMAIL_REFERENCE_CAPTURE_SINCE: value }, 1]);
  }
  for (const key of ['ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY', 'CASE_EMAIL_REFERENCE_DATABASE_URL', 'CASE_EMAIL_REFERENCE_CAPTURE_SINCE']) {
    const incomplete = { ...enabled }; delete incomplete[key]; cases.push(['enabled missing ' + key, incomplete, 1]);
  }
  for (const [label, value] of [
    ['same role', referenceDatabaseUrl.replace('jambo_case_reference:', 'jambo_mail_worker:')],
    ['wrong host', referenceDatabaseUrl.replace(pooler, 'ep-other-pooler.us-east-1.aws.neon.tech')],
    ['wrong database', referenceDatabaseUrl.replace('/neondb?', '/otherdb?')],
    ['wrong port', referenceDatabaseUrl.replace('/neondb?', ':5433/neondb?')],
    ['missing TLS mode', referenceDatabaseUrl.replace('?sslmode=verify-full', '')],
    ['require TLS only', referenceDatabaseUrl.replace('verify-full', 'require')],
    ['insecure TLS', referenceDatabaseUrl.replace('verify-full', 'disable')],
    ['duplicate TLS', referenceDatabaseUrl + '&sslmode=verify-full'],
    ['unknown option', referenceDatabaseUrl + '&application_name=fixture'],
    ['padded', ' ' + referenceDatabaseUrl],
    ['URL fragment', referenceDatabaseUrl + '#fragment'],
  ]) {
    cases.push(['database rejected when off: ' + label, { ...credentials, CASE_EMAIL_REFERENCE_DATABASE_URL: value }, 1]);
    cases.push(['database rejected when enabled: ' + label, { ...enabled, CASE_EMAIL_REFERENCE_DATABASE_URL: value }, 1]);
  }
  const results = [];
  for (const [name, reference, expected] of cases) {
    rmSync(trace, { force: true });
    const child = spawnSync(process.execPath, ['--import', preload, checker, 'case-reference-config'], {
      env: { ...ordinary, ...reference, JAMBO_REFERENCE_ATTEMPT_TRACE: trace }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(child.error, undefined, name);
    assert.equal(child.stdout + child.stderr, '', name + ' must not display any supplied value');
    assert.ok(existsSync(trace), name + ' must record blocker counters');
    const attempts = JSON.parse(readFileSync(trace, 'utf8'));
    assert.ok(Object.values(attempts).every(value => value === 0), name + ' attempted an external operation');
    results.push({ name, expected, actual: child.status, silent: true, attempts });
  }
  // Pin all copied public package bytes and prove the source snapshot stayed
  // unchanged during the one-shot copy; no private settings file is traversed.
  for (const name of ['settings.js', 'zeptomail-reference.js']) {
    assert.equal(pin(join(graph, 'apps', 'worker', 'dist', name)), pins['worker/' + name], name + ' source changed during check');
  }
  for (const name of ['mail', 'case-mailbox']) assert.deepEqual(publicPackagePins(join(graph, 'packages', name)), pins[name], name + ' public source changed during check');
  const report = { blockerSelfTest: blockerCounters, tests: results.length, failures: results.filter(result => result.actual !== result.expected), pins, results };
  const resultPath = process.env.JAMBO_CASE_REFERENCE_CONFIG_RESULT;
  if (resultPath) { assert.ok(isAbsolute(resultPath)); writeFileSync(resultPath, JSON.stringify(report, null, 2) + '\n'); }
  assert.equal(report.failures.length, 0, report.failures.map(({ name, expected, actual }) => ({ name, expected, actual })));
});


test('Owner runtime setting presence report stays read-only and never displays values on native Linux', {
  skip: !process.env.JAMBO_RUNTIME_PRESENCE_IMAGE, timeout: 300_000,
}, async t => {
  const image = process.env.JAMBO_RUNTIME_PRESENCE_IMAGE;
  assert.match(image, /^sha256:[0-9a-f]{64}$/);
  const socketPath = process.platform === 'darwin' ? join(homedir(), '.docker', 'run', 'docker.sock') : '/var/run/docker.sock';
  assert.ok(lstatSync(socketPath).isSocket(), 'Use only the explicitly local Docker socket.');
  const dockerBinary = process.platform === 'darwin' ? '/usr/local/bin/docker' : '/usr/bin/docker';
  const guide = readFileSync(new URL('./README.md', import.meta.url), 'utf8');
  const section = guide.slice(guide.indexOf('### Read-only production settings presence'));
  const fence = "sudo -H /usr/bin/env -i /bin/bash -p <<'PRESENCE'\n";
  assert.ok(section.includes(fence), 'The owning guide must contain its selected public command.');
  const command = section.slice(section.indexOf(fence) + fence.length).split('\nPRESENCE\n')[0] + '\n';
  const digest = value => createHash('sha256').update(value).digest('hex');
  const state = mkdtempSync(join(realpathSync(tmpdir()), 'jambo-presence-native-'));
  const dockerConfig = join(state, 'docker-config'); mkdirSync(dockerConfig, { mode: 0o700 });
  writeFileSync(join(dockerConfig, 'config.json'), '{}\n');
  const id = randomUUID().replaceAll('-', '').slice(0, 16), container = 'jambo-env-presence-' + id;
  const support = '/root/jambo-env-presence', file = '/etc/jambo-finance/runtime/worker.env';
  const webFile = '/etc/jambo-finance/runtime/web.env', lock = '/run/lock/jambo-finance-deploy.lock';
  const stopOutput = 'STOP: runtime presence check failed; no values displayed.\n';
  const referenceKeys = ['ZEPTOMAIL_REFERENCE_CLIENT_ID', 'ZEPTOMAIL_REFERENCE_CLIENT_SECRET',
    'ZEPTOMAIL_REFERENCE_REFRESH_TOKEN', 'ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY',
    'CASE_EMAIL_REFERENCE_CAPTURE_ENABLED', 'CASE_EMAIL_REFERENCE_DATABASE_URL', 'CASE_EMAIL_REFERENCE_CAPTURE_SINCE'];
  const larkKey = 'CASE_LARK_IMAP_PASSWORD_BASE64';
  const producerKeys = ['CASE_SUPPORT_QUEUE_NOTICE_ENABLED', 'GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED'];
  const secret = 'ENV_PRESENCE_PRIVATE_SYNTHETIC_MARKER_$"_not_a_real_secret';
  const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
  let created = false, completed = false;
  const scenarios = [], fixture = { container, image, network: 'none', noHostBinds: true, noDatabaseStartup: true };
  function docker(args, input) {
    return spawnSync(dockerBinary, ['--config', dockerConfig, '--host', 'unix://' + socketPath, ...args], {
      input, encoding: 'utf8', timeout: 30_000, maxBuffer: 2 ** 20,
      env: { HOME: state, PATH: '/usr/local/bin:/usr/bin:/bin', LC_ALL: 'C' },
    });
  }
  function good(result, reason) { assert.equal(result.error, undefined, reason); assert.ok(result.status === 0, reason); return result.stdout; }
  const run = (source, input) => good(docker(['exec', '-i', container, '/bin/bash', '-p', '-c', source], input), 'Synthetic fixture operation failed.');
  function copy(contents, destination, mode = '0600') {
    run('cat > ' + quote(destination) + ' && chmod ' + mode + ' ' + quote(destination), contents);
  }
  function reset(workerContents = '', webContents = '') {
    run(`set -e
      rm -f /usr/sbin/stat
      if [[ -f ${support}/holder.pid ]]; then kill "$(cat ${support}/holder.pid)" 2>/dev/null || true; fi
      chown 0:0 /etc /run; chmod 0755 /etc /run
      rm -rf /etc/jambo-finance /run/lock ${support}
      mkdir -p /etc/jambo-finance/runtime /run/lock ${support}
      chown 0:0 /etc/jambo-finance /etc/jambo-finance/runtime /run/lock ${support}
      chmod 0700 /etc/jambo-finance /etc/jambo-finance/runtime ${support}; chmod 0755 /run/lock
      touch ${lock}; chmod 0600 ${lock}`);
    copy(workerContents, file); copy(webContents, webFile);
  }
  function snapshot() {
    return run(`set -e
      for tree in /etc/jambo-finance /run/lock ${support}; do
        if [[ -e $tree || -L $tree ]]; then
          find "$tree" -printf '%p %y %u:%g:%m:%n:%i:%s:%T@ %l\\n' | sort
          while IFS= read -r -d '' item; do sha256sum -- "$item"; done < <(find "$tree" -type f -print0 | sort -z)
        fi
      done
      /usr/bin/stat -c '%n %u:%g:%a:%i:%Y' /etc /run`);
  }
  function report({ web = {}, worker = {}, producer = {}, capture = 'ABSENT_DEFAULT_OFF', importReview = false } = {}) {
    const lines = [];
    for (const key of referenceKeys) lines.push('WEB.' + key + '=' + (web[key] ?? 'MISSING'));
    for (const key of producerKeys) lines.push('WEB.' + key + '=' + (producer[key] ?? 'ABSENT_DEFAULT_OFF'));
    for (const key of [...referenceKeys, larkKey]) lines.push('WORKER.' + key + '=' + (worker[key] ?? 'MISSING'));
    lines.push('WORKER.CASE_EMAIL_REFERENCE_CAPTURE_ENABLED_FLAG=' + capture);
    if (importReview) lines.push('IMPORT_LIKE_SETTINGS=REVIEW_REQUIRED');
    lines.push('LIVE_IMPORT_RUNTIME=NOT_ATTESTED'); return lines.join('\n') + '\n';
  }
  function cleanupOwnedFixture(call) {
    const absent = (kind, filter) => {
      const result = call([kind, 'ls', '--quiet', ...(kind === 'container' ? ['--all'] : []), '--filter', filter]);
      assert.ok(!result.error && result.status === 0 && result.stdout.trim() === '', 'Owned fixture absence could not be verified.');
    };
    const inspected = call(['inspect', '--format', '{{json .Config.Labels}}', container]);
    assert.equal(inspected.error, undefined, 'Owned fixture inspection failed.');
    if (inspected.status !== 0) {
      absent('container', 'name=^/' + container + '$');
      return { containerRemoved: false, containerAbsent: true, volumes: [] };
    }
    const labels = JSON.parse(inspected.stdout);
    assert.equal(labels['com.jambo-finance.fixture'], 'env-presence-' + id, 'Refuse cleanup of a container with another fixture label.');
    const mountsResult = call(['inspect', '--format', '{{json .Mounts}}', container]);
    assert.ok(!mountsResult.error && mountsResult.status === 0, 'Owned fixture mount inspection failed.');
    const mounts = JSON.parse(mountsResult.stdout);
    assert.ok(Array.isArray(mounts) && mounts.every(mount => mount.Type === 'volume' && /^[0-9a-f]{64}$/.test(mount.Name)),
      'Only this fixture anonymous volumes may be removed.');
    const ownedVolumes = mounts.map(mount => mount.Name);
    const removed = call(['rm', '--force', '--volumes', container]);
    assert.ok(!removed.error && removed.status === 0, 'Owned native fixture removal failed.');
    absent('container', 'name=^/' + container + '$');
    for (const volume of ownedVolumes) absent('volume', 'name=' + volume);
    return { containerRemoved: true, containerAbsent: true, volumes: ownedVolumes };
  }
  // A failed `docker run` can leave a created container behind. Exercise the
  // exact cleanup function with bounded synthetic Docker responses before use.
  const cleanupChecks = [];
  t.after(() => {
    let cleanupError, cleanupResult;
    try { cleanupResult = cleanupOwnedFixture(docker); }
    catch (error) { cleanupError = error; }
    rmSync(state, { recursive: true, force: true });
    if (process.env.JAMBO_RUNTIME_PRESENCE_RESULT) {
      const resultPath = process.env.JAMBO_RUNTIME_PRESENCE_RESULT; assert.ok(isAbsolute(resultPath));
      writeFileSync(resultPath, JSON.stringify({
        status: !completed || cleanupError || scenarios.some(row => !row.passed) ? 'FAIL' : 'PASS', commandSha256: digest(command),
        node: process.version, fixture, scenarios, cases: scenarios.length, completed, createdReported: created, cleanupChecks,
        cleanup: { containerRemoved: cleanupResult?.containerRemoved ?? false, containerAbsent: cleanupResult?.containerAbsent ?? false,
          anonymousVolumesRemoved: cleanupResult?.volumes.length ?? 0, hostFixtureRemoved: !existsSync(state), failed: !!cleanupError },
        limits: ['Synthetic native Linux filesystem only; no VPS or actual settings file accessed.',
          'File bytes, ownership, modes, link targets/counts, inodes, sizes, mtimes and inventory compared; access time is outside this comparison.',
          'Fixture-only stat failure/size mismatch models an I/O or partial-read error; no actual filesystem EIO was induced.',
          'One labeled race temporarily renames the owned empty file after stat; real guarded-open refusal is checked, then the same inode is restored. Its harness mutation is excluded from unchanged-metadata claims.',
          'Presence/structural checks only; no credential semantics, runtime allowlist, image support, live import status, database or provider claim.'],
      }, null, 2) + '\n');
    }
    if (cleanupError) throw cleanupError;
  });
  for (const mode of ['absent', 'partial-create', 'wrong-label']) {
    const calls = [];
    const fakeDocker = args => {
      calls.push(args);
      if (args[0] === 'inspect' && args[2] === '{{json .Config.Labels}}') {
        if (mode === 'absent') return { status: 1, stdout: '', stderr: '' };
        return { status: 0, stdout: JSON.stringify({ 'com.jambo-finance.fixture': mode === 'wrong-label' ? 'another-fixture' : 'env-presence-' + id }), stderr: '' };
      }
      if (args[0] === 'inspect') return { status: 0, stdout: JSON.stringify([{ Type: 'volume', Name: 'a'.repeat(64) }]), stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    };
    if (mode === 'wrong-label') {
      assert.throws(() => cleanupOwnedFixture(fakeDocker)); assert.ok(calls.every(args => args[0] !== 'rm'));
    } else {
      const result = cleanupOwnedFixture(fakeDocker);
      assert.ok(result.containerAbsent); assert.equal(result.containerRemoved, mode === 'partial-create');
      assert.equal(calls.some(args => args[0] === 'rm'), mode === 'partial-create');
      if (mode === 'partial-create') assert.ok(calls.some(args => args[0] === 'volume' && args.includes('name=' + 'a'.repeat(64))));
    }
    cleanupChecks.push({ name: mode, passed: true });
  }
  const cached = docker(['image', 'inspect', image, '--format', '{{.Id}}']);
  assert.ok(cached.status === 0 && cached.stdout.trim() === image, 'The explicitly selected image must already be cached.');
  good(docker(['run', '--detach', '--pull', 'never', '--network', 'none', '--name', container,
    '--label', 'com.jambo-finance.fixture=env-presence-' + id, '--entrypoint', '/bin/bash', image, '-p', '-c', 'exec sleep infinity']), 'Owned network-disabled fixture creation failed.');
  created = true;
  const nativeMetadata = JSON.parse(good(docker(['inspect', '--format', '{{json .HostConfig}}', container]), 'Fixture metadata check failed.'));
  assert.equal(nativeMetadata.NetworkMode, 'none'); assert.equal(nativeMetadata.Binds, null);
  const mountMetadata = JSON.parse(good(docker(['inspect', '--format', '{{json .Mounts}}', container]), 'Fixture mount check failed.'));
  assert.ok(mountMetadata.every(mount => mount.Type === 'volume'), 'Fixture may not bind host paths.');
  fixture.anonymousVolumes = mountMetadata.map(mount => mount.Name);
  assert.equal(run('id -u; uname -s').trim(), '0\nLinux');
  run('for tool in stat flock sha256sum find sort; do command -v "$tool" >/dev/null || exit 1; done; test ! -e /usr/sbin/stat');
  const cases = [{ name: 'empty protected files', expected: report() },
    { name: 'comments and unrelated literal values', worker: '# synthetic only\nARBITRARY_PRIVATE_KEY=' + secret + '\n', expected: report() },
    { name: 'unknown import-like key requires review without its name', worker: 'PRIVATE_ARBITRARY_IMPORT_KEY=' + secret + '\n', expected: report({ importReview: true }) },
    { name: 'unknown Web import-like key requires review without its name', web: 'PRIVATE_ARBITRARY_IMPORT_KEY=' + secret + '\n', expected: report({ importReview: true }) },
    { name: 'Lark credential is presence only', worker: larkKey + '=not-canonical-base64-just-presence\n', expected: report({ worker: { [larkKey]: 'PRESENT' } }) },
  ];
  for (const key of referenceKeys) {
    for (const [label, value, state] of [['nonempty', secret, 'PRESENT'], ['empty', '', 'EMPTY'], ['duplicate', secret + '\n' + key + '=' + secret, 'DUPLICATE']]) {
      cases.push({ name: key + ' ' + label, worker: key + '=' + value + '\n', expected: report({ worker: { [key]: state },
        capture: key === 'CASE_EMAIL_REFERENCE_CAPTURE_ENABLED' ? (label === 'duplicate' ? 'DUPLICATE' : 'INVALID') : 'ABSENT_DEFAULT_OFF' }) });
    }
    cases.push({ name: key + ' is reported as misplaced in Web', web: key + '=' + secret + '\n', expected: report({ web: { [key]: 'PRESENT' } }) });
  }
  for (const [value, state] of [['false', 'FALSE'], ['true', 'TRUE'], ['', 'INVALID'], ['yes', 'INVALID']]) {
    cases.push({ name: 'capture flag ' + state + '-' + value, worker: 'CASE_EMAIL_REFERENCE_CAPTURE_ENABLED=' + value + '\n',
      expected: report({ worker: { CASE_EMAIL_REFERENCE_CAPTURE_ENABLED: value ? 'PRESENT' : 'EMPTY' }, capture: state }) });
    for (const key of producerKeys) cases.push({ name: key + ' flag ' + state + '-' + value, web: key + '=' + value + '\n', expected: report({ producer: { [key]: state } }) });
  }
  for (const key of producerKeys) cases.push({ name: key + ' duplicate flag', web: key + '=true\n' + key + '=false\n', expected: report({ producer: { [key]: 'DUPLICATE' } }) });
  cases.push({ name: 'partial bundle is reported without semantic PASS', worker: 'ZEPTOMAIL_REFERENCE_CLIENT_ID=' + secret + '\n', expected: report({ worker: { ZEPTOMAIL_REFERENCE_CLIENT_ID: 'PRESENT' } }) },
    { name: 'literal dollars quotes and substitution are not evaluated', worker: 'ZEPTOMAIL_REFERENCE_CLIENT_SECRET=$(touch ' + support + '/must-not-exist) "literal" $HOME\n', expected: report({ worker: { ZEPTOMAIL_REFERENCE_CLIENT_SECRET: 'PRESENT' } }) },
    { name: 'no final newline', worker: 'ZEPTOMAIL_REFERENCE_CLIENT_ID=' + secret, expected: report({ worker: { ZEPTOMAIL_REFERENCE_CLIENT_ID: 'PRESENT' } }) },
    { name: 'maximum bounded file', worker: '#' + 'x'.repeat(65533) + '\n', expected: report() },
    { name: 'sticky root lock directory', mutate: 'chmod 1777 /run/lock', expected: report() });
  for (const [name, mutation] of [
    ['worker mode', `chmod 0644 ${file}`], ['Web mode', `chmod 0644 ${webFile}`],
    ['worker owner', `chown 65534:65534 ${file}`], ['Web owner', `chown 65534:65534 ${webFile}`],
    ['worker symlink', `mv ${file} ${support}/actual.env; ln -s ${support}/actual.env ${file}`],
    ['Web symlink', `mv ${webFile} ${support}/actual.env; ln -s ${support}/actual.env ${webFile}`],
    ['worker hardlink', `ln ${file} ${support}/linked.env`], ['Web hardlink', `ln ${webFile} ${support}/linked.env`],
    ['runtime parent mode', 'chmod 0755 /etc/jambo-finance/runtime'], ['runtime parent owner', 'chown 65534:65534 /etc/jambo-finance/runtime'],
    ['runtime parent symlink', `mv /etc/jambo-finance/runtime ${support}/actual-runtime; ln -s ${support}/actual-runtime /etc/jambo-finance/runtime`],
    ['unsafe etc ancestor', 'chmod 0777 /etc'], ['unsafe jambo ancestor', 'chmod 0777 /etc/jambo-finance'],
    ['linked jambo ancestor', `mv /etc/jambo-finance ${support}/actual-jambo; ln -s ${support}/actual-jambo /etc/jambo-finance`],
    ['unsafe run ancestor', 'chmod 0777 /run'], ['unsafe lock directory', 'chmod 0777 /run/lock'],
    ['non-root sticky lock directory', 'chmod 1777 /run/lock; chown 65534:65534 /run/lock'],
    ['linked lock directory', `mv /run/lock ${support}/actual-lock; ln -s ${support}/actual-lock /run/lock`],
    ['missing lock', `rm ${lock}`], ['unsafe lock', `chmod 0666 ${lock}`], ['non-root lock', `chown 65534:65534 ${lock}`],
    ['linked lock', `mv ${lock} ${support}/actual.lock; ln -s ${support}/actual.lock ${lock}`], ['hard-linked lock', `ln ${lock} ${support}/linked.lock`],
    ['missing Web file', `rm ${webFile}`], ['missing worker file', `rm ${file}`],
  ]) cases.push({ name, mutate: mutation });
  for (const [name, contents] of [['exact file bound', '#' + 'x'.repeat(65534) + '\n'], ['oversized', '#' + 'x'.repeat(65535) + '\n'],
    ['NUL', 'X=' + secret + '\0\n'], ['control', 'X=' + secret + '\r\n'], ['control in comment', '# ' + secret + '\t\n'],
    ['malformed literal line', 'export PRIVATE_ARBITRARY_KEY=' + secret + '\n'], ['malformed key', 'lowercase=' + secret + '\n']]) {
    cases.push({ name: 'worker ' + name, worker: contents });
    cases.push({ name: 'Web ' + name + ' causes no partial output', web: contents, worker: 'ZEPTOMAIL_REFERENCE_CLIENT_ID=' + secret + '\n' });
  }
  cases.push({ name: 'metadata read error', statFault: 'if [[ $2 == %s ]]; then printf "SYNTHETIC_PRIVATE_TOOL_ERROR\\n" >&2; exit 74; fi' },
    { name: 'malformed metadata', statFault: 'if [[ $2 == %s ]]; then printf "not-a-size\\n"; exit 0; fi' },
    { name: 'partial-read size mismatch', statFault: 'if [[ $2 == %s ]]; then actual=$(/usr/bin/stat "$@"); printf "%s\\n" "$((actual+1))"; exit 0; fi' },
    { name: 'empty file removed between size stat and open', modeledConcurrentRemoval: true,
      statFault: `if [[ $2 == %s && $4 == ${file} ]]; then size=$(/usr/bin/stat "$@"); mv -- ${file} ${support}/empty-hidden.env; printf '%s\\n' "$size"; exit 0; fi` },
    { name: 'exclusive lock held', lockHeld: true }, { name: 'non-root command invocation', user: '65534' });
  for (const entry of cases) await t.test(entry.name, () => {
    reset(entry.worker ?? '', entry.web ?? '');
    if (entry.mutate) run('set -e; ' + entry.mutate);
    if (entry.statFault) copy('#!/bin/bash -p\n' + entry.statFault + '\nexec /usr/bin/stat "$@"\n', '/usr/sbin/stat', '0700');
    if (entry.lockHeld) {
      good(docker(['exec', '--detach', container, '/bin/bash', '-p', '-c', `echo $$ > ${support}/holder.pid; exec 8< ${lock}; flock -xn 8; touch ${support}/held; exec sleep 120`]), 'Owned lock holder failed.');
      run(`for attempt in {1..40}; do [[ ! -f ${support}/held ]] || exit 0; sleep 0.05; done; exit 1`);
    }
    const before = snapshot();
    const originalInode = entry.modeledConcurrentRemoval ? run(`/usr/bin/stat -c '%i' -- ${file}`).trim() : null;
    const args = ['exec', '-i']; if (entry.user) args.push('--user', entry.user);
    const result = docker([...args, container, '/usr/bin/env', '-i', '/bin/bash', '-p'], command);
    let restoredSameInode = null;
    if (entry.modeledConcurrentRemoval) {
      // The harness deliberately removes the empty file between stat and open.
      // Restore that same owned inode without concealing changed directory mtimes.
      run(`mv -- ${support}/empty-hidden.env ${file}`);
      restoredSameInode = run(`/usr/bin/stat -c '%i' -- ${file}`).trim() === originalInode;
    }
    const after = snapshot(), expected = entry.expected !== undefined;
    const immutable = before === after;
    const allowedRace = entry.modeledConcurrentRemoval && !expected && restoredSameInode;
    const passed = !result.error && result.status === (expected ? 0 : 1)
      && result.stdout === (entry.expected ?? '') && result.stderr === (expected ? '' : stopOutput) && (immutable || allowedRace);
    scenarios.push({ name: entry.name, passed, expected: expected ? 'REPORT' : 'STOP', status: result.status,
      fixedOutputOnly: result.stdout === (entry.expected ?? '') && result.stderr === (expected ? '' : stopOutput),
      bytesAndMetadataUnchanged: immutable, modeledConcurrentRemoval: entry.modeledConcurrentRemoval ?? false,
      fixtureMutationByHarness: entry.modeledConcurrentRemoval ?? false, restoredSameInode,
      beforeSha256: digest(before), afterSha256: digest(after) });
    assert.ok(passed, 'Native presence-report scenario failed; no supplied values displayed.');
    assert.ok(!result.stdout.includes(secret) && !result.stderr.includes(secret), 'A synthetic private marker escaped.');
    assert.ok(!result.stdout.includes('PRIVATE_ARBITRARY') && !result.stderr.includes('PRIVATE_ARBITRARY'), 'An arbitrary key name escaped.');
  });
  completed = true;
});

test('Public transfer browser timings', {
  skip: process.env.JAMBO_TEST_SECTION !== 'transfer-browser',
}, async t => {
  // Resolve tools only for an explicitly selected live run. CI needs no browser installation.
  const { createRequire } = await import('node:module');
  const toolRoot = process.env.JAMBO_BROWSER_TOOL_ROOT;
  const require = createRequire(toolRoot ? join(realpathSync(toolRoot), 'package.json') : import.meta.url);
  const puppeteer = require('puppeteer-core');
  const output = fileURLToPath(new URL('../../docs/output/.tmp/', import.meta.url));
  mkdirSync(output, { recursive: true });
  const userDataDir = mkdtempSync(join(output, 'public-edge-chrome-'));
  let browser;
  try {
    browser = await puppeteer.launch({
      ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
      headless: true, pipe: true, userDataDir,
      defaultViewport: { width: 1365, height: 768, deviceScaleFactor: 1 },
      args: ['--disable-background-networking', '--disable-extensions', '--lang=en-US'],
    });
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', request => {
      const action = ['GET', 'HEAD'].includes(request.method()) ? request.continue() : request.abort();
      action.catch(() => {}); // A navigation may dispose of an in-flight request.
    });
    t.diagnostic(JSON.stringify({ startedAt: new Date().toISOString(), browser: await browser.version(),
      puppeteer: require('puppeteer-core/package.json').version, viewport: '1365x768@1', locale: 'en-US' }));

    for (const [url, link] of [
      ['https://jambofinance.com/en', '/en/register'],
      ['https://jambofinance.com/sw', '/sw/register'],
      ['https://codexchristi.org/', '/podcasts'],
      ['https://codexchristi.shop/', '/shop/cart'],
    ]) {
      await t.test(url, async flow => {
        const times = [], failures = [];
        for (let attempt = 0; attempt <= 20; attempt++) {
          await page.goto('about:blank');
          const started = performance.now();
          try {
            const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 12_000 });
            assert.equal(response?.status(), 200);
            assert.ok(response.headers()['cf-ray'], 'Cloudflare must serve the page');
            assert.equal(page.url(), url);
            await page.waitForFunction(href => [...document.querySelectorAll('a')].some(anchor => {
              if (anchor.getAttribute('href') !== href || anchor.closest('[hidden],[inert]')) return false;
              const rect = anchor.getBoundingClientRect(), style = getComputedStyle(anchor);
              return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight
                && style.visibility === 'visible' && style.display !== 'none';
            }), { timeout: 6_000 }, link);
            await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
            if (attempt > 0) times.push(Math.round(performance.now() - started));
          } catch (error) {
            if (attempt === 0) throw new Error('Untimed warm-up failed', { cause: error });
            failures.push({ attempt, elapsedMs: Math.round(performance.now() - started), reason: error.message });
          }
        }
        const sorted = times.toSorted((a, b) => a - b);
        const percentile = fraction => sorted[Math.ceil(sorted.length * fraction) - 1] ?? null;
        flow.diagnostic(JSON.stringify({ attempts: times.length + failures.length, failures,
          successfulMs: { median: percentile(0.5), p95: percentile(0.95), max: sorted.at(-1) ?? null } }));
        assert.equal(failures.length, 0, 'A timed navigation failed');
        assert.ok(percentile(0.95) < 2_000, 'Warm navigation p95 must stay below two seconds');
      });
    }
  } finally {
    try { await browser?.close(); }
    finally { rmSync(userDataDir, { recursive: true, force: true }); }
  }
});
