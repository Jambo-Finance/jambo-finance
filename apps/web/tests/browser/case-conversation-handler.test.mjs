import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';
import test, { describe } from 'node:test';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 };
const { APIError, isAPIError } = await import(pathToFileURL(require.resolve('better-auth/api')));
async function compileSource(name) {
  const source = await readFile(new URL(`../../src/server/tax-filing-cases/${name}.ts`, import.meta.url), 'utf8');
  return ts.transpileModule(source, { compilerOptions }).outputText;
}
const requestCompiled = await compileSource('request');

describe('Conversation', async () => {
  const compiled = await compileSource('conversation-handler');
  const { AbortController, Headers, ReadableStream, Request, Response, TextDecoder, TextEncoder,
    Uint8Array, clearTimeout, setTimeout } = globalThis;
  const requestModule = { exports: {} };
  new Function('module', 'exports', 'require', requestCompiled)(requestModule, requestModule.exports, (name) => {
    assert.equal(name, 'server-only'); return {};
  });
  const origin = 'http://127.0.0.1:59000';
  const defaultInput = { taxFilingCaseId: 'synthetic-case' };

  function fixture({ result = { saved: true }, policy, operation } = {}) {
    const calls = [];
    const dependencies = {
      'server-only': {},
      'better-auth/api': { isAPIError },
      './request': requestModule.exports,
      './conversation-operations': { createCaseConversationOperations(headers, requestPolicy) {
        calls.push({ type: 'port', cookie: headers.get('cookie'), policy: requestPolicy });
        return Object.fromEntries(['read', 'team', 'staff', 'reply', 'assign', 'revoke'].map((name) => [name, async (input, signal) => {
          calls.push({ type: 'operation', name, input, signal });
          if (operation) return operation(name, input, signal);
          return result;
        }]));
      } },
    };
    const compiledModule = { exports: {} };
    const load = (name) => {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected runtime dependency ${name}`);
      return dependencies[name];
    };
    new Function('module', 'exports', 'require', 'Response', 'Headers', 'TextDecoder', 'Uint8Array',
      'setTimeout', 'clearTimeout', compiled)(compiledModule, compiledModule.exports, load,
      Response, Headers, TextDecoder, Uint8Array, setTimeout, clearTimeout);
    const create = compiledModule.exports.createCaseConversationRequestHandler;
    const handle = create({ origin, async assertResourceAccess(headers) {
      calls.push({ type: 'policy', cookie: headers.get('cookie') });
      if (policy) await policy(headers);
    } });
    return { calls, handle, create };
  }

  function request({ method = 'POST', body = { operation: 'read', input: defaultInput },
    headers: extras = {}, omit = [], url = origin + '/local/workspace', signal } = {}) {
    const headers = new Headers({ origin, host: new URL(url).host, 'content-type': 'application/json',
      cookie: 'synthetic-signed-cookie=private', ...extras });
    for (const name of omit) headers.delete(name);
    return new Request(url, { method, headers, signal,
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: typeof body === 'object'
        && !(body instanceof Uint8Array) ? JSON.stringify(body) : body }),
    });
  }

  function assertPrivate(response) {
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('vary'), 'Cookie, Origin');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }

  test('workspace dispatcher requires an explicit exact origin and resource policy', () => {
    const { create } = fixture();
    for (const value of [origin + '/', origin + '/path', 'file:///tmp', origin + '?test=1']) {
      assert.throws(() => create({ origin: value, assertResourceAccess: async () => {} }));
    }
    assert.throws(() => create({ origin }));
  });

  test('all six methods use guarded headers and policy before constructing or calling services', async () => {
    for (const operation of ['read', 'team', 'staff', 'reply', 'assign', 'revoke']) {
      const f = fixture({ result: { operation } });
      const req = request({ body: { operation, input: defaultInput } });
      const result = await f.handle(req);
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), { operation });
      assert.deepEqual(f.calls.map((call) => call.type), ['policy', 'port', 'operation']);
      assert.equal(f.calls[0].cookie, 'synthetic-signed-cookie=private');
      assert.equal(f.calls[1].cookie, f.calls[0].cookie);
      assert.equal(f.calls[2].name, operation);
      assert.deepEqual(f.calls[2].input, defaultInput);
      assert.equal(f.calls[2].signal, req.signal);
      assertPrivate(result);
    }
  });

  test('the dispatcher snapshots and passes an explicit transaction policy to the service facade', async () => {
    const f = fixture();
    const recheck = async () => {};
    const options = { origin, assertResourceAccess: async () => {}, recheckResourceAccess: recheck };
    const handle = f.create(options);
    options.recheckResourceAccess = async () => assert.fail('Later mutation cannot switch a configured policy');
    const result = await handle(request());
    assert.equal(result.status, 200);
    assert.equal(f.calls[0].type, 'port');
    assert.equal(f.calls[0].policy.recheckResourceAccess, recheck);
    assert.equal(Object.isFrozen(f.calls[0].policy), true);
    assert.throws(() => f.create({ origin, assertResourceAccess: async () => {}, recheckResourceAccess: null }),
      /transaction resource policy/);
  });

  test('missing, null or foreign origins, a mismatched Host and cross-site fetch metadata deny before policy', async () => {
    const attempts = [
      { omit: ['origin'] }, { headers: { origin: 'null' } },
      { headers: { origin: 'https://attacker.example' } },
      { headers: { origin: 'http://127.0.0.1:59001' } },
      { headers: { host: 'attacker.example' } },
      { headers: { 'sec-fetch-site': 'cross-site' } },
      { headers: { 'sec-fetch-site': 'none' } },
      { url: 'http://attacker.example/local/workspace' },
    ];
    for (const attempt of attempts) {
      const f = fixture(); const result = await f.handle(request(attempt));
      assert.equal(result.status, 403);
      assert.deepEqual(f.calls, []);
      assertPrivate(result);
    }
  });

  test('GET and browser-form content types cannot dispatch operations', async () => {
    const attempts = [
      [{ method: 'GET' }, 405],
      [{ headers: { 'content-type': 'application/x-www-form-urlencoded' } }, 415],
      [{ headers: { 'content-type': 'text/plain' } }, 415],
      [{ headers: { 'content-encoding': 'gzip' } }, 415],
    ];
    for (const [attempt, status] of attempts) {
      const f = fixture(); const result = await f.handle(request(attempt));
      assert.equal(result.status, status); assert.deepEqual(f.calls, []); assertPrivate(result);
    }
  });

  test('unknown operations, unexpected authority envelopes and malformed UTF8/JSON never call policy or services', async () => {
    const bodies = [null, [], {}, { operation: 'unknown', input: defaultInput },
      { operation: 'read', input: [] }, { operation: 'read', input: null },
      { operation: 'read', input: defaultInput, actorUserId: 'forged-founder' },
      '{invalid private text', new Uint8Array([0xc3, 0x28])];
    for (const body of bodies) {
      const f = fixture(); const result = await f.handle(request({ body }));
      assert.equal(result.status, 400); assert.deepEqual(f.calls, []); assertPrivate(result);
    }
  });

  test('declared and actual excessive bodies are bounded before service dispatch', async () => {
    for (const length of ['-1', 'invalid', '999999999999999999999999999']) {
      const f = fixture(); const result = await f.handle(request({ headers: { 'content-length': length } }));
      assert.equal(result.status, 413); assert.deepEqual(f.calls, []);
    }
    // No Content-Length: the streamed byte count must independently enforce limits.
    const f = fixture();
    const result = await f.handle(request({ body: { operation: 'reply', input: { body: 'é'.repeat(250_000) } } }));
    assert.equal(result.status, 400); assert.deepEqual(f.calls, []); assertPrivate(result);
  });

  test('the envelope cap admits valid maximum-size replies after worst-case JSON escaping', async () => {
    const body = '\u0001'.repeat(32_768);
    assert.equal(new TextEncoder().encode(body).byteLength, 32_768);
    const f = fixture();
    const result = await f.handle(request({ body: { operation: 'reply', input: {
      taxFilingCaseId: 'synthetic-case', grantId: 'grant', clientRequestId: 'same-key', body,
    } } }));
    assert.equal(result.status, 200);
    assert.equal(f.calls.at(-1).input.body, body);
  });

  test('resource policy denials prevent delegation and native errors remain sanitized', async () => {
    for (const status of [400, 401, 403, 409, 429, 500]) {
      const nativeStatus = { 400: 'BAD_REQUEST', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN',
        409: 'CONFLICT', 429: 'TOO_MANY_REQUESTS', 500: 'INTERNAL_SERVER_ERROR' }[status];
      const f = fixture({ policy: async () => { throw new APIError(nativeStatus, {
        code: 'PRIVATE_NATIVE_DETAIL', message: 'private credentials SQL',
      }); } });
      const result = await f.handle(request());
      assert.equal(result.status, status);
      assert.deepEqual(f.calls.map((call) => call.type), ['policy']);
      const text = await result.text();
      assert.ok(!text.includes('PRIVATE') && !text.includes('credentials') && !text.includes('SQL'));
      assertPrivate(result);
    }
  });

  test('service failures never disclose native or unexpected exception text', async () => {
    for (const thrown of [new Error('private stack and SQL'), new APIError('FORBIDDEN', {
      code: 'PRIVATE_NATIVE_DETAIL', message: 'private credentials SQL',
    })]) {
      const f = fixture({ operation: async () => { throw thrown; } });
      const result = await f.handle(request());
      assert.equal(result.status, isAPIError(thrown) ? 403 : 500);
      const text = await result.text();
      assert.ok(!text.includes('PRIVATE') && !text.includes('private') && !text.includes('SQL'));
      assertPrivate(result);
    }
  });

  test('a canceled request cannot dispatch a body or operation', async () => {
    const controller = new AbortController(); controller.abort();
    const f = fixture();
    const result = await f.handle(request({ signal: controller.signal }));
    assert.equal(result.status, 400); assert.deepEqual(f.calls, []); assertPrivate(result);
  });

  test('a stalled streamed body is canceled after the bounded read deadline without service calls', async () => {
    let canceled = false;
    const f = fixture();
    const body = new ReadableStream({ cancel() { canceled = true; } });
    const req = new Request(origin + '/local/workspace', { method: 'POST', body, duplex: 'half',
      headers: { origin, host: '127.0.0.1:59000', 'content-type': 'application/json' },
    });
    const result = await f.handle(req);
    assert.equal(result.status, 400); assert.equal(canceled, true);
    assert.deepEqual(f.calls, []); assertPrivate(result);
  });
});

describe('List', async () => {
  const { AbortController, Headers, ReadableStream, Request, Uint8Array } = globalThis;
  const origin = 'http://localhost:59000';
  const sources = { 'list-handler': await compileSource('list-handler'), request: requestCompiled };
  function evaluate(source, require, timers = { setTimeout, clearTimeout }) {
    const loadedModule = { exports: {} };
    new Function('module', 'exports', 'require', 'setTimeout', 'clearTimeout', source)(
      loadedModule, loadedModule.exports, require, timers.setTimeout, timers.clearTimeout);
    return loadedModule.exports;
  }
  function fixture({ authorize, identify, service, expireBody = false } = {}) {
    const calls = [];
    const timers = [];
    const recheck = async () => {};
    const body = evaluate(sources.request, name => {
      assert.equal(name, 'server-only'); return {};
    }, { setTimeout(work, delay) {
      timers.push(delay);
      return setTimeout(work, expireBody ? 1 : delay);
    }, clearTimeout });
    const facade = evaluate(sources['list-handler'], name => {
      if (name === 'server-only') return {};
      if (name === 'better-auth/api') return { isAPIError };
      if (name === './request') return body;
      if (name === '../authentication/current-session') return { async resolveCurrentSession(headers) {
        calls.push({ edge: 'identity', cookie: headers.get('cookie') });
        await identify?.();
        return { userId: 'server-viewer', sessionId: 'private-session' };
      } };
      if (name === './case-lists') return { async listTaxFilingCases(headers, input, policy) {
        calls.push({ edge: 'service', cookie: headers.get('cookie'), input, policy });
        if (service) return service(input, policy);
        return { taxFilingCases: [{ id: 'synthetic-case', taxYear: 2026, revision: 2,
          workflowState: 'DRAFT', createdAt: '2026-11-08T01:00:00.000001Z' }], nextCursor: null };
      } };
      assert.fail(`Unexpected list handler dependency ${name}`);
    });
    const options = { origin, recheckResourceAccess: recheck, async assertResourceAccess(headers) {
      calls.push({ edge: 'staff', cookie: headers.get('cookie') });
      await authorize?.(headers);
    } };
    return { calls, timers, recheck, options, create: facade.createCaseListRequestHandler,
      handle: facade.createCaseListRequestHandler(options) };
  }
  function request({ method = 'POST', body = { scope: 'staff' }, headers: extra = {}, omit = [],
    url = origin + '/api/tax-filing-cases/inbox', signal } = {}) {
    const headers = new Headers({ host: new URL(url).host, origin, 'content-type': 'application/json',
      'sec-fetch-site': 'same-origin', cookie: 'native-session=opaque', ...extra });
    for (const name of omit) headers.delete(name);
    const input = typeof body === 'string' || body instanceof Uint8Array || body instanceof ReadableStream
      ? body : JSON.stringify(body);
    return new Request(url, { method, headers, signal,
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: input, ...(body instanceof ReadableStream ? { duplex: 'half' } : {}) }),
    });
  }
  function privateResponse(response) {
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('vary'), 'Cookie, Origin');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }

  test('list factory requires exact origin, a staff guard and a transaction access guard', () => {
    const { create, options } = fixture();
    for (const input of [undefined, null, 'not-a-function']) {
      assert.throws(() => create({ ...options, recheckResourceAccess: input }));
      assert.throws(() => create({ ...options, assertResourceAccess: input }));
    }
    for (const invalid of [origin + '/', origin + '/path', 'file:///tmp', origin + '?role=founder']) {
      assert.throws(() => create({ ...options, origin: invalid }));
    }
  });

  test('both internal list scopes use server identity and immutable policy with bounded cursor inputs', async () => {
    for (const scope of ['staff', 'manager']) {
      const f = fixture();
      const cursor = { createdAt: '2026-11-08T01:00:00.123456Z', id: 'b2222222-2222-4222-8222-222222222222' };
      const response = await f.handle(request({ body: { scope, cursor, limit: 25 } }));
      assert.equal(response.status, 200);
      const value = await response.json();
      assert.equal(value.viewerUserId, 'server-viewer');
      assert.equal(value.scope, scope);
      assert.equal(value.taxFilingCases.length, 1);
      assert.equal(value.nextCursor, null);
      assert.deepEqual(f.calls.map(call => call.edge), ['staff', 'identity', 'service']);
      assert.ok(f.calls.every(call => call.cookie === 'native-session=opaque'));
      assert.deepEqual(f.calls.at(-1).input, { scope, cursor, limit: 25 });
      assert.equal(f.calls.at(-1).policy.recheckResourceAccess, f.recheck);
      assert.equal(Object.isFrozen(f.calls.at(-1).policy), true);
      assert.doesNotMatch(JSON.stringify(value), /opaque|private-session/);
      privateResponse(response);
    }
  });

  test('later factory option mutation cannot switch staff or transaction guards', async () => {
    const f = fixture();
    f.options.recheckResourceAccess = async () => assert.fail('guard replaced');
    f.options.assertResourceAccess = async () => assert.fail('staff guard replaced');
    assert.equal((await f.handle(request())).status, 200);
    assert.equal(f.calls.at(-1).policy.recheckResourceAccess, f.recheck);
    assert.equal(f.calls[0].edge, 'staff');
  });

  test('client/default scopes, actor claims and unknown envelope fields never reach identity or lists', async () => {
    for (const body of [
      {}, { scope: 'client' }, { scope: 'admin' }, { scope: null }, { scope: ['staff'] },
      { scope: 'staff', actorUserId: 'forged' }, { scope: 'manager', viewerUserId: 'forged' },
      { scope: 'staff', role: 'founder' }, { scope: 'staff', input: {} },
      { scope: 'staff', operation: 'list' }, { scope: 'staff', now: 'forged-clock' },
    ]) {
      const f = fixture(); const response = await f.handle(request({ body }));
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { code: 'INVALID_REQUEST' });
      assert.deepEqual(f.calls, []);
      privateResponse(response);
    }
  });

  test('missing/foreign Origin, mismatched Host and cross-site requests fail before body consumption', async () => {
    for (const options of [
      { omit: ['origin'] }, { headers: { origin: 'null' } },
      { headers: { origin: 'https://foreign.invalid' } }, { headers: { host: 'foreign.invalid' } },
      { headers: { 'sec-fetch-site': 'cross-site' } }, { headers: { 'sec-fetch-site': 'none' } },
      { url: 'https://foreign.invalid/api/tax-filing-cases/inbox' },
    ]) {
      const f = fixture(); const input = request(options);
      const response = await f.handle(input);
      assert.equal(response.status, 403);
      assert.equal(input.bodyUsed, false);
      assert.deepEqual(f.calls, []);
      privateResponse(response);
    }
  });

  test('method, content type/encoding and claimed oversize are rejected before reading or staff work', async () => {
    for (const [options, status] of [
      [{ method: 'GET' }, 405], [{ method: 'DELETE' }, 405],
      [{ headers: { 'content-type': 'text/plain' } }, 415],
      [{ headers: { 'content-type': 'application/x-www-form-urlencoded' } }, 415],
      [{ headers: { 'content-encoding': 'gzip' } }, 415],
      [{ headers: { 'content-length': '4097' } }, 413],
      [{ headers: { 'content-length': '-1' } }, 413],
      [{ headers: { 'content-length': 'not-a-number' } }, 413],
    ]) {
      const f = fixture(); const input = request(options);
      const response = await f.handle(input);
      assert.equal(response.status, status);
      assert.equal(input.bodyUsed, false);
      assert.deepEqual(f.calls, []);
      privateResponse(response);
    }
  });

  test('JSON, object envelopes, raw UTF-8 and actual body bytes are bounded without Content-Length', async () => {
    for (const body of ['not-json', 'null', '[]', '42', '', new Uint8Array([0xc3, 0x28]),
      JSON.stringify({ scope: 'staff', padding: 'x'.repeat(4096) })]) {
      const f = fixture(); const response = await f.handle(request({ body }));
      assert.equal(response.status, 400);
      assert.deepEqual(f.calls, []);
      privateResponse(response);
    }
    let canceled = false;
    const body = new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(3000)); controller.enqueue(new Uint8Array(3000));
    }, cancel() { canceled = true; } });
    const f = fixture(); const response = await f.handle(request({ body }));
    assert.equal(response.status, 400);
    assert.equal(canceled, true);
    assert.deepEqual(f.calls, []);
  });

  test('slow streaming upload has a five-second deadline and cancels before identity work', async () => {
    let canceled = false;
    const body = new ReadableStream({ cancel() { canceled = true; } });
    const f = fixture({ expireBody: true });
    const response = await f.handle(request({ body }));
    assert.equal(response.status, 400);
    assert.deepEqual(f.timers, [5000], 'Only wall-clock waiting is accelerated; the saved deadline remains five seconds');
    assert.equal(canceled, true);
    assert.deepEqual(f.calls, []);
    privateResponse(response);
  });

  test('a pre-aborted request never runs identity, staff eligibility or list services', async () => {
    const abort = new AbortController(); abort.abort();
    const f = fixture(); const response = await f.handle(request({ signal: abort.signal }));
    assert.equal(response.status, 400);
    assert.deepEqual(f.calls, []);
    privateResponse(response);
  });

  test('staff, identity and list-service failures expose only fixed safe errors', async () => {
    for (const [error, status, code] of [
      [new APIError('BAD_REQUEST', { code: 'PRIVATE_INPUT' }), 400, 'INVALID_REQUEST'],
      [new APIError('UNAUTHORIZED', { code: 'PRIVATE_NATIVE' }), 401, 'UNAUTHORIZED'],
      [new APIError('FORBIDDEN', { message: 'private eligibility or grants' }), 403, 'FORBIDDEN'],
      [new APIError('CONFLICT', { code: 'PRIVATE_CURSOR' }), 409, 'CONFLICT'],
      [new APIError('TOO_MANY_REQUESTS', { code: 'PRIVATE_LIMITER' }), 429, 'INVALID_REQUEST'],
      [new Error('private SQL and credentials'), 500, 'UNAVAILABLE'],
    ]) for (const edge of ['authorize', 'identify', 'service']) {
      const f = fixture({ [edge]: async () => { throw error; } });
      const response = await f.handle(request());
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), { code });
      assert.equal(f.calls.length, edge === 'authorize' ? 1 : edge === 'identify' ? 2 : 3);
      privateResponse(response);
    }
  });
});

describe('Route entries', async () => {
  const app = fileURLToPath(new URL('../../', import.meta.url));
  const { AbortController, Headers, Request } = globalThis;
  const methods = ['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'];
  const caseId = 'b2222222-2222-4222-8222-222222222222';
  const profiles = {
    local: { origin: 'http://localhost:3000', transport: 'http://localhost:3000', environment: {
      NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: 'http://localhost:3000',
    }, forwarding: {} },
    ngrok: { origin: 'https://nondistortive-aleah-unsafely.ngrok-free.dev', transport: 'https://localhost:3000', environment: {
      NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: 'https://nondistortive-aleah-unsafely.ngrok-free.dev',
      JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: 'http://localhost:3000',
    }, forwarding: {
      'x-forwarded-host': 'nondistortive-aleah-unsafely.ngrok-free.dev', 'x-forwarded-proto': 'https',
      'x-forwarded-port': '3000', 'x-forwarded-for': '2001:db8::8',
    } },
    deployed: { origin: 'https://jambofinance.com', transport: 'http://0.0.0.0:3000', environment: {
      NODE_ENV: 'production', BETTER_AUTH_URL: 'https://jambofinance.com', HOSTNAME: '0.0.0.0', PORT: '3000',
    }, forwarding: {
      'x-forwarded-host': 'jambofinance.com', 'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
      'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8',
    } },
  };
  const filenames = [
    'src/configuration/authentication-access.ts',
    'src/server/tax-filing-cases/route-handler.ts',
    'src/server/tax-filing-cases/conversation-handler.ts',
    'src/server/tax-filing-cases/conversation-operations.ts',
    'src/server/tax-filing-cases/list-handler.ts',
    'src/server/tax-filing-cases/request.ts',
    'src/app/api/tax-filing-cases/workspace/route.ts',
    'src/app/api/tax-filing-cases/inbox/route.ts',
  ];
  const sources = Object.fromEntries(await Promise.all(filenames.map(async name => [name,
    ts.transpileModule(await readFile(path.join(app, name), 'utf8'), { compilerOptions }).outputText,
  ])));
  function evaluate(name, environment, require) {
    const loaded = { exports: {} };
    new Function('module', 'exports', 'process', 'require', sources[name])(
      loaded, loaded.exports, { env: environment }, require);
    return loaded.exports;
  }

  // Actual configuration, entries, dispatcher, HTTP handlers, body reader and
  // conversation facade execute. Only native identity, eligibility and DB services
  // are replaced. No real Auth instance, email, environment file or database opens.
  function fixture(profile = 'local', { environment = {}, authorize, service, importError, factoryError } = {}) {
    const configuration = { ...profiles[profile].environment, ...environment };
    for (const name of ['DATABASE_URL', 'BETTER_AUTH_SECRET', 'AWS_PROFILE', 'AWS_REGION']) {
      Object.defineProperty(configuration, name, { get() { return assert.fail(`${name} is not an admission input`); } });
    }
    const state = { imports: [], delivered: [], calls: [], policies: [] };
    const transaction = {};
    const binding = { userId: 'server-viewer', sessionId: 'private-session' };
    const check = async (tx, actor) => { state.policies.push({ tx, actor }); };
    const identity = { async resolveCurrentSession(headers) {
      state.calls.push({ name: 'resolveCurrentSession', cookie: headers.get('cookie') });
      return binding;
    } };
    const staff = { async assertCurrentSupportStaff(headers) {
      state.calls.push({ name: 'assertCurrentSupportStaff', cookie: headers.get('cookie') });
      await authorize?.(headers);
    } };
    const call = name => async (headers, input, policy) => {
      state.calls.push({ name, cookie: headers.get('cookie'), input });
      if (name === 'list') assert.equal(policy.recheckResourceAccess, check);
      else assert.equal(typeof policy.recheckResourceAccess, 'function');
      assert.equal(Object.isFrozen(policy), true);
      const checksBefore = state.policies.length;
      await policy.recheckResourceAccess(transaction, binding);
      // The conversation facade wraps the guard to capture its exact native
      // transaction actor. Delegation, connection and binding must still be exact.
      assert.deepEqual(state.policies.slice(checksBefore), [{ tx: transaction, actor: binding }]);
      return service ? service(name, input) : { saved: name };
    };
    const reader = evaluate('src/server/tax-filing-cases/request.ts', configuration, name => {
      assert.equal(name, 'server-only'); return {};
    });
    const operations = evaluate('src/server/tax-filing-cases/conversation-operations.ts', configuration, name => {
      if (name === 'server-only') return {};
      if (name === '../authentication/current-session') return identity;
      if (name === './conversations') return { readTaxFilingCaseConversation: call('read'), replyAsStaff: call('reply') };
      if (name === './support-team') return { readTaxFilingCaseSupportTeam: call('team'), listAssignableSupportStaff: call('staff') };
      if (name === './support-assignments') return { assignSupport: call('assign'), revokeSupport: call('revoke') };
      assert.fail(`Unexpected facade dependency ${name}`);
    });
    const common = name => {
      if (name === 'server-only') return {};
      if (name === 'better-auth/api') return { isAPIError };
      if (name === './request') return reader;
      if (name === './conversation-operations') return operations;
      if (name === '../authentication/current-session') return identity;
      if (name === './case-lists') return { listTaxFilingCases: call('list') };
      assert.fail(`Unexpected handler dependency ${name}`);
    };
    const conversation = evaluate('src/server/tax-filing-cases/conversation-handler.ts', configuration, common);
    const listing = evaluate('src/server/tax-filing-cases/list-handler.ts', configuration, common);
    const boundary = evaluate('src/configuration/authentication-access.ts', configuration, name => {
      assert.equal(name, 'node:net'); return { isIP };
    });
    const dispatcher = evaluate('src/server/tax-filing-cases/route-handler.ts', configuration, name => {
      if (name === 'server-only') return {};
      if (name === '@/configuration/authentication-access') return boundary;
      state.imports.push(name);
      if (importError) throw importError;
      if (name === '../staff-session/support-eligibility') return staff;
      if (name === './session-access') return { recheckTaxFilingCaseSessionAccess: check };
      const actual = name === './conversation-handler' ? conversation
        : name === './list-handler' ? listing : assert.fail(`Unexpected dispatcher dependency ${name}`);
      const factory = name === './conversation-handler' ? 'createCaseConversationRequestHandler' : 'createCaseListRequestHandler';
      return { [factory](options) {
        assert.equal(options.origin, profiles[profile].origin);
        assert.equal(options.assertResourceAccess, staff.assertCurrentSupportStaff);
        assert.equal(options.recheckResourceAccess, check);
        if (factoryError) throw factoryError;
        const handle = actual[factory](options);
        return request => { state.delivered.push(request); return handle(request); };
      } };
    });
    const entries = Object.fromEntries(['workspace', 'inbox'].map(name => [name,
      evaluate(`src/app/api/tax-filing-cases/${name}/route.ts`, configuration, dependency => {
        assert.equal(dependency, '@/server/tax-filing-cases/route-handler'); return dispatcher;
      }),
    ]));
    return { entries, state, transaction, binding };
  }
  function request(profile = 'local', resource = 'workspace', options = {}) {
    const p = profiles[profile];
    const method = options.method ?? 'POST';
    const headers = new Headers({ host: new URL(p.origin).host, origin: p.origin,
      'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
      cookie: 'synthetic-native-session=opaque', ...p.forwarding, ...options.headers });
    for (const name of options.omit ?? []) headers.delete(name);
    const body = options.body ?? (resource === 'inbox' ? { scope: 'staff' }
      : { operation: 'read', input: { taxFilingCaseId: caseId } });
    return new Request(p.transport + (options.pathname ?? `/api/tax-filing-cases/${resource}`), {
      method, headers, signal: options.signal,
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
  }
  function privateResponse(response) {
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
  for (const profile of Object.keys(profiles)) {
    test(`${profile}: mounted conversation entry delegates all six operations with the transaction guard`, async () => {
      for (const operation of ['read', 'team', 'staff', 'reply', 'assign', 'revoke']) {
        const f = fixture(profile);
        const input = { taxFilingCaseId: caseId, requestId: 'synthetic-request' };
        const response = await f.entries.workspace.POST(request(profile, 'workspace', { body: { operation, input } }));
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), operation === 'read'
          ? { viewerUserId: 'server-viewer', workspace: { saved: operation } }
          : { saved: operation, viewerUserId: 'server-viewer' });
        assert.deepEqual(f.state.policies, [{ tx: f.transaction, actor: f.binding }]);
        const calls = f.state.calls;
        assert.equal(calls[0].name, 'assertCurrentSupportStaff');
        assert.equal(calls.at(-1).name, operation);
        assert.deepEqual(calls.at(-1).input, input);
        assert.ok(calls.every(row => row.cookie === 'synthetic-native-session=opaque'));
        assert.equal(f.state.delivered[0].url, `${profiles[profile].origin}/api/tax-filing-cases/workspace`);
        assert.equal(f.entries.workspace.runtime, 'nodejs');
        assert.equal(f.entries.workspace.dynamic, 'force-dynamic');
        privateResponse(response);
      }
    });
    test(`${profile}: mounted list entry resolves its viewer and preserves explicit staff/manager scope`, async () => {
      for (const scope of ['staff', 'manager']) {
        const f = fixture(profile);
        const response = await f.entries.inbox.POST(request(profile, 'inbox', { body: { scope, limit: 25 } }));
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { viewerUserId: 'server-viewer', scope, saved: 'list' });
        assert.deepEqual(f.state.calls.map(row => row.name), ['assertCurrentSupportStaff', 'resolveCurrentSession', 'list']);
        assert.deepEqual(f.state.policies, [{ tx: f.transaction, actor: f.binding }]);
        assert.equal(f.entries.inbox.runtime, 'nodejs');
        assert.equal(f.entries.inbox.dynamic, 'force-dynamic');
        privateResponse(response);
      }
    });
    test(`${profile}: unsupported paths, queries, fragments and methods do no runtime work`, async () => {
      const paths = ['/api/tax-filing-cases/unknown', '/api/tax-filing-cases/workspace/',
        '/api/tax-filing-cases/workspace?role=founder', '/api/tax-filing-cases/inbox#private',
        '//foreign.invalid/api/tax-filing-cases/workspace'];
      for (const resource of ['workspace', 'inbox']) {
        const f = fixture(profile);
        for (const method of methods.filter(value => value !== 'POST')) {
          const input = request(profile, resource, { method });
          assert.equal((await f.entries[resource][method](input)).status, 404);
          assert.equal(input.bodyUsed, false);
        }
        for (const pathname of paths) {
          const input = request(profile, resource, { pathname });
          const response = await f.entries[resource].POST(input);
          assert.equal(response.status, 404);
          assert.equal(input.bodyUsed, false);
          privateResponse(response);
        }
        assert.deepEqual(f.state.imports, []);
        assert.deepEqual(f.state.calls, []);
      }
    });
    test(`${profile}: Host, Origin and Fetch Metadata failures close before imports or body reads`, async () => {
      for (const headers of [{ host: 'foreign.invalid' }, { origin: 'null' }, { origin: 'https://foreign.invalid' },
        { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'none' }]) {
        const f = fixture(profile);
        const input = request(profile, 'workspace', { headers });
        assert.equal((await f.entries.workspace.POST(input)).status, 404);
        assert.equal(input.bodyUsed, false);
        assert.deepEqual(f.state.imports, []);
      }
      const f = fixture(profile);
      const input = request(profile, 'inbox', { omit: ['origin'] });
      assert.equal((await f.entries.inbox.POST(input)).status, 404);
      assert.equal(input.bodyUsed, false);
      assert.deepEqual(f.state.imports, []);
    });
  }

  test('malformed forwarding is never converted to a valid case request', async () => {
    for (const [profile, values] of [
      ['local', [{ 'x-forwarded-for': '203.0.113.8' }, { 'x-forwarded-proto': 'https' }, { forwarded: 'host=localhost:3000' }]],
      ['ngrok', [{ 'x-forwarded-host': 'foreign.ngrok-free.dev' }, { 'x-forwarded-port': '443' },
        { 'x-forwarded-for': '127.0.0.1,2001:db8::8' }, { 'x-real-ip': '203.0.113.1' }]],
      ['deployed', [{ 'x-forwarded-host': 'www.jambofinance.com' }, { 'x-forwarded-port': '3000' },
        { 'x-forwarded-for': '203.0.113.8,203.0.113.9' }, { 'x-real-ip': '203.0.113.9' },
        { 'cf-connecting-ip': '203.0.113.8' }, { 'true-client-ip': '203.0.113.8' }]],
    ]) for (const headers of values) {
      const f = fixture(profile); const input = request(profile, 'workspace', { headers });
      assert.equal((await f.entries.workspace.POST(input)).status, 404);
      assert.equal(input.bodyUsed, false);
      assert.deepEqual(f.state.imports, []);
    }
  });

  test('invalid instance configuration stays closed without accessing private settings', async () => {
    for (const [profile, environment] of [
      ['local', { BETTER_AUTH_URL: undefined }], ['local', { JAMBO_LOCAL_AUTH_ENABLED: 'false' }],
      ['ngrok', { JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: undefined }], ['deployed', { PORT: 'invalid' }],
      ['deployed', { BETTER_AUTH_URL: 'http://jambofinance.com' }],
    ]) {
      const f = fixture(profile, { environment }); const input = request(profile);
      assert.equal((await f.entries.workspace.POST(input)).status, 404);
      assert.equal(input.bodyUsed, false);
      assert.deepEqual(f.state.imports, []);
    }
  });

  test('normalization retains cookies, JSON bodies and linked abort without serializing credentials', async () => {
    for (const profile of ['ngrok', 'deployed']) {
      const abort = new AbortController(); const f = fixture(profile);
      const input = request(profile, 'workspace', { signal: abort.signal,
        body: { operation: 'revoke', input: { taxFilingCaseId: caseId, reason: 'Synthetic reason' } } });
      const original = input.url;
      const response = await f.entries.workspace.POST(input);
      assert.equal(response.status, 200);
      assert.equal(input.url, original);
      assert.equal(f.state.delivered[0].signal.aborted, false);
      abort.abort();
      assert.equal(f.state.delivered[0].signal.aborted, true);
      assert.equal(f.state.calls.at(-1).input.reason, 'Synthetic reason');
      assert.doesNotMatch(JSON.stringify(await response.json()), /opaque|private-session|cookie/);
    }
  });

  test('native and service errors keep safe fixed responses on both case surfaces', async () => {
    for (const resource of ['workspace', 'inbox']) for (const [error, status, code] of [
      [new APIError('UNAUTHORIZED', { code: 'PRIVATE_IDENTITY' }), 401, 'UNAUTHORIZED'],
      [new APIError('FORBIDDEN', { message: 'private grants' }), 403, 'FORBIDDEN'],
      [new APIError('CONFLICT', { code: 'PRIVATE_REVISION' }), 409, 'CONFLICT'],
      [new Error('private SQL and credentials'), 500, 'UNAVAILABLE'],
    ]) for (const edge of ['authorize', 'service']) {
      const f = fixture('deployed', { [edge]: async () => { throw error; } });
      const response = await f.entries[resource].POST(request('deployed', resource));
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), { code });
      privateResponse(response);
    }
  });

  test('lazy imports and factory initialization failures return fixed unavailable errors', async () => {
    for (const option of ['importError', 'factoryError']) {
      const f = fixture('deployed', { [option]: new Error('private secret in initialization') });
      const response = await f.entries.workspace.POST(request('deployed'));
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { code: 'UNAVAILABLE' });
      privateResponse(response);
      assert.deepEqual(f.state.calls, []);
    }
  });

  test('actual mounted handlers reject malformed envelopes before identity or services', async () => {
    for (const resource of ['workspace', 'inbox']) for (const [options, status] of [
      [{ body: 'not-json' }, 400], [{ body: '[]' }, 400],
      [{ headers: { 'content-type': 'text/plain' } }, 415],
      [{ headers: { 'content-encoding': 'gzip' } }, 415],
      [{ headers: { 'content-length': '204801' } }, 413],
      [{ body: resource === 'workspace' ? { operation: 'read', input: {}, actorUserId: 'forged' }
        : { scope: 'staff', actorUserId: 'forged' } }, 400],
    ]) {
      const f = fixture(); const response = await f.entries[resource].POST(request('local', resource, options));
      assert.equal(response.status, status);
      assert.deepEqual(f.state.calls, []);
      privateResponse(response);
    }
  });
});

describe('Operations', async () => {
  const compiled = await compileSource('conversation-operations');
  const { AbortController, AbortSignal, Headers } = globalThis;
  const operations = ['read', 'team', 'staff', 'reply', 'assign', 'revoke'];
  function fixture(work, policy = {}) {
    const compiledModule = { exports: {} };
    const service = async (headers, input, requestPolicy) => work(headers, input, requestPolicy);
    const dependencies = {
      'server-only': {},
      './conversations': { readTaxFilingCaseConversation: service, replyAsStaff: service },
      './support-team': { readTaxFilingCaseSupportTeam: service, listAssignableSupportStaff: service },
      './support-assignments': { assignSupport: service, revokeSupport: service },
    };
    new Function('module', 'exports', 'require', compiled)(compiledModule, compiledModule.exports, name => {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
      return dependencies[name];
    });
    const headers = new Headers({ cookie: 'synthetic-founder' });
    return { headers, port: compiledModule.exports.createCaseConversationOperations(headers, policy) };
  }
  const signal = () => new AbortController().signal;

  test('every operation binds its response to the actor checked on the service transaction', async () => {
    for (const operation of operations) {
      const transaction = {}, binding = { userId: 'transaction-actor', sessionId: 'synthetic-session' };
      const seen = [];
      const f = fixture(async (headers, _input, policy) => {
        assert.equal(headers.get('cookie'), 'synthetic-founder');
        await policy.recheckResourceAccess(transaction, binding);
        await policy.recheckResourceAccess(transaction, binding);
        return { retained: 'service-result' };
      }, { async recheckResourceAccess(tx, actor) { seen.push([tx, actor]); } });
      f.headers.set('cookie', 'later-unrelated-account');
      const response = await f.port[operation]({}, signal());
      assert.equal(response.viewerUserId, binding.userId);
      assert.deepEqual(seen, [[transaction, binding], [transaction, binding]]);
      assert.deepEqual(operation === 'read' ? response.workspace : { retained: response.retained }, { retained: 'service-result' });
      assert.ok(!JSON.stringify(response).includes('synthetic-founder'));
    }
  });

  test('viewer capture also runs without an additional host policy and fails closed if a service omits its guard', async () => {
    const f = fixture(async (_headers, _input, policy) => {
      await policy.recheckResourceAccess({}, { userId: 'native-actor' });
      return { saved: true };
    });
    assert.equal((await f.port.reply({}, signal())).viewerUserId, 'native-actor');
    const unguarded = fixture(async () => ({ saved: true }));
    await assert.rejects(unguarded.port.reply({}, signal()), /did not establish its viewer/);
  });

  test('overlapping operations keep independent transaction viewer captures', async () => {
    let releaseFirst;
    const firstGate = new Promise(resolve => { releaseFirst = resolve; });
    const f = fixture(async (_headers, input, policy) => {
      await policy.recheckResourceAccess({}, { userId: input.syntheticViewer });
      if (input.syntheticViewer === 'first-actor') await firstGate;
      return { saved: true };
    });
    const first = f.port.assign({ syntheticViewer: 'first-actor' }, signal());
    const second = await f.port.assign({ syntheticViewer: 'second-actor' }, signal());
    releaseFirst();
    assert.equal((await first).viewerUserId, 'first-actor');
    assert.equal(second.viewerUserId, 'second-actor');
  });

  test('denied host policy and pre-aborted operations produce no successful response', async () => {
    let calls = 0;
    const denial = Object.assign(new Error('Synthetic policy denial'), { statusCode: 403 });
    const f = fixture(async (_headers, _input, policy) => {
      calls++;
      await policy.recheckResourceAccess({}, { userId: 'native-actor' });
      return { saved: true };
    }, { async recheckResourceAccess() { throw denial; } });
    for (const operation of operations) await assert.rejects(f.port[operation]({}, signal()), error => error === denial);
    const count = calls;
    for (const operation of operations) await assert.rejects(f.port[operation]({}, AbortSignal.abort()), { name: 'AbortError' });
    assert.equal(calls, count);
  });
});

describe('Client conversation', async () => {
  const { loadClientConversationHandler } = await import('../database/client-case-conversation-runtime.mjs');
  const { APIError } = require('better-auth/api');
  const { Headers, Request } = globalThis;
  const origin = 'https://client-case.example.test';
  const path = '/api/tax-filing-cases/conversation';
  function request(payload = { operation: 'read', input: {} }, options = {}) {
    return new Request(origin + (options.path ?? path), {
      method: options.method ?? 'POST',
      headers: { host: new URL(origin).host, origin, 'sec-fetch-site': 'same-origin',
        'content-type': 'application/json', ...options.headers },
      ...((options.method ?? 'POST') !== 'GET' ? { body: options.body ?? JSON.stringify(payload) } : {}),
    });
  }
  async function fixture() {
    const calls = [];
    const create = await loadClientConversationHandler({
      async readClientCaseConversation(headers, input) {
        calls.push({ operation: 'read', headers: new Headers(headers), input });
        return { viewerUserId: 'native-user', viewerSessionId: 'native-session', workspace: { messages: [] } };
      },
      async replyToClientCaseConversation(headers, input) {
        calls.push({ operation: 'reply', headers: new Headers(headers), input });
        return { viewerUserId: 'native-user', viewerSessionId: 'native-session', message: { id: 'saved' } };
      },
    });
    return { create, calls, handle: create({ origin }) };
  }
  function privateResponse(response) {
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }

  test('client conversation transport dispatches only read/reply with copied private headers', async () => {
    const { handle, calls } = await fixture();
    for (const operation of ['read', 'reply']) {
      const input = { taxFilingCaseId: 'case', expectedViewerUserId: 'native-user', expectedViewerSessionId: 'native-session' };
      const response = await handle(request({ operation, input }, { headers: { cookie: 'synthetic-private-cookie' } }));
      assert.equal(response.status, 200); privateResponse(response);
      const result = await response.json();
      assert.equal(result.viewerUserId, 'native-user'); assert.equal(result.viewerSessionId, 'native-session');
      assert.ok(!JSON.stringify(result).includes('synthetic-private-cookie'));
      assert.equal(calls.at(-1).headers.get('cookie'), 'synthetic-private-cookie');
      assert.deepEqual(calls.at(-1).input, input);
    }
    assert.deepEqual(calls.map(value => value.operation), ['read', 'reply']);
  });

  test('client conversation transport refuses authority modes, malformed envelopes and origin bypasses before service dispatch', async () => {
    const { handle, calls } = await fixture();
    for (const [payload, options, status] of [
      [{ operation: 'assign', input: {} }, {}, 400],
      [{ operation: 'team', input: {} }, {}, 400],
      [{ operation: 'read', input: {}, viewerUserId: 'forged' }, {}, 400],
      [{ operation: 'read', input: [] }, {}, 400],
      [{ operation: 'read' }, {}, 400],
      [null, {}, 400],
      [{ operation: 'read', input: {} }, { headers: { origin: 'https://other.example.test' } }, 403],
      [{ operation: 'read', input: {} }, { headers: { host: 'other.example.test' } }, 403],
      [{ operation: 'read', input: {} }, { headers: { 'sec-fetch-site': 'same-site' } }, 403],
      [{ operation: 'read', input: {} }, { path: `${path}?mode=staff` }, 400],
      [{ operation: 'read', input: {} }, { path: '/api/tax-filing-cases/workspace' }, 404],
      [{ operation: 'read', input: {} }, { method: 'PUT' }, 405],
      [{ operation: 'read', input: {} }, { headers: { 'content-type': 'text/plain' } }, 415],
      [{ operation: 'read', input: {} }, { headers: { 'content-encoding': 'gzip' } }, 415],
      [{ operation: 'read', input: {} }, { headers: { 'content-length': '204801' } }, 413],
      [{ operation: 'read', input: {} }, { headers: { 'content-length': '-1' } }, 413],
      [{ operation: 'read', input: {} }, { body: '{' }, 400],
      [{ operation: 'read', input: {} }, { body: ' '.repeat(204801) }, 400],
    ]) {
      const response = await handle(request(payload, options));
      assert.equal(response.status, status); privateResponse(response);
    }
    assert.equal(calls.length, 0);
  });

  test('client conversation transport sanitizes session, permission, retry and internal failures', async () => {
    for (const [error, status, code] of [
      [new APIError('UNAUTHORIZED', { code: 'PRIVATE_SESSION_FACT' }), 401, 'UNAUTHORIZED'],
      [new APIError('FORBIDDEN', { code: 'PRIVATE_CASE_FACT' }), 403, 'FORBIDDEN'],
      [new APIError('FORBIDDEN', { code: 'SESSION_LOCKED' }), 403, 'FORBIDDEN'],
      [new APIError('FORBIDDEN', { code: 'TAX_FILING_CASE_ACCESS_DENIED', message: 'private case details' }), 403, 'TAX_FILING_CASE_ACCESS_DENIED'],
      [new APIError('CONFLICT', { code: 'REQUEST_KEY_REUSED' }), 409, 'CONFLICT'],
      [new APIError('TOO_MANY_REQUESTS', { code: 'PRIVATE_RATE_FACT' }), 429, 'INVALID_REQUEST'],
      [new Error('private SQL / token / body'), 503, 'UNAVAILABLE'],
    ]) {
      const create = await loadClientConversationHandler({ readClientCaseConversation: async () => { throw error; },
        replyToClientCaseConversation: async () => { throw error; } });
      const response = await create({ origin })(request());
      assert.equal(response.status, status); privateResponse(response);
      assert.deepEqual(await response.json(), { code });
      if (code === 'TAX_FILING_CASE_ACCESS_DENIED') {
        const reply = await create({ origin })(request({ operation: 'reply', input: {} }));
        assert.equal(reply.status, 403); privateResponse(reply);
        assert.deepEqual(await reply.json(), { code: 'FORBIDDEN' });
      }
    }
  });

  test('client conversation handler requires an exact origin', async () => {
    const { create } = await fixture();
    for (const value of [`${origin}/`, 'https://name:password@client-case.example.test', 'ftp://client-case.example.test']) {
      assert.throws(() => create({ origin: value }));
    }
  });
});
