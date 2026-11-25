import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createECDH, createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test, { describe } from 'node:test';
import { checkReadiness, validateRuntime } from '../../apps/web/scripts/check-runtime.mjs';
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
const script = fileURLToPath(new URL('../../apps/web/scripts/check-runtime.mjs', import.meta.url));

function fixture({ failAt, row = {}, tls = true, closeFails = false, caseAlertSchema = false } = {}) {
  const calls = [];
  let options;
  let errorHandler;
  const client = {
    ssl: { rejectUnauthorized: true },
    connection: { stream: { encrypted: tls, authorized: tls } },
    on(event, handler) { assert.equal(event, 'error'); errorHandler = handler; },
    async connect() { calls.push('CONNECT'); if (failAt === 'CONNECT') throw new Error(marker); },
    async query(sql) {
      const name = sql.startsWith('SELECT current_database') ? 'IDENTITY'
        : sql.includes('pg_catalog.pg_constraint') ? 'CASE_ALERT_SCHEMA' : sql;
      calls.push(name);
      if (failAt === name) throw new Error(marker);
      if (failAt === 'IDLE_ERROR' && name === 'SELECT 1 AS ready') errorHandler(new Error(marker));
      if (name === 'SELECT 1 AS ready') return { rows: [{ ready: 1 }] };
      if (name === 'CASE_ALERT_SCHEMA') return { rows: [{ ready: caseAlertSchema }] };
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

test('minimal config is valid but makes no network/readiness claim', () => {
  const result = validateRuntime(valid());
  assert.equal(result.checks.staffClaimGate, true);
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'config');
  assert.equal(result.checks.databaseConnection, undefined);
  assert.match(result.limits.join(' '), /do not prove/);
  assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER|fixture_runtime|ep-fixture/);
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
  const functions = ['value', 'release_path', 'pointer', 'set_pointer', 'check_runtime_file',
    'has_runtime', 'has_worker', 'has_case_reference_settings', 'check_mail_pair', 'check_staff_pair', 'staff_profile', 'release_staff_profile',
    'release_mail_transport', 'check_saved_runtime', 'runtime_check', 'staff_worker_config', 'check_staff_transition', 'start_release',
    'stop_interrupted_web', 'finish_staff_rollback', 'recover_pending'].map(name => {
    const signature = name + '() {';
    const start = deploy.indexOf(signature);
    assert.notEqual(start, -1, name);
    const end = deploy.indexOf('\n}', start);
    return deploy.slice(start, end < 0 ? undefined : end + 2).split('\n')
      .slice(0, name === 'value' || name === 'has_worker' ? 1 : undefined).join('\n');
  }).join('\n');

  const shared = 'PUBLIC_APP_ORIGIN=https://jambofinance.com\nMAIL_DELIVERY_KEY=' + Buffer.alloc(32, 7).toString('base64') + '\n';
  const legacy = 'AWS_REGION=us-east-2\nSES_FROM_ADDRESS=accounts@jambofinance.com\nSES_CONFIGURATION_SET=fixture\n';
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
    workerMail = transport === 'ses' ? legacy + 'AWS_ACCESS_KEY_ID=fixture\nAWS_SECRET_ACCESS_KEY=fixture\n' : zeptomail,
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
# These disposable fixtures exercise provider decisions without host root access.
mv() { [ "$1" = '-Tf' ] || return 1; node --input-type=module -e 'import { renameSync } from "node:fs"; renameSync(process.argv[1], process.argv[2]);' "$2" "$3"; }
stat() {
  if [[ $2 == %a ]]; then printf '700\n';
  elif [[ $4 == *.env ]]; then printf '0 600\n'; else printf '0 700\n'; fi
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
  local mode argument prior='' has_stdin_file=false override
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
    readiness)
      printf '{"ok":true,"checks":{"staffClaimGate":true,"caseAlertSchema":%s,"guidedIntakeSchema":%s,"guidedIntakePrivileges":%s}}\n' \
        "$WEB_CASE_SCHEMA_CHECK" "$GUIDED_SCHEMA_CHECK" "$GUIDED_PRIVILEGES_CHECK" ;;
    staff-config) [[ $STAFF_CONFIG_CAPABILITY == true ]] ;;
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
      const directory = snapshot(state, transport + '-lark', transport);
      const workerFile = join(directory, 'worker.env'), webFile = join(directory, 'web.env');
      const savedWorker = readFileSync(workerFile, 'utf8'), savedWeb = readFileSync(webFile, 'utf8');
      writeFileSync(workerFile, savedWorker + larkLine(larkEncoded));
      const accepted = run(state, 'check_saved_runtime "$1"', directory);
      assert.equal(accepted.status, 0, accepted.stderr); assert.equal(accepted.stdout + accepted.stderr, '');
      for (const [name, workerExtra, webExtra] of [
        ['Web credential', '', larkLine(larkEncoded)],
        ['raw password', 'CASE_LARK_IMAP_PASSWORD=' + larkPassword + '\n', ''],
        ['unknown key', 'CASE_LARK_IMAP_PASSWORD_BASE64_UNKNOWN=' + larkEncoded + '\n', ''],
        ['duplicate credential', larkLine(larkEncoded) + larkLine(larkEncoded), ''],
      ]) {
        writeFileSync(workerFile, savedWorker + workerExtra); writeFileSync(webFile, savedWeb + webExtra);
        const result = run(state, 'check_saved_runtime "$1"', directory);
        assert.equal(result.status, 1, name); quietLarkResult(result);
      }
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
    for (const [index, key] of referenceKeys.entries()) {
      const line = key + '=' + (key === 'CASE_EMAIL_REFERENCE_CAPTURE_ENABLED' ? 'false' : 'SYNTHETIC_REFERENCE_VALUE') + '\n';
      for (const [scope, transport] of [['web', 'zeptomail'], ['worker', 'ses']]) {
        const directory = snapshot(state, 'reference-scope-' + index + '-' + scope, transport,
          scope === 'web' ? { webMail: zeptomail + line }
            : { workerMail: legacy + 'AWS_ACCESS_KEY_ID=fixture\nAWS_SECRET_ACCESS_KEY=fixture\n' + line });
        const result = run(state, 'check_saved_runtime "$1"', directory);
        assert.equal(result.status, 1, key + ':' + scope); quietLarkResult(result);
      }
    }
    for (const [index, extra] of [
      referenceCredentials + 'ZEPTOMAIL_REFERENCE_CLIENT_ID=SYNTHETIC_REFERENCE_DUPLICATE\n',
      'ZEPTOMAIL_REFERENCE_REFRESH_TOKEN_UNKNOWN=SYNTHETIC_REFERENCE_UNKNOWN\n',
      'CASE_EMAIL_REFERENCE_CAPTURE_ENABLED=\n', 'CASE_EMAIL_REFERENCE_CAPTURE_ENABLED=yes\n',
      'CASE_EMAIL_REFERENCE_CAPTURE_ENABLED=True\n', 'CASE_EMAIL_REFERENCE_CAPTURE_ENABLED=1\n',
    ].entries()) {
      const directory = snapshot(state, 'reference-invalid-' + index, 'zeptomail', { workerMail: zeptomail + extra });
      const result = run(state, 'check_saved_runtime "$1"', directory);
      assert.equal(result.status, 1); quietLarkResult(result);
    }
  });

  test('each present reference key forces the image check even when disabled or incomplete', t => {
    const state = fixture(t);
    for (const [index, key] of referenceKeys.entries()) {
      const value = key === 'CASE_EMAIL_REFERENCE_CAPTURE_ENABLED' ? 'false' : '';
      const directory = snapshot(state, 'reference-present-' + index, 'zeptomail', {
        workerMail: zeptomail + key + '=' + value + '\n',
      });
      const result = run(state, 'check_saved_runtime "$1" && staff_worker_config "$1"', directory);
      assert.equal(result.status, 1, key); quietLarkResult(result);
      assert.equal(preflightTrace(state).split('\n').filter(Boolean).at(-1), 'reference-present-' + index + ':case-reference-config');
      assert.doesNotMatch(result.stdout, /compose .* up/);
    }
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
      for (const [config, ready, image, expected] of [
        [false, true, supportedImage, 1], [true, false, supportedImage, 1],
        [true, true, digest('worker', 'd'), 1], [true, true, supportedImage, 0],
      ]) {
        writeFileSync(join(state, 'preflight-trace'), '');
        const result = run(state,
          `CASE_ALERT_CAPABILITY=true CASE_REFERENCE_CAPABILITY=${config} CASE_REFERENCE_READY=${ready} CASE_REFERENCE_SUPPORTED_IMAGE="$2" REFERENCE_IMAGE_MUST_BE_ENSURED=true start_release "$1"`,
          directory, image);
        assert.equal(result.status, expected, prefix + ':' + result.stderr); quietLarkResult(result);
        const previous = profile === 'live' ? [prefix + ':case-alert-config']
          : profile === 'bridge' ? [prefix + ':staff-config'] : [];
        const modes = [...previous, prefix + ':case-reference-config'];
        if (config && image === supportedImage) modes.push(prefix + ':case-reference-readiness');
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
    for (const [from, to, expected] of [[gated, live, 1], [general, live, 1], [bridge, otherWorker, 1], [bridge, live, 0]]) {
      const result = run(state, 'check_saved_runtime "$1" && check_saved_runtime "$2" && check_staff_transition "$1" "$2"', from, to);
      assert.equal(result.status, expected, result.stderr);
    }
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

  test('Push is staged on a bridge before enabling its producer and the bridge settings survive rollback', t => {
    const state = fixture(t), vapid = createECDH('prime256v1');
    const publicKey = vapid.generateKeys('base64url');
    const pushPublic = 'STAFF_WEB_PUSH_ENABLED=true\nSTAFF_WEB_PUSH_PUBLIC_KEY=' + publicKey + '\n';
    const pushWorker = pushPublic + 'STAFF_WEB_PUSH_PRIVATE_KEY=' + vapid.getPrivateKey('base64url') + '\nSTAFF_WEB_PUSH_SUBJECT=mailto:worker@example.com\n';
    const mailBridge = snapshot(state, 'mail-bridge', 'zeptomail', { profile: 'bridge', workerMail: zeptomail + staffConsumer });
    const mailLive = snapshot(state, 'mail-live', 'zeptomail', { profile: 'live', webMail: zeptomail + staffProducer, workerMail: zeptomail + staffConsumer });
    const pushBridge = snapshot(state, 'push-bridge', 'zeptomail', { profile: 'bridge', workerMail: zeptomail + staffConsumer + pushWorker });
    const pushLive = snapshot(state, 'push-live', 'zeptomail', { profile: 'live', webMail: zeptomail + staffProducer + pushPublic, workerMail: zeptomail + staffConsumer + pushWorker });
    for (const [from, to, accepted] of [[mailLive, pushLive, false], [mailBridge, pushLive, false], [mailBridge, pushBridge, true], [pushBridge, pushLive, true]]) {
      const result = run(state, 'check_saved_runtime "$1" && check_saved_runtime "$2" && check_staff_transition "$1" "$2"', from, to);
      assert.equal(result.status, accepted ? 0 : 1, result.stderr);
    }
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
const privatePath = value => typeof value === 'string' && (value.startsWith('.env') || value.includes('/.env') || value.endsWith('/web.env') || value.endsWith('/worker.env'));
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
