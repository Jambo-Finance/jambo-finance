import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { createSyntheticSignupPlan, installSyntheticSignupPolicy } from './synthetic-signup-policy.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const kitRequire = createRequire(await realpath(path.join(app, 'node_modules/drizzle-kit/bin.cjs')));
const { build } = kitRequire('esbuild');
const demoEmails = ['codex+founder1@placeq.com', 'codex+founder2@placeq.com',
  'codex+user@placeq.com', 'codex+staff@placeq.com'];

test('synthetic fixture plans require exact unique reserved addresses and cannot admit real demo aliases', () => {
  for (const values of [undefined, [], new Array(1), ['one@example.invalid', 'one@example.invalid'],
    ['one@example.invalid '], ['ONE@example.invalid'], ['one@example.invalid.evil.test'], ['real@example.com'],
    ...demoEmails.map(email => [email])]) {
    assert.throws(() => createSyntheticSignupPlan(values), { code: 'EXACT_SYNTHETIC_RECIPIENT_PLAN_REQUIRED' });
  }
  assert.throws(() => createSyntheticSignupPlan(() => ['one@example.invalid']),
    { code: 'EXACT_SYNTHETIC_RECIPIENT_PLAN_REQUIRED' });
  const input = ['one+alias@example.invalid'];
  const plan = createSyntheticSignupPlan(input);
  input.push('unplanned@example.invalid');
  const exposed = plan(); exposed.add('unplanned@example.invalid');
  assert.deepEqual([...plan()], ['one+alias@example.invalid']);
});

test('deferred local plans reject before publication, latch once and stay closed after a scope change', () => {
  let values;
  const plan = createSyntheticSignupPlan(() => values, { allowDeferred: true });
  assert.throws(plan, { code: 'EXACT_SYNTHETIC_RECIPIENT_PLAN_REQUIRED' });
  values = ['second@example.invalid', 'first+alias@example.invalid'];
  assert.deepEqual([...plan()], ['first+alias@example.invalid', 'second@example.invalid']);
  values = [...values].reverse(); // Reordering the same exact scope is harmless.
  assert.equal(plan().has('first+alias@example.invalid'), true);
  values.push('unplanned@example.invalid');
  assert.throws(plan, { code: 'SYNTHETIC_SIGNUP_PLAN_CHANGED' });
  values = ['first+alias@example.invalid', 'second@example.invalid'];
  assert.throws(plan, { code: 'SYNTHETIC_SIGNUP_PLAN_CHANGED' });

  let published = ['one@example.invalid'];
  const withdrawn = createSyntheticSignupPlan(() => published, { allowDeferred: true });
  withdrawn(); published = undefined;
  assert.throws(withdrawn, { code: 'EXACT_SYNTHETIC_RECIPIENT_PLAN_REQUIRED' });
  published = ['one@example.invalid'];
  assert.throws(withdrawn, { code: 'SYNTHETIC_SIGNUP_PLAN_CHANGED' });
});

test('the compiler substitutes only the exact server policy import and keeps other imports on the real guard', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'jambo-signup-policy-compile-'));
  const stateKey = `__jamboSignupPolicy${randomBytes(12).toString('hex')}`;
  t.after(async () => { delete globalThis[stateKey]; await rm(directory, { recursive: true, force: true }); });
  const authDirectory = path.join(directory, 'src/server/authentication');
  await mkdir(authDirectory, { recursive: true });
  const realPolicy = await readFile(path.join(app, 'src/server/authentication/development-signup-policy.ts'), 'utf8');
  await writeFile(path.join(authDirectory, 'development-signup-policy.ts'), realPolicy);
  const entry = "export { requireDevelopmentSignupEmail } from './development-signup-policy';";
  await writeFile(path.join(authDirectory, 'server.ts'), entry);
  await writeFile(path.join(authDirectory, 'another-server.ts'), entry);
  const signupState = globalThis[stateKey] = {
    getPlannedSignupEmails: createSyntheticSignupPlan(['one+alias@example.invalid']), closed: false,
  };
  async function compile(filename) {
    const output = path.join(directory, `${filename}.mjs`);
    const result = await build({ entryPoints: [path.join(authDirectory, filename)], outfile: output,
      bundle: true, format: 'esm', platform: 'node', target: 'node24', metafile: true, logLevel: 'silent',
      plugins: [{ name: 'private-signup-policy', setup(builder) {
        installSyntheticSignupPolicy(builder, { appDirectory: directory, stateKey });
        builder.onResolve({ filter: /^server-only$/ }, () => ({ path: 'server-only', namespace: 'offline-marker' }));
        builder.onLoad({ filter: /.*/, namespace: 'offline-marker' }, () => ({ contents: '', loader: 'js' }));
        builder.onResolve({ filter: /^better-auth\/api$/ }, () => ({ path: requireApp.resolve('better-auth/api'), external: true }));
      } }] });
    return { module: await import(pathToFileURL(output)), inputs: Object.keys(result.metafile.inputs) };
  }
  const replaced = await compile('server.ts');
  assert(replaced.inputs.some(input => input.startsWith('jambo-private-synthetic-signup:')));
  assert(!replaced.inputs.some(input => input.endsWith('/development-signup-policy.ts')));
  const requireSignup = replaced.module.requireDevelopmentSignupEmail;
  assert.doesNotThrow(() => requireSignup('/sign-up/email', { email: 'ONE+ALIAS@EXAMPLE.INVALID' }));
  const denied = error => error.statusCode === 403 && error.body.code === 'EXACT_SYNTHETIC_SIGNUP_PLAN_REQUIRED';
  for (const email of ['one@example.invalid', 'unplanned@example.invalid', ' one+alias@example.invalid', ...demoEmails]) {
    assert.throws(() => requireSignup('/sign-up/email', { email }), denied);
  }
  // Even a corrupted fixture state must never turn real demo aliases into test identities.
  signupState.getPlannedSignupEmails = () => new Set(demoEmails);
  for (const email of demoEmails) assert.throws(() => requireSignup('/sign-up/email', { email }), denied);
  let deferredEmails;
  signupState.getPlannedSignupEmails = createSyntheticSignupPlan(() => deferredEmails, { allowDeferred: true });
  assert.throws(() => requireSignup('/sign-up/email', { email: 'one+alias@example.invalid' }), denied);
  deferredEmails = ['one+alias@example.invalid'];
  assert.doesNotThrow(() => requireSignup('/sign-up/email', { email: 'one+alias@example.invalid' }));
  deferredEmails = ['one+alias@example.invalid', 'new@example.invalid'];
  assert.throws(() => requireSignup('/sign-up/email', { email: 'new@example.invalid' }), denied);
  deferredEmails = ['one+alias@example.invalid'];
  assert.throws(() => requireSignup('/sign-up/email', { email: 'one+alias@example.invalid' }), denied);
  signupState.getPlannedSignupEmails = createSyntheticSignupPlan(['one+alias@example.invalid']);
  signupState.closed = true;
  assert.throws(() => requireSignup('/sign-up/email', { email: 'one+alias@example.invalid' }), denied);
  assert.doesNotThrow(() => requireSignup('/sign-in/email', { email: 'ordinary@example.invalid' }));

  const retained = await compile('another-server.ts');
  assert(!retained.inputs.some(input => input.startsWith('jambo-private-synthetic-signup:')));
  assert(retained.inputs.some(input => input.endsWith('/development-signup-policy.ts')));
  assert.throws(() => retained.module.requireDevelopmentSignupEmail('/sign-up/email', { email: 'one+alias@example.invalid' }),
    error => error.statusCode === 403 && error.body.code === 'DEVELOPMENT_SIGNUP_RESTRICTED');
  assert.doesNotThrow(() => retained.module.requireDevelopmentSignupEmail('/sign-up/email', { email: demoEmails[0] }));
});
