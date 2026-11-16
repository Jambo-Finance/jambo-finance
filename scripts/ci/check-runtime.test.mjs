import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createECDH } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test, { describe } from 'node:test';
import { checkReadiness, validateRuntime } from '../../apps/web/scripts/check-runtime.mjs';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
    'has_runtime', 'has_worker', 'check_mail_pair', 'check_staff_pair', 'staff_profile', 'release_staff_profile',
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
WEB_CASE_SCHEMA_CHECK=false
# These disposable fixtures exercise provider decisions without host root access.
mv() { [ "$1" = '-Tf' ] || return 1; node --input-type=module -e 'import { renameSync } from "node:fs"; renameSync(process.argv[1], process.argv[2]);' "$2" "$3"; }
stat() {
  if [[ $2 == %a ]]; then printf '700\n';
  elif [[ $4 == *.env ]]; then printf '0 600\n'; else printf '0 700\n'; fi
}
ensure_image() { return 0; }
compose() {
  if [[ $3 == config && $4 == --hash ]]; then printf 'web %064d\n' 0; return; fi
  printf 'compose %s %s %s\n' "$(basename "$1")" "$2" "$3";
}
service_container() { printf '%s\n' "fixture-$1"; }
timeout() {
  local mode
  for mode in "$@"; do :; done
  case "$mode" in
    readiness)
      if [[ $WEB_CASE_SCHEMA_CHECK == true ]]; then
        printf '%s\n' '{"ok":true,"checks":{"staffClaimGate":true,"caseAlertSchema":true}}'
      else
        printf '%s\n' '{"ok":true,"checks":{"staffClaimGate":true}}'
      fi ;;
    staff-config) return 0 ;;
    case-alert-config) [[ $CASE_ALERT_CAPABILITY == true ]] ;;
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
    return spawnSync('bash', ['-euc', program, 'fixture', state, ...arguments_], { encoding: 'utf8', env: { ...process.env, SAME_SAFE_CONFIG: 'false' } });
  }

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
