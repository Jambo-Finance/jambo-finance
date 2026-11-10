/* global document, Event, localStorage, sessionStorage, location, BroadcastChannel, innerWidth, getComputedStyle */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { Browser } from '../../../../docs/skills/taste/skills/taste-skill/scripts/lib/cdp.mjs';
import { startWorkspaceHost } from './workspace-host.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const root = path.resolve(app, '../..');
const fixtureFile = fileURLToPath(new URL('./general-support-guest-fixture.tsx', import.meta.url));
const output = path.join(root, 'docs/output/general-support-foundation-2026-11-08/g1c-guest-browser');
const { AbortSignal, Buffer, fetch } = globalThis;
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const identifier = number => `cccccccc-cccc-4ccc-8ccc-${String(number).padStart(12, '0')}`;
const catalog = Object.fromEntries(await Promise.all(['en', 'sw'].map(async locale => [locale,
  JSON.parse(await readFile(path.join(app, `message-catalogs/general-support/guest/${locale}.json`), 'utf8'))])));
const sourceFolders = ['src/features/general-support', 'src/components/public', 'src/components/controls', 'src/components/branding',
  'src/components/navigation', 'src/components/theme', 'src/localization', 'message-catalogs/general-support/guest', 'message-catalogs/general-support/entry'];
async function hashes() {
  const names = ['src/app/globals.css', 'message-catalogs/en.json', 'message-catalogs/sw.json',
    'tests/browser/general-support-guest-render.mjs', 'tests/browser/general-support-guest-fixture.tsx', 'tests/browser/workspace-host.mjs',
    'src/app/[locale]/(public)/support/page.tsx', 'src/app/[locale]/(public)/support/[ticketId]/page.tsx',
    'src/features/authentication/route-content.tsx', 'src/features/authentication/layout.css', 'src/features/authentication/screens.css'];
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
    created: initial === 'ticket', nonce: false, wrong: 0, nextWrite: 'normal', failRead: false, readGate: null };
  const calls = [], bodies = [], receipts = new Map();
  const ticket = { id, subject: 'I need help opening account settings', status: 'open', revision: 1,
    requester: { fullName: null, role: 'guest' }, assignee: null, createdAt: date(-120000), updatedAt: date(-60000), resolvedAt: null };
  const messages = [{ id: identifier(10), number: '1', body: 'The account settings page did not load. What can I try?',
    author: { fullName: null, role: 'guest' }, createdAt: date(-120000) },
  { id: identifier(11), number: '2', body: 'Please refresh the page and open Account again.',
    author: { fullName: 'Asha Example', role: 'staff' }, createdAt: date(-60000) }];
  const status = () => ({ scope: 'general-support-guest', state: state.binding ? 'active' : state.challenge ? 'challenge' : 'required', serverNow: date(0),
    binding: clone(state.binding), challenge: clone(state.challenge), ticketCreated: !!state.binding && state.created });
  async function handle(request) {
    const url = new URL(request.url);
    if (url.pathname !== '/api/general-support/guest') return { value: { code: 'FIXTURE_CLOSED' }, status: 503 };
    const envelope = JSON.parse(request.postData), input = envelope.input, operation = envelope.operation;
    calls.push({ operation, input: clone(input), locale: request.headers['x-jambo-finance-locale'] ?? request.headers['X-Jambo-Finance-Locale'] });
    const reply = data => ({ value: { data }, status: 200 });
    const fail = (code, status = 503) => ({ value: { code }, status });
    if (operation === 'status') {
      if (state.binding && Date.parse(state.binding.expiresAt) <= Date.now()) { state.binding = null; state.challenge = null; }
      state.nonce = true; return reply(status());
    }
    if (operation === 'read') {
      if (!state.binding || input.ticketId !== state.binding.ticketId || !state.created) return fail('GENERAL_GUEST_ACCESS_REQUIRED', 403);
      if (state.failRead) { state.failRead = false; return fail('GENERAL_GUEST_UNAVAILABLE'); }
      const remaining = messages.filter(message => BigInt(message.number) > BigInt(input.after ?? '0'));
      const page = remaining.slice(0, input.limit ?? 25);
      const captured = { ...status(), ticket: clone(ticket), messages: clone(page), nextAfter: remaining.length > page.length ? page.at(-1).number : null };
      if (state.readGate) { state.readGate.entered.resolve(); await state.readGate.promise; }
      return reply(captured);
    }
    bodies.push(request.postData);
    const fingerprint = JSON.stringify(envelope), previous = receipts.get(input.requestId);
    if (previous) return previous.fingerprint === fingerprint ? previous.result : fail('REQUEST_KEY_REUSED', 409);
    if (operation === 'challenge') {
      if (!state.nonce) return fail('GENERAL_GUEST_BROWSER_REQUIRED', 403);
      if (state.binding) return fail('GENERAL_GUEST_CONTEXT_CHANGED', 409);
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
    if (operation === 'create') { state.created = true; ticket.subject = input.subject; messages.length = 0; ticket.revision = 1; }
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
async function waitFor(page, fn, argument, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await page.eval(fn, argument)) return; await delay(50); }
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
async function visibility(page, hidden) {
  await page.eval(hidden => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => hidden ? 'hidden' : 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}
async function run({ publicOrigin, child, temporaryDirectory }) {
  await mkdir(output, { recursive: true }); const before = await hashes();
  const receipt = { scope: 'Actual public guest route/chrome/controller/client with synthetic HTTP DTOs only.',
    limits: ['No real cookie/proof, native Auth, SES delivery, retained data, provider or deployment.',
      'Visibility changes and shorter remaining-access DTOs are synthetic. Text entry, clicks and Tab keys use browser CDP.',
      'The sign-in help entry is rendered alone with actual Intl/Link and Auth styles; no native sign-in form/provider/ceremony is exercised.',
      'No native-language, screen-reader, physical-device or performance acceptance.'], node: process.version,
    startedAt: new Date().toISOString(), sourceHashes: before, screenshots: [], entryChecks: [], flows: [], expectedCancellations: [], errors: [], externalRequests: [],
    resources: { publicOrigin, temporaryDirectory, serverPid: child.pid, browserPid: null, browserProfile: null, browserProfileRemoved: false } };
  let browser;
  async function scenario(initial = 'required', theme = 'light', width = 1440, height = 900) {
    const model = backend(initial), page = await browser.newPage({ width, height });
    const outstanding = new Set(), canceled = new Set(); let closing = false;
    await page.send('Network.enable');
    const stopNetwork = browser.on(page.sessionId, 'Network.loadingFailed', event => { if (event.canceled) canceled.add(event.requestId); });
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
    return { model, page, async goto(url) { await page.goto(publicOrigin + url, { settleMs: 100 }); await page.send('Page.bringToFront'); },
      async close() { closing = true; stopFetch(); model.state.readGate?.resolve(); model.state.readGate = null;
        await page.send('Fetch.disable'); await Promise.allSettled([...outstanding]); receipt.errors.push(...page.consoleErrors.map(message => ({ kind: 'page', message })));
        await page.close(); stopNetwork(); } };
  }
  try {
    const deadline = Date.now() + 60000;
    for (;;) {
      try { if ((await fetch(publicOrigin + '/en/support', { signal: AbortSignal.timeout(2000) })).ok) break; } catch { /* Owned server compile only. */ }
      if (Date.now() >= deadline) throw new Error('Owned guest fixture did not become ready.'); await delay(100);
    }
    const authBefore = await readFile(path.join(root, 'docs/output/general-support-foundation-2026-11-08/g1c-before/apps/web/src/features/authentication/route-content.tsx'), 'utf8');
    const authAfter = await readFile(path.join(app, 'src/features/authentication/route-content.tsx'), 'utf8');
    const reverseEntry = authAfter
      .replace("import { GeneralSupportSignInEntry } from '@/features/general-support/sign-in-entry';\n", '')
      .replace("}) {\n  const pathname = usePathname();\n  return <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{", "}) {\n  return <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{")
      .replace("    {pathname === '/sign-in' && <GeneralSupportSignInEntry locale={locale} />}\n", '');
    assert.equal(reverseEntry, authBefore, 'Auth route integration is limited to the three selected entry additions.');
    receipt.entryIntegration = { limitedToExpectedDelta: true,
      beforeHash: createHash('sha256').update(authBefore).digest('hex'), afterHash: createHash('sha256').update(authAfter).digest('hex'),
      scope: 'Presentational entry on exact /sign-in only; no Auth form, provider, store or dialog edits.' };
    browser = await Browser.launch(); receipt.resources.browserPid = browser.proc.pid; receipt.resources.browserProfile = browser.dir;
    for (const locale of ['en', 'sw']) {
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
        for (const type of ['keyDown', 'keyUp']) await entry.page.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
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
    if (!process.argv.includes('--flows-only')) for (const locale of ['en', 'sw']) for (const theme of ['light', 'dark']) {
      for (const [width, height] of [[320,740], [768,1024], [1440,900]]) for (const screen of ['required', 'challenge', 'compose', 'ticket']) {
        const current = await scenario(screen, theme, width, height);
        try {
          await current.goto(`/${locale}/support${screen === 'ticket' ? '/' + id : ''}`);
          await waitFor(current.page, screen => document.querySelector('[data-guest-support-phase]')?.getAttribute('data-guest-support-phase') === screen, screen);
          await current.page.eval(async () => { await document.fonts.ready; await Promise.all([...document.images].map(image => image.decode().catch(() => {}))); });
          const metrics = await current.page.eval(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
            theme: document.documentElement.dataset.theme, lang: document.documentElement.lang, title: document.title,
            phase: document.querySelector('[data-guest-support-phase]')?.getAttribute('data-guest-support-phase'),
            robots: document.querySelector('meta[name="robots"]')?.content, heading: document.querySelector('main h1')?.textContent,
            privateStorage: [localStorage, sessionStorage].some(storage => Object.keys(storage).some(key =>
              /guest@example.invalid|123456|The account settings|aaaaaaaa-aaaa-4aaa|cccccccc-cccc-4ccc/.test(storage.getItem(key) ?? ''))) }));
          assert.ok(metrics.scrollWidth <= width + 1, JSON.stringify(metrics)); assert.equal(metrics.theme, theme);
          assert.equal(metrics.lang, locale === 'sw' ? 'sw-TZ' : 'en'); assert.equal(metrics.privateStorage, false); assert.equal(metrics.phase, screen);
          assert.equal(metrics.title, catalog[locale].Metadata.title); assert.match(metrics.robots, /noindex/);
          const filename = `guest-${screen}-${locale}-${theme}-${width}.png`;
          await current.page.screenshot({ path: path.join(output, filename), format: 'png', fullPage: true }); receipt.screenshots.push({ filename, locale, theme, width, height, ...metrics });
        } finally { await current.close(); }
      }
    }
    if (!process.argv.includes('--screens-only')) {
      const created = await scenario('required', 'light', 390, 844);
      try {
        await created.goto('/en/support'); await waitFor(created.page, () => !!document.querySelector('form[name="general-support-guest-contact"]'));
        await type(created.page, 'input[name="email"]', 'guest@example.invalid'); await clickText(created.page, catalog.en.sendCode);
        await waitFor(created.page, () => document.activeElement?.matches('input[name="code"]'));
        assert.equal(await created.page.eval(text => [...document.querySelectorAll('button')].find(node => node.textContent.trim() === text)?.disabled, catalog.en.resend), true);
        await type(created.page, 'input[name="code"]', '000000'); await clickText(created.page, catalog.en.verify);
        await waitFor(created.page, text => document.body.innerText.includes(text), catalog.en.codeInvalid);
        await type(created.page, 'input[name="code"]', '123456'); await clickText(created.page, catalog.en.verify);
        await waitFor(created.page, () => !!document.querySelector('form[name="general-support-guest-create"]'));
        await type(created.page, 'input[name="subject"]', 'A guest account question');
        await type(created.page, 'form[name="general-support-guest-create"] textarea', 'Please help me open account settings.');
        created.model.state.nextWrite = 'commit-unconfirmed'; await clickText(created.page, catalog.en.sendRequest);
        await waitFor(created.page, text => document.activeElement?.textContent.trim() === text, catalog.en.retry);
        const before = created.model.bodies.filter(body => JSON.parse(body).operation === 'create');
        assert.equal(before.length, 1); assert.equal(await created.page.eval(() => document.querySelector('input[name="subject"]').disabled), true);
        await clickText(created.page, catalog.en.retry);
        await waitFor(created.page, () => location.pathname.endsWith('/' + 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') && !!document.querySelector('form[name="general-support-guest-reply"]'));
        const attempts = created.model.bodies.filter(body => JSON.parse(body).operation === 'create'); assert.deepEqual(attempts, [attempts[0], attempts[0]]);
        await type(created.page, 'form[name="general-support-guest-reply"] textarea', 'Thank you for checking.'); await clickText(created.page, catalog.en.sendReply);
        await waitFor(created.page, () => document.body.innerText.includes('Thank you for checking.') && document.activeElement?.matches('[data-guest-focus="composer"]'));
        created.model.ticket.status = 'resolved'; created.model.ticket.resolvedAt = new Date().toISOString();
        await clickText(created.page, catalog.en.refresh); await waitFor(created.page, text => document.body.innerText.includes(text), catalog.en.resolvedHint);
        await type(created.page, 'form[name="general-support-guest-reply"] textarea', 'A reply while resolved.'); await clickText(created.page, catalog.en.sendReply);
        await waitFor(created.page, () => document.body.innerText.includes('A reply while resolved.')); assert.equal(created.model.ticket.status, 'resolved');
        await clickText(created.page, catalog.en.reopen); await waitFor(created.page, () => !document.body.innerText.includes('This request is resolved.'));
        assert.equal(created.model.ticket.status, 'open'); receipt.flows.push({ name: 'contact code, wrong-code recovery, cooldown, new guest request, exact uncertain create retry, reply and explicit reopen' });
      } finally { await created.close(); }
      const exhausted = await scenario();
      try {
        await exhausted.goto('/en/support'); await waitFor(exhausted.page, () => !!document.querySelector('input[name="email"]'));
        await type(exhausted.page, 'input[name="email"]', 'guest@example.invalid'); await clickText(exhausted.page, catalog.en.sendCode);
        await waitFor(exhausted.page, () => { const field = document.querySelector('input[name="code"]'); return field && !field.disabled; });
        for (let attempt = 0; attempt < 5; attempt++) { await type(exhausted.page, 'input[name="code"]', '000000'); await clickText(exhausted.page, catalog.en.verify);
          await waitFor(exhausted.page, text => document.body.innerText.includes(text), attempt === 4 ? catalog.en.attemptsExhausted : catalog.en.codeInvalid); }
        assert.equal(await exhausted.page.eval(() => document.querySelector('input[name="code"]').disabled), true);
        await clickText(exhausted.page, catalog.en.changeContact); await waitFor(exhausted.page, () => !!document.querySelector('input[name="email"]'));
        assert.equal(exhausted.model.state.nonce, true); assert.equal(exhausted.model.calls.filter(call => call.operation === 'verify').length, 5);
        receipt.flows.push({ name: 'five rejected codes block verification; explicit close changes contact and bootstraps a fresh anonymous browser' });
      } finally { await exhausted.close(); }
      const expiry = await scenario('ticket');
      try {
        await expiry.goto('/en/support/' + id); await waitFor(expiry.page, () => !!document.querySelector('form[name="general-support-guest-reply"]'));
        expiry.model.state.binding.expiresAt = new Date(Date.now() + 1200).toISOString(); await clickText(expiry.page, catalog.en.refresh);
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
      const hidden = await scenario('ticket');
      try {
        await hidden.goto('/en/support/' + id); await waitFor(hidden.page, () => !!document.querySelector('form[name="general-support-guest-reply"]'));
        await visibility(hidden.page, true); assert.equal(await hidden.page.eval(() => document.body.innerText.includes('The account settings page did not load.')), false);
        const entered = deferred(), gate = { ...deferred(), entered }; hidden.model.state.readGate = gate;
        await visibility(hidden.page, false); await entered.promise;
        assert.equal(await hidden.page.eval(() => !!document.querySelector('form[name="general-support-guest-reply"]')), false);
        hidden.model.state.binding = { ...hidden.model.state.binding, ticketId: otherId, revision: 2 };
        await hidden.page.eval(() => { const channel = new BroadcastChannel('jambo-finance.general-support-guest-context'); channel.postMessage({ type: 'changed' }); channel.close(); });
        await waitFor(hidden.page, text => document.body.innerText.includes(text), catalog.en.bindingChanged);
        hidden.model.state.readGate = null; gate.resolve(); await clickText(hidden.page, catalog.en.checkCurrent);
        await waitFor(hidden.page, text => document.body.innerText.includes(text), catalog.en.mismatch);
        assert.equal(await hidden.page.eval(() => !!document.querySelector('form[name="general-support-guest-reply"]')), false);
        receipt.flows.push({ name: 'hidden-tab conceal, held status/read restoration and a generic cross-tab proof-change signal reject late old-scope content' });
      } finally { await hidden.close(); }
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
        for (const type of ['keyDown', 'keyUp']) await saved.page.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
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
if (!process.argv.includes('--run')) process.stdout.write('Guest support browser source prepared; no Next or Chrome process started.\n');
else await startWorkspaceHost({ fixtureFile, hostname: 'localhost', prepare, onReady: run });
