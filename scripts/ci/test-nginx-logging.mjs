// Disposable Docker regression: no application, database, email or live origin.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import tls from 'node:tls';
import {brotliDecompressSync} from 'node:zlib';

if (process.argv.length !== 3) {
  console.error('Usage: node scripts/ci/test-nginx-logging.mjs NGINX_IMAGE');
  process.exit(2);
}
const image = process.argv[2];
const nodeImage = process.env.NODE_TEST_IMAGE ?? 'node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205';
const prefix = `jambo-finance-log-test-${process.pid}-${randomBytes(4).toString('hex')}`;
const network = `${prefix}-network`;
const upstream = `${prefix}-upstream`;
const proxy = `${prefix}-nginx`;
const temporary = mkdtempSync(join(tmpdir(), 'jambo-finance-nginx-logging-'));
chmodSync(temporary, 0o700);
const tlsDirectory = join(temporary, 'tls');
// The unprivileged container traverses this bind-mounted child; its host parent
// remains private. These are disposable fixture certificates, never origin keys.
mkdirSync(tlsDirectory, {mode: 0o755});
const containers = new Set();
const marker = `JFLogProbe${randomBytes(16).toString('hex')}`;
const encodedMarker = [...marker].map(char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`).join('');
const cases = [];
const report = {status: 'FAIL', image, nodeImage, cases, logs: {}, limits: [
  'Disposable synthetic upstream and test certificates; no real authentication, credentials, email, database or VPS.',
  'Timeouts are shortened only in the private test config. Production timeout/performance settings are not edited.',
  'Raw request/log values and synthetic markers are never printed or written to the report.'
]};
report.testScriptSha256 = createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex');
let networkCreated = false;
let cleaned = false;
let httpsPort;
let httpPort;
let certificate;
let activeCase;

function command(binary, args, {input, allowFailure = false, timeout = 20000} = {}) {
  const result = spawnSync(binary, args, {input, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024});
  if (!allowFailure && (result.error || result.status !== 0)) {
    throw new Error(`${binary} fixture command failed (details suppressed).`);
  }
  return result;
}
const docker = (args, options) => command('docker', args, options);
const hash = value => createHash('sha256').update(value).digest('hex');
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function cleanup() {
  if (cleaned) return;
  cleaned = true;
  for (const name of [...containers].reverse()) docker(['rm', '--force', name], {allowFailure: true});
  if (networkCreated) docker(['network', 'rm', network], {allowFailure: true});
  rmSync(temporary, {recursive: true, force: true});
  const containerChecks = [...containers].map(name => docker(['container', 'ls', '--all', '--quiet', '--filter', `name=^/${name}$`], {allowFailure: true}));
  const networkCheck = docker(['network', 'ls', '--quiet', '--filter', `name=^${network}$`], {allowFailure: true});
  report.cleanup = {
    containersAbsent: containerChecks.every(result => result.status === 0 && result.stdout.trim() === ''),
    networkAbsent: networkCheck.status === 0 && networkCheck.stdout.trim() === '',
    temporaryRemoved: !existsSync(temporary)
  };
}
for (const [signal, status] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => { cleanup(); process.exit(status); });
}

async function check(name, action) {
  const result = {name, passed: false, httpStatuses: []};
  activeCase = result;
  try { await action(); result.passed = true; }
  catch (error) {
    result.failure = {code: error.code ?? error.name};
    if (error.operator) result.failure.operator = error.operator;
    if (typeof error.actual === 'number') result.failure.actual = error.actual;
    if (typeof error.expected === 'number') result.failure.expected = error.expected;
    if (error.safeStage) result.failure.stage = error.safeStage;
    if (typeof error.recordIndex === 'number') result.failure.recordIndex = error.recordIndex;
    if (error.metricShape) result.failure.metricShape = error.metricShape;
  }
  finally { cases.push(result); activeCase = undefined; }
}

function maskedMetric(value) {
  return typeof value === 'string'
    ? {length: value.length, shape: value.replace(/[0-9]/g, 'D').replace(/[^D.,: -]/g, '?')}
    : {type: typeof value};
}

function schema(stage, recordIndex, assertion, metricValue) {
  try { assertion(); }
  catch (error) {
    error.safeStage = stage; error.recordIndex = recordIndex;
    if (metricValue !== undefined) error.metricShape = maskedMetric(metricValue);
    throw error;
  }
}

function request(path, {secure = true, host = 'jambofinance.com', method = 'GET', headers = {}, body = ''} = {}) {
  return new Promise((resolve, reject) => {
    const transport = secure ? https : http;
    const req = transport.request({host: '127.0.0.1', port: secure ? httpsPort : httpPort,
      servername: host === 'www.jambofinance.com' ? host : 'jambofinance.com', ca: certificate, method, path,
      headers: {Host: host, 'Accept-Encoding': 'identity', ...headers}, agent: false}, response => {
      const chunks = [];
      response.on('data', data => chunks.push(data));
      response.on('end', () => {
        activeCase?.httpStatuses.push(response.statusCode);
        resolve({status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks)});
      });
      response.on('error', reject);
    });
    req.setTimeout(7000, () => req.destroy(new Error('Fixture request timed out.')));
    req.on('error', reject);
    req.end(body);
  });
}

function rawRequest(payload, {secure = true, servername = 'jambofinance.com', rejectUnauthorized = true} = {}) {
  return new Promise(resolve => {
    let data = Buffer.alloc(0);
    let error = false;
    let connected = false;
    const socket = secure
      ? tls.connect({host: '127.0.0.1', port: httpsPort, servername, ca: certificate, rejectUnauthorized})
      : net.connect({host: '127.0.0.1', port: httpPort});
    const ready = secure ? 'secureConnect' : 'connect';
    socket.once(ready, () => { connected = true; socket.write(payload); });
    socket.on('data', chunk => { data = Buffer.concat([data, chunk]); });
    socket.on('error', () => { error = true; });
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('close', () => {
      const status = data.toString('utf8').match(/^HTTP\/1[.]1 ([0-9]{3}) /)?.[1];
      if (status) activeCase?.httpStatuses.push(Number(status));
      resolve({data: data.toString('utf8'), error, connected});
    });
  });
}

function containsMarker(value) {
  let decoded = value;
  for (let i = 0; i < 4; i++) {
    if (decoded.toLowerCase().includes(marker.toLowerCase())) return true;
    decoded = decoded.replace(/%([0-9a-f]{2})/gi, (_, byte) => String.fromCharCode(parseInt(byte, 16)))
      .replace(/\\x([0-9a-f]{2})/gi, (_, byte) => String.fromCharCode(parseInt(byte, 16)));
  }
  return decoded.toLowerCase().includes(marker.toLowerCase());
}

function plaintextToTlsPort(payload) {
  return new Promise(resolve => {
    const chunks = [];
    let timedOut = false;
    const socket = net.connect({host: '127.0.0.1', port: httpsPort}, () => socket.write(payload));
    socket.on('data', chunk => chunks.push(chunk));
    socket.on('error', () => {});
    socket.setTimeout(5000, () => { timedOut = true; socket.destroy(); });
    socket.on('close', () => resolve({data: Buffer.concat(chunks), timedOut}));
  });
}

const fixture = `
const http = require('node:http');
const {createHash} = require('node:crypto');
const digest = value => createHash('sha256').update(value).digest('hex');
http.createServer((request, response) => {
  const chunks = [];
  request.on('data', chunk => chunks.push(chunk));
  request.on('end', () => {
    const mode = request.headers['x-fixture-mode'];
    if (mode === 'timeout') return;
    if (mode === 'disconnect') return request.socket.destroy();
    if (mode === 'invalid-header') {
      request.socket.end('HTTP/1.1 200 OK\\r\\nInvalid header\\r\\n\\r\\n');
      return;
    }
    if (mode === 'duplicate-header') {
      request.socket.end('HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\nContent-Length: 2\\r\\n\\r\\nok');
      return;
    }
    if (mode === 'redirect') {
      response.writeHead(302, {Location: request.headers['x-fixture-redirect']});
      return response.end();
    }
    const status = mode === 'not-found' ? 404 : mode === 'unavailable' ? 503 : 200;
    response.writeHead(status, {'Content-Type': request.url.startsWith('/_next/static/') ? 'application/javascript' : 'application/json'});
    response.end(JSON.stringify({target: digest(request.url),
      body: digest(Buffer.concat(chunks)),
      authorization: digest(request.headers.authorization || ''),
      cookie: digest(request.headers.cookie || ''),
      referer: digest(request.headers.referer || ''),
      padding: 'synthetic fixture '.repeat(512)}));
  });
}).listen(3000, '0.0.0.0');
`;

try {
  // --pull never prevents this test from quietly fetching an unreviewed image.
  docker(['image', 'inspect', image]);
  docker(['image', 'inspect', nodeImage]);
  let configuration;
  if (process.env.NGINX_TEST_CONFIG) configuration = readFileSync(resolve(process.env.NGINX_TEST_CONFIG), 'utf8');
  else configuration = docker(['run', '--rm', '--pull', 'never', '--platform', 'linux/amd64', '--entrypoint', 'cat', image, '/etc/nginx/nginx.conf']).stdout;
  report.sourceConfigSha256 = hash(configuration);
  configuration = configuration.replace(/http\s*\{/, 'http {\n    proxy_connect_timeout 1s;\n    proxy_read_timeout 1s;\n    proxy_send_timeout 1s;\n    client_header_timeout 1s;');
  report.fixtureConfigSha256 = hash(configuration);
  writeFileSync(join(temporary, 'nginx.conf'), configuration, {mode: 0o644});
  writeFileSync(join(temporary, 'upstream.cjs'), fixture, {mode: 0o644});
  command('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
    '-keyout', join(tlsDirectory, 'origin.key'), '-out', join(tlsDirectory, 'origin.pem'),
    '-subj', '/CN=jambofinance.com', '-addext', 'subjectAltName=DNS:jambofinance.com,DNS:www.jambofinance.com']);
  chmodSync(join(tlsDirectory, 'origin.key'), 0o444);
  chmodSync(join(tlsDirectory, 'origin.pem'), 0o444);
  certificate = readFileSync(join(tlsDirectory, 'origin.pem'));
  docker(['network', 'create', network]);
  networkCreated = true;
  containers.add(upstream);
  docker(['run', '--detach', '--pull', 'never', '--platform', 'linux/amd64', '--name', upstream, '--network', network,
    '--network-alias', 'jambo-finance-web', '--user', 'node', '--read-only', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true', '--mount', `type=bind,source=${join(temporary, 'upstream.cjs')},target=/fixture.cjs,readonly`,
    '--entrypoint', 'node', nodeImage, '/fixture.cjs']);
  containers.add(proxy);
  docker(['run', '--detach', '--pull', 'never', '--platform', 'linux/amd64', '--name', proxy, '--network', network,
    '--user', 'nginx', '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=32m', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true', '--publish', '127.0.0.1::8080', '--publish', '127.0.0.1::8443',
    '--mount', `type=bind,source=${tlsDirectory},target=/etc/nginx/tls,readonly`,
    '--mount', `type=bind,source=${join(temporary, 'nginx.conf')},target=/etc/nginx/nginx.conf,readonly`, image]);
  httpPort = Number(docker(['port', proxy, '8080/tcp']).stdout.trim().split(':').at(-1));
  httpsPort = Number(docker(['port', proxy, '8443/tcp']).stdout.trim().split(':').at(-1));
  let ready = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    try { if ((await request('/healthz')).status === 200) { ready = true; break; } } catch {}
    await pause(300);
  }
  assert.ok(ready, 'Fixture readiness failed.');

  const authTargets = [
    `/api/auth/verify-email?token=${marker}&callbackURL=%2Fen%2Fverify-email`,
    `/api/auth/reset-password/${marker}?callbackURL=%2Fsw%2Freset-password`,
    `/en/reset-password?token=${marker}`,
    `/sw/staff-invitation?token=${marker}`,
    `/api/auth/verify-email?token=${marker}&callbackURL=${encodeURIComponent(`/en/staff-invitation?token=${marker}`)}`,
    `/api/auth/reset-password/${encodedMarker}?callbackURL=%2Fen%2Freset-password`,
    `/unknown/${marker}?unrecognized=${encodedMarker}`,
  ];
  for (const [index, target] of authTargets.entries()) {
    await check(`token URL shape ${index + 1} preserves upstream target`, async () => {
      const result = await request(target);
      assert.equal(result.status, 200);
      assert.equal(JSON.parse(result.body).target, hash(target));
    });
  }
  await check('native callback redirect preserves opaque return', async () => {
    const target = `/en/reset-password?token=${marker}`;
    const result = await request(authTargets[1], {headers: {'X-Fixture-Mode': 'redirect', 'X-Fixture-Redirect': target}});
    assert.equal(result.status, 302); assert.equal(result.headers.location, target);
  });
  for (const locale of ['en', 'sw']) for (const host of ['jambofinance.com', 'www.jambofinance.com']) {
    await check(`HTTPS ${host === 'jambofinance.com' ? 'apex' : 'www'} ${locale}`, async () => {
      assert.equal((await request(`/${locale}`, {host})).status, 200);
    });
  }
  await check('sensitive headers and reset body still reach upstream unchanged', async () => {
    const body = JSON.stringify({token: marker});
    const headers = {'Content-Type': 'application/json', Authorization: `Bearer ${marker}`, Cookie: `session=${marker}`,
      Referer: `https://jambofinance.com/en/reset-password?token=${marker}`, 'X-Request-ID': marker};
    const result = await request('/api/auth/reset-password', {method: 'POST', headers, body});
    const data = JSON.parse(result.body);
    assert.equal(result.status, 200); assert.equal(data.body, hash(body));
    for (const key of ['authorization', 'cookie', 'referer']) assert.equal(data[key], hash(headers[Object.keys(headers).find(name => name.toLowerCase() === key)]));
  });
  await check('static asset Referer and compression', async () => {
    const target = `/_next/static/log-fixture.js?probe=${marker}`;
    const result = await request(target, {headers: {'Accept-Encoding': 'br', Referer: `https://jambofinance.com/sw/staff-invitation?token=${marker}`}});
    assert.equal(result.status, 200); assert.equal(result.headers['content-encoding'], 'br');
    assert.equal(JSON.parse(brotliDecompressSync(result.body)).target, hash(target));
  });
  await check('HTTP redirect retains original query without logging it', async () => {
    const result = await request(authTargets[2], {secure: false});
    assert.equal(result.status, 308); assert.equal(result.headers.location, `https://jambofinance.com${authTargets[2]}`);
  });
  await check('HTTP default host denial', async () => {
    const result = await request(`/unknown/${marker}`, {secure: false, host: `${marker}.invalid`});
    assert.equal(result.status, 404);
  });
  for (const [mode, status] of [['not-found', 404], ['unavailable', 503], ['disconnect', 502], ['invalid-header', 502], ['duplicate-header', 502], ['timeout', 504]]) {
    await check(`upstream ${mode} has bounded response`, async () => {
      const result = await request(authTargets[1], {headers: {'X-Fixture-Mode': mode, Referer: `https://jambofinance.com/en/reset-password?token=${marker}`}});
      assert.equal(result.status, status);
    });
  }
  const malformed = [
    ['oversized URI', `GET /unknown/${marker}${'a'.repeat(10000)} HTTP/1.1\r\nHost: jambofinance.com\r\n\r\n`, 414],
    ['oversized header', `GET /unknown/${marker} HTTP/1.1\r\nHost: jambofinance.com\r\nX-Large: ${marker}${'a'.repeat(40000)}\r\n\r\n`, 400],
    ['missing Host', `GET /unknown/${marker} HTTP/1.1\r\nReferer: https://example.invalid/${marker}\r\n\r\n`, 400],
    ['duplicate Host', `GET /unknown/${marker} HTTP/1.1\r\nHost: jambofinance.com\r\nHost: ${marker}.invalid\r\n\r\n`, 400],
    ['unsupported protocol', `GET /unknown/${marker} HTTP/9.9\r\nHost: jambofinance.com\r\n\r\n`, 505],
  ];
  for (const [name, payload, status] of malformed) {
    await check(`early parsing ${name}`, async () => {
      const result = await rawRequest(payload);
      assert.match(result.data, new RegExp(`^HTTP/1[.]1 ${status} `));
    });
  }
  await check('unknown marker method cannot enter method field', async () => {
    const result = await rawRequest(`${marker} /healthz HTTP/1.1\r\nHost: jambofinance.com\r\nConnection: close\r\n\r\n`);
    assert.match(result.data, /^HTTP\/1[.]1 (400|405|501) /);
  });
  await check('plaintext on TLS port rejects safely', async () => {
    const result = await plaintextToTlsPort(`GET /unknown/${marker} HTTP/1.1\r\nHost: jambofinance.com\r\n\r\n`);
    assert.equal(result.timedOut, false);
    assert.match(result.data.toString('utf8'), /^HTTP\/1[.]1 400 /);
  });
  await check('malformed TLS record rejects without echoing transport marker', async () => {
    const bytes = Buffer.from(marker);
    const result = await plaintextToTlsPort(Buffer.concat([Buffer.from([0x16, 0x03, 0x01, 0, bytes.length]), bytes]));
    assert.equal(result.timedOut, false);
    assert.ok(!containsMarker(result.data.toString('utf8')));
  });
  await check('unknown marker SNI is refused', async () => {
    const result = await rawRequest('', {servername: `${marker}.invalid`, rejectUnauthorized: false});
    assert.equal(result.error, true);
    assert.equal(result.connected, false);
  });
  await check('unreachable upstream yields a gateway failure without request leakage', async () => {
    docker(['stop', '--time', '1', upstream]);
    // An absent Docker endpoint can refuse immediately (502) or time out (504).
    // The connected disconnect/invalid-header fixtures above still require 502.
    const result = await request(authTargets[0], {headers: {Referer: `https://jambofinance.com/${marker}`}});
    assert.ok([502, 504].includes(result.status));
  });

  // Closing workers flushes logs before collection; no production service is used.
  docker(['stop', '--time', '2', proxy]);
  const logs = docker(['logs', proxy]);
  report.logs.stdoutMarkerAbsent = !containsMarker(logs.stdout);
  report.logs.stderrMarkerAbsent = !containsMarker(logs.stderr);
  await check('stdout contains no raw or encoded synthetic bearer', () => assert.ok(report.logs.stdoutMarkerAbsent));
  await check('stderr contains no raw or encoded synthetic bearer', () => assert.ok(report.logs.stderrMarkerAbsent));

  const records = logs.stdout.split(/\r?\n/).filter(line => line.startsWith('{')).map(line => {
    try { return JSON.parse(line); } catch { return null; }
  });
  const keys = ['time', 'request_id', 'method', 'route', 'status', 'bytes', 'request_time', 'upstream_status', 'upstream_connect_time', 'upstream_header_time', 'upstream_response_time'];
  const absentSample = records.findIndex(record => record?.upstream_status === '');
  if (absentSample !== -1) report.logs.absentUpstreamSample = {recordIndex: absentSample,
    metrics: Object.fromEntries(keys.filter(key => key.startsWith('upstream_')).map(key => [key, maskedMetric(records[absentSample][key])]))};
  await check('access records use only the fixed safe schema and generated IDs', () => {
    schema('record-count', -1, () => assert.ok(records.length >= 30));
    for (const [index, record] of records.entries()) {
      schema('key-set', index, () => assert.deepEqual(Object.keys(record ?? {}).sort(), [...keys].sort()));
      schema('all-string-values', index, () => assert.ok(Object.values(record).every(value => typeof value === 'string')));
      schema('time', index, () => assert.match(record.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/));
      schema('generated-request-id', index, () => assert.match(record.request_id, /^[0-9a-f]{32}$/));
      schema('method-enum', index, () => assert.ok(['GET', 'HEAD', 'POST', 'OPTIONS', 'PUT', 'PATCH', 'DELETE', 'OTHER'].includes(record.method)));
      schema('route-enum', index, () => assert.ok(['health', 'auth', 'invitation', 'static', 'public', 'other'].includes(record.route)));
      schema('status', index, () => assert.match(record.status, /^[1-5][0-9]{2}$/));
      schema('bytes', index, () => assert.match(record.bytes, /^\d+$/));
      schema('request-time', index, () => assert.match(record.request_time, /^\d+[.]\d+$/));
      // escape=json emits an empty string for not_found variables; no upstream
      // was involved in local redirects/default denials. Known failed timings
      // can instead be literal '-'. Both are native Nginx representations.
      for (const key of ['upstream_connect_time', 'upstream_header_time', 'upstream_response_time']) schema(key, index,
        () => assert.ok(record[key] === '' || /^(?:-|\d+[.]\d+)(?:[, :] *(?:-|\d+[.]\d+))*$/.test(record[key])), record[key]);
      schema('upstream-status', index,
        () => assert.ok(record.upstream_status === '' || /^(?:-|[1-5][0-9]{2})(?:[, :] *(?:-|[1-5][0-9]{2}))*$/.test(record.upstream_status)), record.upstream_status);
    }
    schema('request-id-uniqueness', -1, () => assert.equal(new Set(records.map(record => record.request_id)).size, records.length));
    schema('OTHER-method-observed', -1, () => assert.ok(records.some(record => record.method === 'OTHER')));
    schema('502-observed', -1, () => assert.ok(records.some(record => record.status === '502')));
    schema('504-observed', -1, () => assert.ok(records.some(record => record.status === '504')));
    schema('upstream503-observed', -1, () => assert.ok(records.some(record => record.upstream_status === '503')));
    for (const route of ['health', 'auth', 'invitation', 'static', 'public', 'other']) schema(`route-${route}-observed`, -1, () => assert.ok(records.some(record => record.route === route)));
  });
  report.logs.accessRecords = records.length;
  await check('stdout has no unstructured request fallback', () => {
    for (const line of logs.stdout.split(/\r?\n/).filter(Boolean)) {
      if (line.startsWith('{')) continue;
      assert.match(line, /^(?:\/docker-entrypoint[.]sh:|10-listen-on-ipv6-by-default[.]sh:|20-envsubst-on-templates[.]sh:|30-tune-worker-processes[.]sh:)/);
    }
  });
  await check('process configuration errors remain diagnosable on stderr', () => {
    const invalid = configuration.replace(/http\s*\{/, 'http {\n    invalid_logging_fixture_directive;');
    const path = join(temporary, 'invalid.conf'); writeFileSync(path, invalid, {mode: 0o644});
    const result = docker(['run', '--rm', '--pull', 'never', '--platform', 'linux/amd64', '--entrypoint', 'nginx',
      '--mount', `type=bind,source=${path},target=/tmp/invalid.conf,readonly`, image, '-t', '-c', '/tmp/invalid.conf'], {allowFailure: true});
    assert.notEqual(result.status, 0); assert.match(result.stderr, /unknown directive/);
    assert.ok(!containsMarker(result.stderr));
  });
  report.status = cases.every(item => item.passed) ? 'PASS' : 'FAIL';
} catch {
  report.setupFailed = true;
} finally {
  cleanup();
  if (!Object.values(report.cleanup).every(Boolean)) report.status = 'FAIL';
  report.passed = cases.filter(item => item.passed).length;
  report.total = cases.length;
  if (process.env.NGINX_LOGGING_REPORT) writeFileSync(resolve(process.env.NGINX_LOGGING_REPORT), `${JSON.stringify(report, null, 2)}\n`, {mode: 0o600});
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.status === 'PASS' ? 0 : 1;
}
