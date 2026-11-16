import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { createFixture, taxFilingCaseTables } from './fixture.mjs';

const appDirectory = fileURLToPath(new URL('../../', import.meta.url));
const appRequire = createRequire(path.join(appDirectory, 'package.json'));
const typescript = appRequire('typescript');
const { generateDrizzleJson, generateMigration } = appRequire('drizzle-kit/api');
const baselineSchemaNames = [
  'authentication', 'session-references', 'sign-in-policy', 'staff-access',
  'tax-filing-cases', 'tax-filing-case-messages', 'audit-events',
  'staff-workspace', 'tax-filing-case-intake',
];
const schemaNames = [...baselineSchemaNames, 'general-support'];

export const generalSupportTables = [
  'general_support_staff_access', 'general_support_ticket',
  'general_support_message', 'general_support_event',
];

// Compile only the named repository schema sources. No application startup,
// environment file, saved migration or connection string is read by this loader.
async function schemaSnapshots() {
  const compiled = new Map();
  for (const name of schemaNames) {
    const filename = path.join(appDirectory, 'src/database', `${name}.ts`);
    compiled.set(filename, typescript.transpileModule(await readFile(filename, 'utf8'), {
      compilerOptions: {
        module: typescript.ModuleKind.CommonJS,
        target: typescript.ScriptTarget.ES2022,
      },
      fileName: filename,
    }).outputText);
  }
  const modules = new Map();
  function load(filename) {
    if (modules.has(filename)) return modules.get(filename).exports;
    assert.ok(compiled.has(filename), `Unexpected general-support schema import: ${filename}`);
    const entry = { exports: {} };
    modules.set(filename, entry);
    const requireSchema = (specifier) => specifier.startsWith('.')
      ? load(path.resolve(path.dirname(filename), `${specifier}.ts`))
      : appRequire(specifier);
    // Only these trusted repository modules are executed, never uploaded text.
    const execute = new Function('require', 'module', 'exports', compiled.get(filename));
    execute(requireSchema, entry, entry.exports);
    return entry.exports;
  }
  const exportsFor = (names) => Object.assign({}, ...names.map((name) =>
    load(path.join(appDirectory, 'src/database', `${name}.ts`))));
  const baselineSnapshot = generateDrizzleJson(exportsFor(baselineSchemaNames));
  const snapshot = generateDrizzleJson(exportsFor(schemaNames));
  const tableNames = (value) => Object.keys(value.tables).map((name) => name.replace(/^public\./, ''));
  const baselineTables = tableNames(baselineSnapshot);
  const tables = tableNames(snapshot);
  assert.equal(baselineTables.length, 21, 'Preserve the registered 0010 Auth/Workspace/intake baseline');
  for (const table of taxFilingCaseTables) assert.ok(baselineTables.includes(table));
  assert.equal(tables.length, 25, 'Add exactly four general-support tables');
  assert.deepEqual(tables.filter((name) => name.startsWith('general_support_')).sort(),
    [...generalSupportTables].sort());
  for (const table of baselineTables) {
    assert.ok(tables.includes(table), `Retain baseline table ${table}`);
    assert.deepEqual(snapshot.tables[`public.${table}`], baselineSnapshot.tables[`public.${table}`],
      `General-support composition must not change baseline table ${table}`);
  }
  return { baselineSnapshot, snapshot };
}

function assertFreshDdl(statements) {
  assert.ok(statements.length > 0);
  for (const statement of statements) {
    assert.match(statement, /^\s*(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE)/);
    assert.doesNotMatch(statement, /^\s*(DROP|TRUNCATE|DELETE|UPDATE|INSERT)\b/i);
  }
  return statements;
}

export async function currentGeneralSupportSchemaSnapshot() {
  return (await schemaSnapshots()).snapshot;
}

export async function generalSupportSchemaSql() {
  const { snapshot } = await schemaSnapshots();
  return assertFreshDdl(await generateMigration(generateDrizzleJson({}), snapshot));
}

export async function createGeneralSupportFixture() {
  const { baselineSnapshot, snapshot } = await schemaSnapshots();
  // These are fresh-fixture DDL statements in memory, not saved migrations or
  // permission to upgrade an existing database. The lifecycle verifies its owned
  // Unix-socket cluster before this helper executes the first statement.
  const statements = assertFreshDdl(await generateMigration(generateDrizzleJson({}), snapshot));
  const newSchemaStatements = assertFreshDdl(await generateMigration(baselineSnapshot, snapshot));
  const fixture = await createFixture({ schema: 'empty' });
  try {
    for (const statement of statements) await fixture.pool.query(statement);
    const claims = await readFile(path.join(appDirectory, 'migrations/0016_general_support_claim_requests.sql'), 'utf8');
    for (const statement of claims.split('--> statement-breakpoint').filter(part => part.trim())) await fixture.pool.query(statement);
    return { ...fixture, snapshot, statements, newSchemaStatements,
      statementCount: statements.length };
  } catch (error) {
    try { await fixture.close(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'General-support fixture setup and cleanup failed', { cause: cleanupError });
    }
    throw error;
  }
}
