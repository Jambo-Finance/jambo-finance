import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { createRuntime } from './runtime.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const appRequire = createRequire(path.join(app, 'package.json'));
const ts = appRequire('typescript');
const file = name => path.join(app, 'src', `${name}.ts`);
const clientService = 'server/tax-filing-cases/client-conversation';
const handler = 'server/tax-filing-cases/client-conversation-handler';
const transportNames = [handler, 'server/tax-filing-cases/request', 'server/authentication/session-policy-handler'];

export async function recordFounder(owner, person) {
  await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
    revision,staff_status,can_handle_support,can_manage_support)
    VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [person.userId, randomUUID()]);
}

// Seed a fresh enrolled participant. Keep the original object for native session lookups.
export async function seedConversationActor(owner, runtime, name, kind = 'client') {
  assert.ok(['client', 'staff', 'founder'].includes(kind));
  const actor = await runtime.seed();
  const authenticator = randomUUID(), recovery = randomUUID();
  await owner.query(`UPDATE "user" SET name=$2,two_factor_enabled=true,authenticator_version=$3,
    recovery_codes_version=$4,recovery_codes_acknowledged_version=$4 WHERE id=$1`, [actor.userId, name, authenticator, recovery]);
  await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
    VALUES($1,$2,'SYNTHETIC-UNUSED','SYNTHETIC-UNUSED',true)`, [randomUUID(), actor.userId]);
  await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
    factor_authenticator_version=$2 WHERE id=$1`, [actor.sessionId, authenticator]);
  if (kind === 'founder' || kind === 'staff') {
    await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
      VALUES($1,'active',true,$2)`, [actor.userId, kind === 'founder']);
    await owner.query(`INSERT INTO staff_workspace_membership(user_id,role,state)
      VALUES($1,$2,'active')`, [actor.userId, kind === 'founder' ? 'admin' : 'staff']);
  }
  if (kind === 'founder') await recordFounder(owner, actor);
  return actor;
}

/** Compile only trusted listed source; never load app environment files or start
 * the application. Replacements retain the existing fixture's real native
 * identity/session services and instrumented restricted PostgreSQL connection. */
export async function loadSources(names, replacements, origin, options = {}) {
  const sourceApp = options.appDirectory ?? app;
  const bareReplacements = options.bareReplacements ?? new Map();
  const sourceFile = name => path.join(sourceApp, 'src', /\.(?:tsx?|json)$/.test(name) ? name : `${name}.ts`);
  const sourceRequire = createRequire(path.join(sourceApp, 'package.json'));
  const compiled = new Map();
  const jsonFiles = new Set();
  for (const name of names) {
    const filename = sourceFile(name);
    assert.ok(filename.startsWith(path.join(sourceApp, 'src') + path.sep)
      || filename.startsWith(path.join(sourceApp, 'message-catalogs') + path.sep), 'Fixture source must remain in the explicit app source/catalog roots');
    const source = await readFile(filename, 'utf8');
    if (filename.endsWith('.json')) { compiled.set(filename, source); jsonFiles.add(filename); }
    else compiled.set(filename, ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
        esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX }, fileName: filename,
    }).outputText);
  }
  const modules = new Map();
  function load(filename) {
    if (replacements.has(filename)) return replacements.get(filename);
    if (modules.has(filename)) return modules.get(filename).exports;
    assert.ok(compiled.has(filename), `Unapproved client conversation fixture import: ${filename}`);
    if (jsonFiles.has(filename)) {
      const value = JSON.parse(compiled.get(filename)); modules.set(filename, { exports: value }); return value;
    }
    const entry = { exports: {} }; modules.set(filename, entry);
    function require(name) {
      if (name === 'server-only') return {};
      if (bareReplacements.has(name)) return bareReplacements.get(name);
      if (!name.startsWith('.') && !name.startsWith('@/')) return sourceRequire(name);
      const base = name.startsWith('@/') ? path.join(sourceApp, 'src', name.slice(2)) : path.resolve(path.dirname(filename), name);
      const targets = base.endsWith('.js') ? [`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`]
        : /\.(?:tsx?|json)$/.test(base) ? [base]
        : [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')];
      const target = targets.find(candidate => compiled.has(candidate) || replacements.has(candidate));
      assert.ok(target, `Unapproved fixture dependency: ${name}`);
      return load(target);
    }
    if (filename === sourceFile('configuration/authentication-access')) {
      const local = options.nativeBrowserOrigin === origin;
      const environment = Object.freeze({ NODE_ENV: local ? 'development' : 'production', BETTER_AUTH_URL: origin,
        HOSTNAME: 'localhost', PORT: local ? new URL(origin).port : '3000',
        ...(local ? { JAMBO_LOCAL_AUTH_ENABLED: 'true' } : {}) });
      new Function('require', 'module', 'exports', 'process', compiled.get(filename))(
        require, entry, entry.exports, Object.freeze({ env: environment }));
    } else new Function('require', 'module', 'exports', compiled.get(filename))(require, entry, entry.exports);
    return entry.exports;
  }
  return name => load(sourceFile(name));
}

export async function loadClientConversationHandler(services) {
  const load = await loadSources(transportNames, new Map([[file(clientService), services]]));
  return load(handler).createClientCaseConversationRequestHandler;
}

/** Add only the consumed locale-preference table to a disposable case fixture;
 * this renders trusted DDL in memory, not a migration or retained-DB action. */
export async function clientConversationPreferenceStatements() {
  const load = await loadSources(['database/authentication', 'database/staff-access',
    'database/tax-filing-cases', 'database/tax-filing-case-notifications'], new Map());
  const { generateDrizzleJson, generateMigration } = appRequire('drizzle-kit/api');
  const snapshot = generateDrizzleJson(load('database/tax-filing-case-notifications'));
  assert.deepEqual(Object.keys(snapshot.tables), ['public.tax_filing_case_notification_preference']);
  const statements = await generateMigration(generateDrizzleJson({}), snapshot);
  assert.equal(statements.filter(value => /^CREATE TABLE/.test(value)).length, 1);
  assert.ok(statements.every(value => /^(CREATE TABLE|ALTER TABLE)/.test(value)));
  return statements;
}

export async function createClientCaseConversationRuntime(pool, options) {
  const runtime = await createRuntime(pool, options);
  try {
    const replacements = new Map([
      [file('server/database'), { getDatabase: () => runtime.database }],
      [file('server/authentication/current-session'), {
        resolveCurrentSession: runtime.resolveCurrentSession, recheckCurrentSession: runtime.recheckCurrentSession,
      }],
      [file('server/authentication/session-access'), { recheckSessionAccess: runtime.recheckSessionAccess }],
      [file('server/staff-session/policy-selection'), { selectApplicationSessionPolicy: runtime.selectApplicationSessionPolicy }],
      [file('server/tax-filing-cases/conversations'), { replyAsClient: runtime.replyAsClient }],
      // Permission-only suites deliberately isolate delivery. Composed mail
      // suites pass the actual producer and actual delivery projection here.
      [file('server/tax-filing-cases/notifications'), options?.caseNotifications ?? {
        enqueueCaseReplyNotification: async () => 'not-requested', readCaseEmailDelivery: async () => new Map(),
      }],
    ]);
    const names = [clientService, ...transportNames, 'configuration/authentication-access',
      'server/authentication/account-session-policy', 'server/tax-filing-cases/transactions',
      'server/tax-filing-cases/document-model', 'features/client-account/intake-contracts',
      'server/tax-filing-cases/client-conversation-route', 'app/api/tax-filing-cases/conversation/route',
      'server/tax-filing-cases/notification-preferences',
      ...['authentication', 'staff-access', 'tax-filing-cases', 'tax-filing-case-messages',
        'tax-filing-case-notifications'].map(name => `database/${name}`)];
    const load = await loadSources(names, replacements, runtime.caseRequestOrigin, { nativeBrowserOrigin: options?.nativeBrowserOrigin });
    return { ...runtime, ...load(clientService), clientConversationRoute: load('app/api/tax-filing-cases/conversation/route') };
  } catch (error) {
    runtime.close();
    throw error;
  }
}
