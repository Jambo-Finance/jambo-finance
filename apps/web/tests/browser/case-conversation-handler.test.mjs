import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { pathToFileURL, URL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const { APIError, isAPIError } = await import(pathToFileURL(require.resolve('better-auth/api')));
const source = await readFile(new URL('../../src/server/tax-filing-cases/conversation-handler.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;
const { AbortController, Headers, ReadableStream, Request, Response, TextDecoder, TextEncoder,
  Uint8Array, clearTimeout, setTimeout } = globalThis;
const requestSource = await readFile(new URL('../../src/server/tax-filing-cases/request.ts', import.meta.url), 'utf8');
const requestCompiled = ts.transpileModule(requestSource, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;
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
