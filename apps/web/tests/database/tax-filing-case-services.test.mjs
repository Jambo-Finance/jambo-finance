import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { access, readFile, link, mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path, { join } from 'node:path';
import process from 'node:process';
import test, { describe } from 'node:test';
import { clearTimeout, setImmediate, setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { buildNeonDocumentGrantStatements, buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import {
  clientConversationPreferenceStatements,
  createClientCaseConversationRuntime,
  loadSources,
} from './client-case-conversation-runtime.mjs';
import { createFixture } from './fixture.mjs';
import { createRuntime } from './runtime.mjs';
import { Buffer } from 'node:buffer';
import { buildGeneralSupportMailGrantStatements } from '../../scripts/general-support-mail-permissions.mjs';
import { buildCaseNotificationGrantStatements } from '../../scripts/case-notification-permissions.mjs';
import { createGeneralSupportFixture } from './general-support-fixture.mjs';
import { loadCaseNotificationEngine, prepareCaseNotificationMail } from './case-notification-runtime.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { createClientConversationRequestHandler } from '../browser/client-conversation-request.mjs';

const [mode, ...modeArguments] = process.argv.slice(2);
if (mode) {
  switch (mode) {
    case '--conversation-host': await conversationHost(modeArguments); break;
    case '--conversation-preview': await conversationPreview(modeArguments); break;
    default: throw new Error('Unknown fixture mode: ' + mode);
  }
  process.exit(process.exitCode ?? 0);
}

const { Headers, AbortController, AbortSignal } = globalThis;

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

describe('Preparation pickup rehearsal', () => {
  test('D-019 preparation services enforce the approved local workflow', { timeout: 60_000 }, async (t) => {
    assert.notEqual(process.env.GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED, 'true');
    assert.notEqual(process.env.CASE_SUPPORT_QUEUE_NOTICE_ENABLED, 'true');
    const { fixture, pool, runtime } = await createCaseServiceFixture(t);
    const draft = await readFile(new URL('../../migrations/drafts/tax-filing-case-preparation.sql', import.meta.url), 'utf8');
    await pool.query(draft);
    const generalSupportMigration = await readFile(new URL('../../migrations/0011_general_support.sql', import.meta.url), 'utf8');
    const generalSupportApproval = generalSupportMigration.split('--> statement-breakpoint').map(statement => statement.trim())
      .filter(statement => /^(?:CREATE|ALTER) TABLE "general_support_staff_access"\s/.test(statement));
    assert.equal(generalSupportApproval.length, 2);
    for (const statement of generalSupportApproval) await pool.query(statement);
    const service = 'server/tax-filing-cases/preparation-pickup';
    const handler = 'server/tax-filing-cases/preparation-handler';
    const pilot = 'server/tax-filing-cases/preparation-pilot';
    const sourcePath = name => fileURLToPath(new URL(`../../src/${name}.ts`, import.meta.url));
    const dependencies = new Map([
      ['server/database', { getDatabase: () => runtime.database }],
      ['server/authentication/current-session', runtime],
      ['server/authentication/session-access', runtime],
      ['server/staff-session/policy-selection', runtime],
      ['server/staff-session/founder-evidence', runtime],
      ['server/tax-filing-cases/case-lists', runtime],
    ].map(([name, value]) => [sourcePath(name), value]));
    const load = await loadSources([
      service, handler, pilot, 'server/tax-filing-cases/request', 'server/tax-filing-cases/transactions', 'server/staff-workspace/access',
      'server/staff-workspace/validation', 'server/general-support/capabilities',
      ...['authentication', 'staff-access', 'audit-events', 'staff-workspace', 'general-support',
        'tax-filing-cases', 'tax-filing-case-preparation'].map(name => `database/${name}`),
    ], dependencies);
    const { readPreparationQueue, readPreparationTransferCandidates, mutatePreparationPickup } = load(service);
    const transportOrigin = runtime.caseRequestOrigin;
    const run = load(handler).createPreparationRequestHandler({ origin: transportOrigin });
    function postPreparation(actor, payload, overrides = {}) {
      const headers = new Headers(actor.headers);
      headers.set('host', new URL(transportOrigin).host);
      headers.set('content-type', 'application/json');
      for (const [key, value] of Object.entries(overrides)) headers.set(key, value);
      return run(new globalThis.Request(`${transportOrigin}/api/staff-workspace/preparation`, {
        method: 'POST', headers, body: JSON.stringify(payload),
      }));
    }

    const scope = 'synthetic-return-profile-and-location';
    async function person({ role, level, fullName, scopeKey = scope, support = false, additionalSession = false,
      founderEvidence = true } = {}) {
      const value = await runtime.seed();
      if (fullName) await pool.query('UPDATE "user" SET name=$2 WHERE id=$1', [value.userId, fullName]);
      value.fullName = fullName;
      if (role) {
        const authVersion = randomUUID(), recoveryVersion = randomUUID();
        if (additionalSession) value.otherSession = await runtime.signIn(value);
        const sessions = [value.sessionId, ...(value.otherSession ? [value.otherSession.sessionId] : [])];
        await pool.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
          recovery_codes_acknowledged_version=$3 WHERE id=$1`, [value.userId, authVersion, recoveryVersion]);
        await pool.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
          VALUES($1,$2,'SYNTHETIC','SYNTHETIC',true)`, [randomUUID(), value.userId]);
        await pool.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
          factor_authenticator_version=$2 WHERE id=ANY($1::text[])`, [sessions, authVersion]);
        await pool.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,$2,'active')`, [value.userId, role]);
      }
      if (support || role === 'admin') {
        await pool.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
          VALUES($1,'active',true,$2)`, [value.userId, role === 'admin']);
      }
      if (role === 'admin' && founderEvidence) {
        await pool.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
          revision,staff_status,can_handle_support,can_manage_support)
          VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
      }
      if (level) {
        await pool.query(`INSERT INTO tax_filing_preparation_worker(user_id,membership_revision,scope_key,level)
          VALUES($1,1,$2,$3)`, [value.userId, scopeKey, level]);
      }
      return value;
    }
    const [client, primary, backup, operations, otherAdmin] = await Promise.all([
      person(), ...Array.from({ length: 4 }, () => person({ role: 'admin' })),
    ]);
    async function seedCase({ workflowState = 'READY_FOR_STAFF', consent = true, ready = true,
      scopeKey = scope, primaryApprover = primary, backupApprover = backup, operationsAdmin = operations } = {}) {
      const { rows: [{ id }] } = await pool.query(`INSERT INTO tax_filing_case
        (tax_year,created_by_user_id,creation_request_id,workflow_state)
        VALUES(2026,$1,$2,$3) RETURNING id`, [client.userId, randomUUID(), workflowState]);
      await pool.query(`INSERT INTO tax_filing_preparation_case
        (case_id,scope_key,consent_current,readiness_current,primary_approver_id,backup_approver_id,operations_user_id)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [id, scopeKey, consent, ready, primaryApprover.userId, backupApprover.userId, operationsAdmin.userId]);
      return id;
    }
    const read = actor => readPreparationQueue(actor.headers);
    const viewer = ({ userId, sessionId }) => ({ userId, sessionId });
    const expected = actor => ({ expectedViewerUserId: actor.userId, expectedViewerSessionId: actor.sessionId });
    const pick = (worker, caseId, requestId = randomUUID()) =>
      mutatePreparationPickup(worker.headers, 'pickup', { caseId, requestId, ...expected(worker) });
    const decide = (actor, operation, id, requestId = randomUUID()) =>
      mutatePreparationPickup(actor.headers, operation, { id, requestId, ...expected(actor) });
    const assignmentCommand = (actor, assignmentId, fields = {}) =>
      ({ assignmentId, requestId: randomUUID(), ...expected(actor), ...fields });
    const transferCandidates = (actor, assignmentId) =>
      readPreparationTransferCandidates(actor.headers, { assignmentId, ...expected(actor) });
    const named = ({ userId, fullName }) => ({ userId, fullName });
    async function outcomes(caseId) {
      const { rows } = await pool.query(`SELECT id,state,worker_id AS "workerId",approver_id AS "approverId",
        expires_at AS "expiresAt",decided_at AS "decidedAt",ended_at AS "endedAt"
        FROM tax_filing_preparation_pickup WHERE case_id=$1 ORDER BY requested_at,id`, [caseId]);
      return rows;
    }
    async function assignmentActions(caseId, ...operations) {
      const { rows } = await pool.query(`SELECT actor_user_id AS "actorId", actor_session_id AS "sessionId", operation,
        input_id AS "inputId", pickup_id AS "pickupId", target_user_id AS "targetUserId"
        FROM tax_filing_preparation_action a JOIN tax_filing_preparation_pickup p ON p.id=a.pickup_id
        WHERE p.case_id=$1 AND a.operation=ANY($2::text[]) ORDER BY a.occurred_at, a.request_id`, [caseId, operations]);
      return rows;
    }
    async function actions(id) {
      const { rows } = await pool.query(`SELECT actor_user_id AS "actorId", actor_session_id AS "sessionId", operation
        FROM tax_filing_preparation_action WHERE pickup_id=$1 ORDER BY occurred_at, operation`, [id]);
      return rows;
    }
    async function setHoldAge(id, minutes) {
      await pool.query(`UPDATE tax_filing_preparation_pickup SET requested_at=times.now-$2::integer*interval '1 minute',
        expires_at=times.now-$2::integer*interval '1 minute'+interval '24 hours'
        FROM (SELECT clock_timestamp() AS now) times WHERE id=$1`, [id, minutes]);
    }
    const find = (rows, id) => rows.find(row => row.id === id);
    const matching = (rows, id) => rows.filter(row => row.id === id);
    async function waitForBlocked(...operations) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const { rows } = await pool.query(`SELECT pid FROM pg_stat_activity
          WHERE cardinality(pg_blocking_pids(pid))>0`);
        if (operations.every(operation => rows.some(({ pid }) => operation.pids.has(pid)))) return;
        await delay(5);
      }
      assert.fail('Expected PostgreSQL contention on the instrumented connections');
    }
    async function compete(heldCaseId, first, second) {
      const gate = await pool.connect();
      const contenders = [];
      try {
        await gate.query('BEGIN');
        await gate.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [heldCaseId]);
        contenders.push(runtime.observe(first));
        await waitForBlocked(...contenders);
        contenders.push(runtime.observe(second));
        await waitForBlocked(...contenders);
      } finally {
        try { await gate.query('ROLLBACK'); }
        finally { gate.release(); await Promise.all(contenders.map(operation => operation.done)); }
      }
      const results = await Promise.all(contenders.map(operation => operation.done));
      assert.equal(results.filter(result => result.ok).length, 1);
      assert.equal(results.find(result => !result.ok).error.statusCode, 409);
      return results.find(result => result.ok).value;
    }

    await t.test('current scope and readiness govern senior pickup and one slot per worker', async () => {
      const senior = await person({ role: 'staff', level: 'senior' });
      const caseId = await seedCase();
      const secondCase = await seedCase();
      const blockedCases = await Promise.all([seedCase({ workflowState: 'DRAFT' }), seedCase({ consent: false }),
        seedCase({ ready: false }), seedCase({ scopeKey: 'other-fixture-scope' })]);
      const projection = await read(senior);
      assert.deepEqual(projection.viewer, viewer(senior));
      assert.deepEqual(projection.available.find(row => row.caseId === caseId), { caseId, taxYear: 2026, level: 'senior' });
      for (const blockedCase of blockedCases) assert.ok(!projection.available.some(row => row.caseId === blockedCase));
      await assert.rejects(() => pick(client, caseId), { statusCode: 403 });
      const requestId = randomUUID();
      const saved = await pick(senior, caseId, requestId);
      assert.deepEqual(saved, { id: saved.id, caseId, state: 'assigned', viewer: viewer(senior) });
      assert.deepEqual(await pick(senior, caseId, requestId), saved);
      await assert.rejects(() => pick(senior, secondCase, requestId), { statusCode: 409 });
      await assert.rejects(() => pick(senior, secondCase), { statusCode: 409 });
      assert.equal(find((await read(senior)).mine, saved.id)?.state, 'assigned');
      assert.deepEqual(matching((await read(primary)).approvals, saved.id), []);
      assert.deepEqual(await actions(saved.id), [{ actorId: senior.userId, sessionId: senior.sessionId, operation: 'pickup' }]);
      assert.deepEqual(await outcomes(secondCase), []);
    });

    await t.test('current Admin can pick up directly without separate preparation enrollment', async () => {
      const [admin, unproven, revoked] = await Promise.all([
        person({ role: 'admin' }), person({ role: 'admin', founderEvidence: false }), person({ role: 'admin' }),
      ]);
      const caseId = await seedCase();
      const secondCase = await seedCase();
      const blocked = await Promise.all([seedCase({ workflowState: 'DRAFT' }),
        seedCase({ consent: false }), seedCase({ ready: false })]);
      await pool.query(`UPDATE staff_workspace_membership SET state='revoked',revision=revision+1 WHERE user_id=$1`,
        [revoked.userId]);
      for (const actor of [unproven, revoked]) {
        await assert.rejects(() => read(actor), { statusCode: 403 });
        await assert.rejects(() => pick(actor, caseId), { statusCode: 403 });
      }
      const { rowCount } = await pool.query('SELECT 1 FROM tax_filing_preparation_worker WHERE user_id=$1', [admin.userId]);
      assert.equal(rowCount, 0);
      const queue = await read(admin);
      assert.deepEqual(queue.available.find(row => row.caseId === caseId), { caseId, taxYear: 2026, level: 'senior' });
      for (const id of blocked) {
        assert.ok(!queue.available.some(row => row.caseId === id));
        await assert.rejects(() => pick(admin, id), { statusCode: 409 });
        assert.deepEqual(await outcomes(id), []);
      }
      const requestId = randomUUID();
      const receipt = await pick(admin, caseId, requestId);
      assert.deepEqual(receipt, { id: receipt.id, caseId, state: 'assigned', viewer: viewer(admin) });
      assert.deepEqual(await pick(admin, caseId, requestId), receipt);
      const [assignment] = await outcomes(caseId);
      assert.equal(assignment.workerId, admin.userId);
      assert.equal(assignment.approverId, null);
      assert.equal(assignment.expiresAt, null);
      assert.ok(assignment.decidedAt instanceof Date);
      assert.deepEqual(matching((await read(primary)).approvals, receipt.id), []);
      assert.equal(find((await read(admin)).mine, receipt.id)?.state, 'assigned');
      await assert.rejects(() => pick(admin, secondCase), { statusCode: 409 });
      assert.deepEqual(await outcomes(secondCase), []);
      assert.deepEqual(await actions(receipt.id), [{ actorId: admin.userId, sessionId: admin.sessionId, operation: 'pickup' }]);
    });

    await t.test('stale preparation clicks and retries cannot run for a different account or replacement session', async () => {
      const [senior, otherSenior] = await Promise.all([
        person({ role: 'staff', level: 'senior', additionalSession: true }),
        person({ role: 'staff', level: 'senior' }),
      ]);
      const replacement = senior.otherSession;
      const caseId = await seedCase();
      assert.notEqual(replacement.sessionId, senior.sessionId);
      for (const actor of [otherSenior, replacement]) {
        const queue = await read(actor);
        assert.deepEqual(queue.viewer, viewer(actor));
        assert.ok(queue.available.some(row => row.caseId === caseId));
      }
      const command = { caseId, requestId: randomUUID(), ...expected(senior) };
      async function denyStale(actor) {
        const attempt = runtime.observe(() => mutatePreparationPickup(actor.headers, 'pickup', command));
        const result = await attempt.done;
        assert.equal(result.ok, false);
        assert.equal(result.error.statusCode, 409);
        assert.equal(result.error.body.code, 'WORKSPACE_CHANGED');
        assert.ok(attempt.queries.every(({ sql }) => !/tax_filing_preparation|\b(?:begin|insert|update|delete)\b/i.test(sql)),
          'Stale viewer must fail before the preparation transaction');
      }
      await denyStale(otherSenior);
      await denyStale(replacement);
      assert.deepEqual(await outcomes(caseId), []);
      const saved = await mutatePreparationPickup(senior.headers, 'pickup', command);
      await denyStale(otherSenior);
      await denyStale(replacement);
      assert.deepEqual(await mutatePreparationPickup(senior.headers, 'pickup', command), saved);
      assert.equal((await outcomes(caseId)).length, 1);
      assert.deepEqual(await actions(saved.id), [{ actorId: senior.userId, sessionId: senior.sessionId, operation: 'pickup' }]);
    });

    await t.test('competing pickups allow one current commitment per case and per preparer across cases', async () => {
      const [senior, junior] = await Promise.all([person({ role: 'staff', level: 'senior' }), person({ role: 'staff', level: 'junior' })]);
      const caseId = await seedCase();
      const winner = await compete(caseId, () => pick(senior, caseId), () => pick(junior, caseId));
      assert.deepEqual((await outcomes(caseId)).map(({ id, state }) => ({ id, state })), [{ id: winner.id, state: winner.state }]);
      assert.equal(matching((await read(primary)).approvals, winner.id).length, winner.state === 'pending' ? 1 : 0);
      assert.equal((await actions(winner.id)).length, 1);

      const otherJunior = await person({ role: 'staff', level: 'junior' });
      const [firstCaseId, secondCaseId] = await Promise.all([seedCase(), seedCase()]);
      const acrossCases = await compete(firstCaseId, () => pick(otherJunior, firstCaseId), () => pick(otherJunior, secondCaseId));
      assert.equal(acrossCases.state, 'pending');
      assert.equal((await outcomes(firstCaseId)).length + (await outcomes(secondCaseId)).length, 1);
      assert.equal(matching((await read(primary)).approvals, acrossCases.id).length, 1);
    });

    await t.test('pending hold keeps READY_FOR_STAFF and one alert, then Operations can explicitly activate backup', async () => {
      const [junior, support] = await Promise.all([person({ role: 'staff', level: 'junior' }), person({ role: 'staff', support: true })]);
      const caseId = await seedCase();
      const requestId = randomUUID();
      const hold = await pick(junior, caseId, requestId);
      assert.equal(hold.state, 'pending');
      assert.deepEqual(await pick(junior, caseId, requestId), hold);
      const pending = find((await read(junior)).mine, hold.id);
      assert.equal(pending?.state, 'pending');
      assert.equal(Date.parse(pending.expiresAt) - Date.parse(pending.requestedAt), 24 * 60 * 60 * 1000);
      assert.equal((await pool.query('SELECT workflow_state FROM tax_filing_case WHERE id=$1', [caseId])).rows[0].workflow_state,
        'READY_FOR_STAFF');
      assert.equal(matching((await read(primary)).approvals, hold.id).length, 1);
      assert.deepEqual(matching((await read(backup)).approvals, hold.id), []);
      assert.deepEqual(matching((await read(otherAdmin)).approvals, hold.id), []);
      await assert.rejects(() => decide(otherAdmin, 'approve', hold.id), { statusCode: 403 });
      await assert.rejects(() => decide(backup, 'approve', hold.id), { statusCode: 403 });
      await assert.rejects(() => decide(operations, 'approve', hold.id), { statusCode: 403 });
      await assert.rejects(() => decide(junior, 'approve', hold.id), { statusCode: 403 });

      await setHoldAge(hold.id, 239);
      assert.ok(!find((await read(operations)).operations, hold.id)?.flaggedForOperations);
      await setHoldAge(hold.id, 241);
      const flagged = find((await read(operations)).operations, hold.id);
      assert.equal(flagged?.flaggedForOperations, true);
      assert.equal(flagged.canActivateBackup, true);
      const expiresAt = (await outcomes(caseId))[0].expiresAt;
      await assert.rejects(() => decide(otherAdmin, 'activateBackup', hold.id), { statusCode: 403 });
      const activateId = randomUUID();
      await decide(operations, 'activateBackup', hold.id, activateId);
      await decide(operations, 'activateBackup', hold.id, activateId);
      assert.deepEqual((await outcomes(caseId)).map(({ id, state, approverId, expiresAt }) => ({ id, state, approverId, expiresAt })),
        [{ id: hold.id, state: 'pending', approverId: backup.userId, expiresAt }]);
      assert.deepEqual(matching((await read(primary)).approvals, hold.id), []);
      assert.equal(matching((await read(backup)).approvals, hold.id).length, 1);
      await assert.rejects(() => decide(primary, 'approve', hold.id), { statusCode: 403 });

      const decisionId = randomUUID();
      const assigned = await decide(backup, 'approve', hold.id, decisionId);
      assert.deepEqual(assigned, { id: hold.id, caseId, state: 'assigned', viewer: viewer(backup) });
      assert.deepEqual(await decide(backup, 'approve', hold.id, decisionId), assigned);
      await assert.rejects(() => decide(backup, 'decline', hold.id, decisionId), { statusCode: 409 });
      assert.equal(find((await read(junior)).mine, hold.id)?.state, 'assigned');
      assert.deepEqual((await actions(hold.id)).map(({ actorId, operation }) => [actorId, operation]),
        [[junior.userId, 'pickup'], [operations.userId, 'activateBackup'], [backup.userId, 'approve']]);

      await assert.rejects(() => runtime.readTaxFilingCaseConversation(junior.headers, { taxFilingCaseId: caseId }),
        { statusCode: 403 });
      const revision = (await pool.query('SELECT revision FROM tax_filing_case WHERE id=$1', [caseId])).rows[0].revision;
      await runtime.assignSupport(primary.headers, { taxFilingCaseId: caseId, staffUserId: support.userId,
        kind: 'primary', expectedTaxFilingCaseRevision: revision, reason: 'Synthetic conversation only', requestId: randomUUID() });
      assert.equal((await runtime.readTaxFilingCaseConversation(support.headers, { taxFilingCaseId: caseId })).access.kind, 'staff');
      const separateCase = await seedCase();
      await assert.rejects(() => pick(support, separateCase), { statusCode: 403 });
    });

    await t.test('an Admin cannot approve a pre-existing pending request in their own name', async () => {
      const admin = await person({ role: 'admin', level: 'junior' });
      const caseId = await seedCase({ primaryApprover: admin });
      const id = randomUUID();
      // Exercise the self-approval guard on a legacy or inconsistent row.
      // A fresh pickup by this current Admin goes directly to assignment.
      await pool.query(`INSERT INTO tax_filing_preparation_pickup
        (id,case_id,worker_id,worker_revision,state,approver_id,expires_at)
        VALUES($1,$2,$3,1,'pending',$3,clock_timestamp()+interval '24 hours')`, [id, caseId, admin.userId]);
      await assert.rejects(() => decide(admin, 'approve', id), { statusCode: 403 });
      assert.equal(find(await outcomes(caseId), id)?.state, 'pending');
      assert.deepEqual(await actions(id), []);
    });

    await t.test('decline, requester withdrawal and database-time expiry release a case without granting preparation', async () => {
      const junior = await person({ role: 'staff', level: 'junior' });
      const caseId = await seedCase();
      const declined = await pick(junior, caseId);
      const decisionId = randomUUID();
      assert.equal((await decide(primary, 'decline', declined.id, decisionId)).state, 'declined');
      assert.equal((await decide(primary, 'decline', declined.id, decisionId)).state, 'declined');
      const withdrawn = await pick(junior, caseId);
      await assert.rejects(() => decide(primary, 'withdraw', withdrawn.id), { statusCode: 403 });
      assert.equal((await decide(junior, 'withdraw', withdrawn.id)).state, 'withdrawn');

      const expired = await pick(junior, caseId);
      await setHoldAge(expired.id, 1441);
      assert.deepEqual(matching((await read(primary)).approvals, expired.id), []);
      assert.deepEqual(matching((await read(operations)).operations, expired.id), []);
      const fresh = await pick(junior, caseId);
      assert.equal(fresh.state, 'pending');
      assert.notEqual(fresh.id, expired.id);
      assert.equal(find(await outcomes(caseId), expired.id)?.state, 'expired');
      assert.equal(matching((await read(primary)).approvals, fresh.id).length, 1);
      assert.equal((await actions(declined.id)).length, 2);
    });

    await t.test('approval rechecks consent after a Case lock wait and stale worker membership prevents assignment', async () => {
      const [junior, otherJunior] = await Promise.all([person({ role: 'staff', level: 'junior' }), person({ role: 'staff', level: 'junior' })]);
      const caseId = await seedCase();
      const hold = await pick(junior, caseId);
      const gate = await pool.connect();
      let approval;
      try {
        await gate.query('BEGIN');
        await gate.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [caseId]);
        approval = runtime.observe(() => decide(primary, 'approve', hold.id));
        await waitForBlocked(approval);
        await gate.query('UPDATE tax_filing_preparation_case SET consent_current=false WHERE case_id=$1', [caseId]);
        await gate.query('COMMIT');
        const result = await approval.done;
        if (result.ok) assert.equal(result.value.state, 'ineligible');
        else assert.equal(result.error.statusCode, 409);
      } finally {
        try { await gate.query('ROLLBACK'); }
        finally { gate.release(); if (approval) await approval.done; }
      }
      assert.notEqual(find(await outcomes(caseId), hold.id)?.state, 'assigned');
      assert.ok(!(await read(otherJunior)).available.some(row => row.caseId === caseId));

      const differentCase = await seedCase();
      const nextHold = await pick(otherJunior, differentCase);
      await pool.query('UPDATE staff_workspace_membership SET revision=revision+1 WHERE user_id=$1', [otherJunior.userId]);
      const result = await runtime.observe(() => decide(primary, 'approve', nextHold.id)).done;
      if (result.ok) assert.equal(result.value.state, 'ineligible');
      else assert.equal(result.error.statusCode, 409);
      assert.notEqual(find(await outcomes(differentCase), nextHold.id)?.state, 'assigned');
      assert.deepEqual(matching((await read(primary)).approvals, nextHold.id), []);
      assert.equal((await pick(junior, differentCase)).state, 'pending');
      assert.equal(find(await outcomes(differentCase), nextHold.id)?.state, 'ineligible');
    });

    await t.test('an audit insert failure rolls back both the junior hold and the approval item', async () => {
      const junior = await person({ role: 'staff', level: 'junior' });
      const caseId = await seedCase();
      const requestId = randomUUID();
      // Generated test UUID, fixed SQL, disposable owner connection.
      await pool.query(`ALTER TABLE tax_filing_preparation_action ADD CONSTRAINT d019_test_audit_failure
        CHECK(request_id <> '${requestId}'::uuid)`);
      try {
        await assert.rejects(() => pick(junior, caseId, requestId), error => !!error.statusCode && error.statusCode >= 500);
        assert.deepEqual(await outcomes(caseId), []);
        assert.ok(!(await read(primary)).approvals.some(row => row.caseId === caseId));
      } finally {
        await pool.query('ALTER TABLE tax_filing_preparation_action DROP CONSTRAINT d019_test_audit_failure');
      }
      assert.equal((await pick(junior, caseId, requestId)).state, 'pending');
    });

    await t.test('Admin guidance is an additive contribution, with one audit on exact retry and no preparation slot', async () => {
      const [owner, guide, anotherGuide, wrongScope] = await Promise.all([
        person({ role: 'staff', level: 'senior', fullName: 'Synthetic Responsible Preparer' }),
        person({ role: 'admin', level: 'junior', fullName: 'Synthetic First Guide' }),
        person({ role: 'admin', level: 'senior', fullName: 'Synthetic Second Guide' }),
        person({ role: 'admin', level: 'senior', scopeKey: 'other-fixture-scope' }),
      ]);
      const caseId = await seedCase(), nextCaseId = await seedCase();
      const { id } = await pick(owner, caseId);
      const rowFor = async actor => (await read(actor)).assigned.find(row => row.caseId === caseId);
      assert.deepEqual(await rowFor(guide), { caseId, taxYear: 2026, assignmentId: id,
        responsiblePreparer: named(owner), contributors: [], canJoin: true, canTakeOver: false, canReassign: false, pendingTransfer: null });
      assert.deepEqual(await rowFor(operations), { caseId, taxYear: 2026, assignmentId: id,
        responsiblePreparer: named(owner), contributors: [], canJoin: false, canTakeOver: false, canReassign: true, pendingTransfer: null });
      assert.deepEqual((await read(owner)).assigned ?? [], []);
      assert.equal(find((await read(owner)).mine, id)?.state, 'assigned');
      assert.equal(await rowFor(otherAdmin), undefined);
      assert.equal(await rowFor(wrongScope), undefined);
      for (const actor of [owner, client, otherAdmin, wrongScope, operations]) {
        await assert.rejects(() => mutatePreparationPickup(actor.headers, 'join', assignmentCommand(actor, id)), { statusCode: 403 });
      }
      for (const actor of [owner, client, guide, otherAdmin]) {
        await assert.rejects(() => transferCandidates(actor, id), { statusCode: 403 });
      }
      const command = assignmentCommand(guide, id);
      const receipt = await mutatePreparationPickup(guide.headers, 'join', command);
      assert.equal(receipt.caseId, caseId);
      assert.deepEqual(receipt.viewer, viewer(guide));
      assert.deepEqual(await mutatePreparationPickup(guide.headers, 'join', command), receipt);
      const { rows: contributions } = await pool.query(`SELECT user_id AS "userId",membership_revision AS revision
        FROM tax_filing_preparation_contributor WHERE case_id=$1`, [caseId]);
      assert.deepEqual(contributions, [{ userId: guide.userId, revision: 1 }]);
      await mutatePreparationPickup(anotherGuide.headers, 'join', assignmentCommand(anotherGuide, id));
      const joined = await rowFor(guide);
      assert.equal(joined.assignmentId, id);
      assert.deepEqual(joined.responsiblePreparer, named(owner));
      assert.deepEqual(new Set(joined.contributors), new Set([named(guide), named(anotherGuide)]));
      assert.equal(joined.contributors.length, 2);
      assert.equal(joined.canJoin, false);
      assert.deepEqual(new Set(await assignmentActions(caseId, 'join')), new Set([guide, anotherGuide].map(actor =>
        ({ actorId: actor.userId, sessionId: actor.sessionId, operation: 'join', inputId: id, pickupId: id, targetUserId: null }))));
      const [assignment] = await outcomes(caseId);
      assert.equal(assignment.id, id);
      assert.equal(assignment.endedAt, null);
      assert.equal((await pick(guide, nextCaseId)).state, 'assigned');
    });

    await t.test('Admin takeover and reassignment keep one owner, preserve contributors and show prior ownership as history', async () => {
      const [former, admin, target, guide, caseOps] = await Promise.all([
        person({ role: 'staff', level: 'senior', fullName: 'Synthetic Former Preparer' }),
        person({ role: 'admin', level: 'senior', fullName: 'Synthetic Transfer Admin' }),
        person({ role: 'staff', level: 'senior', fullName: 'Synthetic Incoming Preparer' }),
        person({ role: 'admin', level: 'senior', fullName: 'Synthetic Continuing Contributor' }),
        person({ role: 'admin', additionalSession: true }),
      ]);
      const caseId = await seedCase({ operationsAdmin: caseOps });
      const initial = await pick(former, caseId);
      await pool.query("UPDATE tax_filing_case SET workflow_state='PREP_IN_PROGRESS' WHERE id=$1", [caseId]);
      await mutatePreparationPickup(guide.headers, 'join', assignmentCommand(guide, initial.id));
      assert.equal((await read(admin)).assigned.find(row => row.assignmentId === initial.id)?.canTakeOver, true);
      const takeOver = assignmentCommand(admin, initial.id);
      const taken = await mutatePreparationPickup(admin.headers, 'takeOver', takeOver);
      assert.equal(taken.caseId, caseId);
      assert.equal(taken.state, 'assigned');
      assert.notEqual(taken.id, initial.id);
      assert.deepEqual(await mutatePreparationPickup(admin.headers, 'takeOver', takeOver), taken);

      await assert.rejects(() => transferCandidates(admin, taken.id), { statusCode: 403 });
      await assert.rejects(() => mutatePreparationPickup(admin.headers, 'reassign',
        assignmentCommand(admin, taken.id, { targetUserId: target.userId })), { statusCode: 403 });
      const eligible = await transferCandidates(caseOps, taken.id);
      assert.deepEqual(eligible.viewer, viewer(caseOps));
      assert.equal(eligible.assignmentId, taken.id);
      assert.deepEqual(eligible.candidates.find(row => row.userId === target.userId), { ...named(target), level: 'senior' });
      assert.deepEqual(eligible.candidates.find(row => row.userId === former.userId), { ...named(former), level: 'senior' });
      assert.ok(!eligible.candidates.some(row => row.userId === admin.userId));
      const command = assignmentCommand(caseOps, taken.id, { targetUserId: target.userId });
      const moved = await mutatePreparationPickup(caseOps.headers, 'reassign', command);
      assert.equal(moved.caseId, caseId);
      assert.equal(moved.state, 'assigned');
      assert.notEqual(moved.id, taken.id);
      assert.deepEqual(await mutatePreparationPickup(caseOps.headers, 'reassign', command), moved);
      await assert.rejects(() => mutatePreparationPickup(caseOps.otherSession.headers, 'reassign',
        { ...command, ...expected(caseOps.otherSession) }), { statusCode: 409 });
      await assert.rejects(() => mutatePreparationPickup(caseOps.headers, 'reassign', { ...command, targetUserId: former.userId }),
        { statusCode: 409 });
      const assignments = await outcomes(caseId);
      for (const id of [initial.id, taken.id]) assert.ok(find(assignments, id)?.endedAt instanceof Date);
      assert.deepEqual(assignments.filter(row => row.endedAt === null).map(row => [row.id, row.workerId]),
        [[moved.id, target.userId]]);
      assert.equal(find((await read(former)).mine, initial.id)?.state, 'transferred');
      assert.equal(find((await read(admin)).mine, taken.id)?.state, 'transferred');
      assert.equal(find((await read(target)).mine, moved.id)?.state, 'assigned');
      assert.deepEqual((await read(former)).assigned ?? [], []);
      const row = (await read(guide)).assigned.find(item => item.assignmentId === moved.id);
      assert.deepEqual(row?.responsiblePreparer, named(target));
      assert.deepEqual(row?.contributors, [named(guide)]);
      assert.equal(row?.canJoin, false);
      assert.deepEqual(new Set(await assignmentActions(caseId, 'takeOver', 'reassign')), new Set([
        { actorId: admin.userId, sessionId: admin.sessionId, operation: 'takeOver', inputId: initial.id,
          pickupId: taken.id, targetUserId: admin.userId },
        { actorId: caseOps.userId, sessionId: caseOps.sessionId, operation: 'reassign', inputId: taken.id,
          pickupId: moved.id, targetUserId: target.userId },
      ]));
    });

    await t.test('transfers recheck current recipient eligibility, capacity, case and native Admin session', async () => {
      const [former, admin, busy, differentScope, revoked, stale, unprovenAdmin, target] = await Promise.all([
        person({ role: 'staff', level: 'senior' }), person({ role: 'admin', additionalSession: true }),
        person({ role: 'staff', level: 'senior' }),
        person({ role: 'staff', level: 'senior', scopeKey: 'other-fixture-scope' }),
        person({ role: 'staff', level: 'senior' }), person({ role: 'staff', level: 'senior' }),
        person({ role: 'admin', level: 'senior', founderEvidence: false }),
        person({ role: 'staff', level: 'senior' }),
      ]);
      const caseId = await seedCase({ operationsAdmin: admin }), busyCaseId = await seedCase();
      const { id } = await pick(former, caseId);
      await pick(busy, busyCaseId);
      const initial = await transferCandidates(admin, id);
      assert.ok(initial.candidates.some(row => row.userId === revoked.userId));
      await pool.query(`UPDATE staff_workspace_membership SET state='revoked', revision=revision+1 WHERE user_id=$1`, [revoked.userId]);
      await pool.query('UPDATE staff_workspace_membership SET revision=revision+1 WHERE user_id=$1', [stale.userId]);
      const candidates = await transferCandidates(admin, id);
      const deniedRecipients = [busy, differentScope, revoked, stale, unprovenAdmin];
      for (const person of deniedRecipients) {
        assert.ok(!candidates.candidates.some(row => row.userId === person.userId));
        await assert.rejects(() => mutatePreparationPickup(admin.headers, 'reassign',
          assignmentCommand(admin, id, { targetUserId: person.userId })), { statusCode: 409 });
      }
      const command = assignmentCommand(admin, id, { targetUserId: target.userId });
      await assert.rejects(() => mutatePreparationPickup(admin.otherSession.headers, 'reassign', command),
        error => error.statusCode === 409 && error.body?.code === 'WORKSPACE_CHANGED');
      await pool.query('UPDATE tax_filing_preparation_case SET consent_current=false WHERE case_id=$1', [caseId]);
      await assert.rejects(() => mutatePreparationPickup(admin.headers, 'reassign', command), { statusCode: 409 });
      await pool.query('UPDATE tax_filing_preparation_case SET consent_current=true WHERE case_id=$1', [caseId]);
      await pool.query("UPDATE tax_filing_case SET workflow_state='QA_REVIEW' WHERE id=$1", [caseId]);
      assert.ok(!(await read(admin)).assigned.some(row => row.caseId === caseId));
      await assert.rejects(() => transferCandidates(admin, id), { statusCode: 409 });
      await assert.rejects(() => mutatePreparationPickup(admin.headers, 'reassign', command), { statusCode: 409 });
      await pool.query("UPDATE tax_filing_case SET workflow_state='READY_FOR_STAFF' WHERE id=$1", [caseId]);
      assert.equal((await runtime.native('revoke-session', admin)).status, 200);
      await assert.rejects(() => mutatePreparationPickup(admin.headers, 'reassign', command), { statusCode: 401 });
      assert.deepEqual((await outcomes(caseId)).map(row => [row.id, row.endedAt]), [[id, null]]);
      assert.deepEqual(await assignmentActions(caseId, 'reassign'), []);
    });

    await t.test('a junior transfer reserves the recipient slot and keeps the current preparer until designated approval', async () => {
      const caseScope = 'synthetic-junior-reassignment';
      const [former, junior, competingAdmin] = await Promise.all([
        person({ role: 'staff', level: 'senior', scopeKey: caseScope, fullName: 'Synthetic Current Preparer' }),
        person({ role: 'staff', level: 'junior', scopeKey: caseScope, fullName: 'Synthetic Junior Nominee' }),
        person({ role: 'admin', level: 'senior', scopeKey: caseScope }),
      ]);
      const caseId = await seedCase({ scopeKey: caseScope }), otherCase = await seedCase({ scopeKey: caseScope });
      const current = await pick(former, caseId);
      await pool.query("UPDATE tax_filing_case SET workflow_state='PREP_IN_PROGRESS' WHERE id=$1", [caseId]);
      const options = await transferCandidates(operations, current.id);
      assert.deepEqual(options.candidates.find(row => row.userId === junior.userId), { ...named(junior), level: 'junior' });
      const request = assignmentCommand(operations, current.id, { targetUserId: junior.userId });
      const pending = await mutatePreparationPickup(operations.headers, 'reassign', request);
      assert.equal(pending.state, 'pending');
      assert.deepEqual(await mutatePreparationPickup(operations.headers, 'reassign', request), pending);
      assert.equal((await assignmentActions(caseId, 'reassign')).length, 1);
      const approval = find((await read(primary)).approvals, pending.id);
      assert.equal(approval?.sourceAssignmentId, current.id);
      assert.equal(approval.requesterName, junior.fullName);
      const assigned = (await read(operations)).assigned.find(row => row.assignmentId === current.id);
      assert.deepEqual(assigned?.responsiblePreparer, named(former));
      assert.deepEqual(assigned?.pendingTransfer, { id: pending.id, fullName: junior.fullName, expiresAt: approval.expiresAt });
      assert.equal(assigned.canReassign, false);
      assert.equal((await read(competingAdmin)).assigned.find(row => row.assignmentId === current.id)?.pendingTransfer, null);
      assert.equal(find((await read(junior)).mine, pending.id)?.state, 'pending');
      assert.equal((await read(junior)).available.length, 0);
      assert.equal(find(await outcomes(caseId), current.id)?.endedAt, null);
      await assert.rejects(() => pick(junior, otherCase), { statusCode: 409 });
      await assert.rejects(() => decide(operations, 'approve', pending.id), { statusCode: 403 });
      await assert.rejects(() => mutatePreparationPickup(competingAdmin.headers, 'takeOver',
        assignmentCommand(competingAdmin, current.id)), { statusCode: 409 });

      const approvalKey = randomUUID();
      await pool.query(`ALTER TABLE tax_filing_preparation_action ADD CONSTRAINT d019_test_junior_transfer_audit_failure
        CHECK(request_id <> '${approvalKey}'::uuid)`);
      try {
        await assert.rejects(() => decide(primary, 'approve', pending.id, approvalKey), { statusCode: 503 });
        assert.equal(find(await outcomes(caseId), current.id)?.endedAt, null);
        assert.equal(find(await outcomes(caseId), pending.id)?.state, 'pending');
      } finally {
        await pool.query('ALTER TABLE tax_filing_preparation_action DROP CONSTRAINT d019_test_junior_transfer_audit_failure');
      }
      const approved = await decide(primary, 'approve', pending.id, approvalKey);
      assert.equal(approved.state, 'assigned');
      assert.deepEqual(await decide(primary, 'approve', pending.id, approvalKey), approved);
      const rows = await outcomes(caseId);
      assert.ok(find(rows, current.id)?.endedAt instanceof Date);
      assert.deepEqual(rows.filter(row => row.endedAt === null && row.state === 'assigned').map(row => row.workerId), [junior.userId]);
      assert.deepEqual((await read(operations)).assigned.find(row => row.assignmentId === pending.id)?.responsiblePreparer, named(junior));
      assert.ok((await read(former)).available.some(row => row.caseId === otherCase));
      assert.deepEqual((await actions(pending.id)).map(action => action.operation), ['reassign', 'approve']);
    });

    await t.test('approving senior preparation access preserves a pending transfer until its designated Admin approves', async () => {
      const caseScope = 'synthetic-preparation-access-review';
      const [incumbent, junior, expired, reviewer, designated] = await Promise.all([
        person({ role: 'staff', level: 'senior', scopeKey: caseScope, fullName: 'Synthetic Incumbent Preparer' }),
        person({ role: 'staff', level: 'junior', scopeKey: caseScope, fullName: 'Synthetic Review Candidate' }),
        person({ role: 'staff', level: 'junior', scopeKey: caseScope }),
        person({ role: 'admin', additionalSession: true }),
        person({ role: 'admin', fullName: 'Synthetic Designated Admin' }),
      ]);
      const caseId = await seedCase({ scopeKey: caseScope, primaryApprover: designated, operationsAdmin: reviewer });
      const { id: assignmentId } = await pick(incumbent, caseId);
      const transfer = await mutatePreparationPickup(reviewer.headers, 'reassign',
        assignmentCommand(reviewer, assignmentId, { targetUserId: junior.userId }));
      const reference = 'SYNTHETIC-TP-026', worksite = 'Synthetic office';
      async function evidence(target, hours) {
        const { rows: [row] } = await pool.query(`INSERT INTO tax_filing_preparation_access_review
          (id,user_id,membership_revision,scope_key,reference,worksite,expires_at)
          VALUES($1,$2,1,$3,$4,$5,clock_timestamp()+$6::integer*interval '1 hour')
          RETURNING id,expires_at AS "expiresAt"`,
        [randomUUID(), target.userId, caseScope, reference, worksite, hours]);
        return { id: row.id, expiresAt: row.expiresAt.toISOString() };
      }
      const review = await evidence(junior, 12);
      const expiredReview = await evidence(expired, -1);
      const input = { targetUserId: junior.userId, ...expected(reviewer) };
      const { data: adminAccess } = await (await postPreparation(reviewer, { operation: 'memberAccess',
        input: { ...input, targetUserId: reviewer.userId } })).json();
      assert.deepEqual(adminAccess.preparation, { level: 'senior', scopeKey: null });
      assert.equal(adminAccess.review, null);
      const { data: before } = await (await postPreparation(reviewer, { operation: 'memberAccess', input })).json();
      assert.deepEqual(before.preparation, { level: 'junior', scopeKey: caseScope });
      assert.deepEqual(before.review, { ...review, reference, worksite, approvedAt: null });
      assert.equal(before.generalSupport, false);
      assert.deepEqual(before.pendingTransfer, { caseId, taxYear: 2026, responsiblePreparerName: incumbent.fullName,
        approverName: designated.fullName, expiresAt: (await read(designated)).approvals.find(row => row.id === transfer.id).expiresAt });
      const { data: unrelated } = await (await postPreparation(otherAdmin,
        { operation: 'memberAccess', input: { ...input, ...expected(otherAdmin) } })).json();
      assert.equal(unrelated.pendingTransfer, null);

      const approval = { operation: 'approveMemberAccess', input: { ...input, reviewId: review.id, requestId: randomUUID() } };
      const wrongViewer = await postPreparation(reviewer.otherSession, approval);
      assert.equal(wrongViewer.status, 409);
      assert.equal((await postPreparation(junior, { ...approval, input: { ...approval.input, ...expected(junior) } })).status, 403);
      assert.equal((await postPreparation(reviewer, { ...approval,
        input: { ...approval.input, targetUserId: expired.userId, reviewId: expiredReview.id } })).status, 409);
      assert.equal((await postPreparation(reviewer, { ...approval,
        input: { ...approval.input, reviewId: randomUUID() } })).status, 409);
      const { rows: unapproved } = await pool.query('SELECT DISTINCT level FROM tax_filing_preparation_worker WHERE user_id=ANY($1::text[])',
        [[junior.userId, expired.userId]]);
      assert.deepEqual(unapproved, [{ level: 'junior' }]);

      const approvals = await Promise.all([postPreparation(reviewer, approval), postPreparation(reviewer, approval)]);
      for (const response of approvals) {
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
      }
      const [{ data: promoted }, replay] = await Promise.all(approvals.map(response => response.json()));
      assert.deepEqual(replay, { data: promoted });
      assert.deepEqual(promoted, { ...before, preparation: { level: 'senior', scopeKey: caseScope },
        review: { ...before.review, approvedAt: promoted.review.approvedAt } });
      assert.ok(Number.isFinite(Date.parse(promoted.review.approvedAt)));
      const rebound = await postPreparation(reviewer.otherSession, { ...approval,
        input: { ...approval.input, ...expected(reviewer.otherSession) } });
      assert.equal(rebound.status, 409);
      assert.deepEqual(await rebound.json(), { code: 'REQUEST_KEY_REUSED' });
      const { rows: recorded } = await pool.query(`SELECT approved_by_user_id,approved_by_session_id,approval_request_id
        FROM tax_filing_preparation_access_review WHERE approved_at IS NOT NULL AND id=ANY($1::uuid[])`, [[review.id, expiredReview.id]]);
      assert.deepEqual(recorded, [{ approved_by_user_id: reviewer.userId, approved_by_session_id: reviewer.sessionId,
        approval_request_id: approval.input.requestId }]);
      assert.equal(find(await outcomes(caseId), assignmentId)?.endedAt, null);
      assert.equal(find(await outcomes(caseId), transfer.id)?.state, 'pending');
      assert.equal(find((await read(designated)).approvals, transfer.id)?.state, 'pending');
      await assert.rejects(() => decide(reviewer, 'approve', transfer.id), { statusCode: 403 });
      assert.equal((await decide(designated, 'approve', transfer.id)).state, 'assigned');
      assert.deepEqual((await outcomes(caseId)).filter(row => row.state === 'assigned' && row.endedAt === null)
        .map(row => row.workerId), [junior.userId]);
    });

    await t.test('declined, expired and out-of-stage junior transfers preserve the existing assignment', async () => {
      const caseScope = 'synthetic-junior-transfer-ending';
      const [former, junior] = await Promise.all([
        person({ role: 'staff', level: 'senior', scopeKey: caseScope }),
        person({ role: 'staff', level: 'junior', scopeKey: caseScope }),
      ]);
      const caseId = await seedCase({ scopeKey: caseScope });
      const current = await pick(former, caseId);
      const request = () => mutatePreparationPickup(operations.headers, 'reassign',
        assignmentCommand(operations, current.id, { targetUserId: junior.userId }));
      const declined = await request();
      assert.equal((await decide(primary, 'decline', declined.id)).state, 'declined');
      const expired = await request();
      await setHoldAge(expired.id, 24 * 60 + 1);
      assert.ok(!find((await read(primary)).approvals, expired.id));
      const stale = await request();
      assert.equal(find(await outcomes(caseId), expired.id)?.state, 'expired');
      await pool.query("UPDATE tax_filing_case SET workflow_state='QA_REVIEW' WHERE id=$1", [caseId]);
      assert.ok(!find((await read(primary)).approvals, stale.id));
      const result = await runtime.observe(() => decide(primary, 'approve', stale.id)).done;
      if (result.ok) assert.equal(result.value.state, 'ineligible');
      else assert.equal(result.error.statusCode, 409);
      const rows = await outcomes(caseId);
      assert.equal(find(rows, current.id)?.endedAt, null);
      assert.deepEqual(rows.filter(row => row.state === 'assigned').map(row => row.id), [current.id]);
    });

    await t.test('a failed transfer audit preserves the old assignment and competing transfers cannot replace the winner', async () => {
      const [former, seniorAdmin, target] = await Promise.all([
        person({ role: 'staff', level: 'senior' }), person({ role: 'admin', level: 'senior' }),
        person({ role: 'staff', level: 'senior' }),
      ]);
      const caseId = await seedCase();
      const { id } = await pick(former, caseId);
      const first = assignmentCommand(operations, id, { targetUserId: target.userId });
      const second = assignmentCommand(seniorAdmin, id);
      await pool.query(`ALTER TABLE tax_filing_preparation_action ADD CONSTRAINT d019_test_transfer_audit_failure
        CHECK(request_id <> '${first.requestId}'::uuid)`);
      try {
        await assert.rejects(() => mutatePreparationPickup(operations.headers, 'reassign', first), { statusCode: 503 });
        assert.deepEqual((await outcomes(caseId)).map(row => [row.id, row.endedAt]), [[id, null]]);
        assert.deepEqual(await assignmentActions(caseId, 'reassign'), []);
      } finally {
        await pool.query('ALTER TABLE tax_filing_preparation_action DROP CONSTRAINT d019_test_transfer_audit_failure');
      }
      const winner = await compete(caseId, () => mutatePreparationPickup(operations.headers, 'reassign', first),
        () => mutatePreparationPickup(seniorAdmin.headers, 'takeOver', second));
      assert.deepEqual((await outcomes(caseId)).filter(row => row.endedAt === null).map(row => row.id), [winner.id]);
      assert.equal((await outcomes(caseId)).length, 2);
      assert.equal((await assignmentActions(caseId, 'reassign', 'takeOver')).length, 1);
      await assert.rejects(() => transferCandidates(operations, id), { statusCode: 409 });
    });

    await t.test('loopback fixture gate and HTTP boundary require an admitted protected request', async () => {
      const origin = 'http://localhost:3000';
      const databaseUrl = `postgresql://fixture@localhost:${pool.options.port}/postgres?host=${encodeURIComponent(fixture.directory)}`;
      const environment = { NODE_ENV: 'development', BETTER_AUTH_URL: origin, DATABASE_URL: databaseUrl,
        JAMBO_LOCAL_AUTH_ENABLED: 'true', JAMBO_LOCAL_PREPARATION_ENABLED: 'true' };
      const { isLocalPreparationPilotEnabled } = load(pilot);
      assert.equal(isLocalPreparationPilotEnabled(environment), true);
      for (const mismatch of [{ NODE_ENV: 'production' }, { JAMBO_LOCAL_PREPARATION_ENABLED: 'false' },
        { BETTER_AUTH_URL: 'https://public.example.test' }, { CASE_SUPPORT_QUEUE_NOTICE_ENABLED: 'true' },
        { GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED: 'true' }, { DATABASE_URL: 'postgresql://fixture@localhost/postgres' }]) {
        assert.equal(isLocalPreparationPilotEnabled({ ...environment, ...mismatch }), false);
      }

      const actor = await person({ role: 'staff', level: 'senior' });
      const caseId = await seedCase();
      const post = (payload, overrides) => postPreparation(actor, payload, overrides);
      const input = { caseId, requestId: randomUUID() };
      const body = { operation: 'pickup', input: { ...input, ...expected(actor) } };
      assert.equal((await post(body, { 'sec-fetch-site': 'cross-site' })).status, 403);
      assert.equal((await post(body, { 'content-length': '4097' })).status, 413);
      assert.equal((await post({ ...body, input: { ...body.input, actorId: otherAdmin.userId } })).status, 400);
      assert.equal((await post({ ...body, input })).status, 400);
      assert.deepEqual(await outcomes(caseId), []);
      const response = await post(body);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(await response.json(),
        { data: { id: (await outcomes(caseId))[0].id, caseId, state: 'assigned', viewer: viewer(actor) } });
      assert.equal((await post({ operation: 'read' }, { cookie: '' })).status, 401);
      assert.equal((await runtime.native('revoke-session', actor)).status, 200);
      assert.equal((await post(body)).status, 401);
      assert.equal((await outcomes(caseId)).length, 1);
    });
    t.diagnostic(`Owned socket-only fixture ${fixture.directory}; actual preparation services and native Staff admission, no delivery transport.`);
  });
});

describe('Guided intake persistence', () => {
  test('a joint draft admits only its invited spouse and keeps the exact Send receipt', { timeout: 120_000 }, async t => {
    const { createIntakeRuntime, createSubmissionIntakeFixture } = await import('./tax-filing-case-intake-fixture.mjs');
    const fixture = await createSubmissionIntakeFixture();
    const owner = fixture.pool, pool = fixture.runtimePool;
    let runtime;
    t.after(async () => { runtime?.close(); await fixture.close(); });
    const migration = await readFile(new URL('../../migrations/0034_tax_filing_case_intake_spouse_invitations.sql', import.meta.url), 'utf8');
    await owner.query(migration);
    const role = pool.options.user;
    const ordinaryGrants = new Set(buildNeonDocumentGrantStatements(role, 'web'));
    const spouseGrants = buildNeonDocumentGrantStatements(role, 'web', { spouseIntakeInvitations: true })
      .filter(statement => !ordinaryGrants.has(statement));
    assert.ok(spouseGrants.length > 0 && spouseGrants.every(statement => statement.includes('tax_filing_case_intake_spouse_invitation')));
    for (const statement of spouseGrants) await owner.query(statement);

    const replacements = new Map();
    const routeModule = 'server/tax-filing-cases/intake-handler';
    const load = await loadSources([routeModule, 'features/client-account/intake-review-model', 'features/client-account/intake-flow-model',
      'features/client-account/intake-contracts', 'features/client-account/residence-states',
      ...['intake-spouse-invitations', 'intake-admission', 'intake-guided', 'intake-versions', 'transactions', 'request']
        .map(name => `server/tax-filing-cases/${name}`),
      ...['authentication', 'staff-access', 'tax-filing-cases', 'tax-filing-case-intake', 'tax-filing-case-guided-intake',
        'tax-filing-case-intake-versions', 'tax-filing-case-intake-spouse-invitations'].map(name => `database/${name}`),
      'server/staff-workspace/validation', 'server/authentication/own-account', 'server/authentication/account-session-policy',
      'server/authentication/session-policy-handler'], replacements);
    const { resolveGuidedIntakeReview } = load('features/client-account/intake-review-model');
    const environment = { NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true',
      JAMBO_LOCAL_GUIDED_INTAKE_ENABLED: 'true', BETTER_AUTH_URL: 'http://localhost:3000',
      DATABASE_URL: `postgresql://${role}@localhost:${owner.options.port}/postgres?host=${encodeURIComponent(fixture.directory)}`,
      CASE_SUPPORT_QUEUE_NOTICE_ENABLED: 'false', GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED: 'false' };
    runtime = await createIntakeRuntime(pool, { fixtureOwnerPool: owner, guided: { environment,
      resolveDocuments: async () => [],
      resolveReview: async ({ intake, files }) => resolveGuidedIntakeReview({ intake, files, checks: {
        identityApproved: true, consentAccepted: true, failedUpload: false,
      } }) } });
    for (const [name, service] of Object.entries({ 'server/database': { getDatabase: () => runtime.database },
      'server/authentication/current-session': runtime, 'server/authentication/session-access': runtime,
      'server/staff-session/policy-selection': runtime, 'server/tax-filing-cases/intake': runtime })) {
      replacements.set(fileURLToPath(new URL(`../../src/${name}.ts`, import.meta.url)), service);
    }

    async function person() {
      const actor = await runtime.seed(), authenticator = randomUUID(), recovery = randomUUID();
      await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
        recovery_codes_acknowledged_version=$3 WHERE id=$1`, [actor.userId, authenticator, recovery]);
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
        VALUES($1,$2,'SYNTHETIC','SYNTHETIC',true)`, [randomUUID(), actor.userId]);
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
        factor_authenticator_version=$2 WHERE id=$1`, [actor.sessionId, authenticator]);
      const [identity] = (await owner.query('SELECT email FROM "user" WHERE id=$1', [actor.userId])).rows;
      return { ...actor, email: identity.email };
    }
    let spouseHandler;
    async function call(actor, operation, input, expected = 200,
      handler = operation.includes('spouse') ? spouseHandler : runtime.guidedIntakeHandler) {
      const origin = runtime.caseRequestOrigin, headers = new Headers(actor.headers);
      headers.set('origin', origin); headers.set('host', new URL(origin).host);
      headers.set('content-type', 'application/json'); headers.set('sec-fetch-site', 'same-origin');
      const response = await handler(new globalThis.Request(`${origin}/api/account/intake`, { method: 'POST', headers,
        body: JSON.stringify({ operation, input }) }));
      const result = await response.json();
      assert.equal(response.status, expected, JSON.stringify(result.code ?? {}));
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      return expected === 200 ? result.data : result;
    }
    const primary = await person(), spouse = await person(), unrelated = await person();
    const initial = (await call(primary, 'create-or-resume', { taxYear: 2026, requestId: randomUUID() })).intake;
    const taxFilingCaseId = initial.taxFilingCaseId, spousePersonId = randomUUID();
    const target = { taxFilingCaseId };
    spouseHandler = load(routeModule).createIntakeRequestHandler({ origin: runtime.caseRequestOrigin,
      spouseInvitations: { caseIds: [taxFilingCaseId] } });
    await call(spouse, 'read-spouse-intake', target, 400, runtime.guidedIntakeHandler);
    const joint = { spouseId: spousePersonId, spouseName: 'Fictional spouse', agreement: 'yes', maritalChange: 'no',
      differentStates: 'no', uploadChoice: 'primary' };
    const answers = { filingStatus: 'marriedFilingJointly', residenceState: 'CA', dependentCount: 0,
      guided: { questionnaireVersion: 3, hasDependents: 'no', wages: 'no', business: 'no', has1099Forms: 'no', joint } };
    let saved = initial;
    async function savePrimary(next) {
      saved = (await call(primary, 'save', { ...target, answers: next, expectedRevision: saved.revision, requestId: randomUUID() })).intake;
      return saved;
    }
    async function verifyBlocked() {
      const review = await call(primary, 'review', target);
      assert.equal(review.gates.find(gate => gate.id === 'documents').status, 'blocked');
      assert.deepEqual(await call(primary, 'send-review', { ...target, expectedRevision: review.revision,
        reviewToken: review.reviewToken, confirmed: true, requestId: randomUUID() }, 409), { code: 'INTAKE_CHANGED' });
    }
    for (const agreement of ['no', 'unsure']) {
      await savePrimary({ ...answers, guided: { ...answers.guided, joint: { ...joint, agreement } } });
      await verifyBlocked();
    }
    await savePrimary(answers);
    await verifyBlocked();
    const viewer = { userId: spouse.userId, sessionId: spouse.sessionId };
    const issue = { ...target, spousePersonId, expectedRevision: saved.revision, recipientEmail: spouse.email, requestId: randomUUID() };
    const issued = await call(primary, 'issue-spouse-invitation', issue);
    assert.match(issued.token, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(await call(primary, 'issue-spouse-invitation', issue), { viewer: issued.viewer,
      ...target, spousePersonId, requestId: issue.requestId, invitationId: issued.invitationId, expiresAt: issued.expiresAt, replayed: true });
    assert.deepEqual((await call(primary, 'spouse-invitation-status', target)).invitation,
      { invitationId: issued.invitationId, expiresAt: issued.expiresAt, state: 'pending' });
    await call(spouse, 'spouse-invitation-status', target, 403);
    const tokenInput = { token: issued.token };
    assert.equal((await call(unrelated, 'spouse-invitation-status', tokenInput)).state, 'unavailable');
    assert.deepEqual(await call(unrelated, 'accept-spouse-invitation', { ...tokenInput, requestId: randomUUID(),
      expectedViewer: { userId: unrelated.userId, sessionId: unrelated.sessionId } }, 403), { code: 'FORBIDDEN' });
    assert.equal((await call(spouse, 'spouse-invitation-status', tokenInput)).state, 'eligible');
    await call(spouse, 'read-spouse-intake', target, 403);
    const acceptance = { ...tokenInput, requestId: randomUUID(), expectedViewer: viewer };
    await call(spouse, 'accept-spouse-invitation', { ...acceptance, expectedViewer: { ...viewer, sessionId: randomUUID() } }, 403);
    const accepted = await call(spouse, 'accept-spouse-invitation', acceptance);
    const href = `/dashboard/tax-filing-cases/${taxFilingCaseId}/intake?participant=spouse`;
    assert.deepEqual(accepted, { viewer, ...target, spousePersonId, invitationId: issued.invitationId, href, replayed: false });
    assert.deepEqual(await call(spouse, 'accept-spouse-invitation', acceptance), { ...accepted, replayed: true });
    await call(spouse, 'accept-spouse-invitation', { ...acceptance, requestId: randomUUID() }, 409);
    const section = await call(spouse, 'read-spouse-intake', target);
    assert.deepEqual(section, { viewer, ...target, spousePersonId, invitationId: issued.invitationId,
      revision: saved.revision, updatedAt: saved.updatedAt, spouseIncome: {} });
    await call(spouse, 'read', target, 403);
    await call(spouse, 'save', { ...target, answers, expectedRevision: saved.revision, requestId: randomUUID() }, 403);
    const spouseIncome = { wages: 'no', business: 'no', has1099Forms: 'no' };
    const spouseSave = { ...target, spousePersonId, expectedInvitationId: issued.invitationId, expectedRevision: section.revision,
      spouseIncome, requestId: randomUUID() };
    await call(spouse, 'save-spouse-intake', { ...spouseSave, answers }, 400);
    await call(spouse, 'save-spouse-intake', { ...spouseSave, expectedRevision: section.revision - 1 }, 409);
    const spouseSaved = await call(spouse, 'save-spouse-intake', spouseSave);
    assert.equal(spouseSaved.revision, section.revision + 1);
    assert.deepEqual(spouseSaved.spouseIncome, spouseIncome);
    assert.deepEqual(await call(spouse, 'save-spouse-intake', spouseSave), spouseSaved);
    saved = (await call(primary, 'read', target)).intake;
    assert.deepEqual(saved.answers, { ...answers, guided: { ...answers.guided, joint: { ...joint, spouseIncome } } });
    const review = await call(primary, 'review', target);
    assert.ok(review.gates.every(gate => gate.status === 'ready'));
    const send = { ...target, expectedRevision: review.revision, reviewToken: review.reviewToken, requestId: randomUUID(), confirmed: true };
    await call(spouse, 'send-review', send, 403);
    const sent = await call(primary, 'send-review', send);
    assert.deepEqual(await call(primary, 'send-review', send), sent);
    await call(spouse, 'read-submission-receipt', { ...target, submissionId: sent.confirmation.id }, 403);
    await call(spouse, 'revoke-spouse-invitation', { ...target, invitationId: issued.invitationId, requestId: randomUUID() }, 403);

    assert.deepEqual(await call(spouse, 'read-spouse-intake', target), spouseSaved);
    const revoke = { ...target, invitationId: issued.invitationId, requestId: randomUUID() };
    const revoked = await call(primary, 'revoke-spouse-invitation', revoke);
    assert.deepEqual(await call(primary, 'revoke-spouse-invitation', revoke), { ...revoked, replayed: true });
    await call(spouse, 'read-spouse-intake', target, 403);
    await call(spouse, 'save-spouse-intake', spouseSave, 403);

    const reissued = await call(primary, 'issue-spouse-invitation', { ...issue,
      expectedRevision: saved.revision, requestId: randomUUID() });
    await call(spouse, 'accept-spouse-invitation', { ...acceptance, token: reissued.token, requestId: randomUUID() });
    const renamed = { ...saved.answers, guided: { ...saved.answers.guided, joint: { ...saved.answers.guided.joint, spouseName: 'Other spouse' } } };
    const restore = saved.answers;
    await savePrimary(renamed);
    await call(spouse, 'read-spouse-intake', target, 403);
    await savePrimary(restore);
    await call(spouse, 'read-spouse-intake', target, 403);
    await savePrimary(renamed);
    await call(primary, 'revoke-spouse-invitation', { ...target, invitationId: reissued.invitationId, requestId: randomUUID() });
    await call(primary, 'issue-spouse-invitation', { ...issue, recipientEmail: unrelated.email,
      expectedRevision: saved.revision, requestId: randomUUID() }, 409);
    await savePrimary(restore);
    await call(spouse, 'save-spouse-intake', spouseSave, 403);
    assert.deepEqual(await call(primary, 'send-review', send), sent);
    await savePrimary(answers);
    const expiring = await call(primary, 'issue-spouse-invitation', { ...issue, recipientEmail: unrelated.email,
      expectedRevision: saved.revision, requestId: randomUUID() });
    await owner.query(`UPDATE tax_filing_case_intake_spouse_invitation SET issued_at=clock_timestamp()-interval '49 hours',
      expires_at=clock_timestamp()-interval '1 hour' WHERE id=$1`, [expiring.invitationId]);
    assert.equal((await call(primary, 'spouse-invitation-status', target)).invitation.state, 'expired');
    assert.equal((await call(unrelated, 'spouse-invitation-status', { token: expiring.token })).state, 'unavailable');
    await call(unrelated, 'accept-spouse-invitation', { token: expiring.token, requestId: randomUUID(),
      expectedViewer: { userId: unrelated.userId, sessionId: unrelated.sessionId } }, 403);
    const session = await runtime.readSessionPolicyStatus(spouse.headers);
    assert.equal((await runtime.lockCurrentSignIn(spouse.headers, { signInId: session.signInId })).state, 'locked');
    await call(spouse, 'spouse-invitation-status', tokenInput, 401);
    const history = (await owner.query(`SELECT (SELECT count(*)::int FROM tax_filing_case_guided_intake_handoff
      WHERE tax_filing_case_id=$1) AS sent, (SELECT count(*)::int FROM tax_filing_case_client_access
      WHERE tax_filing_case_id=$1) AS clients, (SELECT count(*)::int FROM tax_filing_case_intake_spouse_invitation_command
      WHERE tax_filing_case_id=$1) AS commands`, [taxFilingCaseId])).rows[0];
    assert.deepEqual(history, { sent: 1, clients: 1, commands: 8 });
  });

  test('local guided intake persists authorized answers and receipt snapshots', { timeout: 120_000 }, async t => {
    const { createGuidedIntakeFixture, createIntakeRuntime } = await import('./tax-filing-case-intake-fixture.mjs');
    const fixture = await createGuidedIntakeFixture();
    const owner = fixture.pool, pool = fixture.runtimePool;
    let runtime;
    t.after(async () => {
      runtime?.close();
      await fixture.close();
      await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
    });
    const environment = { NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true',
      JAMBO_LOCAL_GUIDED_INTAKE_ENABLED: 'true', BETTER_AUTH_URL: 'http://localhost:3000',
      DATABASE_URL: `postgresql://${pool.options.user}@localhost:${owner.options.port}/postgres?host=${encodeURIComponent(fixture.directory)}`,
      CASE_SUPPORT_QUEUE_NOTICE_ENABLED: 'false', GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED: 'false' };
    const documents = new Map();
    const reviewFacts = new Map();
    const gateIds = ['identity', 'consent', 'file-safety', 'failed-upload', 'documents'];
    const readyFacts = (files = []) => ({ checklistVersion: 'guided-local-v1',
      requirements: [{ id: 'synthetic-w2', kind: 'w2', sourceId: 'synthetic-employer',
        status: files.length ? 'complete' : 'missing', versionIds: files.slice(0, 1).map(file => file.versionId) }],
      questions: [], gates: gateIds.map(id => ({ id, status: 'ready' })) });
    const documentKey = (id, userId) => `${id}:${userId}`;
    runtime = await createIntakeRuntime(pool, { fixtureOwnerPool: owner, guided: { environment,
      resolveDocuments: async ({ taxFilingCaseId, userId }) => documents.get(documentKey(taxFilingCaseId, userId)) ?? [],
      resolveReview: async ({ intake, userId, files }) => globalThis.structuredClone(
        reviewFacts.get(documentKey(intake.taxFilingCaseId, userId)) ?? readyFacts(files)) } });

    async function person() {
      const actor = await runtime.seed(), authenticator = randomUUID(), recovery = randomUUID();
      await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
        recovery_codes_acknowledged_version=$3 WHERE id=$1`, [actor.userId, authenticator, recovery]);
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
        VALUES($1,$2,'SYNTHETIC','SYNTHETIC',true)`, [randomUUID(), actor.userId]);
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
        factor_authenticator_version=$2 WHERE id=$1`, [actor.sessionId, authenticator]);
      return actor;
    }
    const base = { filingStatus: 'headOfHousehold', residenceState: 'CA', dependentCount: 1 };
    function guided() {
      const employerId = randomUUID(), businessId = randomUUID();
      return { hasDependents: 'yes', qualifyingPerson: 'child', homeCosts: 'yes',
        dependents: [{ id: randomUUID(), name: 'Synthetic Dependent', relationship: 'child', birthDate: '2010-06-15',
          monthsAtHome: 12, fullTimeStudent: 'yes', disabled: 'no', selfSupport: 'no', filerSupport: 'yes',
          jointReturn: 'no', otherClaimant: 'unsure' }],
        wages: 'yes', employers: [{ id: employerId, name: 'Synthetic Employer' }], business: 'yes',
        businesses: [{ id: businessId, name: 'Synthetic Business', activity: 'Synthetic services', payment: 'mixed',
          has1099: 'yes', incomeRecords: 'yes', hasExpenses: 'yes', expenseRecords: 'unsure' }],
        has1099Forms: 'yes', forms1099: [{ id: randomUUID(), type: '1099-nec', payer: 'Synthetic Payer', businessId }] };
    }
    const saveInput = (taxFilingCaseId, expectedRevision, answers, requestId = randomUUID()) =>
      ({ taxFilingCaseId, expectedRevision, answers, requestId });
    function request(actor, operation, input, body) {
      const origin = runtime.caseRequestOrigin;
      const headers = new Headers(actor?.headers);
      headers.set('origin', origin); headers.set('host', new URL(origin).host);
      headers.set('content-type', 'application/json'); headers.set('sec-fetch-site', 'same-origin');
      return new globalThis.Request(`${origin}/api/account/intake`, { method: 'POST', headers,
        body: body ?? JSON.stringify({ operation, input }) });
    }
    async function api(actor, operation, input, status = 200, body) {
      const response = await runtime.guidedIntakeHandler(request(actor, operation, input, body));
      assert.equal(response.status, status);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      const result = await response.json();
      if (status === 200) {
        assert.equal(result.data.viewerUserId, actor.userId);
        return result.data;
      }
      return result;
    }
    function ordinary(actor, operation, input) {
      const original = request(actor, operation, input), headers = new Headers(original.headers);
      const host = new URL(runtime.caseRequestOrigin).host;
      headers.set('x-forwarded-host', host); headers.set('x-forwarded-proto', 'https');
      headers.set('x-forwarded-port', '443'); headers.set('x-forwarded-for', '203.0.113.8');
      headers.set('x-real-ip', '203.0.113.8');
      return runtime.intakeRoute.POST(new globalThis.Request(original, { headers }));
    }
    const read = (actor, id) => api(actor, 'read', { taxFilingCaseId: id });
    async function newDraft(actor) {
      return (await api(actor, 'create-or-resume', { taxYear: 2026, requestId: randomUUID() })).intake;
    }
    const review = (actor, id) => api(actor, 'review', { taxFilingCaseId: id });
    const sendInput = (review, requestId = randomUUID()) => ({ taxFilingCaseId: review.taxFilingCaseId,
      expectedRevision: review.revision, reviewToken: review.reviewToken, requestId, confirmed: true });
    function documentReceipt(fields = {}) {
      const versionId = randomUUID();
      return { versionId, receipt: { documentId: 'a'.repeat(64), versionId, sha256: 'b'.repeat(64), sizeBytes: 1024,
        state: 'received' }, kind: 'w2', owner: 'primary', uploadedBy: 'primary', formNumber: 1, part: 'whole',
        caption: null, contentType: 'application/pdf', ...fields };
    }
    async function persisted(id) {
      return (await owner.query(`SELECT
        (SELECT to_jsonb(i) FROM tax_filing_case_intake i WHERE tax_filing_case_id=$1) AS intake,
        (SELECT to_jsonb(g) FROM tax_filing_case_guided_intake g WHERE tax_filing_case_id=$1) AS guided,
        (SELECT count(*)::int FROM tax_filing_case_intake_command WHERE tax_filing_case_id=$1) AS commands,
        (SELECT count(*)::int FROM tax_filing_case_guided_intake_command g JOIN tax_filing_case_intake_command c
          ON c.actor_user_id=g.actor_user_id AND c.request_id=g.request_id WHERE c.tax_filing_case_id=$1) AS guided_commands,
        (SELECT count(*)::int FROM tax_filing_case_guided_intake_handoff WHERE tax_filing_case_id=$1) AS handoffs,
        (SELECT count(*)::int FROM audit_event WHERE tax_filing_case_id=$1) AS audits`, [id])).rows[0];
    }

    await t.test('guided capability requires the private local fixture and ordinary Intake stays on its legacy contract', async () => {
      const load = await loadSources(['database/authentication', 'database/staff-access', 'database/tax-filing-cases',
        'database/tax-filing-case-intake', 'database/tax-filing-case-guided-intake',
        'features/client-account/intake-contracts', 'features/client-account/intake-review-model',
        'features/client-account/intake-flow-model', 'features/client-account/residence-states',
        'server/tax-filing-cases/intake-guided'], new Map());
      const { createLocalGuidedIntakeAdapter } = load('server/tax-filing-cases/intake-guided');
      for (const patch of [{ NODE_ENV: 'production' }, { JAMBO_LOCAL_AUTH_ENABLED: 'false' },
        { JAMBO_LOCAL_GUIDED_INTAKE_ENABLED: 'false' }, { CASE_SUPPORT_QUEUE_NOTICE_ENABLED: 'true' },
        { GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED: 'true' }, { CASE_SUPPORT_QUEUE_NOTICE_ENABLED: undefined },
        { BETTER_AUTH_URL: 'https://external.example.test' }]) {
        assert.throws(() => createLocalGuidedIntakeAdapter({ environment: { ...environment, ...patch },
          resolveDocuments: async () => [] }));
      }
      const actor = await person();
      const created = await ordinary(actor, 'create-or-resume', { taxYear: 2026, requestId: randomUUID() });
      assert.equal(created.status, 200);
      const { data: legacy } = await created.json(), id = legacy.intake.taxFilingCaseId;
      const command = saveInput(id, legacy.intake.revision, { ...base, guided: guided() });
      for (const [operation, input] of [['save', command], ['review', { taxFilingCaseId: id }],
        ['send-review', { taxFilingCaseId: id, expectedRevision: legacy.intake.revision,
          reviewToken: 'a'.repeat(64), requestId: randomUUID(), confirmed: true }]]) {
        const observed = runtime.observe(() => ordinary(actor, operation, input));
        const outcome = await observed.done;
        assert.equal(outcome.ok, true, outcome.error?.message);
        assert.equal(outcome.value.status, 400);
        assert.deepEqual(await outcome.value.json(), { code: 'INVALID_REQUEST' });
        assert.deepEqual(observed.queries, []);
      }
      const saved = await api(actor, 'save', command);
      for (const operation of ['read', 'open']) {
        const response = await ordinary(actor, operation, operation === 'read' ? { taxFilingCaseId: id } : { exactTaxFilingCaseId: id });
        assert.equal(response.status, 200);
        const { data } = await response.json();
        assert.deepEqual(data.intake.answers, base);
        assert.equal(data.intake.revision, saved.intake.revision);
        assert.equal(Object.hasOwn(data.intake, 'documentReceipts'), false);
      }
      assert.deepEqual((await read(actor, id)).intake.answers.guided, command.answers.guided);
    });

    await t.test('complete and partial guided answers retain source IDs, hidden rows and authoritative document receipts', async () => {
      const actor = await person(), initial = await newDraft(actor), id = initial.taxFilingCaseId;
      const created = await persisted(id);
      assert.deepEqual(initial.documentReceipts, []);
      assert.deepEqual(created.guided, { tax_filing_case_id: id, guided_answers: null, document_receipts: [] });
      assert.equal(created.commands, 1);
      assert.equal(created.guided_commands, 1);
      const complete = { ...base, guided: guided() };
      const receipt = documentReceipt({ source: { type: 'employer', id: complete.guided.employers[0].id, record: 'w2' } });
      documents.set(documentKey(id, actor.userId), [receipt]);
      const saved = await api(actor, 'save', saveInput(id, initial.revision, complete));
      assert.deepEqual(saved.intake.answers, complete);
      assert.deepEqual(saved.intake.documentReceipts, [receipt]);
      assert.deepEqual((await read(actor, id)).intake, saved.intake);
      const hidden = { ...complete, guided: { ...complete.guided, hasDependents: 'no', wages: 'unsure', business: 'no', has1099Forms: 'unsure' } };
      const next = await api(actor, 'save', saveInput(id, saved.intake.revision, hidden));
      assert.deepEqual(next.intake.answers, hidden);
      assert.deepEqual(next.intake.documentReceipts, [receipt]);
      const reopened = await api(actor, 'open', { exactTaxFilingCaseId: id });
      assert.equal(reopened.kind, 'selected');
      assert.deepEqual(reopened.intake, next.intake);
      const partialActor = await person(), partial = await newDraft(partialActor);
      const incomplete = { ...base, guided: { wages: 'yes', employers: [{ id: randomUUID(), name: '' }],
        dependents: [{ id: randomUUID(), name: '', birthDate: 'unsure', monthsAtHome: 'unsure' }],
        has1099Forms: 'yes', forms1099: [{ id: randomUUID(), businessId: randomUUID() }] } };
      assert.deepEqual((await api(partialActor, 'save', saveInput(partial.taxFilingCaseId, partial.revision, incomplete))).intake.answers,
        incomplete);
      const stored = await persisted(id);
      assert.deepEqual(stored.guided.guided_answers, hidden.guided);
      assert.deepEqual(stored.guided.document_receipts, [receipt]);
    });

    await t.test('explicit local adoption preserves an ordinary draft and never rebuilds missing retained state', async () => {
      const actor = await person(), create = { taxYear: 2026, requestId: randomUUID() };
      const createdResponse = await ordinary(actor, 'create-or-resume', create);
      assert.equal(createdResponse.status, 200);
      const { data: created } = await createdResponse.json(), id = created.intake.taxFilingCaseId;
      const savedResponse = await ordinary(actor, 'save', saveInput(id, created.intake.revision, base));
      assert.equal(savedResponse.status, 200);
      const { data: saved } = await savedResponse.json();
      const before = await persisted(id);
      assert.equal(before.guided, null);
      assert.equal(before.guided_commands, 0);
      const adopt = { taxYear: 2026, requestId: randomUUID() };
      const adopted = await api(actor, 'create-or-resume', adopt);
      assert.deepEqual(adopted.intake.answers, base);
      assert.equal(adopted.intake.revision, saved.intake.revision);
      assert.deepEqual(adopted.intake.documentReceipts, []);
      const current = await persisted(id);
      assert.deepEqual(current.intake, before.intake);
      assert.deepEqual(current.guided, { tax_filing_case_id: id, guided_answers: null, document_receipts: [] });
      assert.equal(current.commands, before.commands + 1);
      assert.equal(current.guided_commands, 1);
      assert.deepEqual(await api(actor, 'create-or-resume', adopt), adopted);
      assert.deepEqual(await persisted(id), current);
      const command = saveInput(id, adopted.intake.revision, { ...base, guided: guided() });
      const reviewed = await api(actor, 'save', command);
      assert.deepEqual(await api(actor, 'save', command), reviewed);
      const afterSave = await persisted(id);
      assert.deepEqual(await api(actor, 'create-or-resume', adopt), adopted);
      assert.deepEqual(await persisted(id), afterSave);
      await owner.query('DELETE FROM tax_filing_case_guided_intake WHERE tax_filing_case_id=$1', [id]);
      const damaged = await persisted(id);
      await api(actor, 'read', { taxFilingCaseId: id }, 503);
      await api(actor, 'create-or-resume', { taxYear: 2026, requestId: randomUUID() }, 503);
      await api(actor, 'save', saveInput(id, reviewed.intake.revision, base), 503);
      assert.deepEqual(await persisted(id), damaged);
    });

    await t.test('canonical guided retries preserve frozen answers and documents after later saves and legacy omitted-guided edits', async () => {
      const actor = await person(), initial = await newDraft(actor), id = initial.taxFilingCaseId;
      const value = { ...base, guided: guided() }, firstDocument = documentReceipt();
      documents.set(documentKey(id, actor.userId), [firstDocument]);
      const command = saveInput(id, initial.revision, value);
      const first = await api(actor, 'save', command);
      const secondDocument = documentReceipt();
      secondDocument.receipt.documentId = 'c'.repeat(64);
      secondDocument.receipt.sha256 = 'd'.repeat(64);
      documents.set(documentKey(id, actor.userId), [firstDocument, secondDocument]);
      const later = await api(actor, 'save', saveInput(id, first.intake.revision, { ...value,
        guided: { ...value.guided, homeCosts: 'unsure' } }));
      assert.deepEqual(later.intake.documentReceipts, [firstDocument, secondDocument]);
      function reverseKeys(value) {
        if (Array.isArray(value)) return value.map(reverseKeys);
        return value && typeof value === 'object'
          ? Object.fromEntries(Object.entries(value).reverse().map(([key, entry]) => [key, reverseKeys(entry)])) : value;
      }
      const beforeReplay = await persisted(id);
      assert.deepEqual(await api(actor, 'save', reverseKeys(command)), first);
      assert.deepEqual(await api(actor, 'save', { ...command, answers: { ...value,
        guided: { ...value.guided, homeCosts: 'no' } } }, 409), { code: 'REQUEST_KEY_REUSED' });
      assert.deepEqual(await persisted(id), beforeReplay);
      const legacy = await api(actor, 'save', saveInput(id, later.intake.revision, { ...base, residenceState: 'DC' }));
      assert.deepEqual(legacy.intake.answers.guided, later.intake.answers.guided);
      assert.deepEqual(legacy.intake.documentReceipts, [firstDocument, secondDocument]);
      assert.deepEqual((await read(actor, id)).intake, legacy.intake);
    });

    await t.test('concurrent guided edits at one revision produce one durable winner', async () => {
      const actor = await person(), initial = await newDraft(actor), id = initial.taxFilingCaseId;
      const before = await persisted(id);
      const commands = ['yes', 'unsure'].map(wages => saveInput(id, initial.revision, { ...base, guided: { wages } }));
      const attempts = await Promise.all(commands.map(input => runtime.guidedIntakeHandler(request(actor, 'save', input))));
      assert.deepEqual(attempts.map(response => response.status).sort(), [200, 409]);
      const winner = await attempts.find(response => response.status === 200).json();
      assert.deepEqual((await read(actor, id)).intake, winner.data.intake);
      const stored = await persisted(id);
      assert.equal(stored.intake.revision, initial.revision + 1);
      assert.equal(stored.commands, before.commands + 1);
      assert.equal(stored.guided_commands, before.guided_commands + 1);
    });

    await t.test('invalid guided facts, oversized bytes and forged client receipts cannot write', async () => {
      const actor = await person(), initial = await newDraft(actor), id = initial.taxFilingCaseId;
      const valid = guided(), original = await persisted(id);
      const invalid = [
        { ...valid, wages: 'maybe' }, { ...valid, unknownAnswer: 'forged' },
        { ...valid, dependents: [{ ...valid.dependents[0], birthDate: '2026-02-30' }] },
        { ...valid, dependents: [{ ...valid.dependents[0], monthsAtHome: 13 }] },
        { ...valid, employers: [valid.employers[0], valid.employers[0]] },
        { ...valid, employers: Array.from({ length: 21 }, () => ({ id: randomUUID(), name: '' })) },
      ];
      for (const value of invalid) await api(actor, 'save', saveInput(id, initial.revision, { ...base, guided: value }), 400);
      const command = saveInput(id, initial.revision, { ...base, guided: valid });
      await api(actor, 'save', { ...command, documentReceipts: [documentReceipt()] }, 400);
      await api(actor, 'save', { ...command, answers: { ...command.answers, documentReceipts: [documentReceipt()] } }, 400);
      const oversized = JSON.stringify({ operation: 'save', input: command, padding: 'é'.repeat(131_073) });
      assert.ok(Buffer.byteLength(oversized) > 262_144);
      await api(actor, 'save', {}, 400, oversized);
      assert.deepEqual(await persisted(id), original);
      const bounded = { ...base, dependentCount: 99, guided: {
        hasDependents: 'yes', dependents: Array.from({ length: 99 }, () => ({ id: randomUUID(), name: 'é'.repeat(120) })),
        wages: 'yes', employers: Array.from({ length: 20 }, () => ({ id: randomUUID(), name: 'Synthetic Employer' })),
      } };
      assert.ok(Buffer.byteLength(JSON.stringify(saveInput(id, initial.revision, bounded))) > 2048);
      assert.deepEqual((await api(actor, 'save', saveInput(id, initial.revision, bounded))).intake.answers, bounded);
    });

    await t.test('guided read, save and saved retries require current client authority and native session', async () => {
      const [actor, unrelated] = await Promise.all([person(), person()]);
      const initial = await newDraft(actor), id = initial.taxFilingCaseId;
      const command = saveInput(id, initial.revision, { ...base, guided: guided() });
      await api(actor, 'save', command);
      const before = await persisted(id);
      await api(unrelated, 'read', { taxFilingCaseId: id }, 403);
      await api(unrelated, 'save', command, 403);
      assert.equal((await runtime.native('revoke-session', actor)).status, 200);
      await api(actor, 'read', { taxFilingCaseId: id }, 401);
      await api(actor, 'save', command, 401);
      assert.deepEqual(await persisted(id), before);
    });

    await t.test('a failed audit or guided command write rolls back answers, documents and core receipts atomically', async () => {
      const creating = await person(), create = { taxYear: 2026, requestId: randomUUID() };
      for (const table of ['audit_event', 'tax_filing_case_guided_intake_command']) {
        await owner.query(`ALTER TABLE ${table} ADD CONSTRAINT guided_test_create_failure
          CHECK(request_id <> '${create.requestId}'::uuid)`);
        try {
          await api(creating, 'create-or-resume', create, 503);
          const counts = (await owner.query(`SELECT
            (SELECT count(*)::int FROM tax_filing_case WHERE created_by_user_id=$1) AS cases,
            (SELECT count(*)::int FROM tax_filing_case_intake_command WHERE actor_user_id=$1) AS commands,
            (SELECT count(*)::int FROM tax_filing_case_guided_intake_command WHERE actor_user_id=$1) AS guided_commands,
            (SELECT count(*)::int FROM audit_event WHERE actor_user_id=$1) AS audits`, [creating.userId])).rows[0];
          assert.deepEqual(counts, { cases: 0, commands: 0, guided_commands: 0, audits: 0 });
        } finally {
          await owner.query(`ALTER TABLE ${table} DROP CONSTRAINT guided_test_create_failure`);
        }
      }
      const created = await api(creating, 'create-or-resume', create);
      const createdState = await persisted(created.intake.taxFilingCaseId);
      assert.deepEqual(await api(creating, 'create-or-resume', create), created);
      assert.deepEqual(await persisted(created.intake.taxFilingCaseId), createdState);
      const actor = await person(), initial = await newDraft(actor), id = initial.taxFilingCaseId;
      const command = saveInput(id, initial.revision, { ...base, guided: guided() });
      documents.set(documentKey(id, actor.userId), [documentReceipt()]);
      const before = await persisted(id);
      for (const table of ['audit_event', 'tax_filing_case_guided_intake_command']) {
        await owner.query(`ALTER TABLE ${table} ADD CONSTRAINT guided_test_receipt_failure
          CHECK(request_id <> '${command.requestId}'::uuid)`);
        try {
          await api(actor, 'save', command, 503);
          assert.deepEqual(await persisted(id), before);
        } finally {
          await owner.query(`ALTER TABLE ${table} DROP CONSTRAINT guided_test_receipt_failure`);
        }
      }
      const saved = await api(actor, 'save', command);
      assert.equal(saved.intake.revision, initial.revision + 1);
      assert.equal((await persisted(id)).commands, before.commands + 1);
      assert.equal((await persisted(id)).guided_commands, before.guided_commands + 1);
      assert.equal((await persisted(id)).audits, before.audits + 1);
    });

    await t.test('review uses current trusted files and gates, and a confirmed local handoff leaves the case in DRAFT', async () => {
      const actor = await person(), initial = await newDraft(actor), id = initial.taxFilingCaseId;
      const answers = { ...base, guided: guided() }, file = documentReceipt();
      documents.set(documentKey(id, actor.userId), [file]);
      const saved = await api(actor, 'save', saveInput(id, initial.revision, answers));
      const before = await persisted(id);
      const snapshot = await review(actor, id);
      assert.deepEqual(snapshot.answers, answers);
      assert.deepEqual(snapshot.files, [file]);
      assert.deepEqual(snapshot.gates, gateIds.map(id => ({ id, status: 'ready' })));
      assert.equal(snapshot.revision, saved.intake.revision);
      assert.equal(snapshot.confirmation, null);
      assert.deepEqual(await persisted(id), before);
      const command = sendInput(snapshot);
      assert.deepEqual(await api(actor, 'send-review', { ...command, confirmed: false }, 400), { code: 'INVALID_REQUEST' });
      const sent = await api(actor, 'send-review', command);
      assert.deepEqual(sent.confirmation, { id: sent.confirmation.id, requestId: command.requestId,
        taxFilingCaseId: id, revision: snapshot.revision, reviewToken: snapshot.reviewToken,
        sentAt: sent.confirmation.sentAt, mode: 'local-rehearsal', caseStatus: 'DRAFT' });
      assert.ok(Number.isFinite(Date.parse(sent.confirmation.sentAt)));
      assert.deepEqual(await api(actor, 'send-review', command), sent);
      const { rows: handoffs } = await owner.query(`SELECT actor_user_id AS "actorId",actor_session_id AS "sessionId",
        snapshot FROM tax_filing_case_guided_intake_handoff WHERE tax_filing_case_id=$1`, [id]);
      const expectedSnapshot = { ...snapshot };
      delete expectedSnapshot.viewerUserId;
      delete expectedSnapshot.confirmation;
      assert.deepEqual(handoffs, [{ actorId: actor.userId, sessionId: actor.sessionId, snapshot: expectedSnapshot }]);
      assert.equal((await owner.query('SELECT workflow_state FROM tax_filing_case WHERE id=$1', [id])).rows[0].workflow_state, 'DRAFT');
      assert.deepEqual((await review(actor, id)).confirmation, sent.confirmation);
      assert.equal((await persisted(id)).handoffs, 1);
      assert.equal((await persisted(id)).audits, before.audits);
    });

    await t.test('explicit dependent uncertainty can be handed off for review while Yes still requires a count', async () => {
      const actor = await person(), initial = await newDraft(actor), id = initial.taxFilingCaseId;
      const answers = { ...base, dependentCount: null, guided: { hasDependents: 'unsure' } };
      const file = documentReceipt(), questions = [{ id: 'dependents', code: 'dependents' }];
      documents.set(documentKey(id, actor.userId), [file]);
      reviewFacts.set(documentKey(id, actor.userId), { ...readyFacts([file]), questions });
      const saved = await api(actor, 'save', saveInput(id, initial.revision, answers));
      assert.deepEqual(saved.intake.answers, answers);
      const snapshot = await review(actor, id);
      assert.deepEqual(snapshot.questions, questions);
      assert.deepEqual(snapshot.gates, gateIds.map(id => ({ id, status: 'ready' })));
      assert.deepEqual(snapshot.files, [file]);
      const command = sendInput(snapshot), sent = await api(actor, 'send-review', command);
      assert.deepEqual(await api(actor, 'send-review', command), sent);
      const stored = (await owner.query(`SELECT snapshot FROM tax_filing_case_guided_intake_handoff WHERE id=$1`,
        [sent.confirmation.id])).rows[0].snapshot;
      assert.equal(stored.answers.dependentCount, null);
      assert.equal(stored.answers.guided.hasDependents, 'unsure');
      assert.deepEqual(stored.questions, questions);
      assert.equal((await persisted(id)).handoffs, 1);
      assert.equal((await owner.query('SELECT workflow_state FROM tax_filing_case WHERE id=$1', [id])).rows[0].workflow_state, 'DRAFT');

      const incompleteYes = { ...answers, guided: { hasDependents: 'yes' } };
      await api(actor, 'save', saveInput(id, saved.intake.revision, incompleteYes));
      const yesReview = await review(actor, id), before = await persisted(id);
      assert.equal(yesReview.answers.dependentCount, null);
      assert.ok(yesReview.gates.every(gate => gate.status === 'ready'));
      assert.deepEqual(await api(actor, 'send-review', sendInput(yesReview), 409), { code: 'INTAKE_CHANGED' });
      assert.deepEqual(await persisted(id), before);
      assert.deepEqual(await api(actor, 'send-review', command), sent);
    });

    await t.test('each unresolved gate and a missing required file deny send without a handoff', async () => {
      const actor = await person(), initial = await newDraft(actor), id = initial.taxFilingCaseId;
      const file = documentReceipt();
      documents.set(documentKey(id, actor.userId), [file]);
      await api(actor, 'save', saveInput(id, initial.revision, { ...base, guided: guided() }));
      const before = await persisted(id);
      for (const gateId of gateIds) {
        const facts = readyFacts([file]);
        facts.gates.find(gate => gate.id === gateId).status = gateId === 'consent' ? 'pending' : 'blocked';
        reviewFacts.set(documentKey(id, actor.userId), facts);
        const blocked = await review(actor, id);
        assert.equal(blocked.gates.find(gate => gate.id === gateId).status, gateId === 'consent' ? 'pending' : 'blocked');
        assert.deepEqual(await api(actor, 'send-review', sendInput(blocked), 409), { code: 'INTAKE_CHANGED' });
      }
      reviewFacts.delete(documentKey(id, actor.userId));
      documents.set(documentKey(id, actor.userId), []);
      const missing = await review(actor, id);
      assert.equal(missing.requirements[0].status, 'missing');
      assert.deepEqual(missing.files, []);
      assert.deepEqual(await api(actor, 'send-review', sendInput(missing), 409), { code: 'INTAKE_CHANGED' });
      assert.deepEqual(await persisted(id), before);
    });

    await t.test('review tokens become stale after answers, files or gates change and old confirmations retain their exact snapshot', async () => {
      const actor = await person(), initial = await newDraft(actor), id = initial.taxFilingCaseId;
      const firstFile = documentReceipt(), answers = { ...base, guided: guided() };
      documents.set(documentKey(id, actor.userId), [firstFile]);
      await api(actor, 'save', saveInput(id, initial.revision, answers));
      const original = await review(actor, id), originalCommand = sendInput(original);
      const originalSent = await api(actor, 'send-review', originalCommand);
      await api(actor, 'save', saveInput(id, original.revision, { ...answers, residenceState: 'DC' }));
      assert.deepEqual(await api(actor, 'send-review', { ...originalCommand, requestId: randomUUID() }, 409), { code: 'INTAKE_CHANGED' });
      assert.deepEqual(await api(actor, 'send-review', originalCommand), originalSent);
      const changedAnswers = await review(actor, id);
      assert.notEqual(changedAnswers.reviewToken, original.reviewToken);
      documents.set(documentKey(id, actor.userId), [firstFile, documentReceipt()]);
      assert.deepEqual(await api(actor, 'send-review', sendInput(changedAnswers), 409), { code: 'INTAKE_CHANGED' });
      const changedFiles = await review(actor, id);
      assert.notEqual(changedFiles.reviewToken, changedAnswers.reviewToken);
      const pendingFacts = readyFacts(changedFiles.files);
      pendingFacts.gates[0].status = 'pending';
      reviewFacts.set(documentKey(id, actor.userId), pendingFacts);
      assert.deepEqual(await api(actor, 'send-review', sendInput(changedFiles), 409), { code: 'INTAKE_CHANGED' });
      const changedGates = await review(actor, id);
      assert.notEqual(changedGates.reviewToken, changedFiles.reviewToken);
      reviewFacts.delete(documentKey(id, actor.userId));
      const fresh = await review(actor, id), freshSent = await api(actor, 'send-review', sendInput(fresh));
      assert.notEqual(freshSent.confirmation.id, originalSent.confirmation.id);
      assert.deepEqual(await api(actor, 'send-review', originalCommand), originalSent);
      assert.deepEqual((await review(actor, id)).confirmation, freshSent.confirmation);
      const { rows } = await owner.query(`SELECT snapshot FROM tax_filing_case_guided_intake_handoff
        WHERE tax_filing_case_id=$1 ORDER BY created_at,id`, [id]);
      assert.equal(rows.length, 2);
      assert.deepEqual(rows[0].snapshot.answers, original.answers);
      assert.deepEqual(rows[0].snapshot.files, original.files);
      assert.deepEqual(rows[1].snapshot.answers, fresh.answers);
      assert.deepEqual(rows[1].snapshot.files, fresh.files);
      assert.equal((await owner.query('SELECT workflow_state FROM tax_filing_case WHERE id=$1', [id])).rows[0].workflow_state, 'DRAFT');
    });

    await t.test('review and send require current own-case access before returning saved confirmation', async () => {
      const [actor, unrelated] = await Promise.all([person(), person()]);
      const initial = await newDraft(actor), id = initial.taxFilingCaseId;
      documents.set(documentKey(id, actor.userId), [documentReceipt()]);
      await api(actor, 'save', saveInput(id, initial.revision, { ...base, guided: guided() }));
      const command = sendInput(await review(actor, id));
      await api(actor, 'send-review', command);
      const before = await persisted(id);
      await api(unrelated, 'review', { taxFilingCaseId: id }, 403);
      await api(unrelated, 'send-review', command, 403);
      assert.equal((await runtime.native('revoke-session', actor)).status, 200);
      await api(actor, 'review', { taxFilingCaseId: id }, 401);
      await api(actor, 'send-review', command, 401);
      assert.deepEqual(await persisted(id), before);
    });

    await t.test('failed handoff persistence leaves the case and confirmation unchanged and an exact retry succeeds', async () => {
      const actor = await person(), initial = await newDraft(actor), id = initial.taxFilingCaseId;
      documents.set(documentKey(id, actor.userId), [documentReceipt()]);
      await api(actor, 'save', saveInput(id, initial.revision, { ...base, guided: guided() }));
      const snapshot = await review(actor, id), command = sendInput(snapshot), before = await persisted(id);
      await owner.query(`ALTER TABLE tax_filing_case_guided_intake_handoff ADD CONSTRAINT guided_test_handoff_failure
        CHECK(request_id <> '${command.requestId}'::uuid)`);
      try {
        await api(actor, 'send-review', command, 503);
        assert.deepEqual(await persisted(id), before);
        assert.equal((await review(actor, id)).confirmation, null);
      } finally {
        await owner.query('ALTER TABLE tax_filing_case_guided_intake_handoff DROP CONSTRAINT guided_test_handoff_failure');
      }
      const sent = await api(actor, 'send-review', command);
      assert.equal(sent.confirmation.reviewToken, snapshot.reviewToken);
      assert.deepEqual(await api(actor, 'send-review', command), sent);
      assert.equal((await persisted(id)).handoffs, before.handoffs + 1);
      assert.equal((await persisted(id)).commands, before.commands);
      assert.equal((await owner.query('SELECT workflow_state FROM tax_filing_case WHERE id=$1', [id])).rows[0].workflow_state, 'DRAFT');
    });
    await t.test('a bounded large review persists when PostgreSQL JSONB formatting exceeds the transport byte count', async () => {
      const actor = await person(), initial = await newDraft(actor), id = initial.taxFilingCaseId;
      const file = documentReceipt(), answers = { ...base, guided: guided() };
      documents.set(documentKey(id, actor.userId), [file]);
      const saved = await api(actor, 'save', saveInput(id, initial.revision, answers));
      const facts = readyFacts([file]);
      facts.questions = Array.from({ length: 2000 }, (_, index) => ({ id: `question-${index}`, code: '' }));
      const snapshot = { taxFilingCaseId: id, taxYear: 2026, revision: saved.intake.revision,
        answers, files: [file], ...facts };
      const codeBytes = 255_500 - Buffer.byteLength(JSON.stringify(snapshot));
      const codeLength = Math.floor(codeBytes / facts.questions.length), remainder = codeBytes % facts.questions.length;
      assert.ok(codeLength > 0 && codeLength + 1 <= 256);
      facts.questions.forEach((question, index) => { question.code = 'x'.repeat(codeLength + (index < remainder ? 1 : 0)); });
      assert.equal(Buffer.byteLength(JSON.stringify(snapshot)), 255_500);
      reviewFacts.set(documentKey(id, actor.userId), facts);
      const reviewed = await review(actor, id);
      const transportBytes = Buffer.byteLength(JSON.stringify({ data: reviewed }));
      assert.ok(transportBytes + 2048 < 262_144);
      const command = sendInput(reviewed), sent = await api(actor, 'send-review', command);
      const stored = (await owner.query(`SELECT snapshot,octet_length(snapshot::text) AS bytes
        FROM tax_filing_case_guided_intake_handoff WHERE id=$1`, [sent.confirmation.id])).rows[0];
      assert.ok(stored.bytes > 262_144 && stored.bytes <= 524_288, `Stored JSONB uses ${stored.bytes} bytes`);
      assert.deepEqual(stored.snapshot.questions, facts.questions);
      assert.deepEqual(stored.snapshot.files, [file]);
      assert.deepEqual(await api(actor, 'send-review', command), sent);
      assert.equal((await persisted(id)).handoffs, 1);
      assert.equal((await owner.query('SELECT workflow_state FROM tax_filing_case WHERE id=$1', [id])).rows[0].workflow_state, 'DRAFT');
    });
    t.diagnostic(`Owned socket-only guided fixture ${fixture.directory}; synthetic receipt metadata and no provider or mail transport.`);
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
      const grant = await assign(filing, worker);
      const ownRead = runtime.observe(() => runtime.readTaxFilingCaseConversation(client.headers, { taxFilingCaseId: filing.id }));
      const ownResult = await ownRead.done;
      assert.equal(ownResult.ok, true, ownResult.error?.message);
      const own = ownResult.value;
      assert.ok(ownRead.queries.every(({ sql }) => !sql.includes('bounded_support_team')));
      assert.equal(Object.hasOwn(own, 'supportTeam'), false);
      assert.deepEqual(own.permissions, { manageSupport: false, staffReply: null, clientReply: { membershipRevision: 1 } });
      const managedRead = runtime.observe(() => runtime.readTaxFilingCaseConversation(genericManager.headers, { taxFilingCaseId: filing.id }));
      const managedResult = await managedRead.done;
      assert.equal(managedResult.ok, true, managedResult.error?.message);
      const managed = managedResult.value;
      assert.equal(managed.access.kind, 'manager');
      assert.equal(managed.permissions.pickSupportStaff, false);
      assert.deepEqual(managed.supportTeam, await roster(worker, filing));
      const assignedRead = runtime.observe(() => runtime.readTaxFilingCaseConversation(worker.headers, { taxFilingCaseId: filing.id }));
      const assignedResult = await assignedRead.done;
      assert.equal(assignedResult.ok, true, assignedResult.error?.message);
      const assigned = assignedResult.value;
      assert.equal(assigned.permissions.pickSupportStaff, false);
      assert.deepEqual(assigned.supportTeam, managed.supportTeam);
      for (const observed of [managedRead, assignedRead]) {
        const rosterReads = observed.queries.filter(({ sql }) => sql.includes('bounded_support_team'));
        assert.equal(rosterReads.length, 1);
        assert.equal(observed.queries.filter(({ sql }) => /from "tax_filing_case_support_grant"/i.test(sql)).length, 1);
      }
      assert.equal((await runtime.readTaxFilingCaseConversation(founder.headers,
        { taxFilingCaseId: filing.id })).permissions.pickSupportStaff, true);
      await pool.query(`INSERT INTO tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id)
        VALUES($1,$2,$3)`, [filing.id, worker.userId, founder.userId]);
      const dual = await runtime.readTaxFilingCaseConversation(worker.headers, { taxFilingCaseId: filing.id });
      assert.equal(dual.access.kind, 'staff');
      assert.deepEqual(dual.permissions.staffReply, { grantId: grant.grantId });
      assert.deepEqual(dual.permissions.clientReply, { membershipRevision: 1 });
      await revoke(filing, grant);
      for (const status of ['active', 'suspended']) {
        await pool.query('UPDATE staff_access SET status=$2 WHERE user_id=$1', [worker.userId, status]);
        const fallback = await runtime.readTaxFilingCaseConversation(worker.headers, { taxFilingCaseId: filing.id });
        assert.equal(fallback.access.kind, 'client');
        assert.equal(Object.hasOwn(fallback, 'supportTeam'), false);
        assert.deepEqual(fallback.permissions, { manageSupport: false, staffReply: null, clientReply: { membershipRevision: 1 } });
      }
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
      const projected = runtime.observe(() => runtime.readTaxFilingCaseConversation(founder.headers, { taxFilingCaseId: filing.id }));
      const outcome = await projected.done;
      assert.equal(outcome.ok, true, outcome.error?.message);
      const workspace = outcome.value;
      assert.deepEqual(workspace.supportTeam, first);
      assert.equal(projected.queries.filter(({ sql }) => sql.includes('bounded_support_team')).length, 1);
      assert.equal(projected.queries.filter(({ sql }) => /from "tax_filing_case_support_grant"/i.test(sql)).length, 1);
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

    await t.test('quiet message reads bind Staff membership, session and grant before returning an incremental page', async t => {
      const filing = await newCase();
      const target = await person({ staff: true });
      await owner.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,'staff','active')`, [target.userId]);
      const { receipt: grant } = await assign(filing, target);
      const input = { taxFilingCaseId: filing.id, after: '0', grantId: grant.grantId,
        expectedViewerUserId: target.userId, expectedViewerSessionId: target.sessionId };
      const observe = (operation, value) => runtime.observe(() => runtime.caseRoutes.workspace.POST(
        request(target, 'workspace', { operation, input: value }),
      ));
      const initialCounts = await caseCounts(filing.id);
      const readSession = async () => (await owner.query(`SELECT to_jsonb(s) AS session, to_jsonb(p) AS policy
        FROM session s JOIN session_reference r ON r.native_session_id=s.id AND r.user_id=s.user_id
        JOIN sign_in_policy p ON p.sign_in_id=r.sign_in_id AND p.user_id=r.user_id WHERE s.id=$1`, [target.sessionId])).rows;
      const sessionBefore = await readSession();
      assert.equal(sessionBefore.length, 1);
      const baseline = observe('read', { taxFilingCaseId: filing.id, after: '0' });
      const fullResult = await baseline.done;
      // The mounted Staff profile already has this column grant for row locks.
      // Keep the other route cases on their existing read-only membership role.
      await owner.query(`GRANT UPDATE (updated_at) ON staff_workspace_membership TO ${runtimeRole}`);
      t.after(() => owner.query(`REVOKE UPDATE (updated_at) ON staff_workspace_membership FROM ${runtimeRole}`));
      const empty = observe('readNewMessages', input);
      const emptyResult = await empty.done;
      assert.equal(fullResult.value?.status, 200);
      assert.equal(emptyResult.value?.status, 200);
      privateResponse(emptyResult.value);
      const [fullBody, emptyBody] = await Promise.all([fullResult.value.text(), emptyResult.value.text()]);
      assert.deepEqual(JSON.parse(emptyBody), { viewerUserId: target.userId, taxFilingCaseId: filing.id, messages: [], nextAfter: null });
      assert.ok(Buffer.byteLength(emptyBody) < Buffer.byteLength(fullBody));
      assert.equal(empty.queries.filter(query => /^begin\b/i.test(query.sql.trim())).length, 1);
      assert.ok(empty.queries.every(query => !/^(insert|update|delete)\b/i.test(query.sql.trim())));
      const statements = empty.queries.map(query => query.sql.trim());
      const isClockRead = sql => /^with session_clock as materialized/i.test(sql);
      const isGrantPage = sql => /from \(select .*from "tax_filing_case_support_grant".*left join \(select .*from "tax_filing_case_message"/i.test(sql);
      assert.equal(statements.filter(sql => /^select set_config\('lock_timeout'.*set_config\('statement_timeout'/i.test(sql)).length, 1);
      assert.equal(statements.filter(isGrantPage).length, 1);
      assert.equal(statements.filter(isClockRead).length, 3);
      const grantPageIndex = statements.findIndex(isGrantPage);
      assert.ok(statements.slice(0, grantPageIndex).some(isClockRead));
      assert.ok(statements.slice(grantPageIndex + 1).some(isClockRead));
      t.diagnostic(`Empty page: full read ${baseline.queries.length} statements/${Buffer.byteLength(fullBody)} bytes, incremental read ${empty.queries.length} statements/${Buffer.byteLength(emptyBody)} bytes. Disposable route fixture.`);
      assert.deepEqual(await caseCounts(filing.id), initialCounts);
      assert.deepEqual(await readSession(), sessionBefore);

      await runtime.replyAsClient(client.headers, { taxFilingCaseId: filing.id, membershipRevision: 1,
        clientRequestId: randomUUID(), body: 'Synthetic probe match' });
      const page = await conversation(target, 'readNewMessages', input);
      assert.deepEqual(page.messages.map(row => [row.number, row.body]), [['1', 'Synthetic probe match']]);
      assert.equal(page.nextAfter, null);
      assert.deepEqual((await conversation(target, 'readNewMessages', { ...input, after: '1' })).messages, []);
      for (const patch of [{ expectedViewerSessionId: 'wrong-session' }, { expectedViewerUserId: worker.userId },
        { grantId: randomUUID() }, { taxFilingCaseId: randomUUID() }]) {
        assert.deepEqual(await conversation(target, 'readNewMessages', { ...input, ...patch }, 403), { code: 'FORBIDDEN' });
      }
      await conversation(target, 'readNewMessages', { ...input, after: '9223372036854775808' }, 400);
      await owner.query('DELETE FROM staff_workspace_membership WHERE user_id=$1', [target.userId]);
      assert.deepEqual(await conversation(target, 'readNewMessages', input, 403), { code: 'FORBIDDEN' });
      await owner.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,'staff','active')`, [target.userId]);
      const revoking = await owner.connect();
      let pendingRead;
      try {
        await revoking.query('BEGIN');
        await revoking.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.id]);
        pendingRead = observe('readNewMessages', input);
        let blockedByRevocation = false;
        const deadline = Date.now() + 4000;
        while (!blockedByRevocation && Date.now() < deadline) {
          for (const pid of pendingRead.pids) {
            blockedByRevocation ||= (await owner.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked',
              [revoking.processID, pid])).rows[0].blocked;
          }
          if (!blockedByRevocation) await delay(5);
        }
        assert.equal(blockedByRevocation, true);
        await revoking.query(`UPDATE tax_filing_case_support_grant SET revoked_at=clock_timestamp(),
          revoked_by_user_id=$2,revocation_reason='Synthetic probe revocation' WHERE id=$1`, [grant.grantId, founder.userId]);
        await revoking.query('UPDATE tax_filing_case SET revision=revision+1 WHERE id=$1', [filing.id]);
        await revoking.query('COMMIT');
      } catch (error) {
        await revoking.query('ROLLBACK');
        throw error;
      } finally {
        revoking.release();
      }
      const revokedWhileWaiting = await pendingRead.done;
      assert.equal(revokedWhileWaiting.ok, true, revokedWhileWaiting.error?.message);
      assert.equal(revokedWhileWaiting.value.status, 403);
      privateResponse(revokedWhileWaiting.value);
      assert.deepEqual(await revokedWhileWaiting.value.json(), { code: 'FORBIDDEN' });
      assert.deepEqual(await conversation(target, 'readNewMessages', input, 403), { code: 'FORBIDDEN' });
      const { receipt: replacement } = await assign(filing, target);
      assert.deepEqual(await conversation(target, 'readNewMessages', input, 403), { code: 'FORBIDDEN' });
      const replacementInput = { ...input, grantId: replacement.grantId };
      assert.equal((await conversation(target, 'readNewMessages', replacementInput)).messages.length, 1);
      for (let number = 2; number <= 26; number++) {
        await runtime.replyAsClient(client.headers, { taxFilingCaseId: filing.id, membershipRevision: 1,
          clientRequestId: randomUUID(), body: `Synthetic page message ${number}` });
      }
      const firstPage = await conversation(target, 'readNewMessages', replacementInput);
      assert.deepEqual(firstPage.messages.map(row => row.number), Array.from({ length: 25 }, (_, index) => String(index + 1)));
      assert.equal(firstPage.nextAfter, '25');
      const lastPage = await conversation(target, 'readNewMessages', { ...replacementInput, after: firstPage.nextAfter });
      assert.deepEqual(lastPage.messages.map(row => row.number), ['26']);
      assert.equal(lastPage.nextAfter, null);
      for (const checkpoint of ['membership read', 'case lock', 'message page']) {
        await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1",
          [target.sessionId]);
        let crossedDeadline = false;
        const delayed = runtime.observe(() => runtime.caseRoutes.workspace.POST(request(target, 'workspace', {
          operation: 'readNewMessages', input: replacementInput,
        })), async ({ sql }, run) => {
          const result = await run();
          const atCheckpoint = checkpoint === 'membership read'
            ? /^select\b[\s\S]*from "staff_workspace_membership"[\s\S]*for share/i.test(sql.trim())
            : checkpoint === 'case lock' ? /from "tax_filing_case".*for share/i.test(sql) : isGrantPage(sql);
          if (atCheckpoint) {
            await owner.query('SELECT pg_sleep(GREATEST(0, extract(epoch FROM expires_at-clock_timestamp())) + 0.01) FROM session WHERE id=$1',
              [target.sessionId]);
            crossedDeadline = true;
          }
          return result;
        });
        const expired = await delayed.done;
        assert.equal(expired.ok, true, expired.error?.message);
        assert.equal(crossedDeadline, true, checkpoint);
        assert.equal(expired.value.status, 401);
        if (checkpoint === 'membership read') {
          assert.ok(delayed.queries.every(({ sql }) => !/^select\b.*from "tax_filing_case".*for share/i.test(sql.trim())),
            'Membership wait expiry must deny before the later Case lock');
        }
        privateResponse(expired.value);
        assert.deepEqual(await expired.value.json(), { code: 'UNAUTHORIZED' });
      }
      await owner.query('DELETE FROM session WHERE id=$1', [target.sessionId]);
      assert.deepEqual(await conversation(target, 'readNewMessages', replacementInput, 401), { code: 'UNAUTHORIZED' });
    });

    await t.test('Staff reads use one resource transaction and deny expiry at both read checkpoints', async () => {
      for (const resource of ['inbox', 'workspace']) {
        for (const checkpoint of ['case lock', 'result read']) {
          const filing = await newCase();
          const payload = resource === 'inbox' ? { scope: 'staff' }
            : { operation: 'read', input: { taxFilingCaseId: filing.id } };
          const target = await person({ staff: true });
          await assign(filing, target);
          const read = () => runtime.caseRoutes[resource].POST(request(target, resource, payload));
          const observed = runtime.observe(read);
          const success = await observed.done;
          assert.equal(success.ok, true, success.error?.message);
          assert.equal(success.value.status, 200);
          assert.equal((await success.value.json()).viewerUserId, target.userId);
          const statements = observed.queries.map(query => query.sql.trim());
          assert.equal(statements.filter(sql => /^begin\b/i.test(sql)).length, 1);
          assert.equal(statements.filter(sql => /^select\b.*\bfrom "session".*\bwhere "session"\."token"/i.test(sql)).length, 1);
          const clockRead = /^with session_clock as materialized/i;
          assert.equal(statements.filter(sql => /^with resource_native_session as materialized/i.test(sql)).length, 1);
          assert.equal(statements.filter(sql => clockRead.test(sql)).length, 2);

          // Set the deadline before starting the transaction. Delay the exact
          // Case statement under observation so elapsed time crosses it.
          await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1",
            [target.sessionId]);
          let held = false, clockReads = 0;
          const delayed = runtime.observe(read, async ({ sql }, run) => {
            if (clockRead.test(sql.trim())) clockReads++;
            const checkpointReached = checkpoint === 'case lock'
              ? /from "tax_filing_case".*for share/i.test(sql)
              : clockReads === 2 && clockRead.test(sql.trim());
            if (!held && checkpointReached && checkpoint === 'result read') {
              held = true;
              await owner.query('SELECT pg_sleep(GREATEST(0, extract(epoch FROM expires_at-clock_timestamp())) + 0.01) FROM session WHERE id=$1',
                [target.sessionId]);
            }
            const result = await run();
            if (!held && checkpointReached) {
              held = true;
              await owner.query('SELECT pg_sleep(GREATEST(0, extract(epoch FROM expires_at-clock_timestamp())) + 0.01) FROM session WHERE id=$1',
                [target.sessionId]);
            }
            return result;
          });
          const expired = await delayed.done;
          assert.equal(expired.ok, true, expired.error?.message);
          assert.equal(held, true, `${resource} reached the ${checkpoint} (HTTP ${expired.value.status})`);
          assert.equal(expired.value.status, 401);
          privateResponse(expired.value);
          assert.deepEqual(await expired.value.json(), { code: 'UNAUTHORIZED' });
        }
      }
    });

    await t.test('Staff inbox rechecks the assignment after waiting for its ordered case locks', async () => {
      const filing = await newCase();
      const target = await person({ staff: true });
      const { receipt: grant } = await assign(filing, target);
      assert.equal((await api(target, 'inbox', { scope: 'staff' })).taxFilingCases[0].id, filing.id);
      const revoking = await owner.connect();
      let pending;
      try {
        await revoking.query('BEGIN');
        await revoking.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.id]);
        pending = runtime.observe(() => runtime.caseRoutes.inbox.POST(request(target, 'inbox', { scope: 'staff' })));
        const deadline = Date.now() + 2_000;
        let blocked = false;
        while (!blocked && Date.now() < deadline) {
          for (const pid of pending.pids) {
            const result = await owner.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [revoking.processID, pid]);
            blocked ||= result.rows[0].blocked;
          }
          if (!blocked) await delay(5);
        }
        assert.equal(blocked, true);
        await revoking.query(`UPDATE tax_filing_case_support_grant SET revoked_at=clock_timestamp(),
          revoked_by_user_id=$2, revocation_reason='Synthetic inbox permission race' WHERE id=$1`,
        [grant.grantId, founder.userId]);
        await revoking.query('COMMIT');
        const read = await pending.done;
        assert.equal(read.ok, true, read.error?.message);
        assert.equal(read.value.status, 409);
        privateResponse(read.value);
        assert.deepEqual(await read.value.json(), { code: 'CONFLICT' });
        assert.deepEqual((await api(target, 'inbox', { scope: 'staff' })).taxFilingCases, []);
      } finally {
        try { await revoking.query('ROLLBACK'); } finally { revoking.release(); }
        await pending?.done;
      }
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

    function fixture({ result = { saved: true }, policy, operation, lockStaffReadAccess, environment = 'production' } = {}) {
      const calls = [], traces = [];
      const dependencies = {
        'server-only': {},
        'better-auth/api': { isAPIError },
        './request': requestModule.exports,
        '../authentication/database-trace': { async traceAuthRequest(operation, work, timing) {
          const trace = { operation, timing, workCalls: 0, response: null };
          traces.push(trace);
          trace.workCalls += 1;
          trace.response = await work();
          return trace.response;
        } },
        './conversation-operations': { createCaseConversationOperations(headers, requestPolicy) {
          calls.push({ type: 'port', cookie: headers.get('cookie'), policy: requestPolicy });
          return Object.fromEntries(['read', 'readNewMessages', 'team', 'staff', 'reply', 'assign', 'revoke'].map((name) => [name, async (input, signal) => {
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
        'setTimeout', 'clearTimeout', 'process', 'performance', compiled)(compiledModule, compiledModule.exports, load,
        Response, Headers, TextDecoder, Uint8Array, setTimeout, clearTimeout,
        Object.freeze({ env: Object.freeze({ NODE_ENV: environment }) }), globalThis.performance);
      const create = compiledModule.exports.createCaseConversationRequestHandler;
      const handle = create({ origin, async assertResourceAccess(headers) {
        calls.push({ type: 'policy', cookie: headers.get('cookie') });
        if (policy) await policy(headers);
      }, lockStaffReadAccess });
      return { calls, traces, handle, create };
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

    test('the quiet operation requires the mounted Staff read guard and never enters the write policy', async () => {
      const body = { operation: 'readNewMessages', input: { ...defaultInput, after: '0' } };
      const withoutGuard = fixture({ environment: 'development' });
      assert.equal((await withoutGuard.handle(request({ body }))).status, 403);
      assert.deepEqual(withoutGuard.calls, []);
      assert.deepEqual(withoutGuard.traces, []);
      const lockStaffReadAccess = async () => async () => {};
      const guarded = fixture({ lockStaffReadAccess, environment: 'development' });
      const response = await guarded.handle(request({ body }));
      assertPrivate(response);
      assert.equal(response.status, 200);
      assert.deepEqual(guarded.calls.map(call => call.type), ['port', 'operation']);
      assert.equal(guarded.calls[0].policy.lockStaffReadAccess, lockStaffReadAccess);
      assert.equal(guarded.calls[1].name, 'readNewMessages');
      assert.deepEqual(guarded.traces, []);
      const full = fixture({ lockStaffReadAccess, environment: 'development' });
      const req = request(), result = await full.handle(req);
      assertPrivate(result);
      assert.equal(result.status, 200);
      assert.deepEqual(full.calls.map(call => call.type), ['port', 'operation']);
      assert.equal(full.calls[0].policy.lockStaffReadAccess, lockStaffReadAccess);
      assert.deepEqual(full.calls[1].input, defaultInput);
      assert.equal(full.calls[1].signal, req.signal);
      assert.equal(req.bodyUsed, true);
      assert.equal(full.traces.length, 1);
      assert.equal(full.traces[0].operation, 'staff_conversation');
      assert.equal(full.traces[0].workCalls, 1);
      assert.equal(full.traces[0].response, result);
    });

    test('workspace dispatcher requires an explicit exact origin and resource policy', () => {
      const { create } = fixture();
      for (const value of [origin + '/', origin + '/path', 'file:///tmp', origin + '?test=1']) {
        assert.throws(() => create({ origin: value, assertResourceAccess: async () => {} }));
      }
      assert.throws(() => create({ origin }));
    });

    test('all six methods use guarded headers and policy before constructing or calling services', async () => {
      for (const environment of ['production', 'development']) for (const operation of ['read', 'team', 'staff', 'reply', 'assign', 'revoke']) {
        const f = fixture({ result: { operation }, environment });
        const entered = globalThis.performance.now();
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
        assert.equal(req.bodyUsed, true);
        const traced = environment === 'development' && operation === 'read';
        assert.equal(f.traces.length, traced ? 1 : 0);
        if (traced) {
          const trace = f.traces[0];
          assert.equal(trace.operation, 'staff_conversation');
          assert.deepEqual(Object.keys(trace.timing), ['enteredAt']);
          assert.ok(Number.isFinite(trace.timing.enteredAt));
          assert.ok(trace.timing.enteredAt >= entered && trace.timing.enteredAt <= globalThis.performance.now());
          assert.equal(trace.workCalls, 1);
          assert.equal(trace.response, result);
        }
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
        const f = fixture({ environment: 'development' }); const result = await f.handle(request(attempt));
        assert.equal(result.status, 403);
        assert.deepEqual(f.calls, []); assert.deepEqual(f.traces, []);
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
        const f = fixture({ environment: 'development' }); const result = await f.handle(request(attempt));
        assert.equal(result.status, status); assert.deepEqual(f.calls, []); assert.deepEqual(f.traces, []); assertPrivate(result);
      }
    });

    test('unknown operations, unexpected authority envelopes and malformed UTF8/JSON never call policy or services', async () => {
      const bodies = [null, [], {}, { operation: 'unknown', input: defaultInput },
        { operation: 'read', input: [] }, { operation: 'read', input: null },
        { operation: 'read', input: defaultInput, actorUserId: 'forged-founder' },
        '{invalid private text', new Uint8Array([0xc3, 0x28])];
      for (const body of bodies) {
        const f = fixture({ environment: 'development' }); const result = await f.handle(request({ body }));
        assert.equal(result.status, 400); assert.deepEqual(f.calls, []); assert.deepEqual(f.traces, []); assertPrivate(result);
      }
    });

    test('declared and actual excessive bodies are bounded before service dispatch', async () => {
      for (const length of ['-1', 'invalid', '999999999999999999999999999']) {
        const f = fixture({ environment: 'development' }); const result = await f.handle(request({ headers: { 'content-length': length } }));
        assert.equal(result.status, 413); assert.deepEqual(f.calls, []); assert.deepEqual(f.traces, []);
      }
      // No Content-Length: the streamed byte count must independently enforce limits.
      const f = fixture({ environment: 'development' });
      const result = await f.handle(request({ body: { operation: 'reply', input: { body: 'é'.repeat(250_000) } } }));
      assert.equal(result.status, 400); assert.deepEqual(f.calls, []); assert.deepEqual(f.traces, []); assertPrivate(result);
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
        const f = fixture({ environment: 'development', policy: async () => { throw new APIError(nativeStatus, {
          code: 'PRIVATE_NATIVE_DETAIL', message: 'private credentials SQL',
        }); } });
        const result = await f.handle(request());
        assert.equal(result.status, status);
        assert.deepEqual(f.calls.map((call) => call.type), ['policy']);
        assert.deepEqual(f.traces, []);
        const text = await result.text();
        assert.ok(!text.includes('PRIVATE') && !text.includes('credentials') && !text.includes('SQL'));
        assertPrivate(result);
      }
    });

    test('service failures never disclose native or unexpected exception text', async () => {
      for (const thrown of [new Error('private stack and SQL'), new APIError('FORBIDDEN', {
        code: 'PRIVATE_NATIVE_DETAIL', message: 'private credentials SQL',
      })]) {
        const f = fixture({ environment: 'development', operation: async () => { throw thrown; } });
        const result = await f.handle(request());
        assert.equal(result.status, isAPIError(thrown) ? 403 : 500);
        assert.equal(f.traces.length, 1);
        assert.equal(f.traces[0].operation, 'staff_conversation');
        assert.equal(f.traces[0].workCalls, 1);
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
    function fixture({ service, expireBody = false } = {}) {
      const calls = [];
      const timers = [];
      const lockStaffReadAccess = async () => async () => {};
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
        if (name === './case-lists') return { async listStaffTaxFilingCases(headers, input, lockAccess) {
          calls.push({ edge: 'service', cookie: headers.get('cookie'), input, lockAccess });
          if (service) return service(input, lockAccess);
          return { viewerUserId: 'server-viewer', taxFilingCases: [{ id: 'synthetic-case', taxYear: 2026, revision: 2,
            workflowState: 'DRAFT', createdAt: '2026-11-08T01:00:00.000001Z' }], nextCursor: null };
        } };
        assert.fail(`Unexpected list handler dependency ${name}`);
      });
      const options = { origin, lockStaffReadAccess };
      return { calls, timers, lockStaffReadAccess, options, create: facade.createCaseListRequestHandler,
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

    test('list factory requires exact origin and a locked Staff read guard', () => {
      const { create, options } = fixture();
      for (const input of [undefined, null, 'not-a-function']) {
        assert.throws(() => create({ ...options, lockStaffReadAccess: input }));
      }
      for (const invalid of [origin + '/', origin + '/path', 'file:///tmp', origin + '?role=founder']) {
        assert.throws(() => create({ ...options, origin: invalid }));
      }
    });

    test('both internal list scopes use the authorized transaction viewer and bounded cursor inputs', async () => {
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
        assert.deepEqual(f.calls.map(call => call.edge), ['service']);
        assert.ok(f.calls.every(call => call.cookie === 'native-session=opaque'));
        assert.deepEqual(f.calls.at(-1).input, { scope, cursor, limit: 25 });
        assert.equal(f.calls.at(-1).lockAccess, f.lockStaffReadAccess);
        assert.doesNotMatch(JSON.stringify(value), /opaque|private-session/);
        privateResponse(response);
      }
    });

    test('later factory option mutation cannot switch the Staff read guard', async () => {
      const f = fixture();
      f.options.lockStaffReadAccess = async () => assert.fail('guard replaced');
      assert.equal((await f.handle(request())).status, 200);
      assert.equal(f.calls.at(-1).lockAccess, f.lockStaffReadAccess);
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

    test('list-service authorization and request failures expose only fixed safe errors', async () => {
      for (const [error, status, code] of [
        [new APIError('BAD_REQUEST', { code: 'PRIVATE_INPUT' }), 400, 'INVALID_REQUEST'],
        [new APIError('UNAUTHORIZED', { code: 'PRIVATE_NATIVE' }), 401, 'UNAUTHORIZED'],
        [new APIError('FORBIDDEN', { message: 'private eligibility or grants' }), 403, 'FORBIDDEN'],
        [new APIError('CONFLICT', { code: 'PRIVATE_CURSOR' }), 409, 'CONFLICT'],
        [new APIError('TOO_MANY_REQUESTS', { code: 'PRIVATE_LIMITER' }), 429, 'INVALID_REQUEST'],
        [new Error('private SQL and credentials'), 500, 'UNAVAILABLE'],
      ]) {
        const f = fixture({ service: async () => { throw error; } });
        const response = await f.handle(request());
        assert.equal(response.status, status);
        assert.deepEqual(await response.json(), { code });
        assert.equal(f.calls.length, 1);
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
      const state = { imports: [], delivered: [], calls: [], policies: [], traces: [] };
      const transaction = {};
      const binding = { userId: 'server-viewer', sessionId: 'private-session' };
      const check = async (tx, actor) => { state.policies.push({ tx, actor }); };
      const initialReadStatus = Object.freeze({ state: 'active', reason: null });
      const lockStaffReadAccess = async (tx, actor, onInitialStatus) => {
        await authorize?.();
        onInitialStatus?.(initialReadStatus);
        return () => check(tx, actor);
      };
      const staff = { async assertCurrentSupportStaff(headers) {
        state.calls.push({ name: 'assertCurrentSupportStaff', cookie: headers.get('cookie') });
        await authorize?.(headers);
      } };
      const call = name => async (headers, input, policy) => {
        state.calls.push({ name, cookie: headers.get('cookie'), input });
        assert.equal(Object.isFrozen(policy), true);
        const checksBefore = state.policies.length;
        if (name === 'read') {
          assert.equal(policy.recheckResourceAccess, undefined);
          let observedInitialStatus;
          const assertCurrent = await policy.lockStaffReadAccess(transaction, binding, status => { observedInitialStatus = status; });
          assert.equal(observedInitialStatus, initialReadStatus, 'Transparent viewer capture forwards the server proof synchronously');
          await assertCurrent();
        } else {
          assert.equal(policy.lockStaffReadAccess, undefined);
          await policy.recheckResourceAccess(transaction, binding);
        }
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
        if (name === '../authentication/database-trace') return { async traceAuthRequest(operation, work, timing) {
          const trace = { operation, timing, workCalls: 0, response: null };
          state.traces.push(trace);
          trace.workCalls += 1;
          trace.response = await work();
          return trace.response;
        } };
        if (name === './case-lists') return { async listStaffTaxFilingCases(headers, input, lockAccess) {
          state.calls.push({ name: 'list', cookie: headers.get('cookie'), input });
          assert.equal(lockAccess, lockStaffReadAccess);
          const assertCurrent = await lockAccess(transaction, binding);
          await assertCurrent();
          const result = service ? await service('list', input) : { saved: 'list' };
          return { ...result, viewerUserId: binding.userId };
        } };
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
        if (name === './session-access') return { recheckTaxFilingCaseSessionAccess: check,
          lockTaxFilingCaseStaffReadAccess: lockStaffReadAccess };
        const actual = name === './conversation-handler' ? conversation
          : name === './list-handler' ? listing : assert.fail(`Unexpected dispatcher dependency ${name}`);
        const factory = name === './conversation-handler' ? 'createCaseConversationRequestHandler' : 'createCaseListRequestHandler';
        return { [factory](options) {
          assert.equal(options.origin, profiles[profile].origin);
          assert.equal(options.lockStaffReadAccess, lockStaffReadAccess);
          assert.equal(options.assertResourceAccess, name === './conversation-handler' ? staff.assertCurrentSupportStaff : undefined);
          assert.equal(options.recheckResourceAccess, name === './conversation-handler' ? check : undefined);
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
          assert.deepEqual(calls.map(row => row.name), operation === 'read'
            ? ['read'] : ['assertCurrentSupportStaff', operation]);
          assert.equal(calls.at(-1).name, operation);
          const traced = profiles[profile].environment.NODE_ENV === 'development' && operation === 'read';
          assert.equal(f.state.traces.length, traced ? 1 : 0);
          if (traced) {
            const trace = f.state.traces[0];
            assert.equal(trace.operation, 'staff_conversation');
            assert.ok(Number.isFinite(trace.timing.enteredAt));
            assert.equal(trace.workCalls, 1);
            assert.equal(trace.response, response);
          }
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
          assert.deepEqual(f.state.calls.map(row => row.name), ['list']);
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

describe('Case notifications', () => {
  const require = createRequire(new URL('../../package.json', import.meta.url));
  const { Pool } = require('pg');
  const { Headers, Response } = globalThis;
  const runtimeRole = 'fixture_case_notification_web';

  test('actual case message/audit/queue and restricted fake-SES worker compose securely', { timeout: 150000 }, async t => {
    // Resolve the already-built engine before starting an owned database. Missing
    // integration/build prerequisites fail without allocating a fixture cluster.
    const engine = await loadCaseNotificationEngine();
    const fixture = await createGeneralSupportFixture(), owner = fixture.pool;
    let pool, runtime, mail;
    t.after(async () => {
      try { await mail?.close(); }
      finally {
        runtime?.close();
        try { if (pool) await pool.end(); }
        finally { await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); }
      }
    });
    await owner.query(`CREATE ROLE ${runtimeRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    for (const statement of buildNeonRuntimeGrantStatements(runtimeRole, { staffWorkspace: true, intake: true })) await owner.query(statement);
    mail = await prepareCaseNotificationMail({ owner, runtimeRole }, { engine });
    pool = new Pool({ ...owner.options, user: runtimeRole, max: 3, application_name: 'case_notification_web_fixture' });
    runtime = await createClientCaseConversationRuntime(pool, { fixtureOwnerPool: owner, ...mail.runtimeOptions });
    const policy = { recheckResourceAccess: runtime.recheckTaxFilingCaseSessionAccess };
    t.diagnostic('Actual native case/queue/worker code, owned socket PostgreSQL, synthetic factor facts and fake SES only; provider acceptance is not delivery.');

    async function person(name, support = false) {
      const actor = await runtime.seed();
      const authenticator = randomUUID(), recovery = randomUUID();
      await owner.query(`UPDATE "user" SET name=$2,two_factor_enabled=true,authenticator_version=$3,
      recovery_codes_version=$4,recovery_codes_acknowledged_version=$4 WHERE id=$1`, [actor.userId, name, authenticator, recovery]);
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'SYNTHETIC-UNUSED','SYNTHETIC-UNUSED',true)`, [randomUUID(), actor.userId]);
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$2 WHERE id=$1`, [actor.sessionId, authenticator]);
      if (support) {
        await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support) VALUES($1,'active',true,true)`, [actor.userId]);
        await owner.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,'admin','active')`, [actor.userId]);
        await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
        VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [actor.userId, randomUUID()]);
      }
      return actor;
    }
    const client = await person('Synthetic First Client Full Name');
    const spouse = await person('Synthetic Second Client Full Name');
    const staff = await person('Synthetic Support Full Name', true);
    const extraClient = await person('Synthetic Additional Test Client');
    function binding(actor) { return { expectedViewerUserId: actor.userId, expectedViewerSessionId: actor.sessionId }; }
    async function newCase(members = [client, spouse], { assign = true } = {}) {
      const filing = (await runtime.createTaxFilingCase(members[0].headers, {
        taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
      }, policy)).taxFilingCase;
      for (const actor of members.slice(1)) await owner.query(`INSERT INTO tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id)
      VALUES($1,$2,$3)`, [filing.id, actor.userId, staff.userId]);
      if (!assign) return filing;
      const grant = await runtime.assignSupport(staff.headers, { taxFilingCaseId: filing.id, staffUserId: staff.userId,
        kind: 'primary', expectedTaxFilingCaseRevision: filing.revision, reason: 'Synthetic notification support assignment', requestId: randomUUID() }, policy);
      return { ...filing, grantId: grant.grantId };
    }
    function staffCommand(filing, body = 'Synthetic full case reply') {
      return { taxFilingCaseId: filing.id, grantId: filing.grantId, clientRequestId: randomUUID(), body };
    }
    async function state(filing) {
      return (await owner.query(`SELECT last_message_number,
      (SELECT count(*)::int FROM tax_filing_case_message WHERE tax_filing_case_id=$1) AS messages,
      (SELECT count(*)::int FROM audit_event WHERE tax_filing_case_id=$1) AS audits,
      (SELECT count(*)::int FROM mail_delivery WHERE tax_filing_case_id=$1) AS deliveries,
      (SELECT count(*)::int FROM application_jobs.job j JOIN mail_delivery d ON j.data->>'deliveryId'=d.id::text WHERE d.tax_filing_case_id=$1) AS jobs
      FROM tax_filing_case WHERE id=$1`, [filing.id])).rows[0];
    }
    const deliveries = filing => owner.query(`SELECT id,requester_user_id,recipient_email,locale,state,source_id,
    membership_revision,encrypted_payload,case_payload_hash,expires_at,payload_purge_reason
    FROM mail_delivery WHERE tax_filing_case_id=$1 ORDER BY requester_user_id`, [filing.id]).then(value => value.rows);
    async function blockedState(actor, filing, mutate) {
      const connection = await owner.connect();
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [actor.userId]);
        await connection.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.id]);
        await mutate(connection); await connection.query('COMMIT');
      } finally { try { await connection.query('ROLLBACK'); } finally { connection.release(); } }
    }

    await t.test('actual worker role has narrow case correlation reads and denies canonical bodies, names, intake, grants, sessions, factors and schema/write access', async () => {
      for (const statement of ['SELECT body FROM tax_filing_case_message LIMIT 1', 'SELECT name FROM "user" LIMIT 1',
        'SELECT * FROM session LIMIT 1', 'SELECT * FROM two_factor LIMIT 1', 'SELECT * FROM tax_filing_case_intake LIMIT 1',
        'SELECT * FROM tax_filing_case_support_grant LIMIT 1', 'SELECT * FROM tax_filing_case LIMIT 1',
        'UPDATE tax_filing_case_message SET body=body WHERE false', 'DELETE FROM tax_filing_case_client_access WHERE false',
        'CREATE TABLE public.forbidden_case_worker(id integer)']) await assert.rejects(() => mail.workerPool.query(statement), error => error.code === '42501');
      const flags = (await mail.workerPool.query(`SELECT has_column_privilege(current_user,'tax_filing_case_message','id','SELECT') AS id,
      has_column_privilege(current_user,'tax_filing_case_message','body','SELECT') AS body,
      has_column_privilege(current_user,'tax_filing_case_client_access','revision','SELECT') AS revision,
      has_table_privilege(current_user,'tax_filing_case_client_access','UPDATE') AS membership_write`)).rows[0];
      assert.deepEqual(flags, { id: true, body: false, revision: true, membership_write: false });
    });
    await t.test('native PgBoss worker fetch dispatches a case delivery and completes its exact attempt without resending', async () => {
      const filing = await newCase([client]);
      const message = await runtime.replyAsStaff(staff.headers, staffCommand(filing, 'Synthetic native queue-dispatch reply'), policy);
      const [delivery] = await deliveries(filing), beforeCalls = mail.captured.length;
      const queueName = engine.mail.get('@jambo-finance/mail/contracts').deliveryQueueName;
      const queueSchema = engine.mail.get('@jambo-finance/mail/migrations').mailQueueSchema;
      const queueErrors = [];
      // Only this worker test starts the installed library lifecycle. The actual
      // web producer above enqueued on its own transaction without starting it.
      // Reuse the verified restricted worker pool; no new connection target,
      // schema creation, migration, scheduler, supervisor or remote provider.
      const boss = new engine.PgBoss({ schema: queueSchema,
        db: { executeSql: (text, values) => mail.workerPool.query(text, values) },
        migrate: false, createSchema: false, schedule: false, supervise: false,
        registerInstance: false, useListenNotify: false, persistWarnings: false });
      boss.on('error', () => { queueErrors.push('queue-error'); });
      try {
        await boss.start({ attempts: 1 });
        assert.equal(await boss.schemaVersion(), 46);
        const jobs = await boss.fetch(queueName, { batchSize: 1, includeMetadata: true });
        assert.equal(jobs.length, 1, 'The first case send job is ready; expiry cleanup remains delayed');
        const [job] = jobs;
        assert.equal(job.id, delivery.id); assert.deepEqual(job.data, { deliveryId: delivery.id });
        assert.equal(job.state, 'active'); assert.equal(message.emailDelivery, 'queued');
        const outcome = await mail.processor(job.data.deliveryId);
        assert.equal(outcome.state, 'accepted');
        const attempt = { id: job.id, retryCount: job.retryCount };
        await boss.complete(queueName, attempt, outcome);
        const completed = (await owner.query('SELECT state FROM application_jobs.job WHERE name=$1 AND id=$2', [queueName, job.id])).rows[0];
        assert.equal(completed.state, 'completed');
        assert.equal(mail.captured.length, beforeCalls + 1);
        const accepted = (await deliveries(filing))[0];
        assert.equal(accepted.state, 'accepted'); assert.equal(accepted.encrypted_payload, null);
        assert.equal(accepted.payload_purge_reason, 'accepted');
        await boss.complete(queueName, attempt, outcome);
        assert.equal((await mail.processor(job.data.deliveryId)).state, 'already-terminal');
        assert.equal(mail.captured.length, beforeCalls + 1, 'A repeated exact queue acknowledgement cannot send another email');
        assert.deepEqual(await boss.fetch(queueName, { batchSize: 1 }), [], 'Future payload-cleanup job must not be fetched early');
      } finally { await boss.stop({ graceful: true, timeout: 5000 }); }
      assert.deepEqual(queueErrors, []);
    });
    await t.test('restricted reviewed replay supports General and Case sends while retaining Case cleanup and refusing expired/purged payloads without ciphertext rights', async () => {
      const operatorRole = 'fixture_case_notification_operator';
      await owner.query(`CREATE ROLE ${operatorRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
      for (const statement of buildGeneralSupportMailGrantStatements(operatorRole, 'operator')) await owner.query(statement);
      const supplement = buildCaseNotificationGrantStatements(operatorRole, 'operator');
      assert.deepEqual(supplement, [`GRANT SELECT ("payload_purged_at", "expires_at") ON TABLE "public"."mail_delivery" TO "${operatorRole}"`]);
      for (const statement of supplement) await owner.query(statement);
      const operator = new Pool({ ...owner.options, user: operatorRole, max: 1, application_name: 'case_notification_operator_fixture' });
      const { enqueueSupportNotice, replayDelivery } = engine.mail.get('@jambo-finance/mail/queue');
      const queueName = engine.mail.get('@jambo-finance/mail/contracts').deliveryQueueName;
      const row = async id => (await owner.query(`SELECT id,state,revision,replay_count,payload_purged_at,expires_at
      FROM mail_delivery WHERE id=$1`, [id])).rows[0];
      const jobs = async id => (await owner.query(`SELECT id,state,data,start_after FROM application_jobs.job
      WHERE name=$1 AND data->>'deliveryId'=$2 ORDER BY id`, [queueName, id])).rows;
      async function review(delivery) {
        const connection = await operator.connect();
        try {
          await connection.query('BEGIN');
          const id = await replayDelivery({ executeSql: (text, values) => connection.query(text, values) }, {
            deliveryId: delivery.id, expectedRevision: delivery.revision, reviewId: randomUUID(), acknowledgeDuplicateRisk: true,
          });
          await connection.query('COMMIT'); return id;
        } catch (error) { await connection.query('ROLLBACK'); throw error; }
        finally { connection.release(); }
      }
      async function failed(id) {
        const claimed = await mail.repository.claim(id); assert.ok(claimed);
        assert.equal(await mail.repository.failed(claimed, 'transport-failed', true), true);
        // Retained settled queue failure is explicit synthetic fixture setup.
        // Actual fetch/attempt acknowledgement is exercised in the preceding test;
        // every replay below executes the real API on the restricted operator.
        await owner.query(`UPDATE application_jobs.job SET state='failed',completed_on=clock_timestamp()
        WHERE name=$1 AND id=$2`, [queueName, id]);
        return row(id);
      }
      async function failedCase() {
        const filing = await newCase([client]);
        await runtime.replyAsStaff(staff.headers, staffCommand(filing, 'Synthetic reviewed-replay case reply'), policy);
        const [delivery] = await deliveries(filing);
        return failed(delivery.id);
      }
      async function refusedUnchanged(delivery) {
        const before = { delivery: await row(delivery.id), jobs: await jobs(delivery.id) };
        await assert.rejects(() => review(delivery), /not eligible for reviewed replay/);
        assert.deepEqual({ delivery: await row(delivery.id), jobs: await jobs(delivery.id) }, before);
      }
      try {
        const identity = (await operator.query(`SELECT current_user AS role,session_user AS login,inet_server_addr() AS address,
        r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,r.rolinherit,
        has_schema_privilege(current_user,'public','CREATE') AS can_create,
        pg_has_role(current_user,'tax_filing_case_schema_fixture','MEMBER') AS owner_member
        FROM pg_roles r WHERE r.rolname=current_user`)).rows[0];
        assert.equal(identity.role, operatorRole); assert.equal(identity.login, operatorRole); assert.equal(identity.address, null);
        for (const flag of ['rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolreplication', 'rolbypassrls', 'rolinherit', 'can_create', 'owner_member']) assert.equal(identity[flag], false, flag);
        for (const statement of ['SELECT encrypted_payload FROM mail_delivery LIMIT 1', 'SELECT recipient_email FROM mail_delivery LIMIT 1',
          'SELECT body FROM tax_filing_case_message LIMIT 1', 'SELECT * FROM session LIMIT 1',
          'UPDATE mail_delivery SET encrypted_payload=NULL WHERE false']) await assert.rejects(() => operator.query(statement), error => error.code === '42501');
        const rights = (await operator.query(`SELECT
        has_column_privilege(current_user,'mail_delivery','payload_purged_at','SELECT') AS purged,
        has_column_privilege(current_user,'mail_delivery','expires_at','SELECT') AS expiry,
        has_column_privilege(current_user,'mail_delivery','encrypted_payload','SELECT') AS ciphertext,
        has_column_privilege(current_user,'mail_delivery','recipient_email','SELECT') AS recipient`)).rows[0];
        assert.deepEqual(rights, { purged: true, expiry: true, ciphertext: false, recipient: false });

        // Retain a valid synthetic General source, rather than manufacturing a
        // mail row or using the Case namespace to stand in for the other domain.
        const generalId = randomUUID(), ticketId = randomUUID(), messageId = randomUUID(), eventId = randomUUID(), requestId = randomUUID();
        const email = (await owner.query('SELECT email FROM "user" WHERE id=$1', [client.userId])).rows[0].email;
        const source = await owner.connect();
        try {
          await source.query('BEGIN');
          await source.query(`INSERT INTO general_support_ticket(id,requester_user_id,requester_email,subject,creation_request_id,last_message_number)
          VALUES($1,$2,$3,'Synthetic operator replay support ticket',$4,1)`, [ticketId, client.userId, email, requestId]);
          await source.query(`INSERT INTO general_support_message(id,ticket_id,message_number,author_user_id,author_role,request_id,body)
          VALUES($1,$2,1,$3,'requester',$4,'Synthetic operator replay support request')`, [messageId, ticketId, client.userId, requestId]);
          await source.query(`INSERT INTO general_support_event(id,ticket_id,actor_kind,actor_user_id,actor_session_id,request_id,action,revision,message_id)
          VALUES($1,$2,'user',$3,$4,$5,'ticket.created',1,$6)`, [eventId, ticketId, client.userId, client.sessionId, requestId, messageId]);
          await enqueueSupportNotice({ executeSql: (text, values) => source.query(text, values) }, {
            deliveryId: generalId, eventId, ticketId, recipient: { userId: client.userId, guestId: null },
            recipientEmail: email, locale: 'en', origin: runtime.caseRequestOrigin, kind: 'received',
          });
          await source.query('COMMIT');
        } catch (error) { await source.query('ROLLBACK'); throw error; }
        finally { source.release(); }
        const general = await failed(generalId), generalReplay = await review(general);
        assert.notEqual(generalReplay, generalId);
        assert.equal((await row(generalId)).state, 'pending'); assert.equal((await row(generalId)).replay_count, 1);
        assert.deepEqual((await jobs(generalId)).find(job => job.id === generalReplay).data, { deliveryId: generalId });

        const live = await failedCase(), originalJobs = await jobs(live.id);
        const cleanup = originalJobs.find(job => job.id !== live.id);
        assert.equal(cleanup.state, 'created'); assert.ok(cleanup.start_after > new Date());
        // Only the purpose-derived expiry job is exempt. An unrelated ready job
        // for the same delivery must still prevent a second send from being queued.
        const blocker = randomUUID();
        await owner.query(`INSERT INTO application_jobs.job(id,name,data,policy)
        VALUES($1,$2,$3::jsonb,'standard')`, [blocker, queueName, JSON.stringify({ deliveryId: live.id })]);
        await refusedUnchanged(live);
        await owner.query('DELETE FROM application_jobs.job WHERE name=$1 AND id=$2', [queueName, blocker]);
        const replayId = await review(live), replayed = await row(live.id);
        assert.equal(replayed.state, 'pending'); assert.equal(replayed.replay_count, 1);
        assert.equal(replayed.revision, live.revision + 1);
        const replayJobs = await jobs(live.id);
        assert.equal(replayJobs.length, 3); assert.deepEqual(replayJobs.find(job => job.id === cleanup.id), cleanup);
        assert.deepEqual(replayJobs.find(job => job.id === replayId).data, { deliveryId: live.id });
        assert.equal((await mail.processor(live.id)).state, 'accepted');
        const purged = await row(live.id); assert.ok(purged.payload_purged_at);
        await refusedUnchanged(purged);

        const expired = await failedCase();
        await owner.query(`WITH fixture_clock AS MATERIALIZED (SELECT clock_timestamp() AS checked_at)
        UPDATE mail_delivery SET created_at=fixture_clock.checked_at-interval '7 days',
        expires_at=fixture_clock.checked_at-interval '1 day' FROM fixture_clock WHERE id=$1`, [expired.id]);
        await refusedUnchanged(await row(expired.id));
        // The real recovery cleanup purges this failed payload without changing
        // its failed state. Its old review revision and its current one both fail.
        assert.ok(await mail.repository.purgeExpiredCasePayloads(100) >= 1);
        const scrubbed = await row(expired.id);
        assert.equal(scrubbed.state, 'failed'); assert.ok(scrubbed.payload_purged_at);
        await refusedUnchanged(expired);
        await refusedUnchanged(await row(expired.id));
      } finally { await operator.end(); }
    });
    const queueNoticeWriter = mail.services.createCaseReplyNotificationWriter({
      origin: runtime.caseRequestOrigin, deliveryKey: mail.deliveryKey, caseSupportQueueNoticeEnabled: true,
    });
    const caseQueueNotices = async filing => (await owner.query(`SELECT id,source_id,tax_filing_case_id,case_message_id,
      ticket_id,requester_user_id,requester_guest_id,recipient_email,locale,encrypted_payload
      FROM mail_delivery WHERE tax_filing_case_id=$1 AND kind='case-support-queue'`, [filing.id])).rows;
    const clientCommand = (filing, body) => ({
      taxFilingCaseId: filing.id, membershipRevision: 1, clientRequestId: randomUUID(), body,
    });
    await t.test('only the first portal client message queues a private Case alert, even with competing clients and retries', async () => {
      await owner.query(await readFile(new URL('../../migrations/0018_case_support_queue_notice.sql', import.meta.url), 'utf8'));
      for (const locale of ['en', 'sw']) {
        const filing = await newCase();
        assert.deepEqual(await caseQueueNotices(filing), [], 'A draft and support grant do not alert the mailbox');
        const earlier = staffCommand(filing, 'Synthetic private staff opener');
        const staffMessage = await runtime.replyAsStaff(staff.headers, earlier, policy, queueNoticeWriter);
        assert.equal(staffMessage.number, '1');
        assert.deepEqual(await caseQueueNotices(filing), [], 'A staff-authored opener does not alert the mailbox');

        const people = [client, spouse];
        if (locale === 'sw') for (const person of people) {
          const headers = new Headers(person.headers);
          headers.set('x-jambo-finance-locale', locale);
          await runtime.readClientCaseConversation(headers, { taxFilingCaseId: filing.id, ...binding(person) });
        }
        const commands = people.map((_, index) => clientCommand(filing, `Synthetic private client message ${index + 1}`));
        const post = (index, command = commands[index]) =>
          runtime.replyAsClient(people[index].headers, command, policy, queueNoticeWriter);
        const messages = await Promise.all(commands.map((command, index) => post(index, command)));
        assert.deepEqual(messages.map(message => message.number).sort(), ['2', '3']);
        const firstIndex = messages.findIndex(message => message.number === '2');
        const notices = await caseQueueNotices(filing);
        assert.equal(notices.length, 1);
        const [notice] = notices;
        assert.deepEqual(notice, {
          id: notice.id, source_id: filing.id, tax_filing_case_id: filing.id, case_message_id: messages[firstIndex].id,
          ticket_id: null, requester_user_id: null, requester_guest_id: null, recipient_email: 'support@jambofinance.com',
          locale, encrypted_payload: null,
        });
        if (locale === 'en') {
          await assert.rejects(() => owner.query('UPDATE mail_delivery SET recipient_email=$2 WHERE id=$1',
            [notice.id, 'other@example.test']), { code: '23514', constraint: 'mail_delivery_recipient_ck' });
          await owner.query('UPDATE mail_delivery SET case_message_id=$2 WHERE id=$1', [notice.id, randomUUID()]);
          const saved = (await mail.workerPool.query(`SELECT id, kind, source_id AS "sourceId", ticket_id AS "ticketId",
            tax_filing_case_id AS "taxFilingCaseId", case_message_id AS "caseMessageId", recipient_email AS "recipientEmail",
            requester_user_id AS "requesterUserId", requester_guest_id AS "requesterGuestId"
            FROM mail_delivery WHERE id=$1`, [notice.id])).rows[0];
          assert.equal(await mail.repository.eligibility(saved), 'source-unavailable');
          await owner.query('UPDATE mail_delivery SET case_message_id=$2 WHERE id=$1', [notice.id, notice.case_message_id]);
        }
        const jobs = (await owner.query("SELECT data FROM application_jobs.job WHERE data->>'deliveryId'=$1", [notice.id])).rows;
        assert.deepEqual(jobs, [{ data: { deliveryId: notice.id } }]);
        const beforeRetry = await state(filing);
        assert.equal((await post(firstIndex)).id, messages[firstIndex].id);
        await assert.rejects(() => post(firstIndex, { ...commands[firstIndex], body: 'Changed Case alert retry' }),
          error => error.statusCode === 409);
        assert.deepEqual(await state(filing), beforeRetry);
        await post(firstIndex, clientCommand(filing, 'Synthetic later client reply'));
        assert.deepEqual(await caseQueueNotices(filing), notices);

        const sent = mail.captured.length;
        assert.equal((await mail.processor(notice.id)).state, 'accepted');
        assert.equal((await mail.processor(notice.id)).state, 'already-terminal');
        assert.equal(mail.captured.length, sent + 1);
        const [email] = mail.captured.slice(sent);
        assert.equal(email.to, 'support@jambofinance.com');
        assert.equal(email.clientReference, notice.id);
        assert.equal(email.omitReplyTo, true);
        const action = `${runtime.caseRequestOrigin}/${locale}/staff/work/conversations/${filing.id}`;
        assert.ok(email.text.includes(action) && email.html.includes(action));
        assert.doesNotMatch(JSON.stringify(email),
          /Synthetic (?:private|later|First Client|Second Client|Support Full)|\.pdf|[?&]token=/i);
      }
    });
    await t.test('an inactive Case alert adds no job; a failed active alert rolls back until an exact retry commits', async () => {
      const inactive = await newCase([extraClient], { assign: false });
      const earlier = clientCommand(inactive, 'Saved before Case alert activation');
      const old = await runtime.replyAsClient(extraClient.headers, earlier, policy);
      assert.equal((await runtime.replyAsClient(extraClient.headers, earlier, policy, queueNoticeWriter)).id, old.id);
      assert.deepEqual(await caseQueueNotices(inactive), []);
      const active = await runtime.replyAsClient(extraClient.headers, clientCommand(inactive, 'First fresh Case support message'),
        policy, queueNoticeWriter);
      assert.equal(active.number, '2');
      assert.deepEqual((await caseQueueNotices(inactive)).map(notice => notice.case_message_id), [active.id]);

      const filing = await newCase([extraClient], { assign: false }), before = await state(filing);
      const command = clientCommand(filing, 'Synthetic private retried Case request');
      await owner.query(`CREATE FUNCTION fail_case_queue_fixture() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'Synthetic queue insertion failure'; END$$`);
      await owner.query('CREATE TRIGGER fail_case_queue_fixture BEFORE INSERT ON application_jobs.job FOR EACH ROW EXECUTE FUNCTION fail_case_queue_fixture()');
      try {
        await assert.rejects(() => runtime.replyAsClient(extraClient.headers, command, policy, queueNoticeWriter),
          error => error.statusCode === 500);
      } finally {
        await owner.query('DROP TRIGGER fail_case_queue_fixture ON application_jobs.job');
        await owner.query('DROP FUNCTION fail_case_queue_fixture()');
      }
      assert.deepEqual(await state(filing), before);
      const saved = await runtime.replyAsClient(extraClient.headers, command, policy, queueNoticeWriter);
      assert.equal(saved.number, '1');
      assert.deepEqual((await caseQueueNotices(filing)).map(notice => notice.case_message_id), [saved.id]);
    });
    await t.test('new staff reply commits one message/audit and isolated encrypted per-recipient delivery plus ID-only jobs; exact retry adds nothing', async () => {
      const filing = await newCase(); const before = await state(filing), command = staffCommand(filing, 'PRIVATE CASE BODY — retained only in protected history/encrypted delivery');
      const first = await runtime.replyAsStaff(staff.headers, command, policy);
      assert.equal(first.emailDelivery, 'queued');
      const rows = await deliveries(filing); assert.equal(rows.length, 2);
      assert.deepEqual(new Set(rows.map(row => row.requester_user_id)), new Set([client.userId, spouse.userId]));
      assert.equal(new Set(rows.map(row => row.source_id)).size, 2); assert.ok(rows.every(row => row.locale === 'en'));
      assert.ok(rows.every(row => row.encrypted_payload.startsWith('case-v1.') && !row.encrypted_payload.includes(command.body)));
      const jobs = (await owner.query(`SELECT j.data FROM application_jobs.job j JOIN mail_delivery d ON j.data->>'deliveryId'=d.id::text WHERE d.tax_filing_case_id=$1`, [filing.id])).rows;
      assert.equal(jobs.length, 4, 'Each recipient has one send job and one expiry-cleanup job');
      assert.ok(jobs.every(row => Object.keys(row.data).length === 1 && typeof row.data.deliveryId === 'string'));
      assert.ok(!JSON.stringify(jobs).includes(command.body));
      const committed = await state(filing);
      assert.equal(committed.messages, before.messages + 1); assert.equal(committed.audits, before.audits + 1);
      await runtime.replyAsStaff(staff.headers, command, policy); assert.deepEqual(await state(filing), committed);
      await assert.rejects(() => runtime.replyAsStaff(staff.headers, { ...command, body: 'Changed exact retry' }, policy), error => error.statusCode === 409);
      assert.deepEqual(await state(filing), committed);
    });
    await t.test('job insertion failure rolls back allocated message number, message, audit and delivery intent together', async () => {
      const filing = await newCase(); const before = await state(filing);
      await owner.query(`CREATE FUNCTION fail_case_queue_fixture() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'Synthetic queue insertion failure'; END$$`);
      await owner.query('CREATE TRIGGER fail_case_queue_fixture BEFORE INSERT ON application_jobs.job FOR EACH ROW EXECUTE FUNCTION fail_case_queue_fixture()');
      try { await assert.rejects(() => runtime.replyAsStaff(staff.headers, staffCommand(filing), policy), error => error.statusCode === 500); }
      finally { await owner.query('DROP TRIGGER fail_case_queue_fixture ON application_jobs.job'); await owner.query('DROP FUNCTION fail_case_queue_fixture()'); }
      assert.deepEqual(await state(filing), before);
    });
    await t.test('verified recipients and their own exact-generation locale are selected; a client author is excluded', async () => {
      const filing = await newCase([client, spouse, extraClient]);
      await owner.query('UPDATE "user" SET email_verified=false WHERE id=$1', [extraClient.userId]);
      try {
        await runtime.readClientCaseConversation(new Headers({ ...Object.fromEntries(spouse.headers), 'x-jambo-finance-locale': 'sw' }),
          { taxFilingCaseId: filing.id, ...binding(spouse) });
        await runtime.replyAsStaff(staff.headers, staffCommand(filing), policy);
        const rows = await deliveries(filing);
        assert.equal(rows.length, 2); assert.equal(rows.find(row => row.requester_user_id === spouse.userId).locale, 'sw');
        assert.equal(rows.find(row => row.requester_user_id === client.userId).locale, 'en');
        const reply = await runtime.replyToClientCaseConversation(client.headers, { taxFilingCaseId: filing.id, ...binding(client),
          membershipRevision: 1, clientRequestId: randomUUID(), body: 'Client reply to the shared case conversation' });
        const copied = (await owner.query('SELECT requester_user_id FROM mail_delivery WHERE case_message_id=$1', [reply.message.id])).rows;
        assert.deepEqual(copied, [{ requester_user_id: spouse.userId }]);
      } finally { await owner.query('UPDATE "user" SET email_verified=true WHERE id=$1', [extraClient.userId]); }
    });
    await t.test('worker acceptance purges derived payload, repeat job acknowledgement does not send again, UI progress exposes no recipient metadata', async () => {
      const filing = await newCase(); const saved = await runtime.replyAsStaff(staff.headers, staffCommand(filing), policy);
      const rows = await deliveries(filing), calls = mail.captured.length;
      const firstCopy = rows.find(row => row.requester_user_id === client.userId);
      const secondCopy = rows.find(row => row.requester_user_id === spouse.userId);
      assert.equal((await mail.processor(firstCopy.id)).state, 'accepted');
      await owner.query(`INSERT INTO tax_filing_case_message(tax_filing_case_id,message_number,author_user_id,client_request_id,body)
        SELECT $1,n,$2,gen_random_uuid(),'Synthetic bounded history ' || n FROM generate_series(2,26) AS n`,
      [filing.id, client.userId]);
      await owner.query('UPDATE tax_filing_case SET last_message_number=26 WHERE id=$1', [filing.id]);
      const initial = runtime.observe(() => runtime.readWorkspaceEntry(staff.headers, { case: { taxFilingCaseId: filing.id } }));
      const projected = await initial.done;
      assert.equal(projected.ok, true, projected.error?.message);
      const workspace = projected.value.case.data.workspace;
      assert.equal(workspace.messages.length, 25);
      assert.equal(workspace.nextAfter, '25');
      assert.equal(workspace.messages[0].id, saved.id);
      assert.equal(workspace.messages[0].body, saved.body);
      assert.equal(workspace.messages[0].emailDelivery, 'queued', 'The second recipient still has a pending copy');
      assert.ok(workspace.messages.slice(1).every(message => !Object.hasOwn(message, 'emailDelivery')));
      const pageReads = initial.queries.filter(({ sql }) => /FROM "tax_filing_case_message"|FROM "mail_delivery"/i.test(sql));
      assert.equal(pageReads.length, 1);
      assert.match(pageReads[0].sql, /visible_case_messages/);
      for (const row of rows) assert.ok(!JSON.stringify(workspace).includes(row.recipient_email) && !JSON.stringify(workspace).includes(row.id));
      assert.equal((await runtime.readClientCaseConversation(client.headers, { taxFilingCaseId: filing.id, ...binding(client) }))
        .workspace.messages.find(row => row.id === saved.id).emailDelivery, 'accepted');
      assert.equal((await runtime.readClientCaseConversation(spouse.headers, { taxFilingCaseId: filing.id, ...binding(spouse) }))
        .workspace.messages.find(row => row.id === saved.id).emailDelivery, 'queued');
      const fallbackRead = runtime.observe(() => runtime.readTaxFilingCaseConversation(staff.headers, { taxFilingCaseId: filing.id }, policy));
      const fallbackResult = await fallbackRead.done;
      assert.equal(fallbackResult.ok, true, fallbackResult.error?.message);
      assert.deepEqual(fallbackResult.value, workspace);
      const fallbackPageReads = fallbackRead.queries.filter(({ sql }) => /FROM "tax_filing_case_message"|FROM "mail_delivery"/i.test(sql));
      assert.equal(fallbackPageReads.length, 1);
      assert.match(fallbackPageReads[0].sql, /visible_case_messages/);
      for (const [person, expected] of [[client, 'accepted'], [spouse, 'queued']]) {
        const clientFallback = await runtime.readTaxFilingCaseConversation(person.headers, { taxFilingCaseId: filing.id }, policy);
        assert.equal(clientFallback.access.kind, 'client');
        assert.equal(clientFallback.messages.find(row => row.id === saved.id).emailDelivery, expected);
        assert.equal(Object.hasOwn(clientFallback, 'supportTeam'), false);
      }
      const continuation = runtime.observe(() => runtime.readTaxFilingCaseConversation(staff.headers,
        { taxFilingCaseId: filing.id, after: '25' }, policy));
      const continued = await continuation.done;
      assert.equal(continued.ok, true, continued.error?.message);
      assert.equal(continued.value.messages.length, 1);
      assert.equal(continued.value.messages[0].number, '26');
      assert.equal(continued.value.nextAfter, null);
      assert.equal(continuation.queries.filter(({ sql }) => /FROM "tax_filing_case_message"|FROM "mail_delivery"/i.test(sql)).length, 1);
      assert.equal((await mail.processor(secondCopy.id)).state, 'accepted');
      assert.equal(mail.captured.length, calls + 2);
      for (const row of rows) assert.equal((await mail.processor(row.id)).state, 'already-terminal');
      assert.equal(mail.captured.length, calls + 2);
      assert.ok((await deliveries(filing)).every(row => row.state === 'accepted' && row.encrypted_payload === null && row.payload_purge_reason === 'accepted'));
      const clientView = await runtime.readClientCaseConversation(client.headers, { taxFilingCaseId: filing.id, ...binding(client) });
      assert.equal(clientView.workspace.messages.find(row => row.id === saved.id).emailDelivery, 'accepted');
      const serialized = JSON.stringify(clientView);
      for (const row of rows) assert.ok(!serialized.includes(row.recipient_email) && !serialized.includes(row.id));
      assert.ok(mail.safeLogs.every(entry => Object.keys(entry).every(key => ['event', 'deliveryId', 'state', 'reason'].includes(key))));
    });
    await t.test('changed email, verification removal and revoke/regrant cancel their unsent copies without following the new address', async () => {
      for (const mode of ['email', 'unverified', 'regrant']) {
        const target = await person(`Synthetic eligibility ${mode}`), filing = await newCase([target]);
        await runtime.replyAsStaff(staff.headers, staffCommand(filing), policy);
        const [row] = await deliveries(filing), calls = mail.captured.length;
        await blockedState(target, filing, async connection => {
          if (mode === 'email') await connection.query('UPDATE "user" SET email=$2 WHERE id=$1', [target.userId, `changed-${randomUUID()}@example.invalid`]);
          if (mode === 'unverified') await connection.query('UPDATE "user" SET email_verified=false WHERE id=$1', [target.userId]);
          if (mode === 'regrant') await connection.query('UPDATE tax_filing_case_client_access SET revision=revision+2 WHERE tax_filing_case_id=$1 AND user_id=$2', [filing.id, target.userId]);
        });
        const outcome = await mail.processor(row.id);
        assert.equal(outcome.state, 'skipped'); assert.equal(outcome.reason, mode === 'regrant' ? 'revoked' : 'recipient-unavailable');
        assert.equal(mail.captured.length, calls);
        assert.equal((await deliveries(filing))[0].encrypted_payload, null);
      }
    });
    await t.test('database expiry rejects derived case payload even when the process clock lags', async () => {
      const filing = await newCase([client]); await runtime.replyAsStaff(staff.headers, staffCommand(filing), policy);
      const [row] = await deliveries(filing);
      // Move this owned fixture's derived payload timestamps together to preserve
      // the real schema constraints while the test process intentionally lags.
      await owner.query(`WITH fixture_clock AS MATERIALIZED (SELECT clock_timestamp() AS checked_at)
      UPDATE mail_delivery SET created_at=fixture_clock.checked_at-interval '7 days',
      expires_at=fixture_clock.checked_at-interval '1 day' FROM fixture_clock WHERE id=$1`, [row.id]);
      const processor = engine.createDeliveryProcessor({ repository: mail.repository, deliveryKey: mail.deliveryKey,
        origin: runtime.caseRequestOrigin, now: () => new Date('2020-01-01T00:00:00Z'),
        send: async () => { assert.fail('Expired case payload must not reach fake SES'); } });
      assert.equal((await processor(row.id)).state, 'skipped');
      const expired = (await deliveries(filing))[0];
      assert.equal(expired.encrypted_payload, null); assert.equal(expired.payload_purge_reason, 'skipped');
    });
    await t.test('the actual renderer/queue/processor preserves a full32KiB escaped body and a permission-checked locale portal CTA', async () => {
      const filing = await newCase([client]); const body = '"&<>'.repeat(8192);
      assert.equal(Buffer.byteLength(body, 'utf8'), 32768);
      await runtime.replyAsStaff(staff.headers, staffCommand(filing, body), policy);
      const [row] = await deliveries(filing);
      assert.equal((await mail.processor(row.id)).state, 'accepted');
      const sent = mail.captured.at(-1);
      assert.ok(sent.text.includes(body)); assert.ok(sent.html.includes('&amp;') && sent.html.includes('&lt;'));
      assert.ok(sent.text.includes(`/en/account/tax-filing-cases/${filing.id}/conversation`));
      assert.ok(!sent.html.includes('Reply to this email'));
      assert.ok(!Object.hasOwn(sent, 'attachments'));
    });
    await t.test('ambiguous external acceptance holds the notice without resending or creating a second domain intent', async () => {
      const filing = await newCase([client]); const command = staffCommand(filing);
      await runtime.replyAsStaff(staff.headers, command, policy); const [row] = await deliveries(filing);
      const before = await state(filing); let calls = 0;
      mail.setTransport(async () => { calls++; throw new Error('Synthetic accepted-send response lost'); });
      try {
        const expected = { deliveryId: row.id, state: 'failed', reason: 'transport-failed' };
        assert.deepEqual(await mail.processor(row.id), expected);
        const { rows: [held] } = await owner.query(`SELECT state, attempts, last_failure_code, provider_message_id, attempt_token
        FROM mail_delivery WHERE id=$1`, [row.id]);
        assert.deepEqual(held, { state: 'failed', attempts: 1, last_failure_code: 'transport-failed',
          provider_message_id: null, attempt_token: null });
        assert.deepEqual(await mail.processor(row.id), expected);
        assert.equal(calls, 1);
        assert.deepEqual(await state(filing), before);
      } finally { mail.setTransport(async message => { mail.captured.push(message); return `synthetic-ses-${mail.captured.length}`; }); }
    });
    await t.test('native expiry at the queued intent boundary rolls back message/audit/delivery/jobs, and a revoked session cannot retry', async () => {
      const actor = await person('Synthetic expiry author', true), filing = await newCase([client]);
      const grant = await runtime.assignSupport(staff.headers, { taxFilingCaseId: filing.id, staffUserId: actor.userId,
        kind: 'escalation', expectedTaxFilingCaseRevision: 2, reason: 'Synthetic expiry scope', requestId: randomUUID() }, policy);
      const command = { ...staffCommand(filing), grantId: grant.grantId };
      const before = await state(filing);
      await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '2 seconds' WHERE id=$1", [actor.sessionId]);
      let queued = false;
      const pending = runtime.observe(() => runtime.replyAsStaff(actor.headers, command, policy), async (query, run) => {
        const result = await run();
        if (!queued && /insert into application_jobs\.job/i.test(query.sql)) {
          // Observe the database clock with an ordinary MVCC read on the owner
          // pool. Updating/revoking the locked native session here would wait on
          // this reply's SHARE lock and deadlock the test. Elapsed expiry needs
          // no conflicting write and is rechecked before protected completion.
          queued = true; const deadline = Date.now() + 5000; let expired = false;
          while (Date.now() < deadline) {
            expired = (await owner.query('SELECT expires_at<=clock_timestamp() AS expired FROM session WHERE id=$1', [actor.sessionId])).rows[0]?.expired;
            if (expired) break; await delay(5);
          }
          assert.equal(expired, true);
        }
        return result;
      });
      const result = await pending.done;
      assert.equal(queued, true); assert.equal(result.ok, false); assert.equal(result.error.statusCode, 401);
      assert.deepEqual(await state(filing), before);
      const revoked = await person('Synthetic revoked author', true);
      const revokedGrant = await runtime.assignSupport(staff.headers, { taxFilingCaseId: filing.id, staffUserId: revoked.userId,
        kind: 'escalation', expectedTaxFilingCaseRevision: 3, reason: 'Synthetic revoked scope', requestId: randomUUID() }, policy);
      assert.equal((await runtime.native('revoke-session', revoked)).status, 200);
      const afterGrant = await state(filing);
      await assert.rejects(() => runtime.replyAsStaff(revoked.headers, { ...command, grantId: revokedGrant.grantId }, policy), error => error.statusCode === 401);
      assert.deepEqual(await state(filing), afterGrant);
    });

    await t.test('Lark TLS adapter uses real read-only IMAP, bounded UID fences and exact raw literals', { timeout: 30000 }, async (imapTest) => {
      const { createServer } = await import('node:tls');
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const { rm, chmod } = await import('node:fs/promises');
      const adapter = await import(pathToFileURL(join(engine.root, 'packages/case-mailbox/dist/lark.js')).href);
      const { ImapFlow } = createRequire(join(engine.root, 'packages/case-mailbox/package.json'))('imapflow');
      const certificateDirectory = join(fixture.directory, 'case-mailbox-test-tls');
      await mkdir(certificateDirectory, { mode: 0o700 });
      imapTest.after(() => rm(certificateDirectory, { recursive: true, force: true }));
      const certificatePath = join(certificateDirectory, 'ca.pem');
      const keyPath = join(certificateDirectory, 'key.pem');
      const configPath = join(certificateDirectory, 'openssl.cnf');
      await writeFile(configPath, '[req]\ndistinguished_name=dn\nx509_extensions=extensions\nprompt=no\n[dn]\nCN=imap.larksuite.com\n[extensions]\nsubjectAltName=DNS:imap.larksuite.com\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,digitalSignature,keyEncipherment\n', { mode: 0o600 });
      await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-config', configPath, '-keyout', keyPath, '-out', certificatePath], { timeout: 10000, maxBuffer: 65536 });
      await chmod(keyPath, 0o600);
      const certificate = await readFile(certificatePath), key = await readFile(keyPath);
      const scope = { mailbox: 'synthetic-tax-filings', folder: 'INBOX' };
      const cursor = { ...scope, uidValidity: 771, lastUid: 0, fencingGeneration: 1 };
      const probe = (afterUid = 0, extra = {}) => ({ cursor: { ...cursor, ...extra }, afterUid, limit: 25 });
      const raw = Buffer.concat([Buffer.from('From: synthetic@example.test\r\nSubject: Exact synthetic bytes\r\n\r\n'), Buffer.from([0, 255, 13, 10, 46, 13, 10])]);
      const commands = [], searches = [], connections = new Set();
      let factoryCalls = 0, tlsFailures = 0;
      let behavior;
      const reset = (overrides = {}) => {
        behavior = { epoch: 771, nextUid: 81, uids: [41], search: 'ok', fetch: 'ok', status: 'ok',
          readOnly: true, raw, reportedSize: 1, statusCalls: 0, fetchCalls: 0, ...overrides };
        commands.length = 0; searches.length = 0;
        return behavior;
      };
      reset();
      // This protocol peer is a disposable fixture. Production parsing belongs
      // to the real maintained ImapFlow package, which this test never replaces.
      const server = createServer({ key, cert: certificate, minVersion: 'TLSv1.2' }, socket => {
        connections.add(socket);
        socket.on('error', () => {});
        socket.once('close', () => connections.delete(socket));
        socket.write('* OK synthetic read-only Case mailbox\r\n');
        let pending = '', authenticationTag;
        socket.on('data', chunk => {
          pending += chunk.toString('utf8');
          let boundary;
          while ((boundary = pending.indexOf('\r\n')) !== -1) {
            const line = pending.slice(0, boundary); pending = pending.slice(boundary + 2);
            // Authentication material is neither retained in the command log
            // nor asserted in diagnostics, even though this password is fake.
            if (authenticationTag) {
              socket.write(`${authenticationTag} OK authenticated\r\n`); authenticationTag = undefined; continue;
            }
            const parsed = /^([^ ]+) (.+)$/.exec(line);
            if (!parsed) { socket.destroy(); break; }
            const [, tag, request] = parsed;
            const command = request.split(' ', 1)[0].toUpperCase();
            commands.push(command === 'AUTHENTICATE' || command === 'LOGIN' ? command : request);
            if (command === 'CAPABILITY') {
              socket.write(`* CAPABILITY IMAP4rev1 NAMESPACE AUTH=PLAIN\r\n${tag} OK capability\r\n`);
            } else if (command === 'AUTHENTICATE') {
              authenticationTag = tag; socket.write('+ \r\n');
            } else if (command === 'NAMESPACE') {
              socket.write(`* NAMESPACE (("" "/")) NIL NIL\r\n${tag} OK namespace\r\n`);
            } else if (command === 'LIST' || command === 'LSUB') {
              socket.write(`* ${command} (\\HasNoChildren) "/" "INBOX"\r\n${tag} OK list\r\n`);
            } else if (command === 'EXAMINE') {
              socket.write(`* FLAGS (\\Seen \\Answered)\r\n* ${behavior.uids.length} EXISTS\r\n* OK [UIDVALIDITY ${behavior.epoch}] epoch\r\n* OK [UIDNEXT ${behavior.nextUid}] next\r\n${tag} OK [${behavior.readOnly ? 'READ-ONLY' : 'READ-WRITE'}] examined\r\n`);
            } else if (command === 'STATUS') {
              behavior.statusCalls++;
              if (behavior.status === 'hold') continue;
              socket.write(`* STATUS INBOX (UIDVALIDITY ${behavior.epoch} UIDNEXT ${behavior.nextUid})\r\n${tag} OK status\r\n`);
            } else if (/^UID SEARCH\b/.test(request)) {
              const range = /\bUID (\d+):(\d+)\b/.exec(request);
              if (!range) { socket.write(`${tag} BAD bounded UID range required\r\n`); continue; }
              const first = Number(range[1]), last = Number(range[2]); searches.push([first, last]);
              if (behavior.search === 'refuse') { socket.write(`${tag} NO synthetic search refused\r\n`); continue; }
              if (behavior.search === 'incomplete') { socket.end('* SEARCH 41'); continue; }
              if (behavior.search === 'malformed') { socket.write(`* SEARCH 41 invalid\r\n${tag} OK search\r\n`); continue; }
              const found = behavior.uids.filter(uid => uid >= first && uid <= last);
              socket.write(`* SEARCH${found.length ? ` ${found.join(' ')}` : ''}\r\n${tag} OK search\r\n`);
              if (behavior.search === 'change-epoch') behavior.epoch++;
            } else if (/^UID FETCH\b/.test(request)) {
              behavior.fetchCalls++;
              const uid = Number(/^UID FETCH (\d+)\b/.exec(request)?.[1]);
              if (!uid || !/BODY\.PEEK\[\]/.test(request)) { socket.write(`${tag} BAD non-PEEK fetch forbidden\r\n`); continue; }
              if (behavior.fetch === 'hold') continue;
              if (behavior.fetch === 'missing') { socket.write(`${tag} OK vanished\r\n`); continue; }
              const literalSize = behavior.fetch === 'oversize' ? adapter.maximumLarkCaseEmailBytes + 1 : behavior.raw.length;
              const prefix = Buffer.from(`* 1 FETCH (UID ${uid} INTERNALDATE "20-Nov-2026 12:34:56 +0000" RFC822.SIZE ${behavior.reportedSize} BODY[] {${literalSize}}\r\n`);
              if (behavior.fetch === 'oversize') { socket.write(prefix); continue; }
              if (behavior.fetch === 'partial') { socket.end(Buffer.concat([prefix, behavior.raw.subarray(0, 5)])); continue; }
              socket.write(Buffer.concat([prefix, behavior.raw, Buffer.from(`)\r\n${tag} OK fetched\r\n`)]));
              if (behavior.fetch === 'change-epoch') behavior.epoch++;
            } else if (command === 'LOGOUT') {
              socket.end(`* BYE synthetic peer closed\r\n${tag} OK logout\r\n`);
            } else if (command === 'NOOP') {
              socket.write(`${tag} OK noop\r\n`);
            } else {
              socket.write(`${tag} BAD unsupported synthetic command\r\n`);
            }
          }
        });
      });
      server.on('tlsClientError', () => { tlsFailures++; });
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      const port = server.address().port;
      imapTest.after(async () => {
        for (const socket of connections) socket.destroy();
        await new Promise(resolve => server.close(resolve));
      });
      const readers = new Set();
      imapTest.after(async () => { await Promise.all([...readers].map(reader => reader.close())); });
      function reader({ trust = true, servername = 'imap.larksuite.com' } = {}) {
        const value = adapter.createLarkCaseMailbox({ scope, address: 'taxfilings@jambofinance.com', password: 'synthetic-private-password' }, options => {
          factoryCalls++;
          assert.equal(options.host, 'imap.larksuite.com'); assert.equal(options.port, 993); assert.equal(options.secure, true);
          assert.equal(options.servername, 'imap.larksuite.com'); assert.equal(options.tls.rejectUnauthorized, true);
          assert.equal(options.tls.minVersion, 'TLSv1.2');
          assert.equal(options.logger, false); assert.equal(options.logRaw, false); assert.equal(options.emitLogs, false);
          for (const setting of ['disableAutoIdle', 'disableCompression', 'disableAutoEnable', 'disableBinary', 'disableIMAP4rev2']) assert.equal(options[setting], true);
          assert.equal(options.maxLiteralSize, 1024 * 1024); assert.equal(options.maxLineLength, 65536);
          assert.equal(options.maxResponseSize, 1024 * 1024 + 65536); assert.equal(options.maxResponseTokens, 8192);
          return new ImapFlow({ ...options, host: '127.0.0.1', port, servername,
            tls: { ...options.tls, servername, ...(trust ? { ca: certificate } : {}) } });
        });
        readers.add(value); return value;
      }
      async function waitFor(check) {
        const deadline = Date.now() + 3000;
        while (!check() && Date.now() < deadline) await delay(5);
        assert.equal(Boolean(check()), true, 'The loopback protocol operation must reach its bounded checkpoint');
      }
      async function use(overrides, work, factoryOptions) {
        reset(overrides);
        const value = reader(factoryOptions);
        try { return await work(value); } finally {
          await value.close(); readers.delete(value);
          await waitFor(() => connections.size === 0);
          assert.equal(commands.some(command => /^(SELECT|STORE|APPEND|COPY|MOVE|EXPUNGE|CLOSE|ENABLE|IDLE|COMPRESS|UID (?:STORE|COPY|MOVE|EXPUNGE))\b/.test(command)), false,
            'The Case adapter must never send mailbox mutations or enter an idle subscription');
        }
      }
      const lazy = reader();
      assert.equal(factoryCalls, 0, 'Creating the adapter cannot log in or open a socket');
      await lazy.close(); await lazy.close(); readers.delete(lazy);
      assert.equal(factoryCalls, 0);
      await imapTest.test('TLS validates both the trust chain and the Lark hostname', async () => {
        await use({}, async value => {
          await assert.rejects(value.probe(probe()), /Case mailbox operation could not complete/);
          assert.equal(commands.length, 0, 'Untrusted TLS must fail before authentication');
        }, { trust: false });
        await use({}, async value => {
          await assert.rejects(value.probe(probe()), /Case mailbox operation could not complete/);
          assert.equal(commands.length, 0, 'A hostname mismatch must fail before authentication');
        }, { servername: 'wrong-mailbox.example.test' });
        await waitFor(() => tlsFailures >= 2);
      });
      await imapTest.test('EXAMINE and BODY.PEEK preserve exact raw bytes despite an incorrect advertised size', async () => {
        await use({}, async value => {
          const snapshot = await value.probe(probe());
          assert.deepEqual(snapshot, { ...scope, uidValidity: 771, upperUid: 80, uids: [41] });
          const captured = await value.fetchRaw(41, { ...snapshot, uids: [...snapshot.uids] });
          const chunks = []; for await (const chunk of captured.chunks) chunks.push(chunk);
          assert.deepEqual(Buffer.concat(chunks), raw);
          assert.equal(captured.literalBytes, raw.length); assert.equal(captured.reportedSize, 1);
          assert.equal(captured.receivedAt.toISOString(), '2026-11-20T12:34:56.000Z');
          assert.ok(commands.some(command => /^EXAMINE INBOX\b/.test(command)));
          assert.equal(commands.filter(command => /^UID FETCH\b/.test(command)).length, 1);
          assert.ok(commands.some(command => /^UID FETCH 41 .*BODY\.PEEK\[\]/.test(command)));
          const fetched = behavior.fetchCalls;
          await assert.rejects(value.fetchRaw(40, snapshot), /Case mailbox operation could not complete/);
          assert.equal(behavior.fetchCalls, fetched, 'A UID outside the selected snapshot is never fetched');
        });
      });
      await imapTest.test('UID holes advance only through searched windows and a full batch stops at its 25th UID', async () => {
        await use({ nextUid: 9001, uids: Array.from({ length: 30 }, (_, i) => i * 2 + 2) }, async value => {
          const snapshot = await value.probe(probe());
          assert.deepEqual(searches, [[1, 4096]]); assert.equal(snapshot.upperUid, 50);
          assert.deepEqual(snapshot.uids, Array.from({ length: 25 }, (_, i) => i * 2 + 2));
        });
        await use({ nextUid: 9001, uids: [5000] }, async value => {
          const empty = await value.probe(probe());
          assert.deepEqual(empty.uids, []); assert.equal(empty.upperUid, 4096);
          const next = await value.probe(probe(4096));
          assert.deepEqual(searches, [[1, 4096], [4097, 8192]]);
          assert.deepEqual(next.uids, [5000]); assert.equal(next.upperUid, 8192);
        });
        await use({ nextUid: 42 }, async value => {
          const snapshot = await value.probe(probe(41));
          assert.equal(snapshot.upperUid, 41); assert.deepEqual(snapshot.uids, []); assert.deepEqual(searches, []);
        });
      });
      await imapTest.test('failed or partial searches and a read-write mailbox never become empty success', async () => {
        for (const search of ['refuse', 'malformed', 'incomplete']) await use({ search }, async value => {
          await assert.rejects(value.probe(probe()), /Case mailbox operation could not complete/);
          assert.equal(behavior.fetchCalls, 0);
        });
        await use({ readOnly: false }, async value => {
          await assert.rejects(value.probe(probe()), /Case mailbox operation could not complete/);
          assert.deepEqual(searches, []); assert.equal(behavior.fetchCalls, 0);
        });
      });
      await imapTest.test('UIDVALIDITY is rechecked after search and before and after the literal', async () => {
        await use({ search: 'change-epoch' }, async value => {
          const snapshot = await value.probe(probe());
          assert.equal(snapshot.uidValidity, 772); assert.deepEqual(snapshot.uids, []);
        });
        for (const when of ['before', 'during']) await use({}, async value => {
          const snapshot = await value.probe(probe());
          if (when === 'before') behavior.epoch = 772; else behavior.fetch = 'change-epoch';
          await assert.rejects(value.fetchRaw(41, snapshot), error => error instanceof adapter.CaseMailboxEpochChangedError && error.observedUidValidity === 772);
          assert.equal(behavior.fetchCalls, when === 'before' ? 0 : 1);
        });
      });
      await imapTest.test('oversize literals fail before a body is sent and incomplete or vanished messages fail closed', async () => {
        await use({ fetch: 'oversize' }, async value => {
          const snapshot = await value.probe(probe());
          await assert.rejects(value.fetchRaw(41, snapshot), error => error instanceof adapter.CaseMailboxOversizeError
            && error.uid === 41 && error.literalSize === adapter.maximumLarkCaseEmailBytes + 1);
        });
        for (const fetch of ['partial', 'missing']) await use({ fetch }, async value => {
          const snapshot = await value.probe(probe());
          await assert.rejects(value.fetchRaw(41, snapshot), /Case mailbox operation could not complete/);
        });
      });
      await imapTest.test('the composed pipeline parks typed literal and epoch failures without importing fabricated bytes', async () => {
        const { createCaseMailboxImportPipeline } = await import(pathToFileURL(join(engine.root, 'apps/worker/dist/case-mailbox.js')).href);
        for (const [fetch, reason] of [['oversize', 'oversize'], ['change-epoch', 'epoch-changed']]) {
          reset({ fetch });
          const leaseOwner = randomUUID();
          const row = { mailbox: scope.mailbox, folder: scope.folder, uid_validity: 771, last_uid: 0,
            fencing_generation: 0, enabled: true, parked_reason: null, lease_owner: null };
          let opened = 0, closed = 0, forbiddenIo = 0, observedEpoch = null;
          const forbidden = () => { forbiddenIo++; assert.fail('A typed fetch failure must not reach records, custody, MIME inspection or Case writes'); };
          const pipeline = createCaseMailboxImportPipeline({ enabled: true, scope, owner: leaseOwner, leaseSeconds: 30,
            database: { transaction: forbidden }, openRecordConnection: forbidden,
            async openStateConnection() {
              opened++; let connectionClosed = false;
              return { async query(text, values = []) {
                if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text) || /SELECT (set_config|pg_advisory_xact_lock)/.test(text)) return { rows: [], rowCount: 0 };
                assert.equal(values[0], scope.mailbox); assert.equal(values[1], 'INBOX');
                if (/SELECT lease_expires_at>clock_timestamp\(\) AS live/.test(text)) return { rows: [{ live: false }], rowCount: 1 };
                if (/^SELECT mailbox,folder,uid_validity/.test(text)) return { rows: [{ ...row }], rowCount: 1 };
                if (/SET fencing_generation=fencing_generation\+1/.test(text)) {
                  assert.equal(values[2], leaseOwner); row.fencing_generation++; row.lease_owner = leaseOwner;
                  return { rows: [{ ...row }], rowCount: 1 };
                }
                if (/SET parked_reason=\$7,observed_uid_validity=\$8/.test(text)) {
                  assert.equal(values[2], 771); assert.equal(values[3], 1); assert.equal(values[4], leaseOwner); assert.equal(values[5], 0);
                  row.parked_reason = values[6]; observedEpoch = values[7]; row.lease_owner = null;
                  return { rows: [], rowCount: 1 };
                }
                assert.fail('Unexpected synthetic source-state operation');
              }, async close() { assert.equal(connectionClosed, false); connectionClosed = true; closed++; } };
            },
            lark: { address: 'taxfilings@jambofinance.com', password: 'synthetic-private-password' },
            larkClientFactory: options => new ImapFlow({ ...options, host: '127.0.0.1', port,
              tls: { ...options.tls, ca: certificate } }),
            receiverEvidence: { profileId: 'synthetic-receiver', lookup: forbidden },
            references: { lookup: forbidden },
            custody: { storeId: 'synthetic-custody', bucket: 'synthetic-case-mail', expectedBucketOwner: '123456789012',
              region: 'us-east-2', kmsKeyArn: 'arn:aws:kms:us-east-2:123456789012:key/12345678-1234-4234-8234-123456789012', prefix: 'case-mail' },
            storageClients: { s3: { send: forbidden }, kms: { send: forbidden } },
          });
          try {
            assert.equal((await pipeline.start()).state, 'ready');
            const outcome = await pipeline.pollOnce();
            assert.equal(outcome.state, 'parked'); assert.equal(outcome.reason, reason);
            assert.equal(row.parked_reason, reason); assert.equal(row.lease_owner, null);
            assert.equal(row.last_uid, 0); assert.equal(forbiddenIo, 0);
            assert.equal(observedEpoch, reason === 'epoch-changed' ? 772 : null);
            assert.equal(behavior.fetchCalls, 1);
          } finally { await pipeline.stop(); await waitFor(() => connections.size === 0); }
          assert.equal(opened, closed);
          assert.equal(commands.some(command => /^(SELECT|STORE|APPEND|COPY|MOVE|EXPUNGE|CLOSE|UID (?:STORE|COPY|MOVE|EXPUNGE))\b/.test(command)), false);
        }
      });
      await imapTest.test('abort closes a pending read and shutdown is idempotent', async () => {
        for (const checkpoint of ['status', 'fetch']) await use({}, async value => {
          const abort = new AbortController();
          let pending;
          if (checkpoint === 'status') {
            behavior.status = 'hold'; pending = value.probe(probe(), abort.signal);
          } else {
            const snapshot = await value.probe(probe()); behavior.fetch = 'hold';
            pending = value.fetchRaw(41, snapshot, abort.signal);
          }
          const rejection = assert.rejects(pending, /Case mailbox operation was stopped/);
          await waitFor(() => checkpoint === 'status' ? behavior.statusCalls > 0 : behavior.fetchCalls > 0);
          abort.abort(); await rejection;
          await value.close(); await value.close();
        });
      });
    });

    await t.test('Lark reply capture and import link a trusted synthetic reply once and keep unsafe or stale mail in review', async (importTest) => {
      const importer = 'fixture_case_email_importer';
      const schema = 'database/tax-filing-case-email-imports';
      const service = 'server/tax-filing-cases/email-import';
      const captureService = 'server/tax-filing-cases/email-mailbox-capture';
      const stateService = 'server/tax-filing-cases/email-mailbox-state';
      const builtMailbox = new Map();
      for (const name of ['importer', 'capture', 'state']) builtMailbox.set(`@jambo-finance/case-mailbox/${name}`,
        await import(pathToFileURL(join(engine.root, 'packages/case-mailbox/dist', `${name}.js`)).href));
      const load = await loadSources(['database/authentication', 'database/staff-access', 'database/tax-filing-cases',
        'database/tax-filing-case-messages', schema, service, captureService, stateService], new Map(), undefined,
      { appDirectory: engine.sourceApp, bareReplacements: builtMailbox });
      const { importTaxFilingCaseEmail } = load(service);
      const { captureCaseMailboxBatch } = load(captureService);
      const { createCaseMailboxStateRepository } = load(stateService);
      const { createCaseMailboxCoordinator, createCaseMailboxImportPipeline } = await import(pathToFileURL(join(engine.root, 'apps/worker/dist/case-mailbox.js')).href);
      const { createCaseMailboxRecords } = await import(pathToFileURL(join(engine.root, 'packages/case-mailbox/dist/records.js')).href);
      const { generateDrizzleJson, generateMigration } = require('drizzle-kit/api');
      const { drizzle } = require('drizzle-orm/node-postgres');
      const { Client } = require('pg');
      const { AsyncLocalStorage } = await import('node:async_hooks');
      const snapshot = generateDrizzleJson(load(schema));
      assert.deepEqual(Object.keys(snapshot.tables).sort(), ['public.tax_filing_case_email_import', 'public.tax_filing_case_email_mailbox',
        'public.tax_filing_case_email_pending_reference']);
      for (const ddl of await generateMigration(generateDrizzleJson({}), snapshot)) {
        assert.match(ddl, /^(CREATE TABLE|CREATE (?:UNIQUE )?INDEX|ALTER TABLE)/);
        await owner.query(ddl);
      }
      await owner.query(`CREATE ROLE ${importer} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`);
      await owner.query(`GRANT SELECT (id,email,email_verified), UPDATE (updated_at) ON "user" TO ${importer};
      GRANT SELECT (id,workflow_state,last_message_number), UPDATE (last_message_number,updated_at) ON tax_filing_case TO ${importer};
      GRANT SELECT (tax_filing_case_id,user_id,revision,revoked_at) ON tax_filing_case_client_access TO ${importer};
      GRANT SELECT (id,tax_filing_case_id), INSERT ON tax_filing_case_message TO ${importer};
      GRANT SELECT (id,kind,state,tax_filing_case_id,case_message_id,requester_user_id,recipient_email,membership_revision,expires_at,provider_message_id)
        ON mail_delivery TO ${importer};
      GRANT SELECT, INSERT ON tax_filing_case_email_import TO ${importer};
      GRANT SELECT, INSERT, UPDATE(attempts,next_attempt_at,resolved_receipt_id,resolved_at,resolution_kind)
        ON tax_filing_case_email_pending_reference TO ${importer}`);
      const importerPool = new Pool({ ...owner.options, user: importer, max: 2, application_name: 'case_email_import_fixture' });
      let importerPoolClosed = false, importOpened = 0, importClosed = 0;
      const importConnections = new Set();
      async function closeImporterProbe() {
        if (!importerPoolClosed) { importerPoolClosed = true; await importerPool.end(); }
      }
      const rawDirectory = join(fixture.directory, 'raw-mail');
      await mkdir(rawDirectory, { mode: 0o700 });
      const inspections = new Map(), bindings = new Map(), deliveredReferences = new Map();
      const sha = raw => createHash('sha256').update(raw).digest('hex');
      const mailbox = 'lark-case-fixture';
      const scope = Object.freeze({ mailbox, folder: 'INBOX' });
      const sourceOwner = randomUUID(), cursorRole = 'fixture_case_email_cursor';
      const stateColumns = 'mailbox,folder,uid_validity,last_uid,fencing_generation,lease_owner,lease_expires_at,enabled,parked_reason,observed_uid_validity,updated_at';
      await owner.query(`GRANT SELECT (${stateColumns}), UPDATE(updated_at) ON tax_filing_case_email_mailbox TO ${importer};
        CREATE ROLE ${cursorRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
        GRANT SELECT (${stateColumns}), UPDATE(last_uid,fencing_generation,lease_owner,lease_expires_at,
          parked_reason,observed_uid_validity,updated_at) ON tax_filing_case_email_mailbox TO ${cursorRole};
        GRANT SELECT(id,mailbox,folder,uid_validity,uid,outcome) ON tax_filing_case_email_import TO ${cursorRole};
        GRANT SELECT(mailbox,folder,uid_validity,uid,resolved_at)
          ON tax_filing_case_email_pending_reference TO ${cursorRole}`);
      let cursorQueries = 0, cursorOpened = 0, cursorClosed = 0;
      const cursorConnections = new Set();
      async function openCursorConnection() {
        const connection = new Client({ ...owner.options, user: cursorRole, application_name: 'case_email_cursor_fixture' });
        await connection.connect(); cursorOpened += 1; cursorConnections.add(connection);
        let closed = false;
        return {
          query(text, values) { cursorQueries += 1; return connection.query(text, values); },
          async close() {
            assert.equal(closed, false, 'Every source-state connection closes exactly once'); closed = true;
            try { await connection.end(); } finally { cursorClosed += 1; cursorConnections.delete(connection); }
          },
        };
      }
      const repositoryFor = (configuredScope = scope, ownerId = sourceOwner) => createCaseMailboxStateRepository({
        scope: configuredScope, owner: ownerId, leaseSeconds: 300, openConnection: openCursorConnection,
      });
      const sourceRepository = repositoryFor();
      let recordOpened = 0, recordClosed = 0;
      const records = createCaseMailboxRecords({ scope, references: { async lookup({ parent }) {
        return deliveredReferences.get(parent) ?? [];
      } }, async openConnection() {
        const connection = new Client({ ...owner.options, user: importer, application_name: 'case_email_records_fixture' });
        await connection.connect(); recordOpened++;
        return { query: (text, values) => connection.query(text, values), async close() {
          await connection.end(); recordClosed++;
        } };
      } });
      await owner.query(`INSERT INTO tax_filing_case_email_mailbox(mailbox,folder,uid_validity,last_uid)
        VALUES($1,'INBOX',42,0)`, [mailbox]);
      const initiallyDisabled = await sourceRepository.load();
      assert.equal(initiallyDisabled.enabled, false); assert.equal(initiallyDisabled.cursor.fencingGeneration, 0);
      assert.equal((await sourceRepository.claim(initiallyDisabled.cursor)).state, 'unavailable');
      await owner.query('UPDATE tax_filing_case_email_mailbox SET enabled=true WHERE mailbox=$1', [mailbox]);
      const initialClaim = await sourceRepository.claim(initiallyDisabled.cursor);
      assert.equal(initialClaim.state, 'claimed'); assert.equal(initialClaim.cursor.fencingGeneration, 1);
      let custodyCalls = 0, inspectionCalls = 0;
      const admissions = [];
      const transactionState = new AsyncLocalStorage();
      const database = { async transaction(callback, options) {
        const invocation = transactionState.getStore();
        assert.ok(invocation, 'Each import has its own transaction-lifetime observation');
        invocation.active += 1;
        const connection = new Client({ ...owner.options, user: importer, application_name: 'case_email_import_fixture' });
        let connected = false;
        try {
          await connection.connect(); connected = true; importOpened += 1; importConnections.add(connection);
          return await drizzle({ client: connection }).transaction(transaction => callback({
            execute: transaction.execute.bind(transaction), query: connection.query.bind(connection),
          }), options);
        } finally {
          try { await connection.end(); }
          finally {
            if (connected) { importClosed += 1; importConnections.delete(connection); }
            invocation.active -= 1;
          }
        }
      } };
      async function noImporterTransaction() {
        assert.equal(transactionState.getStore()?.active, 0,
          'This import commits its native PostgreSQL admission before raw custody or MIME inspection');
      }
      async function authorizeSource(transaction, source, phase) {
        assert.ok(Object.isFrozen(source));
        assert.deepEqual(Object.keys(source).sort(), ['fencingGeneration', 'folder', 'mailbox', 'uid', 'uidValidity']);
        assert.ok(['before-preservation', 'before-write', 'before-commit'].includes(phase));
        admissions.push({ source, phase });
        return sourceRepository.authorizeSource(transaction, source, phase);
      }

      async function restoreLease(lastUid = checkpoint.lastUid, uidValidity = checkpoint.uidValidity,
        fencingGeneration = checkpoint.fencingGeneration) {
        await owner.query(`UPDATE tax_filing_case_email_mailbox SET enabled=true,uid_validity=$2,
          fencing_generation=$3,lease_owner=$5::uuid,lease_expires_at=clock_timestamp()+interval '5 minutes',
          parked_reason=NULL,observed_uid_validity=NULL,last_uid=$4 WHERE mailbox=$1`,
        [mailbox, uidValidity, fencingGeneration, lastUid, sourceOwner]);
      }
      async function waitForImporterBlock(blockerPid) {
        for (let attempt = 0; attempt < 200; attempt++) {
          const { rows: [row] } = await owner.query(`SELECT pid FROM pg_stat_activity
            WHERE usename=$1 AND $2=ANY(pg_blocking_pids(pid))`, [importer, blockerPid]);
          if (row) return row.pid;
          await delay(10);
        }
        assert.fail('The importer did not reach the expected PostgreSQL lock wait');
      }
      async function waitForLeaseExpiry() {
        for (let attempt = 0; attempt < 300; attempt++) {
          const { rows: [row] } = await owner.query(`SELECT clock_timestamp()>=lease_expires_at AS expired
            FROM tax_filing_case_email_mailbox WHERE mailbox=$1`, [mailbox]);
          if (row.expired) return;
          await delay(10);
        }
        assert.fail('The synthetic lease did not expire');
      }
      const storeId = 'private-fixture';
      const versionPath = (key, version) => join(rawDirectory, `${key}.${version}`);
      async function restoreRaw({ raw_store_id, raw_object_key, raw_object_version, raw_byte_count, raw_sha256 }) {
        assert.equal(raw_store_id, storeId);
        const path = versionPath(raw_object_key, raw_object_version);
        assert.equal((await stat(path)).mode & 0o777, 0o600);
        const bytes = await readFile(path);
        assert.equal(bytes.length, raw_byte_count);
        assert.equal(sha(bytes), raw_sha256);
        return bytes;
      }
      const ports = {
        database,
        scope,
        authorizeSource,
        async inspect(raw) {
          inspectionCalls += 1;
          await noImporterTransaction();
          assert.ok(inspections.has(sha(raw)), 'Fixture supplies inspection and verified sender facts for exact MIME bytes');
          return inspections.get(sha(raw));
        },
        async findNoticeBindings({ mailbox: sourceMailbox, parent }) {
          return sourceMailbox === mailbox ? bindings.get(parent) ?? [] : [];
        },
        async preserveRaw({ mailbox, bytes, sha256 }) {
          custodyCalls += 1;
          await noImporterTransaction();
          assert.equal(sha(bytes), sha256);
          const objectKey = `${mailbox}-${sha256}`;
          const objectVersion = 'fixture-v1';
          const path = versionPath(objectKey, objectVersion);
          const temporary = join(rawDirectory, randomUUID());
          await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
          try { await link(temporary, path); }
          catch (error) { if (error.code !== 'EEXIST') throw error; }
          finally { await unlink(temporary); }
          const restored = await readFile(path);
          assert.deepEqual(restored, bytes);
          return { storeId, objectKey, objectVersion, byteCount: restored.length, sha256: sha(restored) };
        },
      };
      let nextUid = 1;
      function reply(sender, parent, options = {}) {
        const { messageId = `<${randomUUID()}@example.invalid>`, body = 'Synthetic reply received by email.',
          authenticatedDirectSender = sender, attachments = false, quoted = '' } = options;
        const content = attachments
          ? 'Content-Type: multipart/mixed; boundary="fixture"\r\n\r\n--fixture\r\nContent-Type: text/plain\r\n\r\n'
            + body + '\r\n--fixture\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="dummy.bin"\r\n'
            + '\r\nContent-Transfer-Encoding: base64\r\n\r\nZHVtbXk=\r\n--fixture--'
          : `Content-Type: text/plain; charset=utf-8\r\n\r\n${body}${quoted}`;
        const raw = Buffer.from(`From: ${sender}\r\nMessage-ID: ${messageId}\r\nIn-Reply-To: ${parent}\r\n${content}\r\n`);
        inspections.set(sha(raw), { messageId, inReplyTo: parent, plainReply: body, attachments, authenticatedDirectSender });
        return { mailbox, folder: 'INBOX', uidValidity: 42, uid: nextUid++, fencingGeneration: 1,
          receivedAt: new Date(), raw };
      }
      async function notice(participant) {
        const filing = await newCase([participant]);
        await runtime.replyAsStaff(staff.headers, staffCommand(filing), policy);
        const [delivery] = await deliveries(filing);
        const parent = `<${randomUUID()}@example.invalid>`;
        const requestId = 'fake-provider-case-request';
        const { createZeptoMailSender } = await import('@jambo-finance/mail/transport');
        let inbox;
        const send = createZeptoMailSender({ apiUrl: 'https://cpaas.zoho.com/v1.1/email',
          sendToken: 'fixture-token', fromAddress: 'notices@example.invalid', replyToAddress: 'lark@example.invalid' },
        async (_url, options) => {
          const request = JSON.parse(options.body);
          assert.equal(request.client_reference, delivery.id);
          assert.deepEqual(request.to, [{ email_address: { address: delivery.recipient_email } }]);
          assert.deepEqual(request.reply_to, [{ address: engine.mail.get('@jambo-finance/mail/contracts').taxFilingCaseReplyAddress }]);
          inbox = { deliveryId: request.client_reference, rfcMessageId: parent,
            raw: Buffer.from(`Message-ID: ${parent}\r\nReply-To: ${request.reply_to[0].address}\r\n\r\n${request.textbody}`) };
          return Response.json({ data: [{ code: 'EM_104' }], request_id: requestId });
        });
        mail.setTransport(send);
        try { assert.equal((await mail.processor(delivery.id)).state, 'accepted'); }
        finally { mail.setTransport(async message => { mail.captured.push(message); return `synthetic-provider-${mail.captured.length}`; }); }
        const [stored] = (await owner.query('SELECT provider_message_id,expires_at FROM mail_delivery WHERE id=$1', [delivery.id])).rows;
        assert.equal(stored.provider_message_id, 'zeptomail:' + requestId);
        assert.ok(inbox.raw.includes(`Message-ID: ${parent}`));
        assert.notEqual(inbox.rfcMessageId, stored.provider_message_id);
        bindings.set(inbox.rfcMessageId, [{ deliveryId: inbox.deliveryId, expiresAt: new Date(stored.expires_at) }]);
        deliveredReferences.set(inbox.rfcMessageId, [{ kind: 'delivered-rfc', mailbox, messageId: inbox.rfcMessageId,
          rawSha256: sha(inbox.raw), deliveryId: inbox.deliveryId, recipientEmail: delivery.recipient_email,
          expiresAt: new Date(stored.expires_at) }]);
        return { filing, parent, delivery, requestId };
      }
      const importWithPorts = (capture, adapter = ports) => transactionState.run({ active: 0 },
        () => importTaxFilingCaseEmail(capture, adapter));
      const ingest = capture => importWithPorts(capture);
      let checkpoint = initialClaim.cursor;
      let checkpointAvailable = true, loseCheckpointAck = false;
      async function advance(expected, next, receipt) {
        assert.ok(Object.isFrozen(expected) && Object.isFrozen(next));
        assert.deepEqual(expected, checkpoint);
        if (!checkpointAvailable) return false;
        const changed = await sourceRepository.advance(expected, next, receipt);
        if (!changed || loseCheckpointAck) return false;
        checkpoint = next;
        return true;
      }

      function source(captures, { uidValidity = checkpoint.uidValidity, failUid, wrongEpochUid, list, literalBytes } = {}) {
        const fetched = [];
        const upperUid = Math.max(checkpoint.lastUid, ...captures.map(capture => capture.uid));
        return { fetched, mailbox, uidValidity, upperUid,
          async nextUids(after, through, limit) {
            assert.equal(limit, 25);
            assert.equal(through, upperUid);
            return list ?? captures.filter(capture => capture.uid > after).map(capture => capture.uid);
          },
          async fetchRaw(uid) {
            fetched.push(uid);
            const capture = captures.find(item => item.uid === uid);
            const raw = capture.raw;
            async function* chunks() {
              yield raw.subarray(0, 17);
              if (uid !== failUid) yield raw.subarray(17);
            }
            return { uid, uidValidity: uid === wrongEpochUid ? uidValidity + 1 : uidValidity, receivedAt: capture.receivedAt,
              literalBytes: literalBytes ?? raw.length, reportedSize: raw.length + 13, chunks: chunks() };
          },
        };
      }
      const poll = (adapter, importPorts = ports) => transactionState.run({ active: 0 },
        () => captureCaseMailboxBatch(adapter, checkpoint, advance, importPorts));
      const stagedCoordinators = [];
      async function reviewed(capture, reason) {
        const result = await ingest(capture);
        assert.deepEqual([result.outcome, result.reviewReason, result.caseMessageId], ['review', reason, null]);
      }
      try {
        await assert.rejects(() => pool.query('SELECT raw_object_key FROM tax_filing_case_email_import'), { code: '42501' });
        for (const statement of ['SELECT * FROM session', 'UPDATE "user" SET email=email WHERE false',
          'UPDATE tax_filing_case_client_access SET revision=revision WHERE false', 'DELETE FROM tax_filing_case_email_import WHERE false',
          'UPDATE mail_delivery SET state=state WHERE false',
          'UPDATE tax_filing_case_email_mailbox SET fencing_generation=fencing_generation WHERE false',
          'UPDATE tax_filing_case_email_mailbox SET enabled=enabled WHERE false']) {
          await assert.rejects(() => importerPool.query(statement), { code: '42501' });
        }
        await closeImporterProbe();
        const cursorProbe = await openCursorConnection();
        try {
          for (const statement of ['SELECT * FROM "user"', 'SELECT body FROM tax_filing_case_message',
            'SELECT raw_object_key FROM tax_filing_case_email_import',
            'UPDATE tax_filing_case_email_mailbox SET enabled=enabled WHERE false',
            'UPDATE tax_filing_case_email_mailbox SET uid_validity=uid_validity WHERE false',
            "INSERT INTO tax_filing_case_email_mailbox(mailbox,folder,uid_validity,last_uid) VALUES('forbidden','INBOX',42,0)",
            'DELETE FROM tax_filing_case_email_mailbox WHERE false']) {
            await assert.rejects(() => cursorProbe.query(statement), { code: '42501' });
          }
        } finally { await cursorProbe.close(); }
        const { filing, parent, delivery, requestId } = await notice(client);
        const { filing: otherFiling } = await notice(client);
        assert.deepEqual(await records.findNoticeBindings({ mailbox, parent }), bindings.get(parent),
          'Trusted delivered-RFC evidence is checked against the actual accepted Case delivery');
        assert.deepEqual(await records.findNoticeBindings({ mailbox, parent: `<${requestId}@example.invalid>` }), [],
          'A provider request identifier is never an outbound RFC message identifier');
        const verifiedReference = deliveredReferences.get(parent)[0];
        for (const change of [{ kind: 'provider-request' }, { recipientEmail: 'other@example.invalid' },
          { deliveryId: randomUUID() }]) {
          deliveredReferences.set(parent, [{ ...verifiedReference, ...change }]);
          assert.deepEqual(await records.findNoticeBindings({ mailbox, parent }), []);
        }
        deliveredReferences.set(parent, [verifiedReference, { ...verifiedReference }]);
        assert.equal((await records.findNoticeBindings({ mailbox, parent })).length, 2,
          'Ambiguous trusted reference records remain ambiguous instead of selecting one');
        deliveredReferences.set(parent, [verifiedReference]);
        assert.equal(await records.lookupReceipt({ mailbox, sha256: '0'.repeat(64) }), null);
        const before = await state(filing);
        const otherBefore = await state(otherFiling);
        const quoted = '\r\n\r\n> Synthetic quoted outbound notice context.';
        const capture = reply(delivery.recipient_email, parent, { quoted });
        assert.equal((await stat(rawDirectory)).mode & 0o777, 0o700);
        const unauthorized = /Case mailbox source is not currently authorized/;
        const assertUntouched = async () => {
          assert.deepEqual(await state(filing), before);
          assert.equal((await owner.query('SELECT id FROM tax_filing_case_email_import')).rowCount, 0);
          assert.equal(checkpoint.lastUid, 0);
        };
        const invalidCalls = { custodyCalls, inspectionCalls, admissions: admissions.length };
        for (const fencingGeneration of [undefined, null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
          await assert.rejects(() => ingest({ ...capture, fencingGeneration }), /Invalid bounded mail capture/);
        }
        for (const [input, adapter] of [
          [{ ...capture, mailbox: 'outside-case-scope' }, ports],
          [{ ...capture, folder: 'Other' }, ports],
          [capture, { ...ports, scope: { mailbox: 'outside-case-scope', folder: 'INBOX' } }],
          [capture, { ...ports, authorizeSource: undefined }],
        ]) await assert.rejects(() => importWithPorts(input, adapter), /Invalid bounded mail capture/);
        assert.deepEqual({ custodyCalls, inspectionCalls, admissions: admissions.length }, invalidCalls);
        const invalidCursorSource = source([capture]);
        for (const invalid of [{ fencingGeneration: 0 }, { folder: 'Other' }, { mailbox: 'outside-case-scope' }]) {
          await assert.rejects(() => captureCaseMailboxBatch(invalidCursorSource, { ...checkpoint, ...invalid }, advance, ports),
            /Invalid Case mailbox checkpoint/);
        }
        assert.deepEqual(invalidCursorSource.fetched, []);
        await assert.rejects(() => importWithPorts(capture, { ...ports, authorizeSource: async () => 1 }), unauthorized);
        for (const mutate of [
          () => owner.query('UPDATE tax_filing_case_email_mailbox SET enabled=false'),
          () => owner.query('UPDATE tax_filing_case_email_mailbox SET fencing_generation=2'),
          () => owner.query('UPDATE tax_filing_case_email_mailbox SET uid_validity=43'),
          () => owner.query("UPDATE tax_filing_case_email_mailbox SET lease_expires_at=clock_timestamp()-interval '1 second'"),
        ]) {
          const calls = { custodyCalls, inspectionCalls };
          await mutate();
          try { await assert.rejects(() => poll(source([capture])), unauthorized); }
          finally { await restoreLease(); }
          assert.deepEqual({ custodyCalls, inspectionCalls }, calls, 'Rejected source cannot copy or inspect raw mail');
          await assertUntouched();
        }
        for (const mutate of [
          () => owner.query('UPDATE tax_filing_case_email_mailbox SET fencing_generation=2'),
          () => owner.query("UPDATE tax_filing_case_email_mailbox SET lease_expires_at=clock_timestamp()-interval '1 second'"),
        ]) {
          try {
            await assert.rejects(() => poll(source([capture]), { ...ports, async preserveRaw(input) {
              const receipt = await ports.preserveRaw(input);
              await mutate();
              return receipt;
            } }), unauthorized);
          } finally { await restoreLease(); }
          await assertUntouched();
        }

        // A lock wait must observe replacement lease facts, not the predicate
        // evaluated when the old reader first attempted to acquire its lock.
        const leaseGate = await owner.connect();
        let replacing;
        try {
          await leaseGate.query('BEGIN');
          await leaseGate.query('SELECT mailbox FROM tax_filing_case_email_mailbox WHERE mailbox=$1 FOR UPDATE', [mailbox]);
          const calls = custodyCalls;
          replacing = ingest(capture).then(value => ({ value }), error => ({ error }));
          await waitForImporterBlock(leaseGate.processID);
          await leaseGate.query('UPDATE tax_filing_case_email_mailbox SET fencing_generation=2 WHERE mailbox=$1', [mailbox]);
          await leaseGate.query('COMMIT');
          assert.match((await replacing).error?.message ?? '', unauthorized);
          assert.equal(custodyCalls, calls);
          await assertUntouched();
        } finally {
          await leaseGate.query('ROLLBACK'); leaseGate.release();
          if (replacing) await replacing;
          await restoreLease();
        }

        const caseGate = await owner.connect();
        let expiring;
        try {
          await caseGate.query('BEGIN');
          await caseGate.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.id]);
          await owner.query("UPDATE tax_filing_case_email_mailbox SET lease_expires_at=clock_timestamp()+interval '2 seconds'");
          expiring = ingest(capture).then(value => ({ value }), error => ({ error }));
          await waitForImporterBlock(caseGate.processID);
          await waitForLeaseExpiry();
          await caseGate.query('COMMIT');
          assert.match((await expiring).error?.message ?? '', unauthorized);
          await assertUntouched();
        } finally {
          await caseGate.query('ROLLBACK'); caseGate.release();
          if (expiring) await expiring;
          await restoreLease();
        }

        const quietCalls = { custodyCalls, inspectionCalls, admissions: admissions.length };
        const empty = await poll(source([]));
        assert.equal(empty.state, 'complete'); assert.deepEqual(empty.receipts, []);
        assert.deepEqual({ custodyCalls, inspectionCalls, admissions: admissions.length }, quietCalls);
        await assertUntouched();
        for (const mismatch of [{ storeId: '' }, { objectVersion: 'null' }, { byteCount: 0 }, { sha256: '0'.repeat(64) }]) {
          await assert.rejects(() => poll(source([capture]), {
            ...ports, preserveRaw: async input => ({ ...await ports.preserveRaw(input), ...mismatch }),
          }), /Invalid private raw mail receipt/);
        }
        assert.equal(checkpoint.lastUid, 0);
        assert.deepEqual(await state(filing), before);
        assert.equal((await owner.query('SELECT id FROM tax_filing_case_email_import')).rowCount, 0);
        checkpointAvailable = false;
        try { await assert.rejects(() => poll(source([capture])), /checkpoint changed/); }
        finally { checkpointAvailable = true; }
        assert.equal(checkpoint.lastUid, 0);
        assert.equal((await state(filing)).messages, before.messages + 1);
        const firstBatch = await poll(source([capture]));
        assert.equal(firstBatch.state, 'complete');
        const [{ receipt: first, reportedSizeMismatch, capturedBytes }] = firstBatch.receipts;
        assert.equal(reportedSizeMismatch, true);
        assert.equal(capturedBytes, capture.raw.length);
        assert.equal(checkpoint.lastUid, capture.uid);
        const [replay, replayConcurrent] = await Promise.all([ingest(capture), ingest(capture)]);
        assert.deepEqual(first, replay);
        assert.deepEqual(first, replayConcurrent);
        assert.equal(first.outcome, 'imported');
        assert.deepEqual(await state(filing), { ...before, last_message_number: String(BigInt(before.last_message_number) + 1n),
          messages: before.messages + 1 });
        const provenance = (await owner.query('SELECT * FROM tax_filing_case_email_import WHERE id=$1', [first.id])).rows[0];
        assert.equal(provenance.outbound_delivery_id, delivery.id);
        assert.equal(provenance.case_message_id, first.caseMessageId);
        assert.equal(provenance.raw_sha256, sha(capture.raw));
        assert.equal(provenance.raw_byte_count, capture.raw.length);
        assert.equal(provenance.raw_object_version, 'fixture-v1');
        assert.deepEqual(await records.lookupReceipt({ mailbox, sha256: provenance.raw_sha256 }), {
          storeId: provenance.raw_store_id, objectKey: provenance.raw_object_key,
          objectVersion: provenance.raw_object_version, byteCount: provenance.raw_byte_count,
          sha256: provenance.raw_sha256,
        }, 'Raw custody retries resolve the exact durable ledger version, not a latest object');
        assert.equal(recordOpened, recordClosed, 'Every short records read closes its restricted connection');
        assert.deepEqual(await state(otherFiling), otherBefore);
        await writeFile(versionPath(provenance.raw_object_key, 'fixture-v2'), 'Synthetic newer bytes', { mode: 0o600 });
        const restored = await restoreRaw(provenance);
        assert.deepEqual(restored, capture.raw);
        assert.ok(restored.includes(quoted));
        await assert.rejects(() => restoreRaw({ ...provenance, raw_object_version: 'fixture-missing' }), { code: 'ENOENT' });
        await writeFile(versionPath(provenance.raw_object_key, 'fixture-corrupt'), Buffer.alloc(capture.raw.length), { mode: 0o600 });
        await assert.rejects(() => restoreRaw({ ...provenance, raw_object_version: 'fixture-corrupt' }), { code: 'ERR_ASSERTION' });
        const view = await runtime.readClientCaseConversation(client.headers, { taxFilingCaseId: filing.id, ...binding(client) });
        const added = view.workspace.messages.find(message => message.id === first.caseMessageId);
        assert.equal(added.body, 'Synthetic reply received by email.');
        assert.equal(added.authorUserId, client.userId);
        const finalDenied = { ...ports, async authorizeSource(transaction, source, phase) {
          const admitted = await ports.authorizeSource(transaction, source, phase);
          return phase === 'before-commit' ? false : admitted;
        } };
        const beforeFinalDenial = await state(filing);
        const ledgerBeforeFinalDenial = (await owner.query('SELECT id FROM tax_filing_case_email_import')).rowCount;
        for (const pending of [capture,
          { ...capture, uid: nextUid++ },
          reply(delivery.recipient_email, parent, { attachments: true }),
          reply(delivery.recipient_email, parent, { body: 'Synthetic CASE-0513699-K7M4 final admission rollback.' }),
        ]) {
          const phases = admissions.length;
          await assert.rejects(() => importWithPorts(pending, finalDenied), unauthorized);
          assert.deepEqual(admissions.slice(phases).map(item => item.phase),
            ['before-preservation', 'before-write', 'before-commit']);
          assert.deepEqual(await state(filing), beforeFinalDenial);
          assert.equal((await owner.query('SELECT id FROM tax_filing_case_email_import')).rowCount, ledgerBeforeFinalDenial,
            'Replay, duplicate, review and ordinary import all recheck admission before completion');
        }

        await importTest.test('Case import cancellation prevents late evidence writes and rolls back blocked or final-phase writes', async () => {
          const initialCaseState = await state(filing);
          const initialLedgerCount = (await owner.query('SELECT id FROM tax_filing_case_email_import')).rowCount;
          const initialCheckpoint = checkpoint;
          const cursorSnapshot = async () => (await owner.query(`SELECT last_uid,fencing_generation
            FROM tax_filing_case_email_mailbox WHERE mailbox=$1`, [mailbox])).rows[0];
          const initialDurableCursor = await cursorSnapshot();
          async function unchanged() {
            assert.deepEqual(await state(filing), initialCaseState);
            assert.equal((await owner.query('SELECT id FROM tax_filing_case_email_import')).rowCount, initialLedgerCount);
            assert.deepEqual(checkpoint, initialCheckpoint);
            assert.deepEqual(await cursorSnapshot(), initialDurableCursor,
              'Canceled imports cannot acknowledge or advance a source checkpoint');
          }
          for (const step of ['inspect', 'findNoticeBindings']) {
            const abort = new AbortController();
            let entered, release, lateCompleted;
            const evidenceEntered = new Promise(resolve => { entered = resolve; });
            const evidenceGate = new Promise(resolve => { release = resolve; });
            const evidenceCompleted = new Promise(resolve => { lateCompleted = resolve; });
            const phases = admissions.length;
            const pending = importWithPorts(reply(delivery.recipient_email, parent,
              { body: `Synthetic canceled ${step} evidence.` }), { ...ports, signal: abort.signal,
              async [step](...args) {
                entered();
                try { await evidenceGate; return await ports[step](...args); }
                finally { lateCompleted(); }
              },
            }).then(value => ({ value }), error => ({ error }));
            try {
              await evidenceEntered;
              abort.abort();
              assert.ok((await pending).error, 'Cancellation interrupts an evidence wait even when its port ignores the signal');
              await unchanged();
              release(); await evidenceCompleted;
              await unchanged();
              assert.deepEqual(admissions.slice(phases).map(item => item.phase), ['before-preservation'],
                'A late evidence result cannot start the native write transaction');
            } finally { release(); await evidenceCompleted; await pending; }
          }
          for (const resource of ['user', 'case']) {
            const abort = new AbortController();
            const gate = await owner.connect();
            let pending;
            try {
              await gate.query('BEGIN');
              if (resource === 'user') await gate.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [client.userId]);
              else await gate.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.id]);
              pending = importWithPorts(reply(delivery.recipient_email, parent,
                { body: `Synthetic canceled ${resource} lock wait.` }), { ...ports, signal: abort.signal })
                .then(value => ({ value }), error => ({ error }));
              await waitForImporterBlock(gate.processID);
              abort.abort();
              await gate.query('COMMIT');
              assert.ok((await pending).error, 'A write canceled during a native authorization lock wait must roll back');
              await unchanged();
            } finally {
              await gate.query('ROLLBACK'); gate.release();
              if (pending) await pending;
            }
          }
          const finalAbort = new AbortController();
          let finalAdmission = false;
          await assert.rejects(() => importWithPorts(reply(delivery.recipient_email, parent,
            { body: 'Synthetic canceled after final source admission.' }), { ...ports, signal: finalAbort.signal,
            async authorizeSource(transaction, source, phase) {
              const permitted = await ports.authorizeSource(transaction, source, phase);
              if (phase === 'before-commit') { finalAdmission = true; finalAbort.abort(); }
              return permitted;
            },
          }));
          assert.equal(finalAdmission, true);
          await unchanged();
        });

        // Simulate a committed checkpoint whose acknowledgment was lost. A
        // stale in-memory cursor cannot overwrite it; reloading recovers safely.
        const lostAck = { ...capture, uid: nextUid++ };
        const cursorBeforeLostAck = checkpoint;
        loseCheckpointAck = true;
        try { await assert.rejects(() => poll(source([lostAck])), /checkpoint changed/); }
        finally { loseCheckpointAck = false; }
        assert.deepEqual(checkpoint, cursorBeforeLostAck);
        const { rows: [durable] } = await owner.query(`SELECT last_uid FROM tax_filing_case_email_mailbox WHERE mailbox=$1`, [mailbox]);
        assert.equal(Number(durable.last_uid), lostAck.uid);
        const recovered = await ingest(lostAck);
        assert.equal(recovered.outcome, 'duplicate');
        assert.deepEqual(await ingest(capture), first);
        assert.equal((await state(filing)).messages, before.messages + 1);
        checkpoint = Object.freeze({ ...checkpoint, lastUid: Number(durable.last_uid) });
        const afterLostAck = { ...capture, uid: nextUid++ };
        const afterLostAckReceipt = await ingest(afterLostAck);
        const nextAfterLostAck = Object.freeze({ ...checkpoint, lastUid: afterLostAck.uid });
        assert.equal(await advance(checkpoint, nextAfterLostAck, { id: randomUUID() }), false);
        assert.equal(await advance(checkpoint, nextAfterLostAck, first), false,
          'A receipt for another UID cannot acknowledge this source');
        assert.equal(await sourceRepository.renew(Object.freeze({ ...checkpoint, lastUid: checkpoint.lastUid + 1 })), false);
        const rolledBackId = randomUUID(), rolledBackUid = nextUid++, receiptConnection = await owner.connect();
        try {
          await receiptConnection.query('BEGIN');
          await receiptConnection.query(`INSERT INTO tax_filing_case_email_import(id,mailbox,folder,uid_validity,uid,
            raw_sha256,raw_byte_count,raw_store_id,raw_object_key,raw_object_version,received_at,outcome)
            SELECT $1,mailbox,folder,uid_validity,$2,raw_sha256,raw_byte_count,raw_store_id,raw_object_key,
              raw_object_version,received_at,'duplicate' FROM tax_filing_case_email_import WHERE id=$3`,
          [rolledBackId, rolledBackUid, first.id]);
          await receiptConnection.query('ROLLBACK');
        } finally { receiptConnection.release(); }
        assert.equal(await advance(checkpoint, Object.freeze({ ...checkpoint, lastUid: rolledBackUid }), { id: rolledBackId }), false,
          'An uncommitted or rolled-back receipt cannot move the durable cursor');
        await owner.query('UPDATE tax_filing_case_email_mailbox SET fencing_generation=2');
        const staleAdmissions = admissions.length;
        try {
          await assert.rejects(() => ingest(capture), unauthorized);
          assert.equal(admissions.length, staleAdmissions + 1);
          assert.equal(await advance(checkpoint, nextAfterLostAck, afterLostAckReceipt), false,
            'An old generation cannot advance a committed checkpoint');
        } finally {
          await restoreLease();
        }
        const afterRecoveryAdmissions = admissions.length;
        assert.deepEqual((await poll(source([]))).receipts, []);
        assert.equal(admissions.length, afterRecoveryAdmissions);
        const unrelated = await person('Synthetic unrelated case reader');
        await assert.rejects(() => runtime.readClientCaseConversation(unrelated.headers,
          { taxFilingCaseId: filing.id, ...binding(unrelated) }), { statusCode: 403 });

        const reset = source([{ ...capture, uid: 1 }], { uidValidity: 43 });
        assert.deepEqual(await poll(reset), { state: 'epoch-changed', observedUidValidity: 43 });
        assert.deepEqual(reset.fetched, []);
        assert.equal(checkpoint.uidValidity, 42);
        const beforeReset = checkpoint;
        checkpoint = Object.freeze({ ...checkpoint, uidValidity: 43, lastUid: 0 }); // Explicit operator reset in fixture.
        await restoreLease();
        assert.equal((await poll(reset)).receipts[0].receipt.outcome, 'duplicate');
        checkpoint = beforeReset;
        await restoreLease();
        const conflicting = reply(delivery.recipient_email, parent, { body: 'Changed at the same UID.' });
        await reviewed({ ...conflicting, uid: capture.uid }, 'uid-conflict');
        await reviewed(reply(delivery.recipient_email, parent, {
          messageId: provenance.internet_message_id, body: 'Same message ID with different bytes.',
        }), 'message-id-conflict');
        await reviewed(reply(delivery.recipient_email, parent, { authenticatedDirectSender: null }), 'untrusted-sender');
        await reviewed(reply('forwarder@example.invalid', parent), 'stale-recipient');
        await reviewed(reply(delivery.recipient_email, '<unknown@example.invalid>'), 'unmatched-reference');
        await reviewed(reply(delivery.recipient_email, `<${requestId}@example.invalid>`), 'unmatched-reference');
        bindings.set('<ambiguous@example.invalid>', [...bindings.get(parent), ...bindings.get(parent)]);
        const ambiguous = reply(delivery.recipient_email, '<ambiguous@example.invalid>');
        const attached = reply(delivery.recipient_email, parent, { attachments: true });
        const previousCheckpoint = checkpoint;
        const partial = source([ambiguous, attached], { failUid: ambiguous.uid });
        await assert.rejects(() => poll(partial), /MIME literal was incomplete/);
        assert.deepEqual(partial.fetched, [ambiguous.uid]);
        assert.deepEqual(checkpoint, previousCheckpoint);
        const wrongEpoch = source([ambiguous, attached], { wrongEpochUid: ambiguous.uid });
        assert.deepEqual(await poll(wrongEpoch), { state: 'epoch-changed', observedUidValidity: 43 });
        assert.deepEqual(wrongEpoch.fetched, [ambiguous.uid]);
        assert.deepEqual(checkpoint, previousCheckpoint);
        const badOrder = source([ambiguous, attached], { list: [attached.uid, ambiguous.uid] });
        await assert.rejects(() => poll(badOrder), /UID batch/);
        assert.deepEqual(badOrder.fetched, []);
        const aboveFence = source([ambiguous, attached], { list: [attached.uid + 1] });
        await assert.rejects(() => poll(aboveFence), /UID batch/);
        assert.deepEqual(aboveFence.fetched, []);
        const movingFence = source([ambiguous, attached], { list: [attached.uid + 1] });
        const nextMovingUids = movingFence.nextUids;
        movingFence.nextUids = async (...args) => {
          const found = await nextMovingUids(...args);
          movingFence.upperUid = attached.uid + 1;
          return found;
        };
        await assert.rejects(() => poll(movingFence), /UID batch/);
        assert.deepEqual(movingFence.fetched, [], 'A mutable adapter cannot move the captured UID ceiling');
        const oversized = await poll(source([ambiguous], { literalBytes: 1024 * 1024 + 1 }));
        assert.equal(oversized.state, 'blocked'); assert.equal(oversized.reason, 'oversize');
        assert.equal(oversized.uid, ambiguous.uid);
        await assert.rejects(() => poll(source([ambiguous], { literalBytes: ambiguous.raw.length - 1 })), /exceeded its length/);
        assert.deepEqual(checkpoint, previousCheckpoint);
        const reviews = await poll(source([ambiguous, attached]));
        assert.deepEqual(reviews.receipts.map(({ receipt }) => [receipt.outcome, receipt.reviewReason]),
          [['review', 'ambiguous-reference'], ['review', 'attachments']]);
        assert.equal(checkpoint.lastUid, attached.uid);
        const copied = [{ ...capture, uid: nextUid++ }, { ...capture, uid: nextUid++ }];
        const mutableUids = copied.map(item => item.uid);
        const copiedList = source(copied, { list: mutableUids });
        const fetchCopied = copiedList.fetchRaw;
        copiedList.fetchRaw = async uid => {
          mutableUids.splice(1, 1, nextUid + 100); mutableUids.push(nextUid + 101);
          return fetchCopied(uid);
        };
        assert.deepEqual((await poll(copiedList)).receipts.map(item => item.receipt.outcome), ['duplicate', 'duplicate']);
        assert.deepEqual(copiedList.fetched, copied.map(item => item.uid),
          'Mutating the returned UID array during fetch cannot change the bounded batch');
        const [rawAttachment] = (await owner.query('SELECT * FROM tax_filing_case_email_import WHERE raw_sha256=$1', [sha(attached.raw)])).rows;
        const restoredAttachment = await restoreRaw(rawAttachment);
        assert.deepEqual(restoredAttachment, attached.raw);
        const [, encoded] = /Content-Transfer-Encoding: base64\r\n\r\n([^\r\n]+)/.exec(restoredAttachment.toString('ascii'));
        assert.equal(Buffer.from(encoded, 'base64').toString('ascii'), 'dummy');
        assert.equal((await state(filing)).messages, before.messages + 1);

        bindings.get(parent)[0].expiresAt = new Date('2000-01-01T00:00:00Z');
        await reviewed(reply(delivery.recipient_email, parent), 'expired-reference');
        bindings.get(parent)[0].expiresAt = new Date('2099-01-01T00:00:00Z');
        const beforeFailure = await state(filing);
        const fail = reply(delivery.recipient_email, parent);
        await owner.query("ALTER TABLE tax_filing_case_email_import ADD CONSTRAINT fixture_import_reject CHECK (outcome <> 'imported') NOT VALID");
        try { await assert.rejects(() => ingest(fail), error => error.cause?.code === '23514'); }
        finally { await owner.query('ALTER TABLE tax_filing_case_email_import DROP CONSTRAINT fixture_import_reject'); }
        assert.deepEqual(await state(filing), beforeFailure);
        assert.equal((await ingest(fail)).outcome, 'imported');

        const precise = await notice(client);
        const previousNumber = 9007199254740993n;
        await owner.query('UPDATE tax_filing_case SET last_message_number=$2::bigint WHERE id=$1',
          [precise.filing.id, previousNumber.toString()]);
        const precisionReceipt = await ingest(reply(precise.delivery.recipient_email, precise.parent,
          { body: 'Synthetic exact bigint email sequence.' }));
        assert.equal(precisionReceipt.outcome, 'imported');
        const { rows: [preciseMessage] } = await owner.query(`SELECT c.last_message_number,m.message_number
          FROM tax_filing_case c JOIN tax_filing_case_message m ON m.tax_filing_case_id=c.id
          WHERE c.id=$1 AND m.id=$2`, [precise.filing.id, precisionReceipt.caseMessageId]);
        assert.equal(preciseMessage.last_message_number, (previousNumber + 1n).toString());
        assert.equal(preciseMessage.message_number, (previousNumber + 1n).toString(),
          'The package refactor must preserve PostgreSQL bigint counters above Number.MAX_SAFE_INTEGER');

        await blockedState(client, filing, connection => connection.query(`UPDATE tax_filing_case_client_access SET
        revoked_at=clock_timestamp(),revoked_by_user_id=$2,revocation_reason='Synthetic revoke'
        WHERE tax_filing_case_id=$1 AND user_id=$3`, [filing.id, staff.userId, client.userId]));
        await reviewed(reply(delivery.recipient_email, parent), 'stale-recipient');
        await owner.query(`UPDATE tax_filing_case_client_access SET revision=revision+1,
        revoked_at=NULL,revoked_by_user_id=NULL,revocation_reason=NULL WHERE tax_filing_case_id=$1 AND user_id=$2`, [filing.id, client.userId]);
        await reviewed(reply(delivery.recipient_email, parent), 'stale-recipient');
        await owner.query("UPDATE tax_filing_case SET workflow_state='COMPLETED' WHERE id=$1", [filing.id]);
        await reviewed(reply(delivery.recipient_email, parent), 'closed-case');
        assert.equal((await state(filing)).messages, before.messages + 2);
        assert.equal((await state(filing)).deliveries, before.deliveries);

        // The durable adapter owns claims and cursor acknowledgments. Runtime
        // roles cannot initialize a scope, enable it or reset its epoch.
        const absentScope = Object.freeze({ mailbox: 'lark-case-uninitialized', folder: 'INBOX' });
        const absent = repositoryFor(absentScope);
        assert.equal(await absent.load(), null);
        assert.equal((await absent.claim(Object.freeze({ ...absentScope, uidValidity: 42, lastUid: 0, fencingGeneration: 0 }))).state,
          'unavailable');
        assert.equal(await absent.load(), null);
        assert.equal(await sourceRepository.renew(checkpoint), true);
        const competing = repositoryFor(scope, randomUUID());
        assert.equal((await competing.claim(checkpoint)).state, 'busy');
        assert.equal(await sourceRepository.release(checkpoint), true);
        const successor = await competing.claim(checkpoint);
        assert.equal(successor.state, 'claimed');
        assert.equal(successor.cursor.fencingGeneration, checkpoint.fencingGeneration + 1);
        assert.equal((await sourceRepository.claim(checkpoint)).state, 'changed');
        const futureDisposition = (await owner.query(`SELECT id,uid FROM tax_filing_case_email_import
          WHERE mailbox=$1 AND uid_validity=42 AND uid>$2 ORDER BY uid LIMIT 1`, [mailbox, checkpoint.lastUid])).rows[0];
        assert.ok(futureDisposition);
        const successorNext = Object.freeze({ ...successor.cursor, lastUid: Number(futureDisposition.uid) });
        assert.equal(await sourceRepository.release(successor.cursor), false);
        assert.equal(await sourceRepository.renew(successor.cursor), false);
        assert.equal(await sourceRepository.park(successor.cursor, 'oversize'), false);
        assert.equal(await sourceRepository.advance(successor.cursor, successorNext, futureDisposition), false,
          'Matching generation, UID and receipt cannot substitute for the current lease owner');
        assert.equal(await competing.advance(successor.cursor, successorNext, futureDisposition), true);
        assert.equal(await competing.renew(successorNext), true);
        await owner.query("UPDATE tax_filing_case_email_mailbox SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE mailbox=$1", [mailbox]);
        assert.equal(await competing.renew(successorNext), false, 'Renewal cannot resurrect an expired lease');
        const reclaimed = await sourceRepository.claim(successorNext);
        assert.equal(reclaimed.state, 'claimed');
        assert.equal(reclaimed.cursor.fencingGeneration, successorNext.fencingGeneration + 1);
        assert.equal(await sourceRepository.renew(Object.freeze({ ...reclaimed.cursor, uidValidity: 43 })), false);
        assert.equal(await sourceRepository.renew(Object.freeze({ ...reclaimed.cursor, lastUid: reclaimed.cursor.lastUid + 1 })), false);
        assert.equal(await sourceRepository.renew(reclaimed.cursor), true);
        assert.equal(await sourceRepository.park(reclaimed.cursor, 'epoch-changed', 43), true);
        const parked = await sourceRepository.load();
        assert.equal(parked.parkedReason, 'epoch-changed'); assert.deepEqual(parked.cursor, reclaimed.cursor);
        assert.equal((await sourceRepository.claim(parked.cursor)).state, 'unavailable');
        const parkedRow = (await owner.query(`SELECT uid_validity,last_uid,observed_uid_validity,lease_owner
          FROM tax_filing_case_email_mailbox WHERE mailbox=$1`, [mailbox])).rows[0];
        assert.equal(Number(parkedRow.uid_validity), 42); assert.equal(Number(parkedRow.last_uid), reclaimed.cursor.lastUid);
        assert.equal(Number(parkedRow.observed_uid_validity), 43); assert.equal(parkedRow.lease_owner, null);

        const disabledPorts = Object.defineProperties({ enabled: false }, Object.fromEntries(
          ['scope', 'repository', 'mailbox', 'capture'].map(key => [key, { get() { assert.fail('Disabled coordinator accessed a port'); } }])));
        const disabledCoordinator = createCaseMailboxCoordinator(disabledPorts);
        assert.equal((await disabledCoordinator.start()).state, 'disabled');
        assert.equal((await disabledCoordinator.pollOnce()).state, 'disabled');
        await disabledCoordinator.stop();
        const disabledPipelinePorts = Object.defineProperties({ enabled: false }, Object.fromEntries(
          ['scope', 'owner', 'leaseSeconds', 'database', 'openStateConnection', 'openRecordConnection',
            'lark', 'larkClientFactory', 'receiverEvidence', 'references', 'custody', 'storageClients']
            .map(key => [key, { get() { assert.fail('Disabled import pipeline accessed a connection, credential or adapter'); } }])));
        const disabledPipeline = createCaseMailboxImportPipeline(disabledPipelinePorts);
        assert.equal((await disabledPipeline.start()).state, 'disabled');
        assert.equal((await disabledPipeline.pollOnce()).state, 'disabled');
        await disabledPipeline.stop();
        assert.throws(() => createCaseMailboxCoordinator({ enabled: true }), /Invalid Case mailbox coordinator options/);

        async function coordinatorFixture(label) {
          const configuredScope = Object.freeze({ mailbox: `lark-case-${label}`, folder: 'INBOX' });
          const repository = repositoryFor(configuredScope, randomUUID());
          await owner.query(`INSERT INTO tax_filing_case_email_mailbox(mailbox,folder,uid_validity,last_uid,enabled)
            VALUES($1,'INBOX',42,0,true)`, [configuredScope.mailbox]);
          const bound = await notice(client), initial = await state(bound.filing);
          const captured = { ...reply(bound.delivery.recipient_email, bound.parent, { body: `Synthetic ${label} coordinator reply.` }),
            mailbox: configuredScope.mailbox, uid: 1 };
          const controls = { available: false, epoch: 42, incomplete: false, oversized: false,
            lostAck: false, wait: false, probes: 0, captures: 0, chunks: 0, closes: 0, observedSignal: null, interrupt: null };
          let entered;
          const probeEntered = new Promise(resolve => { entered = resolve; });
          const scopedPorts = { ...ports, scope: configuredScope, authorizeSource: repository.authorizeSource,
            async findNoticeBindings({ mailbox: sourceMailbox, parent }) {
              return sourceMailbox === configuredScope.mailbox ? bindings.get(parent) ?? [] : [];
            } };
          const coordinator = createCaseMailboxCoordinator({ enabled: true, scope: configuredScope,
            repository: { ...repository, async advance(...args) {
              const committed = await repository.advance(...args);
              if (committed && controls.lostAck) { controls.lostAck = false; throw new Error('Synthetic lost checkpoint acknowledgment'); }
              return committed;
            } },
            mailbox: {
              async probe({ cursor, afterUid, limit }, signal) {
                controls.probes += 1; controls.observedSignal = signal; entered();
                assert.equal(limit, 25); assert.equal(cursor.mailbox, configuredScope.mailbox);
                if (controls.wait) await new Promise((_, reject) => {
                  const interrupted = () => reject(new Error('Synthetic read-only probe interrupted'));
                  controls.interrupt = interrupted; signal.addEventListener('abort', interrupted, { once: true });
                });
                return { ...configuredScope, uidValidity: controls.epoch,
                  upperUid: controls.available ? Math.max(1, afterUid) : afterUid,
                  uids: controls.available && afterUid < 1 ? [1] : [] };
              },
              async close() { controls.closes += 1; controls.interrupt?.(); },
            },
            async capture({ checkpoint: expected, snapshot, advance: acknowledge, signal }) {
              controls.captures += 1;
              assert.ok(Object.isFrozen(expected) && Object.isFrozen(snapshot) && Object.isFrozen(snapshot.uids));
              const readOnly = { mailbox: configuredScope.mailbox, uidValidity: snapshot.uidValidity, upperUid: snapshot.upperUid,
                async nextUids(after, through, limit) {
                  assert.equal(after, expected.lastUid); assert.equal(through, snapshot.upperUid); assert.equal(limit, 25);
                  return snapshot.uids;
                },
                async fetchRaw(uid) {
                  assert.equal(uid, captured.uid);
                  async function* chunks() {
                    controls.chunks += 1; yield captured.raw.subarray(0, 17);
                    if (!controls.incomplete) yield captured.raw.subarray(17);
                  }
                  return { uid, uidValidity: snapshot.uidValidity, receivedAt: captured.receivedAt,
                    literalBytes: controls.oversized ? 1024 * 1024 + 1 : captured.raw.length, chunks: chunks() };
                } };
              return transactionState.run({ active: 0 },
                () => captureCaseMailboxBatch(readOnly, expected, acknowledge, scopedPorts, signal));
            },
          });
          stagedCoordinators.push(coordinator);
          return { configuredScope, repository, coordinator, controls, initial, filing: bound.filing, probeEntered };
        }
        async function quietCoordinator(fixture, attempts) {
          const beforeQueries = cursorQueries, beforeCaptures = fixture.controls.captures;
          for (let attempt = 0; attempt < attempts; attempt++) assert.equal((await fixture.coordinator.pollOnce()).state, 'idle');
          assert.equal(cursorQueries, beforeQueries, 'Repeated empty probes issue zero state SQL or claims');
          assert.equal(fixture.controls.captures, beforeCaptures);
          assert.equal(cursorConnections.size, 0); assert.equal(importConnections.size, 0);
          const { rows: [sessions] } = await owner.query('SELECT count(*)::int AS count FROM pg_stat_activity WHERE usename=ANY($1::text[])',
            [[cursorRole, importer]]);
          assert.equal(sessions.count, 0, 'Empty probes leave neither source-state nor Case-import sessions open');
        }
        const normal = await coordinatorFixture('normal');
        const beforeStart = cursorQueries;
        assert.equal((await normal.coordinator.start()).state, 'ready');
        assert.equal(cursorQueries, beforeStart + 1, 'Startup loads one committed cursor and closes its connection');
        assert.equal((await normal.coordinator.start()).state, 'ready'); assert.equal(cursorQueries, beforeStart + 1);
        await quietCoordinator(normal, 20);
        normal.controls.available = true;
        const filed = await normal.coordinator.pollOnce();
        assert.equal(filed.state, 'complete'); assert.equal(filed.processed, 1); assert.equal(filed.cursor.lastUid, 1);
        assert.equal((await state(normal.filing)).messages, normal.initial.messages + 1);
        assert.equal((await state(normal.filing)).deliveries, normal.initial.deliveries);
        await quietCoordinator(normal, 20);
        await normal.coordinator.stop(); assert.equal(normal.controls.closes, 1);

        const lost = await coordinatorFixture('lost-ack');
        await lost.coordinator.start(); lost.controls.available = true; lost.controls.lostAck = true;
        assert.equal((await lost.coordinator.pollOnce()).state, 'retry');
        assert.equal((await lost.repository.load()).cursor.lastUid, 1);
        assert.equal((await state(lost.filing)).messages, lost.initial.messages + 1);
        assert.equal((await lost.coordinator.pollOnce()).state, 'idle');
        assert.equal((await state(lost.filing)).messages, lost.initial.messages + 1);
        await lost.coordinator.stop(); assert.equal(lost.controls.closes, 1);

        const interrupted = await coordinatorFixture('incomplete');
        await interrupted.coordinator.start(); interrupted.controls.available = true; interrupted.controls.incomplete = true;
        assert.equal((await interrupted.coordinator.pollOnce()).state, 'retry');
        assert.equal((await interrupted.repository.load()).cursor.lastUid, 0);
        assert.equal((await state(interrupted.filing)).messages, interrupted.initial.messages);
        interrupted.controls.incomplete = false;
        assert.equal((await interrupted.coordinator.pollOnce()).state, 'complete');
        assert.equal((await state(interrupted.filing)).messages, interrupted.initial.messages + 1);
        await interrupted.coordinator.stop();

        for (const reason of ['epoch-changed', 'oversize']) {
          const blocked = await coordinatorFixture(reason);
          await blocked.coordinator.start();
          if (reason === 'epoch-changed') blocked.controls.epoch = 43;
          else { blocked.controls.available = true; blocked.controls.oversized = true; }
          const outcome = await blocked.coordinator.pollOnce();
          assert.equal(outcome.state, 'parked'); assert.equal(outcome.reason, reason);
          const retained = await blocked.repository.load();
          assert.equal(retained.parkedReason, reason); assert.equal(retained.cursor.uidValidity, 42); assert.equal(retained.cursor.lastUid, 0);
          assert.equal((await state(blocked.filing)).messages, blocked.initial.messages); assert.equal(blocked.controls.chunks, 0);
          await blocked.coordinator.stop(); assert.equal(blocked.controls.closes, 1);
        }

        const stopping = await coordinatorFixture('stop');
        await stopping.coordinator.start(); stopping.controls.wait = true;
        const reading = stopping.coordinator.pollOnce();
        assert.equal(stopping.coordinator.pollOnce(), reading, 'Two callers share one read-only mailbox probe');
        await stopping.probeEntered;
        await stopping.coordinator.stop();
        assert.equal((await reading).state, 'aborted'); assert.equal(stopping.controls.observedSignal.aborted, true);
        assert.equal(stopping.controls.closes, 1); assert.equal(stopping.controls.captures, 0);
        assert.equal((await stopping.coordinator.pollOnce()).state, 'aborted');
        await importTest.test('provider references and durable early replies preserve permissions, budgets and the ordered checkpoint', async pendingTest => {
          await restoreLease();
          const { sql } = require('drizzle-orm');
          const providerReference = { sourceProfileId: 'case-provider-fixture', mailAgentKey: 'full-case-fixture-agent', fromAddress: 'accounts@example.test' };
          const providerRecords = createCaseMailboxRecords({ scope, providerReference,
            openConnection() { assert.fail('A locked reference read must use its supplied native transaction'); },
            references: { lookup: async ({ parent }) => deliveredReferences.get(parent) ?? [],
              lookupInTransaction: async ({ parent }) => deliveredReferences.get(parent) ?? [] } });
          function providerEvidence(notice) {
            const original = deliveredReferences.get(notice.parent)[0];
            return { kind: 'zeptomail-api-rfc', mailbox, messageId: notice.parent, deliveryId: notice.delivery.id,
              recipientEmail: notice.delivery.recipient_email, expiresAt: new Date(original.expiresAt),
              providerMessageId: 'zeptomail:' + notice.requestId, ...providerReference,
              providerEmailReference: notice.parent.slice(1, -1), processedAt: new Date('2026-11-20T12:00:00Z'),
              deliveredAt: new Date('2026-11-20T12:00:01Z') };
          }
          const waitingPolicy = { maxWaitMs: 30000, maxAttempts: 3, retryDelayMs: 1 };
          const pendingPorts = { ...ports, referenceWait: waitingPolicy,
            async findNoticeBindingsInTransaction(transaction, input, signal) {
              const native = await transaction.query('SELECT pg_backend_pid() AS pid');
              const tagged = await transaction.execute(sql`SELECT pg_backend_pid() AS pid`);
              assert.equal(native.rows[0].pid, tagged.rows[0].pid, 'Both query APIs must use the same native transaction');
              return providerRecords.findNoticeBindingsInTransaction(transaction, input, signal);
            } };
          const currentCapture = (notice, fields = {}) => ({ ...reply(notice.delivery.recipient_email, notice.parent, fields),
            uidValidity: checkpoint.uidValidity, fencingGeneration: checkpoint.fencingGeneration });
          async function waitForClock(id, column = 'next_attempt_at') {
            assert.ok(['next_attempt_at', 'deadline_at'].includes(column));
            const end = Date.now() + 10000;
            while (Date.now() < end) {
              const { rows: [row] } = await owner.query(`SELECT clock_timestamp()>=${column} AS ready FROM tax_filing_case_email_pending_reference WHERE id=$1`, [id]);
              if (row.ready) return;
              await delay(5);
            }
            assert.fail('The bounded synthetic reference wait did not become due');
          }
          const pendingRow = async id => (await owner.query('SELECT * FROM tax_filing_case_email_pending_reference WHERE id=$1', [id])).rows[0];

          await pendingTest.test('an early reply resolves once across rollback, restart and concurrent retries with immutable custody', async () => {
            const value = await notice(client), evidence = providerEvidence(value), capture = currentCapture(value);
            const before = await state(value.filing); deliveredReferences.delete(value.parent);
            const first = await importWithPorts(capture, pendingPorts); assert.equal(first.outcome, 'pending-reference');
            const pinned = await pendingRow(first.id); assert.equal(pinned.attempts, 1);
            assert.equal((await owner.query('SELECT count(*)::int AS n FROM tax_filing_case_email_import WHERE mailbox=$1 AND uid=$2', [mailbox, capture.uid])).rows[0].n, 0);
            assert.equal((await records.lookupReceipt({ mailbox, sha256: sha(capture.raw) })).objectVersion, pinned.raw_object_version);
            deliveredReferences.set(value.parent, [evidence]); await waitForClock(first.id);
            await assert.rejects(() => importWithPorts(capture, { ...pendingPorts,
              async authorizeSource(transaction, source, phase) {
                const admitted = await ports.authorizeSource(transaction, source, phase);
                return admitted && phase !== 'before-commit';
              } }));
            assert.deepEqual(await state(value.filing), before); assert.equal((await pendingRow(first.id)).resolved_at, null);
            const results = await Promise.all([importWithPorts(capture, pendingPorts), importWithPorts(capture, { ...pendingPorts })]);
            assert.ok(results.every(result => result.outcome === 'imported')); assert.equal(results[0].id, results[1].id);
            const resolved = await pendingRow(first.id);
            for (const key of ['raw_sha256', 'raw_store_id', 'raw_object_key', 'raw_object_version', 'raw_byte_count',
              'first_observed_at', 'deadline_at', 'max_attempts', 'max_wait_ms', 'retry_delay_ms']) assert.deepEqual(resolved[key], pinned[key]);
            assert.equal(resolved.resolved_receipt_id, results[0].id); assert.equal(resolved.resolution_kind, 'terminal');
            const after = await state(value.filing); assert.equal(after.messages, before.messages + 1); assert.equal(after.deliveries, before.deliveries);
            await assert.rejects(() => owner.query('UPDATE tax_filing_case_email_pending_reference SET resolution_kind=NULL WHERE id=$1', [first.id]), { code: '23514' });
          });

          await pendingTest.test('stored budgets cannot reset and rejected provider evidence is terminal rather than waiting', async () => {
            const value = await notice(client), capture = currentCapture(value); deliveredReferences.delete(value.parent);
            const first = await importWithPorts(capture, { ...pendingPorts, referenceWait: { maxWaitMs: 5000, maxAttempts: 2, retryDelayMs: 1 } });
            assert.equal(first.outcome, 'pending-reference'); const original = await pendingRow(first.id); await waitForClock(first.id);
            const final = await importWithPorts(capture, { ...pendingPorts, referenceWait: { maxWaitMs: 60000, maxAttempts: 999, retryDelayMs: 1 } });
            assert.deepEqual([final.outcome, final.reviewReason], ['review', 'reference-wait-exhausted']);
            const row = await pendingRow(first.id); assert.equal(row.max_attempts, 2); assert.equal(row.max_wait_ms, 5000);
            assert.deepEqual(row.first_observed_at, original.first_observed_at); assert.deepEqual(row.deadline_at, original.deadline_at);
            const invalid = await notice(client), invalidCapture = currentCapture(invalid);
            deliveredReferences.set(invalid.parent, [{ ...providerEvidence(invalid), mailAgentKey: 'wrong-agent' }]);
            const refused = await importWithPorts(invalidCapture, pendingPorts);
            assert.deepEqual([refused.outcome, refused.reviewReason], ['review', 'unmatched-reference']);
            assert.equal((await owner.query('SELECT count(*)::int AS n FROM tax_filing_case_email_pending_reference WHERE mailbox=$1 AND uid=$2', [mailbox, invalidCapture.uid])).rows[0].n, 0);
            for (const change of ['provider-receipt', 'expiry', 'membership']) {
              const changed = await notice(client), changedCapture = currentCapture(changed), evidence = providerEvidence(changed);
              deliveredReferences.delete(changed.parent);
              const waiting = await importWithPorts(changedCapture, pendingPorts); assert.equal(waiting.outcome, 'pending-reference');
              deliveredReferences.set(changed.parent, [evidence]); await waitForClock(waiting.id);
              const before = await state(changed.filing), gate = await owner.connect(); let pending;
              try {
                await gate.query('BEGIN'); await gate.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [changed.filing.id]);
                pending = importWithPorts(changedCapture, pendingPorts); await waitForImporterBlock(gate.processID);
                if (change === 'provider-receipt') await gate.query("UPDATE mail_delivery SET provider_message_id='zeptomail:changed-after-wait' WHERE id=$1", [changed.delivery.id]);
                else if (change === 'expiry') await gate.query("UPDATE mail_delivery SET expires_at=expires_at-interval '1 minute' WHERE id=$1", [changed.delivery.id]);
                else await gate.query(`UPDATE tax_filing_case_client_access SET revoked_at=clock_timestamp(),
                  revoked_by_user_id=$2,revocation_reason='Synthetic import lock-wait revocation',revision=revision+1
                  WHERE tax_filing_case_id=$1`, [changed.filing.id, staff.userId]);
                await gate.query('COMMIT'); const result = await pending;
                assert.equal(result.outcome, 'review', change); assert.equal((await state(changed.filing)).messages, before.messages, change);
                assert.notEqual((await pendingRow(waiting.id)).resolved_at, null, change);
              } finally { await gate.query('ROLLBACK'); gate.release(); if (pending) await pending; }
            }
          });

          await pendingTest.test('copied or conflicting pending bytes never poison the original or borrow another source receipt', async () => {
            const value = await notice(client), evidence = providerEvidence(value), earlierCopyUid = nextUid++;
            const capture = currentCapture(value); deliveredReferences.delete(value.parent);
            const first = await importWithPorts(capture, pendingPorts); assert.equal(first.outcome, 'pending-reference');
            const untrustedCopy = { ...capture, uid: earlierCopyUid };
            const copyResult = await importWithPorts(untrustedCopy, { ...pendingPorts,
              inspect: async (raw, source, signal) => ({ ...await ports.inspect(raw, source, signal), authenticatedDirectSender: null }) });
            assert.deepEqual([copyResult.outcome, copyResult.reviewReason], ['review', 'untrusted-sender']);
            const laterCopy = { ...capture, uid: nextUid++ };
            assert.equal((await importWithPorts(laterCopy, pendingPorts)).outcome, 'pending-reference');
            deliveredReferences.set(value.parent, [evidence]); await waitForClock(first.id);
            const original = await importWithPorts(capture, pendingPorts); assert.equal(original.outcome, 'imported');
            assert.notEqual(original.id, copyResult.id);
            assert.equal((await importWithPorts(laterCopy, pendingPorts)).outcome, 'duplicate');
            const conflict = await notice(client), originalBytes = currentCapture(conflict), before = await state(conflict.filing);
            deliveredReferences.delete(conflict.parent);
            const waiting = await importWithPorts(originalBytes, pendingPorts); assert.equal(waiting.outcome, 'pending-reference');
            const changedBytes = { ...currentCapture(conflict, { body: 'Synthetic changed bytes for the same source UID.' }), uid: originalBytes.uid,
              receivedAt: originalBytes.receivedAt };
            const refused = await importWithPorts(changedBytes, pendingPorts);
            assert.deepEqual([refused.outcome, refused.reviewReason], ['review', 'uid-conflict']);
            const replayedOriginal = await importWithPorts(originalBytes, pendingPorts);
            assert.deepEqual([replayedOriginal.outcome, replayedOriginal.reviewReason], ['review', 'uid-conflict']);
            assert.notEqual(replayedOriginal.id, refused.id, 'Each byte/source pair retains its own exact receipt');
            assert.equal((await importWithPorts(originalBytes, pendingPorts)).id, replayedOriginal.id);
            assert.equal((await pendingRow(waiting.id)).resolved_receipt_id, refused.id);
            assert.equal((await pendingRow(waiting.id)).resolution_kind, 'uid-conflict');
            assert.deepEqual(await state(conflict.filing), before);
          });

          await pendingTest.test('vanished pending UID blocks broken later receipt across a real lock wait and expires to its own review', async () => {
            const earlier = await notice(client), firstCapture = currentCapture(earlier); deliveredReferences.delete(earlier.parent);
            const later = await notice(client), laterCapture = currentCapture(later); deliveredReferences.set(later.parent, [providerEvidence(later)]);
            const laterRaw = await transactionState.run({ active: 0 }, () => ports.preserveRaw({ mailbox, bytes: laterCapture.raw, sha256: sha(laterCapture.raw) }));
            const { rows: [laterReceipt] } = await owner.query(`INSERT INTO tax_filing_case_email_import(mailbox,folder,uid_validity,uid,received_at,raw_sha256,raw_byte_count,
              raw_store_id,raw_object_key,raw_object_version,internet_message_id,in_reply_to,outcome,review_reason)
              VALUES($1,'INBOX',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'review','unmatched-reference') RETURNING id`,
            [mailbox, laterCapture.uidValidity, laterCapture.uid, laterCapture.receivedAt, sha(laterCapture.raw), laterCapture.raw.length,
              laterRaw.storeId, laterRaw.objectKey, laterRaw.objectVersion, inspections.get(sha(laterCapture.raw)).messageId, later.parent]);
            let entered, release, importerPid; const seen = new Promise(resolve => { entered = resolve; }); const held = new Promise(resolve => { release = resolve; });
            const heldDatabase = { transaction: (callback, options) => database.transaction(async transaction => {
              const result = await callback(transaction);
              if (result?.outcome === 'pending-reference') { importerPid = (await transaction.query('SELECT pg_backend_pid() AS pid')).rows[0].pid; entered(); await held; }
              return result;
            }, options) };
            const pending = importWithPorts(firstCapture, { ...pendingPorts, database: heldDatabase,
              referenceWait: { maxWaitMs: 5000, maxAttempts: 3, retryDelayMs: 1 } });
            await Promise.race([seen, pending]); assert.equal(Number.isSafeInteger(importerPid), true);
            const next = Object.freeze({ ...checkpoint, lastUid: laterCapture.uid });
            const advancing = sourceRepository.advance(checkpoint, next, laterReceipt);
            try {
              const until = Date.now() + 4000; let observed = false;
              while (Date.now() < until) {
                const { rows } = await owner.query('SELECT pid FROM pg_stat_activity WHERE usename=$1 AND $2=ANY(pg_blocking_pids(pid))', [cursorRole, importerPid]);
                if (rows.length) { observed = true; break; } await delay(5);
              }
              assert.equal(observed, true, 'Observe the native advisory wait before releasing the pending transaction');
            } finally { release(); }
            const first = await pending; assert.equal(first.outcome, 'pending-reference'); assert.equal(await advancing, false);
            assert.equal((await sourceRepository.load()).cursor.lastUid, checkpoint.lastUid);
            const waiting = await poll(source([laterCapture]), pendingPorts);
            assert.equal(waiting.state, 'waiting-reference'); assert.equal(waiting.receipts.length, 0);
            assert.equal((await sourceRepository.load()).cursor.lastUid, checkpoint.lastUid);
            await waitForClock(first.id, 'deadline_at');
            const finished = await poll(source([laterCapture]), pendingPorts); assert.equal(finished.state, 'complete');
            assert.equal(checkpoint.lastUid, laterCapture.uid);
            const original = (await owner.query('SELECT * FROM tax_filing_case_email_import WHERE mailbox=$1 AND uid=$2 AND raw_sha256=$3',
              [mailbox, firstCapture.uid, sha(firstCapture.raw)])).rows[0];
            assert.equal(original.outcome, 'review'); assert.equal(original.review_reason, 'reference-wait-exhausted');
            assert.notEqual(original.id, laterReceipt.id); assert.equal((await pendingRow(first.id)).resolved_receipt_id, original.id);
          });
          assert.equal((await owner.query('SELECT count(*)::int AS n FROM tax_filing_case_email_pending_reference WHERE mailbox=$1 AND resolved_at IS NULL', [mailbox])).rows[0].n, 0);
        });

        const sessions = (await owner.query('SELECT count(*)::int AS count FROM pg_stat_activity WHERE usename=ANY($1::text[])',
          [[cursorRole, importer]])).rows[0];
        assert.equal(sessions.count, 0); assert.equal(cursorConnections.size, 0); assert.equal(cursorOpened, cursorClosed);
        assert.equal(importConnections.size, 0); assert.equal(importOpened, importClosed);
      } finally {
        for (const coordinator of stagedCoordinators) await coordinator.stop();
        await closeImporterProbe();
        assert.equal(cursorConnections.size, 0); assert.equal(cursorOpened, cursorClosed);
        assert.equal(importConnections.size, 0); assert.equal(importOpened, importClosed);
      }
    });
  });
});

describe('Case notifications — adapter proofs', () => {
  // These proofs use the actual built Node package and maintained SDK/MIME
  // implementations. Custom request handlers cannot open a provider socket.
  let adapters;
  async function loadAdapters() {
    adapters ??= (async () => {
      const packageFile = new URL('../../../../packages/case-mailbox/package.json', import.meta.url);
      const packageRequire = createRequire(packageFile);
      const names = ['importer', 'capture', 'state', 'inspection', 'raw-custody', 'records'];
      const modules = new Map(await Promise.all(names.map(async name =>
        [`@jambo-finance/case-mailbox/${name}`,
          await import(new URL(`./dist/${name}.js`, packageFile).href)])));
      const [{ S3Client }, { KMSClient }, { Readable }] = await Promise.all([
        import(pathToFileURL(packageRequire.resolve('@aws-sdk/client-s3')).href),
        import(pathToFileURL(packageRequire.resolve('@aws-sdk/client-kms')).href),
        import('node:stream'),
      ]);
      return { modules, S3Client, KMSClient, Readable,
        ...modules.get('@jambo-finance/case-mailbox/raw-custody'),
        ...modules.get('@jambo-finance/case-mailbox/inspection'),
        ...modules.get('@jambo-finance/case-mailbox/records') };
    })();
    return adapters;
  }

  const scope = Object.freeze({ mailbox: 'taxfilings', folder: 'INBOX' });
  const account = '123456789012';
  const keyArn = `arn:aws:kms:us-east-2:${account}:key/12345678-1234-4234-8234-123456789012`;
  const config = Object.freeze({ scope, storeId: 'case-raw-fixture', bucket: 'jambo-case-raw-fixture',
    expectedBucketOwner: account, region: 'us-east-2', kmsKeyArn: keyArn, prefix: 'case-mail/raw' });
  const rawFixture = Buffer.from('From: client@example.test\r\nSubject: Synthetic private raw message\r\n\r\nExact original bytes.\r\n');
  const rawHash = createHash('sha256').update(rawFixture).digest('hex');
  const rawKey = `${config.prefix}/${scope.mailbox}/${rawHash}`;
  const expectedReceipt = (version = 'version-1') => ({ storeId: config.storeId, objectKey: rawKey,
    objectVersion: version, byteCount: rawFixture.length, sha256: rawHash });
  const xml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

  async function rawStore(t, controls = {}) {
    const { S3Client, KMSClient, Readable, createCaseRawCustody } = await loadAdapters();
    const state = { calls: [], getBodies: [], versions: [], putCount: 0, ...controls };
    const metadata = { 'custody-format': 'jambo-case-mail-v1', sha256: rawHash, 'byte-count': String(rawFixture.length) };
    function seed(version = 'version-1', fields = {}) {
      const entry = { version, key: rawKey, bytes: Buffer.from(rawFixture), metadata: { ...metadata }, ...fields };
      state.versions.push(entry);
      return entry;
    }
    function response(statusCode, content, headers = {}, track = false) {
      const body = Readable.from([Buffer.isBuffer(content) ? content : Buffer.from(content)]);
      if (track) state.getBodies.push(body);
      return { response: { statusCode, headers: { 'content-type': 'application/xml', ...headers }, body } };
    }
    function history(entries) {
      const versions = entries.map(entry => `<Version><Key>${xml(entry.key)}</Key><VersionId>${xml(entry.version)}</VersionId>`
        + `<IsLatest>true</IsLatest><LastModified>2026-11-20T12:00:00.000Z</LastModified><Size>${entry.bytes.length}</Size></Version>`).join('');
      const deleted = state.deleteMarker ? `<DeleteMarker><Key>${xml(rawKey)}</Key><VersionId>deleted-version</VersionId><IsLatest>true</IsLatest></DeleteMarker>` : '';
      return `<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${config.bucket}</Name>`
        + `<Prefix>${xml(rawKey)}</Prefix><MaxKeys>2</MaxKeys><IsTruncated>${state.truncated ? 'true' : 'false'}</IsTruncated>${versions}${deleted}</ListVersionsResult>`;
    }
    const s3 = new S3Client({ region: config.region, maxAttempts: 1,
      credentials: { accessKeyId: 'SYNTHETIC_CASE_FIXTURE', secretAccessKey: 'SYNTHETIC_CASE_FIXTURE_ONLY' },
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
      requestHandler: { async handle(request, options) {
        assert.equal(options.abortSignal instanceof AbortSignal, true);
        const query = { ...request.query };
        const call = { method: request.method, path: request.path, query,
          owner: request.headers['x-amz-expected-bucket-owner'] };
        state.calls.push(call);
        assert.equal(call.owner, account, 'Every S3 request is pinned to the expected bucket owner');
        if (Object.hasOwn(query, 'versioning')) return response(200,
          `<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>${state.versioning ?? 'Enabled'}</Status></VersioningConfiguration>`);
        if (Object.hasOwn(query, 'publicAccessBlock')) return response(200,
          '<PublicAccessBlockConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
          + `<BlockPublicAcls>true</BlockPublicAcls><IgnorePublicAcls>true</IgnorePublicAcls><BlockPublicPolicy>true</BlockPublicPolicy><RestrictPublicBuckets>${state.publicAccess === true ? 'false' : 'true'}</RestrictPublicBuckets></PublicAccessBlockConfiguration>`);
        if (Object.hasOwn(query, 'ownershipControls')) return response(200,
          `<OwnershipControls xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ObjectOwnership>${state.ownership ?? 'BucketOwnerEnforced'}</ObjectOwnership></Rule></OwnershipControls>`);
        if (Object.hasOwn(query, 'encryption')) return response(200,
          '<ServerSideEncryptionConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Rule><ApplyServerSideEncryptionByDefault>'
          + `<SSEAlgorithm>aws:kms</SSEAlgorithm><KMSMasterKeyID>${xml(state.bucketKeyArn ?? keyArn)}</KMSMasterKeyID>`
          + '</ApplyServerSideEncryptionByDefault></Rule></ServerSideEncryptionConfiguration>');
        if (Object.hasOwn(query, 'versions')) {
          assert.equal(query.prefix, rawKey); assert.equal(String(query['max-keys']), '2');
          const snapshot = [...state.versions];
          if (state.discoveryWait) await state.discoveryWait();
          return response(200, history(snapshot));
        }
        assert.equal(request.path, `/${rawKey}`);
        if (request.method === 'PUT') {
          state.putCount += 1;
          call.headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) =>
            !['authorization', 'x-amz-date', 'x-amz-security-token', 'amz-sdk-invocation-id'].includes(name)));
          assert.ok(request.body instanceof Uint8Array);
          call.bytes = Buffer.from(request.body);
          assert.equal(request.headers['if-none-match'], '*');
          assert.equal(request.headers['content-type'], 'message/rfc822');
          assert.equal(Number(request.headers['content-length']), rawFixture.length);
          assert.equal(request.headers['x-amz-checksum-sha256'], Buffer.from(rawHash, 'hex').toString('base64'));
          assert.equal(request.headers['x-amz-server-side-encryption'], 'aws:kms');
          assert.equal(request.headers['x-amz-server-side-encryption-aws-kms-key-id'], keyArn);
          assert.equal(request.headers['x-amz-acl'], undefined);
          assert.equal(request.headers['x-amz-object-lock-mode'], undefined);
          assert.equal(request.headers['x-amz-object-lock-legal-hold'], undefined);
          if (state.versions.length || ['409', '412'].includes(state.putMode)) return response(Number(state.putMode ?? 412),
            '<Error><Code>PreconditionFailed</Code><Message>synthetic provider private detail</Message></Error>');
          if (state.putMode === 'denied') return response(403,
            '<Error><Code>AccessDenied</Code><Message>synthetic provider private detail</Message></Error>');
          const storedMetadata = Object.fromEntries(Object.entries(request.headers).filter(([name]) => name.startsWith('x-amz-meta-'))
            .map(([name, value]) => [name.slice('x-amz-meta-'.length), value]));
          seed('version-1', { bytes: call.bytes, metadata: storedMetadata });
          if (state.putMode === 'lost-ack') throw new Error('synthetic provider private detail');
          return response(200, '', state.putMode === 'missing-version' ? {} : {
            'x-amz-version-id': state.putMode === 'null-version' ? 'null' : 'version-1' });
        }
        assert.equal(request.method, 'GET');
        assert.equal(request.headers['x-amz-checksum-mode'], 'ENABLED');
        const entry = state.versions.find(value => value.version === query.versionId);
        if (!entry || state.missingVersion) return response(404, '<Error><Code>NoSuchVersion</Code><Message>Private version missing</Message></Error>');
        const bytes = state.getBytes ?? entry.bytes;
        return response(200, bytes, {
          'content-type': 'message/rfc822', 'content-length': String(entry.bytes.length),
          'x-amz-version-id': entry.version, 'x-amz-server-side-encryption': 'aws:kms',
          'x-amz-server-side-encryption-aws-kms-key-id': keyArn,
          'x-amz-checksum-sha256': Buffer.from(rawHash, 'hex').toString('base64'),
          ...Object.fromEntries(Object.entries(entry.metadata).map(([name, value]) => [`x-amz-meta-${name}`, value])),
          ...(state.getHeaders ?? {}),
        }, true);
      } } });
    const kms = new KMSClient({ region: config.region, maxAttempts: 1,
      credentials: { accessKeyId: 'SYNTHETIC_CASE_FIXTURE', secretAccessKey: 'SYNTHETIC_CASE_FIXTURE_ONLY' },
      requestHandler: { async handle(request, options) {
        assert.equal(options.abortSignal instanceof AbortSignal, true);
        assert.equal(request.headers['x-amz-target'], 'TrentService.DescribeKey');
        assert.deepEqual(JSON.parse(Buffer.from(request.body).toString()), { KeyId: keyArn });
        state.calls.push({ method: request.method, kind: 'DescribeKey' });
        return response(200, JSON.stringify({ KeyMetadata: { Arn: keyArn, AWSAccountId: account,
          KeyManager: 'CUSTOMER', KeyState: 'Enabled', Enabled: true, KeySpec: 'SYMMETRIC_DEFAULT',
          KeyUsage: 'ENCRYPT_DECRYPT', MultiRegion: false, ...(state.kmsMetadata ?? {}) } }),
        { 'content-type': 'application/x-amz-json-1.1' });
      } } });
    t.after(() => { s3.destroy(); kms.destroy(); });
    const api = createCaseRawCustody(config, { s3, kms,
      lookupReceipt: async input => {
        assert.deepEqual(input, { mailbox: scope.mailbox, sha256: rawHash });
        return state.knownReceipt ?? null;
      } });
    return { state, api, seed, s3, kms };
  }
  const preserve = api => api.preserveRaw({ mailbox: scope.mailbox, sha256: rawHash, bytes: rawFixture });
  async function custodyFailure(work, reason) {
    await assert.rejects(work, error => {
      assert.equal(error.name, 'CaseRawCustodyError');
      assert.match(error.message, /^CASE_RAW_CUSTODY_[A-Z]+$/);
      assert.equal(error.code, error.message);
      if (reason) assert.equal(error.code, `CASE_RAW_CUSTODY_${reason}`);
      assert.equal(error.cause, undefined);
      return true;
    });
  }

  test('built Case mailbox exports retain the Web boundary through explicit package replacements', async () => {
    const { modules } = await loadAdapters();
    const names = ['server/tax-filing-cases/email-import', 'server/tax-filing-cases/email-mailbox-capture',
      'server/tax-filing-cases/email-mailbox-state'];
    const load = await loadSources(names, new Map(), undefined, { bareReplacements: modules });
    for (const [index, moduleName, exportName] of [[0, 'importer', 'importTaxFilingCaseEmail'],
      [1, 'capture', 'captureCaseMailboxBatch'], [2, 'state', 'createCaseMailboxStateRepository']]) {
      assert.equal(typeof load(names[index])[exportName], 'function');
      assert.equal(load(names[index])[exportName], modules.get(`@jambo-finance/case-mailbox/${moduleName}`)[exportName]);
    }
  });

  test('native S3 and KMS protocol proof preserves conditional private bytes and restores the pinned version', async t => {
    const { api, state, seed } = await rawStore(t);
    const initial = await preserve(api);
    assert.deepEqual(initial, expectedReceipt()); assert.ok(Object.isFrozen(initial));
    assert.equal(state.putCount, 1); assert.deepEqual(state.calls.find(call => call.method === 'PUT').bytes, rawFixture);
    assert.equal(state.calls.filter(call => call.kind === 'DescribeKey').length, 1);
    assert.equal(await api.ready(), true);
    state.knownReceipt = initial;
    seed('version-2', { bytes: Buffer.from('A different newer version must not replace the ledger receipt.') });
    state.deleteMarker = true;
    assert.deepEqual(await api.restoreRaw(initial), rawFixture);
    assert.deepEqual(await preserve(api), initial);
    assert.equal(state.putCount, 1);
    assert.equal(state.calls.filter(call => Object.hasOwn(call.query ?? {}, 'versions')).length, 1,
      'A canonical ledger receipt uses its exact version even when newer versions or delete markers exist');
    for (const call of state.calls.filter(call => call.method === 'GET' && call.query?.versionId)) {
      assert.equal(call.query.versionId, 'version-1');
    }
    assert.ok(state.getBodies.every(body => body.destroyed), 'Every exact-version response body is consumed and closed');
  });

  test('private storage readiness fails closed and retries only after a failed policy probe', async t => {
    for (const fields of [{ versioning: 'Suspended' }, { publicAccess: true }, { ownership: 'ObjectWriter' },
      { bucketKeyArn: keyArn.replace('12345678-', '87654321-') }, { kmsMetadata: { MultiRegion: true } },
      { kmsMetadata: { KeyManager: 'AWS' } }, { kmsMetadata: { KeyState: 'Disabled', Enabled: false } }]) {
      const { api, state } = await rawStore(t, fields);
      await custodyFailure(() => preserve(api), 'POLICY'); assert.equal(state.putCount, 0);
    }
    const { api, state } = await rawStore(t, { versioning: 'Suspended' });
    await custodyFailure(() => api.ready(), 'POLICY');
    state.versioning = 'Enabled';
    assert.deepEqual(await Promise.all([api.ready(), api.ready()]), [true, true]);
    assert.equal(state.calls.filter(call => call.kind === 'DescribeKey').length, 2,
      'The failed probe is discarded; concurrent successful probes share one result');
    await api.ready();
    assert.equal(state.calls.filter(call => call.kind === 'DescribeKey').length, 2);
  });

  test('lost storage acknowledgements and concurrent conditional writers recover one exact version without overwriting', async t => {
    for (const putMode of ['lost-ack', 'missing-version']) {
      const { api, state } = await rawStore(t, { putMode });
      assert.deepEqual(await preserve(api), expectedReceipt());
      assert.equal(state.putCount, 1); assert.equal(state.versions.length, 1);
      assert.equal(state.calls.filter(call => Object.hasOwn(call.query ?? {}, 'versions')).length, 2);
    }
    let probes = 0, release;
    const gate = new Promise(resolve => { release = resolve; });
    const { api, state } = await rawStore(t, { discoveryWait: async () => {
      if (++probes === 2) release();
      if (probes <= 2) await gate;
    } });
    const receipts = await Promise.all([preserve(api), preserve(api)]);
    assert.deepEqual(receipts, [expectedReceipt(), expectedReceipt()]);
    assert.equal(state.versions.length, 1); assert.equal(state.putCount, 2,
      'Two attempted conditional writes commit only one version; the losing precondition discovers it');
    assert.equal(state.calls.filter(call => Object.hasOwn(call.query ?? {}, 'versions')).length, 3);
  });

  test('unbound ambiguous or deleted history is denied and absent proof never causes a blind overwrite', async t => {
    for (const kind of ['two-versions', 'truncated', 'delete-marker', 'neighbor-key', 'wrong-size', 'null-version']) {
      const { api, state, seed } = await rawStore(t);
      seed();
      if (kind === 'two-versions') seed('version-2');
      if (kind === 'truncated') state.truncated = true;
      if (kind === 'delete-marker') state.deleteMarker = true;
      if (kind === 'neighbor-key') state.versions[0].key += '-neighbor';
      if (kind === 'wrong-size') state.versions[0].bytes = Buffer.from('wrong-size');
      if (kind === 'null-version') state.versions[0].version = 'null';
      await custodyFailure(() => preserve(api), 'HISTORY'); assert.equal(state.putCount, 0, kind);
    }
    for (const putMode of ['409', '412', 'denied']) {
      const { api, state } = await rawStore(t, { putMode });
      await custodyFailure(() => preserve(api), 'UNAVAILABLE');
      assert.equal(state.putCount, 1); assert.equal(state.versions.length, 0);
    }
    const { api, state } = await rawStore(t, { putMode: 'null-version' });
    await custodyFailure(() => preserve(api), 'POLICY'); assert.equal(state.putCount, 1);
  });

  test('raw receipt, metadata, hash, byte bounds and missing pinned versions fail without fallback and close streams', async t => {
    const { api, state, seed } = await rawStore(t); seed();
    for (const fields of [{ storeId: 'other-store' }, { objectKey: `${rawKey}-neighbor` }, { objectVersion: 'null' },
      { byteCount: rawFixture.length + 1 }, { sha256: '0'.repeat(64) }, { unexpected: 'field' }]) {
      state.knownReceipt = { ...expectedReceipt(), ...fields };
      await custodyFailure(() => preserve(api), 'RECEIPT');
    }
    state.knownReceipt = expectedReceipt();
    for (const fields of [{ 'x-amz-version-id': 'version-2' }, { 'content-type': 'application/octet-stream' },
      { 'content-encoding': 'gzip' }, { 'x-amz-server-side-encryption': 'AES256' },
      { 'x-amz-server-side-encryption-aws-kms-key-id': keyArn.replace('12345678-', '87654321-') },
      { 'x-amz-meta-sha256': '0'.repeat(64) }, { 'x-amz-meta-byte-count': '1' },
      { 'x-amz-meta-custody-format': 'other' }, { 'x-amz-checksum-sha256': Buffer.alloc(32).toString('base64') }]) {
      state.getHeaders = fields;
      await custodyFailure(() => api.restoreRaw(expectedReceipt()));
      assert.ok(state.getBodies.at(-1).destroyed);
    }
    state.getHeaders = {};
    for (const bytes of [Buffer.from(rawFixture.toString().replace('Exact', 'Wrong')), rawFixture.subarray(1),
      Buffer.concat([rawFixture, Buffer.from('extra')])]) {
      state.getBytes = bytes;
      await custodyFailure(() => api.restoreRaw(expectedReceipt()));
      assert.ok(state.getBodies.at(-1).destroyed);
    }
    state.getBytes = undefined; state.missingVersion = true;
    await custodyFailure(() => api.restoreRaw(expectedReceipt()), 'UNAVAILABLE');
    assert.equal(state.putCount, 0);
    assert.equal(state.calls.filter(call => Object.hasOwn(call.query ?? {}, 'versions')).length, 0);
  });

  test('custody snapshots bytes and rejects malformed configuration, input and cancellation before any request', async t => {
    const { createCaseRawCustody } = await loadAdapters();
    let calls = 0;
    const dependencies = { s3: { send() { calls++; throw new Error('No request permitted'); } },
      kms: { send() { calls++; throw new Error('No request permitted'); } }, lookupReceipt: async () => null };
    for (const fields of [{ bucket: 'bucket.example.test' }, { expectedBucketOwner: 'not-an-account' },
      { kmsKeyArn: keyArn.replace(':us-east-2:', ':us-east-1:') }, { kmsKeyArn: keyArn.replace('key/', 'alias/') },
      { prefix: 'case-mail//raw' }, { prefix: 'case-mail/raw/' }, { endpoint: 'https://not-permitted.example.test' }]) {
      assert.throws(() => createCaseRawCustody({ ...config, ...fields }, dependencies), /CASE_RAW_CUSTODY_CONFIGURATION/);
    }
    const api = createCaseRawCustody(config, dependencies);
    for (const input of [{ mailbox: 'other', sha256: rawHash, bytes: rawFixture },
      { mailbox: scope.mailbox, sha256: '0'.repeat(64), bytes: rawFixture },
      { mailbox: scope.mailbox, sha256: rawHash, bytes: Buffer.alloc(0) },
      { mailbox: scope.mailbox, sha256: rawHash, bytes: Buffer.alloc(1024 * 1024 + 1) }]) {
      await custodyFailure(() => api.preserveRaw(input), 'INPUT');
    }
    await custodyFailure(() => api.preserveRaw({ mailbox: scope.mailbox, sha256: rawHash, bytes: rawFixture },
      AbortSignal.abort()), 'ABORTED');
    assert.equal(calls, 0);
    const fixture = await rawStore(t);
    const bytes = Buffer.from(rawFixture), input = { mailbox: scope.mailbox, sha256: rawHash, bytes };
    const pending = fixture.api.preserveRaw(input);
    bytes.fill(0); input.mailbox = 'changed'; input.sha256 = '0'.repeat(64);
    assert.deepEqual(await pending, expectedReceipt());
    assert.deepEqual(fixture.state.calls.find(call => call.method === 'PUT').bytes, rawFixture);
  });

  const mailSource = () => ({ mailbox: scope.mailbox, folder: 'INBOX', uidValidity: 42, uid: 8, fencingGeneration: 1 });
  const envelope = ['From: Demo Client <CODEX+USER@EXAMPLE.TEST>', 'To: taxfilings@jambofinance.com',
    'Message-ID: <reply-one@example.test>', 'In-Reply-To: <delivered-one@example.test>',
    'References: <older@example.test> <delivered-one@example.test>', 'MIME-Version: 1.0'];
  const mime = (body = 'Synthetic direct reply.\r\n', headers = [], type = 'text/plain; charset=utf-8') =>
    Buffer.from([...envelope, ...headers, `Content-Type: ${type}`, '', body].join('\r\n'));
  const multipart = () => mime('--case-boundary\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n'
    + Buffer.from('Habari,\nSynthetic reply with https://example.test kept as text.\n\n> Existing quoted text.').toString('base64')
    + '\r\n--case-boundary\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>HTML alternative</p>\r\n--case-boundary--\r\n',
  [], 'multipart/alternative; boundary="case-boundary"');
  function receiverProof(input, fields = {}) {
    return { profileId: 'synthetic-receiver-v1', source: { ...input.source }, rawSha256: input.rawSha256,
      authenticatedSender: 'codex+user@example.test', direct: true, forwarded: false, ...fields };
  }
  async function inspector(lookup) {
    const { createCaseMailInspection } = await loadAdapters();
    return createCaseMailInspection({ scope, receiverEvidence: { profileId: 'synthetic-receiver-v1', lookup } });
  }

  test('maintained MIME parsing preserves actual multipart plain text and requires source-bound direct sender evidence', async () => {
    let lookups = 0;
    const raw = multipart(), source = mailSource();
    const inspection = await inspector(async input => {
      lookups++;
      assert.ok(Object.isFrozen(input)); assert.ok(Object.isFrozen(input.source));
      assert.deepEqual(input.source, source);
      assert.equal(input.rawSha256, createHash('sha256').update(raw).digest('hex'));
      return receiverProof(input);
    });
    const result = await inspection.inspect(raw, source);
    assert.equal(result.messageId, '<reply-one@example.test>');
    assert.equal(result.inReplyTo, '<delivered-one@example.test>');
    assert.equal(result.authenticatedDirectSender, 'codex+user@example.test');
    assert.equal(result.attachments, false); assert.ok(Object.isFrozen(result));
    assert.match(result.plainReply, /^Habari,\nSynthetic reply with https:\/\/example.test kept as text\./);
    assert.match(result.plainReply, /> Existing quoted text\./); assert.equal(lookups, 1);
  });

  test('forged authentication headers and mismatched receiver facts cannot authorize an incoming reply', async () => {
    const raw = mime('Synthetic reply.', [
      'Authentication-Results: larksuite.com; dkim=pass header.d=example.test; spf=pass smtp.mailfrom=codex+user@example.test',
      'Received-SPF: pass', 'DKIM-Signature: v=1; a=rsa-sha256; d=example.test; b=synthetic',
    ]);
    const source = mailSource();
    const missing = await (await inspector(async () => null)).inspect(raw, source);
    assert.equal(missing.plainReply, 'Synthetic reply.'); assert.equal(missing.authenticatedDirectSender, null);
    for (const mutate of [proof => ({ ...proof, profileId: 'other' }), proof => ({ ...proof, rawSha256: '0'.repeat(64) }),
      proof => ({ ...proof, authenticatedSender: 'attacker@example.test' }), proof => ({ ...proof, direct: 1 }),
      proof => ({ ...proof, direct: false }), proof => ({ ...proof, forwarded: 'false' }), proof => ({ ...proof, forwarded: true }),
      ...['mailbox', 'folder', 'uidValidity', 'uid'].map(key => proof => ({ ...proof,
        source: { ...proof.source, [key]: typeof proof.source[key] === 'number' ? proof.source[key] + 1 : 'other' } }))]) {
      const result = await (await inspector(async input => mutate(receiverProof(input)))).inspect(raw, source);
      assert.equal(result.authenticatedDirectSender, null);
    }
    const unavailable = await inspector(async () => { throw new Error('private receiver credential detail'); });
    await assert.rejects(() => unavailable.inspect(raw, source), { message: 'Case sender evidence is unavailable.' });
  });

  test('automatic, attached, malformed, HTML-only and excessive MIME is preserved for review without trusting a sender', async () => {
    let lookups = 0;
    const inspection = await inspector(async input => { lookups++; return receiverProof(input); });
    const messages = [mime('Auto reply.', ['Auto-Submitted: auto-replied']), mime('List reply.', ['List-Id: <list.example.test>']),
      mime('Forwarded.', ['Resent-From: other@example.test']), mime('Bulk.', ['Precedence: bulk']),
      mime('Duplicate.', ['From: attacker@example.test']), mime('Duplicate ID.', ['Message-ID: <second@example.test>']),
      mime('Conflicting sender.', ['Sender: attacker@example.test']), mime('Bad parent.', ['In-Reply-To: <other@example.test>']),
      mime('<p>HTML only</p>', [], 'text/html; charset=utf-8'), mime('x'.repeat(32769)),
      Buffer.from(' continuation-without-header\r\n\r\nBody'), mime('Bad line.', [`X-Long: ${'x'.repeat(1000)}`]),
      mime('Too many headers.', Array.from({ length: 257 }, (_, index) => `X-Test-${index}: value`)),
      mime('--case-boundary\r\nContent-Type: text/plain\r\n\r\nReply\r\n--case-boundary\r\n'
        + 'Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="synthetic.bin"\r\n'
        + 'Content-Transfer-Encoding: base64\r\n\r\nZmljdGlvbmFs\r\n--case-boundary--\r\n',
      [], 'multipart/mixed; boundary="case-boundary"'),
      mime('From: other@example.test\r\n\r\nEmbedded message.', [], 'message/rfc822'),
      mime(Array.from({ length: 34 }, () => '--case-boundary\r\nContent-Type: text/plain\r\n\r\nPart\r\n').join('')
        + '--case-boundary--\r\n', [], 'multipart/mixed; boundary="case-boundary"')];
    for (const raw of messages) {
      const result = await inspection.inspect(raw, mailSource());
      assert.equal(result.authenticatedDirectSender, null);
      assert.equal(result.plainReply, null);
    }
    assert.equal(lookups, 0, 'No receiver lookup can promote unsupported MIME');
    await assert.rejects(() => inspection.inspect(Buffer.alloc(1024 * 1024 + 1), mailSource()), /Invalid Case mail inspection input/);
    await assert.rejects(() => inspection.inspect(mime(), { ...mailSource(), mailbox: 'other' }), /Invalid Case mail inspection input/);
  });

  test('mail inspection snapshots source and bytes before awaiting the trusted receiver boundary', async () => {
    let entered, release;
    const gate = new Promise(resolve => { release = resolve; });
    const seen = new Promise(resolve => { entered = resolve; });
    const source = mailSource(), raw = mime('Original synthetic reply.');
    const inspection = await inspector(async input => { entered(input); await gate; return receiverProof(input); });
    const pending = inspection.inspect(raw, source), input = await seen;
    raw.fill(0); source.uid = 99; source.mailbox = 'changed'; release();
    const result = await pending;
    assert.equal(input.source.uid, 8); assert.equal(input.source.mailbox, scope.mailbox);
    assert.equal(result.plainReply, 'Original synthetic reply.');
    assert.equal(result.authenticatedDirectSender, 'codex+user@example.test');
  });

  test('receiver and reference evidence cancellation settles before an ignored callback can return a late positive result', async t => {
    const { createCaseMailboxRecords } = await loadAdapters();
    for (const kind of ['receiver', 'reference']) await t.test(kind, { timeout: 2000 }, async () => {
      const abort = new AbortController();
      let enter, release, observedSignal, opened = 0, completed = 0;
      const entered = new Promise(resolve => { enter = resolve; });
      const waiting = new Promise(resolve => { release = resolve; });
      const callback = async (input, signal) => {
        observedSignal = signal; enter();
        await waiting; // Deliberately ignore cancellation to exercise the boundary race.
        return kind === 'receiver' ? receiverProof(input) : [reference()];
      };
      const api = kind === 'receiver' ? await inspector(callback) : createCaseMailboxRecords({ scope,
        references: { lookup: callback }, openConnection: async () => { opened++; assert.fail('Canceled evidence opened the database'); } });
      const pending = kind === 'receiver' ? api.inspect(mime(), mailSource(), abort.signal)
        : api.findNoticeBindings({ mailbox: scope.mailbox, parent: '<delivered-one@example.test>' }, abort.signal);
      void pending.then(() => { completed++; }, () => {});
      await entered; abort.abort();
      await assert.rejects(pending, { message: kind === 'receiver'
        ? 'Case sender evidence is unavailable.' : 'Case reference evidence is unavailable.' });
      assert.equal(observedSignal.aborted, true); assert.equal(opened, 0);
      release(); await Promise.resolve(); await Promise.resolve();
      assert.equal(completed, 0, 'A late positive result cannot resume the canceled boundary');
    });
  });

  test('receiver and reference evidence have a bounded deadline even when no caller cancellation arrives', async t => {
    const { createCaseMailboxRecords } = await loadAdapters();
    for (const kind of ['receiver', 'reference']) await t.test(kind, async t => {
      let enter, observedSignal, opened = 0;
      const entered = new Promise(resolve => { enter = resolve; });
      const callback = (_input, signal) => {
        observedSignal = signal; enter();
        return new Promise(() => {});
      };
      const api = kind === 'receiver' ? await inspector(callback) : createCaseMailboxRecords({ scope,
        references: { lookup: callback }, openConnection: async () => { opened++; assert.fail('Expired evidence opened the database'); } });
      t.mock.timers.enable({ apis: ['setTimeout'] });
      t.after(() => t.mock.timers.reset());
      const pending = kind === 'receiver' ? api.inspect(mime(), mailSource())
        : api.findNoticeBindings({ mailbox: scope.mailbox, parent: '<delivered-one@example.test>' });
      await entered;
      const rejected = assert.rejects(pending, { message: kind === 'receiver'
        ? 'Case sender evidence is unavailable.' : 'Case reference evidence is unavailable.' });
      t.mock.timers.tick(10_001); await rejected;
      assert.equal(observedSignal.aborted, true); assert.equal(opened, 0);
    });
  });

  async function recordStore({ references = [], rows = [], fail = false, providerReference } = {}) {
    const { createCaseMailboxRecords } = await loadAdapters();
    const calls = [], opened = [];
    const api = createCaseMailboxRecords({ scope, providerReference, references: { lookup: async input => {
      calls.push({ reference: input }); return references;
    }, lookupInTransaction: async (input, query) => { calls.push({ lockedReference: input, query }); return references; } },
    openConnection: async () => {
      const connection = { closed: false, statements: [], async query(statement, parameters) {
        connection.statements.push({ statement, parameters });
        if (statement.startsWith('SELECT DISTINCT')) {
          assert.match(statement, /FROM tax_filing_case_email_import[\s\S]*UNION ALL[\s\S]*FROM tax_filing_case_email_pending_reference[\s\S]*LIMIT 2$/);
          if (fail) throw new Error('synthetic database credential detail');
          return { rows };
        }
        if (statement.startsWith('SELECT id FROM mail_delivery')) {
          assert.match(statement, /kind='case-reply' AND state='accepted' AND recipient_email=\$2/);
          const evidence = references.find(value => value.deliveryId === parameters[0]
            && (parameters.length === 4 ? value.kind === 'zeptomail-api-rfc' : value.kind === 'delivered-rfc'));
          assert.deepEqual(parameters, [evidence.deliveryId, 'codex+user@example.test', evidence.expiresAt,
            ...(evidence.kind === 'zeptomail-api-rfc' ? [evidence.providerMessageId] : [])]);
          return { rows };
        }
        return { rows: [] };
      }, async close() { connection.closed = true; } };
      opened.push(connection); return connection;
    } });
    return { api, calls, opened };
  }
  const deliveryId = '12345678-1234-4234-8234-123456789012';
  const reference = () => ({ kind: 'delivered-rfc', mailbox: scope.mailbox, messageId: '<delivered-one@example.test>',
    rawSha256: '1'.repeat(64), deliveryId, recipientEmail: 'codex+user@example.test', expiresAt: new Date('2099-01-01T00:00:00Z') });
  const parentLookup = api => api.findNoticeBindings({ mailbox: scope.mailbox, parent: '<delivered-one@example.test>' });

  test('Case records require delivered RFC evidence and accepted exact-recipient rows while retaining ambiguity', async () => {
    const good = reference();
    const { api, opened, calls } = await recordStore({ references: [good], rows: [{ id: deliveryId }] });
    assert.deepEqual(await parentLookup(api), [{ deliveryId, expiresAt: good.expiresAt }]);
    assert.ok(Object.isFrozen(calls[0].reference)); assert.equal(opened.length, 1);
    assert.equal(opened[0].statements[0].statement, 'BEGIN READ ONLY');
    assert.match(opened[0].statements[1].statement, /lock_timeout/);
    assert.equal(opened[0].statements.at(-1).statement, 'COMMIT'); assert.equal(opened[0].closed, true);
    for (const fields of [{ kind: 'provider-request' }, { mailbox: 'other' }, { messageId: '<other@example.test>' },
      { rawSha256: null }, { rawSha256: 'not-a-hash' }, { deliveryId: 'zepto-provider-request-id' },
      { recipientEmail: 'CODEX+USER@EXAMPLE.TEST' }, { expiresAt: new Date('invalid') }]) {
      const bad = await recordStore({ references: [{ ...good, ...fields }], rows: [{ id: deliveryId }] });
      assert.deepEqual(await parentLookup(bad.api), []); assert.equal(bad.opened.length, 0);
    }
    const unaccepted = await recordStore({ references: [good], rows: [] });
    assert.deepEqual(await parentLookup(unaccepted.api), []); assert.equal(unaccepted.opened[0].closed, true);
    const ambiguous = await recordStore({ references: [good, { ...good }], rows: [{ id: deliveryId }] });
    assert.equal((await parentLookup(ambiguous.api)).length, 2, 'Duplicate RFC evidence is not silently deduplicated into authority');
    assert.deepEqual(await api.findNoticeBindings({ mailbox: 'other', parent: good.messageId }), []);
    assert.deepEqual(await api.findNoticeBindings({ mailbox: scope.mailbox, parent: 'provider-request-id' }), []);
    assert.equal(opened.length, 1);
  });

  test('Case provider composition requires an explicit retry policy before constructing adapters', async () => {
    const { createCaseMailboxImportPipeline } = await import(new URL('../../../../apps/worker/dist/case-mailbox.js', import.meta.url));
    const options = { enabled: true, scope,
      providerReference: { sourceProfileId: 'case-api-fixture', mailAgentKey: 'full-agent', fromAddress: 'accounts@example.test' },
      references: { lookup: async () => [], lookupInTransaction: async () => [] } };
    Object.defineProperty(options, 'custody', { get() { throw new Error('No adapter may be assembled before the missing-policy refusal'); } });
    assert.throws(() => createCaseMailboxImportPipeline(options), { message: 'Case provider references require an explicit retry policy.' });
    assert.equal(await createCaseMailboxImportPipeline({ enabled: false }).start().then(result => result.state), 'disabled');
  });

  test('Case records admit pinned provider API RFC evidence without MIME substitution and retain mixed ambiguity', async () => {
    const providerReference = { sourceProfileId: 'case-api-fixture', mailAgentKey: 'full-fixture-agent', fromAddress: 'accounts@example.test' };
    const metadata = () => ({ kind: 'zeptomail-api-rfc', mailbox: scope.mailbox, messageId: '<delivered-one@example.test>',
      deliveryId, recipientEmail: 'codex+user@example.test', expiresAt: new Date('2099-01-01T00:00:00Z'),
      providerMessageId: 'zeptomail:synthetic-request', sourceProfileId: providerReference.sourceProfileId,
      providerEmailReference: 'delivered-one@example.test', mailAgentKey: providerReference.mailAgentKey,
      fromAddress: providerReference.fromAddress, processedAt: new Date('2026-11-20T12:00:00Z'), deliveredAt: new Date('2026-11-20T12:00:01Z') });
    const good = metadata();
    const store = await recordStore({ references: [good], rows: [{ id: deliveryId }], providerReference });
    assert.deepEqual(await parentLookup(store.api), [{ deliveryId, expiresAt: good.expiresAt, providerMessageId: good.providerMessageId }]);
    assert.ok(store.opened[0].statements.some(value => value.statement.includes('provider_message_id=$4')));
    assert.ok(store.opened[0].statements.every(value => !value.statement.startsWith('SELECT DISTINCT')),
      'Provider metadata must not invoke outbound/inbound raw custody as a substitute for its proof');
    const unconfigured = await recordStore({ references: [good], rows: [{ id: deliveryId }] });
    assert.deepEqual(await parentLookup(unconfigured.api), []); assert.equal(unconfigured.opened.length, 0);
    for (const fields of [{ providerMessageId: 'request-without-provider-binding' }, { sourceProfileId: 'other' },
      { mailAgentKey: 'other' }, { fromAddress: 'other@example.test' }, { providerEmailReference: '<delivered-one@example.test>' },
      { processedAt: new Date('invalid') }, { deliveredAt: '2026-11-20T12:00:01Z' }, { rawSha256: undefined },
      { rawSha256: '1'.repeat(64) }, { rawStoreId: null }, { rawObjectVersion: 'invented' }]) {
      const invalid = await recordStore({ references: [{ ...metadata(), ...fields }], rows: [{ id: deliveryId }], providerReference });
      assert.deepEqual(await parentLookup(invalid.api), []); assert.equal(invalid.opened.length, 0);
    }
    const mixed = await recordStore({ references: [reference(), metadata()], rows: [{ id: deliveryId }], providerReference });
    assert.equal((await parentLookup(mixed.api)).length, 2, 'Mixed proof kinds never silently select one parent association');
    const partlyInvalid = await recordStore({ references: [metadata(), { ...metadata(), mailAgentKey: 'other' }],
      rows: [{ id: deliveryId }], providerReference });
    assert.deepEqual(await parentLookup(partlyInvalid.api), []); assert.equal(partlyInvalid.opened.length, 0);
  });

  test('Case locked reference lookup uses the supplied native transaction, separates absence from rejection and seals query authority', async () => {
    const { createCaseMailboxRecords } = await loadAdapters();
    const providerReference = { sourceProfileId: 'case-api-fixture', mailAgentKey: 'full-fixture-agent', fromAddress: 'accounts@example.test' };
    let references = [{ kind: 'zeptomail-api-rfc', mailbox: scope.mailbox, messageId: '<delivered-one@example.test>',
      deliveryId, recipientEmail: 'codex+user@example.test', expiresAt: new Date('2099-01-01T00:00:00Z'),
      providerMessageId: 'zeptomail:synthetic-request', sourceProfileId: providerReference.sourceProfileId,
      providerEmailReference: 'delivered-one@example.test', mailAgentKey: providerReference.mailAgentKey,
      fromAddress: providerReference.fromAddress, processedAt: new Date('2026-11-20T12:00:00Z'), deliveredAt: new Date('2026-11-20T12:00:01Z') }];
    const statements = []; let retainedQuery;
    const transaction = { execute() { assert.fail('Native reference SQL must not be reparsed through another executor'); },
      async query(statement, parameters) {
        assert.equal(this, transaction); statements.push({ statement, parameters });
        return { rows: [{ id: deliveryId }], rowCount: 1 };
      } };
    const api = createCaseMailboxRecords({ scope, providerReference,
      openConnection() { assert.fail('Locked lookup must not borrow another connection or transaction'); },
      references: { lookup: async () => references, lookupInTransaction: async (input, query) => {
        assert.ok(Object.isFrozen(input)); retainedQuery = query; return references;
      } } });
    providerReference.sourceProfileId = 'changed-after-construction';
    const found = await api.findNoticeBindingsInTransaction(transaction, { mailbox: scope.mailbox, parent: '<delivered-one@example.test>' });
    assert.equal(found.state, 'found'); assert.equal(found.bindings[0].providerMessageId, 'zeptomail:synthetic-request');
    assert.equal(statements.length, 1); assert.ok(statements[0].statement.includes('expires_at=$3'));
    assert.deepEqual(statements[0].parameters, [deliveryId, 'codex+user@example.test', new Date('2099-01-01T00:00:00Z'), 'zeptomail:synthetic-request']);
    await assert.rejects(() => retainedQuery('SELECT private_late_query', []));
    assert.equal(statements.length, 1, 'A producer cannot retain the transaction query past lookup completion');
    references = [];
    assert.equal((await api.findNoticeBindingsInTransaction(transaction, { mailbox: scope.mailbox, parent: '<delivered-one@example.test>' })).state, 'missing');
    references = [{ ...reference(), kind: 'unsupported' }];
    assert.equal((await api.findNoticeBindingsInTransaction(transaction, { mailbox: scope.mailbox, parent: '<delivered-one@example.test>' })).state, 'rejected');
    await assert.rejects(() => api.findNoticeBindingsInTransaction({ execute() {} }, { mailbox: scope.mailbox, parent: '<delivered-one@example.test>' }));

    const queryStarted = Promise.withResolvers(), releaseNative = Promise.withResolvers();
    const cancel = new AbortController();
    let canceledQuery, callbackSignal, nativeCalls = 0, nativeSettled = false, lookupSettled = false;
    const blockedTransaction = { execute() { assert.fail('Use the supplied native query'); },
      async query(statement) {
        assert.equal(this, blockedTransaction); assert.equal(statement, 'SELECT synthetic_pending_reference');
        nativeCalls++; queryStarted.resolve(); await releaseNative.promise; nativeSettled = true;
        return { rows: [], rowCount: 0 };
      } };
    const cancelApi = createCaseMailboxRecords({ scope,
      openConnection() { assert.fail('No additional connection'); },
      references: { lookup: async () => [], async lookupInTransaction(input, query, signal) {
        assert.equal(input.parent, '<delivered-one@example.test>'); canceledQuery = query; callbackSignal = signal;
        await query('SELECT synthetic_pending_reference'); return [];
      } } });
    const pendingLookup = cancelApi.findNoticeBindingsInTransaction(blockedTransaction,
      { mailbox: scope.mailbox, parent: '<delivered-one@example.test>' }, cancel.signal);
    void pendingLookup.then(() => { lookupSettled = true; }, () => { lookupSettled = true; });
    try {
      await queryStarted.promise; cancel.abort(); assert.equal(callbackSignal.aborted, true);
      await assert.rejects(() => canceledQuery('SELECT private_late_query'), { message: 'Case reference evidence is unavailable.' });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(nativeCalls, 1, 'Cancellation seals further SQL'); assert.equal(nativeSettled, false);
      assert.equal(lookupSettled, false, 'Lookup waits for native commands before releasing its transaction');
      releaseNative.resolve();
      await assert.rejects(pendingLookup, { message: 'Case reference evidence is unavailable.' });
      assert.equal(nativeSettled, true); assert.equal(lookupSettled, true);
      await assert.rejects(() => canceledQuery('SELECT private_after_return'), { message: 'Case reference evidence is unavailable.' });
      assert.equal(nativeCalls, 1, 'Retained query access remains sealed after rejection');
    } finally { releaseNative.resolve(); await Promise.allSettled([pendingLookup]); }
  });

  test('Case raw lookup is bound, read-only and private; conflicting receipts roll back and close the connection', async () => {
    const row = { raw_store_id: config.storeId, raw_object_key: rawKey, raw_object_version: 'version-1',
      raw_byte_count: rawFixture.length, raw_sha256: rawHash };
    const found = await recordStore({ rows: [row] });
    const receipt = await found.api.lookupReceipt({ mailbox: scope.mailbox, sha256: rawHash });
    assert.deepEqual(receipt, expectedReceipt()); assert.ok(Object.isFrozen(receipt));
    assert.deepEqual(found.opened[0].statements.find(value => value.statement.startsWith('SELECT DISTINCT')).parameters,
      [scope.mailbox, rawHash]);
    assert.equal(found.opened[0].closed, true);
    const absent = await recordStore();
    assert.equal(await absent.api.lookupReceipt({ mailbox: scope.mailbox, sha256: rawHash }), null);
    for (const options of [{ rows: [row, { ...row, raw_object_version: 'version-2' }] },
      { rows: [{ ...row, raw_sha256: '0'.repeat(64) }] }, { fail: true }]) {
      const bad = await recordStore(options);
      await assert.rejects(() => bad.api.lookupReceipt({ mailbox: scope.mailbox, sha256: rawHash }),
        { message: 'Case mailbox records are unavailable.' });
      assert.equal(bad.opened[0].statements.at(-1).statement, 'ROLLBACK'); assert.equal(bad.opened[0].closed, true);
    }
    await assert.rejects(() => found.api.lookupReceipt({ mailbox: 'other', sha256: rawHash }), /Invalid Case raw lookup/);
    assert.equal(found.opened.length, 1);
  });
});

describe('Case notifications — Staff alerts', () => {
  test('grant previews require explicit opt-in and keep operator notice authority unchanged', () => {
    for (const profile of ['web', 'worker', 'operator']) {
      const normal = buildCaseNotificationGrantStatements('fixture_case_grants', profile);
      assert.deepEqual(buildCaseNotificationGrantStatements('fixture_case_grants', profile, { staffNotices: false }), normal);
      assert.ok(!normal.some(statement => statement.includes('"tax_filing_case_staff_notice"')));
      const enabled = buildCaseNotificationGrantStatements('fixture_case_grants', profile, { staffNotices: true });
      assert.ok(Object.isFrozen(enabled));
      if (profile === 'operator') assert.deepEqual(enabled, normal);
      else assert.ok(enabled.some(statement => statement.includes('"tax_filing_case_staff_notice"')));
    }
  });

  test('grant previews reject malformed roles, profiles and non-boolean options before returning SQL', () => {
    for (const role of ['', 'Upper', 'runtime;DROP ROLE owner', 'x'.repeat(64), null]) {
      assert.throws(() => buildCaseNotificationGrantStatements(role), /INVALID_CASE_MAIL_RUNTIME_ROLE/);
    }
    for (const profile of ['', 'owner', false, null]) {
      assert.throws(() => buildCaseNotificationGrantStatements('fixture_case_grants', profile), /INVALID_CASE_MAIL_RUNTIME_PROFILE/);
    }
    for (const options of [null, false, 1, 'true', [], Object.create(null), Object.create({ staffNotices: true }),
      { unknown: true }, { staffNotices: undefined }, { staffNotices: null }, { staffNotices: 'false' },
      { [Symbol('unreviewed')]: true }]) {
      assert.throws(() => buildCaseNotificationGrantStatements('fixture_case_grants', 'web', options), /INVALID_CASE_MAIL_RUNTIME_OPTIONS/);
    }
  });

  test('grant previews reject accessors without evaluating them', () => {
    let reads = 0;
    const options = Object.defineProperty({}, 'staffNotices', { get() { reads += 1; return true; } });
    assert.throws(() => buildCaseNotificationGrantStatements('fixture_case_grants', 'web', options), /INVALID_CASE_MAIL_RUNTIME_OPTIONS/);
    assert.equal(reads, 0);
  });

  test('actual assignment and client-reply staff alerts retain atomic, generation-bound fake delivery', { timeout: 180000 }, async t => {
    const require = createRequire(new URL('../../package.json', import.meta.url));
    const { Pool } = require('pg');
    const engine = await loadCaseNotificationEngine();
    const fixture = await createGeneralSupportFixture(), owner = fixture.pool;
    const runtimeRole = 'fixture_case_staff_notice_web';
    let pool, runtime, mail;
    const environment = { CASE_STAFF_NOTICES_ENABLED: 'true', STAFF_NOTICE_DELIVERY_ENABLED: 'true',
      CASE_SUPPORT_QUEUE_NOTICE_ENABLED: 'false', MAIL_WAKE_SOCKET_PATH: undefined, MAIL_WAKE_RELAY_SECRET: undefined };
    const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
    for (const [key, value] of Object.entries(environment)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    t.after(async () => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      try { await mail?.close(); }
      finally {
        runtime?.close();
        try { await pool?.end(); }
        finally { await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); }
      }
    });
    await owner.query(`CREATE ROLE ${runtimeRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    for (const statement of buildNeonRuntimeGrantStatements(runtimeRole, { staffWorkspace: true, intake: true })) await owner.query(statement);
    mail = await prepareCaseNotificationMail({ owner, runtimeRole }, { engine, staffNotices: true });
    pool = new Pool({ ...owner.options, user: runtimeRole, max: 3, application_name: 'case_staff_notice_fixture' });
    runtime = await createClientCaseConversationRuntime(pool, { fixtureOwnerPool: owner, ...mail.runtimeOptions });
    const policy = { recheckResourceAccess: runtime.recheckTaxFilingCaseSessionAccess };
    const queueName = engine.mail.get('@jambo-finance/mail/contracts').staffNoticeQueueName;
    t.diagnostic('Actual Case writes, restricted staff-notice worker and ID-only durable jobs on owned socket PostgreSQL; fake sender only, no provider or Neon.');

    async function person(name, role) {
      const actor = await runtime.seed();
      const authenticator = randomUUID(), recovery = randomUUID();
      await owner.query(`UPDATE "user" SET name=$2,two_factor_enabled=true,authenticator_version=$3,
        recovery_codes_version=$4,recovery_codes_acknowledged_version=$4 WHERE id=$1`, [actor.userId, name, authenticator, recovery]);
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
        VALUES($1,$2,'SYNTHETIC-UNUSED','SYNTHETIC-UNUSED',true)`, [randomUUID(), actor.userId]);
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
        factor_authenticator_version=$2 WHERE id=$1`, [actor.sessionId, authenticator]);
      if (role) {
        await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
          VALUES($1,'active',true,$2)`, [actor.userId, role === 'admin']);
        await owner.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,$2,'active')`, [actor.userId, role]);
        if (role === 'admin') await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
          revision,staff_status,can_handle_support,can_manage_support)
          VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [actor.userId, randomUUID()]);
      }
      return actor;
    }
    const founder = await person('Synthetic founder notice recipient', 'admin');
    const staff = await person('Synthetic primary notice recipient', 'staff');
    const senior = await person('Synthetic escalation notice recipient', 'staff');
    const unrelated = await person('Synthetic unassigned preparer', 'staff');
    const client = await person('Synthetic separate client');
    async function create() {
      return (await runtime.createTaxFilingCase(client.headers, {
        taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
      }, policy)).taxFilingCase;
    }
    async function assignment(filing, target = staff, kind = 'primary') {
      const revision = (await owner.query('SELECT revision FROM tax_filing_case WHERE id=$1', [filing.id])).rows[0].revision;
      return { taxFilingCaseId: filing.id, staffUserId: target.userId, kind,
        expectedTaxFilingCaseRevision: revision, reason: 'Synthetic Case staff notice assignment', requestId: randomUUID() };
    }
    const assign = async (filing, target = staff, kind = 'primary') => {
      const command = await assignment(filing, target, kind);
      return { command, receipt: await runtime.assignSupport(founder.headers, command, policy) };
    };
    const clientCommand = filing => ({ taxFilingCaseId: filing.id, membershipRevision: 1,
      clientRequestId: randomUUID(), body: 'PRIVATE synthetic client body excluded from all staff alert messages' });
    const notices = async filing => (await owner.query(`SELECT n.id,n.kind,n.source_id,n.grant_id,n.message_id,
      n.recipient_user_id,n.staff_revision,n.membership_revision,d.id AS delivery_id,d.notice_scope,d.recipient_email,d.state
      FROM tax_filing_case_staff_notice n LEFT JOIN staff_notice_delivery d ON d.notice_id=n.id AND d.notice_scope='tax-filing-case'
      WHERE n.tax_filing_case_id=$1 ORDER BY n.created_at,n.id`, [filing.id])).rows;
    const state = async filing => (await owner.query(`SELECT revision,last_message_number,
      (SELECT count(*)::int FROM tax_filing_case_message WHERE tax_filing_case_id=$1) AS messages,
      (SELECT count(*)::int FROM audit_event WHERE tax_filing_case_id=$1) AS audits,
      (SELECT count(*)::int FROM tax_filing_case_support_grant WHERE tax_filing_case_id=$1) AS grants,
      (SELECT count(*)::int FROM tax_filing_case_staff_notice WHERE tax_filing_case_id=$1) AS notices,
      (SELECT count(*)::int FROM staff_notice_delivery d JOIN tax_filing_case_staff_notice n ON n.id=d.notice_id
        WHERE n.tax_filing_case_id=$1 AND d.notice_scope='tax-filing-case') AS deliveries,
      (SELECT count(*)::int FROM application_jobs.job j JOIN staff_notice_delivery d ON j.data->>'deliveryId'=d.id::text
        JOIN tax_filing_case_staff_notice n ON n.id=d.notice_id WHERE n.tax_filing_case_id=$1 AND j.name=$2) AS jobs
      FROM tax_filing_case WHERE id=$1`, [filing.id, queueName])).rows[0];
    const processNotice = id => mail.staffProcessor(id, new globalThis.AbortController().signal, false);
    const readNotices = (person, input = {}) => runtime.withWorkspaceActor(person.headers, {}, async context => {
      const eligibility = await runtime.lockWorkspaceCaseEligibility(context.transaction, context.binding.userId);
      return runtime.readWorkspaceCaseStaffNotices({ transaction: context.transaction,
        actor: { userId: context.binding.userId, sessionId: context.binding.sessionId },
        assertSessionAccess: context.assertLive,
      }, eligibility, context.membership, input);
    });
    async function blocked(operation, blockerPid) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        for (const pid of operation.pids) {
          if ((await owner.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [blockerPid, pid])).rows[0].blocked) return pid;
        }
        await delay(5);
      }
      assert.fail('PostgreSQL must report the exact Case notice grant wait');
    }
    async function rejectQueue(work) {
      await owner.query(`CREATE FUNCTION fail_case_staff_notice_queue_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.name='${queueName}' THEN RAISE EXCEPTION 'Synthetic staff notice queue failure'; END IF; RETURN NEW; END$$`);
      await owner.query('CREATE TRIGGER fail_case_staff_notice_queue_fixture BEFORE INSERT ON application_jobs.job FOR EACH ROW EXECUTE FUNCTION fail_case_staff_notice_queue_fixture()');
      try { await assert.rejects(work, error => error.statusCode === 500 || error.statusCode === 503); }
      finally {
        await owner.query('DROP TRIGGER fail_case_staff_notice_queue_fixture ON application_jobs.job');
        await owner.query('DROP FUNCTION fail_case_staff_notice_queue_fixture()');
      }
    }

    await t.test('assignment confirmation, exact and concurrent retries retain one notice and one ID-only email job', async () => {
      const filing = await create(), command = await assignment(filing, founder);
      const contenders = await Promise.allSettled([runtime.assignSupport(founder.headers, command, policy), runtime.assignSupport(founder.headers, command, policy)]);
      const [winner] = contenders.filter(result => result.status === 'fulfilled'); assert.ok(winner);
      for (const result of contenders) {
        if (result.status === 'fulfilled') assert.deepEqual(result.value, winner.value);
        else { assert.equal(result.reason.statusCode, 409); assert.equal(result.reason.body.code, 'TAX_FILING_CASE_ASSIGNMENTS_CHANGED'); }
      }
      assert.deepEqual(await runtime.assignSupport(founder.headers, command, policy), winner.value);
      const rows = await notices(filing); assert.equal(rows.length, 1);
      assert.equal(rows[0].kind, 'assigned'); assert.equal(rows[0].recipient_user_id, founder.userId);
      assert.equal(rows[0].grant_id, winner.value.grantId); assert.equal(rows[0].source_id, winner.value.grantId);
      assert.equal(rows[0].message_id, null); assert.equal(rows[0].notice_scope, 'tax-filing-case');
      assert.deepEqual((await owner.query('SELECT data FROM application_jobs.job WHERE name=$1 AND id=$2', [queueName, rows[0].delivery_id])).rows,
        [{ data: { deliveryId: rows[0].delivery_id } }]);
      const committed = await state(filing);
      await runtime.assignSupport(founder.headers, command, policy); assert.deepEqual(await state(filing), committed);
      const calls = mail.staffCaptured.length;
      const boss = new engine.PgBoss({ schema: engine.mail.get('@jambo-finance/mail/migrations').mailQueueSchema,
        db: { executeSql: (sql, values) => mail.workerPool.query(sql, values) },
        migrate: false, createSchema: false, schedule: false, supervise: false,
        registerInstance: false, useListenNotify: false, persistWarnings: false });
      const queueErrors = []; boss.on('error', () => { queueErrors.push('queue-error'); });
      try {
        await boss.start({ attempts: 1 });
        const [job] = await boss.fetch(queueName, { batchSize: 1, includeMetadata: true });
        assert.equal(job.id, rows[0].delivery_id); assert.deepEqual(job.data, { deliveryId: rows[0].delivery_id });
        await processNotice(job.data.deliveryId);
        const attempt = { id: job.id, retryCount: job.retryCount };
        await boss.complete(queueName, attempt); await boss.complete(queueName, attempt);
        assert.equal((await owner.query('SELECT state FROM application_jobs.job WHERE name=$1 AND id=$2', [queueName, job.id])).rows[0].state, 'completed');
      } finally { await boss.stop({ graceful: true, timeout: 5000 }); }
      assert.deepEqual(queueErrors, []);
      await processNotice(rows[0].delivery_id);
      assert.equal(mail.staffCaptured.length, calls + 1);
      const email = mail.staffCaptured.at(-1);
      assert.equal(email.to, rows[0].recipient_email); assert.equal(email.clientReference, rows[0].delivery_id);
      assert.equal(email.omitReplyTo, true);
      assert.ok(email.text.includes(`${runtime.caseRequestOrigin}/en/staff/work/conversations/${filing.id}`));
      for (const privateValue of [client.userId, 'PRIVATE synthetic', 'Synthetic separate client']) assert.ok(!email.text.includes(privateValue));
      assert.equal((await notices(filing))[0].state, 'accepted');
    });

    await t.test('only a saved client reply notifies current primary and escalation grantees without notifying unrelated staff', async () => {
      const filing = await create();
      await assign(filing); await assign(filing, senior, 'escalation');
      const command = clientCommand(filing), before = await state(filing);
      const saved = await runtime.replyAsClient(client.headers, command, policy);
      const rows = (await notices(filing)).filter(row => row.kind === 'client-reply');
      assert.deepEqual(new Set(rows.map(row => row.recipient_user_id)), new Set([staff.userId, senior.userId]));
      assert.ok(rows.every(row => row.message_id === saved.id && row.source_id === saved.id));
      assert.ok(!rows.some(row => [client.userId, unrelated.userId].includes(row.recipient_user_id)));
      const committed = await state(filing);
      assert.equal(committed.messages, before.messages + 1); assert.equal(committed.notices, before.notices + 2);
      await runtime.replyAsClient(client.headers, command, policy); assert.deepEqual(await state(filing), committed);
      const supportGrant = (await notices(filing)).find(row => row.kind === 'assigned' && row.recipient_user_id === staff.userId).grant_id;
      await runtime.replyAsStaff(staff.headers, { taxFilingCaseId: filing.id, grantId: supportGrant,
        clientRequestId: randomUUID(), body: 'Synthetic staff response does not alert assigned staff' }, policy);
      assert.equal((await notices(filing)).length, committed.notices);
      const calls = mail.staffCaptured.length;
      for (const row of rows) await processNotice(row.delivery_id);
      assert.equal(mail.staffCaptured.length, calls + 2);
      assert.ok(mail.staffCaptured.slice(calls).every(email => !email.text.includes(command.body)));
    });

    await t.test('a client author with a support grant is excluded and an unverified grantee receives no alert', async () => {
      const author = await person('Synthetic client and support author', 'staff');
      const filing = await create();
      await owner.query(`INSERT INTO tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id)
        VALUES($1,$2,$3)`, [filing.id, author.userId, founder.userId]);
      await assign(filing, author); await assign(filing, senior, 'escalation');
      await owner.query('UPDATE "user" SET email_verified=false WHERE id=$1', [senior.userId]);
      try {
        const saved = await runtime.replyAsClient(author.headers, clientCommand(filing), policy);
        assert.deepEqual((await notices(filing)).filter(row => row.message_id === saved.id), []);
      } finally { await owner.query('UPDATE "user" SET email_verified=true WHERE id=$1', [senior.userId]); }
      const saved = await runtime.replyAsClient(author.headers, clientCommand(filing), policy);
      assert.deepEqual((await notices(filing)).filter(row => row.message_id === saved.id).map(row => row.recipient_user_id), [senior.userId]);
    });

    await t.test('queue failure atomically rolls back assignment or client reply and their notice, audit and delivery', async () => {
      const filing = await create(), command = await assignment(filing);
      const before = await state(filing);
      await rejectQueue(() => runtime.assignSupport(founder.headers, command, policy));
      assert.deepEqual(await state(filing), before);
      await runtime.assignSupport(founder.headers, command, policy);
      const reply = clientCommand(filing), assigned = await state(filing);
      await rejectQueue(() => runtime.replyAsClient(client.headers, reply, policy));
      assert.deepEqual(await state(filing), assigned);
      const saved = await runtime.replyAsClient(client.headers, reply, policy);
      assert.equal((await notices(filing)).filter(row => row.kind === 'client-reply' && row.message_id === saved.id).length, 1);
    });

    await t.test('failed private worker wake rolls the assignment and reply source back before an exact retry', async () => {
      const filing = await create(), command = await assignment(filing), before = await state(filing);
      async function unavailableWake(work) {
        process.env.MAIL_WAKE_SOCKET_PATH = join(fixture.directory, 'absent-staff-worker.sock');
        process.env.MAIL_WAKE_RELAY_SECRET = Buffer.alloc(32, 0x38).toString('base64');
        try { await assert.rejects(work, error => error.statusCode === 500 || error.statusCode === 503); }
        finally { delete process.env.MAIL_WAKE_SOCKET_PATH; delete process.env.MAIL_WAKE_RELAY_SECRET; }
      }
      await unavailableWake(() => runtime.assignSupport(founder.headers, command, policy));
      assert.deepEqual(await state(filing), before);
      await runtime.assignSupport(founder.headers, command, policy);
      const reply = clientCommand(filing), assigned = await state(filing);
      await unavailableWake(() => runtime.replyAsClient(client.headers, reply, policy));
      assert.deepEqual(await state(filing), assigned);
      const saved = await runtime.replyAsClient(client.headers, reply, policy);
      assert.equal((await notices(filing)).filter(row => row.message_id === saved.id).length, 1);
    });

    await t.test('feature gates separate private notice creation from email jobs and workers cannot read protected Case content', async () => {
      const { rows: [defaults] } = await pool.query(`SELECT
        has_column_privilege(current_user,'tax_filing_case_staff_notice','id','INSERT') AS id,
        has_column_privilege(current_user,'tax_filing_case_staff_notice','created_at','INSERT') AS created_at,
        has_table_privilege(current_user,'tax_filing_case_staff_notice','INSERT') AS whole_table`);
      assert.deepEqual(defaults, { id: true, created_at: true, whole_table: false },
        'Current Drizzle DEFAULT columns are insertable without a blanket future-column grant');
      await assert.rejects(() => mail.workerPool.query('SELECT created_at FROM tax_filing_case_staff_notice WHERE false'),
        error => error.code === '42501');
      await owner.query('ALTER TABLE tax_filing_case_staff_notice ADD COLUMN fixture_future_notice text');
      try {
        for (const reader of [pool, mail.workerPool]) await assert.rejects(() => reader.query(
          'SELECT fixture_future_notice FROM tax_filing_case_staff_notice WHERE false'), error => error.code === '42501');
        await assert.rejects(() => pool.query("INSERT INTO tax_filing_case_staff_notice(fixture_future_notice) VALUES('unreviewed')"),
          error => error.code === '42501');
      } finally { await owner.query('ALTER TABLE tax_filing_case_staff_notice DROP COLUMN fixture_future_notice'); }
      for (const sql of ['SELECT body FROM tax_filing_case_message LIMIT 1', 'SELECT name FROM "user" LIMIT 1',
        'SELECT grant_reason FROM tax_filing_case_support_grant LIMIT 1', 'SELECT * FROM session LIMIT 1',
        'SELECT * FROM two_factor LIMIT 1', 'UPDATE tax_filing_case_staff_notice SET kind=kind WHERE false']) {
        await assert.rejects(() => mail.workerPool.query(sql), error => error.code === '42501');
      }
      await assert.rejects(() => pool.query("UPDATE staff_notice_delivery SET state='accepted' WHERE false"), error => error.code === '42501');
      await assert.rejects(() => pool.query(`INSERT INTO staff_notice_delivery(id,notice_id,notice_scope,channel,
        recipient_email,locale,state,completed_at) VALUES($1,$2,'tax-filing-case','email','fixture@example.test','en','accepted',clock_timestamp())`,
      [randomUUID(), randomUUID()]), error => error.code === '42501');
      const disabled = await create(); process.env.CASE_STAFF_NOTICES_ENABLED = 'false';
      try { await assign(disabled); assert.deepEqual(await notices(disabled), []); }
      finally { process.env.CASE_STAFF_NOTICES_ENABLED = 'true'; }
      const inAppOnly = await create(); process.env.STAFF_NOTICE_DELIVERY_ENABLED = 'false';
      try {
        await assign(inAppOnly);
        const rows = await notices(inAppOnly); assert.equal(rows.length, 1); assert.equal(rows[0].delivery_id, null);
        assert.equal((await state(inAppOnly)).jobs, 0);
      } finally { process.env.STAFF_NOTICE_DELIVERY_ENABLED = 'true'; }
    });

    await t.test('grant replacement and revocation prevent old notices from sending, including a fresh grant to the same person', async () => {
      const filing = await create(), first = await assign(filing);
      const [initial] = await notices(filing);
      await assign(filing, senior);
      await assign(filing, staff);
      const rows = await notices(filing); assert.equal(rows.length, 3);
      assert.notEqual(rows.at(-1).grant_id, first.receipt.grantId);
      const calls = mail.staffCaptured.length;
      await processNotice(initial.delivery_id);
      assert.equal(mail.staffCaptured.length, calls); assert.equal((await notices(filing))[0].state, 'skipped');
      await processNotice(rows.at(-1).delivery_id); assert.equal(mail.staffCaptured.length, calls + 1);
      const other = await create(), assigned = await assign(other);
      const [revoked] = await notices(other);
      await runtime.revokeSupport(founder.headers, { taxFilingCaseId: other.id, grantId: assigned.receipt.grantId,
        expectedTaxFilingCaseRevision: assigned.receipt.taxFilingCaseRevision,
        reason: 'Synthetic revoke before dispatch', requestId: randomUUID() }, policy);
      await processNotice(revoked.delivery_id); assert.equal(mail.staffCaptured.length, calls + 1);
      assert.equal((await notices(other))[0].state, 'skipped');
    });

    await t.test('notice reads are viewer-bound and old grants cannot regain their rows or cursors', async () => {
      const filing = await create(); await assign(filing);
      const [old] = await notices(filing), page = await readNotices(staff, { limit: 25 });
      assert.equal(page.viewerUserId, staff.userId); assert.equal(page.viewerSessionId, staff.sessionId);
      const row = page.notices.find(value => value.id === old.id); assert.ok(row);
      assert.deepEqual(Object.keys(row).sort(), ['createdAt', 'id', 'kind', 'taxFilingCaseId']);
      assert.ok(!(await readNotices(unrelated)).notices.some(value => value.id === old.id));
      await assert.rejects(() => readNotices(unrelated, { afterId: old.id }), error => error.statusCode === 403);
      await assign(filing, senior); await assign(filing, staff);
      assert.ok(!(await readNotices(staff, { limit: 25 })).notices.some(value => value.id === old.id));
      await assert.rejects(() => readNotices(staff, { afterId: old.id }), error => error.statusCode === 403);
      await assert.rejects(() => readNotices(client), error => error.statusCode === 403);
    });

    await t.test('the exact notice grant serializes reads and revocation in both winning orders without Case locks', async () => {
      const first = await create(); const firstAssignment = await assign(first);
      const [firstNotice] = await notices(first);
      const writer = await owner.connect(); let reading;
      try {
        await writer.query('BEGIN');
        await writer.query(`UPDATE tax_filing_case_support_grant SET revoked_at=clock_timestamp(),
          revoked_by_user_id=$2,revocation_reason='Synthetic held notice revocation' WHERE id=$1`, [firstAssignment.receipt.grantId, founder.userId]);
        reading = runtime.observe(() => readNotices(staff, { limit: 25 }));
        await blocked(reading, writer.processID);
        await writer.query('COMMIT');
        const result = await reading.done; assert.equal(result.ok, true, result.error?.message);
        assert.ok(!result.value.notices.some(row => row.id === firstNotice.id));
      } finally { await writer.query('ROLLBACK'); await reading?.done; writer.release(); }

      const second = await create(); const secondAssignment = await assign(second);
      const [secondNotice] = await notices(second);
      let markHeld, releaseRead;
      const held = new Promise(resolve => { markHeld = resolve; });
      const release = new Promise(resolve => { releaseRead = resolve; });
      const liveRead = runtime.observe(() => readNotices(staff, { limit: 25 }), async (query, run) => {
        const result = await run();
        if (/FROM "tax_filing_case_staff_notice"/i.test(query.sql) && /for share/i.test(query.sql)) {
          markHeld(); await release;
        }
        return result;
      });
      const laterWriter = await owner.connect(); let updating;
      try {
        await held;
        await laterWriter.query('BEGIN');
        updating = laterWriter.query(`UPDATE tax_filing_case_support_grant SET revoked_at=clock_timestamp(),
          revoked_by_user_id=$2,revocation_reason='Synthetic later notice revocation' WHERE id=$1`, [secondAssignment.receipt.grantId, founder.userId]);
        const deadline = Date.now() + 4000; let waits = false;
        while (Date.now() < deadline && !waits) {
          const { rows: [row] } = await owner.query('SELECT pg_blocking_pids($1) AS blockers', [laterWriter.processID]);
          waits = row.blockers.some(pid => liveRead.pids.has(pid));
          if (!waits) await delay(5);
        }
        assert.equal(waits, true, 'The exact-grant read must hold revocation until its final live-session check and commit');
        releaseRead();
        const read = await liveRead.done; assert.equal(read.ok, true, read.error?.message);
        assert.ok(read.value.notices.some(row => row.id === secondNotice.id));
        await updating; await laterWriter.query('COMMIT');
        assert.ok(!(await readNotices(staff, { limit: 25 })).notices.some(row => row.id === secondNotice.id));
        assert.ok(!liveRead.queries.some(query => /FROM "tax_filing_case".*for (?:share|update)/is.test(query.sql)));
      } finally { releaseRead(); await liveRead.done; if (updating) await updating; await laterWriter.query('ROLLBACK'); laterWriter.release(); }
    });

    await t.test('dispatch rejects changed staff, workspace and verified address generations', async () => {
      const changes = [
        { name: 'staff suspended', apply: () => owner.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [staff.userId]),
          restore: () => owner.query("UPDATE staff_access SET status='active' WHERE user_id=$1", [staff.userId]) },
        { name: 'membership revision replaced', apply: () => owner.query('UPDATE staff_workspace_membership SET revision=revision+1 WHERE user_id=$1', [staff.userId]),
          restore: async () => {} },
        { name: 'address changed', apply: () => owner.query('UPDATE "user" SET email=$2 WHERE id=$1', [staff.userId, `changed-${randomUUID()}@example.test`]),
          restore: async () => {} },
        { name: 'address unverified', apply: () => owner.query('UPDATE "user" SET email_verified=false WHERE id=$1', [staff.userId]),
          restore: () => owner.query('UPDATE "user" SET email_verified=true WHERE id=$1', [staff.userId]) },
      ];
      for (const change of changes) {
        const filing = await create(); await assign(filing);
        const [row] = await notices(filing), calls = mail.staffCaptured.length;
        await change.apply();
        try { await processNotice(row.delivery_id); assert.equal(mail.staffCaptured.length, calls, change.name);
          assert.equal((await notices(filing))[0].state, 'skipped', change.name); }
        finally { await change.restore(); }
      }
    });

    await t.test('the worker rechecks exact eligibility after rendering and holds ambiguous provider acceptance without resending', async () => {
      const filing = await create(); await assign(filing);
      const [row] = await notices(filing), calls = mail.staffCaptured.length;
      const repository = mail.staffRepository;
      const originalTarget = repository.target.bind(repository); let reads = 0;
      repository.target = async attempt => {
        reads++;
        if (reads === 2) await owner.query('UPDATE "user" SET email_verified=false WHERE id=$1', [staff.userId]);
        return originalTarget(attempt);
      };
      try {
        await processNotice(row.delivery_id); assert.equal(reads, 2); assert.equal(mail.staffCaptured.length, calls);
        assert.equal((await notices(filing))[0].state, 'skipped');
      } finally { repository.target = originalTarget; await owner.query('UPDATE "user" SET email_verified=true WHERE id=$1', [staff.userId]); }
      const uncertain = await create(); await assign(uncertain);
      const [held] = await notices(uncertain); let attempts = 0;
      mail.setStaffTransport(async () => { attempts++; throw new Error('Synthetic accepted outcome lost'); });
      try {
        await processNotice(held.delivery_id); await processNotice(held.delivery_id);
        assert.equal(attempts, 1); assert.equal((await notices(uncertain))[0].state, 'failed');
        assert.equal((await owner.query('SELECT reason FROM staff_notice_delivery WHERE id=$1', [held.delivery_id])).rows[0].reason,
          'provider-acceptance-uncertain');
      } finally { mail.setStaffTransport(async email => { mail.staffCaptured.push(email); return `synthetic-staff-${mail.staffCaptured.length}`; }); }
    });

    await t.test('a revoked actor session cannot create or retry an assignment or client-reply notice', async () => {
      const actor = await person('Synthetic revoked founder', 'admin');
      const filing = await create(), command = await assignment(filing), reply = clientCommand(filing);
      await runtime.assignSupport(actor.headers, command, policy);
      await runtime.replyAsClient(client.headers, reply, policy);
      const before = await state(filing);
      await owner.query('DELETE FROM session WHERE id IN ($1,$2)', [actor.sessionId, client.sessionId]);
      for (const work of [
        () => runtime.assignSupport(actor.headers, command, policy),
        () => runtime.assignSupport(actor.headers, { ...command, requestId: randomUUID() }, policy),
        () => runtime.replyAsClient(client.headers, reply, policy),
        () => runtime.replyAsClient(client.headers, { ...reply, clientRequestId: randomUUID() }, policy),
      ]) await assert.rejects(work, error => error.statusCode === 401 || error.statusCode === 403);
      assert.deepEqual(await state(filing), before);
      assert.ok(mail.staffSafeLogs.every(entry => !JSON.stringify(entry).includes('PRIVATE synthetic')));
    });
  });
});

describe('Case notification content', () => {
  const app = fileURLToPath(new URL('../..', import.meta.url));
  const requireApp = createRequire(path.join(app, 'package.json'));
  const ts = requireApp('typescript');
  const mailSource = path.resolve(app, '../../packages/mail/src');
  const cache = new Map();
  function load(file) {
    if (file.endsWith('.json')) return JSON.parse(readFileSync(file, 'utf8'));
    if (cache.has(file)) return cache.get(file).exports;
    assert.ok(file.startsWith(path.join(app, 'src') + path.sep) || file.startsWith(mailSource + path.sep),
      'Only trusted application and shared rendering source is compiled');
    const compiled = ts.transpileModule(readFileSync(file, 'utf8'), { fileName: file,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true, resolveJsonModule: true } }).outputText;
    const entry = { exports: {} }; cache.set(file, entry);
    new Function('require', 'module', 'exports', compiled)(specifier => {
      if (specifier === '@jambo-finance/mail/types') return load(path.join(mailSource, 'types.ts'));
      if (specifier === '@jambo-finance/mail/components/guiding-thread-email') {
        return load(path.join(mailSource, 'components/guiding-thread-email.tsx'));
      }
      if (!specifier.startsWith('.')) return requireApp(specifier);
      const target = path.resolve(path.dirname(file), specifier);
      const resolved = [target, `${target}.ts`, `${target}.tsx`, path.join(target, 'index.tsx')]
        .find(value => existsSync(value) && (value.endsWith('.ts') || value.endsWith('.tsx') || value.endsWith('.json')));
      assert.ok(resolved, `Missing trusted render dependency: ${specifier}`);
      return load(resolved);
    }, entry, entry.exports);
    return entry.exports;
  }
  const { renderCaseReplyNotification } = load(path.join(app, 'src/server/tax-filing-cases/notification-content.ts'));
  const { caseEmailDelivery } = load(path.join(app, 'src/server/tax-filing-cases/notification-state.ts'));
  const { decryptCaseReply, encryptCaseReply, hashCaseReply } = load(path.join(mailSource, 'crypto.ts'));
  const input = { taxFilingCaseId: '11111111-1111-4111-8111-111111111111',
    senderName: 'Synthetic Full Sender Name', senderKind: 'support', body: 'Synthetic case reply.',
    locale: 'en', origin: 'https://portal.example.invalid', sentAt: new Date('2026-11-09T12:00:00Z') };

  for (const locale of ['en', 'sw']) for (const senderKind of ['support', 'client']) {
    test(`${locale} ${senderKind} copy preserves the full escaped reply and a protected portal destination`, async () => {
      const body = 'First line <script>doNotRun()</script> & evidence\n\nSecond line: {literal} — taarifa.\n' + 'X'.repeat(3000);
      const result = await renderCaseReplyNotification({ ...input, locale, senderKind, body });
      assert.ok(result.text.includes(body), 'Complete plain-text public body is retained');
      assert.ok(result.html.includes('&lt;script&gt;doNotRun()&lt;/script&gt;'));
      assert.ok(!result.html.includes('<script>doNotRun()'));
      const actionUrl = `https://portal.example.invalid/${locale}/account/tax-filing-cases/${input.taxFilingCaseId}/conversation`;
      assert.ok(result.text.includes(actionUrl));
      assert.ok(result.html.includes(actionUrl));
      assert.ok(result.text.includes(input.senderName));
      const [portalInstruction, signOff] = locale === 'sw'
        ? ['Fungua mazungumzo kwenye akaunti yako ili kujibu.', 'Timu ya Jambo Finance.']
        : ['Open the conversation in your account to reply.', 'The Jambo Finance team.'];
      for (const content of [result.html, result.text]) {
        assert.ok(content.includes(portalInstruction), 'Reply instructions point to the portal');
        assert.ok(content.includes(signOff), 'The case reply keeps the team sign-off');
        assert.ok(!/reply to this email|you can reply by email|jibu barua pepe hii|unaweza kujibu kwa barua pepe/i.test(content),
          'The case reply never offers replies by email');
      }
      assert.doesNotMatch(result.html, /data:application\/pdf|Content-Disposition: attachment/);
    });
  }

  test('missing display name stays honest and a maximum-sized body is never truncated', async () => {
    const body = 'X'.repeat(32768);
    const result = await renderCaseReplyNotification({ ...input, senderName: null, body });
    assert.ok(result.text.includes(body));
    assert.ok(!result.text.includes('undefined'));
  });

  test('rendered Case notices retain the exact route accepted by the queued mail format', async () => {
    const key = Buffer.alloc(32, 0x42);
    for (const locale of ['en', 'sw']) {
      const rendered = await renderCaseReplyNotification({ ...input, locale });
      const context = {
        id: 'synthetic-delivery', sourceId: 'synthetic-source', taxFilingCaseId: input.taxFilingCaseId,
        caseMessageId: 'synthetic-message', requesterUserId: 'synthetic-client', membershipRevision: 1,
        recipientEmail: 'client@example.invalid', locale, origin: input.origin,
        expiresAt: new Date('2026-11-16T12:00:00Z'), casePayloadHash: hashCaseReply(rendered),
      };
      assert.deepEqual(decryptCaseReply(encryptCaseReply(rendered, context, key), context, key), rendered);
    }
  });

  test('real bilingual rendering bounds worst-case escaped maximum replies without truncation', async t => {
    let maximumBytes = 0;
    for (const locale of ['en', 'sw']) {
      for (const body of ['"'.repeat(32768), '\\'.repeat(32768), '\u0001'.repeat(32768), 'X' + '\n'.repeat(32766) + 'X']) {
        const rendered = await renderCaseReplyNotification({ ...input, locale, body });
        assert.ok(rendered.text.includes(body));
        const size = Buffer.byteLength(JSON.stringify(rendered), 'utf8');
        maximumBytes = Math.max(maximumBytes, size);
        assert.ok(size <= 524288, `Bounded encrypted case envelope must preserve the full ${size}-byte rendering`);
      }
    }
    t.diagnostic(`Largest real HTML/text/subject envelope: ${maximumBytes} bytes; reviewed cap 524288 bytes.`);
  });

  test('malformed IDs, unsafe destinations and invalid or oversized bodies fail closed', async () => {
    for (const override of [{ taxFilingCaseId: input.taxFilingCaseId + '\n' },
      { taxFilingCaseId: '11111111-1111-3111-8111-111111111111' },
      { origin: 'https://portal.example.invalid/path' }, { origin: 'https://user:secret@portal.example.invalid' },
      { origin: 'http://foreign.invalid' }, { body: '' }, { body: '   ' },
      { body: 'X'.repeat(32769) }, { body: '\ud800' }, { body: 'hidden\u0000value' }, { locale: 'unknown' }]) {
      await assert.rejects(renderCaseReplyNotification({ ...input, ...override }));
    }
  });

  test('case delivery state never promotes a pending, skipped or failed copy to accepted', () => {
    for (const [states, expected] of [[[], 'not-requested'], [['pending'], 'queued'], [['sending'], 'queued'],
      [['accepted', 'pending'], 'queued'], [['accepted', 'accepted'], 'accepted'], [['skipped'], 'not-sent'],
      [['accepted', 'skipped'], 'not-sent'], [['failed', 'accepted'], 'failed'], [['failed', 'pending'], 'failed']]) {
      assert.equal(caseEmailDelivery(states), expected);
    }
  });

  test('unknown delivery states fail closed rather than inventing delivered status', () => {
    assert.throws(() => caseEmailDelivery(['delivered']));
  });
});

describe('Client conversation requests', () => {
  const { Request, ReadableStream } = globalThis;

  const origin = 'http://localhost:3417';
  function fixture() {
    const calls = [], policy = { recheckResourceAccess: async () => {} };
    const snapshot = { taxFilingCase: { id: 'synthetic-case', taxYear: 2026, workflowState: 'DRAFT' },
      access: { kind: 'client', membershipRevision: 3 },
      permissions: { manageSupport: false, staffReply: null, clientReply: { membershipRevision: 3 }, pickSupportStaff: false },
      supportTeam: { privateStaff: 'must-not-return' }, messages: [{ id: 'message', number: '1',
        authorUserId: 'native-client', body: 'Synthetic reply', createdAt: '2026-11-08T00:00:00.000Z', secret: 'must-not-return' }], nextAfter: null };
    const runtime = {
      async resolveCurrentSession(headers) { calls.push(['resolve', headers]); return { userId: 'native-client' }; },
      async readTaxFilingCaseConversation(headers, input, selectedPolicy) { calls.push(['read', headers, input, selectedPolicy]); return snapshot; },
      async replyAsClient(headers, input, selectedPolicy) { calls.push(['reply', headers, input, selectedPolicy]); return snapshot.messages[0]; },
    };
    return { calls, policy, snapshot, runtime, handle: createClientConversationRequestHandler({ origin, runtime, policy }) };
  }
  function request(payload = { operation: 'read', input: { taxFilingCaseId: 'synthetic-case' } }, options = {}) {
    const { headers: overrides = {}, ...rest } = options;
    return new Request(origin + '/api/client-workspace', { method: 'POST',
      headers: { origin, host: new URL(origin).host, 'content-type': 'application/json', cookie: 'synthetic-cookie', ...overrides },
      body: JSON.stringify(payload), ...rest });
  }

  test('client-only read returns a server-derived viewer and omits internal projections', async () => {
    const { handle, calls, policy } = fixture();
    const response = await handle(request());
    assert.equal(response.status, 200);
    const value = await response.json();
    assert.equal(value.viewerUserId, 'native-client');
    assert.deepEqual(value.workspace.permissions, { manageSupport: false, staffReply: null, clientReply: { membershipRevision: 3 } });
    assert.equal(value.workspace.access.membershipRevision, 3);
    assert.ok(!JSON.stringify(value).includes('must-not-return'));
    assert.deepEqual(calls.map(call => call[0]), ['resolve', 'read']);
    assert.equal(calls[1][1].get('cookie'), 'synthetic-cookie');
    assert.deepEqual(calls[1][2], { taxFilingCaseId: 'synthetic-case' });
    assert.equal(calls[1][3].recheckResourceAccess, policy.recheckResourceAccess);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  });

  test('reply delegates the exact client membership generation, body and retry key to its real service', async () => {
    const { handle, calls, policy } = fixture();
    const input = { taxFilingCaseId: 'synthetic-case', membershipRevision: 3, clientRequestId: 'synthetic-request', body: 'Original body' };
    const response = await handle(request({ operation: 'reply', input }));
    assert.equal(response.status, 200); assert.ok(!JSON.stringify(await response.json()).includes('must-not-return'));
    assert.equal((await handle(request({ operation: 'reply', input }))).status, 200);
    assert.equal(calls.length, 2);
    assert.ok(calls.every(call => call[0] === 'reply' && call[3].recheckResourceAccess === policy.recheckResourceAccess));
    assert.deepEqual(calls[0][2], input); assert.deepEqual(calls[1][2], input);
  });

  test('staff/manager snapshots and raw service errors never become client responses', async () => {
    for (const kind of ['staff', 'manager']) {
      const { handle, snapshot } = fixture(); snapshot.access.kind = kind;
      const response = await handle(request());
      assert.equal(response.status, 403); assert.deepEqual(await response.json(), { code: 'FORBIDDEN' });
    }
    for (const statusCode of [400, 401, 403, 409, 429, 500, 502]) {
      const { handle, runtime } = fixture();
      runtime.readTaxFilingCaseConversation = async () => { throw Object.assign(new Error('private SQL token details'), { statusCode }); };
      const response = await handle(request());
      assert.equal(response.status, [400, 401, 403, 409, 429].includes(statusCode) ? statusCode : 500);
      assert.ok(!JSON.stringify(await response.json()).includes('private'));
    }
  });

  test('origin/host/method/encoding guards reject before any native service access', async () => {
    const variants = [
      [{ headers: { origin: 'https://foreign.invalid' } }, 403], [{ headers: { host: 'foreign.invalid' } }, 403],
      [{ headers: { 'sec-fetch-site': 'cross-site' } }, 403], [{ headers: { 'sec-fetch-site': 'none' } }, 403],
      [{ method: 'PUT' }, 405], [{ headers: { 'content-type': 'text/plain' } }, 415],
      [{ headers: { 'content-encoding': 'gzip' } }, 415], [{ headers: { 'content-length': '204801' } }, 413],
    ];
    for (const [options, status] of variants) {
      const { handle, calls } = fixture();
      assert.equal((await handle(request(undefined, options))).status, status); assert.equal(calls.length, 0);
    }
  });

  test('unknown operations, browser authority fields and oversized chunked bodies are rejected before delegation', async () => {
    for (const payload of [null, [], { operation: 'assign', input: {} },
      { operation: 'read', userId: 'founder', input: { taxFilingCaseId: 'synthetic-case' } },
      { operation: 'read', input: { taxFilingCaseId: 'synthetic-case', role: 'manager' } },
      { operation: 'reply', input: { taxFilingCaseId: 'synthetic-case', grantId: 'staff-grant', membershipRevision: 3, clientRequestId: 'r', body: 'b' } },
      { operation: 'reply', input: { taxFilingCaseId: 'synthetic-case', membershipRevision: 3, body: 'b' } }]) {
      const { handle, calls } = fixture();
      assert.equal((await handle(request(payload))).status, 400); assert.equal(calls.length, 0);
    }
    const { handle, calls } = fixture();
    const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(204_801)); controller.close(); } });
    assert.equal((await handle(request(undefined, { body, duplex: 'half' }))).status, 400);
    assert.equal(calls.length, 0);
  });
});

async function conversationHost(args) {
  const { default: assert } = await import('node:assert/strict');
  const { Buffer } = await import('node:buffer');
  const { default: console } = await import('node:console');
  const { randomBytes } = await import('node:crypto');
  const { appendFile, mkdir, readFile, writeFile } = await import('node:fs/promises');
  const { default: http } = await import('node:http');
  const { default: net } = await import('node:net');
  const { default: path } = await import('node:path');
  const { fileURLToPath, URL } = await import('node:url');
  const { createClientCaseConversationBrowserFixture } = await import('./client-case-conversation-browser-fixture.mjs');
  const { prepareCaseNotificationMail } = await import('./case-notification-runtime.mjs');
  const { readLocalBody } = await import('../browser/local-http.mjs');
  const { startWorkspaceHost } = await import('../browser/workspace-host.mjs');

  const { Headers, Request, Response } = globalThis;
  const app = fileURLToPath(new URL('../..', import.meta.url));
  const fixtureFile = fileURLToPath(new URL('../browser/client-case-conversation-fixture.tsx', import.meta.url));
  assert.ok(args.length <= 1 && (!args.length || ['--preview', '--run', '--quiet-refresh'].includes(args[0])),
    'Use --preview (default), --run or --quiet-refresh.');
  const quietRefresh = args[0] === '--quiet-refresh';
  const plan = { mode: 'owned-disposable-only', privateEnvironmentRead: false, retainedDatabase: false,
    liveEmail: false, applicationRoutesChanged: false,
    ui: 'Actual client Account and Staff Workspace providers/frames and conversation page bodies',
    identity: 'One real native fixture Auth runtime and signed cookies, explicitly seeded factor evidence',
    handlers: 'Actual Account profile/session, Workspace admission/session and mounted client/staff case APIs',
    mail: 'Actual disposable PostgreSQL delivery/queue schema and reviewed Case producer/processor with fake SES only',
    launch: 'pnpm test cases conversation-host --run' };
  if (args[0] !== '--run' && !quietRefresh) { console.log(JSON.stringify(plan, null, 2)); return; }

  async function freePort() {
    const server = net.createServer();
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    return address.port;
  }
  async function preparePages({ temporaryDirectory, appDirectory, publicOrigin }) {
    const layoutPath = path.join(appDirectory, 'layout.tsx');
    const layout = await readFile(layoutPath, 'utf8');
    assert.ok(layout.includes('<html lang="en"'));
    await writeFile(layoutPath, layout.replace('<html lang="en"', '<html lang="en" suppressHydrationWarning'));
    for (const [scope, wrapper] of [['dashboard', 'ClientCaseAccountFrame'], ['staff', 'ClientCaseStaffFrame']]) {
      const root = path.join(appDirectory, '[locale]', scope);
      await mkdir(root, { recursive: true });
      await writeFile(path.join(root, 'layout.tsx'), `import type {ReactNode} from 'react';
import {notFound} from 'next/navigation';
import {${wrapper}} from ${JSON.stringify(fixtureFile)};
import {getAuthenticationMessages} from ${JSON.stringify(path.join(app, 'src/features/authentication/messages'))};
export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:string}>}){
 const {locale}=await params;if(locale!=='en'&&locale!=='sw')notFound();
 return <${wrapper} locale={locale} origin=${JSON.stringify(publicOrigin)} authenticationMessages={await getAuthenticationMessages(locale)}${quietRefresh && scope === 'staff' ? ` pilotCaseId=${JSON.stringify(fixture.taxFilingCase.id)}` : ''}>{children}</${wrapper}>;
}\n`);
    }
    for (const [target, source] of [
      ['[locale]/dashboard/tax-filing-cases/[caseId]/conversation/page.tsx', 'src/app/[locale]/(client)/dashboard/tax-filing-cases/[caseId]/conversation/page.tsx'],
      ['[locale]/staff/work/conversations/page.tsx', 'src/app/[locale]/(staff)/staff/work/conversations/page.tsx'],
      ['[locale]/staff/work/conversations/[caseId]/page.tsx', 'src/app/[locale]/(staff)/staff/work/conversations/[caseId]/page.tsx'],
    ]) {
      const filename = path.join(appDirectory, target); await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, `export {default} from ${JSON.stringify(path.join(app, source))};\n`);
    }
    // Explicit markers for navigation outside this bounded conversation review.
    for (const target of ['[locale]/account/page.tsx', '[locale]/dashboard/page.tsx', '[locale]/dashboard/intake/page.tsx',
      '[locale]/staff/page.tsx', '[locale]/sign-in/page.tsx']) {
      const filename = path.join(appDirectory, target); await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, `export default function Page(){return <main data-fixture-destination=${JSON.stringify(target)}>Synthetic destination outside this conversation check. Return to the fixture operator at /.</main>;}\n`);
    }
    await appendFile(path.join(temporaryDirectory, 'app/review.css'), `\n@source ${JSON.stringify(path.join(app, 'src/features/client-account'))};\n@source ${JSON.stringify(path.join(app, 'src/features/staff-workspace'))};\n`);
  }

  let fixture, bridge, failure;
  const active = new Set();
  let operatorQueue = Promise.resolve();
  try {
    const port = await freePort(), publicOrigin = `http://localhost:${port}`;
    fixture = await createClientCaseConversationBrowserFixture({
      prepareMail: quietRefresh ? undefined : context => prepareCaseNotificationMail(context, { origin: publicOrigin }),
    });
    const capability = randomBytes(32).toString('base64url');
    const privateHeaders = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
    const json = (value, status = 200) => Response.json(value, { status, headers: privateHeaders });
    const paths = new Set(['/api/account/profile', '/api/account/session/status', '/api/account/session/activity', '/api/account/session/lock',
      '/api/staff-workspace', '/api/staff-workspace/session/status', '/api/staff-workspace/session/activity', '/api/staff-workspace/session/lock',
      '/api/tax-filing-cases/conversation', '/api/tax-filing-cases/workspace', '/api/tax-filing-cases/inbox']);
    let pilotGrantId, pilotReplyNumber = 0;
    const caseId = fixture.taxFilingCase.id;

    async function pilotReply(body) {
      await fixture.runtime.replyAsClient(fixture.actors.client.headers, { taxFilingCaseId: caseId, membershipRevision: 1,
        body, clientRequestId: randomUUID() });
    }
    async function pilotRevision() {
      return (await fixture.owner.query('SELECT revision FROM tax_filing_case WHERE id=$1', [caseId])).rows[0].revision;
    }
    if (quietRefresh) {
      const grant = await fixture.runtime.assignSupport(fixture.actors.founder.headers, { taxFilingCaseId: caseId,
        staffUserId: fixture.actors.staff.userId, kind: 'primary', expectedTaxFilingCaseRevision: await pilotRevision(),
        reason: 'Disposable Staff refresh trial', requestId: randomUUID() });
      pilotGrantId = grant.grantId;
      for (let row = 1; row <= 25; row++) await pilotReply(`Synthetic history ${row} for scroll verification.`);
    }

    async function operator(body) {
      const input = JSON.parse(body.toString('utf8'));
      assert.ok(input && typeof input === 'object' && !Array.isArray(input)
        && Object.keys(input).length === 2 && ['operation', 'actor'].every(key => typeof input[key] === 'string'));
      assert.ok(Object.hasOwn(fixture.actors, input.actor));
      if (input.operation === 'session') {
        const session = await fixture.freshSession(input.actor);
        const cookies = (session.headers.get('cookie') ?? '').split(';').map(value => value.trim())
          .filter(value => /^(?:__Secure-)?better-auth\.session_token=/.test(value));
        assert.equal(cookies.length, 1);
        const response = json({ ready: true });
        for (const cookie of cookies) response.headers.append('set-cookie', `${cookie}; Path=/; HttpOnly; SameSite=Lax${cookie.startsWith('__Secure-') ? '; Secure' : ''}`);
        return response;
      }
      if (input.operation === 'revoke-membership') { await fixture.revokeMembership(input.actor); return json({ completed: true }); }
      if (input.operation === 'revoke-session') { await fixture.revokeSession(input.actor); return json({ completed: true }); }
      if (quietRefresh && input.actor === 'client' && input.operation === 'pilot-reply') {
        const marker = `Synthetic quiet refresh reply ${++pilotReplyNumber}.`;
        await pilotReply(marker);
        return json({ marker, committedAt: Date.now() });
      }
      if (quietRefresh && input.actor === 'founder' && input.operation === 'pilot-revoke-grant') {
        await fixture.runtime.revokeSupport(fixture.actors.founder.headers, { taxFilingCaseId: caseId, grantId: pilotGrantId,
          expectedTaxFilingCaseRevision: await pilotRevision(), reason: 'End disposable Staff refresh trial', requestId: randomUUID() });
        return json({ completed: true });
      }
      if (input.operation === 'mail-step' && fixture.mail.enabled && fixture.mail.step) return json(await fixture.mail.step());
      if (input.operation === 'mail-inspect' && fixture.mail.enabled && fixture.mail.inspect) return json(await fixture.mail.inspect());
      return json({ code: 'NOT_FOUND' }, 404);
    }
    async function handle(incoming) {
      const bridgeOrigin = `http://127.0.0.1:${bridge.address().port}`;
      if (!['127.0.0.1', '::ffff:127.0.0.1'].includes(incoming.socket.remoteAddress)
        || incoming.headers.host !== new URL(bridgeOrigin).host
        || incoming.headers['x-jambo-local-capability'] !== capability) return json({ code: 'FORBIDDEN' }, 403);
      const url = new URL(incoming.url, bridgeOrigin), method = incoming.method;
      if (url.origin !== bridgeOrigin || url.search || url.hash || !['GET', 'POST'].includes(method)
        || (incoming.headers.origin !== publicOrigin && !(method === 'GET' && incoming.headers['sec-fetch-site'] === 'same-origin'))) return json({ code: 'FORBIDDEN' }, 403);
      if (url.pathname !== '/api/fixture-operator' && !paths.has(url.pathname)) return json({ code: 'NOT_FOUND' }, 404);
      const allowedGet = ['/api/account/profile', '/api/account/session/status', '/api/staff-workspace/session/status'].includes(url.pathname);
      if (method === 'GET' && !allowedGet) return json({ code: 'NOT_FOUND' }, 404);
      const body = method === 'POST' ? await readLocalBody(incoming) : undefined;
      if (url.pathname === '/api/fixture-operator') {
        if (method !== 'POST' || incoming.headers['content-type'] !== 'application/json') return json({ code: 'INVALID_REQUEST' }, 400);
        const action = operatorQueue.then(() => operator(body)); operatorQueue = action.catch(() => {}); return action;
      }
      const headers = new Headers();
      for (const name of ['cookie', 'content-type', 'content-encoding', 'user-agent', 'accept', 'x-jambo-finance-locale']) {
        const value = incoming.headers[name]; if (typeof value === 'string') headers.set(name, value);
      }
      const location = new URL(fixture.origin);
      // Restore only this private native fixture's configured public origin. The
      // incoming hop must already prove the exact loopback host/origin/capability.
      for (const [name, value] of Object.entries({ host: location.host, origin: location.origin, 'sec-fetch-site': 'same-origin',
        'x-forwarded-host': location.host, 'x-forwarded-proto': location.protocol.slice(0, -1),
        'x-forwarded-port': location.port || '443', 'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8' })) headers.set(name, value);
      return fixture.dispatch(new Request(location.origin + url.pathname, { method, headers, ...(body ? { body } : {}) }));
    }
    bridge = http.createServer((incoming, outgoing) => {
      const task = (async () => {
        try {
          const response = await handle(incoming);
          const headers = Object.fromEntries(response.headers), cookies = response.headers.getSetCookie();
          if (cookies.length) headers['set-cookie'] = cookies;
          outgoing.writeHead(response.status, headers); outgoing.end(Buffer.from(await response.arrayBuffer()));
        } catch { outgoing.writeHead(503, privateHeaders); outgoing.end('{"code":"FIXTURE_UNAVAILABLE"}'); }
      })();
      active.add(task); void task.finally(() => active.delete(task));
    });
    bridge.headersTimeout = 6000; bridge.requestTimeout = 10000; bridge.keepAliveTimeout = 1000;
    await new Promise((resolve, reject) => { bridge.once('error', reject); bridge.listen(0, '127.0.0.1', resolve); });
    const bridgeOrigin = `http://127.0.0.1:${bridge.address().port}`;
    await startWorkspaceHost({ fixtureFile, hostname: 'localhost', port, nativeAuth: true,
      pageProps: { actors: Object.entries(fixture.actors).map(([key, actor]) => ({ key, name: actor.name, kind: actor.kind })),
        taxFilingCaseId: fixture.taxFilingCase.id, mailEnabled: fixture.mail.enabled },
      bridge: { origin: bridgeOrigin, capability }, prepare: preparePages,
      async onReady({ publicOrigin, temporaryDirectory, child }) {
        if (quietRefresh) {
          try { await checkQuietRefreshBrowser(publicOrigin, caseId); }
          finally { child.kill('SIGTERM'); }
          return;
        }
        console.log(JSON.stringify({ status: 'owned-client-case-browser-ready', publicOrigin,
          operator: publicOrigin + '/', client: `${publicOrigin}/en/dashboard/tax-filing-cases/${fixture.taxFilingCase.id}/conversation`,
          swClient: `${publicOrigin}/sw/dashboard/tax-filing-cases/${fixture.taxFilingCase.id}/conversation`,
          staff: publicOrigin + '/en/staff/work/conversations', launcherPid: process.pid,
          serverPid: child.pid, temporaryDirectory, nativeAccountProfile: true, seededFactors: true,
          mailPluginConnected: fixture.mail.enabled, liveMail: false }));
      } });
  } catch (error) { failure = error; }
  finally {
    if (bridge) {
      bridge.closeAllConnections();
      await new Promise(resolve => bridge.close(resolve));
    }
    await Promise.allSettled([...active]); await operatorQueue;
    try { await fixture?.close(); } catch (error) { failure ??= error; }
    console.log(JSON.stringify({ status: 'owned-client-case-browser-closed', fixtureClosed: Boolean(fixture) }));
  }
  if (failure) throw failure;
}

async function checkQuietRefreshBrowser(origin, caseId) {
  const { Browser, Page } = await import('../../../../docs/skills/taste/skills/taste-skill/scripts/lib/cdp.mjs');
  const browser = await Browser.launch();
  const probes = [];
  const activity = [];
  const route = `${origin}/en/staff/work/conversations/${caseId}`;
  const history = '[data-scroll-region="conversation"]';
  const draft = '[data-testid="reply-body"]';
  const lock = '.staff-session-toolbar button:enabled';
  const draftText = 'Synthetic Staff draft stays here.';

  async function until(check, description, timeoutMs = 12_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = await check();
      if (result) return result;
      await delay(35);
    }
    assert.fail(description);
  }

  try {
    const page = await browser.newPage({ width: 1440, height: 900 });
    await page.send('Network.enable');
    const active = new Map();
    let maximumConcurrent = 0;
    browser.on(page.sessionId, 'Network.requestWillBeSent', ({ request, requestId }) => {
      if (request.url === `${origin}/api/staff-workspace/session/activity`) activity.push(requestId);
      if (request.url !== `${origin}/api/tax-filing-cases/workspace` || !request.postData) return;
      const payload = JSON.parse(request.postData);
      if (payload.operation !== 'readNewMessages') return;
      const row = { caseId: payload.input.taxFilingCaseId, status: null };
      probes.push(row);
      active.set(requestId, row);
      maximumConcurrent = Math.max(maximumConcurrent, active.size);
    });
    browser.on(page.sessionId, 'Network.responseReceived', ({ requestId, response }) => {
      if (active.has(requestId)) active.get(requestId).status = response.status;
    });
    for (const event of ['Network.loadingFinished', 'Network.loadingFailed']) {
      browser.on(page.sessionId, event, ({ requestId }) => active.delete(requestId));
    }
    async function action(operation, actor) {
      return page.eval(async input => {
        const response = await globalThis.fetch('/api/fixture-operator', { method: 'POST', cache: 'no-store',
          credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
        if (!response.ok) throw new Error(`Synthetic fixture operation failed: ${response.status}`);
        return response.json();
      }, { operation, actor });
    }
    const ready = () => page.eval(selector => !!globalThis.document.querySelector(selector), draft);
    const concealed = () => page.eval(selector => !globalThis.document.querySelector(selector), history);
    async function signInStaff() {
      await page.goto(origin, { settleMs: 300 });
      await action('session', 'staff');
      await page.goto(route, { settleMs: 300 });
      await page.send('Page.bringToFront');
      await until(ready, 'The assigned Staff conversation did not open', 25_000);
    }
    async function proveQuiet(name, duration = 2_350) {
      const count = probes.length;
      await delay(duration);
      assert.equal(probes.length, count, `Further polls after ${name}`);
    }
    async function historyState() {
      return page.eval(({ history, draft }) => {
        const scroller = globalThis.document.querySelector(history);
        const input = globalThis.document.querySelector(draft);
        const firstVisible = Array.from(scroller.querySelectorAll('li')).find(row =>
          row.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top);
        return { scrollTop: scroller.scrollTop, anchor: firstVisible?.textContent, draft: input.value,
          caret: input.selectionStart, focused: globalThis.document.activeElement === input };
      }, { history, draft });
    }
    await signInStaff();
    await until(() => probes.some(row => row.status === 200), 'The selected conversation did not poll');
    await page.eval(selector => globalThis.document.querySelector(selector).focus(), draft);
    await page.send('Input.insertText', { text: draftText });
    assert.equal(await page.eval(({ history, draft }) => {
      const scroller = globalThis.document.querySelector(history);
      scroller.scrollTop = 180;
      globalThis.document.querySelector(draft).setSelectionRange(6, 6);
      return scroller.scrollTop > 0;
    }, { history, draft }), true, 'Synthetic history must overflow its own region');
    const before = await historyState();
    assert.equal(before.draft, draftText);
    assert.ok(before.focused && before.anchor);
    const activeAtStart = activity.length;
    const latencies = [];
    for (let sample = 0; sample < 10; sample++) {
      const { marker, committedAt } = await action('pilot-reply', 'client');
      const paintedAt = await until(() => page.eval(({ history, marker }) => {
        const matches = Array.from(globalThis.document.querySelectorAll(`${history} li p`)).filter(node => node.textContent === marker);
        return matches.length === 1 ? Date.now() : 0;
      }, { history, marker }), 'The newly committed reply did not appear exactly once');
      latencies.push(paintedAt - committedAt);
      assert.deepEqual(await historyState(), before);
    }
    assert.equal(activity.length, activeAtStart, 'Quiet probes do not renew session activity');

    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', newWindow: false, background: false });
    const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
    const covering = new Page(browser, targetId, sessionId);
    await covering.send('Page.bringToFront');
    await until(() => page.eval(selector => globalThis.document.visibilityState === 'hidden' && !globalThis.document.querySelector(selector), history),
      'The covered tab did not conceal history');
    await proveQuiet('hide');
    await covering.close();
    await page.send('Page.bringToFront');
    await until(ready, 'Staff readmission after tab return did not restore the thread');
    await until(() => page.eval(selector => !!globalThis.document.querySelector(selector), lock), 'The Staff lock control did not return');
    const lockResponse = new Promise(resolve => {
      const off = browser.on(page.sessionId, 'Network.responseReceived', ({ response }) => {
        if (response.url === `${origin}/api/staff-workspace/session/lock`) { off(); resolve(response.status); }
      });
    });
    await page.eval(selector => globalThis.document.querySelector(selector).click(), lock);
    await until(concealed, 'Lock did not conceal the thread');
    assert.equal(await Promise.race([lockResponse, delay(8_000, null, { ref: false })]), 200);
    await proveQuiet('lock');

    await signInStaff();
    await action('pilot-revoke-grant', 'founder');
    await until(() => probes.some(row => row.status === 403), 'The mounted Case service did not reject the revoked grant');
    await until(concealed, 'Grant revocation did not conceal the thread');
    await proveQuiet('grant revocation');
    assert.ok(probes.every(row => row.caseId === caseId));
    assert.equal(maximumConcurrent, 1);
    const sorted = [...latencies].sort((a, b) => a - b);
    const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
    assert.ok(p95 <= 3_000, `Warm single-conversation p95 exceeded 3 seconds: ${p95} ms`);
    globalThis.console.log(JSON.stringify({ status: 'quiet-refresh-browser-passed', samplesMs: latencies, p95Ms: p95,
      preserved: ['draft', 'caret', 'focus', 'history scroll', 'first visible message'],
      stoppedAfter: ['true tab hide', 'explicit lock', 'grant revocation'], probes: probes.length, maximumConcurrent,
      initialIntervalMs: 1000, maximumIntervalMs: 2000, database: 'disposable local PostgreSQL' }));
  } finally { await browser.close(); }
}

async function conversationPreview(args) {
  const { default: assert } = await import('node:assert/strict');
  const { fileURLToPath, URL } = await import('node:url');
  const { startWorkspaceHost } = await import('../browser/workspace-host.mjs');

  let port = 0;
  if (args.length) {
    assert.equal(args.length, 2, 'Use only --port NUMBER.');
    assert.equal(args[0], '--port');
    port = Number(args[1]);
    assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
  }
  await startWorkspaceHost({
    fixtureFile: fileURLToPath(new URL('../browser/case-conversation-fixture.tsx', import.meta.url)), port,
  });
}
