/* global document, Event, innerWidth, localStorage, location, sessionStorage, URLSearchParams, window */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { Browser, Page } from '../../../../docs/skills/taste/skills/taste-skill/scripts/lib/cdp.mjs';
import { startWorkspaceHost } from './workspace-host.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const repository = path.resolve(app, '../..');
const fixtureFile = fileURLToPath(new URL('./client-account-fixture.tsx', import.meta.url));
const outputRoot = path.join(repository, 'docs/output/client-account-c1-2026-11-09/browser');
const { AbortSignal, Buffer, fetch } = globalThis;
const caseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const secondCaseId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const otherViewerCaseId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const exactIntakePath = id => `/dashboard/tax-filing-cases/${id}/intake`;
const conversationPath = `/dashboard/tax-filing-cases/${caseId}/conversation`;
const signInId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const freshSignInId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbc';
const intakeViewers = {
  'synthetic-client-a': 'client@example.invalid',
  'synthetic-client-b': 'other-client@example.invalid',
};
const fixturePassword = 'Synthetic-Account-Fixture-Only-18!';
const fixtureTotp = '123456';
const fixtureRecoveryCodesVersion = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const passwordResetPath = '/api/auth/request-password-reset';
const passwordResetRow = '[data-account-password-reset]';
const passwordResetTrigger = `${passwordResetRow} button[aria-expanded][aria-controls]`;
const passwordResetSubmit = `${passwordResetRow} form button[type="submit"]`;
const passwordResetDismiss = `${passwordResetRow} button[type="button"]:not([aria-controls])`;
const requestRevision = number => `cccccccc-cccc-4ccc-8ccc-${String(number).padStart(12, '0')}`;
const sourceFolders = ['src/features/client-account', 'src/features/account-settings', 'src/features/staff-session',
  'src/features/client-dashboard', 'src/features/client-identity',
  'src/features/authentication', 'src/components/controls', 'src/components/branding', 'src/components/theme',
  'src/components/navigation', 'src/localization', 'message-catalogs/account', 'message-catalogs/authentication',
  'message-catalogs/dashboard', 'message-catalogs/client-identity'];
const readJson = async name => JSON.parse(await readFile(path.join(app, name), 'utf8'));
const catalog = {};
for (const locale of ['en', 'sw']) catalog[locale] = {
  overview: await readJson(`message-catalogs/account/overview/${locale}.json`),
  settings: await readJson(`message-catalogs/account/settings/${locale}.json`),
  intake: await readJson(`message-catalogs/account/intake/${locale}.json`),
  dashboard: await readJson(`message-catalogs/dashboard/${locale}.json`),
  identity: await readJson(`message-catalogs/client-identity/${locale}.json`),
};

async function hashes() {
  const names = ['src/app/globals.css', 'message-catalogs/en.json', 'message-catalogs/sw.json',
    'src/app/[locale]/(client)/account/intake/page.tsx',
    'src/app/[locale]/(client)/dashboard/intake/page.tsx',
    'src/app/[locale]/(client)/dashboard/tax-filing-cases/[caseId]/intake/page.tsx',
    'src/features/tax-filing-cases/client-routes.ts', 'src/lib/route-identifiers.ts',
    'tests/browser/client-account-fixture.tsx', 'tests/browser/client-account-browser.mjs',
    'tests/browser/auth-session-fixture.tsx', 'tests/browser/workspace-host.mjs'];
  for (const folder of sourceFolders) for (const name of await readdir(path.join(app, folder), { recursive: true })) {
    if (/\.(?:tsx?|json|css)$/.test(name)) names.push(path.join(folder, name));
  }
  return Object.fromEntries(await Promise.all(names.map(async name => [name,
    createHash('sha256').update(await readFile(path.join(app, name))).digest('hex')])));
}

async function prepare({ temporaryDirectory, appDirectory, publicOrigin }, useRecoverySignIn) {
  await symlink(path.join(app, 'public'), path.join(temporaryDirectory, 'public'), 'dir');
  const client = path.join(appDirectory, '[locale]', '(client)');
  const account = path.join(client, 'account');
  const dashboard = path.join(client, 'dashboard');
  const intakeFolders = [path.join(dashboard, 'intake'), path.join(dashboard, 'tax-filing-cases', '[caseId]', 'intake')];
  await Promise.all([path.join(account, 'intake'), ...intakeFolders].map(folder => mkdir(folder, { recursive: true })));
  const conversation = path.join(dashboard, 'tax-filing-cases', '[caseId]', 'conversation');
  await mkdir(conversation);
  // This child isolates the shell contract while Case owns its thread markup.
  await writeFile(path.join(conversation, 'page.tsx'), `export default function ConversationSlotFixture() {
    return <section style={{ display: 'flex', flexDirection: 'column', flex: '1 0 0', minBlockSize: '9rem' }}>
      <h1>Synthetic conversation</h1>
      <ol aria-label='Synthetic history' tabIndex={0} style={{ flex: '1 1 0', minBlockSize: '2rem', overflowY: 'auto' }}>
        {Array.from({length: 30}, (_, index) => <li key={index}>Synthetic message {index + 1}</li>)}
      </ol>
      <label htmlFor='synthetic-composer'>Reply</label>
      <textarea id='synthetic-composer' rows={2} />
      <button type='button'>Send</button>
    </section>;
  }\n`);
  const fixtureImport = JSON.stringify(fixtureFile);
  const source = name => JSON.stringify(path.join(app, 'src', name));
  // The locale is a root parameter in the real application. Remove only the
  // launcher's generated temporary entry so this fixture has the same lifetime.
  await rm(path.join(appDirectory, 'layout.tsx'));
  await rm(path.join(appDirectory, 'page.tsx'));
  await writeFile(path.join(appDirectory, '[locale]', 'layout.tsx'), `import type { ReactNode } from 'react';
import localFont from 'next/font/local';
import '../review.css';
const outfit = localFont({ src: '../outfit.woff2', weight: '100 900', style: 'normal', display: 'swap', variable: '--font-jambo-finance-sans' });
export const metadata = { title: 'Synthetic client account review', robots: { index: false, follow: false } };
export default async function Layout({ children, params }: { children: ReactNode; params: Promise<{locale?:string}> }) {
  const { locale } = await params;
  return <html lang={locale === 'sw' ? 'sw-TZ' : 'en'} className={outfit.variable} data-theme='light' suppressHydrationWarning><body>{children}</body></html>;
}
`);
  await writeFile(path.join(client, 'layout.tsx'), `import type { ReactNode } from 'react';
import { notFound } from 'next/navigation';
import { ClientAccountFixtureLayout } from ${fixtureImport};
import { getAuthenticationMessages } from ${source('features/authentication/messages')};
async function selected(params: Promise<{locale:string}>) { const {locale}=await params; if(locale!=='en'&&locale!=='sw') notFound(); return locale; }
export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:string}>}) {
  const locale=await selected(params);
  return <ClientAccountFixtureLayout locale={locale} origin=${JSON.stringify(publicOrigin)} authenticationMessages={await getAuthenticationMessages(locale)}>{children}</ClientAccountFixtureLayout>;
}
`);
  await writeFile(path.join(account, 'page.tsx'), `import { notFound } from 'next/navigation';
import { clientAccountLabels } from ${source('features/client-account/labels')};
async function selected(params: Promise<{locale:string}>) { const {locale}=await params; if(locale!=='en'&&locale!=='sw') notFound(); return locale; }
export async function generateMetadata({params}:{params:Promise<{locale:string}>}) { const locale=await selected(params); return {...clientAccountLabels[locale].Metadata, robots:{index:false,follow:false}}; }
export { ClientAccountHome as default } from ${source('features/client-account/home')};
`);
  await writeFile(path.join(client, 'dashboard', 'page.tsx'),
    `export { ClientDashboard as default } from ${source('features/client-dashboard/dashboard')};\n`);
  await writeFile(path.join(account, 'intake', 'page.tsx'), `import { redirect } from 'next/navigation';
import { clientIntakePath } from ${source('features/tax-filing-cases/client-routes')};
export default async function LegacyIntake({params}:{params:Promise<{locale:string}>}){
  redirect('/'+(await params).locale+clientIntakePath);
}
`);
  const fixtureIntake = `import { notFound } from 'next/navigation';
import { ClientIntakePage } from ${source('features/client-account/intake-page')};
import { intakeLabels } from ${source('features/client-account/labels')};
export async function generateMetadata({params}:{params:Promise<{locale:string}>}) { const {locale}=await params; if(locale!=='en'&&locale!=='sw') notFound(); return {...intakeLabels[locale].Metadata, robots:{index:false,follow:false}}; }
export default async function Page({searchParams}:{searchParams:Promise<{identityReview?:string}>}){
  return <ClientIntakePage showIdentityReview={(await searchParams).identityReview === 'preview'} />;
}
`;
  await Promise.all(intakeFolders.map(folder => writeFile(path.join(folder, 'page.tsx'), fixtureIntake)));
  for (const destination of ['sign-in', 'forgot-password']) {
    if (destination === 'sign-in' && useRecoverySignIn) continue;
    const folder = path.join(appDirectory, '[locale]', destination);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'page.tsx'), `import { SyntheticDestination } from ${fixtureImport};
export default function Page(){return <SyntheticDestination destination=${JSON.stringify(destination)} />;}
`);
  }
  if (useRecoverySignIn) {
    const auth = path.join(appDirectory, '[locale]', '(authentication)');
    await mkdir(auth);
    await writeFile(path.join(auth, 'layout.tsx'), `import {Suspense,type ReactNode} from 'react';
import {AuthSessionRoot,AuthSessionAuthentication} from ${JSON.stringify(path.join(app, 'tests/browser/auth-session-fixture.tsx'))};
import {getNotificationMessages} from ${source('features/notifications/messages')};
export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:'en'|'sw'}>}){
  const {locale}=await params;const notifications=await getNotificationMessages(locale);
  return <Suspense><AuthSessionRoot locale={locale} notifications={notifications}><AuthSessionAuthentication
    origin=${JSON.stringify(publicOrigin)} locale={locale} notifications={notifications}>{children}
  </AuthSessionAuthentication></AuthSessionRoot></Suspense>;
}
`);
    for (const destination of ['sign-in', 'challenge']) {
      const folder = path.join(auth, destination);
      await mkdir(folder);
      await writeFile(path.join(folder, 'page.tsx'), `import {AuthenticationRouteContent} from ${source('features/authentication/route-content')};
import {getAuthenticationMessages} from ${source('features/authentication/messages')};
export default async function Page({params}:{params:Promise<{locale:'en'|'sw'}>}){
  const {locale}=await params;return <AuthenticationRouteContent locale={locale} messages={await getAuthenticationMessages(locale)}/>;
}`);
    }
  }
  await writeFile(path.join(appDirectory, '[locale]', 'page.tsx'), `import { SyntheticDestination } from ${fixtureImport};
export default function Page(){return <SyntheticDestination destination='public-home' />;}
`);
  const css = await readFile(path.join(appDirectory, 'review.css'), 'utf8');
  const sources = ['client-account', 'account-settings', 'client-dashboard', 'client-identity'];
  await writeFile(path.join(appDirectory, 'review.css'), css + '\n' + sources.map(name =>
    `@source ${JSON.stringify(path.join(app, 'src/features', name))};\n`).join(''));
}

function backend({ recoverySignIn = false } = {}) {
  const started = Date.now();
  const state = { viewer: 'synthetic-client-a', email: 'client@example.invalid', policy: 'client', active: true, locked: false, lastActivity: started,
    policyRevision: 1, draft: true, extraDraft: false, revision: 0, answers: { filingStatus: null, residenceState: null, dependentCount: null },
    nextCreate: 'normal', nextSave: 'normal', nextSignOut: 'normal', failNextStatus: false, denyStatus: false, identitySchemaAvailable: true,
    dialogDecision: false, profileGate: null, dashboardGate: null, activityGate: null, passkeysGate: null,
    draftOpenGate: null, saveGate: null, identityGate: null, passwordResetGate: null,
    passwordResetResponse: { status: 200, value: { status: true } }, expired: null,
    nativeSession: 'synthetic-native-session', signInId, pendingViewer: null };
  const calls = [], activityBodies = [], createBodies = [], saveBodies = [], passwordResetRequests = [], receipts = new Map();
  const intake = (taxFilingCaseId = caseId) => {
    const record = taxFilingCaseId === otherViewerCaseId || recoverySignIn && taxFilingCaseId === caseId
      ? { revision: 0, answers: { filingStatus: null, residenceState: null, dependentCount: null } } : state;
    return { taxFilingCaseId, taxYear: 2026, revision: record.revision,
      answers: { ...record.answers }, updatedAt: new Date(started + record.revision * 1000).toISOString() };
  };
  function policy() {
    if (!state.active) return { state: 'signed-out', policy: state.policy, reason: 'SESSION_REQUIRED',
      signInId: null, revision: null, serverNow: null, warningAt: null, idleExpiresAt: null, absoluteExpiresAt: null };
    const idle = state.lastActivity + (state.policy === 'staff' ? 300_000 : 900_000);
    const status = state.expired === 'SESSION_ABSOLUTE_EXPIRED' ? 'reauthentication-required' : state.locked || state.expired ? 'locked' : 'active';
    return { state: status, policy: state.policy, reason: state.expired ?? (state.locked ? 'SESSION_LOCKED' : null),
      signInId: state.signInId, revision: requestRevision(state.policyRevision), serverNow: new Date().toISOString(),
      warningAt: new Date(idle - 60_000).toISOString(), idleExpiresAt: new Date(idle).toISOString(),
      absoluteExpiresAt: new Date(started + 28_800_000).toISOString() };
  }
  function profile(session = policy()) {
    return { viewer: { userId: state.viewer, sessionId: state.nativeSession },
      account: { id: state.viewer, name: 'Amina Example', email: state.email, emailVerified: true },
      security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: true }, session };
  }
  function drafts() {
    if (state.viewer === 'synthetic-client-b') {
      const { taxFilingCaseId, taxYear, revision, updatedAt } = intake(otherViewerCaseId);
      return [{ taxFilingCaseId, taxYear, revision, updatedAt }];
    }
    if (!state.draft) return [];
    return (state.extraDraft ? [caseId, secondCaseId] : [caseId]).map(taxFilingCaseId => ({ taxFilingCaseId, taxYear: 2026,
      revision: state.revision, updatedAt: intake().updatedAt }));
  }
  function openDraft({ exactTaxFilingCaseId, preferredTaxFilingCaseId }) {
    const currentDrafts = drafts();
    const preferred = currentDrafts.find(draft => draft.taxFilingCaseId === preferredTaxFilingCaseId);
    const selected = exactTaxFilingCaseId ?? preferred?.taxFilingCaseId
      ?? (currentDrafts.length === 1 ? currentDrafts[0].taxFilingCaseId : null);
    if (!selected) return { viewerUserId: state.viewer, kind: 'chooser', drafts: currentDrafts };
    if (!currentDrafts.some(draft => draft.taxFilingCaseId === selected)) return { kind: 'unavailable', code: 'FORBIDDEN' };
    return { viewerUserId: state.viewer, intake: intake(selected), kind: 'selected' };
  }
  async function handle(request) {
    const url = new URL(request.url);
    const input = request.postData ? JSON.parse(request.postData) : null;
    calls.push({ path: url.pathname, method: request.method, operation: input?.operation ?? null });
    const reply = (value, status = 200) => ({ value, status });
    if (recoverySignIn && url.pathname === '/api/auth/sign-in/email') {
      const viewer = Object.keys(intakeViewers).find(id => intakeViewers[id] === input.email);
      assert.ok(viewer && input.password === fixturePassword, 'Use only the registered synthetic sign-in inputs.');
      state.pendingViewer = viewer;
      state.active = false;
      return reply({ twoFactorRedirect: true });
    }
    if (recoverySignIn && url.pathname === '/api/auth/two-factor/verify-totp') {
      assert.ok(state.pendingViewer && input.code === fixtureTotp && input.trustDevice === false, 'Require the simulated authenticator challenge.');
      state.viewer = state.pendingViewer;
      state.email = intakeViewers[state.viewer];
      state.pendingViewer = null;
      state.active = true;
      state.expired = null;
      state.locked = false;
      state.nativeSession = 'synthetic-fresh-session';
      state.signInId = freshSignInId;
      state.lastActivity = Date.now();
      return reply({ status: true });
    }
    if (recoverySignIn && ['/api/onboarding/status', '/api/auth/get-session'].includes(url.pathname)) {
      const account = state.active && !state.expired ? profile().account : null;
      const session = { id: state.nativeSession, factorMethod: 'totp' };
      if (url.pathname === '/api/auth/get-session') return reply(account ? { user: account, session } : null);
      return reply(account ? { state: 'authenticated', account, session, authenticator: 'verified',
        recoveryCodesVersion: fixtureRecoveryCodesVersion, recoveryCodesAcknowledgedVersion: fixtureRecoveryCodesVersion,
        hasPasskey: false, setupComplete: true } : { state: 'signed-out' });
    }
    if (url.pathname === passwordResetPath) {
      assert.equal(request.method, 'POST');
      const locale = Object.entries(request.headers).find(([name]) => name.toLowerCase() === 'x-jambo-finance-locale')?.[1];
      passwordResetRequests.push({ body: input, locale });
      const { passwordResetGate, passwordResetResponse } = state;
      if (passwordResetGate) await passwordResetGate.promise;
      return passwordResetResponse;
    }
    if (url.pathname === '/api/account/session/status') {
      if (state.denyStatus) return reply({ code: 'FORBIDDEN' }, 403);
      if (state.failNextStatus) {
        state.failNextStatus = false;
        return reply({ code: 'SESSION_UNAVAILABLE' }, 503);
      }
      return reply(policy());
    }
    if (url.pathname === '/api/account/session/activity') {
      activityBodies.push(input);
      if (state.activityGate) await state.activityGate.promise;
      state.lastActivity = Date.now(); state.policyRevision++;
      return reply(policy());
    }
    if (url.pathname === '/api/account/session/lock') { state.locked = true; state.policyRevision++; return reply(policy()); }
    if (url.pathname === '/api/auth/sign-out') {
      if (state.nextSignOut === 'unconfirmed') return reply({ code: 'REQUEST_UNCONFIRMED' }, 503);
      state.active = false; return reply({ success: true });
    }
    if (url.pathname === '/api/account/intake' && input.operation === 'admit') {
      if (recoverySignIn) calls.at(-1).admission = input.input;
      if (state.draftOpenGate) await state.draftOpenGate.promise;
      const session = policy();
      if (session.state !== 'active') return reply({ data: { session, profile: null, draft: null } });
      const { expectedViewerUserId, open } = input.input;
      return reply({ data: { session, profile: profile(session),
        draft: openDraft(!expectedViewerUserId || state.viewer === expectedViewerUserId ? open : {}) } });
    }
    if (!state.active || state.locked || state.expired) return reply({ code: 'UNAUTHORIZED' }, 401);
    if (url.pathname === '/api/account/profile') {
      if (state.profileGate) await state.profileGate.promise;
      return reply(profile());
    }
    if (url.pathname === '/api/account/dashboard' && request.method === 'GET') {
      if (state.dashboardGate) await state.dashboardGate.promise;
      const session = policy();
      const answeredCount = Object.values(state.answers).filter(answer => answer !== null).length;
      const summary = { viewerUserId: state.viewer, drafts: drafts().map(draft => ({ ...draft,
        answeredCount: recoverySignIn && draft.taxFilingCaseId !== secondCaseId ? 0 : answeredCount })) };
      return reply({ session, profile: profile(session), drafts: summary, staffAccess: false });
    }
    if (url.pathname === '/api/account/passkeys' && request.method === 'GET') {
      if (state.passkeysGate) await state.passkeysGate.promise;
      return reply({ viewer: { userId: state.viewer, sessionId: state.nativeSession }, nextCursor: null,
        passkeys: [{ id: 'synthetic-key', name: 'Example passkey', createdAt: null }] });
    }
    if (url.pathname === '/api/account/identity-review' && request.method === 'GET') {
      const taxFilingCaseId = url.searchParams.get('taxFilingCaseId');
      assert.ok(drafts().some(draft => draft.taxFilingCaseId === taxFilingCaseId));
      if (state.identityGate) await state.identityGate.promise;
      if (!state.identitySchemaAvailable) return reply({ code: 'IDENTITY_UNAVAILABLE' }, 503);
      return reply({ data: { viewerUserId: state.viewer, taxFilingCaseId, taxYear: 2026, subjectId: null, inputRevision: 0,
        state: 'not-submitted', submission: null, collectionEnabled: false, taxDocumentUploadEnabled: false } });
    }
    if (url.pathname !== '/api/account/intake') return reply({ code: 'FIXTURE_CLOSED' }, 503);
    const envelope = (taxFilingCaseId = caseId) => ({ data: { viewerUserId: state.viewer, intake: intake(taxFilingCaseId) } });
    if (input.operation === 'list') return reply({ data: { viewerUserId: state.viewer, drafts: drafts() } });
    if (input.operation === 'open') {
      if (state.draftOpenGate) await state.draftOpenGate.promise;
      if (!state.active || state.locked) return reply({ code: 'UNAUTHORIZED' }, 401);
      const draft = openDraft(input.input);
      return draft.kind === 'unavailable' ? reply({ code: draft.code }, 403) : reply({ data: draft });
    }
    if (input.operation === 'read') {
      assert.ok(drafts().some(draft => draft.taxFilingCaseId === input.input.taxFilingCaseId));
      return reply(envelope(input.input.taxFilingCaseId));
    }
    if (input.operation === 'create-or-resume') {
      if (state.extraDraft) return reply({ code: 'INTAKE_SELECTION_REQUIRED' }, 409);
      createBodies.push(request.postData);
      state.draft = true;
      if (state.nextCreate === 'commit-unconfirmed') { state.nextCreate = 'normal'; return { fail: true }; }
      return reply(envelope());
    }
    assert.equal(input.operation, 'save'); saveBodies.push(request.postData);
    if (state.saveGate) await state.saveGate.promise;
    const fingerprint = JSON.stringify(input.input), prior = receipts.get(input.input.requestId);
    if (prior) return prior.fingerprint === fingerprint ? reply(prior.result) : reply({ code: 'REQUEST_KEY_REUSED' }, 409);
    if (state.nextSave === 'conflict') {
      state.nextSave = 'normal'; state.revision++; state.answers = { ...state.answers, dependentCount: 4 };
      return reply({ code: 'INTAKE_CHANGED' }, 409);
    }
    if (input.input.expectedRevision !== state.revision) return reply({ code: 'INTAKE_CHANGED' }, 409);
    state.revision++; state.answers = { ...input.input.answers };
    const result = envelope(input.input.taxFilingCaseId); receipts.set(input.input.requestId, { fingerprint, result });
    if (state.nextSave === 'commit-unconfirmed') { state.nextSave = 'normal'; return { fail: true }; }
    return reply(result);
  }
  return { state, calls, activityBodies, createBodies, saveBodies, passwordResetRequests, handle };
}

async function waitFor(page, fn, argument, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await page.eval(fn, argument)) return;
    await delay(60);
  }
  const observed = await page.eval(() => ({ path: location.pathname, visibility: document.visibilityState,
    content: document.querySelector('main')?.innerText.slice(0, 600) }));
  throw new Error(`Browser condition timed out: ${fn.toString().slice(0, 100)}\n${JSON.stringify(observed)}`);
}
async function click(page, selector) {
  const box = await page.eval(selector => { const node = document.querySelector(selector); if (!node || node.disabled) return null;
    node.scrollIntoView({ block: 'center' }); const rect = node.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }; }, selector);
  assert.ok(box, `Clickable source element: ${selector}`);
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...box });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...box });
}
async function clickText(page, text) {
  const selector = await page.eval(text => {
    const nodes = [...document.querySelectorAll('button,a')];
    const node = nodes.find(node => node.textContent.trim() === text && node.getClientRects().length && !node.disabled);
    if (!node) return null; node.dataset.fixtureClick = 'target'; return '[data-fixture-click="target"]';
  }, text);
  assert.ok(selector, `Rendered action: ${text}`);
  try { await click(page, selector); }
  finally { await page.eval(() => document.querySelectorAll('[data-fixture-click]').forEach(node => node.removeAttribute('data-fixture-click'))); }
}
async function typeNumber(page, value) {
  await click(page, '#intake-dependents');
  await page.eval(() => document.querySelector('#intake-dependents').select());
  await page.send('Input.insertText', { text: String(value) });
  await waitFor(page, value => document.querySelector('#intake-dependents')?.value === String(value), value);
}
async function choose(page, selector, value, expected = value) {
  // Headless macOS native-select key handling is not reliable here. Exercise
  // the real React change handler explicitly; this is not a native-keyboard claim.
  assert.equal(await page.eval(({ selector, value }) => {
    const node = document.querySelector(selector);
    if (!node || ![...node.options].some(option => option.value === value)) return false;
    node.focus(); node.value = value; node.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, { selector, value }), true);
  try {
    await waitFor(page, ({ selector, value }) => document.querySelector(selector)?.value === value, { selector, value: expected });
  } catch (error) {
    const actual = await page.eval(selector => ({ value: document.querySelector(selector)?.value,
      active: document.activeElement?.outerHTML, excerpt: document.body.innerText.slice(-1200) }), selector);
    throw new Error(`Select ${selector}: expected ${expected}, observed ${JSON.stringify(actual)}; ${error.message}`, { cause: error });
  }
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

async function setVisibility(page, visibility) {
  await page.eval(visibility => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    document.dispatchEvent(new Event('visibilitychange'));
  }, visibility);
}

function accessSkeleton(page, screen, protectedSelector, locale) {
  const { intake } = catalog[locale];
  const retiredNotices = locale === 'sw'
    ? ['Tunakagua ufikiaji wa akaunti…', 'Tunakagua kama unaweza kufikia akaunti…',
      'Tunakagua kama unaweza kufikia sehemu hii…', 'Tunafungua muhtasari wako…', 'Subiri kidogo…']
    : ['Checking account access…', 'Checking your access…', 'Loading your account…', 'Loading your dashboard…'];
  return waitFor(page, ({ screen, protectedSelector, notices }) => {
    const skeleton = document.querySelector(`[data-account-skeleton="${screen}"]`);
    const visibleNotice = [...document.querySelectorAll('main :is(h1, h2, p, [role="status"])')].some(node =>
      notices.includes(node.textContent.trim()) && !node.closest('.sr-only,[hidden]') && node.getClientRects().length);
    return Boolean(skeleton?.getBoundingClientRect().height)
      && skeleton.closest('.account-content')?.getAttribute('aria-busy') === 'true'
      && !document.querySelector(protectedSelector) && !visibleNotice;
  }, { screen, protectedSelector,
    notices: [...retiredNotices, intake.loading] });
}

async function accessGeometry(page, selectors) {
  return page.eval(async selectors => {
    await document.fonts.ready;
    await new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
    const boxes = Object.fromEntries(selectors.map(selector => {
      const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
      return [selector, [x, y + window.scrollY, width, height].map(value => Math.round(value))];
    }));
    return { scroll: Math.round(window.scrollY), boxes };
  }, selectors);
}

async function recordLayoutShifts(page, includeRecentInput = false) {
  assert.equal(await page.eval(includeRecentInput => {
    if (!window.PerformanceObserver.supportedEntryTypes.includes('layout-shift')) return false;
    const shifts = [];
    const record = entries => shifts.push(...entries.filter(entry => includeRecentInput || !entry.hadRecentInput).map(entry => entry.value));
    const observer = new window.PerformanceObserver(list => record(list.getEntries()));
    observer.observe({ type: 'layout-shift' });
    window.fixtureLayoutShifts = () => {
      record(observer.takeRecords()); observer.disconnect(); return shifts;
    };
    return true;
  }, includeRecentInput), true, 'The browser can record layout shifts.');
}

async function layoutShifts(page) {
  return page.eval(() => window.fixtureLayoutShifts());
}

async function run({ publicOrigin, child }, selection) {
  await mkdir(outputRoot, { recursive: true });
  const output = await mkdtemp(path.join(outputRoot, 'run-'));
  process.stdout.write(`Account browser evidence: ${output}\n`);
  const before = await hashes();
  const recoverySignIn = selection === 'intake-recovery';
  const receipt = { selection, scope: 'Actual Dashboard, Account and Intake UI with a shared layout and fictional HTTP responses.',
    limits: ['No real Auth, credentials, account, database, provider, mail or migration.',
      recoverySignIn ? 'Actual routed sign-in and authenticator forms use synthetic HTTP responses. No native cookie or database proof.'
        : 'Sign-in/password-reset destinations are route markers, not native ceremony evidence.',
      'Dashboard, Account access layout and Intake use actual Chromium tab visibility. Other focus and select changes can be synthetic.',
      'Tab-return shifts are measured before departure. Entry and renewal measure the held UI to its reveal. No physical-device, passkey, assistive-technology or native-language acceptance.'],
    node: process.version, startedAt: new Date().toISOString(), sourceHashes: before, screenshots: [], flows: [],
    dialogs: [], canceledRequests: [], externalRequests: [], errors: [] };
  let browser;
  async function coverPage(page, selector) {
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', newWindow: false, background: false });
    const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
    const covering = new Page(browser, targetId, sessionId);
    try {
      await covering.send('Page.bringToFront');
      await waitFor(page, selector => document.visibilityState === 'hidden' && !document.querySelector(selector), selector);
      return covering;
    } catch (error) { await covering.close(); throw error; }
  }
  async function captureAccess(page, name) {
    const file = name + '.png';
    await page.screenshot({ path: path.join(output, file), format: 'png' });
    receipt.screenshots.push({ file });
  }
  async function scenario(theme = 'light', width = 1440, height = 900) {
    const model = backend({ recoverySignIn });
    const page = await browser.newPage({ width, height });
    await page.send('Page.bringToFront');
    const send = page.send.bind(page);
    page.send = (method, parameters = {}, timeout) => send(method, method === 'Page.handleJavaScriptDialog'
      ? { ...parameters, accept: model.state.dialogDecision } : parameters, timeout);
    const stopDialog = browser.on(page.sessionId, 'Page.javascriptDialogOpening', event => {
      receipt.dialogs.push({ type: event.type, message: event.message, accepted: model.state.dialogDecision });
    });
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('jambo-finance-theme',${JSON.stringify(theme)});` });
    await page.send('Network.enable');
    const canceled = new Set();
    const stopNetwork = browser.on(page.sessionId, 'Network.loadingFailed', event => {
      if (event.canceled) canceled.add(event.requestId);
    });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    const stopFetch = browser.on(page.sessionId, 'Fetch.requestPaused', event => {
      void (async () => {
        const url = new URL(event.request.url);
        if (url.origin !== publicOrigin) { receipt.externalRequests.push({ origin: url.origin });
          await page.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }); return; }
        if (!url.pathname.startsWith('/api/')) { await page.send('Fetch.continueRequest', { requestId: event.requestId }); return; }
        const result = await model.handle(event.request);
        if (result.fail) { await page.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Failed' }); return; }
        await page.send('Fetch.fulfillRequest', { requestId: event.requestId, responseCode: result.status,
          responseHeaders: [{ name: 'content-type', value: 'application/json' }, { name: 'cache-control', value: 'private, no-store' },
            ...(result.headers ?? [])],
          body: Buffer.from(JSON.stringify(result.value)).toString('base64') });
      })().catch(async error => {
        // An Intake concealment can abort an intercepted request before the
        // synthetic handler replies. Match that cancellation to the same request.
        if (error.message === 'Invalid InterceptionId.' && event.networkId) {
          await delay(0);
          if (canceled.has(event.networkId)) {
            receipt.canceledRequests.push(new URL(event.request.url).pathname);
            return;
          }
        }
        receipt.errors.push({ kind: 'fixture-handler', message: error.message,
          method: event.request.method, path: new URL(event.request.url).pathname });
      });
    });
    async function goto(pathname) {
      await page.goto(publicOrigin + pathname, { settleMs: 100 });
      await waitFor(page, () => !!document.querySelector('#profile,.account-intake-form,.account-draft-list,.account-sheet>.account-access,[data-account-skeleton],[data-fixture-destination],.staff-session-panel,.client-dashboard,[data-conversation-slot]'));
    }
    return { page, model, goto, async close() { receipt.errors.push(...page.consoleErrors.map(message => ({ kind: 'page', message })));
      stopFetch(); stopDialog(); await page.close(); stopNetwork(); } };
  }

  async function intakeRecovery() {
    const fields = '#intake-dependents';
    for (const [locale, viewer, expiry] of [
      ['en', 'synthetic-client-a', 'SESSION_IDLE_EXPIRED'],
      ['sw', 'synthetic-client-b', 'SESSION_ABSOLUTE_EXPIRED'],
    ]) {
      const current = await scenario('light', 390, 844);
      const { page, model } = current;
      let covering;
      try {
        model.state.extraDraft = true;
        await current.goto(`/${locale}/dashboard`);
        await waitFor(page, id => document.querySelectorAll('button[data-dashboard-draft]').length === 2
          && Boolean(document.querySelector(`button[data-dashboard-draft="${id}"]`)), secondCaseId);
        assert.equal(await page.eval(() => document.querySelector('button[data-dashboard-draft]').dataset.dashboardDraft), caseId);
        await click(page, `button[data-dashboard-draft="${secondCaseId}"]`);
        await waitFor(page, pathname => location.pathname === pathname && Boolean(document.querySelector('#intake-dependents')),
          `/${locale}${exactIntakePath(secondCaseId)}`);
        await choose(page, '#intake-filing-status', 'single');
        await choose(page, '#intake-residence-state', 'CA');
        await typeNumber(page, 2);
        model.state.nextSave = 'commit-unconfirmed';
        await clickText(page, catalog[locale].intake.save);
        await waitFor(page, message => document.querySelector('.account-status')?.textContent === message, catalog[locale].intake.saveUnconfirmed);
        assert.equal(await page.eval(saved => document.querySelector('.account-status')?.textContent === saved, catalog[locale].intake.saved), false);
        await click(page, '.account-intake-form .account-action-row button');
        await waitFor(page, message => document.querySelector('.account-status')?.textContent === message, catalog[locale].intake.saved);
        assert.equal(model.state.revision, 1);
        assert.equal(model.saveBodies.length, 2);
        assert.equal(model.saveBodies[0], model.saveBodies[1]);
        assert.equal(JSON.parse(model.saveBodies[0]).input.taxFilingCaseId, secondCaseId);

        covering = await coverPage(page, fields);
        model.state.expired = expiry;
        await page.send('Page.bringToFront');
        await waitFor(page, locale => location.pathname === `/${locale}/sign-in`
          && new URLSearchParams(location.search).get('resume') === '1'
          && Boolean(document.querySelector('input[name="email"]')), locale);
        const recovery = await page.eval(() => {
          const hint = JSON.parse(sessionStorage.getItem('jambo-finance:client-session-recovery'));
          return { hint, privateFields: Boolean(document.querySelector('.account-intake-form')),
            recoveryFlag: location.search, width: innerWidth };
        });
        assert.equal(recovery.width, 390);
        assert.equal(recovery.privateFields, false);
        assert.equal(recovery.recoveryFlag.includes(secondCaseId), false);
        assert.deepEqual(Object.keys(recovery.hint).sort(), ['draftId', 'expiresAt', 'pathname', 'state', 'viewerUserId']);
        assert.equal(recovery.hint.draftId, secondCaseId);
        assert.equal(recovery.hint.pathname, exactIntakePath(secondCaseId));
        assert.equal(recovery.hint.state, 'pending');
        const afterExpiry = model.calls.length;
        const type = async (selector, value) => { await click(page, selector); await page.send('Input.insertText', { text: value }); };
        await type('input[name="email"]', intakeViewers[viewer]);
        await type('input[name="currentPassword"]', fixturePassword);
        await click(page, '.authentication-form button[type="submit"]');
        await waitFor(page, locale => location.pathname === `/${locale}/challenge`
          && new URLSearchParams(location.search).get('resume') === '1'
          && Boolean(document.querySelector('input[name="signInCode"]')), locale);
        assert.equal(await page.eval(() => Boolean(document.querySelector('.account-intake-form'))), false);
        await type('input[name="signInCode"]', fixtureTotp);
        await click(page, '.authentication-form button[type="submit"]');
        if (viewer === 'synthetic-client-a') {
          await waitFor(page, pathname => location.pathname === pathname
            && document.querySelector('#intake-dependents')?.value === '2'
            && document.querySelector('#intake-filing-status')?.value === 'single'
            && document.querySelector('#intake-residence-state')?.value === 'CA', `/${locale}${exactIntakePath(secondCaseId)}`);
          assert.deepEqual(model.calls.slice(afterExpiry).filter(call => call.operation === 'admit').map(call => call.admission), [
            { open: { exactTaxFilingCaseId: secondCaseId }, expectedViewerUserId: viewer },
          ]);
        } else {
          await waitFor(page, ({ locale, id }) => location.pathname === `/${locale}/dashboard`
            && document.querySelector('button[data-dashboard-draft]')?.dataset.dashboardDraft === id,
          { locale, id: otherViewerCaseId });
          assert.equal(await page.eval(() => Boolean(document.querySelector('.account-intake-form'))), false);
          assert.equal(model.calls.slice(afterExpiry).some(call => call.operation === 'admit' || call.operation === 'read'), false);
        }
        assert.equal(await page.eval(() => sessionStorage.getItem('jambo-finance:client-session-recovery')), null);
        assert.equal(model.calls.some(call => call.operation === 'create-or-resume'), false);
        assert.equal(model.saveBodies.length, 2, 'Sign-in never replays Save.');
        assert.equal(model.state.revision, 1, 'Retry and sign-in do not add a write.');
        await captureAccess(page, `intake-recovery-${locale}`);
        receipt.flows.push({ name: 'Phone Intake save, expiry and routed sign-in', viewport: [390, 844], locale, expiry,
          exactOriginalCaseRestored: viewer === 'synthetic-client-a', unrelatedCaseHidden: viewer === 'synthetic-client-b',
          confirmedRevision: 1, exactRetry: true, recoveryCreates: 0, recoverySaves: 0 });
      } finally { await covering?.close(); await current.close(); }
    }
  }

  async function renderLayouts() {
    const phones = [[320, 568], [390, 844]];
    const viewports = selection === 'mobile' ? phones : [...phones, [320, 740], [768, 1024], [1440, 900]];
    for (const locale of ['en', 'sw']) for (const theme of ['light', 'dark']) {
      for (const [width, height] of viewports) {
        const current = await scenario(theme, width, height);
        try {
          for (const screen of ['account', 'intake']) {
            await current.goto(`/${locale}/account${screen === 'intake' ? '/intake' : ''}`);
            await waitFor(current.page, screen => screen === 'intake' ? !!document.querySelector('form.account-intake-form') : !!document.querySelector('#profile'), screen);
            await current.page.eval(async () => { await document.fonts.ready;
              await Promise.all([...document.images].map(image => image.decode().catch(() => {}))); });
            const metrics = await current.page.eval(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
              theme: document.documentElement.dataset.theme, lang: document.documentElement.lang,
              profileInputs: document.querySelectorAll('#profile input,#profile select,#profile textarea').length,
              storageKeys: Object.keys(localStorage), sessionStorageLength: sessionStorage.length,
              privateStorage: [localStorage, sessionStorage].some(storage => Object.keys(storage).some(key =>
                /synthetic-client|synthetic-native-session|client@example.invalid|Amina Example|dependentCount/.test(storage.getItem(key) ?? ''))),
              heading: document.querySelector('main h1')?.textContent }));
            if (width < 400) {
              const geometry = await current.page.eval(() => {
                const toolbar = document.querySelector('.staff-session-toolbar');
                const lock = toolbar?.querySelector('button:not([data-reserved])')?.getBoundingClientRect();
                const heading = document.querySelector('.account-heading h1')?.getBoundingClientRect();
                return { height: window.innerHeight, toolbarHeight: toolbar?.getBoundingClientRect().height,
                  lock: lock?.toJSON(), heading: heading?.toJSON() };
              });
              const { lock, heading } = geometry;
              assert.equal(geometry.height, height);
              assert.ok(lock && lock.width >= 44 && lock.height >= 44 && lock.top >= 0
                && lock.right <= width + 1 && lock.bottom <= height, JSON.stringify(geometry));
              assert.ok(heading && heading.top >= lock.bottom && heading.bottom <= height, JSON.stringify(geometry));
              metrics.mobile = geometry;
            }
            assert.ok(metrics.scrollWidth <= width + 1, JSON.stringify(metrics)); assert.equal(metrics.theme, theme);
            assert.equal(metrics.lang, locale === 'sw' ? 'sw-TZ' : 'en'); assert.equal(metrics.profileInputs, 0);
            assert.equal(metrics.privateStorage, false);
            const filename = `${screen}-${locale}-${theme}-${width}x${height}.png`;
            await current.page.screenshot({ path: path.join(output, filename), format: 'png', fullPage: true });
            receipt.screenshots.push({ filename, locale, theme, width, height, ...metrics });
          }
        } catch (error) {
          receipt.failedLayout = { locale, theme, width, height, requests: current.model.calls };
          throw error;
        } finally { await current.close(); }
        process.stdout.write(`Rendered ${locale}/${theme}/${width}x${height}: Account and Intake\n`);
      }
    }
  }

  async function keepWorking() {
    const toolbar = '[data-client-session-toolbar]';
    const selectors = ['.account-masthead', '.account-session', '.account-heading', '#profile'];
    for (const [locale, width, height] of [['en', 1440, 900], ['sw', 320, 568]]) {
      const warning = await scenario('light', width, height);
      const activity = deferred();
      warning.model.state.lastActivity = Date.now() - 841_000;
      warning.model.state.activityGate = activity;
      const labels = catalog[locale].overview.session;
      try {
        await warning.goto(`/${locale}/account`);
        await waitFor(warning.page, ({ toolbar, title }) => Boolean(document.querySelector('#profile'))
          && document.querySelector(`${toolbar}[data-client-session-warning] [role="status"]`)?.textContent.includes(title),
        { toolbar, title: labels.warningTitle });
        const warningLayout = await accessGeometry(warning.page, selectors);
        const controls = await warning.page.eval(toolbar => [...document.querySelectorAll(`${toolbar} button`)]
          .map(button => ({ label: button.textContent.trim(), bounds: button.getBoundingClientRect().toJSON(), enabled: !button.disabled })), toolbar);
        for (const label of [labels.keepWorking, labels.lockNow]) {
          const control = controls.find(button => button.label === label);
          assert.ok(control?.enabled && control.bounds.width >= 44 && control.bounds.height >= 44
            && control.bounds.left >= 0 && control.bounds.right <= width + 1, JSON.stringify(controls));
        }
        assert.deepEqual(warning.model.activityBodies, []);
        await recordLayoutShifts(warning.page);
        const revision = requestRevision(warning.model.state.policyRevision);
        await clickText(warning.page, labels.keepWorking);
        // Let the input exclusion window pass before releasing the response.
        await delay(550);
        activity.resolve();
        await waitFor(warning.page, ({ toolbar, label }) => document.querySelector(`${toolbar}:not([data-client-session-warning]) button:not([data-reserved])`)
          ?.textContent.trim() === label && Boolean(document.querySelector('#profile')), { toolbar, label: labels.lockNow });
        assert.deepEqual(warning.model.activityBodies, [{ signInId, revision }]);
        assert.deepEqual(await accessGeometry(warning.page, selectors), warningLayout);
        const shifts = await layoutShifts(warning.page);
        assert.deepEqual(shifts, []);
        receipt.flows.push({ name: 'Keep working renews the warned session without moving the page', locale, width, height, shifts });
      } finally { activity.resolve(); await warning.close(); }
    }

    const lock = await scenario('light', 390, 844);
    lock.model.state.lastActivity = Date.now() - 841_000;
    const labels = catalog.en.overview.session;
    try {
      await lock.goto('/en/account');
      await waitFor(lock.page, selector => Boolean(document.querySelector(selector) && document.querySelector('#profile')),
        `${toolbar}[data-client-session-warning]`);
      await clickText(lock.page, labels.lockNow);
      await waitFor(lock.page, title => !document.querySelector('#profile,.passkey-manager')
        && [...document.querySelectorAll('main h2')].some(node => node.textContent === title), labels.lockedTitle);
      assert.deepEqual(lock.model.activityBodies, [], 'The explicit lock click does not renew the warned session.');
      assert.equal(lock.model.calls.filter(call => call.path === '/api/account/session/lock' && call.method === 'POST').length, 1);
      receipt.flows.push({ name: 'Lock now from the idle warning conceals Account without renewing activity' });
    } finally { await lock.close(); }
  }

  async function dashboardAccessLayout() {
    const protectedSelector = '[data-dashboard-draft],.dashboard-hero img,.dashboard-draft-row h2';
    const pageShell = ['.account-masthead', '.account-session'];
    const shell = [...pageShell, '.account-content'];
    const welcome = [...pageShell, '.dashboard-hero', '.dashboard-case-meta'];
    const dashboardRequest = call => call.path === '/api/account/dashboard' && call.method === 'GET';
    for (const [locale, width, height, hasList] of [['en', 1440, 900, false], ['sw', 390, 650, true]]) {
      const current = await scenario('light', width, height);
      const { page, model } = current;
      const cold = deferred(), admission = deferred();
      let covering;
      model.state.extraDraft = hasList;
      model.state.dashboardGate = cold;
      const ready = () => waitFor(page, ({ protectedSelector, hasList }) => Boolean(document.querySelector(protectedSelector))
        && document.querySelectorAll('.dashboard-drafts [data-dashboard-draft]').length === (hasList ? 2 : 0),
      { protectedSelector, hasList });
      try {
        await current.goto(`/${locale}/dashboard`);
        await accessSkeleton(page, 'dashboard', protectedSelector, locale);
        await recordLayoutShifts(page);
        // On a cold read the number of drafts is unknown until admission.
        const coldSelectors = hasList ? pageShell : welcome;
        const coldLayout = await accessGeometry(page, coldSelectors);
        // Exercise the old notice's 600ms reveal threshold.
        await delay(700);
        await accessSkeleton(page, 'dashboard', protectedSelector, locale);
        model.state.dashboardGate = null;
        cold.resolve();
        await ready();
        assert.deepEqual(await accessGeometry(page, coldSelectors), coldLayout);
        const coldShifts = await layoutShifts(page);
        assert.deepEqual(coldShifts, []);
        receipt.flows.push({ name: hasList ? 'Cold Dashboard draft list keeps the masthead and session toolbar stable'
          : 'Cold Dashboard welcome skeleton holds the hero and metadata geometry', locale, width, height, shifts: coldShifts });
        assert.equal(model.calls.filter(dashboardRequest).length, 1, 'One Dashboard read on entry.');
        if (hasList) await page.eval(() => window.scrollTo(0, 300));
        const dashboardLayout = await accessGeometry(page, shell);
        if (hasList) {
          assert.ok(dashboardLayout.scroll > 0);
          assert.equal(await page.eval(() => Math.round(document.querySelector('.account-masthead').getBoundingClientRect().top)), 0);
          await captureAccess(page, 'dashboard-mobile-before');
        }
        await page.eval(() => window.dispatchEvent(new Event('focus')));
        assert.equal(model.calls.filter(dashboardRequest).length, 1, 'Visible focus does not request Dashboard data.');

        await recordLayoutShifts(page, true);
        covering = await coverPage(page, protectedSelector);
        assert.equal(await page.eval(() => Math.round(window.scrollY)), dashboardLayout.scroll);
        model.state.dashboardGate = admission;
        await page.send('Page.bringToFront');
        await waitFor(page, () => document.visibilityState === 'visible');
        await waitFor(page, variant => Boolean(document.querySelector(`[data-dashboard-skeleton="${variant}"]`)), hasList ? 'drafts' : 'hero');
        await accessSkeleton(page, 'dashboard', protectedSelector, locale);
        if (hasList) {
          assert.equal(await page.eval(() => document.querySelectorAll('.dashboard-skeleton .dashboard-draft-row').length), 2);
        }
        assert.deepEqual(await accessGeometry(page, shell), dashboardLayout);
        await delay(700);
        await accessSkeleton(page, 'dashboard', protectedSelector, locale);
        if (hasList) await captureAccess(page, 'dashboard-mobile-checking');
        model.state.dashboardGate = null;
        admission.resolve();
        await ready();
        assert.deepEqual(await accessGeometry(page, shell), dashboardLayout);
        if (hasList) await captureAccess(page, 'dashboard-mobile-after');
        const shifts = await layoutShifts(page);
        assert.deepEqual(shifts, []);
        assert.equal(model.calls.filter(dashboardRequest).length, 2, 'One Dashboard read on return from hidden.');
        receipt.flows.push({ name: 'Dashboard replaces the matching skeleton in place after one authorized read',
          variant: hasList ? 'draft list' : 'welcome', locale, width, height, scroll: dashboardLayout.scroll, shifts });
      } finally { cold.resolve(); admission.resolve(); await covering?.close(); await current.close(); }
    }
  }

  async function conversationSlotLayout() {
    for (const [locale, theme, width, height] of [['en', 'light', 1440, 900], ['sw', 'dark', 390, 844]]) {
      const current = await scenario(theme, width, height);
      const { page, model } = current;
      const admission = deferred();
      const composer = '#synthetic-composer';
      let covering;
      const measure = () => page.eval(() => {
        const box = selector => document.querySelector(selector).getBoundingClientRect();
        const history = document.querySelector('[aria-label="Synthetic history"]');
        return { slotTop: box('[data-conversation-slot]').top, toolbarBottom: box('.account-session').bottom,
          shellBottom: box('.client-account').bottom, composerBottom: box('#synthetic-composer').bottom,
          sendBottom: box('#synthetic-composer + button').bottom, scroll: window.scrollY,
          historyScroll: history.scrollTop, historyHeight: history.clientHeight, historyExtent: history.scrollHeight };
      });
      try {
        await current.goto(`/${locale}${conversationPath}`);
        await waitFor(page, selector => Boolean(document.querySelector(selector)), composer);
        const opened = await measure();
        assert.ok(opened.slotTop >= opened.toolbarBottom);
        assert.ok(opened.sendBottom <= height);
        assert.ok(opened.historyExtent > opened.historyHeight || width > 1000);
        if (width < 1000) {
          await click(page, composer);
          // A keyboard can resize the visual viewport without resizing layout.
          await page.eval(() => {
            Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 540 });
            window.visualViewport.dispatchEvent(new Event('resize'));
          });
          const reduced = await measure();
          assert.equal(Math.round(reduced.shellBottom), 540);
          assert.ok(reduced.sendBottom <= 540 && reduced.composerBottom <= 540);
          assert.equal(await page.eval(() => document.activeElement.id), 'synthetic-composer');
          assert.ok(reduced.historyHeight < opened.historyHeight);
          await page.eval(() => { document.querySelector('[aria-label="Synthetic history"]').scrollTop = 100; });
          const scrolled = await measure();
          assert.ok(scrolled.historyScroll > 0);
          assert.equal(scrolled.scroll, 0);
          assert.equal(scrolled.composerBottom, reduced.composerBottom);
          await page.eval(() => {
            Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 320 });
            window.visualViewport.dispatchEvent(new Event('resize'));
          });
          assert.equal(await page.eval(() => document.querySelector('.client-account').hasAttribute('data-conversation-in-flow')), true);
          await page.eval(() => {
            Reflect.deleteProperty(window.visualViewport, 'height');
            Object.defineProperty(window.visualViewport, 'scale', { configurable: true, value: 2 });
            window.visualViewport.dispatchEvent(new Event('resize'));
          });
          assert.equal(await page.eval(() => document.querySelector('.client-account').hasAttribute('data-conversation-in-flow')), true);
          await page.eval(() => {
            Reflect.deleteProperty(window.visualViewport, 'scale');
            window.visualViewport.dispatchEvent(new Event('resize'));
          });
          assert.equal(await page.eval(() => document.querySelector('.client-account').hasAttribute('data-conversation-in-flow')), false);
          assert.equal(Math.round((await measure()).shellBottom), height);
        }
        covering = await coverPage(page, composer);
        model.state.profileGate = admission;
        await page.send('Page.bringToFront');
        await accessSkeleton(page, 'conversation', composer, locale);
        model.state.profileGate = null;
        admission.resolve();
        await waitFor(page, selector => Boolean(document.querySelector(selector)), composer);
        await click(page, `.client-account-navigation a[href="/${locale}/dashboard"]`);
        await waitFor(page, () => location.pathname.endsWith('/dashboard') && !document.querySelector('[data-conversation-detail]'));
        assert.equal(await page.eval(() => document.querySelector('.client-account').style.getPropertyValue('--account-viewport-height')), '');
        receipt.flows.push({ name: 'Conversation slot consumes remaining height, conceals on tab return, and releases sizing on navigation',
          locale, theme, width, height, simulatedVisualViewportHeight: width < 1000 ? 540 : null,
          simulatedDocumentFallback: width < 1000 ? { viewportHeight: 320, zoomScale: 2 } : null });
      } finally { admission.resolve(); await covering?.close(); await current.close(); }
    }
  }

  async function accountAccessLayout() {
    const selectors = ['.account-masthead', '.account-session', '.account-heading', '.account-content'];
    for (const [width, height] of [[1440, 900], [390, 650]]) {
      const current = await scenario('light', width, height);
      const { page, model } = current;
      const entry = deferred(), admission = deferred(), savedPasskeys = deferred();
      let covering;
      try {
        model.state.profileGate = entry;
        await current.goto('/en/account');
        await accessSkeleton(page, 'overview', '#profile,.passkey-manager', 'en');
        const entryShell = selectors.slice(0, -1);
        const entryLayout = await accessGeometry(page, entryShell);
        await recordLayoutShifts(page, true);
        entry.resolve();
        await waitFor(page, () => !!document.querySelector('#profile') && !!document.querySelector('.passkey-list-item h5'));
        assert.deepEqual(await accessGeometry(page, entryShell), entryLayout);
        const entryShifts = await layoutShifts(page);
        assert.deepEqual(entryShifts, []);
        await page.eval(() => {
          document.querySelector('.account-local-nav a').focus({ preventScroll: true });
          window.scrollTo(0, document.documentElement.scrollHeight);
        });
        const admitted = await accessGeometry(page, selectors);
        assert.ok(admitted.scroll > 0);
        if (width === 1440) await captureAccess(page, 'account-desktop-before');
        await recordLayoutShifts(page, true);
        covering = await coverPage(page, '#profile,.passkey-manager');
        assert.equal(await page.eval(() => Math.round(window.scrollY)), admitted.scroll);
        model.state.profileGate = admission;
        model.state.passkeysGate = savedPasskeys;
        await page.send('Page.bringToFront');
        await accessSkeleton(page, 'overview', '#profile,.passkey-manager', 'en');
        await delay(700);
        assert.deepEqual(await accessGeometry(page, selectors), admitted);
        assert.equal(await page.eval(() => {
          const bounds = document.querySelector('.account-page-skeleton').getBoundingClientRect();
          return document.activeElement?.id === 'account-content' && bounds.top < window.innerHeight && bounds.bottom > 0;
        }), true, 'Pending content is visible at the retained scroll position and focus stays in the safe main.');
        if (width === 1440) await captureAccess(page, 'account-desktop-checking');
        admission.resolve();
        await waitFor(page, () => !!document.querySelector('main [data-account-settings-pending]')
          && !document.querySelector('.passkey-list-item h5'));
        assert.deepEqual(await accessGeometry(page, selectors), admitted);
        savedPasskeys.resolve();
        await waitFor(page, () => !!document.querySelector('.passkey-list-item h5'));
        assert.deepEqual(await accessGeometry(page, selectors), admitted);
        assert.equal(await page.eval(() => document.activeElement?.id), 'account-content');
        const shifts = await layoutShifts(page);
        assert.deepEqual(shifts, []);
        if (width === 1440) await captureAccess(page, 'account-desktop-after');
        await covering.close(); covering = await coverPage(page, '#profile');
        model.state.denyStatus = true;
        await page.send('Page.bringToFront');
        await waitFor(page, label => document.querySelector('main [role="alert"]')?.textContent === label, catalog.en.overview.session.deniedBody);
        assert.equal(await page.eval(() => !!document.querySelector('#profile,.passkey-manager')), false);
        assert.equal(await page.eval(() => document.querySelector('main h1')?.textContent), catalog.en.overview.title);
        model.state.denyStatus = false;
        await clickText(page, catalog.en.overview.access.retry);
        await waitFor(page, () => !!document.querySelector('#profile'));
        receipt.flows.push({ name: 'Account tab return preserves scroll and focus through a held check; denial stays concealed and offers retry',
          width, height, scroll: admitted.scroll, entryShifts, shifts });
      } finally { entry.resolve(); admission.resolve(); savedPasskeys.resolve(); await covering?.close(); await current.close(); }
    }
  }

  async function retrySession() {
    const retry = await scenario('dark', 390, 844);
    const profile = deferred();
    const labels = catalog.sw.overview;
    const reads = () => ['/api/account/session/status', '/api/account/profile', '/api/account/passkeys']
      .map(path => retry.model.calls.filter(call => call.path === path).length);
    const concealed = () => !document.querySelector('#profile,.passkey-manager');
    const savedPasskey = () => document.querySelector('.passkey-list h5')?.textContent === 'Example passkey';
    try {
      await retry.goto('/sw/account');
      await waitFor(retry.page, savedPasskey);
      const originalProfile = await retry.page.eval(() => document.querySelector('#profile').textContent);
      const before = reads();
      await setVisibility(retry.page, 'hidden');
      await waitFor(retry.page, concealed);
      retry.model.state.failNextStatus = true;
      await setVisibility(retry.page, 'visible');
      await waitFor(retry.page, unavailable => {
        const alerts = [...document.querySelectorAll('main [role="alert"]')].filter(node => node.getClientRects().length);
        return alerts.length === 1 && alerts[0].textContent === unavailable;
      }, labels.session.unavailable);
      assert.equal(await retry.page.eval(concealed), true);
      assert.deepEqual(reads().map((count, index) => count - before[index]), [1, 0, 0]);
      retry.model.state.profileGate = profile;
      await clickText(retry.page, labels.access.retry);
      await accessSkeleton(retry.page, 'overview', '#profile,.passkey-manager', 'sw');
      assert.equal(await retry.page.eval(concealed), true);
      retry.model.state.profileGate = null;
      profile.resolve();
      await waitFor(retry.page, savedPasskey);
      assert.equal(await retry.page.eval(() => document.querySelector('#profile').textContent), originalProfile);
      assert.deepEqual(reads().map((count, index) => count - before[index]), [2, 1, 1]);
      receipt.flows.push({ name: 'A failed status read conceals Account until explicit Retry readmits the same profile and passkeys' });
    } finally { profile.resolve(); await retry.close(); }
  }

  async function requestPasswordReset() {
    const email = 'client+reset@example.invalid';
    const expectedRequest = locale => ({ body: { email, redirectTo: `${publicOrigin}/${locale}/reset-password` }, locale });
    const expanded = (page, value) => waitFor(page, ({ selector, value }) =>
      document.querySelector(selector)?.getAttribute('aria-expanded') === value, { selector: passwordResetTrigger, value });
    const message = (page, role, text) => waitFor(page, ({ selector, text }) =>
      [...document.querySelectorAll(selector)].some(node => node.textContent.trim() === text && node.getClientRects().length),
    { selector: `${passwordResetRow} [role="${role}"]`, text });
    const panelLocation = page => page.eval(() => location.pathname + location.search + location.hash);
    async function expectRequests(model, locale, count) {
      const deadline = Date.now() + 5_000;
      while (model.passwordResetRequests.length < count && Date.now() < deadline) await delay(50);
      assert.deepEqual(model.passwordResetRequests, Array.from({ length: count }, () => expectedRequest(locale)));
    }
    const desktop = await scenario();
    const pendingRequest = deferred();
    try {
      const { page, model } = desktop;
      model.state.email = email;
      await desktop.goto('/en/account#security');
      await waitFor(page, () => document.querySelector('.passkey-list h5')?.textContent === 'Example passkey');
      await expanded(page, 'false');
      const accessReads = () => model.calls.filter(call => ['/api/account/session/status', '/api/account/profile'].includes(call.path)).length;
      const initialReads = accessReads();
      await page.eval(selector => document.querySelector(selector).focus(), passwordResetTrigger);
      const enterKey = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...enterKey, text: '\r', unmodifiedText: '\r' });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enterKey });
      await expanded(page, 'true');
      assert.equal(await page.eval(({ selector, email }) => {
        const row = document.querySelector(selector);
        return row.innerText.includes(email) && !row.querySelector('input,textarea,[contenteditable="true"]');
      }, { selector: passwordResetRow, email }), true);
      await click(page, passwordResetDismiss);
      await expanded(page, 'false');
      await waitFor(page, selector => document.activeElement === document.querySelector(selector), passwordResetTrigger);
      assert.deepEqual(model.passwordResetRequests, []);
      assert.equal(accessReads(), initialReads, 'Opening and canceling the panel must not refresh admission or profile.');
      assert.equal(await panelLocation(page), '/en/account#security');

      await click(page, passwordResetTrigger);
      model.state.passwordResetGate = pendingRequest;
      await click(page, passwordResetSubmit);
      await waitFor(page, selector => document.querySelector(selector)?.disabled === true, passwordResetSubmit);
      await page.eval(selector => document.querySelector(selector).closest('form').requestSubmit(), passwordResetSubmit);
      await expectRequests(model, 'en', 1);
      pendingRequest.resolve();
      await message(page, 'status', catalog.en.overview.passwordReset.requested);
      assert.deepEqual(model.passwordResetRequests, [expectedRequest('en')]);
      assert.equal(await panelLocation(page), '/en/account#security');
      await click(page, passwordResetDismiss);
      await expanded(page, 'false');
      receipt.flows.push({ name: 'English Account reset disclosure, verified destination, one request and acknowledgement in place', locale: 'en', width: 1440 });
    } finally { pendingRequest.resolve(); await desktop.close(); }

    const tablet = await scenario('light', 768, 1024);
    const lateRequest = deferred();
    let covering;
    try {
      const { page, model } = tablet;
      const labels = catalog.sw.overview.passwordReset;
      model.state.email = email;
      await tablet.goto('/sw/account#security');
      await click(page, passwordResetTrigger);
      await expanded(page, 'true');
      assert.equal(await page.eval(() => document.documentElement.scrollWidth <= innerWidth), true);
      model.state.passwordResetResponse = { status: 429, value: { code: 'TOO_MANY_REQUESTS' }, headers: [{ name: 'Retry-After', value: '3' }] };
      await click(page, passwordResetSubmit);
      await message(page, 'alert', labels.rateLimited);
      assert.equal(await page.eval(selector => document.querySelector(selector).disabled, passwordResetSubmit), true);
      await waitFor(page, selector => document.querySelector(selector)?.disabled === false, passwordResetSubmit);
      assert.deepEqual(model.passwordResetRequests, [expectedRequest('sw')]);
      model.state.passwordResetResponse = { status: 200, value: { accepted: true } };
      await click(page, passwordResetSubmit);
      await message(page, 'alert', labels.requestUnconfirmed);
      assert.equal(await panelLocation(page), '/sw/account#security');

      model.state.passwordResetResponse = { status: 200, value: { status: true } };
      model.state.passwordResetGate = lateRequest;
      await click(page, passwordResetSubmit);
      await waitFor(page, selector => document.querySelector(selector)?.disabled === true, passwordResetSubmit);
      await expectRequests(model, 'sw', 3);
      covering = await coverPage(page, passwordResetRow);
      await page.send('Page.bringToFront');
      await expanded(page, 'false');
      await click(page, passwordResetTrigger);
      await expanded(page, 'true');
      const url = publicOrigin + passwordResetPath;
      const completed = await page.eval(url => window.performance.getEntriesByName(url).length, url);
      lateRequest.resolve();
      await waitFor(page, ({ url, completed }) => window.performance.getEntriesByName(url).length > completed, { url, completed });
      await page.eval(() => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))));
      assert.equal(await page.eval(({ selector, text }) => document.querySelector(selector).innerText.includes(text),
        { selector: passwordResetRow, text: labels.requested }), false);
      assert.equal(await page.eval(selector => document.querySelector(selector)?.disabled, passwordResetSubmit), false);
      assert.deepEqual(model.passwordResetRequests, Array.from({ length: 3 }, () => expectedRequest('sw')));
      receipt.flows.push({ name: 'Swahili Account reset throttling, unconfirmed receipt and late response after real tab concealment', locale: 'sw', width: 768 });
    } finally { lateRequest.resolve(); await covering?.close(); await tablet.close(); }
  }

  async function runExistingFlows() {
    const created = await scenario(); created.model.state.draft = false;
    let coveringCreate;
    try {
      // An existing bookmark must still reach the generic intake entry.
      await created.goto('/en/account/intake');
      await waitFor(created.page, text => document.body.innerText.includes(text), catalog.en.intake.createDraft);
      created.model.state.nextCreate = 'commit-unconfirmed';
      await clickText(created.page, catalog.en.intake.createDraft);
      await waitFor(created.page, text => document.body.innerText.includes(text), catalog.en.intake.saveUnconfirmed);
      coveringCreate = await coverPage(created.page, 'section.account-sheet>.account-access button');
      await created.page.send('Page.bringToFront');
      await waitFor(created.page, () => Boolean(document.querySelector('.account-intake-form fieldset[disabled]')));
      assert.equal(await created.page.eval(() => location.pathname), '/en/dashboard/intake');
      assert.equal(created.model.createBodies.length, 1);
      await clickText(created.page, catalog.en.intake.retry);
      await waitFor(created.page, () => document.activeElement?.id === 'intake-filing-status');
      await waitFor(created.page, pathname => location.pathname === pathname, `/en${exactIntakePath(caseId)}`);
      assert.deepEqual(created.model.createBodies, Array(2).fill(created.model.createBodies[0]));
      assert.equal(await created.page.eval(() => document.querySelector('.client-identity')), null);
      assert.ok(!created.model.calls.some(call => call.path === '/api/account/identity-review'));
      receipt.flows.push({ name: 'legacy Intake bookmark, unconfirmed draft creation across tab return, exact retry and first-answer focus' });
    } finally { await coveringCreate?.close(); await created.close(); }
    const selected = await scenario(); selected.model.state.extraDraft = true;
    try {
      await selected.goto('/en/dashboard/intake');
      await waitFor(selected.page, () => document.querySelectorAll('.account-draft-list button').length === 2);
      await click(selected.page, '.account-draft-list li:nth-child(2) button');
      await waitFor(selected.page, () => document.activeElement?.id === 'intake-filing-status');
      await waitFor(selected.page, pathname => location.pathname === pathname, `/en${exactIntakePath(secondCaseId)}`);
      assert.deepEqual(selected.model.calls.filter(call => call.path === '/api/account/intake').map(call => call.operation), ['admit', 'read']);
      receipt.flows.push({ name: 'explicit selection between two authorized draft DTOs focuses first editable answer' });
    } finally { await selected.close(); }

    const saved = await scenario(), identity = deferred();
    saved.model.state.identitySchemaAvailable = false;
    saved.model.state.identityGate = identity;
    try {
      const intakeRequests = () => saved.model.calls.filter(call => call.path === '/api/account/intake').map(call => call.operation);
      await saved.goto('/en/account');
      await waitFor(saved.page, () => Boolean(document.querySelector('#profile')));
      assert.deepEqual(intakeRequests(), []);
      await click(saved.page, '.client-account-navigation a[href="/en/dashboard"]');
      const draft = `[data-dashboard-draft="${caseId}"]`;
      await waitFor(saved.page, selector => Boolean(document.querySelector(selector)), draft);
      assert.deepEqual(intakeRequests(), []);
      await click(saved.page, draft);
      await waitFor(saved.page, pathname => location.pathname === pathname
        && !!document.querySelector('.account-intake-form fieldset:not([disabled])'), `/en${exactIntakePath(caseId)}`);
      assert.deepEqual(intakeRequests(), ['read']);
      assert.equal(await saved.page.eval(() => document.querySelector('.client-identity')), null);
      assert.ok(!saved.model.calls.some(call => call.path === '/api/account/identity-review'));
      await saved.goto(`/en${exactIntakePath(caseId)}?identityReview=preview`);
      await waitFor(saved.page, () => !!document.querySelector('.account-intake-form fieldset:not([disabled])'));
      assert.equal(await saved.page.eval(() => document.querySelector('.client-identity')?.getAttribute('aria-busy')), 'true');
      saved.model.state.identityGate = null;
      identity.resolve();
      await waitFor(saved.page, text => document.querySelector('.client-identity [role="alert"]')?.textContent === text,
        catalog.en.identity.unavailable);
      assert.equal(await saved.page.eval(() => document.querySelector('.client-identity input[type="file"]')), null);
      await choose(saved.page, '#intake-filing-status', 'single'); await choose(saved.page, '#intake-residence-state', 'CA');
      await typeNumber(saved.page, 2); saved.model.state.nextSave = 'commit-unconfirmed';
      await clickText(saved.page, catalog.en.intake.save);
      await waitFor(saved.page, text => document.body.innerText.includes(text), catalog.en.intake.saveUnconfirmed);
      assert.equal(await saved.page.eval(() => document.querySelector('fieldset').disabled), true);
      await click(saved.page, '.account-intake-form .account-action-row button');
      await waitFor(saved.page, text => document.body.innerText.includes(text), catalog.en.intake.saved);
      assert.equal(saved.model.saveBodies.length, 2); assert.equal(saved.model.saveBodies[0], saved.model.saveBodies[1]);
      await saved.page.send('Page.reload', { ignoreCache: true });
      await waitFor(saved.page, () => document.querySelector('#intake-dependents')?.value === '2');
      assert.deepEqual(intakeRequests(), ['read', 'admit', 'save', 'save', 'admit']);
      await waitFor(saved.page, text => document.querySelector('.client-identity [role="alert"]')?.textContent === text,
        catalog.en.identity.unavailable);
      receipt.flows.push({ name: 'Dashboard handoff, exact save retry and draft reload while identity status is unavailable',
        saveBodiesEqual: true, acknowledgedRevision: saved.model.state.revision });

      await typeNumber(saved.page, 3);
      const dialogs = receipt.dialogs.length;
      await clickText(saved.page, catalog.en.dashboard.navigation.backToDashboard);
      assert.equal(await saved.page.eval(() => location.pathname), `/en${exactIntakePath(caseId)}`);
      assert.equal(receipt.dialogs.length, dialogs + 1);
      await click(saved.page, '.client-account-navigation a[href="/en/account"]');
      assert.equal(await saved.page.eval(() => location.pathname), `/en${exactIntakePath(caseId)}`);
      assert.equal(receipt.dialogs.length, dialogs + 2);
      await choose(saved.page, '.account-preferences select', 'sw', 'en');
      assert.equal(receipt.dialogs.length, dialogs + 3);
      assert.equal(await saved.page.eval(() => location.pathname), `/en${exactIntakePath(caseId)}`);
      saved.model.state.dialogDecision = true;
      await choose(saved.page, '.account-preferences select', 'sw');
      await waitFor(saved.page, pathname => location.pathname === pathname
        && document.querySelector('#intake-dependents')?.value === '2', `/sw${exactIntakePath(caseId)}`);
      await click(saved.page, '.client-account-navigation a[href="/sw/account"]');
      await waitFor(saved.page, () => location.pathname === '/sw/account' && Boolean(document.querySelector('#profile')));
      await clickText(saved.page, catalog.sw.settings.security.resetPassword);
      await waitFor(saved.page, selector => location.pathname === '/sw/account'
        && document.querySelector(selector)?.getAttribute('aria-expanded') === 'true', passwordResetTrigger);
      assert.deepEqual(saved.model.passwordResetRequests, []);
      receipt.flows.push({ name: 'Dirty Intake guards Dashboard, Account and locale navigation, then restores the acknowledged draft and opens password reset in Account' });
    } finally { identity.resolve(); await saved.close(); }

    const saving = await scenario(), saveGate = deferred();
    saving.model.state.saveGate = saveGate;
    try {
      await saving.goto(`/en${exactIntakePath(caseId)}`);
      await waitFor(saving.page, () => !!document.querySelector('.account-intake-form fieldset:not([disabled])'));
      await choose(saving.page, '#intake-filing-status', 'single');
      await clickText(saving.page, catalog.en.intake.save);
      await waitFor(saving.page, text => document.querySelector('.account-status')?.textContent === text, catalog.en.intake.saving);
      await delay(275);
      assert.equal(saving.model.saveBodies.length, 1);
      assert.equal(saving.model.activityBodies.length, 0, 'The trusted Save gesture must not start a competing activity request.');
      saveGate.resolve();
      await waitFor(saving.page, text => document.querySelector('.account-status')?.textContent === text, catalog.en.intake.saved);
      const deadline = Date.now() + 3000;
      while (saving.model.activityBodies.length === 0 && Date.now() < deadline) await delay(50);
      assert.equal(saving.model.activityBodies.length, 1, 'The genuine input still renews the admitted session after Save.');
      receipt.flows.push({ name: 'trusted Save defers routine activity until the saved receipt' });
    } finally { saveGate.resolve(); await saving.close(); }

    const conflict = await scenario();
    try {
      await conflict.goto(`/en${exactIntakePath(caseId)}`); await waitFor(conflict.page, () => !!document.querySelector('#intake-dependents'));
      await typeNumber(conflict.page, 8); conflict.model.state.nextSave = 'conflict'; await clickText(conflict.page, catalog.en.intake.save);
      await waitFor(conflict.page, text => document.body.innerText.includes(text), catalog.en.intake.conflict);
      await clickText(conflict.page, catalog.en.intake.reload);
      assert.equal(await conflict.page.eval(() => document.querySelector('#intake-dependents').value), '8');
      conflict.model.state.dialogDecision = true; await clickText(conflict.page, catalog.en.intake.reload);
      await waitFor(conflict.page, () => document.querySelector('#intake-dependents')?.value === '4');
      await waitFor(conflict.page, () => document.activeElement?.id === 'intake-filing-status');
      receipt.flows.push({ name: 'revision conflict preserves local values until confirmed explicit reload; focus returns to first editable answer', serverRevision: conflict.model.state.revision });
    } finally { await conflict.close(); }

    const hidden = await scenario('light', 390, 650);
    const admission = deferred();
    let covering;
    const layout = () => accessGeometry(hidden.page, ['.account-masthead', '.account-session', '.account-heading', '.account-content']);
    try {
      await hidden.goto(`/en${exactIntakePath(caseId)}`); await waitFor(hidden.page, () => !!document.querySelector('#intake-dependents'));
      await typeNumber(hidden.page, 3);
      await hidden.page.eval(async () => { await document.fonts.ready; window.scrollTo(0, 400); });
      const admittedLayout = await layout();
      assert.ok(admittedLayout.scroll > 0);
      await recordLayoutShifts(hidden.page, true);
      covering = await coverPage(hidden.page, '#profile,form.account-intake-form');
      const startCalls = hidden.model.calls.length;
      hidden.model.state.draftOpenGate = admission;
      await hidden.page.send('Page.bringToFront');
      await waitFor(hidden.page, () => document.visibilityState === 'visible');
      await accessSkeleton(hidden.page, 'intake', 'form.account-intake-form', 'en');
      await hidden.page.eval(() => window.dispatchEvent(new Event('focus')));
      assert.equal(await hidden.page.eval(() => !!document.querySelector('form.account-intake-form')), false);
      assert.deepEqual(await layout(), admittedLayout);
      hidden.model.state.draftOpenGate = null; admission.resolve();
      await waitFor(hidden.page, () => document.querySelector('#intake-dependents')?.value === '3');
      assert.deepEqual(await layout(), admittedLayout);
      const shifts = await layoutShifts(hidden.page);
      assert.deepEqual(shifts, []);
      assert.deepEqual(hidden.model.calls.slice(startCalls)
        .filter(call => ['/api/account/session/status', '/api/account/profile', '/api/account/intake'].includes(call.path))
        .map(({ path, operation }) => [path, operation]), [['/api/account/intake', 'admit']],
      'Visibility followed by focus checks Account and Intake together once.');
      await clickText(hidden.page, catalog.en.overview.session.lockNow);
      await waitFor(hidden.page, text => !document.querySelector('form.account-intake-form') && document.body.innerText.includes(text), catalog.en.overview.session.lockedTitle);
      const dialogs = receipt.dialogs.length;
      await click(hidden.page, '[data-jambo-finance-logo]');
      await waitFor(hidden.page, pathname => location.pathname === pathname, `/en${exactIntakePath(caseId)}`);
      assert.equal(receipt.dialogs.length, dialogs + 1);
      await choose(hidden.page, '.account-preferences select', 'sw', 'en');
      assert.equal(receipt.dialogs.length, dialogs + 2);
      assert.equal(await hidden.page.eval(() => location.pathname), `/en${exactIntakePath(caseId)}`);
      receipt.flows.push({ name: 'native hidden-tab conceal, one combined Intake admission, stable restore and retained-draft navigation guard after lock', shifts });
    } finally { admission.resolve(); await covering?.close(); await hidden.close(); }

    const signedOut = await scenario();
    const returningProfile = deferred();
    try {
      await signedOut.goto('/en/account'); await waitFor(signedOut.page, () => !!document.querySelector('#profile'));
      assert.equal(await signedOut.page.eval(() => !!document.querySelector('#profile input,#profile select,#profile textarea')), false);
      const savedPasskeyVisible = () => document.querySelector('.passkey-list h5')?.textContent === 'Example passkey';
      await waitFor(signedOut.page, savedPasskeyVisible);
      const reads = () => ['/api/account/session/status', '/api/account/profile', '/api/account/passkeys']
        .map(path => signedOut.model.calls.filter(call => call.path === path).length);
      const beforeReturn = reads();
      await signedOut.page.eval(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await waitFor(signedOut.page, () => !document.querySelector('#profile,.passkey-manager'));
      signedOut.model.state.profileGate = returningProfile;
      await signedOut.page.eval(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
        window.dispatchEvent(new Event('focus'));
      });
      await accessSkeleton(signedOut.page, 'overview', '#profile,.passkey-manager', 'en');
      assert.equal(await signedOut.page.eval(() => !!document.querySelector('#profile,.passkey-manager')), false);
      assert.equal(reads()[2], beforeReturn[2], 'Concealed passkeys do not reload during admission.');
      signedOut.model.state.profileGate = null;
      returningProfile.resolve();
      await waitFor(signedOut.page, savedPasskeyVisible);
      await signedOut.page.eval(() => document.dispatchEvent(new Event('visibilitychange')));
      assert.equal(await signedOut.page.eval(savedPasskeyVisible), true);
      assert.deepEqual(reads().map((count, index) => count - beforeReturn[index]), [1, 1, 1],
        'Focus followed by visibility checks access, reads Profile and loads saved passkeys once.');
      receipt.flows.push({ name: 'paired focus and visibility return conceals private Account content and performs one status, Profile and saved-passkey read' });
      const passkeyTrigger = '#security .account-passkeys > button[aria-controls]';
      await click(signedOut.page, passkeyTrigger);
      await waitFor(signedOut.page, selector => {
        const button = document.querySelector(selector);
        const panel = document.getElementById(button?.getAttribute('aria-controls'));
        return button?.getAttribute('aria-expanded') === 'true' && !panel?.hidden
          && Boolean(panel?.querySelector('input[name="passkeyName"]'));
      }, passkeyTrigger);
      await clickText(signedOut.page, catalog.en.settings.security.cancelPasskey);
      await waitFor(signedOut.page, selector => {
        const button = document.querySelector(selector);
        return button?.getAttribute('aria-expanded') === 'false' && document.activeElement === button
          && !document.querySelector('input[name="passkeyName"]');
      }, passkeyTrigger);
      assert.equal(signedOut.model.calls.filter(call => call.path.includes('/passkey/')).length, 0);
      receipt.flows.push({ name: 'passkey disclosure opens with aria-expanded/controls; Cancel unmounts inputs and returns focus; no enrollment endpoint or ceremony' });
      signedOut.model.state.nextSignOut = 'unconfirmed'; await clickText(signedOut.page, catalog.en.settings.security.signOut);
      await waitFor(signedOut.page, text => !document.querySelector('#profile') && document.body.innerText.includes(text), catalog.en.overview.access.logoutUnconfirmed);
      assert.equal(await signedOut.page.eval(() => location.pathname), '/en/account');
      signedOut.model.state.nextSignOut = 'normal';
      await clickText(signedOut.page, catalog.en.overview.access.retryLogout);
      await waitFor(signedOut.page, () => location.pathname === '/en/sign-in' && !!document.querySelector('[data-fixture-destination="sign-in"]'));
      receipt.flows.push({ name: 'name read-only; unconfirmed sign-out stays concealed; confirmed retry reaches sign-in route marker' });
    } finally { returningProfile.resolve(); await signedOut.close(); }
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
    if (selection === 'all' || selection === 'mobile') await renderLayouts();
    const runFlows = selection === 'all' || selection === '--flows-only';
    if (runFlows || selection === 'keep-working') await keepWorking();
    if (runFlows || selection === 'session-retry') await retrySession();
    if (recoverySignIn) await intakeRecovery();
    if (runFlows || selection === 'password-reset') await requestPasswordReset();
    if (runFlows || selection === 'access-layout') {
      await dashboardAccessLayout();
      await accountAccessLayout();
      await conversationSlotLayout();
    }
    if (runFlows) await runExistingFlows();
    assert.deepEqual(receipt.errors, []); assert.deepEqual(receipt.externalRequests, []);
    const after = await hashes();
    receipt.changedSourcePaths = Object.keys(before).filter(name => before[name] !== after[name]);
    assert.deepEqual(receipt.changedSourcePaths, [], 'Consumed source changed during this render window.');
    receipt.status = 'passed';
  } catch (error) { receipt.status = 'failed'; receipt.failure = { message: error.message, stack: error.stack }; throw error; }
  finally {
    receipt.completedAt = new Date().toISOString();
    await browser?.close();
    await writeFile(path.join(output, 'review.json'), JSON.stringify(receipt, null, 2) + '\n');
    child.kill('SIGTERM');
  }
}

const [mode, selection = 'all', ...extra] = process.argv.slice(2);
const usage = 'Usage: pnpm test account [browser | browser-keep-working | browser-session-retry | browser-intake-recovery | browser-password-reset | browser-access-layout | browser-mobile]';
if (!mode || mode === '--help') {
  process.stdout.write(`${usage}\n`);
} else if (mode !== '--run' || extra.length || !['all', 'keep-working', 'session-retry', 'intake-recovery', 'password-reset', 'access-layout', 'mobile', '--flows-only'].includes(selection)) {
  process.stderr.write(`${usage}\n`);
  process.exitCode = 2;
} else {
  await startWorkspaceHost({ fixtureFile, hostname: 'localhost',
    prepare: options => prepare(options, selection === 'intake-recovery'), onReady: options => run(options, selection) });
}
