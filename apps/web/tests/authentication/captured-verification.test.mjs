import assert from 'node:assert/strict';
import test from 'node:test';
import { URL, URLSearchParams } from 'node:url';
import { createCapturedVerificationRelay, findCapturedVerificationCode, findCapturedVerificationUrl, validateCapturedVerificationUrl } from '../browser/captured-verification.mjs';

const { Headers, Request, Response } = globalThis;
const origin = 'http://localhost:43210';
const link = `${origin}/api/auth/verify-email?token=synthetic-token&callbackURL=${encodeURIComponent(`${origin}/?onboarding=sign-in`)}`;

test('OTP capture accepts one standalone six-digit code and rejects missing or ambiguous codes', () => {
  assert.equal(findCapturedVerificationCode({ text: 'Jambo Finance\n\n012345\n\nExpires in five minutes.' }), '012345');
  for (const message of [undefined, {}, { text: 'Code in URL https://example.invalid/123456' },
    { text: '12345' }, { text: '1234567' }, { text: '123456\n234567' }]) {
    assert.throws(() => findCapturedVerificationCode(message));
  }
});
function fixture({ location = `${origin}/?onboarding=sign-in`, status = 302, gate } = {}) {
  let clock = 10_000, calls = 0, lastRequest;
  const message = { to: 'synthetic@example.invalid', text: `Verify: ${link}` };
  const headers = new Headers({ location });
  headers.append('set-cookie', 'first=synthetic; HttpOnly'); headers.append('set-cookie', 'second=synthetic; HttpOnly');
  const response = new Response(null, { status, headers });
  const local = { messages: [message], native: work => work(), settle: async () => {},
    auth: { handler: async request => { calls++; lastRequest = request; await gate; return response; } } };
  const relay = createCapturedVerificationRelay({ origin, plan: [{ key: 'client', email: message.to }], local,
    record: async (key, path) => { assert.equal(key, 'client'); assert.equal(path, '/verify-email'); return { ip: '192.0.2.1' }; },
    now: () => clock });
  relay.observe('client');
  const request = (body = { key: 'client', ticket: relay.tickets.client }, overrides = {}) => new Request(`${origin}/api/fixture-verification`, {
    method: 'POST', headers: { host: new URL(origin).host, origin, 'content-type': 'application/x-www-form-urlencoded',
      'sec-fetch-site': 'same-origin', cookie: 'session=synthetic', ...overrides }, body: new URLSearchParams(body),
  });
  return { relay, local, message, response, request, calls: () => calls, lastRequest: () => lastRequest,
    expire: () => { clock += 600_000; } };
}

test('captured native URL cannot select another origin, callback or duplicate token', () => {
  assert.equal(validateCapturedVerificationUrl(link, origin).href, link);
  for (const invalid of [link.replace('localhost', 'remote.invalid'), `${link}&token=second`, `${link}&extra=yes`,
    `${link}#fragment`, link.replace('/api/auth/verify-email?', '/other?'),
    link.replace(encodeURIComponent(`${origin}/?onboarding=sign-in`), encodeURIComponent('https://remote.invalid/')),
    link.replace('http://localhost', 'http://name:password@localhost')]) assert.throws(() => validateCapturedVerificationUrl(invalid, origin));
});

test('branded footer links cannot replace the captured action; ambiguous action URLs are denied', () => {
  assert.equal(findCapturedVerificationUrl({ text: `Home https://jambofinance.com\nVerify [${link}]\nAgain ${link}` }, origin).href, link);
  assert.throws(() => findCapturedVerificationUrl({ text: `Only https://jambofinance.com` }, origin));
  assert.throws(() => findCapturedVerificationUrl({ text: `${link}\n${link.replace('synthetic-token', 'different-token')}` }, origin));
});

test('browser relay returns the original native redirect and separate cookies once', async () => {
  const f = fixture();
  const result = await f.relay.handle(f.request());
  assert.equal(result, f.response); assert.equal(result.status, 302);
  assert.equal(result.headers.get('location'), `${origin}/?onboarding=sign-in`);
  assert.equal(result.headers.getSetCookie().length, 2);
  assert.equal(f.lastRequest().url, link); assert.equal(f.lastRequest().method, 'GET');
  assert.equal(f.lastRequest().headers.get('cookie'), 'session=synthetic');
  assert.equal(f.lastRequest().headers.get('x-forwarded-for'), '192.0.2.1');
  assert.equal(f.lastRequest().headers.has('content-type'), false);
  assert.equal(f.local.messages.length, 0);
  assert.deepEqual(f.relay.report(), { messages: 1, htmlMessages: 0, nativeRedirects: 1, nativeSetCookieHeaders: 2, liveEmailsSent: false });
  assert.equal((await f.relay.handle(f.request())).status, 403); assert.equal(f.calls(), 1);
});

test('wrong actor/ticket, changed capture, expiry and cross-origin form cannot call native verification', async () => {
  for (const kind of ['actor', 'ticket', 'changed', 'expired', 'origin', 'host', 'site', 'contentType', 'duplicate']) {
    const f = fixture(); let request;
    if (kind === 'changed') f.message.text = f.message.text.replace('synthetic-token', 'another-token');
    if (kind === 'expired') f.expire();
    if (kind === 'actor') request = f.request({ key: 'other', ticket: f.relay.tickets.client });
    else if (kind === 'ticket') request = f.request({ key: 'client', ticket: 'not-the-ticket' });
    else if (kind === 'duplicate') request = f.request([['key', 'client'], ['key', 'client']]);
    else request = f.request(undefined, { ...(kind === 'origin' ? { origin: 'https://remote.invalid' } : {}),
      ...(kind === 'host' ? { host: 'other.invalid' } : {}), ...(kind === 'site' ? { 'sec-fetch-site': 'cross-site' } : {}),
      ...(kind === 'contentType' ? { 'content-type': 'application/json' } : {}) });
    assert.ok([400, 403].includes((await f.relay.handle(request)).status), kind); assert.equal(f.calls(), 0, kind);
  }
});

test('ticket is consumed before awaiting native work; unsafe redirects never reach the browser', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ gate }); const first = f.relay.handle(f.request());
  try { assert.equal((await f.relay.handle(f.request())).status, 403); }
  finally { release(); }
  assert.equal(await first, f.response); assert.equal(f.calls(), 1);
  for (const options of [{ status: 200 }, { location: 'https://remote.invalid/' }, { location: `${origin}/?onboarding=sign-in#fragment` }]) {
    const unsafe = fixture(options);
    await assert.rejects(unsafe.relay.handle(unsafe.request()));
    assert.equal((await unsafe.relay.handle(unsafe.request())).status, 403); assert.equal(unsafe.calls(), 1);
  }
});
