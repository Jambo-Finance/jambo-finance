import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url)), requireApp = createRequire(path.join(app, 'package.json'));
const ts = requireApp('typescript');
const compiled = ts.transpileModule(await readFile(path.join(app, 'src/server/general-support/guest-proof.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const loaded = { exports: {} };
new Function('module', 'exports', 'require', compiled)(loaded, loaded.exports, specifier => {
  if (specifier === 'server-only') return {};
  if (specifier === '../../database/general-support-access') return {};
  if (specifier === '../../database/general-support') return {};
  if (['node:crypto', 'better-auth/api', 'drizzle-orm'].includes(specifier)) return requireApp(specifier);
  assert.fail(`Unexpected ticket proof dependency ${specifier}`);
});
const proof = loaded.exports, key = 'synthetic-general-support-proof-key-32-characters';
const { Headers } = globalThis;

test('proof utilities never use Auth cookies; ticket cookies are host-only and HTTPS protected', () => {
  const nonce = proof.browserNonce();
  assert.match(nonce, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(proof.readBrowserNonce(new Headers({ cookie: 'better-auth.session_token=native-private-value' }), 'https://jambofinance.com'), undefined);
  const cookie = proof.guestCookie('https://jambofinance.com', nonce);
  assert.match(cookie, /^__Host-jambo-finance-general-support=/);
  for (const required of ['Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=1800', 'Secure']) assert.ok(cookie.includes(required));
  assert.ok(!cookie.includes('Domain='));
  assert.equal(proof.readBrowserNonce(new Headers({ cookie }), 'https://jambofinance.com'), nonce);
  const local = proof.guestCookie('http://localhost:3000', nonce);
  assert.ok(!local.startsWith('__Host-')); assert.ok(!local.includes('; Secure')); assert.ok(local.includes('HttpOnly'));
  assert.match(proof.guestCookie('https://jambofinance.com', '', 0), /Max-Age=0/);
  assert.throws(() => proof.readBrowserNonce(new Headers({ cookie: `${cookie}; __Host-jambo-finance-general-support=${proof.browserNonce()}` }),
    'https://jambofinance.com'), error => error.body.code === 'GENERAL_GUEST_BROWSER_REQUIRED');
});

test('HMAC domains separate codes, verification retries and hashed budgets', () => {
  const code = proof.proofHmac(key, 'code', 'challenge:123456');
  assert.match(code, /^[a-f0-9]{64}$/); assert.ok(!code.includes('123456'));
  assert.notEqual(code, proof.proofHmac(key, 'attempt', 'challenge:123456'));
  assert.notEqual(code, proof.proofHmac(key, 'code', 'other-challenge:123456'));
  assert.equal(proof.sameDigest(code, code), true); assert.equal(proof.sameDigest(code, 'bad'), false);
  assert.throws(() => proof.proofHmac('short', 'code', '123456'), error => error.statusCode === 503);
});

test('database proof clock preserves milliseconds and rejects unusable timestamps', async () => {
  const exact = new Date('2026-11-09T00:00:00.987Z');
  const read = await proof.guestNow({ execute: async () => ({ rows: [{ now: exact }] }) });
  assert.equal(read.getTime(), exact.getTime()); assert.notEqual(read, exact);
  assert.equal((await proof.guestNow({ execute: async () => ({ rows: [{ now: exact.toISOString() }] }) })).getTime(), exact.getTime());
  for (const now of [null, undefined, 'infinity', new Date(Number.NaN)]) {
    await assert.rejects(() => proof.guestNow({ execute: async () => ({ rows: [{ now }] }) }), error => error.body.code === 'GENERAL_GUEST_UNAVAILABLE');
  }
});

test('expected proof context is strict and cannot select another ticket/generation', () => {
  const binding = { viewerId: '11111111-1111-4111-8111-111111111111', ticketId: '22222222-2222-4222-8222-222222222222',
    revision: 2, expiresAt: '2026-11-09T00:30:00.000Z' };
  assert.deepEqual(proof.guestExpectedBinding(binding), binding);
  assert.throws(() => proof.guestExpectedBinding({ ...binding, verified: true }), error => error.statusCode === 400);
  assert.throws(() => proof.guestExpectedBinding({ ...binding, revision: 0 }), error => error.statusCode === 400);
  const access = { ...binding, expiresAt: new Date(binding.expiresAt) };
  proof.assertGuestBinding(access, binding);
  for (const changed of [{ ...binding, revision: 3 }, { ...binding, ticketId: binding.viewerId }, { ...binding, expiresAt: '2026-11-09T00:31:00.000Z' }]) {
    assert.throws(() => proof.assertGuestBinding(access, changed), error => error.body.code === 'GENERAL_GUEST_CONTEXT_CHANGED');
  }
});
