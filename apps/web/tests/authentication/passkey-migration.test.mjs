import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { createFixture } from '../database/fixture.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const { drizzle } = require('drizzle-orm/node-postgres');
const { migrate } = require('drizzle-orm/node-postgres/migrator');
const { readMigrationFiles } = require('drizzle-orm/migrator');
const migrationsFolder = path.join(app, 'migrations');
const reportsFolder = path.join(app, 'test-results/authentication');
const credentialId = Buffer.from('Synthetic duplicate credential for migration rehearsal').toString('base64url');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function duplicateCredential(error) {
  const seen = new Set();
  for (let current = error; current && !seen.has(current); current = current.cause) {
    seen.add(current);
    if (current.code === '23505') return true;
  }
  return false;
}

test('0007 refuses existing duplicate passkeys atomically and succeeds after explicit fixture repair', { timeout: 120000 }, async (t) => {
  const fixture = await createFixture({ schema: 'empty' });
  const { pool } = fixture;
  const database = drizzle({ client: pool });
  const cases = [];
  let testsComplete = false;
  let fixtureRemoved = false;
  let sourceHashes;
  t.after(async () => {
    try {
      await fixture.close();
      await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
      fixtureRemoved = true;
      t.diagnostic(`Stopped and removed disposable passkey migration fixture: ${fixture.directory}`);
    } finally {
      await mkdir(reportsFolder, { recursive: true });
      await writeFile(path.join(reportsFolder, 'passkey-migration-postgresql-probe.json'), JSON.stringify({
        status: testsComplete && fixtureRemoved ? 'PASS' : 'FAIL',
        checkedAt: new Date().toISOString(), node: process.version,
        count: cases.length, cases, sourceSha256: sourceHashes,
        fixtureDirectory: fixture.directory, fixtureStoppedAndRemoved: fixtureRemoved,
        method: 'Real installed Drizzle migrator and saved SQL on a guarded disposable Unix-socket PostgreSQL cluster. Duplicate rows are synthetic migration data, not accepted WebAuthn credentials.',
        limitations: ['No existing application database, private settings, runtime Auth request, browser, email or provider is accessed. Native registration races are covered separately.'],
      }, null, 2) + '\n');
    }
  });
  t.diagnostic(`Disposable passkey migration fixture: ${fixture.directory}; TCP disabled`);
  async function check(name, work) {
    await t.test(name, async () => {
      await work();
      cases.push({ name, passed: true });
    });
  }
  const journal = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
  assert.deepEqual(journal.entries.slice(0, 8).map((entry) => entry.tag), [
    '0000_authentication', '0001_authentication_evidence', '0002_authenticator_version',
    '0003_session_references', '0004_case_foundation', '0005_filing_request_names',
    '0006_tax_filing_case_names', '0007_passkey_credential_uniqueness',
  ]);
  const guardedSources = journal.entries.slice(0, 8).flatMap((entry) => [
    `${entry.tag}.sql`, `meta/${String(entry.idx).padStart(4, '0')}_snapshot.json`,
  ]);
  async function hashes() {
    return Object.fromEntries(await Promise.all(guardedSources.map(async (name) => [
      `apps/web/migrations/${name}`, sha256(await readFile(path.join(migrationsFolder, name))),
    ])));
  }
  sourceHashes = await hashes();
  const prefixFolder = path.join(fixture.directory, 'through-0006');
  const upgradeFolder = path.join(fixture.directory, 'through-0007');
  // Keep this regression scoped to the actual 0007 upgrade. Later migrations
  // belong to the separate current-chain suite and must not change this fixture.
  for (const [folder, entries] of [[prefixFolder, journal.entries.slice(0, 7)], [upgradeFolder, journal.entries.slice(0, 8)]]) {
    await mkdir(path.join(folder, 'meta'), { recursive: true });
    await writeFile(path.join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
    for (const entry of entries) {
      await writeFile(path.join(folder, `${entry.tag}.sql`), await readFile(path.join(migrationsFolder, `${entry.tag}.sql`)));
    }
  }
  async function history() {
    return (await pool.query('SELECT id,hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
  }
  async function rows() {
    return (await pool.query('SELECT to_jsonb(p)::text AS row FROM public.passkey p ORDER BY id')).rows;
  }
  async function catalog() {
    return (await pool.query(`SELECT c.oid::text AS oid,c.relname AS name,c.relkind AS kind,
      pg_get_userbyid(c.relowner) AS owner,c.relacl::text AS acl,
      (SELECT json_agg(json_build_object('name',k.conname,'definition',pg_get_constraintdef(k.oid)) ORDER BY k.conname)
       FROM pg_constraint k WHERE k.conrelid=c.oid) AS constraints,
      CASE WHEN c.relkind='i' THEN pg_get_indexdef(c.oid) END AS index_definition
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','i','S') ORDER BY c.oid`)).rows;
  }
  async function indexState() {
    return (await pool.query(`SELECT to_regclass('public."passkey_credentialID_idx"') IS NOT NULL AS ordinary_index,
      EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.passkey'::regclass
        AND conname='passkey_credential_id_unique' AND contype='u' AND convalidated) AS unique_constraint,
      to_regclass('public.passkey_credential_id_unique') IS NOT NULL AS unique_index`)).rows[0];
  }
  let beforeRows;
  let beforeCatalog;
  let beforeHistory;
  await check('actual0000–0006 accepts two synthetic rows sharing a credential ID', async () => {
    await migrate(database, { migrationsFolder: prefixFolder });
    await pool.query(`INSERT INTO public."user"(id,name,email) VALUES
      ('passkey-migration-owner-A','Synthetic A','passkey-migration-A@example.invalid'),
      ('passkey-migration-owner-B','Synthetic B','passkey-migration-B@example.invalid')`);
    await pool.query(`INSERT INTO public.passkey(id,public_key,user_id,credential_id,counter,device_type,backed_up,created_at)
      VALUES ('passkey-migration-A','synthetic-public-key-A','passkey-migration-owner-A',$1,7,'singleDevice',false,$2),
      ('passkey-migration-B','synthetic-public-key-B','passkey-migration-owner-B',$1,11,'singleDevice',false,$2)`,
    [credentialId, '2026-11-07T10:11:12.123456Z']);
    beforeRows = await rows();
    beforeCatalog = await catalog();
    beforeHistory = await history();
    assert.equal(beforeRows.length, 2);
    assert.equal(beforeHistory.length, 7);
    assert.deepEqual(await indexState(), { ordinary_index: true, unique_constraint: false, unique_index: false });
  });
  await check('duplicate failure restores the old index and preserves rows, owners, keys and journal', async () => {
    await assert.rejects(migrate(database, { migrationsFolder: upgradeFolder }), duplicateCredential);
    assert.deepEqual(await rows(), beforeRows);
    assert.deepEqual(await catalog(), beforeCatalog, 'Transactional DROP INDEX must roll back, including its original OID');
    assert.deepEqual(await history(), beforeHistory);
    assert.deepEqual(await indexState(), { ordinary_index: true, unique_constraint: false, unique_index: false });
  });
  let repairedRows;
  await check('explicit fixture-only duplicate removal permits0007 without rewriting the retained credential', async () => {
    const removed = await pool.query('DELETE FROM public.passkey WHERE id=$1', ['passkey-migration-B']);
    assert.equal(removed.rowCount, 1);
    repairedRows = beforeRows.filter((entry) => JSON.parse(entry.row).id === 'passkey-migration-A');
    assert.deepEqual(await rows(), repairedRows);
    await migrate(database, { migrationsFolder: upgradeFolder });
    assert.deepEqual(await rows(), repairedRows);
    assert.deepEqual(await indexState(), { ordinary_index: false, unique_constraint: true, unique_index: true });
    const actual = (await history()).map(({ hash, createdAt }) => ({ hash, createdAt }));
    assert.deepEqual(actual, readMigrationFiles({ migrationsFolder: upgradeFolder }).map((entry) => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
    assert.equal(actual.length, 8);
  });
  await check('the installed constraint rejects duplicate IDs within and across accounts', async () => {
    for (const userId of ['passkey-migration-owner-A', 'passkey-migration-owner-B']) {
      await assert.rejects(pool.query(`INSERT INTO public.passkey(id,public_key,user_id,credential_id,counter,device_type,backed_up)
        VALUES ($1,'synthetic-rejected-key',$2,$3,0,'singleDevice',false)`,
      [`duplicate-${userId}`, userId, credentialId]), (error) =>
        error.code === '23505' && error.constraint === 'passkey_credential_id_unique');
      assert.deepEqual(await rows(), repairedRows);
    }
  });
  await check('official migration rerun is a no-op and historical source bytes remain unchanged', async () => {
    const savedHistory = await history();
    const savedCatalog = await catalog();
    await migrate(database, { migrationsFolder: upgradeFolder });
    assert.deepEqual(await history(), savedHistory);
    assert.deepEqual(await catalog(), savedCatalog);
    assert.deepEqual(await rows(), repairedRows);
    assert.deepEqual(await hashes(), sourceHashes);
  });
  assert.equal(cases.length, 5);
  testsComplete = true;
});
