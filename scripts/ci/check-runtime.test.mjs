import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkReadiness, validateRuntime } from '../../apps/web/scripts/check-runtime.mjs';

const marker = 'DISPOSABLE_PRIVATE_MARKER_$"_not_a_real_secret_12345';
const valid = () => ({
  NODE_ENV: 'production', HOSTNAME: '0.0.0.0', PORT: '3000',
  BETTER_AUTH_URL: 'https://jambofinance.com', BETTER_AUTH_SECRET: marker,
  PUBLIC_APP_ORIGIN: 'https://jambofinance.com',
  MAIL_DELIVERY_KEY: Buffer.alloc(32, 7).toString('base64'),
  GENERAL_SUPPORT_PROOF_KEY: Buffer.alloc(32, 9).toString('base64'),
  DATABASE_URL: `postgresql://fixture_runtime:${encodeURIComponent(marker)}@ep-fixture-123-pooler.us-east-1.aws.neon.tech/fixture_db?sslmode=verify-full&channel_binding=require`,
  AWS_REGION: 'us-east-2', SES_FROM_ADDRESS: 'accounts@jambofinance.com',
  SES_CONFIGURATION_SET: 'fixture-set',
});
const credential = () => ({ accessKeyId: 'DISPOSABLE_ACCESS_KEY', secretAccessKey: marker });
const script = fileURLToPath(new URL('../../apps/web/scripts/check-runtime.mjs', import.meta.url));

function fixture({ failAt, row = {}, tls = true, closeFails = false } = {}) {
  const calls = [];
  let options;
  let errorHandler;
  const client = {
    ssl: { rejectUnauthorized: true },
    connection: { stream: { encrypted: tls, authorized: tls } },
    on(event, handler) { assert.equal(event, 'error'); errorHandler = handler; },
    async connect() { calls.push('CONNECT'); if (failAt === 'CONNECT') throw new Error(marker); },
    async query(sql) {
      const name = sql.startsWith('SELECT current_database') ? 'IDENTITY' : sql;
      calls.push(name);
      if (failAt === name) throw new Error(marker);
      if (failAt === 'IDLE_ERROR' && name === 'SELECT 1 AS ready') errorHandler(new Error(marker));
      if (name === 'SELECT 1 AS ready') return { rows: [{ ready: 1 }] };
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
      async resolveCredentials() { calls.push('CREDENTIALS'); return credential(); },
    },
  };
}

test('minimal config is valid but makes no network/readiness claim', () => {
  const result = validateRuntime(valid());
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'config');
  assert.equal(result.credentialSource, 'external-provider-required');
  assert.equal(result.checks.credentialsResolved, undefined);
  assert.match(result.limits.join(' '), /do not prove/);
  assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER|fixture_runtime|ep-fixture/);
});

for (const key of ['BETTER_AUTH_URL', 'BETTER_AUTH_SECRET', 'PUBLIC_APP_ORIGIN', 'MAIL_DELIVERY_KEY',
  'GENERAL_SUPPORT_PROOF_KEY', 'DATABASE_URL', 'AWS_REGION', 'SES_FROM_ADDRESS', 'SES_CONFIGURATION_SET']) {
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

for (const fields of [{ AWS_ACCESS_KEY_ID: marker }, { AWS_SECRET_ACCESS_KEY: marker },
  { AWS_SESSION_TOKEN: marker }, { AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: '' },
  { AWS_ACCESS_KEY_ID: marker, AWS_SECRET_ACCESS_KEY: marker, AWS_SESSION_TOKEN: '' }]) {
  test('incomplete configured AWS environment credentials are rejected', () => {
    assert.ok(validateRuntime({ ...valid(), ...fields }).errors.includes('AWS_ENV_CREDENTIALS_INCOMPLETE'));
  });
}

test('complete environment credentials do not establish sending permission', () => {
  const result = validateRuntime({ ...valid(), AWS_ACCESS_KEY_ID: marker, AWS_SECRET_ACCESS_KEY: marker });
  assert.equal(result.ok, true);
  assert.equal(result.credentialSource, 'environment-pair');
  assert.match(result.limits.join(' '), /SES authorization/);
});

test('mail configuration rejects wrong Region/sender, malformed set and header injection', () => {
  for (const fields of [{ AWS_REGION: 'us-east-1' }, { SES_FROM_ADDRESS: 'other@example.com' },
    { SES_CONFIGURATION_SET: 'set with spaces' }, { SES_FEEDBACK_ADDRESS: 'one@example.com\nBcc: other@example.com' },
    { SES_REPLY_TO_ADDRESS: 'one@example.com,two@example.com' }]) {
    assert.equal(validateRuntime({ ...valid(), ...fields }).ok, false);
  }
  assert.equal(validateRuntime({ ...valid(), SES_REPLY_TO_ADDRESS: 'replies@example.com', SES_FEEDBACK_ADDRESS: 'feedback@example.com' }).ok, true);
});

test('readiness uses verified TLS, bounded read-only SQL and closes before resolving credentials', async () => {
  const fake = fixture();
  const result = await checkReadiness(valid(), fake.dependencies);
  assert.equal(result.ok, true);
  assert.deepEqual(fake.calls, ['CONNECT', 'BEGIN READ ONLY', 'SELECT 1 AS ready', 'IDENTITY', 'ROLLBACK', 'END', 'CREDENTIALS']);
  assert.deepEqual(fake.options.ssl, { rejectUnauthorized: true, servername: 'ep-fixture-123-pooler.us-east-1.aws.neon.tech' });
  assert.equal(fake.options.connectionTimeoutMillis, 5000);
  assert.equal(fake.options.query_timeout, 5000);
  assert.equal(fake.options.statement_timeout, 5000);
  assert.equal(fake.options.enableChannelBinding, true);
  assert.equal(result.checks.credentialsResolved, true);
  assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER|fixture_db|fixture_runtime|ep-fixture/);
});

test('invalid config stops before any database or credential operation', async () => {
  const fake = fixture();
  const result = await checkReadiness({}, fake.dependencies);
  assert.equal(result.ok, false);
  assert.deepEqual(fake.calls, []);
});

for (const failAt of ['CONNECT', 'BEGIN READ ONLY', 'SELECT 1 AS ready', 'IDENTITY', 'ROLLBACK', 'IDLE_ERROR']) {
  test('database failure is sanitized and closes without credential work: ' + failAt, async () => {
    const fake = fixture({ failAt });
    const result = await checkReadiness(valid(), fake.dependencies);
    assert.equal(result.ok, false);
    assert.equal(fake.calls.at(-1), 'END');
    assert.equal(fake.calls.includes('CREDENTIALS'), false);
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
    assert.equal(fake.calls.includes('CREDENTIALS'), false);
  });
}

test('unverified database TLS and cleanup failure cannot report readiness', async () => {
  for (const options of [{ tls: false }, { closeFails: true }]) {
    const fake = fixture(options);
    assert.equal((await checkReadiness(valid(), fake.dependencies)).ok, false);
    assert.equal(fake.calls.includes('CREDENTIALS'), false);
  }
});

for (const resolved of [null, {}, { accessKeyId: 'only-access' },
  { ...credential(), expiration: new Date('invalid') },
  { ...credential(), expiration: new Date(999) },
  { ...credential(), expiration: new Date(1000) },
  { ...credential(), sessionToken: marker + '\n' }]) {
  test('unresolved, malformed or expired credentials cannot report readiness', async () => {
    const fake = fixture();
    const result = await checkReadiness(valid(), { ...fake.dependencies, now: () => 1000,
      resolveCredentials: async () => resolved });
    assert.equal(result.ok, false);
    assert.ok(result.errors.includes('AWS_CREDENTIAL_RESOLUTION_FAILED'));
    assert.doesNotMatch(JSON.stringify(result), /DISPOSABLE_PRIVATE_MARKER/);
  });
}

test('credential provider errors are sanitized and future expiry is allowed', async () => {
  const fake = fixture();
  const failure = await checkReadiness(valid(), { ...fake.dependencies,
    resolveCredentials: async () => { throw new Error(marker); } });
  assert.equal(failure.ok, false);
  assert.doesNotMatch(JSON.stringify(failure), /DISPOSABLE_PRIVATE_MARKER/);
  const success = await checkReadiness(valid(), { ...fixture().dependencies, now: () => 1000,
    resolveCredentials: async () => ({ ...credential(), expiration: new Date(1001) }) });
  assert.equal(success.ok, true);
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
