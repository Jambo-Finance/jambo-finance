import { createFixture } from './fixture.mjs';
import { createRuntime } from './runtime.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const { Headers } = globalThis;

async function createCaseServiceFixture(t) {
  const fixture = await createFixture({ workspace: true });
  let runtime;
  t.after(async () => {
    runtime?.close();
    await fixture.close();
  });
  runtime = await createRuntime(fixture.pool);
  return { fixture, pool: fixture.pool, runtime };
}

describe('Client writes', () => {
  test('client tax filing cases: creation, replies, retries and revocation', { timeout: 120000 }, async (t) => {
    const { fixture, pool, runtime } = await createCaseServiceFixture(t);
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
});

describe('Staff writes', () => {
  test('tax filing case services: permissions, atomic writes and revocation races', { timeout: 120000 }, async (t) => {
    const { fixture, pool, runtime } = await createCaseServiceFixture(t);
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
});
