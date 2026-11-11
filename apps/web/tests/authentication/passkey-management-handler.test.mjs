import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const ts = requireApp('typescript');
const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 };

describe('Handler', async () => {
  const { AbortController, Headers, Request, ReadableStream, TextEncoder, queueMicrotask, setTimeout, clearTimeout } = globalThis;
  const { isAPIError } = requireApp('better-auth/api');
  const names = ['server/authentication/passkey-management-handler', 'server/authentication/session-policy-handler',
    'features/authentication/passkey-management-contract'];
  const compiled = new Map(await Promise.all(names.map(async name => {
    const filename = path.join(app, 'src', `${name}.ts`);
    return [filename, ts.transpileModule(await readFile(filename, 'utf8'), {
      compilerOptions,
    }).outputText];
  })));
  const origin = 'https://account.example.invalid';
  const viewer = { userId: 'account-a', sessionId: 'session-a' };
  const keyId = 'passkey-a';
  const page = { viewer, passkeys: [{ id: keyId, name: 'Tablet', createdAt: '2026-11-09T12:00:00.000Z' }], nextCursor: null };
  const receipt = operation => ({ viewer, passkeyId: keyId, operation, confirmed: true });
  class ServiceError extends Error {
    constructor(code, statusCode, retryAfterSeconds) { super('Bounded passkey operation failed.'); Object.assign(this, { code, statusCode, retryAfterSeconds }); }
  }
  function fixture(options = {}) {
    const calls = [];
    const cache = new Map();
    const services = Object.fromEntries(['list', 'rename', 'remove'].map(operation => [operation, async (...args) => {
      calls.push({ operation, args });
      if (options.error) throw options.error;
      return operation === 'list' ? page : receipt(operation);
    }]));
    function load(filename) {
      if (cache.has(filename)) return cache.get(filename).exports;
      assert.ok(compiled.has(filename), `Unexpected passkey handler fixture import: ${filename}`);
      const entry = { exports: {} }; cache.set(filename, entry);
      function require(name) {
        if (name === 'server-only') return {};
        if (name === 'better-auth/api') return { isAPIError };
        if (name === './passkey-management') return { PasskeyManagementError: ServiceError,
          readSavedPasskeys: services.list, renameSavedPasskey: services.rename, removeSavedPasskey: services.remove };
        return load(path.resolve(path.dirname(filename), `${name}.ts`));
      }
      const timeout = options.immediateTimeout ? callback => { const timer = { active: true }; queueMicrotask(() => { if (timer.active) callback(); }); return timer; } : setTimeout;
      const cancel = options.immediateTimeout ? timer => { if (timer) timer.active = false; } : clearTimeout;
      new Function('require', 'module', 'exports', 'setTimeout', 'clearTimeout', compiled.get(filename))(require, entry, entry.exports, timeout, cancel);
      return entry.exports;
    }
    const exports = load(path.join(app, 'src/server/authentication/passkey-management-handler.ts'));
    return { calls, ...exports, handle: exports.createPasskeyManagementRequestHandler({ origin, services }) };
  }
  function request({ method = 'GET', pathname = '/api/account/passkeys', headers: extra = {}, omit = [], body, signal } = {}) {
    const headers = new Headers({ host: new URL(origin).host, 'sec-fetch-site': 'same-origin',
      cookie: 'synthetic-private-cookie', 'x-jambo-finance-enrollment-user': viewer.userId,
      'x-jambo-finance-enrollment-session': viewer.sessionId,
      ...(method === 'GET' ? {} : { origin }), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...extra });
    for (const name of omit) headers.delete(name);
    return new Request(origin + pathname, { method, headers, signal,
      ...(body === undefined ? {} : { body: typeof body === 'string' || body instanceof ReadableStream ? body : JSON.stringify(body),
        ...(body instanceof ReadableStream ? { duplex: 'half' } : {}) }) });
  }
  async function denied(f, input, status, code = 'INVALID_REQUEST') {
    const result = await f.handle(input);
    assert.equal(result.status, status);
    assert.deepEqual(await result.json(), { code });
    assert.deepEqual(f.calls, []);
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.equal(result.headers.get('set-cookie'), null);
    return result;
  }

  test('GET, rename and remove dispatch exactly parsed fields with the original native request', async () => {
    for (const [method, pathname, body, operation, extra] of [
      ['GET', '/api/account/passkeys', undefined, 'list', [null]],
      ['GET', '/api/account/passkeys?after=passkey-previous', undefined, 'list', ['passkey-previous']],
      ['PATCH', `/api/account/passkeys/${keyId}`, { name: '  Work tablet  ' }, 'rename', [keyId, 'Work tablet']],
      ['DELETE', `/api/account/passkeys/${keyId}`, undefined, 'remove', [keyId]],
    ]) {
      const f = fixture(), input = request({ method, pathname, body });
      const result = await f.handle(input);
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), operation === 'list' ? page : receipt(operation));
      assert.equal(f.calls.length, 1); assert.equal(f.calls[0].operation, operation);
      assert.equal(f.calls[0].args[0], input);
      assert.deepEqual(f.calls[0].args.slice(1), extra);
      assert.equal(input.headers.get('cookie'), 'synthetic-private-cookie');
      assert.equal(result.headers.get('cache-control'), 'private, no-store');
      assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(result.headers.get('vary'), 'Cookie, Origin, Sec-Fetch-Site');
      assert.equal(result.headers.get('set-cookie'), null);
    }
  });

  test('foreign/missing write origins, host changes and cross-site metadata dispatch no service', async () => {
    for (const [method, pathname, body] of [['GET', '/api/account/passkeys'], ['PATCH', `/api/account/passkeys/${keyId}`, { name: 'Label' }],
      ['DELETE', `/api/account/passkeys/${keyId}`]]) {
      for (const headers of [{ host: 'foreign.invalid' }, { origin: 'https://foreign.invalid' }, { origin: 'null' },
        { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'none' }]) {
        await denied(fixture(), request({ method, pathname, body, headers }), 403, 'FORBIDDEN');
      }
      if (method !== 'GET') await denied(fixture(), request({ method, pathname, body, omit: ['origin'] }), 403, 'FORBIDDEN');
    }
  });

  test('method/path/cursor substitutions and fragmented URLs cannot select an operation', async () => {
    for (const [method, pathname, status] of [
      ['POST', '/api/account/passkeys', 405], ['PATCH', '/api/account/passkeys', 405],
      ['GET', `/api/account/passkeys/${keyId}`, 405], ['POST', `/api/account/passkeys/${keyId}`, 405],
      ['GET', '/api/account/other', 404], ['GET', '/api/account/passkeys/', 404],
      ['GET', '/api/account/passkeys?after=', 400], ['GET', '/api/account/passkeys?after=a&after=b', 400],
      ['GET', '/api/account/passkeys?role=admin', 400], ['GET', '/api/account/passkeys?after=a&role=admin', 400],
      ['GET', '/api/account/passkeys?after=%2Fother', 400], ['GET', '/api/account/passkeys#PRIVATE', 400],
      ['DELETE', `/api/account/passkeys/${keyId}?role=admin`, 400], ['DELETE', `/api/account/passkeys/${keyId}#PRIVATE`, 400],
    ]) await denied(fixture(), request({ method, pathname }), status);
  });

  test('rename bodies cannot substitute identity, assurance, ownership or unchecked native options', async () => {
    for (const body of [null, [], {}, { name: '' }, { name: '   ' }, { name: 'x'.repeat(81) }, { name: 1 },
      { name: 'Label', userId: 'account-b' }, { name: 'Label', sessionId: 'session-b' },
      { name: 'Label', role: 'founder' }, { name: 'Label', factorMethod: 'passkey' },
      { name: 'Label', skipVerification: true }, { name: 'Label', id: 'another-key' }, 'not-json']) {
      await denied(fixture(), request({ method: 'PATCH', pathname: `/api/account/passkeys/${keyId}`, body }), 400);
    }
    for (const headers of [{ 'content-type': 'text/plain' }, { 'content-encoding': 'gzip' }]) {
      await denied(fixture(), request({ method: 'PATCH', pathname: `/api/account/passkeys/${keyId}`, body: { name: 'Label' }, headers }), 415);
    }
    for (const length of ['2049', 'PRIVATE', '-1']) {
      await denied(fixture(), request({ method: 'PATCH', pathname: `/api/account/passkeys/${keyId}`, body: { name: 'Label' },
        headers: { 'content-length': length } }), 413);
    }
    await denied(fixture(), request({ method: 'DELETE', pathname: `/api/account/passkeys/${keyId}`, body: { name: 'Label' } }), 400);
  });

  test('oversized streamed data, invalid UTF-8 and stalled bodies are bounded before service execution', async () => {
    for (const bytes of [new TextEncoder().encode('x'.repeat(2049)), new Uint8Array([0xff, 0xfe])]) {
      const body = new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
      await denied(fixture(), request({ method: 'PATCH', pathname: `/api/account/passkeys/${keyId}`, body }), 400);
    }
    let cancelled = false;
    const body = new ReadableStream({ cancel() { cancelled = true; } });
    await denied(fixture({ immediateTimeout: true }), request({ method: 'PATCH', pathname: `/api/account/passkeys/${keyId}`, body }), 400);
    assert.equal(cancelled, true);
  });

  test('bodyless browser DELETE streams accept actual EOF with absent or zero content length', async () => {
    for (const length of [undefined, '0']) for (const zeroChunk of [false, true]) {
      const body = new ReadableStream({ start(controller) {
        if (zeroChunk) controller.enqueue(new Uint8Array(0));
        controller.close();
      } });
      const f = fixture(), input = request({ method: 'DELETE', pathname: `/api/account/passkeys/${keyId}`, body,
        headers: { ...(length === undefined ? {} : { 'content-length': length }), 'content-type': 'application/json' } });
      assert.notEqual(input.body, null, 'The regression requires a real stream object, not null.');
      const result = await f.handle(input);
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), receipt('remove'));
      assert.equal(input.bodyUsed, true);
      assert.equal(f.calls.length, 1); assert.equal(f.calls[0].operation, 'remove');
      assert.equal(f.calls[0].args[0], input); assert.equal(f.calls[0].args[1], keyId);
      assert.equal(result.headers.get('set-cookie'), null);
    }
  });

  test('DELETE rejects every payload byte and misleading nonzero or invalid declared lengths', async () => {
    for (const bytes of [new Uint8Array([0]), new Uint8Array([32]), new TextEncoder().encode('{}')]) {
      let cancelled = false;
      const body = new ReadableStream({ start(controller) { controller.enqueue(bytes); }, cancel() { cancelled = true; } });
      await denied(fixture(), request({ method: 'DELETE', pathname: `/api/account/passkeys/${keyId}`, body,
        headers: { 'content-length': '0' } }), 400);
      assert.equal(cancelled, true, 'The reader must cancel remaining input immediately after the first forbidden byte.');
    }
    for (const length of ['1', '-1', 'PRIVATE', '00']) {
      const body = new ReadableStream({ start(controller) { controller.close(); } });
      await denied(fixture(), request({ method: 'DELETE', pathname: `/api/account/passkeys/${keyId}`, body,
        headers: { 'content-length': length } }), 400);
    }
  });

  test('aborted, failed and stalled DELETE streams cannot dispatch removal', async () => {
    const aborted = new AbortController(); aborted.abort();
    let abortedCancelled = false;
    const abortedBody = new ReadableStream({ cancel() { abortedCancelled = true; } });
    await denied(fixture(), request({ method: 'DELETE', pathname: `/api/account/passkeys/${keyId}`,
      body: abortedBody, signal: aborted.signal }), 400);
    assert.equal(abortedCancelled, true);

    const broken = new ReadableStream({ start(controller) { controller.error(new Error('PRIVATE stream failure')); } });
    await denied(fixture(), request({ method: 'DELETE', pathname: `/api/account/passkeys/${keyId}`, body: broken }), 400);
    let stalledCancelled = false;
    const stalled = new ReadableStream({ cancel() { stalledCancelled = true; } });
    await denied(fixture({ immediateTimeout: true }), request({ method: 'DELETE', pathname: `/api/account/passkeys/${keyId}`, body: stalled }), 400);
    assert.equal(stalledCancelled, true, 'The same five-second deadline must bound a stream that never reaches EOF.');
  });

  test('DELETE aborted while waiting for EOF cancels its reader before any service call', { timeout: 1_000 }, async () => {
    const abort = new AbortController(), entered = Promise.withResolvers();
    let pulls = 0, cancelled = false;
    const body = new ReadableStream({
      pull(controller) {
        if (pulls++ === 0) controller.enqueue(new Uint8Array(0));
        else entered.resolve();
      },
      cancel() { cancelled = true; },
    });
    const f = fixture(), pending = f.handle(request({ method: 'DELETE', pathname: `/api/account/passkeys/${keyId}`, body, signal: abort.signal }));
    try {
      await entered.promise;
      abort.abort();
      const result = await pending;
      assert.equal(result.status, 400); assert.deepEqual(await result.json(), { code: 'INVALID_REQUEST' });
      assert.deepEqual(f.calls, []); assert.equal(cancelled, true);
      assert.equal(result.headers.get('set-cookie'), null);
    } finally { abort.abort(); await pending.catch(() => {}); }
  });

  test('cancellation before dispatch runs no service and exposes no native detail', async () => {
    const abort = new AbortController(); abort.abort();
    const f = fixture(); const result = await f.handle(request({ signal: abort.signal }));
    assert.deepEqual(f.calls, []);
    assert.equal(result.status, 503);
    assert.deepEqual(await result.json(), { code: 'PASSKEY_MANAGEMENT_UNAVAILABLE' });
  });

  test('service errors preserve only selected codes, status and bounded rate-limit retry', async () => {
    for (const [error, status, code] of [
      [new ServiceError('SESSION_REQUIRED', 401), 401, 'SESSION_REQUIRED'],
      [new ServiceError('SESSION_CHANGED', 409), 409, 'SESSION_CHANGED'],
      [new ServiceError('FRESH_SIGN_IN_REQUIRED', 401), 401, 'FRESH_SIGN_IN_REQUIRED'],
      [new ServiceError('FORBIDDEN', 403), 403, 'FORBIDDEN'],
      [new ServiceError('PASSKEY_NOT_FOUND', 404), 404, 'PASSKEY_NOT_FOUND'],
      [new ServiceError('INVALID_REQUEST', 400), 400, 'INVALID_REQUEST'],
      [new Error('PRIVATE SQL and session-token'), 503, 'PASSKEY_MANAGEMENT_UNAVAILABLE'],
    ]) {
      const f = fixture({ error }), result = await f.handle(request());
      assert.equal(result.status, status); assert.deepEqual(await result.json(), { code });
      assert.equal(result.headers.get('set-cookie'), null);
    }
    for (const retry of [15, -1, 0, 3601, 'PRIVATE']) {
      const f = fixture({ error: new ServiceError('RATE_LIMITED', 429, retry) });
      const result = await f.handle(request());
      assert.equal(result.status, 429); assert.deepEqual(await result.json(), { code: 'RATE_LIMITED' });
      assert.equal(result.headers.get('retry-after'), retry === 15 ? '15' : null);
    }
  });
});

describe('Route entries', async () => {
  const { Headers, Request, Response } = globalThis;
  const paths = { collection: 'app/api/account/passkeys/route', item: 'app/api/account/passkeys/[passkeyId]/route' };
  const names = ['configuration/authentication-access', ...Object.values(paths)];
  const compiled = Object.fromEntries(await Promise.all(names.map(async name => [name,
    ts.transpileModule(await readFile(path.join(app, 'src', `${name}.ts`), 'utf8'), {
      compilerOptions,
    }).outputText,
  ])));
  const localOrigin = 'http://localhost:3000', tunnelOrigin = 'https://nondistortive-aleah-unsafely.ngrok-free.dev';
  const profiles = {
    local: { origin: localOrigin, transport: localOrigin, settings: {
      NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: localOrigin,
    }, forwarding: {} },
    ngrok: { origin: tunnelOrigin, transport: 'https://localhost:3000', settings: {
      NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: tunnelOrigin,
      JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: localOrigin,
    }, forwarding: { 'x-forwarded-host': new URL(tunnelOrigin).host, 'x-forwarded-proto': 'https',
      'x-forwarded-port': '3000', 'x-forwarded-for': '2001:db8::8' } },
    deployed: { origin: 'https://jambofinance.com', transport: 'http://0.0.0.0:3000', settings: {
      NODE_ENV: 'production', BETTER_AUTH_URL: 'https://jambofinance.com', HOSTNAME: '0.0.0.0', PORT: '3000',
    }, forwarding: { 'x-forwarded-host': 'jambofinance.com', 'x-forwarded-proto': 'https',
      'x-forwarded-port': '443', 'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8' } },
  };
  function fixture(profile = 'local', options = {}) {
    const selected = profiles[profile], settings = { ...selected.settings, ...options.settings };
    for (const name of ['DATABASE_URL', 'BETTER_AUTH_SECRET', 'AWS_PROFILE', 'AWS_REGION']) {
      Object.defineProperty(settings, name, { get() { return assert.fail(`${name} must not be read by transport admission.`); } });
    }
    const imports = [], calls = [];
    function evaluate(name, require) {
      const entry = { exports: {} };
      new Function('require', 'module', 'exports', 'process', compiled[name])(require, entry, entry.exports, { env: settings });
      return entry.exports;
    }
    const configuration = evaluate('configuration/authentication-access', name => {
      assert.equal(name, 'node:net'); return { isIP };
    });
    const routes = Object.fromEntries(Object.entries(paths).map(([key, name]) => [key, evaluate(name, specifier => {
      if (specifier === '@/configuration/authentication-access') return configuration;
      if (specifier === '@/server/authentication/passkey-management-handler') {
        imports.push(specifier);
        if (options.importError) throw new Error('PRIVATE import failure');
        return { async handlePasskeyManagementRequest(request, configuration) {
          calls.push({ request, configuration }); return Response.json({ confirmed: 'synthetic-facade-dispatch' });
        } };
      }
      assert.fail(`Unexpected passkey route import: ${specifier}`);
    })]));
    return { imports, calls, routes };
  }
  function request(profile, surface, options = {}) {
    const selected = profiles[profile], method = options.method ?? (surface === 'collection' ? 'GET' : 'PATCH');
    const headers = new Headers({ host: new URL(selected.origin).host, 'sec-fetch-site': 'same-origin',
      cookie: 'synthetic-private-cookie', ...selected.forwarding,
      ...(['GET', 'HEAD'].includes(method) ? {} : { origin: selected.origin }),
      ...(method === 'PATCH' ? { 'content-type': 'application/json' } : {}), ...options.headers });
    for (const name of options.omit ?? []) headers.delete(name);
    return new Request(selected.transport + (options.pathname ?? `/api/account/passkeys${surface === 'item' ? '/passkey-a' : ''}`), {
      method, headers, ...(method === 'PATCH' ? { body: JSON.stringify({ name: 'Work tablet' }) } : {}),
    });
  }
  const allMethods = ['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'];

  for (const profile of Object.keys(profiles)) {
    test(`${profile}: standard collection and item routes restore configured origins before private dispatch`, async () => {
      for (const [surface, method] of [['collection', 'GET'], ['item', 'PATCH'], ['item', 'DELETE']]) {
        const f = fixture(profile), input = request(profile, surface, { method });
        const result = await f.routes[surface][method](input, { params: Promise.resolve({ passkeyId: 'passkey-a' }) });
        assert.equal(result.status, 200); assert.deepEqual(await result.json(), { confirmed: 'synthetic-facade-dispatch' });
        assert.deepEqual(f.imports, ['@/server/authentication/passkey-management-handler']);
        assert.equal(f.calls.length, 1);
        assert.equal(f.calls[0].request.url, `${profiles[profile].origin}/api/account/passkeys${surface === 'item' ? '/passkey-a' : ''}`);
        assert.deepEqual(f.calls[0].configuration, { origin: profiles[profile].origin });
        assert.equal(f.calls[0].request.headers.get('cookie'), 'synthetic-private-cookie');
        assert.equal(f.routes[surface].runtime, 'nodejs'); assert.equal(f.routes[surface].dynamic, 'force-dynamic');
      }
    });

    test(`${profile}: unsupported methods and foreign metadata never import credential services`, async () => {
      for (const surface of ['collection', 'item']) {
        const allowed = surface === 'collection' ? ['GET'] : ['PATCH', 'DELETE'];
        for (const method of allMethods.filter(value => !allowed.includes(value))) {
          const f = fixture(profile), input = request(profile, surface, { method });
          const result = await f.routes[surface][method](input);
          assert.equal(result.status, 404); assert.equal(input.bodyUsed, false);
          assert.deepEqual(f.imports, []); assert.deepEqual(f.calls, []);
          assert.equal(result.headers.get('cache-control'), 'private, no-store');
        }
        for (const headers of [{ host: 'foreign.invalid' }, { origin: 'https://foreign.invalid' }, { origin: 'null' },
          { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'none' }]) {
          const f = fixture(profile), method = allowed[0], input = request(profile, surface, { method, headers });
          assert.equal((await f.routes[surface][method](input)).status, 404);
          assert.equal(input.bodyUsed, false); assert.deepEqual(f.imports, []); assert.deepEqual(f.calls, []);
        }
      }
    });
  }

  test('path, encoded target, query and fragment substitutions close the wrong route before private imports', async () => {
    for (const [surface, method, pathnames] of [
      ['collection', 'GET', ['/api/account/passkeys/', '/api/account/other', '/api/account/passkeys#PRIVATE']],
      ['item', 'PATCH', ['/api/account/passkeys', '/api/account/passkeys/', '/api/account/passkeys/passkey-a/extra',
        '/api/account/passkeys/%70asskey-a', '/api/account/passkeys/passkey-a?role=admin', '/api/account/passkeys/passkey-a#PRIVATE']],
    ]) {
      for (const pathname of pathnames) {
        const f = fixture(), input = request('local', surface, { method, pathname });
        assert.equal((await f.routes[surface][method](input)).status, 404);
        assert.equal(input.bodyUsed, false); assert.deepEqual(f.imports, []); assert.deepEqual(f.calls, []);
      }
    }
  });

  test('disabled/missing deployment configuration is denied without credentials or private imports', async () => {
    for (const [profile, settings] of [['local', { BETTER_AUTH_URL: undefined }], ['local', { JAMBO_LOCAL_AUTH_ENABLED: 'false' }],
      ['local', { NODE_ENV: 'production' }], ['ngrok', { JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: undefined }], ['deployed', { PORT: 'invalid' }]]) {
      for (const surface of ['collection', 'item']) {
        const f = fixture(profile, { settings }), method = surface === 'collection' ? 'GET' : 'PATCH';
        assert.equal((await f.routes[surface][method](request(profile, surface))).status, 404);
        assert.deepEqual(f.imports, []); assert.deepEqual(f.calls, []);
      }
    }
  });

  test('private import failures return only a fixed no-store error without cookie/header leakage', async () => {
    for (const [surface, method] of [['collection', 'GET'], ['item', 'PATCH'], ['item', 'DELETE']]) {
      const f = fixture('local', { importError: true });
      const result = await f.routes[surface][method](request('local', surface, { method }));
      assert.equal(result.status, 503); assert.deepEqual(await result.json(), { code: 'PASSKEY_MANAGEMENT_UNAVAILABLE' });
      assert.equal(result.headers.get('cache-control'), 'private, no-store');
      assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(result.headers.get('set-cookie'), null); assert.equal(result.headers.get('access-control-allow-origin'), null);
    }
  });
});
