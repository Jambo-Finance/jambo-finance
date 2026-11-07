import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { filingRequestTables, createFixture } from './fixture.mjs';

test('browser-filing request schema in a disposable PostgreSQL cluster', { timeout: 120000 }, async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.close());
  const { pool } = fixture;
  t.diagnostic(`Private socket fixture: ${fixture.directory}; ${fixture.statementCount} in-memory DDL statements`);

  // These identifiers and values are synthetic; no application account is read.
  const founder = 'fixture-founder';
  const agent = 'fixture-agent';
  const secondAgent = 'fixture-second-agent';
  const versionedAgent = 'fixture-versioned-agent';
  const client = 'fixture-client';
  const otherClient = 'fixture-other-client';

  function identifier(value) {
    assert.match(value, /^[a-z_]+$/);
    return `"${value}"`;
  }
  async function insert(table, fields) {
    const columns = Object.keys(fields);
    const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
    const result = await pool.query(
      `INSERT INTO ${identifier(table)} (${columns.map(identifier).join(', ')}) VALUES (${placeholders}) RETURNING *`,
      Object.values(fields),
    );
    return result.rows[0];
  }
  function newFilingRequest(fields = {}) {
    return insert('filing_request', {
      tax_year: 2026, created_by_user_id: client,
      creation_request_id: randomUUID(), ...fields,
    });
  }
  function membership(filingRequestId, fields = {}) {
    return insert('filing_request_client_access', {
      filing_request_id: filingRequestId, user_id: client, granted_by_user_id: founder, ...fields,
    });
  }
  function grant(filingRequestId, fields = {}) {
    return insert('filing_request_support_grant', {
      filing_request_id: filingRequestId, staff_user_id: agent, staff_revision: 1,
      kind: 'primary', granted_by_user_id: founder,
      grant_reason: 'Synthetic assignment', ...fields,
    });
  }
  function message(filingRequestId, fields = {}) {
    return insert('filing_request_message', {
      filing_request_id: filingRequestId, message_number: 1, author_user_id: agent,
      client_request_id: randomUUID(), body: 'Synthetic reply', ...fields,
    });
  }
  function audit(fields = {}) {
    return insert('audit_event', {
      actor_kind: 'user', actor_user_id: founder,
      actor_session_id: 'fixture-session-correlation',
      action: 'filing_request.created', request_id: randomUUID(), ...fields,
    });
  }
  async function rejected(operation, code, constraint) {
    await assert.rejects(operation, (error) => {
      assert.equal(error.code, code, error.message);
      if (constraint) assert.equal(error.constraint, constraint, error.message);
      return true;
    });
  }
  async function effectiveGrant(filingRequestId, userId) {
    const result = await pool.query(`
      SELECT g.id FROM filing_request_support_grant g
      JOIN staff_access s ON s.user_id = g.staff_user_id
      WHERE g.filing_request_id = $1 AND g.staff_user_id = $2 AND g.revoked_at IS NULL
        AND s.status = 'active' AND s.can_handle_support
        AND g.staff_revision = s.revision
    `, [filingRequestId, userId]);
    return result.rows;
  }

  for (const user of [founder, agent, secondAgent, versionedAgent, client, otherClient]) {
    await insert('user', { id: user, name: user, email: `${user}@example.invalid` });
  }
  for (const user of [founder, agent, secondAgent, versionedAgent]) {
    await insert('staff_access', {
      user_id: user, status: 'active', can_handle_support: true,
      can_manage_support: user === founder,
    });
  }

  await t.test('staff eligibility defaults closed and rejects malformed capability states', async () => {
    const row = await insert('staff_access', { user_id: otherClient });
    assert.equal(row.status, 'suspended');
    assert.equal(row.can_handle_support, false);
    assert.equal(row.can_manage_support, false);
    assert.equal(row.revision, 1);
    await rejected(() => insert('staff_access', { user_id: 'missing-user' }), '23503');
    for (const [fields, constraint] of [
      [{ status: 'unknown' }, 'staff_status_ck'],
      [{ revision: 0 }, 'staff_revision_ck'],
      [{ can_manage_support: true }, 'staff_manager_handler_ck'],
    ]) {
      const entries = Object.entries(fields);
      await rejected(() => pool.query(`UPDATE staff_access SET ${entries.map(([key], i) => `${identifier(key)} = $${i + 1}`).join(', ')} WHERE user_id = $${entries.length + 1}`,
        [...entries.map(([, value]) => value), otherClient]), '23514', constraint);
    }
  });

  await t.test('filing request creation retries are unique without restricting a client to one filing request', async () => {
    const row = await newFilingRequest();
    assert.equal(row.workflow_state, 'DRAFT');
    assert.equal(row.last_message_number, '0');
    await rejected(() => newFilingRequest({ creation_request_id: row.creation_request_id }), '23505', 'filing_request_creation_request_uq');
    const additional = await newFilingRequest();
    assert.notEqual(row.id, additional.id);
    await newFilingRequest({ created_by_user_id: otherClient, creation_request_id: row.creation_request_id });
  });

  await t.test('filing request year, service, workflow, revision and counter checks run in PostgreSQL', async () => {
    for (const [fields, constraint] of [
      [{ tax_year: 1899 }, 'filing_request_tax_year_ck'],
      [{ tax_year: 10000 }, 'filing_request_tax_year_ck'],
      [{ service_code: 'business_return' }, 'filing_request_service_ck'],
      [{ workflow_state: 'FILED' }, 'filing_request_state_ck'],
      [{ revision: 0 }, 'filing_request_revision_ck'],
      [{ last_message_number: -1 }, 'filing_request_message_number_ck'],
    ]) await rejected(() => newFilingRequest(fields), '23514', constraint);
    await rejected(() => newFilingRequest({ created_by_user_id: 'missing-user' }), '23503');
    await rejected(() => newFilingRequest({ creation_request_id: null }), '23502');
    // Every proposed workflow state is accepted by the actual SQL CHECK.
    for (const state of [
      'DRAFT', 'COLLECTING_DOCUMENTS', 'READY_FOR_STAFF', 'STAFF_REVIEW',
      'CLIENT_ACTION_REQUIRED', 'READY_FOR_MANUAL_PREP', 'PREP_IN_PROGRESS',
      'QA_REVIEW', 'AWAITING_SIGNATURE', 'READY_FOR_ERO_RELEASE',
      'FILING_MONITORING', 'COMPLETED', 'CANCELLED', 'OUT_OF_SCOPE',
    ]) await newFilingRequest({ workflow_state: state });
  });

  await t.test('client membership is unique per filing request and user, with valid references', async () => {
    const row = await newFilingRequest();
    await membership(row.id);
    await rejected(() => membership(row.id), '23505', 'filing_request_client_pk');
    await membership(row.id, { user_id: otherClient });
    await rejected(() => membership(randomUUID()), '23503');
    await rejected(() => membership(row.id, { user_id: 'missing-user' }), '23503');
    await rejected(() => membership(row.id, { user_id: agent, revision: 0 }), '23514', 'filing_request_client_revision_ck');
  });

  await t.test('client revocation requires actor, time and a bounded reason together', async () => {
    for (const fields of [
      { revoked_at: new Date() },
      { revoked_by_user_id: founder },
      { revocation_reason: 'Only a reason' },
      { revoked_at: '2026-01-01T00:00:00Z', revoked_by_user_id: founder, revocation_reason: 'Earlier than grant' },
      { revoked_at: '2027-01-01T00:00:00Z', revoked_by_user_id: founder, revocation_reason: ' \t\n' },
      { revoked_at: '2027-01-01T00:00:00Z', revoked_by_user_id: founder, revocation_reason: 'x'.repeat(1025) },
    ]) {
      const row = await newFilingRequest();
      await rejected(() => membership(row.id, { granted_at: '2026-06-01T00:00:00Z', ...fields }), '23514', 'filing_request_client_revocation_ck');
    }
    const row = await newFilingRequest();
    await membership(row.id, {
      granted_at: '2026-06-01T00:00:00Z', revoked_at: '2026-06-02T00:00:00Z',
      revoked_by_user_id: founder, revocation_reason: 'x'.repeat(1024), revision: 2,
    });
    const result = await pool.query('SELECT * FROM filing_request_client_access WHERE filing_request_id = $1 AND revoked_at IS NULL', [row.id]);
    assert.equal(result.rowCount, 0);
  });

  await t.test('support assignment requires a staff record and bounded grant metadata', async () => {
    const row = await newFilingRequest();
    await rejected(() => grant(row.id, { staff_user_id: client }), '23503');
    for (const [fields, constraint] of [
      [{ kind: 'observer' }, 'support_kind_ck'],
      [{ staff_revision: 0 }, 'support_staff_revision_ck'],
      [{ grant_reason: ' \t\n' }, 'support_grant_reason_ck'],
      [{ grant_reason: 'x'.repeat(1025) }, 'support_grant_reason_ck'],
    ]) await rejected(() => grant(row.id, fields), '23514', constraint);
    await grant(row.id, { grant_reason: 'x'.repeat(1024) });
  });

  await t.test('one unrevoked assignee row per user and one unrevoked primary per filing request', async () => {
    const row = await newFilingRequest();
    await grant(row.id);
    await rejected(() => grant(row.id, { kind: 'escalation' }), '23505', 'support_unrevoked_user_uq');
    await rejected(() => grant(row.id, { staff_user_id: secondAgent }), '23505', 'support_unrevoked_primary_uq');
    await grant(row.id, { staff_user_id: secondAgent, kind: 'escalation' });
  });

  await t.test('simultaneous primary inserts cannot both claim the filing request', async () => {
    const row = await newFilingRequest();
    const outcomes = await Promise.allSettled([
      grant(row.id), grant(row.id, { staff_user_id: secondAgent }),
    ]);
    assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
    const failure = outcomes.find((result) => result.status === 'rejected');
    assert.equal(failure.reason.code, '23505');
    assert.equal(failure.reason.constraint, 'support_unrevoked_primary_uq');
  });

  await t.test('support revocation preserves history and frees the assignment slot', async () => {
    const row = await newFilingRequest();
    const original = await grant(row.id);
    for (const fields of [
      { revoked_at: new Date() },
      { revoked_by_user_id: founder },
      { revocation_reason: 'Only a reason' },
      { revoked_at: '1900-01-01T00:00:00Z', revoked_by_user_id: founder, revocation_reason: 'Earlier' },
      { revoked_at: new Date(), revoked_by_user_id: founder, revocation_reason: '\t\n' },
      { revoked_at: new Date(), revoked_by_user_id: founder, revocation_reason: 'x'.repeat(1025) },
    ]) {
      const entries = Object.entries(fields);
      await rejected(() => pool.query(`UPDATE filing_request_support_grant SET ${entries.map(([key], i) => `${identifier(key)} = $${i + 1}`).join(', ')} WHERE id = $${entries.length + 1}`,
        [...entries.map(([, value]) => value), original.id]), '23514', 'support_revocation_ck');
    }
    await pool.query(`UPDATE filing_request_support_grant SET revoked_at = clock_timestamp(),
      revoked_by_user_id = $1, revocation_reason = 'Reassigned' WHERE id = $2`, [founder, original.id]);
    const replacement = await grant(row.id);
    assert.notEqual(replacement.id, original.id);
    const history = await pool.query('SELECT * FROM filing_request_support_grant WHERE filing_request_id = $1', [row.id]);
    assert.equal(history.rowCount, 2);
    assert.equal(history.rows.filter((item) => item.revoked_at === null).length, 1);
  });

  await t.test('suspension and reactivation do not revive an older eligibility generation', async () => {
    const row = await newFilingRequest();
    const original = await grant(row.id, { staff_user_id: versionedAgent });
    assert.equal((await effectiveGrant(row.id, versionedAgent)).length, 1);
    await pool.query("UPDATE staff_access SET status = 'suspended', revision = revision + 1 WHERE user_id = $1", [versionedAgent]);
    assert.equal((await effectiveGrant(row.id, versionedAgent)).length, 0);
    await pool.query("UPDATE staff_access SET status = 'active', revision = revision + 1 WHERE user_id = $1", [versionedAgent]);
    assert.equal((await effectiveGrant(row.id, versionedAgent)).length, 0);
    // A stale grant still occupies the unrevoked primary slot until explicitly revoked.
    await rejected(() => grant(row.id, { staff_user_id: secondAgent }), '23505', 'support_unrevoked_primary_uq');
    await pool.query(`UPDATE filing_request_support_grant SET revoked_at = clock_timestamp(),
      revoked_by_user_id = $1, revocation_reason = 'Fresh approval required' WHERE id = $2`, [founder, original.id]);
    const current = await grant(row.id, { staff_user_id: versionedAgent, staff_revision: 3 });
    assert.deepEqual(await effectiveGrant(row.id, versionedAgent), [{ id: current.id }]);
  });

  await t.test('message ordering and client retry keys have independent uniqueness', async () => {
    const row = await newFilingRequest();
    const original = await message(row.id);
    await rejected(() => message(row.id), '23505', 'message_filing_request_number_uq');
    await rejected(() => message(row.id, { message_number: 2, client_request_id: original.client_request_id }), '23505', 'message_request_uq');
    await message(row.id, { message_number: 2, author_user_id: client, client_request_id: original.client_request_id });
    await message((await newFilingRequest()).id, { client_request_id: original.client_request_id });
    await rejected(() => message(row.id, { message_number: 0 }), '23514', 'message_number_ck');
    await rejected(() => message(randomUUID()), '23503');
    await rejected(() => message(row.id, { message_number: 3, author_user_id: 'missing-user' }), '23503');
  });

  await t.test('message body limits count UTF-8 bytes and reject blank content', async () => {
    for (const body of ['', ' \t\n', 'x'.repeat(32769), 'é'.repeat(16385)]) {
      await rejected(() => messageForBody(body), '23514', 'message_body_ck');
    }
    async function messageForBody(body) { return message((await newFilingRequest()).id, { body }); }
    const ascii = await messageForBody('x'.repeat(32768));
    const unicode = await messageForBody('é'.repeat(16384));
    assert.equal(Buffer.byteLength(ascii.body), 32768);
    assert.equal(Buffer.byteLength(unicode.body), 32768);
  });

  await t.test('bigint counters remain exact beyond JavaScript safe integers', async () => {
    const sequence = '9007199254740993';
    const row = await newFilingRequest({ last_message_number: sequence });
    const reply = await message(row.id, { message_number: sequence });
    assert.equal(row.last_message_number, sequence);
    assert.equal(reply.message_number, sequence);
  });

  await t.test('audit actors distinguish current-user operations from explicit bootstrap', async () => {
    await audit();
    await audit({ actor_kind: 'bootstrap', actor_user_id: null, actor_session_id: null,
      subject_user_id: founder, action: 'staff.bootstrap' });
    for (const fields of [
      { actor_user_id: null }, { actor_session_id: null }, { action: 'staff.bootstrap' },
      { actor_kind: 'bootstrap', action: 'staff.bootstrap', subject_user_id: founder },
      { actor_kind: 'bootstrap', actor_user_id: null, actor_session_id: null, action: 'staff.bootstrap' },
    ]) await rejected(() => audit(fields), '23514', 'audit_actor_ck');
    await rejected(() => audit({ actor_kind: 'robot' }), '23514');
    await rejected(() => audit({ action: 'arbitrary.action' }), '23514', 'audit_action_ck');
  });

  await t.test('typed audit change columns reject malformed revisions, statuses and sequence values', async () => {
    for (const [fields, constraint] of [
      [{ previous_revision: 0 }, 'audit_previous_revision_ck'],
      [{ revision: -1 }, 'audit_revision_ck'],
      [{ staff_status: 'deleted' }, 'audit_staff_status_ck'],
      [{ grant_kind: 'observer' }, 'audit_grant_kind_ck'],
      [{ message_number: 0 }, 'audit_message_number_ck'],
    ]) await rejected(() => audit(fields), '23514', constraint);
    await rejected(() => audit({ can_handle_support: 'not-a-boolean' }), '22P02');
    await audit({ previous_revision: 1, revision: 2, staff_status: 'active',
      can_handle_support: true, can_manage_support: false, grant_kind: 'escalation', message_number: 1 });
    const columns = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'audit_event'");
    assert.equal(columns.rows.some((row) => ['changes', 'metadata'].includes(row.column_name)), false);
  });

  await t.test('deleting an Auth session preserves its audit correlation', async () => {
    const sessionId = 'fixture-deleted-session';
    await insert('session', { id: sessionId, token: 'synthetic-unused-token', user_id: founder,
      expires_at: '2027-01-01T00:00:00Z', updated_at: new Date() });
    const event = await audit({ actor_session_id: sessionId });
    await pool.query('DELETE FROM session WHERE id = $1', [sessionId]);
    const retained = await pool.query('SELECT actor_session_id FROM audit_event WHERE id = $1', [event.id]);
    assert.equal(retained.rows[0].actor_session_id, sessionId);
    // This checks retention, not session revocation authorization or race handling.
  });

  await t.test('filing request foreign keys restrict deletion and inbox indexes remain partial', async () => {
    const constraints = await pool.query(`SELECT c.confdeltype FROM pg_constraint c
      JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE n.nspname = 'public' AND c.contype = 'f' AND r.relname = ANY($1::text[])`, [filingRequestTables]);
    assert.ok(constraints.rowCount > 0);
    assert.ok(constraints.rows.every((row) => row.confdeltype === 'r'));
    await rejected(() => pool.query('DELETE FROM "user" WHERE id = $1', [client]), '23503');
    const row = await newFilingRequest();
    await message(row.id);
    await rejected(() => pool.query('DELETE FROM filing_request WHERE id = $1', [row.id]), '23503');
    const indexes = await pool.query(`SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = ANY($1::text[])`, [[
      'filing_request_client_inbox_ix', 'support_staff_inbox_ix',
      'support_unrevoked_user_uq', 'support_unrevoked_primary_uq',
    ]]);
    assert.equal(indexes.rowCount, 4);
    assert.ok(indexes.rows.every((item) => /WHERE/.test(item.indexdef) && /revoked_at IS NULL/.test(item.indexdef)));
  });

  await t.test('a failed audit rolls back both the reply and its allocated number', async () => {
    const row = await newFilingRequest();
    const connection = await pool.connect();
    try {
      await connection.query('BEGIN');
      const counter = await connection.query('UPDATE filing_request SET last_message_number = last_message_number + 1 WHERE id = $1 RETURNING last_message_number', [row.id]);
      await connection.query(`INSERT INTO filing_request_message (filing_request_id, message_number, author_user_id, client_request_id, body)
        VALUES ($1, $2, $3, $4, 'Synthetic rollback reply')`, [row.id, counter.rows[0].last_message_number, agent, randomUUID()]);
      await rejected(() => connection.query(`INSERT INTO audit_event (actor_kind, action, request_id)
        VALUES ('user', 'message.created', $1)`, [randomUUID()]), '23514', 'audit_actor_ck');
    } finally {
      await connection.query('ROLLBACK');
      connection.release();
    }
    const counter = await pool.query('SELECT last_message_number FROM filing_request WHERE id = $1', [row.id]);
    assert.equal(counter.rows[0].last_message_number, '0');
    assert.equal((await pool.query('SELECT id FROM filing_request_message WHERE filing_request_id = $1', [row.id])).rowCount, 0);
  });

  await t.test('a fixture-only runtime role can append messages/audits but cannot rewrite them', async () => {
    const row = await newFilingRequest();
    await pool.query('CREATE ROLE filing_request_append_fixture NOLOGIN');
    await pool.query('GRANT USAGE ON SCHEMA public TO filing_request_append_fixture');
    await pool.query('GRANT SELECT, INSERT ON filing_request_message, audit_event TO filing_request_append_fixture');
    const connection = await pool.connect();
    async function asRuntime(operation) {
      await connection.query('BEGIN');
      try {
        await connection.query('SET LOCAL ROLE filing_request_append_fixture');
        await operation();
      } finally { await connection.query('ROLLBACK'); }
    }
    try {
      await asRuntime(() => connection.query(`INSERT INTO filing_request_message
        (filing_request_id, message_number, author_user_id, client_request_id, body)
        VALUES ($1, 1, $2, $3, 'Synthetic role test')`, [row.id, agent, randomUUID()]));
      await asRuntime(() => connection.query(`INSERT INTO audit_event
        (actor_kind, actor_user_id, actor_session_id, action, request_id)
        VALUES ('user', $1, 'fixture-session', 'message.created', $2)`, [agent, randomUUID()]));
      for (const table of ['filing_request_message', 'audit_event']) {
        for (const statement of [
          `UPDATE ${identifier(table)} SET id = id WHERE false`,
          `DELETE FROM ${identifier(table)} WHERE false`,
          `TRUNCATE ${identifier(table)}`,
        ]) await rejected(() => asRuntime(() => connection.query(statement)), '42501');
      }
    } finally { connection.release(); }
  });
});
