import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import process from 'node:process';
import test from 'node:test';
import { URL } from 'node:url';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { createFixture } from './fixture.mjs';
import { createRuntime } from './runtime.mjs';

const require = createRequire(new URL('../../package.json', import.meta.url));
const { Pool } = require('pg');
const { Headers, Request } = globalThis;
const runtimeRole = 'fixture_case_api_runtime';
const publicKeys = ['NODE_ENV', 'BETTER_AUTH_URL', 'HOSTNAME', 'PORT'];

test('actual case API entries integrate native cookies, resource policy and restricted PostgreSQL services', { timeout: 120000 }, async t => {
  const originalPublicEnvironment = Object.fromEntries(publicKeys.map(key => [key, process.env[key]]));
  // Current session timing reads registered Workspace membership even when the
  // caller has only a case grant. Rehearse the current schema, not a pre-0009 one.
  const fixture = await createFixture({ workspace: true });
  const owner = fixture.pool;
  let pool, runtime;
  t.after(async () => {
    runtime?.close();
    try { if (pool) await pool.end(); }
    finally {
      await fixture.close();
      await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
      assert.deepEqual(Object.fromEntries(publicKeys.map(key => [key, process.env[key]])), originalPublicEnvironment);
    }
  });
  t.diagnostic(`Owned socket-only fixture ${fixture.directory}; actual route/config/services, no application DB, network or mail`);
  await owner.query(`CREATE ROLE ${runtimeRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  for (const statement of buildNeonRuntimeGrantStatements(runtimeRole)) await owner.query(statement);
  // Match the current session-policy consumer's narrow read; case access does
  // not need the Staff Workspace mutation/operator profile.
  await owner.query(`GRANT SELECT ON staff_workspace_membership TO ${runtimeRole}`);
  pool = new Pool({ ...owner.options, user: runtimeRole, max: 3, application_name: 'case_api_integration_fixture' });
  const { rows: [membershipPrivileges] } = await pool.query(`SELECT
    has_table_privilege(current_user,'staff_workspace_membership','SELECT') AS can_select,
    has_any_column_privilege(current_user,'staff_workspace_membership','INSERT') AS can_insert,
    has_any_column_privilege(current_user,'staff_workspace_membership','UPDATE') AS can_update,
    has_table_privilege(current_user,'staff_workspace_membership','DELETE') AS can_delete`);
  assert.deepEqual(membershipPrivileges, { can_select: true, can_insert: false, can_update: false, can_delete: false });
  runtime = await createRuntime(pool, { fixtureOwnerPool: owner });
  const origin = runtime.caseRequestOrigin;

  // Owner-written synthetic assurance facts isolate the real resource policy.
  // Native MFA issuance/ceremonies remain covered by Auth/connected-browser tests.
  async function assurance(person) {
    const authenticatorVersion = randomUUID(), recoveryVersion = randomUUID();
    await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,
      recovery_codes_version=$3,recovery_codes_acknowledged_version=$3 WHERE id=$1`,
    [person.userId, authenticatorVersion, recoveryVersion]);
    await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'synthetic-unused-secret','synthetic-unused-encrypted-codes',true)`, [randomUUID(), person.userId]);
    await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$2,factor_recovery_codes_version=NULL,factor_passkey_id=NULL WHERE id=$1`,
    [person.sessionId, authenticatorVersion]);
  }
  async function person({ name = 'Synthetic Support Person', staff = false, founder = false,
    manager = founder, assured = true } = {}) {
    const value = await runtime.seed();
    await owner.query('UPDATE "user" SET name=$2 WHERE id=$1', [value.userId, name]);
    if (staff || manager) await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
      VALUES($1,'active',true,$2)`, [value.userId, manager]);
    if (founder) await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
      revision,staff_status,can_handle_support,can_manage_support)
      VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
    if (assured) await assurance(value);
    return value;
  }
  const founder = await person({ founder: true, name: 'Synthetic Founder Name' });
  const client = await person({ name: 'Synthetic Client Name' });
  const worker = await person({ staff: true, name: 'Synthetic Assigned Support' });
  const unassigned = await person({ staff: true, name: 'Synthetic Unassigned Support' });
  const nonFounderManager = await person({ manager: true, name: 'Synthetic Manager Without Founder Evidence' });

  function request(actor, resource, payload, extras = {}) {
    const headers = new Headers(actor?.headers);
    for (const [key, value] of Object.entries({ host: new URL(origin).host, origin,
      'content-type': 'application/json', 'sec-fetch-site': 'same-origin',
      'x-forwarded-host': new URL(origin).host, 'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
      'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8', ...extras.headers })) headers.set(key, value);
    return new Request(origin + (extras.pathname ?? `/api/tax-filing-cases/${resource}`), {
      method: 'POST', headers, body: JSON.stringify(payload),
    });
  }
  function privateResponse(response) {
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
  async function api(actor, resource, payload, expected = 200) {
    const response = await runtime.caseRoutes[resource].POST(request(actor, resource, payload));
    assert.equal(response.status, expected);
    privateResponse(response);
    const value = await response.json();
    assert.ok(!JSON.stringify(value).includes(actor?.token ?? 'unrepresented-private-token'));
    return value;
  }
  async function conversation(actor, operation, input, expected = 200) {
    return api(actor, 'workspace', { operation, input }, expected);
  }
  async function newCase() {
    return (await runtime.createTaxFilingCase(client.headers, { taxYear: 2026,
      serviceCode: 'individual_return', creationRequestId: randomUUID() })).taxFilingCase;
  }
  async function assign(filing, target = worker, fields = {}, actor = founder) {
    const current = (await owner.query('SELECT revision FROM tax_filing_case WHERE id=$1', [filing.id])).rows[0].revision;
    const command = { taxFilingCaseId: filing.id, staffUserId: target.userId, kind: 'primary',
      expectedTaxFilingCaseRevision: current, reason: 'Synthetic routed founder assignment', requestId: randomUUID(), ...fields };
    return { receipt: await conversation(actor, 'assign', command), command };
  }
  function reply(filing, grantId, fields = {}) {
    return { taxFilingCaseId: filing.id, grantId, clientRequestId: randomUUID(),
      body: 'Synthetic routed staff reply', ...fields };
  }
  async function caseCounts(id) {
    return (await owner.query(`SELECT revision,last_message_number,
      (SELECT count(*)::int FROM tax_filing_case_message WHERE tax_filing_case_id=$1) AS messages,
      (SELECT count(*)::int FROM audit_event WHERE tax_filing_case_id=$1) AS audits
      FROM tax_filing_case WHERE id=$1`, [id])).rows[0];
  }

  await t.test('real route entries reject bad admission before any SQL or body read', async () => {
    for (const extras of [{ headers: { origin: 'https://foreign.invalid' } },
      { headers: { 'x-real-ip': '203.0.113.9' } }, { pathname: '/api/tax-filing-cases/workspace?role=founder' }]) {
      const input = request(founder, 'workspace', { operation: 'read', input: {} }, extras);
      const observed = runtime.observe(() => runtime.caseRoutes.workspace.POST(input));
      const result = await observed.done;
      assert.equal(result.ok, true);
      assert.equal(result.value.status, 404);
      assert.equal(input.bodyUsed, false);
      assert.deepEqual(observed.queries, []);
      privateResponse(result.value);
    }
    assert.equal(runtime.caseRoutes.workspace.runtime, 'nodejs');
    assert.equal(runtime.caseRoutes.inbox.dynamic, 'force-dynamic');
  });

  await t.test('founder list, picker, assignment and roster use real current names/roles and immutable receipts', async () => {
    const filing = await newCase();
    const candidates = await conversation(founder, 'staff', { taxFilingCaseId: filing.id });
    assert.ok(candidates.staff.some(row => row.userId === worker.userId && row.fullName === 'Synthetic Assigned Support'));
    const { receipt, command } = await assign(filing);
    assert.deepEqual(await conversation(founder, 'assign', command), receipt);
    const management = await api(founder, 'inbox', { scope: 'manager' });
    assert.equal(management.viewerUserId, founder.userId);
    const row = management.taxFilingCases.find(row => row.id === filing.id);
    assert.deepEqual(row.primarySupport, { userId: worker.userId, fullName: 'Synthetic Assigned Support',
      role: 'supportStaff', supportRole: 'primary' });
    const assigned = await api(worker, 'inbox', { scope: 'staff' });
    assert.ok(assigned.taxFilingCases.some(row => row.id === filing.id));
    const read = await conversation(worker, 'read', { taxFilingCaseId: filing.id });
    assert.equal(read.viewerUserId, worker.userId);
    assert.equal(read.workspace.permissions.staffReply.grantId, receipt.grantId);
    assert.ok(read.workspace.supportTeam.members.some(member => member.grantId === receipt.grantId));
    const team = await conversation(founder, 'team', { taxFilingCaseId: filing.id });
    assert.ok(team.members.some(member => member.userId === worker.userId && member.fullName === 'Synthetic Assigned Support'));
    const unauthorizedReply = await conversation(founder, 'reply', reply(filing, receipt.grantId), 403);
    assert.deepEqual(unauthorizedReply, { code: 'FORBIDDEN' });
  });

  await t.test('actual routed staff replies deduplicate and founder revoke blocks old read/retry without losing history', async () => {
    const filing = await newCase();
    const { receipt: grant } = await assign(filing);
    const command = reply(filing, grant.grantId, { body: ' First line\r\nSecond line ' });
    const saved = await conversation(worker, 'reply', command);
    assert.equal(saved.body, 'First line\nSecond line');
    assert.deepEqual(await conversation(worker, 'reply', command), saved);
    await conversation(worker, 'reply', { ...command, body: 'Conflicting reuse' }, 409);
    const revoke = { taxFilingCaseId: filing.id, grantId: grant.grantId,
      expectedTaxFilingCaseRevision: grant.taxFilingCaseRevision, reason: 'Synthetic routed founder removal', requestId: randomUUID() };
    const revoked = await conversation(founder, 'revoke', revoke);
    assert.deepEqual(await conversation(founder, 'revoke', revoke), revoked);
    const before = await caseCounts(filing.id);
    await conversation(worker, 'read', { taxFilingCaseId: filing.id }, 403);
    await conversation(worker, 'reply', command, 403);
    assert.deepEqual(await caseCounts(filing.id), before);
    assert.equal(before.messages, 1);
    const current = await conversation(founder, 'read', { taxFilingCaseId: filing.id });
    assert.equal(current.workspace.messages[0].id, saved.id);
    assert.equal(current.workspace.supportTeam.members.length, 0);
    const list = await api(worker, 'inbox', { scope: 'staff' });
    assert.ok(!list.taxFilingCases.some(row => row.id === filing.id));
    assert.ok((await owner.query('SELECT revoked_at FROM tax_filing_case_support_grant WHERE id=$1', [grant.grantId])).rows[0].revoked_at);
  });

  await t.test('clients, anonymous callers and unassigned staff cannot obtain internal case data or manage access', async () => {
    const filing = await newCase(); const { receipt: grant, command } = await assign(filing);
    for (const actor of [client, unassigned]) {
      await conversation(actor, 'read', { taxFilingCaseId: filing.id }, 403);
      await conversation(actor, 'reply', reply(filing, grant.grantId), 403);
      await conversation(actor, 'staff', { taxFilingCaseId: filing.id }, 403);
      await conversation(actor, 'assign', command, 403);
      await conversation(actor, 'revoke', { taxFilingCaseId: filing.id, grantId: grant.grantId,
        expectedTaxFilingCaseRevision: grant.taxFilingCaseRevision, requestId: randomUUID(), reason: 'Forbidden removal' }, 403);
      await api(actor, 'inbox', { scope: 'manager' }, 403);
    }
    await api(client, 'inbox', { scope: 'staff' }, 403);
    assert.deepEqual((await api(unassigned, 'inbox', { scope: 'staff' })).taxFilingCases, []);
    await conversation(null, 'read', { taxFilingCaseId: filing.id }, 401);
    await api(null, 'inbox', { scope: 'staff' }, 401);
    await api(founder, 'inbox', { scope: 'client' }, 400);
    await api(founder, 'inbox', { scope: 'manager', actorUserId: worker.userId }, 400);
  });

  await t.test('management flags without retained founder evidence do not allow picker, grant or revoke', async () => {
    const filing = await newCase(); const { receipt: grant, command } = await assign(filing);
    await conversation(nonFounderManager, 'staff', { taxFilingCaseId: filing.id }, 403);
    const before = await caseCounts(filing.id);
    await conversation(nonFounderManager, 'assign', { ...command, expectedTaxFilingCaseRevision: 2, requestId: randomUUID() }, 403);
    await conversation(nonFounderManager, 'revoke', { taxFilingCaseId: filing.id, grantId: grant.grantId,
      expectedTaxFilingCaseRevision: 2, requestId: randomUUID(), reason: 'No founder evidence' }, 403);
    assert.deepEqual(await caseCounts(filing.id), before);
  });

  await t.test('nonfounder denial precedes a changed grant-owner discovery conflict', async () => {
    const filing = await newCase();
    const { command } = await assign(filing);
    let changed = false;
    const operation = runtime.observe(() => runtime.caseRoutes.workspace.POST(request(nonFounderManager, 'workspace', {
      operation: 'assign', input: { ...command, expectedTaxFilingCaseRevision: 2, requestId: randomUUID() },
    })), async (query, run) => {
      const result = await run();
      if (!changed && /^select "id", "staff_user_id" from "tax_filing_case_support_grant"/i.test(query.sql)) {
        changed = true;
        await runtime.assignSupport(founder.headers, { taxFilingCaseId: filing.id, staffUserId: unassigned.userId,
          kind: 'escalation', expectedTaxFilingCaseRevision: 2, reason: 'Synthetic discovery changed', requestId: randomUUID() });
      }
      return result;
    });
    const result = await operation.done;
    assert.equal(result.ok, true);
    assert.equal(changed, true, 'Independent committed assignment changed the captured discovery snapshot');
    assert.equal(result.value.status, 403, 'Founder authorization must happen before conflict details');
    assert.deepEqual(await result.value.json(), { code: 'FORBIDDEN' });
  });

  await t.test('a password-only or incomplete account is denied by the mounted transaction policy', async () => {
    const target = await person({ staff: true, assured: false });
    const filing = await newCase(); const { receipt: grant } = await assign(filing, target);
    const before = await caseCounts(filing.id);
    await conversation(target, 'read', { taxFilingCaseId: filing.id }, 403);
    await conversation(target, 'reply', reply(filing, grant.grantId), 403);
    await api(target, 'inbox', { scope: 'staff' }, 403);
    assert.deepEqual(await caseCounts(filing.id), before);
  });

  await t.test('actual session lock, suspension and native session revocation defeat mounted reads/replies/lists', async () => {
    for (const change of ['lock', 'suspend', 'native-revoke']) {
      const target = await person({ staff: true }); const filing = await newCase();
      const { receipt: grant } = await assign(filing, target);
      assert.equal((await conversation(target, 'read', { taxFilingCaseId: filing.id })).viewerUserId, target.userId);
      if (change === 'lock') {
        const policy = await runtime.readSessionPolicyStatus(target.headers);
        assert.equal((await runtime.lockCurrentSignIn(target.headers, { signInId: policy.signInId })).state, 'locked');
      } else if (change === 'suspend') {
        await owner.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [target.userId]);
      } else assert.equal((await runtime.native('revoke-session', target)).status, 200);
      const status = change === 'native-revoke' ? 401 : 403;
      const before = await caseCounts(filing.id);
      await conversation(target, 'read', { taxFilingCaseId: filing.id }, status);
      await conversation(target, 'reply', reply(filing, grant.grantId), status);
      await api(target, 'inbox', { scope: 'staff' }, status);
      assert.deepEqual(await caseCounts(filing.id), before);
    }
  });
});
