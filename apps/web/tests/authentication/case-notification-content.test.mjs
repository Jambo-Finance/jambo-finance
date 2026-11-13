import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const ts = requireApp('typescript');
const mailSource = path.resolve(app, '../../packages/mail/src');
const cache = new Map();
function load(file) {
  if (file.endsWith('.json')) return JSON.parse(readFileSync(file, 'utf8'));
  if (cache.has(file)) return cache.get(file).exports;
  assert.ok(file.startsWith(path.join(app, 'src') + path.sep) || file.startsWith(mailSource + path.sep),
    'Only trusted application and shared rendering source is compiled');
  const compiled = ts.transpileModule(readFileSync(file, 'utf8'), { fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true, resolveJsonModule: true } }).outputText;
  const entry = { exports: {} }; cache.set(file, entry);
  new Function('require', 'module', 'exports', compiled)(specifier => {
    if (specifier === '@jambo-finance/mail/types') return load(path.join(mailSource, 'types.ts'));
    if (specifier === '@jambo-finance/mail/components/guiding-thread-email') {
      return load(path.join(mailSource, 'components/guiding-thread-email.tsx'));
    }
    if (!specifier.startsWith('.')) return requireApp(specifier);
    const target = path.resolve(path.dirname(file), specifier);
    const resolved = [target, `${target}.ts`, `${target}.tsx`, path.join(target, 'index.tsx')]
      .find(value => existsSync(value) && (value.endsWith('.ts') || value.endsWith('.tsx') || value.endsWith('.json')));
    assert.ok(resolved, `Missing trusted render dependency: ${specifier}`);
    return load(resolved);
  }, entry, entry.exports);
  return entry.exports;
}
const { renderCaseReplyNotification } = load(path.join(app, 'src/server/tax-filing-cases/notification-content.ts'));
const { caseEmailDelivery } = load(path.join(app, 'src/server/tax-filing-cases/notification-state.ts'));
const { decryptCaseReply, encryptCaseReply, hashCaseReply } = load(path.join(mailSource, 'crypto.ts'));
const input = { taxFilingCaseId: '11111111-1111-4111-8111-111111111111',
  senderName: 'Synthetic Full Sender Name', senderKind: 'support', body: 'Synthetic case reply.',
  locale: 'en', origin: 'https://portal.example.invalid', sentAt: new Date('2026-11-09T12:00:00Z') };

for (const locale of ['en', 'sw']) for (const senderKind of ['support', 'client']) {
  test(`${locale} ${senderKind} copy preserves the full escaped reply and a protected portal destination`, async () => {
    const body = 'First line <script>doNotRun()</script> & evidence\n\nSecond line: {literal} — taarifa.\n' + 'X'.repeat(3000);
    const result = await renderCaseReplyNotification({ ...input, locale, senderKind, body });
    assert.ok(result.text.includes(body), 'Complete plain-text public body is retained');
    assert.ok(result.html.includes('&lt;script&gt;doNotRun()&lt;/script&gt;'));
    assert.ok(!result.html.includes('<script>doNotRun()'));
    const actionUrl = `https://portal.example.invalid/${locale}/account/tax-filing-cases/${input.taxFilingCaseId}/conversation`;
    assert.ok(result.text.includes(actionUrl));
    assert.ok(result.html.includes(actionUrl));
    assert.ok(result.text.includes(input.senderName));
    const [portalInstruction, signOff] = locale === 'sw'
      ? ['Fungua mazungumzo kwenye akaunti yako ili kujibu.', 'Timu ya Jambo Finance.']
      : ['Open the conversation in your account to reply.', 'The Jambo Finance team.'];
    for (const content of [result.html, result.text]) {
      assert.ok(content.includes(portalInstruction), 'Reply instructions point to the portal');
      assert.ok(content.includes(signOff), 'The case reply keeps the team sign-off');
      assert.ok(!/reply to this email|you can reply by email|jibu barua pepe hii|unaweza kujibu kwa barua pepe/i.test(content),
        'The case reply never offers replies by email');
    }
    assert.doesNotMatch(result.html, /data:application\/pdf|Content-Disposition: attachment/);
  });
}

test('missing display name stays honest and a maximum-sized body is never truncated', async () => {
  const body = 'X'.repeat(32768);
  const result = await renderCaseReplyNotification({ ...input, senderName: null, body });
  assert.ok(result.text.includes(body));
  assert.ok(!result.text.includes('undefined'));
});

test('rendered Case notices retain the exact route accepted by the queued mail format', async () => {
  const key = Buffer.alloc(32, 0x42);
  for (const locale of ['en', 'sw']) {
    const rendered = await renderCaseReplyNotification({ ...input, locale });
    const context = {
      id: 'synthetic-delivery', sourceId: 'synthetic-source', taxFilingCaseId: input.taxFilingCaseId,
      caseMessageId: 'synthetic-message', requesterUserId: 'synthetic-client', membershipRevision: 1,
      recipientEmail: 'client@example.invalid', locale, origin: input.origin,
      expiresAt: new Date('2026-11-16T12:00:00Z'), casePayloadHash: hashCaseReply(rendered),
    };
    assert.deepEqual(decryptCaseReply(encryptCaseReply(rendered, context, key), context, key), rendered);
  }
});

test('real bilingual rendering bounds worst-case escaped maximum replies without truncation', async t => {
  let maximumBytes = 0;
  for (const locale of ['en', 'sw']) {
    for (const body of ['"'.repeat(32768), '\\'.repeat(32768), '\u0001'.repeat(32768), 'X' + '\n'.repeat(32766) + 'X']) {
      const rendered = await renderCaseReplyNotification({ ...input, locale, body });
      assert.ok(rendered.text.includes(body));
      const size = Buffer.byteLength(JSON.stringify(rendered), 'utf8');
      maximumBytes = Math.max(maximumBytes, size);
      assert.ok(size <= 524288, `Bounded encrypted case envelope must preserve the full ${size}-byte rendering`);
    }
  }
  t.diagnostic(`Largest real HTML/text/subject envelope: ${maximumBytes} bytes; reviewed cap 524288 bytes.`);
});

test('malformed IDs, unsafe destinations and invalid or oversized bodies fail closed', async () => {
  for (const override of [{ taxFilingCaseId: input.taxFilingCaseId + '\n' },
    { taxFilingCaseId: '11111111-1111-3111-8111-111111111111' },
    { origin: 'https://portal.example.invalid/path' }, { origin: 'https://user:secret@portal.example.invalid' },
    { origin: 'http://foreign.invalid' }, { body: '' }, { body: '   ' },
    { body: 'X'.repeat(32769) }, { body: '\ud800' }, { body: 'hidden\u0000value' }, { locale: 'unknown' }]) {
    await assert.rejects(renderCaseReplyNotification({ ...input, ...override }));
  }
});

test('case delivery state never promotes a pending, skipped or failed copy to accepted', () => {
  for (const [states, expected] of [[[], 'not-requested'], [['pending'], 'queued'], [['sending'], 'queued'],
    [['accepted', 'pending'], 'queued'], [['accepted', 'accepted'], 'accepted'], [['skipped'], 'not-sent'],
    [['accepted', 'skipped'], 'not-sent'], [['failed', 'accepted'], 'failed'], [['failed', 'pending'], 'failed']]) {
    assert.equal(caseEmailDelivery(states), expected);
  }
});

test('unknown delivery states fail closed rather than inventing delivered status', () => {
  assert.throws(() => caseEmailDelivery(['delivered']));
});
