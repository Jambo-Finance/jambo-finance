import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

// Execute the actual wrapper and portable transport in memory with an explicit
// environment and SDK doubles. No real SDK, credential chain or network loads.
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

function fixture(overrides = {}) {
  const clients = [];
  const commands = [];
  let handler = async () => ({ MessageId: 'synthetic-message-id' });
  class SendEmailCommand {
    constructor(input) { this.input = input; }
  }
  class SESv2Client {
    constructor(configuration) { clients.push({ client: this, configuration }); }
    async send(command) {
      assert.ok(command instanceof SendEmailCommand);
      commands.push(command.input);
      return handler(command.input);
    }
  }
  const env = {
    AWS_REGION: 'us-east-2',
    SES_FROM_ADDRESS: 'accounts@example.invalid',
    SES_CONFIGURATION_SET: 'synthetic-authentication',
    ...overrides,
  };
  const transport = { exports: {} };
  new Function('exports', 'module', 'require', 'process', compiledTransport.outputText)(
    transport.exports, transport, specifier => {
      assert.equal(specifier, '@aws-sdk/client-sesv2', 'Unexpected portable transport dependency');
      return { SESv2Client, SendEmailCommand };
    }, { env },
  );
  const loaded = { exports: {} };
  new Function('exports', 'module', 'require', 'process', compiled.outputText)(
    loaded.exports, loaded, specifier => {
      if (specifier === 'server-only') return {};
      assert.equal(specifier, '@jambo-finance/mail/transport', 'Unexpected wrapper dependency');
      return transport.exports;
    }, { env },
  );
  return { ...loaded.exports, clients, commands, setHandler(value) { handler = value; } };
}

const message = {
  to: 'recipient@example.invalid',
  subject: 'Synthetic verification subject',
  text: 'Synthetic verification body',
  html: '<p>Synthetic verification body</p>',
};

function assertTrackingDisabled(command) {
  assert.deepEqual(command.ConfigurationOverrides, {
    Tracking: { OpenTrackingEnabled: 'DISABLED', ClickTrackingEnabled: 'DISABLED' },
  });
}

test('From, human replies and delivery feedback use their independent configured destinations', async () => {
  const f = fixture({
    AWS_REGION: ' us-east-2 ',
    SES_FROM_ADDRESS: ' accounts@example.invalid ',
    SES_REPLY_TO_ADDRESS: ' replies@example.invalid ',
    SES_FEEDBACK_ADDRESS: ' delivery-feedback@example.invalid ',
    SES_CONFIGURATION_SET: ' synthetic-authentication ',
  });
  assert.equal(f.clients.length, 0, 'Importing the sender must not initialize an SDK client.');
  assert.equal(await f.sendEmail(message), 'synthetic-message-id');
  assert.deepEqual(f.clients.map(({ configuration }) => configuration), [{ region: 'us-east-2' }]);
  assert.equal(f.commands.length, 1);
  const command = f.commands[0];
  assert.equal(command.FromEmailAddress, 'accounts@example.invalid');
  assert.deepEqual(command.ReplyToAddresses, ['replies@example.invalid']);
  assert.equal(command.FeedbackForwardingEmailAddress, 'delivery-feedback@example.invalid');
  assert.deepEqual(command.Destination, { ToAddresses: ['recipient@example.invalid'] });
  assert.equal(command.ConfigurationSetName, 'synthetic-authentication');
  assert.deepEqual(command.Content.Simple, {
    Subject: { Data: message.subject, Charset: 'UTF-8' },
    Body: {
      Text: { Data: message.text, Charset: 'UTF-8' },
      Html: { Data: message.html, Charset: 'UTF-8' },
    },
  });
  assertTrackingDisabled(command);
});

test('omitting the new feedback setting preserves the existing From and Reply-To behavior', async () => {
  const f = fixture({ SES_REPLY_TO_ADDRESS: 'replies@example.invalid' });
  await f.sendEmail({ ...message, html: undefined });
  const command = f.commands[0];
  assert.equal(command.FromEmailAddress, 'accounts@example.invalid');
  assert.deepEqual(command.ReplyToAddresses, ['replies@example.invalid']);
  assert.equal(command.FeedbackForwardingEmailAddress, undefined);
  assert.equal(command.Content.Simple.Body.Html, undefined);
  assertTrackingDisabled(command);
});

test('a feedback destination does not become a human Reply-To when no inbox is configured', async () => {
  const f = fixture({ SES_FEEDBACK_ADDRESS: 'delivery-feedback@example.invalid' });
  await f.sendEmail(message);
  const command = f.commands[0];
  assert.equal(command.ReplyToAddresses, undefined);
  assert.equal(command.FeedbackForwardingEmailAddress, 'delivery-feedback@example.invalid');
  assertTrackingDisabled(command);
});

test('the SDK client is reused while each message keeps its own recipient and content', async () => {
  const f = fixture({ SES_FEEDBACK_ADDRESS: 'delivery-feedback@example.invalid' });
  await f.sendEmail(message);
  const second = { to: 'second@example.invalid', subject: 'Second subject', text: 'Second body' };
  await f.sendEmail(second);
  assert.equal(f.clients.length, 1);
  assert.equal(f.commands.length, 2);
  assert.notEqual(f.commands[0], f.commands[1]);
  assert.deepEqual(f.commands[0].Destination.ToAddresses, [message.to]);
  assert.deepEqual(f.commands[1].Destination.ToAddresses, [second.to]);
  assert.equal(f.commands[1].Content.Simple.Subject.Data, second.subject);
  assert.equal(f.commands[1].Content.Simple.Body.Text.Data, second.text);
  for (const command of f.commands) {
    assert.equal(command.FeedbackForwardingEmailAddress, 'delivery-feedback@example.invalid');
    assertTrackingDisabled(command);
  }
});

test('an SDK rejection propagates unchanged and a later retry must obtain its own confirmation', async () => {
  const f = fixture();
  const deliveryFailure = new Error('Synthetic SES rejection');
  f.setHandler(async () => { throw deliveryFailure; });
  await assert.rejects(f.sendEmail(message), error => error === deliveryFailure);
  f.setHandler(async () => ({ MessageId: 'confirmed-retry-id' }));
  assert.equal(await f.sendEmail(message), 'confirmed-retry-id');
  assert.equal(f.clients.length, 1);
  assert.equal(f.commands.length, 2);
});

test('sending remains pending until the SDK confirms the request', async () => {
  const f = fixture();
  let confirm;
  f.setHandler(() => new Promise(resolve => { confirm = resolve; }));
  let settled = false;
  const pending = f.sendEmail(message).then(value => { settled = true; return value; });
  await Promise.resolve();
  assert.equal(settled, false);
  confirm({ MessageId: 'confirmed-after-wait-id' });
  assert.equal(await pending, 'confirmed-after-wait-id');
});

test('required settings fail before client creation or message submission', async () => {
  for (const [setting, explanation] of [
    ['AWS_REGION', 'AWS_REGION is required for email sending.'],
    ['SES_FROM_ADDRESS', 'SES_FROM_ADDRESS is required for email sending.'],
    ['SES_CONFIGURATION_SET', 'SES_CONFIGURATION_SET is required for email sending.'],
  ]) {
    for (const value of [undefined, '', '   ']) {
      const f = fixture({ [setting]: value });
      await assert.rejects(f.sendEmail(message), { message: explanation });
      assert.equal(f.clients.length, 0);
      assert.equal(f.commands.length, 0);
    }
  }
});
