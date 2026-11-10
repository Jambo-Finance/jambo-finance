import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const { Headers } = globalThis;
const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const typescript = requireApp('typescript');
const nativeApi = await import(requireApp.resolve('better-auth/api'));
const { eq, sql } = requireApp('drizzle-orm');
const { pgTable, text } = requireApp('drizzle-orm/pg-core');
const user = pgTable('user', { id: text('id'), email: text('email') });
const source = await readFile(path.join(app, 'src/server/authentication/email-verification-otp.ts'), 'utf8');
const compiled = typescript.transpileModule(source, {
  fileName: 'email-verification-otp.ts', reportDiagnostics: true,
  compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
});
assert.equal(compiled.diagnostics.filter(item => item.category === typescript.DiagnosticCategory.Error).length, 0);

const email = 'synthetic-existing@example.invalid';
const savedAccount = { id: 'synthetic-existing-user', email };
const input = context => ({
  body: { email, type: 'email-verification' }, context,
  asResponse: false, returnHeaders: true, returnStatus: true,
});

// Exercise the actual application transaction/delivery wrapper. Only native code
// preparation and SQL are replaced; native PostgreSQL cases own those semantics.
// The scheduler deliberately returns immediately, as Next.after does in the app.
function fixture() {
  const state = {
    activeTransaction: false, committed: false, events: [], deliveries: 0,
    code: 'previous-code', failStorage: false, scheduled: [],
    deliver: async () => undefined,
  };
  async function nativePreparation(options, context) {
    assert.equal(state.activeTransaction, true);
    if (state.failStorage) throw new Error('Synthetic private storage failure');
    state.code = 'new-code';
    await context.runInBackgroundOrAwait(options.sendVerificationOTP({
      email, otp: '012345', type: 'email-verification',
    }, context));
  }
  function emailOTP(options) {
    const sendVerificationOTP = Object.assign(async ({ context }) => {
      await context.internalAdapter.findUserByEmail(email);
      await nativePreparation(options, context);
      return { response: { success: true }, headers: new Headers(), status: 200 };
    }, { path: '/email-otp/send-verification-otp', options: {} });
    return {
      endpoints: { sendVerificationOTP, verifyEmailOTP: Object.assign(async () => undefined, { path: '/email-otp/verify-email', options: {} }) },
      hooks: { after: [{ handler: async ({ context }) => nativePreparation(options, context) }] },
    };
  }
  const loaded = { exports: {} };
  new Function('exports', 'module', 'require', compiled.outputText)(loaded.exports, loaded, name => {
    if (name === 'server-only') return {};
    if (name === 'node:async_hooks') return requireApp(name);
    if (name === 'better-auth/api') return { ...nativeApi, createAuthMiddleware: handler => handler };
    if (name === 'better-auth/plugins/email-otp') return { emailOTP };
    if (name === 'drizzle-orm') return { eq, sql };
    if (name === '../../database/authentication') return { user };
    if (name === './options') return { emailVerificationOTPOptions: {} };
    if (name === './email') return { async sendEmailVerificationOTP() {
      state.events.push('delivery-started');
      assert.equal(state.activeTransaction, false, 'Provider work must not hold the account/code transaction.');
      assert.equal(state.committed, true, 'Code storage must commit before provider work.');
      state.deliveries++;
      await state.deliver();
      state.events.push('delivery-accepted');
    } };
    assert.fail(`Unexpected delivery-test dependency: ${name}`);
  });
  const context = {
    logger: { error() {} },
    responseHeaders: new Headers({ 'set-cookie': 'synthetic-cookie', location: '/synthetic-location' }),
    newSession: { synthetic: true }, returned: { synthetic: true },
    internalAdapter: {
      async findUserByEmail() { return { user: savedAccount }; },
      async deleteVerificationByIdentifier() { state.code = null; },
    },
    runInBackgroundOrAwait(promise) {
      state.scheduled.push(Promise.resolve(promise).catch(() => {}));
      return undefined;
    },
  };
  const plugin = loaded.exports.createEmailVerificationOTP(async work => {
    assert.equal(state.activeTransaction, false);
    state.activeTransaction = true;
    state.events.push('transaction-started');
    const previousCode = state.code;
    const selection = { from() { return this; }, where() { return this; },
      async limit() { return [savedAccount]; }, async for() { return [savedAccount]; } };
    try {
      const value = await work({ async execute() {}, select() { return selection; } });
      state.events.push('transaction-committed');
      state.committed = true;
      return value;
    } catch (error) {
      state.code = previousCode;
      state.events.push('transaction-rolled-back');
      throw error;
    } finally { state.activeTransaction = false; }
  });
  return {
    state, context,
    resend: () => plugin.endpoints.sendVerificationOTP(input(context)),
    signup: (account = savedAccount) => {
      context.returned = { token: null, user: account };
      return plugin.hooks.after[0].handler({ context });
    },
  };
}

test('resend waits for post-commit provider acceptance even with a schedule-only background handler', { timeout: 5_000 }, async () => {
  const f = fixture();
  const entered = Promise.withResolvers(), accepted = Promise.withResolvers();
  f.state.deliver = async () => { entered.resolve(); await accepted.promise; };
  let settled = false;
  const operation = f.resend().finally(() => { settled = true; });
  try {
    await Promise.race([entered.promise, operation.then(() => assert.fail('Resend settled before provider work began.'))]);
    await nextTurn();
    assert.equal(settled, false, 'A pending provider call must not report resend success.');
    assert.equal(f.state.code, 'new-code');
    assert.equal(f.state.activeTransaction, false);
    assert.deepEqual(f.state.events, ['transaction-started', 'transaction-committed', 'delivery-started']);
    accepted.resolve();
    assert.deepEqual((await operation).response, { success: true });
    assert.equal(f.state.deliveries, 1);
    assert.equal(f.state.events.at(-1), 'delivery-accepted');
  } finally { accepted.resolve(); await operation; }
});

for (const name of ['provider rejection', 'network timeout']) {
  test(`resend ${name} returns a sanitized delivery error after code commit`, async () => {
    const f = fixture();
    f.state.deliver = async () => { throw new Error(`Synthetic private ${name}`); };
    await assert.rejects(f.resend(), error => {
      assert.equal(error.statusCode, 503);
      assert.equal(error.body.code, 'EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE');
      assert(!JSON.stringify(error.body).includes('Synthetic private'));
      return true;
    });
    assert.equal(f.state.code, 'new-code', 'Provider failure must not undo committed native code storage.');
    assert.equal(f.context.responseHeaders.has('set-cookie'), false);
    assert.equal(f.context.responseHeaders.has('location'), false);
    assert.equal(f.context.newSession, null);
    assert.equal(f.state.events.includes('transaction-rolled-back'), false);
  });
}

test('signup reports delivery-unavailable after account/code commit instead of a success receipt', async () => {
  const f = fixture();
  f.state.deliver = async () => { throw new Error('Synthetic private provider rejection'); };
  const result = await f.signup();
  assert.equal(result.emailVerification, 'delivery-unavailable');
  assert.deepEqual(result.user, savedAccount);
  assert.equal(result.token, null);
  assert.equal(f.state.code, 'new-code');
  assert.equal(f.state.deliveries, 1);
});

test('signup storage failure retains its distinct unconfirmed receipt and never sends', async () => {
  const f = fixture();
  f.state.failStorage = true;
  assert.equal((await f.signup()).emailVerification, 'unconfirmed');
  assert.equal(f.state.code, 'previous-code');
  assert.equal(f.state.deliveries, 0);
});

test('neutral duplicate signup preserves the requested receipt without replacing or sending a code', async () => {
  const f = fixture();
  assert.equal((await f.signup({ ...savedAccount, id: 'neutral-synthetic-id' })).emailVerification, 'requested');
  assert.equal(f.state.code, 'previous-code');
  assert.equal(f.state.deliveries, 0);
});
