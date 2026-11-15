import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { createFixture } from './fixture.mjs';
import { createRuntime } from './runtime.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const appRequire = createRequire(path.join(app, 'package.json'));
const ts = appRequire('typescript');
const { generateDrizzleJson, generateMigration } = appRequire('drizzle-kit/api');
const schemas = ['authentication', 'session-references', 'sign-in-policy', 'staff-access',
  'tax-filing-cases', 'tax-filing-case-messages', 'audit-events', 'staff-workspace'];
const file = name => path.join(app, 'src', `${name}.ts`);
async function loader(names, replacements = new Map()) {
  const compiled = new Map();
  for (const name of names) compiled.set(file(name), ts.transpileModule(await readFile(file(name), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true }, fileName: file(name),
  }).outputText);
  const modules = new Map();
  function load(filename) {
    if (replacements.has(filename)) return replacements.get(filename);
    if (modules.has(filename)) return modules.get(filename).exports;
    assert.ok(compiled.has(filename), `Unapproved workspace fixture import: ${filename}`);
    const entry = { exports: {} }; modules.set(filename, entry);
    const require = name => name === 'server-only' ? {} : name.startsWith('.')
      ? load(path.resolve(path.dirname(filename), `${name}.ts`)) : appRequire(name);
    new Function('require', 'module', 'exports', compiled.get(filename))(require, entry, entry.exports);
    return entry.exports;
  }
  return name => load(file(name));
}

export async function staffWorkspaceSql(additive = false) {
  const load = await loader(schemas.map(name => `database/${name}`));
  const baseline = Object.assign({}, ...schemas.slice(0, -1).map(name => load(`database/${name}`)));
  const current = { ...baseline, ...load('database/staff-workspace') };
  const before = generateDrizzleJson(baseline), after = generateDrizzleJson(current);
  assert.equal(Object.keys(before.tables).length, 15);
  assert.equal(Object.keys(after.tables).length, 19);
  for (const name of Object.keys(before.tables)) assert.deepEqual(after.tables[name], before.tables[name]);
  const statements = await generateMigration(additive ? before : generateDrizzleJson({}), after);
  for (const statement of statements) assert.match(statement, /^\s*(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE)/);
  return statements;
}

export async function createStaffWorkspaceFixture() {
  // Rehearse the actual saved additive draft over the retained baseline,
  // rather than silently substituting generated new-fixture DDL for it.
  const statements = (await readFile(path.join(app, 'migrations/drafts/staff-workspace.sql'), 'utf8'))
    .split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean);
  for (const statement of statements) assert.match(statement, /^CREATE (TABLE|(?:UNIQUE )?INDEX)/);
  const fixture = await createFixture();
  try { for (const statement of statements) await fixture.pool.query(statement); return fixture; }
  catch (error) { await fixture.close(); throw error; }
}

export async function createStaffWorkspaceRuntime(pool, options) {
  const runtime = await createRuntime(pool, options);
  try {
    const replacements = new Map([
      // This retained Workspace unit fixture intentionally has the pre-G1b
      // schema. General-support admission is exercised with the real helper and
      // real tables in general-support integration tests, never through this seam.
      [file('server/general-support/capabilities'), { readGeneralSupportCapabilities: async (_transaction, membership) => ({
        generalSupport: membership.role === 'admin', manageGeneralSupport: membership.role === 'admin',
      }) }],
      [file('server/staff-session/policy-selection'), { selectApplicationSessionPolicy: runtime.selectApplicationSessionPolicy }],
      [file('server/staff-session/founder-evidence'), runtime],
      [file('server/database'), { getDatabase: () => runtime.database }],
      [file('server/authentication/current-session'), { resolveCurrentSession: runtime.resolveCurrentSession, recheckCurrentSession: runtime.recheckCurrentSession }],
      [file('server/authentication/session-access'), runtime],
      [file('server/tax-filing-cases/case-lists'), runtime],
      [file('server/tax-filing-cases/conversations'), runtime],
    ]);
    const names = ['database/authentication', 'database/staff-access', 'database/audit-events',
      'database/tax-filing-cases', 'database/staff-workspace',
      'server/staff-workspace/contracts', 'server/staff-workspace/validation',
      'server/staff-workspace/access', 'server/staff-workspace/services', 'server/staff-workspace/http-handler'];
    const load = await loader(names, replacements);
    return { ...runtime, ...load('server/staff-workspace/access'), ...load('server/staff-workspace/services'), ...load('server/staff-workspace/http-handler') };
  } catch (error) { runtime.close(); throw error; }
}
