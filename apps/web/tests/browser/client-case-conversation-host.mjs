import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { createClientCaseConversationBrowserFixture } from '../database/client-case-conversation-browser-fixture.mjs';
import { prepareCaseNotificationMail } from '../database/case-notification-runtime.mjs';
import { readLocalBody } from './local-http.mjs';
import { startWorkspaceHost } from './workspace-host.mjs';

const { Headers, Request, Response } = globalThis;
const app = fileURLToPath(new URL('../../', import.meta.url));
const fixtureFile = fileURLToPath(new URL('./client-case-conversation-fixture.tsx', import.meta.url));
const args = process.argv.slice(2);
assert.ok(args.length <= 1 && (!args.length || ['--preview', '--run'].includes(args[0])), 'Use --preview (default) or --run.');
const plan = { mode: 'owned-disposable-only', privateEnvironmentRead: false, retainedDatabase: false,
  liveEmail: false, applicationRoutesChanged: false,
  ui: 'Actual client Account and Staff Workspace providers/frames and conversation page bodies',
  identity: 'One real native fixture Auth runtime and signed cookies, explicitly seeded factor evidence',
  handlers: 'Actual Account profile/session, Workspace admission/session and mounted client/staff case APIs',
  mail: 'Actual disposable PostgreSQL delivery/queue schema and reviewed Case producer/processor with fake SES only',
  launch: 'node apps/web/tests/browser/client-case-conversation-host.mjs --run' };
if (args[0] !== '--run') { console.log(JSON.stringify(plan, null, 2)); process.exit(0); }

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return address.port;
}
async function preparePages({ temporaryDirectory, appDirectory, publicOrigin }) {
  const layoutPath = path.join(appDirectory, 'layout.tsx');
  const layout = await readFile(layoutPath, 'utf8');
  assert.ok(layout.includes('<html lang="en"'));
  await writeFile(layoutPath, layout.replace('<html lang="en"', '<html lang="en" suppressHydrationWarning'));
  for (const [scope, wrapper] of [['dashboard', 'ClientCaseAccountFrame'], ['staff', 'ClientCaseStaffFrame']]) {
    const root = path.join(appDirectory, '[locale]', scope);
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, 'layout.tsx'), `import type {ReactNode} from 'react';
import {notFound} from 'next/navigation';
import {${wrapper}} from ${JSON.stringify(fixtureFile)};
import {getAuthenticationMessages} from ${JSON.stringify(path.join(app, 'src/features/authentication/messages'))};
export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:string}>}){
 const {locale}=await params;if(locale!=='en'&&locale!=='sw')notFound();
 return <${wrapper} locale={locale} origin=${JSON.stringify(publicOrigin)} authenticationMessages={await getAuthenticationMessages(locale)}>{children}</${wrapper}>;
}\n`);
  }
  for (const [target, source] of [
    ['[locale]/dashboard/tax-filing-cases/[caseId]/conversation/page.tsx', 'src/app/[locale]/(client)/dashboard/tax-filing-cases/[caseId]/conversation/page.tsx'],
    ['[locale]/staff/work/conversations/page.tsx', 'src/app/[locale]/(staff)/staff/work/conversations/page.tsx'],
    ['[locale]/staff/work/conversations/[caseId]/page.tsx', 'src/app/[locale]/(staff)/staff/work/conversations/[caseId]/page.tsx'],
  ]) {
    const filename = path.join(appDirectory, target); await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, `export {default} from ${JSON.stringify(path.join(app, source))};\n`);
  }
  // Explicit markers for navigation outside this bounded conversation review.
  for (const target of ['[locale]/account/page.tsx', '[locale]/dashboard/page.tsx', '[locale]/dashboard/intake/page.tsx',
    '[locale]/staff/page.tsx', '[locale]/sign-in/page.tsx']) {
    const filename = path.join(appDirectory, target); await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, `export default function Page(){return <main data-fixture-destination=${JSON.stringify(target)}>Synthetic destination outside this conversation check. Return to the fixture operator at /.</main>;}\n`);
  }
  await appendFile(path.join(temporaryDirectory, 'app/review.css'), `\n@source ${JSON.stringify(path.join(app, 'src/features/client-account'))};\n@source ${JSON.stringify(path.join(app, 'src/features/staff-workspace'))};\n`);
}

let fixture, bridge, failure;
const active = new Set();
let operatorQueue = Promise.resolve();
try {
  const port = await freePort(), publicOrigin = `http://localhost:${port}`;
  fixture = await createClientCaseConversationBrowserFixture({
    prepareMail: context => prepareCaseNotificationMail(context, { origin: publicOrigin }),
  });
  const capability = randomBytes(32).toString('base64url');
  const privateHeaders = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
  const json = (value, status = 200) => Response.json(value, { status, headers: privateHeaders });
  const paths = new Set(['/api/account/profile', '/api/account/session/status', '/api/account/session/activity', '/api/account/session/lock',
    '/api/staff-workspace', '/api/staff-workspace/session/status', '/api/staff-workspace/session/activity', '/api/staff-workspace/session/lock',
    '/api/tax-filing-cases/conversation', '/api/tax-filing-cases/workspace', '/api/tax-filing-cases/inbox']);

  async function operator(body) {
    const input = JSON.parse(body.toString('utf8'));
    assert.ok(input && typeof input === 'object' && !Array.isArray(input)
      && Object.keys(input).length === 2 && ['operation', 'actor'].every(key => typeof input[key] === 'string'));
    assert.ok(Object.hasOwn(fixture.actors, input.actor));
    if (input.operation === 'session') {
      const session = await fixture.freshSession(input.actor);
      const cookies = (session.headers.get('cookie') ?? '').split(';').map(value => value.trim())
        .filter(value => /^(?:__Secure-)?better-auth\.session_token=/.test(value));
      assert.equal(cookies.length, 1);
      const response = json({ ready: true });
      for (const cookie of cookies) response.headers.append('set-cookie', `${cookie}; Path=/; HttpOnly; SameSite=Lax${cookie.startsWith('__Secure-') ? '; Secure' : ''}`);
      return response;
    }
    if (input.operation === 'revoke-membership') { await fixture.revokeMembership(input.actor); return json({ completed: true }); }
    if (input.operation === 'revoke-session') { await fixture.revokeSession(input.actor); return json({ completed: true }); }
    if (input.operation === 'mail-step' && fixture.mail.enabled && fixture.mail.step) return json(await fixture.mail.step());
    if (input.operation === 'mail-inspect' && fixture.mail.enabled && fixture.mail.inspect) return json(await fixture.mail.inspect());
    return json({ code: 'NOT_FOUND' }, 404);
  }
  async function handle(incoming) {
    const bridgeOrigin = `http://127.0.0.1:${bridge.address().port}`;
    if (!['127.0.0.1', '::ffff:127.0.0.1'].includes(incoming.socket.remoteAddress)
      || incoming.headers.host !== new URL(bridgeOrigin).host
      || incoming.headers['x-jambo-local-capability'] !== capability) return json({ code: 'FORBIDDEN' }, 403);
    const url = new URL(incoming.url, bridgeOrigin), method = incoming.method;
    if (url.origin !== bridgeOrigin || url.search || url.hash || !['GET', 'POST'].includes(method)
      || (incoming.headers.origin !== publicOrigin && !(method === 'GET' && incoming.headers['sec-fetch-site'] === 'same-origin'))) return json({ code: 'FORBIDDEN' }, 403);
    if (url.pathname !== '/api/fixture-operator' && !paths.has(url.pathname)) return json({ code: 'NOT_FOUND' }, 404);
    const allowedGet = ['/api/account/profile', '/api/account/session/status', '/api/staff-workspace/session/status'].includes(url.pathname);
    if (method === 'GET' && !allowedGet) return json({ code: 'NOT_FOUND' }, 404);
    const body = method === 'POST' ? await readLocalBody(incoming) : undefined;
    if (url.pathname === '/api/fixture-operator') {
      if (method !== 'POST' || incoming.headers['content-type'] !== 'application/json') return json({ code: 'INVALID_REQUEST' }, 400);
      const action = operatorQueue.then(() => operator(body)); operatorQueue = action.catch(() => {}); return action;
    }
    const headers = new Headers();
    for (const name of ['cookie', 'content-type', 'content-encoding', 'user-agent', 'accept', 'x-jambo-finance-locale']) {
      const value = incoming.headers[name]; if (typeof value === 'string') headers.set(name, value);
    }
    const location = new URL(fixture.origin);
    // Restore only this private native fixture's configured public origin. The
    // incoming hop must already prove the exact loopback host/origin/capability.
    for (const [name, value] of Object.entries({ host: location.host, origin: location.origin, 'sec-fetch-site': 'same-origin',
      'x-forwarded-host': location.host, 'x-forwarded-proto': location.protocol.slice(0, -1),
      'x-forwarded-port': location.port || '443', 'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8' })) headers.set(name, value);
    return fixture.dispatch(new Request(location.origin + url.pathname, { method, headers, ...(body ? { body } : {}) }));
  }
  bridge = http.createServer((incoming, outgoing) => {
    const task = (async () => {
      try {
        const response = await handle(incoming);
        const headers = Object.fromEntries(response.headers), cookies = response.headers.getSetCookie();
        if (cookies.length) headers['set-cookie'] = cookies;
        outgoing.writeHead(response.status, headers); outgoing.end(Buffer.from(await response.arrayBuffer()));
      } catch { outgoing.writeHead(503, privateHeaders); outgoing.end('{"code":"FIXTURE_UNAVAILABLE"}'); }
    })();
    active.add(task); void task.finally(() => active.delete(task));
  });
  bridge.headersTimeout = 6000; bridge.requestTimeout = 10000; bridge.keepAliveTimeout = 1000;
  await new Promise((resolve, reject) => { bridge.once('error', reject); bridge.listen(0, '127.0.0.1', resolve); });
  const bridgeOrigin = `http://127.0.0.1:${bridge.address().port}`;
  await startWorkspaceHost({ fixtureFile, hostname: 'localhost', port, nativeAuth: true,
    pageProps: { actors: Object.entries(fixture.actors).map(([key, actor]) => ({ key, name: actor.name, kind: actor.kind })),
      taxFilingCaseId: fixture.taxFilingCase.id, mailEnabled: fixture.mail.enabled },
    bridge: { origin: bridgeOrigin, capability }, prepare: preparePages,
    onReady({ publicOrigin, temporaryDirectory, child }) {
      console.log(JSON.stringify({ status: 'owned-client-case-browser-ready', publicOrigin,
        operator: publicOrigin + '/', client: `${publicOrigin}/en/dashboard/tax-filing-cases/${fixture.taxFilingCase.id}/conversation`,
        swClient: `${publicOrigin}/sw/dashboard/tax-filing-cases/${fixture.taxFilingCase.id}/conversation`,
        staff: publicOrigin + '/en/staff/work/conversations', launcherPid: process.pid,
        serverPid: child.pid, temporaryDirectory, nativeAccountProfile: true, seededFactors: true,
        mailPluginConnected: fixture.mail.enabled, liveMail: false }));
    } });
} catch (error) { failure = error; }
finally {
  if (bridge) {
    bridge.closeAllConnections();
    await new Promise(resolve => bridge.close(resolve));
  }
  await Promise.allSettled([...active]); await operatorQueue;
  try { await fixture?.close(); } catch (error) { failure ??= error; }
  console.log(JSON.stringify({ status: 'owned-client-case-browser-closed', fixtureClosed: Boolean(fixture) }));
}
if (failure) throw failure;
