import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { parseNeonFlowArguments, validateLocalAppDatabaseUrl } from './neon-development-flow.mjs';
import {
  developmentClientConfig,
  operatorGrantStatements,
  parseDevelopmentArguments,
  validateBootstrapEnvironment,
  validateDevelopmentMapping,
} from '../../scripts/apply-neon-development.mjs';

// Public development mapping copied from the reviewed proposed release plan.
// Keep these tests portable: no ignored plans, credentials, connections or CLI main.
const target = Object.freeze({
  project: 'lucky-mud-36999140',
  branch: 'br-muddy-poetry-bdig5pqy',
  endpoint: 'ep-weathered-frog-bd5x875k',
  host: 'ep-weathered-frog-bd5x875k.c-8.us-east-2.aws.neon.tech',
  database: 'neondb',
  region: 'aws-us-east-2',
  org: 'org-fancy-hat-95722375',
});
const poolerHost = target.host.replace('.', '-pooler.');
const fakePassword = 'synthetic-password-never-used-12';
const copy = value => JSON.parse(JSON.stringify(value));
const root = fileURLToPath(new URL('../../../../', import.meta.url));

test('remote synthetic acceptance requires an explicit run and the ignored root credential file', () => {
  assert.deepEqual(parseNeonFlowArguments([]), { help: true });
  assert.deepEqual(parseNeonFlowArguments(['--help']), { help: true });
  const args = ['--run-synthetic', '--plan', path.join(root, 'reviewed-plan.json'),
    '--secrets', path.join(root, '.env.neon-development-roles.json')];
  assert.deepEqual(parseNeonFlowArguments(args), { run: true, plan: args[2], secrets: args[4] });
  assert.deepEqual(parseNeonFlowArguments([...args, '--use-local-app-database']),
    { run: true, plan: args[2], secrets: args[4], useLocalAppDatabase: true });
  for (const invalid of [args.slice(1), [...args, '--run-synthetic'], [...args, '--apply'],
    [...args, '--use-local-app-database', '--use-local-app-database'],
    ['--use-local-app-database', '--plan', args[2], '--secrets', args[4]],
    ['--run-synthetic', '--plan', 'relative.json', '--secrets', args[4]],
    ['--run-synthetic', '--plan', args[2], '--secrets', '/tmp/unreviewed-credentials.json']]) {
    assert.throws(() => parseNeonFlowArguments(invalid), error => /^[A-Z_]+$/.test(error.message));
  }
});

test('original application mode pins the active URL to the restricted pooler with verify-full', () => {
  const valid = `postgresql://jambo_web:${fakePassword}@${poolerHost}/neondb?sslmode=verify-full&channel_binding=require`;
  const expected = { host: poolerHost, database: 'neondb', user: 'jambo_web', sslmode: 'verify-full' };
  assert.deepEqual(validateLocalAppDatabaseUrl(valid, fakePassword), expected);
  assert.deepEqual(validateLocalAppDatabaseUrl(valid.replace('&channel_binding=require', ''), fakePassword), expected);
  for (const invalid of [undefined, 'not-a-url', valid.replace('postgresql:', 'https:'),
    valid.replace(poolerHost, target.host), valid.replace('jambo_web:', 'neondb_owner:'),
    valid.replace(fakePassword, 'unreviewed-password'), valid.replace('/neondb?', '/anotherdb?'),
    valid.replace(poolerHost, `${poolerHost}:6432`), valid.replace('verify-full', 'require'),
    `${valid}&sslmode=require`, `${valid}&options=-c%20role=neondb_owner`, `${valid}&sslrootcert=/tmp/ca.pem`,
    `${valid}&uselibpqcompat=true`, `${valid}#fragment`]) {
    assert.throws(() => validateLocalAppDatabaseUrl(invalid, fakePassword), { message: 'REVIEWED_LOCAL_APP_DATABASE_URL_REQUIRED' });
  }
});

function planFixture() {
  return {
    mapping: { projectId: target.project, branchId: target.branch, endpointId: target.endpoint, region: target.region },
    target: { host: target.host, database: target.database, port: 5432 },
    postgresMajor: 18,
    roles: { migration: 'jambo_migration_owner', runtime: 'jambo_web', operator: 'jambo_founder_operator' },
  };
}

function metadataFixture() {
  return {
    project: { id: target.project, name: 'jambo-finance-development', org_id: target.org,
      region_id: target.region, pg_version: 18 },
    // Owner-renamed development branch; the immutable branch ID remains pinned.
    branch: { id: target.branch, project_id: target.project, name: 'development', protected: false },
    endpoints: [{ id: target.endpoint, project_id: target.project, branch_id: target.branch,
      host: target.host, type: 'read_write' }],
  };
}

function bootstrapFixture() {
  return {
    environment: {
      DATABASE_URL_UNPOOLED: `postgresql://neondb_owner:${fakePassword}@${target.host}/neondb?sslmode=require&channel_binding=require`,
      DATABASE_URL: `postgresql://neondb_owner:${fakePassword}@${poolerHost}/neondb?sslmode=require&channel_binding=require`,
      NEON_BRANCH: 'development',
      NEON_BRANCH_ID: target.branch,
    },
    context: { orgId: target.org, projectId: target.project, branch: 'development' },
  };
}

function changeUrl(environment, key, change) {
  const url = new URL(environment[key]);
  change(url);
  environment[key] = url.href;
}

test('development release accepts only the reviewed mapping without mutating its inputs', () => {
  const plan = planFixture(), metadata = metadataFixture();
  const before = copy({ plan, metadata });
  assert.equal(validateDevelopmentMapping(plan, metadata), undefined);
  assert.deepEqual({ plan, metadata }, before);
});

test('release plan cannot redirect the project, branch, endpoint, database, version or role', () => {
  const changes = [
    ['project', value => { value.mapping.projectId = 'another-project'; }],
    ['branch', value => { value.mapping.branchId = 'another-branch'; }],
    ['endpoint', value => { value.mapping.endpointId = 'another-endpoint'; }],
    ['region', value => { value.mapping.region = 'aws-us-east-1'; }],
    ['host', value => { value.target.host = poolerHost; }],
    ['database', value => { value.target.database = 'postgres'; }],
    ['port', value => { value.target.port = 6432; }],
    ['major', value => { value.postgresMajor = 17; }],
    ...['migration', 'runtime', 'operator'].map(role => [role, value => { value.roles[role] = 'neondb_owner'; }]),
  ];
  for (const [name, change] of changes) {
    const plan = planFixture();
    change(plan);
    assert.throws(() => validateDevelopmentMapping(plan, metadataFixture()),
      { message: 'DEVELOPMENT_TARGET_REQUIRED' }, name);
  }
});

test('provider evidence must match the development project and its unprotected writable endpoint', () => {
  const changes = [
    ['project ID', value => { value.project.id = 'another-project'; }],
    ['production project name', value => { value.project.name = 'jambo-finance-production'; }],
    ['organization', value => { value.project.org_id = 'another-organization'; }],
    ['region', value => { value.project.region_id = 'aws-us-east-1'; }],
    ['major', value => { value.project.pg_version = 17; }],
    ['branch ID', value => { value.branch.id = 'another-branch'; }],
    ['branch project', value => { value.branch.project_id = 'another-project'; }],
    ['branch name', value => { value.branch.name = 'another-branch'; }],
    ['protected branch', value => { value.branch.protected = true; }],
    ['unproven protection', value => { delete value.branch.protected; }],
    ['missing endpoints', value => { value.endpoints = []; }],
    ['endpoint ID', value => { value.endpoints[0].id = 'another-endpoint'; }],
    ['endpoint project', value => { value.endpoints[0].project_id = 'another-project'; }],
    ['endpoint branch', value => { value.endpoints[0].branch_id = 'another-branch'; }],
    ['endpoint host', value => { value.endpoints[0].host = poolerHost; }],
    ['read replica', value => { value.endpoints[0].type = 'read_only'; }],
  ];
  for (const [name, change] of changes) {
    const metadata = metadataFixture();
    change(metadata);
    assert.throws(() => validateDevelopmentMapping(planFixture(), metadata),
      { message: 'DEVELOPMENT_PROVIDER_MAPPING_REQUIRED' }, name);
  }
});

test('bootstrap validation accepts matching synthetic URLs and returns only the decoded password', () => {
  assert.equal(fakePassword.length, 32);
  for (const protocol of ['postgres:', 'postgresql:']) {
    for (const sslmode of ['require', 'verify-full']) {
      const { environment, context } = bootstrapFixture();
      for (const key of ['DATABASE_URL', 'DATABASE_URL_UNPOOLED']) {
        changeUrl(environment, key, url => {
          url.protocol = protocol;
          url.port = '5432';
          url.searchParams.set('sslmode', sslmode);
          url.searchParams.delete('channel_binding');
          url.password = 'synthetic%40password%3Aonly%2F12345';
        });
      }
      const before = copy({ environment, context });
      assert.equal(validateBootstrapEnvironment(environment, context), 'synthetic@password:only/12345');
      assert.deepEqual({ environment, context }, before);
    }
  }
  const { environment, context } = bootstrapFixture();
  assert.equal(validateBootstrapEnvironment(environment, context), fakePassword);
});

test('both bootstrap URLs reject unreviewed TLS, connection options and duplicate query parameters', () => {
  const changes = [
    ['port', url => { url.port = '6432'; }],
    ['fragment', url => { url.hash = '#ignored'; }],
    ['missing TLS', url => { url.searchParams.delete('sslmode'); }],
    ['disabled TLS', url => { url.searchParams.set('sslmode', 'disable'); }],
    ['weaker TLS', url => { url.searchParams.set('sslmode', 'prefer'); }],
    ['duplicate TLS', url => { url.searchParams.append('sslmode', 'verify-full'); }],
    ['disabled channel binding', url => { url.searchParams.set('channel_binding', 'disable'); }],
    ['duplicate channel binding', url => { url.searchParams.append('channel_binding', 'require'); }],
    ['session options', url => { url.searchParams.set('options', '-c role=neondb_owner'); }],
    ['certificate override', url => { url.searchParams.set('sslrootcert', '/tmp/unreviewed.pem'); }],
    ['application override', url => { url.searchParams.set('application_name', 'unreviewed'); }],
  ];
  for (const key of ['DATABASE_URL', 'DATABASE_URL_UNPOOLED']) {
    const wrongProtocol = bootstrapFixture();
    wrongProtocol.environment[key] = wrongProtocol.environment[key].replace('postgresql:', 'https:');
    assert.throws(() => validateBootstrapEnvironment(wrongProtocol.environment, wrongProtocol.context),
      { message: 'REVIEWED_BOOTSTRAP_URL_REQUIRED' }, `${key}: protocol`);
    for (const [name, change] of changes) {
      const { environment, context } = bootstrapFixture();
      changeUrl(environment, key, change);
      assert.throws(() => validateBootstrapEnvironment(environment, context),
        { message: 'REVIEWED_BOOTSTRAP_URL_REQUIRED' }, `${key}: ${name}`);
    }
  }
});

test('bootstrap URL and saved context conflicts cannot select a different identity or target', () => {
  const changes = [
    ['direct host', value => changeUrl(value.environment, 'DATABASE_URL_UNPOOLED', url => { url.hostname = poolerHost; })],
    ['pooler host', value => changeUrl(value.environment, 'DATABASE_URL', url => { url.hostname = target.host; })],
    ['host suffix', value => changeUrl(value.environment, 'DATABASE_URL', url => { url.hostname += '.invalid'; })],
    ['direct role', value => changeUrl(value.environment, 'DATABASE_URL_UNPOOLED', url => { url.username = 'jambo_web'; })],
    ['pooler role', value => changeUrl(value.environment, 'DATABASE_URL', url => { url.username = 'jambo_migration_owner'; })],
    ['database', value => changeUrl(value.environment, 'DATABASE_URL_UNPOOLED', url => { url.pathname = '/postgres'; })],
    ['different pooled database', value => changeUrl(value.environment, 'DATABASE_URL', url => { url.pathname = '/postgres'; })],
    ['missing password', value => changeUrl(value.environment, 'DATABASE_URL_UNPOOLED', url => { url.password = ''; })],
    ['different password', value => changeUrl(value.environment, 'DATABASE_URL', url => { url.password = 'other-synthetic-password'; })],
    ['organization context', value => { value.context.orgId = 'another-organization'; }],
    ['project context', value => { value.context.projectId = 'another-project'; }],
    ['branch context', value => { value.context.branch = 'another-branch'; }],
    ['branch environment', value => { value.environment.NEON_BRANCH = 'another-branch'; }],
    ['branch ID environment', value => { value.environment.NEON_BRANCH_ID = 'another-branch'; }],
  ];
  for (const [name, change] of changes) {
    const fixture = bootstrapFixture();
    change(fixture);
    assert.throws(() => validateBootstrapEnvironment(fixture.environment, fixture.context),
      { message: 'REVIEWED_BOOTSTRAP_TARGET_REQUIRED' }, name);
  }
});

test('dedicated client config pins verified TLS and keeps synthetic passwords out of serialized config', () => {
  for (const role of ['neondb_owner', 'jambo_migration_owner', 'jambo_web', 'jambo_founder_operator']) {
    for (const pooled of [false, true]) {
      const config = developmentClientConfig(role, fakePassword, { pooled,
        host: 'unreviewed.invalid', ssl: false, connectionString: 'postgresql://unreviewed.invalid/postgres' });
      assert.deepEqual(config, {
        host: pooled ? poolerHost : target.host,
        port: 5432, database: target.database, user: role, password: config.password,
        ssl: { rejectUnauthorized: true }, enableChannelBinding: true,
        connectionTimeoutMillis: 15_000, query_timeout: 30_000,
        application_name: 'jambo-development-neon-cutover',
      });
      assert.equal(typeof config.password, 'function');
      assert.equal(config.password(), fakePassword);
      const serialized = JSON.stringify(config);
      assert.equal(serialized.includes(fakePassword), false);
      assert.equal(serialized.includes('password'), false);
      assert.equal(serialized.includes('unreviewed'), false);
      assert.equal(Object.hasOwn(config, 'connectionString'), false);
    }
  }
  assert.equal(developmentClientConfig('jambo_web', fakePassword).host, target.host);
});

test('dedicated clients reject arbitrary roles and missing or short credentials before connecting', () => {
  for (const role of ['', 'jambo_web;DROP ROLE neondb_owner', 'jambo_web"', 'postgres', null, undefined]) {
    assert.throws(() => developmentClientConfig(role, fakePassword), { message: 'DEVELOPMENT_ROLE_CREDENTIAL_REQUIRED' });
  }
  for (const password of ['', 'short', 's'.repeat(15), undefined, null, 1234567890123456]) {
    assert.throws(() => developmentClientConfig('jambo_web', password), { message: 'DEVELOPMENT_ROLE_CREDENTIAL_REQUIRED' });
  }
});

const reviewArguments = ['--plan', '/private/tmp/review/plan.json', '--metadata', '/private/tmp/review/metadata.json',
  '--secrets', '/private/tmp/review/synthetic-credentials.json'];

test('release arguments default to preview and require an explicit apply flag', () => {
  const before = [...reviewArguments];
  const expected = { apply: false, plan: reviewArguments[1], metadata: reviewArguments[3], secrets: reviewArguments[5] };
  assert.deepEqual(parseDevelopmentArguments(reviewArguments), expected);
  assert.deepEqual(reviewArguments, before);
  assert.deepEqual(parseDevelopmentArguments(['--apply', ...reviewArguments]), { ...expected, apply: true });
  assert.deepEqual(parseDevelopmentArguments([...reviewArguments, '--apply']), { ...expected, apply: true });
});

test('release arguments reject missing evidence, relative paths, duplicate flags and unknown options', () => {
  for (const args of [[], reviewArguments.slice(0, 4), reviewArguments.slice(2),
    [reviewArguments[0], reviewArguments[1], ...reviewArguments.slice(4)]]) {
    assert.throws(() => parseDevelopmentArguments(args), { message: 'DEVELOPMENT_REVIEW_INPUTS_REQUIRED' });
  }
  const invalid = [
    [...reviewArguments, '--apply', '--apply'],
    [...reviewArguments, '--apply=true'],
    [...reviewArguments, '--role', 'neondb_owner'],
    [...reviewArguments, '--plan;DROP ROLE neondb_owner'],
    [...reviewArguments, 'unrecognized'],
    ['--help'],
    ['--plan'],
  ];
  for (const index of [0, 2, 4]) {
    invalid.push([...reviewArguments, reviewArguments[index], '/private/tmp/duplicate.json']);
    const relative = [...reviewArguments];
    relative[index + 1] = './relative.json';
    invalid.push(relative);
    const missing = [...reviewArguments];
    missing.splice(index + 1, 1);
    invalid.push(missing);
  }
  for (const args of invalid) {
    assert.throws(() => parseDevelopmentArguments(args), { message: 'INVALID_DEVELOPMENT_ARGUMENTS' }, JSON.stringify(args));
  }
});

test('founder operator grants remain narrowly scoped and cannot render a substituted SQL role', () => {
  const role = 'jambo_founder_operator';
  const expected = [
    `GRANT USAGE ON SCHEMA drizzle TO "${role}"`,
    `GRANT SELECT(id,email_verified),UPDATE(updated_at) ON public."user" TO "${role}"`,
    `GRANT SELECT,UPDATE(updated_at) ON public.staff_access TO "${role}"`,
    `GRANT SELECT ON public.audit_event,drizzle.__drizzle_migrations TO "${role}"`,
    `GRANT INSERT(user_id,status,can_handle_support,can_manage_support,revision) ON public.staff_access TO "${role}"`,
    `GRANT INSERT(actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support) ON public.audit_event TO "${role}"`,
  ];
  const normalized = statements => statements.map(value => value.replace(/\s+/g, ' ').trim());
  assert.deepEqual(normalized(operatorGrantStatements()), expected);
  assert.deepEqual(normalized(operatorGrantStatements(role)), expected);
  for (const invalid of ['', 'jambo_web', 'neondb_owner', 'jambo_founder_operator"; DROP ROLE neondb_owner;--', null]) {
    assert.throws(() => operatorGrantStatements(invalid), { message: 'REVIEWED_OPERATOR_ROLE_REQUIRED' });
  }
});
