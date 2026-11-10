import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';
import { buildNeonRuntimeGrantStatements, getNeonRuntimeProfile } from '../../scripts/neon-runtime-profile.mjs';
import { createStaffWorkspaceFixture, createStaffWorkspaceRuntime } from './staff-workspace-fixture.mjs';

const { Pool } = createRequire(new URL('../../package.json', import.meta.url))('pg');
const role = 'fixture_workspace_runtime';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('workspace grants are explicit and preserve both existing profile modes byte for byte', () => {
  // Preserve the released default and optional cancellation contracts, including
  // SQL order. A workspace upgrade must opt in after its schema is available.
  for (const [options, profileHash, grantsHash] of [
    [{}, '19121e3d91b3f3654639502556847ba6484a940c4606b648ba390ce1277b683b',
      'e1b138d542cc0122e6d377a6a77dbd6fa642a4747a5aecccf676bed310441fa7'],
    [{ pendingSetupCancellation: true }, '53a7e21a20565cb271a595e2be858cad4b0d609fc740d93526998377ecbf83e9',
      '324640591d5610734f687ebccf19039b4a9439675dc31f1ddfa0a021a53502cc'],
  ]) {
    assert.equal(digest(getNeonRuntimeProfile(options)), profileHash);
    assert.equal(digest(buildNeonRuntimeGrantStatements(role, options)), grantsHash);
    assert.deepEqual(getNeonRuntimeProfile({ ...options, staffWorkspace: false }), getNeonRuntimeProfile(options));
  }
  for (const options of [{ staffWorkspace: 'true' }, { staffWorkspace: 1 }, { unknown: true }]) {
    assert.throws(() => getNeonRuntimeProfile(options), /INVALID_RUNTIME_PROFILE_OPTIONS/);
  }
  const baseline = getNeonRuntimeProfile(), enabled = getNeonRuntimeProfile({ staffWorkspace: true });
  assert.equal(enabled.version, 2);
  assert.equal(enabled.tables.length, 19);
  for (const row of baseline.tables.filter(row => row.table !== 'staff_access')) {
    assert.deepEqual(enabled.tables.find(value => value.table === row.table), row);
  }
  assert.throws(() => enabled.tables.find(row => row.table === 'staff_workspace_event').insert.push('operator_role'), TypeError);
  const optional = getNeonRuntimeProfile({ staffWorkspace: true, pendingSetupCancellation: true });
  assert.deepEqual(optional.tables.filter(row => row.table !== 'two_factor'), enabled.tables.filter(row => row.table !== 'two_factor'));
  assert.equal(optional.tables.find(row => row.table === 'two_factor').delete, true);
});

test('workspace runtime grants permit current services and deny authority/provenance changes', { timeout: 180_000 }, async t => {
  const fixture = await createStaffWorkspaceFixture(), owner = fixture.pool;
  let seedRuntime, runtime, pool;
  t.after(async () => {
    runtime?.close(); seedRuntime?.close();
    try { await pool?.end(); }
    finally { await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); }
  });
  seedRuntime = await createStaffWorkspaceRuntime(owner);
  async function person(admin = false) {
    const value = await seedRuntime.seed({ emailVerified: true });
    const authenticator = randomUUID(), recovery = randomUUID();
    await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
      recovery_codes_acknowledged_version=$3 WHERE id=$1`, [value.userId, authenticator, recovery]);
    await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'SYNTHETIC','SYNTHETIC',true)`, [randomUUID(), value.userId]);
    await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$2 WHERE id=$1`, [value.sessionId, authenticator]);
    if (admin) {
      await owner.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,'admin','active')`, [value.userId]);
      await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
        VALUES($1,'active',true,true)`, [value.userId]);
      await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
        VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
    }
    value.email = (await owner.query('SELECT email FROM "user" WHERE id=$1', [value.userId])).rows[0].email;
    return value;
  }
  const adminA = await person(true), adminB = await person(true), recipient = await person(), unused = await person();
  await owner.query('REVOKE ALL ON DATABASE postgres FROM PUBLIC');
  await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
  await owner.query(`GRANT CONNECT ON DATABASE postgres TO ${role}`);
  for (const statement of buildNeonRuntimeGrantStatements(role, { staffWorkspace: true })) await owner.query(statement);
  pool = new Pool({ ...owner.options, user: role, max: 3 });
  runtime = await createStaffWorkspaceRuntime(pool, { fixtureOwnerPool: owner });
  const services = runtime.createStaffWorkspaceServices();
  t.diagnostic('Fresh restricted login; saved workspace draft over isolated socket-only schema; synthetic native cookies/factor facts; no existing target or mail.');

  await t.test('effective privileges match every current column without blanket workspace INSERT/UPDATE', async () => {
    for (const table of getNeonRuntimeProfile({ staffWorkspace: true }).tables) {
      const relation = `public."${table.table}"`;
      const { rows } = await pool.query(`SELECT a.attname AS name,
        has_column_privilege(current_user,c.oid,a.attnum,'INSERT') AS insert,
        has_column_privilege(current_user,c.oid,a.attnum,'UPDATE') AS update
        FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
        WHERE c.oid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped`, [relation]);
      assert.ok(rows.length);
      for (const row of rows) assert.deepEqual(row, { name: row.name,
        insert: table.insert === true || Array.isArray(table.insert) && table.insert.includes(row.name),
        update: table.update.includes(row.name) }, `${table.table}.${row.name}`);
      if (Array.isArray(table.insert)) {
        const { rows: [rights] } = await pool.query(`SELECT
          has_table_privilege(current_user,$1,'INSERT') AS insert,
          has_table_privilege(current_user,$1,'UPDATE') AS update,
          has_table_privilege(current_user,$1,'DELETE') AS delete,
          has_table_privilege(current_user,$1,'TRUNCATE') AS truncate`, [relation]);
        assert.deepEqual(rights, { insert: false, update: false, delete: false, truncate: false });
      }
    }
  });

  await t.test('actual invitation/resend/cancel/accept/revoke services use only rendered rights', async () => {
    const first = await services.invite(adminA.headers, { email: unused.email, requestId: randomUUID() });
    const resent = await services.resendInvitation(adminA.headers, {
      invitationId: first.invitation.id, expectedRevision: 1, requestId: randomUUID() });
    assert.equal(resent.invitation.revision, 2);
    assert.equal((await services.cancelInvitation(adminA.headers, {
      invitationId: first.invitation.id, expectedRevision: 2, requestId: randomUUID() })).state, 'cancelled');
    const issue = await services.invite(adminA.headers, {
      email: recipient.email, canHandleCaseConversations: true, requestId: randomUUID() });
    assert.equal((await services.acceptInvitation(recipient.headers, {
      token: issue.delivery.token, requestId: randomUUID() })).role, 'staff');
    assert.equal((await services.admission(recipient.headers)).capabilities.caseConversations, true);
    assert.deepEqual((await owner.query('SELECT role,state FROM staff_workspace_membership WHERE user_id=$1', [recipient.userId])).rows[0],
      { role: 'staff', state: 'active' });
    await services.revokeStaff(adminA.headers, {
      targetUserId: recipient.userId, expectedRevision: 1, requestId: randomUUID(), reason: 'Synthetic revocation' });
    const again = await services.invite(adminA.headers, { email: recipient.email, requestId: randomUUID() });
    await services.acceptInvitation(recipient.headers, { token: again.delivery.token, requestId: randomUUID() });
    assert.deepEqual((await owner.query('SELECT can_handle_support,can_manage_support FROM staff_access WHERE user_id=$1', [recipient.userId])).rows[0],
      { can_handle_support: false, can_manage_support: false });
  });

  await t.test('actual Admin request/response lifecycle preserves management flags on suspension', async () => {
    const request = () => services.requestAdminRemoval(adminA.headers, {
      targetUserId: adminB.userId, expectedRevision: 1, requestId: randomUUID(), reason: 'Synthetic removal request' });
    const rejected = await request();
    assert.equal((await services.respondToAdminRemoval(adminB.headers, {
      removalRequestId: rejected.id, expectedRevision: 1, consent: false, requestId: randomUUID() })).state, 'rejected');
    const accepted = await request();
    assert.equal((await services.respondToAdminRemoval(adminB.headers, {
      removalRequestId: accepted.id, expectedRevision: 1, consent: true, requestId: randomUUID() })).state, 'accepted');
    assert.deepEqual((await owner.query('SELECT status,can_manage_support FROM staff_access WHERE user_id=$1', [adminB.userId])).rows[0],
      { status: 'suspended', can_manage_support: true });
  });

  await t.test('role, operator provenance, immutable invitation fields and Auth identity remain denied', async () => {
    for (const statement of [
      "UPDATE staff_workspace_membership SET role='admin' WHERE false",
      "INSERT INTO staff_workspace_membership(user_id,role,state) VALUES('forged','admin','active')",
      'UPDATE staff_workspace_event SET action=action WHERE false',
      "INSERT INTO staff_workspace_event(actor_kind,operator_role,target_user_id,action,request_id,payload_hash,resource_id,revision) VALUES('operator','forged','forged','workspace.bootstrapped',gen_random_uuid(),repeat('a',64),'forged',1)",
      'UPDATE staff_workspace_invitation SET email=email WHERE false',
      'UPDATE staff_workspace_invitation SET invited_by_user_id=invited_by_user_id WHERE false',
      'UPDATE staff_workspace_invitation SET can_handle_case_conversations=can_handle_case_conversations WHERE false',
      'UPDATE staff_workspace_admin_removal SET target_user_id=target_user_id WHERE false',
      'UPDATE staff_access SET can_manage_support=true WHERE false',
      "INSERT INTO staff_access(user_id,can_manage_support) VALUES('forged',true)",
      'UPDATE "user" SET email=email WHERE false', 'UPDATE account SET password=password WHERE false',
      'DELETE FROM staff_workspace_event WHERE false', 'CREATE TABLE forbidden_workspace_profile(id integer)',
    ]) await assert.rejects(pool.query(statement), error => error.code === '42501', statement);
  });

  await t.test('missing event write permission aborts the actual invitation transaction', async () => {
    await owner.query(`REVOKE INSERT(actor_session_id) ON staff_workspace_event FROM ${role}`);
    try {
      await assert.rejects(services.invite(adminA.headers, { email: unused.email, requestId: randomUUID() }),
        error => error.body?.code === 'WORKSPACE_UNAVAILABLE');
      assert.equal((await owner.query("SELECT count(*)::int AS n FROM staff_workspace_invitation WHERE email=$1 AND state='pending'", [unused.email])).rows[0].n, 0);
    } finally { await owner.query(`GRANT INSERT(actor_session_id) ON staff_workspace_event TO ${role}`); }
  });
});
