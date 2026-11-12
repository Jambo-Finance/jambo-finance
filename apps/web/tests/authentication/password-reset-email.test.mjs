import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const { Request, URL } = globalThis;
const source = await readFile(new URL('../../src/server/authentication/email.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;

function fixture({ failRender = false, failSend = false } = {}) {
  const calls = [];
  const loaded = { exports: {} };
  const dependencies = {
    'server-only': {},
    '../../email/copy': { getEmailContent(template, locale) {
      calls.push({ type: 'content', template, locale });
      return { template, locale };
    } },
    '../../email/render': { async renderEmail(input) {
      calls.push({ type: 'render', input });
      if (failRender) throw new Error('synthetic-render-failure');
      return { subject: 'Synthetic subject', text: 'Synthetic text', html: '<p>Synthetic HTML</p>' };
    } },
    '../email': { async sendEmail(input) {
      calls.push({ type: 'send', input });
      if (failSend) throw new Error('synthetic-send-failure');
    } },
  };
  new Function('module', 'exports', 'require', compiled)(loaded, loaded.exports, name => {
    assert.ok(Object.hasOwn(dependencies, name), `Unexpected runtime dependency: ${name}`);
    return dependencies[name];
  });
  return { ...loaded.exports, calls };
}

test('reset callback uses the shared reset template and only the native link and recipient', async () => {
  const f = fixture();
  const url = 'https://example.test/api/auth/reset-password/synthetic-token?callbackURL=%2Fen%2Freset-password';
  await f.sendPasswordResetEmail({ user: { email: 'synthetic@example.invalid' }, url, token: 'not-a-second-url' },
    new Request('https://example.test/api/auth/request-password-reset', { headers: { 'x-jambo-finance-locale': 'sw' } }));
  assert.deepEqual(f.calls[0], { type: 'content', template: 'reset-password', locale: 'sw' });
  const rendered = f.calls[1].input;
  assert.equal(rendered.template, 'reset-password');
  assert.equal(rendered.locale, 'sw');
  assert.equal(rendered.actionUrl, url);
  assert.ok(rendered.sentAt instanceof Date);
  assert.equal(Object.hasOwn(rendered, 'token'), false);
  assert.deepEqual(f.calls[2], { type: 'send', input: { to: 'synthetic@example.invalid',
    subject: 'Synthetic subject', text: 'Synthetic text', html: '<p>Synthetic HTML</p>', omitReplyTo: true } });
});

test('absent or invalid reset language defaults to English without trusting cookies or body flags', async () => {
  for (const language of [undefined, '', 'SW', 'fr']) {
    const f = fixture();
    await f.sendPasswordResetEmail({ user: { email: 'synthetic@example.invalid' }, url: 'https://example.test/reset', token: 'synthetic' },
      language === undefined ? undefined : new Request('https://example.test', {
        headers: { 'x-jambo-finance-locale': language, cookie: 'JAMBO_FINANCE_LOCALE=sw' },
      }));
    assert.equal(f.calls[0].locale, 'en');
  }
});

test('verification callback retains its existing template after sharing email rendering', async () => {
  const f = fixture();
  const url = 'https://example.test/api/auth/verify-email?token=synthetic';
  await f.sendVerificationEmail({ user: { email: 'synthetic@example.invalid' }, url }, undefined);
  assert.equal(f.calls[0].template, 'verify-email');
  assert.equal(f.calls[1].input.actionUrl, url);
  assert.equal(f.calls[2].input.to, 'synthetic@example.invalid');
});

test('render/send failures propagate to the maintained callback owner without false delivery success', async () => {
  const input = { user: { email: 'synthetic@example.invalid' }, url: 'https://example.test/reset', token: 'synthetic' };
  const render = fixture({ failRender: true });
  await assert.rejects(render.sendPasswordResetEmail(input, undefined), /synthetic-render-failure/);
  assert.equal(render.calls.some(call => call.type === 'send'), false);
  const send = fixture({ failSend: true });
  await assert.rejects(send.sendPasswordResetEmail(input, undefined), /synthetic-send-failure/);
});
