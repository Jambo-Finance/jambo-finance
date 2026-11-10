// Private browser-test mail relay. Never imported by a product route.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { URL, URLSearchParams } from 'node:url';

const { Headers, Request, Response } = globalThis;

// Codes are read only from a captured synthetic message, never a mailbox or a
// product API. The typed email renderer puts the code on its own text line.
export function findCapturedVerificationCode(message) {
  assert.equal(typeof message?.text, 'string', 'CAPTURED_NATIVE_MESSAGE_REQUIRED');
  const matches = [...message.text.matchAll(/^\s*(\d{6})\s*$/gm)];
  assert.equal(matches.length, 1, 'ONE_CAPTURED_NATIVE_VERIFICATION_CODE_REQUIRED');
  return matches[0][1];
}

export function validateCapturedVerificationUrl(value, origin) {
  const url = new URL(value);
  const keys = [...url.searchParams.keys()];
  assert.ok(url.origin === origin && !url.username && !url.password && !url.hash
    && url.pathname === '/api/auth/verify-email' && keys.length === 2
    && new Set(keys).size === 2 && keys.every(key => ['token', 'callbackURL'].includes(key))
    && url.searchParams.get('token') && url.searchParams.get('callbackURL') === `${origin}/?onboarding=sign-in`,
  'CAPTURED_NATIVE_VERIFICATION_TARGET_REQUIRED');
  return url;
}

export function findCapturedVerificationUrl(message, origin) {
  assert.equal(typeof message?.text, 'string', 'CAPTURED_NATIVE_MESSAGE_REQUIRED');
  const matches = new Set();
  for (const [candidate] of message.text.matchAll(/https?:\/\/[^\s<>"']+/g)) {
    try { matches.add(validateCapturedVerificationUrl(candidate.replace(/[\]),]+$/, ''), origin).href); }
    catch { /* A branded message may also contain non-action footer links. */ }
  }
  assert.equal(matches.size, 1, 'ONE_CAPTURED_NATIVE_VERIFICATION_TARGET_REQUIRED');
  return new URL([...matches][0]);
}

export function createCapturedVerificationRelay({ origin, plan, local, record, now = Date.now }) {
  const expected = new URL(origin);
  assert.ok(expected.origin === origin && expected.hostname === 'localhost' && expected.protocol === 'http:' && expected.port);
  const states = new Map(plan.map(person => [person.key, { person, ticket: randomBytes(32).toString('base64url'), consumed: false }]));
  const counts = { messages: 0, htmlMessages: 0, nativeRedirects: 0, nativeSetCookieHeaders: 0 };
  const denied = status => Response.json({}, { status, headers: { 'Cache-Control': 'private, no-store' } });
  return Object.freeze({
    tickets: Object.freeze(Object.fromEntries([...states].map(([key, value]) => [key, value.ticket]))),
    report: () => Object.freeze({ ...counts, liveEmailsSent: false }),
    observe(key) {
      const state = states.get(key);
      assert.ok(state && !state.consumed, 'PLANNED_UNCONSUMED_VERIFICATION_REQUIRED');
      const message = [...local.messages].reverse().find(item => item.to === state.person.email);
      assert.ok(message, 'PLANNED_CAPTURED_MESSAGE_REQUIRED');
      const url = findCapturedVerificationUrl(message, origin);
      if (state.message !== message) {
        counts.messages++;
        if (typeof message.html === 'string' && message.html.length) counts.htmlMessages++;
      }
      state.message = message; state.url = url.href; state.expires = now() + 10 * 60_000;
    },
    async handle(request) {
      const url = new URL(request.url);
      if (url.origin !== origin || url.pathname !== '/api/fixture-verification' || url.search || url.hash
        || request.method !== 'POST' || request.headers.get('host') !== expected.host
        || request.headers.get('origin') !== origin
        || (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')
        || request.headers.get('content-type')?.split(';', 1)[0] !== 'application/x-www-form-urlencoded') return denied(403);
      const input = new URLSearchParams(await request.text());
      if (Array.from(input.keys()).length !== 2 || input.getAll('key').length !== 1 || input.getAll('ticket').length !== 1) return denied(400);
      const state = states.get(input.get('key'));
      if (!state || state.consumed || input.get('ticket') !== state.ticket || !state.expires || now() >= state.expires
        || !local.messages.includes(state.message) || state.message.to !== state.person.email) return denied(403);
      const link = findCapturedVerificationUrl(state.message, origin);
      if (link.href !== state.url) return denied(403);
      state.consumed = true; // Atomic before the first await: no replay or parallel native verification.
      const ledger = await record(state.person.key, '/verify-email');
      const headers = new Headers(request.headers);
      headers.delete('content-type'); headers.delete('content-length');
      headers.set('x-forwarded-for', ledger.ip);
      const result = await local.native(() => local.auth.handler(new Request(link, { headers, redirect: 'manual' })));
      await local.settle();
      assert.equal(result.status, 302, 'NATIVE_BROWSER_VERIFICATION_REDIRECT_REQUIRED');
      assert.ok(result.headers.get('location'), 'NATIVE_BROWSER_VERIFICATION_LOCATION_REQUIRED');
      assert.equal(new URL(result.headers.get('location'), origin).href, `${origin}/?onboarding=sign-in`,
        'NATIVE_BROWSER_VERIFICATION_CALLBACK_REQUIRED');
      counts.nativeRedirects++; counts.nativeSetCookieHeaders += result.headers.getSetCookie().length;
      local.messages.splice(local.messages.indexOf(state.message), 1);
      return result; // Preserve the ORIGINAL native redirect and separate Set-Cookie headers.
    },
  });
}
