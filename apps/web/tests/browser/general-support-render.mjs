/* global document, Event, innerWidth, localStorage, sessionStorage */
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
const repository = path.resolve(app, '../..');
const fixtureFile = fileURLToPath(new URL('./general-support-fixture.tsx', import.meta.url));
const output = path.join(repository, 'docs/output/general-support-foundation-2026-11-08/g1b-browser');
const { AbortSignal, Buffer, fetch } = globalThis;
const ticketId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const createdTicketId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const signInId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const identifier = number => `cccccccc-cccc-4ccc-8ccc-${String(number).padStart(12, '0')}`;
const moduleSelector = '[data-general-support-mode]';
const sourceFolders = ['src/features/general-support', 'src/features/staff-workspace', 'src/features/client-account',
  'src/features/account-settings', 'src/features/staff-session', 'src/features/authentication', 'src/components/controls',
  'src/components/branding', 'src/components/theme', 'src/components/navigation', 'src/localization',
  'message-catalogs/general-support', 'message-catalogs/staff-workspace', 'message-catalogs/account', 'message-catalogs/authentication'];
const catalog = Object.fromEntries(await Promise.all(['en', 'sw'].map(async locale =>
  [locale, JSON.parse(await readFile(path.join(app, `message-catalogs/general-support/${locale}.json`), 'utf8'))])));

async function hashes() {
  const names = ['src/app/globals.css', 'tests/browser/general-support-fixture.tsx',
    'tests/browser/general-support-render.mjs', 'tests/browser/workspace-host.mjs',
    'message-catalogs/en.json', 'message-catalogs/sw.json',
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
  for (const route of ['sign-in', 'account', 'staff']) {
    const folder = path.join(appDirectory, '[locale]', route);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'page.tsx'), `export {GeneralSupportFixtureDestination as default} from ${JSON.stringify(fixtureFile)};\n`);
  }
  const css = await readFile(path.join(appDirectory, 'review.css'), 'utf8');
  await writeFile(path.join(appDirectory, 'review.css'), css + sourceFolders.filter(folder => folder.startsWith('src/features/'))
    .map(folder => `\n@source ${JSON.stringify(path.join(app, folder))};`).join(''));
}

function backend(role = 'admin') {
  const started = Date.now();
  const state = { viewer: role === 'client' ? 'synthetic-requester' : `synthetic-${role}`, role,
    sessionId: 'synthetic-native-session', active: true, locked: false, generalSupport: true,
    lastActivity: started, policyRevision: 1, nextWrite: 'normal', readGate: null,
    staffAccess: false, accessRevision: 0 };
  const calls = [], writeBodies = [], receipts = new Map();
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
    calls.push({ path: url.pathname, method: request.method, operation: envelope?.operation ?? null });
    if (/\/api\/(?:account|staff-workspace)\/session\/(?:status|activity|lock)$/.test(url.pathname)) {
      if (url.pathname.endsWith('/activity')) { state.lastActivity = Date.now(); state.policyRevision++; }
      if (url.pathname.endsWith('/lock')) { state.locked = true; state.policyRevision++; }
      return { value: policy(), status: 200 };
    }
    if (url.pathname === '/api/auth/sign-out') { state.active = false; return { value: { success: true }, status: 200 }; }
    if (!state.active || state.locked) return fail('UNAUTHORIZED', 401);
    if (url.pathname === '/api/account/profile') return { value: {
      viewer: { userId: state.viewer, sessionId: state.sessionId },
      account: { id: state.viewer, name: 'Neema Example', email: 'requester@example.invalid', emailVerified: true },
      security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: false }, session: policy(),
    }, status: 200 };
    if (url.pathname === '/api/account/intake') return { value: { data: { viewerUserId: state.viewer, drafts: [] } }, status: 200 };
    if (url.pathname === '/api/staff-workspace') {
      if (envelope.operation === 'admission') return { value: { data: {
        viewer: { userId: state.viewer, sessionId: state.sessionId, fullName: viewerName(), email: `${state.role}@example.invalid` },
        membership: { role: state.role === 'admin' ? 'admin' : 'staff', state: 'active', revision: 1 }, sessionPolicy: policy(),
        capabilities: { caseConversations: false, manageCaseConversations: false,
          generalSupport: state.generalSupport, manageGeneralSupport: state.role === 'admin' },
      } }, status: 200 };
      return { value: { data: { activeMembers: 3, pendingInvitations: 0 } }, status: 200 };
    }
    if (url.pathname !== '/api/general-support') return fail('FIXTURE_CLOSED');
    const operation = envelope.operation;
    if (['listStaff', 'readStaff', 'staff', 'listAccess', 'setAccess', 'replyStaff', 'assign', 'resolve'].includes(operation)
      && !state.generalSupport) return fail('FORBIDDEN', 403);
    if (operation === 'listOwn' || operation === 'listStaff') return result({ tickets: [...tickets.values()], nextAfterId: null,
      ...(operation === 'listStaff' ? { staff: staff() } : {}) });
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
          membershipRevision: operation === 'readStaff' ? 1 : null, assign: operation === 'readStaff',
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
      id = createdTicketId;
      tickets.set(id, { id, subject: input.subject, status: 'open', revision: 1, requester:{userId:state.viewer,fullName:'Neema Example',role:'requester'}, assignee: null,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), resolvedAt: null });
      messages.set(id, []);
    }
    const ticket = tickets.get(id); if (!ticket) return fail('FORBIDDEN', 403);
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
    if (operation === 'assign') ticket.assignee = staffRows().find(row => row.userId === input.targetUserId);
    if (operation === 'resolve') { ticket.status = 'resolved'; ticket.resolvedAt = ticket.updatedAt; }
    if (operation === 'reopen') { ticket.status = 'open'; ticket.resolvedAt = null; }
    const response = result({ ticketId: id, eventId: identifier(400 + receipts.size), revision: ticket.revision,
      action: operation === 'create' ? 'ticket.created' : operation.startsWith('reply') ? 'message.created'
        : operation === 'assign' ? 'ticket.assigned' : operation === 'resolve' ? 'ticket.resolved' : 'ticket.reopened',
      occurredAt: ticket.updatedAt, ...(message ? { message } : {}) });
    receipts.set(input.requestId, { fingerprint, response });
    if (state.nextWrite === 'commit-unconfirmed') { state.nextWrite = 'normal'; return { fail: true }; }
    return response;
  }
  return { state, calls, writeBodies, tickets, messages, handle };
}

async function waitFor(page, fn, argument, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await page.eval(fn, argument)) return; await delay(60); }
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

async function run({ publicOrigin, child, temporaryDirectory }) {
  await mkdir(output, { recursive: true });
  const before = await hashes();
  const receipt = { scope: 'Actual routed general-support React module composed in real Account/Staff frames; synthetic HTTP DTOs only.',
    limits: ['No native Auth ceremony, account, database, permissions activation, email, provider or deployment.',
      'Visibility events and select changes are synthetic; text entry, clicks and Tab keys use browser CDP input.',
      'No screen reader, physical device, native-language, performance or live notification acceptance.'],
    node: process.version, startedAt: new Date().toISOString(), sourceHashes: before, screenshots: [], flowScreenshots: [], flows: [],
    resources: { publicOrigin, temporaryDirectory, serverPid: child.pid, browserProfile: null,
      browserPid: null, browserProfileRemoved: false }, expectedCancellations: [], externalRequests: [], errors: [] };
  let browser;
  async function scenario({ role = 'admin', theme = 'light', width = 1440, height = 900 } = {}) {
    const model = backend(role), page = await browser.newPage({ width, height });
    const canceled = new Set(), outstanding = new Set();
    let closing = false;
    await page.send('Network.enable');
    const stopNetwork = browser.on(page.sessionId, 'Network.loadingFailed', event => {
      if (event.canceled) canceled.add(event.requestId);
    });
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('jambo-finance-theme',${JSON.stringify(theme)});` });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    const stopFetch = browser.on(page.sessionId, 'Fetch.requestPaused', event => {
      const work = (async () => {
        const url = new URL(event.request.url);
        if (url.origin !== publicOrigin) { receipt.externalRequests.push({ origin: url.origin });
          await page.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }); return; }
        if (!url.pathname.startsWith('/api/')) { await page.send('Fetch.continueRequest', { requestId: event.requestId }); return; }
        const response = await model.handle(event.request);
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
    async function goto(pathname) {
      await page.goto(publicOrigin + pathname, { settleMs: 100 }); await page.send('Page.bringToFront');
      await waitFor(page, selector => !!document.querySelector(selector), moduleSelector);
    }
    return { model, page, goto, async close() {
      closing = true; stopFetch();
      model.state.readGate?.resolve(); model.state.readGate = null;
      await page.send('Fetch.disable');
      await Promise.allSettled([...outstanding]);
      receipt.errors.push(...page.consoleErrors.map(message => ({ kind: 'page', message })));
      await page.close(); stopNetwork();
    } };
  }
  try {
    const deadline = Date.now() + 60_000;
    for (;;) {
      try { const response = await fetch(publicOrigin + '/en/account/support', { signal: AbortSignal.timeout(2000) }); if (response.ok) break; }
      catch { /* Wait only for the owned fixture host to compile. */ }
      if (Date.now() >= deadline) throw new Error('Owned fixture host did not become ready.');
      await delay(100);
    }
    browser = await Browser.launch();
    receipt.resources.browserProfile = browser.dir;
    receipt.resources.browserPid = browser.proc.pid;
    if (!process.argv.includes('--flows-only')) for (const locale of ['en', 'sw']) for (const theme of ['light', 'dark']) {
      for (const [width, height] of [[320,740], [768,1024], [1440,900]]) for (const surface of ['staff', 'account']) {
        const current = await scenario({ role: surface === 'staff' ? 'admin' : 'client', theme, width, height });
        try {
          const base = surface === 'staff' ? '/staff/work/general-support' : '/account/support';
          for (const detail of [false, true]) {
            await current.goto(`/${locale}${base}${detail ? '/' + ticketId : ''}`);
            await waitFor(current.page, text => document.body.innerText.includes(text), current.model.tickets.get(ticketId).subject);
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
            receipt.screenshots.push({ filename, locale, theme, width, height, ...metrics });
          }
        } finally { await current.close(); }
      }
    }
    if (!process.argv.includes('--screens-only')) {
      const customer = await scenario({ role: 'client', width: 390, height: 844 });
      try {
        await customer.goto('/en/account/support');
        await waitFor(customer.page, () => !!document.querySelector('form[name="general-support-create"]'));
        await type(customer.page, 'form[name="general-support-create"] input', 'A new account help request');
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
        await clickText(staff.page, catalog.en.assign);
        await waitFor(staff.page, () => !!document.querySelector('form[name="general-support-assignment"] select'));
        await choose(staff.page, 'form[name="general-support-assignment"] select', 'synthetic-staff');
        await clickText(staff.page, catalog.en.assign);
        await waitFor(staff.page, () => [...document.querySelectorAll('.support-facts dd')]
          .some(node => node.textContent.trim() === 'Asha Example'));
        assert.equal(staff.model.tickets.get(ticketId).assignee?.userId, 'synthetic-staff');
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
        const now = new Date().toISOString();
        longThread.model.messages.set(ticketId, Array.from({ length: 60 }, (_, index) => ({
          id: identifier(1000 + index), number: String(index + 1), body: `Synthetic history message ${index + 1}.`,
          author: { userId: 'synthetic-requester', fullName: 'Neema Example', role: 'requester' }, createdAt: now,
        })));
        longThread.model.tickets.get(ticketId).revision = 60;
        await longThread.goto('/en/account/support/' + ticketId);
        await waitFor(longThread.page, () => document.querySelectorAll('.support-message').length === 25);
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

      const ordinary = await scenario({ role: 'staff', width: 768, height: 1024 });
      try {
        await ordinary.goto('/en/staff/work/general-support/' + ticketId);
        await waitFor(ordinary.page, () => !!document.querySelector('form[name="general-support-reply"]'));
        assert.equal(await ordinary.page.eval(text => [...document.querySelectorAll('button')]
          .some(node => node.textContent.trim() === text), catalog.en.resolve), false);
        await clickText(ordinary.page, catalog.en.assign);
        await waitFor(ordinary.page, () => !!document.querySelector('form[name="general-support-assignment"] select'));
        await choose(ordinary.page, 'form[name="general-support-assignment"] select', 'synthetic-staff');
        await clickText(ordinary.page, catalog.en.assign);
        await waitFor(ordinary.page, text => [...document.querySelectorAll('button')]
          .some(node => node.textContent.trim() === text), catalog.en.resolve);
        await clickText(ordinary.page, catalog.en.resolve);
        await waitFor(ordinary.page, text => document.body.innerText.includes(text), catalog.en.resolvedHint);
        ordinary.model.state.generalSupport = false;
        await clickText(ordinary.page, catalog.en.refresh);
        await waitFor(ordinary.page, text => document.body.innerText.includes(text), catalog.en.accessLost);
        assert.equal(await ordinary.page.eval(() => !!document.querySelector('form[name="general-support-reply"]')), false);
        assert.equal(ordinary.model.calls.some(row => row.operation === 'listAccess' || row.operation === 'setAccess'), false);
        receipt.flows.push({ name: 'ordinary Staff cannot resolve unassigned work; self-assignment enables resolution; approval loss conceals facts' });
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

      const guarded = await scenario({ role: 'client' });
      try {
        await guarded.goto('/en/account/support/' + ticketId);
        await waitFor(guarded.page, () => !!document.querySelector('form[name="general-support-reply"]'));
        // Native Tab key moves focus among rendered usable controls.
        await guarded.page.eval(() => document.querySelector('form[name="general-support-reply"] textarea').focus());
        await guarded.page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await guarded.page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        const focus = await guarded.page.eval(() => { const node = document.activeElement; const rect = node.getBoundingClientRect();
          return { tag: node.tagName, disabled: !!node.disabled, visible: rect.width > 0 && rect.height > 0 }; });
        assert.equal(focus.visible, true); assert.equal(focus.disabled, false); assert.notEqual(focus.tag, 'BODY');
        await guarded.page.eval(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
          Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await waitFor(guarded.page, selector => !document.querySelector(selector), moduleSelector);
        const gate = deferred(); guarded.model.state.readGate = gate;
        await guarded.page.eval(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
          Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await delay(150);
        assert.equal(await guarded.page.eval(() => !!document.querySelector('form[name="general-support-reply"]')), false);
        guarded.model.state.readGate = null; gate.resolve();
        await waitFor(guarded.page, () => !!document.querySelector('form[name="general-support-reply"]'));
        receipt.flows.push({ name: 'real Tab focus; hidden-tab conceal; held-read restore', focus });
      } finally { await guarded.close(); }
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

if (!process.argv.includes('--run')) {
  process.stdout.write('General support synthetic browser source prepared. No Next or Chrome process started.\n');
  process.stdout.write('After the coordinated window release: ./node_modules/.bin/node apps/web/tests/browser/general-support-render.mjs --run\n');
} else await startWorkspaceHost({ fixtureFile, hostname: 'localhost', prepare, onReady: run });
