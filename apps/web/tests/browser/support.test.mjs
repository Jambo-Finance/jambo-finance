/* global BroadcastChannel, Event, document, getComputedStyle, innerWidth, localStorage, location, sessionStorage, window */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createECDH, createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path, { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import test, { describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { URL, fileURLToPath } from 'node:url';

const sections = {
  page: runSupportPageChecks,
  'support-http': runSupportHttpChecks,
  'support-db': runSupportDatabaseChecks,
};

const section = process.env.JAMBO_TEST_SECTION ?? 'page';
const [option, mode, ...args] = process.argv.slice(2);

if (option === '--browser') {
  const browserModes = {
    'guest': runGuestSupportBrowser,
    'recovery': runSupportRecoveryBrowser,
    'signed-in': runSignedInSupportBrowser,
    'phone-reopen': runPhoneReopenBrowser,
  };
  assert.ok(Object.hasOwn(browserModes, mode), 'Select a support browser mode (guest, recovery, signed-in, phone-reopen).');
  const { startWorkspaceHost } = await import('./workspace-host.mjs');
  await browserModes[mode](args, startWorkspaceHost);
} else {
  assert.ok(Object.hasOwn(sections, section), `Unknown support test section: ${section}`);
  await sections[section]();
}

async function runSupportPageChecks() {
  const require = createRequire(import.meta.url);
  const ts = require('typescript');
  const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 };
  const messageSequence = await import(new URL('../../src/lib/message-sequence.ts', import.meta.url));
  const supportTopics = await import(new URL('../../src/lib/general-support-topics.ts', import.meta.url));
  function loadMessageSequence(specifier) {
    if (specifier === '../../lib/general-support-topics') return supportTopics;
    assert.equal(specifier, '../../lib/message-sequence');
    return messageSequence;
  }
  async function compileSource(name) {
    const source = await readFile(new URL(`../../src/features/general-support/${name}.ts`, import.meta.url), 'utf8');
    return ts.transpileModule(source, { compilerOptions }).outputText;
  }

  async function loadSupportPresentation(name, imports, expose = '', environment = 'development') {
    const source = await readFile(new URL(`../../src/features/general-support/${name}.tsx`, import.meta.url), 'utf8');
    const compiledPresentation = ts.transpileModule(source + expose, { reportDiagnostics: true, compilerOptions: {
      ...compilerOptions, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
    } });
    assert.deepEqual((compiledPresentation.diagnostics ?? []).filter(item => item.category === ts.DiagnosticCategory.Error).map(item => ts.flattenDiagnosticMessageText(item.messageText, '\n')), [], name);
    const entry = { exports: {} };
    new Function('require', 'module', 'exports', 'process', compiledPresentation.outputText)(specifier => {
      if (specifier === 'lucide-react') return require(specifier);
      assert.ok(Object.hasOwn(imports, specifier), `Unexpected presentation dependency: ${specifier}`);
      return imports[specifier];
    }, entry, entry.exports, { env: { NODE_ENV: environment } });
    return entry.exports;
  }

  describe('Guest support', () => {
    describe('Guest controller', async () => {
      const compiled = new Map();
      for (const name of ['guest-http-client', 'guest-controller']) compiled.set(name, await compileSource(name));
      const modules = new Map();
      function load(name) {
        if (modules.has(name)) return modules.get(name).exports;
        assert.ok(compiled.has(name)); const entry = { exports: {} }; modules.set(name, entry);
        new Function('require', 'module', 'exports', compiled.get(name))(specifier => specifier.startsWith('./')
          ? load(specifier.slice(2)) : loadMessageSequence(specifier), entry, entry.exports);
        return entry.exports;
      }
      const { createGuestSupportController } = load('guest-controller');
      const { GuestSupportRequestError } = load('guest-http-client');
      const issueSubjects = Object.fromEntries(await Promise.all(['en', 'sw'].map(async locale =>
        [locale, JSON.parse(await readFile(new URL(`../../message-catalogs/general-support/guest/${locale}.json`, import.meta.url), 'utf8'))])));
      const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const identifier = n => `cccccccc-cccc-4ccc-8ccc-${String(n).padStart(12, '0')}`;
      const clone = value => JSON.parse(JSON.stringify(value));
      const baseTime = Date.parse('2026-11-09T12:00:00.000Z');
      function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
      const failure = (code = 'GENERAL_GUEST_UNAVAILABLE', status = 503) => new GuestSupportRequestError(code, status);

      /** Synthetic HTTP port only; native proof, cookies and SQL are backend tests. */
      function fixture(overrides = {}, options = {}) {
        let clock = 0, sequence = 0;
        const server = { binding: null, challenge: null, created: false, status: 'open', revision: 1, messages: [], nonce: false };
        const calls = [], receipts = new Map();
        const date = delta => new Date(baseTime + clock + delta).toISOString();
        const status = () => ({ scope: 'general-support-guest', state: server.binding ? 'active' : server.challenge ? 'challenge' : 'required',
          serverNow: date(0), binding: clone(server.binding), challenge: clone(server.challenge), ticketCreated: !!server.binding && server.created });
        const message = (number, body = `Synthetic guest message ${number}`) => ({ id: identifier(1000 + number), number: String(number), body,
          author: { fullName: null, role: 'guest' }, createdAt: date(0) });
        function result(operation, input) {
          if (operation === 'status') {
            server.nonce = true;
            return input.includeThread && server.created && server.binding?.ticketId === input.ticketId
              ? result('read', { ticketId: input.ticketId }) : status();
          }
          if (operation === 'challenge') {
            assert.equal(server.nonce, true, 'Status bootstraps the browser before a challenge.');
            server.challenge = { id: identifier(100 + ++sequence), expiresAt: date(600000), resendAt: date(60000) }; return status();
          }
          if (operation === 'verify') {
            server.binding = { viewerId: identifier(200), ticketId: id, revision: 1, expiresAt: date(1800000) };
            server.challenge = null; return status();
          }
          if (operation === 'close') { server.binding = null; server.challenge = null; server.nonce = false; return status(); }
          if (!server.binding) throw failure('GENERAL_GUEST_ACCESS_REQUIRED', 403);
          if (operation === 'read') {
            const remaining = server.messages.filter(message => BigInt(message.number) > BigInt(input.after ?? '0'));
            const page = remaining.slice(0, input.limit ?? 25);
            return { ...status(), ticket: { id: server.binding.ticketId, subject: 'Synthetic request', status: server.status, revision: server.revision,
              requester: { fullName: null, role: 'guest' }, assignee: null, createdAt: date(0), updatedAt: date(0), resolvedAt: server.status === 'resolved' ? date(0) : null },
              messages: clone(page), nextAfter: remaining.length > page.length ? page.at(-1).number : null };
          }
          const fingerprint = JSON.stringify({ operation, input }), previous = receipts.get(input.requestId);
          if (previous) { assert.equal(previous.fingerprint, fingerprint); return clone(previous.value); }
          if (operation === 'create') { server.created = true; server.revision = 1; }
          else server.revision++;
          let appended;
          if (operation === 'create' || operation === 'reply') { appended = message(server.messages.length + 1, input.body); server.messages.push(appended); }
          if (operation === 'reopen') server.status = 'open';
          const value = { ...status(), ticketId: server.binding.ticketId, eventId: identifier(500 + ++sequence), revision: server.revision,
            action: operation === 'create' ? 'ticket.created' : operation === 'reply' ? 'message.created' : 'ticket.reopened', occurredAt: date(0),
            ...(appended ? { message: clone(appended) } : {}) };
          receipts.set(input.requestId, { fingerprint, value: clone(value) }); return value;
        }
        const port = { async request(operation, input, signal) { calls.push({ operation, input: clone(input), signal });
          return overrides[operation] ? overrides[operation](input, signal, server, result) : result(operation, input); } };
        const controller = createGuestSupportController(port, { locale: 'sw', issueSubjects, now: () => clock,
          requestId: () => identifier(++sequence), ...options });
        function active(created = true) {
          server.binding = { viewerId: identifier(200), ticketId: id, revision: 1, expiresAt: date(1800000) }; server.created = created;
          if (created && !server.messages.length) server.messages.push(message(1));
        }
        async function verified() {
          await controller.refresh(); controller.edit({ email: 'guest@example.invalid' }); await controller.sendCode();
          controller.edit({ code: '123456' }); await controller.verify();
        }
        return { controller, server, calls, receipts, result, status, message, active, verified, advance: milliseconds => { clock += milliseconds; } };
      }
      function concealed(controller) {
        const value = controller.getSnapshot(); assert.equal(value.binding, null); assert.equal(value.view, null);
        assert.equal(value.email, ''); assert.equal(value.code, ''); assert.equal(value.body, ''); assert.equal(value.subject, '');
        assert.equal(value.issue, null);
      }

      test('lost password and authenticator lead to reset, account-email proof and review, with existing sign-in methods separate', async () => {
        const React = require('react');
        const { renderToStaticMarkup } = require('react-dom/server');
        const render = (Component, props) => renderToStaticMarkup(React.createElement(Component, props));
        const recoveryWords = Object.fromEntries(await Promise.all(['en', 'sw'].map(async locale =>
          [locale, JSON.parse(await readFile(new URL(`../../message-catalogs/general-support/recovery/${locale}.json`, import.meta.url), 'utf8'))])));
        const unused = () => assert.fail('Sign-in guidance must not invoke a recovery or credential action.');
        let selectAuthenticator;
        const dependencies = {
          react: React,
          'react/jsx-runtime': require('react/jsx-runtime'),
          'qrcode.react': { QRCodeSVG: unused },
          '../../lib/general-support-topics': supportTopics,
          '@/components/controls/button': { Button: ({ asChild, type, disabled, onClick, children }) => {
            if (asChild) return children;
            selectAuthenticator = onClick;
            return React.createElement('button', { type, disabled }, children);
          } },
          '@/components/controls/password-field': { PasswordField: unused },
          '@/components/controls/verification-code-field': { VerificationCodeField: unused },
          '@/components/formatting/timestamp': { Timestamp: unused },
          // Locale prefixing belongs to the existing navigation Link, not this offline check.
          '@/localization/navigation': { Link: ({ prefetch, ...props }) => {
            if (props.href === '/get-help-signing-in') assert.equal(prefetch, false);
            return React.createElement('a', props);
          } },
          '../authentication/authentication-response': { readAuthenticationResponse: unused },
          '../authentication/authenticator-replacement-client': { readReplacementAttempt: unused },
          '../authentication/flow-store': { manualAuthenticatorKey: unused },
          './guest-labels': { guestSupportLabels: issueSubjects },
          '../../../message-catalogs/general-support/recovery/en.json': recoveryWords.en,
          '../../../message-catalogs/general-support/recovery/sw.json': recoveryWords.sw,
          './recovery-panel.css': {},
        };
        const loadHelp = (name, imports, environment) => loadSupportPresentation(name, imports,
          name === 'guest-pages' ? '\nexport { IssueHelp, RequestForm };' : '', environment);
        const recovery = await loadHelp('recovery-panel', dependencies);
        const ordinary = await loadHelp('recovery-panel', dependencies, 'production');
        const { IssueHelp, RequestForm } = await loadHelp('guest-pages', {
          ...dependencies, './recovery-panel': recovery, './guest-controller': load('guest-controller'),
          'next/image': unused, '@/components/controls/text-field': {}, '@/components/feedback/skeleton': {},
          './message-field': await loadHelp('message-field', dependencies), '@/components/public/header': {}, '@/components/public/footer': {},
          './guest-http-client': {}, './labels': {}, './support.css': {}, './guest-support.css': {},
          './ticket-next-action': await loadHelp('ticket-next-action', dependencies),
        });
        for (const locale of ['en', 'sw']) {
          const labels = issueSubjects[locale], words = labels.selfService;
          const { controller, calls } = fixture({}, { locale });
          const help = () => render(IssueHelp, { labels, controller, state: controller.getSnapshot(), disabled: false });
          await controller.refresh();
          controller.edit({ mode: 'signIn', issue: 'forgotPassword' });
          const password = help();
          assert.match(password, /href="\/forgot-password"/);
          assert.ok(password.includes(`<button type="button">${labels.alsoLostAuthenticator}</button>`));
          const topics = { open: false };
          let focused = false;
          selectAuthenticator({ currentTarget: { form: { querySelector: selector => {
            assert.match(selector, /signInIssue.*lostAuthenticator/);
            return { closest: () => topics, focus: () => { focused = true; } };
          } } } });
          assert.ok(topics.open && focused);
          assert.equal(controller.getSnapshot().issue, 'lostAuthenticator');
          const contact = help();
          assert.ok(contact.includes(words.help) && words.help.includes(labels.signInHelp));
          assert.deepEqual(calls.map(call => call.operation), ['status']);
          controller.edit({ email: 'fictional@example.invalid' });
          await controller.sendCode();
          controller.edit({ code: '123456' });
          await controller.verify();
          const compose = help();
          assert.ok(compose.includes(words.review) && compose.includes(words.founderReview) && !compose.includes(words.help));
          const generalHelp = render(ordinary.SupportRecoverySignInHelp, { labels: words, stage: 'message' });
          assert.ok(generalHelp.includes(words.review) && !generalHelp.includes(words.founderReview));
          for (const html of [contact, compose]) {
            assert.match(html, /href="\/forgot-password" target="_blank" rel="noopener noreferrer"/);
            assert.ok(html.includes(words.forgot) && html.includes(words.resetFirst) && html.includes(words.scope));
            assert.ok(html.indexOf(words.resetFirst) < html.indexOf(words.scope));
            assert.equal((html.match(/href="\/sign-in"/g) ?? []).length, 1);
            assert.equal((html.match(/<li>/g) ?? []).length, 4);
            for (const method of [words.intro, words.passkey, words.savedCode, words.authenticator, words.originalPassword, words.signIn]) {
              assert.ok(html.includes(render(React.Fragment, { children: method })));
            }
            assert.doesNotMatch(html, /<(?:input|form|button)\b|\?next=|\/api\//);
          }
          const draft = () => render(RequestForm, { labels, controller, state: controller.getSnapshot(), disabled: false,
            onSubmit: unused, onUseAccountEmail: unused });
          const suggestion = labels.authenticatorRequest;
          assert.ok(suggestion && draft().includes(`>${suggestion}</textarea>`));
          assert.ok(draft().includes(`<button type="submit">${labels.sendRequest}</button>`));
          controller.edit({ issue: 'lostEmail' });
          assert.equal(controller.getSnapshot().body, '');
          controller.edit({ issue: 'lostAuthenticator' });
          assert.equal(controller.getSnapshot().body, suggestion);
          assert.deepEqual(calls.map(call => call.operation), ['status', 'challenge', 'verify']);
          const { binding } = controller.getSnapshot();
          await controller.create();
          assert.equal(calls.at(-1).input.issue, 'lostAuthenticator');
          assert.equal(calls.at(-1).input.subject, labels.lostAuthenticator);
          assert.equal(calls.at(-1).input.body, suggestion);
          await controller.refresh();
          assert.equal(controller.getSnapshot().phase, 'ticket');
          assert.equal(controller.getSnapshot().body, '');
          const ticket = { status: 'open', requester: { role: 'guest' }, subject: labels.lostAuthenticator, revision: 1 };
          const panel = issue => render(recovery.GuestRecoveryPanel, { locale, binding, ticket: { ...ticket, issue } });
          assert.equal(panel(undefined), '');
          const waiting = panel('lostAuthenticator');
          assert.ok(recoveryWords[locale].safetyReply.includes(words.findMethod),
            'The suggested founder reply must name the link on the waiting request.');
          for (const html of [contact, compose, waiting]) {
            const links = html.match(/<a\b[^>]*href="[^"]*get-help-signing-in[^"]*"[^>]*>.*?<\/a>/gs) ?? [];
            assert.equal(links.length, 1);
            assert.match(links[0], /href="\/get-help-signing-in"/);
            assert.match(links[0], /target="_blank"/);
            assert.match(links[0], /rel="noopener noreferrer"/);
            assert.ok(links[0].includes(render(React.Fragment, { children: words.findMethod })));
          }
          const copy = recoveryWords[locale];
          assert.ok(waiting.includes(copy.reset) && waiting.includes(copy.waiting) && waiting.includes(copy.check));
          assert.ok(waiting.indexOf(copy.reset) < waiting.indexOf(copy.waiting));
          assert.doesNotMatch(waiting, /<(?:input|form)\b/);
        }
        assert.match(issueSubjects.en.selfService.savedCode, /one unused code.*account email.*new authenticator/);
        assert.match(issueSubjects.en.selfService.originalPassword, /original, unchanged password.*verified account email.*reset password cannot use/s);
        assert.match(issueSubjects.en.selfService.scope, /opens one request only.*does not sign you in/s);
      });

      test('next actions precede history and expose only existing requester, Staff and founder actions', async () => {
        const React = require('react'), { renderToStaticMarkup } = require('react-dom/server');
        const render = (Component, props) => renderToStaticMarkup(React.createElement(Component, props));
        const words = Object.fromEntries(await Promise.all(['en', 'sw'].map(async locale =>
          [locale, JSON.parse(await readFile(new URL(`../../message-catalogs/general-support/${locale}.json`, import.meta.url), 'utf8'))])));
        const recoveryWords = Object.fromEntries(await Promise.all(['en', 'sw'].map(async locale =>
          [locale, JSON.parse(await readFile(new URL(`../../message-catalogs/general-support/recovery/${locale}.json`, import.meta.url), 'utf8'))])));
        const unused = () => assert.fail('Rendering Support must not dispatch an action.');
        const dependencies = {
          react: React, 'react/jsx-runtime': require('react/jsx-runtime'),
          '@/components/controls/button': { Button: ({ asChild, children, type = 'button', disabled }) => asChild ? children : React.createElement('button', { type, disabled }, children) },
          '@/components/controls/text-field': { TextField: ({ label, ...props }) => React.createElement('label', null, label, React.createElement('input', props)) },
          '@/components/controls/native-select': { NativeSelect: unused },
          '@/components/controls/password-field': { PasswordField: unused },
          '@/components/controls/verification-code-field': { VerificationCodeField: unused },
          '@/components/formatting/timestamp': { Timestamp: ({ value }) => React.createElement('time', null, value) },
          '@/components/feedback/skeleton': {},
          '@/localization/navigation': { Link: ({ prefetch, ...props }) => {
            if (props.href === '/get-help-signing-in') assert.equal(prefetch, false);
            return React.createElement('a', props);
          } },
          '../../lib/general-support-topics': supportTopics,
          './guest-labels': { guestSupportLabels: issueSubjects }, './labels': { generalSupportLabels: words },
          './controller': {}, './http-client': {}, './boundary': {}, './history-position': {}, './customer-support-skeleton': {},
          '../authentication/client-session-recovery': {}, '../staff-workspace/context': {}, '../client-account/context': {},
          'qrcode.react': {}, '../authentication/authentication-response': {}, '../authentication/authenticator-replacement-client': {}, '../authentication/flow-store': {},
          '../../../message-catalogs/general-support/recovery/en.json': recoveryWords.en,
          '../../../message-catalogs/general-support/recovery/sw.json': recoveryWords.sw,
          './recovery-panel.css': {}, './support.css': {}, './guest-support.css': {},
          'next/image': unused, '@/components/public/header': {}, '@/components/public/footer': {},
          './guest-controller': load('guest-controller'), './guest-http-client': {},
        };
        dependencies['./message-field'] = await loadSupportPresentation('message-field', dependencies);
        dependencies['./ticket-next-action'] = await loadSupportPresentation('ticket-next-action', dependencies);
        dependencies['./recovery-panel'] = await loadSupportPresentation('recovery-panel', dependencies);
        const ordinaryRecovery = await loadSupportPresentation('recovery-panel', dependencies, '', 'production');
        const { TicketDetail, CreateRequest } = await loadSupportPresentation('pages', dependencies, '\nexport { TicketDetail, CreateRequest };');
        const { TicketDetail: HostedTicketDetail } = await loadSupportPresentation('pages', {
          ...dependencies, './recovery-panel': ordinaryRecovery,
        }, '\nexport { TicketDetail };', 'production');
        const { GuestThread } = await loadSupportPresentation('guest-pages', dependencies, '\nexport { GuestThread };');
        const { GuestThread: OrdinaryGuestThread } = await loadSupportPresentation('guest-pages', {
          ...dependencies, './recovery-panel': ordinaryRecovery,
        }, '\nexport { GuestThread };', 'production');
        const binding = { userId: 'fictional-admin', sessionId: 'fictional-session', mode: 'staff', manageAccess: true, generation: '1' };
        const ticket = { id, subject: 'Fictional support', status: 'open', revision: 1, requester: { role: 'guest', userId: null, fullName: null },
          assignee: null, createdAt: '2026-11-09T12:00:00.000Z', updatedAt: '2026-11-09T12:00:00.000Z', resolvedAt: null };
        const { message } = fixture();
        for (const locale of ['en', 'sw']) {
          const labels = words[locale];
          const state = { binding, body: '', subject: '', category: 'missingCode', claimStatus: 'ready', staff: [], staffOpen: false,
            view: { ticket, messages: [], nextAfter: null, permissions: { assign: true, resolve: false, requester: false } } };
          const props = { state, controller: {}, labels, locale, disabled: false, perform: unused, history: { current: null }, onRefresh: unused };
          const admin = render(TicketDetail, props);
          assert.ok(admin.indexOf('data-support-next-action') < admin.indexOf('class="support-history"'));
          assert.ok(admin.includes(`<dd>${labels.nextAction.unclassified}</dd>`));
          assert.ok(admin.includes(labels.claim.self) && admin.includes(labels.assign));
          const staffState = { ...state, binding: { ...binding, manageAccess: false }, view: { ...state.view, permissions: { ...state.view.permissions, assign: false } } };
          const staff = render(TicketDetail, { ...props, state: staffState });
          const pickup = staff.split('data-support-next-action=""')[1].split('</section>')[0];
          assert.ok(pickup.includes(labels.claim.request) && pickup.includes(labels.nextAction.unassigned));
          assert.equal(staff.split(labels.claim.request).length, 2);
          assert.ok(staff.includes('name="general-support-reply"'));
          const unnamed = render(TicketDetail, { ...props, state: { ...staffState, view: { ...staffState.view, ticket: { ...ticket, assignee: { fullName: null, userId: 'fictional-staff', role: 'staff' } } } } });
          assert.ok(unnamed.includes(`<dd>${labels.nameUnavailable}</dd>`));
          assert.ok(!staff.includes(labels.claim.self) && !staff.includes(labels.assign));
          const requesterState = { ...state, binding: { ...binding, mode: 'requester', manageAccess: false },
            view: { ...state.view, ticket: { ...ticket, status: 'resolved' }, permissions: { requester: true, assign: false, resolve: false } } };
          const requester = render(TicketDetail, { ...props, state: requesterState });
          assert.ok(requester.indexOf(`>${labels.reopen}</button>`) < requester.indexOf('class="support-history"'));
          const resolvedStaff = render(TicketDetail, { ...props, state: { ...staffState, view: { ...staffState.view, ticket: { ...ticket, status: 'resolved' } } } });
          assert.ok(!resolvedStaff.includes(`>${labels.reopen}</button>`));
          const preset = render(CreateRequest, { ...props, topicLabels: issueSubjects[locale], onCreate: unused });
          const picker = render(CreateRequest, { ...props, state: { ...requesterState, category: null }, topicLabels: issueSubjects[locale], onCreate: unused });
          assert.equal((picker.match(/name="requestMode"/g) ?? []).length, 4);
          assert.ok(picker.includes(issueSubjects[locale].website) && picker.includes(issueSubjects[locale].fees));
          assert.ok(!picker.includes('<textarea') && !picker.includes(' checked=""'));
          assert.ok(!/<textarea[^>]*required/.test(preset));
          assert.ok(preset.includes(issueSubjects[locale].detailsOptional));
          const guestState = { binding: { viewerId: id, ticketId: id, revision: 1, expiresAt: ticket.updatedAt }, body: '',
            view: { ticket: { ...ticket, requester: { fullName: null, role: 'guest' } }, messages: [], nextAfter: null } };
          const guest = render(GuestThread, { state: guestState, controller: {}, labels: issueSubjects[locale], locale, disabled: false, perform: unused });
          assert.match(guest, /guided-status.*data-support-next-action.*guided-conversation.*support-messages.*guest-support-reply/s);
          assert.ok(guest.includes(`<dd>${labels.nextAction.unclassified}</dd>`));
          assert.ok(!guest.includes(recoveryWords[locale].approve));
          for (const subject of [issueSubjects[locale].lostEmail, ticket.subject]) {
            const record = { ...guestState.view.ticket, category: 'lostEmail', subject };
            const examples = [
              render(GuestThread, { state: { ...guestState, view: { ...guestState.view, ticket: record } },
                controller: {}, labels: issueSubjects[locale], locale, disabled: false, perform: unused }),
              render(TicketDetail, { ...props, state: { ...staffState, view: { ...staffState.view, ticket: record } } }),
            ];
            for (const html of examples) {
              const task = html.split('data-support-next-action=""')[1].split('</section>')[0];
              assert.equal(task.includes(`<dt>${labels.nextAction.topic}</dt>`), subject !== issueSubjects[locale].lostEmail);
              assert.ok(task.includes(`<dt>${labels.nextAction.who}</dt>`));
              assert.ok(html.includes(`>${subject}</h2>`));
            }
          }
          for (const [Component, practice] of [[GuestThread, true], [OrdinaryGuestThread, false]]) {
            for (const [fields, detail, panel] of [
              [{ issue: 'lostAuthenticator' }, practice ? labels.nextAction.waiting : labels.nextAction.recoveryReviewOnly, practice],
              [{ category: 'lostAuthenticator' }, labels.nextAction.recoveryReviewOnly, false],
              [{ issue: 'lostAuthenticator', status: 'resolved' }, labels.nextAction.resolved, false],
              [{ category: 'lostEmail' }, labels.nextAction.reviewOnly, false],
              [{ category: 'missingCode' }, labels.nextAction.waiting, false],
            ]) {
              const current = { ...guestState, view: { ...guestState.view, ticket: { ...guestState.view.ticket, ...fields } } };
              const html = render(Component, { state: current, controller: {}, labels: issueSubjects[locale], locale, disabled: false, perform: unused });
              const nextAction = html.split('data-support-next-action=""')[1]?.split('</section>')[0];
              assert.ok(nextAction?.includes(`<p>${detail}</p>`));
              assert.equal(html.includes(recoveryWords[locale].check), panel);
              assert.equal(html.includes('data-support-self-service'), panel);
              const help = fields.issue === 'lostAuthenticator' && fields.status !== 'resolved';
              assert.equal(html.includes(issueSubjects[locale].selfService.findMethod), help);
              if (help) assert.match(html, /href="\/get-help-signing-in" target="_blank" rel="noopener noreferrer"/);
              assert.ok(!html.includes(recoveryWords[locale].approve));
              assert.equal(html.includes(`>${issueSubjects[locale].reopen}</button>`), fields.status === 'resolved');
            }
            const replies = [
              { ...message(1, 'Fictional question'), author: { fullName: null, role: 'guest' } },
              { ...message(2, 'Fictional reply'), author: { fullName: 'Fictional Staff', role: 'staff' } },
            ];
            const renderNextAction = (ticketFields, messages) => {
              const current = { ...guestState, view: { ...guestState.view, ticket: { ...guestState.view.ticket, ...ticketFields }, messages } };
              const html = render(Component, { state: current, controller: {}, labels: issueSubjects[locale], locale, disabled: false, perform: unused });
              return html.split('data-support-next-action=""')[1]?.split('</section>')[0];
            };
            const waiting = renderNextAction({}, replies.slice(0, 1));
            assert.ok(waiting?.includes(labels.nextAction.waitingTitle) && waiting.includes(labels.nextAction.waiting));
            const replied = renderNextAction({}, replies);
            assert.ok(replied?.includes(labels.nextAction.replied) && replied.includes(labels.nextAction.repliedHint));
            const recovery = renderNextAction({ issue: 'lostAuthenticator' }, replies);
            assert.ok(recovery?.includes(labels.nextAction.title) && !recovery.includes(labels.nextAction.repliedHint));
            assert.ok(recovery.includes(practice ? labels.nextAction.waiting : labels.nextAction.recoveryReviewOnly));
          }
          const recoveryTicket = { ...ticket, issue: 'lostAuthenticator', assignee: { userId: binding.userId, fullName: 'Fictional founder', role: 'admin', staffRevision: 1, membershipRevision: 1 } };
          const founder = render(dependencies['./recovery-panel'].FounderRecoveryPanel, { binding, ticket: recoveryTicket, locale, disabled: false });
          assert.ok(founder.includes(recoveryWords[locale].contactExample) && founder.includes(recoveryWords[locale].noContact));
          assert.match(founder, /href="\/staff\/work\/general-support"/);
          for (const ineligible of [{ ...binding, userId: 'other' }, { ...binding, manageAccess: false }]) {
            assert.equal(render(dependencies['./recovery-panel'].FounderRecoveryPanel, {
              binding: ineligible, ticket: recoveryTicket, locale, disabled: false, draftReply: unused,
            }), '');
          }
          const blockedFounder = render(dependencies['./recovery-panel'].FounderRecoveryPanel, { binding, ticket: recoveryTicket, locale, disabled: true });
          assert.match(blockedFounder, /href="\/staff\/work\/general-support"[^>]*aria-disabled="true"/);
          assert.ok(founder.includes(`disabled="">${recoveryWords[locale].approve}</button>`));
          assert.equal(render(dependencies['./recovery-panel'].FounderRecoveryPanel, { binding, ticket: { ...recoveryTicket, issue: undefined, category: 'lostAuthenticator' }, locale, disabled: false }), '');
          const hostedFounder = render(ordinaryRecovery.FounderRecoveryPanel, { binding, ticket: recoveryTicket, locale, disabled: false, draftReply: unused });
          assert.ok(hostedFounder.includes(recoveryWords[locale].reviewGuidance) && hostedFounder.includes(recoveryWords[locale].contactExample));
          assert.ok(hostedFounder.includes(recoveryWords[locale].keepOpen) && hostedFounder.includes(recoveryWords[locale].draftReply));
          assert.ok(hostedFounder.includes(`<button type="button">${recoveryWords[locale].draftReply}</button>`));
          assert.match(hostedFounder, /href="\/staff\/work\/general-support"/);
          assert.doesNotMatch(hostedFounder, /<form\b|type="checkbox"|support-recovery-evidence/);
          assert.ok(!hostedFounder.includes(recoveryWords[locale].approve) && !hostedFounder.includes(recoveryWords[locale].haveEvidence));
          const hostedStaff = render(HostedTicketDetail, { ...props, state: { ...staffState, view: { ...staffState.view, ticket: recoveryTicket } } });
          assert.ok(hostedStaff.includes(recoveryWords[locale].reviewGuidance));
          assert.ok(!hostedStaff.includes(recoveryWords[locale].draftReply) && !hostedStaff.includes(recoveryWords[locale].approve));
          const hostedAssigned = render(HostedTicketDetail, { ...props, state: { ...state, view: { ...state.view, ticket: recoveryTicket } } });
          assert.ok(hostedAssigned.includes(recoveryWords[locale].reviewGuidance) && hostedAssigned.includes(recoveryWords[locale].draftReply));
          assert.ok(!hostedAssigned.includes(recoveryWords[locale].approve));
          const existingDraft = render(ordinaryRecovery.FounderRecoveryPanel, { binding, ticket: recoveryTicket, locale, disabled: false, draftReply: unused, replyStarted: true });
          assert.ok(existingDraft.includes(recoveryWords[locale].draftExists));
          assert.ok(existingDraft.includes(`<button type="button" disabled="">${recoveryWords[locale].draftReply}</button>`));
          for (const [viewer, record] of [
            [{ ...binding, userId: 'other' }, recoveryTicket],
            [{ ...binding, manageAccess: false }, recoveryTicket],
            [binding, { ...recoveryTicket, assignee: null }],
            [binding, { ...recoveryTicket, status: 'resolved' }],
            [binding, { ...recoveryTicket, issue: undefined, category: 'lostAuthenticator' }],
            [binding, { ...recoveryTicket, issue: undefined, category: 'lostEmail' }],
          ]) assert.equal(render(ordinaryRecovery.FounderRecoveryPanel, { binding: viewer, ticket: record, locale, disabled: false, draftReply: unused }), '');
        }
      });

      test('server categories use explicit presets, preserve details and never infer recovery from text', async () => {
        const source = await readFile(new URL('../../src/server/general-support/validation.ts', import.meta.url), 'utf8');
        const entry = { exports: {} };
        const dependencies = {
          'better-auth/api': require('better-auth/api'),
          '../../lib/general-support-topics': supportTopics,
          '../../../message-catalogs/general-support/guest/en.json': issueSubjects.en,
          '../../../message-catalogs/general-support/guest/sw.json': issueSubjects.sw,
        };
        new Function('require', 'module', 'exports', ts.transpileModule(source, { compilerOptions: { ...compilerOptions, esModuleInterop: true } }).outputText)(specifier => {
          assert.ok(Object.hasOwn(dependencies, specifier)); return dependencies[specifier];
        }, entry, entry.exports);
        const { ticketCreationFields } = entry.exports;
        for (const locale of ['en', 'sw']) {
          for (const category of ['lostAuthenticator', 'lostEmail', 'forgotPassword', 'missingCode', 'passkeyTrouble']) {
            const preset = ticketCreationFields({ category }, locale);
            assert.deepEqual(preset, { category, subject: issueSubjects[locale][category], body: issueSubjects[locale][category] });
            const edited = ticketCreationFields({ category, subject: 'My own heading', body: 'My own details.' }, locale);
            assert.equal(edited.subject, 'My own heading'); assert.equal(edited.body, 'My own details.');
            assert.equal(Object.hasOwn(preset, 'issue'), false, 'A category grants no recovery marker.');
          }
          const ordinary = ticketCreationFields({ subject: issueSubjects[locale].lostAuthenticator, body: 'An ordinary question.' }, locale);
          assert.equal(ordinary.category, null);
          assert.equal(ticketCreationFields({ category: 'lostAuthenticator' }, locale, true).body, issueSubjects[locale].authenticatorRequest);
          for (const category of [null, 'generalQuestion', 'otherAccount']) {
            assert.throws(() => ticketCreationFields({ category, subject: 'Need help' }, locale));
          }
          for (const category of ['resetAccount', '', {}, 1]) assert.throws(() => ticketCreationFields({ category }, locale));
          for (const body of ['bad\u0000details', 'x'.repeat(32769)]) assert.throws(() => ticketCreationFields({ category: 'missingCode', body }, locale));
        }
      });

      test('guest presets keep details optional and retain deliberately edited text across topic changes', async () => {
        for (const issue of ['lostEmail', 'missingCode', 'passkeyTrouble']) {
          const f = fixture(); await f.verified();
          f.controller.edit({ mode: 'signIn', issue });
          assert.equal(f.controller.getSnapshot().body, '');
          assert.ok(await f.controller.create());
          assert.equal(f.calls.at(-1).input.category, issue);
          assert.equal(Object.hasOwn(f.calls.at(-1).input, 'body'), false);
          assert.equal(Object.hasOwn(f.calls.at(-1).input, 'issue'), false);
        }
        const f = fixture(); await f.verified();
        f.controller.edit({ mode: 'signIn', issue: 'passkeyTrouble', body: 'Please keep my own details.' });
        f.controller.edit({ issue: 'missingCode' });
        assert.equal(f.controller.getSnapshot().body, 'Please keep my own details.');
        await f.controller.create();
        assert.equal(f.calls.at(-1).input.body, 'Please keep my own details.');
        assert.equal(f.calls.at(-1).input.category, 'missingCode');
        const ordinary = fixture(); await ordinary.verified();
        ordinary.controller.edit({ subject: 'An ordinary question' });
        assert.equal(await ordinary.controller.create(), null);
      });

      test('sign-in help retains only the selected issue for the same challenge and ticket, with no password-only ticket', async () => {
        for (const locale of ['en', 'sw']) {
          for (const issue of ['lostAuthenticator', 'lostEmail', 'missingCode', 'passkeyTrouble', 'otherAccount']) {
            const f = fixture({}, { locale });
            await f.controller.refresh();
            f.controller.edit({ email: 'fictional@example.invalid', mode: 'signIn' });
            await f.controller.sendCode();
            f.controller.edit({ issue: 'forgotPassword' });
            await f.controller.sendCode();
            assert.deepEqual(f.calls.map(call => call.operation), ['status']);
            f.controller.edit({ issue });
            await f.controller.sendCode();
            assert.deepEqual(Object.keys(f.calls.at(-1).input).sort(), ['email', 'locale', 'requestId']);
            f.controller.conceal(); concealed(f.controller);
            await f.controller.refresh();
            assert.equal(f.controller.getSnapshot().issue, issue);
            f.controller.edit({ code: '123456' });
            await f.controller.verify();
            assert.equal(f.controller.getSnapshot().phase, 'compose');
            f.controller.conceal(); concealed(f.controller);
            await f.controller.refresh();
            assert.equal(f.controller.getSnapshot().issue, issue);
            assert.equal(f.controller.getSnapshot().body, issue === 'lostAuthenticator' ? issueSubjects[locale].authenticatorRequest : '');
            if (issue === 'lostAuthenticator') {
              f.controller.edit({ body: '' });
              f.controller.edit({ issue: 'lostEmail' });
              f.controller.edit({ issue });
              assert.equal(f.controller.getSnapshot().body, '');
              assert.equal(await f.controller.create(), null);
              assert.equal(f.calls.some(call => call.operation === 'create'), false);
            }
            f.controller.edit({ subject: 'My own question', body: 'Please help.', issue: 'forgotPassword' });
            assert.equal(await f.controller.create(), null);
            f.controller.edit({ issue });
            await f.controller.create();
            assert.equal(f.calls.at(-1).operation, 'create');
            assert.equal(f.calls.at(-1).input.body, 'Please help.');
            const subject = f.calls.at(-1).input.subject;
            assert.equal(subject, issue === 'otherAccount' ? 'My own question' : issueSubjects[locale][issue]);
            assert.equal(f.calls.at(-1).input.issue, issue === 'lostAuthenticator' ? issue : undefined);
            assert.ok(Buffer.byteLength(subject) <= 512);
          }
          for (const mode of ['new', 'signIn']) {
            const f = fixture({}, { locale });
            await f.verified();
            const subject = issueSubjects[locale === 'en' ? 'sw' : 'en'].lostAuthenticator;
            f.controller.edit({ mode, issue: 'otherAccount', subject: ` ${subject} `, body: 'Please check this.' });
            assert.equal(await f.controller.create(), null);
            assert.equal(f.calls.some(call => call.operation === 'create'), false);
            assert.equal(f.controller.getSnapshot().notice, 'chooseRecoveryTopic');
            assert.equal(f.controller.getSnapshot().issue, null);
            assert.equal(f.controller.getSnapshot().body, 'Please check this.');
            f.controller.edit({ issue: 'lostAuthenticator' });
            assert.equal(await f.controller.create(), null, 'Other contact proof cannot authorize an authenticator request.');
            assert.equal(f.calls.some(call => call.operation === 'create'), false);
          }
        }
        const crossed = fixture();
        await crossed.controller.refresh();
        crossed.controller.edit({ email: 'fictional@example.invalid', mode: 'signIn', issue: 'lostAuthenticator' });
        await crossed.controller.sendCode();
        crossed.controller.conceal();
        crossed.server.challenge.id = otherId;
        await crossed.controller.refresh();
        assert.equal(crossed.controller.getSnapshot().issue, null);
      });

      test('guest contact proof precedes ticket creation and every write binds one non-native context', async () => {
        const f = fixture(); await f.controller.create(); assert.equal(f.calls.length, 0);
        await f.verified(); assert.equal(f.controller.getSnapshot().phase, 'compose'); assert.equal(f.server.created, false);
        f.controller.edit({ subject: 'An account question', body: 'Please help with settings.' });
        const created = await f.controller.create(); assert.equal(created.ticketId, id); assert.equal(f.server.messages.length, 1);
        assert.equal(f.controller.isCurrent(created), true);
        assert.equal(f.controller.getSnapshot().notice, 'savedRequest'); assert.equal(f.controller.getSnapshot().view, null);
        assert.deepEqual(f.calls.map(call => call.operation), ['status', 'challenge', 'verify', 'create']);
        f.server.status = 'resolved'; await f.controller.refresh();
        f.controller.edit({ body: 'One more question.' }); await f.controller.reply(); assert.equal(f.server.status, 'resolved');
        await f.controller.reopen(); assert.equal(f.server.status, 'open');
        const sent = f.calls.find(call => call.operation === 'create').input;
        assert.deepEqual(sent.expectedBinding, f.server.binding); assert.doesNotMatch(JSON.stringify(f.calls.map(call => call.input)), /userId|sessionId|actorUser|native/);
        assert.deepEqual(f.calls.slice(0, 3).map(call => call.operation), ['status', 'challenge', 'verify']);
      });

      test('a different current proof cannot reveal facts for the requested route', async () => {
        const f = fixture({}, { ticketId: otherId }); f.active(); await f.controller.refresh();
        assert.deepEqual(f.calls[0].input, { ticketId: otherId, includeThread: true });
        assert.equal(f.controller.getSnapshot().phase, 'mismatch'); assert.equal(f.controller.getSnapshot().view, null);
        assert.equal(f.calls.some(call => call.operation === 'read'), false);
        await f.controller.reply(); assert.equal(f.calls.some(call => call.operation === 'reply'), false);
        const prior = clone(f.server.binding); await f.controller.close();
        assert.deepEqual(f.calls.find(call => call.operation === 'close').input.expectedBinding, prior);
        assert.deepEqual(f.calls.slice(-2).map(call => call.operation), ['close', 'status']);
        assert.equal(f.server.nonce, true); assert.equal(f.controller.getSnapshot().reference, otherId);
      });

      test('an explicit ticket uses one status request for the first authorized page and the same pagination cursor', async () => {
        const f = fixture({}, { ticketId: id }); f.active();
        f.server.messages = Array.from({ length: 26 }, (_, index) => f.message(index + 1));
        await f.controller.refresh(); const first = f.controller.getSnapshot();
        assert.equal(first.phase, 'ticket'); assert.equal(first.view.messages.length, 25); assert.equal(first.view.nextAfter, '25');
        assert.deepEqual(f.calls.map(call => [call.operation, call.input]), [['status', { ticketId: id, includeThread: true }]]);
        await f.controller.moreMessages(); assert.equal(f.controller.getSnapshot().view.messages.length, 26);
        assert.deepEqual(f.calls[1].input, { ticketId: id, after: '25' });
      });

      test('a bundled page must match both the requested route and the current proof', async () => {
        const f = fixture({ status: (_input, _signal, _server, result) => {
          const view = result('read', { ticketId: id }); return { ...view, ticket: { ...view.ticket, id: otherId } };
        } }, { ticketId: id });
        f.active(); await f.controller.refresh(); concealed(f.controller);
        assert.equal(f.controller.getSnapshot().notice, 'bindingChanged');
        assert.deepEqual(f.calls.map(call => call.operation), ['status']);
      });

      test('cooldown, code expiry and exhausted-code recovery use bounded local deadlines', async () => {
        const f = fixture({ verify: async () => { throw failure('GENERAL_GUEST_CODE_EXHAUSTED', 400); } });
        await f.controller.refresh(); f.controller.edit({ email: 'guest@example.invalid' }); await f.controller.sendCode();
        await f.controller.sendCode(); assert.equal(f.calls.filter(call => call.operation === 'challenge').length, 1);
        f.advance(60000); f.controller.tick(); assert.equal(f.controller.getSnapshot().resendReady, true);
        f.controller.edit({ code: '123456' }); await f.controller.verify(); assert.equal(f.controller.getSnapshot().codeExpired, true);
        f.controller.tick(); assert.equal(f.controller.getSnapshot().codeExpired, true);
        await f.controller.verify(); assert.equal(f.calls.filter(call => call.operation === 'verify').length, 1);
        await f.controller.sendCode(); assert.equal(f.controller.getSnapshot().codeExpired, false);
        f.advance(600001); f.controller.tick(); assert.equal(f.controller.getSnapshot().notice, 'codeExpired');
      });

      test('a lost verification response freezes the exact code and request for explicit retry', async () => {
        let attempts = 0;
        const f = fixture({ verify: (input, _signal, _server, result) => {
          const value = result('verify', input); if (++attempts === 1) throw failure(); return value;
        } });
        await f.controller.refresh(); f.controller.edit({ email: 'guest@example.invalid' }); await f.controller.sendCode();
        f.controller.edit({ code: '123456' }); await f.controller.verify(); assert.equal(f.controller.getSnapshot().uncertain, true);
        f.controller.edit({ code: '654321' }); await f.controller.verify(); assert.equal(f.calls.filter(call => call.operation === 'verify').length, 1);
        await f.controller.retry(); const sent = f.calls.filter(call => call.operation === 'verify');
        assert.deepEqual(sent[0].input, sent[1].input); assert.equal(sent[0].input.code, '123456');
        assert.equal(f.controller.getSnapshot().phase, 'compose'); assert.equal(f.controller.getSnapshot().code, '');
      });

      test('a failed mail connection preserves the ticket and an earlier code without an automatic send', async () => {
        for (const locale of ['en', 'sw']) {
          let connected = false;
          const f = fixture({ challenge(input, _signal, _server, result) {
            if (!connected) throw failure('GENERAL_GUEST_CODE_NOT_QUEUED');
            return result('challenge', input);
          } }, { locale, ticketId: id });
          const email = 'guest@example.invalid';
          await f.controller.refresh();
          f.controller.edit({ email });
          await f.controller.sendCode();
          const state = f.controller.getSnapshot();
          assert.equal(state.notice, 'codeNotQueued');
          assert.ok(issueSubjects[locale][state.notice].length > 0);
          assert.equal(state.phase, 'required');
          assert.equal(state.email, email);
          assert.equal(state.reference, id);
          assert.equal(state.uncertain, false);
          assert.equal(state.busy, false);
          assert.equal(state.pendingOperation, null);
          assert.deepEqual(f.calls.map(call => call.operation), ['status', 'challenge']);
          connected = true;
          await f.controller.sendCode();
          assert.equal(f.calls.at(-1).input.ticketId, id);
          const original = f.controller.getSnapshot().challenge.id;
          f.advance(61_000);
          connected = false;
          await f.controller.sendCode();
          assert.equal(f.controller.getSnapshot().notice, 'codeNotQueued');
          assert.equal(f.controller.getSnapshot().challenge.id, original);
          f.controller.edit({ code: '123456' });
          await f.controller.verify();
          assert.equal(f.calls.find(call => call.operation === 'verify').input.challengeId, original);
        }
      });
      test('a lost committed challenge response restores the original challenge without requesting another code', async () => {
        let committedRequestId, originalChallengeId;
        const f = fixture({
          challenge: (input, _signal, _server, result) => {
            committedRequestId = input.requestId;
            originalChallengeId = result('challenge', input).challenge.id;
            f.advance(25_000);
            throw failure();
          },
          status: (input, _signal, _server, result) => {
            if (input.challengeRequestId) assert.equal(input.challengeRequestId, committedRequestId);
            return result('status', input);
          },
          verify: (input, _signal, _server, result) => {
            assert.equal(input.challengeId, originalChallengeId);
            return result('verify', input);
          },
        });
        await f.controller.refresh();
        f.controller.edit({ email: 'guest@example.invalid' });
        await f.controller.sendCode();
        assert.equal(f.controller.getSnapshot().phase, 'challenge');
        assert.equal(f.controller.getSnapshot().challenge.id, originalChallengeId);
        assert.equal(f.controller.getSnapshot().uncertain, false);
        assert.equal(f.controller.nextDelay(), 35_000);
        f.advance(34_999);
        f.controller.tick();
        assert.equal(f.controller.getSnapshot().resendReady, false);
        f.advance(1);
        f.controller.tick();
        assert.equal(f.controller.getSnapshot().resendReady, true);
        assert.equal(f.controller.nextDelay(), 540_000);
        f.controller.edit({ code: '123456' });
        await f.controller.verify();
        assert.equal(f.controller.getSnapshot().phase, 'compose');
        assert.deepEqual(f.calls.map(call => call.operation), ['status', 'challenge', 'status', 'verify']);
      });

      test('concealment aborts a challenge recovery probe and a late result cannot replace a newer challenge', async () => {
        const probe = deferred(), entered = deferred();
        const f = fixture({
          challenge: (input, _signal, _server, result) => { result('challenge', input); throw failure(); },
          status: (input, signal, _server, result) => {
            if (!input.challengeRequestId) return result('status', input);
            entered.resolve(signal);
            return probe.promise;
          },
        });
        await f.controller.refresh();
        f.controller.edit({ email: 'guest@example.invalid' });
        const sending = f.controller.sendCode(), signal = await entered.promise;
        const original = f.status(), newerChallengeId = identifier(900);
        f.controller.conceal('bindingChanged');
        concealed(f.controller);
        assert.equal(signal.aborted, true);
        f.server.challenge = { ...f.server.challenge, id: newerChallengeId };
        await f.controller.refresh();
        probe.resolve(original);
        assert.equal(await sending, null);
        assert.equal(f.controller.getSnapshot().challenge.id, newerChallengeId);
        assert.deepEqual(f.calls.map(call => call.operation), ['status', 'challenge', 'status', 'status']);
      });

      test('concealment aborts old reads and late success or denial cannot replace a newer proof', async () => {
        for (const reject of [false, true]) {
          const gate = deferred(), entered = deferred(); let reads = 0;
          const f = fixture({ read: (input, _signal, _server, result) => {
            if (++reads === 1) { entered.resolve(); return gate.promise; } return result('read', input);
          } }); f.active();
          const before = clone(f.server.binding), opening = f.controller.refresh(); await entered.promise;
          f.controller.conceal('bindingChanged'); concealed(f.controller);
          f.server.binding = { ...f.server.binding, revision: 2 }; await f.controller.refresh();
          if (reject) gate.reject(failure('GENERAL_GUEST_ACCESS_REQUIRED', 403));
          else gate.resolve({ ...f.result('read', { ticketId: id }), binding: before });
          await opening;
          assert.equal(f.controller.getSnapshot().binding.revision, 2); assert.equal(f.controller.getSnapshot().phase, 'ticket');
          assert.equal(f.calls.find(call => call.operation === 'read').signal.aborted, true);
        }
      });

      test('private content remains hidden during a bundled page request and expiry keeps it concealed', async () => {
        const gate = deferred(); const f = fixture({ status: () => gate.promise }, { ticketId: id }); f.active();
        const value = f.result('read', { ticketId: id }), reading = f.controller.refresh(); concealed(f.controller);
        assert.equal(f.calls.some(call => call.operation === 'read'), false);
        f.advance(1800001); gate.resolve(value); await reading; concealed(f.controller);
        assert.equal(f.controller.getSnapshot().notice, 'expired'); assert.equal(f.calls.some(call => call.operation === 'read'), false);
      });

      test('concealment aborts a bundled page and an older proof cannot replace a freshly admitted one', async () => {
        const gate = deferred(); let initial = true;
        const f = fixture({ status: (input, _signal, _server, result) => {
          if (initial) { initial = false; return gate.promise; }
          return result('status', input);
        } }, { ticketId: id });
        f.active(); const old = f.result('read', { ticketId: id }), reading = f.controller.refresh();
        f.controller.conceal('bindingChanged'); concealed(f.controller);
        f.server.binding = { ...f.server.binding, revision: 2 }; await f.controller.refresh();
        gate.resolve(old); await reading;
        assert.equal(f.controller.getSnapshot().view.binding.revision, 2);
        assert.deepEqual(f.calls.map(call => call.operation), ['status', 'status']);
        assert.equal(f.calls[0].signal.aborted, true);
      });

      test('concealment during local clock update prevents a bundled page from becoming visible', async () => {
        const f = fixture({}, { ticketId: id }); f.active();
        const stop = f.controller.subscribe(() => {
          if (f.controller.getSnapshot().clockRevision > 0) f.controller.conceal('bindingChanged');
        });
        assert.equal(await f.controller.refresh(), null); concealed(f.controller);
        assert.deepEqual(f.calls.map(call => call.operation), ['status']); stop();
      });

      test('known reply success followed by a failed refresh stays confirmed and cannot resend', async () => {
        let failRead = false;
        const f = fixture({ read: (input, _signal, _server, result) => { if (failRead) throw failure(); return result('read', input); } });
        f.active(); await f.controller.refresh(); f.controller.edit({ body: 'A confirmed reply.' }); failRead = true;
        await f.controller.reply(); const state = f.controller.getSnapshot();
        assert.equal(state.uncertain, false); assert.equal(state.refreshRequired, true); assert.equal(state.notice, 'refreshFailed');
        assert.equal(state.view.messages.at(-1).body, 'A confirmed reply.');
        await f.controller.retry(); await f.controller.reply(); assert.equal(f.calls.filter(call => call.operation === 'reply').length, 1);
        failRead = false; await f.controller.refresh(); assert.equal(f.controller.getSnapshot().refreshRequired, false);
      });

      test('long history retains an acknowledged reply and advances each gap cursor', async () => {
        const f = fixture(); f.active(); f.server.messages = Array.from({ length: 100 }, (_, index) => f.message(index + 1));
        await f.controller.refresh(); assert.equal(f.controller.getSnapshot().view.messages.length, 25);
        f.controller.edit({ body: 'The newest reply remains visible.' }); await f.controller.reply();
        assert.equal(f.controller.getSnapshot().view.messages.at(-1).number, '101');
        let previous = '0';
        for (let attempt = 0; attempt < 5 && f.controller.getSnapshot().view.nextAfter; attempt++) {
          const next = f.controller.getSnapshot().view.nextAfter; assert.ok(BigInt(next) > BigInt(previous)); previous = next;
          await f.controller.moreMessages();
        }
        assert.equal(f.controller.getSnapshot().view.nextAfter, null); assert.equal(f.controller.getSnapshot().view.messages.length, 101);
      });

      test('close conceals immediately, retries only its frozen intent and bootstraps a fresh browser', async () => {
        let attempts = 0;
        const f = fixture({ close: (input, _signal, _server, result) => {
          const value = result('close', input); if (++attempts === 1) throw failure(); return value;
        } }); f.active(); await f.controller.refresh(); const before = clone(f.server.binding);
        await f.controller.close(); concealed(f.controller); assert.equal(f.controller.getSnapshot().uncertain, true);
        await f.controller.retry(); const sent = f.calls.filter(call => call.operation === 'close');
        assert.deepEqual(sent[0].input, sent[1].input); assert.deepEqual(sent[0].input.expectedBinding, before);
        assert.equal(f.controller.getSnapshot().phase, 'required'); assert.equal(f.controller.getSnapshot().notice, 'closed'); assert.equal(f.server.nonce, true);
      });

      test('an old creation receipt cannot navigate under a newer proof', async () => {
        const gate = deferred(), entered = deferred();
        const f = fixture({ create: (input, _signal, _server, result) => {
          entered.resolve(result('create', input)); return gate.promise;
        } });
        f.active(false); await f.controller.refresh(); f.controller.edit({ subject: 'Old proof request', body: 'An old creation.' });
        const creating = f.controller.create(), receipt = await entered.promise;
        const old = clone(f.server.binding); f.controller.conceal(); f.server.binding = { ...old, revision: 2 };
        await f.controller.refresh(); gate.resolve(receipt);
        assert.equal(await creating, null); assert.equal(f.controller.getSnapshot().binding.revision, 2);
      });

      test('an exact create retry returns the existing ticket receipt without reading before navigation', async () => {
        let attempts = 0;
        const f = fixture({ create: (input, _signal, _server, result) => {
          const value = result('create', input); if (++attempts === 1) throw failure(); return value;
        } });
        f.active(false); await f.controller.refresh(); f.controller.edit({ subject: 'One request', body: 'Keep this request unchanged.' });
        assert.equal(await f.controller.create(), null); assert.equal(f.controller.getSnapshot().uncertain, true);
        f.controller.edit({ body: 'An attempted edit.' });
        const receipt = await f.controller.retry();
        assert.equal(receipt.ticketId, id); assert.equal(f.controller.isCurrent(receipt), true);
        assert.deepEqual(f.calls.map(call => call.operation), ['status', 'create', 'create']);
        assert.deepEqual(f.calls[1].input, f.calls[2].input); assert.equal(f.server.messages.length, 1);
        assert.equal(f.controller.getSnapshot().view, null);
      });

      test('a confirmed close with failed bootstrap cannot be replayed as an uncertain close', async () => {
        let failStatus = false;
        const f = fixture({ status: (input, _signal, _server, result) => { if (failStatus) throw failure(); return result('status', input); } });
        f.active(); await f.controller.refresh(); failStatus = true; await f.controller.close();
        assert.equal(f.controller.getSnapshot().uncertain, false); assert.equal(f.controller.getSnapshot().notice, 'closed');
        assert.equal(f.controller.getSnapshot().phase, 'unavailable'); await f.controller.retry();
        assert.equal(f.calls.filter(call => call.operation === 'close').length, 1);
        failStatus = false; await f.controller.refresh(); assert.equal(f.controller.getSnapshot().phase, 'required'); assert.equal(f.server.nonce, true);
      });
    });

    describe('Guest HTTP client', { concurrency: false }, async () => {
      const loaded = { exports: {} };
      new Function('require', 'module', 'exports', await compileSource('guest-http-client'))(loadMessageSequence, loaded, loaded.exports);
      const { createGuestSupportClient, validateGuestSupportResult, GuestSupportRequestError } = loaded.exports;
      const { AbortController, Response, ReadableStream, Headers } = globalThis;
      const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const binding = { viewerId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', ticketId: id, revision: 1, expiresAt: '2026-11-09T12:30:00.000Z' };
      const status = (state = 'active') => ({ scope: 'general-support-guest', state, serverNow: '2026-11-09T12:00:00.000Z',
        binding: state === 'active' ? { ...binding } : null,
        challenge: state === 'challenge' ? { id: otherId, expiresAt: '2026-11-09T12:10:00.000Z', resendAt: '2026-11-09T12:01:00.000Z' } : null,
        ticketCreated: state === 'active' });
      const message = () => ({ id: otherId, number: '1', body: 'A synthetic guest message', author: { fullName: null, role: 'guest' },
        createdAt: '2026-11-09T12:00:00.000Z' });
      const ticket = () => ({ id, subject: 'Synthetic technical request', status: 'open', revision: 1,
        requester: { fullName: null, role: 'guest' }, assignee: null, createdAt: '2026-11-09T12:00:00.000Z',
        updatedAt: '2026-11-09T12:00:00.000Z', resolvedAt: null });
      const view = () => ({ ...status(), ticket: ticket(), messages: [message()], nextAfter: null });
      const receipt = () => ({ ...status(), ticketId: id, eventId: otherId, revision: 2, action: 'message.created',
        occurredAt: '2026-11-09T12:00:00.000Z', message: message() });

      function fakeFetch(t, handler) {
        const original = globalThis.fetch; globalThis.fetch = handler; t.after(() => { globalThis.fetch = original; });
      }

      test('guest ticket categories remain nullable for older tickets and reject unknown values', () => {
        const ordinary = view();
        validateGuestSupportResult('read', ordinary);
        assert.equal(Object.hasOwn(ordinary.ticket, 'category'), false);
        assert.equal(Object.hasOwn(ordinary.ticket, 'issue'), false);
        // Retain decoder compatibility without claiming a category is stored.
        for (const category of [undefined, null, ...supportTopics.generalSupportCategories]) {
          const data = view(); if (category !== undefined) data.ticket.category = category;
          validateGuestSupportResult('read', data);
        }
        const data = view(); data.ticket.category = 'resetAccount';
        assert.throws(() => validateGuestSupportResult('read', data));
      });

      test('guest results have a distinct scope, exact private boundary and no native identity fields', () => {
        for (const state of ['required', 'challenge', 'active']) validateGuestSupportResult('status', status(state));
        validateGuestSupportResult('read', view()); validateGuestSupportResult('reply', receipt());
        for (const value of [{ ...status(), scope: 'account' }, { ...status(), viewerUserId: 'native-user' },
          { ...status(), binding: { ...binding, sessionId: 'native-session' } },
          { ...status('required'), binding }, { ...status('active'), challenge: status('challenge').challenge }]) {
          assert.throws(() => validateGuestSupportResult('status', value), GuestSupportRequestError);
        }
        for (const value of [
          { ...view(), ticket: { ...ticket(), requester: { fullName: null, role: 'guest', userId: 'native-user' } } },
          { ...view(), messages: [{ ...message(), author: { ...message().author, userId: 'native-user' } }] },
          { ...view(), ticket: { ...ticket(), id: otherId } }, { ...view(), ticketCreated: false },
          { ...view(), messages: [{ ...message(), number: '9223372036854775808' }] },
        ]) assert.throws(() => validateGuestSupportResult('read', value), GuestSupportRequestError);
        assert.throws(() => validateGuestSupportResult('reply', { ...receipt(), action: 'ticket.created' }), GuestSupportRequestError);
      });

      test('guest transport projects its own input fields and binds locale without a native viewer', async t => {
        const calls = [];
        fakeFetch(t, async (url, options) => { calls.push({ url, options }); return Response.json({ data: receipt() }); });
        await createGuestSupportClient('/api/general-support/guest', 'sw').request('reply', { ticketId: id, body: message().body,
          requestId: otherId, expectedBinding: { ...binding, nativeUserId: 'forged' }, actorUserId: 'forged', role: 'admin' });
        assert.equal(calls.length, 1); assert.equal(calls[0].url, '/api/general-support/guest');
        assert.equal(calls[0].options.credentials, 'same-origin'); assert.equal(calls[0].options.cache, 'no-store');
        assert.equal(calls[0].options.redirect, 'error'); assert.equal(calls[0].options.headers['x-jambo-finance-locale'], 'sw');
        assert.deepEqual(JSON.parse(calls[0].options.body), { operation: 'reply', input: { ticketId: id, body: message().body,
          requestId: otherId, expectedBinding: binding } });
        for (const endpoint of ['https://other.invalid/api/general-support/guest', '//other.invalid', '/api/general-support/guest?token=private', '/api/../guest']) {
          assert.throws(() => createGuestSupportClient(endpoint));
        }
      });

      test('only opted-in status for the requested ticket can carry a first page', async t => {
        let data = view();
        const requests = [];
        fakeFetch(t, async (_url, options) => { requests.push(JSON.parse(options.body)); return Response.json({ data }); });
        const client = createGuestSupportClient();
        const input = { ticketId: id, includeThread: true };
        assert.deepEqual(await client.request('status', { ...input, limit: 50, viewerUserId: 'forged' }), view());
        assert.deepEqual(requests[0], { operation: 'status', input });
        for (const unsupported of [{ ticketId: id }, { ticketId: otherId, includeThread: true },
          { ...input, challengeRequestId: otherId }]) {
          await assert.rejects(client.request('status', unsupported), error => error.statusCode === 502);
        }
        data = { ...view(), messages: Array.from({ length: 26 }, message) };
        await assert.rejects(client.request('status', input), error => error.statusCode === 502);
        data = status('challenge');
        assert.deepEqual(await client.request('status', input), data);
      });

      test('the maximum escaped guest message page fits the bounded wire reader', async t => {
        const value = view();
        value.messages = Array.from({ length: 50 }, (_, index) => ({ ...message(),
          id: `dddddddd-dddd-4ddd-8ddd-${String(index + 1).padStart(12, '0')}`, number: String(index + 1),
          body: '\u0001'.repeat(32767) + 'x', author: { fullName: '\u0001'.repeat(4095) + 'N', role: 'staff' } }));
        fakeFetch(t, async () => Response.json({ data: value }));
        const result = await createGuestSupportClient().request('read', { ticketId: id });
        assert.equal(result.messages.length, 50); assert.equal(result.messages[49].number, '50');
      });

      test('bad JSON, content types, redirects and oversized responses fail closed', async t => {
        const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
        for (const response of [new Response('not-json', { headers: { 'content-type': 'application/json' } }),
          new Response(new Uint8Array([255]), { headers: { 'content-type': 'application/json' } }),
          new Response(JSON.stringify({ data: status() }), { headers: { 'content-type': 'text/html' } }),
          { redirected: true, headers: new Headers({ 'content-type': 'application/json' }), body: null },
          new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(12_582_913)); controller.close(); } }),
            { headers: { 'content-type': 'application/json' } }),
        ]) {
          globalThis.fetch = async () => response;
          await assert.rejects(createGuestSupportClient().request('status', {}), error => error instanceof GuestSupportRequestError && error.statusCode === 502);
        }
      });

      test('rate limits retain only bounded retry metadata and safe public errors', async t => {
        fakeFetch(t, async () => Response.json({ code: 'GENERAL_GUEST_RATE_LIMITED' }, { status: 429, headers: { 'retry-after': '60' } }));
        await assert.rejects(createGuestSupportClient().request('status', {}), error => error.code === 'GENERAL_GUEST_RATE_LIMITED'
          && error.retryAfterMs === 60000 && error.message === 'The support action could not be confirmed.');
      });

      test('aborted reads cannot publish a late guest context', async t => {
        let resolve; const gate = new Promise(done => { resolve = done; });
        fakeFetch(t, async () => { await gate; return Response.json({ data: status() }); });
        const abort = new AbortController(), request = createGuestSupportClient().request('status', {}, abort.signal);
        abort.abort(); resolve(); await assert.rejects(request, error => error.name === 'AbortError');
      });
    });
  });

  describe('Signed-in controller', async () => {
    const { structuredClone } = globalThis;

    async function source(name) {
      const loaded = { exports: {} };
      const output = await compileSource(name);
      new Function('require', 'module', 'exports', output)(loadMessageSequence, loaded, loaded.exports);
      return loaded.exports;
    }
    const { createGeneralSupportController } = await source('controller');
    const { connectGeneralSupportBoundary } = await source('boundary');
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const messageId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const clone = value => structuredClone(value);
    const binding = (mode = 'requester', userId = 'synthetic-a', sessionId = 'synthetic-session-a') =>
      ({ userId, sessionId, mode, generation: '1', manageAccess: mode === 'staff' });
    const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
    const fail = statusCode => Object.assign(new Error('Synthetic failure'), { statusCode });
    const row = () => ({ id, subject: 'Synthetic question', status: 'open', revision: 1,
      requester: { userId: 'synthetic-a', fullName: 'Synthetic requester', role: 'requester' }, assignee: null,
      createdAt: '2026-11-09T12:00:00.000Z', updatedAt: '2026-11-09T12:00:00.000Z', resolvedAt: null });
    const member = () => ({ userId: 'synthetic-staff', fullName: 'Synthetic staff', role: 'staff', membershipRevision: 1, accessRevision: 0, approved: false });

    function fixture(overrides = {}, options = {}) {
      const server = { viewerUserId: 'synthetic-a', viewerSessionId: 'synthetic-session-a', ticket: row() };
      const calls = [];
      let sequence = 0;
      function result(operation, input) {
        const viewer = { viewerUserId: server.viewerUserId, viewerSessionId: server.viewerSessionId };
        if (operation === 'listOwn' || operation === 'listStaff') return { ...viewer, tickets: [clone(server.ticket)], nextAfterId: null,
          ...(operation === 'listStaff' ? { staff: { role: 'admin', revision: 1, membershipRevision: 1 } } : {}) };
        if (operation === 'read' || operation === 'readStaff') return { ...viewer, ticket: clone(server.ticket), messages: [], nextAfter: null,
          permissions: { requester: operation === 'read', staffRevision: operation === 'readStaff' ? 1 : null,
            membershipRevision: operation === 'readStaff' ? 1 : null, assign: operation === 'readStaff', resolve: operation === 'readStaff' } };
        if (operation === 'listClaims') return { ...viewer, claims: [], nextAfterId: null };
        if (operation === 'staff') return { ...viewer, staff: [{ userId: 'synthetic-staff', fullName: 'Synthetic staff', role: 'staff', staffRevision: 2, membershipRevision: 3 }], nextAfterUserId: null };
        if (operation === 'listAccess') return { ...viewer, staff: { role: 'admin', revision: 1, membershipRevision: 1 }, members: [member()], nextAfterUserId: null };
        if (operation === 'setAccess') return { ...viewer, targetUserId: input.targetUserId, approved: input.approved, revision: 1,
          membershipRevision: input.targetMembershipRevision, eventId: messageId,
          action: input.approved ? 'staff.approved' : 'staff.revoked', occurredAt: '2026-11-09T12:00:00.000Z' };
        return { ...viewer, ticketId: id, eventId: messageId, revision: 2,
          action: operation === 'create' ? 'ticket.created' : operation === 'assign' ? 'ticket.assigned'
            : operation === 'resolve' ? 'ticket.resolved' : operation === 'reopen' ? 'ticket.reopened' : 'message.created',
          occurredAt: '2026-11-09T12:00:00.000Z', ...(input.body ? { message: { id: messageId, number: '1', body: input.body,
            author: { userId: server.viewerUserId, fullName: 'Synthetic requester', role: 'requester' }, createdAt: '2026-11-09T12:00:00.000Z' } } : {}) };
      }
      const port = { async request(operation, input, signal) {
        calls.push({ operation, input: clone(input), signal });
        return overrides[operation] ? overrides[operation](input, signal, server, result) : result(operation, input);
      } };
      const controller = createGeneralSupportController(port, {
        newRequestId: () => `11111111-1111-4111-8111-${String(++sequence).padStart(12, '0')}`, ...options,
      });
      return { controller, server, calls, result };
    }
    function empty(controller) {
      const value = controller.getSnapshot();
      assert.equal(value.binding, null); assert.equal(value.view, null); assert.deepEqual(value.tickets, []);
      assert.equal(value.body, ''); assert.equal(value.subject, ''); assert.equal(value.access, null);
    }

    test('signed-in presets preserve drafts and freeze category with the exact creation retry', async () => {
      let attempts = 0;
      const f = fixture({ create: (input, _signal, _server, result) => {
        const receipt = result('create', { ...input, body: input.body ?? 'A selected-topic summary.' });
        if (++attempts === 1) throw fail(503); return receipt;
      } });
      await f.controller.open(binding());
      f.controller.edit({ category: 'missingCode' });
      assert.equal(await f.controller.create(), null);
      assert.equal(f.controller.getSnapshot().uncertain, true);
      f.controller.edit({ category: 'lostEmail', body: 'An attempted edit.' });
      assert.ok(await f.controller.retry());
      const sent = f.calls.filter(call => call.operation === 'create');
      assert.deepEqual(sent[0].input, sent[1].input);
      assert.equal(sent[0].input.category, 'missingCode');
      assert.equal(Object.hasOwn(sent[0].input, 'body'), false);
      const edited = fixture(); await edited.controller.open(binding());
      edited.controller.edit({ subject: 'My heading', body: 'My own details.', category: 'passkeyTrouble' });
      edited.controller.edit({ category: 'lostEmail' });
      assert.equal(edited.controller.getSnapshot().subject, 'My heading');
      assert.equal(edited.controller.getSnapshot().body, 'My own details.');
      await edited.controller.create();
      assert.equal(edited.calls.at(-1).input.body, 'My own details.');
      const ordinary = fixture(); await ordinary.controller.open(binding());
      ordinary.controller.edit({ category: 'generalQuestion', subject: 'A question' });
      assert.equal(await ordinary.controller.create(), null);
    });

    test('staff/customer routes use independent reads and requester mutations remain independent of Admin identity', async () => {
      const staff = fixture(); await staff.controller.open(binding('staff'), id);
      assert.equal(staff.calls[0].operation, 'readStaff');
      const customer = fixture({ read: (_input, _signal, _server, result) => {
        const view = result('read', {}); view.permissions.assign = true; view.permissions.resolve = true; return view;
      } });
      customer.server.ticket.status = 'resolved'; await customer.controller.open(binding(), id);
      await customer.controller.assign(); await customer.controller.resolve();
      customer.controller.edit({ body: 'An account question' }); await customer.controller.reply(); await customer.controller.reopen();
      assert.equal(customer.calls.some(call => call.operation === 'assign' || call.operation === 'resolve'), false);
      assert.ok(customer.calls.some(call => call.operation === 'replyRequester'));
      assert.ok(customer.calls.some(call => call.operation === 'reopen'));
      const lost = fixture({ readStaff: async () => { throw fail(403); } });
      await lost.controller.open(binding('staff'), id); empty(lost.controller);
      assert.deepEqual(lost.calls.map(call => call.operation), ['readStaff', 'listClaims']);
      assert.equal(lost.calls[1].signal.aborted, true);
    });

    test('Staff detail starts bound claims and optional wide queue while the ticket is pending', async () => {
      const detail = deferred();
      const f = fixture({ readStaff: () => detail.promise,
        listClaims: (_input, _signal, _server, result) => ({ ...result('listClaims', {}),
          claims: [{ claimId: otherId, ticketId: id, state: 'pending', requestedAt: row().createdAt,
            requester: { userId: 'synthetic-staff', fullName: 'Synthetic staff' }, eligibleToApprove: true }],
        }),
      });
      const opening = f.controller.open(binding('staff'), id);
      assert.deepEqual(f.calls.map(call => call.operation), ['readStaff', 'listClaims']);
      assert.deepEqual(f.calls[1].input, { ticketId: id, pendingOnly: true });
      await f.controller.showQueue();
      assert.deepEqual(f.calls.map(call => call.operation), ['readStaff', 'listClaims', 'listStaff']);
      assert.equal(f.controller.getSnapshot().view, null);
      assert.equal(f.controller.getSnapshot().claims, null);
      detail.resolve(f.result('readStaff', {}));
      await opening;
      assert.equal(f.controller.getSnapshot().view.ticket.id, id);
      assert.equal(f.controller.getSnapshot().claims.claims[0].claimId, otherId);
    });

    test('known claim denial aborts a pending thread, and late claims from a replaced binding are ignored', async () => {
      const detail = deferred();
      const blocked = fixture({ readStaff: () => detail.promise, listClaims: async () => { throw fail(403); } });
      const before = blocked.controller.open(binding('staff'), id);
      await new Promise(resolve => globalThis.setImmediate(resolve));
      empty(blocked.controller);
      assert.equal(blocked.calls[0].signal.aborted, true);
      detail.resolve(blocked.result('readStaff', {})); await before;
      empty(blocked.controller);

      const pending = deferred();
      let reads = 0;
      const switched = fixture({ listClaims: (_input, _signal, _server, result) =>
        ++reads === 1 ? pending.promise : result('listClaims', {}) });
      const oldPage = switched.result('listClaims', {});
      const oldOpening = switched.controller.open(binding('staff'), id);
      switched.server.viewerSessionId = 'replacement-staff-session';
      await switched.controller.open(binding('staff', switched.server.viewerUserId, switched.server.viewerSessionId), id);
      pending.resolve(oldPage); await oldOpening;
      assert.equal(switched.controller.getSnapshot().binding.sessionId, 'replacement-staff-session');
      assert.equal(switched.controller.getSnapshot().claims.viewerSessionId, 'replacement-staff-session');
      assert.equal(switched.calls[1].signal.aborted, true);
    });

    test('ordinary Staff requests a claim with exact retry, keeps a draft and reads the confirmed state', async () => {
      let writeCount = 0;
      const current = { ...binding('staff'), manageAccess: false };
      const f = fixture({
        readStaff: (_input, _signal, _server, result) => {
          const view = result('readStaff', {}); view.permissions.assign = false; return view;
        },
        listClaims: (_input, _signal, _server, result) => ({
          ...result('listClaims', {}), claims: writeCount
            ? [{ claimId: otherId, ticketId: id, state: 'pending', requestedAt: row().createdAt }] : [],
        }),
        requestClaim: (_input, _signal, server) => {
          if (++writeCount === 1) throw fail(503);
          return { claimId: otherId, ticketId: id, initialState: 'pending',
            viewerUserId: server.viewerUserId, viewerSessionId: server.viewerSessionId };
        },
      });
      await f.controller.open(current, id);
      await f.controller.loadStaff(); await f.controller.assign(); await f.controller.claimForSelf();
      assert.deepEqual(f.calls.map(call => call.operation), ['readStaff', 'listClaims']);
      f.controller.edit({ body: 'Keep my unsent reply.' });
      await f.controller.requestClaim();
      assert.equal(f.controller.getSnapshot().uncertain, true);
      await f.controller.retry();
      assert.equal(f.controller.getSnapshot().claims.claims[0].state, 'pending');
      assert.equal(f.controller.getSnapshot().view.ticket.assignee, null);
      assert.equal(f.controller.getSnapshot().body, 'Keep my unsent reply.');
      const attempts = f.calls.filter(call => call.operation === 'requestClaim');
      assert.deepEqual(attempts.map(call => call.input), [attempts[0].input, attempts[0].input]);
      await f.controller.requestClaim(); assert.equal(writeCount, 2);
      f.controller.conceal();
      assert.equal(f.controller.getSnapshot().claims, null);
    });

    test('late success and late denial from an old account cannot replace a current binding', async () => {
      for (const rejected of [false, true]) {
        const gate = deferred(); let reads = 0;
        const f = fixture({ listOwn: (_input, _signal, _server, result) => ++reads === 1 ? gate.promise : result('listOwn', {}) });
        const old = f.controller.open(binding());
        f.server.viewerUserId = 'synthetic-b'; f.server.viewerSessionId = 'synthetic-session-b';
        await f.controller.open(binding('requester', 'synthetic-b', 'synthetic-session-b'));
        if (rejected) gate.reject(fail(401)); else gate.resolve({ viewerUserId: 'synthetic-a', viewerSessionId: 'synthetic-session-a', tickets: [], nextAfterId: null });
        await old;
        assert.equal(f.controller.getSnapshot().binding.userId, 'synthetic-b');
        assert.equal(f.calls[0].signal.aborted, true); assert.equal(f.controller.getSnapshot().phase, 'ready');
      }
    });

    test('requester recovery gets only a current initial ticket read or history result', async () => {
      const outcomes = [];
      const options = { onRequesterRead: (...outcome) => outcomes.push(outcome) };
      const current = binding();
      const available = fixture({}, options);
      await available.controller.open(current, id);
      await available.controller.open(current);
      assert.deepEqual(outcomes.splice(0), [[current, id, 'available'], [current, null, 'available']]);
      for (const [status, code, denied] of [[403, 'GENERAL_SUPPORT_ACCESS_DENIED', true], [403, 'SESSION_LOCKED', false],
        [404, 'NOT_FOUND', false], [401, 'SESSION_REQUIRED', false], [503, 'GENERAL_SUPPORT_UNAVAILABLE', false]]) {
        const rejected = fixture({ read: async () => { throw Object.assign(fail(status), { code }); } }, options);
        await rejected.controller.open(current, id);
        assert.deepEqual(outcomes.splice(0), denied ? [[current, id, 'denied']] : []);
        assert.equal(rejected.controller.getSnapshot().view, null);
      }
      const gate = deferred();
      const delayed = fixture({ read: () => gate.promise }, options);
      const pending = delayed.controller.open(current, id);
      delayed.controller.conceal();
      gate.reject(Object.assign(fail(403), { code: 'GENERAL_SUPPORT_ACCESS_DENIED' }));
      await pending;
      assert.deepEqual(outcomes, []);
    });

    test('viewer and native-session changes clear content before reentrant parent callbacks', async () => {
      for (const field of ['viewerUserId', 'viewerSessionId']) {
        let controller, observed = 0;
        const f = fixture({ read: (_input, _signal, _server, result) => ({ ...result('read', {}), [field]: 'another-binding' }) }, {
          onViewerChanged() { observed++; empty(controller); controller.conceal(); },
        }); controller = f.controller;
        await controller.open(binding(), id); empty(controller); assert.equal(observed, 1);
      }
    });

    test('an uncertain write freezes one exact payload and never sends an edited draft or automatic retry', async () => {
      let attempts = 0;
      const f = fixture({ replyRequester: (input, _signal, _server, result) => {
        if (++attempts === 1) throw fail(503); return result('replyRequester', input);
      } });
      await f.controller.open(binding(), id); f.controller.edit({ body: '  Original\r\nmessage  ' });
      await f.controller.reply(); assert.equal(f.controller.getSnapshot().uncertain, true);
      f.controller.edit({ body: 'Changed after uncertainty' }); await f.controller.reply();
      assert.equal(f.calls.filter(call => call.operation === 'replyRequester').length, 1);
      const destination = await f.controller.retry();
      assert.equal(destination, null, 'A reply retry must not request creation navigation');
      const sent = f.calls.filter(call => call.operation === 'replyRequester');
      assert.equal(sent.length, 2); assert.deepEqual(sent[0].input, sent[1].input);
      assert.equal(sent[0].input.body, 'Original\nmessage'); assert.equal(sent[0].input.expectedViewerUserId, 'synthetic-a');
      assert.equal(f.controller.getSnapshot().uncertain, false);
    });

    test('a reply beyond the first page retains loaded history and its acknowledged message with an honest unread cursor', async () => {
      let count = 100;
      let replyBody = '';
      const makeMessage = (number, body = number === 101 && replyBody ? replyBody : `Synthetic retained message ${number}`) => ({ id: `synthetic-message-${number}`,
        number: String(number), body, author: { userId: 'synthetic-a', fullName: 'Synthetic requester', role: 'requester' },
        createdAt: '2026-11-09T12:00:00.000Z' });
      const f = fixture({
        read: (input, _signal, _server, result) => {
          const after = Number(input.after ?? 0), end = Math.min(after + 25, count);
          return { ...result('read', input), messages: Array.from({ length: end - after }, (_, i) => makeMessage(after + i + 1)),
            nextAfter: end < count ? String(end) : null };
        },
        replyRequester: (input, _signal, server, result) => {
          count++; server.ticket.revision++; replyBody = input.body;
          return { ...result('replyRequester', input), message: makeMessage(count, input.body) };
        },
      });
      await f.controller.open(binding(), id);
      assert.equal(f.controller.getSnapshot().view.messages.length, 25);
      f.controller.edit({ body: 'The acknowledged newest reply' }); await f.controller.reply();
      let view = f.controller.getSnapshot().view;
      assert.equal(view.messages.length, 51);
      assert.equal(view.messages[0].number, '1'); assert.equal(view.messages.at(-1).number, '101');
      assert.equal(view.messages.at(-1).body, 'The acknowledged newest reply');
      assert.equal(view.nextAfter, '50', 'The acknowledged tail must not skip unread messages51–100');
      while (f.controller.getSnapshot().view.nextAfter) await f.controller.moreMessages();
      view = f.controller.getSnapshot().view;
      assert.equal(view.messages.length, 101); assert.equal(view.nextAfter, null);
      assert.deepEqual(view.messages.map(message => message.number), Array.from({ length: 101 }, (_, i) => String(i + 1)));
      assert.equal(view.messages.filter(message => message.number === '101').length, 1);
      assert.equal(view.messages.at(-1).body, 'The acknowledged newest reply');
    });

    test('message pages replace matching IDs and preserve exact sequence order beyond safe integers', async () => {
      const earlier = { id: 'earlier', number: '9007199254740992', body: 'Earlier message' };
      const later = { id: 'later', number: '9007199254740993', body: 'Previous message' };
      const replacement = { ...later, body: 'Updated message' };
      const f = fixture({ read: (input, _signal, _server, result) => ({ ...result('read', input),
        ...(input.after ? { messages: [earlier, replacement] } : { messages: [later], nextAfter: later.number }),
      }) });
      await f.controller.open(binding(), id);
      await f.controller.moreMessages();
      assert.equal(f.calls.at(-1).input.after, later.number);
      assert.deepEqual(f.controller.getSnapshot().view.messages, [earlier, replacement]);
    });

    test('failed post-reply refresh preserves the acknowledgement without making the confirmed write uncertain', async () => {
      let reads = 0;
      const f = fixture({ read: (input, _signal, _server, result) => {
        if (++reads === 2) throw fail(503); return result('read', input);
      } });
      await f.controller.open(binding(), id);
      f.controller.edit({ body: 'Confirmed despite refresh failure' }); await f.controller.reply();
      const state = f.controller.getSnapshot();
      assert.equal(state.phase, 'ready'); assert.equal(state.uncertain, false); assert.equal(state.refreshRequired, true);
      assert.equal(state.view.messages.at(-1).body, 'Confirmed despite refresh failure');
      assert.equal(state.notice, 'unavailable');
      await f.controller.retry(); f.controller.edit({ body: 'Another draft' }); await f.controller.reply();
      assert.equal(f.calls.filter(call => call.operation === 'replyRequester').length, 1);
    });

    test('an admitted requester can compose and create while history is still pending', async () => {
      const history = deferred();
      const f = fixture({ listOwn: () => history.promise });
      const opening = f.controller.open(binding());
      assert.equal(f.controller.getSnapshot().phase, 'ready');
      assert.equal(f.controller.getSnapshot().history, 'loading');
      f.controller.edit({ subject: 'Synthetic subject', body: 'Synthetic body' });
      assert.equal(await f.controller.create(), id);
      assert.deepEqual(f.calls.map(call => call.operation), ['listOwn', 'create']);
      assert.equal(f.calls[0].signal.aborted, true);
      history.resolve(f.result('listOwn', {})); await opening;
      assert.deepEqual(f.controller.getSnapshot().tickets, []);
      assert.equal(f.controller.getSnapshot().notice, 'saved');
    });

    test('a failed history request can be retried without clearing the current draft, and denial still conceals', async () => {
      const history = deferred(); let attempts = 0;
      const f = fixture({ listOwn: (input, _signal, _server, result) => {
        if (++attempts === 1) return history.promise;
        if (attempts === 3) throw fail(403);
        return result('listOwn', input);
      } });
      const opening = f.controller.open(binding());
      f.controller.edit({ subject: 'Unsent subject', body: 'Unsent body' });
      history.reject(fail(503)); await opening;
      assert.equal(f.controller.getSnapshot().phase, 'ready');
      assert.equal(f.controller.getSnapshot().history, 'unavailable');
      await f.controller.refresh();
      assert.equal(f.controller.getSnapshot().history, 'ready');
      assert.equal(f.controller.getSnapshot().subject, 'Unsent subject');
      assert.equal(f.controller.getSnapshot().body, 'Unsent body');
      await f.controller.refresh();
      empty(f.controller);
      assert.equal(f.controller.getSnapshot().notice, 'accessLost');
    });

    test('an uncertain creation retry returns its validated new ticket destination without rereading history', async () => {
      let attempts = 0;
      const f = fixture({ create: (input, _signal, _server, result) => {
        if (++attempts === 1) throw fail(503); return result('create', input);
      } });
      await f.controller.open(binding());
      f.controller.edit({ subject: 'Synthetic subject', body: 'Synthetic body' });
      assert.equal(await f.controller.create(), null);
      assert.equal(f.controller.getSnapshot().uncertain, true);
      assert.equal(await f.controller.retry(), id);
      assert.equal(f.controller.getSnapshot().phase, 'ready');
      const sent = f.calls.filter(call => call.operation === 'create');
      assert.equal(sent.length, 2); assert.deepEqual(sent[0].input, sent[1].input);
      assert.deepEqual(f.calls.map(call => call.operation), ['listOwn', 'create', 'create']);
    });

    test('a late create or retry receipt cannot navigate a different account', async () => {
      for (const retry of [false, true]) {
        const receipt = deferred(); let attempts = 0, oldResult;
        const f = fixture({ create: (input, _signal, _server, result) => {
          if (++attempts === 1 && retry) throw fail(503);
          oldResult = result('create', input); return receipt.promise;
        } });
        await f.controller.open(binding());
        f.controller.edit({ subject: 'Synthetic A subject', body: 'Synthetic A body' });
        const first = f.controller.create();
        if (retry) assert.equal(await first, null);
        const creating = retry ? f.controller.retry() : first;
        const request = f.calls.at(-1);
        assert.equal(request.operation, 'create');
        f.server.viewerUserId = 'synthetic-b'; f.server.viewerSessionId = 'synthetic-session-b';
        f.server.ticket = { ...row(), id: otherId, subject: 'Synthetic B subject',
          requester: { userId: 'synthetic-b', fullName: 'Synthetic B requester', role: 'requester' } };
        await f.controller.open(binding('requester', 'synthetic-b', 'synthetic-session-b'));
        assert.equal(request.signal.aborted, true);
        receipt.resolve(oldResult);
        assert.equal(await creating, null, 'A late receipt cannot navigate a newly admitted account');
        assert.equal(f.controller.getSnapshot().binding.userId, 'synthetic-b');
        assert.equal(f.controller.getSnapshot().tickets[0].id, otherId);
      }
    });

    test('duplicate submit is blocked and concealment aborts a pending write without replay', async () => {
      const gate = deferred();
      const f = fixture({ create: () => gate.promise }); await f.controller.open(binding());
      f.controller.edit({ subject: 'Synthetic subject', body: 'Synthetic body' });
      const creating = f.controller.create(); await f.controller.create();
      assert.equal(f.calls.filter(call => call.operation === 'create').length, 1);
      const sent = f.calls.find(call => call.operation === 'create');
      f.controller.conceal(); empty(f.controller); assert.equal(sent.signal.aborted, true);
      gate.resolve(f.result('create', sent.input)); await creating; empty(f.controller);
      await f.controller.open(binding()); assert.equal(f.calls.filter(call => call.operation === 'create').length, 1);
    });

    test('mismatched mutation action, ticket, access target or approval state is never confirmed', async () => {
      for (const change of [{ action: 'ticket.resolved' }, { ticketId: otherId }, { ticketId: 'not-a-uuid' }]) {
        const f = fixture({ replyRequester: (input, _signal, _server, result) => ({ ...result('replyRequester', input), ...change }) });
        await f.controller.open(binding(), id); f.controller.edit({ body: 'Synthetic body' }); await f.controller.reply(); empty(f.controller);
        assert.notEqual(f.controller.getSnapshot().notice, 'saved');
      }
      for (const change of [{ targetUserId: 'wrong-target' }, { approved: false }, { membershipRevision: 99 }, { action: 'staff.revoked' }]) {
        const f = fixture({ setAccess: (input, _signal, _server, result) => ({ ...result('setAccess', input), ...change }) });
        await f.controller.open(binding('staff')); await f.controller.loadAccess();
        await f.controller.setAccess(f.controller.getSnapshot().access.members[0]); empty(f.controller);
        assert.notEqual(f.controller.getSnapshot().notice, 'saved');
      }
    });

    test('late mutation viewer/session mismatch clears saved drafts and current permissions', async () => {
      for (const field of ['viewerUserId', 'viewerSessionId']) {
        const f = fixture({ replyRequester: (input, _signal, _server, result) => ({ ...result('replyRequester', input), [field]: 'changed' }) });
        await f.controller.open(binding(), id); f.controller.edit({ body: 'Synthetic body' }); await f.controller.reply(); empty(f.controller);
      }
    });

    test('conflicts require refresh and do not silently replace the frozen action with current revisions', async () => {
      const f = fixture({ resolve: async () => { throw fail(409); } }); await f.controller.open(binding('staff'), id);
      await f.controller.resolve(); assert.equal(f.controller.getSnapshot().notice, 'changed');
      await f.controller.retry(); await f.controller.resolve();
      assert.equal(f.calls.filter(call => call.operation === 'resolve').length, 1);
      await f.controller.refresh(); assert.equal(f.controller.getSnapshot().phase, 'ready');
      assert.equal(f.controller.getSnapshot().notice, null);
    });

    test('assignment and eligibility commands bind actor and selected target generations', async () => {
      const f = fixture(); await f.controller.open(binding('staff'), id); await f.controller.loadStaff();
      f.controller.edit({ selectedStaff: 'synthetic-staff' }); await f.controller.assign();
      const assigned = f.calls.find(call => call.operation === 'assign').input;
      assert.equal(assigned.expectedRevision, 1); assert.equal(assigned.staffRevision, 1); assert.equal(assigned.membershipRevision, 1);
      assert.equal(assigned.targetStaffRevision, 2); assert.equal(assigned.targetMembershipRevision, 3);
      await f.controller.open(binding('staff')); await f.controller.loadAccess();
      const target = f.controller.getSnapshot().access.members[0]; await f.controller.setAccess(target);
      const changed = f.calls.find(call => call.operation === 'setAccess').input;
      assert.equal(changed.expectedRevision, 0); assert.equal(changed.targetMembershipRevision, 1); assert.equal(changed.approved, true);
    });

    test('a parent concealing during loading prevents a subsequent request', async () => {
      const f = fixture();
      f.controller.subscribe(() => { if (f.controller.getSnapshot().history === 'loading') f.controller.conceal(); });
      await f.controller.open(binding()); empty(f.controller); assert.equal(f.calls.length, 0);
    });

    test('each visibility listener order waits for parent admission and loads only the selected thread', async () => {
      for (const parentFirst of [true, false]) {
        const f = fixture(), initial = binding('staff');
        const listeners = new Set(), visibilityListeners = new Set();
        let current = initial, admission = deferred(), returns = 0;
        const visibility = { hidden: false, addEventListener(_type, fn) { visibilityListeners.add(fn); },
          removeEventListener(_type, fn) { visibilityListeners.delete(fn); } };
        const publish = binding => { current = binding; listeners.forEach(fn => fn()); };
        function onParentVisibility() {
          if (visibility.hidden) publish(null);
          else { returns++; void admission.promise.then(publish); }
        }
        const parent = { binding: () => current, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
          conceal() { assert.fail('Support does not own parent concealment'); },
          async resume() { assert.fail('Support does not request foreground admission'); }, deny() {} };
        if (parentFirst) visibilityListeners.add(onParentVisibility);
        const stop = connectGeneralSupportBoundary(parent, f.controller, id, visibility);
        if (!parentFirst) visibilityListeners.add(onParentVisibility);
        const flush = () => new Promise(resolve => globalThis.setImmediate(resolve));
        const show = visible => { visibility.hidden = !visible; visibilityListeners.forEach(fn => fn()); };
        await flush(); assert.equal(f.controller.getSnapshot().phase, 'ready');
        show(false); empty(f.controller);
        show(true); await flush(); empty(f.controller);
        admission.resolve(null); await flush(); empty(f.controller);
        assert.deepEqual(f.calls.map(call => call.operation), ['readStaff', 'listClaims']);

        admission = deferred();
        show(false); show(true);
        admission.resolve(initial); await flush();
        assert.equal(f.controller.getSnapshot().phase, 'ready');
        assert.equal(returns, 2);
        assert.deepEqual(f.calls.map(call => [call.operation, call.input.ticketId]), [['readStaff', id], ['listClaims', id], ['readStaff', id], ['listClaims', id]]);
        publish(null); empty(f.controller);
        stop(); empty(f.controller); assert.equal(listeners.size, 0); assert.equal(visibilityListeners.size, 1);
      }
    });

    test('a visibility event alone cannot reopen from a cached parent binding', async () => {
      const f = fixture(); let current = binding(), parentChanged, visibilityChanged;
      const parent = { binding: () => current, subscribe(fn) { parentChanged = fn; return () => {}; },
        conceal() { assert.fail('Support does not own parent concealment'); },
        async resume() { assert.fail('Support does not request foreground admission'); }, deny() {} };
      const visibility = { hidden: false, addEventListener(_type, fn) { visibilityChanged = fn; }, removeEventListener() {} };
      const stop = connectGeneralSupportBoundary(parent, f.controller, id, visibility);
      const flush = () => new Promise(resolve => globalThis.setImmediate(resolve));
      await flush(); assert.equal(f.controller.getSnapshot().phase, 'ready');
      visibility.hidden = true; visibilityChanged(); empty(f.controller);
      visibility.hidden = false; visibilityChanged(); await flush(); empty(f.controller);
      assert.equal(f.calls.length, 1);
      current = null; parentChanged();
      current = binding(); parentChanged(); await flush();
      assert.equal(f.controller.getSnapshot().phase, 'ready'); assert.equal(f.calls.length, 2);
      stop();
    });

    test('a disposed mount cannot open a ticket when the effect is replayed', async () => {
      const f = fixture(), current = binding();
      const parent = { binding: () => current, subscribe() { return () => {}; }, conceal() {}, async resume() {}, deny() {} };
      connectGeneralSupportBoundary(parent, f.controller, id)();
      const stop = connectGeneralSupportBoundary(parent, f.controller, id);
      await new Promise(resolve => globalThis.setImmediate(resolve));
      assert.deepEqual(f.calls.map(call => [call.operation, call.input.ticketId]), [['read', id]]);
      assert.equal(f.controller.getSnapshot().phase, 'ready');
      stop();
    });
  });

  describe('Signed-in HTTP client', { concurrency: false }, async () => {
    const { Response, AbortController, TextEncoder } = globalThis;

    const output = await compileSource('http-client');
    const loaded = { exports: {} };
    const contracts = { exports: {} };
    new Function('module', 'exports', await compileSource('contracts'))(contracts, contracts.exports);
    new Function('require', 'module', 'exports', output)(specifier => {
      if (specifier === '../../lib/general-support-topics') return supportTopics;
      assert.equal(specifier, './contracts'); return contracts.exports;
    }, loaded, loaded.exports);
    const { createGeneralSupportClient, GeneralSupportRequestError } = loaded.exports;
    const viewer = { viewerUserId: 'synthetic-requester', viewerSessionId: 'synthetic-session' };
    const list = () => ({ ...viewer, tickets: [], nextAfterId: null });
    async function withFetch(fetch, work) {
      const previous = globalThis.fetch; globalThis.fetch = fetch;
      try { await work(); } finally { globalThis.fetch = previous; }
    }
    const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

    test('signed-in ticket categories are validated without trusting the subject', async () => {
      const now = '2026-11-09T12:00:00.000Z';
      const ticket = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', subject: 'I lost my authenticator', status: 'open', revision: 1,
        requester: { userId: viewer.viewerUserId, fullName: 'Fictional requester', role: 'requester' }, assignee: null,
        createdAt: now, updatedAt: now, resolvedAt: null };
      for (const category of [undefined, null, ...supportTopics.generalSupportCategories]) {
        const value = { ...ticket, ...(category !== undefined && { category }) };
        await withFetch(async () => json({ data: { ...list(), tickets: [value] } }), async () => {
          const result = await createGeneralSupportClient().request('listOwn', {});
          assert.equal(result.tickets[0].issue, undefined);
          if (category === undefined) assert.equal(Object.hasOwn(result.tickets[0], 'category'), false);
        });
      }
      await withFetch(async () => json({ data: { ...list(), tickets: [{ ...ticket, category: 'resetAccount' }] } }), async () => {
        await assert.rejects(createGeneralSupportClient().request('listOwn', {}), error => error.statusCode === 502);
      });
    });

    test('support transport keeps cookies on an exact local endpoint and projects operation fields', async () => {
      for (const endpoint of ['https://example.invalid/api', '//example.invalid/api', '/api/../support', '/api/support?x=1', '/api/support#x']) {
        assert.throws(() => createGeneralSupportClient(endpoint));
      }
      await withFetch(async (url, options) => {
        assert.equal(url, '/api/general-support');
        assert.equal(options.credentials, 'same-origin'); assert.equal(options.cache, 'no-store'); assert.equal(options.redirect, 'error');
        assert.deepEqual(JSON.parse(options.body), { operation: 'listOwn', input: { limit: 25 } });
        return json({ data: list() });
      }, async () => {
        const result = await createGeneralSupportClient().request('listOwn', { limit: 25, actorUserId: 'forged', emailVerified: true, role: 'admin' });
        assert.deepEqual(result, list());
      });
    });

    test('every result requires actual viewer user and session binding and the expected DTO', async () => {
      for (const result of [{ tickets: [], nextAfterId: null }, { ...list(), viewerSessionId: '' },
        { ...list(), tickets: [{ id: 'malformed' }] }, { ...list(), nativeToken: 'must-not-enter-the-store' }]) {
        await withFetch(async () => json({ data: result }), async () => {
          await assert.rejects(createGeneralSupportClient().request('listOwn', {}), error => error.statusCode === 502);
        });
      }
    });

    test('staff notice paging stays viewer-bound and rejects ticket content in the notice DTO', async () => {
      const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const notice = { id, ticketId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', claimId: null, kind: 'assigned', createdAt: '2026-11-13T12:00:00.000Z' };
      const data = { ...viewer, notices: [notice], nextAfterId: null };
      await withFetch(async (_url, request) => {
        assert.deepEqual(JSON.parse(request.body), { operation: 'listStaffNotices', input: { limit: 10, afterId: id } });
        return json({ data });
      }, async () => {
        assert.deepEqual(await createGeneralSupportClient().request('listStaffNotices', { limit: 10, afterId: id, recipientUserId: 'forged' }), data);
      });
      for (const invalid of [{ ...notice, body: 'private' }, { ...notice, kind: 'case-reply' }]) {
        await withFetch(async () => json({ data: { ...data, notices: [invalid] } }), async () => {
          await assert.rejects(createGeneralSupportClient().request('listStaffNotices', {}), error => error.statusCode === 502);
        });
      }
    });

    test('remote error prose never replaces local catalog copy; redirects and HTML fail closed', async () => {
      await withFetch(async () => json({ code: 'GENERAL_SUPPORT_CHANGED', message: 'untrusted remote prose' }, 409), async () => {
        await assert.rejects(createGeneralSupportClient().request('listOwn', {}), error => {
          assert.ok(error instanceof GeneralSupportRequestError); assert.equal(error.statusCode, 409);
          assert.equal(error.code, 'GENERAL_SUPPORT_CHANGED'); assert.doesNotMatch(error.message, /untrusted/); return true;
        });
      });
      for (const response of [new Response('<p>not JSON</p>', { headers: { 'content-type': 'text/html' } }),
        Object.defineProperty(json({ data: list() }), 'redirected', { value: true })]) {
        await withFetch(async () => response, async () => {
          await assert.rejects(createGeneralSupportClient().request('listOwn', {}), error => error.statusCode === 502);
        });
      }
    });

    test('the response reader enforces its JSON expansion budget and honors cancellation', async () => {
      await withFetch(async () => new Response(new Uint8Array(12_582_913), { headers: { 'content-type': 'application/json' } }), async () => {
        await assert.rejects(createGeneralSupportClient().request('listOwn', {}), error => error.statusCode === 502);
      });
      const abort = new AbortController();
      await withFetch(async () => { abort.abort(); return json({ data: list() }); }, async () => {
        await assert.rejects(createGeneralSupportClient().request('listOwn', {}, abort.signal), error => error.name === 'AbortError');
      });
    });

    test('a full valid message page remains readable when JSON escapes expand its wire size', async () => {
      const now = '2026-11-09T12:00:00.000Z';
      const body = '\u0001'.repeat(32767) + 'x';
      const author = { userId: viewer.viewerUserId, fullName: '\u0001'.repeat(4095) + 'x', role: 'requester' };
      const data = { ...viewer,
        ticket: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', subject: 'Synthetic response size check',
          status: 'open', revision: 50, requester: author, assignee: null,
          createdAt: now, updatedAt: now, resolvedAt: null },
        messages: Array.from({ length: 50 }, (_, index) => ({
          id: `cccccccc-cccc-4ccc-8ccc-${String(index + 1).padStart(12, '0')}`,
          number: String(index + 1), body, author, createdAt: now,
        })), nextAfter: null,
        permissions: { requester: true, staffRevision: null, membershipRevision: null, assign: false, resolve: false },
      };
      const wire = JSON.stringify({ data });
      assert.ok(new TextEncoder().encode(wire).length > 11_000_000);
      await withFetch(async () => new Response(wire, { headers: { 'content-type': 'application/json' } }), async () => {
        const read = await createGeneralSupportClient().request('read', { ticketId: data.ticket.id, limit: 50 });
        assert.equal(read.messages.length, 50);
        assert.equal(read.messages[49].body, body);
      });
    });
  });
}

async function runSupportHttpChecks() {
  const app = fileURLToPath(new URL('../../', import.meta.url));
  const requireApp = createRequire(path.join(app, 'package.json'));
  const ts = requireApp('typescript');
  const { APIError, isAPIError } = requireApp('better-auth/api');
  const { queueMicrotask, setTimeout, clearTimeout, Headers, Request, Response, ReadableStream, AbortController, TextEncoder } = globalThis;
  const files = ['lib/general-support-topics', 'configuration/authentication-access', 'server/general-support/http-handler', 'server/tax-filing-cases/request',
    'server/general-support/route-handler', 'app/api/general-support/route',
    'server/general-support/guest-handler', 'server/general-support/guest-route-handler',
    'app/api/general-support/guest/route', 'server/general-support/guest-proof',
    'server/general-support/mail-origin', 'server/general-support/notifications', 'server/general-support/staff-notices',
    'server/general-support/tickets', 'server/general-support/validation', 'server/general-support/staff-push-config',
    'server/general-support/staff-push-handler', 'app/api/staff-workspace/desktop-notifications/route',
    'server/mail-worker/wake-relay', 'app/api/mail-worker/wake/route', 'server/mail-worker/admin-status', 'server/staff-workspace/access'];
  const sourcePaths = files.map(file => [file, path.join(app, 'src', `${file}.ts`)]);
  for (const file of ['config', 'wake']) {
    sourcePaths.push([`mail/${file}`, new URL(`../../../../packages/mail/src/${file}.ts`, import.meta.url)]);
  }
  const topicWords = Object.fromEntries(await Promise.all(['en', 'sw'].map(async locale =>
    [locale, JSON.parse(await readFile(new URL(`../../message-catalogs/general-support/guest/${locale}.json`, import.meta.url), 'utf8'))])));
  const source = new Map(await Promise.all(sourcePaths.map(async ([name, file]) => [name,
    ts.transpileModule(await readFile(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText])));
  const profiles = {
    local: { origin: 'http://localhost:3000', transport: 'http://localhost:3000', env: {
      NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: 'http://localhost:3000',
    }, forwarding: {} },
    ngrok: { origin: 'https://support-fixture.ngrok-free.dev', transport: 'https://localhost:3000', env: {
      NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: 'https://support-fixture.ngrok-free.dev',
      JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: 'http://localhost:3000',
    }, forwarding: { 'x-forwarded-host': 'support-fixture.ngrok-free.dev', 'x-forwarded-proto': 'https',
      'x-forwarded-port': '3000', 'x-forwarded-for': '2001:db8::19' } },
    deployed: { origin: 'https://jambofinance.com', transport: 'http://0.0.0.0:3000', env: {
      NODE_ENV: 'production', BETTER_AUTH_URL: 'https://jambofinance.com', HOSTNAME: '0.0.0.0', PORT: '3000',
    }, forwarding: { 'x-forwarded-host': 'jambofinance.com', 'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
      'x-forwarded-for': '203.0.113.19', 'x-real-ip': '203.0.113.19' } },
  };

  const protectedSettings = ['DATABASE_URL', 'MIGRATION_DATABASE_URL', 'BETTER_AUTH_SECRET', 'AWS_PROFILE'];

  function transportFixture(profile, environment, immediateDeadline, extraProtectedSettings) {
    const configuration = { ...profiles[profile].env, ...environment };
    for (const key of [...protectedSettings, ...extraProtectedSettings]) {
      Object.defineProperty(configuration, key, { get() { return assert.fail(`Transport must not read ${key}`); } });
    }
    function evaluate(file, require, fetch = globalThis.fetch) {
      const loaded = { exports: {} };
      new Function('module', 'exports', 'require', 'process', 'setTimeout', 'clearTimeout', 'fetch', source.get(file))(
        loaded, loaded.exports, require, { env: configuration }, immediateDeadline ? (callback, delay) => {
          assert.equal(delay, 5000); queueMicrotask(callback); return 0;
        } : setTimeout, immediateDeadline ? () => {} : clearTimeout, fetch);
      return loaded.exports;
    }
    const config = evaluate('configuration/authentication-access', specifier => { assert.equal(specifier, 'node:net'); return { isIP }; });
    return { config, evaluate };
  }

  describe('Mail origin', () => {
    const { evaluate } = transportFixture('local', {}, false, []);
    const mailConfig = evaluate('mail/config', specifier => assert.fail(`Unexpected mail configuration dependency ${specifier}`));
    const { generalSupportMailOrigin } = evaluate('server/general-support/mail-origin', specifier => {
      if (specifier === 'server-only') return {};
      if (specifier === '@jambo-finance/mail/config') return mailConfig;
      assert.fail(`Mail origin must not load Auth, a database or another dependency: ${specifier}`);
    });

    test('actual mail-origin helper reads only the explicit outbound portal setting', () => {
      for (const origin of ['https://shared-support-portal.example.invalid', 'http://localhost:43001']) {
        const environment = { PUBLIC_APP_ORIGIN: origin };
        for (const key of ['BETTER_AUTH_URL', 'BETTER_AUTH_SECRET', 'DATABASE_URL', 'MAIL_DELIVERY_KEY', 'AWS_PROFILE']) {
          Object.defineProperty(environment, key, { get() { return assert.fail(`Outbound origin must not read ${key}`); } });
        }
        assert.equal(generalSupportMailOrigin(environment), origin);
      }
    });

    test('actual mail-origin helper rejects missing and noncanonical outbound configuration without an Auth fallback', () => {
      for (const PUBLIC_APP_ORIGIN of [undefined, '', 'https://portal.example.invalid/', 'https://portal.example.invalid/support',
        'https://portal.example.invalid?ticket=1', 'https://portal.example.invalid#ticket', 'https://user:password@portal.example.invalid',
        'http://portal.example.invalid', 'file:///private']) {
        assert.throws(() => generalSupportMailOrigin({ PUBLIC_APP_ORIGIN, BETTER_AUTH_URL: 'https://otherwise-valid-auth.example.invalid' }));
      }
    });
  });

  describe('Reply notification policy', () => {
    function fixture(PUBLIC_APP_ORIGIN) {
      const { evaluate } = transportFixture('local', {}, false, []);
      const config = evaluate('mail/config', specifier => assert.fail(`Unexpected mail configuration dependency ${specifier}`));
      const origin = evaluate('server/general-support/mail-origin', specifier => {
        if (specifier === 'server-only') return {};
        assert.equal(specifier, '@jambo-finance/mail/config'); return config;
      });
      const state = { originReads: 0, databaseTouches: 0, queueTouches: 0, error: null };
      const policy = evaluate('server/general-support/notifications', specifier => {
        if (specifier === 'server-only') return {};
        if (specifier === 'node:crypto') return { randomUUID };
        if (specifier === 'drizzle-orm') return requireApp(specifier);
        if (specifier === '../../database/general-support-notifications') return { generalSupportNotificationPreference: {} };
        if (specifier === '@jambo-finance/mail/queue') return {
          fromDrizzle() { state.queueTouches++; assert.fail('An unnotified self-reply must not open a queue boundary.'); },
          enqueueSupportNotice() { state.queueTouches++; assert.fail('No outbound intent is allowed in this policy fixture.'); },
        };
        assert.equal(specifier, './mail-origin');
        return { generalSupportMailOrigin() {
          state.originReads++;
          try { return origin.generalSupportMailOrigin({ PUBLIC_APP_ORIGIN }); }
          catch (error) { state.error = error; throw error; }
        } };
      });
      const context = actor => ({ actor, get transaction() {
        state.databaseTouches++; return assert.fail('Suppression or configuration refusal must precede database work.');
      } });
      return { state, context, notify: policy.enqueueGeneralSupportNotice };
    }

    test('Staff and Admin self-replies need no outbound configuration or notification work', async () => {
      for (const role of ['staff', 'admin']) for (const setting of [undefined, 'https://portal.example.invalid/support']) {
        const f = fixture(setting), userId = `fictional-${role}`;
        await f.notify(f.context({ kind: 'user', userId, sessionId: `fictional-${role}-session` }),
          { kind: 'staff-reply', eventId: randomUUID(), ticket: { requesterUserId: userId } });
        assert.equal(f.state.originReads, 0); assert.equal(f.state.databaseTouches, 0); assert.equal(f.state.queueTouches, 0);
      }
    });

    test('a reply to another requester still requires the actual canonical outbound origin', async () => {
      for (const setting of [undefined, 'https://portal.example.invalid/support']) {
        const f = fixture(setting);
        await assert.rejects(f.notify(f.context({ kind: 'user', userId: 'fictional-staff', sessionId: 'fictional-session' }),
          { kind: 'staff-reply', eventId: randomUUID(), ticket: { requesterUserId: 'fictional-requester' } }),
        error => error === f.state.error);
        assert.equal(f.state.originReads, 1); assert.equal(f.state.databaseTouches, 0); assert.equal(f.state.queueTouches, 0);
      }
    });

    test('a signed-in or guest reply uses the selected development relay before enqueue', async () => {
      const environment = { PUBLIC_APP_ORIGIN: 'https://jambofinance.com', NODE_ENV: 'development',
        JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: 'https://fixture.ngrok-free.dev',
        JAMBO_DEVELOPMENT_DRAFT_TARGET: 'fixture', MAIL_WAKE_SOCKET_PATH: '/fictional/absent.sock',
        MAIL_WAKE_RELAY_SECRET: Buffer.alloc(32, 31).toString('base64') };
      const { evaluate } = transportFixture('ngrok', environment, false, []);
      const config = evaluate('mail/config', specifier => assert.fail(specifier));
      const origin = evaluate('server/general-support/mail-origin', specifier => specifier === 'server-only' ? {} : config);
      const events = [], db = {}, preference = { locale: 'sw' };
      let relayStatus = 204, relayRequests = 0;
      const wake = evaluate('mail/wake', specifier => {
        if (specifier === './config.js') return config;
        if (specifier === 'node:net') return { createConnection() { assert.fail('The absent local socket must never be opened.'); } };
        return requireApp(specifier);
      }, async (url, init) => {
        relayRequests++;
        assert.equal(url.href, `${environment.PUBLIC_APP_ORIGIN}/api/mail-worker/wake`);
        assert.equal(init.method, 'POST'); assert.equal(init.body, undefined); assert.equal(init.redirect, 'error');
        const headers = new Headers(init.headers);
        assert.equal(wake.verifyMailWakeRequest(headers, environment.MAIL_WAKE_RELAY_SECRET), headers.get('x-mail-wake-nonce'));
        headers.set('x-mail-wake-signature', '0'.repeat(64));
        assert.equal(wake.verifyMailWakeRequest(headers, environment.MAIL_WAKE_RELAY_SECRET), null);
        return new Response(null, { status: relayStatus });
      });
      const transaction = { select() { return { from() { return { where() { return [preference]; } }; } }; },
        async execute() { return { rows: [preference] }; } };
      const queue = {
        fromDrizzle(value) { assert.equal(value, transaction); return db; },
        async armMailWorker(value, settings) {
          assert.equal(value, db); assert.deepEqual(settings, { NODE_ENV: 'development',
            PUBLIC_APP_ORIGIN: environment.PUBLIC_APP_ORIGIN, MAIL_WAKE_RELAY_SECRET: environment.MAIL_WAKE_RELAY_SECRET });
          await wake.requestMailWake(wake.readMailWakeTarget(settings));
          events.push('arm');
        },
        async enqueueSupportNotice(value, notice) { assert.equal(value, db); events.push(notice); },
        async enqueueSupportQueueNotice(value, notice) { assert.equal(value, db); events.push(notice); },
      };
      const schema = { generalSupportNotificationPreference: { locale: 'locale', ticketId: 'ticketId' } };
      const load = specifier => {
        if (specifier === 'server-only') return {};
        if (specifier === 'node:crypto') return { randomUUID };
        if (specifier === 'drizzle-orm') return { eq: (...args) => args, sql: () => 'fixture SQL' };
        if (specifier === './mail-origin') return origin;
        if (specifier === '@jambo-finance/mail/queue') return queue;
        if (specifier === '@jambo-finance/mail/config') return config;
        if (specifier === '@jambo-finance/mail/contracts') return { generalSupportQueueAddress: 'support@jambofinance.com' };
        if (specifier === '../../database/general-support-notifications') return schema;
        if (specifier.startsWith('../../database/') || specifier.startsWith('../staff-session/') || specifier === './transactions'
          || specifier === './validation' || specifier === './staff-push-config') return {};
        if (specifier === './notifications') return notifications;
        assert.fail(specifier);
      };
      const notifications = evaluate('server/general-support/notifications', load);
      const staff = evaluate('server/general-support/staff-notices', load);
      const eventId = randomUUID(), ticketId = randomUUID();
      for (const requesterUserId of ['fixture-requester', null]) {
        const requesterGuestId = requesterUserId ? null : randomUUID();
        const ticket = { id: ticketId, status: 'open', assigneeUserId: null, requesterUserId, requesterGuestId,
          requesterEmail: 'fictional-requester@example.invalid' };
        const owner = { transaction, actor: { kind: 'user', userId: 'fixture-staff' }, email: 'fictional-staff@example.invalid' };
        await notifications.enqueueGeneralSupportNotice(owner, { kind: 'staff-reply', eventId, ticket });
        assert.equal(events.shift(), 'arm');
        const customer = events.shift();
        assert.deepEqual(customer.recipient, { userId: requesterUserId, guestId: requesterGuestId });
        assert.equal(customer.eventId, eventId); assert.equal(customer.locale, 'sw');
        // Mailbox alerts stay off without the existing approval setting.
        await staff.enqueueUnassignedRequesterReplyMailboxNotice({ ...owner, ticket }, eventId);
        assert.deepEqual(events, []);
      }
      const enabled = transportFixture('ngrok', { ...environment, GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED: 'true' }, false, []);
      const enabledStaff = enabled.evaluate('server/general-support/staff-notices', load);
      const ticket = { id: ticketId, status: 'open', assigneeUserId: null, requesterEmail: 'fictional-requester@example.invalid' };
      for (const excluded of [{ assigneeUserId: 'fixture-assignee' }, { requesterEmail: 'support@jambofinance.com' }]) {
        await enabledStaff.enqueueUnassignedRequesterReplyMailboxNotice({ transaction, ticket: { ...ticket, ...excluded } }, eventId);
        assert.deepEqual(events, []);
      }
      for (const status of ['open', 'resolved']) {
        await enabledStaff.enqueueUnassignedRequesterReplyMailboxNotice({ transaction, ticket: { ...ticket, status } }, eventId);
        assert.equal(events.shift(), 'arm');
        const notice = events.shift();
        assert.deepEqual(notice, { deliveryId: notice.deliveryId, eventId, ticketId, locale: 'sw', origin: environment.PUBLIC_APP_ORIGIN });
        assert.deepEqual(events, []);
      }
      assert.equal(relayRequests, 4);
      relayStatus = 503;
      await assert.rejects(enabledStaff.enqueueUnassignedRequesterReplyMailboxNotice({ transaction, ticket }, eventId));
      await assert.rejects(notifications.enqueueGeneralSupportNotice({ transaction,
        actor: { kind: 'user', userId: 'fixture-staff' }, email: 'fictional-staff@example.invalid' },
        { kind: 'staff-reply', eventId, ticket: { ...ticket, requesterUserId: 'fixture-client', requesterGuestId: null } }));
      assert.equal(relayRequests, 6);
      assert.deepEqual(events, [], 'Neither notice enqueues after a refused relay request.');
    });

    test('new requester and guest reply events select exactly one opposite-side notice; exact retries do not enqueue', async () => {
      const { evaluate } = transportFixture('local', {}, false, []);
      const eventId = randomUUID(), ticketId = randomUUID(), messageId = randomUUID(), requestId = randomUUID();
      const at = '2030-01-01T00:00:00Z', calls = [];
      const event = { id: eventId, ticketId, revision: 2, previousRevision: 1, action: 'message.created', messageId, createdAt: new Date(at) };
      const sql = () => 'fixture atomic write';
      const table = { id: 'id', ticketId: 'ticketId', actorUserId: 'actorUserId', actorGuestId: 'actorGuestId', requestId: 'requestId' };
      const d = {
        'server-only': {}, 'drizzle-orm': { and: (...args) => args, eq: (...args) => args, sql }, 'drizzle-orm/pg-core': {},
        '../../database/authentication': { user: table }, '../../database/general-support-claims': {},
        '../../database/staff-workspace': {}, '../../database/general-support': { generalSupportEvent: table, generalSupportMessage: table, generalSupportTicket: table },
        './contracts': {}, './capabilities': {}, './notifications': {}, './transactions': {}, './validation': { changed() { throw new Error('changed'); } },
        './staff-notices': {
          async recordAssignedRequesterReply(context, id) { calls.push(['assigned', context.ticket.id, id]); },
          async enqueueUnassignedRequesterReplyMailboxNotice(context, id) { calls.push(['unassigned', context.ticket.id, id]); },
        },
      };
      for (const authorRole of ['requester', 'guest', 'admin']) {
        const actor = authorRole === 'guest' ? { kind: 'guest', guestId: randomUUID(), proofId: randomUUID() }
          : { kind: 'user', userId: 'fixture-author', sessionId: 'fixture-session' };
        for (const assigneeUserId of [null, 'fixture-staff']) {
          let saved = false, writes = 0;
          const message = { id: messageId, messageNumber: 2n, body: 'Fictional private body', authorRole,
            authorUserId: actor.userId ?? null, createdAt: new Date(at) };
          const transaction = {
            select() { return { from(relation) { return { where() {
              return !saved ? [] : relation === table && writes === 1 ? [event] : [message];
            } }; } }; },
            async execute() { writes++; saved = true;
              return { rows: [{ event_id: eventId, message_id: messageId, event_at: at, message_at: at,
                updated_at: at, revision: 2, message_number: '2' }] }; },
          };
          // Event and message use distinct mocked tables for exact replay.
          d['../../database/general-support'].generalSupportMessage = { ...table };
          const { appendReply: append } = evaluate('server/general-support/tickets', specifier => {
            assert.ok(Object.hasOwn(d, specifier), specifier); return d[specifier];
          });
          const ticket = { id: ticketId, revision: 1, lastMessageNumber: 1n, assigneeUserId };
          const context = { actor, transaction, ticket, requesterName: 'Fictional person', async assertAccess() {} };
          const notify = authorRole === 'admin' ? async (_, value) => calls.push(['staff', value.ticket.id, value.eventId]) : undefined;
          const expected = authorRole === 'admin' ? 'staff' : assigneeUserId ? 'assigned' : 'unassigned';
          await append(context, message.body, requestId, authorRole, notify);
          assert.deepEqual(calls.splice(0), [[expected, ticketId, eventId]]);
          await append(context, message.body, requestId, authorRole, notify);
          assert.deepEqual(calls, []); assert.equal(writes, 1);
        }
      }
    });

    test('receipt, resolution and guest-recipient notices cannot use the self-reply exemption', async () => {
      for (const value of [
        { kind: 'received', actor: { kind: 'user', userId: 'fictional-requester' }, requesterUserId: 'fictional-requester' },
        { kind: 'resolved', actor: { kind: 'user', userId: 'fictional-requester' }, requesterUserId: 'fictional-requester' },
        { kind: 'staff-reply', actor: { kind: 'guest', guestId: 'fictional-guest' }, requesterUserId: null },
      ]) {
        const f = fixture(undefined);
        await assert.rejects(f.notify(f.context(value.actor), { kind: value.kind, eventId: randomUUID(),
          ticket: { requesterUserId: value.requesterUserId, requesterGuestId: 'fictional-guest' } }), error => error === f.state.error);
        assert.equal(f.state.originReads, 1); assert.equal(f.state.databaseTouches, 0); assert.equal(f.state.queueTouches, 0);
      }
    });
  });

  function requestHandler(entries, profile, { pathname, operation, headers: defaults }) {
    return async (options = {}) => {
      const method = options.method ?? 'POST', spec = profiles[profile];
      const headers = new Headers({ host: new URL(spec.origin).host, origin: spec.origin, 'sec-fetch-site': 'same-origin',
        'content-type': 'application/json', ...defaults, ...spec.forwarding, ...options.headers });
      for (const key of options.omit ?? []) headers.delete(key);
      const body = ['GET', 'HEAD'].includes(method) ? undefined : options.body ?? JSON.stringify({ operation, input: {} });
      const request = new Request(`${options.transport ?? spec.transport}${options.path ?? pathname}`, {
        method, headers, body, signal: options.signal, ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
      });
      return entries[method](request);
    };
  }

  describe('Signed-in support HTTP', () => {
    // Actual route entries, configured transport, HTTP handler and streamed body
    // reader execute. Recording domain services replace native Auth/database work;
    // their real transactions are exercised separately in the disposable suite.
    function fixture(profile = 'local', { environment = {}, service, privateImportError, immediateDeadline = false } = {}) {
      const { config, evaluate } = transportFixture(profile, environment, immediateDeadline,
        ['AWS_SECRET_ACCESS_KEY']);
      const state = { privateImports: 0, calls: [], canceled: 0 };
      const methods = ['createTicket', 'listOwnTickets', 'listStaffTickets', 'readTicket', 'readStaffTicket', 'replyAsRequester',
        'replyAsStaff', 'listStaffNotices', 'listTicketClaims', 'requestClaim', 'claimForSelf', 'decideClaim', 'assignTicket', 'resolveTicket', 'reopenTicket', 'listAssignableStaff', 'listAccess', 'setAccess'];
      const services = Object.fromEntries(methods.map(method => [method, async (headers, input) => {
        state.calls.push({ method, input, cookie: headers.get('cookie') });
        return service ? service(method, input) : { viewerUserId: 'native-viewer', viewerSessionId: 'native-session', method };
      }]));
      const http = evaluate('server/general-support/http-handler', specifier => {
        if (specifier === 'server-only') return {};
        if (specifier === 'better-auth/api') return { isAPIError };
        if (specifier === '../tax-filing-cases/request') return evaluate('server/tax-filing-cases/request', requestDependency => {
          assert.equal(requestDependency, 'server-only'); return {};
        });
        if (specifier === './tickets') return { createGeneralSupportServices: () => services };
        assert.fail(`Unexpected HTTP dependency ${specifier}`);
      });
      const route = evaluate('server/general-support/route-handler', specifier => {
        if (specifier === 'server-only') return {};
        if (specifier === '@/configuration/authentication-access') return config;
        if (specifier === './http-handler') {
          state.privateImports++;
          if (privateImportError) throw new Error('PRIVATE_CONFIGURATION_MUST_NOT_ESCAPE');
          return http;
        }
        assert.fail(`Unexpected route dependency ${specifier}`);
      });
      const entries = evaluate('app/api/general-support/route', specifier => {
        assert.equal(specifier, '@/server/general-support/route-handler'); return route;
      });
      const handle = requestHandler(entries, profile, { pathname: '/api/general-support', operation: 'listOwn',
        headers: { cookie: 'synthetic-native-cookie=opaque' } });
      return { state, http, handle };
    }

    test('desktop settings enforce the exact origin, authorized native sign-in and browser endpoint shape', async () => {
      const profile = 'deployed';
      const { config, evaluate } = transportFixture(profile, {}, false, ['STAFF_WEB_PUSH_PRIVATE_KEY']);
      const mailConfig = evaluate('mail/config', specifier => assert.fail(specifier));
      const pushConfig = evaluate('server/general-support/staff-push-config', specifier => {
        assert.equal(specifier, '@jambo-finance/mail/config'); return mailConfig;
      });
      const topicContract = evaluate('lib/general-support-topics', specifier => assert.fail(`Unexpected topic dependency ${specifier}`));
      const validation = evaluate('server/general-support/validation', specifier => {
        if (specifier === '../../lib/general-support-topics') return topicContract;
        for (const locale of ['en', 'sw']) {
          if (specifier === `../../../message-catalogs/general-support/guest/${locale}.json`) return { default: topicWords[locale] };
        }
        assert.equal(specifier, 'better-auth/api'); return { APIError, isAPIError };
      });
      let entered = 0;
      const actor = { userId: 'staff-test', sessionId: 'native-session' };
      const handler = evaluate('server/general-support/staff-push-handler', specifier => {
        const dependencies = {
          'server-only': {}, 'drizzle-orm': {}, 'better-auth/api': { APIError, isAPIError }, '@jambo-finance/mail/config': mailConfig,
          '@jambo-finance/mail/queue': {}, '../../database/staff-push-subscriptions': {}, './staff-push-config': pushConfig,
          './validation': validation, './transactions': {
            async withAccount(_headers, { mode, expectedViewerUserId }, work) {
              entered++;
              assert.equal(mode, 'staff');
              if (expectedViewerUserId !== actor.userId) validation.accessDenied();
              return { ...await work({ actor }), viewerUserId: actor.userId, viewerSessionId: actor.sessionId };
            },
            requireStaff: () => ({ membershipRevision: 1 }),
          },
        };
        assert.ok(Object.hasOwn(dependencies, specifier)); return dependencies[specifier];
      });
      const route = evaluate('app/api/staff-workspace/desktop-notifications/route', specifier => {
        if (specifier === '@/configuration/authentication-access') return config;
        assert.equal(specifier, '@/server/general-support/staff-push-handler'); return handler;
      });
      const handle = requestHandler(route, profile, { pathname: '/api/staff-workspace/desktop-notifications' });
      const input = { expectedViewerUserId: actor.userId, expectedViewerSessionId: actor.sessionId };
      const body = (fields = {}, operation = 'status') => JSON.stringify({ operation, input: { ...input, ...fields } });
      assert.equal((await handle({ body: body(), headers: { origin: 'https://unrelated.example.invalid' } })).status, 404);
      assert.equal((await handle({ body: body({ endpoint: 'https://localhost/secret' }) })).status, 400);
      assert.equal((await handle({ body: body({ endpoint: 'https://fcm.googleapis.com@unrelated.example.invalid/fcm/send/fake' }) })).status, 400);
      assert.equal(entered, 0);
      assert.equal((await handle({ body: body({ expectedViewerSessionId: 'old-session' }) })).status, 403);
      assert.equal((await handle({ body: body({ expectedViewerUserId: 'other-staff' }) })).status, 403);
      const response = await handle({ body: body() });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(await response.json(), { data: { enabled: false, publicKey: null,
        viewerUserId: actor.userId, viewerSessionId: actor.sessionId } });
    });

    test('real route canonicalizes local/ngrok/deployed transport and preserves the request cookie', async () => {
      for (const profile of Object.keys(profiles)) {
        const input = { subject: 'é' };
        const bytes = new TextEncoder().encode(JSON.stringify({ operation: 'listOwn', input }));
        const boundary = bytes.indexOf(0xc3) + 1;
        const body = new ReadableStream({ start(controller) {
          controller.enqueue(bytes.subarray(0, boundary));
          controller.enqueue(bytes.subarray(boundary));
          controller.close();
        } });
        const value = fixture(profile), response = await value.handle({ body });
        assert.equal(response.status, 200, profile); assert.equal(value.state.privateImports, 1);
        assert.equal(value.state.calls[0].cookie, 'synthetic-native-cookie=opaque');
        assert.deepEqual(value.state.calls[0].input, input);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
        assert.equal((await response.json()).data.viewerUserId, 'native-viewer');
      }
    });

    test('unselected methods/paths, invalid configuration and cross-site transport close before private service import', async () => {
      for (const profile of Object.keys(profiles)) {
        for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']) {
          const value = fixture(profile); assert.equal((await value.handle({ method })).status, 404); assert.equal(value.state.privateImports, 0);
        }
        for (const options of [{ path: '/api/general-support/extra' }, { path: '/api/general-support?private=yes' },
          { path: '/api/general-support#fragment' }, { headers: { origin: 'https://foreign.invalid' } },
          { headers: { 'sec-fetch-site': 'cross-site' } }, { headers: { host: 'foreign.invalid' } }, { omit: ['origin'] }]) {
          const value = fixture(profile); assert.equal((await value.handle(options)).status, 404); assert.equal(value.state.privateImports, 0);
        }
        const unavailable = fixture(profile, { environment: { BETTER_AUTH_URL: undefined } });
        assert.equal((await unavailable.handle()).status, 404); assert.equal(unavailable.state.privateImports, 0);
      }
      const value = fixture('deployed', { privateImportError: true }), response = await value.handle();
      assert.equal(response.status, 503); assert.ok(!(await response.text()).includes('PRIVATE_CONFIGURATION'));
    });

    test('every public operation delegates only its selected input and requires viewer-bound service output', async () => {
      const reference = fixture();
      for (const [operation, method] of Object.entries(reference.http.generalSupportOperations)) {
        const input = { synthetic: operation }, value = fixture();
        const response = await value.handle({ body: JSON.stringify({ operation, input }) });
        assert.equal(response.status, 200); assert.deepEqual(value.state.calls.map(call => [call.method, call.input]), [[method, input]]);
        const data = (await response.json()).data;
        assert.equal(data.viewerUserId, 'native-viewer'); assert.equal(data.viewerSessionId, 'native-session');
        for (const unbound of [{}, { viewerUserId: 'native-viewer' }, { viewerSessionId: 'native-session' },
          { viewerUserId: '', viewerSessionId: 'native-session' }]) {
          const closed = fixture('local', { service: () => unbound });
          assert.equal((await closed.handle({ body: JSON.stringify({ operation, input: {} }) })).status, 503);
        }
      }
    });

    test('guest operations, forged envelopes, malformed JSON/UTF8 and excessive streamed bodies do not dispatch', async () => {
      for (const payload of [null, [], {}, { operation: 'createGuest', input: {} }, { operation: '__proto__', input: {} },
        { operation: 'listOwn', input: [] }, { operation: 'listOwn', input: {}, actorUserId: 'forged' }]) {
        const value = fixture(); assert.equal((await value.handle({ body: JSON.stringify(payload) })).status, 400); assert.equal(value.state.calls.length, 0);
      }
      for (const body of ['{invalid', new Uint8Array([0xc3, 0x28]), 'x'.repeat(204801)]) {
        const value = fixture(); assert.equal((await value.handle({ body })).status, 400); assert.equal(value.state.calls.length, 0);
      }
      for (const [headers, status] of [[{ 'content-length': '204801' }, 413], [{ 'content-length': 'bad' }, 413],
        [{ 'content-type': 'text/plain' }, 415], [{ 'content-encoding': 'gzip' }, 415]]) {
        const value = fixture(); assert.equal((await value.handle({ headers })).status, status); assert.equal(value.state.calls.length, 0);
      }
    });

    test('stalled bodies use the actual five-second policy and cancel without domain work', async () => {
      const value = fixture('local', { immediateDeadline: true });
      const stream = new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('{"operation":"listOwn","input":{}}'));
      }, cancel() { value.state.canceled++; } });
      assert.equal((await value.handle({ body: stream })).status, 400);
      assert.equal(value.state.calls.length, 0); assert.ok(value.state.canceled > 0);
    });

    test('canceled requests never dispatch and service failures expose safe codes only', async () => {
      const abort = new AbortController(); abort.abort();
      const canceled = fixture(); assert.equal((await canceled.handle({ signal: abort.signal })).status, 400);
      assert.equal(canceled.state.calls.length, 0);
      for (const [error, status, code] of [[new APIError('FORBIDDEN', { code: 'GENERAL_SUPPORT_ACCESS_DENIED', message: 'SECRET_SQL_TEXT' }), 403, 'GENERAL_SUPPORT_ACCESS_DENIED'],
        [new APIError('CONFLICT', { code: 'REQUEST_KEY_REUSED' }), 409, 'REQUEST_KEY_REUSED'],
        [new Error('SECRET_SQL_TEXT'), 503, 'GENERAL_SUPPORT_UNAVAILABLE']]) {
        const value = fixture('local', { service: () => { throw error; } });
        const response = await value.handle(); assert.equal(response.status, status);
        assert.deepEqual(await response.json(), { code });
      }
      const value = fixture();
      for (const origin of ['https://foreign.invalid/path', 'http://localhost:3000/', 'file:///private']) {
        assert.throws(() => value.http.createGeneralSupportRequestHandler({ origin }));
      }
    });
  });

  describe('Guest support HTTP', () => {
    const operations = ['challenge', 'verify', 'status', 'create', 'read', 'reply', 'reopen', 'close'];
    const required = () => ({ scope: 'general-support-guest', state: 'required', serverNow: '2026-11-09T12:00:00.000Z',
      binding: null, challenge: null, ticketCreated: false });

    // Actual configured transport, public route entry and streamed HTTP handler run.
    // Only the guest service factory is replaced: this pure test never starts a DB,
    // reads private configuration or invokes Auth/mail/provider work.
    function fixture(profile = 'local', { environment = {}, service, privateImportError, immediateDeadline = false } = {}) {
      const { config, evaluate } = transportFixture(profile, environment, immediateDeadline,
        ['GENERAL_SUPPORT_PROOF_KEY', 'MAIL_DELIVERY_KEY']);
      const state = { privateImports: 0, runtimeImports: 0, calls: [], canceled: 0 };
      const services = Object.fromEntries(operations.map(operation => [operation, async (headers, input, context) => {
        state.calls.push({ operation, input, context, cookie: headers.get('cookie'), locale: headers.get('x-jambo-finance-locale') });
        return service ? service(operation, input) : { data: required(), cookie: 'synthetic-guest-cookie=opaque; HttpOnly; Path=/' };
      }]));
      const http = evaluate('server/general-support/guest-handler', specifier => {
        if (specifier === 'server-only') return {};
        if (specifier === 'node:net') return { isIP };
        if (specifier === 'better-auth/api') return { isAPIError };
        assert.fail(`Unexpected guest HTTP dependency ${specifier}`);
      });
      const route = evaluate('server/general-support/guest-route-handler', specifier => {
        if (specifier === 'server-only') return {};
        if (specifier === '@/configuration/authentication-access') return config;
        if (specifier === './guest-handler') { state.privateImports++; return http; }
        if (specifier === './guest-runtime') {
          state.runtimeImports++;
          if (privateImportError) throw new Error('PRIVATE_CONFIGURATION_MUST_NOT_ESCAPE');
          return { createGuestRuntime: async () => services };
        }
        assert.fail(`Unexpected guest route dependency ${specifier}`);
      });
      const entries = evaluate('app/api/general-support/guest/route', specifier => {
        assert.equal(specifier, '@/server/general-support/guest-route-handler'); return route;
      });
      const handle = requestHandler(entries, profile, { pathname: '/api/general-support/guest', operation: 'status',
        headers: { cookie: 'synthetic-guest-cookie=opaque; better-auth.session_token=ignored', 'x-jambo-finance-locale': 'sw' } });
      return { state, http, handle };
    }

    test('guest route uses canonical local/ngrok/deployed transport and keeps the cookie out of JSON', async () => {
      for (const profile of Object.keys(profiles)) {
        const value = fixture(profile), response = await value.handle();
        assert.equal(response.status, 200, profile); assert.equal(value.state.privateImports, 1); assert.equal(value.state.runtimeImports, 1);
        assert.equal(value.state.calls[0].context.origin, profiles[profile].origin);
        assert.equal(value.state.calls[0].context.clientAddress, profile === 'local' ? 'loopback' : profiles[profile].forwarding['x-forwarded-for']);
        assert.equal(value.state.calls[0].locale, 'sw');
        assert.equal(value.state.calls[0].cookie, 'synthetic-guest-cookie=opaque; better-auth.session_token=ignored');
        assert.equal(response.headers.get('set-cookie'), 'synthetic-guest-cookie=opaque; HttpOnly; Path=/');
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
        assert.deepEqual(await response.json(), { data: required() });
      }
    });

    test('guest private runtime stays unloaded for unsupported methods/routes/configuration and foreign transport', async () => {
      for (const profile of Object.keys(profiles)) {
        for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']) {
          const value = fixture(profile); assert.equal((await value.handle({ method })).status, 404); assert.equal(value.state.runtimeImports, 0);
        }
        for (const options of [{ path: '/api/general-support/guest/extra' }, { path: '/api/general-support/guest?code=000000' },
          { path: '/api/general-support/guest#fragment' }, { headers: { origin: 'https://foreign.invalid' } },
          { headers: { 'sec-fetch-site': 'cross-site' } }, { headers: { host: 'foreign.invalid' } }, { omit: ['origin'] }]) {
          const value = fixture(profile); assert.equal((await value.handle(options)).status, 404); assert.equal(value.state.runtimeImports, 0);
        }
        const value = fixture(profile, { environment: { BETTER_AUTH_URL: undefined } });
        assert.equal((await value.handle()).status, 404); assert.equal(value.state.privateImports, 0); assert.equal(value.state.runtimeImports, 0);
      }
      const unavailable = fixture('deployed', { privateImportError: true }), response = await unavailable.handle();
      assert.equal(response.status, 503); assert.deepEqual(await response.json(), { code: 'GENERAL_GUEST_UNAVAILABLE' });
    });

    test('all eight guest operations retain exact input and never dispatch an account or recovery operation', async () => {
      for (const operation of operations) {
        const value = fixture(), input = { synthetic: operation }, response = await value.handle({ body: JSON.stringify({ operation, input }) });
        assert.equal(response.status, 200); assert.deepEqual(value.state.calls.map(call => [call.operation, call.input]), [[operation, input]]);
        for (const data of [undefined, {}, { scope: 'account', viewerUserId: 'forged' }]) {
          const invalid = fixture('local', { service: () => ({ data }) });
          assert.equal((await invalid.handle({ body: JSON.stringify({ operation, input: {} }) })).status, 503);
        }
      }
      for (const operation of ['sign-in', 'sign-up', 'recover', 'reset-password', 'listOwn', 'listStaff', '__proto__']) {
        const value = fixture(); assert.equal((await value.handle({ body: JSON.stringify({ operation, input: {} }) })).status, 400);
        assert.equal(value.state.calls.length, 0);
      }
    });

    test('an opted-in guest status keeps its explicit ticket and the private transport', async () => {
      const ticketId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const input = { ticketId, includeThread: true };
      const value = fixture('deployed', { service(operation, received) {
        assert.equal(operation, 'status'); assert.deepEqual(received, input);
        return { data: required() };
      } });
      const response = await value.handle({ body: JSON.stringify({ operation: 'status', input }) });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('set-cookie'), null);
      assert.deepEqual(await response.json(), { data: required() });
      assert.deepEqual(value.state.calls.map(call => call.operation), ['status']);
    });

    test('guest malformed envelopes, UTF8, oversized bodies and unsupported representations never reach proof services', async () => {
      for (const payload of [null, [], {}, { operation: 'status', input: [] }, { operation: 'status', input: {}, nativeUserId: 'forged' }]) {
        const value = fixture(); assert.equal((await value.handle({ body: JSON.stringify(payload) })).status, 400); assert.equal(value.state.calls.length, 0);
      }
      for (const body of ['{invalid', new Uint8Array([0xc3, 0x28]), 'x'.repeat(204801)]) {
        const value = fixture(); assert.equal((await value.handle({ body })).status, 400); assert.equal(value.state.calls.length, 0);
      }
      for (const [headers, status] of [[{ 'content-length': '204801' }, 413], [{ 'content-length': 'bad' }, 413],
        [{ 'content-type': 'text/plain' }, 415], [{ 'content-encoding': 'gzip' }, 415]]) {
        const value = fixture(); assert.equal((await value.handle({ headers })).status, status); assert.equal(value.state.calls.length, 0);
      }
      for (const address of ['', '203.0.113.1, 203.0.113.2', '2001:db8::1%eth0', 'not-an-ip']) {
        const value = fixture('deployed'); assert.notEqual((await value.handle({ headers: { 'x-forwarded-for': address } })).status, 200);
        assert.equal(value.state.calls.length, 0);
      }
    });

    test('guest streamed deadline and request cancellation prevent private service dispatch', async () => {
      const value = fixture('local', { immediateDeadline: true }), stream = new ReadableStream({ cancel() { value.state.canceled++; } });
      assert.equal((await value.handle({ body: stream })).status, 400); assert.equal(value.state.calls.length, 0); assert.ok(value.state.canceled > 0);
      const abort = new AbortController(); abort.abort();
      const canceled = fixture(); assert.equal((await canceled.handle({ signal: abort.signal })).status, 400); assert.equal(canceled.state.calls.length, 0);
    });

    test('guest safe failures preserve current cookie on context rejection and bound rate-limit recovery', async () => {
      for (const [error, status, code] of [[new APIError('FORBIDDEN', { code: 'GENERAL_GUEST_ACCESS_REQUIRED', message: 'SECRET_SQL_TEXT' }), 403, 'GENERAL_GUEST_ACCESS_REQUIRED'],
        [new APIError('CONFLICT', { code: 'GENERAL_GUEST_CONTEXT_CHANGED' }), 409, 'GENERAL_GUEST_CONTEXT_CHANGED'],
        [new APIError('TOO_MANY_REQUESTS', { code: 'GENERAL_GUEST_RATE_LIMITED' }), 429, 'GENERAL_GUEST_RATE_LIMITED'],
        [new APIError('FORBIDDEN', { code: 'NATIVE_ACCOUNT_ERROR' }), 403, 'GENERAL_GUEST_UNAVAILABLE'],
        [new Error('SECRET_SQL_TEXT'), 503, 'GENERAL_GUEST_UNAVAILABLE']]) {
        const value = fixture('local', { service: () => { throw error; } }), response = await value.handle();
        assert.equal(response.status, status); assert.deepEqual(await response.json(), { code });
        assert.equal(response.headers.get('set-cookie'), null); assert.equal(response.headers.get('retry-after'), status === 429 ? '60' : null);
      }
      const value = fixture();
      for (const origin of ['https://foreign.invalid/path', 'http://localhost:3000/', 'file:///private']) {
        assert.throws(() => value.http.createGuestRequestHandler({ origin, services: {} }));
      }
    });
  });

  describe('Guest proof', () => {
    const loaded = { exports: {} };
    new Function('module', 'exports', 'require', source.get('server/general-support/guest-proof'))(loaded, loaded.exports, specifier => {
      if (specifier === 'server-only') return {};
      if (specifier === '../../database/general-support-access') return {};
      if (specifier === '../../database/general-support') return {};
      if (['node:crypto', 'better-auth/api', 'drizzle-orm'].includes(specifier)) return requireApp(specifier);
      assert.fail(`Unexpected ticket proof dependency ${specifier}`);
    });
    const proof = loaded.exports, key = 'synthetic-general-support-proof-key-32-characters';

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
  });

  describe('Mail worker control', () => {
    const profile = profiles.deployed;
    const secret = Buffer.alloc(32, 51).toString('base64');
    const socketPath = '/private/fixture/worker.sock';

    function relayFixture({ armError = false } = {}) {
      const environment = { PUBLIC_APP_ORIGIN: profile.origin, MAIL_WAKE_RELAY_SECRET: secret, MAIL_WAKE_SOCKET_PATH: socketPath };
      const { evaluate, config } = transportFixture('deployed', environment, false, ['MAIL_DELIVERY_KEY', 'AWS_SECRET_ACCESS_KEY']);
      const mailConfig = evaluate('mail/config', specifier => assert.fail(`Unexpected mail configuration dependency ${specifier}`));
      let signed;
      const calls = [];
      const mail = evaluate('mail/wake', specifier => {
        if (specifier === './config.js') return mailConfig;
        if (specifier === 'node:net') return { createConnection() { assert.fail('The HTTP fixture must not dial a socket'); } };
        if (specifier === 'node:crypto' || specifier === 'node:path') return requireApp(specifier);
        assert.fail(`Unexpected mail wake dependency ${specifier}`);
      }, async (url, init) => {
        assert.equal(url.href, `${profile.origin}${mail.mailWakePath}`);
        assert.equal(init.method, 'POST');
        signed = init.headers;
        return new Response(null, { status: 204 });
      });
      const relay = evaluate('server/mail-worker/wake-relay', specifier => {
        if (specifier === 'server-only') return {};
        if (specifier === '@/configuration/authentication-access') return config;
        if (specifier === '@jambo-finance/mail/wake') return {
          ...mail,
          async sendMailWorkerArm(target) {
            calls.push(target);
            if (armError) throw new Error('PRIVATE_SOCKET_ERROR');
          },
        };
        assert.fail(`Unexpected wake relay dependency ${specifier}`);
      });
      const entries = evaluate('app/api/mail-worker/wake/route', specifier => {
        assert.equal(specifier, '@/server/mail-worker/wake-relay');
        return relay;
      });
      return {
        calls,
        async sign() {
          await mail.requestMailWake({ origin: profile.origin, secret });
          return signed;
        },
        handle(signature, { method = 'POST', route = mail.mailWakePath, body, headers = {} } = {}) {
          return entries[method](new Request(`${profile.transport}${route}`, {
            method, body, headers: { host: new URL(profile.origin).host, ...profile.forwarding, ...signature, ...headers },
          }));
        },
      };
    }

    test('the deployed proxy route accepts one signed empty arm and rejects a replay', async () => {
      const value = relayFixture(), signed = await value.sign();
      const response = await value.handle(signed, { body: '' });
      assert.equal(response.status, 204);
      assert.equal(await response.text(), '');
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal((await value.handle(signed)).status, 404);
      assert.deepEqual(value.calls, [socketPath]);
    });

    test('invalid relay requests never arm the worker and a valid socket failure has a fixed response', async () => {
      const value = relayFixture(), signed = await value.sign();
      const rejected = [
        {},
        { ...signed, 'x-mail-wake-signature': '0'.repeat(64) },
        { ...signed, 'x-mail-wake-time': '1000000000000' },
      ];
      for (const signature of rejected) assert.equal((await value.handle(signature)).status, 404);
      for (const options of [
        { body: '{}' }, { method: 'GET' }, { method: 'OPTIONS' }, { route: '/api/mail-worker/wake?other=1' },
        { headers: { origin: 'https://foreign.invalid' } }, { headers: { 'sec-fetch-site': 'cross-site' } },
      ]) assert.equal((await value.handle(signed, options)).status, 404);
      assert.deepEqual(value.calls, []);

      const unavailable = relayFixture({ armError: true });
      const response = await unavailable.handle(await unavailable.sign());
      assert.equal(response.status, 503);
      assert.equal(await response.text(), '');
      assert.deepEqual(unavailable.calls, [socketPath]);
    });

    function adminFixture({ userId, role = 'admin', revokeOnRead = false }) {
      const { evaluate } = transportFixture('deployed', { MAIL_WAKE_SOCKET_PATH: socketPath }, false, ['MAIL_DELIVERY_KEY']);
      const user = { id: Symbol() }, workspaceMembership = { userId: Symbol() };
      const membership = { role, state: 'active' }, reads = [];
      const transaction = {
        async execute() {},
        select() {
          return { from: table => ({ where: () => ({ async for(mode) {
            assert.equal(mode, 'share');
            return table === workspaceMembership ? [membership] : [];
          } }) }) };
        },
      };
      const access = evaluate('server/staff-workspace/access', specifier => {
        switch (specifier) {
          case 'server-only': return {};
          case 'better-auth/api': return { APIError, isAPIError };
          case 'drizzle-orm': return { eq() {}, sql() {} };
          case '../../database/authentication': return { user };
          case '../../database/audit-events': return {};
          case '../../database/staff-workspace': return { workspaceMembership };
          case '../../database/general-support':
          case '../../database/session-references':
          case '../../database/tax-filing-cases':
          case '../tax-filing-cases/case-lists':
          case '../tax-filing-cases/document-model':
          case '../../database/staff-access':
          case '../staff-session/policy-selection':
          case '../general-support/capabilities': return {};
          case '../authentication/current-session': return {
            async resolveCurrentSession(headers) {
              assert.equal(headers.get('cookie'), `synthetic=${userId}`);
              return { userId };
            },
          };
          case '../authentication/session-access': return {
            async recheckSessionAccess(db, binding) {
              assert.equal(db, transaction); assert.equal(binding.userId, userId);
              return { policy: role };
            },
          };
          case '../staff-session/founder-evidence': return { async hasRetainedFounderEvidence() { return role === 'admin'; } };
          case '../database': return { getDatabase: () => ({ transaction: work => work(transaction) }) };
          case './validation': return { fail(code, status = 'FORBIDDEN') { throw new APIError(status, { code }); } };
          default: assert.fail(`Unexpected Workspace dependency ${specifier}`);
        }
      });
      const snapshot = { phase: 'idle', concurrency: 2, sendStartsPerSecond: 1,
        observedAt: null, queuedCount: null, oldestQueuedAt: null, nextDueAt: null, lastOutcome: null };
      const status = evaluate('server/mail-worker/admin-status', specifier => {
        if (specifier === 'server-only') return {};
        if (specifier === '../staff-workspace/access') return access;
        if (specifier === '@jambo-finance/mail/wake') return {
          async readMailWorkerSnapshot(target) {
            reads.push(target);
            if (revokeOnRead) membership.state = 'revoked';
            return snapshot;
          },
        };
        assert.fail(`Unexpected Admin status dependency ${specifier}`);
      });
      return { snapshot, reads, read: () => status.readAdminMailWorkerStatus(new Headers({ cookie: `synthetic=${userId}` })) };
    }

    test('both current Admins may read, while ordinary Staff or a revocation during the read cannot receive the snapshot', async () => {
      for (const userId of ['first-admin', 'second-admin']) {
        const value = adminFixture({ userId });
        assert.deepEqual(await value.read(), value.snapshot);
        assert.deepEqual(value.reads, [socketPath]);
      }
      const staff = adminFixture({ userId: 'ordinary-staff', role: 'staff' });
      await assert.rejects(staff.read, error => error.body.code === 'WORKSPACE_ADMIN_REQUIRED');
      assert.deepEqual(staff.reads, []);

      const revoked = adminFixture({ userId: 'revoked-admin', revokeOnRead: true });
      await assert.rejects(revoked.read, error => error.body.code === 'WORKSPACE_REQUIRED');
      assert.deepEqual(revoked.reads, [socketPath]);
    });
  });
}

async function runSupportDatabaseChecks() {
  test('Self-service authenticator recovery', { timeout: 180000 }, async t => {
    await (await import('../database/general-support-fixture.mjs')).exerciseSelfServiceRecovery(t);
  });
  const { buildGeneralSupportMailGrantStatements } = await import('../../scripts/general-support-mail-permissions.mjs');
  const { buildGeneralSupportGrantStatements, generalSupportRuntimeTables } = await import('../../scripts/general-support-permissions.mjs');
  const { buildNeonRuntimeGrantStatements } = await import('../../scripts/neon-runtime-profile.mjs');
  const { createFixture } = await import('../database/fixture.mjs');
  const { createGeneralSupportFixture } = await import('../database/general-support-fixture.mjs');
  const { createGeneralSupportRuntime } = await import('../database/general-support-runtime.mjs');

  async function applyStaffNoticeScopeCandidate(owner) {
    const draft = await readFile(new URL('../../migrations/drafts/staff-notice-delivery.sql', import.meta.url), 'utf8');
    const statements = draft.split('--> statement-breakpoint')
      .map(statement => statement.replace(/^\s*--[^\n]*$/gm, ''))
      .filter(statement => /^\s*ALTER TABLE public\.staff_notice_delivery\b/.test(statement));
    assert.equal(statements.length, 2, 'Rehearse only the reviewed additive notice scope after registered 0017');
    for (const statement of statements) await owner.query(statement);
  }

  describe('Signed-in service', () => {
    const require = createRequire(new URL('../../package.json', import.meta.url));
    const { Pool } = require('pg');
    const { APIError } = require('better-auth/api');
    const { sql } = require('drizzle-orm');
    const { Headers, Request, AbortController } = globalThis;
    const role = 'fixture_general_support_runtime';

    test('general tickets use current native sessions and independent scoped access', { timeout: 180000 }, async t => {
      const fixture = await createGeneralSupportFixture(), owner = fixture.pool;
      let pool, runtime;
      t.after(async () => {
        runtime?.close();
        try { if (pool) await pool.end(); }
        finally { await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); }
      });
      t.diagnostic(`Owned Unix-socket fixture ${fixture.directory}; no app target, environment files or mail`);
      await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
      await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
      for (const statement of buildNeonRuntimeGrantStatements(role, { staffWorkspace: true })) await owner.query(statement);
      await owner.query(`GRANT SELECT ON public.staff_workspace_membership TO ${role}`);
      for (const statement of buildGeneralSupportGrantStatements(role)) await owner.query(statement);
      await owner.query(`CREATE TABLE fixture_guest_proof(id uuid PRIMARY KEY,ticket_id uuid NOT NULL,
    guest_id uuid NOT NULL,email text NOT NULL,live boolean NOT NULL DEFAULT true,
    expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '1 hour')`);
      await owner.query(`GRANT SELECT,UPDATE(live) ON fixture_guest_proof TO ${role}`);
      pool = new Pool({ ...owner.options, user: role, max: 4, application_name: 'general_support_fixture' });
      runtime = await createGeneralSupportRuntime(pool, { fixtureOwnerPool: owner });
      const rawServices = runtime.createGeneralSupportServices();
      const identities = new WeakMap(), staffKinds = new WeakMap();
      // Existing scenario commands derive their viewer/version inputs from their
      // synthetic actors. Dedicated raw-service cases below exercise missing/forged
      // browser bindings; this helper supplies no production identity authority.
      const commands = source => new Proxy(source, { get(target, key) {
        const method = target[key];
        if (typeof method !== 'function') return method;
        return (headers, input) => {
          const writes = ['createTicket', 'replyAsRequester', 'replyAsStaff', 'requestClaim', 'claimForSelf', 'decideClaim', 'assignTicket', 'resolveTicket', 'reopenTicket', 'setAccess'];
          const staffWrites = ['replyAsStaff', 'requestClaim', 'claimForSelf', 'decideClaim', 'assignTicket', 'resolveTicket', 'setAccess'];
          return method(headers, { ...(writes.includes(key) ? { expectedViewerUserId: identities.get(headers) } : {}),
            ...(staffWrites.includes(key) ? { membershipRevision: 1 } : {}),
            ...(key === 'assignTicket' ? { targetMembershipRevision: 1 } : {}), ...input });
        };
      } });
      const services = commands(rawServices);
      const workspaceServices = runtime.createStaffWorkspaceServices();
      const denyGuest = () => { throw new APIError('FORBIDDEN', { code: 'FIXTURE_GUEST_DENIED' }); };
      const guestProvider = {
        async resolve(headers) {
          const id = headers.get('x-fixture-proof');
          if (!id || !/^[a-f0-9-]{36}$/.test(id)) denyGuest();
          const row = (await pool.query('SELECT id,ticket_id,guest_id FROM fixture_guest_proof WHERE id=$1', [id])).rows[0];
          if (!row) denyGuest();
          return { ticketId: row.ticket_id, guestId: row.guest_id, proofId: row.id };
        },
        async recheck(transaction, binding) {
          const locked = await transaction.execute(sql`SELECT id FROM fixture_guest_proof
        WHERE id=${binding.proofId} AND ticket_id=${binding.ticketId} AND guest_id=${binding.guestId} FOR SHARE`);
          if (!locked.rows.length) denyGuest();
          // Evaluate time after the lock wait, never in the SELECT taking the lock.
          const current = await transaction.execute(sql`SELECT email FROM fixture_guest_proof
        WHERE id=${binding.proofId} AND ticket_id=${binding.ticketId} AND guest_id=${binding.guestId}
          AND live AND expires_at>clock_timestamp()`);
          if (!current.rows[0]) denyGuest();
          return { email: current.rows[0].email };
        },
      };
      const guests = commands(runtime.createGeneralSupportServices({ guestProof: guestProvider }));
      async function person({ kind, legacy = false, verified = true, ready = true, workspaceOnly = false } = {}) {
        const value = await runtime.seed({ emailVerified: verified });
        identities.set(value.headers, value.userId); staffKinds.set(value.headers, kind);
        if (kind || workspaceOnly) await owner.query(`INSERT INTO staff_workspace_membership(user_id,state,role) VALUES($1,'active',$2)`,
          [value.userId, kind === 'founder' ? 'admin' : 'staff']);
        if (kind === 'staff') await owner.query(`INSERT INTO general_support_staff_access(user_id,status,membership_revision) VALUES($1,'active',1)`, [value.userId]);
        if (kind === 'founder') await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
      revision,staff_status,can_handle_support,can_manage_support)
      VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
        if (legacy) await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support) VALUES($1,'active',true,true)`, [value.userId]);
        if (ready) {
          const authenticatorVersion = randomUUID(), recoveryVersion = randomUUID();
          await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
        recovery_codes_acknowledged_version=$3 WHERE id=$1`, [value.userId, authenticatorVersion, recoveryVersion]);
          await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
        VALUES($1,$2,'SYNTHETIC_UNUSED_FACTOR','SYNTHETIC_UNUSED_CODES',true)`, [randomUUID(), value.userId]);
          await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
        factor_authenticator_version=$2 WHERE id=$1`, [value.sessionId, authenticatorVersion]);
        }
        return value;
      }
      const founder = await person({ kind: 'founder' }), staff = await person({ kind: 'staff' });
      const colleague = await person({ kind: 'staff' }), customer = await person(), stranger = await person();
      const legacy = await person({ legacy: true });
      async function denied(work, status, code) {
        await assert.rejects(work, error => {
          assert.equal(error.statusCode, status, error.stack);
          if (code) assert.equal(error.body.code, code);
          return true;
        });
      }
      const create = (person = customer, fields = {}) => services.createTicket(person.headers,
        { subject: 'Synthetic account question', body: 'Synthetic initial public message', requestId: randomUUID(), ...fields });
      const read = (ticketId, person = customer) => services[staffKinds.get(person.headers) ? 'readStaffTicket' : 'readTicket'](person.headers, { ticketId });
      const staffOverHttp = (operation, input, person) => {
        const origin = runtime.caseRequestOrigin;
        const handle = runtime.createGeneralSupportRequestHandler({ origin, services: rawServices });
        const headers = new Headers(person.headers);
        headers.set('host', new URL(origin).host);
        headers.set('origin', origin);
        headers.set('content-type', 'application/json');
        headers.set('sec-fetch-site', 'same-origin');
        return handle(new Request(`${origin}/api/general-support`, { method: 'POST', headers,
          body: JSON.stringify({ operation, input }) }));
      };
      const readStaffOverHttp = (ticketId, person, after, limit) => staffOverHttp('readStaff', { ticketId,
        ...(after === undefined ? {} : { after }), ...(limit === undefined ? {} : { limit }) }, person);
      const staffReply = (ticketId, person = staff, fields = {}) => services.replyAsStaff(person.headers,
        { ticketId, requestId: randomUUID(), staffRevision: 1, body: 'Synthetic staff reply', ...fields });
      const state = async id => (await owner.query(`SELECT revision,status,last_message_number,assignee_user_id,
    (SELECT count(*)::int FROM general_support_message WHERE ticket_id=$1) AS messages,
    (SELECT count(*)::int FROM general_support_event WHERE ticket_id=$1) AS events
    FROM general_support_ticket WHERE id=$1`, [id])).rows[0];
      async function assign(ticketId, actor = founder, target = staff, fields = {}) {
        return services.assignTicket(actor.headers, { ticketId, requestId: randomUUID(), expectedRevision: (await state(ticketId)).revision,
          staffRevision: 1, targetUserId: target.userId, targetStaffRevision: 1, ...fields });
      }
      async function resolve(ticketId, actor = staff, fields = {}) {
        return services.resolveTicket(actor.headers, { ticketId, requestId: randomUUID(), staffRevision: 1,
          expectedRevision: (await state(ticketId)).revision, ...fields });
      }
      async function proof({ email = 'synthetic-guest@example.invalid' } = {}) {
        const id = randomUUID(), ticketId = randomUUID(), guestId = randomUUID();
        await owner.query('INSERT INTO fixture_guest_proof(id,ticket_id,guest_id,email) VALUES($1,$2,$3,$4)', [id, ticketId, guestId, email]);
        return { id, ticketId, guestId, headers: new Headers({ 'x-fixture-proof': id }) };
      }
      async function createNoticeQueue(name) {
        const { renderQueueConstruction } = await import('@jambo-finance/mail/migrations');
        const { rows: [namespace] } = await owner.query("SELECT to_regnamespace('application_jobs') AS installed");
        if (!namespace.installed) await owner.query(renderQueueConstruction());
        await owner.query(`SELECT application_jobs.create_queue($1, '{"policy":"standard","notify":false}'::jsonb)`, [name]);
      }
      await t.test('Staff activity is private and queues one durable delivery per eligible recipient and channel', async t => {
        const migration = await readFile(new URL('../../migrations/0017_general_support_staff_notices.sql', import.meta.url), 'utf8');
        for (const statement of migration.split('--> statement-breakpoint').filter(value => value.trim())) await owner.query(statement);
        await applyStaffNoticeScopeCandidate(owner);
        for (const statement of buildGeneralSupportGrantStatements(role, { staffNotices: true, staffPush: true, staffDelivery: true })) {
          await owner.query(statement);
        }
        const { staffNoticeQueueName } = await import('@jambo-finance/mail/contracts');
        await createNoticeQueue(staffNoticeQueueName);
        await owner.query(`GRANT USAGE ON SCHEMA application_jobs TO ${role}`);
        await owner.query(`GRANT SELECT ON TABLE application_jobs.job TO ${role}`);
        await owner.query(`GRANT INSERT (id,name,data,policy,retry_limit,retry_delay,retry_backoff,retry_delay_max,
          expire_seconds,deletion_seconds,keep_until,start_after) ON TABLE application_jobs.job TO ${role}`);

        const config = { GENERAL_SUPPORT_STAFF_NOTICES_ENABLED: 'true', STAFF_NOTICE_DELIVERY_ENABLED: 'true',
          STAFF_WEB_PUSH_ENABLED: 'true', STAFF_WEB_PUSH_PUBLIC_KEY: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url'),
          MAIL_WAKE_SOCKET_PATH: undefined, MAIL_WAKE_RELAY_SECRET: undefined };
        const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
        t.after(() => {
          for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
          }
        });
        for (const [key, value] of Object.entries(config)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }

        const otherAdmin = await person({ kind: 'founder' }), reviewer = await person({ kind: 'staff' });
        {
          const recipient = await person({ kind: 'staff' });
          const endpoint = `https://fcm.googleapis.com/fcm/send/${randomUUID()}`;
          const keys = { p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 9)]).toString('base64url'),
            auth: Buffer.alloc(16, 7).toString('base64url') };
          async function pushSettings(operation, input = {}, actor = recipient) {
            const url = new URL('https://fixture.example.invalid/api/staff-workspace/desktop-notifications');
            const headers = new Headers(actor.headers);
            for (const [name, value] of Object.entries({ host: url.host, origin: url.origin, 'content-type': 'application/json',
              'x-jambo-finance-locale': 'sw' })) headers.set(name, value);
            const response = await runtime.handleStaffDesktopNotification(new Request(url, { method: 'POST', headers,
              body: JSON.stringify({ operation, input: { expectedViewerUserId: actor.userId, expectedViewerSessionId: actor.sessionId, ...input } }),
            }));
            return { status: response.status, json: await response.json() };
          }
          const { status, json } = await pushSettings('enable', { subscription: { endpoint, keys } });
          assert.equal(status, 200, JSON.stringify(json));
          assert.equal(json.data.enabled, true);
          assert.equal((await pushSettings('status', { endpoint }, reviewer)).json.data.enabled, false);
          assert.equal((await pushSettings('enable', { subscription: { endpoint, keys: { ...keys,
            auth: Buffer.alloc(16, 1).toString('base64url') } } }, reviewer)).status, 409);
          const requestId = randomUUID();
          const queued = await pushSettings('test', { endpoint, requestId });
          assert.equal(queued.status, 200, JSON.stringify(queued.json));
          assert.equal(queued.json.data.queued, true);
          assert.deepEqual(await pushSettings('test', { endpoint, requestId }), queued);
          assert.equal((await pushSettings('test', { endpoint, requestId: randomUUID() })).status, 429);
          assert.equal((await pushSettings('disable', { endpoint })).json.data.enabled, false);
          assert.equal((await pushSettings('test', { endpoint, requestId })).json.code, 'STAFF_PUSH_SUBSCRIPTION_CHANGED');
          assert.equal((await owner.query('SELECT count(*)::int AS count FROM staff_notice_delivery WHERE test_request_id=$1', [requestId])).rows[0].count, 1);
        }
        const addDevice = async (person, sessionId) => (await owner.query(`INSERT INTO staff_push_subscription
          (user_id,session_id,membership_revision,endpoint,p256dh,auth,locale) VALUES ($1,$2,1,$3,$4,$5,'sw') RETURNING id`,
        [person.userId, sessionId, `https://fcm.googleapis.com/fcm/send/${randomUUID()}`,
          Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 2)]).toString('base64url'), Buffer.alloc(16, 3).toString('base64url')])).rows[0].id;
        const device = await addDevice(staff, staff.sessionId);
        const expiredDevice = await addDevice(staff, randomUUID());
        const ticketId = (await create()).ticketId;
        const input = { ticketId, expectedRevision: 1, staffRevision: 1, requestId: randomUUID() };
        const request = await services.requestClaim(staff.headers, input);
        assert.deepEqual(await services.requestClaim(staff.headers, input), request);
        const competition = await services.requestClaim(reviewer.headers, { ...input, requestId: randomUUID() });

        const list = (person, input = {}) => services.listStaffNotices(person.headers, input);
        const first = await list(founder, { limit: 1 });
        assert.equal(first.viewerUserId, founder.userId);
        assert.equal(first.viewerSessionId, founder.sessionId);
        assert.deepEqual(Object.keys(first.notices[0]).sort(), ['claimId', 'createdAt', 'id', 'kind', 'ticketId']);
        assert.equal(first.notices[0].kind, 'claim-requested');
        const second = await list(founder, { limit: 1, afterId: first.nextAfterId });
        assert.notEqual(first.notices[0].claimId, second.notices[0].claimId);
        assert.deepEqual((await list(otherAdmin)).notices.map(row => row.kind), ['claim-requested', 'claim-requested']);
        assert.deepEqual((await list(staff)).notices, []);
        await denied(() => list(otherAdmin, { afterId: first.notices[0].id }), 403);
        await denied(() => list(customer), 403);

        const decision = { ...input, requestId: randomUUID(), claimId: request.claimId, targetUserId: staff.userId, decision: 'approved' };
        const approved = await services.decideClaim(founder.headers, decision);
        assert.deepEqual(await services.decideClaim(founder.headers, decision), approved);
        assert.deepEqual((await list(founder)).notices, []);
        assert.deepEqual((await list(founder, { afterId: first.notices[0].id })).notices, [], 'A stale cursor remains owned');
        assert.deepEqual((await list(staff)).notices.map(row => [row.claimId, row.kind]), [[request.claimId, 'claim-approved']]);
        assert.deepEqual((await list(reviewer)).notices.map(row => [row.claimId, row.kind]), [[competition.claimId, 'claim-superseded']]);

        const reply = { ticketId, body: 'Synthetic text never included in notices.', requestId: randomUUID() };
        const posted = await services.replyAsRequester(customer.headers, reply);
        assert.deepEqual(await services.replyAsRequester(customer.headers, reply), posted);
        assert.deepEqual((await list(staff)).notices.map(row => row.kind), ['requester-reply', 'claim-approved']);
        await assign(ticketId, founder, reviewer);
        await assign(ticketId, founder, staff);
        assert.deepEqual((await list(staff)).notices.map(row => row.kind), ['assigned', 'claim-approved']);
        assert.deepEqual((await list(reviewer)).notices.map(row => row.kind), ['claim-superseded']);
        await resolve(ticketId, staff);
        await services.reopenTicket(customer.headers, { ticketId, requestId: randomUUID(), expectedRevision: (await state(ticketId)).revision });
        assert.deepEqual((await list(staff)).notices.map(row => row.kind), ['claim-approved']);

        const deliveries = (await owner.query(`SELECT n.kind,n.recipient_user_id AS "userId",d.channel,
          d.subscription_id AS "subscriptionId",d.locale,j.data
          FROM general_support_staff_notice n JOIN staff_notice_delivery d ON d.notice_id=n.id
          JOIN application_jobs.job j ON j.id=d.id AND j.name=$2 WHERE n.ticket_id=$1`, [ticketId, staffNoticeQueueName])).rows;
        assert.equal(deliveries.filter(row => row.kind === 'claim-requested' && row.channel === 'email').length, 4);
        assert.equal(deliveries.filter(row => row.kind === 'claim-approved' && row.channel === 'email').length, 1);
        assert.equal(deliveries.filter(row => row.kind === 'claim-superseded' && row.userId === reviewer.userId).length, 1);
        assert.equal(deliveries.filter(row => row.kind === 'requester-reply' && row.channel === 'email').length, 1);
        assert.deepEqual(new Set(deliveries.filter(row => row.channel === 'push').map(row => `${row.subscriptionId}:${row.locale}`)), new Set([`${device}:sw`]));
        assert.ok(!deliveries.some(row => row.subscriptionId === expiredDevice));
        assert.ok(deliveries.every(row => Object.keys(row.data).join() === 'deliveryId'));

        const activeTicket = await create();
        await assign(activeTicket.ticketId, founder, staff);
        for (let index = 0; index < 7; index++) await addDevice(staff, staff.sessionId);
        const batchReply = { ticketId: activeTicket.ticketId, body: 'Synthetic reply with eight opted-in devices', requestId: randomUUID() };
        const batchState = () => owner.query(`SELECT
          (SELECT count(*)::int FROM general_support_staff_notice) AS notices,
          (SELECT count(*)::int FROM staff_notice_delivery) AS deliveries,
          (SELECT count(*)::int FROM application_jobs.job WHERE name=$1) AS jobs`, [staffNoticeQueueName]).then(result => result.rows[0]);
        const beforeReply = await state(activeTicket.ticketId), beforeBatch = await batchState();
        process.env.MAIL_WAKE_SOCKET_PATH = join(fixture.directory, 'unavailable-notice.sock');
        try {
          await denied(() => services.replyAsRequester(customer.headers, batchReply), 503, 'GENERAL_SUPPORT_UNAVAILABLE');
        } finally { delete process.env.MAIL_WAKE_SOCKET_PATH; }
        assert.deepEqual(await state(activeTicket.ticketId), beforeReply);
        assert.deepEqual(await batchState(), beforeBatch, 'No notice or job survives a missing worker acknowledgement');
        const confirmed = await services.replyAsRequester(customer.headers, batchReply);
        assert.deepEqual(await services.replyAsRequester(customer.headers, batchReply), confirmed);
        assert.deepEqual(await batchState(), { notices: beforeBatch.notices + 1, deliveries: beforeBatch.deliveries + 9, jobs: beforeBatch.jobs + 9 });

        await owner.query("UPDATE general_support_staff_access SET status='suspended',revision=2 WHERE user_id=$1", [reviewer.userId]);
        await denied(() => list(reviewer), 403);
        await owner.query("UPDATE general_support_staff_access SET status='active',revision=3 WHERE user_id=$1", [reviewer.userId]);
        assert.deepEqual((await list(reviewer)).notices, [], 'A new grant cannot recover earlier personal notices');
        await assert.rejects(() => pool.query('DELETE FROM general_support_staff_notice'), error => error.code === '42501');
      });
      await t.test('Signed-in and one-ticket guest creation queue exactly one internal Lark mailbox copy', async t => {
        for (const filename of ['0012_general_support_mail.sql', '0014_case_mail_delivery.sql', '0015_general_support_queue_notice.sql']) {
          const sql = await readFile(new URL(`../../migrations/${filename}`, import.meta.url), 'utf8');
          for (const statement of sql.split('--> statement-breakpoint').filter(value => value.trim())) await owner.query(statement);
        }
        const { deliveryQueueName } = await import('@jambo-finance/mail/contracts');
        await createNoticeQueue(deliveryQueueName);
        for (const statement of buildGeneralSupportMailGrantStatements(role, 'web')) await owner.query(statement);
        const config = ['GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED', 'GENERAL_SUPPORT_STAFF_NOTICES_ENABLED',
          'STAFF_NOTICE_DELIVERY_ENABLED', 'STAFF_WEB_PUSH_ENABLED', 'MAIL_WAKE_SOCKET_PATH', 'MAIL_WAKE_RELAY_SECRET'];
        const previous = config.map(key => process.env[key]);
        t.after(() => config.forEach((key, index) => {
          if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index];
        }));
        process.env.GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED = 'true';
        process.env.GENERAL_SUPPORT_STAFF_NOTICES_ENABLED = 'true';
        process.env.STAFF_NOTICE_DELIVERY_ENABLED = 'true';
        process.env.STAFF_WEB_PUSH_ENABLED = 'false';
        delete process.env.MAIL_WAKE_SOCKET_PATH;
        delete process.env.MAIL_WAKE_RELAY_SECRET;
        const fields = { subject: 'Synthetic mailbox test', body: 'Synthetic request body', requestId: randomUUID() };
        const [first, retry] = await Promise.all([create(customer, fields), create(customer, fields)]);
        assert.deepEqual(first, retry);
        const guest = await proof(), guestFields = { ...fields, requestId: randomUUID() };
        const guestFirst = await guests.createGuestTicket(guest.headers, guestFields);
        assert.equal(guestFirst.ticketId, guest.ticketId);
        assert.deepEqual(await guests.createGuestTicket(guest.headers, guestFields), guestFirst);
        const rows = (await owner.query(`SELECT d.ticket_id,d.recipient_email,d.requester_user_id,d.requester_guest_id,e.action,j.data
          FROM mail_delivery d JOIN general_support_event e ON e.id=d.source_id AND e.ticket_id=d.ticket_id
          JOIN application_jobs.job j ON j.id=d.id AND j.name=$1 WHERE d.kind='support-queue'`, [deliveryQueueName])).rows;
        assert.equal(rows.length, 2);
        assert.deepEqual(new Set(rows.map(row => row.ticket_id)), new Set([first.ticketId, guestFirst.ticketId]));
        for (const row of rows) {
          assert.equal(row.recipient_email, 'support@jambofinance.com');
          assert.equal(row.requester_user_id, null);
          assert.equal(row.requester_guest_id, null);
          assert.equal(row.action, 'ticket.created');
          assert.deepEqual(Object.keys(row.data), ['deliveryId']);
        }
        const signedInReply = { ticketId: first.ticketId, body: 'Fictional customer reply', requestId: randomUUID() };
        const guestReply = { ticketId: guestFirst.ticketId, body: 'Fictional guest reply', requestId: randomUUID() };
        const signedInResult = await services.replyAsRequester(customer.headers, signedInReply);
        const guestResult = await guests.replyAsGuest(guest.headers, guestReply);
        assert.deepEqual(await services.replyAsRequester(customer.headers, signedInReply), signedInResult);
        assert.deepEqual(await guests.replyAsGuest(guest.headers, guestReply), guestResult);
        const replyRows = (await owner.query(`SELECT d.id,d.source_id,d.ticket_id,d.recipient_email,d.requester_user_id,d.requester_guest_id,m.author_role,j.data
          FROM mail_delivery d JOIN general_support_event e ON e.id=d.source_id AND e.ticket_id=d.ticket_id
          JOIN general_support_message m ON m.id=e.message_id AND m.ticket_id=e.ticket_id
          JOIN application_jobs.job j ON j.id=d.id AND j.name=$1 WHERE d.kind='support-queue' AND e.action='message.created'`, [deliveryQueueName])).rows;
        assert.equal(replyRows.length, 2);
        assert.deepEqual(new Set(replyRows.map(row => row.source_id)), new Set([signedInResult.eventId, guestResult.eventId]));
        assert.deepEqual(new Set(replyRows.map(row => row.author_role)), new Set(['requester', 'guest']));
        for (const row of replyRows) {
          assert.equal(row.recipient_email, 'support@jambofinance.com');
          assert.equal(row.requester_user_id, null); assert.equal(row.requester_guest_id, null);
          assert.deepEqual(Object.keys(row.data), ['deliveryId']);
        }
        // Keep the real claim, eligibility checks, rendering and receipt under
        // the Staff delivery grants. Only the final email transport is fake.
        const workerRole = 'fixture_support_mail_reader';
        await owner.query(`CREATE ROLE ${workerRole} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
        for (const statement of buildGeneralSupportMailGrantStatements(workerRole, 'worker', { staffDelivery: true })) {
          await owner.query(statement);
        }
        const reader = new Pool({ ...owner.options, user: workerRole, max: 1 });
        try {
          const { PostgresDeliveryRepository } = await import('../../../worker/dist/postgres-repository.js');
          const { createDeliveryProcessor } = await import('../../../worker/dist/process-delivery.js');
          const catalog = JSON.parse(await readFile(new URL(
            '../../../../packages/mail/src/message-catalogs/general-support/en.json', import.meta.url), 'utf8'));
          const origin = 'https://tax-filing-case-fixture.example.test';
          const messages = [];
          const deliver = createDeliveryProcessor({
            repository: new PostgresDeliveryRepository(reader), origin, deliveryKey: Buffer.alloc(32, 23),
            async send(message) {
              messages.push(message);
              return `synthetic-reply-${message.clientReference}`;
            },
          });
          for (const row of replyRows) {
            assert.equal(row.data.deliveryId, row.id);
            assert.equal((await deliver(row.data.deliveryId)).state, 'accepted');
            assert.equal((await deliver(row.data.deliveryId)).state, 'already-terminal');
            const message = messages.at(-1);
            assert.equal(message.clientReference, row.id);
            assert.equal(message.to, row.recipient_email);
            assert.equal(message.subject, catalog.queueReplyNotice.subject);
            assert.notEqual(message.subject, catalog.queueNotice.subject);
            const link = `${origin}/en/staff/work/general-support/${row.ticket_id}`;
            assert.ok(message.html.includes(link) && message.text.includes(link));
            assert.ok(!JSON.stringify(message).includes(signedInReply.body));
            assert.ok(!JSON.stringify(message).includes(guestReply.body));
            const { rows: [receipt] } = await reader.query(
              'SELECT state,attempts,provider_message_id FROM mail_delivery WHERE id=$1 AND source_id=$2', [row.id, row.source_id]);
            assert.deepEqual(receipt, { state: 'accepted', attempts: 1, provider_message_id: `synthetic-reply-${row.id}` });
          }
          assert.equal(messages.length, 2);
          const { createStaffNoticeProcessor, PostgresStaffNoticeDeliveryRepository } = await import('../../../worker/dist/staff-notice-delivery.js');
          const resolution = async ticketId => (await owner.query(
            'SELECT status,resolved_at,resolved_by_user_id FROM general_support_ticket WHERE id=$1', [ticketId])).rows[0];
          const eventDeliveries = async eventId => {
            const mail = (await owner.query("SELECT id,recipient_email FROM mail_delivery WHERE source_id=$1 AND kind='support-queue'", [eventId])).rows;
            const staff = (await owner.query(`SELECT d.id,d.recipient_email FROM staff_notice_delivery d
              JOIN general_support_staff_notice n ON n.id=d.notice_id WHERE n.source_id=$1 AND d.channel='email'`, [eventId])).rows;
            return { mail, staff };
          };
          async function resolvedReply(guest, target, actor = customer) {
            const contact = guest ? await proof({ email: `resolved-${randomUUID()}@example.invalid` }) : actor;
            const created = guest
              ? await guests.createGuestTicket(contact.headers, { subject: 'Fictional resolved guest request', body: 'Initial guest details', requestId: randomUUID() })
              : await create(contact);
            if (target) await assign(created.ticketId, founder, target);
            await resolve(created.ticketId, founder);
            const before = await resolution(created.ticketId);
            const input = { ticketId: created.ticketId, body: 'A new fictional reply after resolution', requestId: randomUUID() };
            const reply = () => guest ? guests.replyAsGuest(contact.headers, input) : services.replyAsRequester(contact.headers, input);
            const saved = await reply();
            assert.deepEqual(await reply(), saved);
            assert.deepEqual(await resolution(created.ticketId), before);
            const reopen = () => guest ? guests.reopenGuestTicket(contact.headers, { ticketId: created.ticketId,
              expectedRevision: saved.revision, requestId: randomUUID() }) : services.reopenTicket(contact.headers,
            { ticketId: created.ticketId, expectedRevision: saved.revision, requestId: randomUUID() });
            return { ticketId: created.ticketId, saved, before, reopen, rows: await eventDeliveries(saved.eventId) };
          }
          function staffProcessor(repository) {
            return createStaffNoticeProcessor({ repository, origin, emailPace: work => work(() => {}),
              pushPace: work => work(() => {}), push: null, invalidPushConfiguration: false, log() {},
              async send(message) { messages.push(message); return `synthetic-resolved-${message.clientReference}`; } });
          }
          for (const guest of [false, true]) {
            for (const target of [null, staff, founder]) {
              await t.test(`${guest ? 'guest' : 'signed-in'} resolved reply reaches ${target === null ? 'mailbox' : target === staff ? 'assigned Staff' : 'assigned Founder'} once`, async () => {
                const value = await resolvedReply(guest, target), beforeSends = messages.length;
                const rows = target ? value.rows.staff : value.rows.mail;
                assert.equal(rows.length, 1);
                assert.equal((target ? value.rows.mail : value.rows.staff).length, 0);
                const [row] = rows;
                const recipient = target ? (await owner.query('SELECT email FROM "user" WHERE id=$1', [target.userId])).rows[0].email : 'support@jambofinance.com';
                assert.equal(row.recipient_email, recipient);
                assert.equal((await owner.query("SELECT count(*)::int AS count FROM application_jobs.job WHERE data->>'deliveryId'=$1", [row.id])).rows[0].count, 1);
                if (target) {
                  const send = staffProcessor(new PostgresStaffNoticeDeliveryRepository(reader));
                  await send(row.id, new AbortController().signal, false);
                  await send(row.id, new AbortController().signal, false);
                  const result = (await reader.query('SELECT state,attempts FROM staff_notice_delivery WHERE id=$1', [row.id])).rows[0];
                  assert.deepEqual(result, { state: 'accepted', attempts: 1 });
                } else {
                  assert.equal((await deliver(row.id)).state, 'accepted');
                  assert.equal((await deliver(row.id)).state, 'already-terminal');
                }
                assert.equal(messages.length, beforeSends + 1);
                assert.equal(messages.at(-1).to, recipient);
                assert.deepEqual(await resolution(value.ticketId), value.before);
                await denied(() => services.reopenTicket(founder.headers, { ticketId: value.ticketId,
                  expectedRevision: value.saved.revision, requestId: randomUUID() }), 403);
                await value.reopen();
                assert.deepEqual(await resolution(value.ticketId), { status: 'open', resolved_at: null, resolved_by_user_id: null });
              });
            }
          }
          for (const change of ['authority', 'contact', 'later-resolution']) {
            await t.test(`a resolved reply rechecks assigned Staff ${change} before fake send`, async () => {
              const recipient = await person({ kind: 'staff' }), value = await resolvedReply(true, recipient);
              assert.equal(value.rows.staff.length, 1);
              const repository = new PostgresStaffNoticeDeliveryRepository(reader), original = repository.target.bind(repository);
              let reads = 0;
              repository.target = async attempt => {
                const target = await original(attempt);
                if (++reads === 1) {
                  assert.ok(target, 'The new resolved reply must pass its first current eligibility check.');
                  if (change === 'authority') await owner.query("UPDATE general_support_staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [recipient.userId]);
                  else if (change === 'contact') await owner.query('UPDATE "user" SET email=$2 WHERE id=$1', [recipient.userId, `changed-${randomUUID()}@example.invalid`]);
                  else { await value.reopen(); await resolve(value.ticketId, founder); }
                }
                return target;
              };
              const beforeSends = messages.length;
              await staffProcessor(repository)(value.rows.staff[0].id, new AbortController().signal, false);
              assert.equal(reads, 2);
              assert.equal(messages.length, beforeSends);
              assert.equal((await reader.query('SELECT state FROM staff_notice_delivery WHERE id=$1', [value.rows.staff[0].id])).rows[0].state, 'skipped');
            });
          }
          await t.test('a later assignment after first mailbox eligibility supersedes a queued resolved reply', async () => {
            const value = await resolvedReply(false, null), repository = new PostgresDeliveryRepository(reader);
            assert.equal(value.rows.mail.length, 1);
            const eligibility = repository.eligibility.bind(repository);
            let reads = 0;
            repository.eligibility = async record => {
              const reason = await eligibility(record);
              if (++reads === 1) {
                assert.equal(reason, null);
                await value.reopen(); await assign(value.ticketId, founder, staff);
              }
              return reason;
            };
            const beforeSends = messages.length;
            const process = createDeliveryProcessor({ repository, origin, deliveryKey: Buffer.alloc(32, 23),
              async send(message) { messages.push(message); return 'unexpected-resolved-reply-send'; } });
            assert.equal((await process(value.rows.mail[0].id)).state, 'skipped');
            assert.ok(reads >= 2); assert.equal(messages.length, beforeSends);
          });
          await t.test('resolved requester replies keep same-person and same-contact suppression', async () => {
            const self = await resolvedReply(false, staff, staff);
            assert.deepEqual(self.rows, { mail: [], staff: [] });
            const email = (await owner.query('SELECT email FROM "user" WHERE id=$1', [staff.userId])).rows[0].email;
            const contact = await proof({ email });
            const created = await guests.createGuestTicket(contact.headers, { subject: 'Fictional shared contact', body: 'Initial', requestId: randomUUID() });
            await assign(created.ticketId, founder, staff); await resolve(created.ticketId, founder);
            const before = await resolution(created.ticketId);
            const saved = await guests.replyAsGuest(contact.headers, { ticketId: created.ticketId, body: 'Fictional reply', requestId: randomUUID() });
            assert.deepEqual(await eventDeliveries(saved.eventId), { mail: [], staff: [] });
            assert.deepEqual(await resolution(created.ticketId), before);
          });
        } finally { await reader.end(); }
        const beforeFailure = await state(first.ticketId);
        const beforeFailureMail = (await owner.query("SELECT count(*)::int AS count FROM mail_delivery WHERE kind='support-queue'", [])).rows[0].count;
        process.env.MAIL_WAKE_SOCKET_PATH = join(fixture.directory, 'missing-support-reply.sock');
        try {
          await denied(() => services.replyAsRequester(customer.headers, { ...signedInReply, requestId: randomUUID() }), 503, 'GENERAL_SUPPORT_UNAVAILABLE');
        } finally { delete process.env.MAIL_WAKE_SOCKET_PATH; }
        assert.deepEqual(await state(first.ticketId), beforeFailure);
        assert.equal((await owner.query("SELECT count(*)::int AS count FROM mail_delivery WHERE kind='support-queue'", [])).rows[0].count, beforeFailureMail);
      });
      async function waitBlocked(operation, blockerPid) {
        const deadline = Date.now() + 4500;
        while (Date.now() < deadline) {
          for (const pid of operation.pids) {
            if (pid !== blockerPid && (await owner.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [blockerPid, pid])).rows[0].blocked) return pid;
          }
          await delay(10);
        }
        assert.fail('Expected independent PostgreSQL lock wait was not observed');
      }
      async function gateTicket(ticketId) {
        const client = await owner.connect();
        await client.query('BEGIN');
        await client.query('SELECT id FROM general_support_ticket WHERE id=$1 FOR UPDATE', [ticketId]);
        let released = false;
        return { pid: client.processID, async release() {
          if (released) return; released = true;
          try { await client.query('COMMIT'); } finally { client.release(); }
        } };
      }
      async function outcome(operation, ok, status) {
        const result = await operation.done;
        assert.equal(result.ok, ok, result.error?.stack);
        if (!ok) assert.equal(result.error.statusCode, status, result.error.stack);
        return result;
      }
      async function nearAbsoluteExpiry(sessionId) {
        const { rows: [deadline] } = await owner.query(`WITH clock AS MATERIALIZED(SELECT clock_timestamp() AS now)
          UPDATE sign_in_policy p SET signed_in_at=clock.now-interval '1 minute',
          absolute_expires_at=clock.now+interval '2 seconds',last_activity_at=clock.now
          FROM clock,session_reference r WHERE r.sign_in_id=p.sign_in_id AND r.native_session_id=$1
          RETURNING p.absolute_expires_at`, [sessionId]);
        assert.ok(deadline);
        return deadline.absolute_expires_at;
      }
      async function waitForAbsoluteExpiry(deadline) {
        const deadlineWait = performance.now() + 4500;
        while (!(await owner.query('SELECT clock_timestamp()>$1::timestamptz AS expired', [deadline])).rows[0].expired) {
          assert.ok(performance.now() < deadlineWait, 'The fixture database must reach the absolute deadline');
          await delay(20);
        }
      }

      await t.test('restricted runtime cannot promote Workspace Admins, rewrite ownership/history or change schema', async () => {
        const flags = (await pool.query('SELECT rolsuper,rolcreatedb,rolcreaterole,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0];
        assert.deepEqual(flags, { rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolbypassrls: false });
        for (const statement of [
          "UPDATE staff_workspace_membership SET role='admin' WHERE false",
          'UPDATE general_support_staff_access SET user_id=user_id WHERE false',
          'UPDATE general_support_staff_access SET created_at=created_at WHERE false',
          'UPDATE general_support_ticket SET requester_email=requester_email WHERE false',
          'UPDATE general_support_ticket SET requester_user_id=requester_user_id WHERE false',
          'UPDATE general_support_message SET body=body WHERE false',
          'UPDATE general_support_event SET revision=revision WHERE false',
          'UPDATE general_support_claim_request SET requester_user_id=requester_user_id WHERE false',
          "INSERT INTO general_support_claim_request(state) VALUES('approved')",
          'DELETE FROM general_support_claim_request WHERE false',
          'DELETE FROM general_support_ticket WHERE false', 'DELETE FROM general_support_event WHERE false',
          'CREATE TABLE forbidden_general_support_table(id integer)',
        ]) await assert.rejects(() => pool.query(statement), error => error.code === '42501');
      });
      await t.test('effective general privileges match the column profile without blanket updates or deletion', async () => {
        for (const table of generalSupportRuntimeTables) {
          const relation = `public.${table.table}`;
          const rows = (await pool.query(`SELECT a.attname AS name,
        has_column_privilege(current_user,c.oid,a.attnum,'SELECT') AS read,
        has_column_privilege(current_user,c.oid,a.attnum,'INSERT') AS insert,
        has_column_privilege(current_user,c.oid,a.attnum,'UPDATE') AS update
        FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
        WHERE c.oid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped`, [relation])).rows;
          for (const row of rows) assert.deepEqual(row, { name: row.name, read: true,
            insert: table.insert === true || table.insert.includes(row.name), update: table.update.includes(row.name) });
          const rights = (await pool.query(`SELECT has_table_privilege(current_user,$1,'UPDATE') AS broad_update,
        has_table_privilege(current_user,$1,'DELETE') AS delete,
        has_table_privilege(current_user,$1,'TRUNCATE') AS truncate,
        has_table_privilege(current_user,$1,'TRIGGER') AS trigger`, [relation])).rows[0];
          assert.deepEqual(rights, { broad_update: false, delete: false, truncate: false, trigger: false });
        }
        for (const invalid of ['', 'x;DROP ROLE owner', 'UPPER', null]) assert.throws(() => buildGeneralSupportGrantStatements(invalid));
      });
      await t.test('verified current requester creates one message and truthful event atomically', async () => {
        const result = await create();
        assert.equal(result.message.number, '1'); assert.equal(result.revision, 1);
        assert.deepEqual(await state(result.ticketId), { revision: 1, status: 'open', last_message_number: '1',
          assignee_user_id: null, messages: 1, events: 1 });
        const event = (await owner.query('SELECT * FROM general_support_event WHERE ticket_id=$1', [result.ticketId])).rows[0];
        assert.equal(event.actor_user_id, customer.userId); assert.equal(event.actor_session_id, customer.sessionId);
        assert.equal(event.actor_guest_id, null); assert.equal(event.action, 'ticket.created');
        const serialized = JSON.stringify(await read(result.ticketId));
        for (const secret of [customer.token, 'requesterEmail', 'actorProofId', 'actorSessionId', 'taxFilingCaseId']) assert.ok(!serialized.includes(secret));
      });
      await t.test('creation retries and concurrent retries produce one identical receipt', async () => {
        const input = { subject: ' Retry ', body: ' First\r\nmessage ', requestId: randomUUID() };
        const [a, b] = await Promise.all([services.createTicket(customer.headers, input), services.createTicket(customer.headers, input)]);
        assert.deepEqual(a, b);
        assert.deepEqual(await services.createTicket(customer.headers, { ...input, subject: 'Retry', body: 'First\nmessage' }), a);
        await denied(() => services.createTicket(customer.headers, { ...input, body: 'Changed' }), 409, 'REQUEST_KEY_REUSED');
        assert.equal((await state(a.ticketId)).events, 1);
        assert.equal(Object.hasOwn((await read(a.ticketId)).ticket, 'category'), false);
        const preset = { category: 'lostAuthenticator', requestId: randomUUID() };
        const topic = await services.createTicket(customer.headers, preset);
        assert.deepEqual(await services.createTicket(customer.headers, preset), topic);
        for (const person of [customer, staff, founder]) {
          const { ticket } = await read(topic.ticketId, person);
          assert.equal(Object.hasOwn(ticket, 'category'), false);
          assert.equal(ticket.issue, undefined);
        }
        const storedId = (await owner.query('SELECT creation_request_id FROM general_support_ticket WHERE id=$1', [topic.ticketId])).rows[0].creation_request_id;
        assert.equal(storedId, preset.requestId, 'A preset must not rewrite the creation identifier.');
        const saved = await read(topic.ticketId);
        assert.equal(saved.messages[0].body, topic.message.body);
        assert.deepEqual(await services.createTicket(customer.headers, { ...preset, category: 'missingCode',
          subject: saved.ticket.subject, body: topic.message.body }), topic,
        'A creation-only preset is not a separate retained identity when the effective contents match.');
        await denied(() => services.createTicket(customer.headers, { ...preset, category: 'lostEmail' }), 409, 'REQUEST_KEY_REUSED');
        await denied(() => create(customer, { category: 'unsupported' }), 400);
        assert.equal((await state(topic.ticketId)).events, 1);
      });
      await t.test('requester isolation and legacy case/founder powers grant no general inbox access', async () => {
        const ticket = await create();
        await denied(() => read(ticket.ticketId, stranger), 403);
        await denied(() => read(randomUUID(), stranger), 403, 'GENERAL_SUPPORT_ACCESS_DENIED');
        await denied(() => services.listStaffTickets(customer.headers, {}), 403);
        await denied(() => services.listStaffTickets(legacy.headers, {}), 403);
        await denied(() => staffReply(ticket.ticketId, legacy), 403);
        await denied(() => assign(ticket.ticketId, legacy), 403);
        await denied(() => runtime.assertCurrentSupportStaff(staff.headers), 403);
        assert.equal((await services.listOwnTickets(stranger.headers, {})).tickets.length, 0);
      });
      await t.test('missing, unverified, recovery-restricted and incomplete sessions fail closed', async () => {
        const ticket = await create();
        await denied(() => services.readTicket(new Headers(), { ticketId: ticket.ticketId }), 401);
        const unverified = await person({ verified: false });
        await denied(() => create(unverified), 403);
        const incomplete = await person({ ready: false });
        await denied(() => create(incomplete), 403);
        const recovered = await person();
        await owner.query(`UPDATE session SET factor_method='recovery-code',factor_recovery_codes_version=(SELECT recovery_codes_version FROM "user" WHERE id=$2) WHERE id=$1`, [recovered.sessionId, recovered.userId]);
        await denied(() => create(recovered), 403, 'RECOVERY_SESSION_RESTRICTED');
      });
      await t.test('all approved general staff view and reply without assignment; names are bounded candidates', async () => {
        const ticket = await create();
        for (const person of [founder, staff, colleague]) {
          assert.ok((await services.listStaffTickets(person.headers, {})).tickets.some(row => row.id === ticket.ticketId));
          const view = await read(ticket.ticketId, person);
          assert.equal(view.permissions.assign, person === founder); assert.equal(view.permissions.staffRevision, 1);
          await staffReply(ticket.ticketId, person);
        }
        await denied(() => services.listAssignableStaff(staff.headers, {}), 403);
        const candidates = await services.listAssignableStaff(founder.headers, { limit: 1 });
        assert.equal(candidates.staff.length, 1); assert.equal(typeof candidates.staff[0].fullName, 'string');
        assert.ok(candidates.nextAfterUserId);
        assert.equal((await state(ticket.ticketId)).status, 'open');
      });
      await t.test('Admins assign and reassign; only assignee or founder resolves', async () => {
        const ticket = await create();
        await denied(() => resolve(ticket.ticketId, staff), 403);
        await denied(() => assign(ticket.ticketId, staff), 403);
        await assign(ticket.ticketId, founder, staff);
        await denied(() => resolve(ticket.ticketId, colleague), 403);
        await assign(ticket.ticketId, founder, colleague);
        await denied(() => resolve(ticket.ticketId, staff), 403);
        const resolved = await resolve(ticket.ticketId, colleague);
        assert.equal(resolved.action, 'ticket.resolved');
        assert.equal((await state(ticket.ticketId)).status, 'resolved');
        const another = await create();
        await resolve(another.ticketId, founder);
        assert.equal((await state(another.ticketId)).status, 'resolved');
      });
      await t.test('claim requests stay unassigned and visible only to their requester or Admin until one decision wins', async () => {
        const ticket = await create(), ticketId = ticket.ticketId;
        const input = { ticketId, requestId: randomUUID(), expectedRevision: 1, staffRevision: 1 };
        const first = await services.requestClaim(staff.headers, input);
        assert.deepEqual(await services.requestClaim(staff.headers, input), first);
        const otherInput = { ...input, requestId: randomUUID() };
        const second = await services.requestClaim(colleague.headers, otherInput);
        assert.equal(first.initialState, 'pending');
        assert.equal((await state(ticketId)).assignee_user_id, null);
        await denied(() => services.requestClaim(staff.headers, { ...input, requestId: randomUUID() }), 409);
        await denied(() => services.claimForSelf(staff.headers, input), 403);
        await denied(() => services.listTicketClaims(customer.headers, { ticketId }), 403);
        const own = await services.listTicketClaims(staff.headers, { ticketId });
        assert.deepEqual(own.claims.map(item => item.claimId), [first.claimId]);
        assert.equal(Object.hasOwn(own.claims[0], 'requester'), false);
        await denied(() => services.listTicketClaims(staff.headers, { ticketId, afterId: second.claimId }), 403);
        const review = await services.listTicketClaims(founder.headers, { ticketId, pendingOnly: true });
        assert.equal(review.claims.length, 2);
        assert.ok(review.claims.every(item => item.eligibleToApprove));
        const queue = async (person, name, input = {}) => (await services.listStaffTickets(person.headers, { queue: name, limit: 50, ...input }))
          .tickets.map(row => row.id);
        assert.ok((await queue(founder, 'available')).includes(ticketId));
        const finishedTicket = await create();
        await resolve(finishedTicket.ticketId, founder);
        const active = await queue(founder, 'active');
        assert.ok(active.includes(ticketId) && !active.includes(finishedTicket.ticketId));
        assert.ok((await queue(founder, 'needsApproval')).includes(ticketId));
        assert.ok((await queue(staff, 'myRequests')).includes(ticketId));
        assert.ok(!(await queue(staff, 'myWork')).includes(ticketId));
        await denied(() => queue(staff, 'needsApproval'), 403);
        await denied(() => queue(founder, 'myRequests'), 403);
        const decision = { ...input, claimId: first.claimId, targetUserId: staff.userId, requestId: randomUUID(), decision: 'approved' };
        await denied(() => services.decideClaim(staff.headers, decision), 403);
        const decisions = [decision, { ...decision, claimId: second.claimId, targetUserId: colleague.userId, requestId: randomUUID() }];
        const outcomes = await Promise.allSettled(decisions.map(command => services.decideClaim(founder.headers, command)));
        assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
        assert.equal(outcomes.find(result => result.status === 'rejected').reason.statusCode, 409);
        assert.deepEqual((await services.listTicketClaims(founder.headers, { ticketId, pendingOnly: true })).claims, []);
        const finished = await services.listTicketClaims(founder.headers, { ticketId });
        const approved = finished.claims.find(item => item.state === 'approved');
        assert.equal((await state(ticketId)).assignee_user_id, approved.requester.userId);
        assert.equal((await state(ticketId)).events, 2);
        assert.equal(finished.claims.find(item => item.claimId !== approved.claimId).state, 'superseded');
        const winner = outcomes.findIndex(result => result.status === 'fulfilled');
        assert.ok((await queue(winner === 0 ? staff : colleague, 'myWork')).includes(ticketId));
        assert.ok(!(await queue(founder, 'needsApproval')).includes(ticketId));
        assert.ok(!(await queue(staff, 'myRequests')).includes(ticketId));
        await queue(founder, 'needsApproval', { afterId: ticketId });
        assert.deepEqual(await services.decideClaim(founder.headers, decisions[winner]), outcomes[winner].value);
        await denied(() => services.decideClaim(founder.headers, { ...decisions[winner], decision: 'declined' }), 409, 'REQUEST_KEY_REUSED');
        await denied(() => services.assignTicket(founder.headers, {
          ...input, requestId: decisions[winner].requestId, targetUserId: approved.requester.userId, targetStaffRevision: 1,
        }), 409, 'REQUEST_KEY_REUSED');
        assert.deepEqual(await services.requestClaim(staff.headers, input), first);
        assert.deepEqual(await services.requestClaim(colleague.headers, otherInput), second);
      });
      await t.test('decline and self-claim are exact, and a stale Staff grant cannot be approved', async () => {
        const ticket = await create(), ticketId = ticket.ticketId;
        const actor = await person({ kind: 'staff' });
        const input = { ticketId, requestId: randomUUID(), expectedRevision: 1, staffRevision: 1 };
        const pending = await services.requestClaim(actor.headers, input);
        const decision = { ...input, claimId: pending.claimId, targetUserId: actor.userId, requestId: randomUUID() };
        await owner.query("UPDATE general_support_staff_access SET status='suspended',revision=2 WHERE user_id=$1", [actor.userId]);
        const review = await services.listTicketClaims(founder.headers, { ticketId, pendingOnly: true });
        assert.equal(review.claims.find(item => item.claimId === pending.claimId).eligibleToApprove, false);
        assert.ok(!(await services.listStaffTickets(founder.headers, { queue: 'needsApproval' })).tickets.some(row => row.id === ticketId));
        await denied(() => services.decideClaim(founder.headers, { ...decision, decision: 'approved' }), 409);
        const decline = { ...decision, decision: 'declined' };
        assert.deepEqual(await services.decideClaim(founder.headers, decline), await services.decideClaim(founder.headers, decline));
        const competing = await services.requestClaim(staff.headers, { ...input, requestId: randomUUID() });
        const self = { ...input, requestId: randomUUID() };
        assert.deepEqual(await services.claimForSelf(founder.headers, self), await services.claimForSelf(founder.headers, self));
        assert.equal((await state(ticketId)).assignee_user_id, founder.userId);
        assert.equal((await services.listTicketClaims(staff.headers, { ticketId })).claims.find(row => row.claimId === competing.claimId).state, 'superseded');
      });
      await t.test('requester explicitly reopens; a reply never changes resolved status', async () => {
        const ticket = await create();
        const pending = await services.requestClaim(staff.headers,
          { ticketId: ticket.ticketId, requestId: randomUUID(), expectedRevision: 1, staffRevision: 1 });
        await resolve(ticket.ticketId, founder);
        assert.equal((await services.listTicketClaims(staff.headers, { ticketId: ticket.ticketId })).claims[0].state, 'superseded');
        await staffReply(ticket.ticketId);
        await services.replyAsRequester(customer.headers, { ticketId: ticket.ticketId, body: 'A response', requestId: randomUUID() });
        assert.equal((await state(ticket.ticketId)).status, 'resolved');
        const input = { ticketId: ticket.ticketId, requestId: randomUUID(), expectedRevision: (await state(ticket.ticketId)).revision };
        await denied(() => services.reopenTicket(staff.headers, input), 403);
        const reopened = await services.reopenTicket(customer.headers, input);
        assert.deepEqual(await services.reopenTicket(customer.headers, input), reopened);
        assert.equal((await state(ticket.ticketId)).status, 'open');
        const after = await services.requestClaim(staff.headers,
          { ticketId: ticket.ticketId, requestId: randomUUID(), expectedRevision: reopened.revision, staffRevision: 1 });
        assert.notEqual(after.claimId, pending.claimId);
        const events = (await owner.query('SELECT action FROM general_support_event WHERE ticket_id=$1 ORDER BY revision', [ticket.ticketId])).rows.map(row => row.action);
        assert.ok(events.includes('ticket.resolved')); assert.equal(events.at(-1), 'ticket.reopened');
      });
      await t.test('reply retry authorization precedes receipt lookup and altered payload/action conflicts', async () => {
        const ticket = await create();
        const input = { ticketId: ticket.ticketId, body: ' Stable\r\nreply ', requestId: randomUUID(), staffRevision: 1 };
        const result = await services.replyAsStaff(founder.headers, input);
        assert.deepEqual(await services.replyAsStaff(founder.headers, { ...input, body: 'Stable\nreply' }), result);
        await denied(() => services.replyAsStaff(founder.headers, { ...input, body: 'Other' }), 409, 'REQUEST_KEY_REUSED');
        await denied(() => services.assignTicket(founder.headers, { ticketId: ticket.ticketId, requestId: input.requestId,
          expectedRevision: result.revision, staffRevision: 1, targetUserId: staff.userId, targetStaffRevision: 1 }), 409, 'REQUEST_KEY_REUSED');
        const temporary = await person({ kind: 'staff' });
        const command = { ...input, requestId: randomUUID() };
        await services.replyAsStaff(temporary.headers, command);
        await owner.query("UPDATE general_support_staff_access SET status='suspended',revision=2 WHERE user_id=$1", [temporary.userId]);
        await denied(() => services.replyAsStaff(temporary.headers, command), 403);
      });
      await t.test('concurrent replies append once and preserve exact bigint sequence numbers', async () => {
        const ticket = await create();
        await owner.query('UPDATE general_support_ticket SET last_message_number=$2 WHERE id=$1', [ticket.ticketId, '9007199254740992']);
        const input = { ticketId: ticket.ticketId, body: 'Exact sequence', requestId: randomUUID(), staffRevision: 1 };
        const results = await Promise.all([services.replyAsStaff(staff.headers, input), services.replyAsStaff(staff.headers, input)]);
        assert.deepEqual(results[0], results[1]); assert.equal(results[0].message.number, '9007199254740993');
        assert.equal((await state(ticket.ticketId)).messages, 2);
      });
      await t.test('assignment retries compare target and revision; stale writes cannot overwrite', async () => {
        const ticket = await create();
        const input = { ticketId: ticket.ticketId, requestId: randomUUID(), expectedRevision: 1,
          staffRevision: 1, targetUserId: staff.userId, targetStaffRevision: 1 };
        const result = await services.assignTicket(founder.headers, input);
        assert.deepEqual(await services.assignTicket(founder.headers, input), result);
        await denied(() => services.assignTicket(founder.headers, { ...input, targetUserId: colleague.userId }), 409);
        await denied(() => services.assignTicket(founder.headers, { ...input, requestId: randomUUID() }), 409);
        await denied(() => assign(ticket.ticketId, founder, legacy), 403);
        const retired = await person({ kind: 'staff' });
        await assign(ticket.ticketId, founder, retired);
        await owner.query('UPDATE general_support_staff_access SET revision=2 WHERE user_id=$1', [retired.userId]);
        await denied(() => resolve(ticket.ticketId, retired, { staffRevision: 2 }), 403);
        await assign(ticket.ticketId, founder, retired, { targetStaffRevision: 2 });
        await resolve(ticket.ticketId, retired, { staffRevision: 2 });
      });
      await t.test('bounded pagination never uses another requester cursor and message cursors stay exact', async () => {
        const a = await create(), foreign = await create(stranger);
        await denied(() => services.listOwnTickets(customer.headers, { afterId: foreign.ticketId }), 403);
        const first = await services.listOwnTickets(customer.headers, { limit: 1 });
        assert.equal(first.tickets.length, 1); assert.ok(first.nextAfterId);
        const next = await services.listOwnTickets(customer.headers, { afterId: first.nextAfterId, limit: 1 });
        assert.notEqual(next.tickets[0].id, first.tickets[0].id);
        await staffReply(a.ticketId); await staffReply(a.ticketId);
        const page = await services.readTicket(customer.headers, { ticketId: a.ticketId, limit: 2 });
        assert.equal(page.nextAfter, '2');
        assert.deepEqual((await services.readTicket(customer.headers, { ticketId: a.ticketId, after: '2' })).messages.map(row => row.number), ['3']);
        for (const input of [{ limit: 51 }, { limit: 0 }, { afterId: 'bad' }, { owner: customer.userId }]) {
          await denied(() => services.listStaffTickets(staff.headers, input), 400);
        }
      });
      await t.test('forged principals, unsupported files, malformed text and excessive bytes are rejected', async () => {
        const ticket = await create();
        for (const extra of [{ actorUserId: founder.userId }, { verified: true }, { attachments: [] }, { email: 'forged@example.invalid' }]) {
          await denied(() => create(customer, extra), 400);
        }
        for (const body of ['', ' \t\n', 'é'.repeat(16385), '\u0000', '\ud800']) await denied(() => staffReply(ticket.ticketId, staff, { body }), 400);
        await denied(() => services.readTicket(staff.headers, { ticketId: ticket.ticketId, after: '9223372036854775808' }), 400);
      });
      await t.test('failed audit insert rolls back ticket counter and message together', async () => {
        const ticket = await create(), before = await state(ticket.ticketId);
        await owner.query(`REVOKE INSERT ON general_support_event FROM ${role}`);
        try { await denied(() => staffReply(ticket.ticketId), 503); }
        finally { await owner.query(`GRANT INSERT ON general_support_event TO ${role}`); }
        assert.deepEqual(await state(ticket.ticketId), before);
      });
      await t.test('default guest entry stays closed; injected proof opens exactly one ticket', async () => {
        const guest = await proof(), subject = require('./message-catalogs/general-support/guest/en.json').lostAuthenticator;
        const input = { subject, body: 'Synthetic guest question', requestId: randomUUID() };
        await denied(() => services.createGuestTicket(guest.headers, input), 403);
        const result = await guests.createGuestTicket(guest.headers, input);
        assert.equal(result.ticketId, guest.ticketId);
        assert.deepEqual(await guests.createGuestTicket(guest.headers, input), result);
        await denied(() => services.readGuestTicket(guest.headers, { ticketId: guest.ticketId }), 403);
        await denied(() => services.replyAsGuest(guest.headers, { ticketId: guest.ticketId, body: 'No issuer', requestId: randomUUID() }), 403);
        await denied(() => services.reopenGuestTicket(guest.headers, { ticketId: guest.ticketId, expectedRevision: 1, requestId: randomUUID() }), 403);
        await denied(() => guests.createGuestTicket(guest.headers, { ...input, requestId: randomUUID() }), 409);
        await denied(() => guests.createGuestTicket(guest.headers, { ...input, verified: true }), 400);
        const view = await guests.readGuestTicket(guest.headers, { ticketId: guest.ticketId });
        assert.equal(view.permissions.requester, true); assert.equal(view.permissions.assign, false);
        assert.equal(Object.hasOwn(view.ticket, 'category'), false);
        assert.equal(view.ticket.subject, subject);
        assert.equal(view.ticket.issue, undefined, 'An ordinary ticket with the same subject must stay ordinary');
        assert.equal((await owner.query('SELECT creation_request_id FROM general_support_ticket WHERE id=$1', [guest.ticketId])).rows[0].creation_request_id, input.requestId);
        const other = await proof(); await guests.createGuestTicket(other.headers, { ...input, requestId: randomUUID() });
        await denied(() => guests.readGuestTicket(guest.headers, { ticketId: other.ticketId }), 403);
        await denied(() => read(guest.ticketId), 403);
        const row = (await owner.query('SELECT * FROM general_support_event WHERE ticket_id=$1', [guest.ticketId])).rows[0];
        assert.equal(row.actor_kind, 'guest'); assert.equal(row.actor_guest_id, guest.guestId); assert.equal(row.actor_proof_id, guest.id);
        assert.equal(row.actor_user_id, null); assert.equal(row.actor_session_id, null);
      });
      await t.test('guest reply/reopen use current proof; matching account email grants no ownership', async () => {
        const email = (await owner.query('SELECT email FROM "user" WHERE id=$1', [customer.userId])).rows[0].email;
        const guest = await proof({ email });
        await guests.createGuestTicket(guest.headers, { subject: 'Guest history', body: 'Initial', requestId: randomUUID() });
        await denied(() => read(guest.ticketId), 403);
        assert.ok(!(await services.listOwnTickets(customer.headers, {})).tickets.some(ticket => ticket.id === guest.ticketId));
        await guests.replyAsGuest(guest.headers, { ticketId: guest.ticketId, body: 'Guest followup', requestId: randomUUID() });
        await resolve(guest.ticketId, founder);
        const input = { ticketId: guest.ticketId, expectedRevision: (await state(guest.ticketId)).revision, requestId: randomUUID() };
        await guests.reopenGuestTicket(guest.headers, input);
        assert.equal((await state(guest.ticketId)).status, 'open');
        await owner.query('UPDATE fixture_guest_proof SET live=false WHERE id=$1', [guest.id]);
        await denied(() => guests.reopenGuestTicket(guest.headers, input), 403);
        await denied(() => guests.readGuestTicket(guest.headers, { ticketId: guest.ticketId }), 403);
      });
      await t.test('actual Workspace admission projects only current module capabilities and sole Admin authority', async () => {
        const ordinary = await runtime.readWorkspaceAdmission(staff.headers);
        assert.equal(ordinary.membership.role, 'staff');
        assert.equal(ordinary.capabilities.generalSupport, true);
        assert.equal(ordinary.capabilities.manageGeneralSupport, false);
        assert.equal(ordinary.capabilities.caseConversations, false);
        const admin = await runtime.readWorkspaceAdmission(founder.headers);
        assert.equal(admin.membership.role, 'admin');
        assert.equal(admin.capabilities.generalSupport, true);
        assert.equal(admin.capabilities.manageGeneralSupport, true);
        assert.equal(admin.sessionPolicy.policy, 'admin');
        assert.equal((await owner.query('SELECT * FROM general_support_staff_access WHERE user_id=$1', [founder.userId])).rowCount, 0);
        const unenrolled = await person({ workspaceOnly: true });
        const admission = await runtime.readWorkspaceAdmission(unenrolled.headers);
        assert.equal(admission.capabilities.generalSupport, false);
        await denied(() => services.listStaffTickets(unenrolled.headers, {}), 403);
        const forgedAdmin = await person({ workspaceOnly: true });
        await owner.query("UPDATE staff_workspace_membership SET role='admin' WHERE user_id=$1", [forgedAdmin.userId]);
        await denied(() => runtime.readWorkspaceAdmission(forgedAdmin.headers), 403);
        await denied(() => services.listStaffTickets(forgedAdmin.headers, {}), 403);
      });
      await t.test('only a current Admin approves ordinary Staff with atomic typed retry history', async () => {
        const target = await person({ workspaceOnly: true });
        const input = { targetUserId: target.userId, targetMembershipRevision: 1, expectedRevision: 0,
          approved: true, requestId: randomUUID(), staffRevision: 1 };
        await denied(() => services.setAccess(staff.headers, input), 403);
        const saved = await services.setAccess(founder.headers, input);
        assert.equal(saved.action, 'staff.approved'); assert.equal(saved.revision, 1);
        assert.equal(saved.viewerUserId, founder.userId); assert.equal(saved.viewerSessionId, founder.sessionId);
        assert.deepEqual(await services.setAccess(founder.headers, input), saved);
        await denied(() => services.setAccess(founder.headers, { ...input, approved: false }), 409, 'REQUEST_KEY_REUSED');
        assert.equal((await runtime.readWorkspaceAdmission(target.headers)).capabilities.generalSupport, true);
        const event = (await owner.query('SELECT * FROM general_support_event WHERE id=$1', [saved.eventId])).rows[0];
        assert.equal(event.ticket_id, null); assert.equal(event.actor_kind, 'user');
        assert.equal(event.actor_user_id, founder.userId); assert.equal(event.target_membership_revision, 1);
        assert.equal(event.previous_revision, 0); assert.equal(event.target_staff_revision, 1);
        await denied(() => services.setAccess(founder.headers, { ...input, requestId: randomUUID(), targetUserId: founder.userId }), 403);
        const revoke = await services.setAccess(founder.headers, { ...input, expectedRevision: 1, approved: false, requestId: randomUUID() });
        assert.equal(revoke.action, 'staff.revoked'); assert.equal(revoke.revision, 2);
        assert.equal((await runtime.readWorkspaceAdmission(target.headers)).capabilities.generalSupport, false);
        await denied(() => services.listStaffTickets(target.headers, {}), 403);
      });
      await t.test('membership revocation and reinvitation cannot revive old approval or assignment generations', async () => {
        const target = await person({ kind: 'staff' }), ticket = await create();
        await assign(ticket.ticketId, founder, target);
        const own = await create(target);
        await workspaceServices.revokeStaff(founder.headers, { targetUserId: target.userId, expectedRevision: 1,
          requestId: randomUUID(), reason: 'Synthetic general-support removal acceptance' });
        await denied(() => services.listStaffTickets(target.headers, {}), 403);
        await denied(() => services.readStaffTicket(target.headers, { ticketId: ticket.ticketId }), 403);
        assert.equal((await services.readTicket(target.headers, { ticketId: own.ticketId })).permissions.requester, true);
        // Re-enrollment is a fixture writer; no invitation/email ceremony is claimed.
        await owner.query("UPDATE staff_workspace_membership SET state='active',revision=3 WHERE user_id=$1", [target.userId]);
        assert.equal((await runtime.readWorkspaceAdmission(target.headers)).capabilities.generalSupport, false);
        await denied(() => services.listStaffTickets(target.headers, {}), 403);
        await services.setAccess(founder.headers, { targetUserId: target.userId, targetMembershipRevision: 3,
          expectedRevision: 1, approved: true, requestId: randomUUID(), staffRevision: 1 });
        assert.equal((await runtime.readWorkspaceAdmission(target.headers)).capabilities.generalSupport, true);
        await denied(() => resolve(ticket.ticketId, target, { staffRevision: 2, membershipRevision: 3 }), 403);
        await assign(ticket.ticketId, founder, target, { targetStaffRevision: 2, targetMembershipRevision: 3 });
        await resolve(ticket.ticketId, target, { staffRevision: 2, membershipRevision: 3 });
      });
      await t.test('raw mutation viewer bindings fail before any write and every operation returns its actual viewer', async () => {
        const ticket = await create(), before = await state(ticket.ticketId);
        await denied(() => rawServices.createTicket(customer.headers, { subject: 'Missing viewer', body: 'Text', requestId: randomUUID() }), 400);
        await denied(() => rawServices.replyAsStaff(staff.headers, { ticketId: ticket.ticketId, body: 'Forged viewer',
          requestId: randomUUID(), staffRevision: 1, membershipRevision: 1, expectedViewerUserId: stranger.userId }), 403);
        await denied(() => rawServices.replyAsStaff(staff.headers, { ticketId: ticket.ticketId, body: 'Missing generation',
          requestId: randomUUID(), staffRevision: 1, expectedViewerUserId: staff.userId }), 400);
        assert.deepEqual(await state(ticket.ticketId), before);
        for (const result of [await services.listOwnTickets(customer.headers, {}), await services.readTicket(customer.headers, { ticketId: ticket.ticketId })]) {
          assert.equal(result.viewerUserId, customer.userId); assert.equal(result.viewerSessionId, customer.sessionId);
        }
        for (const result of [await services.listStaffTickets(staff.headers, {}), await services.readStaffTicket(staff.headers, { ticketId: ticket.ticketId }),
          await services.listAssignableStaff(founder.headers, {}), await services.listAccess(founder.headers, {})]) {
          assert.ok(result.viewerUserId === staff.userId || result.viewerUserId === founder.userId);
          assert.ok(result.viewerSessionId === staff.sessionId || result.viewerSessionId === founder.sessionId);
        }
        await denied(() => services.readTicket(staff.headers, { ticketId: ticket.ticketId }), 403);
      });
      await t.test('persisted contribution roles distinguish an Admin requester from their staff reply', async () => {
        const ticket = await create(founder);
        assert.equal(ticket.message.author.role, 'requester'); assert.equal(typeof ticket.message.author.fullName, 'string');
        const reply = await staffReply(ticket.ticketId, founder);
        assert.equal(reply.message.author.role, 'admin');
        await services.replyAsRequester(founder.headers, { ticketId: ticket.ticketId, body: 'Requester contribution', requestId: randomUUID() });
        const view = await services.readTicket(founder.headers, { ticketId: ticket.ticketId });
        assert.deepEqual(view.messages.map(message => message.author.role), ['requester', 'admin', 'requester']);
        await assign(ticket.ticketId, founder, founder);
        const assigned = await services.readStaffTicket(staff.headers, { ticketId: ticket.ticketId });
        assert.equal(assigned.ticket.assignee.role, 'admin'); assert.equal(typeof assigned.ticket.assignee.fullName, 'string');
        assert.equal(assigned.ticket.requester.role, 'requester'); assert.equal(typeof assigned.ticket.requester.fullName, 'string');
      });
      await t.test('oversized retained account names remain null across ticket, author and staff projections', async () => {
        const named = await person({ kind: 'staff' }), ticket = await create(named);
        await owner.query('UPDATE "user" SET name=$2 WHERE id=$1', [named.userId, 'x'.repeat(4097)]);
        await assign(ticket.ticketId, founder, named);
        const view = await services.readStaffTicket(staff.headers, { ticketId: ticket.ticketId });
        assert.equal(view.ticket.requester.fullName, null);
        assert.equal(view.ticket.assignee.fullName, null);
        assert.equal(view.messages[0].author.fullName, null);
        assert.equal((await services.listStaffTickets(staff.headers, { limit: 50 })).tickets
          .find(row => row.id === ticket.ticketId)?.requester.fullName, null);
        const after = (await services.listAssignableStaff(founder.headers, { limit: 50 })).staff.find(row => row.userId === named.userId);
        assert.ok(after); assert.equal(after.fullName, null);
        const access = (await services.listAccess(founder.headers, { limit: 50 })).members.find(row => row.userId === named.userId);
        assert.ok(access); assert.equal(access.fullName, null);
        await owner.query('UPDATE "user" SET name=$2 WHERE id=$1', [named.userId, 'x'.repeat(4096)]);
        assert.equal((await services.readStaffTicket(staff.headers, { ticketId: ticket.ticketId })).messages[0].author.fullName.length, 4096);
      });
      await t.test('current Admin keeps thirty-minute idle selection while general-only Staff uses five minutes', async () => {
        const temporary = await person({ kind: 'founder' });
        await owner.query(`WITH clock AS MATERIALIZED(SELECT clock_timestamp() AS now)
      UPDATE sign_in_policy p SET signed_in_at=clock.now-interval '1 hour',absolute_expires_at=clock.now+interval '6 hours',
        last_activity_at=clock.now-interval '10 minutes' FROM clock,session_reference r
      WHERE r.sign_in_id=p.sign_in_id AND r.native_session_id=$1`, [temporary.sessionId]);
        assert.equal((await services.listStaffTickets(temporary.headers, {})).staff.role, 'admin');
        assert.equal((await runtime.readWorkspaceAdmission(temporary.headers)).sessionPolicy.policy, 'admin');
      });
      await t.test('access-event failure rolls back approval and bounded HTTP routes preserve viewer privacy', async () => {
        const target = await person({ workspaceOnly: true });
        const beforeTickets = (await owner.query('SELECT count(*)::int AS count FROM general_support_ticket')).rows[0].count;
        await owner.query(`REVOKE INSERT ON general_support_event FROM ${role}`);
        try {
          await denied(() => services.setAccess(founder.headers, { targetUserId: target.userId, targetMembershipRevision: 1,
            expectedRevision: 0, approved: true, requestId: randomUUID(), staffRevision: 1 }), 503);
          await denied(() => create(), 503);
        }
        finally { await owner.query(`GRANT INSERT ON general_support_event TO ${role}`); }
        assert.equal((await owner.query('SELECT count(*)::int AS count FROM general_support_ticket')).rows[0].count, beforeTickets);
        assert.equal((await owner.query('SELECT * FROM general_support_staff_access WHERE user_id=$1', [target.userId])).rowCount, 0);
        const origin = runtime.caseRequestOrigin, handle = runtime.createGeneralSupportRequestHandler({ origin, services: rawServices });
        const headers = new Headers(customer.headers); headers.set('host', new URL(origin).host);
        headers.set('origin', origin); headers.set('content-type', 'application/json'); headers.set('sec-fetch-site', 'same-origin');
        const request = (operation, input, extra = {}) => new Request(`${origin}/api/general-support`, { method: 'POST', headers,
          body: JSON.stringify({ operation, input, ...extra }) });
        const response = await handle(request('create', { subject: 'HTTP source', body: 'Synthetic account message',
          requestId: randomUUID(), expectedViewerUserId: customer.userId }));
        assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'private, no-store');
        const value = (await response.json()).data;
        assert.equal(value.viewerUserId, customer.userId); assert.equal(value.viewerSessionId, customer.sessionId);
        assert.equal(value.message.author.role, 'requester');
        assert.equal((await handle(request('createGuest', {}))).status, 400);
        assert.equal((await handle(request('listOwn', {}, { actorUserId: founder.userId }))).status, 400);
      });
      await t.test('queued reassignment defeats old assignee resolution after actual ticket-lock wait', async () => {
        const ticket = await create(); await assign(ticket.ticketId);
        const current = (await state(ticket.ticketId)).revision;
        const gate = await gateTicket(ticket.ticketId);
        try {
          const assignment = runtime.observe(() => assign(ticket.ticketId, founder, colleague, { expectedRevision: current }));
          const assignPid = await waitBlocked(assignment, gate.pid);
          const resolution = runtime.observe(() => services.resolveTicket(staff.headers, { ticketId: ticket.ticketId,
            expectedRevision: current, staffRevision: 1, requestId: randomUUID() }));
          await waitBlocked(resolution, assignPid); await gate.release();
          await outcome(assignment, true); await outcome(resolution, false, 403);
        } finally { await gate.release(); }
        assert.equal((await state(ticket.ticketId)).status, 'open');
      });
      await t.test('native revocation committed first prevents a previously successful reply retry', async () => {
        const temporary = await person({ kind: 'staff' }), ticket = await create();
        const input = { ticketId: ticket.ticketId, staffRevision: 1, body: 'Retained reply', requestId: randomUUID() };
        await services.replyAsStaff(temporary.headers, input);
        assert.equal((await runtime.native('sign-out', temporary)).status, 200);
        await denied(() => services.replyAsStaff(temporary.headers, input), 401);
      });
      await t.test('queued native sign-out wins before a reply acquires the actor user lock', async () => {
        const temporary = await person({ kind: 'staff' }), ticket = await create();
        const before = await state(ticket.ticketId), connection = await owner.connect();
        let logout, reply;
        try {
          await connection.query('BEGIN');
          await connection.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [temporary.userId]);
          // The maintained native logout queues first. Observed blockers, rather
          // than a timed delay, establish that the later resource read is behind it.
          logout = runtime.observe(() => runtime.native('sign-out', temporary));
          const logoutPid = await waitBlocked(logout, connection.processID);
          reply = runtime.observe(() => staffReply(ticket.ticketId, temporary));
          await waitBlocked(reply, logoutPid);
          await connection.query('COMMIT');
          assert.equal((await outcome(logout, true)).value.status, 200);
          await outcome(reply, false, 401);
        } finally {
          try { await connection.query('ROLLBACK'); }
          finally {
            connection.release();
            await Promise.allSettled([logout?.done, reply?.done].filter(Boolean));
          }
        }
        assert.deepEqual(await state(ticket.ticketId), before);
      });
      await t.test('general-support suspension winning the user lock denies a queued staff reply', async () => {
        const temporary = await person({ kind: 'staff' }), ticket = await create();
        const before = await state(ticket.ticketId), connection = await owner.connect();
        let reply;
        try {
          await connection.query('BEGIN');
          // This fixture-only eligibility writer follows the required user -> staff
          // order. G1a exposes no staff approval or suspension administration API.
          await connection.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [temporary.userId]);
          await connection.query('SELECT user_id FROM general_support_staff_access WHERE user_id=$1 FOR UPDATE', [temporary.userId]);
          reply = runtime.observe(() => staffReply(ticket.ticketId, temporary));
          await waitBlocked(reply, connection.processID);
          await connection.query(`UPDATE general_support_staff_access SET status='suspended',revision=revision+1
        WHERE user_id=$1`, [temporary.userId]);
          await connection.query('COMMIT');
          await outcome(reply, false, 403);
        } finally {
          try { await connection.query('ROLLBACK'); }
          finally {
            connection.release();
            await Promise.allSettled([reply?.done].filter(Boolean));
          }
        }
        assert.deepEqual(await state(ticket.ticketId), before);
        await denied(() => read(ticket.ticketId, temporary), 403);
      });
      await t.test('General approval revocation winning the actor lock conceals queued Staff reads', async () => {
        const target = await person({ kind: 'staff' }), ticket = await create();
        const emptyRead = runtime.observe(() => readStaffOverHttp(ticket.ticketId, target, '1'));
        const { value: initial } = await outcome(emptyRead, true);
        assert.equal(initial.status, 200);
        const { data } = await initial.json();
        assert.equal(data.ticket.id, ticket.ticketId);
        assert.equal(data.viewerUserId, target.userId);
        assert.equal(data.viewerSessionId, target.sessionId);
        assert.deepEqual(data.messages, []);
        const statements = emptyRead.queries.map(({ sql }) => sql.trim());
        assert.equal(statements.filter(sql => /^begin\b/i.test(sql)).length, 1);
        assert.equal(statements.filter(sql => /^with session_clock as materialized/i.test(sql)).length, 3);
        assert.ok(statements.length <= 16, `Empty Staff read used ${statements.length} SQL statements`);
        assert.equal(statements.filter(sql => /from "general_support_ticket".*left join lateral.*from "general_support_message"/i.test(sql)).length, 1);
        const connection = await owner.connect();
        const readings = [];
        let revocation;
        try {
          await connection.query('BEGIN');
          await connection.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [target.userId]);
          revocation = runtime.observe(() => services.setAccess(founder.headers, { targetUserId: target.userId,
            targetMembershipRevision: 1, expectedRevision: 1, approved: false, requestId: randomUUID(), staffRevision: 1 }));
          const revokerPid = await waitBlocked(revocation, connection.processID);
          for (const read of [
            () => readStaffOverHttp(ticket.ticketId, target, '1'),
            () => staffOverHttp('listStaff', { queue: 'myWork', limit: 3 }, target),
            () => staffOverHttp('listStaffNotices', { limit: 10 }, target),
          ]) {
            const reading = runtime.observe(read);
            readings.push(reading);
            await waitBlocked(reading, revokerPid);
          }
          await connection.query('COMMIT');
          assert.equal((await outcome(revocation, true)).value.action, 'staff.revoked');
          for (const reading of readings) {
            const { value: response } = await outcome(reading, true);
            assert.equal(response.status, 403);
            assert.deepEqual(await response.json(), { code: 'GENERAL_SUPPORT_ACCESS_DENIED' });
          }
        } finally {
          try { await connection.query('ROLLBACK'); }
          finally {
            connection.release();
            await Promise.allSettled([revocation?.done, ...readings.map(reading => reading.done)].filter(Boolean));
          }
        }
      });
      await t.test('real Workspace removal winning the user lock prevents a queued general reply', async () => {
        const target = await person({ kind: 'staff' }), ticket = await create();
        const before = await state(ticket.ticketId), connection = await owner.connect();
        let removal, reply;
        try {
          await connection.query('BEGIN');
          await connection.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [target.userId]);
          removal = runtime.observe(() => workspaceServices.revokeStaff(founder.headers, { targetUserId: target.userId,
            expectedRevision: 1, reason: 'Synthetic queued Workspace removal', requestId: randomUUID() }));
          const removerPid = await waitBlocked(removal, connection.processID);
          reply = runtime.observe(() => staffReply(ticket.ticketId, target));
          await waitBlocked(reply, removerPid);
          await connection.query('COMMIT');
          await outcome(removal, true); await outcome(reply, false, 403);
        } finally {
          try { await connection.query('ROLLBACK'); }
          finally { connection.release(); await Promise.allSettled([removal?.done, reply?.done].filter(Boolean)); }
        }
        assert.deepEqual(await state(ticket.ticketId), before);
        await denied(() => runtime.readWorkspaceAdmission(target.headers), 403);
      });
      await t.test('queued guest proof revocation wins the ticket lock before a guest reply', async () => {
        const guest = await proof();
        await guests.createGuestTicket(guest.headers, { subject: 'Proof revocation', body: 'Initial', requestId: randomUUID() });
        const before = await state(guest.ticketId), gate = await gateTicket(guest.ticketId);
        let revocation, reply;
        try {
          // Only the injected fixture provider/proof table participates. This tests
          // the consumer's ticket -> proof contract, not a production proof issuer.
          revocation = runtime.observe(() => runtime.database.transaction(async transaction => {
            await transaction.execute(sql`SELECT id FROM general_support_ticket WHERE id=${guest.ticketId} FOR UPDATE`);
            await transaction.execute(sql`UPDATE fixture_guest_proof SET live=false WHERE id=${guest.id}`);
          }));
          const revokerPid = await waitBlocked(revocation, gate.pid);
          reply = runtime.observe(() => guests.replyAsGuest(guest.headers, {
            ticketId: guest.ticketId, body: 'Must not save after revocation', requestId: randomUUID(),
          }));
          await waitBlocked(reply, revokerPid);
          await gate.release();
          await outcome(revocation, true);
          await outcome(reply, false, 403);
        } finally {
          try { await gate.release(); }
          finally { await Promise.allSettled([revocation?.done, reply?.done].filter(Boolean)); }
        }
        assert.deepEqual(await state(guest.ticketId), before);
        await denied(() => guests.readGuestTicket(guest.headers, { ticketId: guest.ticketId }), 403);
      });
      await t.test('guest expiry occurring during a ticket wait blocks the queued write', async () => {
        const guest = await proof();
        await guests.createGuestTicket(guest.headers, { subject: 'Expiry', body: 'Initial', requestId: randomUUID() });
        const before = await state(guest.ticketId), gate = await gateTicket(guest.ticketId);
        try {
          const reply = runtime.observe(() => guests.replyAsGuest(guest.headers, { ticketId: guest.ticketId, body: 'Must not save', requestId: randomUUID() }));
          await waitBlocked(reply, gate.pid);
          await owner.query("UPDATE fixture_guest_proof SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [guest.id]);
          await gate.release(); await outcome(reply, false, 403);
        } finally { await gate.release(); }
        assert.deepEqual(await state(guest.ticketId), before);
      });
      await t.test('staff idle lock applies to general-only eligibility and blocks reads and writes', async () => {
        const temporary = await person({ kind: 'staff' }), ticket = await create();
        const { clientIdleSeconds, staffIdleSeconds } = await import('../../src/server/authentication/session-policy.ts');
        const pastStaffLimit = staffIdleSeconds + 60;
        assert.ok(pastStaffLimit < clientIdleSeconds);
        const aged = await owner.query(`WITH clock AS MATERIALIZED(SELECT clock_timestamp() AS now)
      UPDATE sign_in_policy p SET signed_in_at=clock.now-interval '1 hour',
      absolute_expires_at=clock.now+interval '6 hours',last_activity_at=clock.now-$2*interval '1 second'
      FROM clock,session_reference r WHERE r.sign_in_id=p.sign_in_id AND r.native_session_id=$1`, [temporary.sessionId, pastStaffLimit]);
        assert.equal(aged.rowCount, 1);
        await denied(() => read(ticket.ticketId, temporary), 403, 'SESSION_IDLE_EXPIRED');
        await denied(() => staffReply(ticket.ticketId, temporary), 403, 'SESSION_IDLE_EXPIRED');
        assert.equal((await owner.query('SELECT * FROM staff_access WHERE user_id=$1', [temporary.userId])).rowCount, 0);
      });
      await t.test('absolute expiry after event insertion rolls back every domain write', async () => {
        const temporary = await person({ kind: 'staff' }), ticket = await create(), before = await state(ticket.ticketId);
        await owner.query(`WITH clock AS MATERIALIZED(SELECT clock_timestamp() AS now)
      UPDATE sign_in_policy p SET signed_in_at=clock.now-interval '1 minute',absolute_expires_at=clock.now+interval '0.6 seconds',last_activity_at=clock.now
      FROM clock,session_reference r WHERE r.sign_in_id=p.sign_in_id AND r.native_session_id=$1`, [temporary.sessionId]);
        let delayed = false;
        const reply = runtime.observe(() => staffReply(ticket.ticketId, temporary), async ({ sql: text }, run) => {
          const result = await run();
          if (!delayed && /insert into "general_support_event"/i.test(text)) { delayed = true; await delay(800); }
          return result;
        });
        await outcome(reply, false, 403); assert.equal(delayed, true);
        assert.deepEqual(await state(ticket.ticketId), before);
      });
      await t.test('requester save rejects expiry during ticket lock wait and rolls back after its event', async t => {
        for (const checkpoint of ['ticket lock', 'event']) await t.test(checkpoint, async () => {
          const requester = await person(), ticket = await create(requester), before = await state(ticket.ticketId);
          const gate = checkpoint === 'ticket lock' ? await gateTicket(ticket.ticketId) : null;
          const input = { ticketId: ticket.ticketId, requestId: randomUUID(), body: 'Synthetic expiry boundary' };
          let savedEvent = false, reply;
          try {
            const deadline = await nearAbsoluteExpiry(requester.sessionId);
            reply = runtime.observe(() => services.replyAsRequester(requester.headers, input), async ({ sql }, run) => {
              const result = await run();
              if (/insert into "general_support_event"/i.test(sql)) {
                savedEvent = true;
                if (!gate) await waitForAbsoluteExpiry(deadline);
              }
              return result;
            });
            if (gate) {
              await waitBlocked(reply, gate.pid);
              await waitForAbsoluteExpiry(deadline);
              await gate.release();
            }
            const result = await outcome(reply, false, 403);
            assert.equal(result.error.body.code, 'SESSION_ABSOLUTE_EXPIRED');
            assert.equal(savedEvent, !gate);
            assert.deepEqual(await state(ticket.ticketId), before);
          } finally { await gate?.release(); await reply?.done; }
        });
      });
      await t.test('ticket detail denies a session that expires during a ticket lock wait', async t => {
        const requester = await person(), staffViewer = await person({ kind: 'staff' });
        const ticket = await create(requester);
        for (const [role, viewer] of [['requester', requester], ['Staff', staffViewer]]) {
          await t.test(role, async () => {
            const gate = await gateTicket(ticket.ticketId);
            let reading;
            try {
              const deadline = await nearAbsoluteExpiry(viewer.sessionId);
              reading = runtime.observe(() => read(ticket.ticketId, viewer));
              await waitBlocked(reading, gate.pid);
              await waitForAbsoluteExpiry(deadline);
              await gate.release();
              const result = await outcome(reading, false, 403);
              assert.equal(result.error.body.code, 'SESSION_ABSOLUTE_EXPIRED');
              assert.ok(!reading.queries.some(({ sql }) => /from "general_support_message"/i.test(sql)),
                'An expired session must be refused before the message page is read');
            } finally { await gate.release(); await reading?.done; }
          });
        }
      });
      await t.test('Staff cursor read rejects expiry after reading the message page', async () => {
        const viewer = await person({ kind: 'staff' }), ticket = await create();
        const deadline = await nearAbsoluteExpiry(viewer.sessionId);
        let readMessagePage = false;
        const reading = runtime.observe(() => readStaffOverHttp(ticket.ticketId, viewer, '0'), async ({ sql }, run) => {
          const result = await run();
          if (!readMessagePage && /from "general_support_message"/i.test(sql)) {
            assert.equal(result.rows.length, 1);
            readMessagePage = true;
            await waitForAbsoluteExpiry(deadline);
          }
          return result;
        });
        const { value: response } = await outcome(reading, true);
        assert.equal(readMessagePage, true);
        assert.equal(response.status, 403);
        assert.deepEqual(await response.json(), { code: 'SESSION_ABSOLUTE_EXPIRED' });
      });
      await t.test('Staff queue rechecks expiry after the General Support approval lock and before reading tickets', async () => {
        const viewer = await person({ kind: 'staff' }), connection = await owner.connect();
        let reading;
        try {
          await connection.query('BEGIN');
          await connection.query('SELECT user_id FROM general_support_staff_access WHERE user_id=$1 FOR UPDATE', [viewer.userId]);
          const deadline = await nearAbsoluteExpiry(viewer.sessionId);
          reading = runtime.observe(() => staffOverHttp('listStaff', { queue: 'myWork', limit: 3 }, viewer));
          await waitBlocked(reading, connection.processID);
          await waitForAbsoluteExpiry(deadline);
          await connection.query('COMMIT');
          const { value: response } = await outcome(reading, true);
          assert.equal(response.status, 403);
          assert.deepEqual(await response.json(), { code: 'SESSION_ABSOLUTE_EXPIRED' });
          assert.ok(!reading.queries.some(({ sql }) => /from "general_support_ticket" where/i.test(sql)));
        } finally {
          try { await connection.query('ROLLBACK'); }
          finally { connection.release(); await reading?.done; }
        }
      });
      await t.test('Staff queue and notices deny absolute expiry after their projection returns rows', async t => {
        const previous = process.env.GENERAL_SUPPORT_STAFF_NOTICES_ENABLED;
        process.env.GENERAL_SUPPORT_STAFF_NOTICES_ENABLED = 'true';
        t.after(() => {
          if (previous === undefined) delete process.env.GENERAL_SUPPORT_STAFF_NOTICES_ENABLED;
          else process.env.GENERAL_SUPPORT_STAFF_NOTICES_ENABLED = previous;
        });
        for (const { operation, input, field, projection } of [
          { operation: 'listStaff', input: { queue: 'myWork', limit: 3 }, field: 'tickets', projection: /from "general_support_ticket" where/i },
          { operation: 'listStaffNotices', input: { limit: 10 }, field: 'notices', projection: /from "general_support_staff_notice" inner join/i },
        ]) {
          await t.test(operation, async () => {
            const viewer = await person({ kind: 'staff' }), ticket = await create();
            await assign(ticket.ticketId, founder, viewer);
            const initial = await staffOverHttp(operation, input, viewer);
            assert.equal(initial.status, 200);
            const { data } = await initial.json();
            assert.equal(data.viewerUserId, viewer.userId);
            assert.equal(data.viewerSessionId, viewer.sessionId);
            assert.ok(data[field].some(row => (row.ticketId ?? row.id) === ticket.ticketId));
            const deadline = await nearAbsoluteExpiry(viewer.sessionId);
            let projected = false;
            const reading = runtime.observe(() => staffOverHttp(operation, input, viewer), async ({ sql }, run) => {
              const result = await run();
              if (!projected && projection.test(sql)) {
                projected = result.rows.length > 0;
                await waitForAbsoluteExpiry(deadline);
              }
              return result;
            });
            const { value: response } = await outcome(reading, true);
            assert.equal(projected, true);
            assert.equal(response.status, 403);
            assert.deepEqual(await response.json(), { code: 'SESSION_ABSOLUTE_EXPIRED' });
          });
        }
      });
      await t.test('Staff ticket lock timeout returns the General Support busy response', async () => {
        const ticket = await create();
        const gate = await gateTicket(ticket.ticketId);
        const reading = runtime.observe(() => readStaffOverHttp(ticket.ticketId, staff));
        try {
          await waitBlocked(reading, gate.pid);
          const incremental = await readStaffOverHttp(ticket.ticketId, staff, '0');
          assert.equal(incremental.status, 200);
          assert.equal((await incremental.json()).data.messages.length, 1);
          const { value: response } = await outcome(reading, true);
          assert.equal(response.status, 409);
          assert.deepEqual(await response.json(), { code: 'GENERAL_SUPPORT_BUSY' });
        } finally { await gate.release(); await reading.done; }
      });
      await t.test('Staff cursor page stays within the ticket revision while a reply commits', async () => {
        const ticket = await create();
        let concurrentReply;
        const reading = runtime.observe(() => readStaffOverHttp(ticket.ticketId, staff, '0'), async ({ sql }, run) => {
          const result = await run();
          if (!concurrentReply && /from "general_support_ticket"/i.test(sql)) {
            concurrentReply = await services.replyAsRequester(customer.headers, { ticketId: ticket.ticketId,
              body: 'Synthetic reply during projection', requestId: randomUUID() });
          }
          return result;
        });
        const { value: response } = await outcome(reading, true);
        assert.equal(response.status, 200);
        assert.equal(concurrentReply?.revision, ticket.revision + 1);
        const { data } = await response.json();
        assert.equal(data.ticket.revision, ticket.revision);
        assert.deepEqual(data.messages.map(message => message.number), ['1']);
        const next = await readStaffOverHttp(ticket.ticketId, staff, '1');
        assert.equal(next.status, 200);
        const { data: current } = await next.json();
        assert.equal(current.ticket.revision, concurrentReply.revision);
        assert.deepEqual(current.messages.map(message => message.id), [concurrentReply.message.id]);
        const first = await readStaffOverHttp(ticket.ticketId, staff, '0', 1);
        assert.equal(first.status, 200);
        const { data: bounded } = await first.json();
        assert.deepEqual(bounded.messages.map(message => message.number), ['1']);
        assert.equal(bounded.nextAfter, '1');
      });

      if (process.env.JAMBO_SUPPORT_NATIVE_PERFORMANCE === '1') {
        await t.test('opt-in signed-in Support HTTP latency on restricted PostgreSQL', async benchmark => {
          const requester = await person(), writer = await person();
          const origin = runtime.caseRequestOrigin;
          const handle = runtime.createGeneralSupportRequestHandler({ origin, services: rawServices });
          const ticket = await create(requester), longTicket = await create(requester);
          for (let number = 2; number < 26; number++) await create(requester);
          for (let number = 1; number < 26; number++) {
            await services.replyAsRequester(requester.headers, { ticketId: longTicket.ticketId,
              body: 'Synthetic reply text '.repeat(18), requestId: randomUUID() });
          }
          async function request(operation, input, viewer = requester) {
            const headers = new Headers(viewer.headers);
            headers.set('host', new URL(origin).host);
            headers.set('content-type', 'application/json');
            headers.set('sec-fetch-site', 'same-origin');
            const response = await handle(new Request(`${origin}/api/general-support`, { method: 'POST', headers,
              body: JSON.stringify({ operation, input }) }));
            assert.equal(response.status, 200);
            const { data } = await response.json();
            assert.equal(data.viewerUserId, viewer.userId);
            assert.equal(data.viewerSessionId, viewer.sessionId);
            return data;
          }
          const workloads = {
            history: async () => {
              const result = await request('listOwn', {});
              assert.equal(result.tickets.length, 25);
              assert.ok(result.nextAfterId);
            },
            ticket: async () => {
              const result = await request('read', { ticketId: ticket.ticketId });
              assert.equal(result.ticket.id, ticket.ticketId);
              assert.equal(result.messages.length, 1);
            },
            longTicket: async () => {
              const result = await request('read', { ticketId: longTicket.ticketId });
              assert.equal(result.ticket.id, longTicket.ticketId);
              assert.equal(result.messages.length, 25);
              assert.equal(result.nextAfter, '25');
            },
            staffTicket: async () => {
              const result = await request('readStaff', { ticketId: longTicket.ticketId }, staff);
              assert.equal(result.ticket.id, longTicket.ticketId);
              assert.equal(result.messages.length, 25);
              assert.equal(result.nextAfter, '25');
            },
            staffEmptyPoll: async () => {
              const result = await request('readStaff', { ticketId: longTicket.ticketId, after: '26' }, staff);
              assert.equal(result.ticket.id, longTicket.ticketId);
              assert.deepEqual(result.messages, []);
              assert.equal(result.nextAfter, null);
            },
            requesterReply: async () => {
              const result = await request('replyRequester', { ticketId: ticket.ticketId, body: 'Synthetic timed reply',
                requestId: randomUUID(), expectedViewerUserId: requester.userId });
              assert.equal(result.action, 'message.created');
              assert.equal(result.message.author.userId, requester.userId);
            },
            create: async () => {
              const result = await request('create', { subject: 'Synthetic Support benchmark', body: 'Synthetic first message',
                requestId: randomUUID(), expectedViewerUserId: writer.userId }, writer);
              assert.equal(result.action, 'ticket.created');
              assert.equal(result.message.number, '1');
            },
          };

          const connect = pool.connect;
          let checkouts;
          pool.connect = function (callback) {
            if (!checkouts) return connect.call(this, callback);
            const measurements = checkouts, start = performance.now();
            const record = () => measurements.push(performance.now() - start);
            if (typeof callback !== 'function') return connect.call(this).finally(record);
            return connect.call(this, (error, client, release) => { record(); callback(error, client, release); });
          };
          benchmark.after(() => { pool.connect = connect; });
          const iterations = 20;
          const round = value => Math.round(value * 1000) / 1000;
          const summarize = (rows, field) => {
            const sorted = rows.map(row => row[field]).sort((a, b) => a - b);
            const percentile = fraction => sorted.length ? round(sorted[Math.ceil(sorted.length * fraction) - 1]) : null;
            return { p50: percentile(0.5), p95: percentile(0.95) };
          };
          const cohorts = [];
          for (const [name, workload] of Object.entries(workloads)) {
            await workload(); // Compile and prime both modes before timing.
            for (const mode of ['warm', 'coldPool']) {
              const rows = [];
              let failures = 0;
              for (let sample = 0; sample < iterations; sample++) {
                if (mode === 'coldPool') {
                  while (pool.idleCount > 0) (await pool.connect()).release(true);
                  assert.equal(pool.totalCount, 0);
                } else assert.ok(pool.idleCount > 0);
                checkouts = [];
                const start = performance.now();
                const observed = runtime.observe(workload);
                const result = await observed.done;
                const elapsedMs = performance.now() - start;
                if (result.ok) rows.push({ elapsedMs, statements: observed.queries.length, checkouts: checkouts.length,
                  checkoutTotalMs: checkouts.reduce((total, value) => total + value, 0) });
                else failures++;
                checkouts = undefined;
              }
              cohorts.push({ name, mode, samples: rows.length, failures, elapsedMs: summarize(rows, 'elapsedMs'),
                statements: summarize(rows, 'statements'), checkouts: summarize(rows, 'checkouts'),
                checkoutTotalMs: summarize(rows, 'checkoutTotalMs') });
            }
          }
          const gate = await gateTicket(ticket.ticketId);
          const blockedRead = runtime.observe(() => request('read', { ticketId: ticket.ticketId }));
          let confirmedBlockedMs;
          try {
            await waitBlocked(blockedRead, gate.pid);
            const blockedAt = performance.now();
            await delay(40);
            confirmedBlockedMs = round(performance.now() - blockedAt);
          } finally { await gate.release(); }
          await outcome(blockedRead, true);
          benchmark.diagnostic(`SUPPORT_NATIVE_PERFORMANCE ${JSON.stringify({
            environment: 'In-process Support HTTP handler, native cookie, restricted Unix-socket PostgreSQL. Mail intent stubbed.',
            coldPool: 'Empty app pool before each sample. PostgreSQL and Node caches remain warm.',
            warm: 'Idle app connection available before each sample.',
            lockContention: { confirmedBlockedMs, scope: 'Separate ticket lock trial. Timed cohorts intentionally uncontended.' },
            cohorts,
          })}`);
          assert.equal(cohorts.reduce((count, cohort) => count + cohort.failures, 0), 0, 'All benchmark samples must succeed');
        });
      }
    });
  });

  describe('Guest service', () => {
    const app = fileURLToPath(new URL('../../', import.meta.url)), requireApp = createRequire(path.join(app, 'package.json'));
    const ts = requireApp('typescript'), { drizzle } = requireApp('drizzle-orm/node-postgres');
    const { generateDrizzleJson, generateMigration } = requireApp('drizzle-kit/api');
    const { Headers } = globalThis;
    const names = ['lib/general-support-topics', 'database/authentication', 'database/staff-workspace', 'database/general-support', 'database/general-support-access',
      'database/general-support-claims',
      'server/general-support/contracts', 'server/general-support/validation', 'server/general-support/capabilities',
      'server/general-support/transactions', 'server/general-support/tickets', 'server/general-support/guest-proof', 'server/general-support/guest-requests',
      'server/staff-workspace/validation'];

    test('guest proof and ticket consumer use owned PostgreSQL transactions without account authority', { timeout: 180000 }, async t => {
      const fixture = await createGeneralSupportFixture(), pool = fixture.pool, database = drizzle({ client: pool });
      t.after(() => fixture.close());
      const compiled = new Map(await Promise.all(names.map(async name => [path.join(app, 'src', `${name}.ts`),
        ts.transpileModule(await readFile(path.join(app, 'src', `${name}.ts`), 'utf8'), { compilerOptions: {
          module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
        } }).outputText])));
      const modules = new Map(), sourcePath = name => path.join(app, 'src', `${name}.ts`);
      const forbiddenAccount = () => assert.fail('Guest proof must not call account/session/recovery services');
      const replacements = new Map([
        [sourcePath('server/database'), { getDatabase: () => database }],
        [sourcePath('features/general-support/guest-labels'), { guestSupportLabels: {
          en: requireApp('./message-catalogs/general-support/guest/en.json'),
          sw: requireApp('./message-catalogs/general-support/guest/sw.json'),
        } }],
        [sourcePath('server/authentication/current-session'), { resolveCurrentSession: forbiddenAccount, recheckCurrentSession: forbiddenAccount }],
        [sourcePath('server/authentication/session-access'), { recheckSessionAccess: forbiddenAccount }],
        [sourcePath('server/staff-session/policy-selection'), { selectApplicationSessionPolicy: forbiddenAccount }],
        [sourcePath('server/staff-session/founder-evidence'), { hasRetainedFounderEvidence: forbiddenAccount }],
        [sourcePath('server/staff-workspace/access'), { membershipWriteLock: 'jambo-finance.staff-workspace-membership.v1', recheckWorkspaceMembership: forbiddenAccount }],
        [sourcePath('server/general-support/notifications'), {
          enqueueGeneralSupportNotice: () => assert.fail('Proof-only fixture must explicitly inject its notification boundary'),
          supportRequestLocale: headers => headers.get('x-jambo-finance-locale') === 'sw' ? 'sw' : 'en',
        }],
        [sourcePath('server/general-support/staff-notices'), {
          enqueueNewTicketMailboxNotice: async () => {},
          enqueueUnassignedRequesterReplyMailboxNotice: async () => {},
          recordAssignedRequesterReply: async () => {},
        }],
      ]);
      function load(filename) {
        if (replacements.has(filename)) return replacements.get(filename);
        if (modules.has(filename)) return modules.get(filename).exports;
        assert.ok(compiled.has(filename), `Unexpected proof fixture source ${filename}`);
        const entry = { exports: {} }; modules.set(filename, entry);
        new Function('module', 'exports', 'require', compiled.get(filename))(entry, entry.exports, specifier => {
          if (specifier === 'server-only') return {};
          if (specifier === '../../../message-catalogs/general-support/guest/en.json'
            || specifier === '../../../message-catalogs/general-support/guest/sw.json') {
            return requireApp(specifier.replace('../../../', './'));
          }
          return specifier.startsWith('.') ? load(path.resolve(path.dirname(filename), `${specifier}.ts`)) : requireApp(specifier);
        });
        return entry.exports;
      }
      const schema = load(sourcePath('database/general-support-access'));
      for (const statement of await generateMigration(generateDrizzleJson({}), generateDrizzleJson(schema))) await pool.query(statement);
      await pool.query('CREATE TABLE fixture_guest_code_intent(challenge_id uuid PRIMARY KEY,code text NOT NULL,purged boolean NOT NULL DEFAULT false)');
      const core = load(sourcePath('server/general-support/tickets'));
      const { createGuestRequestServices } = load(sourcePath('server/general-support/guest-requests'));
      const { sql } = requireApp('drizzle-orm');
      // This fixture proves proof issuance/consumption and domain atomicity. Its
      // synthetic intent table and explicit no-op notice callback are not the mail
      // package/worker; root's composed G1c suite proves that separate delivery path.
      const proofKey = 'synthetic-guest-proof-hmac-key-32-characters';
      const serviceOptions = { database, proofKey,
        enqueueProofCode: (tx, delivery) => tx.execute(sql`INSERT INTO fixture_guest_code_intent(challenge_id,code) VALUES(${delivery.challengeId},${delivery.code})`),
        consumeProofCode: (tx, challengeId) => tx.execute(sql`UPDATE fixture_guest_code_intent SET purged=true WHERE challenge_id=${challengeId}`),
        ticketServices: provider => core.createGeneralSupportServices({ guestProof: provider, notifications: async () => {} }),
      };
      const services = createGuestRequestServices(serviceOptions);
      let browserNumber = 0;
      const browser = () => ({ cookie: '', context: { origin: 'http://localhost:43001', clientAddress: `192.0.2.${++browserNumber}` } });
      async function call(operation, agent, input) {
        const result = await services[operation](new Headers({ cookie: agent.cookie, 'x-jambo-finance-locale': 'en' }), input, agent.context);
        if (result.cookie) agent.cookie = result.cookie.split(';')[0];
        return result.data;
      }
      const denied = (work, code) => assert.rejects(work, error => { assert.equal(error.body.code, code); return true; });
      async function issue(agent, recipient = `guest-${randomUUID()}@example.invalid`, ticketId) {
        await call('status', agent, {});
        const input = { email: recipient, requestId: randomUUID(), locale: 'en', ...(ticketId ? { ticketId } : {}) };
        const state = await call('challenge', agent, input);
        const code = (await pool.query('SELECT code FROM fixture_guest_code_intent WHERE challenge_id=$1', [state.challenge.id])).rows[0]?.code;
        return { input, state, code };
      }
      async function verify(agent, issued) {
        const input = { challengeId: issued.state.challenge.id, code: issued.code, requestId: randomUUID() };
        return { input, state: await call('verify', agent, input) };
      }
      const observe = work => Promise.resolve().then(work).then(value => ({ ok: true, value }), error => ({ ok: false, error }));
      async function blockedBy(pid) {
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          const result = await pool.query(`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
        AND usename=current_user AND pid<>pg_backend_pid() AND $1::int=ANY(pg_blocking_pids(pid)) ORDER BY pid`, [pid]);
          if (result.rows[0]) return result.rows[0].pid;
          await delay(5);
        }
        assert.fail('Expected actual proof/ticket lock wait');
      }
      async function crossDatabaseDeadline(expiresAt) {
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          if ((await pool.query('SELECT clock_timestamp()>$1::timestamptz AS expired', [expiresAt])).rows[0].expired) return;
          await delay(5);
        }
        assert.fail('Expected the bounded fixture deadline to pass on the database clock');
      }

      await t.test('status is stateless, proof email precedes ticket content, exact redemption/creation retry is stable', async () => {
        const agent = browser(), initial = await call('status', agent, {});
        assert.equal(initial.state, 'required'); assert.equal(initial.binding, null);
        assert.equal((await pool.query('SELECT count(*)::int AS count FROM general_support_guest_access')).rows[0].count, 0);
        const issued = await issue(agent);
        assert.match(issued.code, /^[0-9]{6}$/); assert.equal(issued.state.ticketCreated, false);
        assert.equal((await pool.query('SELECT count(*)::int AS count FROM general_support_ticket')).rows[0].count, 0);
        assert.deepEqual((await call('challenge', agent, issued.input)).challenge, issued.state.challenge);
        const verified = await verify(agent, issued);
        assert.equal(verified.state.state, 'active'); assert.equal(verified.state.ticketCreated, false);
        const replay = await call('verify', agent, verified.input);
        assert.deepEqual(replay.binding, verified.state.binding);
        await denied(() => call('verify', agent, { ...verified.input, requestId: randomUUID() }), 'GENERAL_GUEST_CODE_INVALID');
        assert.equal((await pool.query('SELECT purged FROM fixture_guest_code_intent WHERE challenge_id=$1', [issued.state.challenge.id])).rows[0].purged, true);
        const input = { subject: 'Synthetic guest question', body: 'Initial public text', requestId: randomUUID(), expectedBinding: verified.state.binding };
        const created = await call('create', agent, input), retried = await call('create', agent, input);
        assert.equal(created.ticketCreated, true); assert.equal(created.ticketId, verified.state.binding.ticketId);
        assert.equal(retried.eventId, created.eventId); assert.equal(retried.message.id, created.message.id);
        const view = await call('read', agent, { ticketId: created.ticketId });
        assert.equal(view.ticket.issue, undefined);
        const serialized = JSON.stringify(view);
        for (const forbidden of ['viewerUserId', 'viewerSessionId', 'guestId', 'proofId', 'userId', 'codeDigest', 'browserDigest']) assert.ok(!serialized.includes(`"${forbidden}"`));
      });
      await t.test('a verified guest returns to the same marked request after fresh proof without changing its history', async () => {
        const original = browser(), first = await issue(original), verified = await verify(original, first);
        const subject = requireApp('./message-catalogs/general-support/guest/en.json').lostAuthenticator;
        const input = { expectedBinding: verified.state.binding, requestId: randomUUID(), subject,
          issue: 'lostAuthenticator', category: 'lostAuthenticator', body: 'Edited request for help' };
        await denied(() => call('create', original, { ...input, subject: 'Different topic' }), 'GENERAL_GUEST_INVALID_INPUT');
        const { ticketId, eventId } = await call('create', original, input);
        assert.equal((await call('create', original, input)).eventId, eventId);
        const before = await call('read', original, { ticketId });
        assert.equal(before.ticket.issue, 'lostAuthenticator');
        assert.equal(before.ticket.status, 'open');
        assert.equal(before.messages.length, 1);
        assert.equal(before.messages[0].body, input.body);
        const returning = browser(), challenge = await issue(returning, first.input.email, ticketId);
        assert.equal('ticket' in await call('status', returning, { ticketId, includeThread: true }), false);
        await verify(returning, challenge);
        const after = await call('status', returning, { ticketId, includeThread: true });
        assert.deepEqual(after.ticket, before.ticket);
        assert.deepEqual(after.messages, before.messages);
      });
      await t.test('thread status returns one bounded page for the exact current browser ticket', async () => {
        const agent = browser(), issued = await issue(agent);
        const pending = await call('status', agent, { ticketId: randomUUID(), includeThread: true });
        assert.equal(pending.state, 'challenge');
        assert.equal('ticket' in pending, false);
        await denied(() => call('status', agent, { includeThread: true }), 'GENERAL_GUEST_INVALID_INPUT');
        await denied(() => call('status', agent, { ticketId: randomUUID(), challengeRequestId: issued.input.requestId, includeThread: true }),
          'GENERAL_GUEST_INVALID_INPUT');
        const verified = await verify(agent, issued), ticketId = verified.state.binding.ticketId;
        const input = { ticketId, includeThread: true };
        const reserved = await call('status', agent, input);
        assert.equal(reserved.state, 'active');
        assert.equal(reserved.ticketCreated, false);
        assert.equal('ticket' in reserved, false);

        await call('create', agent, { subject: 'Exact browser ticket', body: 'Initial message', requestId: randomUUID(),
          expectedBinding: verified.state.binding });
        await pool.query(`INSERT INTO general_support_message(ticket_id,message_number,request_id,body,author_guest_id,author_role)
      SELECT t.id, n, gen_random_uuid(), 'Synthetic history', t.requester_guest_id, 'guest'
      FROM general_support_ticket t CROSS JOIN generate_series(2,26) n WHERE t.id=$1`, [ticketId]);
        const view = await call('status', agent, input);
        const normal = await call('read', agent, { ticketId });
        assert.deepEqual({ ...view, serverNow: normal.serverNow }, normal);
        assert.equal(view.messages.length, 25);
        assert.equal(view.nextAfter, '25');
        assert.deepEqual(view.binding, verified.state.binding);
        assert.equal('ticket' in await call('status', agent, { ticketId }), false);

        const other = browser();
        const anonymous = await call('status', other, input);
        assert.equal(anonymous.state, 'required');
        assert.equal('ticket' in anonymous, false);
        const otherProof = await verify(other, await issue(other));
        const otherTicket = await call('create', other, { subject: 'Different browser ticket', body: 'Separate message',
          requestId: randomUUID(), expectedBinding: otherProof.state.binding });
        const mismatch = await call('status', agent, { ticketId: otherTicket.ticketId, includeThread: true });
        const unknown = await call('status', agent, { ticketId: randomUUID(), includeThread: true });
        assert.deepEqual({ ...mismatch, serverNow: unknown.serverNow }, unknown);
        assert.deepEqual(mismatch.binding, verified.state.binding);
        assert.equal('ticket' in mismatch, false);
        assert.equal('messages' in mismatch, false);
      });
      await t.test('thread status conceals expired proof both after locking the ticket and after reading the page', async () => {
        for (const wait of ['ticket', 'page']) {
          const agent = browser(), verified = await verify(agent, await issue(agent));
          const { ticketId } = await call('create', agent, { subject: 'Proof deadline while reading', body: 'Private guest body',
            requestId: randomUUID(), expectedBinding: verified.state.binding });
          const connection = await pool.connect();
          let opening;
          try {
            await connection.query('BEGIN');
            if (wait === 'ticket') await connection.query('SELECT id FROM general_support_ticket WHERE id=$1 FOR UPDATE', [ticketId]);
            else await connection.query('LOCK TABLE general_support_message IN ACCESS EXCLUSIVE MODE');
            const { rows: [{ expires_at: expiresAt }] } = await pool.query(`UPDATE general_support_guest_access
          SET expires_at=clock_timestamp()+interval '3 seconds' WHERE viewer_id=$1 RETURNING expires_at`, [verified.state.binding.viewerId]);
            opening = observe(() => call('status', agent, { ticketId, includeThread: true }));
            await blockedBy(connection.processID);
            assert.equal((await pool.query('SELECT clock_timestamp()<$1::timestamptz AS valid', [expiresAt])).rows[0].valid, true);
            await crossDatabaseDeadline(expiresAt);
            await connection.query('COMMIT');
            const result = await opening;
            assert.equal(result.ok, true);
            assert.equal(result.value.state, 'required');
            assert.equal(result.value.binding, null);
            assert.equal('ticket' in result.value, false);
            assert.equal('messages' in result.value, false);
          } finally {
            try { await connection.query('ROLLBACK'); }
            finally { connection.release(); await Promise.allSettled([opening].filter(Boolean)); }
          }
        }
      });
      await t.test('other browser redemption fails and independent verified browsers remain valid', async () => {
        const first = browser(), recipient = `multi-${randomUUID()}@example.invalid`, issued = await issue(first, recipient), verified = await verify(first, issued);
        const created = await call('create', first, { subject: 'Two browsers', body: 'Initial', requestId: randomUUID(), expectedBinding: verified.state.binding });
        const other = browser(), otherIssue = await issue(other, recipient, created.ticketId);
        await denied(() => call('verify', other, { challengeId: issued.state.challenge.id, code: issued.code, requestId: randomUUID() }), 'GENERAL_GUEST_CHALLENGE_CHANGED');
        const secondProof = await verify(other, otherIssue);
        assert.equal((await call('read', first, { ticketId: created.ticketId })).ticket.id, created.ticketId);
        await call('close', first, { expectedBinding: verified.state.binding, requestId: randomUUID() });
        assert.equal((await call('read', other, { ticketId: created.ticketId })).ticket.id, created.ticketId);
        await denied(() => call('reply', other, { ticketId: created.ticketId, body: 'Stale context', requestId: randomUUID(),
          expectedBinding: verified.state.binding }), 'GENERAL_GUEST_CONTEXT_CHANGED');
        assert.notEqual(secondProof.state.binding.viewerId, verified.state.binding.viewerId);
      });
      await t.test('five wrong guesses persist, resends rotate codes, and expired codes never redeem', async () => {
        const agent = browser(), issued = await issue(agent), wrong = issued.code === '000000' ? '999999' : '000000';
        for (let attempt = 1; attempt <= 5; attempt++) await denied(() => call('verify', agent, {
          challengeId: issued.state.challenge.id, code: wrong, requestId: randomUUID(),
        }), attempt === 5 ? 'GENERAL_GUEST_CODE_EXHAUSTED' : 'GENERAL_GUEST_CODE_INVALID');
        assert.equal((await pool.query('SELECT attempts FROM general_support_guest_challenge WHERE id=$1', [issued.state.challenge.id])).rows[0].attempts, 5);
        await denied(() => call('verify', agent, { challengeId: issued.state.challenge.id, code: issued.code, requestId: randomUUID() }), 'GENERAL_GUEST_CODE_EXHAUSTED');
        await pool.query("UPDATE general_support_guest_challenge SET created_at=clock_timestamp()-interval '61 seconds',expires_at=clock_timestamp()+interval '8 minutes' WHERE id=$1", [issued.state.challenge.id]);
        const next = await call('challenge', agent, { ...issued.input, requestId: randomUUID() });
        assert.notEqual(next.challenge.id, issued.state.challenge.id);
        await denied(() => call('verify', agent, { challengeId: issued.state.challenge.id, code: issued.code, requestId: randomUUID() }), 'GENERAL_GUEST_CHALLENGE_CHANGED');
        await pool.query("UPDATE general_support_guest_challenge SET created_at=clock_timestamp()-interval '11 minutes',expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [next.challenge.id]);
        const latest = (await pool.query('SELECT code FROM fixture_guest_code_intent WHERE challenge_id=$1', [next.challenge.id])).rows[0].code;
        await denied(() => call('verify', agent, { challengeId: next.challenge.id, code: latest, requestId: randomUUID() }), 'GENERAL_GUEST_CODE_EXPIRED');
      });
      await t.test('native account tickets and unknown references remain neutral with no account verification writes', async () => {
        const id = randomUUID(), recipient = `native-${randomUUID()}@example.invalid`;
        await pool.query('INSERT INTO "user"(id,name,email,email_verified) VALUES($1,$2,$3,false)', [id, 'Synthetic native requester', recipient]);
        const ticket = (await pool.query(`INSERT INTO general_support_ticket(requester_user_id,requester_email,subject,creation_request_id)
      VALUES($1,$2,'Synthetic native case',$3) RETURNING id`, [id, recipient, randomUUID()])).rows[0];
        for (const target of [ticket.id, randomUUID()]) {
          const agent = browser(), issued = await issue(agent, recipient, target);
          assert.equal(issued.state.state, 'challenge'); assert.equal(issued.state.binding, null); assert.equal(issued.code, undefined);
          await denied(() => call('verify', agent, { challengeId: issued.state.challenge.id, code: '000000', requestId: randomUUID() }), 'GENERAL_GUEST_CODE_INVALID');
        }
        assert.equal((await pool.query('SELECT email_verified FROM "user" WHERE id=$1', [id])).rows[0].email_verified, false);
        assert.equal((await pool.query('SELECT count(*)::int AS count FROM session')).rows[0].count, 0);
      });
      await t.test('expired proof status and explicit close bootstrap fresh contexts without retaining stale write authority', async () => {
        const agent = browser(), issued = await issue(agent), verified = await verify(agent, issued);
        const oldCookie = agent.cookie;
        await pool.query(`WITH clock AS MATERIALIZED(SELECT clock_timestamp() AS now)
      UPDATE general_support_guest_access SET created_at=clock.now-interval '32 minutes',
      verified_at=clock.now-interval '31 minutes',updated_at=clock.now-interval '31 minutes',
      expires_at=clock.now-interval '1 minute' FROM clock WHERE viewer_id=$1`, [verified.state.binding.viewerId]);
        const expired = await call('status', agent, {}); assert.equal(expired.state, 'required'); assert.notEqual(agent.cookie, oldCookie);
        const fresh = await issue(agent), current = await verify(agent, fresh);
        await denied(() => call('close', agent, { expectedBinding: verified.state.binding, requestId: randomUUID() }), 'GENERAL_GUEST_CONTEXT_CHANGED');
        await call('close', agent, { expectedBinding: current.state.binding, requestId: randomUUID() });
        assert.equal((await call('close', agent, { expectedBinding: current.state.binding, requestId: randomUUID() })).state, 'required');
        await call('status', agent, {});
        assert.equal((await call('challenge', agent, { email: `after-close-${randomUUID()}@example.invalid`, requestId: randomUUID(), locale: 'en' })).state, 'challenge');
      });
      await t.test('durable intent or consumption failure rolls back proof authority and defensive state', async () => {
        const agent = browser(); await call('status', agent, {});
        const before = (await pool.query('SELECT count(*)::int AS count FROM general_support_guest_access')).rows[0].count;
        const unavailable = createGuestRequestServices({ ...serviceOptions, enqueueProofCode: async () => { throw new Error('Synthetic intent failure'); } });
        await denied(() => unavailable.challenge(new Headers({ cookie: agent.cookie }), { email: `failure-${randomUUID()}@example.invalid`,
          locale: 'en', requestId: randomUUID() }, agent.context), 'GENERAL_GUEST_UNAVAILABLE');
        assert.equal((await pool.query('SELECT count(*)::int AS count FROM general_support_guest_access')).rows[0].count, before);
        const issued = await issue(agent), input = { challengeId: issued.state.challenge.id, code: issued.code, requestId: randomUUID() };
        const unpurgeable = createGuestRequestServices({ ...serviceOptions, consumeProofCode: async () => { throw new Error('Synthetic purge failure'); } });
        await denied(() => unpurgeable.verify(new Headers({ cookie: agent.cookie }), input, agent.context), 'GENERAL_GUEST_UNAVAILABLE');
        const row = (await pool.query('SELECT a.state,c.consumed_at FROM general_support_guest_access a JOIN general_support_guest_challenge c ON c.access_id=a.id WHERE c.id=$1', [input.challengeId])).rows[0];
        assert.equal(row.state, 'pending'); assert.equal(row.consumed_at, null);
        assert.equal((await call('verify', agent, input)).state, 'active');
      });
      await t.test('persisted recipient/client/global budgets reject before another reservation or email intent', async () => {
        const recipient = `budget-${randomUUID()}@example.invalid`;
        for (let count = 0; count < 3; count++) await issue(browser(), recipient);
        const blocked = browser(); await call('status', blocked, {});
        await denied(() => call('challenge', blocked, { email: recipient, locale: 'en', requestId: randomUUID() }), 'GENERAL_GUEST_RATE_LIMITED');
        const { proofHmac } = load(sourcePath('server/general-support/guest-proof'));
        for (const [scope, value, maximum] of [['client', blocked.context.clientAddress, 20], ['global', 'global', 200]]) {
          const key = proofHmac(proofKey, 'budget', `challenge:${scope}:${value}`);
          await pool.query(`INSERT INTO general_support_guest_budget(key,count) VALUES($1,$2)
        ON CONFLICT(key) DO UPDATE SET count=EXCLUDED.count,window_started_at=clock_timestamp()`, [key, maximum]);
          const before = (await pool.query('SELECT key,count,window_started_at FROM general_support_guest_budget ORDER BY key')).rows;
          await denied(() => call('challenge', blocked, { email: `other-${randomUUID()}@example.invalid`, locale: 'en', requestId: randomUUID() }), 'GENERAL_GUEST_RATE_LIMITED');
          assert.deepEqual((await pool.query('SELECT key,count,window_started_at FROM general_support_guest_budget ORDER BY key')).rows, before,
            'A capped bucket must roll back the other increments and any new keys');
          await pool.query('UPDATE general_support_guest_budget SET count=0 WHERE key=$1', [key]);
        }
      });
      await t.test('proof close winning actual ticket lock denies the queued reply with no partial history', async () => {
        const agent = browser(), issued = await issue(agent), verified = await verify(agent, issued);
        const created = await call('create', agent, { subject: 'Proof race', body: 'Initial', requestId: randomUUID(), expectedBinding: verified.state.binding });
        const connection = await pool.connect(); let close, reply;
        try {
          await connection.query('BEGIN'); await connection.query('SELECT id FROM general_support_ticket WHERE id=$1 FOR UPDATE', [created.ticketId]);
          close = observe(() => call('close', agent, { expectedBinding: verified.state.binding, requestId: randomUUID() }));
          const closePid = await blockedBy(connection.processID);
          reply = observe(() => call('reply', agent, { ticketId: created.ticketId, body: 'Must not save', requestId: randomUUID(), expectedBinding: verified.state.binding }));
          await blockedBy(closePid); await connection.query('COMMIT');
          assert.equal((await close).ok, true); const deniedReply = await reply;
          assert.equal(deniedReply.ok, false); assert.equal(deniedReply.error.body.code, 'GENERAL_GUEST_ACCESS_REQUIRED');
        } finally {
          try { await connection.query('ROLLBACK'); }
          finally { connection.release(); await Promise.allSettled([close, reply].filter(Boolean)); }
        }
        const state = (await pool.query(`SELECT revision,last_message_number,
      (SELECT count(*)::int FROM general_support_message WHERE ticket_id=$1) AS messages,
      (SELECT count(*)::int FROM general_support_event WHERE ticket_id=$1) AS events FROM general_support_ticket WHERE id=$1`, [created.ticketId])).rows[0];
        assert.deepEqual(state, { revision: 1, last_message_number: '1', messages: 1, events: 1 });
      });
      await t.test('initially valid code expiring during an observed consumption wait rolls back redemption and purge', async () => {
        const agent = browser(), issued = await issue(agent), connection = await pool.connect();
        let verification;
        try {
          await connection.query('BEGIN');
          await connection.query('SELECT challenge_id FROM fixture_guest_code_intent WHERE challenge_id=$1 FOR UPDATE', [issued.state.challenge.id]);
          const expiresAt = (await pool.query(`WITH clock AS MATERIALIZED(SELECT clock_timestamp() AS now)
        UPDATE general_support_guest_challenge SET created_at=clock.now-interval '8 minutes',
        expires_at=clock.now+interval '3 seconds' FROM clock WHERE id=$1 RETURNING expires_at`, [issued.state.challenge.id])).rows[0].expires_at;
          verification = observe(() => call('verify', agent, { challengeId: issued.state.challenge.id, code: issued.code, requestId: randomUUID() }));
          await blockedBy(connection.processID);
          assert.equal((await pool.query('SELECT clock_timestamp()<$1::timestamptz AS valid', [expiresAt])).rows[0].valid, true,
            'The code is still valid after its actual consumption UPDATE has blocked');
          await crossDatabaseDeadline(expiresAt);
          await connection.query('COMMIT');
          const result = await verification; assert.equal(result.ok, false); assert.equal(result.error.body.code, 'GENERAL_GUEST_CODE_EXPIRED');
        } finally {
          try { await connection.query('ROLLBACK'); }
          finally { connection.release(); await Promise.allSettled([verification].filter(Boolean)); }
        }
        const state = (await pool.query(`SELECT a.state,a.revision,a.verified_at,a.expires_at,c.consumed_at,
      c.verified_request_id,c.verified_request_digest,c.attempts,i.purged
      FROM general_support_guest_access a JOIN general_support_guest_challenge c ON c.access_id=a.id
      JOIN fixture_guest_code_intent i ON i.challenge_id=c.id WHERE c.id=$1`, [issued.state.challenge.id])).rows[0];
        assert.deepEqual(state, { state: 'pending', revision: 1, verified_at: null, expires_at: null, consumed_at: null,
          verified_request_id: null, verified_request_digest: null, attempts: 0, purged: false });
      });
      await t.test('initially valid proof expiring during an observed protected-operation wait rolls back all ticket history', async () => {
        const agent = browser(), issued = await issue(agent), verified = await verify(agent, issued), connection = await pool.connect();
        // The proof-only fixture deliberately blocks its synthetic notification
        // boundary after the real core has inserted ticket/message/event rows. The
        // separate composed suite proves the production queue producer itself.
        const waiting = createGuestRequestServices({ ...serviceOptions,
          ticketServices: provider => core.createGeneralSupportServices({ guestProof: provider,
            notifications: context => context.transaction.execute(sql`SELECT challenge_id FROM fixture_guest_code_intent
          WHERE challenge_id=${issued.state.challenge.id} FOR UPDATE`),
          }),
        });
        let creation;
        try {
          await connection.query('BEGIN');
          await connection.query('SELECT challenge_id FROM fixture_guest_code_intent WHERE challenge_id=$1 FOR UPDATE', [issued.state.challenge.id]);
          const expiresAt = (await pool.query(`UPDATE general_support_guest_access SET expires_at=clock_timestamp()+interval '3 seconds'
        WHERE viewer_id=$1 RETURNING expires_at`, [verified.state.binding.viewerId])).rows[0].expires_at;
          const expectedBinding = { ...verified.state.binding, expiresAt: expiresAt.toISOString() };
          creation = observe(() => waiting.create(new Headers({ cookie: agent.cookie }), { subject: 'Must roll back after expiry',
            body: 'Synthetic protected content', requestId: randomUUID(), expectedBinding }, agent.context));
          await blockedBy(connection.processID);
          assert.equal((await pool.query('SELECT clock_timestamp()<$1::timestamptz AS valid', [expiresAt])).rows[0].valid, true,
            'The proof is still valid after the real protected creation reaches its blocked notification boundary');
          await crossDatabaseDeadline(expiresAt);
          await connection.query('COMMIT');
          const result = await creation; assert.equal(result.ok, false); assert.equal(result.error.body.code, 'GENERAL_GUEST_ACCESS_REQUIRED');
        } finally {
          try { await connection.query('ROLLBACK'); }
          finally { connection.release(); await Promise.allSettled([creation].filter(Boolean)); }
        }
        const state = (await pool.query(`SELECT
      (SELECT count(*)::int FROM general_support_ticket WHERE id=$1) AS tickets,
      (SELECT count(*)::int FROM general_support_message WHERE ticket_id=$1) AS messages,
      (SELECT count(*)::int FROM general_support_event WHERE ticket_id=$1) AS events`, [verified.state.binding.ticketId])).rows[0];
        assert.deepEqual(state, { tickets: 0, messages: 0, events: 0 });
        assert.equal((await pool.query('SELECT purged FROM fixture_guest_code_intent WHERE challenge_id=$1', [issued.state.challenge.id])).rows[0].purged, true,
          'A later ticket failure does not undo an earlier successful code consumption');
      });
    });
  });

  describe('Base schema', () => {
    test('general-support integrity in a disposable PostgreSQL cluster', { timeout: 120000 }, async (t) => {
      const fixture = await createGeneralSupportFixture();
      t.after(() => fixture.close());
      const { pool } = fixture;
      t.diagnostic(`Private socket fixture: ${fixture.directory}; ${fixture.statementCount} in-memory DDL statements`);

      const admin = 'general-support-fixture-admin';
      const staff = 'general-support-fixture-staff';
      const otherStaff = 'general-support-fixture-other-staff';
      const requester = 'general-support-fixture-requester';
      const otherRequester = 'general-support-fixture-other-requester';
      const closedStaff = 'general-support-fixture-closed-staff';
      const caseOnlyStaff = 'general-support-fixture-case-only';

      function identifier(value) {
        assert.match(value, /^[a-z_]+$/);
        return `"${value}"`;
      }
      async function insert(table, fields) {
        const columns = Object.keys(fields);
        const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
        const result = await pool.query(
          `INSERT INTO ${identifier(table)} (${columns.map(identifier).join(', ')}) VALUES (${placeholders}) RETURNING *`,
          Object.values(fields),
        );
        return result.rows[0];
      }
      async function update(table, key, value, fields) {
        const entries = Object.entries(fields);
        return pool.query(
          `UPDATE ${identifier(table)} SET ${entries.map(([column], i) => `${identifier(column)} = $${i + 1}`).join(', ')} WHERE ${identifier(key)} = $${entries.length + 1}`,
          [...entries.map(([, field]) => field), value],
        );
      }
      async function rejected(operation, code, constraint) {
        await assert.rejects(operation, (error) => {
          if (Array.isArray(code)) assert.ok(code.includes(error.code), error.message);
          else assert.equal(error.code, code, error.message);
          if (constraint) assert.equal(error.constraint, constraint, error.message);
          return true;
        });
      }
      function ticket(fields = {}) {
        return insert('general_support_ticket', {
          requester_user_id: requester, requester_email: 'requester@example.invalid',
          subject: 'Synthetic technical question', creation_request_id: randomUUID(), ...fields,
        });
      }
      function guestTicket(fields = {}) {
        return ticket({ requester_user_id: null, requester_guest_id: randomUUID(), ...fields });
      }
      function message(ticketId, fields = {}) {
        return insert('general_support_message', {
          ticket_id: ticketId, message_number: 1, author_user_id: requester,
          author_role: fields.author_user_id === null && fields.author_guest_id ? 'guest' : 'requester',
          request_id: randomUUID(), body: 'Synthetic public message', ...fields,
        });
      }
      function event(ticketId, messageId, fields = {}) {
        return insert('general_support_event', {
          ticket_id: ticketId, actor_kind: 'user', actor_user_id: admin,
          actor_session_id: 'synthetic-session-correlation', request_id: randomUUID(),
          action: 'ticket.created', revision: 1, message_id: messageId, ...fields,
        });
      }
      function guestEvent(row, messageId, fields = {}) {
        return event(row.id, messageId, {
          actor_kind: 'guest', actor_user_id: null, actor_session_id: null,
          actor_guest_id: row.requester_guest_id, actor_proof_id: randomUUID(), ...fields,
        });
      }
      async function thread(ticketFields = {}, messageFields = {}) {
        const row = await ticket(ticketFields);
        return { ticket: row, message: await message(row.id, messageFields) };
      }

      // Every identity is synthetic; this fixture reads no existing application data.
      for (const id of [admin, staff, otherStaff, requester, otherRequester, closedStaff, caseOnlyStaff]) {
        await insert('user', { id, name: id, email: `${id}@example.invalid` });
      }
      for (const id of [admin, staff, otherStaff]) {
        await insert('staff_workspace_membership', { user_id: id, role: id === admin ? 'admin' : 'staff', state: 'active' });
      }
      for (const id of [staff, otherStaff]) {
        await insert('general_support_staff_access', { user_id: id, status: 'active', membership_revision: 1 });
      }

      await t.test('general eligibility defaults closed and does not follow case support eligibility', async () => {
        const closed = await insert('general_support_staff_access', { user_id: closedStaff, membership_revision: 1 });
        assert.equal(closed.status, 'suspended');
        assert.equal(closed.membership_revision, 1);
        assert.equal(Object.hasOwn(closed, 'kind'), false, 'No independent founder/Admin promotion flag');
        assert.equal(closed.revision, 1);
        await insert('staff_access', {
          user_id: caseOnlyStaff, status: 'active', can_handle_support: true, can_manage_support: true,
        });
        const absent = await pool.query('SELECT * FROM general_support_staff_access WHERE user_id = $1', [caseOnlyStaff]);
        assert.equal(absent.rowCount, 0);
        await rejected(() => insert('general_support_staff_access', { user_id: caseOnlyStaff }), '23502');
        await rejected(() => insert('general_support_staff_access', { user_id: 'missing-synthetic-user', membership_revision: 1 }), '23503');
        for (const [fields, constraint] of [
          [{ status: 'pending' }, 'general_support_staff_status_ck'],
          [{ membership_revision: 0 }, 'general_support_staff_membership_revision_ck'],
          [{ revision: 0 }, 'general_support_staff_revision_ck'],
          [{ created_at: 'infinity' }, 'general_support_staff_time_ck'],
        ]) await rejected(() => update('general_support_staff_access', 'user_id', closedStaff, fields), '23514', constraint);
      });

      await t.test('requester identities are exclusive and retry identities do not merge requesters', async () => {
        await rejected(() => ticket({ requester_user_id: null }), '23514', 'general_support_ticket_requester_ck');
        await rejected(() => ticket({ requester_guest_id: randomUUID() }), '23514', 'general_support_ticket_requester_ck');
        await rejected(() => ticket({ requester_user_id: 'missing-synthetic-user' }), '23503');
        const original = await ticket();
        assert.equal(original.status, 'open');
        assert.equal(original.revision, 1);
        assert.equal(original.last_message_number, '0');
        await rejected(() => ticket({ creation_request_id: original.creation_request_id }),
          '23505', 'general_support_ticket_user_request_uq');
        await ticket({ requester_user_id: otherRequester, creation_request_id: original.creation_request_id });
        const guest = await guestTicket();
        await rejected(() => guestTicket({ requester_guest_id: guest.requester_guest_id }),
          '23505', 'general_support_ticket_guest_uq');
        await guestTicket({ creation_request_id: guest.creation_request_id });
      });

      await t.test('contact and subject limits count UTF-8 bytes and reject control-bearing contacts', async () => {
        for (const requesterEmail of ['', ' \t\n', 'x'.repeat(321), 'é'.repeat(161),
          'synthetic\n@example.invalid', 'synthetic\t@example.invalid', 'synthetic\u0001@example.invalid']) {
          await rejected(() => ticket({ requester_email: requesterEmail }), '23514', 'general_support_ticket_email_ck');
        }
        for (const subject of ['', ' \t\n', 'x'.repeat(513), 'é'.repeat(257)]) {
          await rejected(() => ticket({ subject }), '23514', 'general_support_ticket_subject_ck');
        }
        const ascii = await ticket({ requester_email: 'x'.repeat(320), subject: 'x'.repeat(512) });
        const unicode = await ticket({ requester_email: 'é'.repeat(160), subject: 'é'.repeat(256) });
        assert.equal(Buffer.byteLength(ascii.requester_email), 320);
        assert.equal(Buffer.byteLength(unicode.requester_email), 320);
        assert.equal(Buffer.byteLength(unicode.subject), 512);
        // This proves storage bounds; service contact verification is separate.
      });

      await t.test('assignments preserve role and both approval and membership generations', async () => {
        for (const fields of [
          { assignee_user_id: staff }, { assignee_staff_revision: 1 },
          { assignee_user_id: staff, assignee_role: 'staff', assignee_staff_revision: 1 },
          { assignee_user_id: staff, assignee_role: null, assignee_staff_revision: 1, assignee_membership_revision: 1 },
          { assignee_user_id: staff, assignee_role: 'founder', assignee_staff_revision: 1, assignee_membership_revision: 1 },
          { assignee_user_id: staff, assignee_role: 'staff', assignee_staff_revision: 0, assignee_membership_revision: 1 },
          { assignee_user_id: staff, assignee_role: 'staff', assignee_staff_revision: 1, assignee_membership_revision: 0 },
        ]) await rejected(() => ticket(fields), '23514', 'general_support_ticket_assignee_ck');
        const assignment = { assignee_user_id: staff, assignee_role: 'staff', assignee_staff_revision: 1,
          assignee_membership_revision: 1 };
        await rejected(() => ticket({ ...assignment, assignee_user_id: 'missing-synthetic-user' }),
          '23503', 'general_support_ticket_assignee_fk');
        const row = await ticket(assignment);
        assert.equal(row.assignee_user_id, staff);
        assert.equal(row.assignee_role, 'staff');
        assert.equal(row.assignee_staff_revision, 1);
        assert.equal(row.assignee_membership_revision, 1);
        const adminAssignment = await ticket({ ...assignment, assignee_user_id: admin, assignee_role: 'admin' });
        assert.equal(adminAssignment.assignee_role, 'admin');
        assert.equal((await pool.query('SELECT * FROM general_support_staff_access WHERE user_id=$1', [admin])).rowCount, 0);
        // Admin authority comes from current Workspace evidence, not a duplicate GS row.
        // Current membership, ordinary approval and actor authority are service checks.
      });

      await t.test('resolution metadata agrees with state and counters remain bounded', async () => {
        for (const fields of [
          { resolved_by_user_id: admin }, { resolved_at: '2026-11-08T00:00:00Z' },
          { status: 'resolved' }, { status: 'resolved', resolved_by_user_id: admin },
          { status: 'resolved', resolved_at: '2026-11-08T00:00:00Z' },
        ]) await rejected(() => ticket(fields), '23514', 'general_support_ticket_resolution_ck');
        await rejected(() => ticket({ status: 'closed' }), '23514');
        await rejected(() => ticket({ revision: 0 }), '23514', 'general_support_ticket_revision_ck');
        await rejected(() => ticket({ last_message_number: -1 }), '23514', 'general_support_ticket_message_number_ck');
        const resolved = await ticket({ status: 'resolved', resolved_by_user_id: admin,
          resolved_at: '2026-11-08T00:00:00Z' });
        await update('general_support_ticket', 'id', resolved.id, {
          status: 'open', resolved_by_user_id: null, resolved_at: null, revision: 2,
        });
        const { rows: [reopened] } = await pool.query('SELECT * FROM general_support_ticket WHERE id = $1', [resolved.id]);
        assert.equal(reopened.status, 'open');
        assert.equal(reopened.resolved_at, null);
        for (const fields of [{ created_at: 'infinity' }, { updated_at: '-infinity' },
          { status: 'resolved', resolved_by_user_id: admin, resolved_at: 'infinity' }]) {
          await rejected(() => ticket(fields), '23514', 'general_support_ticket_time_ck');
        }
      });

      await t.test('message authors are truthful and guest identities cannot cross tickets', async () => {
        const own = await guestTicket();
        const other = await guestTicket();
        await message(own.id, { author_user_id: null, author_guest_id: own.requester_guest_id });
        await rejected(() => message(other.id, { author_user_id: null }), '23514', 'general_support_message_author_ck');
        await rejected(() => message(other.id, { author_guest_id: other.requester_guest_id }),
          '23514', 'general_support_message_author_ck');
        await rejected(() => message(other.id, { author_user_id: null, author_guest_id: own.requester_guest_id }),
          '23503', 'general_support_message_guest_fk');
        await rejected(() => message(other.id, { author_user_id: 'missing-synthetic-user' }), '23503');
        await rejected(() => message(randomUUID()), '23503');
        await rejected(async () => message((await ticket()).id, { author_role: null }), '23502');
        await rejected(async () => message((await ticket()).id, { author_role: 'guest' }), '23514', 'general_support_message_author_ck');
        await rejected(() => message(other.id, { author_user_id: null, author_guest_id: other.requester_guest_id,
          author_role: 'staff' }), '23514', 'general_support_message_author_ck');
      });

      await t.test('message ordering and retry identities are independent for users and guests', async () => {
        const row = await ticket();
        const first = await message(row.id);
        await rejected(() => message(row.id), '23505', 'general_support_message_number_uq');
        await rejected(() => message(row.id, { message_number: 2, request_id: first.request_id }),
          '23505', 'general_support_message_user_request_uq');
        await message(row.id, { message_number: 2, author_user_id: otherRequester, request_id: first.request_id });
        const guest = await guestTicket();
        const firstGuest = await message(guest.id, { author_user_id: null, author_guest_id: guest.requester_guest_id });
        await rejected(() => message(guest.id, { message_number: 2, author_user_id: null,
          author_guest_id: guest.requester_guest_id, request_id: firstGuest.request_id }),
        '23505', 'general_support_message_guest_request_uq');
        await rejected(async () => message((await ticket()).id, { message_number: 0 }),
          '23514', 'general_support_message_number_ck');
        const number = '9007199254740993';
        const large = await ticket({ last_message_number: number });
        const largeMessage = await message(large.id, { message_number: number });
        assert.equal(large.last_message_number, number);
        assert.equal(largeMessage.message_number, number);
      });

      await t.test('public message bodies enforce nonblank UTF-8 limits', async () => {
        for (const body of ['', ' \t\n', 'x'.repeat(32769), 'é'.repeat(16385)]) {
          await rejected(async () => message((await ticket()).id, { body }),
            '23514', 'general_support_message_body_ck');
        }
        const ascii = await message((await ticket()).id, { body: 'x'.repeat(32768) });
        const unicode = await message((await ticket()).id, { body: 'é'.repeat(16384) });
        assert.equal(Buffer.byteLength(ascii.body), 32768);
        assert.equal(Buffer.byteLength(unicode.body), 32768);
        await rejected(async () => message((await ticket()).id, { created_at: 'infinity' }),
          '23514', 'general_support_message_time_ck');
      });

      await t.test('event actors distinguish current user correlations from ticket-scoped guest proof', async () => {
        const current = await thread();
        for (const fields of [
          { actor_user_id: null }, { actor_session_id: null }, { actor_session_id: ' \t\n' },
          { actor_guest_id: randomUUID() }, { actor_proof_id: randomUUID() },
          { actor_kind: 'guest', actor_user_id: null, actor_session_id: null },
        ]) await rejected(() => event(current.ticket.id, current.message.id, fields),
          '23514', 'general_support_event_actor_ck');
        await rejected(() => event(current.ticket.id, current.message.id, { actor_kind: 'bootstrap' }), '23514');
        await rejected(() => event(current.ticket.id, current.message.id, { actor_user_id: 'missing-synthetic-user' }), '23503');
        const guest = await guestTicket();
        const guestMessage = await message(guest.id, { author_user_id: null, author_guest_id: guest.requester_guest_id });
        const recorded = await guestEvent(guest, guestMessage.id);
        assert.equal(recorded.actor_user_id, null);
        assert.equal(recorded.actor_session_id, null);
        assert.equal(recorded.actor_guest_id, guest.requester_guest_id);
        assert.ok(recorded.actor_proof_id);
        await rejected(() => guestEvent(guest, guestMessage.id, { actor_proof_id: null }),
          '23514', 'general_support_event_actor_ck');
        await rejected(() => guestEvent(guest, guestMessage.id, { actor_user_id: requester }),
          '23514', 'general_support_event_actor_ck');
        const unrelated = await thread();
        await rejected(() => guestEvent(guest, unrelated.message.id, { ticket_id: unrelated.ticket.id }),
          '23503', 'general_support_event_guest_fk');
      });

      await t.test('event actions preserve revision changes and action-specific references', async () => {
        const current = await thread();
        await event(current.ticket.id, current.message.id);
        for (const fields of [
          { previous_revision: 1 }, { revision: 2 },
          { action: 'message.created', previous_revision: null, revision: 2 },
          { action: 'message.created', previous_revision: 0, revision: 1 },
          { action: 'message.created', previous_revision: 1, revision: 3 },
          { action: 'message.created', previous_revision: 1, revision: 0 },
        ]) await rejected(() => event(current.ticket.id, current.message.id, fields),
          '23514', 'general_support_event_revision_ck');
        await rejected(() => event(current.ticket.id, current.message.id, { action: 'unknown.action' }), '23514');
        await rejected(() => event(current.ticket.id, null), '23514', 'general_support_event_shape_ck');
        await rejected(() => event(current.ticket.id, current.message.id, {
          target_staff_user_id: staff, target_staff_revision: 1, target_membership_revision: 1,
        }), '23514', 'general_support_event_shape_ck');
        const assignment = { action: 'ticket.assigned', previous_revision: 1, revision: 2,
          target_staff_user_id: staff, target_staff_revision: 1, target_membership_revision: 1 };
        await event(current.ticket.id, null, assignment);
        await rejected(() => event(current.ticket.id, current.message.id, assignment),
          '23514', 'general_support_event_shape_ck');
        await rejected(() => event(current.ticket.id, null, { ...assignment, target_staff_revision: 0 }),
          '23514', 'general_support_event_target_ck');
        for (const fields of [{ target_staff_user_id: null }, { target_staff_revision: null }, { target_membership_revision: null }]) {
          await rejected(() => event(current.ticket.id, null, { ...assignment, ...fields }), '23514');
        }
        await rejected(() => event(current.ticket.id, null, { ...assignment, target_staff_user_id: 'missing-synthetic-user' }),
          '23503', 'general_support_event_target_fk');
        for (const action of ['ticket.resolved', 'ticket.reopened']) {
          const change = { action, previous_revision: 2, revision: 3 };
          await event(current.ticket.id, null, change);
          await rejected(() => event(current.ticket.id, current.message.id, change),
            '23514', 'general_support_event_shape_ck');
          await rejected(() => event(current.ticket.id, null, { ...change,
            target_staff_user_id: staff, target_staff_revision: 1, target_membership_revision: 1 }),
          '23514', 'general_support_event_shape_ck');
        }
        await rejected(() => event(current.ticket.id, current.message.id, { created_at: 'infinity' }),
          '23514', 'general_support_event_time_ck');
        const unrelated = await thread();
        await rejected(() => event(current.ticket.id, unrelated.message.id),
          '23503', 'general_support_event_message_fk');
        // SQL integrity does not replace service authorization or current-state checks.
      });

      await t.test('event request keys cannot be reused across actions for the same actor and ticket', async () => {
        const current = await thread();
        const original = await event(current.ticket.id, current.message.id);
        await rejected(() => event(current.ticket.id, null, {
          action: 'ticket.assigned', previous_revision: 1, revision: 2,
          target_staff_user_id: staff, target_staff_revision: 1, target_membership_revision: 1, request_id: original.request_id,
        }), '23505', 'general_support_event_user_request_uq');
        await event(current.ticket.id, current.message.id, {
          actor_user_id: otherStaff, request_id: original.request_id,
        });
        const another = await thread();
        await event(another.ticket.id, another.message.id, { request_id: original.request_id });
        const guest = await guestTicket();
        const guestMessage = await message(guest.id, { author_user_id: null, author_guest_id: guest.requester_guest_id });
        const guestOriginal = await guestEvent(guest, guestMessage.id);
        await rejected(() => guestEvent(guest, null, {
          action: 'ticket.reopened', previous_revision: 1, revision: 2,
          request_id: guestOriginal.request_id, actor_proof_id: randomUUID(),
        }), '23505', 'general_support_event_guest_request_uq');
      });

      await t.test('ordinary Staff approval events have independent typed targets and retry identities', async () => {
        const requestId = randomUUID();
        const approval = { action: 'staff.approved', previous_revision: 0, revision: 1,
          target_staff_user_id: staff, target_staff_revision: 1, target_membership_revision: 1, request_id: requestId };
        const row = await event(null, null, approval);
        assert.equal(row.ticket_id, null);
        assert.equal(row.actor_user_id, admin);
        assert.equal(row.target_membership_revision, 1);
        await rejected(() => event(null, null, { ...approval, request_id: randomUUID() }),
          '23505', 'general_support_event_access_revision_uq');
        await rejected(() => event(null, null, { ...approval, previous_revision: 1, revision: 2, target_staff_revision: 2 }),
          '23505', 'general_support_event_access_request_uq');
        const current = await thread();
        await rejected(() => event(current.ticket.id, null, { ...approval, request_id: randomUUID() }),
          '23514', 'general_support_event_shape_ck');
        await rejected(() => event(null, current.message.id, { ...approval, request_id: randomUUID() }),
          '23514', 'general_support_event_shape_ck');
        await rejected(() => event(null, null, { ...approval, request_id: randomUUID(), target_staff_revision: 2 }),
          '23514', 'general_support_event_shape_ck');
        await rejected(() => event(null, null, { ...approval, request_id: randomUUID(), action: 'staff.revoked' }),
          '23514', 'general_support_event_revision_ck');
        await event(null, null, { ...approval, request_id: randomUUID(), action: 'staff.revoked',
          previous_revision: 1, revision: 2, target_staff_revision: 2 });
        // This establishes typed history integrity only; Admin/session checks stay in services.
      });

      await t.test('session deletion retains actor correlation and history references restrict deletion', async () => {
        const sessionId = 'general-support-fixture-deleted-session';
        await insert('session', { id: sessionId, token: 'synthetic-unused-general-support-token',
          user_id: admin, expires_at: '2027-01-01T00:00:00Z', updated_at: new Date() });
        const current = await thread({ assignee_user_id: staff, assignee_role: 'staff', assignee_staff_revision: 1, assignee_membership_revision: 1 });
        const recorded = await event(current.ticket.id, current.message.id, { actor_session_id: sessionId });
        await pool.query('DELETE FROM session WHERE id = $1', [sessionId]);
        const { rows: [retained] } = await pool.query('SELECT actor_session_id FROM general_support_event WHERE id = $1', [recorded.id]);
        assert.equal(retained.actor_session_id, sessionId);
        // PostgreSQL exposes both foreign_key_violation and restrict_violation.
        // Accept those two integrity codes only; verify every actual FK remains
        // RESTRICT below rather than weakening retention to satisfy an error code.
        // https://www.postgresql.org/docs/18/errcodes-appendix.html
        const retainedReference = ['23503', '23001'];
        await rejected(() => pool.query('DELETE FROM general_support_message WHERE id = $1', [current.message.id]), retainedReference);
        await rejected(() => pool.query('DELETE FROM general_support_ticket WHERE id = $1', [current.ticket.id]), retainedReference);
        await rejected(() => pool.query('DELETE FROM "user" WHERE id = $1', [staff]), retainedReference);
        await rejected(() => pool.query('DELETE FROM "user" WHERE id = $1', [requester]), retainedReference);
        const references = await pool.query(`SELECT c.confdeltype FROM pg_constraint c
      JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE n.nspname = 'public' AND c.contype = 'f'
        AND r.relname = ANY($1::text[])`, [[
          'general_support_staff_access', 'general_support_ticket',
          'general_support_message', 'general_support_event',
        ]]);
        assert.ok(references.rowCount > 0);
        assert.ok(references.rows.every((row) => row.confdeltype === 'r'));
        // This checks retention and SQL integrity, not session revocation enforcement.
      });
    });
  });

  describe('Guest schema', () => {
    const app = fileURLToPath(new URL('../../', import.meta.url)), requireApp = createRequire(path.join(app, 'package.json'));
    const ts = requireApp('typescript'), { generateDrizzleJson, generateMigration } = requireApp('drizzle-kit/api');

    test('guest reservation, challenge and budget integrity in an owned disposable database', { timeout: 120000 }, async t => {
      const compiled = ts.transpileModule(await readFile(path.join(app, 'src/database/general-support-access.ts'), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      const loaded = { exports: {} };
      new Function('module', 'exports', 'require', compiled)(loaded, loaded.exports, requireApp);
      const snapshot = generateDrizzleJson(loaded.exports);
      assert.equal(Object.keys(snapshot.tables).length, 3);
      const fixture = await createFixture({ schema: 'empty' });
      t.after(() => fixture.close());
      for (const statement of await generateMigration(generateDrizzleJson({}), snapshot)) await fixture.pool.query(statement);
      const pool = fixture.pool, start = '2026-11-09T00:00:00.123Z', expires = '2026-11-09T00:10:00.123Z';
      async function access(fields = {}) {
        const id = randomUUID(), values = { id, ticket_id: randomUUID(), guest_id: randomUUID(), email: 'synthetic@example.invalid',
          browser_digest: randomUUID().replaceAll('-', '').repeat(2), created_at: start, updated_at: start, ...fields };
        const keys = Object.keys(values);
        return (await pool.query(`INSERT INTO general_support_guest_access(${keys.join(',')}) VALUES(${keys.map((_, index) => `$${index + 1}`).join(',')}) RETURNING *`, Object.values(values))).rows[0];
      }
      async function challenge(accessId, fields = {}) {
        const values = { id: randomUUID(), access_id: accessId, generation: 1, recipient_email: 'synthetic@example.invalid',
          code_digest: 'a'.repeat(64), eligible: true, request_id: randomUUID(), created_at: start, expires_at: expires, ...fields };
        const keys = Object.keys(values);
        return (await pool.query(`INSERT INTO general_support_guest_challenge(${keys.join(',')}) VALUES(${keys.map((_, index) => `$${index + 1}`).join(',')}) RETURNING *`, Object.values(values))).rows[0];
      }
      const rejected = work => assert.rejects(work, error => error.code === '23514');
      await t.test('pending reservations precede tickets but cannot impersonate verified access', async () => {
        const pending = await access(); assert.equal(pending.state, 'pending'); assert.equal(pending.verified_at, null);
        assert.equal((await pool.query("SELECT to_regclass('public.general_support_ticket') AS name")).rows[0].name, null);
        await rejected(() => access({ state: 'verified' }));
        await rejected(() => access({ state: 'pending', verified_at: start, expires_at: expires }));
        await rejected(() => access({ state: 'closed' }));
        const verified = await access({ state: 'verified', verified_at: start, expires_at: '2026-11-09T00:30:00.123Z' });
        assert.equal(verified.state, 'verified');
        await rejected(() => access({ state: 'verified', verified_at: start, expires_at: '2026-11-09T00:30:00.124Z' }));
      });
      await t.test('every access timestamp rejects infinity or broken chronology', async () => {
        for (const fields of [{ created_at: 'infinity', updated_at: 'infinity' }, { updated_at: '-infinity' },
          { updated_at: '2026-11-08T00:00:00Z' }, { state: 'verified', verified_at: '-infinity', expires_at: expires },
          { state: 'verified', verified_at: start, expires_at: 'infinity' }, { state: 'closed', closed_at: 'infinity' }]) await rejected(() => access(fields));
      });
      await t.test('challenge attempts, consumption and all challenge timestamps remain bounded', async () => {
        const row = await access(); await challenge(row.id);
        for (const fields of [{ attempts: 6 }, { created_at: 'infinity' }, { expires_at: 'infinity' },
          { expires_at: start }, { expires_at: '2026-11-09T00:10:00.124Z' },
          { consumed_at: 'infinity', verified_request_id: randomUUID(), verified_request_digest: 'b'.repeat(64) },
          { superseded_at: 'infinity' }, { consumed_at: expires }, { last_attempt_request_id: randomUUID() }]) {
          const reservation = await access();
          await rejected(() => challenge(reservation.id, fields));
        }
        await challenge((await access()).id, { consumed_at: expires, verified_request_id: randomUUID(), verified_request_digest: 'b'.repeat(64), attempts: 5 });
      });
      await t.test('hashed budget keys and their window timestamps reject invalid storage', async () => {
        for (const [key, time, count] of [['plain@email.invalid', start, 0], ['c'.repeat(64), 'infinity', 0], ['d'.repeat(64), start, -1]]) {
          await rejected(() => pool.query('INSERT INTO general_support_guest_budget(key,window_started_at,count) VALUES($1,$2,$3)', [key, time, count]));
        }
      });
    });
  });

  describe('Delivery', () => {
    const require = createRequire(new URL('../../package.json', import.meta.url));
    const { sql } = require('drizzle-orm');
    const { drizzle } = require('drizzle-orm/node-postgres');
    const deliveryKey = Buffer.alloc(32, 23);
    const origin = 'https://delivery-fixture.example.invalid';

    test('durable general-support delivery on actual disposable PostgreSQL and pg-boss', { timeout: 180000 }, async t => {
      const requireMail = createRequire(new URL('../../../../packages/mail/package.json', import.meta.url));
      const { PgBoss } = requireMail('pg-boss');
      const [
        { createGeneralSupportMailFixture }, { PostgresDeliveryRepository }, { createDeliveryProcessor }, { reviewDeliveries },
        { deliveryQueueName, deliveryReviewReason }, { createDeliveryQueue, enqueueSupportNotice, fromDrizzle, replayDelivery },
      ] = await Promise.all([
        import('../database/general-support-mail-fixture.mjs'), import('../../../worker/dist/postgres-repository.js'),
        import('../../../worker/dist/process-delivery.js'), import('../../../worker/dist/review.js'),
        import('@jambo-finance/mail/contracts'), import('@jambo-finance/mail/queue'),
      ]);
      const fixture = await createGeneralSupportMailFixture();
      const { pool } = fixture;
      let boss;
      t.after(async () => {
        try { if (boss) await boss.stop({ graceful: true, timeout: 5000 }); }
        finally { await fixture.close(); }
      });
      const database = drizzle(pool);
      const producer = createDeliveryQueue({ deliveryKey });
      const repository = new PostgresDeliveryRepository(pool);
      const requesterId = 'general-delivery-synthetic-requester';
      const staffId = 'general-delivery-synthetic-staff';
      const requesterEmail = 'general-delivery-requester@example.invalid';
      const queueErrors = [];
      const checked = value => { assert.match(value, /^[a-z_]+$/); return `"${value}"`; };
      const query = (runner, text, values) => runner.executeSql ? runner.executeSql(text, values) : runner.query(text, values);
      async function insert(table, fields, runner = pool) {
        const columns = Object.keys(fields);
        const result = await query(runner, `INSERT INTO ${checked(table)} (${columns.map(checked).join(',')})
      VALUES (${columns.map((_, index) => `$${index + 1}`).join(',')}) RETURNING *`, Object.values(fields));
        return result.rows[0];
      }
      async function delivery(id) {
        return (await pool.query('SELECT * FROM mail_delivery WHERE id=$1', [id])).rows[0];
      }
      async function clock() {
        return (await pool.query("SELECT date_trunc('milliseconds',clock_timestamp()) AS now")).rows[0].now;
      }
      const transaction = action => database.transaction(tx => action(fromDrizzle(tx, sql)));
      async function scenario(name, action) {
        await t.test(name, { timeout: 20000 }, async () => {
          // This is only the verified disposable fixture. No worker runs concurrently;
          // queue rows from previous independent scenarios are intentionally isolated.
          await pool.query('DELETE FROM application_jobs.job WHERE name=$1', [deliveryQueueName]);
          await action();
        });
      }
      async function proof({ expired = false } = {}) {
        const now = await clock();
        const created = new Date(now.getTime() - (expired ? 11 * 60_000 : 1000));
        const expiresAt = new Date(now.getTime() + (expired ? -60_000 : 9 * 60_000));
        const ticketId = randomUUID(), guestId = randomUUID(), email = `${randomUUID()}@example.invalid`;
        const access = await insert('general_support_guest_access', {
          ticket_id: ticketId, guest_id: guestId, email, browser_digest: randomBytes(32).toString('hex'),
          created_at: created, updated_at: created,
        });
        const challenge = await insert('general_support_guest_challenge', {
          access_id: access.id, generation: 1, recipient_email: email, code_digest: 'a'.repeat(64),
          eligible: true, request_id: randomUUID(), expires_at: expiresAt, created_at: created,
        });
        const input = { deliveryId: randomUUID(), challengeId: challenge.id, ticketId, guestId,
          generation: 1, recipientEmail: email, locale: 'en', origin, expiresAt, code: '394827' };
        await transaction(db => producer.enqueueProofCode(db, input));
        return { access, challenge, input, id: input.deliveryId };
      }
      async function thread({ guest = false, kind = 'staff-reply', contributionRole = 'staff' } = {}, runner = pool) {
        const guestId = guest ? randomUUID() : null;
        const email = guest ? `${randomUUID()}@example.invalid` : requesterEmail;
        const ticket = await insert('general_support_ticket', {
          requester_user_id: guest ? null : requesterId, requester_guest_id: guestId, requester_email: email,
          subject: 'Synthetic private subject: delivery fixture', creation_request_id: randomUUID(),
          last_message_number: kind === 'staff-reply' ? 2 : 1, revision: kind === 'received' ? 1 : 2,
          ...(kind === 'resolved' ? { status: 'resolved', resolved_by_user_id: staffId, resolved_at: new Date() } : {}),
        }, runner);
        const initial = await insert('general_support_message', {
          ticket_id: ticket.id, message_number: 1, author_user_id: guest ? null : requesterId,
          author_guest_id: guestId, author_role: guest ? 'guest' : 'requester', request_id: ticket.creation_request_id,
          body: 'Synthetic private requester message: not in a notice.',
        }, runner);
        const created = await insert('general_support_event', {
          ticket_id: ticket.id, actor_kind: guest ? 'guest' : 'user', actor_user_id: guest ? null : requesterId,
          actor_session_id: guest ? null : 'synthetic-requester-session', actor_guest_id: guestId,
          actor_proof_id: guest ? randomUUID() : null, request_id: ticket.creation_request_id,
          action: 'ticket.created', revision: 1, message_id: initial.id,
        }, runner);
        let event = created;
        if (kind === 'staff-reply') {
          const actorId = contributionRole === 'requester' ? requesterId : staffId;
          const message = await insert('general_support_message', {
            ticket_id: ticket.id, message_number: 2, author_user_id: actorId, author_role: contributionRole,
            request_id: randomUUID(), body: 'Synthetic private staff message: not in a notice.',
          }, runner);
          event = await insert('general_support_event', {
            ticket_id: ticket.id, actor_kind: 'user', actor_user_id: actorId, actor_session_id: 'synthetic-staff-session',
            request_id: message.request_id, action: 'message.created', previous_revision: 1, revision: 2, message_id: message.id,
          }, runner);
        } else if (kind === 'resolved') {
          event = await insert('general_support_event', {
            ticket_id: ticket.id, actor_kind: 'user', actor_user_id: staffId, actor_session_id: 'synthetic-staff-session',
            request_id: randomUUID(), action: 'ticket.resolved', previous_revision: 1, revision: 2,
          }, runner);
        }
        return { ticket, event, email, guestId, kind };
      }
      async function notice(source, changes = {}, runner) {
        const input = { deliveryId: randomUUID(), eventId: source.event.id, ticketId: source.ticket.id,
          recipient: source.guestId ? { userId: null, guestId: source.guestId } : { userId: requesterId, guestId: null },
          recipientEmail: source.email, locale: 'sw', origin, kind: source.kind, ...changes };
        if (runner) await enqueueSupportNotice(runner, input);
        else await transaction(db => enqueueSupportNotice(db, input));
        return { id: input.deliveryId, input };
      }
      function processor({ sender, customRepository = repository } = {}) {
        const messages = [], logs = [];
        const process = createDeliveryProcessor({ repository: customRepository, deliveryKey, origin,
          async send(message, signal) {
            assert.ok(signal); messages.push(message);
            return sender ? sender(message) : 'synthetic-ses-acceptance';
          }, log(event) { logs.push(event); } });
        return { process, messages, logs };
      }
      async function failedQueueJob(id) {
        await pool.query('UPDATE application_jobs.job SET retry_limit=0 WHERE name=$1 AND id=$2', [deliveryQueueName, id]);
        const jobs = await boss.fetch(deliveryQueueName, { batchSize: 25 });
        const job = jobs.find(value => value.id === id);
        assert.ok(job, 'The actual library claims the fixture job');
        await boss.fail(deliveryQueueName, job, { code: 'synthetic-reviewed-failure' });
        const row = (await pool.query('SELECT state FROM application_jobs.job WHERE name=$1 AND id=$2', [deliveryQueueName, id])).rows[0];
        assert.equal(row.state, 'failed');
      }
      const review = (row, extra = {}) => transaction(db => replayDelivery(db, {
        deliveryId: row.id, expectedRevision: row.revision, reviewId: randomUUID(), acknowledgeDuplicateRisk: true, ...extra,
      }));

      await insert('user', { id: requesterId, name: 'Synthetic Requester', email: requesterEmail, email_verified: true });
      await insert('user', { id: staffId, name: 'Synthetic Staff', email: 'general-delivery-staff@example.invalid', email_verified: true });
      const authBefore = (await pool.query('SELECT * FROM "user" ORDER BY id')).rows;
      boss = new PgBoss({ db: { executeSql: (text, values) => pool.query(text, values) }, schema: 'application_jobs',
        migrate: false, createSchema: false, supervise: false, schedule: false, useListenNotify: false, persistWarnings: false });
      boss.on('error', error => queueErrors.push(error));
      await boss.start({ attempts: 1 });
      assert.equal(await boss.schemaVersion(), 46);

      await scenario('domain row, delivery intent and ID-only job roll back on the same Drizzle transaction', async () => {
        let rolledTicket, rolledDelivery;
        await assert.rejects(transaction(async db => {
          const source = await thread({ kind: 'received' }, db); rolledTicket = source.ticket.id;
          const queued = await notice(source, {}, db); rolledDelivery = queued.id;
          throw new Error('synthetic rollback marker');
        }), /synthetic rollback marker/);
        assert.equal((await pool.query('SELECT id FROM general_support_ticket WHERE id=$1', [rolledTicket])).rowCount, 0);
        assert.equal((await pool.query('SELECT id FROM mail_delivery WHERE id=$1', [rolledDelivery])).rowCount, 0);
        assert.equal((await pool.query("SELECT id FROM application_jobs.job WHERE data->>'deliveryId'=$1", [rolledDelivery])).rowCount, 0);
      });

      await scenario('documented producer rows are ID-only and actual pg-boss fetches/completes immediate and expiry jobs', async () => {
        const value = await proof();
        const jobs = (await pool.query("SELECT * FROM application_jobs.job WHERE data->>'deliveryId'=$1 ORDER BY start_after", [value.id])).rows;
        assert.equal(jobs.length, 2); assert.notEqual(jobs[0].id, jobs[1].id);
        for (const row of jobs) {
          assert.deepEqual(row.data, { deliveryId: value.id }); assert.equal(row.policy, 'standard');
          assert.equal(row.retry_limit, 5); assert.equal(row.retry_delay, 30); assert.equal(row.retry_delay_max, 900);
          assert.equal(row.retry_backoff, true); assert.equal(row.expire_seconds, 120); assert.equal(row.deletion_seconds, 604800);
          assert.ok(!JSON.stringify(row.data).includes(value.input.code));
          assert.ok(!JSON.stringify(row.data).includes(value.input.recipientEmail));
        }
        const immediate = await boss.fetch(deliveryQueueName, { batchSize: 25 });
        assert.equal(immediate.length, 1); assert.equal(immediate[0].id, value.id);
        await boss.complete(deliveryQueueName, immediate[0]);
        assert.equal((await boss.fetch(deliveryQueueName)).length, 0, 'Delayed expiry work stays delayed');
        const expiry = await boss.fetch(deliveryQueueName, { ignoreStartAfter: true });
        assert.equal(expiry.length, 1); assert.equal(expiry[0].id, jobs[1].id);
        await boss.complete(deliveryQueueName, expiry[0]);
      });

      await scenario('pending NULL access expiry sends its current code once and saved acceptance prevents acknowledgement-loss resend', async () => {
        const value = await proof(), work = processor();
        assert.equal(value.access.expires_at, null);
        assert.equal((await work.process(value.id)).state, 'accepted');
        assert.equal((await work.process(value.id)).state, 'already-terminal');
        assert.equal(work.messages.length, 1); assert.ok(work.messages[0].html.includes(value.input.code));
        const row = await delivery(value.id);
        assert.equal(row.state, 'accepted'); assert.equal(row.attempts, 1); assert.equal(row.attempt_token, null);
        assert.equal(row.provider_message_id, 'synthetic-ses-acceptance'); assert.equal(row.encrypted_payload, null);
        assert.equal(row.payload_purge_reason, 'accepted'); assert.ok(row.payload_purged_at);
        const logs = JSON.stringify(work.logs);
        for (const privateValue of [value.input.code, value.input.recipientEmail, value.input.challengeId, value.input.ticketId, 'synthetic-ses-acceptance']) assert.ok(!logs.includes(privateValue));
      });

      await scenario('a provider timeout holds the notice and duplicate queue work does not send it', async () => {
        const value = await notice(await thread());
        const work = processor({ sender() { throw new Error('Synthetic private transport detail'); } });
        assert.equal((await work.process(value.id)).state, 'failed');
        const held = await delivery(value.id);
        assert.equal(held.state, 'failed'); assert.equal(held.attempts, 1);
        assert.equal(held.last_failure_code, 'transport-failed'); assert.ok(held.failed_at);
        assert.equal(held.attempt_token, null);
        assert.equal((await work.process(value.id)).state, 'failed');
        assert.equal(work.messages.length, 1);
      });

      await scenario('known pre-send failures retain their bounded retry budget', async () => {
        const value = await notice(await thread());
        const work = processor({ customRepository: {
          claim: id => repository.claim(id),
          async eligibility() { throw new Error('Synthetic eligibility interruption'); },
          failed: (record, code, terminal) => repository.failed(record, code, terminal),
        } });
        for (let attempt = 0; attempt < 6; attempt++) await assert.rejects(work.process(value.id), /retry or review/);
        const row = await delivery(value.id); assert.equal(row.state, 'failed'); assert.equal(row.attempts, 6);
        assert.equal(row.last_failure_code, 'eligibility-unavailable'); assert.ok(row.failed_at);
        assert.equal((await work.process(value.id)).state, 'already-terminal'); assert.equal(work.messages.length, 0);
      });

      await scenario('receipt and hold write loss recover through an expired lease without resending', async () => {
        const value = await notice(await thread());
        const interrupted = processor({ customRepository: {
          claim: id => repository.claim(id), eligibility: record => repository.eligibility(record),
          skipped: (record, reason) => repository.skipped(record, reason),
          async failed() { throw new Error('Synthetic hold write unavailable'); },
          async accepted() { throw new Error('Synthetic acceptance-receipt interruption'); },
        } });
        await assert.rejects(interrupted.process(value.id), /hold write unavailable/);
        const ambiguous = await delivery(value.id); assert.equal(ambiguous.state, 'sending');
        assert.equal(ambiguous.provider_message_id, null); assert.equal(ambiguous.last_failure_code, null);
        assert.equal(interrupted.messages.length, 1); assert.ok(!interrupted.logs.some(row => row.state === 'accepted'));
        await pool.query("UPDATE mail_delivery SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [value.id]);
        const recovery = processor(); assert.equal((await recovery.process(value.id)).state, 'failed');
        assert.equal(recovery.messages.length, 0);
        const held = await delivery(value.id);
        assert.equal(held.attempts, 1); assert.equal(held.last_failure_code, 'transport-failed');
      });

      await scenario('a committed receipt survives a lost database acknowledgement', async () => {
        const value = await notice(await thread());
        const work = processor({ customRepository: {
          claim: id => repository.claim(id), eligibility: record => repository.eligibility(record),
          failed: (record, code, terminal) => repository.failed(record, code, terminal),
          async accepted(record, id) {
            assert.equal(await repository.accepted(record, id), true);
            throw new Error('Synthetic acknowledgement lost after commit');
          },
        } });
        await assert.rejects(work.process(value.id), /retry or review/);
        assert.equal((await work.process(value.id)).state, 'already-terminal');
        assert.equal((await delivery(value.id)).state, 'accepted'); assert.equal(work.messages.length, 1);
      });

      await scenario('concurrent claims serialize and an expired lease is held while old writes stay fenced', async () => {
        const value = await notice(await thread());
        const claims = await Promise.allSettled([repository.claim(value.id), repository.claim(value.id)]);
        assert.equal(claims.filter(result => result.status === 'fulfilled').length, 1);
        assert.equal(claims.filter(result => result.status === 'rejected').length, 1);
        const original = claims.find(result => result.status === 'fulfilled').value;
        await pool.query("UPDATE mail_delivery SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [value.id]);
        assert.equal(await repository.claim(value.id), 'review-required');
        assert.equal(await repository.accepted(original, 'stale-provider-id'), false);
        assert.equal(await repository.failed(original, 'transport-failed', true), false);
        assert.equal(await repository.skipped(original, 'recipient-unavailable'), false);
        assert.equal((await delivery(value.id)).attempt_token, null);
        assert.equal((await delivery(value.id)).state, 'failed');
      });

      await scenario('expired, superseded, consumed and ineligible challenges are skipped without sending', async () => {
        for (const kind of ['expired', 'superseded', 'consumed', 'revoked']) {
          const value = await proof();
          if (kind === 'expired') {
            const now = await clock();
            await pool.query('UPDATE general_support_guest_challenge SET created_at=$2,expires_at=$3 WHERE id=$1',
              [value.challenge.id, new Date(now.getTime() - 11 * 60_000), new Date(now.getTime() - 60_000)]);
          }
          if (kind === 'superseded') await pool.query('UPDATE general_support_guest_challenge SET superseded_at=clock_timestamp() WHERE id=$1', [value.challenge.id]);
          if (kind === 'consumed') await pool.query('UPDATE general_support_guest_challenge SET consumed_at=clock_timestamp(),verified_request_id=$2,verified_request_digest=$3 WHERE id=$1', [value.challenge.id, randomUUID(), 'b'.repeat(64)]);
          if (kind === 'revoked') await pool.query('UPDATE general_support_guest_challenge SET eligible=false WHERE id=$1', [value.challenge.id]);
          const work = processor(); assert.equal((await work.process(value.id)).reason, kind);
          assert.equal(work.messages.length, 0); const row = await delivery(value.id);
          assert.equal(row.state, 'skipped'); assert.equal(row.encrypted_payload, null); assert.equal(row.payload_purge_reason, 'skipped');
        }
      });

      await scenario('generation changes and contact mismatches cannot reuse a previously queued code', async () => {
        const generation = await proof();
        await pool.query('UPDATE general_support_guest_access SET challenge_generation=2 WHERE id=$1', [generation.access.id]);
        const work = processor(); assert.equal((await work.process(generation.id)).reason, 'superseded');
        const contact = await proof();
        await pool.query('UPDATE general_support_guest_challenge SET recipient_email=$2 WHERE id=$1', [contact.challenge.id, 'other@example.invalid']);
        assert.equal((await work.process(contact.id)).reason, 'recipient-unavailable'); assert.equal(work.messages.length, 0);
      });

      await scenario('durable expiry cleanup purges failed and live-attempt ciphertext without replacing state or token', async () => {
        for (const state of ['failed', 'sending']) {
          const value = await proof({ expired: true }), token = randomUUID();
          if (state === 'failed') await pool.query("UPDATE mail_delivery SET state='failed',failed_at=clock_timestamp(),last_failure_code='transport-failed' WHERE id=$1", [value.id]);
          else await pool.query("UPDATE mail_delivery SET state='sending',attempts=1,attempt_token=$2,lease_expires_at=clock_timestamp()+interval '1 minute',last_attempt_at=clock_timestamp() WHERE id=$1", [value.id, token]);
          const before = await delivery(value.id);
          assert.equal(await repository.claim(value.id), state === 'failed' ? 'review-required' : null);
          const after = await delivery(value.id); assert.equal(after.encrypted_payload, null); assert.equal(after.payload_purge_reason, 'expired');
          assert.equal(after.state, before.state); assert.equal(after.attempt_token, before.attempt_token);
          assert.deepEqual(after.lease_expires_at, before.lease_expires_at); assert.deepEqual(after.failed_at, before.failed_at);
          assert.equal(after.last_failure_code, before.last_failure_code); assert.ok(after.payload_purged_at >= after.created_at);
        }
      });

      await scenario('successful consumption and ciphertext purge are atomic even while a delivery lease is live', async () => {
        const value = await proof(); const claimed = await repository.claim(value.id);
        const consume = db => query(db, `UPDATE general_support_guest_challenge SET consumed_at=clock_timestamp(),
      verified_request_id=$2,verified_request_digest=$3 WHERE id=$1`, [value.challenge.id, randomUUID(), 'c'.repeat(64)]);
        const purge = db => query(db, `UPDATE mail_delivery SET encrypted_payload=NULL,payload_purged_at=clock_timestamp(),
      payload_purge_reason='consumed',revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`, [value.id]);
        await assert.rejects(transaction(async db => { await consume(db); await purge(db); throw new Error('synthetic consume rollback'); }), /consume rollback/);
        assert.equal((await pool.query('SELECT consumed_at FROM general_support_guest_challenge WHERE id=$1', [value.challenge.id])).rows[0].consumed_at, null);
        assert.ok((await delivery(value.id)).encrypted_payload);
        await transaction(async db => { await consume(db); await purge(db); });
        const row = await delivery(value.id); assert.equal(row.state, 'sending'); assert.equal(row.attempt_token, claimed.attemptToken);
        assert.equal(row.payload_purge_reason, 'consumed'); assert.equal(row.encrypted_payload, null);
        await pool.query("UPDATE mail_delivery SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [value.id]);
        const work = processor();
        // Consumption proves the code is unusable. It does not establish what
        // happened to the previous provider request.
        assert.equal((await work.process(value.id)).reason, 'transport-failed');
        assert.equal(work.messages.length, 0);
        const held = await delivery(value.id);
        assert.equal(held.state, 'failed');
        assert.equal(held.attempt_token, null);
        assert.equal(held.encrypted_payload, null);
        assert.equal(held.payload_purge_reason, 'consumed');
      });

      await scenario('guest notice uses exact retained verified contact even after browser access closes', async () => {
        const source = await thread({ guest: true }), value = await notice(source);
        const now = await clock(), created = new Date(now.getTime() - 61 * 60_000), verified = new Date(now.getTime() - 60 * 60_000);
        await insert('general_support_guest_access', { ticket_id: source.ticket.id, guest_id: source.guestId,
          email: source.email, browser_digest: randomBytes(32).toString('hex'), state: 'closed',
          created_at: created, updated_at: now, verified_at: verified,
          expires_at: new Date(verified.getTime() + 30 * 60_000), closed_at: now });
        const work = processor(); assert.equal((await work.process(value.id)).state, 'accepted');
        assert.ok(work.messages[0].html.includes(`/sw/support/${source.ticket.id}`));
        const unverified = await notice(await thread({ guest: true }));
        assert.equal((await work.process(unverified.id)).reason, 'recipient-unavailable'); assert.equal(work.messages.length, 1);
      });

      await scenario('wrong-ticket events and requester-authored messages cannot become staff-reply notices', async () => {
        const a = await thread(), b = await thread();
        const wrongTicket = await notice(a, { eventId: b.event.id }), requesterMessage = await notice(await thread({ contributionRole: 'requester' }));
        const work = processor();
        assert.equal((await work.process(wrongTicket.id)).reason, 'source-unavailable');
        assert.equal((await work.process(requesterMessage.id)).reason, 'source-unavailable'); assert.equal(work.messages.length, 0);
      });

      await scenario('exact producer retries retain one intent and changed correlation is rejected', async () => {
        const source = await thread({ kind: 'received' }), value = await notice(source);
        assert.equal(await transaction(db => enqueueSupportNotice(db, value.input)), value.id);
        assert.equal((await pool.query('SELECT id FROM mail_delivery WHERE source_id=$1', [source.event.id])).rowCount, 1);
        assert.equal((await pool.query("SELECT id FROM application_jobs.job WHERE data->>'deliveryId'=$1", [value.id])).rowCount, 1);
        await assert.rejects(transaction(db => enqueueSupportNotice(db, { ...value.input, recipientEmail: 'other@example.invalid' })), /correlation conflicts/);
        const code = await proof(); await transaction(db => producer.enqueueProofCode(db, code.input));
        assert.equal((await pool.query("SELECT id FROM application_jobs.job WHERE data->>'deliveryId'=$1", [code.id])).rowCount, 2);
        await assert.rejects(transaction(db => producer.enqueueProofCode(db, { ...code.input, code: '000000' })), /payload conflicts/);
      });

      await scenario('reviewed replay requires settled failure, current revision, explicit acknowledgement and no queued work', async () => {
        const value = await notice(await thread()); const claim = await repository.claim(value.id);
        assert.equal(await repository.failed(claim, 'transport-failed', true), true);
        let row = await delivery(value.id);
        await assert.rejects(review(row), /not eligible/, 'An original created job prevents replay');
        const missingFailure = await notice(await thread());
        const missingClaim = await repository.claim(missingFailure.id); await repository.failed(missingClaim, 'transport-failed', true);
        await pool.query('DELETE FROM application_jobs.job WHERE name=$1 AND id=$2', [deliveryQueueName, missingFailure.id]);
        await assert.rejects(review(await delivery(missingFailure.id)), /not eligible/, 'No retained settled failed job means no replay');
        await failedQueueJob(value.id); row = await delivery(value.id);
        await assert.rejects(review(row, { expectedRevision: row.revision + 1 }), /not eligible/);
        await assert.rejects(review(row, { acknowledgeDuplicateRisk: false }), /acknowledgement required/);
        const blocker = randomUUID();
        await pool.query('INSERT INTO application_jobs.job(id,name,data,policy) VALUES ($1,$2,$3::jsonb,\'standard\')', [blocker, deliveryQueueName, JSON.stringify({ deliveryId: value.id })]);
        await assert.rejects(review(row), /not eligible/);
        await pool.query('DELETE FROM application_jobs.job WHERE name=$1 AND id=$2', [deliveryQueueName, blocker]);
        const jobId = await review(row); assert.notEqual(jobId, value.id);
        const replayed = await delivery(value.id); assert.equal(replayed.state, 'pending'); assert.equal(replayed.attempts, 0);
        assert.equal(replayed.replay_count, 1); assert.ok(replayed.replay_review_id); assert.equal(replayed.attempt_token, null);
        assert.deepEqual((await pool.query('SELECT data FROM application_jobs.job WHERE name=$1 AND id=$2', [deliveryQueueName, jobId])).rows[0].data, { deliveryId: value.id });
        await assert.rejects(review(row), /not eligible/);
        const work = processor(); assert.equal((await work.process(value.id)).state, 'accepted');
      });

      await scenario('only a queue settlement with the review marker admits replay of a held delivery', async () => {
        for (const reason of ['ordinary-completion', deliveryReviewReason]) {
          const value = await notice(await thread());
          const work = processor({ sender() { throw new Error('Synthetic ambiguous acceptance'); } });
          assert.equal((await work.process(value.id)).state, 'failed');
          const jobs = await boss.fetch(deliveryQueueName, { batchSize: 100, includeMetadata: true });
          const job = jobs.find(row => row.id === value.id);
          assert.ok(job);
          await boss.complete(deliveryQueueName, { id: job.id, retryCount: job.retryCount }, { reason });
          const queue = (await pool.query('SELECT state,output FROM application_jobs.job WHERE id=$1', [value.id])).rows[0];
          assert.deepEqual(queue, { state: 'completed', output: { reason } });
          const held = await delivery(value.id);
          if (reason === deliveryReviewReason) assert.notEqual(await review(held), value.id);
          else await assert.rejects(review(held), /not eligible/);
          assert.equal(work.messages.length, 1);
        }
      });

      await scenario('proof-code replay is refused and inspection contains only safe failure metadata', async () => {
        const value = await proof(); const claim = await repository.claim(value.id);
        await repository.failed(claim, 'transport-failed', true);
        await failedQueueJob(value.id);
        await pool.query("DELETE FROM application_jobs.job WHERE name=$1 AND data->>'deliveryId'=$2 AND id!=$2::uuid", [deliveryQueueName, value.id]);
        await assert.rejects(review(await delivery(value.id)), /not eligible/);
        const address = new URL('postgresql://localhost/postgres');
        address.username = pool.options.user; address.searchParams.set('host', fixture.directory);
        address.searchParams.set('port', String(pool.options.port));
        const inspected = await reviewDeliveries(['inspect'], address.href);
        assert.ok(inspected.some(row => row.id === value.id));
        const publicMetadata = JSON.stringify(inspected);
        for (const privateValue of [value.input.code, value.input.recipientEmail, value.input.challengeId,
          value.input.ticketId, 'Synthetic private', 'synthetic-ses-acceptance']) assert.ok(!publicMetadata.includes(privateValue));
        for (const row of inspected) for (const key of Object.keys(row)) assert.ok(!['recipient_email', 'encrypted_payload', 'code_digest', 'provider_message_id', 'ticket_id'].includes(key));
      });

      assert.deepEqual((await pool.query('SELECT * FROM "user" ORDER BY id')).rows, authBefore, 'Worker delivery does not mutate Auth identities');
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM session')).rows[0].count, 0);
      assert.deepEqual(queueErrors, [], 'Actual pg-boss lifecycle raised no unobserved errors');
    });
  });

  describe('Notifications', () => {
    const require = createRequire(new URL('../../package.json', import.meta.url)), { Pool } = require('pg');
    const { Headers, Request } = globalThis;
    const webRole = 'fixture_general_support_mail_web', workerRole = 'fixture_general_support_mail_worker';
    const environment = { GENERAL_SUPPORT_PROOF_KEY: Buffer.alloc(32, 17).toString('base64'),
      MAIL_DELIVERY_KEY: Buffer.alloc(32, 29).toString('base64'), PUBLIC_APP_ORIGIN: 'https://shared-support-portal.example.invalid' };

    test('default ticket notices and production guest proof compose with restricted durable mail', { timeout: 180000 }, async t => {
      const [
        { createGeneralSupportMailFixture }, { PostgresDeliveryRepository }, { createDeliveryProcessor }, { decryptProofCode, readDeliveryKey },
      ] = await Promise.all([
        import('../database/general-support-mail-fixture.mjs'), import('../../../worker/dist/postgres-repository.js'),
        import('../../../worker/dist/process-delivery.js'), import('@jambo-finance/mail/crypto'),
      ]);
      const deliveryKey = readDeliveryKey(environment.MAIL_DELIVERY_KEY);
      const fixture = await createGeneralSupportMailFixture(), owner = fixture.pool;
      let pool, workerPool, runtime;
      t.after(async () => {
        runtime?.close();
        try { await Promise.all([pool?.end(), workerPool?.end()].filter(Boolean)); }
        finally { await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); }
      });
      // This fixture starts only its owned PostgreSQL cluster. Its real application
      // and queue producers run; the worker's send boundary records synthetic sends.
      // No application environment file, real account, recipient or provider is used.
      await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
      for (const role of [webRole, workerRole]) await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT
    NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
      for (const statement of [...buildNeonRuntimeGrantStatements(webRole, { staffWorkspace: true }),
        ...buildGeneralSupportGrantStatements(webRole), ...buildGeneralSupportMailGrantStatements(webRole, 'web')]) await owner.query(statement);
      for (const statement of buildGeneralSupportMailGrantStatements(workerRole, 'worker')) await owner.query(statement);
      pool = new Pool({ ...owner.options, user: webRole, max: 4, application_name: 'general_support_mail_web_fixture' });
      workerPool = new Pool({ ...owner.options, user: workerRole, max: 2, application_name: 'general_support_mail_worker_fixture' });
      runtime = await createGeneralSupportRuntime(pool, { fixtureOwnerPool: owner, mail: true, mailOrigin: environment.PUBLIC_APP_ORIGIN });
      const services = runtime.createGeneralSupportServices(), origin = runtime.caseRequestOrigin;
      async function person(admin = false) {
        const value = await runtime.seed(), authenticatorVersion = randomUUID(), recoveryVersion = randomUUID();
        if (admin) {
          await owner.query("INSERT INTO staff_workspace_membership(user_id,state,role) VALUES($1,'active','admin')", [value.userId]);
          await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
        revision,staff_status,can_handle_support,can_manage_support)
        VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
        }
        await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
      recovery_codes_acknowledged_version=$3 WHERE id=$1`, [value.userId, authenticatorVersion, recoveryVersion]);
        await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'SYNTHETIC_UNUSED_FACTOR','SYNTHETIC_UNUSED_CODES',true)`, [randomUUID(), value.userId]);
        await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$2 WHERE id=$1`, [value.sessionId, authenticatorVersion]);
        const [account] = (await owner.query('SELECT email FROM "user" WHERE id=$1', [value.userId])).rows;
        return Object.assign(value, { email: account.email });
      }
      const admin = await person(true), requester = await person();
      function headers(person, locale = 'en') {
        const value = new Headers(person.headers); value.set('x-jambo-finance-locale', locale); return value;
      }
      const viewer = person => ({ expectedViewerUserId: person.userId });
      const staff = person => ({ ...viewer(person), staffRevision: 1, membershipRevision: 1 });
      const create = (person = requester, input = {}, locale = 'sw') => services.createTicket(headers(person, locale), {
        subject: 'Synthetic notification question', body: 'Synthetic private initial content', requestId: randomUUID(), ...viewer(person), ...input,
      });
      const replyStaff = (ticketId, input = {}, person = admin) => services.replyAsStaff(headers(person, 'en'), {
        ticketId, body: 'Synthetic private staff response', requestId: randomUUID(), ...staff(person), ...input,
      });
      const ticketState = async id => (await owner.query('SELECT revision,status,last_message_number FROM general_support_ticket WHERE id=$1', [id])).rows[0];
      const notices = async id => (await owner.query("SELECT * FROM mail_delivery WHERE ticket_id=$1 AND kind!='proof-code' ORDER BY created_at,id", [id])).rows;
      const counts = async () => (await owner.query(`SELECT
    (SELECT count(*)::int FROM general_support_ticket) AS tickets,
    (SELECT count(*)::int FROM general_support_message) AS messages,
    (SELECT count(*)::int FROM general_support_event) AS events,
    (SELECT count(*)::int FROM general_support_notification_preference) AS preferences,
    (SELECT count(*)::int FROM mail_delivery) AS deliveries,
    (SELECT count(*)::int FROM application_jobs.job) AS jobs`)).rows[0];
      const repository = new PostgresDeliveryRepository(workerPool);
      function processor() {
        const messages = [];
        const process = createDeliveryProcessor({ repository, deliveryKey, origin: environment.PUBLIC_APP_ORIGIN,
          async send(message, signal) { assert.ok(signal); messages.push(message); return 'synthetic-general-support-acceptance'; }, log() {} });
        return { process, messages };
      }
      async function resolve(ticketId, input = {}) {
        return services.resolveTicket(headers(admin), { ticketId, expectedRevision: (await ticketState(ticketId)).revision,
          requestId: randomUUID(), ...staff(admin), ...input });
      }

      await t.test('candidate web and worker roles cannot cross the Auth, history or queue lifecycle boundary', async () => {
        // Native Auth already owns email-verification writes in its base profile.
        // General adds only its domain/mail rights and must preserve that baseline.
        for (const statement of buildGeneralSupportMailGrantStatements(webRole, 'web')) {
          const table = statement.match(/ON TABLE "public"\."([^"]+)"/)?.[1];
          if (table) assert.ok(table.startsWith('general_support_') || table === 'mail_delivery');
        }
        assert.equal((await pool.query("SELECT has_column_privilege(current_user,'public.\"user\"','email_verified','UPDATE') AS allowed")).rows[0].allowed, true);
        for (const statement of ['UPDATE "user" SET email=email WHERE false',
          'DELETE FROM general_support_ticket WHERE false', 'UPDATE general_support_message SET body=body WHERE false',
          'UPDATE application_jobs.job SET state=state WHERE false', 'DELETE FROM mail_delivery WHERE false']) {
          await assert.rejects(() => pool.query(statement), error => error.code === '42501');
        }
        for (const statement of ['SELECT code_digest FROM general_support_guest_challenge WHERE false', 'SELECT * FROM session WHERE false',
          'UPDATE "user" SET email_verified=true WHERE false', 'UPDATE general_support_ticket SET status=status WHERE false',
          'DELETE FROM general_support_event WHERE false', 'CREATE TABLE forbidden_mail_worker_table(id integer)']) {
          await assert.rejects(() => workerPool.query(statement), error => error.code === '42501');
        }
      });

      await t.test('only receipt, staff reply and resolution enqueue once in retained requester language', async () => {
        const creationInput = { requestId: randomUUID() }, created = await create(requester, creationInput);
        assert.equal((await create(requester, creationInput)).eventId, created.eventId);
        let rows = await notices(created.ticketId); assert.deepEqual(rows.map(row => row.kind), ['received']);
        const requesterInput = { ticketId: created.ticketId, body: 'Synthetic requester follow-up', requestId: randomUUID(), ...viewer(requester) };
        await services.replyAsRequester(headers(requester), requesterInput);
        const replyInput = { requestId: randomUUID() }, reply = await replyStaff(created.ticketId, replyInput);
        assert.equal((await replyStaff(created.ticketId, replyInput)).eventId, reply.eventId);
        const assignment = { ticketId: created.ticketId, expectedRevision: (await ticketState(created.ticketId)).revision,
          requestId: randomUUID(), ...staff(admin), targetUserId: admin.userId, targetStaffRevision: 1, targetMembershipRevision: 1 };
        await services.assignTicket(headers(admin), assignment);
        const transition = { requestId: randomUUID(), expectedRevision: (await ticketState(created.ticketId)).revision };
        const resolved = await resolve(created.ticketId, transition);
        assert.equal((await resolve(created.ticketId, transition)).eventId, resolved.eventId);
        await services.reopenTicket(headers(requester), { ticketId: created.ticketId, expectedRevision: resolved.revision,
          requestId: randomUUID(), ...viewer(requester) });
        rows = await notices(created.ticketId);
        assert.deepEqual(rows.map(row => row.kind), ['received', 'staff-reply', 'resolved']);
        for (const row of rows) {
          assert.equal(row.locale, 'sw'); assert.equal(row.requester_user_id, requester.userId); assert.equal(row.requester_guest_id, null);
          assert.equal(row.recipient_email, requester.email); assert.equal(row.encrypted_payload, null); assert.equal(row.origin, environment.PUBLIC_APP_ORIGIN);
          const jobs = (await owner.query("SELECT data FROM application_jobs.job WHERE data->>'deliveryId'=$1", [row.id])).rows;
          assert.deepEqual(jobs, [{ data: { deliveryId: row.id } }]);
          assert.ok(!JSON.stringify(jobs).includes('Synthetic private'));
        }
        assert.equal((await owner.query('SELECT locale FROM general_support_notification_preference WHERE ticket_id=$1', [created.ticketId])).rows[0].locale, 'sw');
        const work = processor(); assert.equal((await work.process(rows[0].id)).state, 'accepted');
        assert.ok(work.messages[0].html.includes(`${environment.PUBLIC_APP_ORIGIN}/sw/account/support/${created.ticketId}`));
      });

      await t.test('an Admin staff contribution to their own requester ticket has no self-reply notice', async () => {
        const created = await create(admin);
        await resolve(created.ticketId);
        const before = (await owner.query('SELECT status,resolved_at FROM general_support_ticket WHERE id=$1', [created.ticketId])).rows[0];
        const beforeNotices = (await notices(created.ticketId)).map(row => row.id);
        await replyStaff(created.ticketId, {}, admin);
        const view = await services.readTicket(headers(admin), { ticketId: created.ticketId });
        assert.equal(view.messages.at(-1).author.role, 'admin');
        assert.deepEqual((await notices(created.ticketId)).map(row => row.id), beforeNotices);
        assert.deepEqual((await owner.query('SELECT status,resolved_at FROM general_support_ticket WHERE id=$1', [created.ticketId])).rows[0], before);
      });

      await t.test('Staff and Founder replies to resolved signed-in requesters are accepted once without reopening', async () => {
        const ordinaryStaff = await person();
        await owner.query("INSERT INTO staff_workspace_membership(user_id,state,role) VALUES($1,'active','staff')", [ordinaryStaff.userId]);
        await owner.query("INSERT INTO general_support_staff_access(user_id,status,membership_revision) VALUES($1,'active',1)", [ordinaryStaff.userId]);
        for (const actor of [ordinaryStaff, admin]) {
          const recipient = await person(), created = await create(recipient);
          await resolve(created.ticketId);
          const before = (await owner.query('SELECT status,resolved_at FROM general_support_ticket WHERE id=$1', [created.ticketId])).rows[0];
          const input = { requestId: randomUUID(), body: 'A fictional Staff reply after resolution' };
          const saved = await replyStaff(created.ticketId, input, actor);
          assert.deepEqual(await replyStaff(created.ticketId, input, actor), saved);
          const rows = (await notices(created.ticketId)).filter(row => row.source_id === saved.eventId);
          assert.equal(rows.length, 1); assert.equal(rows[0].kind, 'staff-reply');
          assert.equal(rows[0].recipient_email, recipient.email);
          const work = processor();
          assert.equal((await work.process(rows[0].id)).state, 'accepted');
          assert.equal((await work.process(rows[0].id)).state, 'already-terminal');
          assert.equal(work.messages.length, 1); assert.equal(work.messages[0].to, recipient.email);
          assert.deepEqual((await owner.query('SELECT status,resolved_at FROM general_support_ticket WHERE id=$1', [created.ticketId])).rows[0], before);
          await assert.rejects(services.reopenTicket(headers(actor), { ticketId: created.ticketId,
            expectedRevision: saved.revision, requestId: randomUUID(), ...viewer(actor) }), error => error.statusCode === 403);
          await services.reopenTicket(headers(recipient), { ticketId: created.ticketId,
            expectedRevision: saved.revision, requestId: randomUUID(), ...viewer(recipient) });
          assert.equal((await ticketState(created.ticketId)).status, 'open');
        }
      });

      await t.test('a resolved requester notice rechecks verified contact between eligibility and fake send', async () => {
        const recipient = await person(), created = await create(recipient);
        await resolve(created.ticketId);
        const saved = await replyStaff(created.ticketId);
        const [notice] = (await notices(created.ticketId)).filter(row => row.source_id === saved.eventId);
        assert.ok(notice);
        const currentRepository = new PostgresDeliveryRepository(workerPool);
        const eligibility = currentRepository.eligibility.bind(currentRepository);
        let reads = 0;
        currentRepository.eligibility = async record => {
          const reason = await eligibility(record);
          if (++reads === 1) {
            assert.equal(reason, null);
            await owner.query('UPDATE "user" SET email_verified=false WHERE id=$1', [recipient.userId]);
          }
          return reason;
        };
        const messages = [];
        const process = createDeliveryProcessor({ repository: currentRepository, deliveryKey, origin: environment.PUBLIC_APP_ORIGIN,
          async send(message) { messages.push(message); return 'unexpected-recipient-send'; } });
        const result = await process(notice.id);
        assert.equal(result.state, 'skipped'); assert.equal(result.reason, 'recipient-unavailable');
        assert.ok(reads >= 2); assert.equal(messages.length, 0);
      });

      await t.test('real delivery and queue insertion failures roll back the whole default create operation', async () => {
        await owner.query(`CREATE FUNCTION fixture_reject_general_mail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Synthetic atomic-mail failure'; END $$`);
        try {
          for (const table of ['public.mail_delivery', 'application_jobs.job']) {
            const before = await counts();
            await owner.query(`CREATE TRIGGER fixture_reject_general_mail BEFORE INSERT ON ${table}
          FOR EACH ROW EXECUTE FUNCTION fixture_reject_general_mail()`);
            try { await assert.rejects(() => create()); }
            finally { await owner.query(`DROP TRIGGER fixture_reject_general_mail ON ${table}`); }
            assert.deepEqual(await counts(), before, 'No ticket, body, event, preference, delivery or job survives enqueue failure');
          }
        } finally { await owner.query('DROP FUNCTION fixture_reject_general_mail()'); }
      });

      await t.test('worker rechecks the current verified native recipient before sending default-produced notices', async () => {
        for (const change of ['email', 'verification']) {
          const created = await create(), [notice] = await notices(created.ticketId), work = processor();
          if (change === 'email') await owner.query('UPDATE "user" SET email=$2 WHERE id=$1', [requester.userId, `changed-${randomUUID()}@example.invalid`]);
          else await owner.query('UPDATE "user" SET email_verified=false WHERE id=$1', [requester.userId]);
          try {
            const result = await work.process(notice.id);
            assert.equal(result.state, 'skipped'); assert.equal(result.reason, 'recipient-unavailable'); assert.equal(work.messages.length, 0);
          } finally { await owner.query('UPDATE "user" SET email=$2,email_verified=true WHERE id=$1', [requester.userId, requester.email]); }
        }
      });

      await t.test('production guest HTTP issues, redeems, consumes and uses one ticket without account authority', async guestTest => {
        // Seed the separate Staff actor before freezing the Auth identity count.
        // Guest actions and both fake deliveries must leave that same setup intact.
        const ordinaryStaff = await person();
        await owner.query("INSERT INTO staff_workspace_membership(user_id,state,role) VALUES($1,'active','staff')", [ordinaryStaff.userId]);
        await owner.query("INSERT INTO general_support_staff_access(user_id,status,membership_revision) VALUES($1,'active',1)", [ordinaryStaff.userId]);
        const authCounts = async () => (await owner.query(`SELECT
      (SELECT count(*)::int FROM "user") AS users,(SELECT count(*)::int FROM session) AS sessions,
      (SELECT count(*)::int FROM account) AS accounts,(SELECT count(*)::int FROM two_factor) AS factors,
      (SELECT count(*)::int FROM verification) AS verifications`)).rows[0];
        const authBefore = await authCounts();
        const guests = runtime.createGuestRuntime(environment), handle = runtime.createGuestRequestHandler({ origin, services: guests });
        let cookie = '';
        async function send(operation, input, expectedStatus = 200) {
          const response = await handle(new Request(`${origin}/api/general-support/guest`, { method: 'POST',
            headers: { host: new URL(origin).host, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
              'x-forwarded-for': '192.0.2.89', 'x-jambo-finance-locale': 'sw', cookie }, body: JSON.stringify({ operation, input }) }));
          assert.equal(response.status, expectedStatus);
          if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
          const value = await response.json();
          return expectedStatus === 200 ? value.data : value;
        }
        assert.equal((await send('status', {})).state, 'required');
        const challengeInput = { email: `general-guest-${randomUUID()}@example.invalid`, locale: 'sw', requestId: randomUUID() };
        const pending = await send('challenge', challengeInput), replay = await send('challenge', challengeInput);
        assert.equal(replay.challenge.id, pending.challenge.id); assert.equal(pending.binding, null); assert.equal(pending.ticketCreated, false);
        const [delivery] = (await owner.query("SELECT * FROM mail_delivery WHERE kind='proof-code' AND source_id=$1", [pending.challenge.id])).rows;
        assert.ok(delivery); assert.ok(delivery.encrypted_payload); assert.equal(delivery.state, 'pending'); assert.equal(delivery.origin, environment.PUBLIC_APP_ORIGIN);
        const code = decryptProofCode(delivery.encrypted_payload, { id: delivery.id, sourceId: delivery.source_id,
          ticketId: delivery.ticket_id, requesterGuestId: delivery.requester_guest_id, challengeGeneration: delivery.challenge_generation,
          recipientEmail: delivery.recipient_email, expiresAt: delivery.expires_at }, deliveryKey);
        const proofJobs = (await owner.query("SELECT data FROM application_jobs.job WHERE data->>'deliveryId'=$1", [delivery.id])).rows;
        assert.equal(proofJobs.length, 2); for (const job of proofJobs) assert.deepEqual(job.data, { deliveryId: delivery.id });
        const wrong = code === '000000' ? '999999' : '000000';
        assert.equal((await send('verify', { challengeId: pending.challenge.id, code: wrong, requestId: randomUUID() }, 400)).code, 'GENERAL_GUEST_CODE_INVALID');
        assert.ok((await owner.query('SELECT encrypted_payload FROM mail_delivery WHERE id=$1', [delivery.id])).rows[0].encrypted_payload);
        const lease = await repository.claim(delivery.id); assert.ok(lease);
        const verifyInput = { challengeId: pending.challenge.id, code, requestId: randomUUID() }, verified = await send('verify', verifyInput);
        assert.equal(verified.state, 'active'); assert.equal(verified.ticketCreated, false);
        assert.deepEqual((await send('verify', verifyInput)).binding, verified.binding);
        const purged = (await owner.query('SELECT state,attempt_token,encrypted_payload,payload_purged_at,payload_purge_reason FROM mail_delivery WHERE id=$1', [delivery.id])).rows[0];
        assert.equal(purged.state, 'sending'); assert.equal(purged.attempt_token, lease.attemptToken); assert.equal(purged.encrypted_payload, null);
        assert.ok(purged.payload_purged_at); assert.equal(purged.payload_purge_reason, 'consumed');
        const creationInput = { subject: 'Synthetic signed-out ticket', body: 'Synthetic private guest body',
          requestId: randomUUID(), expectedBinding: verified.binding };
        const created = await send('create', creationInput), repeated = await send('create', creationInput);
        assert.equal(created.ticketCreated, true); assert.equal(created.ticketId, verified.binding.ticketId); assert.equal(repeated.eventId, created.eventId);
        const view = await send('read', { ticketId: created.ticketId }); assert.equal(view.messages.length, 1);
        const threadRequest = { ticketId: created.ticketId, includeThread: true };
        const bundled = await send('status', threadRequest);
        assert.deepEqual(bundled.binding, verified.binding);
        assert.deepEqual([bundled.ticket, bundled.messages, bundled.nextAfter], [view.ticket, view.messages, view.nextAfter]);
        for (const key of ['viewerUserId', 'viewerSessionId', 'userId', 'guestId', 'proofId', 'codeDigest', 'browserDigest']) assert.ok(!JSON.stringify(view).includes(`"${key}"`));
        const wrongTicket = await send('status', { ticketId: randomUUID(), includeThread: true });
        assert.equal(Object.hasOwn(wrongTicket, 'ticket'), false);
        assert.equal(Object.hasOwn(wrongTicket, 'messages'), false);
        assert.equal((await send('read', { ticketId: randomUUID() }, 403)).code, 'GENERAL_GUEST_ACCESS_REQUIRED');
        await send('reply', { ticketId: created.ticketId, body: 'Synthetic requester follow-up', requestId: randomUUID(), expectedBinding: verified.binding });
        await replyStaff(created.ticketId);
        await resolve(created.ticketId);
        const resolvedState = (await owner.query('SELECT status,resolved_at FROM general_support_ticket WHERE id=$1', [created.ticketId])).rows[0];
        let lastReply;
        for (const actor of [ordinaryStaff, admin]) {
          const input = { requestId: randomUUID(), body: 'A fictional response to the resolved guest' };
          lastReply = await replyStaff(created.ticketId, input, actor);
          assert.deepEqual(await replyStaff(created.ticketId, input, actor), lastReply);
          const rows = (await notices(created.ticketId)).filter(row => row.source_id === lastReply.eventId);
          assert.equal(rows.length, 1); assert.equal(rows[0].kind, 'staff-reply');
          const work = processor();
          assert.equal((await work.process(rows[0].id)).state, 'accepted');
          assert.equal((await work.process(rows[0].id)).state, 'already-terminal');
          assert.equal(work.messages.length, 1); assert.equal(work.messages[0].to, challengeInput.email);
          assert.deepEqual((await owner.query('SELECT status,resolved_at FROM general_support_ticket WHERE id=$1', [created.ticketId])).rows[0], resolvedState);
        }
        await assert.rejects(services.reopenTicket(headers(admin), { ticketId: created.ticketId,
          expectedRevision: lastReply.revision, requestId: randomUUID(), ...viewer(admin) }), error => error.statusCode === 403);
        await send('reopen', { ticketId: created.ticketId, expectedRevision: lastReply.revision, requestId: randomUUID(), expectedBinding: verified.binding });
        assert.equal((await send('read', { ticketId: created.ticketId })).ticket.status, 'open');
        const guestNotices = await notices(created.ticketId);
        assert.deepEqual(guestNotices.map(row => row.kind), ['received', 'staff-reply', 'resolved', 'staff-reply', 'staff-reply']);
        for (const notice of guestNotices) { assert.equal(notice.requester_user_id, null); assert.equal(notice.locale, 'sw'); assert.equal(notice.recipient_email, challengeInput.email); assert.equal(notice.origin, environment.PUBLIC_APP_ORIGIN); }
        if (process.env.JAMBO_GUEST_NATIVE_PERFORMANCE === '1') {
          await guestTest.test('time guest first-page requests on the restricted runtime', async benchmark => {
            const methods = {
              async legacy() {
                const status = await send('status', { ticketId: created.ticketId });
                assert.deepEqual(status.binding, verified.binding);
                return send('read', { ticketId: created.ticketId });
              },
              combined: () => send('status', threadRequest),
            };
            const connect = pool.connect;
            let checkouts;
            pool.connect = function (callback) {
              if (!checkouts) return connect.call(this, callback);
              const samples = checkouts, start = performance.now();
              const record = () => samples.push(performance.now() - start);
              if (typeof callback !== 'function') return connect.call(this).finally(record);
              return connect.call(this, (error, client, release) => { record(); callback(error, client, release); });
            };
            benchmark.after(() => { pool.connect = connect; });
            const round = value => Math.round(value * 1000) / 1000;
            const cohorts = [];
            for (const length of ['ordinary', 'long']) {
              if (length === 'long') {
                await owner.query(`INSERT INTO general_support_message(ticket_id,message_number,author_guest_id,author_role,request_id,body)
                SELECT ticket.id,n,ticket.requester_guest_id,'guest',gen_random_uuid(),'Synthetic guest timing message'
                FROM general_support_ticket ticket CROSS JOIN generate_series(6,60) n WHERE ticket.id=$1`, [created.ticketId]);
                await owner.query('UPDATE general_support_ticket SET last_message_number=60 WHERE id=$1', [created.ticketId]);
              }
              const count = length === 'ordinary' ? 5 : 25;
              for (const workload of Object.values(methods)) assert.equal((await workload()).messages.length, count);
              for (const poolState of ['warm', 'coldPool']) {
                const samples = { legacy: [], combined: [] };
                const failures = { legacy: 0, combined: 0 };
                for (let index = 0; index < 20; index++) {
                  for (const method of index % 2 ? ['combined', 'legacy'] : ['legacy', 'combined']) {
                    if (poolState === 'coldPool') {
                      while (pool.idleCount) (await pool.connect()).release(true);
                      assert.equal(pool.totalCount, 0);
                    } else assert.ok(pool.idleCount > 0);
                    checkouts = [];
                    const started = performance.now();
                    const observed = runtime.observe(methods[method]);
                    const result = await observed.done;
                    const elapsedMs = performance.now() - started;
                    if (result.ok && result.value.messages.length === count) samples[method].push({ elapsedMs,
                      statements: observed.queries.length, poolWaitMs: checkouts.reduce((total, value) => total + value, 0) });
                    else failures[method]++;
                    checkouts = undefined;
                  }
                }
                for (const [method, rows] of Object.entries(samples)) {
                  const stats = Object.fromEntries(['elapsedMs', 'statements', 'poolWaitMs'].map(field => {
                    const values = rows.map(row => row[field]).sort((a, b) => a - b);
                    const percentile = fraction => values.length ? round(values[Math.ceil(values.length * fraction) - 1]) : null;
                    return [field, { p50: percentile(0.5), p95: percentile(0.95) }];
                  }));
                  cohorts.push({ length, poolState, method, samples: rows.length, failures: failures[method], ...stats });
                }
              }
            }
            const blocker = await owner.connect();
            let waiting, observedLockWaitMs;
            try {
              await blocker.query('BEGIN');
              await blocker.query('SELECT id FROM general_support_ticket WHERE id=$1 FOR UPDATE', [created.ticketId]);
              waiting = runtime.observe(methods.combined);
              const deadline = performance.now() + 2_000;
              let blocked = false;
              while (performance.now() < deadline && !blocked) {
                for (const pid of waiting.pids) {
                  const { rows: [row] } = await owner.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [blocker.processID, pid]);
                  if (row.blocked) { blocked = true; break; }
                }
                if (!blocked) await delay(10);
              }
              assert.ok(blocked, 'The independent ticket lock must block the bundled first page');
              const started = performance.now(); await delay(40); observedLockWaitMs = round(performance.now() - started);
            } finally {
              try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
            }
            assert.equal((await waiting.done).ok, true);
            benchmark.diagnostic(`GUEST_NATIVE_PERFORMANCE ${JSON.stringify({ cohorts, observedLockWaitMs,
              scope: 'Same restricted guest handler and fixture, legacy request sequence and combined request. Cold pool empties app connections. Timed samples are uncontended.' })}`);
            assert.ok(cohorts.every(cohort => cohort.failures === 0 && cohort.samples === 20));
          });
        }
        assert.equal((await send('close', { expectedBinding: verified.binding, requestId: randomUUID() })).state, 'required');
        const work = processor(); assert.equal((await work.process(guestNotices[0].id)).state, 'accepted'); assert.equal(work.messages.length, 1);
        assert.ok(work.messages[0].html.includes(`${environment.PUBLIC_APP_ORIGIN}/sw/support/${created.ticketId}`));
        assert.deepEqual(await authCounts(), authBefore, 'Guest verification creates no Auth account/session/factor or verification record');
      });
      await t.test('local and ngrok guest transport keep their cookies while one shared outbound worker accepts code and ticket notices', async () => {
        const configured = { ...environment }, guests = runtime.createGuestRuntime(configured);
        // A factory captures reviewed outbound configuration; later object changes
        // and request transport do not select a different queue/portal origin.
        configured.PUBLIC_APP_ORIGIN = 'https://later-unselected-origin.example.invalid';
        for (const transport of ['http://localhost:43001', 'https://support-instance.ngrok-free.dev']) {
          assert.notEqual(transport, environment.PUBLIC_APP_ORIGIN);
          const handle = runtime.createGuestRequestHandler({ origin: transport, services: guests });
          let cookie = '', lastSetCookie;
          async function send(operation, input) {
            const response = await handle(new Request(`${transport}/api/general-support/guest`, { method: 'POST',
              headers: { host: new URL(transport).host, origin: transport, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
                'x-forwarded-for': '192.0.2.90', 'x-jambo-finance-locale': 'sw', cookie }, body: JSON.stringify({ operation, input }) }));
            assert.equal(response.status, 200);
            if (response.headers.get('set-cookie')) { lastSetCookie = response.headers.get('set-cookie'); cookie = lastSetCookie.split(';')[0]; }
            return (await response.json()).data;
          }
          assert.equal((await send('status', {})).state, 'required');
          for (const attribute of ['Path=/', 'HttpOnly', 'SameSite=Strict']) assert.ok(lastSetCookie.includes(attribute));
          assert.ok(!lastSetCookie.includes('Domain='));
          const secure = new URL(transport).protocol === 'https:';
          assert.equal(lastSetCookie.startsWith('__Host-jambo-finance-general-support='), secure);
          assert.equal(lastSetCookie.includes('; Secure'), secure);
          if (!secure) assert.ok(lastSetCookie.startsWith('jambo-finance-general-support='));
          const pending = await send('challenge', { email: `transport-${randomUUID()}@example.invalid`, locale: 'sw', requestId: randomUUID() });
          const [delivery] = (await owner.query("SELECT * FROM mail_delivery WHERE kind='proof-code' AND source_id=$1", [pending.challenge.id])).rows;
          assert.equal(delivery.origin, environment.PUBLIC_APP_ORIGIN); assert.notEqual(delivery.origin, transport);
          const code = decryptProofCode(delivery.encrypted_payload, { id: delivery.id, sourceId: delivery.source_id,
            ticketId: delivery.ticket_id, requesterGuestId: delivery.requester_guest_id, challengeGeneration: delivery.challenge_generation,
            recipientEmail: delivery.recipient_email, expiresAt: delivery.expires_at }, deliveryKey);
          const work = processor(); assert.equal((await work.process(delivery.id)).state, 'accepted'); assert.equal(work.messages.length, 1);
          const verified = await send('verify', { challengeId: pending.challenge.id, code, requestId: randomUUID() });
          assert.equal(verified.state, 'active'); assert.equal(lastSetCookie.includes('; Secure'), secure);
          const created = await send('create', { subject: 'Shared outbound origin', body: 'Synthetic transport regression',
            requestId: randomUUID(), expectedBinding: verified.binding });
          const [notice] = await notices(created.ticketId);
          assert.equal(notice.origin, environment.PUBLIC_APP_ORIGIN); assert.notEqual(notice.origin, transport);
          assert.equal((await work.process(notice.id)).state, 'accepted'); assert.equal(work.messages.length, 2);
          assert.ok(work.messages[1].html.includes(`${environment.PUBLIC_APP_ORIGIN}/sw/support/${created.ticketId}`));
          assert.ok(!work.messages[1].html.includes(`${transport}/sw/support/`));
        }
      });
    });
  });

  describe('Supervised worker', () => {
    const require = createRequire(new URL('../../package.json', import.meta.url));
    const { Request } = globalThis;
    const { Pool } = require('pg');
    const { drizzle } = require('drizzle-orm/node-postgres');
    const { sql } = require('drizzle-orm');

    test('restricted supervised queue lifecycle processes real durable work without provider access', { timeout: 30000 }, async t => {
      const requireMail = createRequire(new URL('../../../../packages/mail/package.json', import.meta.url));
      const { PgBoss } = requireMail('pg-boss');
      const [
        { createGeneralSupportMailFixture }, { PostgresDeliveryRepository }, { createDeliveryProcessor },
        { deliveryQueueName }, { createDeliveryQueue, fromDrizzle },
      ] = await Promise.all([
        import('../database/general-support-mail-fixture.mjs'), import('../../../worker/dist/postgres-repository.js'),
        import('../../../worker/dist/process-delivery.js'), import('@jambo-finance/mail/contracts'), import('@jambo-finance/mail/queue'),
      ]);
      const fixture = await createGeneralSupportMailFixture(), owner = fixture.pool;
      const role = 'fixture_general_mail_worker';
      let pool, boss;
      t.after(async () => {
        try { if (boss) await boss.stop({ graceful: true, timeout: 3000 }); }
        finally { try { if (pool) await pool.end(); } finally { await fixture.close(); } }
      });
      t.diagnostic(`Owned socket fixture ${fixture.directory}; actual queue/processor with a fake mail sender`);
      await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
      await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
      for (const statement of buildGeneralSupportMailGrantStatements(role, 'worker')) await owner.query(statement);
      pool = new Pool({ ...owner.options, user: role, max: 2 });
      assert.equal((await pool.query('SELECT inet_server_addr() AS address,current_user AS name')).rows[0].address, null);
      assert.equal((await owner.query('SELECT has_schema_privilege($1,$2,$3) AS allowed', [role, 'application_jobs', 'CREATE'])).rows[0].allowed, false);
      assert.equal((await owner.query('SELECT has_table_privilege($1,$2,$3) AS allowed', [role, 'application_jobs.version', 'UPDATE'])).rows[0].allowed, false);
      assert.equal((await owner.query('SELECT has_column_privilege($1,$2,$3,$4) AS allowed', [role, 'application_jobs.version', 'version', 'UPDATE'])).rows[0].allowed, false);
      assert.equal((await owner.query('SELECT has_column_privilege($1,$2,$3,$4) AS allowed', [role, 'application_jobs.version', 'monitor_backoff_on', 'UPDATE'])).rows[0].allowed, true);
      await assert.rejects(pool.query("SELECT application_jobs.create_queue('forbidden-worker-queue','{}'::jsonb)"), error => error.code === '42501');

      const now = (await owner.query('SELECT clock_timestamp() AS now')).rows[0].now;
      const expiresAt = new Date(now.getTime() + 600000), accessId = randomUUID(), challengeId = randomUUID();
      const ticketId = randomUUID(), guestId = randomUUID(), deliveryId = randomUUID();
      await owner.query(`INSERT INTO general_support_guest_access
    (id,ticket_id,guest_id,email,browser_digest,created_at,updated_at)
    VALUES($1,$2,$3,'worker@example.invalid',$4,$5,$5)`, [accessId, ticketId, guestId, 'a'.repeat(64), now]);
      await owner.query(`INSERT INTO general_support_guest_challenge
    (id,access_id,generation,recipient_email,code_digest,eligible,request_id,expires_at,created_at)
    VALUES($1,$2,1,'worker@example.invalid',$3,true,$4,$5,$6)`, [challengeId, accessId, 'b'.repeat(64), randomUUID(), expiresAt, now]);
      const queue = createDeliveryQueue({ deliveryKey: Buffer.alloc(32, 5) });
      await drizzle({ client: owner }).transaction(transaction => queue.enqueueProofCode(fromDrizzle(transaction, sql), {
        deliveryId, challengeId, ticketId, guestId, generation: 1, recipientEmail: 'worker@example.invalid',
        locale: 'en', origin: 'https://tax-filing-case-fixture.example.test', expiresAt, code: '123456',
      }));
      let sends = 0;
      const processor = createDeliveryProcessor({ repository: new PostgresDeliveryRepository(pool),
        deliveryKey: Buffer.alloc(32, 5), origin: 'https://tax-filing-case-fixture.example.test',
        send: async message => { sends++; assert.equal(message.to, 'worker@example.invalid'); assert.ok(message.text.includes('123456')); return 'synthetic-worker-acceptance'; },
      });
      boss = new PgBoss({ host: owner.options.host, port: owner.options.port, user: role,
        database: 'postgres', password: '', ssl: false, max: 2, connectionTimeoutMillis: 5000,
        options: '-c statement_timeout=5000', schema: 'application_jobs', migrate: false,
        createSchema: false, schedule: false, supervise: true, useListenNotify: false, persistWarnings: false });
      const errors = [];
      boss.on('error', error => errors.push(error.code ?? error.name));
      await boss.start();
      assert.equal(await boss.schemaVersion(), 46);
      await boss.work(deliveryQueueName, { localConcurrency: 1, batchSize: 1, pollingIntervalSeconds: 1 },
        async jobs => { const job = jobs[0]; return processor(job.data.deliveryId, job.signal, job.retryCount >= 5); });
      const deadline = Date.now() + 5000;
      while (true) {
        const row = (await owner.query(`SELECT m.state,j.state AS job_state FROM mail_delivery m
      JOIN application_jobs.job j ON j.id=m.id AND j.name=$2 WHERE m.id=$1`, [deliveryId, deliveryQueueName])).rows[0];
        if (row.state === 'accepted' && row.job_state === 'completed') break;
        assert.ok(Date.now() < deadline, 'Restricted worker must settle its owned job within five seconds');
        await delay(20);
      }
      await boss.supervise(deliveryQueueName, { reindex: false });
      assert.equal(sends, 1);
      assert.deepEqual(errors, []);
      assert.equal((await owner.query('SELECT encrypted_payload FROM mail_delivery WHERE id=$1', [deliveryId])).rows[0].encrypted_payload, null);
      await assert.rejects(pool.query('SELECT secret FROM two_factor WHERE false'), error => error.code === '42501');
      await assert.rejects(pool.query('UPDATE "user" SET email_verified=true WHERE false'), error => error.code === '42501');
    });

    test('the supervised worker delivers Staff email and opted-in push through restricted roles and parks both queues', { timeout: 30000 }, async t => {
      const [{ createGeneralSupportMailFixture }, { startWorker }, { staffNoticeQueueName },
        { enqueueGeneralSupportStaffNotice, enqueueStaffPushTest, fromDrizzle }, { requestMailWake, readMailWorkerSnapshot }] = await Promise.all([
        import('../database/general-support-mail-fixture.mjs'), import('../../../worker/dist/main.js'),
        import('@jambo-finance/mail/contracts'), import('@jambo-finance/mail/queue'), import('@jambo-finance/mail/wake'),
      ]);
      const fixture = await createGeneralSupportMailFixture(), owner = fixture.pool;
      const role = 'fixture_staff_notice_worker', webRole = 'fixture_staff_notice_web';
      const socketPath = join(fixture.directory, 'staff-mail.sock'), origin = 'https://staff-work-fixture.example.test';
      let worker, web;
      t.after(async () => {
        try { await worker?.stop(); }
        finally { try { await web?.end(); } finally { await fixture.close(); } }
      });
      const migration = await readFile(new URL('../../migrations/0017_general_support_staff_notices.sql', import.meta.url), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint').filter(value => value.trim())) await owner.query(statement);
      await applyStaffNoticeScopeCandidate(owner);
      await owner.query(`SELECT application_jobs.create_queue($1,'{"policy":"standard","partition":false,"notify":false}'::jsonb)`, [staffNoticeQueueName]);
      await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
      for (const account of [role, webRole]) await owner.query(`CREATE ROLE ${account} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
      for (const statement of [...buildGeneralSupportMailGrantStatements(role, 'worker', { staffDelivery: true }),
        ...buildGeneralSupportMailGrantStatements(webRole, 'web'), ...buildGeneralSupportGrantStatements(webRole, { staffDelivery: true })]) {
        await owner.query(statement);
      }
      const { rows: [access] } = await owner.query(`SELECT
        has_column_privilege($1,'session','token','SELECT') AS tokens,
        has_column_privilege($1,'general_support_message','body','SELECT') AS message,
        has_column_privilege($1,'staff_notice_delivery','notice_scope','SELECT') AS notice_scope,
        has_column_privilege($1,'staff_push_subscription','endpoint','SELECT') AS endpoint,
        has_table_privilege($1,'staff_push_subscription','DELETE') AS remove,
        has_column_privilege($2,'staff_notice_delivery','state','UPDATE') AS maker_update`, [role, webRole]);
      assert.deepEqual(access, { tokens: false, message: false, notice_scope: true, endpoint: true, remove: true, maker_update: false });
      web = new Pool({ ...owner.options, user: webRole, max: 1 });
      const ticketId = randomUUID(), eventId = randomUUID(), noticeId = randomUUID(), subscriptionId = randomUUID(), signInId = randomUUID();
      const staff = 'synthetic-staff', requester = 'synthetic-requester', sessionId = 'synthetic-native-session';
      const recipientEmail = 'staff@example.invalid';
      await owner.query(`INSERT INTO "user"(id,name,email,email_verified) VALUES ($1,'Synthetic Staff',$2,true),($3,'Synthetic Requester','requester@example.invalid',true)`, [staff, recipientEmail, requester]);
      await owner.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES ($1,'staff','active')`, [staff]);
      await owner.query(`INSERT INTO general_support_staff_access(user_id,status,membership_revision) VALUES ($1,'active',1)`, [staff]);
      await owner.query(`INSERT INTO "session"(id,token,user_id,updated_at,expires_at)
        VALUES ($1,'synthetic-unused-token',$2,clock_timestamp(),clock_timestamp()+interval '1 hour')`, [sessionId, staff]);
      await owner.query(`INSERT INTO session_reference(token_fingerprint,native_session_id,user_id,sign_in_id,retain_until)
        VALUES (repeat('a',64),$1,$2,$3,clock_timestamp()+interval '2 hours')`, [sessionId, staff, signInId]);
      await owner.query(`INSERT INTO sign_in_policy(sign_in_id,user_id,signed_in_at,absolute_expires_at,last_activity_at,revision)
        SELECT $1,$2,now,now+interval '1 hour',now,$3 FROM (SELECT clock_timestamp() AS now) clock`, [signInId, staff, randomUUID()]);
      await owner.query(`INSERT INTO staff_push_subscription(id,user_id,session_id,membership_revision,endpoint,p256dh,auth,locale)
        VALUES ($1,$2,$3,1,'https://fcm.googleapis.com/fcm/send/synthetic',repeat('A',87),repeat('A',22),'sw')`, [subscriptionId, staff, sessionId]);
      await owner.query(`INSERT INTO general_support_ticket(id,requester_user_id,requester_email,subject,creation_request_id,
        assignee_user_id,assignee_role,assignee_staff_revision,assignee_membership_revision,revision)
        VALUES ($1,$2,'requester@example.invalid','Synthetic protected ticket subject',$3,$4,'staff',1,1,2)`, [ticketId, requester, randomUUID(), staff]);
      await owner.query(`INSERT INTO general_support_event(id,ticket_id,actor_kind,actor_user_id,actor_session_id,request_id,action,
        previous_revision,revision,target_staff_user_id,target_staff_revision,target_membership_revision)
        VALUES ($1,$2,'user',$3,$4,$5,'ticket.assigned',1,2,$3,1,1)`, [eventId, ticketId, staff, sessionId, randomUUID()]);
      await owner.query(`INSERT INTO general_support_staff_notice(id,ticket_id,kind,source_id,recipient_user_id,recipient_role,staff_revision,membership_revision)
        VALUES ($1,$2,'assigned',$3,$4,'staff',1,1)`, [noticeId, ticketId, eventId, staff]);

      const databaseUrl = new URL('postgresql://localhost/postgres');
      databaseUrl.username = role;
      databaseUrl.searchParams.set('host', fixture.directory);
      databaseUrl.searchParams.set('port', String(owner.options.port));
      const messages = [], pushes = [], logs = [];
      const vapid = createECDH('prime256v1'), publicKey = vapid.generateKeys('base64url');
      worker = await startWorker({ DATABASE_URL: databaseUrl.href, PUBLIC_APP_ORIGIN: origin, MAIL_WAKE_SOCKET_PATH: socketPath,
        MAIL_DELIVERY_KEY: Buffer.alloc(32, 5).toString('base64'), MAIL_POLL_SECONDS: '1',
        ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email', ZEPTOMAIL_FROM_ADDRESS: 'worker@example.invalid', ZEPTOMAIL_SEND_TOKEN: 'synthetic',
        STAFF_NOTICE_DELIVERY_ENABLED: 'true', STAFF_WEB_PUSH_ENABLED: 'true', STAFF_WEB_PUSH_SUBJECT: 'mailto:worker@example.invalid',
        STAFF_WEB_PUSH_PUBLIC_KEY: publicKey, STAFF_WEB_PUSH_PRIVATE_KEY: vapid.getPrivateKey('base64url'),
      }, event => logs.push(event), {
        async send(message) { messages.push(message); return 'synthetic-acceptance'; },
        async push(device, payload) { pushes.push({ id: device.id, payload }); return 'accepted'; },
      });
      const workerEvents = () => logs.map(({ event, state, reason }) => ({ event, state, reason }));
      const safeDeliveries = async () => (await owner.query('SELECT channel,state,reason,attempts FROM staff_notice_delivery ORDER BY channel,state')).rows;
      async function parked(deliveries) {
        const deadline = performance.now() + 8000;
        while (performance.now() < deadline) {
          const snapshot = await readMailWorkerSnapshot(socketPath);
          const { rows: [row] } = await owner.query(`SELECT
            (SELECT count(*)::int FROM pg_stat_activity WHERE usename=$1) AS connections,
            (SELECT count(*)::int FROM application_jobs.job WHERE name=$2 AND state='completed') AS completed`, [role, staffNoticeQueueName]);
          if (snapshot.phase === 'idle' && row.connections === 0 && row.completed === deliveries) {
            assert.equal(snapshot.queuedCount, 0);
            assert.equal(snapshot.nextDueAt, null);
            return;
          }
          await delay(20);
        }
        assert.fail(`Staff worker failed to park after ${deliveries} jobs. Outcomes: ${JSON.stringify(await safeDeliveries())}. Events: ${JSON.stringify(workerEvents())}`);
      }
      await parked(0);
      await drizzle({ client: web }).transaction(async transaction => {
        const db = fromDrizzle(transaction, sql);
        await enqueueGeneralSupportStaffNotice(db, { noticeId, recipientEmail, locale: 'en', subscriptions: [] });
        await enqueueStaffPushTest(db, { subscriptionId, requestId: randomUUID(), locale: 'sw' });
      });
      await requestMailWake({ socketPath });
      await parked(2);
      const expectedDeliveryDiagnostics = `Outcomes: ${JSON.stringify(await safeDeliveries())}. Events: ${JSON.stringify(workerEvents())}`;
      assert.equal(messages.length, 1, expectedDeliveryDiagnostics);
      assert.equal(messages[0].to, recipientEmail);
      assert.ok(messages[0].text.includes(`${origin}/en/staff/work/general-support/${ticketId}`));
      assert.ok(!messages[0].text.includes('Synthetic protected ticket subject'));
      assert.equal(pushes.length, 1, expectedDeliveryDiagnostics);
      const { rows: delivered } = await owner.query('SELECT id,channel,state FROM staff_notice_delivery ORDER BY channel');
      assert.deepEqual(delivered.map(({ channel, state }) => ({ channel, state })), [
        { channel: 'email', state: 'accepted' }, { channel: 'push', state: 'accepted' },
      ]);
      assert.deepEqual(pushes, [{ id: subscriptionId, payload: { id: delivered[1].id, locale: 'sw', test: true } }]);

      await owner.query('UPDATE sign_in_policy SET locked_at=clock_timestamp() WHERE sign_in_id=$1', [signInId]);
      await drizzle({ client: web }).transaction(transaction => enqueueGeneralSupportStaffNotice(fromDrizzle(transaction, sql), {
        noticeId, recipientEmail: null, locale: 'en', subscriptions: [{ id: subscriptionId, locale: 'sw' }],
      }));
      await requestMailWake({ socketPath });
      await parked(3);
      assert.equal(pushes.length, 1, `Explicit lock must suppress the new push. Outcomes: ${JSON.stringify(await safeDeliveries())}.`);
      assert.equal((await owner.query('SELECT state FROM staff_notice_delivery WHERE notice_id=$1 AND channel=\'push\'', [noticeId])).rows[0].state, 'skipped');
    });

    test('the supervised worker wakes from idle and delivers the committed original code after a producer crash', { timeout: 90000 }, async t => {
      const [{ createGeneralSupportMailFixture }, { startWorker }, { deliveryQueueName, deliveryReviewReason }, { readMailWorkerSnapshot }] = await Promise.all([
        import('../database/general-support-mail-fixture.mjs'), import('../../../worker/dist/main.js'),
        import('@jambo-finance/mail/contracts'), import('@jambo-finance/mail/wake'),
      ]);
      const fixture = await createGeneralSupportMailFixture(), owner = fixture.pool;
      const workerRole = 'fixture_parked_mail_worker', webRole = 'fixture_parked_mail_web';
      const origin = 'https://tax-filing-case-fixture.example.test';
      const socketPath = join(fixture.directory, 'mail.sock');
      const keys = { GENERAL_SUPPORT_PROOF_KEY: Buffer.alloc(32, 61).toString('base64'),
        MAIL_DELIVERY_KEY: Buffer.alloc(32, 62).toString('base64'), PUBLIC_APP_ORIGIN: origin,
        MAIL_WAKE_SOCKET_PATH: socketPath };
      const children = new Map();
      let worker, webPool, runtime;
      t.after(async () => {
        try {
          for (const [child, exited] of children) {
            child.kill('SIGKILL');
            await exited;
          }
          await worker?.stop();
        } finally {
          runtime?.close();
          try { await webPool?.end(); } finally { await fixture.close(); }
        }
      });

      await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
      for (const role of [workerRole, webRole]) {
        await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
      }
      for (const statement of [...buildGeneralSupportMailGrantStatements(workerRole, 'worker'),
        ...buildNeonRuntimeGrantStatements(webRole, { staffWorkspace: true }), ...buildGeneralSupportGrantStatements(webRole),
        ...buildGeneralSupportMailGrantStatements(webRole, 'web')]) await owner.query(statement);
      await owner.query(`ALTER ROLE ${workerRole} SET log_statement = 'all'`);

      const databaseUrl = new URL('postgresql://localhost/postgres');
      databaseUrl.username = workerRole;
      databaseUrl.searchParams.set('host', fixture.directory);
      databaseUrl.searchParams.set('port', String(owner.options.port));
      const workerEnvironment = { ...keys, DATABASE_URL: databaseUrl.href,
        MAIL_POLL_SECONDS: '1', MAIL_WORKER_CONCURRENCY: '2',
        MAIL_SEND_STARTS_PER_SECOND: '2', ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
        ZEPTOMAIL_FROM_ADDRESS: 'worker@example.invalid', ZEPTOMAIL_SEND_TOKEN: 'synthetic-key' };

      await t.test('the worker rejects a queue with an incompatible schema version', async () => {
        const changed = await owner.query('UPDATE application_jobs.version SET version=47 WHERE version=46');
        assert.equal(changed.rowCount, 1);
        let incompatibleWorker;
        try {
          incompatibleWorker = await startWorker(workerEnvironment, () => {}, {
            async send() { assert.fail('An incompatible queue must never send mail'); },
          });
          const snapshot = await until(async () => {
            const state = await readMailWorkerSnapshot(socketPath);
            return state.phase === 'idle' || state.phase === 'degraded' ? state : undefined;
          }, 'Worker must finish checking the incompatible queue');
          assert.equal(snapshot.phase, 'degraded');
          assert.equal(snapshot.observedAt, null);
          assert.deepEqual((await owner.query('SELECT version FROM application_jobs.version')).rows, [{ version: 47 }]);
        } finally {
          try { await incompatibleWorker?.stop(); }
          finally { await owner.query('UPDATE application_jobs.version SET version=46 WHERE version=47'); }
        }
      });

      webPool = new Pool({ ...owner.options, user: webRole, max: 1, application_name: 'fixture_parked_mail_web' });
      runtime = await createGeneralSupportRuntime(webPool, { fixtureOwnerPool: owner, mail: true, mailOrigin: origin });
      const handle = runtime.createGuestRequestHandler({ origin, services: runtime.createGuestRuntime(keys) });
      const messages = [];
      const sendConnections = [];
      let producerExit;
      let interruptSubmission = false;
      worker = await startWorker(workerEnvironment, () => {}, {
        async send(message) {
          if (producerExit) await producerExit;
          const { rows } = await owner.query('SELECT DISTINCT application_name FROM pg_stat_activity WHERE usename=$1 ORDER BY application_name', [workerRole]);
          sendConnections.push(rows.map(row => row.application_name));
          messages.push(message);
          if (interruptSubmission) throw new Error('Synthetic response lost after submission');
          return 'synthetic-worker-acceptance';
        },
      });

      async function until(predicate, failure, milliseconds = 8000) {
        const end = performance.now() + milliseconds;
        while (performance.now() < end) {
          const result = await predicate();
          if (result) return result;
          await delay(20);
        }
        assert.fail(failure);
      }
      async function idle() {
        return until(async () => {
          const snapshot = await readMailWorkerSnapshot(socketPath);
          if (snapshot.phase !== 'idle') return;
          const { rows: [row] } = await owner.query('SELECT count(*)::int AS count FROM pg_stat_activity WHERE usename=$1', [workerRole]);
          if (!row.count) return snapshot;
        }, 'Worker must report idle after both PostgreSQL pools close');
      }
      const statementCount = async () => (await fixture.readServerLog())
        .split('\n').filter(line => /LOG:\s+(?:statement:|execute )/.test(line)).length;
      const startupIdle = await idle();
      assert.equal(startupIdle.concurrency, 2);
      assert.equal(startupIdle.sendStartsPerSecond, 2);

      async function request(cookie, operation, input) {
        const response = await handle(new Request(`${origin}/api/general-support/guest`, { method: 'POST',
          headers: { host: new URL(origin).host, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
            'x-forwarded-for': '192.0.2.89', cookie }, body: JSON.stringify({ operation, input }) }));
        assert.equal(response.status, 200);
        return { data: (await response.json()).data, cookie: response.headers.get('set-cookie')?.split(';', 1)[0] };
      }

      async function issue(cookie, input, crash) {
        // The disposable child runs the actual handler and protected transaction.
        // Observe COMMIT on the fixture connection so there is no product failpoint.
        const child = spawn(process.execPath, ['--input-type=module', '--eval', `
        import assert from 'node:assert/strict';
        import { once } from 'node:events';
        import process from 'node:process';
        import pg from 'pg';
        import { createGeneralSupportRuntime } from './tests/database/general-support-runtime.mjs';
        const [fixture] = await once(process, 'message');
        const owner = new pg.Pool({ ...fixture.database, user: 'tax_filing_case_schema_fixture' });
        const pool = new pg.Pool({ ...fixture.database, user: fixture.webRole, application_name: 'fixture_parked_mail_producer' });
        const runtime = await createGeneralSupportRuntime(pool, { fixtureOwnerPool: owner, mail: true, mailOrigin: fixture.origin });
        try {
          const handle = runtime.createGuestRequestHandler({ origin: fixture.origin, services: runtime.createGuestRuntime(fixture.keys) });
          const request = new Request(fixture.origin + '/api/general-support/guest', { method: 'POST',
            headers: { host: new URL(fixture.origin).host, origin: fixture.origin, 'sec-fetch-site': 'same-origin',
              'content-type': 'application/json', 'x-forwarded-for': '192.0.2.89', cookie: fixture.cookie },
            body: JSON.stringify({ operation: 'challenge', input: fixture.input }) });
          const watched = runtime.observe(() => handle(request), async ({ sql }, run) => {
            if (!/^commit\\s*;?$/i.test(sql.trim())) return run();
            const permit = once(process, 'message');
            process.send('before-commit');
            assert.equal((await permit)[0], 'commit');
            const result = await run();
            if (fixture.crash) process.kill(process.pid, 'SIGKILL');
            return result;
          });
          const result = await watched.done;
          assert.ok(result.ok && result.value.status === 200, 'The fixture challenge handler must return success');
        } finally {
          runtime.close();
          await Promise.all([pool.end(), owner.end()]);
          process.disconnect();
        }
      `], { cwd: new URL('../../', import.meta.url), env: { MAIL_WAKE_SOCKET_PATH: socketPath },
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
        let stderr = '';
        child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
        const exited = once(child, 'exit');
        children.set(child, exited);
        const reachedCommit = Promise.race([once(child, 'message', { signal: globalThis.AbortSignal.timeout(15000) }),
          exited.then(([code, signal]) => { throw new Error(`Fixture web process exited before COMMIT (${code ?? signal}). ${stderr}`); })]);
        child.send({ database: { host: fixture.directory, port: owner.options.port, database: 'postgres',
          ssl: false, max: 1, connectionTimeoutMillis: 5000 }, webRole, keys, origin, cookie, input, crash });
        assert.equal((await reachedCommit)[0], 'before-commit');
        return { child, exited };
      }

      for (const crash of [true, false]) {
        const bootstrap = await request('', 'status', {});
        assert.equal(bootstrap.data.state, 'required');
        assert.ok(bootstrap.cookie);
        const input = { email: `${randomUUID()}@example.invalid`, locale: 'en', requestId: randomUUID() };
        const priorSends = messages.length;
        const producer = await issue(bootstrap.cookie, input, crash);
        // The pre-commit socket signal has already been acknowledged. Keep the
        // producer transaction open to prove the worker does not park on an empty read.
        await until(async () => {
          const { rows: [row] } = await owner.query(`SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE usename=$1 AND wait_event_type='Lock' AND wait_event='advisory'`, [workerRole]);
          return row.count > 0;
        }, 'Worker must wait for the acknowledged producer transaction to settle', 3500);
        assert.equal(messages.length, priorSends);
        assert.equal((await owner.query('SELECT id FROM general_support_guest_challenge WHERE request_id=$1', [input.requestId])).rowCount, 0);

        producerExit = crash ? producer.exited : undefined;
        producer.child.send('commit');
        assert.deepEqual(await producer.exited, crash ? [null, 'SIGKILL'] : [0, null]);
        children.delete(producer.child);
        const send = await until(() => messages[priorSends], 'Worker must submit the original code after the producer settles');
        assert.deepEqual(sendConnections[priorSends], ['jambo-finance-mail-delivery', 'jambo-finance-mail-queue'],
          'Both worker pools must have actual PostgreSQL sessions while sending');
        const code = send.text.match(/\b\d{6}\b/)?.[0];
        assert.ok(code, 'The synthetic sender received a six-digit proof code');
        assert.equal(send.to, input.email);
        const restored = await request(bootstrap.cookie, 'status', { challengeRequestId: input.requestId });
        assert.equal(restored.data.state, 'challenge');
        assert.equal(restored.cookie, undefined, 'The exact read preserves the original proof cookie');
        const verified = await request(bootstrap.cookie, 'verify', { challengeId: restored.data.challenge.id, code, requestId: randomUUID() });
        assert.equal(verified.data.state, 'active');
        const savedProof = await owner.query(`SELECT c.id, m.id AS delivery_id,
        c.consumed_at < c.created_at + interval '60 seconds' AS consumed_before_resend FROM general_support_guest_challenge c
        JOIN mail_delivery m ON m.source_id=c.id AND m.kind='proof-code' WHERE c.request_id=$1`, [input.requestId]);
        assert.equal(savedProof.rowCount, 1, 'Only one original challenge and delivery were created');
        const [saved] = savedProof.rows;
        assert.equal(saved.id, restored.data.challenge.id);
        assert.equal(saved.consumed_before_resend, true, 'Verify the original code before the resend window');
        await until(async () => (await owner.query(`SELECT 1 FROM application_jobs.job
        WHERE id=$1 AND name=$2 AND state='completed'`, [saved.delivery_id, deliveryQueueName])).rowCount,
        'The one original send job must settle');
        await idle();
        assert.equal(messages.length, priorSends + 1);
        assert.equal((await owner.query(`SELECT id FROM application_jobs.job
        WHERE data->>'deliveryId'=$1 AND name=$2`, [saved.delivery_id, deliveryQueueName])).rowCount, 2,
        'Only the original send job and its expiry cleanup exist');
        producerExit = undefined;

        const before = await statementCount();
        assert.ok(before > 0, 'The disposable logger observed worker SQL during a drain');
        await delay(2200);
        assert.equal((await readMailWorkerSnapshot(socketPath)).phase, 'idle');
        assert.equal(await statementCount(), before, 'Idle health checks must not trigger worker SQL');
      }

      const requesterAccount = await runtime.seed(), staffAccount = await runtime.seed();
      await owner.query("INSERT INTO staff_workspace_membership(user_id,state,role) VALUES($1,'active','staff')", [staffAccount.userId]);
      await owner.query("INSERT INTO general_support_staff_access(user_id,status,membership_revision) VALUES($1,'active',1)", [staffAccount.userId]);
      const { rows: [requesterRecord] } = await owner.query('SELECT email FROM "user" WHERE id=$1', [requesterAccount.userId]);
      const oldTicketId = randomUUID(), oldRequestId = randomUUID();
      await owner.query(`INSERT INTO general_support_ticket
      (id,requester_user_id,requester_email,subject,creation_request_id,status,revision,last_message_number,
      created_at,updated_at,resolved_by_user_id,resolved_at)
      VALUES($1,$2,$3,'Synthetic older support ticket',$4,'resolved',2,1,
      clock_timestamp()-interval '90 days',clock_timestamp()-interval '89 days',$5,clock_timestamp()-interval '89 days')`,
      [oldTicketId, requesterAccount.userId, requesterRecord.email, oldRequestId, staffAccount.userId]);
      await owner.query(`INSERT INTO general_support_message
      (ticket_id,message_number,author_user_id,author_role,request_id,body,created_at)
      VALUES($1,1,$2,'requester',$3,'Synthetic historical support request',clock_timestamp()-interval '90 days')`,
      [oldTicketId, requesterAccount.userId, oldRequestId]);
      await idle();
      const requester = await runtime.signIn(requesterAccount), staff = await runtime.signIn(staffAccount);
      // Keep the existing fixture's synthetic factor evidence while exercising
      // fresh native account sessions and the real support service guards.
      for (const person of [requester, staff]) {
        const authenticatorVersion = randomUUID(), recoveryVersion = randomUUID();
        await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
        recovery_codes_acknowledged_version=$3 WHERE id=$1`, [person.userId, authenticatorVersion, recoveryVersion]);
        await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
        VALUES($1,$2,'SYNTHETIC_UNUSED_FACTOR','SYNTHETIC_UNUSED_CODES',true)`, [randomUUID(), person.userId]);
        await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
        factor_authenticator_version=$2 WHERE id=$1`, [person.sessionId, authenticatorVersion]);
      }
      const support = runtime.createGeneralSupportServices();
      await support.reopenTicket(requester.headers, { ticketId: oldTicketId, expectedRevision: 2,
        requestId: randomUUID(), expectedViewerUserId: requester.userId });
      const thanks = 'Thank you for the help on this older ticket.';
      await support.replyAsRequester(requester.headers, { ticketId: oldTicketId, body: thanks,
        requestId: randomUUID(), expectedViewerUserId: requester.userId });
      const staffView = await support.readStaffTicket(staff.headers, { ticketId: oldTicketId });
      assert.equal(staffView.ticket.status, 'open');
      assert.equal(staffView.messages.at(-1).body, thanks);
      await idle();
      const earlierSends = messages.length;
      const priorSocket = process.env.MAIL_WAKE_SOCKET_PATH;
      process.env.MAIL_WAKE_SOCKET_PATH = socketPath;
      try {
        await support.replyAsStaff(staff.headers, { ticketId: oldTicketId, body: 'You are welcome.', requestId: randomUUID(),
          staffRevision: 1, membershipRevision: 1, expectedViewerUserId: staff.userId });
      } finally {
        if (priorSocket === undefined) delete process.env.MAIL_WAKE_SOCKET_PATH;
        else process.env.MAIL_WAKE_SOCKET_PATH = priorSocket;
      }
      const notice = await until(() => messages[earlierSends], 'The staff reply on the older ticket must wake the same worker');
      assert.equal(notice.to, requesterRecord.email);
      assert.ok(notice.html.includes(`${origin}/en/account/support/${oldTicketId}`));
      await idle();
      assert.deepEqual((await owner.query('SELECT kind,state FROM mail_delivery WHERE ticket_id=$1', [oldTicketId])).rows,
        [{ kind: 'staff-reply', state: 'accepted' }]);
      assert.equal(messages.length, earlierSends + 1);

      interruptSubmission = true;
      process.env.MAIL_WAKE_SOCKET_PATH = socketPath;
      try {
        await support.replyAsStaff(staff.headers, { ticketId: oldTicketId, body: 'Synthetic mail review check.',
          requestId: randomUUID(), staffRevision: 1, membershipRevision: 1, expectedViewerUserId: staff.userId });
      } finally {
        if (priorSocket === undefined) delete process.env.MAIL_WAKE_SOCKET_PATH;
        else process.env.MAIL_WAKE_SOCKET_PATH = priorSocket;
      }
      const held = await until(async () => (await owner.query(`SELECT m.state,m.attempts,m.last_failure_code,j.output
      FROM mail_delivery m JOIN application_jobs.job j ON j.id=m.id AND j.name=$2
      WHERE m.ticket_id=$1 AND m.state='failed' AND j.state='completed'`, [oldTicketId, deliveryQueueName])).rows[0],
      'Worker must settle an uncertain submission with its review marker');
      assert.deepEqual(held, { state: 'failed', attempts: 1, last_failure_code: 'transport-failed',
        output: { reason: deliveryReviewReason } });
      await idle();
      assert.equal(messages.length, earlierSends + 2);
    });
  });
}

async function press(page, key, windowsVirtualKeyCode) {
  for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', {
    type, key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode,
    ...(type === 'keyDown' && !['Tab','Escape','Backspace'].includes(key) ? { text: key === 'Enter' ? '\r' : key } : {}),
  });
}

// CSS pixels in the product frame. Use the same landmarks on guest, customer and Staff routes.
function supportGeometry() {
  function size(selector) {
    const element = document.querySelector(selector);
    if (!element || !element.getClientRects().length) return;
    const { x, y, width, height } = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return [x, y, width, height, parseFloat(style.fontSize), parseFloat(style.borderTopLeftRadius)]
      .map(value => Math.round(value * 100) / 100);
  }
  // Page width alone cannot detect text clipped inside a grid cell or a fixed-height control.
  const overflow = [];
  const labels = document.querySelectorAll('.general-support :is(h1,h2,h3,p,dt,dd,summary,button,a,.guided-choice,.support-message header)');
  for (const node of labels) {
    if (!node.checkVisibility() || node.clientWidth <= 1 || node.clientHeight <= 1) continue;
    const clippedHeight = node.scrollHeight > node.clientHeight + 1 && getComputedStyle(node).overflowY !== 'visible';
    if (node.scrollWidth > node.clientWidth + 1 || clippedHeight) {
      overflow.push({ tag: node.tagName, text: node.innerText.slice(0, 60),
        extraWidth: node.scrollWidth - node.clientWidth, extraHeight: node.scrollHeight - node.clientHeight });
    }
  }
  const first = document.querySelector('[data-support-next-action] :is(button,a), .support-claims button');
  let bottom = window.innerHeight;
  for (let parent = first?.parentElement; parent; parent = parent.parentElement) {
    if (getComputedStyle(parent).overflowY !== 'visible') bottom = Math.min(bottom, parent.getBoundingClientRect().bottom);
  }
  return {
    overflow, firstActionSpace: first ? Math.floor(bottom - first.getBoundingClientRect().bottom) : null,
    intro: size('.guided-intro'), form: size('.guided-workspace .guided-panel'),
    lock: size('.account-masthead [data-client-session-lock], .workspace-session button[data-session-action]'),
    masthead: size('.account-masthead, .workspace-chrome'),
    privacy: size('.guided-workspace .guided-privacy'),
    details: size('.support-work-meta .support-work-dates summary'),
    status: size('.support-work-meta .support-status'),
    draft: size('[data-support-draft-reply]'),
    choice: size('.guided-choice'), queue: size('.support-request-nav, .support-case-queue'),
    card: size('.support-request-summary, .support-work, .guided-status'),
    title: size('.guided-intro h1, .support-request-summary h1, .support-work h2, .guided-status h2'),
    conversation: size('.support-detail-grid, .guided-conversation'),
    field: size('form[name$="-reply"] textarea'),
    task: size('[data-support-next-action] :is(h2,h3)'),
    // A closed Actions disclosure can precede the founder’s visible decision.
    action: size('[data-support-next-action] :is(button,a)') ?? size('.support-ticket-actions button'),
    submit: size('.guided-continue,form[name$="-reply"] button[type="submit"]'),
  };
}

async function runGuestSupportBrowser(args, startWorkspaceHost) {
  const { Browser, Page } = await import('../../../../docs/skills/taste/skills/taste-skill/scripts/lib/cdp.mjs');

  const app = fileURLToPath(new URL('../../', import.meta.url));
  const root = path.resolve(app, '../..');
  const fixtureFile = fileURLToPath(new URL('./general-support-guest-fixture.tsx', import.meta.url));
  const timing = args.includes('--performance');
  const outputRoot = path.join(root, 'docs/output/.tmp/support-browser', timing ? 'guest-performance' : 'guest');
  const { AbortSignal, Buffer, fetch } = globalThis;
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const identifier = number => `cccccccc-cccc-4ccc-8ccc-${String(number).padStart(12, '0')}`;
  const guestPath = '/en/support', ticketPath = `${guestPath}/${id}`;
  const topicChoice = topic => `.guided-choices input[name="requestMode"][value="${topic}"]`;
  const continueTopic = '.guided-continue';
  const contactEmail = 'form[name="general-support-guest-contact"] input[name="email"]';
  const codeField = 'form[name="general-support-guest-code"] input[name="code"]';
  const createForm = 'form[name="general-support-guest-create"]';
  const replyForm = 'form[name="general-support-guest-reply"]';
  const formerAccessNotice = 'Checking access…';
  const measurementTimeoutMs = 8000;
  const catalog = Object.fromEntries(await Promise.all(['en', 'sw'].map(async locale => [locale,
    JSON.parse(await readFile(path.join(app, `message-catalogs/general-support/guest/${locale}.json`), 'utf8'))])));
  const sourceFolders = ['src/features/general-support', 'src/components/public', 'src/components/controls', 'src/components/branding',
    'src/components/feedback', 'src/components/navigation', 'src/components/theme', 'src/localization', 'message-catalogs/general-support'];
  async function hashes() {
    const names = ['src/app/globals.css', 'src/lib/general-support-topics.ts', 'message-catalogs/en.json', 'message-catalogs/sw.json',
      'tests/browser/support.test.mjs', 'tests/browser/general-support-guest-fixture.tsx', 'tests/browser/workspace-host.mjs',
      'src/app/[locale]/(public)/support/page.tsx', 'src/app/[locale]/(public)/support/[ticketId]/page.tsx',
      'src/features/authentication/route-content.tsx', 'src/features/authentication/authentication-flow.tsx',
      'src/features/authentication/screens.tsx', 'src/features/authentication/layout.css', 'src/features/authentication/screens.css'];
    for (const folder of sourceFolders) for (const name of await readdir(path.join(app, folder), { recursive: true })) {
      if (/\.(?:tsx?|json|css)$/.test(name)) names.push(path.join(folder, name));
    }
    return Object.fromEntries(await Promise.all(names.map(async name => [name, createHash('sha256').update(await readFile(path.join(app, name))).digest('hex')])));
  }
  async function prepare({ temporaryDirectory, appDirectory }) {
    await symlink(path.join(app, 'public'), path.join(temporaryDirectory, 'public'), 'dir');
    await rm(path.join(appDirectory, 'layout.tsx')); await rm(path.join(appDirectory, 'page.tsx'));
    const localeRoot = path.join(appDirectory, '[locale]'); await mkdir(path.join(localeRoot, 'support', '[ticketId]'), { recursive: true });
    await writeFile(path.join(localeRoot, 'layout.tsx'), `import type {ReactNode} from 'react';
import localFont from 'next/font/local';
import {GuestSupportFixtureLayout} from ${JSON.stringify(fixtureFile)};
import '../review.css';
const outfit=localFont({src:'../outfit.woff2',weight:'100 900',style:'normal',display:'swap',variable:'--font-jambo-finance-sans'});
export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:string}>}){
 const {locale}=await params;const selected=locale==='sw'?'sw':'en';
 return <html lang={selected==='sw'?'sw-TZ':'en'} className={outfit.variable} data-theme='light' suppressHydrationWarning><body><GuestSupportFixtureLayout locale={selected}>{children}</GuestSupportFixtureLayout></body></html>;
}
`);
    for (const detail of [false, true]) {
      const original = path.join(app, 'src/app/[locale]/(public)/support', detail ? '[ticketId]/page.tsx' : 'page.tsx');
      await writeFile(path.join(localeRoot, 'support', detail ? '[ticketId]/page.tsx' : 'page.tsx'),
        `export {default,generateMetadata} from ${JSON.stringify(original)};\n`);
    }
    const entryRoute = path.join(localeRoot, 'support-entry-review'); await mkdir(entryRoute);
    await writeFile(path.join(entryRoute, 'page.tsx'), `import {GuestSupportSignInEntryFixture} from ${JSON.stringify(fixtureFile)};
import {notFound} from 'next/navigation';
import ${JSON.stringify(path.join(app, 'src/features/authentication/layout.css'))};
import ${JSON.stringify(path.join(app, 'src/features/authentication/screens.css'))};
export default async function Page({params}:{params:Promise<{locale:string}>}){const {locale}=await params;if(locale!=='en'&&locale!=='sw')notFound();return <GuestSupportSignInEntryFixture locale={locale}/>;}
`);
    const css = await readFile(path.join(appDirectory, 'review.css'), 'utf8');
    await writeFile(path.join(appDirectory, 'review.css'), css + `\n@source ${JSON.stringify(path.join(app, 'src/features/general-support'))};\n@source ${JSON.stringify(path.join(app, 'src/components/public'))};\n.guest-entry-fixture { inline-size: min(calc(100% - 2rem), 40rem); margin: 3rem auto; padding: 1rem; }\n`);
  }
  const clone = value => JSON.parse(JSON.stringify(value));
  function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
  function backend(initial = 'required') {
    let sequence = 0;
    const date = milliseconds => new Date(Date.now() + milliseconds).toISOString();
    const state = { binding: initial === 'compose' || initial === 'ticket' ? { viewerId: identifier(1), ticketId: id, revision: 1, expiresAt: date(1800000) } : null,
      challenge: initial === 'challenge' ? { id: identifier(2), expiresAt: date(600000), resendAt: date(60000) } : null,
      created: initial === 'ticket', nonce: false, wrong: 0, nextWrite: 'normal', failRead: false, readGate: null, statusGate: null };
    const calls = [], bodies = [], receipts = new Map();
    const ticket = { id, subject: 'I need help opening account settings', status: 'open', revision: 1,
      requester: { fullName: null, role: 'guest' }, assignee: null, createdAt: date(-120000), updatedAt: date(-60000), resolvedAt: null };
    const messages = [{ id: identifier(10), number: '1', body: 'The account settings page did not load. What can I try?',
      author: { fullName: null, role: 'guest' }, createdAt: date(-120000) },
    { id: identifier(11), number: '2', body: 'Please refresh the page and open Account again.',
      author: { fullName: 'Asha Example', role: 'staff' }, createdAt: date(-60000) }];
    const status = () => ({ scope: 'general-support-guest', state: state.binding ? 'active' : state.challenge ? 'challenge' : 'required', serverNow: date(0),
      binding: clone(state.binding), challenge: clone(state.challenge), ticketCreated: !!state.binding && state.created });
    async function view(input) {
      const remaining = messages.filter(message => BigInt(message.number) > BigInt(input.after ?? '0'));
      const page = remaining.slice(0, input.limit ?? 25);
      const captured = { ...status(), ticket: clone(ticket), messages: clone(page), nextAfter: remaining.length > page.length ? page.at(-1).number : null };
      if (state.readGate) { state.readGate.entered.resolve(); await state.readGate.promise; }
      return captured;
    }
    async function handle(request) {
      const url = new URL(request.url);
      if (url.pathname !== '/api/general-support/guest') return { value: { code: 'FIXTURE_CLOSED' }, status: 503 };
      const envelope = JSON.parse(request.postData), input = envelope.input, operation = envelope.operation;
      calls.push({ operation, input: clone(input), locale: request.headers['x-jambo-finance-locale'] ?? request.headers['X-Jambo-Finance-Locale'] });
      const reply = data => ({ value: { data }, status: 200 });
      const fail = (code, status = 503) => ({ value: { code }, status });
      if (operation === 'status') {
        if (state.statusGate) await state.statusGate.promise;
        if (state.binding && Date.parse(state.binding.expiresAt) <= Date.now()) { state.binding = null; state.challenge = null; }
        if (input.includeThread === true && state.created && state.binding?.ticketId === input.ticketId && input.ticketId === ticket.id) {
          return reply(await view({}));
        }
        state.nonce = true; return reply(status());
      }
      if (operation === 'read') {
        if (!state.binding || input.ticketId !== state.binding.ticketId || !state.created) return fail('GENERAL_GUEST_ACCESS_REQUIRED', 403);
        if (state.failRead) { state.failRead = false; return fail('GENERAL_GUEST_UNAVAILABLE'); }
        return reply(await view(input));
      }
      bodies.push(request.postData);
      const fingerprint = JSON.stringify(envelope), previous = receipts.get(input.requestId);
      if (previous) return previous.fingerprint === fingerprint ? previous.result : fail('REQUEST_KEY_REUSED', 409);
      if (operation === 'challenge') {
        if (!state.nonce) return fail('GENERAL_GUEST_BROWSER_REQUIRED', 403);
        if (state.binding) return fail('GENERAL_GUEST_CONTEXT_CHANGED', 409);
        if (state.mailUnavailable) return fail('GENERAL_GUEST_CODE_NOT_QUEUED');
        state.challenge = { id: identifier(100 + ++sequence), expiresAt: date(600000), resendAt: date(60000) }; state.wrong = 0;
        const result = reply(status()); receipts.set(input.requestId, { fingerprint, result }); return result;
      }
      if (operation === 'verify') {
        if (!state.challenge || input.challengeId !== state.challenge.id) return fail('GENERAL_GUEST_CHALLENGE_CHANGED', 409);
        if (input.code !== '123456') {
          state.wrong++; return fail(state.wrong >= 5 ? 'GENERAL_GUEST_CODE_EXHAUSTED' : 'GENERAL_GUEST_CODE_INVALID', 400);
        }
        state.binding = { viewerId: identifier(200 + ++sequence), ticketId: id, revision: 1, expiresAt: date(1800000) }; state.challenge = null;
        const result = reply(status()); receipts.set(input.requestId, { fingerprint, result }); return result;
      }
      if (operation === 'close') {
        if (state.binding && JSON.stringify(state.binding) !== JSON.stringify(input.expectedBinding)) return fail('GENERAL_GUEST_CONTEXT_CHANGED', 409);
        state.binding = null; state.challenge = null; state.nonce = false;
        const result = reply(status()); receipts.set(input.requestId, { fingerprint, result }); return result;
      }
      if (!state.binding || JSON.stringify(state.binding) !== JSON.stringify(input.expectedBinding)
        || (input.ticketId && input.ticketId !== state.binding.ticketId)) return fail('GENERAL_GUEST_CONTEXT_CHANGED', 409);
      if (operation === 'create') {
        state.created = true; ticket.subject = input.subject; messages.length = 0; ticket.revision = 1;
        if (input.issue === 'lostAuthenticator') ticket.issue = input.issue;
      }
      else ticket.revision++;
      ticket.updatedAt = date(0);
      let message;
      if (operation === 'create' || operation === 'reply') {
        message = { id: identifier(500 + ++sequence), number: String(messages.length + 1), body: input.body,
          author: { fullName: null, role: 'guest' }, createdAt: date(0) }; messages.push(message);
      }
      if (operation === 'reopen') { ticket.status = 'open'; ticket.resolvedAt = null; }
      const result = reply({ ...status(), ticketId: id, eventId: identifier(900 + ++sequence), revision: ticket.revision,
        action: operation === 'create' ? 'ticket.created' : operation === 'reply' ? 'message.created' : 'ticket.reopened', occurredAt: date(0), ...(message ? { message } : {}) });
      receipts.set(input.requestId, { fingerprint, result });
      if (state.nextWrite === 'commit-unconfirmed') { state.nextWrite = 'normal'; return { fail: true }; }
      return result;
    }
    return { state, calls, bodies, ticket, messages, handle };
  }
  async function waitFor(page, fn, argument, timeout = 20000, interval = 50) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { if (await page.eval(fn, argument)) return; await delay(interval); }
    throw new Error(`Browser condition timed out: ${fn.toString().slice(0, 100)}; ${await page.eval(() => document.body.innerText.slice(-1800))}`);
  }
  async function click(page, selector) {
    const box = await page.eval(selector => { const node = document.querySelector(selector); if (!node || node.disabled) return null;
      node.scrollIntoView({ block: 'center' }); const rect = node.getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }; }, selector);
    assert.ok(box, `Rendered clickable control: ${selector}`);
    for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...box });
  }
  async function clickText(page, text) {
    await waitFor(page, text => [...document.querySelectorAll('button,a')].some(node => node.textContent.trim() === text && !node.disabled && node.getClientRects().length), text);
    const selector = await page.eval(text => { const node = [...document.querySelectorAll('button,a')].find(node => node.textContent.trim() === text && !node.disabled && node.getClientRects().length);
      node.dataset.guestFixtureClick = 'current'; return '[data-guest-fixture-click="current"]'; }, text);
    try { await click(page, selector); } finally { await page.eval(() => document.querySelectorAll('[data-guest-fixture-click]').forEach(node => node.removeAttribute('data-guest-fixture-click'))); }
  }
  async function type(page, selector, value) {
    await click(page, selector); await page.eval(selector => document.querySelector(selector).select(), selector);
    await page.send('Input.insertText', { text: value });
    await waitFor(page, ({ selector, value }) => document.querySelector(selector)?.value === value, { selector, value });
  }
  async function chooseTopic(page, topic) {
    const selector = topicChoice(topic);
    await waitFor(page, usable, selector);
    await click(page, selector);
    await waitFor(page, usable, continueTopic);
    await click(page, continueTopic);
  }
  async function refreshGuestTicket(page, words) {
    await click(page, '.guest-support-access > summary');
    await clickText(page, words.refresh);
  }
  async function checkSignInHelp(page, locale) {
    const links = await page.eval(() => [...document.querySelectorAll('[data-support-self-service] a[href*="get-help-signing-in"]')]
      .filter(node => node.getClientRects().length)
      .map(node => [node.getAttribute('href'), node.target, node.rel]));
    assert.deepEqual(links, [[`/${locale}/get-help-signing-in`, '_blank', 'noopener noreferrer']]);
  }
  function usable(selector) {
    const field = document.querySelector(selector);
    return document.visibilityState === 'visible' && !!field && !field.disabled
      && !field.closest('[hidden],[inert]') && !!field.getClientRects().length;
  }
  function threadReady({ pathname, minimumMessages = 1, message }) {
    const field = document.querySelector('form[name="general-support-guest-reply"] textarea');
    const messages = document.querySelectorAll('.support-message-body');
    return document.visibilityState === 'visible' && location.pathname === pathname && !!field && !field.disabled
      && !field.closest('[hidden],[inert]') && !!field.getClientRects().length && messages.length >= minimumMessages
      && (message === undefined || [...messages].some(node => node.textContent === message));
  }
  function guestAccessGeometry() {
    const rect = selector => {
      const box = document.querySelector(selector).getBoundingClientRect();
      return [box.x, box.y, box.width, box.height].map(Math.round);
    };
    return { scroll: Math.round(globalThis.scrollY), heading: rect('#guest-support-title'),
      home: rect('.guest-support-links > .support-back:last-child'), footer: rect('.public-footer') };
  }
  function recordGuestLayoutShifts() {
    const entries = [];
    const record = list => entries.push(...list.map(entry => ({ time: entry.startTime, value: entry.value, recentInput: entry.hadRecentInput })));
    const observer = new globalThis.PerformanceObserver(list => record(list.getEntries()));
    observer.observe({ type: 'layout-shift' });
    globalThis.fixtureGuestLayoutShifts = () => {
      record(observer.takeRecords()); observer.disconnect(); return entries;
    };
  }
  async function coverPage(browser, page) {
    await page.send('Page.bringToFront');
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', newWindow: false, background: false });
    try {
      const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
      const covering = new Page(browser, targetId, sessionId);
      await covering.send('Page.bringToFront');
      await waitFor(page, () => document.visibilityState === 'hidden'
        && !document.querySelector('form[name="general-support-guest-reply"]')?.getClientRects().length,
      undefined, measurementTimeoutMs, 15);
      return covering;
    } catch (error) {
      await browser.send('Target.closeTarget', { targetId });
      throw error;
    }
  }
  function timingSampleCount() {
    const prefix = '--performance-samples=';
    const value = Number(args.find(argument => argument.startsWith(prefix))?.slice(prefix.length) ?? 20);
    assert.ok(Number.isInteger(value) && value >= 1 && value <= 30, 'Performance sample count must be an integer from 1 to 30 per cache condition.');
    return value;
  }
  function summarizeMeasurements(samples) {
    const groups = Map.groupBy(samples, ({ cache, metric }) => `${cache}:${metric}`);
    return Object.fromEntries([...groups].map(([key, rows]) => {
      const durations = rows.filter(row => row.milliseconds !== undefined).map(row => row.milliseconds).sort((left, right) => left - right);
      const percentile = fraction => durations[Math.ceil(fraction * durations.length) - 1] ?? null;
      return [key, { attempts: rows.length, failures: rows.length - durations.length,
        p50Ms: percentile(0.5), p95Ms: percentile(0.95),
        requestCount: rows.reduce((total, row) => total + row.calls.length, 0),
        cancellationCount: rows.reduce((total, row) => total + row.cancellations, 0) }];
    }));
  }
  async function collectPerformance({ browser, scenario, publicOrigin, measurements }) {
    const waitMeasured = (page, condition, argument) => waitFor(page, condition, argument, measurementTimeoutMs, 15);
    let consecutiveFailures = 0;
    for (let index = 1; index <= timingSampleCount() && consecutiveFailures < 3; index++) {
      for (const cache of ['cold', 'warm']) {
        async function inScenario(initial, work) {
          const current = await scenario(initial), { page, model, network } = current;
          const navigate = async pathname => {
            const result = await page.send('Page.navigate', { url: publicOrigin + pathname }, measurementTimeoutMs);
            assert.equal(result.errorText, undefined, 'Owned guest route navigation completed.');
          };
          async function measure(metric, action, condition, argument, navigating = false) {
            const started = performance.now(), firstCall = model.calls.length, firstRequest = network.size;
            const records = () => {
              const requests = [...network.values()].slice(firstRequest);
              return { calls: model.calls.slice(firstCall).map(call => ({ operation: call.operation, includeThread: call.input.includeThread === true })),
                cancellations: requests.filter(request => request.canceled).length,
                network: requests.map(({ operation, startedAt, completedAt, canceled }) => ({ operation,
                  startMs: Math.round(startedAt - started), finishMs: completedAt === undefined ? null : Math.round(completedAt - started), canceled })) };
            };
            try {
              await action();
              await waitMeasured(page, condition, argument);
              const milliseconds = Math.round(performance.now() - started);
              const navigation = navigating ? await page.eval(() => {
                const entry = globalThis.performance.getEntriesByType('navigation')[0];
                return entry && { responseStartMs: Math.round(entry.responseStart), loadEventEndMs: entry.loadEventEnd ? Math.round(entry.loadEventEnd) : null };
              }) : undefined;
              measurements.samples.push({ cache, index, metric, milliseconds, ...records(), ...(navigation && { navigation }) });
            } catch (error) {
              measurements.samples.push({ cache, index, metric, error: error.message, ...records() });
              throw error;
            }
          }
          try {
            await page.send('Network.setCacheDisabled', { cacheDisabled: cache === 'cold' });
            await page.send('Page.bringToFront');
            await work({ page, model, navigate, measure });
          } finally { await current.close(); }
        }
        try {
          await inScenario('required', async ({ page, navigate, measure }) => {
            if (cache === 'warm') { await navigate(guestPath); await waitMeasured(page, usable, topicChoice('new')); }
            await measure('entry-to-topics', () => navigate(guestPath), usable, topicChoice('new'), true);
            await measure('topic-to-contact', () => chooseTopic(page, 'new'), usable, contactEmail);
            await type(page, contactEmail, 'guest@example.invalid');
            await measure('code-request-to-prompt', () => click(page, 'form[name="general-support-guest-contact"] button[type="submit"]'), usable, codeField);
            await type(page, codeField, '123456');
            await measure('verify-to-compose', () => click(page, 'form[name="general-support-guest-code"] button[type="submit"]'), usable, `${createForm} input[name="subject"]`);
            await type(page, `${createForm} input[name="subject"]`, 'Synthetic guest timing question');
            await type(page, `${createForm} textarea`, 'Synthetic guest timing details.');
            await measure('create-to-ticket', () => click(page, `${createForm} button[type="submit"]`), threadReady, { pathname: ticketPath });
            const message = 'Synthetic reply timing text.';
            await type(page, `${replyForm} textarea`, message);
            await measure('reply-to-confirmed-thread', () => click(page, `${replyForm} button[type="submit"]`), threadReady, { pathname: ticketPath, message });
          });
          await inScenario('ticket', async ({ page, model, navigate, measure }) => {
            const thread = { pathname: ticketPath };
            if (cache === 'warm') { await navigate(ticketPath); await waitMeasured(page, threadReady, thread); }
            await measure('ordinary-ticket', () => navigate(ticketPath), threadReady, thread, true);
            const covering = await coverPage(browser, page);
            try { await measure('hidden-tab-return', () => page.send('Page.bringToFront'), threadReady, thread); }
            finally { await covering.close(); }
            model.messages.splice(0, model.messages.length, ...Array.from({ length: 60 }, (_, offset) => ({
              id: identifier(1000 + offset), number: String(offset + 1), body: `Synthetic guest history message ${offset + 1}. `.repeat(8),
              author: { fullName: null, role: 'guest' }, createdAt: model.ticket.createdAt,
            })));
            await measure('long-ticket', () => navigate(ticketPath), threadReady, { ...thread, minimumMessages: 25 }, true);
          });
          consecutiveFailures = 0;
        } catch (error) {
          measurements.failedSamples.push({ cache, index, error: error.message });
          consecutiveFailures++;
        }
        if (consecutiveFailures >= 3) break;
      }
    }
    measurements.summary = summarizeMeasurements(measurements.samples);
  }
  async function run({ publicOrigin, child, temporaryDirectory }) {
    await mkdir(outputRoot, { recursive: true });
    const output = await mkdtemp(path.join(outputRoot, 'run-'));
    process.stdout.write(`Guest browser evidence: ${output}\n`);
    const before = await hashes();
    const receipt = { scope: 'Actual public guest route/chrome/controller/client with synthetic HTTP DTOs only.',
      limits: ['No real cookie/proof, native Auth, SES delivery, retained data, provider or deployment.',
        'Return checks use actual Chrome tab visibility. Shorter remaining-access DTOs are synthetic.',
        'The sign-in help entry is rendered alone with actual Intl/Link and Auth styles; no native sign-in form/provider/ceremony is exercised.',
        'No native-language, screen-reader, physical-device or deployed performance acceptance.'], node: process.version,
      startedAt: new Date().toISOString(), sourceHashes: before, screenshots: [], entryChecks: [], flows: [], expectedCancellations: [], errors: [], externalRequests: [],
      resources: { publicOrigin, temporaryDirectory, serverPid: child.pid, browserPid: null, browserProfile: null, browserProfileRemoved: false } };
    let browser;
    async function scenario(initial = 'required', theme = 'light', width = 1440, height = 900) {
      const model = backend(initial), page = await browser.newPage({ width, height });
      const outstanding = new Set(), canceled = new Set(), network = new Map(); let closing = false;
      await page.send('Network.enable');
      const stopRequests = browser.on(page.sessionId, 'Network.requestWillBeSent', event => {
        if (!timing || event.request.url !== `${publicOrigin}/api/general-support/guest`) return;
        const operation = event.request.postData ? JSON.parse(event.request.postData).operation : null;
        network.set(event.requestId, { operation, startedAt: performance.now(), canceled: false });
      });
      const stopFinished = browser.on(page.sessionId, 'Network.loadingFinished', event => {
        const request = network.get(event.requestId);
        if (request) request.completedAt = performance.now();
      });
      const stopNetwork = browser.on(page.sessionId, 'Network.loadingFailed', event => {
        if (event.canceled) canceled.add(event.requestId);
        const request = network.get(event.requestId);
        if (request) { request.completedAt = performance.now(); request.canceled = !!event.canceled; }
      });
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('jambo-finance-theme',${JSON.stringify(theme)});` });
      await page.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
      const stopFetch = browser.on(page.sessionId, 'Fetch.requestPaused', event => {
        const work = (async () => {
          const url = new URL(event.request.url);
          if (url.origin !== publicOrigin) { receipt.externalRequests.push(url.origin); await page.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }); return; }
          if (!url.pathname.startsWith('/api/')) { await page.send('Fetch.continueRequest', { requestId: event.requestId }); return; }
          const result = await model.handle(event.request);
          if (result.fail) { await page.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Failed' }); return; }
          await page.send('Fetch.fulfillRequest', { requestId: event.requestId, responseCode: result.status,
            responseHeaders: [{ name: 'content-type', value: 'application/json' }, { name: 'cache-control', value: 'private, no-store' }],
            body: Buffer.from(JSON.stringify(result.value)).toString('base64') });
        })().catch(error => {
          if (error.message === 'Invalid InterceptionId.' && (closing || canceled.has(event.networkId))) {
            receipt.expectedCancellations.push({ path: new URL(event.request.url).pathname, reason: closing ? 'owned surface closing' : 'browser confirmed cancellation' });
          } else receipt.errors.push({ kind: 'fixture-handler', message: error.message });
        }).finally(() => outstanding.delete(work)); outstanding.add(work);
      });
      return { model, page, network, async goto(url) { await page.goto(publicOrigin + url, { settleMs: 100 }); await page.send('Page.bringToFront'); },
        async close() { closing = true; stopFetch(); model.state.readGate?.resolve(); model.state.readGate = null;
          await page.send('Fetch.disable'); await Promise.allSettled([...outstanding]); receipt.errors.push(...page.consoleErrors.map(message => ({ kind: 'page', message })));
          await page.close(); stopNetwork(); stopRequests(); stopFinished(); } };
    }
    try {
      const deadline = Date.now() + 60000;
      for (const pathname of timing ? [guestPath, ticketPath] : [guestPath]) {
        for (;;) {
          try { if ((await fetch(publicOrigin + pathname, { signal: AbortSignal.timeout(2000) })).ok) break; } catch { /* Owned server compile only. */ }
          if (Date.now() >= deadline) throw new Error('Owned guest fixture did not become ready.'); await delay(100);
        }
      }
      browser = await Browser.launch(); receipt.resources.browserPid = browser.proc.pid; receipt.resources.browserProfile = browser.dir;
      if (timing) {
        receipt.performance = {
          scope: 'Headless Chrome with an isolated Next development host and immediate synthetic Guest API responses.',
          cold: 'Fresh page with its HTTP cache disabled; Next route compilation primed.',
          warm: 'HTTP cache enabled; an untimed visit to the matching contact or authorized thread primes each page.',
          timing: 'Monotonic time from navigation, tab return or submit to usable content with 15 ms polling; no wait for document load. API event offsets observed by the browser driver.',
          model: 'One ordinary ticket, one 60-message history measured through its bounded first page, synthetic code and writes; no SES or live proof.',
          browser: (await browser.send('Browser.getVersion')).product,
          requestedPerCache: timingSampleCount(), samples: [], failedSamples: [],
        };
        await collectPerformance({ browser, scenario, publicOrigin, measurements: receipt.performance });
        assert.equal(receipt.performance.failedSamples.length, 0, 'See failed browser timing samples in review.json.');
      }
      if (!timing) {
        const authSource = await readFile(path.join(app, 'src/features/authentication/route-content.tsx'), 'utf8');
        assert.match(authSource, /const supportEntry = <GeneralSupportSignInEntry locale=\{locale\} \/>/);
        assert.match(authSource, /recoveryHelp=\{supportEntry\} routedSignIn=\{pathname === '\/sign-in'\}/);
        assert.match(await readFile(path.join(app, 'src/features/authentication/authentication-flow.tsx'), 'utf8'),
          /const signInSupport = routedSignIn \? recoveryHelp : undefined/);
        assert.match(await readFile(path.join(app, 'src/features/authentication/screens.tsx'), 'utf8'),
          /\{showRecoveryGuidance && recoveryHelp\}/, 'The recovery-code step also offers the fixed support destination.');
        receipt.entryIntegration = { fixedSignInRoute: true, sourceHash: createHash('sha256').update(authSource).digest('hex') };
      }
      if (!timing) for (const locale of ['en', 'sw']) {
        const entry = await scenario('required', 'light', 390, 844);
        try {
          await entry.goto(`/${locale}/support-entry-review?next=%2Fstaff%2Faccount&token=synthetic-review-token`);
          await waitFor(entry.page, () => !!document.querySelector('[data-guest-entry-only] a'));
          await entry.page.eval(async () => { await document.fonts.ready; });
          const link = await entry.page.eval(() => {
            const node = document.querySelector('[data-guest-entry-only] a');
            return { href: node.getAttribute('href'), prompt: node.parentElement.textContent.trim(), visible: !!node.getClientRects().length };
          });
          const expected = JSON.parse(await readFile(path.join(app, `message-catalogs/general-support/entry/${locale}.json`), 'utf8'));
          assert.equal(link.href, `/${locale}/support`); assert.equal(link.visible, true);
          assert.ok(link.prompt.includes(expected.prompt)); assert.ok(link.prompt.includes(expected.link));
          assert.doesNotMatch(link.href, /next|token|synthetic/); assert.equal(entry.model.calls.length, 0);
          await press(entry.page, 'Tab', 9);
          await waitFor(entry.page, () => document.activeElement?.matches('[data-guest-entry-only] a'));
          const focus = await entry.page.eval(() => {
            const node = document.activeElement, style = getComputedStyle(node), rect = node.parentElement.getBoundingClientRect();
            return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth,
              clip: { x: Math.max(0, rect.x - 12), y: Math.max(0, rect.y - 12), width: Math.min(innerWidth, rect.width + 24), height: rect.height + 24 } };
          });
          assert.notEqual(focus.outlineStyle, 'none');
          const filename = `sign-in-support-entry-${locale}.png`;
          await entry.page.screenshot({ path: path.join(output, filename), format: 'png', clip: focus.clip });
          receipt.entryChecks.push({ locale, filename, ...link, keyboardFocus: true, focusOutline: focus.outlineStyle,
            scope: 'Actual entry component with Intl/Link and Auth styles only; synthetic query remains excluded from href.' });
        } finally { await entry.close(); }
      }
      if (!timing && !args.includes('--flows-only')) for (const locale of ['en', 'sw']) for (const theme of ['light', 'dark']) {
        const { nextAction } = JSON.parse(await readFile(path.join(app, 'message-catalogs/general-support', locale + '.json'), 'utf8'));
        for (const [width, height] of [[320,740], [390,844], [768,1024], [1024,768], [1440,900]]) for (const example of ['required', 'challenge', 'compose', 'ticket', 'lostAuthenticator', 'lostEmail']) {
          const reviewOnly = example === 'lostAuthenticator' || example === 'lostEmail';
          const screen = reviewOnly ? 'ticket' : example;
          const current = await scenario(screen, theme, width, height);
          try {
            if (reviewOnly) {
              // A category alone grants no access to the practice recovery panel.
              const words = catalog[locale];
              Object.assign(current.model.ticket, { subject: words[example], category: example });
              current.model.messages.length = 1;
              current.model.messages[0].body = example === 'lostAuthenticator' ? words.authenticatorRequest : words.lostEmail;
            }
            await current.goto(`/${locale}/support${screen === 'ticket' ? '/' + id : ''}`);
            await waitFor(current.page, screen => document.querySelector('[data-guest-support-phase]')?.getAttribute('data-guest-support-phase') === screen, screen);
            await current.page.eval(async () => { await document.fonts.ready; await Promise.all([...document.images].map(image => image.decode().catch(() => {}))); });
            const metrics = await current.page.eval(() => {
              const targets = [...document.querySelectorAll('button[data-guest-existing], .guest-support-workspace :is(button, summary, .guided-choices label, textarea, input:not([type="radio"]):not([type="hidden"]))')]
                .filter(node => node.checkVisibility() && (!node.closest('details:not([open])') || node.matches('summary')))
                .map(node => ({ label: node.name || node.textContent.trim(), box: node.getBoundingClientRect() }));
              const issues = [];
              for (const [index, { label, box }] of targets.entries()) {
                if (box.width < 44 || box.height < 44 || box.left < -1 || box.right > innerWidth + 1) {
                  issues.push({ label, box: box.toJSON() });
                }
                for (const other of targets.slice(index + 1)) {
                  if (box.left < other.box.right && box.right > other.box.left && box.top < other.box.bottom && box.bottom > other.box.top) {
                    issues.push({ overlap: [label, other.label] });
                  }
                }
              }
              return { controls: targets.length, issues, width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
                theme: document.documentElement.dataset.theme, lang: document.documentElement.lang, title: document.title,
                phase: document.querySelector('[data-guest-support-phase]')?.getAttribute('data-guest-support-phase'),
                robots: document.querySelector('meta[name="robots"]')?.content, heading: document.querySelector('main h1')?.textContent,
                privateStorage: [localStorage, sessionStorage].some(storage => Object.keys(storage).some(key =>
                  /guest@example.invalid|123456|The account settings|aaaaaaaa-aaaa-4aaa|cccccccc-cccc-4ccc/.test(storage.getItem(key) ?? ''))) };
            });
            assert.ok(metrics.controls && !metrics.issues.length, JSON.stringify(metrics));
            assert.ok(metrics.scrollWidth <= width + 1, JSON.stringify(metrics)); assert.equal(metrics.theme, theme);
            assert.equal(metrics.lang, locale === 'sw' ? 'sw-TZ' : 'en'); assert.equal(metrics.privateStorage, false); assert.equal(metrics.phase, screen);
            assert.equal(metrics.title, catalog[locale].Metadata.title); assert.match(metrics.robots, /noindex/);
            if (screen === 'required') assert.deepEqual(await current.page.eval(() =>
              [...document.querySelectorAll('.guided-choices input[name="requestMode"]')].map(choice => choice.value).sort()),
            ['fees', 'new', 'signIn', 'website']);
            if (screen === 'ticket') assert.equal(await current.page.eval(() => {
              const box = selector => document.querySelector(selector).getBoundingClientRect();
              const status = box('.guided-status'), conversation = box('.guided-conversation');
              return box('.guest-support-reply').top >= box('.support-messages').bottom
                && (innerWidth < 768 ? status.bottom <= conversation.top
                  : innerWidth >= 1440 ? status.right <= conversation.left
                  : status.bottom <= conversation.top || status.right <= conversation.left);
            }), true, 'Ticket status, history and reply remain separate at each width.');
            if (reviewOnly) {
              const explanation = example === 'lostEmail' ? nextAction.reviewOnly : nextAction.recoveryReviewOnly;
              assert.equal(await current.page.eval(() => !document.querySelector('.support-recovery')
                && document.querySelector('[data-support-next-action] > p')?.textContent), explanation);
              assert.equal(current.model.bodies.length, 0);
            }
            const filename = `guest-${example}-${locale}-${theme}-${width}.png`;
            await current.page.screenshot({ path: path.join(output, filename), format: 'png', fullPage: true });
            const layout = await current.page.eval(supportGeometry);
            assert.deepEqual(layout.overflow, [], filename);
            if (reviewOnly) assert.ok(layout.firstActionSpace !== null && layout.firstActionSpace >= 0, filename);
            receipt.screenshots.push({ filename, locale, theme, width, height, ...metrics, layout });
          } finally { await current.close(); }
        }
      }
      if (!timing && !args.includes('--screens-only')) {
        for (const locale of ['en', 'sw']) for (const [width, height] of [[390, 844], [1440, 900]]) {
          const failed = await scenario('required', width === 390 ? 'dark' : 'light', width, height);
          try {
            await failed.goto(`/${locale}/support/${id}`);
            const { page, model } = failed;
            const submit = 'form[name="general-support-guest-contact"] button[type="submit"]';
            const ready = ({ email, text, id, submit }) => {
              const notice = document.querySelector('form [role="alert"]');
              return notice?.textContent === text && notice.nextElementSibling?.matches(submit)
                && !document.querySelector(submit).disabled && document.querySelector('[name="email"]').value === email
                && document.querySelector('[name="ticketReference"]').value === id
                && document.querySelectorAll('main [role="alert"]').length === 1 && document.documentElement.scrollWidth <= innerWidth;
            };
            await waitFor(page, usable, contactEmail);
            model.state.mailUnavailable = true;
            const samples = [];
            for (let index = 0; index < 20; index++) {
              const email = `synthetic-${index}@example.invalid`;
              await type(page, contactEmail, email);
              const start = performance.now();
              await click(page, submit);
              await waitFor(page, ready, { email, text: catalog[locale].codeNotQueued, id, submit }, measurementTimeoutMs, 15);
              samples.push(performance.now() - start);
            }
            assert.equal(model.calls.filter(call => call.operation === 'challenge').length, 20);
            assert.equal(model.calls.filter(call => call.operation === 'status').length, 1);
            model.state.mailUnavailable = false;
            await click(page, submit);
            await waitFor(page, usable, codeField);
            assert.equal(model.calls.at(-1).input.ticketId, id);
            samples.sort((a, b) => a - b);
            receipt.flows.push({ name: 'mail unavailable before a code is queued, then retry from the same ticket',
              locale, width, height, warmAttempts: samples.length, medianMs: (samples[9] + samples[10]) / 2, p95Ms: samples[18], maxMs: samples[19], failures: 0 });
          } finally { await failed.close(); }
          const current = await scenario('required', width === 390 ? 'dark' : 'light', width, height);
          const { page, model } = current, words = catalog[locale];
          try {
            await current.goto(`/${locale}/support`);
            await waitFor(page, usable, topicChoice('signIn'));
            await page.eval(async () => { await document.fonts.ready; });
            const lost = 'input[value="lostAuthenticator"]';
            if (width === 390) {
              const size = (width, height) => page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
              await size(560, 989);
              assert.equal(await page.eval(() => {
                window.scrollTo({ top: 64, behavior: 'instant' });
                return document.querySelector('.public-header').getBoundingClientRect().bottom
                  <= document.querySelector('.guest-support-heading').getBoundingClientRect().top;
              }), true, 'The public header clears the title even after a short scroll.');
              await size(width, height);
            }
            assert.equal(await page.eval(() => !document.querySelector('.guided-choices input:checked')
              && document.querySelector('.guided-continue')?.disabled && !document.querySelector('input[name="email"]')), true);
            await chooseTopic(page, 'signIn'); await waitFor(page, usable, lost);
            await waitFor(page, () => document.activeElement?.matches('input[name="signInIssue"]'));
            await click(page, 'input[value="forgotPassword"]');
            await waitFor(page, usable, `main a[href="/${locale}/forgot-password"]`);
            assert.equal(await page.eval(selector => document.querySelector(selector) === null, contactEmail), true);
            await click(page, 'input[value="lostEmail"]');
            await waitFor(page, text => document.body.innerText.includes(text), words.lostEmailHint);
            assert.equal(await page.eval(({ hint, privacy, width }) => document.body.innerText.includes(privacy)
              && !document.body.innerText.includes(hint) && document.documentElement.scrollWidth <= width
              && [...document.querySelectorAll('.guest-support-choice label')].every(label => label.getBoundingClientRect().height >= 44),
            { hint: words.accountEmailHint, privacy: words.privacyHint, width }), true);
            const timings = [];
            for (let index = 0; index < 20; index++) {
              const started = performance.now();
              await click(page, lost);
              await waitFor(page, ({ text, field }) => document.body.innerText.includes(text)
                && !!document.querySelector(field)?.getClientRects().length, { text: words.accountEmailHint, field: contactEmail }, measurementTimeoutMs, 15);
              timings.push(performance.now() - started);
              if (index < 19) {
                await click(page, 'input[value="lostEmail"]');
                await waitFor(page, text => document.body.innerText.includes(text), words.lostEmailHint, measurementTimeoutMs, 15);
              }
            }
            assert.deepEqual(model.calls.map(call => call.operation), ['status']);
            if (width === 390) {
              await click(page, 'input[value="lostEmail"]');
              await type(page, contactEmail, 'alternate@example.invalid'); await clickText(page, words.sendCode);
              await waitFor(page, usable, codeField);
              await type(page, codeField, '123456'); await clickText(page, words.verify);
              await waitFor(page, usable, '.guest-support-edit summary');
              assert.equal(await page.eval(() => document.querySelector('.guest-support-edit').open), false);
              await click(page, '.guest-support-edit summary');
              await waitFor(page, usable, lost);
              await click(page, lost);
              await waitFor(page, text => document.body.innerText.includes(text), words.verifyAccountContact);
              assert.equal(await page.eval(() => !!document.querySelector('form[name="general-support-guest-create"] button[type="submit"]')), false);
              assert.equal(model.calls.some(call => call.operation === 'create'), false);
              await clickText(page, words.useAccountEmail);
              await waitFor(page, selector => document.querySelector(selector)?.checked, lost);
              assert.equal(await page.eval(selector => document.querySelector(selector).value, contactEmail), '');
              assert.equal(model.calls.filter(call => call.operation === 'close').length, 1);
            }
            await type(page, contactEmail, 'synthetic@example.invalid'); await clickText(page, words.sendCode);
            await waitFor(page, usable, codeField);
            const cover = await coverPage(browser, page);
            await cover.close(); await page.send('Page.bringToFront');
            await waitFor(page, usable, codeField);
            await type(page, codeField, '123456'); await clickText(page, words.verify);
            await waitFor(page, text => document.querySelector('[data-guest-issue]')?.textContent === text, words.lostAuthenticator);
            await checkSignInHelp(page, locale);
            assert.equal(await page.eval(selector => document.querySelector(selector).value, `${createForm} textarea`),
              words.authenticatorRequest);
            if (width === 390) {
              await type(page, `${createForm} textarea`, 'I need help with sign-in.');
              await click(page, '.guest-support-edit summary');
              await click(page, 'input[name="requestMode"][value="new"]');
              await type(page, 'input[name="subject"]', words.lostAuthenticator);
              await clickText(page, words.sendRequest);
              await waitFor(page, text => document.body.innerText.includes(text)
                && document.activeElement?.matches('input[name="signInIssue"]:not(:checked)'), words.chooseRecoveryTopic);
              assert.equal(model.calls.some(call => call.operation === 'create'), false);
              await click(page, '.guest-support-edit summary');
              assert.equal(await page.eval(text => !document.querySelector('.guest-support-edit').open
                && document.querySelector('.guest-support-edit summary').textContent === text, words.chooseIssuePrompt), true);
              await page.eval(() => document.querySelector('.guest-support-edit summary').focus());
              await press(page, 'Enter', 13);
              await waitFor(page, () => document.querySelector('.guest-support-edit').open, null, 1500);
              assert.equal(await page.eval(() => document.querySelector('form[name="general-support-guest-create"] textarea').value),
                'I need help with sign-in.');
              await press(page, 'Tab', 9);
              assert.equal(await page.eval(() => document.activeElement?.name), 'requestMode');
              await press(page, 'Tab', 9);
              assert.equal(await page.eval(() => document.activeElement?.name), 'signInIssue');
              await press(page, ' ', 32);
              await waitFor(page, selector => document.querySelector(selector)?.checked, lost, 1500);
            }
            await clickText(page, words.sendRequest);
            await waitFor(page, text => document.querySelector('.support-ticket-heading h2')?.textContent === text
              && !!document.querySelector('.support-recovery'), words.lostAuthenticator);
            await checkSignInHelp(page, locale);
            assert.equal(model.calls.filter(call => call.operation === 'create').length, 1);
            assert.equal(model.calls.find(call => call.operation === 'create').input.issue, 'lostAuthenticator');
            assert.equal(model.calls.find(call => call.operation === 'create').input.body,
              width === 390 ? 'I need help with sign-in.' : words.authenticatorRequest);
            assert.equal(await page.eval(() => document.querySelector('.guest-support-reply textarea').value), '');
            assert.equal(await page.eval(() => document.documentElement.scrollWidth <= innerWidth), true);
            assert.equal(await page.eval(() => {
              const reply = document.querySelector('.guest-support-reply').getBoundingClientRect();
              const recovery = document.querySelector('.support-recovery').getBoundingClientRect();
              return innerWidth < 768 ? reply.top >= recovery.bottom : reply.left >= recovery.right;
            }), true, 'The reply clears recovery actions in stacked and side-by-side layouts.');
            if (width === 1440) {
              await current.goto(`/${locale}/support/${id}`);
              await waitFor(page, usable, '.support-recovery');
              delete model.ticket.issue;
              await refreshGuestTicket(page, words);
              await waitFor(page, () => !!document.querySelector('.support-ticket-heading') && !document.querySelector('.support-recovery'));
              assert.equal(model.calls.filter(call => call.operation === 'create').length, 1);
            }
            timings.sort((a, b) => a - b);
            receipt.flows.push({ name: 'sign-in issue to the account email field, then return from reading email and submit the same preset',
              locale, width, height, warmAttempts: timings.length, medianMs: (timings[9] + timings[10]) / 2, p95Ms: timings[18], maxMs: timings[19], failures: 0 });
          } finally { await current.close(); }
        }
        async function checkColdContact(current, locale, width, height) {
          const contactAdmission = deferred();
          current.model.state.statusGate = contactAdmission;
          try {
            await current.goto(`/${locale}/support`);
            await waitFor(current.page, () => !!document.querySelector('[aria-busy="true"] [data-guest-support-skeleton="contact"]'));
            assert.equal(await current.page.eval(({ notice, field }) => !document.body.innerText.includes(notice)
              && !document.querySelector(field), { notice: formerAccessNotice, field: contactEmail }), true);
            await current.page.eval(async () => { await document.fonts.ready; });
            await current.page.eval(recordGuestLayoutShifts);
            const contactPending = await current.page.eval(guestAccessGeometry);
            current.model.state.statusGate = null; contactAdmission.resolve();
            await waitFor(current.page, usable, topicChoice('new'));
            const contactReady = await current.page.eval(guestAccessGeometry);
            const contactShifts = await current.page.eval(() => globalThis.fixtureGuestLayoutShifts());
            assert.deepEqual(contactReady, contactPending);
            assert.deepEqual(contactShifts, []);
            receipt.flows.push({ name: 'held initial guest admission resolves to the topic choices', locale, width, height,
              layoutShifts: contactShifts });
          } finally { current.model.state.statusGate = null; contactAdmission.resolve(); }
        }
        for (const [topic, locale, width, height] of [['fees', 'sw', 1440, 900], ['website', 'en', 768, 1024]]) {
          const current = await scenario('required', 'dark', width, height);
          const { page, model } = current, words = catalog[locale];
          try {
            await checkColdContact(current, locale, width, height);
            await chooseTopic(page, topic);
            await waitFor(page, usable, contactEmail);
            await type(page, contactEmail, 'guest@example.invalid'); await clickText(page, words.sendCode);
            await waitFor(page, usable, codeField);
            await type(page, codeField, '123456'); await clickText(page, words.verify);
            await waitFor(page, usable, `${createForm} textarea`);
            assert.deepEqual(await page.eval(form => [document.querySelector(form + ' input[name="subject"]').value,
              document.querySelector(form + ' textarea').value], createForm), [words[topic], words[topic + 'Message']]);
            await type(page, `${createForm} textarea`, 'An edited draft.');
            await click(page, '.guest-support-edit summary');
            await click(page, '.guest-support-edit summary');
            assert.equal(await page.eval(form => document.querySelector(form + ' textarea').value, createForm), 'An edited draft.');
            assert.deepEqual(model.calls.map(call => call.operation), ['status', 'challenge', 'verify']);
            receipt.flows.push({ name: 'editable guest topic draft after verification', topic, locale, width, height });
          } finally { await current.close(); }
        }
        const created = await scenario('required', 'light', 390, 844);
        try {
          await checkColdContact(created, 'en', 390, 844);
          await created.page.eval(selector => document.querySelector(selector).focus(), topicChoice('new'));
          await press(created.page, ' ', 32);
          await waitFor(created.page, usable, continueTopic);
          await press(created.page, 'Tab', 9);
          assert.equal(await created.page.eval(selector => document.activeElement?.matches(selector), continueTopic), true);
          await press(created.page, 'Enter', 13);
          await waitFor(created.page, selector => document.activeElement?.matches(selector), contactEmail);
          await type(created.page, 'input[name="email"]', 'guest@example.invalid'); await clickText(created.page, catalog.en.sendCode);
          await waitFor(created.page, () => document.activeElement?.matches('input[name="code"]'));
          assert.equal(await created.page.eval(text => [...document.querySelectorAll('button')].find(node => node.textContent.trim() === text)?.disabled, catalog.en.resend), true);
          await type(created.page, 'input[name="code"]', '000000'); await clickText(created.page, catalog.en.verify);
          await waitFor(created.page, text => document.body.innerText.includes(text), catalog.en.codeInvalid);
          assert.equal(await created.page.eval(error => {
            const field = document.querySelector('input[name="code"]');
            return field === document.activeElement && !field.disabled && field.getAttribute('aria-invalid') === 'true'
              && document.getElementById(field.getAttribute('aria-describedby'))?.textContent === error
              && document.body.innerText.split(error).length === 2;
          }, catalog.en.codeInvalid), true);
          await type(created.page, 'input[name="code"]', '123456'); await clickText(created.page, catalog.en.verify);
          await waitFor(created.page, () => !!document.querySelector('form[name="general-support-guest-create"]'));
          await type(created.page, 'input[name="subject"]', 'A guest account question');
          await type(created.page, 'form[name="general-support-guest-create"] textarea', 'Please help me open account settings.');
          created.model.state.nextWrite = 'commit-unconfirmed'; await clickText(created.page, catalog.en.sendRequest);
          await waitFor(created.page, text => document.activeElement?.textContent.trim() === text, catalog.en.retry);
          const before = created.model.bodies.filter(body => JSON.parse(body).operation === 'create');
          assert.equal(before.length, 1); assert.equal(await created.page.eval(() => document.querySelector('input[name="subject"]').disabled), true);
          const beforeRetry = created.model.calls.length;
          await clickText(created.page, catalog.en.retry);
          await waitFor(created.page, () => location.pathname.endsWith('/' + 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') && !!document.querySelector('form[name="general-support-guest-reply"]'));
          const attempts = created.model.bodies.filter(body => JSON.parse(body).operation === 'create'); assert.deepEqual(attempts, [attempts[0], attempts[0]]);
          assert.deepEqual(created.model.calls.slice(beforeRetry).map(call => [call.operation, call.input.ticketId, call.input.includeThread]),
            [['create', undefined, undefined], ['status', id, true]], 'The exact create retry navigates directly to one authorized destination read.');
          await type(created.page, 'form[name="general-support-guest-reply"] textarea', 'Thank you for checking.'); await clickText(created.page, catalog.en.sendReply);
          await waitFor(created.page, () => document.body.innerText.includes('Thank you for checking.') && document.activeElement?.matches('[data-guest-focus="composer"]'));
          created.model.ticket.status = 'resolved'; created.model.ticket.resolvedAt = new Date().toISOString();
          await refreshGuestTicket(created.page, catalog.en); await waitFor(created.page, text => document.body.innerText.includes(text), catalog.en.resolvedHint);
          await type(created.page, 'form[name="general-support-guest-reply"] textarea', 'A reply while resolved.'); await clickText(created.page, catalog.en.sendReply);
          await waitFor(created.page, () => document.body.innerText.includes('A reply while resolved.')); assert.equal(created.model.ticket.status, 'resolved');
          await clickText(created.page, catalog.en.reopen); await waitFor(created.page, () => !document.body.innerText.includes('This request is resolved.'));
          assert.equal(created.model.ticket.status, 'open'); receipt.flows.push({ name: 'contact code, wrong-code recovery, cooldown, new guest request, exact uncertain create retry, reply and explicit reopen' });
        } finally { await created.close(); }
        const exhausted = await scenario();
        try {
          await exhausted.goto('/en/support');
          await chooseTopic(exhausted.page, 'new'); await waitFor(exhausted.page, usable, contactEmail);
          await type(exhausted.page, 'input[name="email"]', 'guest@example.invalid'); await clickText(exhausted.page, catalog.en.sendCode);
          await waitFor(exhausted.page, () => { const field = document.querySelector('input[name="code"]'); return field && !field.disabled; });
          for (let attempt = 0; attempt < 5; attempt++) { await type(exhausted.page, 'input[name="code"]', '000000'); await clickText(exhausted.page, catalog.en.verify);
            await waitFor(exhausted.page, text => document.body.innerText.includes(text), attempt === 4 ? catalog.en.attemptsExhausted : catalog.en.codeInvalid); }
          assert.equal(await exhausted.page.eval(() => document.querySelector('input[name="code"]').disabled), true);
          assert.equal(await exhausted.page.eval(words => document.body.innerText.includes(words.resendAt)
            && [...document.querySelectorAll('button')].some(button => button.textContent === words.changeContact && !button.disabled), catalog.en), true);
          await clickText(exhausted.page, catalog.en.changeContact); await waitFor(exhausted.page, usable, topicChoice('new'));
          await click(exhausted.page, 'button[data-guest-existing]');
          await waitFor(exhausted.page, usable, contactEmail);
          await waitFor(exhausted.page, () => document.activeElement?.matches('input[name="ticketReference"]'));
          assert.equal(exhausted.model.state.nonce, true); assert.equal(exhausted.model.calls.filter(call => call.operation === 'verify').length, 5);
          receipt.flows.push({ name: 'five rejected codes block verification; explicit close changes contact and bootstraps a fresh anonymous browser' });
        } finally { await exhausted.close(); }
        const expiredCode = await scenario('challenge', 'dark', 390, 844);
        try {
          expiredCode.model.state.challenge.expiresAt = new Date(Date.now() + 2000).toISOString();
          await expiredCode.goto('/sw/support');
          await waitFor(expiredCode.page, usable, codeField);
          await expiredCode.page.eval(text => [...document.querySelectorAll('button')].find(button => button.textContent === text).focus(), catalog.sw.changeContact);
          await waitFor(expiredCode.page, text => document.body.innerText.includes(text), catalog.sw.codeExpired);
          assert.equal(await expiredCode.page.eval(words => document.activeElement?.textContent === words.changeContact
            && document.body.innerText.includes(words.getFreshCode), catalog.sw), true);
          receipt.flows.push({ name: 'code expiry preserves focus and offers fresh contact verification', locale: 'sw' });
        } finally { await expiredCode.close(); }
        const expiry = await scenario('ticket');
        try {
          await expiry.goto('/en/support/' + id); await waitFor(expiry.page, () => !!document.querySelector('form[name="general-support-guest-reply"]'));
          expiry.model.state.binding.expiresAt = new Date(Date.now() + 1200).toISOString(); await refreshGuestTicket(expiry.page, catalog.en);
          await waitFor(expiry.page, () => !!document.querySelector('form[name="general-support-guest-reply"]'));
          await waitFor(expiry.page, text => document.body.innerText.includes(text), catalog.en.expired);
          assert.equal(await expiry.page.eval(() => document.body.innerText.includes('The account settings page did not load.')), false);
          await clickText(expiry.page, catalog.en.checkCurrent); await waitFor(expiry.page, () => !!document.querySelector('input[name="email"]'));
          assert.equal(expiry.model.state.created, true);
          await type(expiry.page, 'input[name="email"]', 'guest@example.invalid'); await clickText(expiry.page, catalog.en.sendCode);
          await waitFor(expiry.page, () => !!document.querySelector('input[name="code"]'));
          await type(expiry.page, 'input[name="code"]', '123456'); await clickText(expiry.page, catalog.en.verify);
          await waitFor(expiry.page, () => document.body.innerText.includes('The account settings page did not load.'));
          receipt.flows.push({ name: 'remaining-access expiry conceals facts; status bootstraps exact-reference re-verification without deleting the saved request' });
        } finally { await expiry.close(); }
        for (const [locale, theme, width, height] of [['en', 'light', 1440, 900], ['sw', 'dark', 390, 844]]) {
          const current = await scenario('ticket', theme, width, height);
          const pathname = `/${locale}/support/${id}`;
          for (let index = 3; index <= 14; index++) current.model.messages.push({ ...current.model.messages[1],
            id: identifier(index + 100), number: String(index), body: `Synthetic thread message ${index}` });
          const screenshot = async phase => {
            const filename = `guest-return-${locale}-${width}-${phase}.png`;
            await current.page.screenshot({ path: path.join(output, filename), format: 'png' });
            receipt.screenshots.push({ filename, locale, theme, width, height, phase });
          };
          let covering;
          try {
            await current.goto(pathname);
            await waitFor(current.page, threadReady, { pathname, minimumMessages: 14 });
            await current.page.eval(async () => {
              await document.fonts.ready;
              globalThis.scrollTo(0, 800);
              await new Promise(resolve => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)));
            });
            const admitted = await current.page.eval(guestAccessGeometry);
            assert.equal(admitted.scroll, 800);
            await screenshot('before');
            await current.page.eval(recordGuestLayoutShifts);
            await current.page.eval(() => {
              const frames = [];
              let sawHide = false, returned = false, admissionReleased = false, frame;
              const visibility = () => { if (document.hidden) sawHide = true; else if (sawHide) returned = true; };
              document.addEventListener('visibilitychange', visibility);
              const sample = () => {
                if (returned && !document.hidden && !admissionReleased) {
                  const pending = document.querySelector('[data-guest-support-skeleton]');
                  const box = pending?.getBoundingClientRect();
                  frames.push({ pending: Boolean(box?.height && box.bottom > 0 && box.top < globalThis.innerHeight),
                    protected: !!document.querySelector('.support-message-body, form[name="general-support-guest-reply"]'),
                    scroll: Math.round(globalThis.scrollY) });
                }
                frame = globalThis.requestAnimationFrame(sample);
              };
              frame = globalThis.requestAnimationFrame(sample);
              globalThis.fixtureGuestRelease = () => { admissionReleased = true; };
              globalThis.fixtureGuestAccess = () => {
                globalThis.cancelAnimationFrame(frame);
                document.removeEventListener('visibilitychange', visibility);
                return frames;
              };
            });
            covering = await coverPage(browser, current.page);
            const beforeReturn = current.model.calls.length;
            const entered = deferred(), gate = { ...deferred(), entered };
            current.model.state.readGate = gate;
            await current.page.send('Page.bringToFront');
            await Promise.race([entered.promise, delay(measurementTimeoutMs, null, { ref: false }).then(() => assert.fail('Returned read did not reach the fixture gate.'))]);
            await waitFor(current.page, () => !!document.querySelector('[aria-busy="true"] [data-guest-support-skeleton="thread"]'));
            await delay(700);
            assert.deepEqual(await current.page.eval(guestAccessGeometry), admitted);
            assert.equal(await current.page.eval(() => document.activeElement?.closest('[hidden],[inert]') !== null), false);
            await screenshot('pending');
            await current.page.eval(() => globalThis.fixtureGuestRelease());
            current.model.state.readGate = null; gate.resolve();
            await waitFor(current.page, threadReady, { pathname, minimumMessages: 14 });
            assert.deepEqual(await current.page.eval(guestAccessGeometry), admitted);
            await screenshot('restored');
            const { entries, frames } = await current.page.eval(() => ({ entries: globalThis.fixtureGuestLayoutShifts(),
              frames: globalThis.fixtureGuestAccess() }));
            assert.deepEqual(entries, []);
            assert.ok(frames.length > 1 && frames.every(frame => frame.pending && !frame.protected && frame.scroll === admitted.scroll), JSON.stringify(frames));
            assert.deepEqual(current.model.calls.slice(beforeReturn).map(call => call.operation), ['status']);
            receipt.flows.push({ name: 'slow real tab return preserves guest thread scroll and chrome through fresh proof', locale, width, height,
              observedFrames: frames.length, layoutShifts: entries });
          } finally { await covering?.close(); await current.close(); }
        }
        const hidden = await scenario('ticket');
        try {
          await hidden.goto('/en/support/' + id); await waitFor(hidden.page, () => !!document.querySelector('form[name="general-support-guest-reply"]'));
          const beforeWindowSwitch = hidden.model.calls.length;
          assert.equal(await hidden.page.eval(() => {
            globalThis.dispatchEvent(new globalThis.Event('blur')); globalThis.dispatchEvent(new globalThis.Event('focus'));
            return document.visibilityState;
          }), 'visible');
          await delay(50);
          assert.equal(hidden.model.calls.length, beforeWindowSwitch);
          assert.equal(await hidden.page.eval(threadReady, { pathname: ticketPath }), true);
          const covering = await coverPage(browser, hidden.page);
          try {
            assert.equal(await hidden.page.eval(() => document.body.innerText.includes('The account settings page did not load.')), false);
            const entered = deferred(), gate = { ...deferred(), entered }; hidden.model.state.readGate = gate;
            const beforeReturn = hidden.model.calls.length;
            await hidden.page.send('Page.bringToFront');
            await Promise.race([entered.promise, delay(measurementTimeoutMs, null, { ref: false }).then(() => assert.fail('Returned read did not reach the fixture gate.'))]);
            await waitFor(hidden.page, () => !!document.querySelector('[aria-busy="true"] [data-guest-support-skeleton="thread"]'));
            assert.equal(await hidden.page.eval(notice => document.body.innerText.includes(notice), formerAccessNotice), false);
            assert.deepEqual(hidden.model.calls.slice(beforeReturn).map(call => [call.operation, call.input.ticketId, call.input.includeThread]), [['status', id, true]]);
            assert.equal(await hidden.page.eval(() => !!document.querySelector('form[name="general-support-guest-reply"]')), false);
            hidden.model.state.binding = { ...hidden.model.state.binding, ticketId: otherId, revision: 2 };
            await hidden.page.eval(() => { const channel = new BroadcastChannel('jambo-finance.general-support-guest-context'); channel.postMessage({ type: 'changed' }); channel.close(); });
            await waitFor(hidden.page, text => document.body.innerText.includes(text), catalog.en.bindingChanged);
            hidden.model.state.readGate = null; gate.resolve(); await clickText(hidden.page, catalog.en.checkCurrent);
            await waitFor(hidden.page, text => document.body.innerText.includes(text), catalog.en.mismatch);
            assert.equal(await hidden.page.eval(() => !!document.querySelector('form[name="general-support-guest-reply"]')), false);
            receipt.flows.push({ name: 'visible window switch stays steady; actual hide conceals and one held return rejects late content after a cross-tab proof change' });
          } finally { await covering.close(); }
        } finally { await hidden.close(); }
        const fallback = await scenario('ticket');
        try {
          await fallback.page.send('Page.addScriptToEvaluateOnNewDocument', {
            source: 'Object.defineProperty(globalThis, "BroadcastChannel", { value: undefined });',
          });
          await fallback.goto(ticketPath);
          await waitFor(fallback.page, threadReady, { pathname: ticketPath });
          const beforeReturn = fallback.model.calls.length;
          await fallback.page.eval(() => globalThis.dispatchEvent(new globalThis.Event('blur')));
          await waitFor(fallback.page, () => !document.querySelector('form[name="general-support-guest-reply"]'));
          await fallback.page.eval(() => {
            globalThis.dispatchEvent(new globalThis.Event('focus')); globalThis.dispatchEvent(new globalThis.Event('focus'));
          });
          await waitFor(fallback.page, threadReady, { pathname: ticketPath });
          assert.deepEqual(fallback.model.calls.slice(beforeReturn).map(call => [call.operation, call.input.includeThread]), [['status', true]]);
          receipt.flows.push({ name: 'without cross-tab signaling, window blur conceals and repeated focus events share one fresh check' });
        } finally { await fallback.close(); }
        const saved = await scenario('ticket');
        try {
          await saved.goto('/en/support/' + id); await waitFor(saved.page, () => !!document.querySelector('form[name="general-support-guest-reply"]'));
          saved.model.state.failRead = true; await type(saved.page, 'form[name="general-support-guest-reply"] textarea', 'Saved even if the next read fails.');
          await clickText(saved.page, catalog.en.sendReply); await waitFor(saved.page, text => document.body.innerText.includes(text), catalog.en.refreshFailed);
          assert.equal(await saved.page.eval(() => document.body.innerText.includes('Saved even if the next read fails.')), true);
          assert.equal(await saved.page.eval(() => document.querySelector('form[name="general-support-guest-reply"] textarea').disabled), true);
          assert.equal(saved.model.calls.filter(call => call.operation === 'reply').length, 1);
          await clickText(saved.page, catalog.en.checkCurrent); await waitFor(saved.page, () => {
            const field = document.querySelector('form[name="general-support-guest-reply"] textarea'); return field && !field.disabled;
          });
          assert.equal(saved.model.calls.filter(call => call.operation === 'reply').length, 1);
          await saved.page.eval(() => document.querySelector('form[name="general-support-guest-reply"] textarea').focus());
          await press(saved.page, 'Tab', 9);
          assert.equal(await saved.page.eval(() => document.activeElement?.tagName), 'BUTTON');
          receipt.flows.push({ name: 'known reply success plus failed refresh remains confirmed; recovery reads without replay and native Tab reaches a usable control' });
        } finally { await saved.close(); }
      }
      assert.deepEqual(receipt.errors, []); assert.deepEqual(receipt.externalRequests, []);
      const after = await hashes(); receipt.changedSourcePaths = Object.keys(before).filter(name => before[name] !== after[name]);
      assert.deepEqual(receipt.changedSourcePaths, [], 'Consumed source changed during the owned review window.'); receipt.status = 'passed';
    } catch (error) { receipt.status = 'failed'; receipt.failure = { message: error.message, stack: error.stack }; throw error; }
    finally {
      await browser?.close();
      if (receipt.resources.browserProfile) { try { await access(receipt.resources.browserProfile); } catch (error) { if (error.code === 'ENOENT') receipt.resources.browserProfileRemoved = true; } }
      receipt.completedAt = new Date().toISOString(); await writeFile(path.join(output, 'review.json'), JSON.stringify(receipt, null, 2) + '\n'); child.kill('SIGTERM');
    }
  }
  if (!args.includes('--run')) process.stdout.write('Guest Support browser checks: --run [--flows-only | --screens-only | --performance [--performance-samples=N]].\n');
  else await startWorkspaceHost({ fixtureFile, hostname: 'localhost', prepare, onReady: run });
}

async function runSignedInSupportBrowser(args, startWorkspaceHost) {
  const hostedReview = args.includes('--hosted-review');
  if (hostedReview) assert.ok(args.includes('--flows-only') && !args.includes('--performance') && !args.includes('--screens-only'));
  const { Browser, Page } = await import('../../../../docs/skills/taste/skills/taste-skill/scripts/lib/cdp.mjs');

  const app = fileURLToPath(new URL('../../', import.meta.url));
  const repository = path.resolve(app, '../..');
  const fixtureFile = fileURLToPath(new URL('./general-support-fixture.tsx', import.meta.url));
  const timing = args.includes('--performance');
  const outputRoot = path.join(repository, 'docs/output/.tmp/support-browser',
    timing ? 'g1b-browser-performance' : 'g1b-browser');
  const { AbortSignal, Buffer, fetch } = globalThis;
  const ticketId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const createdTicketId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const filingCaseId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const longTicketId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const signInId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const identifier = number => `cccccccc-cccc-4ccc-8ccc-${String(number).padStart(12, '0')}`;
  const moduleSelector = '[data-general-support-mode]';
  const accountSupportPath = '/en/account/support';
  const createForm = 'form[name="general-support-create"]';
  const createSubject = `${createForm} input[name="subject"]`;
  const customTopic = `${createForm} input[name="requestMode"][value="new"]`;
  async function startQuestion(page) {
    await waitFor(page, usable, customTopic);
    await click(page, customTopic);
    await click(page, `${createForm} button[type="submit"]`);
    await waitFor(page, usable, createSubject);
  }
  const createBody = `${createForm} textarea`;
  const replyBody = 'form[name="general-support-reply"] textarea';
  const historyLink = `.support-ticket-link[href$="/${ticketId}"]`;
  const measurementTimeoutMs = 8_000;
  const sourceFolders = ['src/features/general-support', 'src/features/staff-workspace', 'src/features/client-account',
    'src/features/account-settings', 'src/features/tax-filing-cases', 'src/features/staff-session', 'src/features/authentication', 'src/components/controls',
    'src/components/branding', 'src/components/theme', 'src/components/navigation', 'src/localization',
    'message-catalogs/general-support', 'message-catalogs/staff-workspace', 'message-catalogs/account', 'message-catalogs/authentication'];
  const catalog = Object.fromEntries(await Promise.all(['en', 'sw'].map(async locale =>
    [locale, JSON.parse(await readFile(path.join(app, `message-catalogs/general-support/${locale}.json`), 'utf8'))])));

  async function hashes() {
    const names = ['src/app/globals.css', 'tests/browser/general-support-fixture.tsx',
      'tests/browser/support.test.mjs', 'tests/browser/workspace-host.mjs',
      'message-catalogs/en.json', 'message-catalogs/sw.json',
      'src/app/[locale]/(staff)/staff/page.tsx', 'src/app/[locale]/(staff)/staff/work/page.tsx',
      'src/app/[locale]/(staff)/staff/work/conversations/page.tsx',
      'src/app/[locale]/(staff)/staff/work/conversations/[caseId]/page.tsx',
      'src/app/[locale]/(staff)/staff/work/general-support/page.tsx',
      'src/app/[locale]/(staff)/staff/work/general-support/[ticketId]/page.tsx',
      'src/app/[locale]/(client)/account/support/page.tsx',
      'src/app/[locale]/(client)/account/support/[ticketId]/page.tsx'];
    for (const folder of sourceFolders) for (const name of await readdir(path.join(app, folder), { recursive: true })) {
      if (/\.(?:tsx?|json|css)$/.test(name)) names.push(path.join(folder, name));
    }
    return Object.fromEntries(await Promise.all(names.map(async name => [name,
      createHash('sha256').update(await readFile(path.join(app, name))).digest('hex')])));
  }

  async function prepare({ temporaryDirectory, appDirectory, publicOrigin }) {
    await symlink(path.join(app, 'public'), path.join(temporaryDirectory, 'public'), 'dir');
    await rm(path.join(appDirectory, 'layout.tsx'));
    await rm(path.join(appDirectory, 'page.tsx'));
    await mkdir(path.join(appDirectory, '[locale]'), { recursive: true });
    const source = name => JSON.stringify(path.join(app, 'src', name));
    await writeFile(path.join(appDirectory, '[locale]', 'layout.tsx'), `import type { ReactNode } from 'react';
import localFont from 'next/font/local';
import '../review.css';
const outfit = localFont({src:'../outfit.woff2',weight:'100 900',style:'normal',display:'swap',variable:'--font-jambo-finance-sans'});
export const metadata = {title:'Synthetic general support review',robots:{index:false,follow:false}};
export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:string}>}) {
  const {locale}=await params;
  return <html lang={locale==='sw'?'sw-TZ':'en'} className={outfit.variable} data-theme='light' suppressHydrationWarning><body>{children}</body></html>;
}
`);
    for (const surface of ['staff', 'account']) {
      const base = path.join(appDirectory, '[locale]', surface);
      const support = path.join(base, surface === 'staff' ? 'work/general-support' : 'support');
      await mkdir(path.join(support, '[ticketId]'), { recursive: true });
      await writeFile(path.join(base, 'layout.tsx'), `import type {ReactNode} from 'react';
import {notFound} from 'next/navigation';
import {GeneralSupportFixtureLayout} from ${JSON.stringify(fixtureFile)};
import {getAuthenticationMessages} from ${source('features/authentication/messages')};
export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:string}>}) {
  const {locale}=await params;if(locale!=='en'&&locale!=='sw')notFound();
  return <GeneralSupportFixtureLayout surface='${surface}' locale={locale} origin=${JSON.stringify(publicOrigin)} authenticationMessages={await getAuthenticationMessages(locale)}>{children}</GeneralSupportFixtureLayout>;
}
`);
      for (const detail of [false, true]) {
        const route = surface === 'staff' ? '(staff)/staff/work/general-support' : '(client)/account/support';
        const original = path.join(app, 'src/app/[locale]', route, detail ? '[ticketId]/page.tsx' : 'page.tsx');
        await writeFile(path.join(support, detail ? '[ticketId]/page.tsx' : 'page.tsx'),
          `export {default,generateMetadata} from ${JSON.stringify(original)};\n`);
      }
    }
    for (const route of ['staff', 'staff/work', 'staff/work/conversations', 'staff/work/conversations/[caseId]']) {
      const folder = path.join(appDirectory, '[locale]', route);
      await mkdir(folder, { recursive: true });
      const original = path.join(app, 'src/app/[locale]/(staff)', route, 'page.tsx');
      await writeFile(path.join(folder, 'page.tsx'), `export {default} from ${JSON.stringify(original)};\n`);
    }
    for (const route of ['sign-in', 'account']) {
      const folder = path.join(appDirectory, '[locale]', route);
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, 'page.tsx'), `export {GeneralSupportFixtureDestination as default} from ${JSON.stringify(fixtureFile)};\n`);
    }
    const css = await readFile(path.join(appDirectory, 'review.css'), 'utf8');
    await writeFile(path.join(appDirectory, 'review.css'), css + sourceFolders.filter(folder => folder.startsWith('src/features/'))
      .map(folder => `\n@source ${JSON.stringify(path.join(app, folder))};`).join(''));
  }

  function backend(role = 'admin', { historyDelayMs = 0, createDelayMs = 0, caseConversations = false } = {}) {
    const started = Date.now();
    const state = { viewer: role === 'client' ? 'synthetic-requester' : `synthetic-${role}`, role,
      sessionId: 'synthetic-native-session', active: true, locked: false, generalSupport: true,
      lastActivity: started, policyRevision: 1, nextWrite: 'normal', readGate: null, caseReadGate: null, listGate: null, statusGate: null,
      staffAccess: false, accessRevision: 0 };
    const calls = [], writeBodies = [], receipts = new Map(), claims = [];
    const seedClaim = (id = ticketId) => claims.push({ claimId: identifier(950 + claims.length), ticketId: id, state: 'pending',
      requestedAt: new Date().toISOString(), requester: { userId: 'synthetic-staff', fullName: 'Asha Example' }, eligibleToApprove: true });
    const tickets = new Map([[ticketId, { id: ticketId, subject: 'I need help opening my account settings', status: 'open', revision: 1,
      requester: {userId:'synthetic-requester',fullName:'Neema Example',role:'requester'}, assignee: null, createdAt: new Date(started).toISOString(), updatedAt: new Date(started).toISOString(), resolvedAt: null }]]);
    const messages = new Map([[ticketId, [{ id: identifier(1), number: '1', body: 'The settings page did not load. What should I try next?',
      author: { userId: 'synthetic-requester', fullName: 'Neema Example', role: 'requester' }, createdAt: new Date(started).toISOString() }]]]);
    function policy() {
      const chosen = state.role === 'client' ? 'client' : state.role;
      if (!state.active) return { state: 'signed-out', policy: chosen, reason: 'SESSION_REQUIRED', signInId: null,
        revision: null, serverNow: null, warningAt: null, idleExpiresAt: null, absoluteExpiresAt: null };
      const idle = state.lastActivity + ({ admin: 1_800_000, staff: 300_000, client: 900_000 }[chosen]);
      return { state: state.locked ? 'locked' : 'active', policy: chosen, reason: state.locked ? 'SESSION_LOCKED' : null,
        signInId, revision: identifier(state.policyRevision), serverNow: new Date().toISOString(),
        warningAt: new Date(idle - 60_000).toISOString(), idleExpiresAt: new Date(idle).toISOString(),
        absoluteExpiresAt: new Date(started + 28_800_000).toISOString() };
    }
    const viewer = () => ({ viewerUserId: state.viewer, viewerSessionId: state.sessionId });
    const viewerName = () => state.role === 'client' ? 'Neema Example' : state.role === 'staff' ? 'Asha Example' : 'Baraka Example';
    const workspaceAdmission = sessionPolicy => ({
      viewer: { userId: state.viewer, sessionId: state.sessionId, fullName: viewerName(), email: `${state.role}@example.invalid` },
      membership: { role: state.role === 'admin' ? 'admin' : 'staff', state: 'active', revision: 1 }, sessionPolicy,
      capabilities: { caseConversations, manageCaseConversations: caseConversations && state.role === 'admin',
        generalSupport: state.generalSupport, manageGeneralSupport: state.role === 'admin' },
    });
    const result = data => ({ value: { data: { ...viewer(), ...data } }, status: 200 });
    const fail = (code, status = 503) => ({ value: { code }, status });
    const staff = () => ({ role: state.role, revision: 1, membershipRevision: 1 });
    const staffRows = () => [{ userId: 'synthetic-staff', fullName: 'Asha Example', role: 'staff', staffRevision: 1, membershipRevision: 1 },
      { userId: 'synthetic-admin', fullName: 'Baraka Example', role: 'admin', staffRevision: 1, membershipRevision: 1 }];
    const accessRows = () => [{ userId: 'synthetic-staff-candidate', fullName: 'Rehema Example', role: 'staff', membershipRevision: 1,
      accessRevision: state.accessRevision, approved: state.staffAccess }];
    async function handle(request) {
      const url = new URL(request.url);
      const envelope = request.postData ? JSON.parse(request.postData) : null;
      const input = envelope?.input ?? {};
      calls.push({ path: url.pathname, method: request.method, operation: envelope?.operation ?? null,
        ticketId: input.ticketId ?? null, after: input.after ?? null, ...(input.queue && { queue: input.queue }) });
      if (/\/api\/(?:account|staff-workspace)\/session\/(?:status|activity|lock)$/.test(url.pathname)) {
        if (url.pathname.endsWith('/status') && state.statusGate) await state.statusGate.promise;
        if (url.pathname.endsWith('/activity')) { state.lastActivity = Date.now(); state.policyRevision++; }
        if (url.pathname.endsWith('/lock')) { state.locked = true; state.policyRevision++; }
        return { value: policy(), status: 200 };
      }
      if (url.pathname === '/api/auth/sign-out') { state.active = false; return { value: { success: true }, status: 200 }; }
      if (url.pathname === '/api/staff-workspace' && envelope?.operation === 'entry') {
        if (state.statusGate) await state.statusGate.promise;
        if (!state.active) return fail('UNAUTHORIZED', 401);
        const sessionPolicy = policy();
        const admission = state.locked ? null : workspaceAdmission(sessionPolicy);
        return { value: { data: { sessionPolicy, admission } }, status: 200 };
      }
      if (!state.active || state.locked) return fail('UNAUTHORIZED', 401);
      if (url.pathname === '/api/account/profile') return { value: {
        viewer: { userId: state.viewer, sessionId: state.sessionId },
        account: { id: state.viewer, name: 'Neema Example', email: 'requester@example.invalid', emailVerified: true },
        security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: false }, session: policy(),
      }, status: 200 };
      if (url.pathname === '/api/account/intake') return { value: { data: { viewerUserId: state.viewer, drafts: [] } }, status: 200 };
      if (url.pathname === '/api/staff-workspace') {
        if (envelope.operation === 'admission') return { value: { data: workspaceAdmission(policy()) }, status: 200 };
        return { value: { data: { viewer: { userId: state.viewer, sessionId: state.sessionId },
          activeMembers: 3, pendingInvitations: 0, conversationsShown: caseConversations ? 1 : null } }, status: 200 };
      }
      if (url.pathname === '/api/tax-filing-cases/inbox' && caseConversations) {
        return { value: { viewerUserId: state.viewer, scope: state.role === 'admin' ? 'manager' : 'staff', taxFilingCases: [{
          id: filingCaseId, taxYear: 2026, workflowState: 'DRAFT', revision: 1, createdAt: new Date(started).toISOString(), primarySupport: null,
        }], nextCursor: null }, status: 200 };
      }
      if (url.pathname === '/api/tax-filing-cases/workspace' && caseConversations && (!envelope || (envelope.operation === 'read' && input.taxFilingCaseId === filingCaseId))) {
        if (state.caseReadGate) await state.caseReadGate.promise;
        return { value: { viewerUserId: state.viewer, workspace: {
          taxFilingCase: { id: filingCaseId, taxYear: 2026, workflowState: 'DRAFT', revision: 1 },
          access: { kind: 'manager' },
          permissions: { manageSupport: true, staffReply: null, clientReply: null, pickSupportStaff: true },
          supportTeam: { members: [], nextCursor: null },
          messages: [{ id: identifier(171), number: '1', authorUserId: 'synthetic-case-client',
            body: 'Synthetic filing conversation.', createdAt: new Date(started).toISOString() }], nextAfter: null,
        } }, status: 200 };
      }
      if (url.pathname !== '/api/general-support') return fail('FIXTURE_CLOSED');
      const operation = envelope.operation;
      if (['listStaff', 'readStaff', 'staff', 'listAccess', 'setAccess', 'replyStaff', 'assign', 'resolve', 'listStaffNotices', 'listClaims', 'requestClaim', 'claimForSelf', 'decideClaim'].includes(operation)
        && !state.generalSupport) return fail('FORBIDDEN', 403);
      if (['staff', 'assign', 'claimForSelf', 'decideClaim'].includes(operation) && state.role !== 'admin') return fail('FORBIDDEN', 403);
      if (operation === 'listStaffNotices') {
        const pending = !input.afterId && state.role === 'admin' && claims.find(claim => claim.state === 'pending');
        return result({ notices: pending ? [{ id: pending.claimId, ticketId: pending.ticketId, claimId: pending.claimId,
          kind: 'claim-requested', createdAt: pending.requestedAt }] : [], nextAfterId: null });
      }
      if (operation === 'listClaims') {
        const selected = claims.filter(claim => claim.ticketId === input.ticketId && (!input.pendingOnly || claim.state === 'pending'));
        return result({ claims: state.role === 'admin' ? selected : selected.map(({ claimId, ticketId, state, requestedAt }) =>
          ({ claimId, ticketId, state, requestedAt })), nextAfterId: null });
      }
      if (operation === 'listOwn' || operation === 'listStaff') {
        if (state.listGate) await state.listGate.promise;
        if (historyDelayMs) await delay(historyDelayMs);
        const rows = [...tickets.values()].filter(ticket => {
          if (input.queue === 'active') return ticket.status === 'open';
          if (input.queue === 'available') return ticket.status === 'open' && !ticket.assignee;
          if (input.queue === 'myWork') return ticket.status === 'open' && ticket.assignee?.userId === state.viewer;
          if (input.queue === 'needsApproval' || input.queue === 'myRequests') return ticket.status === 'open' && !ticket.assignee
            && claims.some(claim => claim.ticketId === ticket.id && claim.state === 'pending');
          return true;
        });
        const after = input.afterId ? rows.findIndex(row => row.id === input.afterId) + 1 : 0;
        if (input.afterId && after === 0) return fail('NOT_FOUND', 404);
        const page = rows.slice(after, after + (input.limit ?? rows.length));
        return result({ tickets: page, nextAfterId: after + page.length < rows.length ? page.at(-1)?.id ?? null : null,
          ...(operation === 'listStaff' ? { staff: staff() } : {}) });
      }
      if (operation === 'staff') return result({ staff: staffRows(), nextAfterUserId: null });
      if (operation === 'listAccess') return result({ members: accessRows(), staff: staff(), nextAfterUserId: null });
      if (operation === 'read' || operation === 'readStaff') {
        const captured = { ...viewer() };
        if (state.readGate) await state.readGate.promise;
        const ticket = tickets.get(input.ticketId); if (!ticket) return fail('FORBIDDEN', 403);
        const limit = input.limit ?? 25;
        const remaining = messages.get(input.ticketId).filter(message => BigInt(message.number) > BigInt(input.after ?? '0'));
        const page = remaining.slice(0, limit);
        return { value: { data: { ...captured, ticket: { ...ticket }, messages: page,
          nextAfter: remaining.length > limit ? page.at(-1).number : null,
          permissions: { requester: operation === 'read', staffRevision: operation === 'readStaff' ? staff().revision : null,
            membershipRevision: operation === 'readStaff' ? 1 : null, assign: operation === 'readStaff' && state.role === 'admin',
            resolve: operation === 'readStaff' && (state.role === 'admin' || ticket.assignee?.userId === state.viewer) } } }, status: 200 };
      }
      writeBodies.push(request.postData);
      const fingerprint = JSON.stringify({ operation, input });
      const previous = receipts.get(input.requestId);
      if (previous) return previous.fingerprint === fingerprint ? previous.response : fail('REQUEST_KEY_REUSED', 409);
      if (input.expectedViewerUserId !== state.viewer) return fail('FORBIDDEN', 403);
      if (state.nextWrite === 'conflict') { state.nextWrite = 'normal'; return fail('TICKET_CHANGED', 409); }
      if (operation === 'setAccess') {
        state.staffAccess = input.approved; state.accessRevision = state.accessRevision + 1;
        const response = result({ targetUserId: input.targetUserId, approved: input.approved, revision: state.accessRevision, membershipRevision: 1,
          eventId: identifier(700 + receipts.size), action: input.approved ? 'staff.approved' : 'staff.revoked', occurredAt: new Date().toISOString() });
        receipts.set(input.requestId, { fingerprint, response }); return response;
      }
      let id = input.ticketId;
      if (operation === 'create') {
        if (createDelayMs) await delay(createDelayMs);
        id = createdTicketId;
        tickets.set(id, { id, subject: input.subject, status: 'open', revision: 1, requester:{userId:state.viewer,fullName:'Neema Example',role:'requester'}, assignee: null,
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), resolvedAt: null });
        messages.set(id, []);
      }
      const ticket = tickets.get(id); if (!ticket) return fail('FORBIDDEN', 403);
      if (operation === 'requestClaim' || operation === 'decideClaim') {
        if (ticket.assignee || ticket.status !== 'open' || input.expectedRevision !== ticket.revision) return fail('TICKET_CHANGED', 409);
        if (operation === 'requestClaim' && state.role === 'staff') seedClaim();
        const claim = operation === 'requestClaim' ? claims.at(-1) : claims.find(row => row.claimId === input.claimId);
        if (!claim || claim.state !== 'pending') return fail('CLAIM_CHANGED', 409);
        if (operation === 'decideClaim') {
          claim.state = input.decision;
          if (input.decision === 'approved') { ticket.assignee = staffRows()[0]; ticket.revision++; }
        }
        const response = result({ claimId: claim.claimId, ticketId: id,
          ...(operation === 'requestClaim' ? { initialState: 'pending' } : { state: claim.state }) });
        receipts.set(input.requestId, { fingerprint, response });
        if (state.nextWrite === 'commit-unconfirmed') { state.nextWrite = 'normal'; return { fail: true }; }
        return response;
      }
      if (operation !== 'create') ticket.revision++;
      ticket.updatedAt = new Date().toISOString();
      let message;
      if (['create', 'replyRequester', 'replyStaff'].includes(operation)) {
        const thread = messages.get(id);
        message = { id: identifier(100 + thread.length), number: String(thread.length + 1), body: input.body,
          author: { userId: state.viewer, fullName: viewerName(),
            role: operation === 'replyStaff' ? state.role : 'requester' }, createdAt: ticket.updatedAt };
        thread.push(message);
      }
      if (operation === 'assign' || operation === 'claimForSelf') {
        ticket.assignee = staffRows().find(row => row.userId === (operation === 'claimForSelf' ? state.viewer : input.targetUserId));
        for (const claim of claims) if (claim.ticketId === id && claim.state === 'pending') claim.state = 'superseded';
      }
      if (operation === 'resolve') { ticket.status = 'resolved'; ticket.resolvedAt = ticket.updatedAt; }
      if (operation === 'reopen') { ticket.status = 'open'; ticket.resolvedAt = null; }
      const response = result({ ticketId: id, eventId: identifier(400 + receipts.size), revision: ticket.revision,
        action: operation === 'create' ? 'ticket.created' : operation.startsWith('reply') ? 'message.created'
          : ['assign', 'claimForSelf'].includes(operation) ? 'ticket.assigned' : operation === 'resolve' ? 'ticket.resolved' : 'ticket.reopened',
        occurredAt: ticket.updatedAt, ...(message ? { message } : {}) });
      receipts.set(input.requestId, { fingerprint, response });
      if (state.nextWrite === 'commit-unconfirmed') { state.nextWrite = 'normal'; return { fail: true }; }
      return response;
    }
    return { state, calls, writeBodies, tickets, messages, claims, seedClaim, staffRows, handle };
  }

  async function waitFor(page, fn, argument, timeout = 20_000, interval = 60) {
    const deadline = performance.now() + timeout;
    while (performance.now() < deadline) { if (await page.eval(fn, argument)) return; await delay(interval); }
    const excerpt = await page.eval(() => document.body.innerText.slice(-1500));
    throw new Error(`Browser condition timed out: ${fn.toString().slice(0, 100)}; ${excerpt}`);
  }
  async function click(page, selector) {
    const box = await page.eval(selector => {
      const node = document.querySelector(selector); if (!node || node.disabled) return null;
      node.scrollIntoView({ block: 'center' }); const rect = node.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }, selector);
    assert.ok(box, `Clickable source element: ${selector}`);
    for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...box });
  }
  async function clickText(page, text) {
    await waitFor(page, text => [...document.querySelectorAll('button,a')].some(node =>
      node.textContent.trim() === text && node.getClientRects().length && !node.disabled), text);
    const selector = await page.eval(text => {
      const node = [...document.querySelectorAll('button,a')].find(node => node.textContent.trim() === text && node.getClientRects().length && !node.disabled);
      if (!node) return null; node.dataset.supportFixtureClick = 'target'; return '[data-support-fixture-click="target"]';
    }, text);
    assert.ok(selector, `Rendered action: ${text}`);
    try { await click(page, selector); }
    finally { await page.eval(() => document.querySelectorAll('[data-support-fixture-click]').forEach(node => node.removeAttribute('data-support-fixture-click'))); }
  }
  async function type(page, selector, text) {
    await click(page, selector);
    await page.eval(selector => document.querySelector(selector).select(), selector);
    await page.send('Input.insertText', { text });
    await waitFor(page, ({ selector, text }) => document.querySelector(selector)?.value === text, { selector, text });
  }
  async function choose(page, selector, value) {
    // Exercises the source React change handler; native select keyboard behavior
    // is separate from the real Tab-key checks below.
    assert.equal(await page.eval(({ selector, value }) => {
      const node = document.querySelector(selector);
      if (!node || ![...node.options].some(option => option.value === value)) return false;
      node.focus(); node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); return true;
    }, { selector, value }), true);
    await waitFor(page, ({ selector, value }) => document.querySelector(selector)?.value === value, { selector, value });
  }
  function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

  function usable(selector) {
    const field = document.querySelector(selector);
    return !!field && !field.disabled && !field.closest('[hidden],[inert]') && !!field.getClientRects().length;
  }

  function requesterAccessGeometry() {
    const rect = selector => {
      const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
      return [x, y, width, height].map(Math.round);
    };
    return { scroll: Math.round(window.scrollY), masthead: rect('.account-masthead'),
      session: rect('.account-session'), body: rect('.account-content') };
  }

  function ticketHistoryPosition(top) {
    const history = document.querySelector('.support-history');
    if (!history || history.closest('[hidden],[inert]')) return null;
    if (top !== undefined) history.scrollTop = top;
    const edge = history.getBoundingClientRect().top;
    const first = [...history.querySelectorAll('[data-support-message-number]')].find(message =>
      message.getBoundingClientRect().bottom > edge);
    return { top: Math.round(history.scrollTop), number: first?.dataset.supportMessageNumber ?? null,
      offset: first ? Math.round(first.getBoundingClientRect().top - edge) : null };
  }

  async function coverPage(browser, page, hiddenContent = replyBody) {
    await page.send('Page.bringToFront');
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', newWindow: false, background: false });
    try {
      const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
      const covering = new Page(browser, targetId, sessionId);
      await covering.send('Page.bringToFront');
      await waitFor(page, selector => document.visibilityState === 'hidden' && !document.querySelector(selector),
        hiddenContent, measurementTimeoutMs, 15);
      return covering;
    } catch (error) {
      await browser.send('Target.closeTarget', { targetId });
      throw error;
    }
  }

  function timingSampleCount() {
    const option = args.find(argument => argument.startsWith('--performance-samples='));
    const samples = Number(option?.slice('--performance-samples='.length) ?? 20);
    assert.ok(Number.isInteger(samples) && samples >= 1 && samples <= 30,
      'Performance samples must be an integer from 1 to 30 per cache condition.');
    return samples;
  }

  function summarizeMeasurements(samples) {
    const groups = Map.groupBy(samples, ({ cache, metric }) => `${cache}:${metric}`);
    return Object.fromEntries([...groups].map(([key, observations]) => {
      const durations = observations.filter(sample => sample.milliseconds !== undefined)
        .map(sample => sample.milliseconds).sort((left, right) => left - right);
      const percentile = fraction => durations[Math.ceil(fraction * durations.length) - 1] ?? null;
      return [key, { attempts: observations.length, failures: observations.length - durations.length,
        p50Ms: percentile(0.5), p95Ms: percentile(0.95),
        requestCount: observations.reduce((total, sample) => total + sample.calls.length, 0),
        cancellationCount: observations.reduce((total, sample) => total + sample.cancellations.length, 0) }];
    }));
  }

  function seedLongThread(model, id = ticketId) {
    const now = new Date().toISOString();
    model.tickets.set(id, { ...model.tickets.get(ticketId), id, revision: 60 });
    model.messages.set(id, Array.from({ length: 60 }, (_, index) => ({
      id: identifier(1000 + index), number: String(index + 1), body: `Synthetic history message ${index + 1}.`,
      author: { userId: 'synthetic-requester', fullName: 'Neema Example', role: 'requester' }, createdAt: now,
    })));
  }

  function ticketReady({ path, minimumMessages = 1 }) {
    const field = document.querySelector('form[name="general-support-reply"] textarea');
    return document.location.pathname === path && document.visibilityState === 'visible'
      && !!field && !field.disabled && !!field.getClientRects().length
      && document.querySelectorAll('.support-message').length >= minimumMessages;
  }

  async function collectPerformance({ browser, scenario, publicOrigin, measurements }) {
    const attempts = timingSampleCount();
    const help = accountSupportPath;
    const ticket = `${help}/${ticketId}`;
    const longTicket = `${help}/${longTicketId}`;
    const createdTicket = `${help}/${createdTicketId}`;
    const waitMeasured = (page, condition, argument) => waitFor(page, condition, argument, measurementTimeoutMs, 15);
    let consecutiveFailures = 0;

    for (let index = 1; index <= attempts && consecutiveFailures < 3; index++) {
      for (const cache of ['cold', 'warm']) {
        const current = await scenario({ role: 'client', historyDelayMs: 400, createDelayMs: 120 });
        const { page, model, cancellations } = current;
        const navigate = pathname => page.goto(publicOrigin + pathname, { settleMs: 0, timeoutMs: measurementTimeoutMs });
        const sample = { cache, index };
        async function measure(action, checkpoints) {
          const started = performance.now(), firstCall = model.calls.length, firstCancel = cancellations.length;
          for (const [position, [metric, condition, argument]] of checkpoints.entries()) {
            try {
              if (position === 0) await action();
              await waitMeasured(page, condition, argument);
              measurements.samples.push({ ...sample, metric, milliseconds: Math.round(performance.now() - started),
                calls: model.calls.slice(firstCall), cancellations: cancellations.slice(firstCancel) });
            } catch (error) {
              measurements.samples.push({ ...sample, metric, error: error.message,
                calls: model.calls.slice(firstCall), cancellations: cancellations.slice(firstCancel) });
              throw error;
            }
          }
        }

        try {
          seedLongThread(model, longTicketId);
          await page.send('Network.setCacheDisabled', { cacheDisabled: cache === 'cold' });
          await page.send('Page.bringToFront');
          if (cache === 'warm') {
            await navigate(help);
            await waitMeasured(page, usable, historyLink);
            await navigate(ticket);
            await waitMeasured(page, ticketReady, { path: ticket });
          }
          await measure(() => navigate(help), [
            ['help-to-topics', usable, customTopic],
            ['help-to-history', usable, historyLink],
          ]);
          await measure(() => navigate(ticket), [['ticket-to-thread', ticketReady, { path: ticket }]]);
          const covering = await coverPage(browser, page);
          try {
            await measure(() => page.send('Page.bringToFront'), [['return-to-thread', ticketReady, { path: ticket }]]);
          } finally {
            await covering.close();
          }
          await measure(() => navigate(longTicket), [['long-ticket-to-thread', ticketReady, { path: longTicket, minimumMessages: 25 }]]);
          await navigate(help);
          await waitMeasured(page, usable, customTopic);
          await measure(() => startQuestion(page), [['topic-to-compose', usable, createSubject]]);
          await waitMeasured(page, usable, historyLink);
          await type(page, createSubject, 'Synthetic request timing');
          await type(page, createBody, 'Synthetic request body for the browser timing fixture.');
          await measure(() => click(page, `${createForm} button[type="submit"]`), [
            ['create-to-feedback', usableStatus, `${moduleSelector}[aria-busy="true"]`],
            ['create-to-confirmed-ticket', ticketReady, { path: createdTicket }],
          ]);
          consecutiveFailures = 0;
        } catch (error) {
          measurements.failedSamples.push({ ...sample, error: error.message });
          consecutiveFailures++;
        } finally {
          await current.close();
        }
        if (consecutiveFailures >= 3) break;
      }
    }
    measurements.summary = summarizeMeasurements(measurements.samples);
  }

  function usableStatus(selector) {
    return !!document.querySelector(selector)?.getClientRects().length;
  }

  async function run({ publicOrigin, child, temporaryDirectory }) {
    await mkdir(outputRoot, { recursive: true });
    const output = await mkdtemp(path.join(outputRoot, 'run-'));
    const before = await hashes();
    const receipt = { scope: 'Actual routed general-support React module composed in real Account/Staff frames; synthetic HTTP DTOs only.',
      limits: ['No native Auth ceremony, account, database, permissions activation, email, provider or deployment.',
        'Text entry, clicks and Tab keys use browser CDP input. Performance return samples use actual tab visibility.',
        'No screen reader, physical device, native-language, deployed performance or live notification acceptance.'],
      node: process.version, startedAt: new Date().toISOString(), sourceHashes: before, screenshots: [], flowScreenshots: [], flows: [],
      resources: { publicOrigin, temporaryDirectory, serverPid: child.pid, browserProfile: null,
        browserPid: null, browserProfileRemoved: false }, expectedCancellations: [], externalRequests: [], errors: [] };
    let browser;
    async function scenario({ role = 'admin', theme = 'light', width = 1440, height = 900, historyDelayMs, createDelayMs, caseConversations } = {}) {
      const model = backend(role, { historyDelayMs, createDelayMs, caseConversations }), page = await browser.newPage({ width, height });
      const canceled = new Set(), outstanding = new Set(), apiRequests = new Map(), cancellations = [];
      let closing = false;
      await page.send('Network.enable');
      const stopRequests = browser.on(page.sessionId, 'Network.requestWillBeSent', event => {
        const url = new URL(event.request.url);
        if (url.origin === publicOrigin && url.pathname.startsWith('/api/')) apiRequests.set(event.requestId, url.pathname);
      });
      const stopNetwork = browser.on(page.sessionId, 'Network.loadingFailed', event => {
        if (!event.canceled) return;
        canceled.add(event.requestId);
        const requestPath = apiRequests.get(event.requestId);
        if (requestPath) cancellations.push(requestPath);
      });
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('jambo-finance-theme',${JSON.stringify(theme)});` });
      await page.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
      const stopFetch = browser.on(page.sessionId, 'Fetch.requestPaused', event => {
        const work = (async () => {
          const url = new URL(event.request.url);
          if (url.origin !== publicOrigin) { receipt.externalRequests.push({ origin: url.origin });
            await page.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }); return; }
          if (!url.pathname.startsWith('/api/')) { await page.send('Fetch.continueRequest', { requestId: event.requestId }); return; }
          const pending = { ...event.request };
          if (pending.hasPostData && !pending.postData && event.networkId) {
            pending.postData = (await page.send('Network.getRequestPostData', { requestId: event.networkId })).postData;
          }
          const response = await model.handle(pending);
          if (response.fail) { await page.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Failed' }); return; }
          await page.send('Fetch.fulfillRequest', { requestId: event.requestId, responseCode: response.status,
            responseHeaders: [{ name: 'content-type', value: 'application/json' }, { name: 'cache-control', value: 'private, no-store' }],
            body: Buffer.from(JSON.stringify(response.value)).toString('base64') });
        })().catch(error => {
          const path = new URL(event.request.url).pathname;
          if (error.message === 'Invalid InterceptionId.' && (closing || canceled.has(event.networkId))) {
            receipt.expectedCancellations.push({ path, reason: closing ? 'owned surface closing' : 'browser confirmed request cancellation' });
          } else receipt.errors.push({ kind: 'fixture-handler', path, networkId: event.networkId, message: error.message });
        }).finally(() => outstanding.delete(work));
        outstanding.add(work);
      });
      async function goto(pathname, selector = moduleSelector) {
        await page.goto(publicOrigin + pathname, { settleMs: 100 }); await page.send('Page.bringToFront');
        await waitFor(page, selector => !!document.querySelector(selector), selector);
      }
      return { model, page, goto, cancellations, async close() {
        closing = true; stopFetch();
        model.state.readGate?.resolve(); model.state.readGate = null;
        model.state.caseReadGate?.resolve(); model.state.caseReadGate = null;
        model.state.listGate?.resolve(); model.state.listGate = null;
        model.state.statusGate?.resolve(); model.state.statusGate = null;
        await page.send('Fetch.disable');
        await Promise.allSettled([...outstanding]);
        receipt.errors.push(...page.consoleErrors.map(message => ({ kind: 'page', message })));
        await page.close(); stopNetwork(); stopRequests();
      } };
    }
    try {
      const deadline = Date.now() + 60_000;
      const prime = timing ? [accountSupportPath, ...[ticketId, longTicketId, createdTicketId].map(id => `${accountSupportPath}/${id}`)]
        : [accountSupportPath];
      for (const pathname of prime) {
        for (;;) {
          try { const response = await fetch(publicOrigin + pathname, { signal: AbortSignal.timeout(2000) }); if (response.ok) break; }
          catch { /* Wait only for the owned fixture host to compile. */ }
          if (Date.now() >= deadline) throw new Error('Owned fixture host did not become ready.');
          await delay(100);
        }
      }
      browser = await Browser.launch();
      receipt.resources.browserProfile = browser.dir;
      receipt.resources.browserPid = browser.proc.pid;
      if (timing) {
        receipt.performance = {
          scope: 'Chrome CDP on isolated Next development host with synthetic signed-in API responses and precompiled routes.',
          cold: 'Fresh page and HTTP cache disabled. Server compilation excluded.',
          warm: 'HTTP cache enabled. Help and ordinary detail primed in the same page. Server compilation excluded.',
          timing: 'Monotonic wall time from operation start through observed usable content. Navigation waits for page load; readiness is sampled every 15 ms.',
          counts: 'API calls observed by the fixture and same-origin API cancellations observed by Chrome. Checkpoints for one action are cumulative.',
          model: 'Two seeded tickets, including one 60-message thread. History response delayed 400 ms and create response delayed 120 ms.',
          browser: (await browser.send('Browser.getVersion')).product,
          requestedPerCache: timingSampleCount(), samples: [], failedSamples: [],
        };
        await collectPerformance({ browser, scenario, publicOrigin, measurements: receipt.performance });
        assert.equal(receipt.performance.failedSamples.length, 0, 'See failed browser timing samples in review.json.');
      }
      // Desk uses the existing Staff dialog in portrait and docks navigation on rotation.
      async function checkTabletMenu({ page, role, locale, theme }) {
        const words = JSON.parse(await readFile(path.join(app, 'message-catalogs/staff-workspace', locale + '.json'), 'utf8'));
        const menu = '.workspace-mobile-header button[aria-haspopup="dialog"]';
        const inMenu = () => !!document.activeElement?.closest('.workspace-drawer');
        const restored = selector => !document.querySelector('.workspace-drawer') && document.activeElement?.matches(selector);
        const originalUrl = await page.eval(selector => {
          const trigger = document.querySelector(selector);
          trigger.focus();
          return location.href;
        }, menu);
        await press(page, 'Enter', 13);
        await waitFor(page, inMenu);
        const drawer = await page.eval(() => {
          const el = document.querySelector('.workspace-drawer');
          return { current:el.querySelector('a[aria-current="page"]')?.textContent,
            close:el.querySelector('.workspace-drawer-header button')?.textContent,
            overflow:el.scrollWidth > el.clientWidth + 1, admin:!!el.querySelector('.workspace-nav-group') };
        });
        assert.deepEqual(drawer, {current:words.nav.work, close:words.common.closeMenu, overflow:false, admin:role === 'admin'});
        const filename = 'menu-' + role + '-' + locale + '-' + theme + '-768.png';
        await page.screenshot({path: join(output, filename), format:'png'});
        await press(page, 'Tab', 9);
        assert.ok(await page.eval(inMenu));
        await press(page, 'Escape', 27);
        await waitFor(page, restored, menu);
        const samples = theme === 'light' ? 20 : 1;
        const times = await page.eval(async ({menu, samples}) => {
          const paint = () => new Promise(resolve => window.requestAnimationFrame(resolve));
          const durations = { open:[], close:[] };
          async function measure(action, button, ready) {
            const start = window.performance.now();
            button.click();
            do {
              await paint();
              if (window.performance.now() - start > 2000) throw Error('Menu did not finish ' + action);
            } while (!ready());
            await paint();
            durations[action].push(window.performance.now() - start);
          }
          const opener = document.querySelector(menu);
          for (let i=0; i<samples; i++) {
            await measure('open', opener, () => document.activeElement.closest('.workspace-drawer'));
            await measure('close', document.querySelector('.workspace-drawer-header button'), () => document.activeElement === opener);
          }
          return durations;
        }, {menu,samples});
        const point = await page.eval(selector => {
          const {x,y,width,height} = document.querySelector(selector).getBoundingClientRect();
          return {x:x + width / 2, y:y + height / 2};
        }, menu);
        await page.send('Emulation.setTouchEmulationEnabled', {enabled:true});
        await page.send('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[point]});
        await page.send('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]});
        await waitFor(page, inMenu);
        await page.send('Emulation.setTouchEmulationEnabled', {enabled:false});
        await page.setViewport({width:1024,height:768});
        await waitFor(page, restored, '#staff-content');
        assert.ok(await page.eval(() => document.querySelector('.workspace-sidebar').checkVisibility()
          && !document.querySelector('.workspace-mobile-header').checkVisibility()));
        for (const [width,height] of [[1024,1366],[820,1180],[768,1024]]) {
          await page.setViewport({width,height});
          await waitFor(page, selector => !!document.querySelector(selector)?.checkVisibility(), menu);
          const view = await page.eval(menu => ({
            url: location.href, menuHeight: document.querySelector(menu).getBoundingClientRect().height,
            drawer: !!document.querySelector('.workspace-drawer'), rail: document.querySelector('.workspace-sidebar').checkVisibility(),
            desk: document.querySelector('.support-case-desk').getBoundingClientRect().width,
            scrollWidth: document.documentElement.scrollWidth,
          }), menu);
          assert.equal(view.url, originalUrl);
          assert.ok(!view.drawer && !view.rail && view.menuHeight >= 44 && Math.abs(view.desk - width * .884) < 1
            && view.scrollWidth <= width + 1, JSON.stringify({width, view}));
          if (role === 'admin' && theme === 'light' && width !== 768) {
            await page.screenshot({path: join(output, 'portrait-' + locale + '-' + width + '.png'), format:'png'});
          }
        }
        return {filename, ...times};
      }
      const roles = ['admin', 'client', 'staff'];
      const onlyRole = args.find(option => option.startsWith('--role='))?.slice('--role='.length);
      const tabletsOnly = args.includes('--tablets');
      if (tabletsOnly) assert.ok(args.includes('--screens-only') && !args.includes('--flows-only'));
      const tablets = [[768,1024], [1024,768]];
      const viewports = tabletsOnly ? tablets : [...tablets, [320,740], [390,844], [1440,900]];
      if (onlyRole !== undefined) assert.ok(roles.includes(onlyRole) && args.includes('--screens-only'));
      if (!timing && !args.includes('--flows-only')) for (const locale of ['en', 'sw']) for (const theme of ['light', 'dark']) {
        for (const [width, height] of viewports) for (const role of onlyRole ? [onlyRole] : roles) {
          const surface = role === 'client' ? 'account' : role === 'admin' ? 'staff' : 'advisor';
          const current = await scenario({ role, theme, width, height });
          try {
            const base = role === 'client' ? '/account/support' : '/staff/work/general-support';
            const { model, page } = current;
            const guest = JSON.parse(await readFile(path.join(app, 'message-catalogs/general-support/guest', locale + '.json'), 'utf8'));
            const record = model.tickets.get(ticketId);
            const conversation = model.messages.get(ticketId);
            if (role === 'staff') {
              record.subject = locale === 'en' ? 'Page won’t load' : 'Ukurasa haufunguki';
              record.requester.fullName = 'Noah R.';
              conversation[0].author.fullName = record.requester.fullName;
              conversation[0].body = guest.websiteMessage;
            }
            for (const detail of role === 'staff' ? [true] : [false, true]) {
              await current.goto(`/${locale}${base}${detail ? '/' + ticketId : ''}`);
              await waitFor(current.page, text => document.body.innerText.includes(text), current.model.tickets.get(ticketId).subject);
              if (role === 'staff') {
                const words = catalog[locale];
                await waitFor(page, label => [...document.querySelectorAll('.support-claims button')].some(button =>
                  button.textContent.trim() === label && !button.disabled && button.getClientRects().length), words.claim.request);
                assert.equal(await page.eval(labels => [...document.querySelectorAll('button')]
                  .some(button => labels.includes(button.textContent.trim())), [words.assign, words.claim.self, words.claim.approve]), false);
              }
              await current.page.eval(async () => { await document.fonts.ready; await Promise.all([...document.images].map(image => image.decode().catch(() => {}))); });
              const metrics = await current.page.eval(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
                theme: document.documentElement.dataset.theme, lang: document.documentElement.lang,
                heading: document.querySelector('main h1')?.textContent, title: document.title,
                robots: document.querySelector('meta[name="robots"]')?.content,
                privateStorage: [localStorage, sessionStorage].some(storage => Object.keys(storage).some(key =>
                  /synthetic-requester|synthetic-native-session|requester@example.invalid|Neema Example|settings page did not load/.test(storage.getItem(key) ?? ''))) }));
              assert.ok(metrics.scrollWidth <= width + 1, JSON.stringify(metrics)); assert.equal(metrics.theme, theme);
              assert.equal(metrics.lang, locale === 'sw' ? 'sw-TZ' : 'en'); assert.equal(metrics.privateStorage, false);
              assert.ok(metrics.title.includes(catalog[locale].Metadata.title)); assert.match(metrics.robots, /noindex/);
              const filename = `${surface}-${detail ? 'detail' : 'list'}-${locale}-${theme}-${width}.png`;
              await current.page.screenshot({ path: path.join(output, filename), format: 'png', fullPage: true });
              const layout = await current.page.eval(supportGeometry);
              assert.deepEqual(layout.overflow, [], filename);
              const { lock, masthead } = layout;
              assert.ok(lock && lock[2] >= 44 && lock[3] >= 44 && lock[0] >= 0 && lock[0] + lock[2] <= width + 1
                && lock[1] + lock[3] <= masthead[1] + masthead[3] + 1, JSON.stringify({ filename, lock, masthead }));
              if (role === 'client' && !detail) {
                assert.equal(await page.eval(() => document.querySelectorAll('.customer-support-layout .account-back-link').length), 0);
                assert.ok(layout.submit[1] + layout.submit[3] <= height - 44, filename);
                if (width <= 390) assert.ok(layout.privacy && layout.privacy[1] + layout.privacy[3] <= height + 1, filename);
              }
              if (role === 'staff' && detail) {
                assert.ok(layout.details && layout.details[2] >= 44 && layout.details[3] >= 44, filename);
                const [left, top, , detailHeight] = layout.details;
                const [x, y, w, h] = layout.status;
                assert.ok(left >= x + w + 8 && Math.abs(top + detailHeight / 2 - y - h / 2) < 1, filename);
                const info = await current.page.eval(() => {
                  const details = document.querySelector('.support-work-meta .support-work-dates');
                  const summary = details.querySelector('summary');
                  summary.click();
                  const code = details.querySelector('code');
                  const result = { visible: code.checkVisibility(), reference: code.textContent,
                    fits: details.scrollWidth <= details.clientWidth + 1 };
                  summary.click();
                  return result;
                });
                assert.deepEqual(info, { visible: true, reference: ticketId, fits: true }, filename);
              }
              if (role !== 'client') {
                const nav = await current.page.eval(() => ({
                  menu: document.querySelector('.workspace-mobile-header').checkVisibility(),
                  rail: document.querySelector('.workspace-sidebar').checkVisibility(),
                  icon: document.querySelector('.workspace-desk-menu-icon')?.checkVisibility(),
                }));
                assert.deepEqual(nav, {menu:width <= 768, rail:width === 1024, icon:width === 768}, filename);
              }
              receipt.screenshots.push({ filename, role, locale, theme, width, height, ...metrics, layout });
            }
            // Match a complete two-message exchange from both sides without changing the access model.
            const advisor = { userId: role === 'client' ? 'synthetic-staff' : model.state.viewer,
              role: role === 'admin' ? 'admin' : 'staff', fullName: role === 'admin' ? 'Baraka Example' : role === 'staff' ? 'Asha Example' : 'Asha M.',
              staffRevision: 1, membershipRevision: 1 };
            Object.assign(record, { subject: guest.fees, assignee: advisor, revision: 2 });
            record.requester.fullName = 'Maya N.';
            conversation[0].body = guest.feesMessage;
            conversation[0].author.fullName = record.requester.fullName;
            conversation.push({ id: identifier(2), number: '2', createdAt: record.updatedAt,
              body: locale === 'en' ? 'We base the fee on the work your return needs. You’ll see the services, total and terms together before preparation starts.'
                : 'Ada hutegemea kazi inayohitajika kuandaa ritani yako. Utaona huduma, gharama yote na masharti kabla ya kuanza kuandaa ritani.',
              author: { role: advisor.role, userId: advisor.userId, fullName: advisor.fullName } });
            for (const variant of role === 'client' ? ['answered'] : role === 'admin' ? ['assigned', 'founder'] : ['assigned', 'lostEmail']) {
              if (variant === 'lostEmail') {
                Object.assign(record, { subject: guest.lostEmail, category: 'lostEmail',
                  requester: { role: 'guest', userId: null, fullName: null }, revision: 1 });
                conversation.length = 1;
                Object.assign(conversation[0], { body: guest.lostEmail, author: record.requester });
              } else if (variant === 'founder') {
                Object.assign(record, { subject: guest.lostAuthenticator, issue: 'lostAuthenticator', category: 'lostAuthenticator',
                  requester: { role: 'guest', userId: null, fullName: null }, revision: 1 });
                conversation.length = 1;
                Object.assign(conversation[0], { body: guest.authenticatorRequest, author: record.requester });
              }
              const pathname = '/' + locale + base + '/' + ticketId;
              await current.goto(pathname);
              await waitFor(page, ticketReady, {path:pathname});
              await waitFor(page, title => !!document.querySelector('.support-detail') && document.body.innerText.includes(title),
                variant === 'founder' ? guest.authenticatorRequest : record.subject);
              await page.eval(async () => { await document.fonts.ready; });
              const layout = await page.eval(supportGeometry);
              const result = await page.eval(() => ({
                scrollWidth: document.documentElement.scrollWidth, messages: document.querySelectorAll('.support-message').length,
                focus: document.querySelector('[data-support-next-action] :is(h2,h3)')?.textContent,
                draft: !!document.querySelector('[data-support-draft-reply]'),
              }));
              assert.ok(result.scrollWidth <= width + 1 && layout.card && layout.conversation, JSON.stringify(result));
              const filename = [surface, variant, locale, theme, width].join('-') + '.png';
              if (width === 1024 && role !== 'client') {
                const [left, , panelWidth] = layout.card;
                assert.ok(Math.abs(width - left - panelWidth - width * .043) < 1, filename);
              }
              assert.equal(result.messages, conversation.length);
              assert.equal(result.draft, variant === 'founder');
              if (variant === 'lostEmail') {
                assert.equal(await page.eval(() => document.querySelector('.support-desk-reply')
                  && document.querySelector('[data-support-next-action] > p')?.textContent), catalog[locale].nextAction.reviewOnly);
              } else if (variant !== 'founder') assert.equal(result.focus, catalog[locale].nextAction.replied);
              assert.equal(model.writeBodies.length, 0);
              await page.screenshot({ path: path.join(output, filename), format: 'png', fullPage: true });
              assert.deepEqual(layout.overflow, [], filename);
              if (variant === 'answered') {
                const [left, , fieldWidth, fieldHeight] = layout.field;
                const [panelLeft, , panelWidth] = layout.conversation;
                assert.ok(fieldHeight >= 64 && fieldWidth >= panelWidth - 64
                  && Math.abs(left - panelLeft - (panelWidth - fieldWidth) / 2) < 2, filename);
                assert.ok(layout.submit[1] + layout.submit[3] <= height + 1, JSON.stringify({ filename, send: layout.submit }));
              }
              if (variant === 'founder') {
                assert.ok(layout.action && layout.action[3] >= 44 && layout.firstActionSpace !== null && layout.firstActionSpace >= 0, filename);
                const [x, y, w, h] = layout.action;
                const [left, top, , draftHeight] = layout.draft;
                assert.ok(draftHeight >= 44 && (left >= x + w || top >= y + h), filename);
                if (width <= 390) assert.ok(top >= y + h, filename);
                assert.equal(await page.eval(() => document.querySelector('.support-work-dates .support-request-reference code')?.textContent), ticketId);
              }
              // Check the full reply and draft control after capturing the initial reading position.
              if (variant === 'answered' || variant === 'founder') {
                const reach = await page.eval(founder => {
                  const target = document.querySelector(founder ? '[data-support-draft-reply]' : '[data-support-message-number="2"] .support-message-body');
                  const frame = target.closest(founder ? '.support-detail' : '.support-history');
                  const bounds = () => {
                    const rect = target.getBoundingClientRect(), panel = frame.getBoundingClientRect();
                    return { top: Math.round(rect.top - Math.max(0, panel.top)),
                      bottom: Math.round(Math.min(window.innerHeight, panel.bottom) - rect.bottom) };
                  };
                  const initial = bounds();
                  target.scrollIntoView({ block: 'end', behavior: 'instant' });
                  return { initial, after: bounds() };
                }, variant === 'founder');
                assert.ok(reach.after.bottom >= -1, JSON.stringify({ filename, reach }));
                if (variant === 'founder') assert.ok(reach.after.top >= -1, filename);
                layout.reach = reach;
              }
              if (width === 768 && role !== 'client') {
                assert.equal(Math.round(layout.card[2]), 679, filename);
                if (variant === 'assigned') {
                  layout.menu = await checkTabletMenu({ page, role, locale, theme });
                  assert.equal(model.writeBodies.length, 0);
                }
              }
              receipt.screenshots.push({ filename, role, locale, theme, width, height, layout, ...result });
            }
          } finally { await current.close(); }
        }
      }
      if (!timing && !args.includes('--screens-only') && !hostedReview) {
        for (const [locale, width, height] of [['sw',320,740], ['en',390,844], ['sw',768,1024], ['en',1440,900]]) {
          const current = await scenario({ role: 'client', width, height, theme: locale === 'en' ? 'light' : 'dark' });
          const { page } = current;
          try {
            await current.goto('/'+locale+'/account/support');
            await waitFor(page, usable, customTopic);
            await waitFor(page, usable, historyLink);
            const words = JSON.parse(await readFile(path.join(app, 'message-catalogs/general-support/guest', locale+'.json'), 'utf8'));
            const timings = await page.eval(async ({subject,body}) => {
              const times = [], picker = document.forms.namedItem('general-support-create');
              const paint = () => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
              picker.querySelector('input[value="fees"]').click();
              await paint();
              for (let index = 0; index < 20; index++) {
                const start = window.performance.now();
                picker.querySelector('button[type=submit]').click();
                await paint();
                const field = picker.querySelector('input[name=subject]');
                if (!field || field !== document.activeElement || field.value !== subject || field.disabled
                  || picker.querySelector('textarea').value !== body) throw new Error('Fee draft unavailable');
                times.push(window.performance.now()-start);
                picker.querySelector('button[type=button]').click();
                await paint();
              }
              return times.sort((a,b) => a-b);
            }, {subject:words.fees, body:words.feesMessage});
            assert.equal(current.model.writeBodies.length, 0);
            const ticket = '/'+locale+'/account/support/'+ticketId;
            await current.goto(ticket);
            await waitFor(page, ticketReady, {path:ticket});
            const visible = await page.eval(() => {
              const history = document.querySelector('.support-history').getBoundingClientRect();
              const message = document.querySelector('.support-message-body').getBoundingClientRect();
              const send = document.querySelector('form[name=general-support-reply] button[type=submit]').getBoundingClientRect();
              return { history: history.height, messageBottom:message.bottom, historyBottom:history.bottom, sendBottom:send.bottom };
            });
            if (visible.messageBottom > visible.historyBottom + 1 || visible.sendBottom > height + 1)
              await page.screenshot({ path: path.join(output, 'first-reply-' + width + '.png'), format: 'png' });
            assert.ok(visible.history >= 80 && visible.messageBottom <= visible.historyBottom + 1
              && visible.sendBottom <= height + 1, JSON.stringify({ locale, width, visible }));
            receipt.flows.push({ name:'Customer fee draft ready for editing and first reply in view', locale, width, height, visible,
              warmAttempts: timings.length, medianMs: (timings[9] + timings[10])/2, p95Ms: timings[18], maxMs: timings[19], failures: 0 });
          } finally { await current.close(); }
        }
      }
      if (!timing && !args.includes('--screens-only')) {
        // The hosted build has a draft and no practice approval controls.
        const profiles = hostedReview ? [['en',390,844], ['en',1440,900], ['sw',390,844], ['sw',1440,900]]
          : [['en',390,844], ['sw',768,1024], ['sw',1440,900]];
        for (const [locale, width, height] of profiles) {
          const current = await scenario({ role: 'admin', width, height, theme: locale === 'en' ? 'light' : 'dark' });
          const { page, model } = current;
          const words = JSON.parse(await readFile(path.join(app, 'message-catalogs/general-support/recovery', locale+'.json'), 'utf8'));
          const request = model.tickets.get(ticketId);
          const guest = JSON.parse(await readFile(path.join(app, 'message-catalogs/general-support/guest', locale+'.json'), 'utf8'));
          Object.assign(model.messages.get(ticketId)[0], { body: guest.authenticatorRequest,
            author: { role: 'guest', fullName: null, userId: null } });
          Object.assign(request, { subject: guest.lostAuthenticator, issue: 'lostAuthenticator', category: 'lostAuthenticator',
            requester: { role: 'guest', userId: null, fullName: null },
            assignee: { role: 'admin', userId: model.state.viewer, fullName: 'Baraka Example', membershipRevision: 1, staffRevision: 1 } });
          const draft = '[data-support-draft-reply]', reply = 'form[name="general-support-reply"] textarea';
          try {
            await current.goto('/'+locale+'/staff/work/general-support/'+ticketId);
            await waitFor(page, usable, draft);
            await page.eval(async () => { await document.fonts.ready; });
            const filename = 'founder-'+locale+'-'+width+'.png';
            await page.screenshot({ path: path.join(output, filename), format: 'png', fullPage: true });
            receipt.flowScreenshots.push(filename);
            if (hostedReview) {
              assert.equal(await page.eval(words => {
                const panel = document.querySelector('.support-founder-review');
                return panel.getAttribute('aria-label') === words.reviewTitle && panel.textContent.includes(words.reviewGuidance)
                  && !panel.querySelector('form, .support-recovery-evidence, input, button[type=submit]')
                  && document.documentElement.scrollWidth <= innerWidth;
              }, words), true);
              const samples = [];
              for (let i = 0; i < 20; i++) {
                await waitFor(page, usable, draft);
                const start = performance.now();
                await click(page, draft);
                await waitFor(page, ({ reply, text }) => document.activeElement === document.querySelector(reply)
                  && document.activeElement.value === text && !document.activeElement.readOnly, { reply, text: words.safetyReply });
                samples.push(performance.now() - start);
                assert.equal(await page.eval(selector => document.querySelector(selector).disabled, draft), true);
                if (i < 19) {
                  await page.eval(selector => document.querySelector(selector).select(), reply);
                  await press(page, 'Backspace', 8);
                  await waitFor(page, selector => document.querySelector(selector).value === '', reply);
                }
              }
              await type(page, reply, 'Edited fictional reply');
              assert.equal(await page.eval(selector => document.querySelector(selector).disabled, draft), true);
              assert.equal(await page.eval(selector => document.querySelector(selector).value, reply), 'Edited fictional reply');
              assert.equal(model.writeBodies.length, 0);
              assert.equal(request.status, 'open');
              samples.sort((a,b) => a-b);
              receipt.flows.push({ name: 'Production founder draft remains editable without approval or sending', locale, width,
                action: 'Draft to focused editable reply', warmAttempts: samples.length, p95Ms: samples[18], maxMs: samples[19], failures: 0 });
              continue;
            }
            const timings = await page.eval(async () => {
              const times = [], details = document.querySelector('.support-work-dates');
              for (let i = 0; i < 20; i++) {
                const start = window.performance.now();
                details.querySelector('summary').click();
                await new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
                if (!details.open || !details.querySelector('button')?.checkVisibility()) throw new Error('Actions unavailable');
                times.push(window.performance.now() - start);
                details.querySelector('summary').click();
                await new Promise(resolve => window.requestAnimationFrame(resolve));
              }
              return times.sort((a,b) => a-b);
            });
            await click(page, '.support-recovery-evidence summary');
            await click(page, '.support-recovery-evidence input[type=checkbox]');
            await waitFor(page, usable, '.support-recovery-evidence button[type=submit]');
            await click(page, draft);
            await waitFor(page, ({ reply, body }) => document.activeElement === document.querySelector(reply)
              && document.activeElement.value === body, { reply, body: words.safetyReply });
            assert.equal(await page.eval(() => !document.querySelector('.support-recovery-evidence').open
              && !document.querySelector('.support-recovery-evidence input').checked
              && document.querySelector('.support-recovery-evidence button[type=submit]').disabled), true);
            await type(page, reply, 'Edited fictional reply');
            assert.equal(await page.eval(selector => document.querySelector(selector).disabled, draft), true);
            assert.equal(await page.eval(selector => document.querySelector(selector).value, reply), 'Edited fictional reply');
            assert.equal(model.writeBodies.length, 0);
            assert.equal(request.status, 'open');
            receipt.flows.push({ name: 'Assigned founder keeps request open, drafts without sending or carrying evidence, keeps edited text', locale, width, action: 'Open ticket actions', warmAttempts: timings.length, medianMs: (timings[9] + timings[10]) / 2, p95Ms: timings[18], maxMs: timings[19], failures: 0 });
          } finally { await current.close(); }
        }
      }
      if (!timing && !args.includes('--screens-only') && !hostedReview) {
        for (const [width, height, theme] of [[1440, 900, 'light'], [390, 844, 'dark']]) {
          const desk = await scenario({ width, height, theme, caseConversations: true });
          const surface = '[data-workspace-work-surface]';
          const casePath = `/en/staff/work/conversations/${filingCaseId}`;
          const supportPath = `/en/staff/work/general-support/${ticketId}?queue=needsApproval`;
          const frameworkPath = '/en/staff/work';
          const capture = (name) => desk.page.screenshot({ path: join(output, `${name}-${width}.png`), format: 'png' });
          let covering;
          try {
            desk.model.seedClaim();
            const original = desk.model.tickets.get(ticketId);
            for (let index = 1; index < 99; index++) {
              const id = identifier(2_000 + index);
              desk.model.tickets.set(id, { ...original, id, subject: `Synthetic work item ${index}` });
              if (index < 5) desk.model.seedClaim(id);
            }
            await desk.goto('/en/staff', '.workspace-overview');
            await waitFor(desk.page, path => [...document.querySelectorAll('.workspace-overview-updates .workspace-notice')].some(notice =>
              notice.querySelector('.workspace-notice-title')?.textContent === 'Claim awaiting your review'
              && notice.querySelector('a')?.getAttribute('href') === path), supportPath);
            await waitFor(desk.page, path => [...document.querySelectorAll('.workspace-ledger a')].some(link => link.getAttribute('href') === path), supportPath);
            assert.equal(await desk.page.eval(path => [...document.querySelectorAll('.workspace-ledger a')].some(link => link.getAttribute('href') === path), frameworkPath), true);
            await waitFor(desk.page, () => document.querySelectorAll('.workspace-overview-primary .workspace-work-rows li').length === 3);
            await capture('overview-active-work');
            const nav = width > 1024 ? '.workspace-nav-top' : '.workspace-drawer';
            if (width <= 1024) await clickText(desk.page, 'Menu');
            await click(desk.page, `${nav} a[href="${frameworkPath}"]`);
            await waitFor(desk.page, () => !!document.querySelector('#staff-work-title'));
            const caseItem = `[data-work-item="case:${filingCaseId}"]`;
            const queue = '.workspace-work-list-panel';
            const paginator = '.workspace-work-paginator';
            const pageSelect = `${paginator} select`;
            const selectedAction = '#staff-work-detail a';
            const back = '.workspace-work-back';
            assert.equal(await desk.page.eval(selector => !!document.querySelector(selector), selectedAction), false);
            await waitFor(desk.page, ({ queue, pageSelect }) =>
              !!document.querySelector(pageSelect) && !document.querySelector(`${queue} [role=status]`).textContent.includes('Loading queues'),
            { queue, pageSelect });
            const caret = await desk.page.eval(selector => {
              const select = document.querySelector(selector);
              const arrow = select.parentElement.querySelector('.native-select-chevron');
              const box = select.getBoundingClientRect(), icon = arrow.getBoundingClientRect();
              return { center: Math.abs((box.top + box.bottom - icon.top - icon.bottom) / 2),
                inset: box.right - icon.right, padding: parseFloat(getComputedStyle(select).paddingInlineEnd),
                arrowWidth: icon.width, pointerEvents: getComputedStyle(arrow).pointerEvents };
            }, pageSelect);
            assert.ok(caret.center <= 1 && caret.inset >= 11 && caret.padding > caret.inset + caret.arrowWidth);
            assert.equal(caret.pointerEvents, 'none');
            const queueReady = (number, rows) => waitFor(desk.page, ({ queue, pageSelect, number, rows }) => {
              const list = document.querySelector(queue);
              return list.getAttribute('aria-busy') !== 'true' && document.querySelector(pageSelect)?.value === String(number)
                && list.querySelectorAll('[data-work-item]').length === rows;
            }, { queue, pageSelect, number, rows });
            await queueReady(1, 8);
            await click(desk.page, `[data-work-item="support:${ticketId}"]`);
            await waitFor(desk.page, path => !!document.querySelector(`#staff-work-detail a[href="${path}"]`), supportPath);
            if (width === 390) {
              await click(desk.page, back);
              await waitFor(desk.page, id => document.activeElement.getAttribute('data-work-item') === `support:${id}`, ticketId);
            }
            const next = `${paginator} button:last-child`;
            const previous = `${paginator} button:first-child`;
            for (let number = 2; number <= 13; number++) {
              await waitFor(desk.page, selector => !document.querySelector(selector).disabled, next);
              await click(desk.page, next);
              await queueReady(number, number === 13 ? 4 : 8);
            }
            assert.equal(await desk.page.eval(selector => document.querySelector(selector).disabled, next), true);
            assert.ok(await desk.page.eval(selector => document.querySelector(selector).textContent.includes('97–100 of 100'),
              `${queue} [role="status"]`));
            await capture('work-100-items');
            const move = (selector, number) => click(desk.page, selector).then(() => queueReady(number, 8));
            await click(desk.page, previous);
            await queueReady(12, 8);
            const pageTimings = [];
            for (let sample = 0; sample < 20; sample++) {
              const started = performance.now();
              await move(sample % 2 === 0 ? previous : next, sample % 2 === 0 ? 11 : 12);
              pageTimings.push(performance.now() - started);
            }
            const ordered = pageTimings.toSorted((a, b) => a - b);
            receipt.workPagination ??= [];
            receipt.workPagination.push({ width, height, theme, workItems: 100, pageTimings,
              p95Ms: ordered[Math.ceil(.95 * ordered.length) - 1] });
            await desk.page.eval(({ selector, page }) => {
              const select = document.querySelector(selector);
              select.value = page;
              select.dispatchEvent(new Event('change', { bubbles: true }));
            }, { selector: pageSelect, page: '2' });
            await queueReady(2, 8);
            await waitFor(desk.page, selector => !!document.querySelector(selector), caseItem);
            await click(desk.page, caseItem);
            await waitFor(desk.page, path => !!document.querySelector(`#staff-work-detail a[href="${path}"]`), casePath);
            if (width === 390) {
              await click(desk.page, back);
              await queueReady(2, 8);
              await waitFor(desk.page, selector => document.activeElement.matches(selector), caseItem);
              await click(desk.page, caseItem);
            }
            await capture('work-active-queue');
            await click(desk.page, `.workspace-work a[href="${casePath}"]`);
            await waitFor(desk.page, () => document.body.innerText.includes('Synthetic filing conversation.'));
            assert.ok(await desk.page.eval(selector => document.querySelector(selector)?.contains(document.querySelector('.filing-workspace-content')), surface));
            await capture('case-in-shared-card');
            await desk.goto(supportPath);
            await waitFor(desk.page, usable, replyBody);
            await desk.page.eval(() => globalThis.scrollTo(0, 0));
            const geometry = () => desk.page.eval(selector => {
              const shell = document.querySelector(selector);
              const box = shell.getBoundingClientRect();
              const paint = getComputedStyle(shell, '::before');
              return { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height),
                filter: paint.backdropFilter, border: paint.borderTopWidth, width: innerWidth, scrollWidth: document.documentElement.scrollWidth };
            }, surface);
            const live = await geometry();
            assert.equal(live.border, '1px');
            assert.match(live.filter, /blur/);
            assert.ok(live.scrollWidth <= width + 1);
            covering = await coverPage(browser, desk.page);
            desk.model.state.statusGate = deferred();
            desk.model.state.readGate = deferred();
            await desk.page.send('Page.bringToFront');
            await waitFor(desk.page, () => !!document.querySelector('.workspace-access-skeleton'));
            assert.equal(await desk.page.eval(usable, replyBody), false);
            const pending = await geometry();
            desk.model.state.statusGate.resolve();
            await waitFor(desk.page, () => !!document.querySelector('.support-body-pending'));
            const loading = await geometry();
            desk.model.state.readGate.resolve();
            await waitFor(desk.page, usable, replyBody);
            const returned = await geometry();
            for (const sample of [pending, loading, returned]) assert.deepEqual([sample.x, sample.y, sample.w, sample.h],
              [live.x, live.y, live.w, live.h], JSON.stringify({ live, sample }));
            await capture('general-support-in-shared-card');
            receipt.flows.push({ name: 'Overview and direct Work navigation reveal scoped queues; both detail routes share one card; General Support geometry holds through admission and resource loading',
              width, height, theme, layout: { live, pending, loading, returned } });
          } finally { await covering?.close(); await desk.close(); }
        }

        const pendingHistory = await scenario({ role: 'client' });
        const createdPath = `${accountSupportPath}/${createdTicketId}`;
        const createdNavigations = [];
        const stopCreateNavigation = browser.on(pendingHistory.page.sessionId, 'Page.navigatedWithinDocument', ({ url }) => {
          if (new URL(url).pathname === createdPath) createdNavigations.push(url);
        });
        try {
          pendingHistory.model.state.listGate = deferred();
          await pendingHistory.goto(accountSupportPath);
          await startQuestion(pendingHistory.page);
          assert.equal(await pendingHistory.page.eval(selector => !!document.querySelector(selector), historyLink), false);
          assert.equal(pendingHistory.model.calls.filter(call => call.operation === 'listOwn').length, 1);
          await type(pendingHistory.page, createSubject, 'A request while history is pending');
          await type(pendingHistory.page, createBody, 'Please keep this new request usable while history loads.');
          await clickText(pendingHistory.page, catalog.en.sendRequest);
          await waitFor(pendingHistory.page, ticketReady, { path: createdPath });
          pendingHistory.model.state.listGate.resolve();
          await delay(120);
          assert.equal(pendingHistory.model.calls.filter(call => call.operation === 'listOwn').length, 1);
          assert.equal(pendingHistory.model.calls.filter(call => call.operation === 'create').length, 1);
          assert.deepEqual(pendingHistory.model.calls.filter(call => call.operation === 'read').map(call => call.ticketId), [createdTicketId]);
          assert.equal(createdNavigations.length, 1);
          receipt.flows.push({ name: 'usable composer while history is held; one create receipt navigation and selected destination read' });
        } finally {
          stopCreateNavigation();
          await pendingHistory.close();
        }

        const customer = await scenario({ role: 'client', width: 390, height: 844 });
        try {
          await customer.goto('/en/account/support');
          await waitFor(customer.page, () => !!document.querySelector('form[name="general-support-create"]'));
          await waitFor(customer.page, usable, customTopic);
          await click(customer.page, `${createForm} input[value="signIn"]`);
          await click(customer.page, `${createForm} button[type="submit"]`);
          assert.equal(await customer.page.eval(() => document.querySelectorAll('input[name="supportCategory"]').length), 6);
          await click(customer.page, 'input[name="supportCategory"][value="missingCode"]');
          await click(customer.page, `${createForm} button[type="submit"]`);
          assert.equal(await customer.page.eval(selector => document.querySelector(selector).required, createBody), false);
          await click(customer.page, `${createForm} button[type="button"]`);
          await click(customer.page, `${createForm} button[type="button"]`);
          await startQuestion(customer.page);
          await type(customer.page, createSubject, 'A new account help request');
          await type(customer.page, 'form[name="general-support-create"] textarea', 'Please help me find my account settings.');
          customer.model.state.nextWrite = 'commit-unconfirmed';
          await clickText(customer.page, catalog.en.sendRequest);
          await waitFor(customer.page, text => document.body.innerText.includes(text), catalog.en.uncertain);
          assert.equal(await customer.page.eval(() => document.querySelector('form[name="general-support-create"] textarea').disabled), true);
          await waitFor(customer.page, text => document.activeElement?.textContent.trim() === text, catalog.en.retry);
          await customer.page.screenshot({ path: path.join(output, 'customer-uncertain-create.png'), format: 'png', fullPage: true });
          receipt.flowScreenshots.push('customer-uncertain-create.png');
          await clickText(customer.page, catalog.en.retry);
          await waitFor(customer.page, () => !!document.querySelector('form[name="general-support-reply"]'));
          assert.equal(customer.model.writeBodies.length, 2); assert.equal(customer.model.writeBodies[0], customer.model.writeBodies[1]);
          await type(customer.page, 'form[name="general-support-reply"] textarea', 'Thank you. I have another question.');
          await clickText(customer.page, catalog.en.sendReply);
          await waitFor(customer.page, () => document.body.innerText.includes('Thank you. I have another question.'));
          await waitFor(customer.page, () => {
            const field = document.querySelector('form[name="general-support-reply"] textarea');
            return field && !field.disabled && document.activeElement === field;
          });
          assert.equal(customer.model.tickets.get(createdTicketId).status, 'open');
          customer.model.tickets.get(createdTicketId).status = 'resolved';
          await clickText(customer.page, catalog.en.refresh);
          await waitFor(customer.page, text => document.body.innerText.includes(text), catalog.en.reopen);
          await type(customer.page, 'form[name="general-support-reply"] textarea', 'This is a reply only.');
          await clickText(customer.page, catalog.en.sendReply);
          await waitFor(customer.page, () => [...document.querySelectorAll('.support-message-body')].some(node => node.textContent === 'This is a reply only.'));
          assert.equal(customer.model.tickets.get(createdTicketId).status, 'resolved');
          await clickText(customer.page, catalog.en.reopen);
          await waitFor(customer.page, () => ![...document.querySelectorAll('button')].some(node => node.textContent.trim() === 'Reopen request'));
          assert.equal(customer.model.tickets.get(createdTicketId).status, 'open');
          receipt.flows.push({ name: 'customer create; lost committed response; exact retry; reply; explicit reopen', exactRetry: true });
        } finally { await customer.close(); }

        const staff = await scenario();
        try {
          await staff.goto('/en/staff/work/general-support/' + ticketId);
          await waitFor(staff.page, () => !!document.querySelector('form[name="general-support-reply"]'));
          await type(staff.page, 'form[name="general-support-reply"] textarea', 'Please refresh the account page and try again.');
          await clickText(staff.page, catalog.en.sendReply);
          await waitFor(staff.page, () => document.body.innerText.includes('Please refresh the account page and try again.'));
          await waitFor(staff.page, () => {
            const field = document.querySelector('form[name="general-support-reply"] textarea');
            return field && !field.disabled && document.activeElement === field;
          });
          await click(staff.page, '.support-work-dates summary');
          await clickText(staff.page, catalog.en.assign);
          await waitFor(staff.page, () => !!document.querySelector('form[name="general-support-assignment"] select'));
          await choose(staff.page, 'form[name="general-support-assignment"] select', 'synthetic-staff');
          await clickText(staff.page, catalog.en.assign);
          await waitFor(staff.page, () => [...document.querySelectorAll('.support-facts dd')]
            .some(node => node.textContent.trim() === 'Asha Example'));
          assert.equal(staff.model.tickets.get(ticketId).assignee?.userId, 'synthetic-staff');
          if (!await staff.page.eval(() => document.querySelector('.support-work-dates').open))
            await click(staff.page, '.support-work-dates summary');
          await clickText(staff.page, catalog.en.resolve);
          await waitFor(staff.page, text => document.body.innerText.includes(text), catalog.en.resolvedHint);
          assert.equal(staff.model.tickets.get(ticketId).status, 'resolved');
          receipt.flows.push({ name: 'Admin reply; explicit assignment to current Staff; explicit resolution' });
          await clickText(staff.page, catalog.en.back);
          await waitFor(staff.page, text => [...document.querySelectorAll('button')].some(node => node.textContent.trim() === text), catalog.en.manageAccess);
          await clickText(staff.page, catalog.en.manageAccess);
          await waitFor(staff.page, text => document.body.innerText.includes(text), 'Rehema Example');
          await staff.page.screenshot({ path: path.join(output, 'admin-access-confirmation.png'), format: 'png', fullPage: true });
          receipt.flowScreenshots.push('admin-access-confirmation.png');
          const beforeAccess = staff.model.calls.filter(row => row.operation === 'setAccess').length;
          await clickText(staff.page, catalog.en.grantAccess);
          assert.equal(staff.model.calls.filter(row => row.operation === 'setAccess').length, beforeAccess, 'Native required checkbox prevents unconfirmed approval.');
          await click(staff.page, 'form[name="general-support-access"] input[name="confirm"]');
          await clickText(staff.page, catalog.en.grantAccess);
          await waitFor(staff.page, text => [...document.querySelectorAll('button')].some(node => node.textContent.trim() === text), catalog.en.revokeAccess);
          await waitFor(staff.page, () => document.activeElement?.matches('.support-access [data-support-focus="heading"]'));
          assert.equal(staff.model.state.staffAccess, true);
          await click(staff.page, 'form[name="general-support-access"] input[name="confirm"]');
          await clickText(staff.page, catalog.en.revokeAccess);
          await waitFor(staff.page, text => [...document.querySelectorAll('button')].some(node => node.textContent.trim() === text), catalog.en.grantAccess);
          await waitFor(staff.page, () => document.activeElement?.matches('.support-access [data-support-focus="heading"]'));
          assert.equal(staff.model.state.staffAccess, false);
          receipt.flows.push({ name: 'Admin explicitly confirms ordinary Staff support approval and revocation' });
        } finally { await staff.close(); }

        const longThread = await scenario({ role: 'client' });
        try {
          seedLongThread(longThread.model);
          await longThread.goto('/en/account/support/' + ticketId);
          await waitFor(longThread.page, () => document.querySelectorAll('.support-message').length === 25);
          await longThread.page.setViewport({ width: 390, height: 540 });
          await waitFor(longThread.page, () => Math.round(document.querySelector('.client-account').getBoundingClientRect().bottom) === 540);
          const layout = await longThread.page.eval(() => {
            const slot = document.querySelector('[data-conversation-slot]');
            const history = slot.querySelector('.support-history');
            const send = slot.querySelector('form[name="general-support-reply"] button[type="submit"]');
            const detail = document.querySelector('.account-main');
            const bottom = send.getBoundingClientRect().bottom;
            history.scrollTop = 100;
            const result = { fits: bottom <= window.visualViewport.height, scrolled: history.scrollTop > 0,
              outerStill: window.scrollY === 0 && detail.scrollTop === 0,
              usesSlot: getComputedStyle(history).maxBlockSize === 'none' };
            history.scrollTop = 0;
            return result;
          });
          await longThread.page.screenshot({ path: path.join(output, 'customer-short-phone.png'), format: 'png' });
          receipt.flowScreenshots.push('customer-short-phone.png');
          assert.deepEqual(layout, { fits: true, scrolled: true, outerStill: true, usesSlot: true });
          await longThread.page.setViewport({ width: 1440, height: 900 });
          await type(longThread.page, 'form[name="general-support-reply"] textarea', 'My new reply remains visible on a long thread.');
          await clickText(longThread.page, catalog.en.sendReply);
          await waitFor(longThread.page, () => document.body.innerText.includes('My new reply remains visible on a long thread.'));
          await waitFor(longThread.page, () => {
            const field = document.querySelector('form[name="general-support-reply"] textarea');
            return field && !field.disabled && document.activeElement === field;
          });
          assert.ok(await longThread.page.eval(text => [...document.querySelectorAll('button')]
            .some(node => node.textContent.trim() === text), catalog.en.earlierMessages));
          await longThread.page.screenshot({ path: path.join(output, 'customer-long-thread-gap.png'), format: 'png', fullPage: false });
          receipt.flowScreenshots.push('customer-long-thread-gap.png');
          await clickText(longThread.page, catalog.en.earlierMessages);
          await waitFor(longThread.page, () => document.querySelectorAll('.support-message').length === 61);
          assert.equal(await longThread.page.eval(() => document.body.innerText.includes('Synthetic history message 60.')), true);
          receipt.flows.push({ name: '61-message thread preserves the acknowledged reply, exposes the history gap and restores composer focus' });
        } finally { await longThread.close(); }

        for (const [locale, width, height] of [['en', 1440, 900], ['sw', 390, 844]]) {
          const labels = catalog[locale], base = `/${locale}/staff/work/general-support`;
          const desk = await scenario({ width, height, theme: locale === 'sw' ? 'dark' : 'light' });
          const file = `claim-review-${locale}-${width}.png`;
          try {
            desk.model.seedClaim();
            await desk.goto(base);
            await waitFor(desk.page, () => !!document.querySelector('[data-support-view="inbox"] .support-ticket-link'));
            assert.equal(await desk.page.eval(() => document.querySelector('.support-selection').getClientRects().length > 0), width >= 1088);
            await clickText(desk.page, labels.queue.needsApproval);
            const selected = `.support-case-queue a[href="${base}/${ticketId}?queue=needsApproval"]`;
            await waitFor(desk.page, selector => !!document.querySelector(selector)?.getClientRects().length, selected);
            await click(desk.page, selected);
            await waitFor(desk.page, () => !!document.querySelector('.support-claim-review summary'));
            if (width >= 1088) await waitFor(desk.page, selector => document.querySelector(selector)?.getAttribute('aria-current') === 'page', selected);
            assert.equal(await desk.page.eval(() => document.querySelector('.support-case-queue').getClientRects().length > 0), width >= 1088);
            assert.equal(await desk.page.eval(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
            await click(desk.page, '.support-claim-review summary');
            await waitFor(desk.page, () => document.querySelector('.support-claim-review')?.open === true);
            await desk.page.screenshot({ path: path.join(output, file), format: 'png' });
            receipt.flowScreenshots.push(file);
            await clickText(desk.page, labels.claim.approve);
            await waitFor(desk.page, () => [...document.querySelectorAll('.support-facts dd')].some(node => node.textContent === 'Asha Example'));
            assert.equal(desk.model.tickets.get(ticketId).assignee?.userId, 'synthetic-staff');
            await clickText(desk.page, labels.back);
            await waitFor(desk.page, text => [...document.querySelectorAll('.support-queue-filters button')]
              .some(button => button.textContent.trim() === text && button.getAttribute('aria-pressed') === 'true'), labels.queue.needsApproval);
            await waitFor(desk.page, text => document.body.innerText.includes(text), labels.queue.empty);
          } finally { await desk.close(); }
          receipt.flows.push({ name: `Admin Case Desk approval, ${locale}, ${width}px` });
        }

        const decisions = await scenario();
        try {
          const base = '/en/staff/work/general-support';
          decisions.model.seedClaim();
          await decisions.goto(`${base}/${ticketId}`);
          await waitFor(decisions.page, () => !!document.querySelector('.support-claim-review summary'));
          await click(decisions.page, '.support-claim-review summary');
          await clickText(decisions.page, catalog.en.claim.decline);
          await waitFor(decisions.page, text => document.body.innerText.includes(text), catalog.en.claim.empty);
          assert.equal(decisions.model.tickets.get(ticketId).assignee, null);
          await clickText(decisions.page, catalog.en.claim.self);
          await waitFor(decisions.page, () => [...document.querySelectorAll('.support-facts dd')].some(node => node.textContent === 'Baraka Example'));
          assert.equal(decisions.model.tickets.get(ticketId).assignee.userId, 'synthetic-admin');
          await click(decisions.page, '.support-filter-menu summary');
          await clickText(decisions.page, catalog.en.queue.myWork);
          await waitFor(decisions.page, () => !!document.querySelector('.support-case-queue [aria-current="page"]'));
          receipt.flows.push({ name: 'Admin declines without assigning, self-claims and finds the confirmed assignment in My work' });
        } finally { await decisions.close(); }

        const ordinary = await scenario({ role: 'staff', width: 390, height: 844 });
        try {
          const base = '/en/staff/work/general-support';
          const path = `${base}/${ticketId}`;
          await ordinary.goto(path);
          await waitFor(ordinary.page, () => !!document.querySelector('form[name="general-support-reply"]'));
          const unauthorized = [catalog.en.resolve, catalog.en.assign, catalog.en.claim.self, catalog.en.claim.approve, catalog.en.claim.decline];
          assert.equal(await ordinary.page.eval(labels => [...document.querySelectorAll('button')]
            .some(node => labels.includes(node.textContent.trim())), unauthorized), false);
          await type(ordinary.page, 'form[name="general-support-reply"] textarea', 'Keep this unfinished staff reply.');
          ordinary.model.state.nextWrite = 'commit-unconfirmed';
          await clickText(ordinary.page, catalog.en.claim.request);
          await clickText(ordinary.page, catalog.en.retry);
          await waitFor(ordinary.page, text => document.body.innerText.includes(text), catalog.en.claim.pending);
          assert.equal(ordinary.model.claims.length, 1);
          assert.equal(ordinary.model.tickets.get(ticketId).assignee, null);
          assert.equal(await ordinary.page.eval(() => document.querySelector('form[name="general-support-reply"] textarea')?.value), 'Keep this unfinished staff reply.');
          assert.equal(ordinary.model.writeBodies[0], ordinary.model.writeBodies[1]);
          await ordinary.goto(base);
          await clickText(ordinary.page, catalog.en.queue.myRequests);
          const selected = `.support-case-queue a[href="${path}?queue=myRequests"]`;
          await waitFor(ordinary.page, selector => !!document.querySelector(selector)?.getClientRects().length, selected);
          await click(ordinary.page, selected);
          await waitFor(ordinary.page, text => document.body.innerText.includes(text), catalog.en.claim.pending);
          await ordinary.page.screenshot({ path: join(output, 'staff-claim-pending-phone.png'), format: 'png' });
          receipt.flowScreenshots.push('staff-claim-pending-phone.png');
          assert.equal(ordinary.model.calls.some(row => row.operation === 'assign' || row.operation === 'staff'), false);
          // Model an Admin decision from another session. Actual authorization,
          // transaction races and durable settlement run in the PostgreSQL suite.
          ordinary.model.claims[0].state = 'approved';
          ordinary.model.tickets.get(ticketId).assignee = ordinary.model.staffRows()[0];
          await clickText(ordinary.page, catalog.en.refresh);
          await waitFor(ordinary.page, text => document.body.innerText.includes(text), catalog.en.claim.approved);
          await click(ordinary.page, '.support-work-dates summary');
          await clickText(ordinary.page, catalog.en.resolve);
          await waitFor(ordinary.page, text => document.body.innerText.includes(text), catalog.en.resolvedHint);
          ordinary.model.state.generalSupport = false;
          await clickText(ordinary.page, catalog.en.refresh);
          await waitFor(ordinary.page, text => document.body.innerText.includes(text), catalog.en.accessLost);
          assert.equal(await ordinary.page.eval(() => !!document.querySelector('form[name="general-support-reply"]')), false);
          assert.equal(ordinary.model.calls.some(row => row.operation === 'listAccess' || row.operation === 'setAccess'), false);
          receipt.flows.push({ name: 'Staff requests on phone, retries exactly, sees pending after navigation, can resolve only after approval, and loses access safely' });
        } finally { await ordinary.close(); }

        const mismatch = await scenario({ role: 'client' });
        try {
          await mismatch.goto('/en/account/support/' + ticketId);
          await waitFor(mismatch.page, () => !!document.querySelector('form[name="general-support-reply"]'));
          mismatch.model.state.viewer = 'synthetic-different-requester';
          await type(mismatch.page, 'form[name="general-support-reply"] textarea', 'This stale account must not send this reply.');
          await clickText(mismatch.page, catalog.en.sendReply);
          await waitFor(mismatch.page, text => document.body.innerText.includes(text), catalog.en.accessLost);
          assert.equal(mismatch.model.messages.get(ticketId).length, 1);
          assert.equal(await mismatch.page.eval(() => document.body.innerText.includes('The settings page did not load.')), false);
          receipt.flows.push({ name: 'expected-viewer rejection conceals ticket facts and prevents stale account write' });
        } finally { await mismatch.close(); }

        async function checkRequesterReturn(width, height) {
          const guarded = await scenario({ role: 'client', width, height });
          const messages = guarded.model.messages.get(ticketId);
          for (let index = 2; index <= 14; index++) messages.push({ ...messages[0], id: identifier(index + 100),
            number: String(index), body: `Synthetic support message ${index}` });
          const captureReturn = async phase => {
            const filename = `customer-ticket-return-${width}-${phase}.png`;
            await guarded.page.screenshot({ path: path.join(output, filename), format: 'png' });
            receipt.flowScreenshots.push(filename);
          };
          try {
            const ticketPath = `${accountSupportPath}/${ticketId}`;
            await guarded.goto(ticketPath);
            await waitFor(guarded.page, () => !!document.querySelector('form[name="general-support-reply"]'));
            // Native Tab key moves focus among rendered usable controls.
            await guarded.page.eval(() => document.querySelector('form[name="general-support-reply"] textarea').focus());
            await guarded.page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
            await guarded.page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
            const focus = await guarded.page.eval(() => { const node = document.activeElement; const rect = node.getBoundingClientRect();
              return { tag: node.tagName, disabled: !!node.disabled, visible: rect.width > 0 && rect.height > 0 }; });
            assert.equal(focus.visible, true); assert.equal(focus.disabled, false); assert.notEqual(focus.tag, 'BODY');
            const beforeRefocus = guarded.model.calls.length;
            await guarded.page.eval(() => {
              window.dispatchEvent(new Event('blur'));
              window.dispatchEvent(new Event('focus'));
            });
            await delay(120);
            await waitFor(guarded.page, ticketReady, { path: ticketPath });
            const refocusCalls = guarded.model.calls.slice(beforeRefocus);
            const parentChecks = refocusCalls.filter(call => call.path === '/api/account/session/status');
            const profiles = refocusCalls.filter(call => call.path === '/api/account/profile');
            const selectedReads = refocusCalls.filter(call => call.path === '/api/general-support');
            assert.ok(parentChecks.length <= 1 && profiles.length <= parentChecks.length);
            assert.ok(selectedReads.length <= parentChecks.length);
            assert.ok(selectedReads.every(call => call.operation === 'read' && call.ticketId === ticketId));

            await guarded.page.eval(async () => {
              await document.fonts.ready;
              window.scrollTo(0, Math.min(800, Math.max(0, document.documentElement.scrollHeight - window.innerHeight)));
              await new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
              const entries = [];
              const record = list => entries.push(...list.map(entry => ({ time: entry.startTime, value: entry.value, recentInput: entry.hadRecentInput })));
              const observer = new window.PerformanceObserver(list => record(list.getEntries()));
              observer.observe({ type: 'layout-shift' });
              window.fixtureSupportLayoutShifts = () => {
                record(observer.takeRecords()); observer.disconnect(); return entries;
              };
            });
            const admitted = await guarded.page.eval(requesterAccessGeometry);
            const position = await guarded.page.eval(ticketHistoryPosition, 140);
            assert.equal(position.top, 140);
            await captureReturn('before');
            const covering = await coverPage(browser, guarded.page);
            let layoutShifts;
            try {
              const beforeReturn = guarded.model.calls.length;
              const statusGate = deferred(), readGate = deferred();
              guarded.model.state.statusGate = statusGate;
              guarded.model.state.readGate = readGate;
              await guarded.page.send('Page.bringToFront');
              await waitFor(guarded.page, () => document.visibilityState === 'visible'
                && !!document.querySelector('[data-account-skeleton="support-ticket"]'));
              assert.equal(await guarded.page.eval(usable, replyBody), false);
              assert.equal(await guarded.page.eval(ticketHistoryPosition), null);
              assert.deepEqual(await guarded.page.eval(requesterAccessGeometry), admitted);
              await captureReturn('session-pending');
              guarded.model.state.statusGate = null; statusGate.resolve();
              await waitFor(guarded.page, () => !!document.querySelector('[data-general-support-mode="requester"][data-client-resource-pending]'));
              await delay(700);
              assert.equal(await guarded.page.eval(usable, replyBody), false);
              assert.equal(await guarded.page.eval(ticketHistoryPosition), null);
              assert.equal(await guarded.page.eval(() => document.activeElement?.closest('[hidden],[inert]') !== null), false);
              assert.equal(await guarded.page.eval(() => {
                const box = document.querySelector('.support-body-pending').getBoundingClientRect();
                return box.height > 0 && box.bottom > 0 && box.top < window.innerHeight;
              }), true);
              assert.deepEqual(await guarded.page.eval(requesterAccessGeometry), admitted);
              await captureReturn('ticket-pending');
              guarded.model.state.readGate = null;
              readGate.resolve();
              await waitFor(guarded.page, ticketReady, { path: ticketPath });
              assert.deepEqual(await guarded.page.eval(requesterAccessGeometry), admitted);
              assert.deepEqual(await guarded.page.eval(ticketHistoryPosition), position);
              await captureReturn('restored');
              layoutShifts = await guarded.page.eval(() => window.fixtureSupportLayoutShifts());
              assert.deepEqual(layoutShifts, []);
              const returnCalls = guarded.model.calls.slice(beforeReturn);
              assert.equal(returnCalls.filter(call => call.path === '/api/account/session/status').length, 1);
              assert.deepEqual(returnCalls.filter(call => call.path === '/api/general-support').map(call => call.operation), ['read']);
            } finally {
              await covering.close();
            }
            receipt.flows.push({ name: 'real keyboard focus; visible refocus follows parent policy; actual hidden return uses one parent admission and thread read',
              width, height, position, focus, layoutShifts, visibleRefocus: { status: parentChecks.length, profiles: profiles.length, selectedReads: selectedReads.length } });

            const revokedCover = await coverPage(browser, guarded.page);
            try {
              const beforeReturn = guarded.model.calls.length;
              const gate = deferred();
              guarded.model.state.statusGate = gate;
              await guarded.page.send('Page.bringToFront');
              await waitFor(guarded.page, () => document.visibilityState === 'visible');
              await delay(120);
              assert.equal(await guarded.page.eval(usable, replyBody), false);
              assert.equal(guarded.model.calls.slice(beforeReturn).filter(call => call.path === '/api/account/session/status').length, 1);
              guarded.model.state.active = false;
              guarded.model.state.statusGate = null;
              gate.resolve();
              await waitFor(guarded.page, () => document.location.pathname === '/en/sign-in'
                || !!document.querySelector('.reauthentication-dialog, .account-access'));
              assert.equal(await guarded.page.eval(usable, replyBody), false);
              assert.equal(guarded.model.calls.slice(beforeReturn).filter(call => call.path === '/api/general-support').length, 0);
            } finally {
              await revokedCover.close();
            }
            receipt.flows.push({ name: 'session revoked while parent return is pending stays concealed without a ticket read' });
          } finally { await guarded.close(); }
        }
        for (const [width, height] of [[1440, 900], [390, 844]]) await checkRequesterReturn(width, height);

        async function checkPagedHistoryReturn(role, width, height) {
          const guarded = await scenario({ role, width, height });
          const base = role === 'client' ? accountSupportPath : '/en/staff/work/general-support';
          const ticketPath = `${base}/${ticketId}`;
          const operation = role === 'client' ? 'read' : 'readStaff';
          const parent = call => role === 'client' ? call.path === '/api/account/session/status'
            : call.path === '/api/staff-workspace' && call.operation === 'entry';
          seedLongThread(guarded.model);
          try {
            await guarded.goto(ticketPath);
            await waitFor(guarded.page, ticketReady, { path: ticketPath, minimumMessages: 25 });
            await clickText(guarded.page, catalog.en.earlierMessages);
            await waitFor(guarded.page, ticketReady, { path: ticketPath, minimumMessages: 50 });
            const position = await guarded.page.eval(ticketHistoryPosition, 100_000);
            assert.ok(Number(position.number) > 25, 'Anchor is beyond the first page.');

            const covering = await coverPage(browser, guarded.page);
            const statusGate = deferred(), readGate = deferred();
            try {
              const start = guarded.model.calls.length;
              guarded.model.state.statusGate = statusGate;
              guarded.model.state.readGate = readGate;
              await guarded.page.send('Page.bringToFront');
              await waitFor(guarded.page, () => document.visibilityState === 'visible');
              assert.equal(await guarded.page.eval(ticketHistoryPosition), null);
              assert.equal(guarded.model.calls.slice(start).some(call => call.operation === operation), false);
              guarded.model.state.statusGate = null;
              statusGate.resolve();
              await waitFor(guarded.page, () => !!document.querySelector('.support-body-pending'));
              assert.equal(await guarded.page.eval(ticketHistoryPosition), null);
              assert.equal(await guarded.page.eval(usable, replyBody), false);
              guarded.model.state.readGate = null;
              readGate.resolve();
              await waitFor(guarded.page, ({ number, offset }) => {
                const history = document.querySelector('.support-history');
                const message = history?.querySelector(`[data-support-message-number="${number}"]`);
                return message && Math.round(message.getBoundingClientRect().top - history.getBoundingClientRect().top) === offset;
              }, position);
              assert.deepEqual(await guarded.page.eval(ticketHistoryPosition), position);
              const calls = guarded.model.calls.slice(start);
              assert.equal(calls.filter(parent).length, 1);
              assert.deepEqual(calls.filter(call => call.operation === operation).map(call => call.after), [null, '25']);
              receipt.flows.push({ name: 'later history page returns to the same message after both checks', role, width, height, position });
            } finally {
              statusGate.resolve();
              readGate.resolve();
              await covering.close();
            }
          } finally { await guarded.close(); }
        }
        await checkPagedHistoryReturn('client', 1440, 900);
        await checkPagedHistoryReturn('staff', 390, 844);
      }
      assert.deepEqual(receipt.errors, []); assert.deepEqual(receipt.externalRequests, []);
      const after = await hashes(); receipt.changedSourcePaths = Object.keys(before).filter(name => before[name] !== after[name]);
      assert.deepEqual(receipt.changedSourcePaths, [], 'Consumed source changed during the render window.');
      receipt.status = 'passed';
    } catch (error) { receipt.status = 'failed'; receipt.failure = { message: error.message, stack: error.stack }; throw error; }
    finally {
      receipt.completedAt = new Date().toISOString(); await browser?.close();
      if (receipt.resources.browserProfile) {
        try { await access(receipt.resources.browserProfile); }
        catch (error) { if (error.code === 'ENOENT') receipt.resources.browserProfileRemoved = true; }
      }
      await writeFile(path.join(output, 'review.json'), JSON.stringify(receipt, null, 2) + '\n'); child.kill('SIGTERM');
    }
  }

  if (!args.includes('--run')) {
    process.stdout.write('General support synthetic browser source prepared. No Next or Chrome process started.\n');
    process.stdout.write('After the coordinated window release: ./node_modules/.bin/node apps/web/tests/browser/support.test.mjs --browser signed-in --run\n');
    process.stdout.write('For matched browser timings add --performance [--performance-samples=20].\n');
  } else await startWorkspaceHost({ fixtureFile, hostname: 'localhost', prepare, onReady: run, productionFixture: hostedReview });
}

/** One remaining sprint handoff. Setup uses native services; only reopening and
 * the fresh Staff views are browser assertions. The existing menu owns launch.
 * No mail runtime, worker, provider, Case record or owner browser is used. */
async function runPhoneReopenBrowser(args, startWorkspaceHost) {
  if (!args.includes('--run')) {
    process.stdout.write('Phone reopening proof: pnpm test support browser-phone-reopen --run --deadline-utc=<assigned UTC stop>. No resources started.\n');
    return;
  }
  const stopArgument = args.find(value => value.startsWith('--deadline-utc='));
  const deadline = Date.parse(stopArgument?.slice('--deadline-utc='.length) ?? '');
  assert.ok(Number.isFinite(deadline) && deadline > Date.now() + 120_000 && deadline <= Date.now() + 600_000,
    'Record the assigned stop within ten minutes, leaving at least two minutes for work and cleanup.');
  const { AbortController, Headers, Request, Response, clearTimeout, setTimeout } = globalThis;
  const [{ createServer: createHttpServer }, { createServer: createNetServer }, { realpath },
    { tmpdir }, { readLocalBody }, { createGeneralSupportFixture }, { createGeneralSupportRuntime }, { parentHandlers },
    { buildNeonRuntimeGrantStatements }, { buildGeneralSupportGrantStatements }, { Browser, Page }] = await Promise.all([
    import('node:http'), import('node:net'), import('node:fs/promises'), import('node:os'),
    import('./local-http.mjs'), import('../database/general-support-fixture.mjs'), import('../database/general-support-runtime.mjs'),
    import('../database/client-case-conversation-browser-fixture.mjs'), import('../../scripts/neon-runtime-profile.mjs'),
    import('../../scripts/general-support-permissions.mjs'), import('../../../../docs/skills/taste/skills/taste-skill/scripts/lib/cdp.mjs'),
  ]);
  const app = fileURLToPath(new URL('../../', import.meta.url)), repository = path.resolve(app, '../..');
  const output = await mkdtemp(path.join(repository, 'docs/output/.tmp/general-support-phone-reopen-'));
  const receiptPath = path.join(output, 'receipt.json');
  const round = value => Math.round(value * 1000) / 1000;
  const failureInfo = error => ({ name: error?.name ?? 'Error', message: String(error?.message ?? error).slice(0, 400),
    code: error?.body?.code, status: error?.status, stack: String(error?.stack ?? '').slice(0, 1800),
    ...(error?.cause && { cause: { message: String(error.cause.message ?? error.cause).slice(0, 600), code: error.cause.code,
      status: error.cause.status, signal: error.cause.signal, stderr: String(error.cause.stderr ?? '').slice(0, 800) } }) });
  const sourceNames = [
    'apps/web/tests/browser/support.test.mjs', 'apps/web/tests/browser/general-support-fixture.tsx',
    'apps/web/tests/browser/workspace-host.mjs', 'apps/web/tests/browser/local-http.mjs',
    'apps/web/tests/database/general-support-fixture.mjs', 'apps/web/tests/database/general-support-runtime.mjs',
    'apps/web/tests/database/client-case-conversation-browser-fixture.mjs', 'apps/web/tests/database/client-case-conversation-runtime.mjs',
    'apps/web/tests/database/fixture.mjs', 'apps/web/tests/database/runtime.mjs',
    'apps/web/scripts/neon-runtime-profile.mjs', 'apps/web/scripts/general-support-permissions.mjs',
    'apps/web/src/features/general-support/pages.tsx', 'apps/web/src/features/general-support/controller.ts',
    'apps/web/src/features/general-support/history-position.ts', 'apps/web/src/features/general-support/http-client.ts',
    'apps/web/src/features/staff-workspace/work.tsx', 'apps/web/src/features/staff-workspace/frame.tsx',
    'apps/web/src/features/staff-workspace/controller.ts', 'apps/web/src/features/client-account/frame.tsx',
    'apps/web/src/features/client-account/controller.ts', 'apps/web/src/server/general-support/tickets.ts',
    'apps/web/src/server/general-support/transactions.ts', 'apps/web/src/server/general-support/http-handler.ts',
    'apps/web/src/server/general-support/capabilities.ts', 'apps/web/src/server/authentication/account-handler.ts',
    'apps/web/src/server/authentication/session-access.ts', 'apps/web/src/server/authentication/current-session.ts',
    'apps/web/src/server/staff-workspace/access.ts', 'apps/web/src/server/staff-workspace/transport.ts',
    'apps/web/src/server/tax-filing-cases/document-model.ts', 'apps/web/src/features/client-account/intake-contracts.ts',
    'apps/web/src/database/session-references.ts',
    'apps/web/message-catalogs/general-support/en.json', 'apps/web/message-catalogs/staff-workspace/en.json',
    'docs/skills/taste/skills/taste-skill/scripts/lib/cdp.mjs',
  ];
  const sourceHashes = async () => Object.fromEntries(await Promise.all(sourceNames.map(async name =>
    [name, createHash('sha256').update(await readFile(path.join(repository, name))).digest('hex')])));
  const receipt = { status: 'starting', startedUtc: new Date().toISOString(), assignedStopUtc: new Date(deadline).toISOString(),
    sourceScope: 'Listed current handler, fixture and rendered-flow sources, including uncommitted bytes; no whole-release claim.',
    sourceBefore: await sourceHashes(), node: process.version,
    scope: 'One fictional resolved General Support ticket reopened by its customer on a phone, then found through fresh Staff Work and My work reads.',
    qualifications: ['One 390×844 browser sample; not a physical-device, keyboard, hosted or p95 acceptance.',
      'Staff navigates to a fresh authorized view; no automatic refresh or arrival-notification claim.',
      'Earlier create, assign, reply and resolve browser results are reused; those actions here are fixture setup only.'],
    profile: { requester: { width: 390, height: 844, mobile: true }, staff: { width: 1440, height: 1000 } },
    http: [], steps: [], screenshots: [], errors: [], cleanup: {}, resources: { runnerPid: process.pid, output, receiptPath },
    settings: { mail: false, notices: false, push: false, worker: false, liveServices: false } };
  const save = async () => writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
  await save();
  process.stdout.write(JSON.stringify({ status: 'GENERAL_SUPPORT_PHONE_REOPEN_START', startedUtc: receipt.startedUtc,
    assignedStopUtc: receipt.assignedStopUtc, output, runnerPid: process.pid }) + '\n');
  const environment = { GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED: 'false', CASE_SUPPORT_QUEUE_NOTICE_ENABLED: 'false',
    GENERAL_SUPPORT_STAFF_NOTICES_ENABLED: 'false', CASE_STAFF_NOTICES_ENABLED: 'false',
    STAFF_NOTICE_DELIVERY_ENABLED: 'false', STAFF_WEB_PUSH_ENABLED: 'false' };
  const previous = Object.fromEntries(Object.keys(environment).map(name => [name, process.env[name]]));
  for (const [name, value] of Object.entries(environment)) process.env[name] = value;
  const lifetime = new AbortController(), workDeadline = deadline - 90_000;
  const checkBudget = () => { if (Date.now() >= workDeadline || lifetime.signal.aborted) throw new Error('Assigned work time ended; preserve the result and clean up.'); };
  const appRequire = createRequire(path.join(app, 'package.json')), { Pool } = appRequire('pg');
  const role = 'fixture_general_phone_reopen', capability = randomBytes(32).toString('hex');
  const actors = {}, pages = {}, contexts = [], activeRequests = new Set();
  let fixture, owner, pool, runtime, parents, handler, bridge, host, browser, publicOrigin, bridgeOrigin, ticketId;
  let stopping = false, browserCloseAttempted = false;
  const processExited = child => child.exitCode !== null || child.signalCode !== null;
  const haltWork = setTimeout(() => { lifetime.abort(); host?.kill('SIGTERM'); bridge?.closeAllConnections(); }, Math.max(0, workDeadline - Date.now()));
  const hardStop = setTimeout(() => { receipt.hardStopTriggered = true; lifetime.abort(); host?.kill('SIGKILL');
    browser?.proc.kill('SIGKILL'); bridge?.closeAllConnections(); }, Math.max(0, deadline - Date.now()));
  const jsonFailure = (status, code) => new Response(JSON.stringify({ code }), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' } });
  async function dispatch(request) {
    const url = new URL(request.url), payload = url.pathname === '/api/general-support' ? await request.clone().json() : null;
    const trace = { id: receipt.http.length + 1, path: url.pathname, method: request.method,
      operation: payload?.operation ?? null, input: payload?.input ?? null,
      startedMs: round(performance.now()), startedUtc: new Date().toISOString(), sql: [] };
    receipt.http.push(trace);
    const observed = await runtime.observe(() => url.pathname === '/api/general-support' ? handler(request)
      : url.pathname === '/api/staff-workspace' ? parents.workspace(request)
        : url.pathname.startsWith('/api/staff-workspace/session/') ? parents.workspaceSession(request)
          : parents.account(request, { origin: runtime.caseRequestOrigin }), async (query, run) => {
      const row = { statement: query.sql, startedMs: round(performance.now()) }; trace.sql.push(row);
      try { const value = await run(); row.succeeded = true; return value; }
      finally { row.completedMs = round(performance.now()); if (row.succeeded && /^\s*commit\b/i.test(query.sql)) trace.commitMs = row.completedMs; }
    }).done;
    trace.completedMs = round(performance.now()); trace.elapsedMs = round(trace.completedMs - trace.startedMs);
    if (!observed.ok) { trace.failure = failureInfo(observed.error); return jsonFailure(503, 'PRIVATE_HANDLER_FAILED'); }
    const response = observed.value; trace.status = response.status;
    if (url.pathname === '/api/general-support') {
      const value = await response.clone().json();
      trace.result = response.status === 200 ? value.data : { code: value.code };
    }
    await save(); return response;
  }
  async function bridgeRequest(incoming) {
    if (stopping || !['127.0.0.1', '::ffff:127.0.0.1'].includes(incoming.socket.remoteAddress)
      || incoming.headers.host !== new URL(bridgeOrigin).host || incoming.headers['x-jambo-local-capability'] !== capability) return jsonFailure(403, 'FORBIDDEN');
    const url = new URL(incoming.url, bridgeOrigin), method = incoming.method;
    const paths = new Map([['/api/general-support', ['POST']], ['/api/account/profile', ['GET']], ['/api/account/session/status', ['GET']],
      ['/api/account/session/activity', ['POST']], ['/api/account/session/lock', ['POST']], ['/api/staff-workspace', ['POST']],
      ['/api/staff-workspace/session/status', ['GET']], ['/api/staff-workspace/session/activity', ['POST']], ['/api/staff-workspace/session/lock', ['POST']]]);
    if (url.origin !== bridgeOrigin || url.search || url.hash || !paths.get(url.pathname)?.includes(method)
      || incoming.headers.origin !== undefined && incoming.headers.origin !== publicOrigin || method === 'POST' && incoming.headers.origin !== publicOrigin
      || incoming.headers['sec-fetch-site'] !== undefined && incoming.headers['sec-fetch-site'] !== 'same-origin') return jsonFailure(403, 'FORBIDDEN');
    const body = method === 'POST' ? await readLocalBody(incoming) : undefined, headers = new Headers();
    for (const name of ['cookie', 'content-type', 'content-encoding', 'user-agent', 'accept', 'x-jambo-finance-locale']) {
      const value = incoming.headers[name]; if (typeof value === 'string') headers.set(name, value);
    }
    const origin = new URL(runtime.caseRequestOrigin);
    for (const [name, value] of Object.entries({ host: origin.host, origin: origin.origin, 'sec-fetch-site': 'same-origin',
      'x-forwarded-host': origin.host, 'x-forwarded-proto': origin.protocol.slice(0, -1), 'x-forwarded-port': origin.port || '443',
      'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8' })) headers.set(name, value);
    return dispatch(new Request(origin.origin + url.pathname, { method, headers, ...(body ? { body } : {}), signal: lifetime.signal }));
  }
  async function until(check, description, timeoutMs = 30_000) {
    const end = Math.min(Date.now() + timeoutMs, workDeadline);
    while (Date.now() < end) { checkBudget(); const value = await check(); if (value) return value; await delay(30); }
    throw new Error(description);
  }
  function inspectControl(input) {
    const node = [...document.querySelectorAll(input.selector)].find(value => input.text === undefined || value.textContent?.trim() === input.text);
    if (!node?.isConnected || node.closest('[hidden],[inert]')) return { present: Boolean(node), visible: false };
    const rect = node.getBoundingClientRect(), visual = window.visualViewport;
    const bounds = { left: Math.max(visual?.offsetLeft ?? 0, rect.left), top: Math.max(visual?.offsetTop ?? 0, rect.top),
      right: Math.min((visual?.offsetLeft ?? 0) + (visual?.width ?? window.innerWidth), rect.right),
      bottom: Math.min((visual?.offsetTop ?? 0) + (visual?.height ?? window.innerHeight), rect.bottom) };
    for (let parent = node; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility) || style.contentVisibility === 'hidden'
        || Number(style.opacity) === 0) return { present: true, visible: false };
      if (parent === node) continue;
      const box = parent.getBoundingClientRect();
      if (['auto', 'scroll', 'hidden', 'clip'].includes(style.overflowX)) {
        bounds.left = Math.max(bounds.left, box.left + parent.clientLeft);
        bounds.right = Math.min(bounds.right, box.left + parent.clientLeft + parent.clientWidth);
      }
      if (['auto', 'scroll', 'hidden', 'clip'].includes(style.overflowY)) {
        bounds.top = Math.max(bounds.top, box.top + parent.clientTop);
        bounds.bottom = Math.min(bounds.bottom, box.top + parent.clientTop + parent.clientHeight);
      }
    }
    const visible = bounds.right > bounds.left && bounds.bottom > bounds.top;
    const point = visible ? { x: (bounds.left + bounds.right) / 2, y: (bounds.top + bounds.bottom) / 2 } : null;
    const top = point ? document.elementFromPoint(point.x, point.y) : null;
    return { present: true, visible, pageVisible: document.visibilityState === 'visible', text: node.textContent?.trim(),
      disabled: Boolean(node.disabled), receivesTap: Boolean(top && (node === top || node.contains(top))), point,
      pathname: location.pathname, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight };
  }
  const surface = (page, input) => page.eval(inspectControl, input);
  async function tap(page, input) {
    checkBudget();
    await page.eval(value => [...document.querySelectorAll(value.selector)]
      .find(node => value.text === undefined || node.textContent?.trim() === value.text)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' }), input);
    const found = await until(async () => { const value = await surface(page, input);
      return value.visible && value.pageVisible && !value.disabled && value.receivesTap ? value : null;
    }, 'The real control must be visible, enabled and clear to tap: ' + JSON.stringify(input));
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...found.point });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...found.point });
    return found;
  }
  async function ticketState() {
    return (await owner.query(`SELECT status,revision,assignee_user_id,assignee_role,assignee_staff_revision,
      assignee_membership_revision,resolved_at FROM general_support_ticket WHERE id=$1`, [ticketId])).rows[0];
  }
  async function screenshot(name, page) {
    const filename = name + '.png'; await page.screenshot({ path: path.join(output, filename), format: 'png' }); receipt.screenshots.push(filename);
  }
  async function closeBrowser() {
    if (!browser) return;
    if (!browserCloseAttempted) {
      browserCloseAttempted = true;
      for (const page of Object.values(pages)) { await page.send('Fetch.disable').catch(() => {}); await page.close().catch(() => {}); }
      for (const context of contexts) await browser.send('Target.disposeBrowserContext', { browserContextId: context.id }).catch(() => {});
      await browser.close();
    }
    let end = Date.now() + 4000; while (!processExited(browser.proc) && Date.now() < end) await delay(30);
    if (!processExited(browser.proc)) {
      browser.proc.kill('SIGKILL'); receipt.resources.chromeRequiredSigkill = true;
      end = Date.now() + 2000; while (!processExited(browser.proc) && Date.now() < end) await delay(30);
    }
    assert.ok(processExited(browser.proc), 'Owned Chrome must actually exit.');
    try {
      await access(browser.dir); assert.match(path.basename(browser.dir), /^ad-chrome-/);
      assert.equal(await realpath(path.dirname(browser.dir)), await realpath(tmpdir())); await rm(browser.dir, { recursive: true, force: true });
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await assert.rejects(access(browser.dir), { code: 'ENOENT' });
  }
  try {
    checkBudget(); fixture = await createGeneralSupportFixture(); owner = fixture.pool;
    receipt.resources.postgres = { directory: fixture.directory, socketDirectory: owner.options.host, port: owner.options.port };
    try { receipt.resources.postgres.reportedPostmasterPid = Number((await readFile(path.join(fixture.directory, 'data/postmaster.pid'), 'utf8')).split('\n')[0]); }
    catch { receipt.resources.postgres.reportedPostmasterPidUnavailable = true; }
    await save();
    await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    for (const statement of [...buildNeonRuntimeGrantStatements(role, { staffWorkspace: true }), ...buildGeneralSupportGrantStatements(role)]) await owner.query(statement);
    pool = new Pool({ ...owner.options, user: role, max: 4, application_name: 'general_support_phone_reopen' });
    runtime = await createGeneralSupportRuntime(pool, { fixtureOwnerPool: owner, mail: false });
    parents = await parentHandlers(runtime); handler = runtime.createGeneralSupportRequestHandler({ origin: runtime.caseRequestOrigin });
    receipt.target = { kind: 'owned disposable local Unix-socket PostgreSQL', database: owner.options.database,
      schemaOwner: owner.options.user, runtimeRole: role, poolMax: 4, version: (await owner.query('SHOW server_version')).rows[0].server_version,
      identityGuard: 'Existing runtime verifies owned database, socket, data directory and null server address.', normalApp: false, Neon: false };
    async function person(key, workspaceRole) {
      const actor = await runtime.seed(), authenticator = randomUUID(), recovery = randomUUID();
      await owner.query(`UPDATE "user" SET name=$2,two_factor_enabled=true,authenticator_version=$3,recovery_codes_version=$4,
        recovery_codes_acknowledged_version=$4 WHERE id=$1`, [actor.userId, 'Fictional ' + key, authenticator, recovery]);
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified) VALUES($1,$2,'SYNTHETIC-UNUSED','SYNTHETIC-UNUSED',true)`, [randomUUID(), actor.userId]);
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),factor_authenticator_version=$2 WHERE id=$1`, [actor.sessionId, authenticator]);
      if (workspaceRole) await owner.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,$2,'active')`, [actor.userId, workspaceRole]);
      if (workspaceRole === 'staff') await owner.query(`INSERT INTO general_support_staff_access(user_id,status,membership_revision) VALUES($1,'active',1)`, [actor.userId]);
      if (workspaceRole === 'admin') {
        await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support) VALUES($1,'active',true,true)`, [actor.userId]);
        await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
          VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [actor.userId, randomUUID()]);
      }
      actors[key] = actor;
    }
    await person('requester'); await person('staff', 'staff'); await person('admin', 'admin');
    receipt.actors = Object.fromEntries(Object.entries(actors).map(([key, actor]) => [key, { userId: actor.userId, sessionId: actor.sessionId }]));
    const services = runtime.createGeneralSupportServices(), subject = 'Fictional general-help reopening';
    receipt.setupPhase = 'Create the fictional ticket'; await save();
    const created = await services.createTicket(actors.requester.headers, { subject, body: 'A fictional account-navigation question.',
      requestId: randomUUID(), expectedViewerUserId: actors.requester.userId });
    ticketId = created.ticketId;
    receipt.setupPhase = 'Assign the fictional ticket'; await save();
    const assigned = await services.assignTicket(actors.admin.headers, { ticketId, requestId: randomUUID(), expectedRevision: created.revision,
      staffRevision: 1, membershipRevision: 1, expectedViewerUserId: actors.admin.userId,
      targetUserId: actors.staff.userId, targetStaffRevision: 1, targetMembershipRevision: 1 });
    receipt.setupPhase = 'Resolve the fictional ticket'; await save();
    const resolved = await services.resolveTicket(actors.staff.headers, { ticketId, requestId: randomUUID(), expectedRevision: assigned.revision,
      staffRevision: 1, membershipRevision: 1, expectedViewerUserId: actors.staff.userId });
    receipt.setup = { subject, ticketId, created, assigned, resolved, before: await ticketState(), method: 'Native service setup; earlier browser lifecycle is not rerun.' };
    assert.equal(receipt.setup.before.status, 'resolved'); assert.equal(receipt.setup.before.assignee_user_id, actors.staff.userId);
    assert.equal((await services.listStaffTickets(actors.staff.headers, { queue: 'active' })).tickets.length, 0);
    assert.equal((await services.listStaffTickets(actors.staff.headers, { queue: 'myWork' })).tickets.length, 0);
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM tax_filing_case')).rows[0].count, 0); await save();
    const portServer = createNetServer(); await new Promise((resolve, reject) => { portServer.once('error', reject); portServer.listen(0, '127.0.0.1', resolve); });
    const port = portServer.address().port; await new Promise((resolve, reject) => portServer.close(error => error ? reject(error) : resolve()));
    assert.notEqual(port, 3000, 'The owner app port is outside this proof.'); publicOrigin = `http://localhost:${port}`;
    bridge = createHttpServer((incoming, outgoing) => {
      const task = bridgeRequest(incoming).then(async response => {
        const headers = Object.fromEntries(response.headers); delete headers['set-cookie']; const cookies = response.headers.getSetCookie();
        if (cookies.length) headers['Set-Cookie'] = cookies; outgoing.writeHead(response.status, headers); outgoing.end(Buffer.from(await response.arrayBuffer()));
      }).catch(error => { receipt.errors.push({ kind: 'bridge', ...failureInfo(error) }); if (!outgoing.headersSent) outgoing.writeHead(503); outgoing.end(); });
      activeRequests.add(task); void task.finally(() => activeRequests.delete(task));
    });
    bridge.headersTimeout = 6000; bridge.requestTimeout = 10_000; bridge.keepAliveTimeout = 1000;
    await new Promise((resolve, reject) => { bridge.once('error', reject); bridge.listen(0, '127.0.0.1', resolve); });
    bridgeOrigin = `http://127.0.0.1:${bridge.address().port}`; assert.notEqual(bridge.address().port, 3000);
    receipt.resources.bridgeOrigin = bridgeOrigin; receipt.resources.publicOrigin = publicOrigin; await save();
    const fixtureFile = path.join(app, 'tests/browser/general-support-fixture.tsx');
    await startWorkspaceHost({ fixtureFile, hostname: 'localhost', port, nativeAuth: true, bridge: { origin: bridgeOrigin, capability },
      async prepare({ appDirectory }) {
        await rm(path.join(appDirectory, 'page.tsx')); await rm(path.join(appDirectory, 'layout.tsx'));
        await mkdir(path.join(appDirectory, '[locale]'), { recursive: true });
        await writeFile(path.join(appDirectory, '[locale]/layout.tsx'), `import type {ReactNode} from 'react';\nimport localFont from 'next/font/local';\nimport '../review.css';\nconst outfit=localFont({src:'../outfit.woff2',weight:'100 900',style:'normal',display:'swap',variable:'--font-jambo-finance-sans'});\nexport const metadata={title:'Private General Support reopening',robots:{index:false,follow:false}};\nexport default function Layout({children}:{children:ReactNode}) {return <html lang='en' className={outfit.variable} data-theme='light' suppressHydrationWarning><body>{children}</body></html>;}\n`);
        for (const surfaceName of ['account', 'staff']) {
          const root = path.join(appDirectory, '[locale]', surfaceName), relative = surfaceName === 'account' ? 'support' : 'work/general-support';
          const source = surfaceName === 'account' ? '(client)/account/support' : '(staff)/staff/work/general-support';
          await mkdir(path.join(root, relative, '[ticketId]'), { recursive: true });
          await writeFile(path.join(root, 'layout.tsx'), `import type {ReactNode} from 'react';\nimport {GeneralSupportFixtureLayout} from ${JSON.stringify(fixtureFile)};\nimport {getAuthenticationMessages} from ${JSON.stringify(path.join(app, 'src/features/authentication/messages'))};\nexport default async function Layout({children}:{children:ReactNode}) {return <GeneralSupportFixtureLayout surface='${surfaceName}' locale='en' origin=${JSON.stringify(publicOrigin)} authenticationMessages={await getAuthenticationMessages('en')}>{children}</GeneralSupportFixtureLayout>;}\n`);
          for (const detail of [false, true]) await writeFile(path.join(root, relative, detail ? '[ticketId]/page.tsx' : 'page.tsx'),
            `export {default,generateMetadata} from ${JSON.stringify(path.join(app, 'src/app/[locale]', source, detail ? '[ticketId]/page.tsx' : 'page.tsx'))};\n`);
        }
        await writeFile(path.join(appDirectory, '[locale]/staff/work/page.tsx'),
          `export {default} from ${JSON.stringify(path.join(app, 'src/app/[locale]/(staff)/staff/work/page.tsx'))};\n`);
        const css = path.join(appDirectory, 'review.css'); await writeFile(css, await readFile(css, 'utf8') + '\n'
          + ['general-support', 'client-account', 'client-dashboard', 'staff-workspace'].map(name => '@source ' + JSON.stringify(path.join(app, 'src/features', name)) + ';').join('\n'));
      },
      async onReady({ child, temporaryDirectory }) {
        host = child; receipt.resources.next = { pid: child.pid, directory: temporaryDirectory }; await save();
        try {
          checkBudget(); browser = await Browser.launch(); receipt.resources.chrome = { pid: browser.proc.pid, profile: browser.dir };
          receipt.browser = (await browser.send('Browser.getVersion')).product; await save();
          for (const key of ['requester', 'staff']) {
            const actor = actors[key], { browserContextId } = await browser.send('Target.createBrowserContext', { disposeOnDetach: true });
            const context = { actor: key, id: browserContextId }; contexts.push(context); receipt.resources.contexts = contexts; await save();
            const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
            const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
            const page = new Page(browser, targetId, sessionId); pages[key] = page; context.targetId = targetId;
            await page.send('Page.enable'); await page.send('Runtime.enable'); await page.send('Network.enable'); await page.setViewport(receipt.profile[key]);
            const cookies = (actor.headers.get('cookie') ?? '').split(';').map(value => value.trim()).filter(value => /^(?:__Secure-)?better-auth\.session_token=/.test(value)); assert.equal(cookies.length, 1);
            const separator = cookies[0].indexOf('=');
            assert.equal((await page.send('Network.setCookie', { name: cookies[0].slice(0, separator), value: cookies[0].slice(separator + 1),
              url: publicOrigin, path: '/', httpOnly: true, secure: cookies[0].startsWith('__Secure-'), sameSite: 'Lax' })).success, true);
            await page.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
            browser.on(page.sessionId, 'Fetch.requestPaused', event => {
              const url = new URL(event.request.url), local = url.origin === publicOrigin || ['about:', 'data:'].includes(url.protocol);
              if (!local) receipt.errors.push({ kind: 'external-browser-request', origin: url.origin });
              void page.send(local ? 'Fetch.continueRequest' : 'Fetch.failRequest', local ? { requestId: event.requestId } : { requestId: event.requestId, errorReason: 'BlockedByClient' })
                .catch(error => receipt.errors.push({ kind: 'network-control', ...failureInfo(error) }));
            });
          }
          const copy = JSON.parse(await readFile(path.join(app, 'message-catalogs/general-support/en.json'), 'utf8'));
          const navigate = async (page, pathname) => {
            checkBudget(); await page.goto(publicOrigin + pathname, { settleMs: 0, timeoutMs: Math.min(60_000, Math.max(1000, workDeadline - Date.now())) });
            await page.send('Page.bringToFront');
          };
          await navigate(pages.staff, '/en/staff/work/general-support/' + ticketId);
          await until(async () => (await surface(pages.staff, { selector: '.support-status[data-status="resolved"]' })).visible,
            'Assigned Staff must read the resolved ticket before the denied reopening request.');
          const denied = await pages.staff.eval(async input => {
            const response = await window.fetch('/api/general-support', { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ operation: 'reopen', input }) }); return { status: response.status, value: await response.json() };
          }, { ticketId, requestId: randomUUID(), expectedRevision: resolved.revision, expectedViewerUserId: actors.staff.userId });
          assert.equal(denied.status, 403); assert.equal((await ticketState()).status, 'resolved');
          receipt.steps.push({ name: 'Ordinary Staff cannot reopen', status: 'passed', response: denied }); await save();
          await navigate(pages.requester, '/en/account/support/' + ticketId);
          await until(async () => (await surface(pages.requester, { selector: '.support-status[data-status="resolved"]' })).visible,
            'The customer must read the resolved ticket before reopening.');
          const beforeRequest = receipt.http.length, actionStart = performance.now();
          const tapped = await tap(pages.requester, { selector: 'button', text: copy.reopen });
          const response = await until(() => receipt.http.slice(beforeRequest).find(row => row.operation === 'reopen' && row.status),
            'The customer tap must send its own completed reopen request.');
          assert.equal(response.status, 200, JSON.stringify(response.result)); assert.equal(response.result.action, 'ticket.reopened');
          assert.equal(response.result.viewerUserId, actors.requester.userId); assert.equal(response.result.viewerSessionId, actors.requester.sessionId);
          await until(async () => (await surface(pages.requester, { selector: '.support-status[data-status="open"]' })).visible,
            'The customer must see the acknowledged open status.');
          const visibleOpenMs = performance.now();
          const after = await ticketState(), before = receipt.setup.before;
          assert.equal(after.status, 'open'); assert.equal(after.revision, before.revision + 1); assert.equal(after.resolved_at, null);
          for (const field of ['assignee_user_id', 'assignee_role', 'assignee_staff_revision', 'assignee_membership_revision']) assert.equal(after[field], before[field]);
          const events = (await owner.query(`SELECT id,action,request_id,previous_revision,revision,actor_user_id
            FROM general_support_event WHERE ticket_id=$1 AND action='ticket.reopened'`, [ticketId])).rows;
          assert.equal(events.length, 1); assert.equal(events[0].id, response.result.eventId);
          assert.equal(events[0].request_id, response.input.requestId); assert.equal(events[0].actor_user_id, actors.requester.userId);
          receipt.reopen = { tapped, httpId: response.id, before, after, event: events[0], sampleCount: 1,
            actionWallMs: round(visibleOpenMs - actionStart), httpMs: response.elapsedMs, p95Established: false };
          receipt.steps.push({ name: 'Customer explicitly reopens once on the phone', status: 'passed' });
          await screenshot('customer-phone-reopened', pages.requester); await save();
          const beforeWorkRead = receipt.http.length;
          await navigate(pages.staff, '/en/staff/work');
          const workRequest = await until(() => receipt.http.slice(beforeWorkRead).find(row => row.operation === 'listStaff'
            && row.input?.queue === 'active' && row.status === 200 && row.result?.tickets?.some(ticket => ticket.id === ticketId)),
          'Fresh Staff Work must receive the reopened ticket in its active queue.');
          const workRow = await until(async () => {
            const value = await surface(pages.staff, { selector: 'button[data-work-item="support:' + ticketId + '"]' });
            return value.visible && value.pageVisible && value.text?.includes(subject) && value.text.includes(copy.open) ? value : null;
          }, 'Staff Work must visibly show the same open General Support ticket.');
          assert.equal(workRequest.result.viewerUserId, actors.staff.userId);
          receipt.staffWork = { httpId: workRequest.id, row: workRow, route: '/en/staff/work', filter: 'Active work', freshRead: true };
          receipt.steps.push({ name: 'Reopened ticket returns to Staff Work active queue after a fresh read', status: 'passed' }); await save();
          const beforeMyWorkRead = receipt.http.length;
          await navigate(pages.staff, '/en/staff/work/general-support?queue=myWork');
          const myWork = await until(() => receipt.http.slice(beforeMyWorkRead).find(row => row.operation === 'listStaff'
            && row.input?.queue === 'myWork' && row.status === 200 && row.result?.tickets?.some(ticket => ticket.id === ticketId)),
          'The current assignee must receive the reopened ticket through a fresh My work read.');
          const myRow = await until(async () => {
            const value = await surface(pages.staff, { selector: '.support-list a.support-ticket-link', text: undefined });
            return value.visible && value.pageVisible && value.text?.includes(subject) ? value : null;
          }, 'The assignee must visibly find the reopened ticket in My work.');
          assert.equal(myWork.result.viewerUserId, actors.staff.userId);
          const selected = await pages.staff.eval(label => [...document.querySelectorAll('button[aria-pressed="true"]')]
            .some(button => button.textContent.trim() === label), copy.queue.myWork);
          assert.equal(selected, true, 'My work must be the selected queue.');
          const listed = myWork.result.tickets.find(ticket => ticket.id === ticketId);
          assert.equal(listed.status, 'open'); assert.equal(listed.assignee.userId, actors.staff.userId);
          receipt.staffMyWork = { httpId: myWork.id, row: myRow, ticket: listed, selectedQueue: 'myWork', freshRead: true };
          receipt.steps.push({ name: 'Existing assignee finds the same reopened ticket in My work', status: 'passed' });
          await screenshot('staff-assignee-my-work', pages.staff);
          assert.equal(receipt.http.filter(row => row.operation === 'reopen' && row.status === 200).length, 1);
          assert.equal((await owner.query('SELECT count(*)::int AS count FROM general_support_ticket')).rows[0].count, 1);
          assert.equal((await owner.query('SELECT count(*)::int AS count FROM tax_filing_case')).rows[0].count, 0);
          assert.equal(receipt.errors.length, 0, JSON.stringify(receipt.errors)); receipt.status = 'passed-phone-reopen'; await save();
        } catch (error) {
          if (receipt.screenshots.length < 2) await screenshot('phone-reopen-failure', pages.requester ?? pages.staff).catch(() => {});
          throw error;
        } finally { try { await closeBrowser(); } finally { child.kill('SIGTERM'); } }
      } });
  } catch (error) {
    receipt.status = 'failed'; receipt.failure = failureInfo(error);
    if (pages.requester && receipt.screenshots.length < 2) await screenshot('phone-reopen-failure', pages.requester).catch(() => {});
  } finally {
    stopping = true; lifetime.abort();
    const close = async (name, work) => {
      try { await work(); receipt.cleanup[name] = { closed: true, utc: new Date().toISOString() }; }
      catch (error) { receipt.cleanup[name] = { closed: false, failure: failureInfo(error) }; receipt.status = 'failed'; }
      await save();
    };
    await close('chrome', closeBrowser);
    await close('next', async () => {
      if (!host) return;
      let end = Date.now() + 4000; host.kill('SIGTERM'); while (!processExited(host) && Date.now() < end) await delay(30);
      if (!processExited(host)) { host.kill('SIGKILL'); end = Date.now() + 2000; while (!processExited(host) && Date.now() < end) await delay(30); }
      assert.ok(processExited(host)); await assert.rejects(access(receipt.resources.next.directory), { code: 'ENOENT' });
    });
    await close('bridge', async () => {
      if (bridge) {
        const ended = new Promise((resolve, reject) => bridge.close(error => error ? reject(error) : resolve()));
        bridge.closeAllConnections(); await ended;
      }
      await Promise.allSettled([...activeRequests]);
    });
    runtime?.close(); await close('web-pool', async () => { await pool?.end(); });
    await close('postgres', async () => { await fixture?.close(); if (fixture) await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); });
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    clearTimeout(haltWork); clearTimeout(hardStop);
    receipt.sourceAfter = await sourceHashes(); receipt.changedInputs = sourceNames.filter(name => receipt.sourceBefore[name] !== receipt.sourceAfter[name]);
    if (receipt.changedInputs.length) { receipt.status = 'failed'; receipt.errors.push({ kind: 'source-changed-during-proof', files: receipt.changedInputs }); }
    receipt.completedUtc = new Date().toISOString(); await save();
    process.stdout.write(JSON.stringify({ status: receipt.status, receipt: receiptPath, cleanup: receipt.cleanup }) + '\n');
  }
  assert.equal(receipt.status, 'passed-phone-reopen', 'See the saved phone reopening receipt and actual cleanup.');
}

async function runSupportRecoveryBrowser(_args, startWorkspaceHost) {
  const { Browser } = await import('../../../../docs/skills/taste/skills/taste-skill/scripts/lib/cdp.mjs');
  const app = fileURLToPath(new URL('../../', import.meta.url));
  const folder = path.resolve(app, '../../docs/output/.tmp/support-browser/recovery');
  const fixtureFile = fileURLToPath(new URL('./general-support-guest-fixture.tsx', import.meta.url));
  await mkdir(folder, { recursive: true });
  const output = await mkdtemp(join(folder, 'run-'));
  const results = { profiles: [], requests: 0, external: 0, scope: 'Actual panels with fictional responses and a comparison layout. No account, mail or enrollment.' };
  async function prepare({ appDirectory }) {
    // Synthetic shell only. The comparison styling never reaches a customer route.
    await writeFile(join(appDirectory, 'page.tsx'), `'use client';
import { useEffect, useState } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { GuestRecoveryPanel, FounderRecoveryPanel } from '@/features/general-support/recovery-panel';
import { guestSupportLabels } from '@/features/general-support/guest-labels';
import '@/features/general-support/support.css';
import './options.css';
const ticketId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const admin = { sessionId:'example', userId:'founder', generation:'example', mode:'staff', manageAccess:true };
const guest = { viewerId:'example',ticketId,revision:1,expiresAt:'2030-01-01T00:00:00Z' };
export default function Demo(){
 const [profile,set] = useState(null);
 useEffect(()=>{const p = new URLSearchParams(location.search); set({locale:p.get('language'),founder:p.has('founder')});},[]);
 if(!profile) return null;
 const {locale,founder} = profile;
 const ticket = {id:ticketId, issue:'lostAuthenticator', subject:guestSupportLabels[locale].lostAuthenticator, status:'open', revision:3,
   requester:{role:'guest',fullName:null,userId:null},assignee:{userId:'founder',role:'admin',staffRevision:1,membershipRevision:1}};
 return <NextIntlClientProvider locale={locale} messages={null} timeZone="UTC"><main className="general-support">
  <header><b>Jambo Finance</b><span>{founder?'Staff':'Support'}</span></header>
  <div className="context"><small>{founder?'Support request':'Account access'}</small><h1>{ticket.subject}</h1></div>
  {founder?<FounderRecoveryPanel ticket={ticket} binding={admin} locale={locale} disabled={false}/>:
   <GuestRecoveryPanel ticket={ticket} binding={guest} locale={locale} disabled={false}/>}
 </main></NextIntlClientProvider>
}`);
    await writeFile(join(appDirectory, 'options.css'), `
body {padding:0 1.5rem 2rem;background:var(--background);color:var(--foreground)}
main.general-support {display:grid;grid-template-columns:minmax(0,1fr);max-width:38rem;margin:auto;gap:1.5rem}
main header {display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--border);padding-block:1.25rem}
header b {font-size:1.25rem;letter-spacing:-.025em}
main header span, .context small {color:var(--muted-foreground);font-size:.9375rem}
main.general-support h1 {font-size:1.5rem;max-width:30ch;margin-top:.375rem;font-weight:550}
main .support-recovery-pair svg {visibility:hidden}
.support-recovery-pair {position:relative}
.support-recovery-pair::before {content:'QR preview';box-sizing:border-box;position:absolute;left:0;top:0;
 display:grid;place-items:center;height:184px;width:184px;color:#2e2443;
 background:repeating-linear-gradient(135deg,#e4dfef 0 3px,#f8f6ff 3px 7px);border:10px solid white;border-radius:10px;font-weight:600}
body.compare {background:#f7f5fb;color:#211b2c}
body.compare .context {display:none}
body.compare main header {border:none}
body.compare main header span {color:#53288b}
body.compare .support-recovery {background:white;padding:1.75rem;gap:1.25rem;border:0;box-shadow:0 12px 40px #280d4c0a;border-radius:1.375rem}
body.compare .support-recovery h3 {font-size:1.7rem;letter-spacing:-.025em;max-width:21ch;line-height:1.16}
body.compare .support-recovery form {gap:1.25rem}
body.compare .support-recovery-context {border-radius:.5rem;background:#f0ebf7;justify-self:start;padding:.25rem .7rem}
body.compare .support-check {padding:1rem;border:0;border-radius:.75rem;background:#f5f2fa}
body.compare .support-recovery button[type=submit] {border-radius:2rem}
body.compare .support-recovery-pair {background:#f5f2fa;padding:1rem;border-radius:.75rem}
body.compare .support-recovery-pair::before {left:1rem;top:1rem}
@media(max-width:400px){body{padding-inline:.75rem}}
`);
  }
  async function onReady({ publicOrigin, child }) {
    const browser = await Browser.launch();
    try {
      for (const locale of ['en', 'sw']) for (const width of [560, 390, 320, 768, 1024, 1440]) for (const role of ['founder', 'requester']) {
        const page = await browser.newPage({ width, height: width === 560 ? 989 : 844 });
        await page.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
        const commands = [];
        const off = browser.on(page.sessionId, 'Fetch.requestPaused', async event => {
          const url = new URL(event.request.url);
          const requestId = event.requestId;
          if (url.origin !== publicOrigin) {
            results.external++;
            return page.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
          }
          if (!url.pathname.startsWith('/api/')) return page.send('Fetch.continueRequest', { requestId });
          assert.equal(url.pathname, '/api/general-support/account-recovery');
          const input = JSON.parse(event.request.postData);
          assert.equal(input.locale, locale);
          commands.push(input.action);
          if (input.action === 'approve') assert.equal(input.verifiedIndependently, true);
          const body = input.action === 'begin'
            ? {state:'setup',attemptId:randomUUID(),totpURI:'otpauth://totp/Example?secret=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              expiresAt:new Date(Date.now()+9*60_000).toISOString()}
            : {state:input.action === 'confirm' ? 'completed':'approved'};
          await page.send('Fetch.fulfillRequest', { requestId, responseCode:200,
            responseHeaders:[{name:'content-type',value:'application/json'}],body:Buffer.from(JSON.stringify(body)).toString('base64') });
        });
        async function wait(selector) {
          const end = Date.now()+15000;
          while (Date.now()<end) {
            if (await page.eval(s => !!document.querySelector(s), selector)) return;
            await delay(50);
          }
          throw new Error('Missing '+selector+' on '+role+' '+JSON.stringify(page.consoleErrors).slice(0,300));
        }
        async function capture(name) {
          assert.equal(await page.eval(() => document.documentElement.scrollWidth <= innerWidth), true);
          await page.eval(async () => { await document.fonts.ready; });
          const { overflow } = await page.eval(supportGeometry);
          assert.deepEqual(overflow, [], [role, name, locale, width].join('-'));
          if (locale !== 'en' || width !== 560) return;
          for (const style of ['a','b']) {
            await page.eval(async option => {
              document.body.classList.toggle('compare', option==='b');
              document.documentElement.dataset.theme = option==='b'?'light':'dark';
              await document.fonts.ready;
            }, style);
            await delay(200);
            await page.screenshot({ path: join(output,name+'-'+style+'.png'),format:'png',fullPage:true });
          }
        }
        try {
          await page.goto(publicOrigin+'/?language='+locale+(role==='founder'?'&founder':''), {timeoutMs:60000,settleMs:200});
          await wait('.support-recovery button');
          if (role==='founder') {
            assert.equal(await page.eval(()=>document.querySelector('button[type=submit]').disabled),true);
            await capture('review');
            await page.eval(() => document.querySelector('.support-recovery-evidence > summary').click());
            await wait('.support-recovery-evidence[open]');
            const samples=await page.eval(async()=>{
              const times=[], box=document.querySelector('input[type=checkbox]'), action=document.querySelector('button[type=submit]');
              for(let i=0;i<20;i++) {
                const start=window.performance.now();box.click();
                await new Promise(resolve=>window.requestAnimationFrame(()=>window.requestAnimationFrame(resolve)));
                if(action.disabled===box.checked) throw new Error('Confirmation unavailable');
                times.push(window.performance.now()-start);
              }
              box.click();
              return times;
            });
            results.profiles.push({locale,width,count:samples.length,p95:samples.sort((a,b)=>a-b)[18],action:'check and uncheck to next paint'});
            await page.eval(()=>document.querySelector('button[type=submit]').click());
            await wait('.support-recovery:not(:has(form)) [role=status]');
            assert.deepEqual(commands,['approve']);
          } else {
            await capture('request');
            await page.eval(()=>document.querySelector('.support-recovery button').click());
            await wait('input[name=password]');
            await capture('password');
            await page.eval(()=>{ const field=document.querySelector('input[name=password]');field.value='fictional';field.form.requestSubmit(); });
            await wait('input[name=code]');
            await capture('authenticator');
            await page.eval(()=>{const field=document.querySelector('input[name=code]');field.value='000000';field.form.requestSubmit();});
            await wait('.support-recovery a[href$="/sign-in"]');
            await capture('confirmed');
            assert.deepEqual(commands,['status','begin','confirm']);
          }
          results.requests+=commands.length;
          assert.deepEqual(page.consoleErrors, []);
        } finally { off(); await page.close(); }
      }
    } finally { await browser.close(); child.kill('SIGTERM'); }
  }
  await startWorkspaceHost({fixtureFile,prepare,onReady});
  assert.equal(results.external,0);
  await writeFile(join(output,'review.json'),JSON.stringify(results,null,2)+'\n');
  process.stdout.write(output+'\n'+JSON.stringify(results)+'\n');
}
