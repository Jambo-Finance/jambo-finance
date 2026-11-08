import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';

const { fetch, AbortSignal } = globalThis;
const app = fileURLToPath(new URL('../../', import.meta.url));
const standalone = path.join(app, '.next/standalone/apps/web');
const reports = path.join(app, 'test-results/authentication');
const buildId = (await readFile(path.join(app, '.next/BUILD_ID'), 'utf8')).trim();
await cp(path.join(app, 'public'), path.join(standalone, 'public'), { recursive: true, force: true });
await cp(path.join(app, '.next/static'), path.join(standalone, '.next/static'), { recursive: true, force: true });
const listener = net.createServer();
await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, 'localhost', resolve); });
const port = listener.address().port;
await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
const origin = `http://localhost:${port}`;
// Exercise an accidentally enabled public local flag in production. No DB URL,
// Auth secret, AWS profile or live-service credential reaches this check.
const child = spawn(process.execPath, [path.join(standalone, 'server.js')], {
  cwd: standalone, env: { PATH: process.env.PATH, NODE_ENV: 'production', HOSTNAME: 'localhost', PORT: String(port),
    JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: origin },
  stdio: 'ignore',
});
let exited = false;
const exit = new Promise(resolve => child.once('exit', () => { exited = true; resolve(); }));
const report = { checkedAt: new Date().toISOString(), buildId, status: 'PENDING', localOptInEnabled: true,
  routes: [], homepages: [], images: [], serverStopped: false };
try {
  let ready = false;
  for (let attempt = 0; attempt < 100 && !exited; attempt++) {
    try { ready = (await fetch(origin + '/healthz', { signal: AbortSignal.timeout(1000) })).status === 200; } catch { /* Bounded startup retry. */ }
    if (ready) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert(ready, 'The production fixture did not become ready.');
  const checks = [];
  for (const locale of ['en', 'sw']) for (const page of ['register', 'verify-email', 'sign-in', 'challenge', 'setup-authenticator', 'recovery-codes', 'setup-passkey', 'setup-complete']) {
    checks.push([`/${locale}/${page}`, 'GET', 404]);
  }
  checks.push(['/api/auth/ok', 'GET', 404], ['/api/auth/sign-up/email', 'POST', 404],
    ['/api/auth/sign-in/email', 'POST', 404], ['/api/auth/sign-out', 'POST', 404],
    ['/api/auth/get-session', 'GET', 404], ['/api/auth/get-session', 'HEAD', 404],
    ['/api/auth/get-session', 'OPTIONS', 404], ['/api/auth/verify-email', 'GET', 404],
    ['/api/auth/passkey/generate-register-options', 'GET', 404],
    ['/api/auth/passkey/generate-authenticate-options', 'GET', 404],
    ['/api/auth/passkey/verify-registration', 'POST', 404], ['/api/auth/passkey/verify-authentication', 'POST', 404],
    ['/api/onboarding/status', 'GET', 404], ['/api/onboarding/acknowledge-recovery-codes', 'POST', 404],
    ['/api/session-policy/status', 'GET', 404], ['/api/session-policy/activity', 'POST', 404],
    ['/api/session-policy/lock', 'POST', 404],
    ['/en', 'GET', 200], ['/sw', 'GET', 200], ['/healthz', 'GET', 200], ['/en/preview/slideshow', 'GET', 404]);
  for (const [pathname, method, expected] of checks) {
    const response = await fetch(origin + pathname, { method, redirect: 'manual', signal: AbortSignal.timeout(5000),
      headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin' } });
    report.routes.push({ path: pathname, method, status: response.status, expected });
    assert.equal(response.status, expected, pathname);
    if (pathname === '/en' || pathname === '/sw') {
      const html = await response.text();
      const pendingButtons = html.match(/<button\b(?=[^>]*aria-disabled="true")(?=[^>]*data-jambo-finance-pending-destination="registration")[^>]*>/g) ?? [];
      assert(pendingButtons.length >= 2, `${pathname}: homepage registration actions must remain disabled in production.`);
      assert(!/<a\b[^>]*href="\/(?:en|sw)\/register(?:[?"#])/i.test(html), `${pathname}: production homepage must not link to local registration.`);
      report.homepages.push({ path: pathname, disabledRegistrationActions: pendingButtons.length, registrationLinks: 0 });
    } else await response.body?.cancel();
  }
  for (const screen of ['registration', 'email-verification', 'authenticator-setup', 'recovery-codes', 'passkey-setup', 'setup-complete']) {
    const pathname = `/images/authentication/social-previews/${screen}.png`;
    const response = await fetch(origin + pathname, { signal: AbortSignal.timeout(5000) });
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'image/png');
    assert(body.equals(await readFile(path.join(app, 'public', pathname))));
    report.images.push({ screen, bytes: body.length, sha256: createHash('sha256').update(body).digest('hex'), hashMatches: true });
  }
  report.status = 'PASS';
} finally {
  if (!exited) child.kill('SIGTERM');
  let timeout;
  try {
    await Promise.race([exit, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Production fixture shutdown unconfirmed.')), 5000); })]);
    report.serverStopped = true;
  } finally {
    clearTimeout(timeout);
    await mkdir(reports, { recursive: true });
    await writeFile(path.join(reports, 'onboarding-production.json'), JSON.stringify(report, null, 2) + '\n');
  }
}
console.log(JSON.stringify({ status: report.status, buildId, routeChecks: report.routes.length, imageChecks: report.images.length, serverStopped: report.serverStopped }));
