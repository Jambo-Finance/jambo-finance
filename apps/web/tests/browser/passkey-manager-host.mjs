import assert from 'node:assert/strict';
import console from 'node:console';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { startWorkspaceHost } from './workspace-host.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const fixture = fileURLToPath(new URL('./passkey-manager-fixture.tsx', import.meta.url));
assert.equal(process.argv.length, 2, 'Usage: node tests/browser/passkey-manager-host.mjs');

// This code is emitted only inside the helper-owned temporary app. It models UI
// outcomes, not native credentials, cryptographic ceremonies or database policy.
const fixtureRouteSource = String.raw`
import { passkeyEnrollmentHeaders } from __VIEWER_HEADERS_MODULE__;
import { isPasskeyId, maximumPasskeyNameLength, passkeyPageSize } from __PASSKEY_CONTRACT_MODULE__;
const origin = __PUBLIC_ORIGIN__;
const viewer = { userId: '11111111-1111-4111-8111-111111111111', sessionId: '22222222-2222-4222-8222-222222222222' };
const signInId = '33333333-3333-4333-8333-333333333333';
const scenarios = ['normal', 'empty', 'paginated', 'stale', 'uncertain-next-rename', 'current-key-removal'];
type Key = { id: string; name: string | null; createdAt: string | null };
function initialKeys(scenario: string): Key[] {
  if (scenario === 'empty') return [];
  if (scenario === 'paginated') return Array.from({ length: 26 }, (_, index) => ({
    id: 'synthetic-passkey-' + String(index + 1).padStart(2, '0'),
    name: 'Saved passkey ' + String(index + 1).padStart(2, '0'),
    createdAt: '2026-11-08T14:20:00.000Z',
  }));
  return [
    { id: 'synthetic-passkey-01', name: 'Synthetic primary passkey', createdAt: '2026-11-08T14:20:00.000Z' },
    { id: 'synthetic-passkey-02', name: 'Workday passkey with a long name for narrow screen checks', createdAt: '2026-11-09T08:15:00.000Z' },
  ];
}
const state = {
  scenario: 'normal', keys: initialKeys('normal'), locked: false, factorChanged: false, uncertainUsed: false,
  revision: '44444444-4444-4444-8444-444444444444',
  counts: { renameRequests: 0, renameWrites: 0, removeRequests: 0, removeWrites: 0, listRequests: 0 },
};
const privateHeaders = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Cookie, Origin, Sec-Fetch-Site' };
function json(value: unknown, status = 200) { return Response.json(value, { status, headers: privateHeaders }); }
function policy() {
  const now = Date.now();
  return {
    state: state.factorChanged ? 'reauthentication-required' : state.locked ? 'locked' : 'active',
    policy: 'client', reason: state.factorChanged ? 'SESSION_FACTOR_CHANGED' : state.locked ? 'SESSION_LOCKED' : null,
    signInId, revision: state.revision, serverNow: new Date(now).toISOString(),
    warningAt: new Date(now + 14 * 60_000).toISOString(), idleExpiresAt: new Date(now + 15 * 60_000).toISOString(),
    absoluteExpiresAt: new Date(now + 8 * 60 * 60_000).toISOString(),
  };
}
function profile() {
  return { viewer, account: { id: viewer.userId, name: 'Synthetic Passkey Tester',
    email: 'passkey-browser@example.invalid', emailVerified: true },
    security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: state.keys.length > 0 }, session: policy() };
}
async function bodyBytes(request: Request, maximumBytes: number): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    const consume = async () => {
      const chunks: Uint8Array[] = []; let size = 0;
      while (true) {
        request.signal.throwIfAborted();
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > maximumBytes) throw new Error('Fixture body limit exceeded.');
        chunks.push(part.value);
      }
      request.signal.throwIfAborted();
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return bytes;
    };
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => { void reader.cancel().catch(() => {}); reject(new Error('Fixture body interrupted.')); };
      request.signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(abort, 5_000);
    });
    request.signal.throwIfAborted();
    return await Promise.race([consume(), interrupted]);
  } finally {
    clearTimeout(timer);
    if (abort) request.signal.removeEventListener('abort', abort);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
async function body(request: Request): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) throw new Error('Fixture JSON required.');
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await bodyBytes(request, 2_048)));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Fixture object required.');
  return value as Record<string, unknown>;
}
function expectedViewer(request: Request) {
  return request.headers.get(passkeyEnrollmentHeaders.userId) === viewer.userId
    && request.headers.get(passkeyEnrollmentHeaders.sessionId) === viewer.sessionId;
}
function reset(scenario: string) {
  state.scenario = scenario; state.keys = initialKeys(scenario); state.locked = false;
  state.factorChanged = false; state.uncertainUsed = false; state.revision = '44444444-4444-4444-8444-444444444444';
  for (const key of Object.keys(state.counts) as (keyof typeof state.counts)[]) state.counts[key] = 0;
}
async function handle(request: Request) {
  const url = new URL(request.url), suppliedOrigin = request.headers.get('origin');
  if (request.headers.get('host') !== new URL(origin).host
    || (suppliedOrigin !== null && suppliedOrigin !== origin)
    || (request.method !== 'GET' && suppliedOrigin !== origin)
    || (request.headers.get('sec-fetch-site') !== null && request.headers.get('sec-fetch-site') !== 'same-origin')) {
    return json({ code: 'FORBIDDEN' }, 403);
  }
  try {
    if (url.pathname === '/api/fixture-status' && request.method === 'GET' && !url.search) {
      return json({ scenario: state.scenario, keys: state.keys.length, factorChanged: state.factorChanged, ...state.counts });
    }
    if (url.pathname === '/api/fixture-control' && request.method === 'POST' && !url.search) {
      const input = await body(request);
      if (Object.keys(input).length !== 1 || typeof input.scenario !== 'string' || !scenarios.includes(input.scenario)) return json({ code: 'INVALID_REQUEST' }, 400);
      reset(input.scenario); return json({ reset: true, scenario: state.scenario });
    }
    if (url.pathname === '/api/account/profile' && request.method === 'GET' && !url.search) {
      return state.factorChanged || state.locked ? json({ code: 'FORBIDDEN' }, 403) : json(profile());
    }
    if (url.pathname === '/api/account/session/status' && request.method === 'GET' && !url.search) return json(policy());
    if (url.pathname === '/api/account/session/activity' && request.method === 'POST' && !url.search) {
      const input = await body(request);
      if (Object.keys(input).length !== 2 || input.signInId !== signInId || input.revision !== state.revision) return json({ code: 'SESSION_POLICY_CHANGED' }, 409);
      state.revision = crypto.randomUUID(); return json(policy());
    }
    if (url.pathname === '/api/account/session/lock' && request.method === 'POST' && !url.search) {
      const input = await body(request);
      if (Object.keys(input).length !== 1 || input.signInId !== signInId) return json({ code: 'INVALID_REQUEST' }, 400);
      state.locked = true; return json(policy());
    }
    if (url.pathname === '/api/account/intake' && request.method === 'POST' && !url.search) {
      const input = await body(request);
      if (input.operation !== 'list') return json({ code: 'INVALID_REQUEST' }, 400);
      return json({ data: { viewerUserId: viewer.userId, drafts: [] } });
    }
    if (url.pathname === '/api/onboarding/status' && request.method === 'GET' && !url.search) return json({ state: 'signed-out' });
    if (url.pathname === '/api/account/passkeys' && request.method === 'GET') {
      if (!expectedViewer(request)) return json({ code: 'SESSION_CHANGED' }, 409);
      if (state.factorChanged || state.locked) return json({ code: 'SESSION_REQUIRED' }, 401);
      const parameters = [...url.searchParams.keys()];
      if (parameters.some(key => key !== 'after') || url.searchParams.getAll('after').length > 1) return json({ code: 'INVALID_PASSKEY_REQUEST' }, 400);
      const after = url.searchParams.get('after');
      if (after !== null && !isPasskeyId(after)) return json({ code: 'INVALID_PASSKEY_REQUEST' }, 400);
      state.counts.listRequests++;
      const keys = state.keys.filter(key => after === null || key.id > after).slice(0, passkeyPageSize + 1);
      const page = keys.slice(0, passkeyPageSize);
      return json({ viewer, passkeys: page, nextCursor: keys.length > passkeyPageSize ? page.at(-1)!.id : null });
    }
    const match = /^\/api\/account\/passkeys\/([A-Za-z0-9_-]{1,512})$/.exec(url.pathname);
    if (match && ['PATCH', 'DELETE'].includes(request.method) && !url.search) {
      if (!expectedViewer(request)) return json({ code: 'SESSION_CHANGED' }, 409);
      if (state.factorChanged || state.locked) return json({ code: 'SESSION_REQUIRED' }, 401);
      const operation = request.method === 'PATCH' ? 'rename' : 'remove';
      if (operation === 'rename') state.counts.renameRequests++; else state.counts.removeRequests++;
      if (state.scenario === 'stale') return json({ code: 'FRESH_SIGN_IN_REQUIRED' }, 401);
      const key = state.keys.find(key => key.id === match[1]);
      if (!key) return json({ code: 'PASSKEY_NOT_FOUND' }, 404);
      if (operation === 'rename') {
        const input = await body(request);
        if (Object.keys(input).length !== 1 || typeof input.name !== 'string' || !input.name.trim()
          || input.name.trim().length > maximumPasskeyNameLength || /\p{Cc}/u.test(input.name.trim())) return json({ code: 'INVALID_PASSKEY_REQUEST' }, 400);
        key.name = input.name.trim(); state.counts.renameWrites++;
        if (state.scenario === 'uncertain-next-rename' && !state.uncertainUsed) {
          state.uncertainUsed = true; return json({ code: 'PASSKEY_OPERATION_UNCONFIRMED' }, 503);
        }
      } else {
        const length = request.headers.get('content-length');
        if (length !== null && length !== '0') return json({ code: 'INVALID_PASSKEY_REQUEST' }, 400);
        await bodyBytes(request, 0);
        state.keys = state.keys.filter(item => item.id !== key.id); state.counts.removeWrites++;
        if (state.scenario === 'current-key-removal' && key.id === 'synthetic-passkey-01') state.factorChanged = true;
      }
      return json({ viewer, passkeyId: key.id, operation, confirmed: true });
    }
    return json({ code: 'SYNTHETIC_ROUTE_NOT_FOUND' }, 404);
  } catch {
    return json({ code: 'INVALID_REQUEST' }, 400);
  }
}
export const dynamic = 'force-dynamic';
export const GET = handle;
export const POST = handle;
export const PATCH = handle;
export const DELETE = handle;
`;

async function prepare({ temporaryDirectory, appDirectory, publicOrigin }) {
  const selectedSource = name => JSON.stringify(path.join(app, 'src', name));
  const fixtureModule = JSON.stringify(fixture);
  await symlink(path.join(app, 'public'), path.join(temporaryDirectory, 'public'), 'dir');
  await rm(path.join(appDirectory, 'layout.tsx'));
  await rm(path.join(appDirectory, 'page.tsx'));
  const localeRoot = path.join(appDirectory, '[locale]');
  await mkdir(path.join(localeRoot, 'account'), { recursive: true });
  await writeFile(path.join(localeRoot, 'layout.tsx'), [
    "import type { ReactNode } from 'react';",
    "import { notFound } from 'next/navigation';",
    "import localFont from 'next/font/local';",
    "import '../review.css';",
    'import { PasskeyFixtureRoot } from ' + fixtureModule + ';',
    'import { getNotificationMessages } from ' + selectedSource('features/notifications/messages') + ';',
    "const outfit = localFont({ src: '../outfit.woff2', weight: '100 900', style: 'normal', display: 'swap', variable: '--font-jambo-finance-sans' });",
    "export const metadata = { title: 'Jambo Finance — synthetic passkey UI review', robots: { index: false, follow: false } };",
    "export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:'en'|'sw'}>}){",
    " const {locale}=await params; if(locale!=='en'&&locale!=='sw')notFound();",
    " return <html lang={locale==='sw'?'sw-TZ':'en'} className={outfit.variable} suppressHydrationWarning><body>",
    ' <PasskeyFixtureRoot locale={locale} notifications={await getNotificationMessages(locale)}>{children}</PasskeyFixtureRoot>',
    ' </body></html>;',
    '}',
    '',
  ].join('\n'));
  await writeFile(path.join(localeRoot, 'account', 'page.tsx'), [
    'import { PasskeyAccountFixture } from ' + fixtureModule + ';',
    'import { getAuthenticationMessages } from ' + selectedSource('features/authentication/messages') + ';',
    "export default async function Page({params}:{params:Promise<{locale:'en'|'sw'}>}){",
    ' const {locale}=await params;return <PasskeyAccountFixture locale={locale} origin=' + JSON.stringify(publicOrigin)
      + ' authenticationMessages={await getAuthenticationMessages(locale)} />;',
    '}',
    '',
  ].join('\n'));
  const api = path.join(appDirectory, 'api', '[...segments]');
  await mkdir(api, { recursive: true });
  await writeFile(path.join(api, 'route.ts'), fixtureRouteSource
    .replace('__PUBLIC_ORIGIN__', JSON.stringify(publicOrigin))
    .replace('__VIEWER_HEADERS_MODULE__', selectedSource('features/authentication/passkey-enrollment-contract'))
    .replace('__PASSKEY_CONTRACT_MODULE__', selectedSource('features/authentication/passkey-management-contract')));
  const css = path.join(appDirectory, 'review.css');
  await writeFile(css, await readFile(css, 'utf8')
    + '\n@source ' + JSON.stringify(path.join(app, 'src/features/client-account')) + ';'
    + '\n@source ' + JSON.stringify(path.join(app, 'src/features/account-settings')) + ';\n');
}

await startWorkspaceHost({
  fixtureFile: fixture, hostname: '127.0.0.1', prepare,
  onReady({ publicOrigin, temporaryDirectory, child }) {
    console.log(JSON.stringify({
      fixture: 'synthetic-passkey-ui-only', publicOrigin, launcherPid: process.pid,
      entryUrl: publicOrigin + '/en/account', serverPid: child.pid, temporaryDirectory,
      nativeAuthentication: false, database: false,
    }));
  },
});
