import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createFixture } from './fixture.mjs';
import { createRuntime } from './runtime.mjs';

const { Headers } = globalThis;

test('client tax filing cases: creation, replies, retries and revocation', { timeout: 120000 }, async (t) => {
  const fixture = await createFixture({ workspace: true });
  let runtime;
  t.after(async () => {
    runtime?.close();
    await fixture.close();
  });
  const { pool } = fixture;
  runtime = await createRuntime(pool);
  const client = await runtime.seed();
  const otherClient = await runtime.seed();
  const founder = await runtime.seed();
  const staff = await runtime.seed();
  const unverified = await runtime.seed({ emailVerified: false });
  for (const person of [founder, staff]) {
    await pool.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
      VALUES($1,'active',true,$2)`, [person.userId, person === founder]);
  }
  async function bootstrap(person) {
    await pool.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
      revision,staff_status,can_handle_support,can_manage_support)
      VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [person.userId, randomUUID()]);
  }
  await bootstrap(founder);

  t.diagnostic(`Client-service fixture: ${fixture.directory}; synthetic users, no routes or external email`);

  function creation(fields = {}) {
    return { taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(), ...fields };
  }
  async function newTaxFilingCase(person = client, fields = {}) {
    return runtime.createTaxFilingCase(person.headers, creation(fields));
  }
  function reply(filing, fields = {}) {
    return { taxFilingCaseId: filing.taxFilingCase.id, membershipRevision: filing.access.membershipRevision,
      clientRequestId: randomUUID(), body: 'Synthetic client reply', ...fields };
  }
  async function denied(work, status = 403, code) {
    await assert.rejects(work, (error) => {
      assert.equal(error.statusCode, status, error.message);
      if (code) assert.equal(error.body.code, code);
      return true;
    });
  }
  async function taxFilingCaseState(taxFilingCaseId) {
    return (await pool.query(`SELECT revision,last_message_number,
      (SELECT count(*)::int FROM tax_filing_case_message WHERE tax_filing_case_id=$1) AS messages,
      (SELECT count(*)::int FROM audit_event WHERE tax_filing_case_id=$1) AS audits
      FROM tax_filing_case WHERE id=$1`, [taxFilingCaseId])).rows[0];
  }
  async function creationState(person, requestId) {
    return (await pool.query(`SELECT
      (SELECT count(*)::int FROM tax_filing_case WHERE created_by_user_id=$1 AND creation_request_id=$2) AS "taxFilingCases",
      (SELECT count(*)::int FROM tax_filing_case_client_access a JOIN tax_filing_case c ON c.id=a.tax_filing_case_id
        WHERE c.created_by_user_id=$1 AND c.creation_request_id=$2) AS memberships,
      (SELECT count(*)::int FROM audit_event WHERE actor_user_id=$1 AND request_id=$2) AS audits`,
    [person.userId, requestId])).rows[0];
  }
  async function blocked(operation, blockerPid) {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      for (const pid of operation.pids) {
        if (pid === blockerPid) continue;
        const row = (await pool.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [blockerPid, pid])).rows[0];
        if (row.blocked) return pid;
      }
      await delay(5); // Observe PostgreSQL's ordering; never pick a winner by sleeping.
    }
    assert.fail('Expected an observed client-service lock wait');
  }
  async function outcome(operation, ok, status) {
    const result = await operation.done;
    assert.equal(result.ok, ok, result.error?.message);
    if (status) assert.equal(result.error?.statusCode, status);
    return result.value;
  }
  async function taxFilingCaseGate(taxFilingCaseId) {
    const connection = await pool.connect();
    await connection.query('BEGIN');
    await connection.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [taxFilingCaseId]);
    let released = false;
    return { pid: connection.processID, async release() {
      if (released) return;
      released = true;
      try { await connection.query('COMMIT'); }
      finally { connection.release(); }
    } };
  }
  // Test-only policy writer. Every membership mutation follows account→tax filing case
  // ordering and increments its generation. No product revoke/regrant API is added.
  async function membership(person, filing, active = false) {
    const connection = await pool.connect();
    try {
      await connection.query('BEGIN');
      await connection.query('SELECT id FROM "user" WHERE id=$1 FOR SHARE', [person.userId]);
      await connection.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.taxFilingCase.id]);
      const row = active
        ? (await connection.query(`UPDATE tax_filing_case_client_access SET revision=revision+1,
            revoked_at=NULL,revoked_by_user_id=NULL,revocation_reason=NULL
            WHERE tax_filing_case_id=$1 AND user_id=$2 RETURNING revision`, [filing.taxFilingCase.id, person.userId])).rows[0]
        : (await connection.query(`UPDATE tax_filing_case_client_access SET revision=revision+1,
            revoked_at=clock_timestamp(),revoked_by_user_id=$3,revocation_reason='Synthetic client revoke'
            WHERE tax_filing_case_id=$1 AND user_id=$2 RETURNING revision`, [filing.taxFilingCase.id, person.userId, founder.userId])).rows[0];
      assert.ok(row);
      await connection.query('COMMIT');
      return row.revision;
    } finally {
      try { await connection.query('ROLLBACK'); }
      finally { connection.release(); }
    }
  }
  async function awaitExpiry(person) {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const row = (await pool.query('SELECT expires_at<=clock_timestamp() AS expired FROM session WHERE id=$1', [person.sessionId])).rows[0];
      assert.ok(row);
      if (row.expired) return;
      await delay(5);
    }
    assert.fail('Expected database-observed session expiry');
  }
  async function auditFailure(requestId, action, work) {
    // Generated UUID and fixed action are trusted fixture constants, never input.
    await pool.query(`CREATE FUNCTION fail_client_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.request_id='${requestId}'::uuid AND NEW.action='${action}'
        THEN RAISE EXCEPTION 'Synthetic client audit failure'; END IF; RETURN NEW; END $$`);
    await pool.query('CREATE TRIGGER fail_client_audit BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION fail_client_audit()');
    try { await work(); }
    finally { await pool.query('DROP TRIGGER fail_client_audit ON audit_event'); await pool.query('DROP FUNCTION fail_client_audit()'); }
  }

  await t.test('creation derives the creator and self membership, defaults to draft and audits both writes', async () => {
    const command = creation();
    const saved = await runtime.createTaxFilingCase(client.headers, command);
    assert.deepEqual(saved, { taxFilingCase: { id: saved.taxFilingCase.id, taxYear: 2026, workflowState: 'DRAFT', revision: 1 },
      access: { kind: 'client', membershipRevision: 1 } });
    const row = (await pool.query('SELECT * FROM tax_filing_case WHERE id=$1', [saved.taxFilingCase.id])).rows[0];
    assert.equal(row.created_by_user_id, client.userId);
    assert.equal(row.service_code, 'individual_return');
    assert.equal(row.last_message_number, '0');
    const access = (await pool.query('SELECT * FROM tax_filing_case_client_access WHERE tax_filing_case_id=$1', [saved.taxFilingCase.id])).rows;
    assert.equal(access.length, 1);
    assert.equal(access[0].user_id, client.userId);
    assert.equal(access[0].granted_by_user_id, client.userId);
    assert.equal(access[0].revoked_at, null);
    const audits = (await pool.query('SELECT * FROM audit_event WHERE tax_filing_case_id=$1 ORDER BY action', [saved.taxFilingCase.id])).rows;
    assert.deepEqual(audits.map((event) => event.action), ['client.granted', 'tax_filing_case.created']);
    assert.ok(audits.every((event) => event.actor_kind === 'user' && event.actor_user_id === client.userId
      && event.actor_session_id === client.sessionId && event.request_id === command.creationRequestId));
    assert.doesNotThrow(() => JSON.stringify(saved));
  });
  await t.test('creation rejects absent/unverified sessions and forged or malformed input without writes', async () => {
    const command = creation();
    await denied(() => runtime.createTaxFilingCase(new Headers(), command), 401);
    await denied(() => runtime.createTaxFilingCase(unverified.headers, command));
    for (const fields of [{ taxYear: '2026' }, { taxYear: 1899 }, { taxYear: 10000 }, { taxYear: 2026.5 },
      { creationRequestId: 'invalid' }, { serviceCode: 'business_return' }, { createdByUserId: otherClient.userId },
      { workflowState: 'COMPLETED' }, { canManageSupport: true }, { userId: otherClient.userId }]) {
      await denied(() => runtime.createTaxFilingCase(client.headers, { ...command, ...fields }), 400);
    }
    assert.deepEqual(await creationState(client, command.creationRequestId), { taxFilingCases: 0, memberships: 0, audits: 0 });
  });
  await t.test('creation retries return one receipt; changed year with the same key conflicts', async () => {
    const command = creation();
    const first = await runtime.createTaxFilingCase(client.headers, command);
    assert.deepEqual(await runtime.createTaxFilingCase(client.headers, command), first);
    await denied(() => runtime.createTaxFilingCase(client.headers, { ...command, taxYear: 2025 }), 409, 'REQUEST_KEY_REUSED');
    assert.deepEqual(await creationState(client, command.creationRequestId), { taxFilingCases: 1, memberships: 1, audits: 2 });
  });
  await t.test('creation retry keys are scoped to the authenticated creator', async () => {
    const command = creation();
    const first = await runtime.createTaxFilingCase(client.headers, command);
    const second = await runtime.createTaxFilingCase(otherClient.headers, command);
    assert.notEqual(first.taxFilingCase.id, second.taxFilingCase.id);
    await denied(() => runtime.readTaxFilingCaseConversation(otherClient.headers, { taxFilingCaseId: first.taxFilingCase.id }));
    await denied(() => runtime.readTaxFilingCaseConversation(client.headers, { taxFilingCaseId: second.taxFilingCase.id }));
  });
  await t.test('new request keys permit separate tax filing cases for the same creator and year', async () => {
    const first = await newTaxFilingCase();
    const second = await newTaxFilingCase();
    assert.notEqual(first.taxFilingCase.id, second.taxFilingCase.id);
    assert.equal(first.taxFilingCase.taxYear, second.taxFilingCase.taxYear);
  });
  await t.test('simultaneous creation retries commit exactly one tax filing case, membership and audit pair', async () => {
    const command = creation();
    const results = await Promise.all([runtime.createTaxFilingCase(client.headers, command), runtime.createTaxFilingCase(client.headers, command)]);
    assert.deepEqual(results[0], results[1]);
    assert.deepEqual(await creationState(client, command.creationRequestId), { taxFilingCases: 1, memberships: 1, audits: 2 });
  });
  await t.test('a second creation-audit failure rolls back the tax filing case, membership and first audit', async () => {
    const command = creation();
    await auditFailure(command.creationRequestId, 'client.granted', async () => {
      await denied(() => runtime.createTaxFilingCase(client.headers, command), 500, 'TAX_FILING_CASE_OPERATION_UNAVAILABLE');
      assert.deepEqual(await creationState(client, command.creationRequestId), { taxFilingCases: 0, memberships: 0, audits: 0 });
    });
    await runtime.createTaxFilingCase(client.headers, command);
  });
  await t.test('creation retries check current membership before payload comparison and never regrant revoked access', async () => {
    const command = creation();
    const filing = await runtime.createTaxFilingCase(client.headers, command);
    await membership(client, filing);
    await denied(() => runtime.createTaxFilingCase(client.headers, command));
    await denied(() => runtime.createTaxFilingCase(client.headers, { ...command, taxYear: 2025 }));
    assert.deepEqual(await creationState(client, command.creationRequestId), { taxFilingCases: 1, memberships: 1, audits: 2 });
    assert.ok((await pool.query('SELECT revoked_at FROM tax_filing_case_client_access WHERE tax_filing_case_id=$1', [filing.taxFilingCase.id])).rows[0].revoked_at);
  });
  await t.test('creation denies a revoked session but permits a new same-user sign-in', async () => {
    const person = await runtime.seed();
    const command = creation();
    assert.equal((await runtime.native('sign-out', person)).status, 200);
    await denied(() => runtime.createTaxFilingCase(person.headers, command), 401);
    assert.deepEqual(await creationState(person, command.creationRequestId), { taxFilingCases: 0, memberships: 0, audits: 0 });
    const live = await runtime.signIn(person);
    const saved = await runtime.createTaxFilingCase(live.headers, command);
    assert.equal((await pool.query('SELECT created_by_user_id FROM tax_filing_case WHERE id=$1', [saved.taxFilingCase.id])).rows[0].created_by_user_id, person.userId);
  });
  await t.test('creation retry expiry after a tax filing case-lock wait returns no stale receipt or writes', async () => {
    const person = await runtime.seed();
    const command = creation();
    const filing = await runtime.createTaxFilingCase(person.headers, command);
    await pool.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [person.sessionId]);
    const gate = await taxFilingCaseGate(filing.taxFilingCase.id);
    try {
      const request = runtime.observe(() => runtime.createTaxFilingCase(person.headers, command));
      await blocked(request, gate.pid);
      await awaitExpiry(person);
      await gate.release();
      await outcome(request, false, 401);
    } finally { await gate.release(); }
    assert.deepEqual(await creationState(person, command.creationRequestId), { taxFilingCases: 1, memberships: 1, audits: 2 });
  });
  await t.test('client reply uses current membership, canonical text, server actor and a JSON-safe receipt', async () => {
    const filing = await newTaxFilingCase();
    const command = reply(filing, { body: ' First line\r\nSecond line ' });
    const saved = await runtime.replyAsClient(client.headers, command);
    assert.equal(saved.authorUserId, client.userId);
    assert.equal(saved.body, 'First line\nSecond line');
    assert.equal(saved.number, '1');
    assert.deepEqual(Object.keys(saved).sort(), ['authorUserId', 'body', 'createdAt', 'id', 'number']);
    assert.deepEqual(await runtime.replyAsClient(client.headers, { ...command, body: 'First line\nSecond line' }), saved);
    await denied(() => runtime.replyAsClient(client.headers, { ...command, body: 'Changed body' }), 409, 'REQUEST_KEY_REUSED');
    const audit = (await pool.query("SELECT * FROM audit_event WHERE tax_filing_case_id=$1 AND action='message.created'", [filing.taxFilingCase.id])).rows[0];
    assert.equal(audit.actor_user_id, client.userId);
    assert.equal(audit.actor_session_id, client.sessionId);
    assert.equal(audit.resource_id, saved.id);
    assert.deepEqual(await taxFilingCaseState(filing.taxFilingCase.id), { revision: 1, last_message_number: '1', messages: 1, audits: 3 });
    assert.doesNotThrow(() => JSON.stringify(saved));
  });
  await t.test('client reply rejects forged identity, wrong types and unsafe text before writing', async () => {
    const filing = await newTaxFilingCase();
    for (const fields of [{ authorUserId: founder.userId }, { actorUserId: founder.userId }, { grantId: randomUUID() },
      { attachments: [] }, { membershipRevision: '1' }, { membershipRevision: 0 }, { membershipRevision: 1.5 },
      { clientRequestId: 'invalid' }, { body: '' }, { body: ' '.repeat(8) }, { body: 'x'.repeat(32769) },
      { body: '\u0000' }, { body: '\ud800' }]) {
      await denied(() => runtime.replyAsClient(client.headers, reply(filing, fields)), 400);
    }
    assert.deepEqual(await taxFilingCaseState(filing.taxFilingCase.id), { revision: 1, last_message_number: '0', messages: 0, audits: 2 });
  });
  await t.test('staff or founder access cannot substitute for exact client membership', async () => {
    const filing = await newTaxFilingCase();
    const unrelated = await newTaxFilingCase(otherClient);
    await runtime.assignSupport(founder.headers, { taxFilingCaseId: filing.taxFilingCase.id, staffUserId: staff.userId,
      kind: 'primary', expectedTaxFilingCaseRevision: 1, reason: 'Synthetic assignment', requestId: randomUUID() });
    for (const person of [founder, staff, otherClient]) await denied(() => runtime.replyAsClient(person.headers, reply(filing)));
    await denied(() => runtime.replyAsClient(client.headers, reply(unrelated)));
    await denied(() => runtime.replyAsClient(client.headers, reply(filing, { membershipRevision: 2 })));
    await denied(() => runtime.replyAsClient(new Headers(), reply(filing)), 401);
    await denied(() => runtime.replyAsClient(unverified.headers, reply(filing)));
    assert.equal((await taxFilingCaseState(filing.taxFilingCase.id)).messages, 0);
  });
  await t.test('simultaneous duplicate client replies allocate one number, message and audit', async () => {
    const filing = await newTaxFilingCase();
    const command = reply(filing);
    const results = await Promise.all([runtime.replyAsClient(client.headers, command), runtime.replyAsClient(client.headers, command)]);
    assert.deepEqual(results[0], results[1]);
    assert.deepEqual(await taxFilingCaseState(filing.taxFilingCase.id), { revision: 1, last_message_number: '1', messages: 1, audits: 3 });
  });
  await t.test('simultaneous staff and client messages share one ordered tax filing case counter', async () => {
    const filing = await newTaxFilingCase();
    const grant = await runtime.assignSupport(founder.headers, { taxFilingCaseId: filing.taxFilingCase.id, staffUserId: staff.userId,
      kind: 'primary', expectedTaxFilingCaseRevision: 1, reason: 'Synthetic assignment', requestId: randomUUID() });
    const results = await Promise.all([
      runtime.replyAsClient(client.headers, reply(filing)),
      runtime.replyAsStaff(staff.headers, { taxFilingCaseId: filing.taxFilingCase.id, grantId: grant.grantId,
        clientRequestId: randomUUID(), body: 'Synthetic staff reply' }),
    ]);
    assert.deepEqual(results.map((message) => message.number).sort(), ['1', '2']);
    const history = await runtime.readTaxFilingCaseConversation(client.headers, { taxFilingCaseId: filing.taxFilingCase.id });
    assert.deepEqual(history.messages.map((message) => message.number), ['1', '2']);
    assert.deepEqual(await taxFilingCaseState(filing.taxFilingCase.id), { revision: 2, last_message_number: '2', messages: 2, audits: 5 });
  });
  await t.test('revoked client retries are denied before returning or comparing saved messages', async () => {
    const filing = await newTaxFilingCase();
    const command = reply(filing);
    await runtime.replyAsClient(client.headers, command);
    await membership(client, filing);
    const before = await taxFilingCaseState(filing.taxFilingCase.id);
    await denied(() => runtime.replyAsClient(client.headers, command));
    await denied(() => runtime.replyAsClient(client.headers, { ...command, body: 'Changed revoked retry' }));
    await denied(() => runtime.readTaxFilingCaseConversation(client.headers, { taxFilingCaseId: filing.taxFilingCase.id }));
    assert.deepEqual(await taxFilingCaseState(filing.taxFilingCase.id), before);
  });
  await t.test('regrant advances membership generation and cannot revive an old queued request', async () => {
    const filing = await newTaxFilingCase();
    const oldRequest = reply(filing);
    await runtime.replyAsClient(client.headers, oldRequest);
    const connection = await pool.connect();
    try {
      await connection.query('BEGIN');
      await connection.query('SELECT id FROM "user" WHERE id=$1 FOR SHARE', [client.userId]);
      await connection.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.taxFilingCase.id]);
      const queued = runtime.observe(() => runtime.replyAsClient(client.headers, oldRequest));
      await blocked(queued, connection.processID);
      // Test-only revoke/regrant under the same ordered policy lock. By the time
      // the old send resumes, membership is active again but its generation differs.
      await connection.query(`UPDATE tax_filing_case_client_access SET revision=revision+1,
        revoked_at=clock_timestamp(),revoked_by_user_id=$3,revocation_reason='Synthetic revoke'
        WHERE tax_filing_case_id=$1 AND user_id=$2`, [filing.taxFilingCase.id, client.userId, founder.userId]);
      await connection.query(`UPDATE tax_filing_case_client_access SET revision=revision+1,
        revoked_at=NULL,revoked_by_user_id=NULL,revocation_reason=NULL
        WHERE tax_filing_case_id=$1 AND user_id=$2`, [filing.taxFilingCase.id, client.userId]);
      await connection.query('COMMIT');
      await outcome(queued, false, 403);
    } finally { try { await connection.query('ROLLBACK'); } finally { connection.release(); } }
    assert.equal((await taxFilingCaseState(filing.taxFilingCase.id)).messages, 1);
    await denied(() => runtime.replyAsClient(client.headers, oldRequest));
    const saved = await runtime.replyAsClient(client.headers, reply(filing, { membershipRevision: 3 }));
    assert.equal(saved.number, '2');
    assert.equal((await runtime.readTaxFilingCaseConversation(client.headers, { taxFilingCaseId: filing.taxFilingCase.id })).access.membershipRevision, 3);
  });
  await t.test('client revocation winning the tax filing case lock denies a queued reply', async () => {
    const filing = await newTaxFilingCase();
    const gate = await taxFilingCaseGate(filing.taxFilingCase.id);
    try {
      const revocation = runtime.observe(() => membership(client, filing));
      const revokerPid = await blocked(revocation, gate.pid);
      const response = runtime.observe(() => runtime.replyAsClient(client.headers, reply(filing)));
      await blocked(response, revokerPid);
      await gate.release();
      await outcome(revocation, true);
      await outcome(response, false, 403);
    } finally { await gate.release(); }
    assert.equal((await taxFilingCaseState(filing.taxFilingCase.id)).messages, 0);
  });
  await t.test('client reply winning the tax filing case lock commits before revocation and later retries fail', async () => {
    const filing = await newTaxFilingCase();
    const command = reply(filing);
    const gate = await taxFilingCaseGate(filing.taxFilingCase.id);
    try {
      const response = runtime.observe(() => runtime.replyAsClient(client.headers, command));
      const replierPid = await blocked(response, gate.pid);
      const revocation = runtime.observe(() => membership(client, filing));
      await blocked(revocation, replierPid);
      await gate.release();
      await outcome(response, true);
      await outcome(revocation, true);
    } finally { await gate.release(); }
    await denied(() => runtime.replyAsClient(client.headers, command));
    assert.equal((await taxFilingCaseState(filing.taxFilingCase.id)).messages, 1);
  });
  await t.test('client audit failure rolls back its allocated number and message', async () => {
    const filing = await newTaxFilingCase();
    const command = reply(filing);
    await auditFailure(command.clientRequestId, 'message.created', async () => {
      await denied(() => runtime.replyAsClient(client.headers, command), 500, 'TAX_FILING_CASE_OPERATION_UNAVAILABLE');
      assert.deepEqual(await taxFilingCaseState(filing.taxFilingCase.id), { revision: 1, last_message_number: '0', messages: 0, audits: 2 });
    });
    assert.equal((await runtime.replyAsClient(client.headers, command)).number, '1');
  });
  await t.test('native single/all/other-session revocation denies client reads, replies and retries', async () => {
    for (const method of ['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
      const person = await runtime.seed();
      const filing = await newTaxFilingCase(person);
      const command = reply(filing);
      await runtime.replyAsClient(person.headers, command);
      const before = await taxFilingCaseState(filing.taxFilingCase.id);
      assert.equal((await runtime.native(method, person)).status, 200);
      await denied(() => runtime.replyAsClient(person.headers, command), 401);
      await denied(() => runtime.readTaxFilingCaseConversation(person.headers, { taxFilingCaseId: filing.taxFilingCase.id }), 401);
      await denied(() => runtime.createTaxFilingCase(person.headers, creation()), 401);
      assert.deepEqual(await taxFilingCaseState(filing.taxFilingCase.id), before);
    }
  });
  await t.test('client session expiry after a tax filing case-lock wait denies the queued write', async () => {
    const person = await runtime.seed();
    const filing = await newTaxFilingCase(person);
    await pool.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [person.sessionId]);
    const gate = await taxFilingCaseGate(filing.taxFilingCase.id);
    try {
      const response = runtime.observe(() => runtime.replyAsClient(person.headers, reply(filing)));
      await blocked(response, gate.pid);
      await awaitExpiry(person);
      await gate.release();
      await outcome(response, false, 401);
    } finally { await gate.release(); }
    assert.deepEqual(await taxFilingCaseState(filing.taxFilingCase.id), { revision: 1, last_message_number: '0', messages: 0, audits: 2 });
  });
  await t.test('expiry at the final client write rolls back previously inserted message and audit', async () => {
    const person = await runtime.seed();
    const filing = await newTaxFilingCase(person);
    await pool.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [person.sessionId]);
    let observed = false;
    const response = runtime.observe(() => runtime.replyAsClient(person.headers, reply(filing)), async (details, run) => {
      if (/^insert into "audit_event"/i.test(details.sql)) {
        observed = true;
        await awaitExpiry(person);
      }
      return run();
    });
    await outcome(response, false, 401);
    assert.equal(observed, true);
    assert.deepEqual(await taxFilingCaseState(filing.taxFilingCase.id), { revision: 1, last_message_number: '0', messages: 0, audits: 2 });
  });
  await t.test('staff suspension preserves independently granted own-client reply access', async () => {
    const person = await runtime.seed();
    await pool.query("INSERT INTO staff_access(user_id,status,can_handle_support) VALUES($1,'active',true)", [person.userId]);
    const filing = await newTaxFilingCase(person);
    const grant = await runtime.assignSupport(founder.headers, { taxFilingCaseId: filing.taxFilingCase.id, staffUserId: person.userId,
      kind: 'primary', expectedTaxFilingCaseRevision: 1, reason: 'Synthetic assignment', requestId: randomUUID() });
    await pool.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [person.userId]);
    await denied(() => runtime.replyAsStaff(person.headers, { taxFilingCaseId: filing.taxFilingCase.id, grantId: grant.grantId,
      clientRequestId: randomUUID(), body: 'Old staff grant' }));
    assert.equal((await runtime.replyAsClient(person.headers, reply(filing))).authorUserId, person.userId);
  });
});
