import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import console from 'node:console';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Real source, SQL construction and transaction scoping; simulated pg-wire
// results only. A recording pool distinguishes scoped clients from default
// connection queries. No database, migrations or network connections are used.
const { Headers, Request, URL, structuredClone } = globalThis;
const directory = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(directory, '../..');
const require = createRequire(path.join(app, 'package.json'));
const kitRequire = createRequire(await fs.realpath(path.join(app, 'node_modules/drizzle-kit/bin.cjs')));
const { build } = kitRequire('esbuild');
const { drizzle } = require('drizzle-orm/node-postgres');
const { eq, inArray } = require('drizzle-orm');
const apiUrl = pathToFileURL(require.resolve('better-auth/api')).href;
const api = await import(apiUrl);
let networkAttempts = 0;
const blockNetwork = () => {
  networkAttempts++;
  throw new Error('Network is forbidden in offline group-logout checks');
};
globalThis.fetch = blockNetwork;
for (const name of ['node:net', 'node:tls', 'node:http', 'node:https', 'node:dgram']) {
  const builtin = require(name);
  for (const method of ['connect', 'createConnection', 'createServer', 'request', 'get', 'createSocket']) {
    if (typeof builtin[method] === 'function') builtin[method] = blockNetwork;
  }
}
require('node:net').Socket.prototype.connect = blockNetwork;

const authDirectory = path.join(app, 'src/server-adapters/authentication');
const sourceFiles = ['logout.ts', 'transactions.ts', 'session-references.ts'];
const sourceHashes = async () => Object.fromEntries(await Promise.all(sourceFiles.map(async (file) => [file, createHash('sha256').update(await fs.readFile(path.join(authDirectory, file))).digest('hex')])));
const beforeHashes = await sourceHashes();
const globalKey = '__offlineGroupLogoutNative';
async function loadSource(actualMiddleware = false) {
  const output = await build({
    stdin: {
      contents: "export { confirmLogout } from './logout'; export { createAuthenticationTransactions } from './transactions'; export { session } from '../../database/authentication';",
      sourcefile: 'group-logout-offline-entry.ts', loader: 'ts', resolveDir: authDirectory,
    },
    bundle: true, write: false, format: 'esm', platform: 'node', target: 'node24', logLevel: 'silent',
    plugins: [{ name: 'offline-logout-boundary', setup(builder) {
      builder.onResolve({ filter: /^server-only$/ }, () => ({ path: 'server-only', namespace: 'offline' }));
      builder.onResolve({ filter: /^better-auth\/api$/ }, () => ({ path: 'auth-api', namespace: 'offline' }));
      builder.onLoad({ filter: /.*/, namespace: 'offline' }, ({ path: name }) => ({
        contents: name === 'server-only' ? '' : actualMiddleware
          ? `export { APIError, isAPIError, createAuthMiddleware, signOut } from ${JSON.stringify(apiUrl)};`
          : `import { signOut as original } from ${JSON.stringify(apiUrl)};
             export { APIError, isAPIError } from ${JSON.stringify(apiUrl)};
             export const createAuthMiddleware = handler => input => handler({ ...input, getSignedCookie: async () => input.context.offlineSignedToken });
             export const signOut = Object.assign(input => globalThis.${globalKey}(input), { path: original.path, options: original.options });`,
        loader: 'js',
      }));
      builder.onResolve({ filter: /^[^./]/ }, ({ path: name, importer, namespace }) => {
        if (namespace === 'offline' || name.startsWith('node:') || name.startsWith('file:')) return undefined;
        return { path: pathToFileURL(createRequire(importer || path.join(app, 'package.json')).resolve(name)).href, external: true };
      });
      builder.onResolve({ filter: /^file:/ }, ({ path: name }) => ({ path: name, external: true }));
    } }],
  });
  return import(`data:text/javascript;base64,${Buffer.from(output.outputFiles[0].contents).toString('base64')}`);
}
const loadedSource = await loadSource();
const clock = new Date('2026-11-07T18:00:00.000Z');
const groupA = 'bc5ea458-23f1-4dc6-91a4-912734db8661';
const groupB = 'c7d838d0-e218-4b77-a95d-0c8add712bde';
const tokenHash = (token) => createHash('sha256').update(token).digest('hex');
const snake = (name) => name.replace(/_([a-z])/g, (_, char) => char.toUpperCase());
const cases = [];

function fixture(source = loadedSource) {
  const state = {
    tables: { user: [{ id: 'account-fixture' }, { id: 'other-account' }], session: [], session_reference: [] },
    queries: [], clients: new Map(), nextClient: 0, nativeCalls: 0, deleteCalls: [], logs: [],
    checkedAt: new Date(clock), queryFault: null, beforeLock: null,
    commitFailure: null, nativeResponse: null, providerUrl: null, beforeCommit: null,
    skipAdditionalDeletion: false,
  };
  const selectedTables = (client) => client?.tables ?? state.tables;
  function cell(row, identifier, defaultTable) {
    const names = [...identifier.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    const table = names.length > 1 ? names[0] : defaultTable;
    return row[table]?.[snake(names.at(-1))] ?? null;
  }
  function rowsFor(sql, tables) {
    const table = sql.match(/\bfrom "([^"]+)"/i)?.[1];
    let rows = (tables[table] ?? []).map((record) => ({ [table]: record }));
    const join = sql.match(/\b(left|inner) join "([^"]+)"/i);
    if (join) {
      const [, kind, joined] = join;
      rows = rows.flatMap((row) => {
        const matches = (tables[joined] ?? []).filter((other) => table === 'session_reference'
          ? other.id === row.session_reference.nativeSessionId
          : other.nativeSessionId === row.session.id);
        return matches.length ? matches.map((other) => ({ ...row, [joined]: other })) : kind.toLowerCase() === 'left' ? [{ ...row, [joined]: null }] : [];
      });
    }
    return { table, rows };
  }
  function filterRows(rows, sql, values, table) {
    const where = sql.split(/\bwhere\b/i)[1]?.split(/\b(?:limit|order by|for update|for share)\b/i)[0] ?? '';
    const equalities = [...where.matchAll(/((?:"[^"]+"\.)?"[^"]+") = \$(\d+)/g)];
    const lists = [...where.matchAll(/((?:"[^"]+"\.)?"[^"]+") in \(([^)]+)\)/gi)];
    const required = [...where.matchAll(/((?:"[^"]+"\.)?"[^"]+") is not null/gi)];
    return rows.filter((row) => equalities.every(([, identifier, index]) => cell(row, identifier, table) === values[Number(index) - 1])
      && lists.every(([, identifier, placeholders]) => [...placeholders.matchAll(/\$(\d+)/g)].some(([, index]) => cell(row, identifier, table) === values[Number(index) - 1]))
      && required.every(([, identifier]) => cell(row, identifier, table) !== null));
  }
  async function execute(query, values, client) {
    const sql = typeof query === 'string' ? query : query.text;
    const connectionId = client?.id ?? 0;
    const observed = { sql, values: structuredClone(values), connectionId, transaction: Boolean(client?.tables) };
    state.queries.push(observed);
    const result = (rows = []) => ({ rows, rowCount: rows.length });
    if (/^begin\b/i.test(sql)) {
      assert(client && !client.tables);
      client.tables = structuredClone(state.tables);
      client.poisoned = false;
      return result();
    }
    if (/^rollback\b/i.test(sql)) {
      client.tables = null;
      client.poisoned = false;
      return result();
    }
    if (/^commit\b/i.test(sql)) {
      await state.beforeCommit?.();
      if (state.commitFailure === 'before') {
        state.commitFailure = null;
        throw new Error('Synthetic COMMIT failure MUST-NOT-LEAK');
      }
      assert(!client.poisoned, 'An aborted transaction must never reach successful commit');
      state.tables = client.tables;
      client.tables = null;
      if (state.commitFailure === 'after') {
        state.commitFailure = null;
        throw new Error('Synthetic lost COMMIT acknowledgement MUST-NOT-LEAK');
      }
      return result();
    }
    if (client?.poisoned) throw Object.assign(new Error('Synthetic aborted transaction MUST-NOT-LEAK'), { code: '25P02' });
    if (state.queryFault) {
      const fault = await state.queryFault(observed);
      if (fault) {
        if (fault.poison && client) client.poisoned = true;
        throw new Error('Synthetic query/token details MUST-NOT-LEAK');
      }
    }
    const tables = selectedTables(client);
    if (/^select .*clock_timestamp\(\)/i.test(sql)) return result([[state.checkedAt.toISOString()]]);
    if (/^select /i.test(sql)) {
      if (/for no key update/i.test(sql)) await state.beforeLock?.();
      const { table, rows } = rowsFor(sql, tables);
      const selected = filterRows(rows, sql, values, table);
      const fields = sql.slice('select '.length, sql.search(/\bfrom\b/i)).trim().split(',').map((part) => part.trim());
      const limited = /\blimit\b/i.test(sql) ? selected.slice(0, Number(values.at(-1))) : selected;
      return result(limited.map((row) => fields.map((field) => {
        const value = cell(row, field, table);
        return value instanceof Date ? value.toISOString() : value;
      })));
    }
    if (/^delete from "session"/i.test(sql)) {
      const matches = filterRows(tables.session.map((record) => ({ session: record })), sql, values, 'session').map((row) => row.session);
      tables.session = tables.session.filter((record) => !matches.includes(record));
      return result(matches.map((record) => [record.id]));
    }
    throw new Error(`Unexpected offline SQL: ${sql}`);
  }
  class RecordingPool {
    query(query, values = []) { return execute(query, values, null); }
    async connect() {
      const client = { id: ++state.nextClient, tables: null, poisoned: false };
      state.clients.set(client.id, client);
      return { query: (query, values = []) => execute(query, values, client), release() {} };
    }
  }
  const database = drizzle({ client: new RecordingPool() });
  const { authenticationDatabase, runAuthenticationTransaction } = source.createAuthenticationTransactions(database);
  const nativeHelpers = {
    async findSession(token) {
      const [record] = await authenticationDatabase.select().from(source.session).where(eq(source.session.token, token));
      return record ? { session: record, user: { id: record.userId } } : null;
    },
    async deleteSession(token) {
      state.deleteCalls.push([token]);
      await authenticationDatabase.delete(source.session).where(eq(source.session.token, token));
    },
    async deleteSessions(tokens) {
      assert(Array.isArray(tokens), 'Group helper must receive an exact token list');
      state.deleteCalls.push([...tokens]);
      if (state.skipAdditionalDeletion) return;
      await authenticationDatabase.delete(source.session).where(inArray(source.session.token, tokens));
    },
    findAccounts: async () => [],
  };
  const context = {
    offlineSignedToken: null, authCookies: { sessionToken: { name: 'offline-session-cookie' } },
    secret: 'offline-group-logout-signing-secret', internalAdapter: nativeHelpers,
    logger: { error: (...args) => state.logs.push(args) }, responseHeaders: undefined, returned: undefined,
  };
  globalThis[globalKey] = async (input) => {
    state.nativeCalls++;
    const token = input.context.offlineSignedToken;
    if (token) {
      try { await input.context.internalAdapter.findSession(token); }
      catch (error) { input.context.logger.error('Native lookup failed', error); }
      try { await input.context.internalAdapter.deleteSession(token); }
      catch (error) { input.context.logger.error('Native deletion failed', error); }
    }
    const headers = new Headers({ 'set-cookie': 'offline-session-cookie=; Max-Age=0' });
    if (state.providerUrl) headers.set('location', state.providerUrl);
    input.context.responseHeaders = headers;
    context.responseHeaders = headers;
    return { headers, response: state.nativeResponse ?? { success: true, ...(state.providerUrl && { redirect: true, url: state.providerUrl }) } };
  };
  const plugin = source.confirmLogout(database, runAuthenticationTransaction);
  const endpoint = plugin.endpoints.signOut;
  function addSession({ id, token, group = groupA, userId = 'account-fixture', expiresAt = new Date(clock.getTime() + 60_000), reference = true } = {}) {
    const record = { id, token, userId, expiresAt, createdAt: new Date(clock), updatedAt: new Date(clock), factorMethod: null, factorVerifiedAt: null, ipAddress: '', userAgent: '' };
    state.tables.session.push(record);
    if (reference) state.tables.session_reference.push({ tokenFingerprint: tokenHash(token), nativeSessionId: id, userId, signInId: group, retainUntil: new Date(clock.getTime() + 17 * 60 * 60 * 1_000) });
    return record;
  }
  const presented = addSession({ id: 'parent-session', token: 'synthetic-presented-token' });
  const descendant = addSession({ id: 'descendant-session', token: 'synthetic-descendant-token' });
  const independent = addSession({ id: 'independent-session', token: 'synthetic-independent-token', group: groupB });
  const other = addSession({ id: 'other-account-session', token: 'synthetic-other-token', userId: 'other-account' });
  async function signOut(token = presented.token, options = {}) {
    context.offlineSignedToken = token;
    context.responseHeaders = undefined;
    context.returned = undefined;
    return endpoint({ context, headers: new Headers(), body: {}, asResponse: false, returnHeaders: true, returnStatus: true, ...options });
  }
  return { state, context, plugin, signOut, presented, descendant, independent, other, database, nativeHelpers, runAuthenticationTransaction };
}

async function check(name, work) {
  await work();
  cases.push({ name, passed: true });
}
async function unconfirmed(value, work) {
  await assert.rejects(work, (error) => {
    assert(api.isAPIError(error));
    assert.equal(error.statusCode, 503);
    assert.equal(error.body.code, 'LOGOUT_NOT_CONFIRMED');
    assert.equal(JSON.stringify(error.body).includes('MUST-NOT-LEAK'), false);
    for (const token of [value.presented.token, value.descendant.token]) assert.equal(JSON.stringify(error.body).includes(token), false);
    assert.equal(Object.hasOwn(error, 'cause'), false);
    return true;
  });
  assert.equal(value.context.responseHeaders?.get('set-cookie') ?? null, null);
  assert.equal(value.context.responseHeaders?.get('location') ?? null, null);
  assert.equal(value.context.returned, undefined);
}
function groupAbsent(value) {
  assert.equal(value.state.tables.session.some((row) => [value.presented.id, value.descendant.id].includes(row.id)), false);
  assert(value.state.tables.session.some((row) => row.id === value.independent.id));
  assert(value.state.tables.session.some((row) => row.id === value.other.id));
}

await check('logout removes the presented session and its descendants while preserving independent groups and accounts', async () => {
  const value = fixture();
  const beforeReferences = structuredClone(value.state.tables.session_reference);
  let returned = false;
  value.state.beforeCommit = () => {
    assert.equal(returned, false, 'Success must not be returned before commit');
    assert(value.state.tables.session.some((row) => row.id === value.presented.id), 'Simulated permanent rows are not replaced until commit');
  };
  const result = await value.signOut();
  returned = true;
  assert.equal(result.response.success, true);
  assert(result.headers.get('set-cookie')?.includes('Max-Age=0'));
  groupAbsent(value);
  assert.deepEqual(value.state.tables.session_reference, beforeReferences);
  assert.equal(value.state.nativeCalls, 1);
  assert.deepEqual(value.state.deleteCalls, [[value.presented.token], [value.descendant.token]]);
  const lockIndex = value.state.queries.findIndex(({ sql }) => /for no key update/i.test(sql));
  const rereadIndex = value.state.queries.findIndex(({ sql }, index) => index > lockIndex && /from "session_reference"/i.test(sql) && !/join/i.test(sql));
  const deleteIndex = value.state.queries.findIndex(({ sql }) => /^delete from /i.test(sql));
  assert(lockIndex > 0 && rereadIndex > lockIndex && deleteIndex > rereadIndex);
  const scoped = value.state.queries.slice(lockIndex).filter(({ sql }) => !/^rollback$/i.test(sql));
  assert(scoped.every(({ connectionId }) => connectionId > 0));
  assert.equal(new Set(scoped.map(({ connectionId }) => connectionId)).size, 1, 'Group reads/native helpers/confirmation/commit must share one checked-out client');
  const memberReads = scoped.filter(({ sql }) => /inner join "session"/i.test(sql));
  assert.equal(memberReads.length, 2);
  assert(memberReads.every(({ sql }) => /order by "session"\."id" asc for update of "session"/i.test(sql)));
});

await check('a retired presented token still revokes descendants and remains retryable through its retained reference', async () => {
  const value = fixture();
  value.state.tables.session = value.state.tables.session.filter((row) => row.id !== value.presented.id);
  const before = structuredClone(value.state.tables.session_reference);
  assert.equal((await value.signOut()).response.success, true);
  groupAbsent(value);
  assert.equal((await value.signOut()).response.success, true);
  assert.deepEqual(value.state.tables.session_reference, before);
});

await check('expired native members and aliases retained after cleanup eligibility are still revoked', async () => {
  const value = fixture();
  for (const row of value.state.tables.session) {
    if ([value.presented.id, value.descendant.id].includes(row.id)) row.expiresAt = new Date(clock.getTime() - 60_000);
  }
  for (const reference of value.state.tables.session_reference) {
    if (reference.signInId === groupA && reference.userId === 'account-fixture') reference.retainUntil = new Date(clock.getTime() - 1_000);
  }
  assert.equal((await value.signOut()).response.success, true);
  groupAbsent(value);
  assert(value.state.queries.every(({ sql }) => !/clock_timestamp|expires_at.*[><]|retain_until.*[><]/i.test(sql)), 'Cleanup eligibility and live-session filtering must not replace complete revocation');
});

await check('unknown valid signed tokens and malformed references fail before native logout or group deletion', async () => {
  for (const scenario of ['unknown', 'no-native-id', 'no-owner', 'no-group', 'invalid-retention']) {
    const value = fixture();
    const reference = value.state.tables.session_reference[0];
    if (scenario === 'unknown') reference.tokenFingerprint = tokenHash('different-token');
    if (scenario === 'no-native-id') reference.nativeSessionId = ' ';
    if (scenario === 'no-owner') reference.userId = '';
    if (scenario === 'no-group') reference.signInId = '';
    if (scenario === 'invalid-retention') reference.retainUntil = new Date(NaN);
    const before = structuredClone(value.state.tables);
    await unconfirmed(value, () => value.signOut());
    assert.deepEqual(value.state.tables, before);
    assert.equal(value.state.nativeCalls, 0);
  }
});

await check('a missing account or changed reference after the account lock cannot change groups', async () => {
  for (const scenario of ['missing-account', 'changed-group', 'changed-native-id', 'changed-retention', 'removed-reference']) {
    const value = fixture();
    if (scenario === 'missing-account') value.state.tables.user = [];
    else value.state.beforeLock = () => {
      const active = [...value.state.clients.values()].find((client) => client.tables);
      const target = active.tables.session_reference[0];
      if (scenario === 'changed-group') target.signInId = groupB;
      if (scenario === 'changed-native-id') target.nativeSessionId = value.independent.id;
      if (scenario === 'changed-retention') target.retainUntil = new Date(target.retainUntil.getTime() + 1);
      if (scenario === 'removed-reference') active.tables.session_reference.shift();
    };
    await unconfirmed(value, () => value.signOut());
    assert.equal(value.state.nativeCalls, 0);
    assert.equal(value.state.deleteCalls.length, 0);
    assert(value.state.tables.session.some((row) => row.id === value.presented.id));
  }
});

await check('presented native identity and group member owner/fingerprint mismatches fail closed', async () => {
  for (const scenario of ['presented-id', 'presented-owner', 'descendant-owner', 'descendant-fingerprint']) {
    const value = fixture();
    if (scenario === 'presented-id') value.state.tables.session_reference[0].nativeSessionId = 'incorrect-native-id';
    if (scenario === 'presented-owner') value.state.tables.session[0].userId = 'other-account';
    if (scenario === 'descendant-owner') value.state.tables.session[1].userId = 'other-account';
    if (scenario === 'descendant-fingerprint') value.state.tables.session_reference[1].tokenFingerprint = tokenHash('wrong-token');
    const before = structuredClone(value.state.tables);
    await unconfirmed(value, () => value.signOut());
    assert.deepEqual(value.state.tables, before);
    assert.equal(value.state.nativeCalls, 0);
  }
});

await check('a swallowed native delete failure rolls the entire group operation back and preserves retry headers', async () => {
  const value = fixture();
  const before = structuredClone(value.state.tables);
  let injected = false;
  value.state.providerUrl = 'https://offline-provider.example.test/logout';
  value.state.queryFault = ({ sql, values }) => {
    if (!injected && /^delete from "session"/i.test(sql) && values.includes(value.presented.token)) {
      injected = true;
      return {};
    }
  };
  await unconfirmed(value, () => value.signOut());
  assert(injected);
  assert.deepEqual(value.state.tables, before);
  assert.deepEqual(value.state.logs, [['Authentication sign-out operation failed.']]);
  assert.equal((await value.signOut()).response.success, true);
  groupAbsent(value);
});

await check('a native SQL error that poisons its transaction cannot be hidden by default-connection confirmation', async () => {
  const value = fixture();
  const before = structuredClone(value.state.tables);
  let injected = false;
  value.state.queryFault = ({ sql }) => {
    if (!injected && /^delete from "session"/i.test(sql)) {
      injected = true;
      return { poison: true };
    }
  };
  await unconfirmed(value, () => value.signOut());
  assert(injected);
  assert.deepEqual(value.state.tables, before);
  const nativeDelete = value.state.queries.findIndex(({ sql }) => /^delete from "session"/i.test(sql));
  const later = value.state.queries.slice(nativeDelete + 1);
  assert(later.length > 0 && later.every(({ connectionId }) => connectionId === value.state.queries[nativeDelete].connectionId));
  assert(later.some(({ sql }) => /^rollback$/i.test(sql)));
});

await check('remaining descendants or a group deletion helper failure prevent success and roll back the native deletion', async () => {
  for (const scenario of ['remaining', 'helper-error']) {
    const value = fixture();
    const before = structuredClone(value.state.tables);
    if (scenario === 'remaining') value.state.skipAdditionalDeletion = true;
    else value.state.queryFault = ({ sql, values }) => /^delete from "session"/i.test(sql) && values.includes(value.descendant.token) ? {} : undefined;
    await unconfirmed(value, () => value.signOut());
    assert.deepEqual(value.state.tables, before);
  }
});

await check('a post-delete confirmation failure cannot release native success or commit partial revocation', async () => {
  const value = fixture();
  const before = structuredClone(value.state.tables);
  let deleted = false;
  value.state.queryFault = ({ sql }) => {
    if (/^delete from "session"/i.test(sql)) deleted = true;
    if (deleted && /^select /i.test(sql)) return {};
  };
  await unconfirmed(value, () => value.signOut());
  assert.deepEqual(value.state.tables, before);
});

await check('commit failure and uncertain committed outcome both withhold headers and allow a retained-cookie retry', async () => {
  for (const outcome of ['before', 'after']) {
    const value = fixture();
    const before = structuredClone(value.state.tables);
    value.state.commitFailure = outcome;
    value.state.providerUrl = 'https://offline-provider.example.test/logout';
    await unconfirmed(value, () => value.signOut());
    if (outcome === 'before') assert.deepEqual(value.state.tables, before);
    else groupAbsent(value);
    const retry = await value.signOut();
    assert.equal(retry.response.success, true);
    assert.equal(retry.headers.get('location'), value.state.providerUrl);
    groupAbsent(value);
    assert.deepEqual(value.state.tables.session_reference, before.session_reference);
  }
});

await check('known caller transactions cannot publish group-logout success before the outer commit', async () => {
  const value = fixture();
  const before = structuredClone(value.state.tables.session);
  await value.runAuthenticationTransaction(async () => {
    await unconfirmed(value, () => value.signOut());
  });
  assert.deepEqual(value.state.tables.session, before);
  assert.equal(value.state.nativeCalls, 0);
  assert.equal(value.state.queries.filter(({ sql }) => /^begin\b/i.test(sql)).length, 1);
});

await check('missing or invalid signed cookies permit only native local cleanup without group queries', async () => {
  for (const token of [null, false]) {
    const value = fixture();
    const before = structuredClone(value.state.tables);
    const result = await value.signOut(token);
    assert.equal(result.response.success, true);
    assert(result.headers.get('set-cookie')?.includes('Max-Age=0'));
    assert.deepEqual(value.state.tables, before);
    assert.equal(value.state.queries.length, 0);
    assert.equal(value.state.nativeCalls, 1);
  }
});

await check('native metadata and fixed error behavior are preserved without mutating the shared logger', async () => {
  const value = fixture();
  assert.equal(value.plugin.endpoints.signOut.path, api.signOut.path);
  assert.equal(value.plugin.endpoints.signOut.options, api.signOut.options);
  const logger = value.context.logger.error;
  value.state.nativeResponse = { success: false };
  const before = structuredClone(value.state.tables);
  await unconfirmed(value, () => value.signOut());
  assert.deepEqual(value.state.tables, before);
  assert.equal(value.context.logger.error, logger);
});

await check('unsupported noncanonical wrapper calls reject before any native operation', async () => {
  for (const options of [{ asResponse: true }, { returnHeaders: false }, { returnStatus: false }]) {
    const value = fixture();
    await unconfirmed(value, () => value.signOut(value.presented.token, options));
    assert.equal(value.state.queries.length, 0);
    assert.equal(value.state.nativeCalls, 0);
  }
});

await check('the pinned native HTTP/direct API logout pipeline preserves validation, signed-cookie cleanup and retry semantics', async () => {
  const actual = await loadSource(true);
  const value = fixture(actual);
  const { betterAuth } = await import(pathToFileURL(require.resolve('better-auth/minimal')));
  const { memoryAdapter } = await import(pathToFileURL(require.resolve('better-auth/adapters/memory')));
  const memory = { user: [], account: [], session: [], verification: [] };
  const origin = 'https://offline-group-logout.example.test';
  const auth = betterAuth({
    baseURL: origin, secret: 'offline-group-logout-fixture-key-not-a-real-secret-64-characters',
    database: memoryAdapter(memory), emailAndPassword: { enabled: true },
    rateLimit: { enabled: false }, telemetry: { enabled: false },
    plugins: [value.plugin], logger: { disabled: true },
  });
  const context = await auth.$context;
  const password = 'Synthetic-offline-logout-password-95!';
  const account = await context.internalAdapter.createUser({ name: 'Offline Logout Fixture', email: 'offline-logout@example.test', emailVerified: true });
  await context.internalAdapter.createAccount({ accountId: account.id, userId: account.id, providerId: 'credential', password: await context.password.hash(password) });
  const signedIn = await auth.api.signInEmail({ headers: new Headers({ origin }), body: { email: account.email, password }, returnHeaders: true });
  const native = memory.session[0];
  assert(native);
  Object.assign(value.presented, structuredClone(native));
  value.descendant.userId = account.id;
  value.independent.userId = account.id;
  value.state.tables.user.push({ id: account.id });
  Object.assign(value.state.tables.session_reference[0], { nativeSessionId: native.id, userId: account.id, tokenFingerprint: tokenHash(native.token) });
  value.state.tables.session_reference[1].userId = account.id;
  value.state.tables.session_reference[2].userId = account.id;
  // The real native handler now uses SQL-shaped recording helpers. This proves
  // its cookie/endpoint integration, not a real database or memory transaction.
  Object.assign(context.internalAdapter, value.nativeHelpers);
  // Synthetic metadata only: no provider is configured and no URL is fetched.
  const providerUrl = 'https://offline-provider.example.test/logout';
  context.socialProviders.push({ id: 'offline-logout-provider', createEndSessionURL: async () => new URL(providerUrl) });
  context.internalAdapter.findAccounts = async () => [{ providerId: 'offline-logout-provider', idToken: 'synthetic-provider-token', updatedAt: new Date(clock) }];
  const cookie = signedIn.headers.getSetCookie().map((line) => line.split(';', 1)[0]).join('; ');
  const headers = new Headers({ origin, cookie, 'content-type': 'application/json' });
  const before = structuredClone(value.state.tables);
  const invalid = await auth.handler(new Request(`${origin}/api/auth/sign-out`, {
    method: 'POST', headers, body: JSON.stringify({ callbackURL: 17 }),
  }));
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers.getSetCookie().length, 0);
  assert.deepEqual(value.state.tables, before);
  await assert.rejects(() => auth.api.signOut({ headers, body: { callbackURL: 17 } }), (error) => api.isAPIError(error) && error.statusCode === 400 && error.body.code === 'VALIDATION_ERROR');
  assert.deepEqual(value.state.tables, before);
  function failPresentedDelete() {
    let injected = false;
    value.state.queryFault = ({ sql, values }) => {
      if (!injected && /^delete from "session"/i.test(sql) && values.includes(native.token)) {
        injected = true;
        return {};
      }
    };
    return () => assert(injected);
  }
  const assertHttpInjection = failPresentedDelete();
  const failed = await auth.handler(new Request(`${origin}/api/auth/sign-out`, { method: 'POST', headers, body: '{}' }));
  assertHttpInjection();
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.getSetCookie().length, 0);
  assert.equal(failed.headers.get('location'), null);
  const failedBody = await failed.json();
  assert.equal(failedBody.code, 'LOGOUT_NOT_CONFIRMED');
  assert.equal(JSON.stringify(failedBody).includes(native.token), false);
  assert.deepEqual(value.state.tables, before);
  const assertDirectInjection = failPresentedDelete();
  await assert.rejects(() => auth.api.signOut({ headers, body: {} }), (error) => {
    assert(api.isAPIError(error) && error.statusCode === 503 && error.body.code === 'LOGOUT_NOT_CONFIRMED');
    for (const key of [...Object.getOwnPropertyNames(error), ...Object.getOwnPropertySymbols(error)]) {
      if (error[key] instanceof Headers) {
        assert.equal(error[key].getSetCookie().length, 0);
        assert.equal(error[key].get('location'), null);
      }
    }
    return true;
  });
  assertDirectInjection();
  assert.deepEqual(value.state.tables, before);
  value.state.queryFault = null;
  const response = await auth.handler(new Request(`${origin}/api/auth/sign-out`, { method: 'POST', headers, body: '{}' }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.url, providerUrl);
  assert.equal(body.redirect, true);
  assert.equal(response.headers.get('location'), providerUrl);
  assert(response.headers.getSetCookie().some((line) => line.startsWith(context.authCookies.sessionToken.name + '=') && /max-age=0/i.test(line)));
  groupAbsent(value);
  assert.equal(value.state.deleteCalls.length, 6, 'Each of the two failed attempts and confirmed attempt invokes each native deletion exactly once');
  assert.deepEqual(value.state.deleteCalls.slice(-2), [[native.token], [value.descendant.token]]);
  const repeated = await auth.api.signOut({ headers, body: {}, returnHeaders: true });
  assert.equal(repeated.response.success, true);
  assert(repeated.headers.getSetCookie().some((line) => line.startsWith(context.authCookies.sessionToken.name + '=') && /max-age=0/i.test(line)));
  groupAbsent(value);
  assert.deepEqual(value.state.tables.session_reference, before.session_reference);
});

assert.deepEqual(await sourceHashes(), beforeHashes, 'Source changed during offline checks');
assert.equal(networkAttempts, 0);
console.log(JSON.stringify({ status: 'PASS', count: cases.length, cases, sourceHashes: beforeHashes, networkAttempts,
  method: 'Saved source and actual Drizzle SQL/shared transaction helper with recording pool clients, simulated rows and commit outcomes. Native logout is substituted except explicitly named integration cases.',
  limitations: ['No PostgreSQL, real database locks, migration, network, browser or production revocation acceptance claim.'],
}, null, 2));
