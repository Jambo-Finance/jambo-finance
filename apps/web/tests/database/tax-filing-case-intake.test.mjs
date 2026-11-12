import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import process from 'node:process';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { createIntakeFixture, createIntakeRuntime, readRegisteredIntakeMigration } from './tax-filing-case-intake-fixture.mjs';

const { AbortController, Headers, Request, TextEncoder, ReadableStream } = globalThis;
const require = createRequire(new URL('../../package.json', import.meta.url));
const { Pool } = require('pg');
const { sql } = require('drizzle-orm');
const role = 'fixture_client_intake_runtime';
const emptyAnswers = Object.freeze({ filingStatus: null, residenceState: null, dependentCount: null });
const answers = Object.freeze({ filingStatus: 'single', residenceState: 'CA', dependentCount: 0 });
const checksSessionClock = query => /\bsession_clock\b/i.test(query?.sql ?? '');
const checksDraftScope = query => /"tax_filing_case_client_access"/i.test(query?.sql ?? '');
const checksCurrentDraft = query => checksSessionClock(query) && checksDraftScope(query);

test('registered0010 preserves the reviewed draft and adds only two tables and the intake audit actions', async () => {
  const { statements } = await readRegisteredIntakeMigration();
  assert.equal(statements.filter(sql => /^CREATE TABLE/.test(sql)).length, 2);
  assert.equal(statements.filter(sql => /DROP CONSTRAINT/.test(sql)).length, 1);
  assert.ok(statements.filter(sql => /DROP CONSTRAINT|ADD CONSTRAINT "audit_action_ck"/.test(sql))
    .every(sql => /^ALTER TABLE "audit_event"/.test(sql)));
  assert.match(await readFile(new URL('../../drizzle.config.ts', import.meta.url), 'utf8'),
    /['"]\.\/src\/database\/tax-filing-case-intake\.ts['"]/);
});

test('C1 actual account intake route uses native sessions, restricted services and saved migration rehearsal', { timeout: 120000 }, async t => {
  const keys = ['NODE_ENV', 'BETTER_AUTH_URL', 'HOSTNAME', 'PORT'];
  const beforeEnvironment = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const fixture = await createIntakeFixture();
  const owner = fixture.pool;
  let pool, runtime;
  t.after(async () => {
    runtime?.close();
    try { if (pool) await pool.end(); }
    finally {
      await fixture.close();
      await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
      t.diagnostic(`Confirmed PostgreSQL shutdown and removed owned fixture ${fixture.directory}`);
      assert.deepEqual(Object.fromEntries(keys.map(key => [key, process.env[key]])), beforeEnvironment);
    }
  });
  const version = (await owner.query('SHOW server_version')).rows[0].server_version;
  t.diagnostic(`Owned socket-only PostgreSQL ${version}; 11 registered migrations through0010; no app environment, retained DB, network or mail`);
  assert.match(version, /^18\./, 'Set TAX_FILING_CASE_SCHEMA_POSTGRES_BIN to actual PostgreSQL18 server tools; libpq/pg_config18 alone is not a server.');
  await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  await owner.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  for (const statement of buildNeonRuntimeGrantStatements(role, { intake: true })) await owner.query(statement);
  pool = new Pool({ ...owner.options, user: role, max: 3, application_name: 'client_intake_route_fixture' });
  runtime = await createIntakeRuntime(pool, { fixtureOwnerPool: owner });
  const origin = runtime.caseRequestOrigin;

  // These owner-written synthetic facts exercise real resource policy. This is
  // not evidence of native authenticator enrollment, mail delivery or a ceremony.
  async function assurance(person) {
    const version = randomUUID(), recovery = randomUUID();
    await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,
      recovery_codes_version=$3,recovery_codes_acknowledged_version=$3 WHERE id=$1`, [person.userId, version, recovery]);
    await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'synthetic-unused-secret','synthetic-unused-encrypted-codes',true)`, [randomUUID(), person.userId]);
    await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$2,factor_recovery_codes_version=NULL,factor_passkey_id=NULL WHERE id=$1`, [person.sessionId, version]);
  }
  async function person({ assured = true, staff = false, founder = false, workspaceOnly = false } = {}) {
    const value = await runtime.seed();
    if (assured) await assurance(value);
    if (staff || founder) await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
      VALUES($1,'active',true,$2)`, [value.userId, founder]);
    if (founder) await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
      revision,staff_status,can_handle_support,can_manage_support)
      VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
    if (workspaceOnly) await owner.query("INSERT INTO staff_workspace_membership(user_id,state) VALUES($1,'revoked')", [value.userId]);
    return value;
  }
  const founder = await person({ founder: true });
  const worker = await person({ staff: true });

  function request(actor, operation, input, extras = {}) {
    const headers = new Headers(actor?.headers);
    for (const [key, value] of Object.entries({ host: new URL(origin).host, origin,
      'content-type': 'application/json', 'sec-fetch-site': 'same-origin',
      'x-forwarded-host': new URL(origin).host, 'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
      'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8', ...extras.headers })) headers.set(key, value);
    return new Request(origin + (extras.pathname ?? '/api/account/intake'), {
      method: 'POST', headers, body: JSON.stringify({ operation, input }), signal: extras.signal,
    });
  }
  function privateResponse(response) {
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
  async function api(actor, operation, input, status = 200, code) {
    const sqlErrors = [];
    const observed = runtime.observe(() => runtime.intakeRoute.POST(request(actor, operation, input)), async (query, run) => {
      try { return await run(); } catch (error) {
        sqlErrors.push({ code: error.code ?? error.cause?.code, sql: query.sql }); throw error;
      }
    });
    const outcome = await observed.done;
    assert.equal(outcome.ok, true, outcome.error?.message);
    const response = outcome.value;
    assert.equal(response.status, status, JSON.stringify(sqlErrors));
    privateResponse(response);
    const envelope = await response.json();
    const result = status === 200 ? envelope.data : envelope;
    if (status === 200) assert.deepEqual(Object.keys(envelope), ['data']);
    if (code) assert.deepEqual(result, { code });
    if (status === 200 && operation !== 'admit') assert.equal(result.viewerUserId, actor.userId);
    if (status === 200 && operation === 'admit' && result.profile) {
      assert.equal(result.profile.viewer.userId, actor.userId);
      assert.deepEqual(result.profile.session, result.session);
    }
    for (const privateValue of [actor?.token, 'synthetic-unused-secret', 'synthetic-unused-encrypted-codes']) {
      if (privateValue) assert.ok(!JSON.stringify(result).includes(privateValue));
    }
    return result;
  }
  const create = (actor, requestId = randomUUID()) => api(actor, 'create-or-resume', { taxYear: 2026, requestId });
  const read = (actor, id) => api(actor, 'read', { taxFilingCaseId: id });
  const saveInput = (id, expectedRevision, value = answers, requestId = randomUUID()) => ({
    taxFilingCaseId: id, expectedRevision, requestId, answers: value,
  });
  async function legacyCase(actor, fields = {}) {
    const value = await runtime.createTaxFilingCase(actor.headers, { taxYear: 2026,
      serviceCode: 'individual_return', creationRequestId: randomUUID(), ...fields });
    return value.taxFilingCase.id;
  }
  async function state(id) {
    return (await owner.query(`SELECT
      (SELECT to_jsonb(i) FROM tax_filing_case_intake i WHERE tax_filing_case_id=$1) AS intake,
      (SELECT count(*)::int FROM tax_filing_case_intake_command WHERE tax_filing_case_id=$1) AS commands,
      (SELECT count(*)::int FROM audit_event WHERE tax_filing_case_id=$1) AS audits,
      (SELECT count(*)::int FROM tax_filing_case_message WHERE tax_filing_case_id=$1) AS messages`, [id])).rows[0];
  }
  async function actorCounts(actor) {
    return (await owner.query(`SELECT
      (SELECT count(*)::int FROM tax_filing_case WHERE created_by_user_id=$1) AS cases,
      (SELECT count(*)::int FROM tax_filing_case_client_access WHERE user_id=$1) AS memberships,
      (SELECT count(*)::int FROM tax_filing_case_intake i JOIN tax_filing_case c ON c.id=i.tax_filing_case_id WHERE c.created_by_user_id=$1) AS intakes,
      (SELECT count(*)::int FROM tax_filing_case_intake_command WHERE actor_user_id=$1) AS commands,
      (SELECT count(*)::int FROM audit_event WHERE actor_user_id=$1) AS audits`, [actor.userId])).rows[0];
  }
  async function revoke(actor, id) {
    const connection = await owner.connect();
    const work = (async () => {
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [actor.userId]);
        await connection.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [id]);
        await connection.query(`UPDATE tax_filing_case_client_access SET revision=revision+1,
          revoked_at=clock_timestamp(),revoked_by_user_id=$3,revocation_reason='Synthetic intake membership revoke'
          WHERE tax_filing_case_id=$1 AND user_id=$2`, [id, actor.userId, founder.userId]);
        await connection.query('COMMIT');
      } finally { try { await connection.query('ROLLBACK'); } finally { connection.release(); } }
    })();
    return { pids: new Set([connection.processID]), done: work.then(value => ({ ok: true, value }), error => ({ ok: false, error })) };
  }
  async function gate(table, column, id) {
    assert.ok(['user', 'session', 'sign_in_policy', 'tax_filing_case', 'tax_filing_case_intake'].includes(table));
    assert.ok(['id', 'sign_in_id', 'tax_filing_case_id'].includes(column));
    const connection = await owner.connect();
    await connection.query('BEGIN');
    await connection.query(`SELECT "${column}" FROM "${table}" WHERE "${column}"=$1 FOR UPDATE`, [id]);
    let closed = false;
    return { pid: connection.processID, async close() {
      if (closed) return; closed = true;
      try { await connection.query('COMMIT'); } finally { connection.release(); }
    } };
  }
  async function blocked(operation, pid) {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      for (const candidate of operation.pids) {
        if ((await owner.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [pid, candidate])).rows[0].blocked) return candidate;
      }
      await delay(5); // Poll actual PostgreSQL lock evidence, never choose a winner by sleeping.
    }
    assert.fail('Expected an observed C1 PostgreSQL lock wait');
  }
  async function routedOutcome(operation, status) {
    const outcome = await operation.done;
    assert.equal(outcome.ok, true, outcome.error?.message);
    assert.equal(outcome.value.status, status);
    privateResponse(outcome.value);
    return outcome.value.json();
  }
  async function expired(actor) {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const row = (await owner.query('SELECT expires_at<=clock_timestamp() AS expired FROM session WHERE id=$1', [actor.sessionId])).rows[0];
      assert.ok(row, 'The pending transaction retains its native session row');
      if (row.expired) return;
      await delay(5);
    }
    assert.fail('Expected database-observed native session expiry');
  }

  await t.test('transport admission and closed methods precede body parsing or SQL', async () => {
    for (const extra of [{ headers: { origin: 'https://foreign.invalid' } },
      { headers: { 'x-real-ip': '203.0.113.9' } }, { pathname: '/api/account/intake?actorUserId=forged' }]) {
      const input = request(founder, 'list', {}, extra);
      const operation = runtime.observe(() => runtime.intakeRoute.POST(input));
      const outcome = await operation.done;
      assert.equal(outcome.ok, true); assert.equal(outcome.value.status, 404);
      assert.equal(input.bodyUsed, false); assert.deepEqual(operation.queries, []);
      privateResponse(outcome.value);
    }
    assert.equal(runtime.intakeRoute.runtime, 'nodejs'); assert.equal(runtime.intakeRoute.dynamic, 'force-dynamic');
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']) {
      assert.equal((await runtime.intakeRoute[method](new Request(origin + '/api/account/intake', { method }))).status, 404);
    }
  });
  await t.test('actual HTTP body parsing bounds chunked bytes and rejects malformed envelope or encoding before SQL', async () => {
    const actor = await person();
    const run = async (body, expected, extraHeaders = {}, chunked = false) => {
      const headers = new Headers(request(actor, 'list', {}).headers);
      for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value);
      const bytes = new TextEncoder().encode(body);
      const stream = chunked ? new ReadableStream({ start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 211) controller.enqueue(bytes.slice(offset, offset + 211));
        controller.close();
      } }) : body;
      const input = new Request(origin + '/api/account/intake', { method: 'POST', headers, body: stream,
        ...(chunked ? { duplex: 'half' } : {}) });
      if (chunked) assert.equal(input.headers.has('content-length'), false);
      const observed = runtime.observe(() => runtime.intakeRoute.POST(input));
      assert.deepEqual(await routedOutcome(observed, expected), { code: 'INVALID_REQUEST' });
      assert.deepEqual(observed.queries, []);
    };
    for (const body of ['{', 'null', '[]', '{}', '{"operation":"list","input":{},"actorUserId":"forged"}',
      '{"operation":1,"input":{}}']) await run(body, 400);
    await run('{"operation":"list","input":{}}', 415, { 'content-encoding': 'gzip' });
    await run('{"operation":"list","input":{}}', 415, { 'content-type': 'text/plain' });
    await run('{}', 413, { 'content-length': '2049' });
    await run('{"operation":"list","input":{},"padding":"' + 'é'.repeat(1040) + '"}', 400, {}, true);
  });
  await t.test('database constraints reject invalid intake facts, impossible frozen results and missing references', async () => {
    const actor = await person(), id = await legacyCase(actor);
    for (const [column, value] of [['filing_status', 'married'], ['residence_state', 'ZZ'], ['dependent_count', -1],
      ['dependent_count', 100], ['revision', 0]]) {
      await assert.rejects(() => owner.query(`INSERT INTO tax_filing_case_intake(tax_filing_case_id,${column}) VALUES($1,$2)`, [id, value]), error => error.code === '23514');
    }
    await assert.rejects(() => owner.query('INSERT INTO tax_filing_case_intake(tax_filing_case_id) VALUES($1)', [randomUUID()]), error => error.code === '23503');
    for (const [operation, revision, status, hash] of [['save', 0, null, 'a'.repeat(64)],
      ['create-or-resume', 0, 'single', 'a'.repeat(64)], ['save', 1, null, 'invalid-hash']]) {
      await assert.rejects(() => owner.query(`INSERT INTO tax_filing_case_intake_command(actor_user_id,request_id,operation,payload_hash,
        tax_filing_case_id,result_revision,result_filing_status,result_updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp())`,
      [actor.userId, randomUUID(), operation, hash, id, revision, status]), error => error.code === '23514');
    }
    assert.equal((await state(id)).intake, null); assert.equal((await state(id)).commands, 0);
  });
  await t.test('authorized existing draft without an intake row returns logical zero and null answers', async () => {
    const actor = await person(), id = await legacyCase(actor);
    const before = await state(id);
    const result = await read(actor, id);
    assert.equal(result.intake.revision, 0); assert.deepEqual(result.intake.answers, emptyAnswers);
    assert.equal(result.intake.taxYear, 2026);
    assert.equal(result.intake.updatedAt, (await owner.query('SELECT updated_at FROM tax_filing_case WHERE id=$1', [id])).rows[0].updated_at.toISOString());
    assert.deepEqual((await api(actor, 'list', {})).drafts, [{ taxFilingCaseId: id, taxYear: 2026, revision: 0, updatedAt: result.intake.updatedAt }]);
    assert.deepEqual((await api(actor, 'list', { includeProgress: true })).drafts, [
      { taxFilingCaseId: id, taxYear: 2026, revision: 0, updatedAt: result.intake.updatedAt, answeredCount: 0 },
    ]);
    assert.deepEqual(await state(id), before, 'Read/list cannot create intake or receipt rows');
  });
  await t.test('open returns an authorized chooser or one selected draft and exact never substitutes', async () => {
    const actor = await person();
    const foreignId = await legacyCase(await person());
    const initial = await actorCounts(actor);
    assert.deepEqual(await api(actor, 'open', {}), { viewerUserId: actor.userId, kind: 'chooser', drafts: [] });
    assert.deepEqual(await actorCounts(actor), initial);
    const firstId = await legacyCase(actor);
    const first = { kind: 'selected', ...await read(actor, firstId) };
    assert.deepEqual(await api(actor, 'open', {}), first);
    assert.deepEqual(await api(actor, 'open', { preferredTaxFilingCaseId: foreignId }), first);
    const secondId = await legacyCase(actor);
    const before = await actorCounts(actor);
    const chooser = { kind: 'chooser', ...await api(actor, 'list', {}) };
    assert.deepEqual(await api(actor, 'open', {}), chooser);
    assert.deepEqual(await api(actor, 'open', { preferredTaxFilingCaseId: foreignId }), chooser);
    assert.deepEqual(await api(actor, 'open', { preferredTaxFilingCaseId: firstId }), first);
    assert.deepEqual(await api(actor, 'open', { exactTaxFilingCaseId: secondId }),
      { kind: 'selected', ...await read(actor, secondId) });
    await api(actor, 'open', { exactTaxFilingCaseId: foreignId }, 403, 'FORBIDDEN');
    assert.deepEqual(await actorCounts(actor), before);
    for (const input of [{ preferredTaxFilingCaseId: firstId, exactTaxFilingCaseId: secondId },
      { exactTaxFilingCaseId: 'invalid' }, { viewerUserId: actor.userId }]) {
      const result = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'open', input)));
      assert.deepEqual(await routedOutcome(result, 400), { code: 'INVALID_REQUEST' });
      assert.deepEqual(result.queries, []);
    }
  });
  await t.test('admit binds profile and draft in one transaction, and scopes exact hints to the current viewer', async () => {
    const actor = await person(), foreign = await person();
    const denied = await api(null, 'admit', { open: {} });
    assert.equal(denied.session.state, 'signed-out');
    assert.deepEqual([denied.profile, denied.draft], [null, null]);
    const empty = await api(actor, 'admit', { open: {} });
    assert.equal(empty.profile.viewer.sessionId, actor.sessionId);
    assert.deepEqual(empty.draft, { kind: 'chooser', viewerUserId: actor.userId, drafts: [] });

    const id = await legacyCase(actor), foreignId = await legacyCase(foreign);
    const opened = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'admit', { open: {} })));
    const { data } = await routedOutcome(opened, 200);
    assert.deepEqual(data.profile.session, data.session);
    assert.deepEqual(data.draft, { kind: 'selected', ...await read(actor, id) });
    assert.equal(opened.queries.filter(query => /^begin\b/i.test(query.sql)).length, 1);
    assert.equal(opened.queries.filter(query => /^savepoint\b/i.test(query.sql)).length, 1);
    assert.equal(opened.queries.some(query => /^release savepoint\b/i.test(query.sql)), false);
    assert.equal(opened.queries.filter(query => /^with "intake_candidate_ids".*for share/is.test(query.sql)).length, 1);
    assert.equal(opened.queries.some(query => /^select.*from "tax_filing_case".*for share/i.test(query.sql)), false);
    const caseLock = opened.queries.findIndex(query => /^with "intake_candidate_ids".*for share/is.test(query.sql));
    const intakeLock = opened.queries.findIndex(query => /^select.*from "tax_filing_case_intake".*for share/is.test(query.sql));
    assert.ok(caseLock >= 0 && intakeLock > caseLock);
    assert.ok(checksCurrentDraft(opened.queries[caseLock + 1]));
    assert.ok(checksCurrentDraft(opened.queries[intakeLock + 1]));

    const exact = { exactTaxFilingCaseId: foreignId };
    const deniedDraft = await api(actor, 'admit', { open: exact, expectedViewerUserId: actor.userId });
    assert.deepEqual(deniedDraft.draft, { kind: 'unavailable', code: 'FORBIDDEN' });
    assert.equal(JSON.stringify(deniedDraft).includes(foreignId), false);
    const switched = await api(actor, 'admit', { open: exact, expectedViewerUserId: foreign.userId });
    assert.deepEqual(switched.draft, data.draft);

    const busy = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'admit', { open: {} })), async (query, run) => {
      if (/^with "intake_candidate_ids".*for share/is.test(query.sql)) {
        throw Object.assign(new Error('Synthetic draft lock timeout'), { code: '55P03' });
      }
      return run();
    });
    const unavailable = (await routedOutcome(busy, 200)).data;
    assert.deepEqual(unavailable.draft, { kind: 'unavailable', code: 'INTAKE_CHANGED' });
    assert.deepEqual(unavailable.profile.session, unavailable.session);
    assert.ok(busy.queries.some(query => /^rollback to savepoint\b/i.test(query.sql)));

    for (const input of [{ open: null }, { open: {}, viewerUserId: actor.userId },
      { open: {}, expectedViewerUserId: '' }, { open: { exactTaxFilingCaseId: 'invalid' } }]) {
      const invalid = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'admit', input)));
      assert.deepEqual(await routedOutcome(invalid, 400), { code: 'INVALID_REQUEST' });
      assert.deepEqual(invalid.queries, []);
    }
  });
  await t.test('a preferred admission that loses draft scope during its selected case lock wait never substitutes', async () => {
    const actor = await person(), preferredId = await legacyCase(actor), otherId = await legacyCase(actor);
    const writer = await owner.connect();
    let admission;
    try {
      await writer.query('BEGIN');
      await writer.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [preferredId]);
      const input = { open: { preferredTaxFilingCaseId: preferredId }, expectedViewerUserId: actor.userId };
      admission = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'admit', input)));
      await blocked(admission, writer.processID);
      await writer.query("UPDATE tax_filing_case SET workflow_state='READY_FOR_STAFF' WHERE id=$1", [preferredId]);
      await writer.query('COMMIT');
      const { data } = await routedOutcome(admission, 200);
      assert.deepEqual(data.draft, { kind: 'unavailable', code: 'FORBIDDEN' });
      assert.equal(JSON.stringify(data).includes(otherId), false);
      assert.equal(data.profile.viewer.userId, actor.userId);
    } finally {
      try { await writer.query('ROLLBACK'); } finally { writer.release(); }
      await admission?.done;
    }
  });
  await t.test('a lost Save response uses exact open and exact retry preserves one revision and receipt', async () => {
    const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
    await legacyCase(actor); // The recovery read must not substitute the other draft.
    const command = saveInput(id, 1), before = await state(id);
    const disconnect = new AbortController();
    let wroteReceipt = false;
    const save = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'save', command, { signal: disconnect.signal })),
      async (query, run) => {
        const result = await run();
        if (/^insert into "tax_filing_case_intake_command"/i.test(query.sql)) wroteReceipt = true;
        if (wroteReceipt && /^commit$/i.test(query.sql)) disconnect.abort();
        return result;
      });
    assert.deepEqual(await routedOutcome(save, 503), { code: 'INTAKE_UNAVAILABLE' });
    const caseLock = save.queries.findIndex(query => /^select.*from "tax_filing_case".*for update/is.test(query.sql));
    const intakeLock = save.queries.findIndex(query => /^select.*from "tax_filing_case_intake".*for update/is.test(query.sql));
    const write = save.queries.findIndex(query => /^update "tax_filing_case_intake"/i.test(query.sql));
    const receipt = save.queries.findIndex(query => /^insert into "tax_filing_case_intake_command"/i.test(query.sql));
    assert.ok(caseLock >= 0 && caseLock < intakeLock && intakeLock < write && write < receipt);
    assert.ok(checksCurrentDraft(save.queries[caseLock + 1]));
    assert.ok(checksCurrentDraft(save.queries[intakeLock + 1]));
    assert.ok(checksSessionClock(save.queries[write - 1]) && !checksDraftScope(save.queries[write - 1]));
    assert.ok(checksCurrentDraft(save.queries[receipt + 1]));
    assert.match(save.queries[receipt + 2]?.sql ?? '', /^commit$/i);
    assert.equal(save.queries.filter(checksCurrentDraft).length, 3);
    assert.equal(save.queries.some(query => checksDraftScope(query) && !checksSessionClock(query)), false);
    const selected = await api(actor, 'open', { exactTaxFilingCaseId: id });
    assert.equal(selected.kind, 'selected');
    assert.equal(selected.intake.revision, 2);
    assert.deepEqual(await api(actor, 'save', command), { viewerUserId: actor.userId, intake: selected.intake });
    const after = await state(id);
    assert.equal(after.intake.revision, 2);
    assert.equal(after.commands, before.commands + 1);
    assert.equal(after.audits, before.audits + 1);
  });
  await t.test('new draft creates case, self membership, null intake and atomic viewer-bound receipt', async () => {
    const actor = await person(), requestId = randomUUID();
    const result = await create(actor, requestId), id = result.intake.taxFilingCaseId;
    assert.equal(result.intake.revision, 1); assert.deepEqual(result.intake.answers, emptyAnswers);
    assert.deepEqual(await create(actor, requestId), result);
    assert.deepEqual(await actorCounts(actor), { cases: 1, memberships: 1, intakes: 1, commands: 1, audits: 3 });
    const membership = (await owner.query('SELECT user_id,granted_by_user_id,revoked_at FROM tax_filing_case_client_access WHERE tax_filing_case_id=$1', [id])).rows[0];
    assert.deepEqual(membership, { user_id: actor.userId, granted_by_user_id: actor.userId, revoked_at: null });
    const audit = (await owner.query('SELECT action,actor_user_id,actor_session_id,request_id FROM audit_event WHERE tax_filing_case_id=$1 ORDER BY action', [id])).rows;
    assert.deepEqual(audit.map(row => row.action), ['client.granted', 'intake.created', 'tax_filing_case.created']);
    assert.ok(audit.every(row => row.actor_user_id === actor.userId && row.actor_session_id === actor.sessionId && row.request_id === requestId));
    assert.deepEqual(Object.keys(result).sort(), ['intake', 'viewerUserId']);
    assert.deepEqual(Object.keys(result.intake).sort(), ['answers', 'revision', 'taxFilingCaseId', 'taxYear', 'updatedAt']);
    assert.deepEqual(Object.keys(result.intake.answers).sort(), ['dependentCount', 'filingStatus', 'residenceState']);
  });
  await t.test('one existing draft resumes without intake writes; multiple drafts require explicit selection', async () => {
    const actor = await person(), id = await legacyCase(actor);
    const resumed = await create(actor);
    assert.equal(resumed.intake.taxFilingCaseId, id); assert.equal(resumed.intake.revision, 0);
    assert.equal((await state(id)).intake, null);
    await legacyCase(actor);
    const before = await actorCounts(actor);
    await api(actor, 'create-or-resume', { taxYear: 2026, requestId: randomUUID() }, 409, 'INTAKE_SELECTION_REQUIRED');
    assert.deepEqual(await actorCounts(actor), before);
  });
  await t.test('two tabs with different request UUIDs create one case and two frozen command receipts', async () => {
    const actor = await person();
    const values = await Promise.all([create(actor), create(actor)]);
    assert.deepEqual(values[0], values[1]);
    assert.deepEqual(await actorCounts(actor), { cases: 1, memberships: 1, intakes: 1, commands: 2, audits: 3 });
  });
  await t.test('founder uses the same own-account flow and cannot bypass another client case', async () => {
    const client = await person(), id = (await create(client)).intake.taxFilingCaseId;
    const own = await create(founder);
    assert.equal(own.viewerUserId, founder.userId);
    const before = await state(id);
    for (const actor of [founder, worker]) {
      await api(actor, 'read', { taxFilingCaseId: id }, 403, 'FORBIDDEN');
      await api(actor, 'save', saveInput(id, 1), 403, 'FORBIDDEN');
      assert.ok(!(await api(actor, 'list', {})).drafts.some(row => row.taxFilingCaseId === id));
    }
    assert.deepEqual(await state(id), before);
  });
  await t.test('mere staff conversation grants never authorize intake', async () => {
    const client = await person(), id = await legacyCase(client);
    await runtime.assignSupport(founder.headers, { taxFilingCaseId: id, staffUserId: worker.userId,
      kind: 'primary', expectedTaxFilingCaseRevision: 1, reason: 'Synthetic intake isolation', requestId: randomUUID() });
    const before = await state(id);
    await api(worker, 'read', { taxFilingCaseId: id }, 403, 'FORBIDDEN');
    await api(worker, 'save', saveInput(id, 0), 403, 'FORBIDDEN');
    assert.deepEqual(await state(id), before);
  });
  await t.test('revoked membership and non-DRAFT or wrong-year cases deny read/save/resume', async () => {
    for (const invalidation of ['membership', 'workflow', 'year']) {
      const actor = await person(), commandId = randomUUID(), result = await create(actor, commandId), id = result.intake.taxFilingCaseId;
      if (invalidation === 'membership') assert.equal((await (await revoke(actor, id)).done).ok, true);
      if (invalidation === 'workflow') await owner.query("UPDATE tax_filing_case SET workflow_state='READY_FOR_STAFF' WHERE id=$1", [id]);
      if (invalidation === 'year') await owner.query('UPDATE tax_filing_case SET tax_year=2025 WHERE id=$1', [id]);
      const before = await state(id);
      await api(actor, 'read', { taxFilingCaseId: id }, 403, 'FORBIDDEN');
      await api(actor, 'save', saveInput(id, 1), 403, 'FORBIDDEN');
      await api(actor, 'create-or-resume', { taxYear: 2026, requestId: commandId }, 403, 'FORBIDDEN');
      assert.deepEqual((await api(actor, 'list', {})).drafts, []);
      assert.deepEqual((await api(actor, 'list', { includeProgress: true })).drafts, []);
      assert.deepEqual(await state(id), before);
    }
  });
  await t.test('save CAS zero creates the first saved answers; later CAS advances only the intake revision', async () => {
    const actor = await person(), id = await legacyCase(actor);
    const caseBefore = (await owner.query('SELECT revision,last_message_number FROM tax_filing_case WHERE id=$1', [id])).rows[0];
    const first = await api(actor, 'save', saveInput(id, 0));
    assert.equal(first.intake.revision, 1); assert.deepEqual(first.intake.answers, answers);
    assert.equal(first.intake.answers.dependentCount, 0);
    assert.deepEqual((await api(actor, 'list', { includeProgress: true })).drafts, [
      { taxFilingCaseId: id, taxYear: 2026, revision: 1, updatedAt: first.intake.updatedAt, answeredCount: 3 },
    ]);
    const second = await api(actor, 'save', saveInput(id, 1, { filingStatus: 'headOfHousehold', residenceState: 'DC', dependentCount: 99 }));
    assert.equal(second.intake.revision, 2); assert.equal(second.intake.answers.dependentCount, 99);
    assert.deepEqual((await owner.query('SELECT revision,last_message_number FROM tax_filing_case WHERE id=$1', [id])).rows[0], caseBefore);
    const audit = (await owner.query("SELECT revision,previous_revision,actor_user_id,actor_session_id FROM audit_event WHERE tax_filing_case_id=$1 AND action IN ('intake.created','intake.saved') ORDER BY revision", [id])).rows;
    assert.deepEqual(audit.map(row => [row.previous_revision, row.revision]), [[null, 1], [1, 2]]);
    assert.ok(audit.every(row => row.actor_user_id === actor.userId && row.actor_session_id === actor.sessionId));
  });
  await t.test('stale CAS and changed reuse do not write; exact replay returns the frozen old snapshot after later save', async () => {
    const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
    const command = saveInput(id, 1), first = await api(actor, 'save', command);
    const next = await api(actor, 'save', saveInput(id, 2, { ...answers, dependentCount: 2 }));
    assert.equal(next.intake.revision, 3);
    const before = await state(id);
    assert.deepEqual(await api(actor, 'save', command), first);
    await api(actor, 'save', { ...command, answers: { ...answers, dependentCount: 3 } }, 409, 'REQUEST_KEY_REUSED');
    await api(actor, 'save', saveInput(id, 1), 409, 'INTAKE_CHANGED');
    await api(actor, 'create-or-resume', { taxYear: 2026, requestId: command.requestId }, 409, 'REQUEST_KEY_REUSED');
    assert.deepEqual(await state(id), before);
    assert.deepEqual((await read(actor, id)).intake, next.intake);
  });
  await t.test('creation replay remains frozen after saves and request keys belong to authenticated actors', async () => {
    const a = await person(), b = await person(), requestId = randomUUID();
    const first = await create(a, requestId), second = await create(b, requestId);
    assert.notEqual(first.intake.taxFilingCaseId, second.intake.taxFilingCaseId);
    await api(a, 'save', saveInput(first.intake.taxFilingCaseId, 1));
    assert.deepEqual(await create(a, requestId), first);
  });
  await t.test('nullable draft answers and all five supported filing statuses round trip', async () => {
    const actor = await person(), initial = await create(actor), id = initial.intake.taxFilingCaseId;
    let revision = 1;
    for (const filingStatus of [null, 'single', 'marriedFilingJointly', 'marriedFilingSeparately', 'headOfHousehold', 'qualifyingSurvivingSpouse']) {
      const value = { ...emptyAnswers, filingStatus };
      const result = await api(actor, 'save', saveInput(id, revision++, value));
      assert.deepEqual(result.intake.answers, value);
    }
  });
  await t.test('invalid, missing and unknown fields fail before SQL and never become persisted answers', async () => {
    const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
    const command = saveInput(id, 1), before = await state(id);
    const invalid = [
      ['save', { ...command, actorUserId: founder.userId }], ['save', { ...command, expectedRevision: -1 }],
      ['save', { ...command, expectedRevision: 1.5 }], ['save', { ...command, expectedRevision: '1' }],
      ['save', { ...command, expectedRevision: 2147483648 }], ['save', { ...command, requestId: 'not-a-uuid' }],
      ['save', { ...command, answers: null }], ['save', { ...command, answers: {} }],
      ...[{ filingStatus: 'married' }, { residenceState: 'ZZ' }, { residenceState: 'ca' }, { residenceState: 'PR' },
        { dependentCount: -1 }, { dependentCount: 100 }, { dependentCount: 1.5 }, { dependentCount: '1' },
        { ssn: 'synthetic-forbidden-profile-field' }].map(patch => ['save', { ...command, answers: { ...answers, ...patch } }]),
      ['list', { userId: actor.userId }], ['list', { includeProgress: false }],
      ['list', { includeProgress: true, userId: actor.userId }], ['read', { taxFilingCaseId: id, role: 'founder' }],
      ['create-or-resume', { taxYear: 2025, requestId: randomUUID() }],
      ['create-or-resume', { taxYear: 2026, requestId: randomUUID(), createdByUserId: actor.userId }],
      ['unknown', {}],
    ];
    for (const [operation, input] of invalid) {
      const observed = runtime.observe(() => runtime.intakeRoute.POST(request(actor, operation, input)));
      const result = await routedOutcome(observed, 400); assert.deepEqual(result, { code: 'INVALID_REQUEST' });
      assert.deepEqual(observed.queries, [], 'Input validation must precede native session resolution');
    }
    assert.deepEqual(await state(id), before);
  });
  await t.test('native revocation, missing setup and no cookie fail closed without intake mutation', async () => {
    const unready = await person({ assured: false }), unverified = await person();
    await owner.query('UPDATE "user" SET email_verified=false WHERE id=$1', [unverified.userId]);
    for (const actor of [unready, unverified]) await api(actor, 'create-or-resume', { taxYear: 2026, requestId: randomUUID() }, 403, 'FORBIDDEN');
    await api(null, 'list', {}, 401, 'UNAUTHORIZED');
    const actor = await person(), initial = await create(actor), id = initial.intake.taxFilingCaseId;
    const before = await state(id);
    assert.equal((await runtime.native('revoke-session', actor)).status, 200);
    await api(actor, 'read', { taxFilingCaseId: id }, 401, 'UNAUTHORIZED');
    await api(actor, 'save', saveInput(id, 1), 401, 'UNAUTHORIZED');
    assert.deepEqual(await state(id), before);
  });
  await t.test('retained workspace-only membership keeps five-minute staff timing while ordinary clients retain fifteen minutes', async () => {
    for (const workspaceOnly of [false, true]) {
      const actor = await person({ workspaceOnly }), id = await legacyCase(actor);
      await read(actor, id); // Establish the real server policy row.
      await owner.query(`UPDATE sign_in_policy SET signed_in_at=clock_timestamp()-interval '7 minutes',
        last_activity_at=clock_timestamp()-interval '6 minutes',absolute_expires_at=clock_timestamp()+interval '7 hours'
        WHERE user_id=$1`, [actor.userId]);
      await api(actor, 'read', { taxFilingCaseId: id }, workspaceOnly ? 403 : 200, workspaceOnly ? 'FORBIDDEN' : undefined);
      if (workspaceOnly) assert.equal((await owner.query('SELECT count(*)::int AS n FROM staff_access WHERE user_id=$1', [actor.userId])).rows[0].n, 0);
    }
  });
  await t.test('audit or command failure rolls back all creation and save writes', async () => {
    for (const table of ['audit_event', 'tax_filing_case_intake_command']) {
      await owner.query(`CREATE FUNCTION intake_fail_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic C1 write failure'; END $$`);
      await owner.query(`CREATE TRIGGER intake_fail_write BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION intake_fail_write()`);
      try {
        const actor = await person(), before = await actorCounts(actor);
        await api(actor, 'create-or-resume', { taxYear: 2026, requestId: randomUUID() }, 503, 'INTAKE_UNAVAILABLE');
        assert.deepEqual(await actorCounts(actor), before);
      } finally { await owner.query(`DROP TRIGGER intake_fail_write ON ${table}`); await owner.query('DROP FUNCTION intake_fail_write()'); }
      const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId, before = await state(id);
      await owner.query(`CREATE FUNCTION intake_fail_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic C1 write failure'; END $$`);
      await owner.query(`CREATE TRIGGER intake_fail_write BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION intake_fail_write()`);
      try {
        await api(actor, 'save', saveInput(id, 1), 503, 'INTAKE_UNAVAILABLE');
        assert.deepEqual(await state(id), before);
      } finally { await owner.query(`DROP TRIGGER intake_fail_write ON ${table}`); await owner.query('DROP FUNCTION intake_fail_write()'); }
    }
  });
  function dashboardDrafts(actor) {
    return runtime.observe(async () => {
      const binding = await runtime.resolveCurrentSession(actor.headers);
      return runtime.database.transaction(async transaction => {
        await transaction.execute(sql`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`);
        await transaction.execute(sql`SELECT id FROM "user" WHERE id = ${binding.userId} FOR SHARE`);
        const { assertCurrent } = await runtime.lockDashboardSessionAccess(transaction, binding);
        assert.equal(typeof assertCurrent, 'function');
        return transaction.transaction(savepoint => runtime.listOwnDashboardDrafts(savepoint, binding, assertCurrent));
      });
    });
  }
  await t.test('Dashboard batches case and intake locks while preserving ordered own-draft summaries', async () => {
    const actor = await person();
    const empty = await legacyCase(actor);
    const answered = await legacyCase(actor);
    await legacyCase(await person());
    await api(actor, 'save', saveInput(answered, 0));
    const expected = await api(actor, 'list', { includeProgress: true });
    const dashboard = dashboardDrafts(actor);
    const outcome = await dashboard.done;
    assert.equal(outcome.ok, true, outcome.error?.message);
    assert.deepEqual(outcome.value, expected);
    assert.deepEqual(outcome.value.drafts.map(draft => [draft.taxFilingCaseId, draft.answeredCount]), [[empty, 0], [answered, 3]]);
    const statements = dashboard.queries.map(query => query.sql);
    for (const table of ['tax_filing_case', 'tax_filing_case_intake']) {
      const locks = statements.filter(query => new RegExp(`from "${table}".*order by.*for share`, 'i').test(query));
      assert.equal(locks.length, 1);
      const afterLock = statements[statements.indexOf(locks[0]) + 1];
      assert.match(afterLock, /session_clock/);
      assert.match(afterLock, /tax_filing_case_client_access/);
    }
  });
  for (const table of ['tax_filing_case', 'tax_filing_case_intake']) {
    await t.test(`Dashboard draft summary rejects a session that expires during the ${table} lock wait`, async () => {
      const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
      await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [actor.sessionId]);
      const held = await gate(table, table === 'tax_filing_case' ? 'id' : 'tax_filing_case_id', id);
      const dashboard = dashboardDrafts(actor);
      try {
        await blocked(dashboard, held.pid);
        await expired(actor);
        await held.close();
        const outcome = await dashboard.done;
        assert.equal(outcome.ok, false);
        assert.equal(outcome.error.statusCode, 401);
        assert.equal(dashboard.queries.filter(query => /set_config\('lock_timeout'.*set_config\('statement_timeout'/i.test(query.sql)).length, 1);
        assert.equal(dashboard.queries.filter(query => /from "user".*for share/i.test(query.sql)).length, 1);
      } finally { await held.close(); await dashboard.done; }
    });
  }
  const existingDraftCommand = (operation, id) => operation === 'admit' ? { open: {} }
    : operation === 'open' ? { exactTaxFilingCaseId: id }
    : operation === 'read' ? { taxFilingCaseId: id } : saveInput(id, 1);
  for (const operation of ['read', 'open', 'admit', 'save']) for (const table of ['user', 'tax_filing_case', 'tax_filing_case_intake']) {
    await t.test(`post-wait resource policy rejects ${operation} after the ${table} lock crosses native expiry`, async () => {
      const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
      const command = existingDraftCommand(operation, id);
      const before = await state(id);
      await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [actor.sessionId]);
      const held = await gate(table, table === 'tax_filing_case_intake' ? 'tax_filing_case_id' : 'id', table === 'user' ? actor.userId : id);
      let intake;
      try {
        intake = runtime.observe(() => runtime.intakeRoute.POST(request(actor, operation, command)));
        await blocked(intake, held.pid); await expired(actor); await held.close();
        if (operation === 'admit') {
          const { data } = await routedOutcome(intake, 200);
          assert.equal(data.session.state, 'signed-out');
          assert.deepEqual([data.profile, data.draft], [null, null]);
        } else await routedOutcome(intake, 401);
      } finally { await held.close(); await intake?.done; }
      assert.deepEqual(await state(id), before);
    });
  }
  await t.test('final policy expiry rolls back already written intake, command and audit intent', async () => {
    const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
    const before = await state(id);
    await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [actor.sessionId]);
    let observed = false;
    const operation = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'save', saveInput(id, 1))), async (query, run) => {
      const result = await run();
      if (/^insert into "tax_filing_case_intake_command"/i.test(query.sql)) { observed = true; await expired(actor); }
      return result;
    });
    await routedOutcome(operation, 401); assert.equal(observed, true);
    assert.deepEqual(await state(id), before);
  });
  await t.test('a supplied resource hook still vetoes Save after the receipt and rolls back all writes', async () => {
    const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
    const before = await state(id);
    let received = false, vetoed = false;
    const operation = runtime.observe(() => runtime.saveOwnIntake(actor.headers, saveInput(id, 1), {
      async recheckResourceAccess(transaction, binding) {
        assert.equal(binding.userId, actor.userId);
        assert.equal(binding.sessionId, actor.sessionId);
        assert.equal(typeof transaction.execute, 'function');
        if (!received) return;
        vetoed = true;
        throw Object.assign(new Error('Synthetic late access veto'), { code: '55P03' });
      },
    }), async (query, run) => {
      const result = await run();
      if (/^insert into "tax_filing_case_intake_command"/i.test(query.sql)) received = true;
      return result;
    });
    const outcome = await operation.done;
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error.statusCode, 409);
    assert.ok(received && vetoed);
    assert.equal(operation.queries.some(checksCurrentDraft), false);
    assert.deepEqual(await state(id), before);
  });
  await t.test('Save waits for a conflicting Account activity writer and uses the renewed current session', async () => {
    const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
    const session = await runtime.readSessionPolicyStatus(actor.headers);
    const held = await gate('sign_in_policy', 'sign_in_id', session.signInId);
    let activity, save;
    try {
      activity = runtime.observe(() => runtime.recordAccountSessionActivity(actor.headers,
        { signInId: session.signInId, revision: session.revision }));
      const activityPid = await blocked(activity, held.pid);
      save = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'save', saveInput(id, 1))));
      await blocked(save, activityPid);
      await held.close();
      const renewed = await activity.done;
      assert.equal(renewed.ok, true);
      assert.notEqual(renewed.value.revision, session.revision);
      assert.equal((await routedOutcome(save, 200)).data.intake.revision, 2);
    } finally { await held.close(); await Promise.allSettled([activity?.done, save?.done]); }
  });
  for (const operation of ['read', 'open', 'save']) for (const first of ['revoke', 'intake']) {
    await t.test(`membership race ${operation}: ${first} wins the actor/case lock in PostgreSQL`, async () => {
      const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
      const command = existingDraftCommand(operation, id);
      const before = await state(id), held = await gate('tax_filing_case', 'id', id);
      let intake, revocation;
      try {
        if (first === 'revoke') {
          revocation = await revoke(actor, id); const winnerPid = await blocked(revocation, held.pid);
          intake = runtime.observe(() => runtime.intakeRoute.POST(request(actor, operation, command)));
          await blocked(intake, winnerPid);
        } else {
          intake = runtime.observe(() => runtime.intakeRoute.POST(request(actor, operation, command)));
          const winnerPid = await blocked(intake, held.pid);
          revocation = await revoke(actor, id); await blocked(revocation, winnerPid);
        }
        await held.close();
        await routedOutcome(intake, first === 'intake' ? 200 : 403);
        assert.equal((await revocation.done).ok, true);
      } finally { await held.close(); await Promise.allSettled([intake?.done, revocation?.done]); }
      await api(actor, operation, command, 403, 'FORBIDDEN');
      const after = await state(id);
      if (operation !== 'save' || first === 'revoke') assert.deepEqual(after, before);
      else { assert.equal(after.intake.revision, 2); assert.equal(after.commands, before.commands + 1); assert.equal(after.audits, before.audits + 1); }
    });
  }
  for (const operation of ['read', 'open', 'save']) for (const first of ['revoke', 'intake']) {
    await t.test(`native session race ${operation}: ${first} wins the actor/session lock in PostgreSQL`, async () => {
      const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
      const command = existingDraftCommand(operation, id);
      const before = await state(id), held = first === 'revoke'
        ? await gate('session', 'id', actor.sessionId) : await gate('tax_filing_case', 'id', id);
      let intake, revocation;
      try {
        if (first === 'revoke') {
          revocation = runtime.observe(() => runtime.native('revoke-session', actor)); const winnerPid = await blocked(revocation, held.pid);
          intake = runtime.observe(() => runtime.intakeRoute.POST(request(actor, operation, command)));
          await blocked(intake, winnerPid);
        } else {
          intake = runtime.observe(() => runtime.intakeRoute.POST(request(actor, operation, command)));
          const winnerPid = await blocked(intake, held.pid);
          revocation = runtime.observe(() => runtime.native('revoke-session', actor)); await blocked(revocation, winnerPid);
        }
        await held.close();
        await routedOutcome(intake, first === 'intake' ? 200 : 401);
        const outcome = await revocation.done; assert.equal(outcome.ok, true); assert.equal(outcome.value.status, 200);
      } finally { await held.close(); await Promise.allSettled([intake?.done, revocation?.done]); }
      await api(actor, operation, command, 401, 'UNAUTHORIZED');
      const after = await state(id);
      if (operation !== 'save' || first === 'revoke') assert.deepEqual(after, before);
      else { assert.equal(after.intake.revision, 2); assert.equal(after.commands, before.commands + 1); assert.equal(after.audits, before.audits + 1); }
    });
  }
  await t.test('restricted runtime has no operator, DDL, role, membership or history rewrite authority', async () => {
    const flags = (await pool.query(`SELECT rolsuper,rolcreatedb,rolcreaterole,rolinherit,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=current_user`)).rows[0];
    assert.ok(Object.values(flags).every(value => value === false));
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=current_user)')).rows[0].n, 0);
    for (const statement of [
      'CREATE TABLE forbidden_intake_table(id integer)', 'CREATE ROLE forbidden_intake_role',
      'UPDATE staff_access SET can_manage_support=true WHERE false',
      "INSERT INTO staff_workspace_membership(user_id,role,state) VALUES('forged','admin','active')",
      'UPDATE tax_filing_case_client_access SET revision=revision+1 WHERE false',
      'SELECT * FROM tax_filing_case_client_access WHERE false FOR SHARE',
      'UPDATE tax_filing_case_intake_command SET result_revision=result_revision WHERE false',
      'DELETE FROM tax_filing_case_intake_command WHERE false', 'UPDATE audit_event SET action=action WHERE false',
      'DELETE FROM audit_event WHERE false', 'TRUNCATE tax_filing_case_intake',
      'UPDATE tax_filing_case_intake SET created_at=created_at WHERE false',
    ]) await assert.rejects(() => pool.query(statement), error => error.code === '42501');
    assert.equal((await pool.query("SELECT has_database_privilege(current_user,current_database(),'CREATE') AS allowed")).rows[0].allowed, false);
    assert.equal((await pool.query("SELECT has_schema_privilege(current_user,'public','CREATE') AS allowed")).rows[0].allowed, false);
  });
});
