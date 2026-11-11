import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import { findCapturedVerificationCode } from '../browser/captured-verification.mjs';

const require = createRequire(import.meta.url);
const { Request } = globalThis;
const ts = require('typescript');
const sourceRoot = fileURLToPath(new URL('../../src/', import.meta.url));
const catalogRoot = fileURLToPath(new URL('../../message-catalogs/', import.meta.url));
const emailSourceRoot = path.join(sourceRoot, 'email') + path.sep;
const callbackPath = path.join(sourceRoot, 'server/authentication/email.ts');
const transportPath = path.join(sourceRoot, 'server/email');
const portableComponentPath = fileURLToPath(new URL('../../../../packages/mail/src/components/guiding-thread-email.tsx', import.meta.url));

// Compile only the actual email modules in memory. The real React Email/next-intl
// renderers run; the sole delivery boundary is captured before any AWS import.
function fixture({ failSend = false } = {}) {
  const cache = new Map();
  const sent = [];
  function load(filename) {
    if (filename.endsWith('.json')) {
      assert.ok(filename.startsWith(catalogRoot), 'Only owned message catalogs may load.');
      return JSON.parse(readFileSync(filename, 'utf8'));
    }
    assert.ok(filename.startsWith(emailSourceRoot) || filename === callbackPath || filename === portableComponentPath,
      `Unexpected source dependency: ${filename}`);
    if (cache.has(filename)) return cache.get(filename).exports;
    const loaded = { exports: {} };
    cache.set(filename, loaded);
    const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), { fileName: filename, reportDiagnostics: true, compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
    } });
    assert.equal(compiled.diagnostics.filter(item => item.category === ts.DiagnosticCategory.Error).length, 0);
    new Function('module', 'exports', 'require', compiled.outputText)(loaded, loaded.exports, name => {
      if (name === 'server-only') return {};
      if (name === '@jambo-finance/mail/components/guiding-thread-email') return load(portableComponentPath);
      if (name.startsWith('.')) {
        const candidate = path.resolve(path.dirname(filename), name);
        if (candidate === transportPath) return { async sendEmail(message) {
          if (failSend) throw new Error('synthetic-send-failure');
          sent.push(message);
        } };
        const selected = ['', '.ts', '.tsx', '/index.tsx'].map(extension => candidate + extension)
          .find(value => existsSync(value) && !value.endsWith('/email/templates'));
        assert.ok(selected, `Missing email source: ${name}`);
        return load(selected);
      }
      assert.ok(['react', 'react/jsx-runtime', 'react-email', 'next-intl', '@jambo-finance/mail/types'].includes(name),
        `Unexpected runtime dependency: ${name}`);
      return require(name);
    });
    return loaded.exports;
  }
  return {
    ...load(path.join(sourceRoot, 'email/copy.ts')),
    ...load(path.join(sourceRoot, 'email/render.tsx')),
    ...load(callbackPath),
    sent,
  };
}

const sentAt = new Date('2026-11-09T08:00:00.000Z');
const sampleCode = '012345';

test('OTP capture accepts one standalone six-digit code and rejects missing or ambiguous codes', () => {
  assert.equal(findCapturedVerificationCode({ text: 'Jambo Finance\n\n012345\n\nExpires in five minutes.' }), '012345');
  for (const message of [undefined, {}, { text: 'Code in URL https://example.invalid/123456' },
    { text: '12345' }, { text: '1234567' }, { text: '123456\n234567' }]) {
    assert.throws(() => findCapturedVerificationCode(message));
  }
});

for (const locale of ['en', 'sw']) {
  test(`verification code renders as readable HTML/text without an action URL (${locale})`, async () => {
    const f = fixture();
    const content = f.getEmailVerificationCodeContent(locale);
    const message = await f.renderEmail({ template: 'verify-email', locale, content,
      verificationCode: sampleCode, sentAt });
    assert.equal(message.subject, content.subject);
    assert.ok(message.html.includes(sampleCode));
    assert.ok(message.text.includes(sampleCode), 'Leading zero must survive text conversion.');
    assert.ok(message.text.includes(content.expiry));
    assert.match(content.expiry, /5/);
    assert.ok(message.html.includes(`lang="${locale === 'sw' ? 'sw-TZ' : 'en'}"`));
    assert.doesNotMatch(message.html, /<a(?:\s|>)/i);
    assert.doesNotMatch(message.html, /class="mail-action"/);
    assert.doesNotMatch(message.text, /https?:\/\//);
    assert.equal(message.subject.includes(sampleCode), false);
    assert.equal(Object.hasOwn(content, 'cta'), false);
    assert.equal(Object.hasOwn(content, 'fallback'), false);
    assert.ok(message.text.includes('© 2026 Jambo Finance'));
    assert.equal(f.sent.length, 0, 'Rendering must not send.');
  });
}

test('link verification and password-reset email rendering remain available', async () => {
  const f = fixture();
  for (const template of ['verify-email', 'reset-password']) {
    const content = f.getEmailContent(template, 'en');
    const actionUrl = `https://example.invalid/${template}?token=synthetic-only`;
    const rendered = await f.renderEmail({ template, locale: 'en', content, actionUrl, sentAt });
    assert.ok(rendered.html.includes('mail-action'));
    assert.ok(rendered.text.includes(actionUrl));
    assert.ok(rendered.text.includes(content.intro));
    assert.equal(rendered.text.includes(sampleCode), false);
  }
});

test('verification code input rejects links, other template purposes and malformed digits', async () => {
  const f = fixture();
  const valid = { template: 'verify-email', locale: 'en',
    content: f.getEmailVerificationCodeContent('en'), verificationCode: sampleCode, sentAt };
  for (const verificationCode of ['', '12345', '1234567', '12 345', '１２３４５６', '<b>12</b>', undefined]) {
    await assert.rejects(f.renderEmail({ ...valid, verificationCode }), /six numeric digits/);
  }
  await assert.rejects(f.renderEmail({ ...valid, actionUrl: 'https://example.invalid/?otp=' + sampleCode }), /must not include an action URL/);
  await assert.rejects(f.renderEmail({ ...valid, template: 'reset-password' }), /another template/);
  for (const key of ['codeLabel', 'expiry']) {
    await assert.rejects(f.renderEmail({ ...valid, content: { ...valid.content, [key]: '' } }), /localized email content/);
  }
});

test('shared code-email copy remains escaped and header controls remain rejected', async () => {
  const f = fixture();
  const input = { template: 'verify-email', locale: 'en',
    content: f.getEmailVerificationCodeContent('en'), verificationCode: sampleCode, sentAt };
  const rendered = await f.renderEmail({ ...input, content: { ...input.content, intro: '<script>synthetic</script>' } });
  assert.ok(rendered.html.includes('&lt;script&gt;synthetic&lt;/script&gt;'));
  assert.doesNotMatch(rendered.html, /<script>synthetic/);
  await assert.rejects(f.renderEmail({ ...input, content: { ...input.content, subject: 'Unsafe\r\nBcc: synthetic' } }), /header control/);
});

test('native OTP sender uses only the email-verification purpose and explicit request locale', async () => {
  const f = fixture();
  await f.sendEmailVerificationOTP({ email: 'synthetic@example.invalid', otp: sampleCode, type: 'email-verification' },
    new Request('https://example.invalid/api/auth/email-otp/send-verification-otp', {
      headers: { 'x-jambo-finance-locale': 'sw' },
    }));
  assert.equal(f.sent.length, 1);
  const message = f.sent[0];
  assert.equal(message.to, 'synthetic@example.invalid');
  assert.equal(message.subject, f.getEmailVerificationCodeContent('sw').subject);
  assert.ok(message.text.includes(sampleCode));
  assert.ok(message.html.includes('lang="sw-TZ"'));
  assert.equal(Object.hasOwn(message, 'otp'), false);
  assert.equal(Object.hasOwn(message, 'actionUrl'), false);
  assert.doesNotMatch(message.html, /<a(?:\s|>)/i);
});

test('missing or invalid OTP locale defaults to English without consulting cookies', async () => {
  for (const language of [undefined, '', 'SW', 'fr']) {
    const f = fixture();
    const request = language === undefined ? undefined : new Request('https://example.invalid/', {
      headers: { 'x-jambo-finance-locale': language, cookie: 'JAMBO_FINANCE_LOCALE=sw' },
    });
    await f.sendEmailVerificationOTP({ email: 'synthetic@example.invalid', otp: sampleCode, type: 'email-verification' }, request);
    assert.equal(f.sent[0].subject, f.getEmailVerificationCodeContent('en').subject);
  }
});

test('unsupported native OTP purposes and invalid codes never reach transport', async () => {
  const f = fixture();
  for (const type of ['sign-in', 'forget-password', 'change-email']) {
    await assert.rejects(f.sendEmailVerificationOTP({ email: 'synthetic@example.invalid', otp: sampleCode, type }), /Only email-verification/);
  }
  for (const otp of ['12345', '1234567', '12 345', '１２３４５６', null]) {
    await assert.rejects(f.sendEmailVerificationOTP({ email: 'synthetic@example.invalid', otp, type: 'email-verification' }), /six numeric digits/);
  }
  assert.equal(f.sent.length, 0);
});

test('OTP delivery failure propagates instead of reporting successful sending', async () => {
  const f = fixture({ failSend: true });
  await assert.rejects(f.sendEmailVerificationOTP({ email: 'synthetic@example.invalid', otp: sampleCode,
    type: 'email-verification' }), /synthetic-send-failure/);
  assert.equal(f.sent.length, 0);
});
