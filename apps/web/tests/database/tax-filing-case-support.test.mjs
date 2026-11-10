import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createFixture } from './fixture.mjs';
import { createRuntime } from './runtime.mjs';

const { Headers } = globalThis;

test('tax filing case services: permissions, atomic writes and revocation races', { timeout: 120000 }, async (t) => {
  const fixture = await createFixture({ workspace: true });
  let runtime;
  t.after(async () => {
    runtime?.close();
    await fixture.close();
  });
  const { pool } = fixture;
  runtime = await createRuntime(pool);
  const { assignSupport, revokeSupport, replyAsStaff, readTaxFilingCaseConversation } = runtime;
  const founder = await runtime.seed();
  const staff = await runtime.seed();
  const secondStaff = await runtime.seed();
  const customer = await runtime.seed();
  const stranger = await runtime.seed();
  const unverified = await runtime.seed({ emailVerified: false });
  for (const person of [founder, staff, secondStaff]) {
    await pool.query(`INSERT INTO staff_access (user_id, status, can_handle_support, can_manage_support)
      VALUES ($1, 'active', true, $2)`, [person.userId, person === founder]);
  }

  async function bootstrap(person) {
    await pool.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
      revision,staff_status,can_handle_support,can_manage_support)
      VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [person.userId, randomUUID()]);
  }
  await bootstrap(founder);

  async function newTaxFilingCase(person = customer) {
    const { rows: [row] } = await pool.query(`INSERT INTO tax_filing_case
      (tax_year, created_by_user_id, creation_request_id) VALUES (2026, $1, $2) RETURNING *`, [person.userId, randomUUID()]);
    await pool.query(`INSERT INTO tax_filing_case_client_access (tax_filing_case_id, user_id, granted_by_user_id)
      VALUES ($1, $2, $2)`, [row.id, person.userId]);
    return row;
  }
  function assignment(row, person = staff, fields = {}) {
    return { taxFilingCaseId: row.id, staffUserId: person.userId, kind: 'primary', expectedTaxFilingCaseRevision: 1,
      reason: 'Synthetic founder assignment', requestId: randomUUID(), ...fields };
  }
  async function assignedTaxFilingCase(person = staff) {
    const row = await newTaxFilingCase();
    const grant = await assignSupport(founder.headers, assignment(row, person));
    return { row, grant };
  }
  function reply(filing, fields = {}) {
    return { taxFilingCaseId: filing.row.id, grantId: filing.grant.grantId,
      clientRequestId: randomUUID(), body: 'Synthetic staff reply', ...fields };
  }
  function revoke(filing, fields = {}) {
    return { taxFilingCaseId: filing.row.id, grantId: filing.grant.grantId,
      expectedTaxFilingCaseRevision: filing.grant.taxFilingCaseRevision,
      requestId: randomUUID(), reason: 'Synthetic founder revocation', ...fields };
  }
  async function denied(work, status, code) {
    await assert.rejects(work, (error) => {
      assert.equal(error.statusCode, status, error.message);
      if (code) assert.equal(error.body.code, code);
      return true;
    });
  }
  async function counts(taxFilingCaseId) {
    const { rows: [row] } = await pool.query(`SELECT c.revision, c.last_message_number,
      (SELECT count(*)::int FROM tax_filing_case_message m WHERE m.tax_filing_case_id = c.id) AS messages,
      (SELECT count(*)::int FROM audit_event a WHERE a.tax_filing_case_id = c.id) AS audits,
      (SELECT count(*)::int FROM tax_filing_case_support_grant g WHERE g.tax_filing_case_id = c.id) AS grants
      FROM tax_filing_case c WHERE c.id = $1`, [taxFilingCaseId]);
    return row;
  }
  async function blocked(operation, blockerPid) {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      for (const pid of operation.pids) {
        if (pid === blockerPid) continue;
        const { rows: [row] } = await pool.query('SELECT $1 = ANY(pg_blocking_pids($2)) AS blocked', [blockerPid, pid]);
        if (row.blocked) return pid;
      }
      // Polling merely observes PostgreSQL locks; it does not choose the winner.
      await delay(5);
    }
    assert.fail('Expected an observed PostgreSQL lock wait');
  }
  async function taxFilingCaseGate(taxFilingCaseId) {
    const connection = await pool.connect();
    await connection.query('BEGIN');
    await connection.query('SELECT id FROM tax_filing_case WHERE id = $1 FOR UPDATE', [taxFilingCaseId]);
    let released = false;
    return { pid: connection.processID, async release() {
      if (released) return;
      released = true;
      try { await connection.query('COMMIT'); } finally { connection.release(); }
    } };
  }
  async function expectOutcome(operation, ok, status) {
    const result = await operation.done;
    assert.equal(result.ok, ok, result.error?.message);
    if (status) assert.equal(result.error?.statusCode, status);
    return result.value;
  }

  await t.test('founder assignment captures eligibility and audits server-owned identity', async () => {
    const row = await newTaxFilingCase();
    const command = assignment(row);
    const result = await assignSupport(founder.headers, command);
    const { rows: [grant] } = await pool.query('SELECT * FROM tax_filing_case_support_grant WHERE id = $1', [result.grantId]);
    assert.equal(grant.staff_user_id, staff.userId);
    assert.equal(grant.granted_by_user_id, founder.userId);
    assert.equal(grant.staff_revision, 1);
    assert.equal(result.taxFilingCaseRevision, 2);
    const { rows: [audit] } = await pool.query("SELECT * FROM audit_event WHERE tax_filing_case_id = $1 AND action = 'support.granted'", [row.id]);
    assert.equal(audit.actor_user_id, founder.userId);
    assert.equal(audit.actor_session_id, founder.sessionId);
    assert.equal(audit.resource_id, result.grantId);
    assert.deepEqual(await assignSupport(founder.headers, command), result);
    assert.deepEqual(await counts(row.id), { revision: 2, last_message_number: '0', messages: 0, audits: 1, grants: 1 });
    await denied(() => assignSupport(founder.headers, { ...command, reason: 'Changed payload' }), 409, 'REQUEST_KEY_REUSED');
  });

  await t.test('management capability without retained founder evidence cannot grant or revoke', async () => {
    const person = await runtime.seed();
    await pool.query("INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support) VALUES($1,'active',true,true)", [person.userId]);
    const filing = await assignedTaxFilingCase();
    const before = await counts(filing.row.id);
    await denied(() => assignSupport(person.headers, assignment(filing.row, secondStaff, {
      expectedTaxFilingCaseRevision: filing.grant.taxFilingCaseRevision,
    })), 403);
    await denied(() => revokeSupport(person.headers, revoke(filing)), 403);
    assert.deepEqual(await counts(filing.row.id), before);
  });

  await t.test('ordinary staff cannot assign; founders can explicitly pick up their own tax filing case', async () => {
    const row = await newTaxFilingCase();
    await denied(() => assignSupport(staff.headers, assignment(row)), 403);
    await denied(() => assignSupport(customer.headers, assignment(row)), 403);
    await denied(() => assignSupport(stranger.headers, assignment(row)), 403);
    const grant = await assignSupport(founder.headers, assignment(row, founder));
    const result = await replyAsStaff(founder.headers, reply({ row, grant }));
    assert.equal(result.authorUserId, founder.userId);
  });

  await t.test('missing/unverified sessions, inactive targets and forged actor fields fail closed', async () => {
    const row = await newTaxFilingCase();
    await denied(() => assignSupport(new Headers(), assignment(row)), 401);
    await denied(() => readTaxFilingCaseConversation(unverified.headers, { taxFilingCaseId: row.id }), 403);
    await denied(() => assignSupport(founder.headers, assignment(row, stranger)), 403);
    await denied(() => assignSupport(founder.headers, { ...assignment(row), actorUserId: founder.userId }), 400);
    await denied(() => assignSupport(founder.headers, { ...assignment(row), expectedTaxFilingCaseRevision: '1' }), 400);
    assert.equal((await counts(row.id)).grants, 0);
  });

  await t.test('reassignment retains the old grant, escalation coexists, and stale revisions fail', async () => {
    const filing = await assignedTaxFilingCase();
    await denied(() => assignSupport(founder.headers, assignment(filing.row, secondStaff)), 409);
    const replacement = await assignSupport(founder.headers, assignment(filing.row, secondStaff, { expectedTaxFilingCaseRevision: 2 }));
    const escalation = await assignSupport(founder.headers, assignment(filing.row, staff, { kind: 'escalation', expectedTaxFilingCaseRevision: 3 }));
    assert.notEqual(replacement.grantId, filing.grant.grantId);
    assert.notEqual(escalation.grantId, filing.grant.grantId);
    const history = await pool.query('SELECT id, revoked_at FROM tax_filing_case_support_grant WHERE tax_filing_case_id = $1', [filing.row.id]);
    assert.equal(history.rowCount, 3);
    assert.equal(history.rows.filter((row) => row.revoked_at === null).length, 2);
    await denied(() => replyAsStaff(staff.headers, reply(filing)), 403);
    await replyAsStaff(staff.headers, reply({ row: filing.row, grant: escalation }));
    await replyAsStaff(secondStaff.headers, reply({ row: filing.row, grant: replacement }));
  });

  await t.test('founder revocation is idempotent and never restores its historical grant', async () => {
    const filing = await assignedTaxFilingCase();
    const command = revoke(filing);
    await denied(() => revokeSupport(staff.headers, command), 403);
    const result = await revokeSupport(founder.headers, command);
    assert.deepEqual(await revokeSupport(founder.headers, command), result);
    await denied(() => revokeSupport(founder.headers, { ...command, reason: 'Changed reason' }), 409);
    await denied(() => replyAsStaff(staff.headers, reply(filing)), 403);
    assert.equal((await counts(filing.row.id)).grants, 1);
  });

  await t.test('staff replies deduplicate canonical text and commit one counter/message/audit', async () => {
    const filing = await assignedTaxFilingCase();
    const command = reply(filing, { body: ' First line\r\nSecond line ' });
    const first = await replyAsStaff(staff.headers, command);
    const repeated = await replyAsStaff(staff.headers, { ...command, body: 'First line\nSecond line' });
    assert.deepEqual(repeated, first);
    assert.equal(first.number, '1');
    assert.equal(first.body, 'First line\nSecond line');
    await denied(() => replyAsStaff(staff.headers, { ...command, body: 'A different reply' }), 409, 'REQUEST_KEY_REUSED');
    assert.deepEqual(await counts(filing.row.id), { revision: 2, last_message_number: '1', messages: 1, audits: 2, grants: 1 });
    assert.doesNotThrow(() => JSON.stringify(first));
  });

  await t.test('wrong tax filing case, wrong assignee, forged author and unsupported attachments are denied', async () => {
    const filing = await assignedTaxFilingCase();
    const other = await newTaxFilingCase();
    await denied(() => replyAsStaff(secondStaff.headers, reply(filing)), 403);
    await denied(() => replyAsStaff(staff.headers, reply(filing, { taxFilingCaseId: other.id })), 403);
    await denied(() => replyAsStaff(customer.headers, reply(filing)), 403);
    await denied(() => replyAsStaff(staff.headers, { ...reply(filing), authorUserId: founder.userId }), 400);
    await denied(() => replyAsStaff(staff.headers, { ...reply(filing), attachments: ['private.pdf'] }), 400);
    for (const body of [' \t\n', 'é'.repeat(16385), '\u0000', '\ud800']) {
      await denied(() => replyAsStaff(staff.headers, reply(filing, { body })), 400);
    }
    assert.equal((await counts(filing.row.id)).messages, 0);
  });

  await t.test('conversation access is bounded, paginated and independent of document custody', async () => {
    const filing = await assignedTaxFilingCase();
    for (let i = 0; i < 3; i++) await replyAsStaff(staff.headers, reply(filing, { body: `Reply ${i + 1}` }));
    const first = await readTaxFilingCaseConversation(customer.headers, { taxFilingCaseId: filing.row.id, limit: 2 });
    assert.equal(first.access.kind, 'client');
    assert.deepEqual(first.messages.map((message) => message.number), ['1', '2']);
    assert.equal(first.nextAfter, '2');
    const second = await readTaxFilingCaseConversation(staff.headers, { taxFilingCaseId: filing.row.id, after: first.nextAfter, limit: 2 });
    assert.equal(second.access.kind, 'staff');
    assert.deepEqual(second.messages.map((message) => message.number), ['3']);
    assert.equal(second.nextAfter, null);
    assert.equal((await readTaxFilingCaseConversation(founder.headers, { taxFilingCaseId: filing.row.id })).access.kind, 'manager');
    assert.deepEqual(Object.keys(first.taxFilingCase).sort(), ['id', 'revision', 'taxYear', 'workflowState']);
    assert.equal('documents' in first, false);
    assert.equal('token' in first, false);
    await denied(() => readTaxFilingCaseConversation(stranger.headers, { taxFilingCaseId: filing.row.id }), 403, 'TAX_FILING_CASE_ACCESS_DENIED');
    await denied(() => readTaxFilingCaseConversation(stranger.headers, { taxFilingCaseId: randomUUID() }), 403, 'TAX_FILING_CASE_ACCESS_DENIED');
    await denied(() => readTaxFilingCaseConversation(customer.headers, { taxFilingCaseId: filing.row.id, limit: 51 }), 400);
    await denied(() => readTaxFilingCaseConversation(customer.headers, { taxFilingCaseId: filing.row.id, after: '90071992547409930000' }), 400);
  });

  await t.test('authorization precedes retrieving a saved reply after grant revocation', async () => {
    const filing = await assignedTaxFilingCase();
    const command = reply(filing);
    await replyAsStaff(staff.headers, command);
    await revokeSupport(founder.headers, revoke(filing));
    await denied(() => replyAsStaff(staff.headers, command), 403);
    await denied(() => readTaxFilingCaseConversation(staff.headers, { taxFilingCaseId: filing.row.id }), 403);
    assert.equal((await counts(filing.row.id)).messages, 1);
  });

  await t.test('concurrent duplicate replies produce one number, message and audit', async () => {
    const filing = await assignedTaxFilingCase();
    const command = reply(filing);
    const results = await Promise.all([replyAsStaff(staff.headers, command), replyAsStaff(staff.headers, command)]);
    assert.deepEqual(results[0], results[1]);
    assert.deepEqual(await counts(filing.row.id), { revision: 2, last_message_number: '1', messages: 1, audits: 2, grants: 1 });
  });

  await t.test('revocation winning the tax filing case lock denies a queued reply', async () => {
    const filing = await assignedTaxFilingCase();
    const gate = await taxFilingCaseGate(filing.row.id);
    try {
      const revocation = runtime.observe(() => revokeSupport(founder.headers, revoke(filing)));
      const revokerPid = await blocked(revocation, gate.pid);
      const response = runtime.observe(() => replyAsStaff(staff.headers, reply(filing)));
      await blocked(response, revokerPid);
      await gate.release();
      await expectOutcome(revocation, true);
      await expectOutcome(response, false, 403);
    } finally { await gate.release(); }
    assert.equal((await counts(filing.row.id)).messages, 0);
  });

  await t.test('reply winning the tax filing case lock commits before revocation, then retries are denied', async () => {
    const filing = await assignedTaxFilingCase();
    const command = reply(filing);
    const gate = await taxFilingCaseGate(filing.row.id);
    try {
      const response = runtime.observe(() => replyAsStaff(staff.headers, command));
      const replierPid = await blocked(response, gate.pid);
      const revocation = runtime.observe(() => revokeSupport(founder.headers, revoke(filing)));
      await blocked(revocation, replierPid);
      await gate.release();
      await expectOutcome(response, true);
      await expectOutcome(revocation, true);
    } finally { await gate.release(); }
    await denied(() => replyAsStaff(staff.headers, command), 403);
    assert.equal((await counts(filing.row.id)).messages, 1);
  });

  await t.test('a fixture audit failure rolls back reply counter and message', async () => {
    const filing = await assignedTaxFilingCase();
    const command = reply(filing);
    await pool.query(`CREATE FUNCTION fail_tax_filing_case_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.request_id = '${command.clientRequestId}'::uuid THEN RAISE EXCEPTION 'synthetic private SQL'; END IF; RETURN NEW; END $$`);
    await pool.query('CREATE TRIGGER fail_tax_filing_case_audit BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION fail_tax_filing_case_audit()');
    try {
      await assert.rejects(() => replyAsStaff(staff.headers, command), (error) => {
        assert.equal(error.statusCode, 500);
        assert.equal(error.body.code, 'TAX_FILING_CASE_OPERATION_UNAVAILABLE');
        assert.equal(error.message.includes('synthetic private SQL'), false);
        return true;
      });
      assert.deepEqual(await counts(filing.row.id), { revision: 2, last_message_number: '0', messages: 0, audits: 1, grants: 1 });
    } finally {
      await pool.query('DROP TRIGGER fail_tax_filing_case_audit ON audit_event');
      await pool.query('DROP FUNCTION fail_tax_filing_case_audit()');
    }
    await replyAsStaff(staff.headers, command);
  });

  await t.test('assignment audit failure rolls back replacement, history and tax filing case revision', async () => {
    const filing = await assignedTaxFilingCase();
    const command = assignment(filing.row, secondStaff, { expectedTaxFilingCaseRevision: 2 });
    await pool.query(`CREATE FUNCTION fail_assignment_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.request_id = '${command.requestId}'::uuid AND NEW.action = 'support.granted' THEN RAISE EXCEPTION 'synthetic failure'; END IF; RETURN NEW; END $$`);
    await pool.query('CREATE TRIGGER fail_assignment_audit BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION fail_assignment_audit()');
    const before = await counts(filing.row.id);
    try {
      await denied(() => assignSupport(founder.headers, command), 500);
      assert.deepEqual(await counts(filing.row.id), before);
      const { rows: [grant] } = await pool.query('SELECT revoked_at FROM tax_filing_case_support_grant WHERE id = $1', [filing.grant.grantId]);
      assert.equal(grant.revoked_at, null);
    } finally {
      await pool.query('DROP TRIGGER fail_assignment_audit ON audit_event');
      await pool.query('DROP FUNCTION fail_assignment_audit()');
    }
  });

  await t.test('native session revocation winning first denies replies and saved retries', async () => {
    for (const method of ['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
      const person = await runtime.seed();
      await pool.query("INSERT INTO staff_access (user_id, status, can_handle_support) VALUES ($1, 'active', true)", [person.userId]);
      const filing = await assignedTaxFilingCase(person);
      const command = reply(filing);
      await replyAsStaff(person.headers, command);
      const response = await runtime.native(method, person);
      assert.equal(response.status, 200);
      await denied(() => replyAsStaff(person.headers, command), 401);
      await denied(() => readTaxFilingCaseConversation(person.headers, { taxFilingCaseId: filing.row.id }), 401);
      assert.equal((await counts(filing.row.id)).messages, 1);
    }
  });

  await t.test('native session deletion waits for an authorized reply transaction', async () => {
    for (const method of ['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
      const person = await runtime.seed();
      await pool.query("INSERT INTO staff_access (user_id, status, can_handle_support) VALUES ($1, 'active', true)", [person.userId]);
      const filing = await assignedTaxFilingCase(person);
      const command = reply(filing);
      const gate = await taxFilingCaseGate(filing.row.id);
      try {
        const response = runtime.observe(() => replyAsStaff(person.headers, command));
        const replierPid = await blocked(response, gate.pid);
        const logout = runtime.observe(() => runtime.native(method, person));
        await blocked(logout, replierPid);
        await gate.release();
        await expectOutcome(response, true);
        assert.equal((await expectOutcome(logout, true)).status, 200);
      } finally { await gate.release(); }
      await denied(() => replyAsStaff(person.headers, command), 401);
    }
  });

  await t.test('queued native deletion wins before a reply can acquire the actor session', async () => {
    for (const method of ['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
      const person = await runtime.seed();
      await pool.query("INSERT INTO staff_access (user_id, status, can_handle_support) VALUES ($1, 'active', true)", [person.userId]);
      const filing = await assignedTaxFilingCase(person);
      const connection = await pool.connect();
      await connection.query('BEGIN');
      await connection.query('SELECT id FROM session WHERE id = $1 FOR UPDATE', [person.sessionId]);
      let revocation;
      let response;
      try {
        revocation = runtime.observe(() => runtime.native(method, person));
        const revokerPid = await blocked(revocation, connection.processID);
        response = runtime.observe(() => replyAsStaff(person.headers, reply(filing)));
        await blocked(response, revokerPid);
        await connection.query('COMMIT');
      } finally {
        await connection.query('ROLLBACK'); connection.release();
      }
      assert.equal((await expectOutcome(revocation, true)).status, 200);
      await expectOutcome(response, false, 401);
      assert.equal((await counts(filing.row.id)).messages, 0);
    }
  });

  await t.test('expiry while waiting for the tax filing case lock rejects without a partial reply', async () => {
    const person = await runtime.seed();
    await pool.query("INSERT INTO staff_access (user_id, status, can_handle_support) VALUES ($1, 'active', true)", [person.userId]);
    const filing = await assignedTaxFilingCase(person);
    await pool.query("UPDATE session SET expires_at = clock_timestamp() + interval '1 second' WHERE id = $1", [person.sessionId]);
    const gate = await taxFilingCaseGate(filing.row.id);
    try {
      const response = runtime.observe(() => replyAsStaff(person.headers, reply(filing)));
      await blocked(response, gate.pid);
      for (;;) {
        const { rows: [time] } = await pool.query('SELECT expires_at <= clock_timestamp() AS expired FROM session WHERE id = $1', [person.sessionId]);
        if (time.expired) break;
        await delay(10);
      }
      await gate.release();
      await expectOutcome(response, false, 401);
    } finally { await gate.release(); }
    assert.equal((await counts(filing.row.id)).messages, 0);
  });

  await t.test('global staff suspension winning first denies a queued reply', async () => {
    const person = await runtime.seed();
    await pool.query("INSERT INTO staff_access (user_id, status, can_handle_support) VALUES ($1, 'active', true)", [person.userId]);
    const filing = await assignedTaxFilingCase(person);
    const connection = await pool.connect();
    await connection.query('BEGIN');
    await connection.query('SELECT id FROM "user" WHERE id = $1 FOR SHARE', [person.userId]);
    await connection.query('SELECT user_id FROM staff_access WHERE user_id = $1 FOR UPDATE', [person.userId]);
    let response;
    try {
      response = runtime.observe(() => replyAsStaff(person.headers, reply(filing)));
      await blocked(response, connection.processID);
      await connection.query("UPDATE staff_access SET status = 'suspended', revision = revision + 1 WHERE user_id = $1", [person.userId]);
      await connection.query('COMMIT');
    } finally {
      await connection.query('ROLLBACK'); connection.release();
    }
    await expectOutcome(response, false, 403);
    assert.equal((await counts(filing.row.id)).messages, 0);
    // Reactivation is a new eligibility generation, never a resurrection.
    await pool.query("UPDATE staff_access SET status = 'active', revision = revision + 1 WHERE user_id = $1", [person.userId]);
    await denied(() => replyAsStaff(person.headers, reply(filing)), 403);
    const replacement = await assignSupport(founder.headers, assignment(filing.row, person, { expectedTaxFilingCaseRevision: 2 }));
    await replyAsStaff(person.headers, reply({ row: filing.row, grant: replacement }));
  });

  await t.test('reply winning first makes suspension wait, then later access is denied', async () => {
    const person = await runtime.seed();
    await pool.query("INSERT INTO staff_access (user_id, status, can_handle_support) VALUES ($1, 'active', true)", [person.userId]);
    const filing = await assignedTaxFilingCase(person);
    const command = reply(filing);
    const gate = await taxFilingCaseGate(filing.row.id);
    try {
      const response = runtime.observe(() => replyAsStaff(person.headers, command));
      const replierPid = await blocked(response, gate.pid);
      // This fixture-only eligibility writer tests the row-lock boundary; a
      // production staff-administration service is not implemented here.
      const suspension = runtime.observe(() => pool.query("UPDATE staff_access SET status = 'suspended', revision = revision + 1 WHERE user_id = $1", [person.userId]));
      await blocked(suspension, replierPid);
      await gate.release();
      await expectOutcome(response, true);
      await expectOutcome(suspension, true);
    } finally { await gate.release(); }
    await denied(() => replyAsStaff(person.headers, command), 403);
    await denied(() => readTaxFilingCaseConversation(person.headers, { taxFilingCaseId: filing.row.id }), 403);
    assert.equal((await counts(filing.row.id)).messages, 1);
  });

  await t.test('staff suspension preserves separately granted own-client access', async () => {
    const person = await runtime.seed();
    await pool.query("INSERT INTO staff_access (user_id, status, can_handle_support) VALUES ($1, 'suspended', true)", [person.userId]);
    const row = await newTaxFilingCase(person);
    const result = await readTaxFilingCaseConversation(person.headers, { taxFilingCaseId: row.id });
    assert.equal(result.access.kind, 'client');
    await pool.query(`UPDATE tax_filing_case_client_access SET revision = revision + 1, revoked_at = clock_timestamp(),
      revoked_by_user_id = $1, revocation_reason = 'Fixture membership policy' WHERE tax_filing_case_id = $2`, [founder.userId, row.id]);
    await denied(() => readTaxFilingCaseConversation(person.headers, { taxFilingCaseId: row.id }), 403);
  });

  await t.test('removing founder capability also denies assignment retries', async () => {
    const person = await runtime.seed();
    await pool.query("INSERT INTO staff_access (user_id, status, can_handle_support, can_manage_support) VALUES ($1, 'active', true, true)", [person.userId]);
    await bootstrap(person);
    const row = await newTaxFilingCase();
    const command = assignment(row);
    await assignSupport(person.headers, command);
    await pool.query('UPDATE staff_access SET can_manage_support = false, revision = revision + 1 WHERE user_id = $1', [person.userId]);
    await denied(() => assignSupport(person.headers, command), 403);
  });

  await t.test('the real Auth session binding rejects copied identity and changed credentials', async () => {
    const person = await runtime.seed();
    const binding = await runtime.resolveCurrentSession(person.headers);
    assert.equal(Object.isFrozen(binding), true);
    assert.deepEqual(Object.keys(binding).sort(), ['sessionId', 'userId']);
    await denied(() => runtime.database.transaction(async (transaction) => {
      await transaction.execute('SELECT id FROM "user" ORDER BY id FOR SHARE');
      await runtime.recheckCurrentSession(transaction, { ...binding });
    }), 401);
    await pool.query('UPDATE session SET token = $1 WHERE id = $2', [randomUUID(), person.sessionId]);
    await denied(() => runtime.database.transaction(async (transaction) => {
      await transaction.execute('SELECT id FROM "user" ORDER BY id FOR SHARE');
      await runtime.recheckCurrentSession(transaction, binding);
    }), 401);
  });

  await t.test('expiry at the final write rolls back even after earlier checks passed', async () => {
    const person = await runtime.seed();
    await pool.query("INSERT INTO staff_access (user_id, status, can_handle_support) VALUES ($1, 'active', true)", [person.userId]);
    const filing = await assignedTaxFilingCase(person);
    await pool.query("UPDATE session SET expires_at = clock_timestamp() + interval '1 second' WHERE id = $1", [person.sessionId]);
    const connection = await pool.connect();
    await connection.query('BEGIN');
    await connection.query('LOCK TABLE audit_event IN SHARE MODE');
    let response;
    try {
      response = runtime.observe(() => replyAsStaff(person.headers, reply(filing)));
      await blocked(response, connection.processID);
      for (;;) {
        const { rows: [time] } = await pool.query('SELECT expires_at <= clock_timestamp() AS expired FROM session WHERE id = $1', [person.sessionId]);
        if (time.expired) break;
        await delay(10);
      }
      await connection.query('COMMIT');
    } finally {
      await connection.query('ROLLBACK'); connection.release();
    }
    await expectOutcome(response, false, 401);
    assert.deepEqual(await counts(filing.row.id), { revision: 2, last_message_number: '0', messages: 0, audits: 1, grants: 1 });
  });

  await t.test('ordinary staff get uniform denial even when an assignment snapshot changes', async () => {
    const row = await newTaxFilingCase();
    let changedSnapshot = false;
    const operation = runtime.observe(() => assignSupport(staff.headers, assignment(row)), async (details, run) => {
      const result = await run();
      if (!changedSnapshot && /from "tax_filing_case_support_grant"/.test(details.sql)) {
        changedSnapshot = true;
        await assignSupport(founder.headers, assignment(row));
      }
      return result;
    });
    await expectOutcome(operation, false, 403);
    assert.equal(changedSnapshot, true);
  });

  await t.test('a nonfounder manager gets denial before a changed assignment snapshot is disclosed', async () => {
    const manager = await runtime.seed();
    await pool.query("INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support) VALUES($1,'active',true,true)", [manager.userId]);
    const row = await newTaxFilingCase();
    let changedSnapshot = false;
    const operation = runtime.observe(() => assignSupport(manager.headers, assignment(row)), async (details, run) => {
      const result = await run();
      if (!changedSnapshot && /from "tax_filing_case_support_grant"/.test(details.sql)) {
        changedSnapshot = true;
        await assignSupport(founder.headers, assignment(row));
      }
      return result;
    });
    await expectOutcome(operation, false, 403);
    assert.equal(changedSnapshot, true);
  });

  await t.test('tax filing case writes use ordered locks and one connection without session cleanup inside', async () => {
    const filing = await assignedTaxFilingCase();
    const operation = runtime.observe(() => replyAsStaff(staff.headers, reply(filing)));
    await expectOutcome(operation, true);
    const queries = operation.queries;
    const userLock = queries.findIndex(({ sql }) => /from "user"/.test(sql) && /for share/.test(sql));
    const sessionLock = queries.findIndex(({ sql }) => /from "session"/.test(sql) && /for share/.test(sql));
    const staffLock = queries.findIndex(({ sql }) => /from "staff_access"/.test(sql) && /for share/.test(sql));
    const taxFilingCaseLock = queries.findIndex(({ sql }) => /from "tax_filing_case"/.test(sql) && /for update/.test(sql));
    assert.ok(userLock >= 0 && sessionLock > userLock && staffLock > sessionLock && taxFilingCaseLock > staffLock);
    const begin = queries.findIndex(({ sql }) => /^begin\b/i.test(sql));
    const commit = queries.findIndex(({ sql }) => /^commit\b/i.test(sql));
    assert.ok(begin < userLock && commit > taxFilingCaseLock);
    const transactionQueries = queries.slice(begin, commit + 1);
    assert.equal(new Set(transactionQueries.map(({ processId }) => processId)).size, 1);
    assert.equal(transactionQueries.some(({ sql }) => /^delete\b/i.test(sql)), false);
    assert.ok(transactionQueries.filter(({ sql }) => /clock_timestamp/.test(sql)).length >= 3);
  });

  t.diagnostic(`Service fixture ${fixture.directory}; real installed Auth session APIs, no public routes or external email`);
});
