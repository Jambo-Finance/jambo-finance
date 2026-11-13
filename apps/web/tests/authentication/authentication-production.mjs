import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import console from 'node:console';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';

const { fetch, AbortSignal, Headers, Response } = globalThis;
const app = fileURLToPath(new URL('../../', import.meta.url));
const repository = path.resolve(app, '../..');
const requireApp = createRequire(path.join(app, 'package.json'));
const nextCommand = requireApp.resolve('next/dist/bin/next');
const reportDirectory = path.join(repository, 'docs/output/authentication-access-2026-11-08');
const copyDirectories = ['src', 'message-catalogs'];
const copyFiles = ['package.json', 'next.config.ts', 'postcss.config.mjs', 'tsconfig.json', 'next-env.d.ts'];
const pages = {
  registration: 'register', 'email-verification': 'verify-email', 'sign-in': 'sign-in',
  challenge: 'challenge', 'authenticator-setup': 'setup-authenticator', 'recovery-codes': 'recovery-codes',
  'passkey-setup': 'setup-passkey', 'setup-complete': 'setup-complete',
  'forgot-password': 'forgot-password', 'reset-password': 'reset-password',
};
const artworkPages = new Set(['registration', 'email-verification', 'authenticator-setup', 'recovery-codes', 'passkey-setup']);
const hash = value => createHash('sha256').update(value).digest('hex');
const decode = value => value.replace(/&quot;/g, '"').replace(/&#x27;|&#39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
function attributes(source) {
  return Object.fromEntries([...source.matchAll(/([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
    .map(match => [match[1].toLowerCase(), decode(match[2] ?? match[3])]));
}
function documentMarkup(html) {
  const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  const metadata = [...markup.matchAll(/<meta\b([^>]*)>/gi)].map(match => attributes(match[1]));
  return {
    markup, metadata,
    headMarkup: markup.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? '',
    titles: [...markup.matchAll(/<title\b[^>]*>([\s\S]*?)<\/title>/gi)].map(match => decode(match[1])),
    descriptions: metadata.filter(meta => meta.name === 'description').map(meta => meta.content),
    anchors: [...markup.matchAll(/<a\b([^>]*)>/gi)].map(match => attributes(match[1])),
  };
}
function loopbackBase(value) {
  const url = new URL(value);
  assert(url.origin === value && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    && url.port && !url.username && !url.password, 'The production probe accepts only an exact HTTP loopback base with a port.');
  return value;
}
function publicOrigin(value) {
  const url = new URL(value);
  assert(url.origin === value && url.protocol === 'https:' && !url.username && !url.password,
    'The canonical production origin must be exact HTTPS without credentials, paths or queries.');
  return value;
}
function productionHeaders(canonicalOrigin) {
  const canonical = new URL(canonicalOrigin);
  return { host: canonical.host, 'x-forwarded-host': canonical.host, 'x-forwarded-proto': 'https',
    'x-forwarded-port': canonical.port || '443', 'sec-fetch-site': 'same-origin',
    'x-forwarded-for': '192.0.2.44', 'x-real-ip': '192.0.2.44',
    // Native blocking metadata delivery lets this HTTP check inspect the head.
    'user-agent': 'Twitterbot/1.0' };
}
async function request(base, pathname, canonicalOrigin, options = {}) {
  const headers = new Headers(productionHeaders(canonicalOrigin));
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (value === null) headers.delete(name); else headers.set(name, value);
  }
  // Node fetch/Undici rewrites Host to the loopback URL. A standard HTTP
  // request preserves the real Nginx wire headers this admission test needs.
  const method = options.method ?? 'GET';
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(base + pathname, { method, headers: Object.fromEntries(headers),
      signal: AbortSignal.timeout(10_000) }, incoming => {
      const chunks = [];
      incoming.on('data', chunk => chunks.push(chunk));
      incoming.once('error', reject);
      incoming.once('end', () => {
        const responseHeaders = new Headers();
        for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
          responseHeaders.append(incoming.rawHeaders[index], incoming.rawHeaders[index + 1]);
        }
        resolve(new Response(method === 'HEAD' ? null : Buffer.concat(chunks), {
          status: incoming.statusCode, headers: responseHeaders,
        }));
      });
    });
    outgoing.once('error', reject); outgoing.end();
  });
}

/** Probe a real built Next server. No successful native Auth API is invoked. */
export async function checkAuthenticationProduction({ base, canonicalOrigin, enabled }) {
  loopbackBase(base); publicOrigin(canonicalOrigin);
  const result = { enabled, routes: [], homepages: [], images: [], deniedApis: [] };
  for (const locale of ['en', 'sw']) {
    for (const [screen, route] of Object.entries(pages)) {
      const pathname = `/${locale}/${route}`;
      const response = await request(base, pathname, canonicalOrigin);
      const parsed = documentMarkup(await response.text());
      const redirectsToDashboard = enabled && screen === 'setup-complete';
      const expected = enabled ? (redirectsToDashboard ? 307 : 200) : 404;
      const item = { path: pathname, status: response.status, expected, title: parsed.titles,
        authenticationPanelPresent: /\bid="authentication-content"/.test(parsed.markup),
        referrerPolicy: response.headers.get('referrer-policy'),
        head: { title: parsed.titles, description: parsed.descriptions, metadata: parsed.metadata, markup: parsed.headMarkup } };
      result.routes.push(item);
      assert.equal(response.status, expected, `${pathname}: runtime configuration must control the built route.`);
      assert.equal(item.authenticationPanelPresent, enabled && !redirectsToDashboard,
        `${pathname}: only admitted Auth pages render the Auth frame.`);
      if (redirectsToDashboard) {
        item.location = response.headers.get('location');
        assert.equal(item.location, `/${locale}/dashboard`, `${pathname}: legacy bookmarks redirect to the localized Dashboard.`);
        continue;
      }
      if (!enabled) continue;
      if (screen === 'reset-password') {
        assert.equal(item.referrerPolicy, 'no-referrer', 'Reset privacy must apply before parsing the document.');
        assert(response.headers.get('cache-control')?.includes('no-store'));
      }
      const catalog = JSON.parse(await readFile(path.join(app, 'message-catalogs/authentication', screen, `${locale}.json`), 'utf8'));
      assert.deepEqual(parsed.titles, [catalog.Metadata.title], `${pathname}: localized page title.`);
      assert.deepEqual(parsed.descriptions, [catalog.Metadata.description], `${pathname}: localized description.`);
      const robots = parsed.metadata.filter(meta => meta.name === 'robots');
      assert(robots.length > 0 && robots.every(meta => /\bnoindex\b/.test(meta.content)), `${pathname}: account pages remain noindex.`);
      const openGraph = parsed.metadata.filter(meta => meta.property === 'og:image');
      const twitter = parsed.metadata.filter(meta => meta.name === 'twitter:image');
      const expectedCount = artworkPages.has(screen) ? 1 : 0;
      assert.equal(openGraph.length, expectedCount); assert.equal(twitter.length, expectedCount);
      if (expectedCount) {
        const expectedPath = `/images/authentication/social-previews/${screen}${locale === 'sw' ? '.sw' : ''}.png`;
        assert.equal(new URL(openGraph[0].content).pathname, expectedPath);
        assert.equal(new URL(twitter[0].content).pathname, expectedPath);
        assert(parsed.metadata.some(meta => meta.property === 'og:image:alt' && meta.content === catalog.Metadata.imageAlt));
        const artwork = await request(base, expectedPath, canonicalOrigin);
        const bytes = Buffer.from(await artwork.arrayBuffer());
        assert.equal(artwork.status, 200); assert(artwork.headers.get('content-type')?.startsWith('image/png'));
        assert(bytes.equals(await readFile(path.join(app, 'public', expectedPath))));
        result.images.push({ path: expectedPath, bytes: bytes.length, sha256: hash(bytes), originalBytesMatch: true });
      }
      item.metadataMatchesCatalog = true;
    }
    const pathname = `/${locale}`;
    const response = await request(base, pathname, canonicalOrigin);
    const parsed = documentMarkup(await response.text());
    assert.equal(response.status, 200);
    const registrationLinks = parsed.anchors.filter(anchor => anchor.href === `/${locale}/register`).length;
    assert(registrationLinks >= 2, `${pathname}: the homepage must link to registration in production independently of Auth runtime configuration.`);
    assert(!/data-jambo-finance-pending-destination="registration"/.test(parsed.markup));
    result.homepages.push({ path: pathname, status: response.status, registrationLinks,
      head: { title: parsed.titles, description: parsed.descriptions, metadata: parsed.metadata, markup: parsed.headMarkup } });
  }
  const denials = [
    ['/api/auth/get-session', 'GET', { host: 'foreign.example.test', 'x-forwarded-host': 'foreign.example.test' }, 'foreign-host'],
    ['/api/auth/get-session', 'GET', { origin: 'https://foreign.example.test' }, 'foreign-origin'],
    ['/api/auth/get-session', 'GET', { 'x-forwarded-for': null, 'x-real-ip': null }, 'missing-forwarded-client'],
    ['/api/auth/get-session', 'GET', { 'x-real-ip': '192.0.2.45' }, 'inconsistent-forwarded-client'],
    ['/api/auth/sign-up/email', 'POST', {}, 'missing-mutation-origin'],
    ['/api/auth/sign-in/email', 'POST', { origin: 'https://foreign.example.test' }, 'foreign-mutation-origin'],
    ['/api/auth/ok', 'GET', {}, 'unselected-native-endpoint'],
    ['/api/auth/get-session', 'HEAD', {}, 'head-closed'], ['/api/auth/get-session', 'OPTIONS', {}, 'options-closed'],
    ['/api/onboarding/status', 'GET', { origin: 'https://foreign.example.test' }, 'foreign-facade-origin'],
    ['/api/onboarding/acknowledge-recovery-codes', 'POST', {}, 'missing-facade-mutation-origin'],
  ];
  for (const [pathname, method, headers, reason] of denials) {
    const response = await request(base, pathname, canonicalOrigin, { method, headers });
    const bytes = await response.arrayBuffer();
    result.deniedApis.push({ path: pathname, method, reason, status: response.status, responseBytes: bytes.byteLength });
    assert.equal(response.status, 404, `${method} ${pathname}: request must fail before importing DB/mail-backed runtime.`);
    assert.equal(response.headers.getSetCookie().length, 0);
    assert(response.headers.get('cache-control')?.includes('no-store'));
  }
  const preview = await request(base, '/en/preview/slideshow', canonicalOrigin);
  await preview.body?.cancel(); assert.equal(preview.status, 404);
  return result;
}

async function sourceManifest() {
  const entries = [];
  async function walk(directory) {
    for (const entry of await readdir(path.join(app, directory), { withFileTypes: true })) {
      const name = path.join(directory, entry.name);
      assert(!entry.isSymbolicLink(), 'Only ordinary source inputs are copied into the isolated build.');
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile()) entries.push(name);
    }
  }
  for (const directory of copyDirectories) await walk(directory);
  entries.push(...copyFiles);
  return Object.fromEntries(await Promise.all(entries.sort().map(async name => [name, hash(await readFile(path.join(app, name)))])));
}
async function checkClientArtifacts(workspace) {
  // Read identities from the server-only policy; do not duplicate them into any
  // application module or supply them as public build/runtime configuration.
  const policy = await readFile(path.join(workspace, 'src/server/authentication/development-signup-policy.ts'), 'utf8');
  const emails = [...policy.matchAll(/['"]([^'"\s]+@[^'"\s]+)['"]/g)].map(match => match[1].toLowerCase());
  assert.equal(new Set(emails).size, 4, 'Exactly four owner-selected development identities must be covered by the client-artifact check.');
  const artifacts = [];
  let matches = 0;
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(filename);
      else if (entry.isFile() && /\.(?:js|mjs|json|css|html|txt|map)$/.test(entry.name)) {
        const bytes = await readFile(filename);
        const text = bytes.toString('utf8').toLowerCase();
        const identityMatches = emails.filter(email => text.includes(email)).length;
        matches += identityMatches;
        artifacts.push({ file: path.relative(workspace, filename), sha256: hash(bytes), identityMatches });
      }
    }
  }
  await walk(path.join(workspace, '.next/static'));
  assert(artifacts.some(artifact => artifact.file.endsWith('.js')), 'The actual built client JavaScript must be scanned.');
  assert.equal(matches, 0, 'Server-only development identities must not appear in built client JavaScript or text.');
  artifacts.sort((first, second) => first.file.localeCompare(second.file));
  return { textFilesScanned: artifacts.length, javaScriptFilesScanned: artifacts.filter(item => item.file.endsWith('.js')).length,
    serverPolicyIdentitiesChecked: 4, caseInsensitiveLiteralMatches: 0, artifactManifestSha256: hash(JSON.stringify(artifacts)),
    scope: 'Case-insensitive literal identity scan of the actual .next/static JS/text; no credentials or identity environment values supplied.' };
}
async function availablePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}
function cleanEnvironment(directory, extras = {}) {
  // Do not inherit HOME, NODE_OPTIONS, .env, provider profiles, credentials or
  // database settings. Fonts are the application's normal local font files.
  return { PATH: process.env.PATH, NODE_ENV: 'production', CI: '1', NEXT_TELEMETRY_DISABLED: '1',
    TMPDIR: directory, ...extras };
}
async function stopProcess(child, exit, exited) {
  if (!exited()) child.kill('SIGTERM');
  let timer;
  try {
    await Promise.race([exit, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Owned production process shutdown unconfirmed.')), 5000);
    })]);
  } finally { clearTimeout(timer); }
}
async function childProcess(command, arguments_, options, logPath, timeout, report) {
  const child = spawn(command, arguments_, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(chunk)); child.stderr.on('data', chunk => chunks.push(chunk));
  let exited = false;
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject); child.once('exit', code => { exited = true; resolve(code); });
  });
  let timer;
  try {
    const code = await Promise.race([
      exit,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Bounded production build timed out.')), timeout); }),
    ]);
    assert.equal(code, 0, 'The credential-free isolated production build failed; inspect its retained log.');
  } finally {
    clearTimeout(timer);
    try { await stopProcess(child, exit, () => exited); report.buildProcessStopped = true; }
    finally { await writeFile(logPath, Buffer.concat(chunks)); }
  }
}
async function productionServer(workspace, directory, canonicalOrigin, enabled, report) {
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}`;
  const logPath = path.join(directory, enabled ? 'enabled-server.log' : 'closed-server.log');
  const child = spawn(process.execPath, [nextCommand, 'start', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: workspace, env: cleanEnvironment(path.dirname(path.dirname(workspace)), {
      HOSTNAME: '127.0.0.1', PORT: String(port), ...(enabled ? { BETTER_AUTH_URL: canonicalOrigin } : {}),
    }), stdio: ['ignore', 'pipe', 'pipe'],
  });
  report.serversStarted++;
  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(chunk)); child.stderr.on('data', chunk => chunks.push(chunk));
  let exited = false;
  const exit = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', () => { exited = true; resolve(); }); });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100 && !exited; attempt++) {
      try { const response = await fetch(base + '/healthz', { signal: AbortSignal.timeout(1000) }); ready = response.status === 200; await response.body?.cancel(); }
      catch { /* Bounded readiness on this owned loopback process. */ }
      if (ready) break; await delay(100);
    }
    assert(ready, 'The isolated credential-free production server did not become ready.');
    assert.equal((await readFile(path.join(workspace, '.next/BUILD_ID'), 'utf8')).trim(), report.buildId);
    return { ...await checkAuthenticationProduction({ base, canonicalOrigin, enabled }), buildId: report.buildId, nodeEnv: 'production' };
  } finally {
    try { await stopProcess(child, exit, () => exited); report.serversStopped++; }
    finally { await writeFile(logPath, Buffer.concat(chunks)); }
  }
}

async function main() {
  const arguments_ = Object.fromEntries(process.argv.slice(2).map(argument => {
    const match = argument.match(/^--(base|canonical-origin|expect)=(.+)$/);
    assert(match, 'Use no arguments for an isolated build, or --base=HTTP_LOOPBACK --canonical-origin=HTTPS_ORIGIN --expect=enabled|closed.');
    return [match[1], match[2]];
  }));
  await mkdir(reportDirectory, { recursive: true });
  const directory = await mkdtemp(path.join(reportDirectory, 'production-'));
  const report = { checkedAt: new Date().toISOString(), status: 'PENDING', node: process.version,
    nextVersion: JSON.parse(await readFile(requireApp.resolve('next/package.json'), 'utf8')).version,
    isolated: !arguments_.base, serversStarted: 0, serversStopped: 0, buildProcessStarted: false, buildProcessStopped: false, temporaryWorkspaceRemoved: false, scenarios: [],
    runnerSha256: hash(await readFile(fileURLToPath(import.meta.url))),
    scope: 'Whole Next production pages, metadata and negative API admission; no successful Auth call, database connection, account or email.',
    limitations: ['The owned temporary build uses read-only dependency/public links; standalone trace portability and deployment are not established.',
      'Standard next start serves the built pages in this isolated full workspace; its standalone-output warning is retained in the logs.',
      'HTTP checks validate rendered frames and actual blocking-bot head markup; browser hydration, devices and positive native Auth flows are separate checks.'],
  };
  let temporary;
  try {
    const canonicalOrigin = publicOrigin(arguments_['canonical-origin'] ?? 'https://auth-fixture.example.test');
    if (arguments_.base) {
      assert(['enabled', 'closed'].includes(arguments_.expect));
      report.scenarios.push(await checkAuthenticationProduction({ base: arguments_.base, canonicalOrigin, enabled: arguments_.expect === 'enabled' }));
    } else {
      const before = await sourceManifest();
      temporary = await mkdtemp('/tmp/jambo-auth-production-');
      const workspace = path.join(temporary, 'apps/web'); await mkdir(workspace, { recursive: true });
      for (const name of [...copyDirectories, ...copyFiles]) await cp(path.join(app, name), path.join(workspace, name), { recursive: true });
      await symlink(path.join(app, 'node_modules'), path.join(workspace, 'node_modules'), 'dir');
      await symlink(path.join(repository, 'node_modules'), path.join(temporary, 'node_modules'), 'dir');
      await symlink(path.join(app, 'public'), path.join(workspace, 'public'), 'dir');
      assert(!(await readdir(workspace)).some(name => name.startsWith('.env')));
      assert((await lstat(path.join(workspace, 'public'))).isSymbolicLink());
      assert.deepEqual(await sourceManifest(), before, 'Source must stay stable while the isolated snapshot is copied.');
      // Webpack is Next's documented build mode; it resolves the existing
      // read-only dependency links without broadening Turbopack's filesystem root.
      report.buildArguments = ['build', '--webpack'];
      report.buildProcessStarted = true;
      await childProcess(process.execPath, [nextCommand, ...report.buildArguments], {
        cwd: workspace, env: cleanEnvironment(temporary),
      }, path.join(directory, 'build.log'), 240_000, report);
      report.buildId = (await readFile(path.join(workspace, '.next/BUILD_ID'), 'utf8')).trim();
      report.clientArtifactScope = await checkClientArtifacts(workspace);
      console.log(JSON.stringify({ phase: 'isolated-build-complete', buildId: report.buildId, nextVersion: report.nextVersion,
        clientTextFilesScanned: report.clientArtifactScope.textFilesScanned, demoIdentityMatches: 0 }));
      report.sourceHashes = before;
      report.noPrivateEnvironmentFilesCopied = true;
      report.buildHadNoAuthDatabaseOrMailSettings = true;
      report.scenarios.push(await productionServer(workspace, directory, canonicalOrigin, false, report));
      report.scenarios.push(await productionServer(workspace, directory, canonicalOrigin, true, report));
      assert.deepEqual(await sourceManifest(), before, 'The tested production snapshot must still match current source.');
      report.runtimeConfigurationChangedWithoutRebuilding = true;
    }
    report.status = 'PASS';
  } catch (error) {
    report.status = 'FAIL'; report.error = error instanceof Error ? error.message : String(error); process.exitCode = 1;
  } finally {
    if (temporary && (!report.buildProcessStarted || report.buildProcessStopped) && report.serversStopped === report.serversStarted) {
      await rm(temporary, { recursive: true, force: true }); report.temporaryWorkspaceRemoved = true;
    }
    report.logs = [];
    for (const name of await readdir(directory)) if (name.endsWith('.log')) {
      report.logs.push({ name, sha256: hash(await readFile(path.join(directory, name))) });
    }
    await writeFile(path.join(directory, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  }
  console.log(JSON.stringify({ status: report.status, buildId: report.buildId, nextVersion: report.nextVersion,
    scenarios: report.scenarios.length, routeChecks: report.scenarios.reduce((count, item) => count + item.routes.length + item.deniedApis.length + item.homepages.length, 0),
    serversStopped: report.serversStopped, temporaryWorkspaceRemoved: report.temporaryWorkspaceRemoved, report: path.join(directory, 'result.json') }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
