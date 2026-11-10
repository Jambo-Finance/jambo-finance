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
