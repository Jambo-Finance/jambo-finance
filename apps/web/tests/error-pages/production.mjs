import assert from 'node:assert/strict';
import console from 'node:console';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { spawn } from 'node:child_process';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';

const { fetch, AbortSignal } = globalThis;

const applicationDirectory = fileURLToPath(new URL('../../', import.meta.url));
const resultsDirectory = path.join(applicationDirectory, 'test-results/error-pages');
const messages = Object.fromEntries(await Promise.all(['en', 'sw'].map(async locale => [locale,
  JSON.parse(await readFile(path.join(applicationDirectory, 'message-catalogs/error-pages', locale + '.json'), 'utf8')),
])));
const decode = value => value.replace(/&quot;/g, '"').replace(/&#x27;|&#39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
function attributes(source) {
  return Object.fromEntries([...source.matchAll(/([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
    .map(match => [match[1].toLowerCase(), decode(match[2] ?? match[3])]));
}
function parseRecoveryHtml(html) {
  // Flight state naturally contains the requested URL. Inspect actual rendered
  // markup and head elements, never treat transport state as visitor-facing copy.
  const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  const metadata = [...markup.matchAll(/<meta\b([^>]*)>/gi)].map(match => attributes(match[1]));
  const anchors = [...markup.matchAll(/<a\b([^>]*)>/gi)].map(match => attributes(match[1]));
  const main = markup.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] ?? '';
  return {
    markup, main, anchors, metadata, nativeErrorShell: /<html\b[^>]*id="__next_error__"/.test(markup) && !/<header\b|<main\b|<footer\b/.test(markup),
    titles: [...markup.matchAll(/<title\b[^>]*>([\s\S]*?)<\/title>/gi)].map(match => decode(match[1])),
    descriptions: metadata.filter(meta => meta.name === 'description').map(meta => meta.content),
    robots: metadata.filter(meta => meta.name === 'robots').map(meta => meta.content),
    socialImages: metadata.filter(meta => meta.property === 'og:image' || meta.name === 'twitter:image'),
    headerCount: [...markup.matchAll(/<header\b/gi)].length,
    footerCount: [...markup.matchAll(/<footer\b/gi)].length,
  };
}
function loopbackOrigin(value) {
  const url = new URL(value);
  assert(url.origin === value && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    && url.port && !url.username && !url.password, 'ERROR_PAGES_ORIGIN must be an exact HTTP loopback origin with a port.');
  return value;
}
async function availablePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, 'localhost', resolve); });
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}
async function request(origin, pathname) {
  const hops = [];
  let url = new URL(pathname, origin);
  for (let count = 0; count < 5; count++) {
    assert.equal(url.origin, origin, 'The test must not leave its owned loopback server.');
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
    const location = response.headers.get('location');
    hops.push({ path: url.pathname, status: response.status, location });
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel(); url = new URL(location, url); continue;
    }
    return { response, hops, finalPath: url.pathname };
  }
  assert.fail('Too many locale redirects: ' + pathname);
}

const report = { checkedAt: new Date().toISOString(), node: process.version, status: 'PENDING', scope: 'Native missing-route production integration; no crash fixture, Auth operation, database, account or email', buildId: null, serverOwned: false, serverStopped: false, checks: [] };
let child;
let childExit;
let exited = false;
try {
  let origin;
  if (process.env.ERROR_PAGES_ORIGIN) origin = loopbackOrigin(process.env.ERROR_PAGES_ORIGIN);
  else {
    const standaloneDirectory = path.join(applicationDirectory, '.next/standalone/apps/web');
    report.buildId = (await readFile(path.join(applicationDirectory, '.next/BUILD_ID'), 'utf8')).trim();
    await cp(path.join(applicationDirectory, 'public'), path.join(standaloneDirectory, 'public'), { recursive: true, force: true });
    await cp(path.join(applicationDirectory, '.next/static'), path.join(standaloneDirectory, '.next/static'), { recursive: true, force: true });
    const port = await availablePort();
    origin = 'http://localhost:' + port;
    child = spawn(process.execPath, [path.join(standaloneDirectory, 'server.js')], {
      cwd: standaloneDirectory,
      env: { PATH: process.env.PATH, NODE_ENV: 'production', HOSTNAME: 'localhost', PORT: String(port),
        JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: origin },
      stdio: 'ignore',
    });
    report.serverOwned = true;
    childExit = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', () => { exited = true; resolve(); }); });
    let ready = false;
    for (let attempt = 0; attempt < 100 && !exited; attempt++) {
      try { ready = (await fetch(origin + '/healthz', { signal: AbortSignal.timeout(1000) })).status === 200; } catch { /* Bounded owned-server readiness. */ }
      if (ready) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert(ready, 'The credential-free production server did not become ready.');
  }
  report.origin = origin;
  const probe = 'ERROR_REVIEW_SYNTHETIC_QUERY_NOT_TAX_DATA';
  const cases = [
    ['/en/error-review-unmatched', 'en'], ['/sw/error-review-unmatched', 'sw'],
    ['/en/error-review-unmatched/deeper', 'en'], ['/sw/error-review-unmatched/deeper', 'sw'],
    ['/error-review-unmatched', 'en'], ['/fr/error-review-unmatched', 'en'],
    ['/error-review-unmatched.txt', 'en'], ['/sw/error-review-unmatched.txt', 'sw'],
    ['/en/error-review-unmatched?review_probe=' + probe, 'en'],
    ...['en','sw'].flatMap(locale=>['segment','client','nested','locale','root','missing','stream-missing'].map(scenario=>['/'+locale+'/error-fixture/'+scenario,locale])),
  ];
  for (const [pathname, locale] of cases) {
    const { response, hops, finalPath } = await request(origin, pathname);
    const html = await response.text();
    const parsed = parseRecoveryHtml(html);
    const expected = messages[locale].NotFound;
    const check = { pathname, locale, finalPath, hops, status: response.status,
      title: parsed.titles, description: parsed.descriptions, robots: parsed.robots,
      socialImageCount: parsed.socialImages.length, headerCount: parsed.headerCount, footerCount: parsed.footerCount,
      cacheControl: response.headers.get('cache-control'), nativeErrorShell: parsed.nativeErrorShell, sharedUiVerification: parsed.nativeErrorShell ? 'Native empty SSR error shell; complete UI/hrefs require browser verification.' : 'Server markup assertions below.' };
    report.checks.push(check);
    assert.equal(response.status, 404, pathname + ': native unmatched route should return404 before streaming.');
    assert.deepEqual(parsed.titles, [expected.Metadata.title], pathname + ': exactly one localized error title.');
    assert.deepEqual(parsed.descriptions, [expected.Metadata.description], pathname + ': exactly one localized error description.');
    assert(parsed.robots.length > 0 && parsed.robots.every(value => /\bnoindex\b/.test(value)), pathname + ': every robots declaration must prohibit indexing.');
    assert.equal(parsed.socialImages.length, 0, pathname + ': no inherited homepage OG/Twitter artwork.');
    if (!parsed.nativeErrorShell) {
    assert.equal(parsed.headerCount, 1, pathname + ': shared header rendered once.');
    assert.equal(parsed.footerCount, 1, pathname + ': shared footer rendered once.');
    assert(parsed.main.includes(expected.heading), pathname + ': localized recovery heading.');
    assert(parsed.anchors.some(anchor => anchor.href === '/' + locale), pathname + ': real same-locale homepage action.');
    assert(parsed.anchors.some(anchor => anchor.href === '/' + locale + '#welcome-begin'), pathname + ': shared navigation links to the real homepage section.');
    }
    assert(!/<form\b|<input\b/i.test(parsed.main), pathname + ': error UI must not expose an Auth form.');
    assert(!parsed.main.includes(probe) && !JSON.stringify(parsed.metadata).includes(probe), pathname + ': no query echo in recovery content/head.');
    assert(!/JAMBO_ERROR_FIXTURE_SENTINEL|postgres(?:ql)?:\/\/|BETTER_AUTH_SECRET|DATABASE_URL|AWS_SECRET_ACCESS_KEY/i.test(parsed.main + JSON.stringify(parsed.metadata)), pathname + ': no sensitive diagnostics.');
  }
  report.status = 'PASS';
} catch (error) { report.status = 'FAIL'; report.error = error instanceof Error ? error.message : String(error); throw error; }
finally {
  if (child && !exited) child.kill('SIGTERM');
  if (childExit) {
    let timeout;
    try {
      await Promise.race([childExit, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Owned production server shutdown unconfirmed.')), 5000); })]);
      report.serverStopped = true;
    } finally { clearTimeout(timeout); }
  }
  await mkdir(resultsDirectory, { recursive: true });
  await writeFile(path.join(resultsDirectory, 'production.json'), JSON.stringify(report, null, 2) + '\n');
}
console.log(JSON.stringify({ status: report.status, buildId: report.buildId, checks: report.checks.length, serverOwned: report.serverOwned, serverStopped: report.serverStopped }));
