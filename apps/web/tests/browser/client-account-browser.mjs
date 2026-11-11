/* global document, Event, location, window */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { startWorkspaceHost } from './workspace-host.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const repository = path.resolve(app, '../..');
const fixtureFile = fileURLToPath(new URL('./client-account-fixture.tsx', import.meta.url));
const outputRoot = path.join(repository, 'docs/output/client-account-c1-2026-11-09/browser');
const { AbortSignal, Buffer, fetch } = globalThis;
const caseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const signInId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const userId = 'synthetic-client-a';
const email = 'client@example.invalid';
const requestRevision = number => 'cccccccc-cccc-4ccc-8ccc-' + String(number).padStart(12, '0');

async function hashes() {
  const names = [
    'src/app/globals.css', 'message-catalogs/en.json', 'message-catalogs/sw.json',
    'tests/browser/client-account-fixture.tsx', 'tests/browser/client-account-browser.mjs',
    'tests/browser/workspace-host.mjs',
  ];
  const folders = [
    'src/features/client-account', 'src/features/account-settings', 'src/features/client-dashboard',
    'src/features/staff-session', 'src/features/authentication', 'src/components/controls',
    'src/components/branding', 'src/components/theme', 'src/components/navigation',
    'src/localization', 'message-catalogs/account', 'message-catalogs/authentication',
    'message-catalogs/dashboard',
  ];
  for (const folder of folders) {
    for (const name of await readdir(path.join(app, folder), { recursive: true })) {
      if (/\.(?:tsx?|json|css)$/.test(name)) names.push(path.join(folder, name));
    }
  }
  return Object.fromEntries(await Promise.all(names.map(async name => [
    name, createHash('sha256').update(await readFile(path.join(app, name))).digest('hex'),
  ])));
}

async function prepare({ temporaryDirectory, appDirectory, publicOrigin }) {
  await symlink(path.join(app, 'public'), path.join(temporaryDirectory, 'public'), 'dir');
  const localeRoot = path.join(appDirectory, '[locale]');
  const client = path.join(localeRoot, '(client)');
  const account = path.join(client, 'account');
  const dashboard = path.join(client, 'dashboard');
  await mkdir(path.join(account, 'intake'), { recursive: true });
  await mkdir(dashboard);
  const fixtureImport = JSON.stringify(fixtureFile);
  const source = name => JSON.stringify(path.join(app, 'src', name));

  // Replace the temporary host's entry with a locale root and the shared client layout.
  await rm(path.join(appDirectory, 'layout.tsx'));
  await rm(path.join(appDirectory, 'page.tsx'));
  await writeFile(path.join(localeRoot, 'layout.tsx'), `import type { ReactNode } from 'react';
import { notFound } from 'next/navigation';
import localFont from 'next/font/local';
import '../review.css';
const outfit = localFont({ src: '../outfit.woff2', weight: '100 900', style: 'normal', display: 'swap', variable: '--font-jambo-finance-sans' });
export const metadata = { title: 'Synthetic client account review', robots: { index: false, follow: false } };
export default async function Layout({ children, params }: { children: ReactNode; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (locale !== 'en' && locale !== 'sw') notFound();
  return <html lang={locale === 'sw' ? 'sw-TZ' : 'en'} className={outfit.variable} suppressHydrationWarning><body>{children}</body></html>;
}
`);
  await writeFile(path.join(client, 'layout.tsx'), `import type { ReactNode } from 'react';
import { notFound } from 'next/navigation';
import { ClientAccountFixtureLayout } from ${fixtureImport};
import { getAuthenticationMessages } from ${source('features/authentication/messages')};
export default async function Layout({ children, params }: { children: ReactNode; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (locale !== 'en' && locale !== 'sw') notFound();
  return <ClientAccountFixtureLayout locale={locale} origin=${JSON.stringify(publicOrigin)} authenticationMessages={await getAuthenticationMessages(locale)}>{children}</ClientAccountFixtureLayout>;
}
`);
  await writeFile(path.join(account, 'page.tsx'), `export { default } from ${fixtureImport};\n`);
  await writeFile(path.join(dashboard, 'page.tsx'),
    `export { ClientDashboard as default } from ${source('features/client-dashboard/dashboard')};\n`);
  await writeFile(path.join(account, 'intake', 'page.tsx'),
    `export { ClientIntakePage as default } from ${source('features/client-account/intake-page')};\n`);
  const cssFile = path.join(appDirectory, 'review.css');
  const css = await readFile(cssFile, 'utf8');
  const sources = ['client-account', 'account-settings', 'client-dashboard'];
  await writeFile(cssFile, css + '\n' + sources.map(name =>
    '@source ' + JSON.stringify(path.join(app, 'src/features', name)) + ';\n').join(''));
}

function backend() {
  const started = Date.now();
  const state = { lastActivity: started, revision: 1, failNextStatus: false, profileGate: null };
  const calls = [];
  const activityBodies = [];
  const draft = { taxFilingCaseId: caseId, taxYear: 2026, revision: 1, updatedAt: new Date(started).toISOString() };
  const answers = { filingStatus: 'single', residenceState: null, dependentCount: null };

  function policy() {
    return {
      state: 'active', policy: 'client', reason: null, signInId, revision: requestRevision(state.revision),
      serverNow: new Date().toISOString(), warningAt: new Date(state.lastActivity + 840_000).toISOString(),
      idleExpiresAt: new Date(state.lastActivity + 900_000).toISOString(),
      absoluteExpiresAt: new Date(started + 28_800_000).toISOString(),
    };
  }

  function profile(session = policy()) {
    return {
      viewer: { userId, sessionId: 'synthetic-native-session' },
      account: { id: userId, name: 'Amina Example', email, emailVerified: true },
      security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: false },
      session,
    };
  }

  async function handle(request) {
    const pathname = new URL(request.url).pathname;
    const input = request.postData ? JSON.parse(request.postData) : null;
    calls.push({ path: pathname, method: request.method, operation: input?.operation ?? null });
    const reply = (value, status = 200) => ({ value, status });

    if (pathname === '/api/account/session/status' && request.method === 'GET') {
      if (state.failNextStatus) {
        state.failNextStatus = false;
        return reply({ code: 'SESSION_UNAVAILABLE' }, 503);
      }
      return reply(policy());
    }
    if (pathname === '/api/account/session/activity' && request.method === 'POST') {
      activityBodies.push(input);
      state.lastActivity = Date.now();
      state.revision++;
      return reply(policy());
    }
    if (pathname === '/api/account/profile' && request.method === 'GET') {
      if (state.profileGate) await state.profileGate.promise;
      return reply(profile());
    }
    if (pathname === '/api/account/dashboard' && request.method === 'GET') {
      const session = policy();
      const drafts = { viewerUserId: userId, drafts: [{ ...draft, answeredCount: 1 }] };
      return reply({ session, profile: profile(session), drafts, staffAccess: false });
    }
    if (pathname === '/api/account/intake' && request.method === 'POST') {
      if (input?.operation === 'list') return reply({ data: { viewerUserId: userId, drafts: [draft] } });
      if (input?.operation === 'read' && input.input.taxFilingCaseId === caseId) {
        return reply({ data: { viewerUserId: userId, intake: { ...draft, answers } } });
      }
    }
    return reply({ code: 'FIXTURE_CLOSED' }, 503);
  }

  return { state, calls, activityBodies, handle };
}

async function waitFor(page, predicate, argument, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await page.eval(predicate, argument)) return;
    await delay(60);
  }
  const observed = await page.eval(() => ({
    path: location.pathname, visibility: document.visibilityState,
    content: document.querySelector('main')?.innerText.slice(0, 600),
  }));
  throw new Error('Browser condition timed out: ' + predicate.toString().slice(0, 100) + '\n' + JSON.stringify(observed));
}

async function click(page, selector) {
  const point = await page.eval(selector => {
    const node = document.querySelector(selector);
    if (!node || node.disabled) return null;
    node.scrollIntoView({ block: 'center' });
    const rect = node.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }, selector);
  assert.ok(point, 'Clickable source element: ' + selector);
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
}

async function setVisibility(page, visibility) {
  await page.eval(visibility => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    document.dispatchEvent(new Event('visibilitychange'));
  }, visibility);
}

async function run({ publicOrigin, child }, selection, Browser) {
  await mkdir(outputRoot, { recursive: true });
  const output = await mkdtemp(path.join(outputRoot, 'run-'));
  process.stdout.write('Account browser evidence: ' + output + '\n');
  const before = await hashes();
  const catalog = {};
  for (const locale of ['en', 'sw']) {
    catalog[locale] = JSON.parse(await readFile(path.join(app, 'message-catalogs/account/overview', locale + '.json'), 'utf8'));
  }
  const receipt = {
    selection, node: process.version, startedAt: new Date().toISOString(), sourceHashes: before,
    scope: 'Actual Dashboard, Account and Intake UI with fictional HTTP responses.',
    limits: ['Visibility and Keep working activation are synthetic. Geometry uses a desktop browser viewport override.'],
    screenshots: [], flows: [], externalRequests: [], errors: [],
  };
  let browser;

  async function scenario(theme, width, height) {
    const model = backend();
    const page = await browser.newPage({ width, height });
    await page.send('Page.bringToFront');
    await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'localStorage.setItem("jambo-finance-theme",' + JSON.stringify(theme) + ');',
    });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    const stopFetch = browser.on(page.sessionId, 'Fetch.requestPaused', event => {
      void (async () => {
        const url = new URL(event.request.url);
        if (url.origin !== publicOrigin) {
          receipt.externalRequests.push(url.origin);
          await page.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' });
          return;
        }
        if (!url.pathname.startsWith('/api/')) {
          await page.send('Fetch.continueRequest', { requestId: event.requestId });
          return;
        }
        const result = await model.handle(event.request);
        await page.send('Fetch.fulfillRequest', {
          requestId: event.requestId, responseCode: result.status,
          responseHeaders: [{ name: 'content-type', value: 'application/json' }, { name: 'cache-control', value: 'private, no-store' }],
          body: Buffer.from(JSON.stringify(result.value)).toString('base64'),
        });
      })().catch(error => receipt.errors.push({ kind: 'fixture-handler', message: error.message, path: new URL(event.request.url).pathname }));
    });

    return {
      page, model,
      goto: pathname => page.goto(publicOrigin + pathname, { settleMs: 100 }),
      async close() {
        receipt.errors.push(...page.consoleErrors.map(message => ({ kind: 'page', message })));
        stopFetch();
        await page.close();
      },
    };
  }

  async function keepWorking() {
    const { page, model, goto, close } = await scenario('light', 390, 844);
    model.state.lastActivity = Date.now() - 841_000;
    const labels = catalog.en.session;
    try {
      await goto('/en/account');
      await waitFor(page, title => document.querySelector('.staff-session-panel h2')?.textContent === title
        && Boolean(document.querySelector('#profile')), labels.warningTitle);
      assert.deepEqual(model.activityBodies, []);
      const revision = requestRevision(model.state.revision);
      // A trusted pointer event would also renew through the generic activity listener.
      assert.equal(await page.eval(label => {
        const button = [...document.querySelectorAll('.staff-session-actions button')]
          .find(button => button.textContent === label && !button.disabled);
        if (!button) return false;
        button.click();
        return true;
      }, labels.keepWorking), true);
      await waitFor(page, label => document.querySelector('.staff-session-toolbar button')?.textContent === label
        && Boolean(document.querySelector('#profile')), labels.lockNow);
      assert.deepEqual(model.activityBodies, [{ signInId, revision }]);
      receipt.flows.push({ name: 'Keep working sends the warned session sign-in ID and current revision.' });
    } finally {
      await close();
    }
  }

  async function retrySession() {
    const { page, model, goto, close } = await scenario('dark', 390, 844);
    const labels = catalog.sw.access;
    let resolveProfile;
    const promise = new Promise(resolve => { resolveProfile = resolve; });
    const privateProfileVisible = () => Boolean(document.querySelector('#profile')?.getClientRects().length);
    const concealed = () => !document.querySelector('#profile');
    const reads = () => ['/api/account/session/status', '/api/account/profile']
      .map(name => model.calls.filter(call => call.path === name).length);

    try {
      await goto('/sw/account');
      await waitFor(page, privateProfileVisible);
      const original = await page.eval(() => document.querySelector('#profile').innerText);
      assert.ok(original.includes(email));
      const before = reads();

      await setVisibility(page, 'hidden');
      await waitFor(page, concealed);
      model.state.failNextStatus = true;
      await setVisibility(page, 'visible');
      await waitFor(page, label => document.querySelector('.account-access [role="alert"]')?.textContent === label, labels.unavailable);
      assert.equal(await page.eval(concealed), true);
      assert.deepEqual(reads().map((count, index) => count - before[index]), [1, 0]);

      model.state.profileGate = { promise };
      const retry = '.account-access .account-action-row button:first-child';
      assert.equal(await page.eval(selector => document.querySelector(selector)?.textContent, retry), labels.retry);
      await click(page, retry);
      await waitFor(page, () => Boolean(document.querySelector('.account-access[aria-busy="true"]')));
      assert.equal(await page.eval(concealed), true);
      model.state.profileGate = null;
      resolveProfile();
      await waitFor(page, privateProfileVisible);
      assert.equal(await page.eval(() => document.querySelector('#profile').innerText), original);
      assert.deepEqual(reads().map((count, index) => count - before[index]), [2, 1]);
      receipt.flows.push({ name: 'A failed status read conceals Profile until explicit Retry readmits the same visible profile.' });
    } finally {
      resolveProfile();
      await close();
    }
  }

  async function renderMobile() {
    for (const locale of ['en', 'sw']) for (const theme of ['light', 'dark']) {
      for (const [width, height] of [[320, 568], [390, 844]]) {
        const { page, model, goto, close } = await scenario(theme, width, height);
        try {
          await goto('/' + locale + '/account');
          await waitFor(page, () => Boolean(document.querySelector('#profile')));
          await capture('account');
          await click(page, '.client-account-navigation a[href="/' + locale + '/dashboard"]');
          const draft = '[data-dashboard-draft="' + caseId + '"]:enabled';
          await waitFor(page, selector => Boolean(document.querySelector(selector)), draft);
          await click(page, draft);
          await waitFor(page, route => location.pathname === route && Boolean(document.querySelector('.account-intake-form')),
            '/' + locale + '/account/intake');
          assert.equal(await page.eval(() => document.querySelector('#intake-filing-status')?.value), 'single');
          assert.deepEqual(model.calls.filter(call => call.path === '/api/account/intake').map(call => call.operation), ['read']);
          await capture('intake');
        } finally {
          await close();
        }

        async function capture(screen) {
          const metrics = await page.eval(async () => {
            await document.fonts.ready;
            window.scrollTo(0, 0);
            const toolbar = document.querySelector('.staff-session-toolbar');
            return {
              width: window.innerWidth, height: window.innerHeight, scrollWidth: document.documentElement.scrollWidth,
              theme: document.documentElement.dataset.theme, lang: document.documentElement.lang,
              toolbarHeight: toolbar?.getBoundingClientRect().height,
              lock: toolbar?.querySelector('button')?.getBoundingClientRect().toJSON(),
              heading: document.querySelector('.account-heading h1')?.getBoundingClientRect().toJSON(),
            };
          });
          const { lock, heading } = metrics;
          assert.equal(metrics.width, width);
          assert.equal(metrics.height, height);
          assert.equal(metrics.theme, theme);
          assert.equal(metrics.lang, locale === 'sw' ? 'sw-TZ' : 'en');
          assert.ok(metrics.scrollWidth <= width + 1, JSON.stringify(metrics));
          assert.ok(lock && lock.width >= 44 && lock.height >= 44 && lock.top >= 0 && lock.left >= 0
            && lock.right <= width + 1 && lock.bottom <= height, JSON.stringify(metrics));
          assert.ok(heading && heading.top >= lock.bottom && heading.left >= 0
            && heading.right <= width + 1 && heading.bottom <= height, JSON.stringify(metrics));
          const filename = [screen, locale, theme, width + 'x' + height].join('-') + '.png';
          await page.screenshot({ path: path.join(output, filename), format: 'png', fullPage: true });
          receipt.screenshots.push({ screen, filename, ...metrics });
        }
      }
    }
  }

  try {
    const startupDeadline = Date.now() + 60_000;
    for (;;) {
      try {
        const response = await fetch(publicOrigin + '/en/account', { signal: AbortSignal.timeout(2000) });
        if (response.ok) break;
      } catch { /* Wait only for this owned loopback host. */ }
      if (Date.now() >= startupDeadline) throw new Error('Owned fixture host did not become ready.');
      await delay(100);
    }
    browser = await Browser.launch();
    if (selection === 'all' || selection === 'keep-working') await keepWorking();
    if (selection === 'all' || selection === 'session-retry') await retrySession();
    if (selection === 'all' || selection === 'mobile') await renderMobile();
    assert.deepEqual(receipt.errors, []);
    assert.deepEqual(receipt.externalRequests, []);
    assert.deepEqual(await hashes(), before, 'Consumed source changed during this render window.');
    receipt.status = 'passed';
  } catch (error) {
    receipt.status = 'failed';
    receipt.failure = { message: error.message, stack: error.stack };
    throw error;
  } finally {
    receipt.completedAt = new Date().toISOString();
    try {
      await browser?.close();
      await writeFile(path.join(output, 'review.json'), JSON.stringify(receipt, null, 2) + '\n');
    } finally {
      child.kill('SIGTERM');
    }
  }
}

const [mode, selection = 'all', ...extra] = process.argv.slice(2);
const usage = 'Usage: pnpm test account [browser | browser-keep-working | browser-session-retry | browser-mobile]';
if (!mode || mode === '--help') {
  process.stdout.write(usage + '\n');
} else if (mode !== '--run' || extra.length || !['all', 'keep-working', 'session-retry', 'mobile'].includes(selection)) {
  process.stderr.write(usage + '\n');
  process.exitCode = 2;
} else {
  const { Browser } = await import('../../../../docs/skills/taste/skills/taste-skill/scripts/lib/cdp.mjs');
  await startWorkspaceHost({ fixtureFile, hostname: 'localhost', prepare, onReady: options => run(options, selection, Browser) });
}
