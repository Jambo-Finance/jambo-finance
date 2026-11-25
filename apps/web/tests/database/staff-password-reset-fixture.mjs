import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { createFixture } from './fixture.mjs';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { buildPasswordResetGrantStatements } from '../../scripts/password-reset-permissions.mjs';

const { Headers, Request } = globalThis;

const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const { build } = createRequire(await realpath(path.join(app, 'node_modules/drizzle-kit/bin.cjs')))('esbuild');
const { Pool } = require('pg');
const { drizzle } = require('drizzle-orm/node-postgres');
const native = await import(require.resolve('better-auth/minimal'));
export const resetOrigin = 'https://staff-reset-native.example.test';
export const resetPassword = 'Synthetic-Staff-Reset-Original-Password-83!';
export const replacementPassword = 'Synthetic-Staff-Reset-Replacement-Password-94!';
const runtimeRole = 'fixture_staff_password_reset';

/** Bundle and import the actual server exports without initializing Auth or a database. */
export async function loadStaffPasswordResetRuntime(stateKey) {
  const global = `globalThis[${JSON.stringify(stateKey)}]`;
  const result = await build({
    stdin: { contents: `export { getAuthentication } from './authentication/server';
      export { resolveCurrentSession } from './authentication/current-session';
      export { requestStaffPasswordReset } from './staff-workspace/password-reset';`,
    resolveDir: path.join(app, 'src/server'), sourcefile: 'staff-reset-test-entry.ts', loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'node', target: 'node24', logLevel: 'silent',
    tsconfig: path.join(app, 'tsconfig.json'),
    define: { 'process.env.BETTER_AUTH_SECRET': JSON.stringify('synthetic-staff-reset-fixture-secret-64-characters-only-123456789'),
      'process.env.BETTER_AUTH_URL': JSON.stringify(resetOrigin), 'process.env.NODE_ENV': JSON.stringify('test') },
    plugins: [{ name: 'owned-staff-reset-infrastructure', setup(builder) {
      builder.onResolve({ filter: /^server-only$/ }, () => ({ path: 'server-only', namespace: 'staff-reset' }));
      builder.onResolve({ filter: /^better-auth\/minimal$/ }, () => ({ path: 'better-auth', namespace: 'staff-reset' }));
      builder.onResolve({ filter: /^next\/server$/ }, () => ({ path: 'next-server', namespace: 'staff-reset' }));
      builder.onLoad({ filter: /[/\\]src[/\\]server[/\\]database\.ts$/ }, () => ({
        contents: `export function getDatabase(){return ${global}.database;}`, loader: 'js' }));
      builder.onLoad({ filter: /[/\\]authentication[/\\]email\.ts$/ }, () => ({
        contents: `export async function sendVerificationEmail(){throw new Error('Unexpected verification mail');}
          export async function sendEmailVerificationOTP(){throw new Error('Unexpected verification code');}
          export async function sendPasswordResetEmail(data,request){
            const s=${global};s.attempts.push({data,request});
            if(s.onDeliver)await s.onDeliver(data,request);
            if(s.failMail)throw new Error('Synthetic private provider failure');
            s.mail.push({data,request});
          }`, loader: 'js' }));
      builder.onLoad({ filter: /.*/, namespace: 'staff-reset' }, ({ path: name }) => ({ contents: {
        'server-only': '',
        'next-server': `export function after(promise){${global}.tasks.push(Promise.resolve(promise));}`,
        'better-auth': `export function betterAuth(options){${global}.captured=options;return new Proxy({}, {
          get(_target,key){const a=${global}.auth;if(!a)throw new Error('Native fixture not initialized');
            const v=a[key];return typeof v==='function'?v.bind(a):v;}});}`,
      }[name], loader: 'js' }));
      builder.onResolve({ filter: /^[^./]/ }, ({ path: name, namespace, importer }) => {
        if (namespace === 'staff-reset' || name.startsWith('node:') || name.startsWith('@/')) return undefined;
        return { path: pathToFileURL(createRequire(importer || path.join(app, 'package.json')).resolve(name)).href, external: true };
      });
    } }],
  });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
}

/** Actual configured Auth and Staff code; only infrastructure and outgoing mail
 * are replaced. Native signed sessions use synthetic current factor facts. */
export async function createStaffPasswordResetFixture() {
  const fixture = await createFixture({ workspace: true }), owner = fixture.pool;
  let pool, closed = false;
  const key = '__staffPasswordReset_' + randomUUID().replaceAll('-', '_');
  const state = { captured: null, auth: null, database: null, mail: [], attempts: [], tasks: [],
    failMail: false, onDeliver: null, networkAttempts: 0 };
  globalThis[key] = state;
  const savedNetwork = { fetch: globalThis.fetch, httpRequest: http.request, httpGet: http.get,
    httpsRequest: https.request, httpsGet: https.get };
  function noNetwork() { state.networkAttempts++; throw new Error('External network forbidden in Staff reset fixture'); }
  async function close() {
    if (closed) return;
    closed = true;
    await Promise.allSettled(state.tasks);
    globalThis.fetch = savedNetwork.fetch;
    http.request = savedNetwork.httpRequest; http.get = savedNetwork.httpGet;
    https.request = savedNetwork.httpsRequest; https.get = savedNetwork.httpsGet;
    delete globalThis[key];
    try { await pool?.end(); } finally { await fixture.close(); }
  }
  try {
    await owner.query('REVOKE ALL ON DATABASE postgres FROM PUBLIC');
    await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await owner.query(`CREATE ROLE ${runtimeRole} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    await owner.query(`GRANT CONNECT ON DATABASE postgres TO ${runtimeRole}`);
    for (const sql of buildNeonRuntimeGrantStatements(runtimeRole, { pendingSetupCancellation: true, staffWorkspace: true })) {
      await owner.query(sql);
    }
    pool = new Pool({ ...owner.options, user: runtimeRole, max: 5, connectionTimeoutMillis: 5000,
      statement_timeout: 10000, query_timeout: 15000, application_name: 'staff-password-reset-fixture' });
    state.database = drizzle({ client: pool });
    globalThis.fetch = noNetwork; http.request = noNetwork; http.get = noNetwork;
    https.request = noNetwork; https.get = noNetwork;
    const runtime = await loadStaffPasswordResetRuntime(key);
    runtime.getAuthentication();
    assert.ok(state.captured?.database);
    state.auth = native.betterAuth({ ...state.captured, baseURL: resetOrigin,
      secret: 'synthetic-staff-reset-fixture-secret-64-characters-only-123456789', logger: { disabled: true } });
    const auth = state.auth, context = await auth.$context;
    let hash;
    async function signIn(email, password = resetPassword) {
      const response = await auth.api.signInEmail({ body: { email, password },
        headers: new Headers({ origin: resetOrigin, 'user-agent': 'owned-staff-reset-fixture' }), asResponse: true });
      const data = await response.json();
      const cookie = response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
      return { response, data, headers: new Headers({ origin: resetOrigin, cookie,
        host: new URL(resetOrigin).host, 'sec-fetch-site': 'same-origin', 'x-forwarded-for': '192.0.2.93' }) };
    }
    async function seed({ role, active = true, verified = true, ready = true, sessions = 1 } = {}) {
      const userId = randomUUID(), email = `staff-reset-${userId}@example.invalid`;
      await owner.query('INSERT INTO "user"(id,name,email,email_verified) VALUES($1,$2,$3,true)',
        [userId, 'Synthetic Staff Reset Account', email]);
      hash ??= await context.password.hash(resetPassword);
      await context.internalAdapter.createAccount({ userId, accountId: userId, providerId: 'credential', password: hash });
      const signed = [];
      for (let i = 0; i < sessions; i++) {
        const value = await signIn(email); assert.equal(value.response.status, 200);
        const row = (await owner.query('SELECT id FROM session WHERE user_id=$1 AND token=$2', [userId, value.data.token])).rows[0];
        assert.ok(row); signed.push({ ...value, sessionId: row.id });
      }
      if (ready) {
        const authenticator = randomUUID(), recovery = randomUUID();
        await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,
          recovery_codes_version=$3,recovery_codes_acknowledged_version=$3 WHERE id=$1`, [userId, authenticator, recovery]);
        await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
          VALUES($1,$2,'SYNTHETIC-NOT-REAL-CIPHERTEXT','SYNTHETIC-NOT-REAL-CODES',true)`, [randomUUID(), userId]);
        await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
          factor_authenticator_version=$2 WHERE user_id=$1`, [userId, authenticator]);
      }
      if (role) {
        await owner.query('INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,$2,$3)',
          [userId, role, active ? 'active' : 'revoked']);
        await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
          VALUES($1,$2,true,$3)`, [userId, active ? 'active' : 'suspended', role === 'admin']);
      }
      if (role === 'admin') await owner.query(`INSERT INTO audit_event
        (actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
        VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [userId, randomUUID()]);
      if (!verified) await owner.query('UPDATE "user" SET email_verified=false WHERE id=$1', [userId]);
      return { userId, email, sessionId: signed[0].sessionId, headers: signed[0].headers, sessions: signed };
    }
    function input(actor, target, extra = {}) {
      return { viewer: { userId: actor.userId, sessionId: actor.sessionId }, targetUserId: target.userId,
        expectedRevision: 1, expectedEmail: target.email, requestId: randomUUID(), ...extra };
    }
    const issue = (actor, value, locale = 'en') => runtime.requestStaffPasswordReset(actor.headers, value, { origin: resetOrigin, locale });
    async function applyDraft({ failAfterDrop = false } = {}) {
      assert.equal(typeof failAfterDrop, 'boolean');
      const sql = await readFile(path.join(app, 'migrations/drafts/staff-password-reset.sql'), 'utf8');
      const statements = sql.split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean);
      const client = await owner.connect();
      try {
        await client.query('BEGIN');
        for (const [index, statement] of statements.entries()) {
          if (index === 1 && failAfterDrop) await client.query('SELECT fixture_missing_reset_migration_function()');
          await client.query(statement);
        }
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
    }
    async function nativeReset(token, password = replacementPassword) {
      const response = await auth.handler(new Request(resetOrigin + '/api/auth/reset-password', {
        method: 'POST', headers: { origin: resetOrigin, 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.94' },
        body: JSON.stringify({ token, newPassword: password }),
      }));
      return { response, data: await response.json() };
    }
    async function applyPasswordResetPermissions() {
      for (const statement of buildPasswordResetGrantStatements(runtimeRole)) await owner.query(statement);
    }
    async function revokePasswordResetPermissions() {
      await owner.query(`REVOKE UPDATE ("password", "updated_at") ON TABLE "public"."account" FROM "${runtimeRole}"`);
    }
    async function clearLimits() { await owner.query('DELETE FROM rate_limit'); }
    return { ...fixture, owner, pool, state, runtime, auth, context, seed, input, issue, applyDraft,
      nativeReset, applyPasswordResetPermissions, revokePasswordResetPermissions, signIn, clearLimits, close };
  } catch (error) { await close(); throw error; }
}
