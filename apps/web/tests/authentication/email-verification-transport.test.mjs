import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const require = createRequire(new URL('../../package.json', import.meta.url));
const ts = require('typescript');
const native = new Map(['better-auth/react', 'better-auth/client/plugins',
  '@better-auth/passkey/client', 'zustand/vanilla'].map(name => [name, require(name)]));
const compiled = new Map();
for (const name of ['flow-store', 'authentication-client', 'setup-state', 'passkey-enrollment-contract']) {
  const source = await readFile(new URL(`../../src/features/authentication/${name}.ts`, import.meta.url), 'utf8');
  const result = ts.transpileModule(source, { reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  assert.equal(result.diagnostics.filter(item => item.category === ts.DiagnosticCategory.Error).length, 0);
  compiled.set(`./${name}`, { source: result.outputText });
}
function load(name) {
  if (native.has(name)) return native.get(name);
  const record = compiled.get(name); assert(record, 'Unexpected OTP transport dependency');
  if (!record.exports) {
    record.exports = {};
    new Function('module', 'exports', 'require', record.source)(record, record.exports, load);
  }
  return record.exports;
}
const { createAuthenticationClient } = load('./authentication-client');
const { createAuthenticationFlowStore } = load('./flow-store');
const { Request, Response } = globalThis;
const origin = 'https://otp-transport.example.invalid';
const email = 'synthetic-existing@example.invalid';
const verificationPath = '/api/auth/email-otp/verify-email';
const version = '11111111-1111-4111-8111-111111111111';

test('installed email OTP SDK and current store preserve verification receipts and authoritative-status failures', async t => {
  const scenarios = [
    { name: 'native success keeps token:null and moves a signed-out flow to explicit sign-in',
      response: { status: true, token: null, user: { id: 'existing-user' } },
      status: { state: 'signed-out' }, expected: { ok: true }, reads: 1, screen: 'sign-in' },
    { name: 'native503 stays unconfirmed without a follow-up read or false verification',
      response: { code: 'EMAIL_VERIFICATION_UNAVAILABLE' }, httpStatus: 503,
      expected: { ok: false, message: 'native.requestUnconfirmed' }, reads: 0 },
    { name: 'missing token acknowledgement cannot be relabelled successful',
      response: { status: true, user: { id: 'existing-user' } },
      expected: { ok: false, message: 'native.requestUnconfirmed' }, reads: 0 },
    { name: 'a failed authoritative status read remains unavailable after a successful native receipt',
      response: { status: true, token: null, user: { id: 'existing-user' } }, statusFails: true,
      expected: { ok: false, message: 'native.requestUnconfirmed' }, reads: 1, unavailable: true },
    { name: 'a different live session after verification cannot be treated as signed-out completion',
      response: { status: true, token: null, user: { id: 'existing-user' } },
      status: { state: 'authenticated', account: { id: 'other-user', email: 'other@example.invalid', emailVerified: true },
        session: { id: 'other-session', factorMethod: 'totp' }, authenticator: 'verified',
        recoveryCodesVersion: version, recoveryCodesAcknowledgedVersion: version,
        hasPasskey: false, setupComplete: true },
      expected: { ok: false, message: 'native.requestUnconfirmed' }, reads: 1 },
  ];
  for (const scenario of scenarios) await t.test(scenario.name, async () => {
    const savedFetch = globalThis.fetch;
    const requests = [];
    let reads = 0;
    try {
      // Only HTTP is substituted: the installed Better Auth client, its plugins
      // and the saved application store remain real. No cookie jar or DB exists.
      globalThis.fetch = async (input, options) => {
        const request = new Request(input, options);
        const url = new URL(request.url);
        assert.equal(url.origin, origin, 'External HTTP is forbidden');
        requests.push({ path: url.pathname, method: request.method, credentials: request.credentials,
          locale: request.headers.get('x-jambo-finance-locale') });
        assert.equal(request.method, 'POST');
        if (url.pathname === '/api/auth/sign-up/email') {
          return Response.json({ token: null, emailVerification: 'requested', user: { id: 'neutral-user' } });
        }
        if (url.pathname === '/api/auth/email-otp/send-verification-otp') {
          const body = await request.json();
          assert(body.email === email && body.type === 'email-verification');
          return Response.json({ success: true });
        }
        assert.equal(url.pathname, verificationPath, 'Unexpected HTTP is forbidden');
        const body = await request.json();
        assert(body.email === email && body.otp === '123456', 'Only the synthetic in-memory code is submitted');
        return Response.json(scenario.response, { status: scenario.httpStatus ?? 200 });
      };
      const store = createAuthenticationFlowStore({ client: createAuthenticationClient(origin),
        callbackURL: `${origin}/sw/sign-in`,
        async acknowledge() { assert.fail('Recovery acknowledgement is outside this test'); },
        async readStatus() {
          reads++;
          if (scenario.statusFails) throw new Error('Synthetic authoritative status failure');
          return scenario.status ?? { state: 'signed-out' };
        },
      });
      await store.register({ name: 'Synthetic Existing Account', email,
        password: 'Synthetic-Existing-Password-42!', confirmPassword: 'Synthetic-Existing-Password-42!' }, 'sw');
      assert.equal(store.getSnapshot().screen, 'email-verification');
      assert.deepEqual(await store.resendEmail('sw'), { ok: true });
      assert.deepEqual(await store.verifyEmailCode('123456', 'sw'), scenario.expected);
      assert.equal(reads, scenario.reads);
      assert.equal(store.getSnapshot().screen, scenario.screen ?? 'email-verification');
      assert.equal(store.getSnapshot().unavailable, scenario.unavailable ?? false);
      assert.equal(store.getSnapshot().emailVerification, scenario.expected.ok ? 'verified' : 'sent');
      assert.deepEqual(requests.map(item => item.path), ['/api/auth/sign-up/email',
        '/api/auth/email-otp/send-verification-otp', verificationPath]);
      assert(requests.every(item => item.credentials === 'include' && item.locale === 'sw'));
      assert(!JSON.stringify(store.getSnapshot()).includes('123456'), 'The email code must not be retained');
    } finally { globalThis.fetch = savedFetch; }
  });
});

test('installed OTP client preserves delivery-unavailable receipts and explicit resend recovery', async () => {
  const savedFetch = globalThis.fetch;
  const requests = [];
  const deliveryFailure = { code: 'EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE', message: 'Synthetic delivery unavailable.' };
  const responses = [
    { status: 503, body: deliveryFailure },
    { status: 200, body: { success: true } },
    { status: 503, body: deliveryFailure },
    { status: 200, body: { success: true } },
  ];
  try {
    globalThis.fetch = async (input, options) => {
      const request = new Request(input, options);
      const url = new URL(request.url);
      assert.equal(url.origin, origin, 'External HTTP is forbidden');
      assert.equal(request.method, 'POST');
      assert.equal(request.credentials, 'include');
      assert.equal(request.headers.get('x-jambo-finance-locale'), 'sw');
      requests.push(url.pathname);
      const body = await request.json();
      assert.equal(body.email, email);
      if (url.pathname === '/api/auth/sign-up/email') {
        return Response.json({ token: null, emailVerification: 'delivery-unavailable', user: { id: 'neutral-user' } });
      }
      assert.equal(url.pathname, '/api/auth/email-otp/send-verification-otp');
      assert.equal(body.type, 'email-verification');
      const response = responses.shift();
      assert.ok(response, 'No hidden or automatic resend is permitted');
      return Response.json(response.body, { status: response.status });
    };
    const store = createAuthenticationFlowStore({ client: createAuthenticationClient(origin),
      callbackURL: `${origin}/sw/sign-in`,
      async acknowledge() { assert.fail('Recovery acknowledgement is outside this test'); },
      async readStatus() { assert.fail('A code request must not establish or inspect a session'); },
    });
    assert.deepEqual(await store.register({ name: 'Synthetic Existing Account', email,
      password: 'Synthetic-Existing-Password-42!', confirmPassword: 'Synthetic-Existing-Password-42!' }, 'sw'), { ok: true });
    assert.equal(store.getSnapshot().emailVerification, 'delivery-unavailable');
    assert.equal(store.getSnapshot().screen, 'email-verification');
    assert.equal(store.getSnapshot().resendAvailableAt, 0);
    assert.deepEqual(await store.resendEmail('sw'), { ok: false, message: 'native.emailCodeDeliveryUnavailable' });
    assert.equal(store.getSnapshot().emailVerification, 'delivery-unavailable');
    assert.equal(store.getSnapshot().resendAvailableAt, 0);
    assert.deepEqual(await store.resendEmail('sw'), { ok: true });
    assert.equal(store.getSnapshot().emailVerification, 'sent');
    const priorCooldown = store.getSnapshot().resendAvailableAt;
    assert.deepEqual(await store.resendEmail('sw'), { ok: false, message: 'native.emailCodeDeliveryUnavailable' });
    assert.equal(store.getSnapshot().emailVerification, 'delivery-unavailable');
    assert.equal(store.getSnapshot().resendAvailableAt, priorCooldown);
    assert.deepEqual(await store.resendEmail('sw'), { ok: true });
    assert.equal(store.getSnapshot().emailVerification, 'sent');
    assert.deepEqual(store.getSnapshot().status, { state: 'signed-out' });
    assert.equal(responses.length, 0);
    assert.deepEqual(requests, ['/api/auth/sign-up/email', ...Array(4).fill('/api/auth/email-otp/send-verification-otp')]);
    assert.equal(JSON.stringify(store.getSnapshot()).includes('Synthetic-Existing-Password'), false);
  } finally { globalThis.fetch = savedFetch; }
});
