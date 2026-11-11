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
