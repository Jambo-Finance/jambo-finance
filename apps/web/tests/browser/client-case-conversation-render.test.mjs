import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const require = createRequire(import.meta.url), ts = require('typescript'), React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const readJson = async file => JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'));
const catalogs = {
  en: await readJson('../../message-catalogs/tax-filing-cases/client-conversation/en.json'),
  sw: await readJson('../../message-catalogs/tax-filing-cases/client-conversation/sw.json'),
};
const workflow = {
  en: await readJson('../../message-catalogs/tax-filing-cases/workspace/en.json'),
  sw: await readJson('../../message-catalogs/tax-filing-cases/workspace/sw.json'),
};
const controls = {
  Button: props => React.createElement('button', { type: props.type, disabled: props.disabled, onClick: props.onClick, ref: props.ref }, props.children),
};
const mapped = {
  react: React, 'react/jsx-runtime': require('react/jsx-runtime'), '@/components/controls/button': controls,
  '@/localization/navigation': { Link: ({ children, ...props }) => React.createElement('a', props, children) },
  '../client-account/context': { useClientAccount() { throw new Error('This check renders the real pure view, not a mock authenticated parent.'); } },
  './client-conversation-labels': { clientConversationLabels: catalogs }, './conversation-labels': { conversationLabels: workflow },
  './case-reference': { CaseReference: ({ value }) => React.createElement('span', {}, value) },
};
const deliveryStateModule = { exports: {} };
new Function('module', 'exports', ts.transpileModule(
  await readFile(new URL('../../src/features/tax-filing-cases/email-delivery.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText)(deliveryStateModule, deliveryStateModule.exports);
mapped['./email-delivery'] = deliveryStateModule.exports;
const deliveryViewModule = { exports: {} };
new Function('module', 'exports', 'require', ts.transpileModule(
  await readFile(new URL('../../src/features/tax-filing-cases/message-email-delivery.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText)(deliveryViewModule, deliveryViewModule.exports, name => mapped[name] ?? {});
mapped['./message-email-delivery'] = deliveryViewModule.exports;
const loaded = { exports: {} };
const source = await readFile(new URL('../../src/features/tax-filing-cases/client-conversation.tsx', import.meta.url), 'utf8');
new Function('module', 'exports', 'require', ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
} }).outputText)(loaded, loaded.exports, name => mapped[name] ?? {});
const { ClientConversationView } = loaded.exports;
const linkModule = { exports: {} };
new Function('module', 'exports', 'require', ts.transpileModule(
  await readFile(new URL('../../src/features/tax-filing-cases/client-conversation-link.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText)(linkModule, linkModule.exports, name => mapped[name] ?? {});
const { ClientConversationLink } = linkModule.exports;
const caseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const binding = { userId: 'synthetic-client', sessionId: 'synthetic-session', generation: 'synthetic-generation' };
const state = () => ({ phase: 'ready', taxFilingCaseId: caseId, binding,
  workspace: { taxFilingCase: { id: caseId, taxYear: 2026, workflowState: 'DRAFT', revision: 1 }, membershipRevision: 1,
    messages: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', number: '1', authorUserId: 'synthetic-support',
      authorName: 'Synthetic Support Full Name', body: 'Synthetic support reply.\nA second line.', createdAt: '2026-11-09T12:00:00.000Z' }], nextAfter: null },
  draft: 'Synthetic draft reply', sending: false, uncertain: false, loadingMore: false, notice: null });
const controller = { setDraft() {}, async refresh() {}, async more() {}, async checkConversation() {} };
const render = (locale = 'en', current = state(), visible = true) => renderToStaticMarkup(React.createElement(ClientConversationView, {
  state: current, locale, labels: catalogs[locale], controller, visible, async onSend() {}, onRetry() {},
}));

test('both client locales render one heading, actual author, escaped text and an accessible composer without staff tools', () => {
  for (const locale of ['en', 'sw']) {
    const html = render(locale);
    assert.equal((html.match(/<h1>/g) ?? []).length, 1);
    assert.ok(html.includes(catalogs[locale].title)); assert.match(html, /Synthetic Support Full Name/);
    assert.match(html, /<label for="[^"]+">/); assert.match(html, /<textarea[^>]+aria-describedby=/);
    assert.match(html, /datetime="2026-11-09T12:00:00.000Z"/i);
    assert.doesNotMatch(html, /grantId|staffUserId|Assign support|Remove access|Tax documents/);
    assert.doesNotMatch(html, /support@|Reply to this email|Email delivered/);
  }
});

test('concealed view renders no retained history, case identifier, draft or composer', () => {
  for (const locale of ['en', 'sw']) {
    const html = render(locale, { ...state(), phase: 'concealed' }, false);
    assert.doesNotMatch(html, /Synthetic support reply|Synthetic Support Full Name|Synthetic draft reply|aaaaaaaa|<textarea/);
    assert.ok(html.includes(catalogs[locale].concealed)); assert.match(html, /hidden=""/);
  }
});

test('message markup stays plain text; unknown author is a participant rather than an inferred staff role', () => {
  const current = state(); current.workspace.messages[0] = { ...current.workspace.messages[0], authorName: null,
    body: '<script>private()</script>\n<img src="https://example.invalid/tracker">' };
  const html = render('en', current);
  assert.match(html, /Conversation participant/); assert.match(html, /&lt;script&gt;private\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script|<img|Support specialist|Founder|Reviewer/);
});

test('uncertain reply freezes editing and new sends while preserving exact retry and read-only history checks', () => {
  const html = render('en', { ...state(), uncertain: true, notice: 'replyUnconfirmed' });
  assert.match(html, /<textarea[^>]+disabled=""/);
  assert.match(html, /Retry the same reply/); assert.match(html, /Check conversation without resending/);
  assert.doesNotMatch(html, /type="submit"/);
  assert.match(html, /<a[^>]+aria-disabled="true"/);
});

test('a pending reply disables navigation and the composer and communicates saving without claiming email delivery', () => {
  const html = render('en', { ...state(), sending: true });
  assert.match(html, /aria-busy="true"/); assert.match(html, /Saving reply/);
  assert.match(html, /<textarea[^>]+disabled=""/); assert.match(html, /aria-disabled="true"/);
  assert.doesNotMatch(html, /Email sent|Email delivered/);
});

test('saved notice states only the confirmed conversation write and catalogs retain matching keys', () => {
  const html = render('en', { ...state(), notice: 'replySaved', draft: '' });
  assert.match(html, /role="status">Your reply is saved in the conversation/);
  assert.deepEqual(Object.keys(catalogs.en), Object.keys(catalogs.sw));
  assert.ok(!catalogs.en.Metadata.title.includes(caseId));
});

test('Account can cancel ordinary conversation navigation while modified clicks keep native Link behavior', () => {
  let attempts = 0;
  const link = ClientConversationLink({ taxFilingCaseId: caseId, locale: 'en', onBeforeNavigate() { attempts++; return false; } });
  const event = overrides => ({ defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
    preventDefault() { this.defaultPrevented = true; }, ...overrides });
  const ordinary = event(); link.props.onClick(ordinary); assert.equal(ordinary.defaultPrevented, true); assert.equal(attempts, 1);
  for (const modifiers of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    const modified = event(modifiers); link.props.onClick(modified); assert.equal(modified.defaultPrevented, false);
  }
  assert.equal(attempts, 1);
  const allowed = ClientConversationLink({ taxFilingCaseId: caseId, locale: 'sw', onBeforeNavigate: () => true });
  const normal = event(); allowed.props.onClick(normal); assert.equal(normal.defaultPrevented, false);
  assert.match(allowed.props.href, /\/account\/tax-filing-cases\/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\/conversation$/);
  for (const invalid of ['../other', ...['\n', '\r', '\u2028', '\u2029'].map(ending => caseId + ending)]) {
    assert.equal(ClientConversationLink({ taxFilingCaseId: invalid, locale: 'en' }), null);
  }
});

test('optional email states use truthful localized labels and never imply inbox delivery', () => {
  for (const locale of ['en', 'sw']) {
    const historical = render(locale);
    assert.doesNotMatch(historical, /data-email-delivery/);
    for (const delivery of ['queued', 'accepted', 'not-sent', 'failed']) {
      const current = state(); current.workspace.messages[0].emailDelivery = delivery;
      const html = render(locale, current);
      assert.ok(html.includes(catalogs[locale].emailDelivery[delivery]));
      assert.match(html, new RegExp(`data-email-delivery="${delivery}"`));
      assert.doesNotMatch(html, /Email delivered|Delivered to inbox|imefikishwa/i);
    }
    const unrequested = state(); unrequested.workspace.messages[0].emailDelivery = 'not-requested';
    assert.doesNotMatch(render(locale, unrequested), /data-email-delivery/);
  }
});

test('actual route rejects trailing line terminators and keeps metadata generic and localized', async () => {
  const routeModule = { exports: {} };
  const routeImports = {
    ...mapped,
    'next/navigation': { notFound() { throw new Error('SYNTHETIC_NOT_FOUND'); } },
    'next-intl': { hasLocale: (locales, locale) => locales.includes(locale) },
    '@/localization/routing': { routing: { locales: ['en', 'sw'] } },
    '@/features/tax-filing-cases/client-conversation': { ClientConversationPage: () => null },
    '@/features/tax-filing-cases/client-conversation-labels': { clientConversationLabels: catalogs },
  };
  new Function('module', 'exports', 'require', ts.transpileModule(await readFile(new URL(
    '../../src/app/[locale]/(client)/account/tax-filing-cases/[caseId]/conversation/page.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText)(routeModule, routeModule.exports, name => routeImports[name] ?? {});
  for (const ending of ['\n', '\r', '\u2028', '\u2029']) {
    await assert.rejects(routeModule.exports.default({ params: Promise.resolve({ caseId: caseId + ending }) }), /SYNTHETIC_NOT_FOUND/);
  }
  const page = await routeModule.exports.default({ params: Promise.resolve({ caseId }) });
  assert.equal(page.props.taxFilingCaseId, caseId);
  for (const locale of ['en', 'sw']) {
    const metadata = await routeModule.exports.generateMetadata({ params: Promise.resolve({ locale }) });
    assert.equal(metadata.title, catalogs[locale].Metadata.title); assert.equal(metadata.openGraph.description, catalogs[locale].Metadata.description);
    assert.deepEqual(metadata.robots, { index: false, follow: false }); assert.ok(!JSON.stringify(metadata).includes(caseId));
  }
});
