/* global document, Event, getComputedStyle, innerHeight, innerWidth, localStorage, location, sessionStorage, window */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { Browser, Page } from '../../../../docs/skills/taste/skills/taste-skill/scripts/lib/cdp.mjs';
import { startWorkspaceHost } from './workspace-host.mjs';

const { AbortSignal, Buffer, fetch } = globalThis;
const app = fileURLToPath(new URL('../../', import.meta.url)), repository = path.resolve(app, '../..');
const fixtureFile = fileURLToPath(new URL('./auth-session-fixture.tsx', import.meta.url));
const output = path.join(repository, 'docs/output/client-account-c1-2026-11-09');
const runId = new Date().toISOString().replace(/[^0-9TZ]/g, '');
const toastOnly = process.argv.includes('--toast-only');
const modalOnly = process.argv.includes('--modal-only');
const accessLayout = process.argv.includes('--access-layout');
const id = '11111111-1111-4111-8111-111111111111', freshId = '44444444-4444-4444-8444-444444444444', revision = '22222222-2222-4222-8222-222222222222';
const batch = '33333333-3333-4333-8333-333333333333';
const email = 'synthetic-browser@example.invalid', password = 'Synthetic-Browser-Only-Password-18!';
const catalogs = {};
for (const locale of ['en', 'sw']) catalogs[locale] = JSON.parse(await readFile(path.join(app, `message-catalogs/notifications/${locale}.json`), 'utf8'));
const reauthenticationCatalogs = {}, signInCatalogs = {};
for (const locale of ['en', 'sw']) {
  reauthenticationCatalogs[locale] = JSON.parse(await readFile(path.join(app, `message-catalogs/authentication/shared/${locale}.json`), 'utf8')).Reauthentication;
  signInCatalogs[locale] = JSON.parse(await readFile(path.join(app, `message-catalogs/authentication/sign-in/${locale}.json`), 'utf8'));
}

async function hashes() {
  const names = ['src/app/globals.css', 'src/fonts/outfit-variable.woff2', 'message-catalogs/en.json', 'message-catalogs/sw.json',
    'tests/browser/auth-session-browser.mjs', 'tests/browser/auth-session-fixture.tsx', 'tests/browser/workspace-host.mjs'];
  for (const folder of ['src/features/authentication', 'src/features/client-account', 'src/features/client-dashboard', 'src/features/account-settings', 'src/features/staff-session',
    'src/features/notifications', 'src/components/feedback', 'src/components/controls', 'src/components/theme', 'src/components/navigation',
    'src/components/branding', 'src/localization', 'message-catalogs/authentication', 'message-catalogs/account', 'message-catalogs/notifications']) {
    for (const name of await readdir(path.join(app, folder), { recursive: true })) if (/\.(tsx?|json|css)$/.test(name)) names.push(path.join(folder, name));
  }
  return Object.fromEntries(await Promise.all(names.map(async name => [name, createHash('sha256').update(await readFile(path.join(app, name))).digest('hex')])));
}

async function prepare({ temporaryDirectory, appDirectory, publicOrigin }) {
  const source = name => JSON.stringify(path.join(app, 'src', name)), fixture = JSON.stringify(fixtureFile);
  await symlink(path.join(app, 'public'), path.join(temporaryDirectory, 'public'), 'dir');
  await rm(path.join(appDirectory, 'layout.tsx')); await rm(path.join(appDirectory, 'page.tsx'));
  const localeRoot = path.join(appDirectory, '[locale]'); await mkdir(localeRoot);
  await writeFile(path.join(localeRoot, 'layout.tsx'), `import type {ReactNode} from 'react';
import localFont from 'next/font/local'; import '../review.css';
import {AuthSessionRoot} from ${fixture}; import {getNotificationMessages} from ${source('features/notifications/messages')};
const outfit=localFont({src:'../outfit.woff2',weight:'100 900',style:'normal',display:'swap',variable:'--font-jambo-finance-sans'});
export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:'en'|'sw'}>}){
 const {locale}=await params; return <html lang={locale==='sw'?'sw-TZ':'en'} className={outfit.variable} suppressHydrationWarning><body>
 <AuthSessionRoot locale={locale} notifications={await getNotificationMessages(locale)}>{children}</AuthSessionRoot></body></html>;}
`);
  const client = path.join(localeRoot, '(client)'), account = path.join(client, 'account');
  await mkdir(path.join(account, 'intake'), { recursive: true });
  await mkdir(path.join(client, 'dashboard'));
  await writeFile(path.join(client, 'layout.tsx'), `import type {ReactNode} from 'react'; import {AuthSessionAccount} from ${fixture};
import {getAuthenticationMessages} from ${source('features/authentication/messages')};
export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:'en'|'sw'}>}){
 const {locale}=await params;return <AuthSessionAccount locale={locale} origin=${JSON.stringify(publicOrigin)} messages={await getAuthenticationMessages(locale)}>{children}</AuthSessionAccount>;}
`);
  await writeFile(path.join(account, 'page.tsx'), `export {ClientAccountHome as default} from ${source('features/client-account/home')};\n`);
  await writeFile(path.join(client, 'dashboard', 'page.tsx'), `export {ClientDashboard as default} from ${source('features/client-dashboard/dashboard')};\n`);
  await writeFile(path.join(account, 'intake', 'page.tsx'), `export {ClientIntakePage as default} from ${source('features/client-account/intake-page')};\n`);
  const authentication = path.join(localeRoot, '(authentication)'); await mkdir(authentication);
  await writeFile(path.join(authentication, 'layout.tsx'), `import {Suspense,type ReactNode} from 'react'; import {AuthSessionAuthentication} from ${fixture};
import {getNotificationMessages} from ${source('features/notifications/messages')};
export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:'en'|'sw'}>}){
 const {locale}=await params;return <Suspense><AuthSessionAuthentication locale={locale} origin=${JSON.stringify(publicOrigin)} notifications={await getNotificationMessages(locale)}>{children}</AuthSessionAuthentication></Suspense>;}
`);
  for (const destination of ['sign-in', 'challenge', 'register', 'verify-email', 'setup-authenticator', 'recovery-codes', 'setup-passkey', 'setup-complete']) {
    const folder = path.join(authentication, destination); await mkdir(folder);
    await writeFile(path.join(folder, 'page.tsx'), `import {AuthenticationRouteContent} from ${source('features/authentication/route-content')};
import {getAuthenticationMessages} from ${source('features/authentication/messages')};
export default async function Page({params}:{params:Promise<{locale:'en'|'sw'}>}){const {locale}=await params;return <AuthenticationRouteContent locale={locale} messages={await getAuthenticationMessages(locale)}/>;}
`);
  }
  const review = path.join(localeRoot, 'toast-review'); await mkdir(review);
  await writeFile(path.join(review, 'page.tsx'), `import {ToastInteractionFixture} from ${fixture};import {getNotificationMessages} from ${source('features/notifications/messages')};
export default async function Page({params}:{params:Promise<{locale:'en'|'sw'}>}){const {locale}=await params;return <ToastInteractionFixture notifications={await getNotificationMessages(locale)}/>;}
`);
  await writeFile(path.join(appDirectory, 'review.css'), await readFile(path.join(appDirectory, 'review.css'), 'utf8')
    + ['client-account', 'client-dashboard', 'account-settings', 'notifications'].map(folder => `\n@source ${JSON.stringify(path.join(app, 'src/features', folder))};`).join('')
    + `\n@source ${JSON.stringify(path.join(app, 'src/components/feedback'))};\n`);
}

function backend({ native = 'old', access = 'active', policy = 'client', setupPending = false } = {}) {
  const state = { native, access, policy, lastActivity: Date.now(), pendingChallenge: false, capturedCode: '123456', setupGate: null };
  const calls = [];
  const setup = () => state.native === 'signed-out' || state.native === 'challenge' ? { state: 'signed-out' } : {
    state: 'authenticated', account: { id: 'synthetic-account', email, emailVerified: true },
    session: { id: state.native === 'fresh' ? 'synthetic-fresh-session' : 'synthetic-old-session', factorMethod: 'totp' },
    authenticator: setupPending ? 'pending' : 'verified', recoveryCodesVersion: batch,
    recoveryCodesAcknowledgedVersion: setupPending ? null : batch, hasPasskey: false, setupComplete: !setupPending,
  };
  function sessionPolicy() {
    if (state.native === 'signed-out' || state.native === 'challenge') return { state: 'signed-out', policy: state.policy, reason: 'SESSION_REQUIRED',
      signInId: null, revision: null, serverNow: null, warningAt: null, idleExpiresAt: null, absoluteExpiresAt: null };
    const absolute = state.access === 'absolute', locked = state.access === 'idle' || state.access === 'manual';
    const now = Date.now(), idle = now + (state.policy === 'admin' ? 1_800_000 : state.policy === 'staff' ? 300_000 : 900_000);
    return { state: absolute ? 'reauthentication-required' : locked ? 'locked' : 'active', policy: state.policy,
      reason: absolute ? 'SESSION_ABSOLUTE_EXPIRED' : state.access === 'idle' ? 'SESSION_IDLE_EXPIRED' : locked ? 'SESSION_LOCKED' : null,
      signInId: state.native === 'fresh' ? freshId : id, revision, serverNow: new Date(now).toISOString(), warningAt: new Date(idle - 60_000).toISOString(),
      idleExpiresAt: new Date(idle).toISOString(), absoluteExpiresAt: new Date(absolute ? now - 1 : now + 28_800_000).toISOString() };
  }
  async function handle(request) {
    const pathname = new URL(request.url).pathname, input = request.postData ? JSON.parse(request.postData) : null;
    calls.push({ pathname, method: request.method, operation: input?.operation ?? null });
    const reply = (value, status = 200) => ({ value, status });
    if (pathname === '/api/onboarding/status') {
      if (state.setupGate) await state.setupGate;
      return reply(setup());
    }
    if (pathname === '/api/account/session/status') return state.access === 'network' ? { fail: true } : reply(sessionPolicy());
    if (pathname === '/api/account/session/activity') return reply(sessionPolicy());
    if (pathname === '/api/account/session/lock') { state.access = 'manual'; return reply(sessionPolicy()); }
    if (pathname === '/api/auth/sign-in/email') {
      assert.equal(input.email, email); assert.equal(input.password, password);
      state.pendingChallenge = true; state.native = 'challenge'; return reply({ twoFactorRedirect: true });
    }
    if (pathname === '/api/auth/two-factor/verify-totp') {
      assert(state.pendingChallenge); assert.equal(input.code, state.capturedCode); assert.equal(input.trustDevice, false);
      state.pendingChallenge = false; state.native = 'fresh'; state.access = 'active'; return reply({ status: true });
    }
    if (pathname === '/api/auth/sign-out') { state.native = 'signed-out'; return reply({ success: true }); }
    if (pathname === '/api/auth/passkey/generate-authenticate-options') return reply({ code: 'PASSKEY_NOT_FOUND' }, 401);
    if (pathname === '/api/auth/get-session') return reply(state.native === 'signed-out' ? null : { user: setup().account, session: setup().session });
    if (sessionPolicy().state !== 'active') return reply({ code: 'SESSION_REQUIRED' }, 401);
    const profile = { viewer: { userId: 'synthetic-account', sessionId: setup().session.id },
      account: { id: 'synthetic-account', name: 'Amina Example', email, emailVerified: true },
      security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: false }, session: sessionPolicy() };
    if (pathname === '/api/account/profile') return reply(profile);
    if (pathname === '/api/account/dashboard') return reply({ session: profile.session, profile, staffAccess: false,
      drafts: { viewerUserId: profile.viewer.userId, drafts: [] } });
    if (pathname === '/api/account/intake' && input.operation === 'list') return reply({ data: { viewerUserId: 'synthetic-account', drafts: [] } });
    return reply({ code: 'SYNTHETIC_FIXTURE_CLOSED' }, 503);
  }
  return { state, calls, handle };
}

async function waitFor(page, predicate, argument, timeout = 15_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) { if (await page.eval(predicate, argument)) return; await delay(50); }
  throw new Error('Synthetic browser condition timed out: ' + predicate.toString().slice(0, 110));
}
async function click(page, selector) {
  const box = await page.eval(selector => {
    const node = document.querySelector(selector); if (!node || node.disabled) return null;
    node.scrollIntoView({ block: 'center' }); const r = node.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, selector);
  assert(box, 'Visible enabled control: ' + selector);
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...box });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...box });
}
async function type(page, selector, value) { await click(page, selector); await page.send('Input.insertText', { text: value }); }
async function refocus(page) {
  await page.eval(() => {
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
  });
}
async function clickText(page, selector, text) {
  const box = await page.eval(({ selector, text }) => {
    const node = [...document.querySelectorAll(selector)].find(node => node.textContent?.trim() === text);
    if (!node || node.disabled) return null;
    node.scrollIntoView({ block: 'center' }); const r = node.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, { selector, text });
  assert(box, 'Visible enabled text control: ' + text);
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...box });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...box });
}
async function key(page, key, code, virtualKey) {
  await page.send('Input.dispatchKeyEvent', { type: key === 'Enter' ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: virtualKey,
    ...(key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {}) });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: virtualKey });
}

async function run({ publicOrigin, child }) {
  await mkdir(output, { recursive: true });
  const before = await hashes();
  const receipt = { status: 'running', runId, mode: toastOnly ? 'toast-only' : modalOnly ? 'modal-only' : 'complete', startedAt: new Date().toISOString(), node: process.version,
    scope: 'Actual ToastProvider, routed Auth/client/store and ClientAccountFrame; only browser HTTP boundaries substituted by declared synthetic DTOs.',
    limits: ['No native Auth backend, database, owner account, mail, provider, retained configuration or physical-device ceremony.',
      'Password/TOTP values are synthetic fixture inputs; HTTP success is not cryptographic/backend authentication proof.',
      'Auth layout chrome uses saved classes plus actual header/slideshow; its server-only translation adapter is outside this client fixture.',
      'Window focus events are explicitly synthetic; keyboard/click actions use CDP. Assistive technology and native Swahili review remain separate.'],
    sourceHashes: before, screenshots: [], flows: [], errors: [], externalRequests: [] };
  let browser;
  async function scenario({ locale = 'en', theme = 'light', width = 768, height = 1024, reducedMotion = false, ...options } = {}) {
    const model = backend(options), page = await browser.newPage({ width, height, reducedMotion });
    const navigations = [];
    const recordNavigation = url => { if (url.startsWith(publicOrigin + '/')) navigations.push(new URL(url).pathname); };
    const stopDocument = browser.on(page.sessionId, 'Page.frameNavigated', event => { if (!event.frame.parentId) recordNavigation(event.frame.url); });
    const stopWithinDocument = browser.on(page.sessionId, 'Page.navigatedWithinDocument', event => recordNavigation(event.url));
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('jambo-finance-theme',${JSON.stringify(theme)});
window.__authSessionToastMounts=[];new MutationObserver(records=>{for(const record of records)for(const node of record.addedNodes){
if(node instanceof Element){const values=[...(node.matches('[data-sonner-toast]')?[node]:[]),...node.querySelectorAll('[data-sonner-toast]')];
for(const value of values)window.__authSessionToastMounts.push(value.dataset.testid);}}}).observe(document,{childList:true,subtree:true});` });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    const stop = browser.on(page.sessionId, 'Fetch.requestPaused', event => { void (async () => {
      const url = new URL(event.request.url);
      if (url.origin !== publicOrigin) { receipt.externalRequests.push(url.origin); await page.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }); return; }
      if (!url.pathname.startsWith('/api/')) { await page.send('Fetch.continueRequest', { requestId: event.requestId }); return; }
      const result = await model.handle(event.request);
      if (result.fail) { await page.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Failed' }); return; }
      await page.send('Fetch.fulfillRequest', { requestId: event.requestId, responseCode: result.status,
        responseHeaders: [{ name: 'content-type', value: 'application/json' }, { name: 'cache-control', value: 'private, no-store' }],
        body: Buffer.from(JSON.stringify(result.value)).toString('base64') });
    })().catch(error => receipt.errors.push({ kind: 'fixture', message: error.message })); });
    return { page, model, locale, theme, width, height, reducedMotion, navigations,
      async goto(pathname) { await page.goto(publicOrigin + pathname, { settleMs: 50 }); await page.send('Page.bringToFront'); },
      async close() { receipt.errors.push(...page.consoleErrors.map(message => ({ kind: 'page', message }))); stop(); stopDocument(); stopWithinDocument(); await page.close(); } };
  }
  async function recordScreenshot(current, label) {
    await current.page.eval(async () => { await document.fonts.ready; });
    // Sonner uses a 400 ms entrance transition before geometry is stable.
    await delay(450);
    const metrics = await current.page.eval(() => {
      const toast = document.querySelector('[data-sonner-toast]'), rect = toast?.getBoundingClientRect();
      const dialog = document.querySelector('.reauthentication-dialog'), dialogRect = dialog?.getBoundingClientRect();
      const header = document.querySelector('.authentication-header,.account-masthead');
      const headerControls = [...(header?.querySelectorAll('button,a,select,[role="button"]') ?? [])]
        .map(node => { const r = node.getBoundingClientRect(); return { tag: node.tagName, x: r.x, y: r.y, width: r.width, height: r.height }; })
        .filter(r => r.width > 0 && r.height > 0);
      const headerControlOverlap = rect ? headerControls.filter(r => r.x < rect.right && r.x + r.width > rect.left
        && r.y < rect.bottom && r.y + r.height > rect.top) : [];
      return { width: innerWidth, scrollWidth: document.documentElement.scrollWidth, theme: document.documentElement.dataset.theme,
        viewportHeight: innerHeight, headerBottom: header?.getBoundingClientRect().bottom ?? 0,
        headerControls, headerControlOverlap,
        lang: document.documentElement.lang, toast: rect && { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        dialog: dialogRect && { x: dialogRect.x, y: dialogRect.y, width: dialogRect.width, height: dialogRect.height },
        dialogActions: [...(dialog?.querySelectorAll('.reauthentication-actions button,.reauthentication-actions a') ?? [])]
          .map(node => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }),
        dialogControls: [...(dialog?.querySelectorAll('button,input') ?? [])].filter(node => {
          const r = node.getBoundingClientRect(); return r.width > 0 && r.height > 0;
        }).map(node => ({ width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height })),
        animation: toast && getComputedStyle(toast).animationName,
        controls: [...(toast?.querySelectorAll('button') ?? [])].map(node => ({ width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height })),
        privateStorage: [localStorage, sessionStorage].some(storage => Object.keys(storage).some(key => /synthetic-account|synthetic-(?:fresh|old)-session|123456/.test(storage.getItem(key) ?? ''))) };
    });
    // Save pixels/metrics even if a later geometry assertion demonstrates a defect.
    const filename = `auth-session-${runId}-${label}-${current.locale}-${current.theme}-${current.width}.png`;
    await current.page.screenshot({ path: path.join(output, filename), format: 'png', fullPage: true });
    receipt.screenshots.push({ filename, ...metrics, locale: current.locale, reducedMotion: current.reducedMotion });
    assert(metrics.scrollWidth <= current.width + 1); assert.equal(metrics.theme, current.theme); assert.equal(metrics.privateStorage, false);
    if (metrics.toast) {
      assert(metrics.toast.x >= 0); assert(metrics.toast.x + metrics.toast.width <= current.width + 1);
      assert(metrics.toast.y >= 0);
      assert.deepEqual(metrics.headerControlOverlap, [], 'Top toast must not intersect visible header/theme/locale/logo controls.');
      assert(metrics.toast.y + metrics.toast.height <= metrics.viewportHeight + 1, 'Toast stays within the visible viewport.');
    }
    for (const control of metrics.controls) { assert(control.width >= 44); assert(control.height >= 44); }
    if (current.reducedMotion && metrics.toast) assert.equal(metrics.animation, 'none');
    if (metrics.dialog) {
      assert(metrics.dialog.x >= 0); assert(metrics.dialog.x + metrics.dialog.width <= current.width + 1);
      assert(metrics.dialog.y >= 0); assert(metrics.dialog.y + metrics.dialog.height <= current.height + 1);
      for (const control of metrics.dialogControls) { assert(control.width >= 44); assert(control.height >= 44); }
      assert.equal(metrics.dialogActions.length, 2);
      for (const control of metrics.dialogActions) {
        assert(control.height >= 44); assert(control.x >= metrics.dialog.x); assert(control.y >= metrics.dialog.y);
        assert(control.x + control.width <= metrics.dialog.x + metrics.dialog.width + 1);
        assert(control.y + control.height <= metrics.dialog.y + metrics.dialog.height + 1, 'Close/full-sign-in actions stay visible without body scrolling.');
      }
    }
  }
  try {
    const until = Date.now() + 60_000;
    for (;;) { try { if ((await fetch(publicOrigin + '/en/sign-in', { signal: AbortSignal.timeout(2000) })).ok) break; } catch { /* Owned loopback compilation only. */ }
      if (Date.now() >= until) throw new Error('Owned synthetic host startup timed out.'); await delay(100); }
    // Compile the covering route before an admitted page is open. First-route
    // dev compilation must not Fast Refresh the fixture during a hide test.
    assert.equal((await fetch(publicOrigin + '/en/toast-review', { signal: AbortSignal.timeout(15_000) })).ok, true);
    browser = await Browser.launch();
    if (accessLayout) {
      for (const [locale, width, height] of [['en', 1440, 900], ['sw', 390, 650]]) {
        const current = await scenario({ locale, width, height, setupPending: true, reducedMotion: true });
        const { page, model } = current;
        const setupForm = '#authentication-content input[name="authenticatorCode"]';
        const measure = () => page.eval(async () => {
          await document.fonts.ready;
          await new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
          const box = selector => {
            const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
            return [x, y, width, height].map(Math.round);
          };
          return { header: box('.authentication-header'), panel: box('.authentication-panel'), scroll: window.scrollY };
        });
        let covering, release;
        try {
          model.state.setupGate = new Promise(resolve => { release = resolve; });
          await current.goto(`/${locale}/setup-authenticator`);
          await waitFor(page, () => !!document.querySelector('[data-authentication-skeleton]'));
          const initial = await measure();
          release();
          await waitFor(page, selector => !!document.querySelector(selector), setupForm);
          const admitted = await measure();
          assert.deepEqual(admitted.header, initial.header);
          assert.deepEqual(admitted.panel.slice(0, 3), initial.panel.slice(0, 3));
          await page.eval(() => {
            const entries = [];
            const observer = new window.PerformanceObserver(list => entries.push(...list.getEntries().map(entry => entry.value)));
            observer.observe({ type: 'layout-shift' });
            window.authLayoutShifts = () => [...entries, ...observer.takeRecords().map(entry => entry.value)];
          });
          const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', newWindow: false, background: false });
          const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
          covering = new Page(browser, targetId, sessionId);
          await covering.send('Page.bringToFront');
          await waitFor(page, selector => document.visibilityState === 'hidden' && !document.querySelector(selector), setupForm);
          model.state.setupGate = new Promise(resolve => { release = resolve; });
          await page.send('Page.bringToFront');
          await waitFor(page, selector => document.visibilityState === 'visible' && !document.querySelector(selector)
            && !!document.querySelector('[data-authentication-skeleton]'), setupForm);
          await delay(700);
          assert.deepEqual(await measure(), admitted);
          if (width === 390) {
            const filename = `auth-session-${runId}-setup-checking.png`;
            await page.screenshot({ path: path.join(output, filename), format: 'png' });
            receipt.screenshots.push({ filename, locale, width });
          }
          release();
          await waitFor(page, selector => !!document.querySelector(selector), setupForm);
          assert.deepEqual(await measure(), admitted);
          const shifts = await page.eval(() => window.authLayoutShifts());
          assert.deepEqual(shifts, []);
          assert.equal(await page.eval(() => document.activeElement?.tagName), 'H1');
          await covering.send('Page.bringToFront');
          await waitFor(page, selector => document.visibilityState === 'hidden' && !document.querySelector(selector), setupForm);
          model.state.native = 'signed-out';
          await page.send('Page.bringToFront');
          await waitFor(page, locale => location.pathname === `/${locale}/sign-in`
            && !!document.querySelector('input[name="email"]'), locale);
          assert.equal(await page.eval(selector => !!document.querySelector(selector), setupForm), false);
          receipt.flows.push({ name: 'Native Auth setup tab return holds the panel and concealment until readmission; ended session returns to sign-in',
            locale, width, height, shifts });
        } finally { release?.(); await covering?.close(); await current.close(); }
      }
    } else {
    if (!toastOnly) {
    if (!modalOnly) {
    for (const locale of ['en', 'sw']) for (const theme of ['light', 'dark']) for (const width of [320, 768]) {
      const access = theme === 'dark' ? 'idle' : 'absolute';
      const current = await scenario({ locale, theme, width, height: width === 320 ? 740 : 1024, reducedMotion: theme === 'dark', access });
      try {
        await current.goto(`/${locale}/account/intake`);
        await waitFor(current.page, locale => location.pathname === `/${locale}/sign-in` && !!document.querySelector('input[name="email"]')
          && document.querySelectorAll('[data-sonner-toast][data-testid="session-ended"]').length === 1, locale);
        assert.equal(await current.page.eval(() => new URL(location.href).searchParams.get('next')), '/account/intake');
        await waitFor(current.page, () => !new URL(location.href).searchParams.has('notice'));
        await delay(150);
        assert.equal(await current.page.eval(() => location.pathname), `/${locale}/sign-in`, 'Old setupComplete cookie cannot bypass reauthentication.');
        assert.equal(await current.page.eval(() => window.__authSessionToastMounts.filter(id => id === 'session-ended').length), 1);
        assert.equal(await current.page.eval(() => document.querySelector('.toast-title')?.textContent), catalogs[locale].sessionEnded.title);
        await recordScreenshot(current, 'ended-' + access);
        await click(current.page, '[data-sonner-toast][data-testid="session-ended"] button');
        await waitFor(current.page, () => !document.querySelector('[data-sonner-toast][data-testid="session-ended"]'));
        receipt.flows.push({ name: 'confirmed expiry; localized one-shot toast; consumed notice; safe return; old cookie refused; dismiss', access, locale, theme, width });
      } finally { await current.close(); }
    }
    const desktop = await scenario({ width: 1440, height: 900, access: 'absolute' });
    try {
      await desktop.goto('/en/account');
      await waitFor(desktop.page, () => location.pathname === '/en/sign-in' && !!document.querySelector('[data-sonner-toast][data-testid="session-ended"]'));
      await recordScreenshot(desktop, 'desktop-top');
      receipt.flows.push({ name: 'desktop top-right toast clears header controls and stays within viewport', width: 1440 });
    } finally { await desktop.close(); }
    for (const next of [null, '/account/intake']) {
      const current = await scenario({ native: 'signed-out' });
      try {
        await current.goto('/en/sign-in' + (next ? '?next=' + encodeURIComponent(next) : ''));
        await waitFor(current.page, () => !!document.querySelector('input[name="email"]'));
        await type(current.page, 'input[name="email"]', email); await type(current.page, 'input[name="currentPassword"]', password);
        await click(current.page, '.authentication-form button[type="submit"]');
        await waitFor(current.page, () => !!document.querySelector('input[name="signInCode"]'));
        assert.equal(current.model.state.native, 'challenge');
        assert.equal(await current.page.eval(() => document.querySelector('#profile')), null);
        await type(current.page, 'input[name="signInCode"]', current.model.state.capturedCode);
        await click(current.page, '.authentication-form button[type="submit"]');
        await waitFor(current.page, destination => location.pathname === '/en' + destination && !!document.querySelector(destination.endsWith('intake') ? '.account-sheet>.account-access,.account-draft-list,.account-intake-form' : '#profile'), next ?? '/account');
        assert(!current.navigations.some(pathname => pathname.endsWith('/setup-complete')), 'A complete returning account skips the setup-complete page.');
        receipt.flows.push({ name: 'maintained password+TOTP client/store returns complete account directly without setup-complete click',
          next: next ?? '/account', navigations: current.navigations, nativeBackend: false });
      } finally { await current.close(); }
    }
    const signedOut = await scenario({ native: 'signed-out' });
    try { await signedOut.goto('/en/account'); await waitFor(signedOut.page, () => location.pathname === '/en/sign-in' && !!document.querySelector('input[name="email"]'));
      assert.equal(await signedOut.page.eval(() => document.querySelector('[data-sonner-toast][data-testid="session-ended"]')), null);
      receipt.flows.push({ name: 'initial signed-out protected visit has no false session-ended notice' });
    } finally { await signedOut.close(); }
    const ended = await scenario();
    try {
      await ended.goto('/en/account'); await waitFor(ended.page, () => !!document.querySelector('#profile'));
      ended.model.state.native = 'signed-out';
      await refocus(ended.page);
      await waitFor(ended.page, () => location.pathname === '/en/sign-in' && !!document.querySelector('[data-sonner-toast][data-testid="session-ended"]'));
      receipt.flows.push({ name: 'confirmed session loss after admitted account redirects with one ended notice', focusEvent: 'synthetic' });
    } finally { await ended.close(); }
    for (const access of ['manual', 'network']) {
      const current = await scenario({ access });
      try { await current.goto('/en/account'); await waitFor(current.page, () => !!document.querySelector('.staff-session-panel'));
        await delay(100); assert.equal(await current.page.eval(() => location.pathname), '/en/account');
        assert.equal(await current.page.eval(() => document.querySelector('#profile')), null);
        assert.equal(await current.page.eval(() => document.querySelector('[data-sonner-toast][data-testid="session-ended"]')), null);
        receipt.flows.push({ name: 'concealed without session-ended redirect', access });
      } finally { await current.close(); }
    }
    }
    for (const locale of ['en', 'sw']) for (const width of [320, 768]) {
      const access = width === 320 ? 'idle' : 'absolute', theme = locale === 'sw' ? 'dark' : 'light';
      const current = await scenario({ locale, theme, width, height: width === 320 ? 740 : 1024, reducedMotion: locale === 'sw', policy: 'admin' });
      try {
        await current.goto(`/${locale}/account`); await waitFor(current.page, () => !!document.querySelector('#profile'));
        current.model.state.access = access;
        await refocus(current.page);
        await waitFor(current.page, () => !!document.querySelector('.reauthentication-dialog input[name="email"]'));
        assert.equal(await current.page.eval(() => location.pathname), `/${locale}/account`);
        assert.equal(await current.page.eval(() => document.querySelector('#profile')), null);
        assert.equal(await current.page.eval(() => document.querySelector('[data-sonner-toast][data-testid="session-ended"]')), null);
        assert.equal(current.model.calls.some(call => call.pathname.startsWith('/api/auth/passkey/')), false, 'Opening a dialog cannot start WebAuthn.');
        await waitFor(current.page, label => [...document.querySelectorAll('.reauthentication-dialog button')]
          .some(node => node.textContent?.trim() === label && !node.disabled), signInCatalogs[locale].passkey);
        const passkeyFirst = await current.page.eval(label => {
          const button = [...document.querySelectorAll('.reauthentication-dialog button')].find(node => node.textContent?.trim() === label);
          const email = document.querySelector('.reauthentication-dialog input[name="email"]');
          return !!button && !!email && button.getBoundingClientRect().bottom <= email.getBoundingClientRect().top
            && button.dataset.jamboFinanceButtonAppearance === 'primary';
        }, signInCatalogs[locale].passkey);
        assert.equal(passkeyFirst, true, 'Explicit passkey sign-in is the first primary action, above the password fallback.');
        assert.equal(await current.page.eval(() => [...document.querySelectorAll('.reauthentication-dialog button')]
          .some(button => button.textContent?.includes('Check account setup'))), false);
        await recordScreenshot(current, 'admin-modal-' + access);
        await key(current.page, 'Tab', 'Tab', 9);
        assert.equal(await current.page.eval(() => !!document.activeElement?.closest('.reauthentication-dialog')), true);
        if (locale === 'en' && width === 320) {
          // The pinned newPage helper creates separate windows, which can both
          // remain visible. A same-window tab produces actual browser hiding.
          const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', newWindow: false, background: false });
          const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
          const covering = new Page(browser, targetId, sessionId);
          try {
            await covering.send('Page.enable'); await covering.send('Runtime.enable');
            await covering.goto(publicOrigin + '/en/toast-review', { settleMs: 50 }); await covering.send('Page.bringToFront');
            await waitFor(current.page, () => document.visibilityState === 'hidden'
              && !!document.querySelector('.reauthentication-dialog[inert][aria-hidden="true"]') && !document.querySelector('#profile'));
          } finally { receipt.errors.push(...covering.consoleErrors.map(message => ({ kind: 'covering-page', message }))); await covering.close(); }
          await current.page.send('Page.bringToFront');
          await waitFor(current.page, () => document.visibilityState === 'visible'
            && !!document.querySelector('.reauthentication-dialog:not([inert]) input[name="email"]') && !document.querySelector('#profile'));
        }
        await key(current.page, 'Escape', 'Escape', 27);
        await waitFor(current.page, () => !document.querySelector('.reauthentication-dialog'));
        await waitFor(current.page, label => document.activeElement?.textContent === label, reauthenticationCatalogs[locale].reopen);
        const protectedReads = current.model.calls.filter(call => call.pathname === '/api/account/profile').length;
        await refocus(current.page); await delay(100);
        assert.equal(await current.page.eval(() => document.querySelector('#profile')), null);
        assert.equal(current.model.calls.filter(call => call.pathname === '/api/account/profile').length, protectedReads);
        await clickText(current.page, '.account-access button', reauthenticationCatalogs[locale].reopen);
        await waitFor(current.page, () => !!document.querySelector('.reauthentication-dialog input[name="email"]'));
        if (locale === 'en' && width === 768) {
          const passkeyText = signInCatalogs[locale].passkey;
          await waitFor(current.page, label => [...document.querySelectorAll('.reauthentication-dialog button')]
            .some(node => node.textContent?.trim() === label && !node.disabled), passkeyText);
          await clickText(current.page, '.reauthentication-dialog button', passkeyText);
          await waitFor(current.page, () => !!document.querySelector('.reauthentication-dialog .authentication-status'));
          assert.equal(current.model.calls.filter(call => call.pathname === '/api/auth/passkey/generate-authenticate-options').length, 1);
          assert.equal(await current.page.eval(() => document.querySelector('#profile')), null);
        }
        await type(current.page, '.reauthentication-dialog input[name="email"]', email);
        await type(current.page, '.reauthentication-dialog input[name="currentPassword"]', password);
        await click(current.page, '.reauthentication-dialog form button[type="submit"]');
        await waitFor(current.page, () => !!document.querySelector('.reauthentication-dialog input[name="signInCode"]'));
        assert.equal(await current.page.eval(() => document.querySelector('#profile')), null);
        await type(current.page, '.reauthentication-dialog input[name="signInCode"]', current.model.state.capturedCode);
        await click(current.page, '.reauthentication-dialog form button[type="submit"]');
        await waitFor(current.page, () => !!document.querySelector('.dashboard-hero h1') && !document.querySelector('.reauthentication-dialog'));
        assert.equal(await current.page.eval(() => location.pathname), `/${locale}/dashboard`);
        assert.equal(current.model.state.native, 'fresh');
        assert(current.model.calls.filter(call => call.pathname === '/api/account/profile').length > protectedReads);
        receipt.flows.push({ name: 'Admin timeout modal conceals; Escape restores focus; explicit reopen and fresh password/TOTP lead to Dashboard',
          locale, theme, width, access, passkeyFirst,
          hiddenTab: locale === 'en' && width === 320 ? 'actual Chrome tab suspends and resumes the dialog while Profile stays concealed' : 'unit-tested concealment',
          passkeyAction: locale === 'en' && width === 768 ? 'user initiated options request; synthetic not-found; password fallback' : 'never auto-started' });
      } catch (error) {
        receipt.modalFailure = { ...await current.page.eval(() => ({ visibility: document.visibilityState,
          modal: !!document.querySelector('.reauthentication-dialog'), profile: !!document.querySelector('#profile'),
          focused: { tag: document.activeElement?.tagName, text: document.activeElement?.textContent?.slice(0, 160) } })),
          navigations: current.navigations, requests: current.model.calls.slice(-15) };
        await current.page.screenshot({ path: path.join(output, `auth-session-${runId}-modal-failure-${locale}-${width}.png`), format: 'png', fullPage: true });
        throw error;
      } finally { await current.close(); }
    }
    if (modalOnly) {
      const desktop = await scenario({ width: 1440, height: 900, access: 'absolute' });
      try {
        await desktop.goto('/en/account');
        await waitFor(desktop.page, () => location.pathname === '/en/sign-in' && !!document.querySelector('[data-sonner-toast][data-testid="session-ended"]'));
        await recordScreenshot(desktop, 'desktop-top-settled');
        assert.equal(await desktop.page.eval(() => [...document.querySelectorAll('button')].some(button => button.textContent?.includes('Check account setup'))), false);
        receipt.flows.push({ name: 'settled desktop top toast clears visible header controls; normal sign-in has no setup retry control', width: 1440 });
      } finally { await desktop.close(); }
    }
    }
    if (toastOnly) {
      const routed = await scenario({ width: 1440, height: 900, native: 'signed-out' });
      try {
        await routed.goto('/en/sign-in?notice=session-ended&next=/dashboard');
        await waitFor(routed.page, () => location.pathname === '/en/sign-in' &&
          !!document.querySelector('[data-sonner-toast][data-testid="session-ended"]') &&
          !new URL(location.href).searchParams.has('notice'));
        assert.equal(await routed.page.eval(() => new URL(location.href).searchParams.get('next')), '/dashboard');
        await recordScreenshot(routed, 'routed');
        receipt.flows.push({ name: 'the actual sign-in notice appears in shared Sonner after route initialization' });
      } finally { await routed.close(); }
    }
    const interactive = await scenario({ locale: 'sw', theme: 'dark', width: 320, height: 740, reducedMotion: true });
    try {
      await interactive.goto('/sw/toast-review'); await waitFor(interactive.page, () => !!document.querySelector('#fixture-toast-trigger'));
      await click(interactive.page, '#fixture-toast-trigger'); await waitFor(interactive.page, () => !!document.querySelector('[data-sonner-toast][data-testid="fixture-action"]'));
      assert.equal(await interactive.page.eval(() => document.activeElement?.id), 'fixture-toast-trigger', 'New notifications do not steal focus.');
      await recordScreenshot(interactive, 'action');
      await key(interactive.page, 'F8', 'F8', 119);
      assert.equal(await interactive.page.eval(() => !!document.activeElement?.closest('[data-sonner-toaster],[data-sonner-toast]')), true);
      await key(interactive.page, 'Escape', 'Escape', 27); await waitFor(interactive.page, () => !document.querySelector('[data-sonner-toast][data-testid="fixture-action"]'));
      await click(interactive.page, '#fixture-toast-trigger'); await waitFor(interactive.page, () => !!document.querySelector('[data-sonner-toast][data-testid="fixture-action"]'));
      await key(interactive.page, 'F8', 'F8', 119);
      for (let attempt = 0; attempt < 6 && !await interactive.page.eval(() => document.activeElement === document.querySelector('[data-sonner-toast][data-testid="fixture-action"] [data-action]')); attempt++) {
        await key(interactive.page, 'Tab', 'Tab', 9);
      }
      assert.equal(await interactive.page.eval(() => document.activeElement === document.querySelector('[data-sonner-toast][data-testid="fixture-action"] [data-action]')), true);
      await key(interactive.page, 'Enter', 'Enter', 13);
      await waitFor(interactive.page, () => document.querySelector('#fixture-toast-actions')?.textContent === '1');
      receipt.flows.push({ name: 'shared toast keeps focus, F8 reaches viewport, Escape dismisses, safe action executes once', locale: 'sw', reducedMotion: true });
      await waitFor(interactive.page, () => !document.querySelector('[data-sonner-toast][data-testid="fixture-action"]'));
      await click(interactive.page, '#fixture-toast-trigger');
      await waitFor(interactive.page, () => !!document.querySelector('[data-sonner-toast][data-testid="fixture-action"]'));
      const point = await interactive.page.eval(() => {
        const rect = document.querySelector('[data-sonner-toast][data-testid="fixture-action"]').getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      });
      await interactive.page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      await key(interactive.page, 'F8', 'F8', 119);
      await interactive.page.eval(() => document.querySelector('#fixture-toast-trigger').focus());
      await delay(6_200);
      assert.equal(await interactive.page.eval(() => !!document.querySelector('[data-sonner-toast][data-testid="fixture-action"]:hover')), true,
        'Focus leaving does not resume while the pointer is still over the notice.');
      await interactive.page.eval(() => document.querySelector('[data-sonner-toast][data-testid="fixture-action"] [data-close-button]').focus());
      await interactive.page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
      await delay(6_200);
      assert.equal(await interactive.page.eval(() => !!document.querySelector('[data-sonner-toast][data-testid="fixture-action"]')), true,
        'Pointer leaving does not resume while a notification control still has ordinary focus.');
      const resumed = Date.now();
      await interactive.page.eval(() => document.querySelector('#fixture-toast-trigger').focus());
      await waitFor(interactive.page, () => !document.querySelector('[data-sonner-toast][data-testid="fixture-action"]'), undefined, 8_000);
      assert(Date.now() - resumed >= 4_500, 'Paused time must not consume the remaining notice lifetime.');
      const idle = Date.now();
      await click(interactive.page, '#fixture-toast-trigger');
      await waitFor(interactive.page, () => !!document.querySelector('[data-sonner-toast][data-testid="fixture-action"]'));
      await waitFor(interactive.page, () => !document.querySelector('[data-sonner-toast][data-testid="fixture-action"]'), undefined, 8_000);
      const idleDismissalMs = Date.now() - idle;
      assert(idleDismissalMs >= 5_800, 'An unpaused default notice has a full six-second reading window.');
      receipt.flows.push({ name: 'default timeout, independent hover and focus pauses, remaining lifetime and fresh timer after dismissal', idleDismissalMs });
    } catch (error) {
      receipt.interactionFailure = await interactive.page.eval(() => ({ actions: document.querySelector('#fixture-toast-actions')?.textContent,
        focused: document.activeElement?.outerHTML, toastCount: document.querySelectorAll('[data-sonner-toast]').length }));
      await interactive.page.screenshot({ path: path.join(output, `auth-session-${runId}-interaction-failure.png`), format: 'png', fullPage: true });
      throw error;
    } finally { await interactive.close(); }
    }
    assert.deepEqual(receipt.errors, []); assert.deepEqual(receipt.externalRequests, []);
    const after = await hashes(); receipt.changedSourcePaths = Object.keys(before).filter(name => before[name] !== after[name]);
    assert.deepEqual(receipt.changedSourcePaths, [], 'Consumed source changed during the owned browser window.'); receipt.status = 'passed';
  } catch (error) { receipt.status = 'failed'; receipt.failure = { message: error.message, stack: error.stack }; throw error; }
  finally {
    const profile = browser?.dir;
    const cleanupErrors = [];
    let browserClosed = false;
    try { await browser?.close(); browserClosed = !!browser; }
    catch (error) { cleanupErrors.push({ operation: 'owned browser close', message: error.message }); }
    let profileRemoved = profile === undefined;
    if (profile) {
      try { await lstat(profile); } catch (error) {
        if (error.code === 'ENOENT') profileRemoved = true;
        else cleanupErrors.push({ operation: 'owned profile cleanup check', message: error.message });
      }
    }
    receipt.cleanup = { browserClosed, ownedBrowserProfileRemoved: profileRemoved, errors: cleanupErrors };
    child.kill('SIGTERM');
    if (cleanupErrors.length || !profileRemoved) { receipt.status = 'failed'; process.exitCode = 1; }
    receipt.completedAt = new Date().toISOString(); const saved = JSON.stringify(receipt, null, 2) + '\n';
    await writeFile(path.join(output, `auth-session-${runId}.json`), saved, { flag: 'wx' });
  }
}

const arguments_ = process.argv.slice(2);
if (!arguments_.length || arguments_.length === 1 && arguments_[0] === '--help') {
  process.stdout.write('Usage: node tests/browser/auth-session-browser.mjs --run [--toast-only|--modal-only|--access-layout]\nDisposable loopback + synthetic HTTP DTOs only; no retained Auth/backend/database/mail.\n');
} else {
  assert(['--run', '--run --toast-only', '--run --modal-only', '--run --access-layout'].includes(arguments_.join(' ')), 'Only the explicit synthetic browser run is supported.');
  await startWorkspaceHost({ fixtureFile, prepare, onReady: run });
}
