import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';
import process from 'node:process';
import test, { describe } from 'node:test';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { clientConversationPreferenceStatements, createClientCaseConversationRuntime } from './client-case-conversation-runtime.mjs';
import { createFixture } from './fixture.mjs';
import { createRuntime } from './runtime.mjs';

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

describe('Inbox', () => {
  test('filing inbox and refreshed workspace permissions', { timeout: 120000 }, async (t) => {
    const { fixture, pool, runtime } = await createCaseServiceFixture(t);
    const founder = await runtime.seed();
    const client = await runtime.seed();
    const otherClient = await runtime.seed();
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
    t.diagnostic('Private inbox fixture: ' + fixture.directory + '; synthetic users, no public routes or external email');

    async function newRequest(person = client) {
      return runtime.createTaxFilingCase(person.headers, {
        taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
      });
    }
    async function newStaff({ manager = false } = {}) {
      const person = await runtime.seed();
      await pool.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
      VALUES($1,'active',true,$2)`, [person.userId, manager]);
      return person;
    }
    async function assign(filing, person, fields = {}) {
      return runtime.assignSupport(founder.headers, {
        taxFilingCaseId: filing.taxFilingCase.id, staffUserId: person.userId,
        kind: 'primary', expectedTaxFilingCaseRevision: filing.taxFilingCase.revision,
        reason: 'Synthetic inbox assignment', requestId: randomUUID(), ...fields,
      });
    }
    async function workspace(person, filing) {
      return runtime.readTaxFilingCaseConversation(person.headers, { taxFilingCaseId: filing.taxFilingCase.id });
    }
    async function denied(work, status = 403, code) {
      await assert.rejects(work, (error) => {
        assert.equal(error.statusCode, status, error.message);
        if (code) assert.equal(error.body.code, code);
        return true;
      });
    }
    function ids(page) { return page.taxFilingCases.map((filing) => filing.id); }
    async function blocked(operation, blockerPid) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        for (const pid of operation.pids) {
          if (pid === blockerPid) continue;
          const row = (await pool.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [blockerPid, pid])).rows[0];
          if (row.blocked) return pid;
        }
        await delay(5); // Observe PostgreSQL locks; do not choose the winner by sleeping.
      }
      assert.fail('Expected an observed tax-filing-case inbox lock wait');
    }
    async function outcome(operation, ok, status, code) {
      const result = await operation.done;
      assert.equal(result.ok, ok, result.error?.message);
      if (status) assert.equal(result.error?.statusCode, status);
      if (code) assert.equal(result.error?.body.code, code);
      return result.value;
    }
    async function lockedRequest(person, filing) {
      const connection = await pool.connect();
      let released = false;
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT id FROM "user" WHERE id=$1 FOR SHARE', [person.userId]);
        await connection.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.taxFilingCase.id]);
        return { connection, pid: connection.processID, async release() {
          if (released) return;
          released = true;
          try { await connection.query('COMMIT'); } finally { connection.release(); }
        } };
      } catch (error) {
        try { await connection.query('ROLLBACK'); } finally { connection.release(); }
        throw error;
      }
    }
    async function changeMembership(person, filing, active = false) {
      const gate = await lockedRequest(person, filing);
      try {
        const row = active
          ? (await gate.connection.query(`UPDATE tax_filing_case_client_access SET revision=revision+1,
            revoked_at=NULL,revoked_by_user_id=NULL,revocation_reason=NULL
            WHERE tax_filing_case_id=$1 AND user_id=$2 RETURNING revision`, [filing.taxFilingCase.id, person.userId])).rows[0]
          : (await gate.connection.query(`UPDATE tax_filing_case_client_access SET revision=revision+1,
            revoked_at=clock_timestamp(),revoked_by_user_id=$3,revocation_reason='Synthetic inbox revoke'
            WHERE tax_filing_case_id=$1 AND user_id=$2 RETURNING revision`,
            [filing.taxFilingCase.id, person.userId, founder.userId])).rows[0];
        assert.ok(row);
        await gate.release();
        return row.revision;
      } finally { await gate.release(); }
    }
    async function suspend(person) {
      const connection = await pool.connect();
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT id FROM "user" WHERE id=$1 FOR SHARE', [person.userId]);
        await connection.query('SELECT user_id FROM staff_access WHERE user_id=$1 FOR UPDATE', [person.userId]);
        await connection.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [person.userId]);
        await connection.query('COMMIT');
      } finally { try { await connection.query('ROLLBACK'); } finally { connection.release(); } }
    }
    async function awaitExpiry(person) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const row = (await pool.query('SELECT expires_at<=clock_timestamp() AS expired FROM session WHERE id=$1', [person.sessionId])).rows[0];
        assert.ok(row);
        if (row.expired) return;
        await delay(5);
      }
      assert.fail('Expected database-observed expiry');
    }
    async function counts() {
      return (await pool.query(`SELECT
      (SELECT count(*)::int FROM staff_access) AS staff,
      (SELECT count(*)::int FROM tax_filing_case) AS requests,
      (SELECT count(*)::int FROM tax_filing_case_client_access) AS memberships,
      (SELECT count(*)::int FROM tax_filing_case_support_grant) AS grants,
      (SELECT count(*)::int FROM tax_filing_case_message) AS messages,
      (SELECT count(*)::int FROM audit_event) AS audits`)).rows[0];
    }
    function pauseAfterRequestLock(work) {
      let signalLocked;
      let releaseLock;
      const locked = new Promise((resolve) => { signalLocked = resolve; });
      const release = new Promise((resolve) => { releaseLock = resolve; });
      let observed = false;
      const operation = runtime.observe(work, async (details, run) => {
        const result = await run();
        if (!observed && /"tax_filing_case"/i.test(details.sql) && /\bfor share\b/i.test(details.sql)) {
          observed = true;
          signalLocked(details.processId);
          await release;
        }
        return result;
      });
      const observedLock = Promise.race([
        locked,
        operation.done.then((result) => assert.fail('Listing finished before its expected request lock: ' + (result.error?.message ?? 'unexpected completion'))),
        delay(4000, undefined, { ref: false }).then(() => assert.fail('Expected to observe the tax-filing-case SHARE lock')),
      ]);
      return { operation, locked: observedLock, release: releaseLock, observed: () => observed };
    }

    await t.test('default client scope lists only current active memberships', async () => {
      const person = await runtime.seed();
      const first = await newRequest(person);
      const second = await newRequest(person);
      const foreign = await newRequest(otherClient);
      const page = await runtime.listTaxFilingCases(person.headers);
      assert.deepEqual(new Set(ids(page)), new Set([first.taxFilingCase.id, second.taxFilingCase.id]));
      assert.ok(!ids(page).includes(foreign.taxFilingCase.id));
      assert.equal(page.nextCursor, null);
      assert.deepEqual(await runtime.listTaxFilingCases(person.headers, { scope: 'client' }), page);
    });
    await t.test('client listing follows membership rather than creator identity', async () => {
      const creator = await runtime.seed();
      const participant = await runtime.seed();
      const filing = await newRequest(creator);
      await changeMembership(creator, filing);
      await pool.query(`INSERT INTO tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id)
      VALUES($1,$2,$3)`, [filing.taxFilingCase.id, participant.userId, founder.userId]);
      assert.deepEqual(ids(await runtime.listTaxFilingCases(creator.headers)), []);
      assert.deepEqual(ids(await runtime.listTaxFilingCases(participant.headers)), [filing.taxFilingCase.id]);
    });
    await t.test('staff scope lists only exact effective assignments', async () => {
      const person = await newStaff();
      const otherStaff = await newStaff();
      const assigned = await newRequest();
      const foreign = await newRequest();
      await newRequest();
      await assign(assigned, person);
      await assign(foreign, otherStaff);
      assert.deepEqual(ids(await runtime.listTaxFilingCases(person.headers, { scope: 'staff' })), [assigned.taxFilingCase.id]);
      assert.deepEqual(ids(await runtime.listTaxFilingCases(person.headers, { scope: 'client' })), []);
    });
    await t.test('manager scope is explicit and ordinary clients or handlers cannot request it', async () => {
      await denied(() => runtime.listTaxFilingCases(client.headers, { scope: 'manager' }), 403, 'TAX_FILING_CASE_ACCESS_DENIED');
      await denied(() => runtime.listTaxFilingCases(staff.headers, { scope: 'manager' }), 403, 'TAX_FILING_CASE_ACCESS_DENIED');
      const manager = await newStaff({ manager: true });
      assert.deepEqual(ids(await runtime.listTaxFilingCases(manager.headers)), []);
      const page = await runtime.listTaxFilingCases(manager.headers, { scope: 'manager', limit: 50 });
      const expected = (await pool.query('SELECT id FROM tax_filing_case ORDER BY created_at,id LIMIT 50')).rows.map((row) => row.id);
      assert.deepEqual(ids(page), expected);
    });
    await t.test('verified sessions without eligibility cannot enter staff scope', async () => {
      await denied(() => runtime.listTaxFilingCases(client.headers, { scope: 'staff' }), 403);
      await denied(() => runtime.listTaxFilingCases(otherClient.headers, { scope: 'staff' }), 403);
    });
    await t.test('suspension removes staff scope while preserving separately granted client listing', async () => {
      const person = await newStaff();
      const own = await newRequest(person);
      const assigned = await newRequest();
      await assign(assigned, person);
      await suspend(person);
      await denied(() => runtime.listTaxFilingCases(person.headers, { scope: 'staff' }), 403);
      assert.deepEqual(ids(await runtime.listTaxFilingCases(person.headers)), [own.taxFilingCase.id]);
    });
    await t.test('revoked grants and stale eligibility generations disappear from staff listings', async () => {
      const person = await newStaff();
      const first = await newRequest();
      const second = await newRequest();
      const grant = await assign(first, person);
      await assign(second, person);
      await runtime.revokeSupport(founder.headers, { taxFilingCaseId: first.taxFilingCase.id,
        grantId: grant.grantId, expectedTaxFilingCaseRevision: grant.taxFilingCaseRevision,
        requestId: randomUUID(), reason: 'Synthetic list revocation' });
      assert.deepEqual(ids(await runtime.listTaxFilingCases(person.headers, { scope: 'staff' })), [second.taxFilingCase.id]);
      await pool.query('UPDATE staff_access SET revision=revision+1 WHERE user_id=$1', [person.userId]);
      assert.deepEqual(ids(await runtime.listTaxFilingCases(person.headers, { scope: 'staff' })), []);
    });
    await t.test('removing management capability denies manager scope without removing client rights', async () => {
      const person = await newStaff({ manager: true });
      const own = await newRequest(person);
      await pool.query('UPDATE staff_access SET can_manage_support=false,revision=revision+1 WHERE user_id=$1', [person.userId]);
      await denied(() => runtime.listTaxFilingCases(person.headers, { scope: 'manager' }), 403);
      assert.deepEqual(ids(await runtime.listTaxFilingCases(person.headers)), [own.taxFilingCase.id]);
    });
    await t.test('list DTOs contain only request metadata and no conversation or identity data', async () => {
      const filing = await newRequest();
      await runtime.replyAsClient(client.headers, { taxFilingCaseId: filing.taxFilingCase.id,
        membershipRevision: 1, clientRequestId: randomUUID(), body: 'Synthetic private message' });
      const page = await runtime.listTaxFilingCases(client.headers, { limit: 50 });
      for (const row of page.taxFilingCases) {
        assert.deepEqual(Object.keys(row).sort(), ['createdAt', 'id', 'revision', 'taxYear', 'workflowState']);
        assert.match(row.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
      }
      assert.ok(!JSON.stringify(page).includes('Synthetic private message'));
      assert.ok(!JSON.stringify(page).includes('example.invalid'));
    });
    await t.test('internal rows identify only the effective primary support worker', async () => {
      const person = await newStaff();
      const helper = await newStaff();
      const filing = await newRequest();
      await pool.query('UPDATE "user" SET name=$2 WHERE id=$1', [person.userId, '  Neema <Charles> & Family  ']);
      const primary = await assign(filing, person);
      await assign(filing, helper, { kind: 'escalation', expectedTaxFilingCaseRevision: primary.taxFilingCaseRevision });
      const page = await runtime.listTaxFilingCases(helper.headers, { scope: 'staff' });
      assert.equal(page.taxFilingCases.length, 1);
      assert.deepEqual(page.taxFilingCases[0].primarySupport, {
        userId: person.userId, fullName: 'Neema <Charles> & Family', role: 'supportStaff', supportRole: 'primary',
      });
      assert.ok(!JSON.stringify(page).includes('example.invalid'));
      const own = await runtime.listTaxFilingCases(client.headers, { limit: 50 });
      assert.equal(Object.hasOwn(own.taxFilingCases.find((row) => row.id === filing.taxFilingCase.id), 'primarySupport'), false);
    });
    await t.test('missing names remain explicit and do not become email addresses', async () => {
      const person = await newStaff();
      const filing = await newRequest();
      await pool.query('UPDATE "user" SET name=$2 WHERE id=$1', [person.userId, ' \n\t ']);
      await assign(filing, person);
      const page = await runtime.listTaxFilingCases(person.headers, { scope: 'staff' });
      assert.deepEqual(page.taxFilingCases[0].primarySupport, {
        userId: person.userId, fullName: null, role: 'supportStaff', supportRole: 'primary',
      });
      assert.ok(!JSON.stringify(page).includes('example.invalid'));
    });
    await t.test('founder labels require retained founder evidence, not management capability', async () => {
      const genericManager = await newStaff({ manager: true });
      const trueFounder = await newStaff({ manager: true });
      await bootstrap(trueFounder);
      const genericCase = await newRequest();
      const founderCase = await newRequest();
      await assign(genericCase, genericManager);
      await assign(founderCase, trueFounder);
      const genericPage = await runtime.listTaxFilingCases(genericManager.headers, { scope: 'staff' });
      const founderPage = await runtime.listTaxFilingCases(trueFounder.headers, { scope: 'staff' });
      assert.equal(genericPage.taxFilingCases[0].primarySupport.role, 'supportStaff');
      assert.equal(founderPage.taxFilingCases[0].primarySupport.role, 'founder');
    });
    await t.test('manager rows omit revoked, suspended and stale-generation primary support', async () => {
      for (const change of ['revoke', 'suspend', 'generation']) {
        const person = await newStaff();
        const filing = await newRequest();
        const grant = await assign(filing, person);
        if (change === 'revoke') await runtime.revokeSupport(founder.headers, {
          taxFilingCaseId: filing.taxFilingCase.id, grantId: grant.grantId,
          expectedTaxFilingCaseRevision: grant.taxFilingCaseRevision, reason: 'Primary support removed', requestId: randomUUID(),
        });
        else if (change === 'suspend') await suspend(person);
        else await pool.query('UPDATE staff_access SET revision=revision+1 WHERE user_id=$1', [person.userId]);
        const page = await runtime.listTaxFilingCases(founder.headers, { scope: 'manager', limit: 50 });
        assert.equal(page.taxFilingCases.find((row) => row.id === filing.taxFilingCase.id).primarySupport, null, change);
      }
    });
    await t.test('a page joins primary display facts once and excludes other pages', async () => {
      const person = await newStaff();
      const filings = [await newRequest(), await newRequest(), await newRequest()];
      for (const filing of filings) await assign(filing, person);
      const listing = runtime.observe(() => runtime.listTaxFilingCases(person.headers, { scope: 'staff', limit: 1 }));
      const first = await outcome(listing, true);
      assert.equal(first.taxFilingCases.length, 1);
      assert.equal(first.taxFilingCases[0].primarySupport.userId, person.userId);
      const displayQueries = listing.queries.filter((query) =>
        /from\s+"tax_filing_case_support_grant"\s+inner join\s+"staff_access"/i.test(query.sql)
        && /inner join "user"/i.test(query.sql));
      assert.equal(displayQueries.length, 1, 'One bounded display join supplies this page, not a query per case');
      const next = await runtime.listTaxFilingCases(person.headers, { scope: 'staff', limit: 1, cursor: first.nextCursor });
      assert.equal(next.taxFilingCases.length, 1);
      assert.notEqual(next.taxFilingCases[0].id, first.taxFilingCases[0].id);
      assert.equal(next.taxFilingCases[0].primarySupport.userId, person.userId);
    });
    await t.test('malformed filters, cursor fields and actor overrides fail before returning rows', async () => {
      const cursor = { createdAt: '2026-11-07T10:00:00.000001Z', id: randomUUID() };
      const inputs = [null, [], { scope: 'founder' }, { scope: 7 }, { userId: otherClient.userId },
        { limit: 0 }, { limit: 51 }, { limit: 1.5 }, { limit: '2' }, { cursor: null },
        { cursor: {} }, { cursor: { ...cursor, extra: true } }, { cursor: { ...cursor, id: 'not-a-uuid' } },
        { cursor: { ...cursor, createdAt: '2026-02-31T10:00:00.000001Z' } },
        { cursor: { ...cursor, createdAt: '0000-11-07T10:00:00.000001Z' } },
        { cursor: { ...cursor, createdAt: '2026-11-07T10:00:00.000Z' } },
        { cursor: { ...cursor, createdAt: '2026-11-07T10:00:00.000001+00:00' } }];
      for (const input of inputs) await denied(() => runtime.listTaxFilingCases(client.headers, input), 400, 'TAX_FILING_CASE_INVALID_INPUT');
    });
    await t.test('missing and unverified sessions cannot list tax filing cases', async () => {
      await denied(() => runtime.listTaxFilingCases(new Headers()), 401);
      await denied(() => runtime.listTaxFilingCases(unverified.headers), 403);
    });
    await t.test('default and maximum page sizes remain bounded', async () => {
      const person = await runtime.seed();
      for (let i = 0; i < 51; i++) await newRequest(person);
      const page = await runtime.listTaxFilingCases(person.headers);
      assert.equal(page.taxFilingCases.length, 25);
      assert.ok(page.nextCursor);
      assert.equal((await runtime.listTaxFilingCases(person.headers, { limit: 50 })).taxFilingCases.length, 50);
      const next = await runtime.listTaxFilingCases(person.headers, { cursor: page.nextCursor });
      assert.equal(next.taxFilingCases.length, 25);
      assert.equal(new Set([...ids(page), ...ids(next)]).size, 50);
      const last = await runtime.listTaxFilingCases(person.headers, { cursor: next.nextCursor });
      assert.equal(last.taxFilingCases.length, 1);
      assert.equal(last.nextCursor, null);
    });
    await t.test('keyset pagination orders tied timestamps by UUID without duplicates', async () => {
      const person = await runtime.seed();
      const filings = await Promise.all([newRequest(person), newRequest(person), newRequest(person)]);
      const expected = filings.map((filing) => filing.taxFilingCase.id).sort();
      await pool.query("UPDATE tax_filing_case SET created_at='2026-10-31T08:00:00.123456Z'::timestamptz WHERE created_by_user_id=$1", [person.userId]);
      const first = await runtime.listTaxFilingCases(person.headers, { limit: 1 });
      const second = await runtime.listTaxFilingCases(person.headers, { limit: 1, cursor: first.nextCursor });
      const third = await runtime.listTaxFilingCases(person.headers, { limit: 1, cursor: second.nextCursor });
      assert.deepEqual([...ids(first), ...ids(second), ...ids(third)], expected);
      assert.equal(third.nextCursor, null);
    });
    await t.test('cursor precision preserves requests separated only by PostgreSQL microseconds', async () => {
      const person = await runtime.seed();
      const filings = [await newRequest(person), await newRequest(person), await newRequest(person)];
      const times = ['2026-10-31T08:00:00.000001Z', '2026-10-31T08:00:00.000002Z', '2026-10-31T08:00:00.001001Z'];
      for (const [i, filing] of filings.entries()) {
        await pool.query('UPDATE tax_filing_case SET created_at=$2::timestamptz WHERE id=$1', [filing.taxFilingCase.id, times[i]]);
      }
      const actual = [];
      let cursor;
      for (const expectedTime of times) {
        const page = await runtime.listTaxFilingCases(person.headers, { cursor, limit: 1 });
        assert.equal(page.taxFilingCases[0].createdAt, expectedTime);
        actual.push(...ids(page));
        cursor = page.nextCursor;
      }
      assert.deepEqual(actual, filings.map((filing) => filing.taxFilingCase.id));
      assert.equal(cursor, null);
    });
    await t.test('a valid cursor never bypasses the current actor scope', async () => {
      const person = await runtime.seed();
      const own = await newRequest(person);
      const foreign = await newRequest(otherClient);
      await pool.query("UPDATE tax_filing_case SET created_at='2026-10-31T08:00:00.000002Z' WHERE id=$1", [own.taxFilingCase.id]);
      await pool.query("UPDATE tax_filing_case SET created_at='2026-10-31T08:00:00.000001Z' WHERE id=$1", [foreign.taxFilingCase.id]);
      const page = await runtime.listTaxFilingCases(person.headers, {
        cursor: { createdAt: '2026-10-31T08:00:00.000001Z', id: foreign.taxFilingCase.id },
      });
      assert.deepEqual(ids(page), [own.taxFilingCase.id]);
    });
    await t.test('list and workspace reads make no domain writes', async () => {
      const filing = await newRequest();
      const before = await counts();
      const operation = runtime.observe(async () => {
        await runtime.listTaxFilingCases(client.headers);
        await workspace(client, filing);
        await runtime.listTaxFilingCases(founder.headers, { scope: 'manager' });
      });
      await outcome(operation, true);
      assert.deepEqual(await counts(), before);
      assert.ok(!operation.queries.some((query) => /^\s*(insert|update|delete|truncate|alter|create)\b/i.test(query.sql)));
    });
    await t.test('a manager read does not imply either reply permission', async () => {
      const filing = await newRequest();
      const view = await workspace(founder, filing);
      assert.equal(view.access.kind, 'manager');
      assert.deepEqual(view.permissions, { manageSupport: true, staffReply: null, clientReply: null, pickSupportStaff: true });
    });
    await t.test('self-pickup survives workspace refresh and revocation disables only staff reply', async () => {
      const filing = await newRequest();
      const grant = await assign(filing, founder);
      const pickedUp = await workspace(founder, filing);
      assert.equal(pickedUp.access.kind, 'manager');
      assert.deepEqual(pickedUp.permissions, { manageSupport: true, staffReply: { grantId: grant.grantId }, clientReply: null, pickSupportStaff: true });
      await runtime.revokeSupport(founder.headers, { taxFilingCaseId: filing.taxFilingCase.id,
        grantId: grant.grantId, expectedTaxFilingCaseRevision: grant.taxFilingCaseRevision,
        reason: 'Synthetic self-pickup revoke', requestId: randomUUID() });
      const revoked = await workspace(founder, filing);
      assert.equal(revoked.access.kind, 'manager');
      assert.deepEqual(revoked.permissions, { manageSupport: true, staffReply: null, clientReply: null, pickSupportStaff: true });
      assert.equal((await workspace(client, filing)).permissions.clientReply.membershipRevision, 1);
    });
    await t.test('workspace computes client and staff reply permission independently', async () => {
      const person = await newStaff();
      const own = await newRequest(person);
      const grant = await assign(own, person);
      const view = await workspace(person, own);
      assert.equal(view.access.kind, 'staff');
      assert.deepEqual(view.permissions, { manageSupport: false, staffReply: { grantId: grant.grantId },
        clientReply: { membershipRevision: 1 }, pickSupportStaff: false });
      const clientView = await workspace(client, await newRequest());
      assert.deepEqual(clientView.permissions, { manageSupport: false, staffReply: null, clientReply: { membershipRevision: 1 } });
      const manager = await newStaff({ manager: true });
      const managerOwn = await workspace(manager, await newRequest(manager));
      assert.equal(managerOwn.access.kind, 'manager');
      assert.deepEqual(managerOwn.permissions, { manageSupport: true, staffReply: null, clientReply: { membershipRevision: 1 }, pickSupportStaff: false });
    });
    await t.test('suspended staff retain only independently granted client workspace permissions', async () => {
      const person = await newStaff();
      const own = await newRequest(person);
      await assign(own, person);
      await suspend(person);
      const view = await workspace(person, own);
      assert.equal(view.access.kind, 'client');
      assert.deepEqual(view.permissions, { manageSupport: false, staffReply: null, clientReply: { membershipRevision: 1 } });
    });
    await t.test('revocation winning a list lock denies the discovered page without returning stale rows', async () => {
      const person = await runtime.seed();
      const filing = await newRequest(person);
      const gate = await lockedRequest(person, filing);
      try {
        const listing = runtime.observe(() => runtime.listTaxFilingCases(person.headers));
        await blocked(listing, gate.pid);
        await gate.connection.query(`UPDATE tax_filing_case_client_access SET revision=revision+1,
        revoked_at=clock_timestamp(),revoked_by_user_id=$3,revocation_reason='Synthetic held revoke'
        WHERE tax_filing_case_id=$1 AND user_id=$2`, [filing.taxFilingCase.id, person.userId, founder.userId]);
        await gate.release();
        await outcome(listing, false, 409, 'TAX_FILING_CASE_ACCESS_CHANGED');
      } finally { await gate.release(); }
      assert.deepEqual(ids(await runtime.listTaxFilingCases(person.headers)), []);
    });
    await t.test('grant revocation during a list wait rejects the stale staff page', async () => {
      const person = await newStaff();
      const filing = await newRequest();
      const grant = await assign(filing, person);
      const gate = await lockedRequest(person, filing);
      try {
        const listing = runtime.observe(() => runtime.listTaxFilingCases(person.headers, { scope: 'staff' }));
        await blocked(listing, gate.pid);
        await gate.connection.query(`UPDATE tax_filing_case_support_grant SET revoked_at=clock_timestamp(),
        revoked_by_user_id=$2,revocation_reason='Synthetic held grant revoke' WHERE id=$1`,
        [grant.grantId, founder.userId]);
        await gate.release();
        await outcome(listing, false, 409, 'TAX_FILING_CASE_ACCESS_CHANGED');
      } finally { await gate.release(); }
      assert.deepEqual(ids(await runtime.listTaxFilingCases(person.headers, { scope: 'staff' })), []);
    });
    await t.test('a list holding its request lock completes before a queued membership revocation', async () => {
      const person = await runtime.seed();
      const filing = await newRequest(person);
      const paused = pauseAfterRequestLock(() => runtime.listTaxFilingCases(person.headers));
      try {
        const pid = await paused.locked;
        const revocation = runtime.observe(() => changeMembership(person, filing));
        await blocked(revocation, pid);
        paused.release();
        assert.deepEqual(ids(await outcome(paused.operation, true)), [filing.taxFilingCase.id]);
        await outcome(revocation, true);
      } finally { paused.release(); }
      assert.equal(paused.observed(), true);
      assert.deepEqual(ids(await runtime.listTaxFilingCases(person.headers)), []);
    });
    await t.test('suspension winning the eligibility lock denies a queued staff list', async () => {
      const person = await newStaff();
      const filing = await newRequest();
      await assign(filing, person);
      const connection = await pool.connect();
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT id FROM "user" WHERE id=$1 FOR SHARE', [person.userId]);
        await connection.query('SELECT user_id FROM staff_access WHERE user_id=$1 FOR UPDATE', [person.userId]);
        const listing = runtime.observe(() => runtime.listTaxFilingCases(person.headers, { scope: 'staff' }));
        await blocked(listing, connection.processID);
        await connection.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [person.userId]);
        await connection.query('COMMIT');
        await outcome(listing, false, 403, 'TAX_FILING_CASE_ACCESS_DENIED');
      } finally { try { await connection.query('ROLLBACK'); } finally { connection.release(); } }
    });
    await t.test('staff listing holds eligibility until a queued suspension completes', async () => {
      const person = await newStaff();
      const filing = await newRequest();
      await assign(filing, person);
      const paused = pauseAfterRequestLock(() => runtime.listTaxFilingCases(person.headers, { scope: 'staff' }));
      try {
        const pid = await paused.locked;
        const suspension = runtime.observe(() => suspend(person));
        await blocked(suspension, pid);
        paused.release();
        assert.deepEqual(ids(await outcome(paused.operation, true)), [filing.taxFilingCase.id]);
        await outcome(suspension, true);
      } finally { paused.release(); }
      await denied(() => runtime.listTaxFilingCases(person.headers, { scope: 'staff' }), 403);
    });
    await t.test('native session revocation denies list and refreshed workspace access', async () => {
      for (const method of ['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
        const person = await runtime.seed();
        const filing = await newRequest(person);
        assert.equal((await runtime.native(method, person)).status, 200);
        await denied(() => runtime.listTaxFilingCases(person.headers), 401);
        await denied(() => workspace(person, filing), 401);
      }
    });
    await t.test('native deletion waits for an authorized list and denies the next read', async () => {
      for (const method of ['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
        const person = await runtime.seed();
        const filing = await newRequest(person);
        const paused = pauseAfterRequestLock(() => runtime.listTaxFilingCases(person.headers));
        try {
          const readerPid = await paused.locked;
          const revocation = runtime.observe(() => runtime.native(method, person));
          await blocked(revocation, readerPid);
          paused.release();
          assert.deepEqual(ids(await outcome(paused.operation, true)), [filing.taxFilingCase.id]);
          assert.equal((await outcome(revocation, true)).status, 200);
        } finally { paused.release(); }
        await denied(() => runtime.listTaxFilingCases(person.headers), 401);
      }
    });
    await t.test('queued native deletion wins before a listing can acquire its session', async () => {
      for (const method of ['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
        const person = await runtime.seed();
        await newRequest(person);
        const connection = await pool.connect();
        let revocation;
        let listing;
        try {
          await connection.query('BEGIN');
          await connection.query('SELECT id FROM session WHERE id=$1 FOR UPDATE', [person.sessionId]);
          revocation = runtime.observe(() => runtime.native(method, person));
          const revokerPid = await blocked(revocation, connection.processID);
          listing = runtime.observe(() => runtime.listTaxFilingCases(person.headers));
          await blocked(listing, revokerPid);
          await connection.query('COMMIT');
        } finally { try { await connection.query('ROLLBACK'); } finally { connection.release(); } }
        assert.equal((await outcome(revocation, true)).status, 200);
        await outcome(listing, false, 401);
      }
    });
    await t.test('session expiry while waiting for a request lock returns no page', async () => {
      const person = await runtime.seed();
      const filing = await newRequest(person);
      await pool.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [person.sessionId]);
      const gate = await lockedRequest(person, filing);
      try {
        const listing = runtime.observe(() => runtime.listTaxFilingCases(person.headers));
        await blocked(listing, gate.pid);
        await awaitExpiry(person);
        await gate.release();
        await outcome(listing, false, 401);
      } finally { await gate.release(); }
    });
    await t.test('the final session recheck rejects expiry after the refreshed page query', async () => {
      const person = await runtime.seed();
      await newRequest(person);
      await pool.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [person.sessionId]);
      let locked = false;
      let paused = false;
      const listing = runtime.observe(() => runtime.listTaxFilingCases(person.headers), async (details, run) => {
        const result = await run();
        if (/"tax_filing_case"/i.test(details.sql) && /\bfor share\b/i.test(details.sql)) locked = true;
        else if (locked && !paused && /"tax_filing_case"/i.test(details.sql) && /^\s*select\b/i.test(details.sql)) {
          paused = true;
          await awaitExpiry(person);
        }
        return result;
      });
      await outcome(listing, false, 401);
      assert.equal(paused, true);
    });
    await t.test('workspace refresh after a membership-lock wait rejects revoked access', async () => {
      const person = await runtime.seed();
      const filing = await newRequest(person);
      const gate = await lockedRequest(person, filing);
      try {
        const reading = runtime.observe(() => workspace(person, filing));
        await blocked(reading, gate.pid);
        await gate.connection.query(`UPDATE tax_filing_case_client_access SET revision=revision+1,
        revoked_at=clock_timestamp(),revoked_by_user_id=$3,revocation_reason='Synthetic workspace revoke'
        WHERE tax_filing_case_id=$1 AND user_id=$2`, [filing.taxFilingCase.id, person.userId, founder.userId]);
        await gate.release();
        await outcome(reading, false, 403, 'TAX_FILING_CASE_ACCESS_DENIED');
      } finally { await gate.release(); }
    });
    await t.test('workspace refresh after a staff-lock wait rejects suspended grant-only access', async () => {
      const person = await newStaff();
      const filing = await newRequest();
      await assign(filing, person);
      const connection = await pool.connect();
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT id FROM "user" WHERE id=$1 FOR SHARE', [person.userId]);
        await connection.query('SELECT user_id FROM staff_access WHERE user_id=$1 FOR UPDATE', [person.userId]);
        const reading = runtime.observe(() => workspace(person, filing));
        await blocked(reading, connection.processID);
        await connection.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [person.userId]);
        await connection.query('COMMIT');
        await outcome(reading, false, 403, 'TAX_FILING_CASE_ACCESS_DENIED');
      } finally { try { await connection.query('ROLLBACK'); } finally { connection.release(); } }
    });
  });
});

describe('Support team', () => {
  const domainTables = [
    'staff_access', 'tax_filing_case', 'tax_filing_case_client_access',
    'tax_filing_case_support_grant', 'tax_filing_case_message', 'audit_event',
  ];

  test('internal support names, founder staff picker and revocation boundaries', { timeout: 120000 }, async (t) => {
    const { fixture, pool, runtime } = await createCaseServiceFixture(t);
    t.diagnostic('Private team fixture: ' + fixture.directory + '; synthetic data, no routes or external email');

    async function bootstrap(person, overrides = {}) {
      const evidence = {
        revision: 1, staffStatus: 'active', canHandleSupport: true, canManageSupport: true,
        resourceId: null, previousRevision: null, grantKind: null, messageNumber: null, ...overrides,
      };
      await pool.query(
        'INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,revision,staff_status,' +
        'can_handle_support,can_manage_support,resource_id,previous_revision,grant_kind,message_number)' +
        " VALUES('bootstrap',$1,'staff.bootstrap',$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [person.userId, randomUUID(), evidence.revision, evidence.staffStatus, evidence.canHandleSupport,
          evidence.canManageSupport, evidence.resourceId, evidence.previousRevision, evidence.grantKind, evidence.messageNumber],
      );
    }
    async function person({ id, name = 'Amina Wanjiku', manager = false, founder = false,
      staff = true, status = 'active', emailVerified = true } = {}) {
      const value = await runtime.seed({ ...(id ? { id } : {}), emailVerified });
      await pool.query('UPDATE "user" SET name=$2 WHERE id=$1', [value.userId, name]);
      if (staff) await pool.query(
        'INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support) VALUES($1,$2,true,$3)',
        [value.userId, status, manager || founder],
      );
      if (founder) await bootstrap(value);
      return value;
    }
    const founder = await person({ id: 'team-founder', name: 'Neema Charles', founder: true });
    const genericManager = await person({ id: 'team-manager', name: 'Peter Okello', manager: true });
    const client = await person({ staff: false, name: 'Salma Said' });
    const stranger = await person({ staff: false });
    const unassigned = await person({ name: 'Fatima Hassan' });
    async function newCase() {
      return (await runtime.createTaxFilingCase(client.headers, {
        taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
      })).taxFilingCase;
    }
    async function revision(filing) {
      return (await pool.query('SELECT revision FROM tax_filing_case WHERE id=$1', [filing.id])).rows[0].revision;
    }
    async function assign(filing, worker, kind = 'primary') {
      return runtime.assignSupport(founder.headers, {
        taxFilingCaseId: filing.id, staffUserId: worker.userId, kind,
        expectedTaxFilingCaseRevision: await revision(filing), requestId: randomUUID(),
        reason: 'Synthetic support-team assignment',
      });
    }
    async function revoke(filing, grant) {
      return runtime.revokeSupport(founder.headers, {
        taxFilingCaseId: filing.id, grantId: grant.grantId,
        expectedTaxFilingCaseRevision: await revision(filing), requestId: randomUUID(),
        reason: 'Synthetic support-team revocation',
      });
    }
    function roster(actor, filing, input = {}) {
      return runtime.readTaxFilingCaseSupportTeam(actor.headers, { taxFilingCaseId: filing.id, ...input });
    }
    function picker(actor, filing, input = {}) {
      return runtime.listAssignableSupportStaff(actor.headers, { taxFilingCaseId: filing.id, ...input });
    }
    async function denied(work, status = 403, code) {
      await assert.rejects(work, (error) => {
        assert.equal(error.statusCode, status, error.message);
        if (code) assert.equal(error.body.code, code);
        return true;
      });
    }
    async function outcome(operation, ok, status) {
      const result = await operation.done;
      assert.equal(result.ok, ok, result.error?.message);
      if (status) assert.equal(result.error?.statusCode, status);
      return result.value;
    }
    async function blocked(operation, blockerPid) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        for (const pid of operation.pids) {
          if (pid === blockerPid) continue;
          const row = (await pool.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [blockerPid, pid])).rows[0];
          if (row.blocked) return pid;
        }
        await delay(5); // Observe real lock waits; elapsed time never chooses a winner.
      }
      assert.fail('Expected a PostgreSQL support-team lock wait');
    }
    async function caseGate(filing) {
      const connection = await pool.connect();
      let released = false;
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.id]);
        return { connection, pid: connection.processID, async release() {
          if (released) return;
          released = true;
          try { await connection.query('COMMIT'); } finally { connection.release(); }
        } };
      } catch (error) {
        try { await connection.query('ROLLBACK'); } finally { connection.release(); }
        throw error;
      }
    }
    function pauseAfterCaseLock(work) {
      let markLocked;
      let release;
      let observed = false;
      const locked = new Promise((resolve) => { markLocked = resolve; });
      const paused = new Promise((resolve) => { release = resolve; });
      const operation = runtime.observe(work, async (details, run) => {
        const result = await run();
        if (!observed && /"tax_filing_case"/i.test(details.sql) && /\bfor share\b/i.test(details.sql)) {
          observed = true;
          markLocked(details.processId);
          await paused;
        }
        return result;
      });
      return { operation, release, observed: () => observed,
        locked: Promise.race([
          locked,
          operation.done.then((result) => assert.fail('Team read finished before expected case lock: ' +
            (result.error?.message ?? 'unexpected completion'))),
          delay(4000, undefined, { ref: false }).then(() => assert.fail('Expected the case SHARE lock')),
        ]) };
    }
    async function suspend(actor) {
      const connection = await pool.connect();
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT id FROM "user" WHERE id=$1 FOR SHARE', [actor.userId]);
        await connection.query('SELECT user_id FROM staff_access WHERE user_id=$1 FOR UPDATE', [actor.userId]);
        await connection.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [actor.userId]);
        await connection.query('COMMIT');
      } finally { try { await connection.query('ROLLBACK'); } finally { connection.release(); } }
    }
    async function awaitExpiry(actor) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const row = (await pool.query('SELECT expires_at<=clock_timestamp() AS expired FROM session WHERE id=$1',
          [actor.sessionId])).rows[0];
        assert.ok(row);
        if (row.expired) return;
        await delay(5);
      }
      assert.fail('Expected database-observed expiry');
    }
    async function domainSnapshot() {
      const result = {};
      for (const table of domainTables) {
        result[table] = (await pool.query('SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) AS rows FROM ' + table + ' t')).rows[0].rows;
      }
      return result;
    }
    function memberKeys(member) {
      assert.deepEqual(Object.keys(member).sort(), ['fullName', 'grantId', 'role', 'supportRole', 'userId']);
      assert.match(member.grantId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
    function staffKeys(row) {
      assert.deepEqual(Object.keys(row).sort(), ['fullName', 'role', 'userId']);
    }

    await t.test('names identify assigned workers and independent founder roles, never the assigning founder', async () => {
      const filing = await newCase();
      const primary = await person({ id: 'roles-z-primary', name: '  Josephine Nyerere  ' });
      const additional = await person({ id: 'roles-a-additional', name: 'Mariam Suleiman' });
      const primaryGrant = await assign(filing, primary);
      const additionalGrant = await assign(filing, additional, 'escalation');
      const before = await roster(primary, filing);
      assert.deepEqual(before, { members: [
        { userId: primary.userId, grantId: primaryGrant.grantId, fullName: 'Josephine Nyerere', role: 'supportStaff', supportRole: 'primary' },
        { userId: additional.userId, grantId: additionalGrant.grantId, fullName: 'Mariam Suleiman', role: 'supportStaff', supportRole: 'additional' },
      ], nextCursor: null });
      assert.ok(!before.members.some((member) => member.userId === founder.userId));
      const founderGrant = await assign(filing, founder, 'escalation');
      const after = await roster(founder, filing);
      assert.deepEqual(after.members.filter((member) => member.userId !== founder.userId), before.members);
      assert.deepEqual(after.members.find((member) => member.userId === founder.userId),
        { userId: founder.userId, grantId: founderGrant.grantId, fullName: 'Neema Charles', role: 'founder', supportRole: 'additional' });
      after.members.forEach(memberKeys);
    });

    await t.test('client membership, company email and unassigned eligibility cannot read the internal roster', async () => {
      const filing = await newCase();
      await pool.query('UPDATE "user" SET email=$2 WHERE id=$1', [unassigned.userId, 'ops@jambofinance.com']);
      for (const actor of [client, stranger, unassigned]) await denied(() => roster(actor, filing));
      await denied(() => runtime.readTaxFilingCaseSupportTeam(new Headers(), { taxFilingCaseId: filing.id }), 401);
      const unverified = await person({ manager: true, emailVerified: false });
      await denied(() => roster(unverified, filing));
    });

    await t.test('client workspace stays private; internal manager and staff views get independent team/picker hints', async () => {
      const filing = await newCase();
      const worker = await person();
      await assign(filing, worker);
      const own = await runtime.readTaxFilingCaseConversation(client.headers, { taxFilingCaseId: filing.id });
      assert.equal(Object.hasOwn(own, 'supportTeam'), false);
      assert.deepEqual(own.permissions, { manageSupport: false, staffReply: null, clientReply: { membershipRevision: 1 } });
      const managed = await runtime.readTaxFilingCaseConversation(genericManager.headers, { taxFilingCaseId: filing.id });
      assert.equal(managed.access.kind, 'manager');
      assert.equal(managed.permissions.pickSupportStaff, false);
      assert.deepEqual(managed.supportTeam, await roster(worker, filing));
      const assigned = await runtime.readTaxFilingCaseConversation(worker.headers, { taxFilingCaseId: filing.id });
      assert.equal(assigned.permissions.pickSupportStaff, false);
      assert.equal((await runtime.readTaxFilingCaseConversation(founder.headers,
        { taxFilingCaseId: filing.id })).permissions.pickSupportStaff, true);
    });

    await t.test('generic support management can read a team but cannot use the founder directory', async () => {
      const filing = await newCase();
      assert.deepEqual(await roster(genericManager, filing), { members: [], nextCursor: null });
      await denied(() => picker(genericManager, filing));
      for (const actor of [client, stranger, unassigned]) await denied(() => picker(actor, filing));
      await denied(() => runtime.listAssignableSupportStaff(new Headers(), { taxFilingCaseId: filing.id }), 401);
    });

    await t.test('retained founder bootstrap evidence does not require current revision one', async () => {
      const actor = await person({ founder: true });
      const filing = await newCase();
      await pool.query('UPDATE staff_access SET revision=3 WHERE user_id=$1', [actor.userId]);
      assert.ok((await picker(actor, filing)).staff.some((row) => row.userId === actor.userId));
      await pool.query('UPDATE staff_access SET can_manage_support=false,revision=revision+1 WHERE user_id=$1', [actor.userId]);
      await denied(() => picker(actor, filing));
    });

    await t.test('bootstrap-like history with altered initial facts cannot label or authorize a founder', async () => {
      const filing = await newCase();
      const variants = [
        { revision: 2 }, { staffStatus: 'suspended' }, { canHandleSupport: false },
        { canManageSupport: false }, { canManageSupport: null }, { resourceId: randomUUID() },
        { previousRevision: 1 }, { grantKind: 'primary' }, { messageNumber: 1 },
      ];
      for (const [index, evidence] of variants.entries()) {
        const actor = await person({ id: 'invalid-bootstrap-' + index, manager: true });
        await bootstrap(actor, evidence);
        await assign(filing, actor, 'escalation');
        await denied(() => picker(actor, filing));
        assert.equal((await roster(founder, filing)).members.find((row) => row.userId === actor.userId).role, 'supportStaff');
      }
    });

    await t.test('bootstrap proof belongs to its subject and does not flow from a grant issuer', async () => {
      const filing = await newCase();
      const actor = await person({ manager: true });
      await assign(filing, actor);
      const row = (await roster(actor, filing)).members[0];
      assert.equal(row.role, 'supportStaff');
      await denied(() => picker(actor, filing));
      assert.equal((await picker(founder, filing)).staff.find((candidate) => candidate.userId === founder.userId).role, 'founder');
    });

    await t.test('roster paging keeps primary first and equal or missing names remain explicit', async () => {
      const filing = await newCase();
      const primary = await person({ id: 'paging-z', name: 'Same Staff Name' });
      const first = await person({ id: 'paging-a', name: 'Same Staff Name' });
      const missing = await person({ id: 'paging-b', name: '   ' });
      await assign(filing, primary);
      await assign(filing, first, 'escalation');
      await assign(filing, missing, 'escalation');
      const actual = [];
      let cursor;
      for (const expected of [primary, first, missing]) {
        const page = await roster(founder, filing, { cursor, limit: 1 });
        assert.equal(page.members.length, 1);
        assert.equal(page.members[0].userId, expected.userId);
        page.members.forEach(memberKeys);
        actual.push(page.members[0]);
        cursor = page.nextCursor ?? undefined;
      }
      assert.deepEqual(actual.map((row) => row.fullName), ['Same Staff Name', 'Same Staff Name', null]);
      assert.equal((await roster(founder, filing, { cursor: { supportRole: 'additional', userId: missing.userId } })).nextCursor, null);
      const foreign = await newCase();
      assert.deepEqual(await roster(founder, foreign, { cursor: { supportRole: 'primary', userId: primary.userId } }),
        { members: [], nextCursor: null });
      await denied(() => roster(client, filing, { cursor: { supportRole: 'primary', userId: primary.userId } }));
    });

    await t.test('revoked, suspended and stale-generation members disappear without deleting their history', async () => {
      const filing = await newCase();
      const primary = await person();
      const additional = await person();
      const grant = await assign(filing, primary);
      await assign(filing, additional, 'escalation');
      await pool.query('UPDATE staff_access SET revision=revision+1 WHERE user_id=$1', [primary.userId]);
      assert.deepEqual((await roster(founder, filing)).members.map((row) => row.userId), [additional.userId]);
      await denied(() => roster(primary, filing));
      await suspend(additional);
      assert.deepEqual((await roster(founder, filing)).members, []);
      await pool.query("UPDATE staff_access SET status='active',revision=revision+1 WHERE user_id=$1", [additional.userId]);
      assert.deepEqual((await roster(founder, filing)).members, []);
      const replacement = await assign(filing, primary);
      assert.notEqual(replacement.grantId, grant.grantId);
      assert.equal((await roster(primary, filing)).members[0].userId, primary.userId);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM tax_filing_case_support_grant WHERE tax_filing_case_id=$1',
        [filing.id])).rows[0].n, 3);
    });

    await t.test('suspended staff retain own-client workspace but gain no internal roster or picker', async () => {
      const actor = await person({ founder: true });
      const filing = (await runtime.createTaxFilingCase(actor.headers, {
        taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
      })).taxFilingCase;
      await assign(filing, actor);
      await suspend(actor);
      await denied(() => roster(actor, filing));
      await denied(() => picker(actor, filing));
      const view = await runtime.readTaxFilingCaseConversation(actor.headers, { taxFilingCaseId: filing.id });
      assert.equal(view.access.kind, 'client');
      assert.equal(Object.hasOwn(view, 'supportTeam'), false);
      assert.equal(Object.hasOwn(view.permissions, 'pickSupportStaff'), false);
    });

    await t.test('unknown input, malformed cursors, unbounded limits and missing cases fail before disclosure', async () => {
      const filing = await newCase();
      for (const input of [{ extra: true }, { limit: 0 }, { limit: 51 }, { limit: 1.5 }, { limit: '5' },
        { cursor: {} }, { cursor: { supportRole: 'escalation', userId: 'opaque' } },
        { cursor: { supportRole: 'primary', userId: '', extra: true } }]) {
        await denied(() => roster(founder, filing, input), 400, 'TAX_FILING_CASE_INVALID_INPUT');
      }
      for (const input of [{ cursor: {} }, { actorUserId: founder.userId }, { limit: 0 }, { limit: 51 },
        { limit: 1.5 }, { limit: '5' }, { afterUserId: '' }, { afterUserId: ' whitespace ' }]) {
        await denied(() => picker(founder, filing, input), 400, 'TAX_FILING_CASE_INVALID_INPUT');
      }
      await denied(() => roster(founder, { id: randomUUID() }));
      await denied(() => picker(founder, { id: randomUUID() }));
    });

    await t.test('the founder picker is bounded and stable across opaque IDs, duplicate names and missing names', async () => {
      const filing = await newCase();
      for (let index = 0; index < 54; index += 1) {
        const id = 'directory-' + String(index).padStart(3, '0');
        await pool.query('INSERT INTO "user"(id,name,email,email_verified) VALUES($1,$2,$3,true)',
          [id, index === 2 ? '  ' : 'Repeated Staff Name', id + '@example.invalid']);
        await pool.query("INSERT INTO staff_access(user_id,status,can_handle_support) VALUES($1,'active',true)", [id]);
      }
      const inactive = await person({ status: 'suspended' });
      const nonhandler = await person();
      await pool.query('UPDATE staff_access SET can_handle_support=false WHERE user_id=$1', [nonhandler.userId]);
      const expected = (await pool.query("SELECT user_id FROM staff_access WHERE status='active' AND can_handle_support ORDER BY user_id")).rows.map((row) => row.user_id);
      const first = await picker(founder, filing);
      assert.equal(first.staff.length, 25);
      assert.equal(first.nextAfterUserId, first.staff.at(-1).userId);
      assert.equal((await picker(founder, filing, { limit: 50 })).staff.length, 50);
      const actual = [];
      let afterUserId;
      do {
        const page = await picker(founder, filing, { afterUserId, limit: 7 });
        page.staff.forEach(staffKeys);
        actual.push(...page.staff);
        afterUserId = page.nextAfterUserId ?? undefined;
      } while (afterUserId);
      assert.deepEqual(actual.map((row) => row.userId), expected);
      assert.equal(new Set(actual.map((row) => row.userId)).size, expected.length);
      assert.equal(actual.find((row) => row.userId === 'directory-002').fullName, null);
      assert.equal(actual.some((row) => row.userId === inactive.userId || row.userId === nonhandler.userId), false);
      await denied(() => picker(client, filing, { afterUserId: first.nextAfterUserId }));
    });

    await t.test('more than fifty effective members keep roster and workspace pages bounded with complete continuation', async () => {
      const filing = await newCase();
      await pool.query(
        'INSERT INTO tax_filing_case_support_grant(tax_filing_case_id,staff_user_id,staff_revision,kind,granted_by_user_id,grant_reason)' +
        " SELECT $1,user_id,revision,CASE WHEN user_id='directory-053' THEN 'primary' ELSE 'escalation' END,$2,'Synthetic bounded roster'" +
        " FROM staff_access WHERE user_id LIKE 'directory-%'", [filing.id, founder.userId],
      );
      const expected = ['directory-053', ...Array.from({ length: 53 }, (_, index) => 'directory-' + String(index).padStart(3, '0'))];
      const first = await roster(founder, filing);
      assert.equal(first.members.length, 25);
      assert.deepEqual(first.members.map((row) => row.userId), expected.slice(0, 25));
      assert.deepEqual(first.nextCursor, { supportRole: 'additional', userId: expected[24] });
      const largest = await roster(founder, filing, { limit: 50 });
      assert.equal(largest.members.length, 50);
      assert.deepEqual(largest.members.map((row) => row.userId), expected.slice(0, 50));
      assert.ok(largest.nextCursor);
      const workspace = await runtime.readTaxFilingCaseConversation(founder.headers, { taxFilingCaseId: filing.id });
      assert.deepEqual(workspace.supportTeam, first);
      const actual = [];
      let cursor;
      do {
        const page = await roster(founder, filing, { cursor, limit: 17 });
        assert.ok(page.members.length <= 17);
        actual.push(...page.members.map((row) => row.userId));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      assert.deepEqual(actual, expected);
      assert.equal(new Set(actual).size, 54);
    });

    await t.test('a selected directory candidate suspended before assignment receives no grant or audit', async () => {
      const filing = await newCase();
      const selected = (await picker(founder, filing, { afterUserId: 'directory-002', limit: 1 })).staff[0];
      assert.equal(selected.userId, 'directory-003');
      await suspend(selected);
      const before = await domainSnapshot();
      await denied(() => assign(filing, selected));
      assert.deepEqual(await domainSnapshot(), before);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM tax_filing_case_support_grant WHERE tax_filing_case_id=$1',
        [filing.id])).rows[0].n, 0);
    });

    await t.test('read APIs leave all domain rows unchanged and disclose only their explicit safe fields', async () => {
      const filing = await newCase();
      const worker = await person({ name: 'Private Staff Label' });
      await assign(filing, worker);
      const before = await domainSnapshot();
      const observed = runtime.observe(async () => {
        const team = await roster(worker, filing);
        assert.deepEqual(Object.keys(team).sort(), ['members', 'nextCursor']);
        team.members.forEach(memberKeys);
        const directory = await picker(founder, filing);
        assert.deepEqual(Object.keys(directory).sort(), ['nextAfterUserId', 'staff']);
        directory.staff.forEach(staffKeys);
        await runtime.readTaxFilingCaseConversation(founder.headers, { taxFilingCaseId: filing.id });
      });
      await outcome(observed, true);
      assert.deepEqual(await domainSnapshot(), before);
      assert.equal(observed.queries.some((query) => /^\s*(insert|update|delete|truncate|create|alter)\b/i.test(query.sql)), false);
      const projections = observed.queries.filter((query) => query.sql.includes("'staff.bootstrap'"));
      assert.ok(projections.length >= 3);
      for (const query of projections) {
        assert.match(query.sql, /(?:"audit_event"\.)?"subject_user_id"\s*=\s*"user"\."id"/i,
          'Founder evidence must correlate to the outer Auth user, including single-table selects');
      }
      assert.ok(projections.some((query) => /from\s+"user"\s+where/i.test(query.sql) && !/\binner join\b/i.test(query.sql)));
      assert.ok(projections.some((query) => /from\s+"tax_filing_case_support_grant"\s+inner join/i.test(query.sql)));
      assert.ok(projections.some((query) => /from\s+"staff_access"\s+inner join\s+"user"/i.test(query.sql)));
    });

    await t.test('grant revocation wins an observed case wait and denies the queued internal read', async () => {
      const filing = await newCase();
      const actor = await person();
      const grant = await assign(filing, actor);
      const gate = await caseGate(filing);
      try {
        const revocation = runtime.observe(() => revoke(filing, grant));
        const revokerPid = await blocked(revocation, gate.pid);
        const reading = runtime.observe(() => roster(actor, filing));
        await blocked(reading, revokerPid);
        await gate.release();
        await outcome(revocation, true);
        await outcome(reading, false, 403);
      } finally { await gate.release(); }
    });

    await t.test('an internal read holding the case lock completes before queued grant revocation', async () => {
      const filing = await newCase();
      const actor = await person();
      const grant = await assign(filing, actor);
      const paused = pauseAfterCaseLock(() => roster(actor, filing));
      try {
        const pid = await paused.locked;
        const revocation = runtime.observe(() => revoke(filing, grant));
        await blocked(revocation, pid);
        paused.release();
        assert.equal((await outcome(paused.operation, true)).members[0].userId, actor.userId);
        await outcome(revocation, true);
      } finally { paused.release(); }
      assert.equal(paused.observed(), true);
      await denied(() => roster(actor, filing));
    });

    await t.test('actor suspension wins the eligibility lock and denies the queued internal read', async () => {
      const filing = await newCase();
      const actor = await person();
      await assign(filing, actor);
      const connection = await pool.connect();
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT id FROM "user" WHERE id=$1 FOR SHARE', [actor.userId]);
        await connection.query('SELECT user_id FROM staff_access WHERE user_id=$1 FOR UPDATE', [actor.userId]);
        const reading = runtime.observe(() => roster(actor, filing));
        await blocked(reading, connection.processID);
        await connection.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [actor.userId]);
        await connection.query('COMMIT');
        await outcome(reading, false, 403);
      } finally { try { await connection.query('ROLLBACK'); } finally { connection.release(); } }
    });

    await t.test('the reader holds current eligibility until a queued suspension can commit', async () => {
      const filing = await newCase();
      const actor = await person();
      await assign(filing, actor);
      const paused = pauseAfterCaseLock(() => roster(actor, filing));
      try {
        const pid = await paused.locked;
        const suspension = runtime.observe(() => suspend(actor));
        await blocked(suspension, pid);
        paused.release();
        assert.equal((await outcome(paused.operation, true)).members[0].userId, actor.userId);
        await outcome(suspension, true);
      } finally { paused.release(); }
      await denied(() => roster(actor, filing));
    });

    for (const method of ['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
      await t.test('native ' + method + ' removes both roster and founder-picker access', async () => {
        const actor = await person({ founder: true });
        const filing = await newCase();
        assert.equal((await runtime.native(method, actor)).status, 200);
        await denied(() => roster(actor, filing), 401);
        await denied(() => picker(actor, filing), 401);
      });
    }

    await t.test('native deletion queued first removes the session before a roster session recheck', async () => {
      const actor = await person();
      const filing = await newCase();
      await assign(filing, actor);
      const connection = await pool.connect();
      let revocation;
      let reading;
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT id FROM session WHERE id=$1 FOR UPDATE', [actor.sessionId]);
        revocation = runtime.observe(() => runtime.native('revoke-session', actor));
        const revokerPid = await blocked(revocation, connection.processID);
        reading = runtime.observe(() => roster(actor, filing));
        await blocked(reading, revokerPid);
        await connection.query('COMMIT');
      } finally { try { await connection.query('ROLLBACK'); } finally { connection.release(); } }
      assert.equal((await outcome(revocation, true)).status, 200);
      await outcome(reading, false, 401);
    });

    await t.test('a founder picker holding its session completes before queued native deletion', async () => {
      const actor = await person({ founder: true });
      const filing = await newCase();
      const paused = pauseAfterCaseLock(() => picker(actor, filing));
      try {
        const pid = await paused.locked;
        const revocation = runtime.observe(() => runtime.native('revoke-session', actor));
        await blocked(revocation, pid);
        paused.release();
        assert.ok((await outcome(paused.operation, true)).staff.length);
        assert.equal((await outcome(revocation, true)).status, 200);
      } finally { paused.release(); }
      await denied(() => picker(actor, filing), 401);
    });

    await t.test('expiry during a case-lock wait prevents both roster and picker disclosure', async () => {
      for (const read of [roster, picker]) {
        const actor = await person({ founder: true });
        const filing = await newCase();
        await pool.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [actor.sessionId]);
        const gate = await caseGate(filing);
        try {
          const reading = runtime.observe(() => read(actor, filing));
          await blocked(reading, gate.pid);
          await awaitExpiry(actor);
          await gate.release();
          await outcome(reading, false, 401);
        } finally { await gate.release(); }
      }
    });

    await t.test('the final session check rejects expiry after actual roster or picker data selection', async () => {
      for (const read of [roster, picker]) {
        const actor = await person({ founder: true });
        const filing = await newCase();
        await pool.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [actor.sessionId]);
        let paused = false;
        const reading = runtime.observe(() => read(actor, filing), async (details, run) => {
          const result = await run();
          if (!paused && /\binner join\b/i.test(details.sql) && /"staff_access"/i.test(details.sql) && /"name"/i.test(details.sql)) {
            paused = true;
            await awaitExpiry(actor);
          }
          return result;
        });
        await outcome(reading, false, 401);
        assert.equal(paused, true, 'The actual data query must complete before final expiry');
      }
    });

    await t.test('SELECT plus narrow row-lock UPDATE grants support reads without domain write privileges', async () => {
      const filing = await newCase();
      const worker = await person();
      await assign(filing, worker);
      const role = 'support_team_reader_fixture';
      await pool.query('CREATE ROLE ' + role + ' LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS');
      await pool.query('GRANT USAGE ON SCHEMA public TO ' + role);
      await pool.query('GRANT SELECT ON ALL TABLES IN SCHEMA public TO ' + role);
      await pool.query('GRANT UPDATE(updated_at) ON public."user",public.session,public.staff_access,public.tax_filing_case TO ' + role);
      const restricted = new pool.constructor({ ...pool.options, user: role, password: '', max: 2 });
      let limited;
      try {
        limited = await createRuntime(restricted, { fixtureOwnerPool: pool });
        assert.equal((await limited.readTaxFilingCaseSupportTeam(worker.headers, { taxFilingCaseId: filing.id })).members[0].userId, worker.userId);
        assert.ok((await limited.listAssignableSupportStaff(founder.headers, { taxFilingCaseId: filing.id })).staff.length);
        for (const sql of [
          "UPDATE staff_access SET can_manage_support=true",
          "INSERT INTO audit_event(actor_kind,action,request_id) VALUES('bootstrap','staff.bootstrap',gen_random_uuid())",
          "DELETE FROM tax_filing_case_support_grant",
        ]) await assert.rejects(restricted.query(sql), (error) => error.code === '42501');
        await pool.query('REVOKE UPDATE(updated_at) ON public.staff_access FROM ' + role);
        await denied(() => limited.readTaxFilingCaseSupportTeam(worker.headers, { taxFilingCaseId: filing.id }),
          500, 'TAX_FILING_CASE_OPERATION_UNAVAILABLE');
      } finally {
        limited?.close();
        await restricted.end();
      }
    });
  });
});

const require = createRequire(new URL('../../package.json', import.meta.url));
const { Pool } = require('pg');

// Seed assurance for the mounted-route tests. Auth owns the actual MFA ceremony.
async function seedRouteAssurance(owner, person) {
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

describe('Conversation facade', () => {
  const { AbortController, AbortSignal, Headers } = globalThis;
  const role = 'fixture_workspace_runtime';
  const signal = () => new AbortController().signal;

  test('server workspace port delegates real case services under a restricted native session', { timeout: 120000 }, async (t) => {
    const fixture = await createFixture({ workspace: true });
    const owner = fixture.pool;
    let pool;
    let runtime;
    t.after(async () => {
      runtime?.close();
      try { if (pool) await pool.end(); }
      finally {
        await fixture.close();
        await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
      }
    });
    t.diagnostic(`Private workspace fixture: ${fixture.directory}; no application database, routes, or mail`);

    await owner.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    for (const statement of buildNeonRuntimeGrantStatements(role)) await owner.query(statement);
    await owner.query(`GRANT SELECT ON public.staff_workspace_membership TO ${role}`);
    pool = new Pool({ ...owner.options, user: role, max: 3, application_name: 'workspace_port_fixture' });
    runtime = await createRuntime(pool, { fixtureOwnerPool: owner });

    async function person({ id = randomUUID(), name = 'Synthetic Staff Member', staff = false, founder = false } = {}) {
      const value = await runtime.seed({ id });
      await owner.query('UPDATE "user" SET name=$2 WHERE id=$1', [value.userId, name]);
      if (staff || founder) await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
      VALUES($1,'active',true,$2)`, [value.userId, founder]);
      if (founder) await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
      revision,staff_status,can_handle_support,can_manage_support)
      VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
      // Native fixture controls deliberately retain object identity in a WeakMap.
      return Object.assign(value, { port: runtime.createCaseConversationOperations(value.headers) });
    }
    const founder = await person({ id: 'workspace-founder', name: 'Synthetic Founder', founder: true });
    const client = await person({ id: 'workspace-client', name: 'Synthetic Client' });
    const worker = await person({ id: 'workspace-worker', name: 'Synthetic Support', staff: true });
    const stranger = await person({ id: 'workspace-stranger' });

    async function newCase() {
      return (await runtime.createTaxFilingCase(client.headers, {
        taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
      })).taxFilingCase;
    }
    async function assignment(filing, target = worker, kind = 'primary') {
      return { taxFilingCaseId: filing.id, staffUserId: target.userId, kind,
        expectedTaxFilingCaseRevision: (await owner.query('SELECT revision FROM tax_filing_case WHERE id=$1', [filing.id])).rows[0].revision,
        reason: 'Synthetic workspace assignment', requestId: randomUUID() };
    }
    function reply(filing, grant, body = 'Synthetic persisted reply') {
      return { taxFilingCaseId: filing.id, grantId: grant.grantId, body, clientRequestId: randomUUID() };
    }
    async function denied(work, status) {
      await assert.rejects(work, (error) => {
        assert.equal(error.statusCode, status, error.message);
        return true;
      });
    }
    async function counts(filing) {
      return (await owner.query(`SELECT revision,last_message_number,
      (SELECT count(*)::int FROM tax_filing_case_message WHERE tax_filing_case_id=$1) AS messages,
      (SELECT count(*)::int FROM audit_event WHERE tax_filing_case_id=$1) AS audits
      FROM tax_filing_case WHERE id=$1`, [filing.id])).rows[0];
    }

    await t.test('the runtime cannot edit capabilities, retained history, or schema', async () => {
      const flags = (await pool.query('SELECT rolsuper,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=current_user')).rows[0];
      assert.deepEqual(flags, { rolsuper: false, rolcreatedb: false, rolcreaterole: false });
      for (const statement of [
        'UPDATE session SET expires_at=expires_at WHERE false',
        'UPDATE sign_in_policy SET absolute_expires_at=absolute_expires_at WHERE false',
        'DELETE FROM session_reference WHERE false',
        'DELETE FROM passkey WHERE false',
        "UPDATE staff_access SET can_manage_support=true WHERE user_id='workspace-worker'",
        'UPDATE audit_event SET revision=2',
        'DELETE FROM tax_filing_case_support_grant',
        'CREATE TABLE public.unapproved_workspace_table(id integer)',
      ]) await assert.rejects(() => pool.query(statement), (error) => error.code === '42501');
    });

    await t.test('read envelopes resolve the viewer from a private copied request, not later header mutation', async () => {
      const filing = await newCase();
      const headers = new Headers(founder.headers);
      const port = runtime.createCaseConversationOperations(headers);
      headers.set('cookie', stranger.headers.get('cookie'));
      const envelope = await port.read({ taxFilingCaseId: filing.id }, signal());
      assert.equal(envelope.viewerUserId, founder.userId);
      assert.equal(envelope.workspace.access.kind, 'manager');
      assert.equal(envelope.workspace.permissions.pickSupportStaff, true);
      const serialized = JSON.stringify(envelope);
      assert.ok(!serialized.includes(founder.token));
      assert.ok(!serialized.includes(stranger.token));
      assert.deepEqual(Object.keys(envelope).sort(), ['viewerUserId', 'workspace']);
      await denied(() => port.read({ taxFilingCaseId: filing.id, viewerUserId: stranger.userId }, signal()), 400);
    });

    await t.test('client shape and unrelated-case denial survive the facade', async () => {
      const filing = await newCase();
      const envelope = await client.port.read({ taxFilingCaseId: filing.id }, signal());
      assert.equal(envelope.viewerUserId, client.userId);
      assert.deepEqual(envelope.workspace, await runtime.readTaxFilingCaseConversation(client.headers, { taxFilingCaseId: filing.id }));
      assert.ok(!Object.hasOwn(envelope.workspace, 'supportTeam'));
      assert.ok(!Object.hasOwn(envelope.workspace.permissions, 'pickSupportStaff'));
      await denied(() => stranger.port.read({ taxFilingCaseId: filing.id }, signal()), 403);
      await denied(() => client.port.staff({ taxFilingCaseId: filing.id }, signal()), 403);
      await denied(() => client.port.team({ taxFilingCaseId: filing.id, cursor: { supportRole: 'primary', userId: worker.userId } }, signal()), 403);
    });

    await t.test('assignment, picker, named team, reply and continuation use the actual services', async () => {
      const filing = await newCase();
      const candidates = await founder.port.staff({ taxFilingCaseId: filing.id }, signal());
      assert.equal(candidates.viewerUserId, founder.userId);
      assert.ok(candidates.staff.some((row) => row.userId === worker.userId && row.fullName === 'Synthetic Support'));
      const continued = await founder.port.staff({ taxFilingCaseId: filing.id, afterUserId: founder.userId }, signal());
      assert.deepEqual(continued.staff.map((row) => row.userId), [worker.userId]);
      const grant = await founder.port.assign(await assignment(filing), signal());
      assert.equal(grant.viewerUserId, founder.userId);
      const helperGrant = await founder.port.assign(await assignment(filing, founder, 'escalation'), signal());
      const refreshed = await worker.port.read({ taxFilingCaseId: filing.id }, signal());
      assert.equal(refreshed.workspace.permissions.staffReply.grantId, grant.grantId);
      assert.deepEqual(refreshed.workspace.supportTeam.members.map((row) => [row.userId, row.supportRole]),
        [[worker.userId, 'primary'], [founder.userId, 'additional']]);
      const team = await worker.port.team({ taxFilingCaseId: filing.id,
        cursor: { supportRole: 'primary', userId: worker.userId } }, signal());
      assert.equal(team.viewerUserId, worker.userId);
      assert.deepEqual(team.members.map((row) => row.userId), [founder.userId]);
      const first = await worker.port.reply(reply(filing, grant), signal());
      const second = await founder.port.reply(reply(filing, helperGrant, 'Synthetic founder reply'), signal());
      assert.equal(first.viewerUserId, worker.userId);
      assert.equal(second.viewerUserId, founder.userId);
      assert.deepEqual([first.number, second.number], ['1', '2']);
      const later = await worker.port.read({ taxFilingCaseId: filing.id, after: first.number }, signal());
      assert.deepEqual(later.workspace.messages.map((row) => row.id), [second.id]);
      assert.equal(typeof later.workspace.messages[0].createdAt, 'string');
      assert.doesNotThrow(() => JSON.stringify(later));
    });

    await t.test('uncertain reply and assignment retries retain one committed operation', async () => {
      const filing = await newCase();
      const input = await assignment(filing);
      const saved = await founder.port.assign(input, signal());
      assert.deepEqual(await founder.port.assign(input, signal()), saved);
      const command = reply(filing, saved);
      const first = await worker.port.reply(command, signal());
      assert.deepEqual(await worker.port.reply(command, signal()), first);
      assert.deepEqual(await counts(filing), { revision: 2, last_message_number: '1', messages: 1, audits: 4 });
      await denied(() => worker.port.reply({ ...command, body: 'Different body under the same key' }, signal()), 409);
      assert.deepEqual(await counts(filing), { revision: 2, last_message_number: '1', messages: 1, audits: 4 });
    });

    await t.test('founder facade removal is idempotent and ends the exact worker grant', async () => {
      const filing = await newCase();
      const grant = await founder.port.assign(await assignment(filing), signal());
      const roster = await founder.port.read({ taxFilingCaseId: filing.id }, signal());
      assert.equal(roster.workspace.supportTeam.members[0].grantId, grant.grantId);
      const removal = { taxFilingCaseId: filing.id, grantId: grant.grantId,
        expectedTaxFilingCaseRevision: grant.taxFilingCaseRevision, reason: 'Synthetic support complete', requestId: randomUUID() };
      const saved = await founder.port.revoke(removal, signal());
      assert.equal(saved.viewerUserId, founder.userId);
      assert.deepEqual(await founder.port.revoke(removal, signal()), saved);
      assert.equal(saved.taxFilingCaseRevision, 3);
      const after = await counts(filing);
      assert.equal(after.audits, 4);
      assert.deepEqual((await founder.port.read({ taxFilingCaseId: filing.id }, signal())).workspace.supportTeam.members, []);
      await denied(() => worker.port.read({ taxFilingCaseId: filing.id }, signal()), 403);
      await denied(() => worker.port.reply(reply(filing, grant), signal()), 403);
      await denied(() => worker.port.revoke(removal, signal()), 403);
      await denied(() => founder.port.revoke({ ...removal, reason: 'Changed original reason' }, signal()), 409);
      assert.deepEqual(await counts(filing), after);
    });

    await t.test('pre-aborted callbacks do not start an Auth lookup or a database operation', async () => {
      const filing = await newCase();
      const aborted = AbortSignal.abort();
      const input = await assignment(filing);
      const operations = [
        () => founder.port.read({ taxFilingCaseId: filing.id }, aborted),
        () => founder.port.staff({ taxFilingCaseId: filing.id }, aborted),
        () => founder.port.team({ taxFilingCaseId: filing.id, cursor: { supportRole: 'primary', userId: worker.userId } }, aborted),
        () => founder.port.assign(input, aborted),
        () => founder.port.revoke({ taxFilingCaseId: filing.id, grantId: randomUUID(),
          expectedTaxFilingCaseRevision: 1, reason: 'Synthetic removal', requestId: randomUUID() }, aborted),
        () => founder.port.reply(reply(filing, { grantId: randomUUID() }), aborted),
      ];
      const observed = runtime.observe(async () => {
        for (const operation of operations) await assert.rejects(operation, { name: 'AbortError' });
      });
      const result = await observed.done;
      assert.equal(result.ok, true, result.error?.message);
      assert.equal(observed.queries.length, 0);
      assert.deepEqual(await counts(filing), { revision: 1, last_message_number: '0', messages: 0, audits: 2 });
    });

    await t.test('aborting after the reply commit does not pretend to undo the saved message', async () => {
      const filing = await newCase();
      const grant = await founder.port.assign(await assignment(filing), signal());
      const abort = new AbortController();
      let inserted = false;
      let committed = false;
      const observed = runtime.observe(() => worker.port.reply(reply(filing, grant), abort.signal), async (query, run) => {
        const result = await run();
        if (/^\s*insert into "audit_event"/i.test(query.sql)) inserted = true;
        if (inserted && /^\s*commit\b/i.test(query.sql)) { committed = true; abort.abort(); }
        return result;
      });
      const result = await observed.done;
      assert.equal(committed, true);
      assert.equal(abort.signal.aborted, true);
      assert.equal(result.ok, true, result.error?.message);
      assert.equal(result.value.number, '1');
      assert.equal((await counts(filing)).messages, 1);
    });

    await t.test('grant revocation winning a case-lock wait rejects the entire read envelope', async () => {
      const filing = await newCase();
      const grant = await founder.port.assign(await assignment(filing), signal());
      const gate = await owner.connect();
      let released = false;
      async function release() {
        if (released) return;
        released = true;
        try { await gate.query('COMMIT'); } finally { gate.release(); }
      }
      try {
        await gate.query('BEGIN');
        await gate.query('SELECT id FROM "user" WHERE id=$1 FOR SHARE', [worker.userId]);
        await gate.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.id]);
        const reading = runtime.observe(() => worker.port.read({ taxFilingCaseId: filing.id }, signal()));
        let blocked = false;
        const deadline = Date.now() + 4000;
        while (!blocked && Date.now() < deadline) {
          for (const pid of reading.pids) {
            blocked ||= (await owner.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [gate.processID, pid])).rows[0].blocked;
          }
          if (!blocked) await delay(5);
        }
        assert.equal(blocked, true, 'Observe the actual facade read waiting on the case row');
        await gate.query(`UPDATE tax_filing_case_support_grant SET revoked_at=clock_timestamp(),
        revoked_by_user_id=$2,revocation_reason='Synthetic held revoke' WHERE id=$1`, [grant.grantId, founder.userId]);
        await gate.query('UPDATE tax_filing_case SET revision=revision+1 WHERE id=$1', [filing.id]);
        await release();
        const result = await reading.done;
        assert.equal(result.ok, false);
        assert.equal(result.error.statusCode, 403);
        assert.equal(result.value, undefined);
        await denied(() => worker.port.reply(reply(filing, grant), signal()), 403);
      } finally { await release(); }
    });

    await t.test('current suspension defeats a facade created while staff was eligible', async () => {
      const target = await person({ staff: true });
      const filing = await newCase();
      const grant = await founder.port.assign(await assignment(filing, target), signal());
      await owner.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [target.userId]);
      await denied(() => target.port.read({ taxFilingCaseId: filing.id }, signal()), 403);
      await denied(() => target.port.reply(reply(filing, grant), signal()), 403);
    });

    await t.test('all four native session revocation handlers invalidate already-created ports', async () => {
      for (const method of ['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
        const target = await person({ staff: true });
        const filing = await newCase();
        const grant = await founder.port.assign(await assignment(filing, target), signal());
        assert.equal((await target.port.read({ taxFilingCaseId: filing.id }, signal())).viewerUserId, target.userId);
        assert.equal((await runtime.native(method, target)).status, 200);
        await denied(() => target.port.read({ taxFilingCaseId: filing.id }, signal()), 401);
        await denied(() => target.port.reply(reply(filing, grant), signal()), 401);
      }
    });

    // These owner-written synthetic assurance facts isolate the caller-transaction
    // policy. Native MFA issuance is tested by Auth and the connected browser flow;
    // this suite does not claim that inserting fixture facts proves MFA issuance.
    const setupPolicy = { recheckResourceAccess: runtime.recheckTaxFilingCaseSessionAccess };
    async function markFactor(target, method = 'totp') {
      const [current] = (await owner.query(`SELECT authenticator_version,recovery_codes_version FROM "user" WHERE id=$1`,
        [target.userId])).rows;
      let keyId = null;
      if (method === 'passkey') {
        keyId = randomUUID();
        await owner.query(`INSERT INTO passkey(id,user_id,public_key,credential_id,counter,device_type,backed_up)
        VALUES($1,$2,'synthetic-unused-public-key',$3,0,'singleDevice',false)`, [keyId, target.userId, randomUUID()]);
      }
      await owner.query(`UPDATE session SET factor_method=$2,factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$3,factor_recovery_codes_version=$4,factor_passkey_id=$5 WHERE id=$1`,
      [target.sessionId, method, method === 'passkey' ? null : current.authenticator_version,
        method === 'recovery-code' ? current.recovery_codes_version : null, keyId]);
    }
    async function setupAssurance(target, method = 'totp') {
      const version = randomUUID();
      await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,
      recovery_codes_version=$3,recovery_codes_acknowledged_version=$3 WHERE id=$1`,
      [target.userId, randomUUID(), version]);
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'synthetic-unused-secret','synthetic-unused-encrypted-codes',true)`, [randomUUID(), target.userId]);
      await markFactor(target, method);
      return runtime.createCaseConversationOperations(target.headers, setupPolicy);
    }
    async function waitBlocked(operation, blockerPid) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        for (const pid of operation.pids) {
          if ((await owner.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [blockerPid, pid])).rows[0].blocked) return pid;
        }
        await delay(5);
      }
      assert.fail('PostgreSQL must report the intended independent lock wait');
    }

    await t.test('the explicit setup policy denies password-only, recovery-code, future proof and malformed enrollment states', async () => {
      const target = await person({ staff: true });
      const filing = await newCase();
      const grant = await founder.port.assign(await assignment(filing, target), signal());
      const port = runtime.createCaseConversationOperations(target.headers, setupPolicy);
      const before = await counts(filing);
      await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
      await denied(() => port.reply(reply(filing, grant), signal()), 403);
      await setupAssurance(target);
      assert.equal((await port.read({ taxFilingCaseId: filing.id }, signal())).viewerUserId, target.userId);
      await markFactor(target, 'recovery-code');
      await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
      await markFactor(target, 'passkey');
      assert.equal((await port.read({ taxFilingCaseId: filing.id }, signal())).viewerUserId, target.userId);
      await owner.query("UPDATE session SET factor_verified_at=clock_timestamp()+interval '1 hour' WHERE id=$1", [target.sessionId]);
      await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
      await markFactor(target);
      await owner.query('UPDATE two_factor SET verified=false WHERE user_id=$1', [target.userId]);
      await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
      await owner.query('UPDATE two_factor SET verified=true WHERE user_id=$1', [target.userId]);
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'synthetic-duplicate','synthetic-duplicate',true)`, [randomUUID(), target.userId]);
      await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
      assert.deepEqual(await counts(filing), before);
    });

    await t.test('all six facade operations propagate the same snapshotted server policy', async () => {
      const manager = await person({ founder: true });
      const filing = await newCase();
      const grant = await manager.port.assign(await assignment(filing, manager), signal());
      const base = runtime.recheckTaxFilingCaseSessionAccess;
      let checks = 0;
      const options = { async recheckResourceAccess(transaction, binding) { checks++; await base(transaction, binding); } };
      await setupAssurance(manager);
      const port = runtime.createCaseConversationOperations(manager.headers, options);
      options.recheckResourceAccess = async () => assert.fail('A later caller mutation cannot replace the captured policy');
      await port.read({ taxFilingCaseId: filing.id }, signal());
      await port.team({ taxFilingCaseId: filing.id, cursor: { supportRole: 'primary', userId: manager.userId } }, signal());
      await port.staff({ taxFilingCaseId: filing.id }, signal());
      await port.reply(reply(filing, grant), signal());
      const input = await assignment(filing, worker, 'escalation');
      const added = await port.assign(input, signal());
      const removal = { taxFilingCaseId: filing.id, grantId: added.grantId,
        expectedTaxFilingCaseRevision: added.taxFilingCaseRevision, reason: 'Synthetic policy removal', requestId: randomUUID() };
      await port.revoke(removal, signal());
      assert.ok(checks >= 20, 'Each operation checks after session locking, after case waiting and before returning');
      const before = await counts(filing);
      await owner.query('UPDATE "user" SET recovery_codes_acknowledged_version=NULL WHERE id=$1', [manager.userId]);
      for (const run of [
        () => port.read({ taxFilingCaseId: filing.id }, signal()),
        () => port.team({ taxFilingCaseId: filing.id, cursor: { supportRole: 'primary', userId: manager.userId } }, signal()),
        () => port.staff({ taxFilingCaseId: filing.id }, signal()),
        () => port.reply(reply(filing, grant), signal()),
        () => port.assign(input, signal()),
        () => port.revoke(removal, signal()),
      ]) await denied(run, 403);
      assert.deepEqual(await counts(filing), before);
    });

    await t.test('a missing or malformed current authenticator generation denies otherwise complete setup', async () => {
      const target = await person({ staff: true });
      const port = await setupAssurance(target);
      const filing = await newCase();
      const grant = await founder.port.assign(await assignment(filing, target), signal());
      const original = (await owner.query('SELECT authenticator_version FROM "user" WHERE id=$1', [target.userId])).rows[0].authenticator_version;
      const before = await counts(filing);
      for (const version of [null, '', '   ', 'not-a-uuid']) {
        await owner.query('UPDATE "user" SET authenticator_version=$2 WHERE id=$1', [target.userId, version]);
        await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
        await denied(() => port.reply(reply(filing, grant), signal()), 403);
        assert.deepEqual(await counts(filing), before);
      }
      // A syntactically valid replacement is still stale proof, not a repair.
      await owner.query('UPDATE "user" SET authenticator_version=$2 WHERE id=$1', [target.userId, randomUUID()]);
      await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
      await owner.query('UPDATE "user" SET authenticator_version=$2 WHERE id=$1', [target.userId, original]);
      assert.equal((await port.read({ taxFilingCaseId: filing.id }, signal())).viewerUserId, target.userId);
      assert.equal((await port.reply(reply(filing, grant), signal())).number, '1');
    });

    await t.test('client creation and replies apply explicit assurance before writing or retry lookup', async () => {
      const target = await person();
      const input = { taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID() };
      await denied(() => runtime.createTaxFilingCase(target.headers, input, setupPolicy), 403);
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM tax_filing_case WHERE created_by_user_id=$1',
        [target.userId])).rows[0].n, 0);
      await setupAssurance(target);
      const created = await runtime.createTaxFilingCase(target.headers, input, setupPolicy);
      const command = { taxFilingCaseId: created.taxFilingCase.id, membershipRevision: created.access.membershipRevision,
        clientRequestId: randomUUID(), body: 'Synthetic assured client message' };
      await runtime.replyAsClient(target.headers, command, setupPolicy);
      const before = await counts(created.taxFilingCase);
      await owner.query('UPDATE "user" SET recovery_codes_version=$2,recovery_codes_acknowledged_version=NULL WHERE id=$1',
        [target.userId, randomUUID()]);
      await denied(() => runtime.createTaxFilingCase(target.headers, input, setupPolicy), 403);
      await denied(() => runtime.replyAsClient(target.headers, command, setupPolicy), 403);
      assert.deepEqual(await counts(created.taxFilingCase), before);
    });

    await t.test('recovery regeneration winning the user-lock wait defeats an already-started reply with no writes', async () => {
      const target = await person({ staff: true });
      const port = await setupAssurance(target);
      const filing = await newCase();
      const grant = await founder.port.assign(await assignment(filing, target), signal());
      const before = await counts(filing);
      const gate = await owner.connect();
      let released = false;
      async function release() {
        if (released) return; released = true;
        try { await gate.query('COMMIT'); } finally { gate.release(); }
      }
      try {
        await gate.query('BEGIN');
        await gate.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [target.userId]);
        await gate.query('UPDATE "user" SET recovery_codes_version=$2,recovery_codes_acknowledged_version=NULL WHERE id=$1',
          [target.userId, randomUUID()]);
        const sending = runtime.observe(() => port.reply(reply(filing, grant), signal()));
        await waitBlocked(sending, gate.processID);
        await release();
        const result = await sending.done;
        assert.equal(result.ok, false); assert.equal(result.error.statusCode, 403);
        assert.equal(result.error.body.code, 'ACCOUNT_SETUP_REQUIRED');
        assert.deepEqual(await counts(filing), before);
        assert.equal((await owner.query('SELECT revoked_at FROM tax_filing_case_support_grant WHERE id=$1',
          [grant.grantId])).rows[0].revoked_at, null);
      } finally { await release(); }
    });

    await t.test('a reply winning user SHARE commits once before the queued recovery regeneration', async () => {
      const target = await person({ staff: true });
      const port = await setupAssurance(target);
      const filing = await newCase();
      const grant = await founder.port.assign(await assignment(filing, target), signal());
      const before = await counts(filing);
      let releaseReply;
      const replyGate = new Promise((resolve) => { releaseReply = resolve; });
      let userLocked;
      const locked = new Promise((resolve) => { userLocked = resolve; });
      let held = false;
      const sending = runtime.observe(() => port.reply(reply(filing, grant), signal()), async (query, run) => {
        const result = await run();
        if (!held && /^select\b[\s\S]*\bfrom "user"[\s\S]*\bfor share\b/i.test(query.sql)) {
          held = true; userLocked(query.processId); await replyGate;
        }
        return result;
      });
      const changer = await owner.connect();
      let change;
      try {
        const replyPid = await Promise.race([locked, delay(4000).then(() => assert.fail('The reply did not acquire its user lock'))]);
        await changer.query('BEGIN');
        change = changer.query('UPDATE "user" SET recovery_codes_version=$2,recovery_codes_acknowledged_version=NULL WHERE id=$1',
          [target.userId, randomUUID()]);
        const deadline = Date.now() + 4000; let blocked = false;
        while (!blocked && Date.now() < deadline) {
          blocked = (await owner.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [replyPid, changer.processID])).rows[0].blocked;
          if (!blocked) await delay(5);
        }
        assert.equal(blocked, true, 'The native batch writer must wait for the reply user SHARE lock');
        releaseReply();
        const result = await sending.done;
        assert.equal(result.ok, true, result.error?.message);
        await change; await changer.query('COMMIT');
        assert.deepEqual(await counts(filing), { ...before, last_message_number: '1', messages: before.messages + 1, audits: before.audits + 1 });
        await denied(() => port.reply(reply(filing, grant), signal()), 403);
      } finally {
        releaseReply(); await sending.done;
        if (change) await change;
        try { await changer.query('ROLLBACK'); } finally { changer.release(); }
      }
    });

    await t.test('setup assurance never substitutes for current staff grants or native session revocation', async () => {
      for (const revoke of ['grant', 'suspension', 'sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
        const target = await person({ staff: true });
        const port = await setupAssurance(target);
        const filing = await newCase();
        const grant = await founder.port.assign(await assignment(filing, target), signal());
        assert.equal((await port.read({ taxFilingCaseId: filing.id }, signal())).viewerUserId, target.userId);
        if (revoke === 'grant') await runtime.revokeSupport(founder.headers, { taxFilingCaseId: filing.id,
          grantId: grant.grantId, expectedTaxFilingCaseRevision: 2, reason: 'Synthetic policy revoke', requestId: randomUUID() });
        else if (revoke === 'suspension') await owner.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [target.userId]);
        else assert.equal((await runtime.native(revoke, target)).status, 200);
        const before = await counts(filing);
        const status = ['grant', 'suspension'].includes(revoke) ? 403 : 401;
        await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), status);
        await denied(() => port.reply(reply(filing, grant), signal()), status);
        assert.deepEqual(await counts(filing), before);
      }
    });

    async function policyRecord(target) {
      const row = (await owner.query(`SELECT p.sign_in_id AS "signInId",p.revision
      FROM sign_in_policy p JOIN session_reference r ON r.sign_in_id=p.sign_in_id AND r.user_id=p.user_id
      WHERE r.native_session_id=$1 AND p.user_id=$2`, [target.sessionId, target.userId])).rows[0];
      assert.ok(row, 'The actual native sign-in must have a durable policy record');
      return row;
    }
    // Deliberate owner-only clock fixtures, not an implementation of activity or
    // authentication. Every deadline below is ultimately checked by PostgreSQL.
    async function ageIdle(target, seconds) {
      const { signInId } = await policyRecord(target);
      await owner.query(`WITH measured AS MATERIALIZED (SELECT clock_timestamp() AS checked_at)
      UPDATE sign_in_policy SET signed_in_at=measured.checked_at-interval '1 hour',
        absolute_expires_at=measured.checked_at+interval '6 hours',
        last_activity_at=measured.checked_at-$2::double precision*interval '1 second',locked_at=NULL
      FROM measured WHERE sign_in_id=$1`, [signInId, seconds]);
      return policyRecord(target);
    }
    const ownCase = async (target) => (await runtime.createTaxFilingCase(target.headers, {
      taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
    }, setupPolicy)).taxFilingCase;

    await t.test('Lock now queued first defeats a reply through the same real user-lock ordering', async () => {
      const target = await person({ staff: true });
      const port = await setupAssurance(target);
      const filing = await newCase();
      const grant = await founder.port.assign(await assignment(filing, target), signal());
      const policy = await policyRecord(target);
      const before = await counts(filing);
      const gate = await owner.connect();
      let locked, sending;
      let released = false;
      const release = async () => {
        if (released) return; released = true;
        try { await gate.query('COMMIT'); } finally { gate.release(); }
      };
      try {
        await gate.query('BEGIN');
        await gate.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [target.userId]);
        locked = runtime.observe(() => runtime.lockCurrentSignIn(target.headers, { signInId: policy.signInId }));
        const lockingPid = await waitBlocked(locked, gate.processID);
        sending = runtime.observe(() => port.reply(reply(filing, grant), signal()));
        await waitBlocked(sending, lockingPid); // Include the earlier queued incompatible writer.
        await release();
        const lockResult = await locked.done;
        const replyResult = await sending.done;
        assert.equal(lockResult.ok, true, lockResult.error?.message);
        assert.equal(lockResult.value.state, 'locked');
        assert.equal(replyResult.ok, false); assert.equal(replyResult.error.body.code, 'SESSION_LOCKED');
        assert.deepEqual(await counts(filing), before);
        await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
        await denied(() => runtime.recordSessionActivity(target.headers, policy), 403);
      } finally {
        await release();
        if (locked) await locked.done;
        if (sending) await sending.done;
      }
    });

    await t.test('a reply holding user SHARE commits before Lock now acknowledges the shared lock', async () => {
      const target = await person({ staff: true });
      const port = await setupAssurance(target);
      const filing = await newCase();
      const grant = await founder.port.assign(await assignment(filing, target), signal());
      const policy = await policyRecord(target);
      const before = await counts(filing);
      let releaseReply, userLocked;
      const replyGate = new Promise((resolve) => { releaseReply = resolve; });
      const acquired = new Promise((resolve) => { userLocked = resolve; });
      let held = false, committed = false;
      const sending = runtime.observe(() => port.reply(reply(filing, grant), signal()), async (query, run) => {
        const value = await run();
        if (!held && /^select\b[\s\S]*\bfrom "user"[\s\S]*\bfor share\b/i.test(query.sql)) {
          held = true; userLocked(query.processId); await replyGate;
        }
        if (/^commit\b/i.test(query.sql)) committed = true;
        return value;
      });
      let locking;
      try {
        const replyPid = await Promise.race([acquired, delay(4000).then(() => assert.fail('Reply user lock was not observed'))]);
        locking = runtime.observe(() => runtime.lockCurrentSignIn(target.headers, { signInId: policy.signInId }));
        await waitBlocked(locking, replyPid);
        releaseReply();
        const sent = await sending.done;
        assert.equal(sent.ok, true, sent.error?.message);
        const locked = await locking.done;
        assert.equal(committed, true); assert.equal(locked.ok, true, locked.error?.message);
        assert.equal(locked.value.state, 'locked');
        assert.deepEqual(await counts(filing), { ...before, last_message_number: '1', messages: before.messages + 1, audits: before.audits + 1 });
        await denied(() => port.reply(reply(filing, grant), signal()), 403);
      } finally {
        releaseReply(); await sending.done;
        if (locking) await locking.done;
      }
    });

    await t.test('staff idle expiry during a case-lock wait rejects the reply without allocating a message', async () => {
      const target = await person({ staff: true });
      const port = await setupAssurance(target);
      const filing = await newCase();
      const grant = await founder.port.assign(await assignment(filing, target), signal());
      const before = await counts(filing);
      const { signInId } = await ageIdle(target, 299);
      const gate = await owner.connect();
      let released = false, sending;
      const release = async () => {
        if (released) return; released = true;
        try { await gate.query('COMMIT'); } finally { gate.release(); }
      };
      try {
        await gate.query('BEGIN');
        await gate.query('SELECT id FROM "user" WHERE id=$1 FOR SHARE', [target.userId]);
        await gate.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.id]);
        sending = runtime.observe(() => port.reply(reply(filing, grant), signal()));
        await waitBlocked(sending, gate.processID);
        const deadline = Date.now() + 4000; let expired = false;
        while (!expired && Date.now() < deadline) {
          expired = (await owner.query(`SELECT last_activity_at+interval '5 minutes' <= clock_timestamp() AS expired
          FROM sign_in_policy WHERE sign_in_id=$1`, [signInId])).rows[0].expired;
          if (!expired) await delay(10);
        }
        assert.equal(expired, true, 'Observe PostgreSQL wall time crossing the real staff idle deadline');
        await release();
        const result = await sending.done;
        assert.equal(result.ok, false); assert.equal(result.error.body.code, 'SESSION_IDLE_EXPIRED');
        assert.deepEqual(await counts(filing), before);
      } finally { await release(); if (sending) await sending.done; }
    });

    await t.test('the list third-argument policy enforces Lock now and retains independent client membership checks', async () => {
      const target = await person();
      const port = await setupAssurance(target);
      const filing = await ownCase(target);
      assert.deepEqual((await runtime.listTaxFilingCases(target.headers, {}, setupPolicy)).taxFilingCases.map((row) => row.id), [filing.id]);
      const before = await counts(filing);
      const gate = await owner.connect();
      try {
        await gate.query('BEGIN');
        await gate.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [target.userId]);
        await gate.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.id]);
        await gate.query(`UPDATE tax_filing_case_client_access SET revoked_at=clock_timestamp(),revision=revision+1,
        revoked_by_user_id=$3,revocation_reason='Synthetic policy membership withdrawal'
        WHERE tax_filing_case_id=$1 AND user_id=$2`, [filing.id, target.userId, founder.userId]);
        await gate.query('COMMIT');
      } finally { try { await gate.query('ROLLBACK'); } finally { gate.release(); } }
      assert.equal((await runtime.readSessionPolicyStatus(target.headers, 'client')).state, 'active');
      assert.deepEqual((await runtime.listTaxFilingCases(target.headers, {}, setupPolicy)).taxFilingCases, []);
      await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
      assert.deepEqual(await counts(filing), before);
      const other = await ownCase(target);
      const policy = await policyRecord(target);
      assert.equal((await runtime.lockCurrentSignIn(target.headers, { signInId: policy.signInId }, 'client')).state, 'locked');
      await denied(() => runtime.listTaxFilingCases(target.headers, {}, setupPolicy), 403);
      // The compatibility baseline is intentionally opt-in; it proves that passing
      // the policy, rather than empty membership, caused the previous denial.
      assert.deepEqual((await runtime.listTaxFilingCases(target.headers)).taxFilingCases.map((row) => row.id), [other.id]);
    });

    await t.test('staff and client idle profiles are selected from current server state, never browser policy flags', async () => {
      const customer = await person();
      const employee = await person({ staff: true });
      const customerPort = await setupAssurance(customer);
      const employeePort = await setupAssurance(employee);
      const customerFiling = await ownCase(customer);
      const employeeFiling = await ownCase(employee);
      await ageIdle(customer, 360); await ageIdle(employee, 360);
      assert.equal((await customerPort.read({ taxFilingCaseId: customerFiling.id }, signal())).workspace.access.kind, 'client');
      await denied(() => employeePort.read({ taxFilingCaseId: employeeFiling.id }, signal()), 403);
      const forged = new Headers(employee.headers);
      forged.set('x-session-policy', 'client'); forged.set('x-user-role', 'client');
      await denied(() => runtime.createCaseConversationOperations(forged, setupPolicy)
        .read({ taxFilingCaseId: employeeFiling.id }, signal()), 403);
      await denied(() => employeePort.read({ taxFilingCaseId: employeeFiling.id, policy: 'client' }, signal()), 400);
      // Suspension never downgrades retained staff timing to the client profile.
      await owner.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [employee.userId]);
      await denied(() => employeePort.read({ taxFilingCaseId: employeeFiling.id }, signal()), 403);
      await ageIdle(employee, 0);
      assert.equal((await employeePort.read({ taxFilingCaseId: employeeFiling.id }, signal())).workspace.access.kind, 'client');
      await ageIdle(customer, 14.25 * 60);
      assert.equal((await customerPort.read({ taxFilingCaseId: customerFiling.id }, signal())).workspace.access.kind, 'client');
      await ageIdle(customer, 16 * 60);
      await denied(() => customerPort.read({ taxFilingCaseId: customerFiling.id }, signal()), 403);
    });

    await t.test('an absent-staff promotion winning user NO KEY UPDATE applies the stricter idle profile to the queued read', async () => {
      const target = await person();
      const port = await setupAssurance(target);
      const filing = await ownCase(target);
      await ageIdle(target, 360);
      const before = await counts(filing);
      const gate = await owner.connect();
      let released = false, reading;
      const release = async () => {
        if (released) return; released = true;
        try { await gate.query('COMMIT'); } finally { gate.release(); }
      };
      try {
        await gate.query('BEGIN');
        await gate.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [target.userId]);
        await gate.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
        VALUES($1,'active',true,false)`, [target.userId]);
        reading = runtime.observe(() => port.read({ taxFilingCaseId: filing.id }, signal()));
        await waitBlocked(reading, gate.processID);
        await release();
        const result = await reading.done;
        assert.equal(result.ok, false); assert.equal(result.error.body.code, 'SESSION_IDLE_EXPIRED');
        assert.equal(result.value, undefined); assert.deepEqual(await counts(filing), before);
      } finally { await release(); if (reading) await reading.done; }
    });

    await t.test('a client read holding user SHARE commits before absent-staff promotion can proceed', async () => {
      const target = await person();
      const port = await setupAssurance(target);
      const filing = await ownCase(target);
      await ageIdle(target, 360);
      const before = await counts(filing);
      let releaseRead, userLocked;
      const readGate = new Promise((resolve) => { releaseRead = resolve; });
      const acquired = new Promise((resolve) => { userLocked = resolve; });
      let held = false, committed = false;
      const reading = runtime.observe(() => port.read({ taxFilingCaseId: filing.id }, signal()), async (query, run) => {
        const value = await run();
        if (!held && /^select\b[\s\S]*\bfrom "user"[\s\S]*\bfor share\b/i.test(query.sql)) {
          held = true; userLocked(query.processId); await readGate;
        }
        if (/^commit\b/i.test(query.sql)) committed = true;
        return value;
      });
      const promoter = await owner.connect();
      let promoted;
      try {
        const readingPid = await Promise.race([acquired, delay(4000).then(() => assert.fail('Read user lock was not observed'))]);
        promoted = (async () => {
          await promoter.query('BEGIN');
          await promoter.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [target.userId]);
          // The observed conflicting PostgreSQL lock establishes commit order;
          // independent socket callbacks need not publish their JS flags in order.
          await promoter.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
          VALUES($1,'active',true,false)`, [target.userId]);
          await promoter.query('COMMIT');
        })().then(() => ({ ok: true }), (error) => ({ ok: false, error }));
        await waitBlocked({ pids: new Set([promoter.processID]) }, readingPid);
        releaseRead();
        const result = await reading.done;
        assert.equal(result.ok, true, result.error?.message);
        assert.equal(result.value.workspace.access.kind, 'client');
        const changed = await promoted; assert.equal(changed.ok, true, changed.error?.message);
        assert.equal(committed, true);
        const profileRead = reading.queries.findIndex((query) => /^select\b/i.test(query.sql)
          && /\bjoin "staff_access"/i.test(query.sql) && /\bjoin "staff_workspace_membership"/i.test(query.sql));
        const staffLock = reading.queries.findIndex((query) => /^select\b/i.test(query.sql)
          && /\bfrom "staff_access"/i.test(query.sql) && /\bfor share\b/i.test(query.sql));
        assert.ok(profileRead >= 0 && staffLock > profileRead,
          'Profile selection must precede the Case service staff-row lock');
        assert.doesNotMatch(reading.queries[profileRead].sql, /\bfor (?:key share|share|update|no key update)\b/i,
          'Profile selection must read authority without taking row locks');
        await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
        assert.deepEqual(await counts(filing), before);
      } finally {
        releaseRead(); await reading.done;
        if (promoted) await promoted;
        try { await promoter.query('ROLLBACK'); } finally { promoter.release(); }
      }
    });
  });
});

describe('Staff route', () => {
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

    async function person({ name = 'Synthetic Support Person', staff = false, founder = false,
      manager = founder, assured = true } = {}) {
      const value = await runtime.seed();
      await owner.query('UPDATE "user" SET name=$2 WHERE id=$1', [value.userId, name]);
      if (staff || manager) await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
      VALUES($1,'active',true,$2)`, [value.userId, manager]);
      if (founder) await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
      revision,staff_status,can_handle_support,can_manage_support)
      VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
      if (assured) await seedRouteAssurance(owner, value);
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
});

describe('Account route', () => {
  const { Headers, Request } = globalThis;
  const role = 'fixture_client_conversation_runtime';

  test('client conversation actual route enforces native viewer, membership, assurance, retries and lock waits', { timeout: 120000 }, async t => {
    const fixture = await createFixture({ workspace: true });
    const owner = fixture.pool;
    let pool, runtime;
    t.after(async () => {
      runtime?.close();
      try { if (pool) await pool.end(); }
      finally { await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); }
    });
    for (const statement of await clientConversationPreferenceStatements()) await owner.query(statement);
    await owner.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    for (const statement of buildNeonRuntimeGrantStatements(role)) await owner.query(statement);
    await owner.query(`GRANT SELECT ON public.staff_workspace_membership TO ${role}`);
    await owner.query(`GRANT SELECT,INSERT ON public.tax_filing_case_notification_preference TO ${role}`);
    await owner.query(`GRANT UPDATE (membership_revision,locale,updated_at) ON public.tax_filing_case_notification_preference TO ${role}`);
    pool = new Pool({ ...owner.options, user: role, max: 3, application_name: 'client_case_conversation_fixture' });
    runtime = await createClientCaseConversationRuntime(pool, { fixtureOwnerPool: owner });
    const origin = runtime.caseRequestOrigin;
    t.diagnostic('Disposable socket-only PostgreSQL, actual native cookies/route/services, restricted runtime. Factor evidence seeded; no external mail/provider/app database.');

    async function person({ name = 'Synthetic Client', manager = false, assured = true } = {}) {
      const value = await runtime.seed();
      await owner.query('UPDATE "user" SET name=$2 WHERE id=$1', [value.userId, name]);
      if (manager) {
        await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
        VALUES($1,'active',true,true)`, [value.userId]);
        await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,revision,
        staff_status,can_handle_support,can_manage_support)
        VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
      }
      if (assured) await seedRouteAssurance(owner, value);
      return value;
    }
    const client = await person({ name: 'Synthetic First Client' });
    const spouse = await person({ name: 'Synthetic Second Client' });
    const founder = await person({ name: 'Synthetic Founder Full Name', manager: true });
    const stranger = await person({ name: 'Synthetic Unrelated Client' });
    const expected = person => ({ expectedViewerUserId: person.userId, expectedViewerSessionId: person.sessionId });
    async function newCase(person = client) {
      return (await runtime.createTaxFilingCase(person.headers, {
        taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
      })).taxFilingCase;
    }
    const readInput = (person, filing, extra = {}) => ({ taxFilingCaseId: filing.id, ...expected(person), ...extra });
    const replyInput = (person, filing, extra = {}) => ({ ...readInput(person, filing), membershipRevision: 1,
      clientRequestId: randomUUID(), body: 'Synthetic client case reply', ...extra });
    function request(person, operation, input, extra = {}) {
      const headers = new Headers(person?.headers);
      for (const [name, value] of Object.entries({ host: new URL(origin).host, origin, 'content-type': 'application/json',
        'sec-fetch-site': 'same-origin', 'x-forwarded-host': new URL(origin).host, 'x-forwarded-proto': 'https',
        'x-forwarded-port': '443', 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.9', ...extra })) headers.set(name, value);
      return new Request(`${origin}/api/tax-filing-cases/conversation`, {
        method: 'POST', headers, body: JSON.stringify({ operation, input }),
      });
    }
    async function api(person, operation, input, status = 200, extra) {
      const response = await runtime.clientConversationRoute.POST(request(person, operation, input, extra));
      assert.equal(response.status, status);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('access-control-allow-origin'), null);
      const body = await response.text();
      assert.ok(!body.includes(person?.token ?? 'absent-private-token'));
      if (!body) {
        assert.ok(status === 403 || status === 404, 'Only an expected closed-ingress response may omit JSON');
        return null;
      }
      return JSON.parse(body);
    }
    async function state(filing) {
      return (await owner.query(`SELECT last_message_number,
      (SELECT count(*)::int FROM tax_filing_case_message WHERE tax_filing_case_id=$1) AS messages,
      (SELECT count(*)::int FROM audit_event WHERE tax_filing_case_id=$1) AS audits
      FROM tax_filing_case WHERE id=$1`, [filing.id])).rows[0];
    }
    async function admit(person, filing) {
      await owner.query(`INSERT INTO tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id)
      VALUES($1,$2,$3)`, [filing.id, person.userId, founder.userId]);
    }
    async function gate(person, filing) {
      const connection = await owner.connect();
      await connection.query('BEGIN');
      await connection.query('SELECT id FROM "user" WHERE id=$1 FOR SHARE', [person.userId]);
      await connection.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.id]);
      let ended = false;
      return { connection, pid: connection.processID, async release() {
        if (ended) return; ended = true;
        try { await connection.query('COMMIT'); } finally { connection.release(); }
      } };
    }
    async function blocked(operation, blockerPid) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        for (const pid of operation.pids) {
          const row = (await owner.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [blockerPid, pid])).rows[0];
          if (row.blocked) return pid;
        }
        await delay(5);
      }
      assert.fail('Expected observed client request lock wait');
    }
    async function revoke(connection, person, filing) {
      await connection.query(`UPDATE tax_filing_case_client_access SET revision=revision+1,revoked_at=clock_timestamp(),
      revoked_by_user_id=$3,revocation_reason='Synthetic client revocation' WHERE tax_filing_case_id=$1 AND user_id=$2`,
      [filing.id, person.userId, founder.userId]);
    }

    await t.test('restricted role cannot rewrite membership, edit message history or alter schema', async () => {
      for (const statement of ['UPDATE tax_filing_case_client_access SET revision=revision+1 WHERE false',
        'DELETE FROM tax_filing_case_client_access WHERE false',
        'UPDATE tax_filing_case_message SET body=body WHERE false', 'DELETE FROM audit_event WHERE false',
        'CREATE TABLE public.unapproved_client_case(id integer)']) {
        await assert.rejects(() => pool.query(statement), error => error.code === '42501');
      }
    });
    await t.test('own client history and reply have a viewer-bound minimized projection with current display names', async () => {
      const filing = await newCase();
      const command = replyInput(client, filing, { body: ' First line\r\nSecond line ' });
      const saved = await api(client, 'reply', command);
      assert.equal(saved.viewerUserId, client.userId); assert.equal(saved.viewerSessionId, client.sessionId);
      assert.equal(saved.message.authorName, 'Synthetic First Client'); assert.equal(saved.message.body, 'First line\nSecond line');
      const history = await api(client, 'read', readInput(client, filing));
      assert.equal(history.workspace.membershipRevision, 1);
      assert.deepEqual(history.workspace.messages, [{ ...saved.message, emailDelivery: 'not-requested' }]);
      assert.deepEqual(Object.keys(history.workspace).sort(), ['membershipRevision', 'messages', 'nextAfter', 'taxFilingCase']);
      assert.equal(history.workspace.nextAfter, null);
      for (const name of ['supportTeam', 'permissions', 'email', 'grantId', 'staff', 'session', 'token']) {
        assert.ok(!Object.hasOwn(history.workspace, name));
      }
      const own = await newCase(founder);
      const ownHistory = await api(founder, 'read', readInput(founder, own));
      assert.deepEqual(Object.keys(ownHistory.workspace).sort(), Object.keys(history.workspace).sort());
    });
    await t.test('founder/assigned Staff cannot use the client surface without actual client membership', async () => {
      const filing = await newCase();
      await api(founder, 'read', readInput(founder, filing), 403);
      await api(founder, 'reply', replyInput(founder, filing), 403);
      await api(stranger, 'read', readInput(stranger, filing), 403);
      await api(stranger, 'reply', replyInput(stranger, filing), 403);
      assert.equal((await state(filing)).messages, 0);
    });
    await t.test('two same-case clients with revision1 cannot cross-write after a cookie/viewer switch', async () => {
      const filing = await newCase(); await admit(spouse, filing);
      const command = replyInput(client, filing);
      await api(spouse, 'read', readInput(client, filing), 403);
      await api(spouse, 'reply', command, 403);
      const before = await state(filing); assert.equal(before.messages, 0);
      const saved = await api(spouse, 'reply', { ...command, ...expected(spouse) });
      assert.equal(saved.message.authorUserId, spouse.userId);
      assert.equal(saved.message.authorName, 'Synthetic Second Client');
      assert.equal((await state(filing)).messages, 1);
    });
    await t.test('same-user replacement native session cannot fulfill an old screen precondition', async () => {
      const filing = await newCase();
      // Use the native fixture sign-in, then explicitly seed synthetic factor
      // evidence for that different session. This is not an MFA ceremony test;
      // the temporary fixture-only toggle avoids native 2FA's challenge response.
      const before = (await owner.query('SELECT two_factor_enabled FROM "user" WHERE id=$1', [client.userId])).rows[0];
      let otherSignIn;
      try {
        await owner.query('UPDATE "user" SET two_factor_enabled=false WHERE id=$1', [client.userId]);
        otherSignIn = await runtime.signIn(client);
      } finally { await owner.query('UPDATE "user" SET two_factor_enabled=$2 WHERE id=$1', [client.userId, before.two_factor_enabled]); }
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=(SELECT authenticator_version FROM "user" WHERE id=$1),
      factor_recovery_codes_version=NULL,factor_passkey_id=NULL WHERE id=$2 AND user_id=$1`, [client.userId, otherSignIn.sessionId]);
      assert.notEqual(otherSignIn.sessionId, client.sessionId);
      await api(otherSignIn, 'read', readInput(client, filing), 403);
      await api(otherSignIn, 'reply', replyInput(client, filing), 403);
      assert.equal((await state(filing)).messages, 0);
      const current = await api(otherSignIn, 'read', readInput(otherSignIn, filing));
      assert.equal(current.viewerSessionId, otherSignIn.sessionId);
    });
    await t.test('exact and simultaneous retries retain one canonical message; changed body conflicts', async () => {
      const filing = await newCase(); const command = replyInput(client, filing);
      const [first, second] = await Promise.all([api(client, 'reply', command), api(client, 'reply', command)]);
      assert.deepEqual(first, second);
      assert.deepEqual(await api(client, 'reply', command), first);
      await api(client, 'reply', { ...command, body: 'Changed request body' }, 409);
      assert.deepEqual(await state(filing), { last_message_number: '1', messages: 1, audits: 3 });
    });
    await t.test('revocation and regrant do not revive an old reply generation or reveal saved retry data', async () => {
      const filing = await newCase(); const command = replyInput(client, filing);
      await api(client, 'reply', command);
      const locked = await gate(client, filing);
      try { await revoke(locked.connection, client, filing); } finally { await locked.release(); }
      await api(client, 'read', readInput(client, filing), 403);
      await api(client, 'reply', command, 403);
      const regrant = await gate(client, filing);
      try { await regrant.connection.query(`UPDATE tax_filing_case_client_access SET revision=revision+1,
      revoked_at=NULL,revoked_by_user_id=NULL,revocation_reason=NULL WHERE tax_filing_case_id=$1 AND user_id=$2`, [filing.id, client.userId]); }
      finally { await regrant.release(); }
      await api(client, 'reply', command, 403);
      assert.equal((await api(client, 'read', readInput(client, filing))).workspace.membershipRevision, 3);
      assert.equal((await state(filing)).messages, 1);
    });
    await t.test('membership revoked while a mounted reply waits on the case lock denies all writes', async () => {
      const filing = await newCase(); const locked = await gate(client, filing);
      const before = await state(filing);
      try {
        const pending = runtime.observe(() => runtime.clientConversationRoute.POST(request(client, 'reply', replyInput(client, filing))));
        await blocked(pending, locked.pid);
        await revoke(locked.connection, client, filing); await locked.release();
        const result = await pending.done;
        assert.equal(result.ok, true); assert.equal(result.value.status, 403);
      } finally { await locked.release(); }
      assert.deepEqual(await state(filing), before);
    });
    await t.test('native session revocation and shared Account lock deny reads/replies without deleting history', async () => {
      for (const mode of ['lock', 'native']) {
        const target = await person(); const filing = await newCase(target);
        const command = replyInput(target, filing); await api(target, 'reply', command);
        if (mode === 'native') assert.equal((await runtime.native('revoke-session', target)).status, 200);
        else {
          const status = await runtime.readSessionPolicyStatus(target.headers, runtime.selectApplicationSessionPolicy);
          assert.equal((await runtime.lockCurrentSignIn(target.headers, { signInId: status.signInId }, runtime.selectApplicationSessionPolicy)).state, 'locked');
        }
        const expectedStatus = mode === 'native' ? 401 : 403;
        await api(target, 'read', readInput(target, filing), expectedStatus);
        await api(target, 'reply', command, expectedStatus);
        assert.equal((await state(filing)).messages, 1);
      }
    });
    await t.test('native expiry after the mounted reply waits on its case lock is rechecked before writing', async () => {
      const target = await person(); const filing = await newCase(target);
      await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [target.sessionId]);
      const locked = await gate(target, filing);
      const before = await state(filing);
      try {
        const pending = runtime.observe(() => runtime.clientConversationRoute.POST(request(target, 'reply', replyInput(target, filing))));
        await blocked(pending, locked.pid);
        const deadline = Date.now() + 4000;
        let expired = false;
        while (Date.now() < deadline) {
          expired = (await owner.query('SELECT expires_at<=clock_timestamp() AS expired FROM session WHERE id=$1', [target.sessionId])).rows[0]?.expired;
          if (expired) break;
          await delay(5);
        }
        assert.equal(expired, true, 'The database clock must observe expiry before releasing the case lock');
        await locked.release();
        const result = await pending.done;
        assert.equal(result.ok, true); assert.equal(result.value.status, 401);
      } finally { await locked.release(); }
      assert.deepEqual(await state(filing), before);
    });
    await t.test('pagination, unknown fields and missing viewer preconditions are bounded before writes', async () => {
      const filing = await newCase();
      for (const body of ['One', 'Two', 'Three']) await api(client, 'reply', replyInput(client, filing, { body }));
      const page = await api(client, 'read', readInput(client, filing, { limit: 2 }));
      assert.deepEqual(page.workspace.messages.map(row => row.number), ['1', '2']); assert.equal(page.workspace.nextAfter, '2');
      const next = await api(client, 'read', readInput(client, filing, { after: page.workspace.nextAfter }));
      assert.deepEqual(next.workspace.messages.map(row => row.number), ['3']); assert.equal(next.workspace.nextAfter, null);
      for (const extra of [{ after: '-1' }, { after: '9223372036854775808' }, { after: '01' }, { limit: 51 },
        { authorUserId: stranger.userId }, { permissions: { manageSupport: true } }, { expectedViewerSessionId: '' }]) {
        await api(client, 'read', readInput(client, filing, extra), 400);
      }
      await api(client, 'read', { taxFilingCaseId: filing.id }, 400);
      await api(client, 'reply', { taxFilingCaseId: filing.id, membershipRevision: 1, clientRequestId: randomUUID(), body: 'Missing binding' }, 400);
      assert.equal((await state(filing)).messages, 3);
    });
    await t.test('only an admitted client read retains its own English/Swahili preference and unchanged reads do not rewrite it', async () => {
      const filing = await newCase();
      const preferences = () => owner.query(`SELECT user_id,membership_revision,locale,updated_at,xmin::text AS version
      FROM tax_filing_case_notification_preference WHERE tax_filing_case_id=$1 ORDER BY user_id`, [filing.id]).then(value => value.rows);
      assert.deepEqual(await preferences(), []);
      await api(founder, 'read', readInput(founder, filing), 403, { 'x-jambo-finance-locale': 'sw' });
      assert.deepEqual(await preferences(), []);
      await api(client, 'read', readInput(client, filing));
      const first = await preferences();
      assert.equal(first.length, 1); assert.equal(first[0].user_id, client.userId);
      assert.equal(first[0].membership_revision, 1); assert.equal(first[0].locale, 'en');
      await api(client, 'read', readInput(client, filing));
      assert.deepEqual(await preferences(), first, 'The conditional upsert must leave unchanged row versions/timestamps intact');
      await api(client, 'read', readInput(client, filing), 200, { 'x-jambo-finance-locale': 'sw' });
      const swahili = await preferences();
      assert.equal(swahili[0].locale, 'sw'); assert.notEqual(swahili[0].version, first[0].version);
      await api(client, 'read', readInput(client, filing), 200, { 'x-jambo-finance-locale': 'fr' });
      assert.equal((await preferences())[0].locale, 'en');
    });
    await t.test('mounted public ingress admits only the configured origin and closes unsupported methods', async () => {
      const filing = await newCase();
      assert.equal(await api(client, 'read', readInput(client, filing), 404, { 'x-forwarded-host': 'other.example.test' }), null);
      for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']) {
        const response = runtime.clientConversationRoute[method](new Request(origin + '/api/tax-filing-cases/conversation', { method }));
        assert.equal(response.status, 404); assert.equal(response.headers.get('cache-control'), 'private, no-store');
      }
    });
  });
});

describe('HTTP transport', async () => {
  const ts = require('typescript');
  const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 };
  const { APIError, isAPIError } = await import(pathToFileURL(require.resolve('better-auth/api')));
  async function compileSource(name) {
    const source = await readFile(new URL(`../../src/server/tax-filing-cases/${name}.ts`, import.meta.url), 'utf8');
    return ts.transpileModule(source, { compilerOptions }).outputText;
  }
  const requestCompiled = await compileSource('request');

  describe('Conversation', async () => {
    const compiled = await compileSource('conversation-handler');
    const { AbortController, Headers, ReadableStream, Request, Response, TextDecoder, TextEncoder,
      Uint8Array, clearTimeout, setTimeout } = globalThis;
    const requestModule = { exports: {} };
    new Function('module', 'exports', 'require', requestCompiled)(requestModule, requestModule.exports, (name) => {
      assert.equal(name, 'server-only'); return {};
    });
    const origin = 'http://127.0.0.1:59000';
    const defaultInput = { taxFilingCaseId: 'synthetic-case' };

    function fixture({ result = { saved: true }, policy, operation } = {}) {
      const calls = [];
      const dependencies = {
        'server-only': {},
        'better-auth/api': { isAPIError },
        './request': requestModule.exports,
        './conversation-operations': { createCaseConversationOperations(headers, requestPolicy) {
          calls.push({ type: 'port', cookie: headers.get('cookie'), policy: requestPolicy });
          return Object.fromEntries(['read', 'team', 'staff', 'reply', 'assign', 'revoke'].map((name) => [name, async (input, signal) => {
            calls.push({ type: 'operation', name, input, signal });
            if (operation) return operation(name, input, signal);
            return result;
          }]));
        } },
      };
      const compiledModule = { exports: {} };
      const load = (name) => {
        assert.ok(Object.hasOwn(dependencies, name), `Unexpected runtime dependency ${name}`);
        return dependencies[name];
      };
      new Function('module', 'exports', 'require', 'Response', 'Headers', 'TextDecoder', 'Uint8Array',
        'setTimeout', 'clearTimeout', compiled)(compiledModule, compiledModule.exports, load,
        Response, Headers, TextDecoder, Uint8Array, setTimeout, clearTimeout);
      const create = compiledModule.exports.createCaseConversationRequestHandler;
      const handle = create({ origin, async assertResourceAccess(headers) {
        calls.push({ type: 'policy', cookie: headers.get('cookie') });
        if (policy) await policy(headers);
      } });
      return { calls, handle, create };
    }

    function request({ method = 'POST', body = { operation: 'read', input: defaultInput },
      headers: extras = {}, omit = [], url = origin + '/local/workspace', signal } = {}) {
      const headers = new Headers({ origin, host: new URL(url).host, 'content-type': 'application/json',
        cookie: 'synthetic-signed-cookie=private', ...extras });
      for (const name of omit) headers.delete(name);
      return new Request(url, { method, headers, signal,
        ...(['GET', 'HEAD'].includes(method) ? {} : { body: typeof body === 'object'
          && !(body instanceof Uint8Array) ? JSON.stringify(body) : body }),
      });
    }

    function assertPrivate(response) {
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('vary'), 'Cookie, Origin');
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }

    test('workspace dispatcher requires an explicit exact origin and resource policy', () => {
      const { create } = fixture();
      for (const value of [origin + '/', origin + '/path', 'file:///tmp', origin + '?test=1']) {
        assert.throws(() => create({ origin: value, assertResourceAccess: async () => {} }));
      }
      assert.throws(() => create({ origin }));
    });

    test('all six methods use guarded headers and policy before constructing or calling services', async () => {
      for (const operation of ['read', 'team', 'staff', 'reply', 'assign', 'revoke']) {
        const f = fixture({ result: { operation } });
        const req = request({ body: { operation, input: defaultInput } });
        const result = await f.handle(req);
        assert.equal(result.status, 200);
        assert.deepEqual(await result.json(), { operation });
        assert.deepEqual(f.calls.map((call) => call.type), ['policy', 'port', 'operation']);
        assert.equal(f.calls[0].cookie, 'synthetic-signed-cookie=private');
        assert.equal(f.calls[1].cookie, f.calls[0].cookie);
        assert.equal(f.calls[2].name, operation);
        assert.deepEqual(f.calls[2].input, defaultInput);
        assert.equal(f.calls[2].signal, req.signal);
        assertPrivate(result);
      }
    });

    test('the dispatcher snapshots and passes an explicit transaction policy to the service facade', async () => {
      const f = fixture();
      const recheck = async () => {};
      const options = { origin, assertResourceAccess: async () => {}, recheckResourceAccess: recheck };
      const handle = f.create(options);
      options.recheckResourceAccess = async () => assert.fail('Later mutation cannot switch a configured policy');
      const result = await handle(request());
      assert.equal(result.status, 200);
      assert.equal(f.calls[0].type, 'port');
      assert.equal(f.calls[0].policy.recheckResourceAccess, recheck);
      assert.equal(Object.isFrozen(f.calls[0].policy), true);
      assert.throws(() => f.create({ origin, assertResourceAccess: async () => {}, recheckResourceAccess: null }),
        /transaction resource policy/);
    });

    test('missing, null or foreign origins, a mismatched Host and cross-site fetch metadata deny before policy', async () => {
      const attempts = [
        { omit: ['origin'] }, { headers: { origin: 'null' } },
        { headers: { origin: 'https://attacker.example' } },
        { headers: { origin: 'http://127.0.0.1:59001' } },
        { headers: { host: 'attacker.example' } },
        { headers: { 'sec-fetch-site': 'cross-site' } },
        { headers: { 'sec-fetch-site': 'none' } },
        { url: 'http://attacker.example/local/workspace' },
      ];
      for (const attempt of attempts) {
        const f = fixture(); const result = await f.handle(request(attempt));
        assert.equal(result.status, 403);
        assert.deepEqual(f.calls, []);
        assertPrivate(result);
      }
    });

    test('GET and browser-form content types cannot dispatch operations', async () => {
      const attempts = [
        [{ method: 'GET' }, 405],
        [{ headers: { 'content-type': 'application/x-www-form-urlencoded' } }, 415],
        [{ headers: { 'content-type': 'text/plain' } }, 415],
        [{ headers: { 'content-encoding': 'gzip' } }, 415],
      ];
      for (const [attempt, status] of attempts) {
        const f = fixture(); const result = await f.handle(request(attempt));
        assert.equal(result.status, status); assert.deepEqual(f.calls, []); assertPrivate(result);
      }
    });

    test('unknown operations, unexpected authority envelopes and malformed UTF8/JSON never call policy or services', async () => {
      const bodies = [null, [], {}, { operation: 'unknown', input: defaultInput },
        { operation: 'read', input: [] }, { operation: 'read', input: null },
        { operation: 'read', input: defaultInput, actorUserId: 'forged-founder' },
        '{invalid private text', new Uint8Array([0xc3, 0x28])];
      for (const body of bodies) {
        const f = fixture(); const result = await f.handle(request({ body }));
        assert.equal(result.status, 400); assert.deepEqual(f.calls, []); assertPrivate(result);
      }
    });

    test('declared and actual excessive bodies are bounded before service dispatch', async () => {
      for (const length of ['-1', 'invalid', '999999999999999999999999999']) {
        const f = fixture(); const result = await f.handle(request({ headers: { 'content-length': length } }));
        assert.equal(result.status, 413); assert.deepEqual(f.calls, []);
      }
      // No Content-Length: the streamed byte count must independently enforce limits.
      const f = fixture();
      const result = await f.handle(request({ body: { operation: 'reply', input: { body: 'é'.repeat(250_000) } } }));
      assert.equal(result.status, 400); assert.deepEqual(f.calls, []); assertPrivate(result);
    });

    test('the envelope cap admits valid maximum-size replies after worst-case JSON escaping', async () => {
      const body = '\u0001'.repeat(32_768);
      assert.equal(new TextEncoder().encode(body).byteLength, 32_768);
      const f = fixture();
      const result = await f.handle(request({ body: { operation: 'reply', input: {
        taxFilingCaseId: 'synthetic-case', grantId: 'grant', clientRequestId: 'same-key', body,
      } } }));
      assert.equal(result.status, 200);
      assert.equal(f.calls.at(-1).input.body, body);
    });

    test('resource policy denials prevent delegation and native errors remain sanitized', async () => {
      for (const status of [400, 401, 403, 409, 429, 500]) {
        const nativeStatus = { 400: 'BAD_REQUEST', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN',
          409: 'CONFLICT', 429: 'TOO_MANY_REQUESTS', 500: 'INTERNAL_SERVER_ERROR' }[status];
        const f = fixture({ policy: async () => { throw new APIError(nativeStatus, {
          code: 'PRIVATE_NATIVE_DETAIL', message: 'private credentials SQL',
        }); } });
        const result = await f.handle(request());
        assert.equal(result.status, status);
        assert.deepEqual(f.calls.map((call) => call.type), ['policy']);
        const text = await result.text();
        assert.ok(!text.includes('PRIVATE') && !text.includes('credentials') && !text.includes('SQL'));
        assertPrivate(result);
      }
    });

    test('service failures never disclose native or unexpected exception text', async () => {
      for (const thrown of [new Error('private stack and SQL'), new APIError('FORBIDDEN', {
        code: 'PRIVATE_NATIVE_DETAIL', message: 'private credentials SQL',
      })]) {
        const f = fixture({ operation: async () => { throw thrown; } });
        const result = await f.handle(request());
        assert.equal(result.status, isAPIError(thrown) ? 403 : 500);
        const text = await result.text();
        assert.ok(!text.includes('PRIVATE') && !text.includes('private') && !text.includes('SQL'));
        assertPrivate(result);
      }
    });

    test('a canceled request cannot dispatch a body or operation', async () => {
      const controller = new AbortController(); controller.abort();
      const f = fixture();
      const result = await f.handle(request({ signal: controller.signal }));
      assert.equal(result.status, 400); assert.deepEqual(f.calls, []); assertPrivate(result);
    });

    test('a stalled streamed body is canceled after the bounded read deadline without service calls', async () => {
      let canceled = false;
      const f = fixture();
      const body = new ReadableStream({ cancel() { canceled = true; } });
      const req = new Request(origin + '/local/workspace', { method: 'POST', body, duplex: 'half',
        headers: { origin, host: '127.0.0.1:59000', 'content-type': 'application/json' },
      });
      const result = await f.handle(req);
      assert.equal(result.status, 400); assert.equal(canceled, true);
      assert.deepEqual(f.calls, []); assertPrivate(result);
    });
  });

  describe('List', async () => {
    const { AbortController, Headers, ReadableStream, Request, Uint8Array } = globalThis;
    const origin = 'http://localhost:59000';
    const sources = { 'list-handler': await compileSource('list-handler'), request: requestCompiled };
    function evaluate(source, require, timers = { setTimeout, clearTimeout }) {
      const loadedModule = { exports: {} };
      new Function('module', 'exports', 'require', 'setTimeout', 'clearTimeout', source)(
        loadedModule, loadedModule.exports, require, timers.setTimeout, timers.clearTimeout);
      return loadedModule.exports;
    }
    function fixture({ authorize, identify, service, expireBody = false } = {}) {
      const calls = [];
      const timers = [];
      const recheck = async () => {};
      const body = evaluate(sources.request, name => {
        assert.equal(name, 'server-only'); return {};
      }, { setTimeout(work, delay) {
        timers.push(delay);
        return setTimeout(work, expireBody ? 1 : delay);
      }, clearTimeout });
      const facade = evaluate(sources['list-handler'], name => {
        if (name === 'server-only') return {};
        if (name === 'better-auth/api') return { isAPIError };
        if (name === './request') return body;
        if (name === '../authentication/current-session') return { async resolveCurrentSession(headers) {
          calls.push({ edge: 'identity', cookie: headers.get('cookie') });
          await identify?.();
          return { userId: 'server-viewer', sessionId: 'private-session' };
        } };
        if (name === './case-lists') return { async listTaxFilingCases(headers, input, policy) {
          calls.push({ edge: 'service', cookie: headers.get('cookie'), input, policy });
          if (service) return service(input, policy);
          return { taxFilingCases: [{ id: 'synthetic-case', taxYear: 2026, revision: 2,
            workflowState: 'DRAFT', createdAt: '2026-11-08T01:00:00.000001Z' }], nextCursor: null };
        } };
        assert.fail(`Unexpected list handler dependency ${name}`);
      });
      const options = { origin, recheckResourceAccess: recheck, async assertResourceAccess(headers) {
        calls.push({ edge: 'staff', cookie: headers.get('cookie') });
        await authorize?.(headers);
      } };
      return { calls, timers, recheck, options, create: facade.createCaseListRequestHandler,
        handle: facade.createCaseListRequestHandler(options) };
    }
    function request({ method = 'POST', body = { scope: 'staff' }, headers: extra = {}, omit = [],
      url = origin + '/api/tax-filing-cases/inbox', signal } = {}) {
      const headers = new Headers({ host: new URL(url).host, origin, 'content-type': 'application/json',
        'sec-fetch-site': 'same-origin', cookie: 'native-session=opaque', ...extra });
      for (const name of omit) headers.delete(name);
      const input = typeof body === 'string' || body instanceof Uint8Array || body instanceof ReadableStream
        ? body : JSON.stringify(body);
      return new Request(url, { method, headers, signal,
        ...(['GET', 'HEAD'].includes(method) ? {} : { body: input, ...(body instanceof ReadableStream ? { duplex: 'half' } : {}) }),
      });
    }
    function privateResponse(response) {
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('vary'), 'Cookie, Origin');
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }

    test('list factory requires exact origin, a staff guard and a transaction access guard', () => {
      const { create, options } = fixture();
      for (const input of [undefined, null, 'not-a-function']) {
        assert.throws(() => create({ ...options, recheckResourceAccess: input }));
        assert.throws(() => create({ ...options, assertResourceAccess: input }));
      }
      for (const invalid of [origin + '/', origin + '/path', 'file:///tmp', origin + '?role=founder']) {
        assert.throws(() => create({ ...options, origin: invalid }));
      }
    });

    test('both internal list scopes use server identity and immutable policy with bounded cursor inputs', async () => {
      for (const scope of ['staff', 'manager']) {
        const f = fixture();
        const cursor = { createdAt: '2026-11-08T01:00:00.123456Z', id: 'b2222222-2222-4222-8222-222222222222' };
        const response = await f.handle(request({ body: { scope, cursor, limit: 25 } }));
        assert.equal(response.status, 200);
        const value = await response.json();
        assert.equal(value.viewerUserId, 'server-viewer');
        assert.equal(value.scope, scope);
        assert.equal(value.taxFilingCases.length, 1);
        assert.equal(value.nextCursor, null);
        assert.deepEqual(f.calls.map(call => call.edge), ['staff', 'identity', 'service']);
        assert.ok(f.calls.every(call => call.cookie === 'native-session=opaque'));
        assert.deepEqual(f.calls.at(-1).input, { scope, cursor, limit: 25 });
        assert.equal(f.calls.at(-1).policy.recheckResourceAccess, f.recheck);
        assert.equal(Object.isFrozen(f.calls.at(-1).policy), true);
        assert.doesNotMatch(JSON.stringify(value), /opaque|private-session/);
        privateResponse(response);
      }
    });

    test('later factory option mutation cannot switch staff or transaction guards', async () => {
      const f = fixture();
      f.options.recheckResourceAccess = async () => assert.fail('guard replaced');
      f.options.assertResourceAccess = async () => assert.fail('staff guard replaced');
      assert.equal((await f.handle(request())).status, 200);
      assert.equal(f.calls.at(-1).policy.recheckResourceAccess, f.recheck);
      assert.equal(f.calls[0].edge, 'staff');
    });

    test('client/default scopes, actor claims and unknown envelope fields never reach identity or lists', async () => {
      for (const body of [
        {}, { scope: 'client' }, { scope: 'admin' }, { scope: null }, { scope: ['staff'] },
        { scope: 'staff', actorUserId: 'forged' }, { scope: 'manager', viewerUserId: 'forged' },
        { scope: 'staff', role: 'founder' }, { scope: 'staff', input: {} },
        { scope: 'staff', operation: 'list' }, { scope: 'staff', now: 'forged-clock' },
      ]) {
        const f = fixture(); const response = await f.handle(request({ body }));
        assert.equal(response.status, 400);
        assert.deepEqual(await response.json(), { code: 'INVALID_REQUEST' });
        assert.deepEqual(f.calls, []);
        privateResponse(response);
      }
    });

    test('missing/foreign Origin, mismatched Host and cross-site requests fail before body consumption', async () => {
      for (const options of [
        { omit: ['origin'] }, { headers: { origin: 'null' } },
        { headers: { origin: 'https://foreign.invalid' } }, { headers: { host: 'foreign.invalid' } },
        { headers: { 'sec-fetch-site': 'cross-site' } }, { headers: { 'sec-fetch-site': 'none' } },
        { url: 'https://foreign.invalid/api/tax-filing-cases/inbox' },
      ]) {
        const f = fixture(); const input = request(options);
        const response = await f.handle(input);
        assert.equal(response.status, 403);
        assert.equal(input.bodyUsed, false);
        assert.deepEqual(f.calls, []);
        privateResponse(response);
      }
    });

    test('method, content type/encoding and claimed oversize are rejected before reading or staff work', async () => {
      for (const [options, status] of [
        [{ method: 'GET' }, 405], [{ method: 'DELETE' }, 405],
        [{ headers: { 'content-type': 'text/plain' } }, 415],
        [{ headers: { 'content-type': 'application/x-www-form-urlencoded' } }, 415],
        [{ headers: { 'content-encoding': 'gzip' } }, 415],
        [{ headers: { 'content-length': '4097' } }, 413],
        [{ headers: { 'content-length': '-1' } }, 413],
        [{ headers: { 'content-length': 'not-a-number' } }, 413],
      ]) {
        const f = fixture(); const input = request(options);
        const response = await f.handle(input);
        assert.equal(response.status, status);
        assert.equal(input.bodyUsed, false);
        assert.deepEqual(f.calls, []);
        privateResponse(response);
      }
    });

    test('JSON, object envelopes, raw UTF-8 and actual body bytes are bounded without Content-Length', async () => {
      for (const body of ['not-json', 'null', '[]', '42', '', new Uint8Array([0xc3, 0x28]),
        JSON.stringify({ scope: 'staff', padding: 'x'.repeat(4096) })]) {
        const f = fixture(); const response = await f.handle(request({ body }));
        assert.equal(response.status, 400);
        assert.deepEqual(f.calls, []);
        privateResponse(response);
      }
      let canceled = false;
      const body = new ReadableStream({ start(controller) {
        controller.enqueue(new Uint8Array(3000)); controller.enqueue(new Uint8Array(3000));
      }, cancel() { canceled = true; } });
      const f = fixture(); const response = await f.handle(request({ body }));
      assert.equal(response.status, 400);
      assert.equal(canceled, true);
      assert.deepEqual(f.calls, []);
    });

    test('slow streaming upload has a five-second deadline and cancels before identity work', async () => {
      let canceled = false;
      const body = new ReadableStream({ cancel() { canceled = true; } });
      const f = fixture({ expireBody: true });
      const response = await f.handle(request({ body }));
      assert.equal(response.status, 400);
      assert.deepEqual(f.timers, [5000], 'Only wall-clock waiting is accelerated; the saved deadline remains five seconds');
      assert.equal(canceled, true);
      assert.deepEqual(f.calls, []);
      privateResponse(response);
    });

    test('a pre-aborted request never runs identity, staff eligibility or list services', async () => {
      const abort = new AbortController(); abort.abort();
      const f = fixture(); const response = await f.handle(request({ signal: abort.signal }));
      assert.equal(response.status, 400);
      assert.deepEqual(f.calls, []);
      privateResponse(response);
    });

    test('staff, identity and list-service failures expose only fixed safe errors', async () => {
      for (const [error, status, code] of [
        [new APIError('BAD_REQUEST', { code: 'PRIVATE_INPUT' }), 400, 'INVALID_REQUEST'],
        [new APIError('UNAUTHORIZED', { code: 'PRIVATE_NATIVE' }), 401, 'UNAUTHORIZED'],
        [new APIError('FORBIDDEN', { message: 'private eligibility or grants' }), 403, 'FORBIDDEN'],
        [new APIError('CONFLICT', { code: 'PRIVATE_CURSOR' }), 409, 'CONFLICT'],
        [new APIError('TOO_MANY_REQUESTS', { code: 'PRIVATE_LIMITER' }), 429, 'INVALID_REQUEST'],
        [new Error('private SQL and credentials'), 500, 'UNAVAILABLE'],
      ]) for (const edge of ['authorize', 'identify', 'service']) {
        const f = fixture({ [edge]: async () => { throw error; } });
        const response = await f.handle(request());
        assert.equal(response.status, status);
        assert.deepEqual(await response.json(), { code });
        assert.equal(f.calls.length, edge === 'authorize' ? 1 : edge === 'identify' ? 2 : 3);
        privateResponse(response);
      }
    });
  });

  describe('Route entries', async () => {
    const app = fileURLToPath(new URL('../../', import.meta.url));
    const { AbortController, Headers, Request } = globalThis;
    const methods = ['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'];
    const caseId = 'b2222222-2222-4222-8222-222222222222';
    const profiles = {
      local: { origin: 'http://localhost:3000', transport: 'http://localhost:3000', environment: {
        NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: 'http://localhost:3000',
      }, forwarding: {} },
      ngrok: { origin: 'https://nondistortive-aleah-unsafely.ngrok-free.dev', transport: 'https://localhost:3000', environment: {
        NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: 'https://nondistortive-aleah-unsafely.ngrok-free.dev',
        JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: 'http://localhost:3000',
      }, forwarding: {
        'x-forwarded-host': 'nondistortive-aleah-unsafely.ngrok-free.dev', 'x-forwarded-proto': 'https',
        'x-forwarded-port': '3000', 'x-forwarded-for': '2001:db8::8',
      } },
      deployed: { origin: 'https://jambofinance.com', transport: 'http://0.0.0.0:3000', environment: {
        NODE_ENV: 'production', BETTER_AUTH_URL: 'https://jambofinance.com', HOSTNAME: '0.0.0.0', PORT: '3000',
      }, forwarding: {
        'x-forwarded-host': 'jambofinance.com', 'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
        'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8',
      } },
    };
    const filenames = [
      'src/configuration/authentication-access.ts',
      'src/server/tax-filing-cases/route-handler.ts',
      'src/server/tax-filing-cases/conversation-handler.ts',
      'src/server/tax-filing-cases/conversation-operations.ts',
      'src/server/tax-filing-cases/list-handler.ts',
      'src/server/tax-filing-cases/request.ts',
      'src/app/api/tax-filing-cases/workspace/route.ts',
      'src/app/api/tax-filing-cases/inbox/route.ts',
    ];
    const sources = Object.fromEntries(await Promise.all(filenames.map(async name => [name,
      ts.transpileModule(await readFile(path.join(app, name), 'utf8'), { compilerOptions }).outputText,
    ])));
    function evaluate(name, environment, require) {
      const loaded = { exports: {} };
      new Function('module', 'exports', 'process', 'require', sources[name])(
        loaded, loaded.exports, { env: environment }, require);
      return loaded.exports;
    }

    // Actual configuration, entries, dispatcher, HTTP handlers, body reader and
    // conversation facade execute. Only native identity, eligibility and DB services
    // are replaced. No real Auth instance, email, environment file or database opens.
    function fixture(profile = 'local', { environment = {}, authorize, service, importError, factoryError } = {}) {
      const configuration = { ...profiles[profile].environment, ...environment };
      for (const name of ['DATABASE_URL', 'BETTER_AUTH_SECRET', 'AWS_PROFILE', 'AWS_REGION']) {
        Object.defineProperty(configuration, name, { get() { return assert.fail(`${name} is not an admission input`); } });
      }
      const state = { imports: [], delivered: [], calls: [], policies: [] };
      const transaction = {};
      const binding = { userId: 'server-viewer', sessionId: 'private-session' };
      const check = async (tx, actor) => { state.policies.push({ tx, actor }); };
      const identity = { async resolveCurrentSession(headers) {
        state.calls.push({ name: 'resolveCurrentSession', cookie: headers.get('cookie') });
        return binding;
      } };
      const staff = { async assertCurrentSupportStaff(headers) {
        state.calls.push({ name: 'assertCurrentSupportStaff', cookie: headers.get('cookie') });
        await authorize?.(headers);
      } };
      const call = name => async (headers, input, policy) => {
        state.calls.push({ name, cookie: headers.get('cookie'), input });
        if (name === 'list') assert.equal(policy.recheckResourceAccess, check);
        else assert.equal(typeof policy.recheckResourceAccess, 'function');
        assert.equal(Object.isFrozen(policy), true);
        const checksBefore = state.policies.length;
        await policy.recheckResourceAccess(transaction, binding);
        // The conversation facade wraps the guard to capture its exact native
        // transaction actor. Delegation, connection and binding must still be exact.
        assert.deepEqual(state.policies.slice(checksBefore), [{ tx: transaction, actor: binding }]);
        return service ? service(name, input) : { saved: name };
      };
      const reader = evaluate('src/server/tax-filing-cases/request.ts', configuration, name => {
        assert.equal(name, 'server-only'); return {};
      });
      const operations = evaluate('src/server/tax-filing-cases/conversation-operations.ts', configuration, name => {
        if (name === 'server-only') return {};
        if (name === '../authentication/current-session') return identity;
        if (name === './conversations') return { readTaxFilingCaseConversation: call('read'), replyAsStaff: call('reply') };
        if (name === './support-team') return { readTaxFilingCaseSupportTeam: call('team'), listAssignableSupportStaff: call('staff') };
        if (name === './support-assignments') return { assignSupport: call('assign'), revokeSupport: call('revoke') };
        assert.fail(`Unexpected facade dependency ${name}`);
      });
      const common = name => {
        if (name === 'server-only') return {};
        if (name === 'better-auth/api') return { isAPIError };
        if (name === './request') return reader;
        if (name === './conversation-operations') return operations;
        if (name === '../authentication/current-session') return identity;
        if (name === './case-lists') return { listTaxFilingCases: call('list') };
        assert.fail(`Unexpected handler dependency ${name}`);
      };
      const conversation = evaluate('src/server/tax-filing-cases/conversation-handler.ts', configuration, common);
      const listing = evaluate('src/server/tax-filing-cases/list-handler.ts', configuration, common);
      const boundary = evaluate('src/configuration/authentication-access.ts', configuration, name => {
        assert.equal(name, 'node:net'); return { isIP };
      });
      const dispatcher = evaluate('src/server/tax-filing-cases/route-handler.ts', configuration, name => {
        if (name === 'server-only') return {};
        if (name === '@/configuration/authentication-access') return boundary;
        state.imports.push(name);
        if (importError) throw importError;
        if (name === '../staff-session/support-eligibility') return staff;
        if (name === './session-access') return { recheckTaxFilingCaseSessionAccess: check };
        const actual = name === './conversation-handler' ? conversation
          : name === './list-handler' ? listing : assert.fail(`Unexpected dispatcher dependency ${name}`);
        const factory = name === './conversation-handler' ? 'createCaseConversationRequestHandler' : 'createCaseListRequestHandler';
        return { [factory](options) {
          assert.equal(options.origin, profiles[profile].origin);
          assert.equal(options.assertResourceAccess, staff.assertCurrentSupportStaff);
          assert.equal(options.recheckResourceAccess, check);
          if (factoryError) throw factoryError;
          const handle = actual[factory](options);
          return request => { state.delivered.push(request); return handle(request); };
        } };
      });
      const entries = Object.fromEntries(['workspace', 'inbox'].map(name => [name,
        evaluate(`src/app/api/tax-filing-cases/${name}/route.ts`, configuration, dependency => {
          assert.equal(dependency, '@/server/tax-filing-cases/route-handler'); return dispatcher;
        }),
      ]));
      return { entries, state, transaction, binding };
    }
    function request(profile = 'local', resource = 'workspace', options = {}) {
      const p = profiles[profile];
      const method = options.method ?? 'POST';
      const headers = new Headers({ host: new URL(p.origin).host, origin: p.origin,
        'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
        cookie: 'synthetic-native-session=opaque', ...p.forwarding, ...options.headers });
      for (const name of options.omit ?? []) headers.delete(name);
      const body = options.body ?? (resource === 'inbox' ? { scope: 'staff' }
        : { operation: 'read', input: { taxFilingCaseId: caseId } });
      return new Request(p.transport + (options.pathname ?? `/api/tax-filing-cases/${resource}`), {
        method, headers, signal: options.signal,
        ...(['GET', 'HEAD'].includes(method) ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      });
    }
    function privateResponse(response) {
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
    for (const profile of Object.keys(profiles)) {
      test(`${profile}: mounted conversation entry delegates all six operations with the transaction guard`, async () => {
        for (const operation of ['read', 'team', 'staff', 'reply', 'assign', 'revoke']) {
          const f = fixture(profile);
          const input = { taxFilingCaseId: caseId, requestId: 'synthetic-request' };
          const response = await f.entries.workspace.POST(request(profile, 'workspace', { body: { operation, input } }));
          assert.equal(response.status, 200);
          assert.deepEqual(await response.json(), operation === 'read'
            ? { viewerUserId: 'server-viewer', workspace: { saved: operation } }
            : { saved: operation, viewerUserId: 'server-viewer' });
          assert.deepEqual(f.state.policies, [{ tx: f.transaction, actor: f.binding }]);
          const calls = f.state.calls;
          assert.equal(calls[0].name, 'assertCurrentSupportStaff');
          assert.equal(calls.at(-1).name, operation);
          assert.deepEqual(calls.at(-1).input, input);
          assert.ok(calls.every(row => row.cookie === 'synthetic-native-session=opaque'));
          assert.equal(f.state.delivered[0].url, `${profiles[profile].origin}/api/tax-filing-cases/workspace`);
          assert.equal(f.entries.workspace.runtime, 'nodejs');
          assert.equal(f.entries.workspace.dynamic, 'force-dynamic');
          privateResponse(response);
        }
      });
      test(`${profile}: mounted list entry resolves its viewer and preserves explicit staff/manager scope`, async () => {
        for (const scope of ['staff', 'manager']) {
          const f = fixture(profile);
          const response = await f.entries.inbox.POST(request(profile, 'inbox', { body: { scope, limit: 25 } }));
          assert.equal(response.status, 200);
          assert.deepEqual(await response.json(), { viewerUserId: 'server-viewer', scope, saved: 'list' });
          assert.deepEqual(f.state.calls.map(row => row.name), ['assertCurrentSupportStaff', 'resolveCurrentSession', 'list']);
          assert.deepEqual(f.state.policies, [{ tx: f.transaction, actor: f.binding }]);
          assert.equal(f.entries.inbox.runtime, 'nodejs');
          assert.equal(f.entries.inbox.dynamic, 'force-dynamic');
          privateResponse(response);
        }
      });
      test(`${profile}: unsupported paths, queries, fragments and methods do no runtime work`, async () => {
        const paths = ['/api/tax-filing-cases/unknown', '/api/tax-filing-cases/workspace/',
          '/api/tax-filing-cases/workspace?role=founder', '/api/tax-filing-cases/inbox#private',
          '//foreign.invalid/api/tax-filing-cases/workspace'];
        for (const resource of ['workspace', 'inbox']) {
          const f = fixture(profile);
          for (const method of methods.filter(value => value !== 'POST')) {
            const input = request(profile, resource, { method });
            assert.equal((await f.entries[resource][method](input)).status, 404);
            assert.equal(input.bodyUsed, false);
          }
          for (const pathname of paths) {
            const input = request(profile, resource, { pathname });
            const response = await f.entries[resource].POST(input);
            assert.equal(response.status, 404);
            assert.equal(input.bodyUsed, false);
            privateResponse(response);
          }
          assert.deepEqual(f.state.imports, []);
          assert.deepEqual(f.state.calls, []);
        }
      });
      test(`${profile}: Host, Origin and Fetch Metadata failures close before imports or body reads`, async () => {
        for (const headers of [{ host: 'foreign.invalid' }, { origin: 'null' }, { origin: 'https://foreign.invalid' },
          { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'none' }]) {
          const f = fixture(profile);
          const input = request(profile, 'workspace', { headers });
          assert.equal((await f.entries.workspace.POST(input)).status, 404);
          assert.equal(input.bodyUsed, false);
          assert.deepEqual(f.state.imports, []);
        }
        const f = fixture(profile);
        const input = request(profile, 'inbox', { omit: ['origin'] });
        assert.equal((await f.entries.inbox.POST(input)).status, 404);
        assert.equal(input.bodyUsed, false);
        assert.deepEqual(f.state.imports, []);
      });
    }

    test('malformed forwarding is never converted to a valid case request', async () => {
      for (const [profile, values] of [
        ['local', [{ 'x-forwarded-for': '203.0.113.8' }, { 'x-forwarded-proto': 'https' }, { forwarded: 'host=localhost:3000' }]],
        ['ngrok', [{ 'x-forwarded-host': 'foreign.ngrok-free.dev' }, { 'x-forwarded-port': '443' },
          { 'x-forwarded-for': '127.0.0.1,2001:db8::8' }, { 'x-real-ip': '203.0.113.1' }]],
        ['deployed', [{ 'x-forwarded-host': 'www.jambofinance.com' }, { 'x-forwarded-port': '3000' },
          { 'x-forwarded-for': '203.0.113.8,203.0.113.9' }, { 'x-real-ip': '203.0.113.9' },
          { 'cf-connecting-ip': '203.0.113.8' }, { 'true-client-ip': '203.0.113.8' }]],
      ]) for (const headers of values) {
        const f = fixture(profile); const input = request(profile, 'workspace', { headers });
        assert.equal((await f.entries.workspace.POST(input)).status, 404);
        assert.equal(input.bodyUsed, false);
        assert.deepEqual(f.state.imports, []);
      }
    });

    test('invalid instance configuration stays closed without accessing private settings', async () => {
      for (const [profile, environment] of [
        ['local', { BETTER_AUTH_URL: undefined }], ['local', { JAMBO_LOCAL_AUTH_ENABLED: 'false' }],
        ['ngrok', { JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: undefined }], ['deployed', { PORT: 'invalid' }],
        ['deployed', { BETTER_AUTH_URL: 'http://jambofinance.com' }],
      ]) {
        const f = fixture(profile, { environment }); const input = request(profile);
        assert.equal((await f.entries.workspace.POST(input)).status, 404);
        assert.equal(input.bodyUsed, false);
        assert.deepEqual(f.state.imports, []);
      }
    });

    test('normalization retains cookies, JSON bodies and linked abort without serializing credentials', async () => {
      for (const profile of ['ngrok', 'deployed']) {
        const abort = new AbortController(); const f = fixture(profile);
        const input = request(profile, 'workspace', { signal: abort.signal,
          body: { operation: 'revoke', input: { taxFilingCaseId: caseId, reason: 'Synthetic reason' } } });
        const original = input.url;
        const response = await f.entries.workspace.POST(input);
        assert.equal(response.status, 200);
        assert.equal(input.url, original);
        assert.equal(f.state.delivered[0].signal.aborted, false);
        abort.abort();
        assert.equal(f.state.delivered[0].signal.aborted, true);
        assert.equal(f.state.calls.at(-1).input.reason, 'Synthetic reason');
        assert.doesNotMatch(JSON.stringify(await response.json()), /opaque|private-session|cookie/);
      }
    });

    test('native and service errors keep safe fixed responses on both case surfaces', async () => {
      for (const resource of ['workspace', 'inbox']) for (const [error, status, code] of [
        [new APIError('UNAUTHORIZED', { code: 'PRIVATE_IDENTITY' }), 401, 'UNAUTHORIZED'],
        [new APIError('FORBIDDEN', { message: 'private grants' }), 403, 'FORBIDDEN'],
        [new APIError('CONFLICT', { code: 'PRIVATE_REVISION' }), 409, 'CONFLICT'],
        [new Error('private SQL and credentials'), 500, 'UNAVAILABLE'],
      ]) for (const edge of ['authorize', 'service']) {
        const f = fixture('deployed', { [edge]: async () => { throw error; } });
        const response = await f.entries[resource].POST(request('deployed', resource));
        assert.equal(response.status, status);
        assert.deepEqual(await response.json(), { code });
        privateResponse(response);
      }
    });

    test('lazy imports and factory initialization failures return fixed unavailable errors', async () => {
      for (const option of ['importError', 'factoryError']) {
        const f = fixture('deployed', { [option]: new Error('private secret in initialization') });
        const response = await f.entries.workspace.POST(request('deployed'));
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { code: 'UNAVAILABLE' });
        privateResponse(response);
        assert.deepEqual(f.state.calls, []);
      }
    });

    test('actual mounted handlers reject malformed envelopes before identity or services', async () => {
      for (const resource of ['workspace', 'inbox']) for (const [options, status] of [
        [{ body: 'not-json' }, 400], [{ body: '[]' }, 400],
        [{ headers: { 'content-type': 'text/plain' } }, 415],
        [{ headers: { 'content-encoding': 'gzip' } }, 415],
        [{ headers: { 'content-length': '204801' } }, 413],
        [{ body: resource === 'workspace' ? { operation: 'read', input: {}, actorUserId: 'forged' }
          : { scope: 'staff', actorUserId: 'forged' } }, 400],
      ]) {
        const f = fixture(); const response = await f.entries[resource].POST(request('local', resource, options));
        assert.equal(response.status, status);
        assert.deepEqual(f.state.calls, []);
        privateResponse(response);
      }
    });
  });

  describe('Operations', async () => {
    const compiled = await compileSource('conversation-operations');
    const { AbortController, AbortSignal, Headers } = globalThis;
    const operations = ['read', 'team', 'staff', 'reply', 'assign', 'revoke'];
    function fixture(work, policy = {}) {
      const compiledModule = { exports: {} };
      const service = async (headers, input, requestPolicy) => work(headers, input, requestPolicy);
      const dependencies = {
        'server-only': {},
        './conversations': { readTaxFilingCaseConversation: service, replyAsStaff: service },
        './support-team': { readTaxFilingCaseSupportTeam: service, listAssignableSupportStaff: service },
        './support-assignments': { assignSupport: service, revokeSupport: service },
      };
      new Function('module', 'exports', 'require', compiled)(compiledModule, compiledModule.exports, name => {
        assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
        return dependencies[name];
      });
      const headers = new Headers({ cookie: 'synthetic-founder' });
      return { headers, port: compiledModule.exports.createCaseConversationOperations(headers, policy) };
    }
    const signal = () => new AbortController().signal;

    test('every operation binds its response to the actor checked on the service transaction', async () => {
      for (const operation of operations) {
        const transaction = {}, binding = { userId: 'transaction-actor', sessionId: 'synthetic-session' };
        const seen = [];
        const f = fixture(async (headers, _input, policy) => {
          assert.equal(headers.get('cookie'), 'synthetic-founder');
          await policy.recheckResourceAccess(transaction, binding);
          await policy.recheckResourceAccess(transaction, binding);
          return { retained: 'service-result' };
        }, { async recheckResourceAccess(tx, actor) { seen.push([tx, actor]); } });
        f.headers.set('cookie', 'later-unrelated-account');
        const response = await f.port[operation]({}, signal());
        assert.equal(response.viewerUserId, binding.userId);
        assert.deepEqual(seen, [[transaction, binding], [transaction, binding]]);
        assert.deepEqual(operation === 'read' ? response.workspace : { retained: response.retained }, { retained: 'service-result' });
        assert.ok(!JSON.stringify(response).includes('synthetic-founder'));
      }
    });

    test('viewer capture also runs without an additional host policy and fails closed if a service omits its guard', async () => {
      const f = fixture(async (_headers, _input, policy) => {
        await policy.recheckResourceAccess({}, { userId: 'native-actor' });
        return { saved: true };
      });
      assert.equal((await f.port.reply({}, signal())).viewerUserId, 'native-actor');
      const unguarded = fixture(async () => ({ saved: true }));
      await assert.rejects(unguarded.port.reply({}, signal()), /did not establish its viewer/);
    });

    test('overlapping operations keep independent transaction viewer captures', async () => {
      let releaseFirst;
      const firstGate = new Promise(resolve => { releaseFirst = resolve; });
      const f = fixture(async (_headers, input, policy) => {
        await policy.recheckResourceAccess({}, { userId: input.syntheticViewer });
        if (input.syntheticViewer === 'first-actor') await firstGate;
        return { saved: true };
      });
      const first = f.port.assign({ syntheticViewer: 'first-actor' }, signal());
      const second = await f.port.assign({ syntheticViewer: 'second-actor' }, signal());
      releaseFirst();
      assert.equal((await first).viewerUserId, 'first-actor');
      assert.equal(second.viewerUserId, 'second-actor');
    });

    test('denied host policy and pre-aborted operations produce no successful response', async () => {
      let calls = 0;
      const denial = Object.assign(new Error('Synthetic policy denial'), { statusCode: 403 });
      const f = fixture(async (_headers, _input, policy) => {
        calls++;
        await policy.recheckResourceAccess({}, { userId: 'native-actor' });
        return { saved: true };
      }, { async recheckResourceAccess() { throw denial; } });
      for (const operation of operations) await assert.rejects(f.port[operation]({}, signal()), error => error === denial);
      const count = calls;
      for (const operation of operations) await assert.rejects(f.port[operation]({}, AbortSignal.abort()), { name: 'AbortError' });
      assert.equal(calls, count);
    });
  });

  describe('Client conversation', async () => {
    const { loadClientConversationHandler } = await import('./client-case-conversation-runtime.mjs');
    const { APIError } = require('better-auth/api');
    const { Headers, Request } = globalThis;
    const origin = 'https://client-case.example.test';
    const path = '/api/tax-filing-cases/conversation';
    function request(payload = { operation: 'read', input: {} }, options = {}) {
      return new Request(origin + (options.path ?? path), {
        method: options.method ?? 'POST',
        headers: { host: new URL(origin).host, origin, 'sec-fetch-site': 'same-origin',
          'content-type': 'application/json', ...options.headers },
        ...((options.method ?? 'POST') !== 'GET' ? { body: options.body ?? JSON.stringify(payload) } : {}),
      });
    }
    async function fixture() {
      const calls = [];
      const create = await loadClientConversationHandler({
        async readClientCaseConversation(headers, input) {
          calls.push({ operation: 'read', headers: new Headers(headers), input });
          return { viewerUserId: 'native-user', viewerSessionId: 'native-session', workspace: { messages: [] } };
        },
        async replyToClientCaseConversation(headers, input) {
          calls.push({ operation: 'reply', headers: new Headers(headers), input });
          return { viewerUserId: 'native-user', viewerSessionId: 'native-session', message: { id: 'saved' } };
        },
      });
      return { create, calls, handle: create({ origin }) };
    }
    function privateResponse(response) {
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }

    test('client conversation transport dispatches only read/reply with copied private headers', async () => {
      const { handle, calls } = await fixture();
      for (const operation of ['read', 'reply']) {
        const input = { taxFilingCaseId: 'case', expectedViewerUserId: 'native-user', expectedViewerSessionId: 'native-session' };
        const response = await handle(request({ operation, input }, { headers: { cookie: 'synthetic-private-cookie' } }));
        assert.equal(response.status, 200); privateResponse(response);
        const result = await response.json();
        assert.equal(result.viewerUserId, 'native-user'); assert.equal(result.viewerSessionId, 'native-session');
        assert.ok(!JSON.stringify(result).includes('synthetic-private-cookie'));
        assert.equal(calls.at(-1).headers.get('cookie'), 'synthetic-private-cookie');
        assert.deepEqual(calls.at(-1).input, input);
      }
      assert.deepEqual(calls.map(value => value.operation), ['read', 'reply']);
    });

    test('client conversation transport refuses authority modes, malformed envelopes and origin bypasses before service dispatch', async () => {
      const { handle, calls } = await fixture();
      for (const [payload, options, status] of [
        [{ operation: 'assign', input: {} }, {}, 400],
        [{ operation: 'team', input: {} }, {}, 400],
        [{ operation: 'read', input: {}, viewerUserId: 'forged' }, {}, 400],
        [{ operation: 'read', input: [] }, {}, 400],
        [{ operation: 'read' }, {}, 400],
        [null, {}, 400],
        [{ operation: 'read', input: {} }, { headers: { origin: 'https://other.example.test' } }, 403],
        [{ operation: 'read', input: {} }, { headers: { host: 'other.example.test' } }, 403],
        [{ operation: 'read', input: {} }, { headers: { 'sec-fetch-site': 'same-site' } }, 403],
        [{ operation: 'read', input: {} }, { path: `${path}?mode=staff` }, 400],
        [{ operation: 'read', input: {} }, { path: '/api/tax-filing-cases/workspace' }, 404],
        [{ operation: 'read', input: {} }, { method: 'PUT' }, 405],
        [{ operation: 'read', input: {} }, { headers: { 'content-type': 'text/plain' } }, 415],
        [{ operation: 'read', input: {} }, { headers: { 'content-encoding': 'gzip' } }, 415],
        [{ operation: 'read', input: {} }, { headers: { 'content-length': '204801' } }, 413],
        [{ operation: 'read', input: {} }, { headers: { 'content-length': '-1' } }, 413],
        [{ operation: 'read', input: {} }, { body: '{' }, 400],
        [{ operation: 'read', input: {} }, { body: ' '.repeat(204801) }, 400],
      ]) {
        const response = await handle(request(payload, options));
        assert.equal(response.status, status); privateResponse(response);
      }
      assert.equal(calls.length, 0);
    });

    test('client conversation transport sanitizes session, permission, retry and internal failures', async () => {
      for (const [error, status, code] of [
        [new APIError('UNAUTHORIZED', { code: 'PRIVATE_SESSION_FACT' }), 401, 'UNAUTHORIZED'],
        [new APIError('FORBIDDEN', { code: 'PRIVATE_CASE_FACT' }), 403, 'FORBIDDEN'],
        [new APIError('FORBIDDEN', { code: 'SESSION_LOCKED' }), 403, 'FORBIDDEN'],
        [new APIError('FORBIDDEN', { code: 'TAX_FILING_CASE_ACCESS_DENIED', message: 'private case details' }), 403, 'TAX_FILING_CASE_ACCESS_DENIED'],
        [new APIError('CONFLICT', { code: 'REQUEST_KEY_REUSED' }), 409, 'CONFLICT'],
        [new APIError('TOO_MANY_REQUESTS', { code: 'PRIVATE_RATE_FACT' }), 429, 'INVALID_REQUEST'],
        [new Error('private SQL / token / body'), 503, 'UNAVAILABLE'],
      ]) {
        const create = await loadClientConversationHandler({ readClientCaseConversation: async () => { throw error; },
          replyToClientCaseConversation: async () => { throw error; } });
        const response = await create({ origin })(request());
        assert.equal(response.status, status); privateResponse(response);
        assert.deepEqual(await response.json(), { code });
        if (code === 'TAX_FILING_CASE_ACCESS_DENIED') {
          const reply = await create({ origin })(request({ operation: 'reply', input: {} }));
          assert.equal(reply.status, 403); privateResponse(reply);
          assert.deepEqual(await reply.json(), { code: 'FORBIDDEN' });
        }
      }
    });

    test('client conversation handler requires an exact origin', async () => {
      const { create } = await fixture();
      for (const value of [`${origin}/`, 'https://name:password@client-case.example.test', 'ftp://client-case.example.test']) {
        assert.throws(() => create({ origin: value }));
      }
    });
  });
});
