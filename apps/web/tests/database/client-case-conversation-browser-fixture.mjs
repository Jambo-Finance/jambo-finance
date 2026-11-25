import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { createGeneralSupportFixture } from './general-support-fixture.mjs';
import { clientConversationPreferenceStatements, createClientCaseConversationRuntime, loadSources } from './client-case-conversation-runtime.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const { Pool } = require('pg');
const { Response } = globalThis;
const file = name => path.join(app, 'src', `${name}.ts`);

async function parentHandlers(runtime) {
  const names = [
    'database/authentication', 'database/staff-access', 'database/staff-workspace', 'database/audit-events',
    'database/tax-filing-cases', 'database/general-support',
    'server/authentication/account-session-policy', 'server/authentication/session-policy-handler',
    'server/authentication/own-account', 'server/authentication/account-handler',
    'server/general-support/capabilities',
    'server/staff-workspace/contracts', 'server/staff-workspace/validation', 'server/staff-workspace/access',
    'server/staff-workspace/services', 'server/staff-workspace/http-handler',
    'server/staff-workspace/transport', 'server/staff-session/http-handler',
    'configuration/authentication-access',
  ];
  const replacements = new Map([
    [file('server/database'), { getDatabase: () => runtime.database }],
    // Exercise the real heartbeat handler without reading local trace configuration.
    [file('server/authentication/database-trace'), { traceAuthRequest: (_operation, work) => work() }],
    [file('server/authentication/current-session'), runtime],
    [file('server/authentication/session-access'), runtime],
    [file('server/tax-filing-cases/case-lists'), runtime],
    [file('server/tax-filing-cases/conversations'), runtime],
    [file('server/staff-session/policy-selection'), runtime],
    [file('server/staff-session/founder-evidence'), runtime],
    [file('server/staff-workspace/invitation-email'), { deliverStaffInvitation: async () => {
      throw new Error('Live invitation mail is forbidden in the client conversation browser fixture');
    } }],
  ]);
  const load = await loadSources(names, replacements, runtime.caseRequestOrigin);
  return { account: load('server/authentication/account-handler').handleAccountRequest,
    workspace: load('server/staff-workspace/transport').handleWorkspaceRequest,
    workspaceSession: load('server/staff-workspace/transport').handleWorkspaceSessionRequest };
}

/** Full current Account/Workspace parents share ONE native fixture identity
 * runtime. The four general-support tables are real solely because current
 * Workspace admission reads that module's actual capability service.
 * prepareMail may add the reviewed disposable queue/schema/adapter and expose
 * fake-SES step/inspection controls; no live sender is accepted by this host. */
export async function createClientCaseConversationBrowserFixture({ prepareMail } = {}) {
  assert.ok(prepareMail === undefined || typeof prepareMail === 'function');
  const fixture = await createGeneralSupportFixture();
  const owner = fixture.pool, runtimeRole = 'fixture_client_case_browser';
  let pool, runtime, mail, closed = false, closing;
  async function close() {
    if (closed) return;
    if (closing) return closing;
    closing = (async () => {
      const failures = []; let timer;
      try { await mail?.close?.(); } catch (error) { failures.push(error); }
      try { runtime?.close(); } catch (error) { failures.push(error); }
      try { if (pool) await Promise.race([pool.end(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Owned browser runtime pool did not drain')), 3000);
      })]); } catch (error) { failures.push(error); }
      finally { clearTimeout(timer); }
      try { await fixture.close(); closed = true; } catch (error) { failures.push(error); }
      if (failures.length) throw new AggregateError(failures, 'Owned client case browser cleanup failed');
    })();
    return closing;
  }
  try {
    for (const statement of await clientConversationPreferenceStatements()) await owner.query(statement);
    await owner.query(`CREATE ROLE ${runtimeRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    for (const statement of buildNeonRuntimeGrantStatements(runtimeRole, { staffWorkspace: true, intake: true })) await owner.query(statement);
    await owner.query(`GRANT SELECT ON public.general_support_staff_access TO ${runtimeRole}`);
    // Current ordinary-Staff admission reads General eligibility FOR SHARE.
    // PostgreSQL requires one UPDATE column for that lock; no General approval
    // insertion, status change or membership-revision write is needed here.
    await owner.query(`GRANT UPDATE(revision) ON public.general_support_staff_access TO ${runtimeRole}`);
    await owner.query(`GRANT SELECT,INSERT ON public.tax_filing_case_notification_preference TO ${runtimeRole}`);
    await owner.query(`GRANT UPDATE(membership_revision,locale,updated_at) ON public.tax_filing_case_notification_preference TO ${runtimeRole}`);
    // The parent coordinator supplies queue setup only after its shared engine
    // contract is reviewed. This helper itself never installs schema in retained DBs.
    mail = await prepareMail?.({ owner, runtimeRole });
    assert.ok(!mail || mail.liveEmail === false, 'Any mail plugin must explicitly forbid live email');
    pool = new Pool({ ...owner.options, user: runtimeRole, max: 3, application_name: 'client_case_browser_fixture' });
    const { rows: [identity] } = await pool.query(`SELECT current_user AS role,session_user AS login,
      inet_server_addr() AS address,r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
      has_schema_privilege(current_user,'public','CREATE') AS schema_create
      FROM pg_roles r WHERE r.rolname=current_user`);
    assert.equal(identity.role, runtimeRole); assert.equal(identity.login, runtimeRole); assert.equal(identity.address, null);
    for (const key of ['rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolreplication', 'rolbypassrls', 'schema_create']) assert.equal(identity[key], false);
    runtime = await createClientCaseConversationRuntime(pool, { fixtureOwnerPool: owner, ...mail?.runtimeOptions });
    await mail?.connect?.({ pool, runtime });
    const parents = await parentHandlers(runtime), origin = runtime.caseRequestOrigin;

    async function person(name, kind) {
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
      if (kind === 'founder') await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
        revision,staff_status,can_handle_support,can_manage_support)
        VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [actor.userId, randomUUID()]);
      return Object.assign(actor, { name, kind });
    }
    const actors = Object.freeze({ client: await person('Synthetic First Client Full Name', 'client'),
      spouse: await person('Synthetic Second Client Full Name', 'client'),
      founder: await person('Synthetic Founder Full Name', 'founder'), staff: await person('Synthetic Assigned Support Full Name', 'staff') });
    const taxFilingCase = (await runtime.createTaxFilingCase(actors.client.headers, {
      taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
    })).taxFilingCase;
    await owner.query(`INSERT INTO tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id)
      VALUES($1,$2,$3)`, [taxFilingCase.id, actors.spouse.userId, actors.founder.userId]);

    const latestSessions = new Map(Object.entries(actors));
    async function freshSession(key) {
      assert.ok(Object.hasOwn(actors, key));
      const actor = actors[key];
      const { rows: [before] } = await owner.query('SELECT two_factor_enabled FROM "user" WHERE id=$1', [actor.userId]);
      let current;
      try {
        await owner.query('UPDATE "user" SET two_factor_enabled=false WHERE id=$1', [actor.userId]);
        current = await runtime.signIn(actor);
      } finally { await owner.query('UPDATE "user" SET two_factor_enabled=$2 WHERE id=$1', [actor.userId, before.two_factor_enabled]); }
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
        factor_authenticator_version=(SELECT authenticator_version FROM "user" WHERE id=$1),
        factor_recovery_codes_version=NULL,factor_passkey_id=NULL WHERE id=$2 AND user_id=$1`, [actor.userId, current.sessionId]);
      latestSessions.set(key, current);
      return current;
    }
    async function revokeMembership(key) {
      assert.ok(key === 'client' || key === 'spouse');
      const connection = await owner.connect();
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT id FROM "user" WHERE id=$1 FOR SHARE', [actors[key].userId]);
        await connection.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [taxFilingCase.id]);
        await connection.query(`UPDATE tax_filing_case_client_access SET revision=revision+1,
          revoked_at=clock_timestamp(),revoked_by_user_id=$3,revocation_reason='Synthetic browser membership removal'
          WHERE tax_filing_case_id=$1 AND user_id=$2`, [taxFilingCase.id, actors[key].userId, actors.founder.userId]);
        await connection.query('COMMIT');
      } finally { try { await connection.query('ROLLBACK'); } finally { connection.release(); } }
    }
    async function revokeSession(key) {
      assert.ok(Object.hasOwn(actors, key));
      // Native sign-out removes this exact most-recent browser session. Its
      // cookie deliberately remains in the browser so the next API proves that
      // server-side deletion denies it. A later operator sign-in is a new test.
      const response = await runtime.native('sign-out', latestSessions.get(key));
      assert.equal(response.status, 200);
    }
    async function dispatch(request) {
      const url = new URL(request.url);
      if (url.origin !== origin) return new Response(null, { status: 403 });
      if (url.pathname.startsWith('/api/account/')) return parents.account(request, { origin });
      if (url.pathname === '/api/staff-workspace') return parents.workspace(request);
      if (url.pathname.startsWith('/api/staff-workspace/session/')) return parents.workspaceSession(request);
      const entry = url.pathname === '/api/tax-filing-cases/conversation' ? runtime.clientConversationRoute
        : url.pathname === '/api/tax-filing-cases/workspace' ? runtime.caseRoutes.workspace
          : url.pathname === '/api/tax-filing-cases/inbox' ? runtime.caseRoutes.inbox : null;
      return entry?.[request.method] ? entry[request.method](request) : new Response(null, { status: 404 });
    }
    return { fixture, owner, pool, runtime, actors, taxFilingCase, origin, dispatch, freshSession,
      revokeMembership, revokeSession, latestSessions,
      mail: { enabled: Boolean(mail), step: mail?.step, inspect: mail?.inspect }, close };
  } catch (error) {
    try { await close(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'Client case browser setup and cleanup failed', { cause: cleanup }); }
    throw error;
  }
}
