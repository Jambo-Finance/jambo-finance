import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import process from 'node:process';
import test from 'node:test';
import { createNeonSyntheticAuthRuntime, createNeonApplicationAuthRuntime } from '../browser/neon-auth-runtime.mjs';
import { createDisposableRestrictedCaseDatabase, getDisposableCaseDatabase,
  closeDisposableCaseDatabase, assertDisposableCaseDatabaseClosed } from '../browser/disposable-case-database.mjs';

const require = createRequire(import.meta.url);
const { Pool } = require('pg');
const { drizzle } = require('drizzle-orm/node-postgres');
const { Headers, Request } = globalThis;

test('synthetic Neon loader rejects target/credential options and non-synthetic origins or recipients before SQL', async () => {
  let queries = 0;
  const database = { transaction() {}, $client: { query() { queries++; }, connect() {} } };
  const valid = { database, origin: 'https://jambo-neon-runtime.example.invalid', plannedEmails: ['neon-runtime@example.invalid'] };
  for (const options of [undefined, {}, { ...valid, database: 'postgresql://private@remote.invalid/production' },
    { ...valid, connectionString: 'postgresql://private@remote.invalid/production' },
    { ...valid, password: 'private' }, { ...valid, plannedEmails: ['real@example.com'] },
    { ...valid, plannedEmails: [] }, { ...valid, plannedEmails: new Array(1) },
    { ...valid, plannedEmails: ['one@example.invalid', 'one@example.invalid'] },
    { ...valid, origin: 'https://jambofinance.com' }, { ...valid, origin: 'http://localhost' },
    { ...valid, origin: 'http://127.1:3497' }, { ...valid, origin: 'https://jambo-neon-runtime.example.invalid/path' }]) {
    await assert.rejects(createNeonSyntheticAuthRuntime(options), error => /^[A-Z_]+$/.test(error.code));
  }
  assert.equal(queries, 0);
  const application = { origin: valid.origin, plannedEmails: valid.plannedEmails };
  for (const options of [{ ...application, database }, { ...application, password: 'private' },
    { ...application, connectionString: 'postgresql://private@remote.invalid/production' }]) {
    await assert.rejects(createNeonApplicationAuthRuntime(options), { code: 'SYNTHETIC_AUTH_OPTIONS_REQUIRED' });
  }
  const savedCache = globalThis.jamboFinanceDatabase, hadCache = Object.hasOwn(globalThis, 'jamboFinanceDatabase');
  const sentinel = Object.freeze({ preserveThisExistingDatabase: true });
  globalThis.jamboFinanceDatabase = sentinel;
  try {
    await assert.rejects(createNeonApplicationAuthRuntime(application), { code: 'APPLICATION_DATABASE_CACHE_ALREADY_PRESENT' });
    assert.equal(globalThis.jamboFinanceDatabase, sentinel);
  } finally {
    if (hadCache) globalThis.jamboFinanceDatabase = savedCache; else delete globalThis.jamboFinanceDatabase;
  }
});

test('synthetic Neon loader uses the caller database, captures native mail and restores only its ephemeral environment',
  { timeout: 120_000 }, async t => {
    const handle = await createDisposableRestrictedCaseDatabase();
    const target = getDisposableCaseDatabase(handle);
    const pool = new Pool({ host: target.settings.host, port: target.settings.port, database: target.settings.database,
      user: target.settings.runtimeRole, password: () => '', ssl: false, max: 2,
      connectionTimeoutMillis: 5_000, statement_timeout: 5_000, query_timeout: 10_000 });
    const database = drizzle({ client: pool });
    const savedEnvironment = Object.fromEntries(['DATABASE_URL', 'BETTER_AUTH_URL', 'BETTER_AUTH_SECRET', 'NODE_ENV']
      .map(key => [key, process.env[key]]));
    const cachedDatabase = globalThis.jamboFinanceDatabase;
    const sentinel = Object.freeze({ mustRemainUntouched: true });
    const fakeUrl = 'postgresql://must-not-use:synthetic@remote.invalid/production';
    process.env.DATABASE_URL = fakeUrl;
    globalThis.jamboFinanceDatabase = sentinel;
    let local;
    t.after(async () => {
      try { if (local) await local.close(); }
      finally {
        try { await pool.end(); }
        finally {
          try { await closeDisposableCaseDatabase(handle); await assertDisposableCaseDatabaseClosed(handle); }
          finally {
            for (const [key, value] of Object.entries(savedEnvironment)) {
              if (value === undefined) delete process.env[key]; else process.env[key] = value;
            }
            if (cachedDatabase === undefined) delete globalThis.jamboFinanceDatabase;
            else globalThis.jamboFinanceDatabase = cachedDatabase;
          }
        }
      }
    });
    const origin = 'https://jambo-neon-runtime.example.invalid';
    const email = `neon-runtime-${randomUUID()}@example.invalid`;
    local = await createNeonSyntheticAuthRuntime({ database, origin, plannedEmails: [email] });
    assert.equal(local.runtime.getDatabase(), database);
    assert.equal(process.env.DATABASE_URL, fakeUrl);
    assert.equal(globalThis.jamboFinanceDatabase, sentinel);
    await assert.rejects(createNeonSyntheticAuthRuntime({ database, origin, plannedEmails: [email] }),
      { code: 'ONE_SYNTHETIC_AUTH_RUNTIME_PER_PROCESS' });
    const response = await local.native(() => local.auth.handler(new Request(`${origin}/api/auth/sign-up/email`, {
      method: 'POST', headers: new Headers({ origin, 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.227' }),
      body: JSON.stringify({ name: 'Synthetic Supplied Database Person', email, password: 'Synthetic-Caller-Owned-Database-92!' }),
    })));
    assert.equal(response.status, 200);
    await local.settle();
    assert.equal(local.messages.length, 1); assert.equal(local.messages[0].to, email);
    assert.ok(local.messages[0].text.includes(`${origin}/api/auth/verify-email`));
    assert.equal((await target.ownerPool.query('SELECT count(*)::int AS n FROM "user" WHERE email=$1', [email])).rows[0].n, 1);
    assert.equal((await local.auth.$context).rateLimit.enabled, true);
    await local.assertSourceUnchanged();
    await local.close();
    await assert.rejects(access(local.directory), { code: 'ENOENT' });
    assert.equal((await pool.query('SELECT 1 AS n')).rows[0].n, 1, 'Loader close must leave the caller-owned pool open.');
    assert.equal(process.env.DATABASE_URL, fakeUrl);
    assert.equal(globalThis.jamboFinanceDatabase, sentinel);
    for (const key of ['BETTER_AUTH_URL', 'BETTER_AUTH_SECRET', 'NODE_ENV']) {
      assert.ok(process.env[key] === savedEnvironment[key], 'The original Auth environment must be restored without printing its values.');
    }
    await assert.rejects(local.native(async () => {}), { code: 'SYNTHETIC_AUTH_RUNTIME_CLOSED' });
    t.diagnostic('Private disposable cluster only: this proves loader isolation and captured native signup, not remote Neon/TLS/browser acceptance.');
  });

test('application mode compiles original getDatabase, preserves its singleton and leaves its pool caller-owned',
  { timeout: 120_000 }, async t => {
    const handle = await createDisposableRestrictedCaseDatabase();
    const keys = ['DATABASE_URL', 'BETTER_AUTH_URL', 'BETTER_AUTH_SECRET', 'NODE_ENV'];
    const environment = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    let local, pool;
    t.after(async () => {
      try { if (local) await local.close(); }
      finally {
        try { if (pool) await pool.end(); }
        finally {
          try { await closeDisposableCaseDatabase(handle); await assertDisposableCaseDatabaseClosed(handle); }
          finally {
            for (const [key, value] of Object.entries(environment)) {
              if (value === undefined) delete process.env[key]; else process.env[key] = value;
            }
          }
        }
      }
    });
    const target = getDisposableCaseDatabase(handle);
    assert.equal(globalThis.jamboFinanceDatabase, undefined, 'This test requires an isolated process without an existing application pool.');
    process.env.DATABASE_URL = target.runtimeUrl;
    const origin = 'https://jambo-neon-runtime.example.invalid';
    const email = `neon-app-runtime-${randomUUID()}@example.invalid`;
    local = await createNeonApplicationAuthRuntime({ origin, plannedEmails: [email] });
    pool = local.client;
    assert.equal(process.env.NODE_ENV, 'development');
    assert.equal(process.env.DATABASE_URL, target.runtimeUrl);
    assert.equal(local.database, local.runtime.getDatabase());
    assert.equal(local.database, globalThis.jamboFinanceDatabase);
    assert.equal(local.runtime.getDatabase(), local.runtime.getDatabase());
    assert.ok(pool instanceof Pool, 'Original source must instantiate the installed pg.Pool.');
    assert.equal(pool.options.connectionString, target.runtimeUrl);
    assert.equal(pool.options.max, 10); assert.equal(pool.options.connectionTimeoutMillis, 5_000);
    const identity = (await pool.query('SELECT current_user AS role,current_database() AS database,inet_server_addr() AS address')).rows[0];
    assert.deepEqual(identity, { role: target.settings.runtimeRole, database: target.settings.database, address: null });
    const response = await local.native(() => local.auth.handler(new Request(`${origin}/api/auth/sign-up/email`, {
      method: 'POST', headers: new Headers({ origin, 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.228' }),
      body: JSON.stringify({ name: 'Synthetic Original Database Person', email, password: 'Synthetic-Original-Database-92!' }),
    })));
    assert.equal(response.status, 200); await local.settle();
    assert.equal(local.messages.length, 1); assert.equal(local.messages[0].to, email);
    assert.equal((await target.ownerPool.query('SELECT count(*)::int AS n FROM "user" WHERE email=$1', [email])).rows[0].n, 1);
    await local.assertSourceUnchanged();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const inFlight = local.native(async () => {
      await gate;
      assert.equal(local.runtime.getDatabase(), local.database, 'An admitted continuation must retain the original pool.');
      assert.equal((await pool.query('SELECT 1 AS n')).rows[0].n, 1);
    });
    const closing = local.close();
    try {
      await assert.rejects(local.native(async () => {}), { code: 'SYNTHETIC_AUTH_RUNTIME_CLOSED' });
      assert.equal(globalThis.jamboFinanceDatabase, local.database, 'Close must drain work before clearing the original cache.');
    } finally { release(); }
    await inFlight; await closing;
    assert.equal(globalThis.jamboFinanceDatabase, undefined);
    assert.equal(process.env.DATABASE_URL, target.runtimeUrl);
    assert.equal((await pool.query('SELECT 1 AS n')).rows[0].n, 1, 'Application mode close must not end the driver-owned pool.');
    for (const key of ['BETTER_AUTH_URL', 'BETTER_AUTH_SECRET', 'NODE_ENV']) {
      assert.ok(process.env[key] === environment[key], 'Ephemeral Auth settings must be restored without printing values.');
    }
    await assert.rejects(access(local.directory), { code: 'ENOENT' });
    t.diagnostic('Original getDatabase source and native signup exercised on a private socket-only fixture; this is not Neon/TLS/browser acceptance.');
  });
