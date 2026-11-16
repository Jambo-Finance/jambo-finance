import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { createFixture } from './fixture.mjs';
import { copyIntakeMigrationPrefix } from './migration-prefix.mjs';

const appDirectory = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(appDirectory, 'package.json'));
const typescript = require('typescript');
const { generateDrizzleJson, generateMigration } = require('drizzle-kit/api');
const { drizzle } = require('drizzle-orm/node-postgres');
const { migrate } = require('drizzle-orm/node-postgres/migrator');
const { mailDelivery } = require('@jambo-finance/mail/delivery-schema');
const { renderQueueConstruction } = require('@jambo-finance/mail/migrations');
const { deliveryQueueName } = require('@jambo-finance/mail/contracts');

/** Only these actual checked-in schemas are evaluated; no app boot/env loading. */
async function additionalSchemas() {
  const names = ['authentication', 'general-support', 'general-support-access', 'general-support-notifications'];
  const compiled = new Map();
  for (const name of names) {
    const filename = path.join(appDirectory, 'src/database', `${name}.ts`);
    compiled.set(filename, typescript.transpileModule(await readFile(filename, 'utf8'), {
      compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 }, fileName: filename,
    }).outputText);
  }
  const modules = new Map();
  function load(filename) {
    if (modules.has(filename)) return modules.get(filename).exports;
    assert.ok(compiled.has(filename), `Unexpected G1c schema import: ${filename}`);
    const entry = { exports: {} }; modules.set(filename, entry);
    const localRequire = specifier => specifier.startsWith('.')
      ? load(path.resolve(path.dirname(filename), `${specifier}.ts`)) : require(specifier);
    new Function('require', 'module', 'exports', compiled.get(filename))(localRequire, entry, entry.exports);
    return entry.exports;
  }
  const schema = Object.assign({ mailDelivery }, ...['general-support', 'general-support-access', 'general-support-notifications']
    .map(name => load(path.join(appDirectory, 'src/database', `${name}.ts`))));
  // Saved Drizzle snapshots omit undefined JS properties; compare their actual
  // serialized contracts, not incidental in-memory undefined keys.
  return JSON.parse(JSON.stringify(generateDrizzleJson(schema)));
}

export async function currentGeneralSupportMailSnapshot() {
  // Other owners may be preparing later Workspace/identity changes. The selected
  // G1b draft branches from the actual registered0010 chain; their unactivated
  // schema changes must not silently enter General's additive migration.
  const baseline = JSON.parse(await readFile(path.join(appDirectory, 'migrations/drafts/general-support.snapshot.json'), 'utf8'));
  const extra = await additionalSchemas();
  for (const [name, table] of Object.entries(extra.tables)) {
    if (baseline.tables[name]) assert.deepEqual(table, baseline.tables[name], `Preserve G1b table ${name}`);
  }
  const snapshot = { ...baseline, id: randomUUID(), prevId: baseline.id, tables: { ...baseline.tables, ...extra.tables } };
  assert.equal(Object.keys(snapshot.tables).length, 30, 'G1b25 plus three access tables, locale preference and mail delivery');
  return { baseline, snapshot };
}

export async function createGeneralSupportMailFixture() {
  const fixture = await createFixture({ schema: 'empty' });
  try {
    const prefix = await copyIntakeMigrationPrefix(fixture.directory);
    await migrate(drizzle({ client: fixture.pool }), { migrationsFolder: prefix });
    const draft = await readFile(path.join(appDirectory, 'migrations/drafts/general-support.sql'), 'utf8');
    for (const statement of draft.split('--> statement-breakpoint').filter(part => part.trim())) await fixture.pool.query(statement);
    const claims = await readFile(path.join(appDirectory, 'migrations/0016_general_support_claim_requests.sql'), 'utf8');
    for (const statement of claims.split('--> statement-breakpoint').filter(part => part.trim())) await fixture.pool.query(statement);
    const { baseline, snapshot } = await currentGeneralSupportMailSnapshot();
    const statements = await generateMigration(baseline, snapshot);
    for (const statement of statements) {
      assert.match(statement, /^\s*(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE)/);
      await fixture.pool.query(statement);
    }
    await fixture.pool.query(renderQueueConstruction());
    await fixture.pool.query('SELECT application_jobs.create_queue($1,$2::jsonb)', [deliveryQueueName, JSON.stringify({ policy: 'standard', notify: false })]);
    return { ...fixture, snapshot, additionalStatements: statements,
      baseline: 'Copied registered0000–0010 plus reviewed General source; later migrations and other-owner schema WIP excluded' };
  } catch (error) {
    await fixture.close(); throw error;
  }
}
