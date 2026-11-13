import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

// Execute the actual wrapper and portable transport in memory with an explicit
// environment and an injected fetch. The tests make no network requests.
const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const typescript = requireApp('typescript');
const source = await readFile(path.join(app, 'src/server/email.ts'), 'utf8');
const compiled = typescript.transpileModule(source, {
  fileName: 'email.ts', reportDiagnostics: true,
  compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
});
assert.equal(compiled.diagnostics.filter(item => item.category === typescript.DiagnosticCategory.Error).length, 0);
const transportSource = await readFile(path.resolve(app, '../../packages/mail/src/transport.ts'), 'utf8');
const compiledTransport = typescript.transpileModule(transportSource, {
  fileName: 'transport.ts', reportDiagnostics: true,
  compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
});
assert.equal(compiledTransport.diagnostics.filter(item => item.category === typescript.DiagnosticCategory.Error).length, 0);

const authenticationSource = await readFile(path.join(app, 'src/server/authentication/email.ts'), 'utf8');
const compiledAuthentication = typescript.transpileModule(authenticationSource, {
  fileName: 'authentication/email.ts', reportDiagnostics: true,
  compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
});
assert.equal(compiledAuthentication.diagnostics.filter(item => item.category === typescript.DiagnosticCategory.Error).length, 0);

function fixture(overrides = {}) {
  const requests = [];
  let handler = async () => accepted('req-synthetic');
  const env = {
    ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
    ZEPTOMAIL_FROM_ADDRESS: 'accounts@example.invalid',
    ZEPTOMAIL_SEND_TOKEN: 'synthetic-authentication-key',
    ...overrides,
  };
  const fetch = async (url, options) => {
    requests.push({ url, options, payload: JSON.parse(options.body) });
    return handler();
  };
  const transport = { exports: {} };
  new Function('exports', 'module', 'require', 'process', 'globalThis', compiledTransport.outputText)(
    transport.exports, transport, specifier => {
      assert.equal(specifier, 'node:buffer', 'Unexpected portable transport dependency');
      return requireApp(specifier);
    }, { env }, { fetch },
  );
  const loaded = { exports: {} };
  new Function('exports', 'module', 'require', 'process', compiled.outputText)(
    loaded.exports, loaded, specifier => {
      if (specifier === 'server-only') return {};
      assert.equal(specifier, '@jambo-finance/mail/transport', 'Unexpected wrapper dependency');
      return transport.exports;
    }, { env },
  );
  const authentication = { exports: {} };
  const authenticationDependencies = {
    'server-only': {},
    '../email': loaded.exports,
    '../../email/copy': { getEmailContent() {}, getEmailVerificationCodeContent() {} },
    '../../email/render': { async renderEmail() {
      return { subject: 'Synthetic Auth subject', text: 'Synthetic Auth body' };
    } },
  };
  new Function('exports', 'module', 'require', compiledAuthentication.outputText)(
    authentication.exports, authentication, specifier => {
      assert.ok(Object.hasOwn(authenticationDependencies, specifier), 'Unexpected Auth mail dependency');
      return authenticationDependencies[specifier];
    },
  );
  return { ...loaded.exports, ...authentication.exports, requests, setHandler(value) { handler = value; } };
}

const accepted = requestId => globalThis.Response.json({ data: [{ code: 'EM_104' }], request_id: requestId });

const message = {
  to: 'recipient@example.invalid',
  subject: 'Synthetic verification subject',
  text: 'Synthetic verification body',
  html: '<p>Synthetic verification body</p>',
};

function assertTrackingDisabled(payload) {
  assert.equal(payload.track_opens, false);
  assert.equal(payload.track_clicks, false);
}

test('the web sender submits to ZeptoMail and carries the configured Lark Reply-To', async () => {
  const f = fixture({
    ZEPTOMAIL_API_URL: ' https://cpaas.zoho.com/v1.1/email ',
    ZEPTOMAIL_FROM_ADDRESS: ' accounts@example.invalid ',
    ZEPTOMAIL_REPLY_TO_ADDRESS: ' accounts@jambofinance.com ',
  });
  assert.equal(f.requests.length, 0, 'Importing the sender must not submit a message.');
  assert.equal(await f.sendEmail(message), 'zeptomail:req-synthetic');
  assert.equal(f.requests.length, 1);
  const { url, options, payload } = f.requests[0];
  assert.equal(url, 'https://cpaas.zoho.com/v1.1/email');
  assert.equal(options.headers.Authorization, 'Zoho-enczapikey synthetic-authentication-key');
  assert.deepEqual(payload, {
    from: { address: 'accounts@example.invalid' }, to: [{ email_address: { address: message.to } }],
    subject: message.subject, textbody: message.text, htmlbody: message.html,
    reply_to: [{ address: 'accounts@jambofinance.com' }], track_opens: false, track_clicks: false,
  });
});

test('verification links, OTPs and password resets omit the configured Lark Reply-To', async () => {
  const f = fixture({ ZEPTOMAIL_REPLY_TO_ADDRESS: 'replies@example.invalid' });
  const user = { email: message.to };
  await f.sendVerificationEmail({ user, url: 'https://example.invalid/verify' });
  await f.sendEmailVerificationOTP({ email: user.email, otp: '012345', type: 'email-verification' });
  await f.sendPasswordResetEmail({ user, url: 'https://example.invalid/reset' });
  assert.equal(f.requests.length, 3);
  for (const { payload } of f.requests) {
    assert.equal(Object.hasOwn(payload, 'reply_to'), false);
    assert.deepEqual(payload.from, { address: 'accounts@example.invalid' });
    assertTrackingDisabled(payload);
  }
});

test('a text-only web message keeps its configured Reply-To', async () => {
  const f = fixture({ ZEPTOMAIL_REPLY_TO_ADDRESS: 'replies@example.invalid' });
  await f.sendEmail({ ...message, html: undefined });
  const { payload } = f.requests[0];
  assert.deepEqual(payload.from, { address: 'accounts@example.invalid' });
  assert.deepEqual(payload.reply_to, [{ address: 'replies@example.invalid' }]);
  assert.equal(payload.htmlbody, undefined);
  assertTrackingDisabled(payload);
});

test('when Reply-To is absent the web sender leaves replies addressed to From', async () => {
  const f = fixture();
  await f.sendEmail(message);
  assert.deepEqual(f.requests[0].payload.from, { address: 'accounts@example.invalid' });
  assert.equal(f.requests[0].payload.reply_to, undefined);
});

test('each web message keeps its own recipient and content', async () => {
  const f = fixture();
  await f.sendEmail(message);
  const second = { to: 'second@example.invalid', subject: 'Uthibitishaji', text: 'Thibitisha anwani yako.' };
  await f.sendEmail(second);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.requests.map(({ payload }) => payload.to), [message.to, second.to].map(address => [{ email_address: { address } }]));
  assert.equal(f.requests[1].payload.subject, second.subject);
  assert.equal(f.requests[1].payload.textbody, second.text);
  for (const { payload } of f.requests) assertTrackingDisabled(payload);
});

test('a provider rejection is sanitized and the web sender makes no automatic retry', async () => {
  const f = fixture();
  f.setHandler(async () => new globalThis.Response('synthetic private rejection', { status: 401 }));
  await assert.rejects(f.sendEmail(message), { message: 'ZeptoMail returned HTTP 401.' });
  assert.equal(f.requests.length, 1);
  f.setHandler(async () => accepted('req-confirmed-retry'));
  assert.equal(await f.sendEmail(message), 'zeptomail:req-confirmed-retry');
  assert.equal(f.requests.length, 2);
});

test('sending remains pending until the ZeptoMail API confirms the request', async () => {
  const f = fixture();
  let confirm;
  f.setHandler(() => new Promise(resolve => { confirm = resolve; }));
  let settled = false;
  const pending = f.sendEmail(message).then(value => { settled = true; return value; });
  await Promise.resolve();
  assert.equal(settled, false);
  confirm(accepted('req-confirmed-after-wait'));
  assert.equal(await pending, 'zeptomail:req-confirmed-after-wait');
});

test('required ZeptoMail settings fail before message submission', async () => {
  for (const setting of ['ZEPTOMAIL_API_URL', 'ZEPTOMAIL_FROM_ADDRESS', 'ZEPTOMAIL_SEND_TOKEN']) {
    for (const value of [undefined, '', '   ']) {
      const f = fixture({ [setting]: value });
      await assert.rejects(f.sendEmail(message), new RegExp(setting));
      assert.equal(f.requests.length, 0);
    }
  }
});
