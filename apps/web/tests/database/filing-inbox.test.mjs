import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createFixture } from './fixture.mjs';
import { createRuntime } from './runtime.mjs';

const { Headers } = globalThis;

test('filing inbox and refreshed workspace permissions', { timeout: 120000 }, async (t) => {
  const fixture = await createFixture();
  const { pool } = fixture;
  let runtime;
  t.after(async () => {
    runtime?.close();
    await fixture.close();
  });
  runtime = await createRuntime(pool);
  const founder = await runtime.seed();
  const client = await runtime.seed();
  const otherClient = await runtime.seed();
  const staff = await runtime.seed();
  const unverified = await runtime.seed({ emailVerified: false });
  for (const person of [founder, staff]) {
    await pool.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
      VALUES($1,'active',true,$2)`, [person.userId, person === founder]);
  }
  t.diagnostic('Private inbox fixture: ' + fixture.directory + '; synthetic users, no public routes or external email');

  async function newRequest(person = client) {
    return runtime.createFilingRequest(person.headers, {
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
      filingRequestId: filing.filingRequest.id, staffUserId: person.userId,
      kind: 'primary', expectedFilingRequestRevision: filing.filingRequest.revision,
      reason: 'Synthetic inbox assignment', requestId: randomUUID(), ...fields,
    });
  }
  async function workspace(person, filing) {
    return runtime.readFilingWorkspace(person.headers, { filingRequestId: filing.filingRequest.id });
  }
  async function denied(work, status = 403, code) {
    await assert.rejects(work, (error) => {
      assert.equal(error.statusCode, status, error.message);
      if (code) assert.equal(error.body.code, code);
      return true;
    });
  }
  function ids(page) { return page.filingRequests.map((filing) => filing.id); }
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
    assert.fail('Expected an observed filing-inbox lock wait');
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
      await connection.query('SELECT id FROM filing_request WHERE id=$1 FOR UPDATE', [filing.filingRequest.id]);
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
        ? (await gate.connection.query(`UPDATE filing_request_client_access SET revision=revision+1,
            revoked_at=NULL,revoked_by_user_id=NULL,revocation_reason=NULL
            WHERE filing_request_id=$1 AND user_id=$2 RETURNING revision`, [filing.filingRequest.id, person.userId])).rows[0]
        : (await gate.connection.query(`UPDATE filing_request_client_access SET revision=revision+1,
            revoked_at=clock_timestamp(),revoked_by_user_id=$3,revocation_reason='Synthetic inbox revoke'
            WHERE filing_request_id=$1 AND user_id=$2 RETURNING revision`,
          [filing.filingRequest.id, person.userId, founder.userId])).rows[0];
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
      (SELECT count(*)::int FROM filing_request) AS requests,
      (SELECT count(*)::int FROM filing_request_client_access) AS memberships,
      (SELECT count(*)::int FROM filing_request_support_grant) AS grants,
      (SELECT count(*)::int FROM filing_request_message) AS messages,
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
      if (!observed && /"filing_request"/i.test(details.sql) && /\bfor share\b/i.test(details.sql)) {
        observed = true;
        signalLocked(details.processId);
        await release;
      }
      return result;
    });
    const observedLock = Promise.race([
      locked,
      operation.done.then((result) => assert.fail('Listing finished before its expected request lock: ' + (result.error?.message ?? 'unexpected completion'))),
      delay(4000, undefined, { ref: false }).then(() => assert.fail('Expected to observe the filing-request SHARE lock')),
    ]);
    return { operation, locked: observedLock, release: releaseLock, observed: () => observed };
  }

  await t.test('default client scope lists only current active memberships', async () => {
    const person = await runtime.seed();
    const first = await newRequest(person);
    const second = await newRequest(person);
    const foreign = await newRequest(otherClient);
    const page = await runtime.listFilingRequests(person.headers);
    assert.deepEqual(new Set(ids(page)), new Set([first.filingRequest.id, second.filingRequest.id]));
    assert.ok(!ids(page).includes(foreign.filingRequest.id));
    assert.equal(page.nextCursor, null);
    assert.deepEqual(await runtime.listFilingRequests(person.headers, { scope: 'client' }), page);
  });
  await t.test('client listing follows membership rather than creator identity', async () => {
    const creator = await runtime.seed();
    const participant = await runtime.seed();
    const filing = await newRequest(creator);
    await changeMembership(creator, filing);
    await pool.query(`INSERT INTO filing_request_client_access(filing_request_id,user_id,granted_by_user_id)
      VALUES($1,$2,$3)`, [filing.filingRequest.id, participant.userId, founder.userId]);
    assert.deepEqual(ids(await runtime.listFilingRequests(creator.headers)), []);
    assert.deepEqual(ids(await runtime.listFilingRequests(participant.headers)), [filing.filingRequest.id]);
  });
  await t.test('staff scope lists only exact effective assignments', async () => {
    const person = await newStaff();
    const otherStaff = await newStaff();
    const assigned = await newRequest();
    const foreign = await newRequest();
    await newRequest();
    await assign(assigned, person);
    await assign(foreign, otherStaff);
    assert.deepEqual(ids(await runtime.listFilingRequests(person.headers, { scope: 'staff' })), [assigned.filingRequest.id]);
    assert.deepEqual(ids(await runtime.listFilingRequests(person.headers, { scope: 'client' })), []);
  });
  await t.test('manager scope is explicit and ordinary clients or handlers cannot request it', async () => {
    await denied(() => runtime.listFilingRequests(client.headers, { scope: 'manager' }), 403, 'FILING_REQUEST_ACCESS_DENIED');
    await denied(() => runtime.listFilingRequests(staff.headers, { scope: 'manager' }), 403, 'FILING_REQUEST_ACCESS_DENIED');
    const manager = await newStaff({ manager: true });
    assert.deepEqual(ids(await runtime.listFilingRequests(manager.headers)), []);
    const page = await runtime.listFilingRequests(manager.headers, { scope: 'manager', limit: 50 });
    const expected = (await pool.query('SELECT id FROM filing_request ORDER BY created_at,id LIMIT 50')).rows.map((row) => row.id);
    assert.deepEqual(ids(page), expected);
  });
  await t.test('verified sessions without eligibility cannot enter staff scope', async () => {
    await denied(() => runtime.listFilingRequests(client.headers, { scope: 'staff' }), 403);
    await denied(() => runtime.listFilingRequests(otherClient.headers, { scope: 'staff' }), 403);
  });
  await t.test('suspension removes staff scope while preserving separately granted client listing', async () => {
    const person = await newStaff();
    const own = await newRequest(person);
    const assigned = await newRequest();
    await assign(assigned, person);
    await suspend(person);
    await denied(() => runtime.listFilingRequests(person.headers, { scope: 'staff' }), 403);
    assert.deepEqual(ids(await runtime.listFilingRequests(person.headers)), [own.filingRequest.id]);
  });
  await t.test('revoked grants and stale eligibility generations disappear from staff listings', async () => {
    const person = await newStaff();
    const first = await newRequest();
    const second = await newRequest();
    const grant = await assign(first, person);
    await assign(second, person);
    await runtime.revokeSupport(founder.headers, { filingRequestId: first.filingRequest.id,
      grantId: grant.grantId, expectedFilingRequestRevision: grant.filingRequestRevision,
      requestId: randomUUID(), reason: 'Synthetic list revocation' });
    assert.deepEqual(ids(await runtime.listFilingRequests(person.headers, { scope: 'staff' })), [second.filingRequest.id]);
    await pool.query('UPDATE staff_access SET revision=revision+1 WHERE user_id=$1', [person.userId]);
    assert.deepEqual(ids(await runtime.listFilingRequests(person.headers, { scope: 'staff' })), []);
  });
  await t.test('removing management capability denies manager scope without removing client rights', async () => {
    const person = await newStaff({ manager: true });
    const own = await newRequest(person);
    await pool.query('UPDATE staff_access SET can_manage_support=false,revision=revision+1 WHERE user_id=$1', [person.userId]);
    await denied(() => runtime.listFilingRequests(person.headers, { scope: 'manager' }), 403);
    assert.deepEqual(ids(await runtime.listFilingRequests(person.headers)), [own.filingRequest.id]);
  });
  await t.test('list DTOs contain only request metadata and no conversation or identity data', async () => {
    const filing = await newRequest();
    await runtime.replyAsClient(client.headers, { filingRequestId: filing.filingRequest.id,
      membershipRevision: 1, clientRequestId: randomUUID(), body: 'Synthetic private message' });
    const page = await runtime.listFilingRequests(client.headers, { limit: 50 });
    for (const row of page.filingRequests) {
      assert.deepEqual(Object.keys(row).sort(), ['createdAt', 'id', 'revision', 'taxYear', 'workflowState']);
      assert.match(row.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    }
    assert.ok(!JSON.stringify(page).includes('Synthetic private message'));
    assert.ok(!JSON.stringify(page).includes('example.invalid'));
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
    for (const input of inputs) await denied(() => runtime.listFilingRequests(client.headers, input), 400, 'INVALID_FILING_REQUEST_INPUT');
  });
  await t.test('missing and unverified sessions cannot list filing requests', async () => {
    await denied(() => runtime.listFilingRequests(new Headers()), 401);
    await denied(() => runtime.listFilingRequests(unverified.headers), 403);
  });
  await t.test('default and maximum page sizes remain bounded', async () => {
    const person = await runtime.seed();
    for (let i = 0; i < 51; i++) await newRequest(person);
    const page = await runtime.listFilingRequests(person.headers);
    assert.equal(page.filingRequests.length, 25);
    assert.ok(page.nextCursor);
    assert.equal((await runtime.listFilingRequests(person.headers, { limit: 50 })).filingRequests.length, 50);
    const next = await runtime.listFilingRequests(person.headers, { cursor: page.nextCursor });
    assert.equal(next.filingRequests.length, 25);
    assert.equal(new Set([...ids(page), ...ids(next)]).size, 50);
    const last = await runtime.listFilingRequests(person.headers, { cursor: next.nextCursor });
    assert.equal(last.filingRequests.length, 1);
    assert.equal(last.nextCursor, null);
  });
  await t.test('keyset pagination orders tied timestamps by UUID without duplicates', async () => {
    const person = await runtime.seed();
    const filings = await Promise.all([newRequest(person), newRequest(person), newRequest(person)]);
    const expected = filings.map((filing) => filing.filingRequest.id).sort();
    await pool.query("UPDATE filing_request SET created_at='2026-10-31T08:00:00.123456Z'::timestamptz WHERE created_by_user_id=$1", [person.userId]);
    const first = await runtime.listFilingRequests(person.headers, { limit: 1 });
    const second = await runtime.listFilingRequests(person.headers, { limit: 1, cursor: first.nextCursor });
    const third = await runtime.listFilingRequests(person.headers, { limit: 1, cursor: second.nextCursor });
    assert.deepEqual([...ids(first), ...ids(second), ...ids(third)], expected);
    assert.equal(third.nextCursor, null);
  });
  await t.test('cursor precision preserves requests separated only by PostgreSQL microseconds', async () => {
    const person = await runtime.seed();
    const filings = [await newRequest(person), await newRequest(person), await newRequest(person)];
    const times = ['2026-10-31T08:00:00.000001Z', '2026-10-31T08:00:00.000002Z', '2026-10-31T08:00:00.001001Z'];
    for (const [i, filing] of filings.entries()) {
      await pool.query('UPDATE filing_request SET created_at=$2::timestamptz WHERE id=$1', [filing.filingRequest.id, times[i]]);
    }
    const actual = [];
    let cursor;
    for (const expectedTime of times) {
      const page = await runtime.listFilingRequests(person.headers, { cursor, limit: 1 });
      assert.equal(page.filingRequests[0].createdAt, expectedTime);
      actual.push(...ids(page));
      cursor = page.nextCursor;
    }
    assert.deepEqual(actual, filings.map((filing) => filing.filingRequest.id));
    assert.equal(cursor, null);
  });
  await t.test('a valid cursor never bypasses the current actor scope', async () => {
    const person = await runtime.seed();
    const own = await newRequest(person);
    const foreign = await newRequest(otherClient);
    await pool.query("UPDATE filing_request SET created_at='2026-10-31T08:00:00.000002Z' WHERE id=$1", [own.filingRequest.id]);
    await pool.query("UPDATE filing_request SET created_at='2026-10-31T08:00:00.000001Z' WHERE id=$1", [foreign.filingRequest.id]);
    const page = await runtime.listFilingRequests(person.headers, {
      cursor: { createdAt: '2026-10-31T08:00:00.000001Z', id: foreign.filingRequest.id },
    });
    assert.deepEqual(ids(page), [own.filingRequest.id]);
  });
  await t.test('list and workspace reads make no domain writes', async () => {
    const filing = await newRequest();
    const before = await counts();
    const operation = runtime.observe(async () => {
      await runtime.listFilingRequests(client.headers);
      await workspace(client, filing);
      await runtime.listFilingRequests(founder.headers, { scope: 'manager' });
    });
    await outcome(operation, true);
    assert.deepEqual(await counts(), before);
    assert.ok(!operation.queries.some((query) => /^\s*(insert|update|delete|truncate|alter|create)\b/i.test(query.sql)));
  });
  await t.test('a manager read does not imply either reply permission', async () => {
    const filing = await newRequest();
    const view = await workspace(founder, filing);
    assert.equal(view.access.kind, 'manager');
    assert.deepEqual(view.permissions, { manageSupport: true, staffReply: null, clientReply: null });
  });
  await t.test('self-pickup survives workspace refresh and revocation disables only staff reply', async () => {
    const filing = await newRequest();
    const grant = await assign(filing, founder);
    const pickedUp = await workspace(founder, filing);
    assert.equal(pickedUp.access.kind, 'manager');
    assert.deepEqual(pickedUp.permissions, { manageSupport: true, staffReply: { grantId: grant.grantId }, clientReply: null });
    await runtime.revokeSupport(founder.headers, { filingRequestId: filing.filingRequest.id,
      grantId: grant.grantId, expectedFilingRequestRevision: grant.filingRequestRevision,
      reason: 'Synthetic self-pickup revoke', requestId: randomUUID() });
    const revoked = await workspace(founder, filing);
    assert.equal(revoked.access.kind, 'manager');
    assert.deepEqual(revoked.permissions, { manageSupport: true, staffReply: null, clientReply: null });
    assert.equal((await workspace(client, filing)).permissions.clientReply.membershipRevision, 1);
  });
  await t.test('workspace computes client and staff reply permission independently', async () => {
    const person = await newStaff();
    const own = await newRequest(person);
    const grant = await assign(own, person);
    const view = await workspace(person, own);
    assert.equal(view.access.kind, 'staff');
    assert.deepEqual(view.permissions, { manageSupport: false, staffReply: { grantId: grant.grantId },
      clientReply: { membershipRevision: 1 } });
    const clientView = await workspace(client, await newRequest());
    assert.deepEqual(clientView.permissions, { manageSupport: false, staffReply: null, clientReply: { membershipRevision: 1 } });
    const manager = await newStaff({ manager: true });
    const managerOwn = await workspace(manager, await newRequest(manager));
    assert.equal(managerOwn.access.kind, 'manager');
    assert.deepEqual(managerOwn.permissions, { manageSupport: true, staffReply: null, clientReply: { membershipRevision: 1 } });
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
      const listing = runtime.observe(() => runtime.listFilingRequests(person.headers));
      await blocked(listing, gate.pid);
      await gate.connection.query(`UPDATE filing_request_client_access SET revision=revision+1,
        revoked_at=clock_timestamp(),revoked_by_user_id=$3,revocation_reason='Synthetic held revoke'
        WHERE filing_request_id=$1 AND user_id=$2`, [filing.filingRequest.id, person.userId, founder.userId]);
      await gate.release();
      await outcome(listing, false, 409, 'FILING_REQUEST_ACCESS_CHANGED');
    } finally { await gate.release(); }
    assert.deepEqual(ids(await runtime.listFilingRequests(person.headers)), []);
  });
  await t.test('grant revocation during a list wait rejects the stale staff page', async () => {
    const person = await newStaff();
    const filing = await newRequest();
    const grant = await assign(filing, person);
    const gate = await lockedRequest(person, filing);
    try {
      const listing = runtime.observe(() => runtime.listFilingRequests(person.headers, { scope: 'staff' }));
      await blocked(listing, gate.pid);
      await gate.connection.query(`UPDATE filing_request_support_grant SET revoked_at=clock_timestamp(),
        revoked_by_user_id=$2,revocation_reason='Synthetic held grant revoke' WHERE id=$1`,
      [grant.grantId, founder.userId]);
      await gate.release();
      await outcome(listing, false, 409, 'FILING_REQUEST_ACCESS_CHANGED');
    } finally { await gate.release(); }
    assert.deepEqual(ids(await runtime.listFilingRequests(person.headers, { scope: 'staff' })), []);
  });
  await t.test('a list holding its request lock completes before a queued membership revocation', async () => {
    const person = await runtime.seed();
    const filing = await newRequest(person);
    const paused = pauseAfterRequestLock(() => runtime.listFilingRequests(person.headers));
    try {
      const pid = await paused.locked;
      const revocation = runtime.observe(() => changeMembership(person, filing));
      await blocked(revocation, pid);
      paused.release();
      assert.deepEqual(ids(await outcome(paused.operation, true)), [filing.filingRequest.id]);
      await outcome(revocation, true);
    } finally { paused.release(); }
    assert.equal(paused.observed(), true);
    assert.deepEqual(ids(await runtime.listFilingRequests(person.headers)), []);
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
      const listing = runtime.observe(() => runtime.listFilingRequests(person.headers, { scope: 'staff' }));
      await blocked(listing, connection.processID);
      await connection.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [person.userId]);
      await connection.query('COMMIT');
      await outcome(listing, false, 403, 'FILING_REQUEST_ACCESS_DENIED');
    } finally { try { await connection.query('ROLLBACK'); } finally { connection.release(); } }
  });
  await t.test('staff listing holds eligibility until a queued suspension completes', async () => {
    const person = await newStaff();
    const filing = await newRequest();
    await assign(filing, person);
    const paused = pauseAfterRequestLock(() => runtime.listFilingRequests(person.headers, { scope: 'staff' }));
    try {
      const pid = await paused.locked;
      const suspension = runtime.observe(() => suspend(person));
      await blocked(suspension, pid);
      paused.release();
      assert.deepEqual(ids(await outcome(paused.operation, true)), [filing.filingRequest.id]);
      await outcome(suspension, true);
    } finally { paused.release(); }
    await denied(() => runtime.listFilingRequests(person.headers, { scope: 'staff' }), 403);
  });
  await t.test('native session revocation denies list and refreshed workspace access', async () => {
    for (const method of ['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
      const person = await runtime.seed();
      const filing = await newRequest(person);
      assert.equal((await runtime.native(method, person)).status, 200);
      await denied(() => runtime.listFilingRequests(person.headers), 401);
      await denied(() => workspace(person, filing), 401);
    }
  });
  await t.test('native deletion waits for an authorized list and denies the next read', async () => {
    for (const method of ['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
      const person = await runtime.seed();
      const filing = await newRequest(person);
      const paused = pauseAfterRequestLock(() => runtime.listFilingRequests(person.headers));
      try {
        const readerPid = await paused.locked;
        const revocation = runtime.observe(() => runtime.native(method, person));
        await blocked(revocation, readerPid);
        paused.release();
        assert.deepEqual(ids(await outcome(paused.operation, true)), [filing.filingRequest.id]);
        assert.equal((await outcome(revocation, true)).status, 200);
      } finally { paused.release(); }
      await denied(() => runtime.listFilingRequests(person.headers), 401);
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
        listing = runtime.observe(() => runtime.listFilingRequests(person.headers));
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
      const listing = runtime.observe(() => runtime.listFilingRequests(person.headers));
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
    const listing = runtime.observe(() => runtime.listFilingRequests(person.headers), async (details, run) => {
      const result = await run();
      if (/"filing_request"/i.test(details.sql) && /\bfor share\b/i.test(details.sql)) locked = true;
      else if (locked && !paused && /"filing_request"/i.test(details.sql) && /^\s*select\b/i.test(details.sql)) {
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
      await gate.connection.query(`UPDATE filing_request_client_access SET revision=revision+1,
        revoked_at=clock_timestamp(),revoked_by_user_id=$3,revocation_reason='Synthetic workspace revoke'
        WHERE filing_request_id=$1 AND user_id=$2`, [filing.filingRequest.id, person.userId, founder.userId]);
      await gate.release();
      await outcome(reading, false, 403, 'FILING_REQUEST_ACCESS_DENIED');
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
      await outcome(reading, false, 403, 'FILING_REQUEST_ACCESS_DENIED');
    } finally { try { await connection.query('ROLLBACK'); } finally { connection.release(); } }
  });
});
