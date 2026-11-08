import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

const { structuredClone } = globalThis;
import { fileURLToPath, URL } from 'node:url';
import { createNeonBrowserFlow, createNeonBrowserPlan, parseNeonBrowserArguments,
  validateNeonBrowserIdentity, validateNeonBrowserOptions, validateNeonBrowserTarget } from '../browser/neon-browser-flow.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const secretsPath = path.join(root, '.env.neon-development-roles.json');
const planPath = path.join(root, '.local/reviewed-neon-plan.json');
const valid = () => ({ origin: 'http://localhost:3417', onProgress() {}, planPath, secretsPath, caseRequestId: randomUUID() });
const clone = value => structuredClone(value);

test('Neon browser mode requires explicit flags and the fixed ignored credential path without private reads', () => {
  const args = ['--neon-development', '--plan', planPath, '--secrets', secretsPath];
  assert.deepEqual(parseNeonBrowserArguments(args), { planPath, secretsPath });
  assert.deepEqual(parseNeonBrowserArguments(['--neon-development', '--secrets', secretsPath, '--plan', planPath]), { planPath, secretsPath });
  for (const invalid of [[], ['--apply'], args.slice(1), args.slice(0, -2), [...args, '--plan', planPath],
    [...args, '--secrets', secretsPath], [...args, '--apply'], [...args, 'constructor', planPath],
    [...args, '__proto__', planPath], ['--neon-development', '--plan', 'relative.json', '--secrets', secretsPath],
    ['--neon-development', '--plan', planPath, '--secrets', '/tmp/other-credentials.json']]) {
    assert.throws(() => parseNeonBrowserArguments(invalid), error => /^[A-Z_]+$/.test(error.code));
  }
});

test('constructor rejects unsafe targets and extra authority inputs before filesystem or connection work', async () => {
  const good = valid();
  assert.equal(validateNeonBrowserOptions(good).origin, good.origin);
  assert.equal(validateNeonBrowserOptions({ ...good, origin: 'http://127.0.0.1:3417' }).origin, 'http://127.0.0.1:3417');
  for (const origin of ['https://jambofinance.com', 'http://localhost', 'http://localhost:80',
    'http://127.1:3417', 'http://localhost:3417/path', 'http://localhost:3417#fragment', 'http://user@localhost:3417']) {
    await assert.rejects(createNeonBrowserFlow({ ...good, origin }), { code: 'NEON_BROWSER_LOOPBACK_ORIGIN_REQUIRED' });
  }
  for (const options of [undefined, {}, { ...good, database: {} }, { ...good, userId: 'promote-me' },
    { ...good, password: 'secret' }, { ...good, planPath: 'relative.json' },
    { ...good, secretsPath: '/tmp/arbitrary-secrets.json' }, { ...good, caseRequestId: 'arbitrary-id' },
    { ...good, onProgress: undefined }]) {
    await assert.rejects(createNeonBrowserFlow(options), error => /^[A-Z_]+$/.test(error.code));
  }
});

test('four immutable planned actors have reserved emails and independent native IPv6 limiter identities', () => {
  const require = createRequire(import.meta.url), authRequire = createRequire(require.resolve('better-auth'));
  const { normalizeIP } = authRequire('@better-auth/core/utils/ip');
  const plan = createNeonBrowserPlan(randomUUID());
  assert.deepEqual(plan.map(person => person.key), ['founder-1', 'founder-2', 'client', 'staff']);
  assert.equal(new Set(plan.map(person => person.email)).size, 4);
  assert.ok(plan.every(person => /^[a-z0-9._-]+@example\.invalid$/.test(person.email) && person.email.split('@')[0].length <= 64));
  assert.equal(new Set(plan.map(person => normalizeIP(person.ip))).size, 4);
  assert.throws(() => plan.push({ key: 'admin' }), TypeError);
  assert.throws(() => { plan[0].email = 'real@example.com'; }, TypeError);
  assert.throws(() => createNeonBrowserPlan('user-supplied'), { code: 'NEON_BROWSER_RUN_ID_REQUIRED' });
});

test('plan mapping pins project, branch, endpoint, region, database and all three restricted roles', () => {
  const plan = { mapping: { projectId: 'lucky-mud-36999140', branchId: 'br-muddy-poetry-bdig5pqy',
    endpointId: 'ep-weathered-frog-bd5x875k', region: 'aws-us-east-2' },
  target: { host: 'ep-weathered-frog-bd5x875k.c-8.us-east-2.aws.neon.tech', database: 'neondb', port: 5432 },
  roles: { runtime: 'jambo_web', operator: 'jambo_founder_operator', migration: 'jambo_migration_owner' }, postgresMajor: 18 };
  const credentials = { ...plan.target, projectId: plan.mapping.projectId, branchId: plan.mapping.branchId };
  validateNeonBrowserTarget(plan, credentials);
  for (const [section, field, value] of [['mapping', 'projectId', 'foreign-project'], ['mapping', 'branchId', 'br-other'],
    ['mapping', 'endpointId', 'ep-other'], ['mapping', 'region', 'aws-us-east-1'],
    ['target', 'host', 'foreign.neon.tech'], ['target', 'database', 'production'], ['target', 'port', 6432],
    ['roles', 'runtime', 'neondb_owner'], ['roles', 'operator', 'jambo_web'], ['roles', 'migration', 'neondb_owner']]) {
    const changed = clone(plan); changed[section][field] = value;
    assert.throws(() => validateNeonBrowserTarget(changed, credentials), { code: 'REVIEWED_NEON_BROWSER_TARGET_REQUIRED' });
  }
  assert.throws(() => validateNeonBrowserTarget({ ...plan, postgresMajor: 17 }, credentials), { code: 'REVIEWED_NEON_BROWSER_TARGET_REQUIRED' });
  assert.throws(() => validateNeonBrowserTarget(plan, { ...credentials, branchId: 'br-other' }), { code: 'REVIEWED_NEON_BROWSER_TARGET_REQUIRED' });
});

test('native identity DTOs must agree on exact planned user/session, verified email, factor and acknowledged batch', () => {
  const person = createNeonBrowserPlan(randomUUID())[0];
  const session = { user: { id: 'native-user', email: person.email, emailVerified: true },
    session: { id: 'native-session', userId: 'native-user', token: 'synthetic-token-not-used' } };
  const status = { state: 'authenticated', account: { id: 'native-user', email: person.email, emailVerified: true },
    session: { id: 'native-session', factorMethod: 'totp' }, setupComplete: true,
    recoveryCodesVersion: 'current-batch', recoveryCodesAcknowledgedVersion: 'current-batch' };
  const binding = { userId: 'native-user', sessionId: 'native-session' };
  const stored = { id: 'native-user', email: person.email, email_verified: true, session_id: 'native-session' };
  const accepted = validateNeonBrowserIdentity(person, session, status, binding, stored);
  assert.deepEqual(accepted, { key: 'founder-1', userId: 'native-user', email: person.email });
  assert.ok(!JSON.stringify(accepted).includes(session.session.token));
  assert.throws(() => { accepted.userId = 'someone-else'; }, TypeError);
  const bad = (native = session, ready = status, resolved = binding, row = stored, previous) =>
    assert.throws(() => validateNeonBrowserIdentity(person, native, ready, resolved, row, previous),
      { code: 'CURRENT_PLANNED_NATIVE_IDENTITY_REQUIRED' });
  bad({ ...session, user: { ...session.user, email: 'real@example.com' } });
  bad({ ...session, user: { ...session.user, emailVerified: false } });
  bad({ ...session, session: { ...session.session, userId: 'foreign' } });
  bad(session, { ...status, setupComplete: false });
  bad(session, { ...status, recoveryCodesAcknowledgedVersion: 'old-batch' });
  bad(session, { ...status, session: { ...status.session, factorMethod: null } });
  bad(session, status, { ...binding, sessionId: 'revoked-session' });
  bad(session, status, binding, { ...stored, email: 'foreign@example.invalid' });
  bad(session, status, binding, { ...stored, email_verified: false });
  bad(session, status, binding, stored, 'formerly-bound-different-user');
  bad({ ...session, session: { ...session.session, id: undefined } },
    { ...status, session: { ...status.session, id: undefined } }, { ...binding, sessionId: undefined },
    { ...stored, session_id: undefined });
});
