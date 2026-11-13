import { buildGeneralSupportGrantStatements, generalSupportRuntimeTables } from '../../scripts/general-support-permissions.mjs';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { createGeneralSupportFixture } from './general-support-fixture.mjs';
import { createGeneralSupportRuntime } from './general-support-runtime.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import test, { describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { URL, fileURLToPath } from 'node:url';

describe('Signed-in', () => {
  const require = createRequire(new URL('../../package.json', import.meta.url));
  const { Pool } = require('pg');
  const { APIError } = require('better-auth/api');
  const { sql } = require('drizzle-orm');
  const { Headers, Request } = globalThis;
  const role = 'fixture_general_support_runtime';

  test('general tickets use current native sessions and independent scoped access', { timeout: 180000 }, async t => {
    const fixture = await createGeneralSupportFixture(), owner = fixture.pool;
    let pool, runtime;
    t.after(async () => {
      runtime?.close();
      try { if (pool) await pool.end(); }
      finally { await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); }
    });
    t.diagnostic(`Owned Unix-socket fixture ${fixture.directory}; no app target, environment files or mail`);
    await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    for (const statement of buildNeonRuntimeGrantStatements(role, { staffWorkspace: true })) await owner.query(statement);
    await owner.query(`GRANT SELECT ON public.staff_workspace_membership TO ${role}`);
    for (const statement of buildGeneralSupportGrantStatements(role)) await owner.query(statement);
    await owner.query(`CREATE TABLE fixture_guest_proof(id uuid PRIMARY KEY,ticket_id uuid NOT NULL,
    guest_id uuid NOT NULL,email text NOT NULL,live boolean NOT NULL DEFAULT true,
    expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '1 hour')`);
    await owner.query(`GRANT SELECT,UPDATE(live) ON fixture_guest_proof TO ${role}`);
    pool = new Pool({ ...owner.options, user: role, max: 4, application_name: 'general_support_fixture' });
    runtime = await createGeneralSupportRuntime(pool, { fixtureOwnerPool: owner });
    const rawServices = runtime.createGeneralSupportServices();
    const identities = new WeakMap(), staffKinds = new WeakMap();
    // Existing scenario commands derive their viewer/version inputs from their
    // synthetic actors. Dedicated raw-service cases below exercise missing/forged
    // browser bindings; this helper supplies no production identity authority.
    const commands = source => new Proxy(source, { get(target, key) {
      const method = target[key];
      if (typeof method !== 'function') return method;
      return (headers, input) => {
        const writes = ['createTicket', 'replyAsRequester', 'replyAsStaff', 'assignTicket', 'resolveTicket', 'reopenTicket', 'setAccess'];
        const staffWrites = ['replyAsStaff', 'assignTicket', 'resolveTicket', 'setAccess'];
        return method(headers, { ...(writes.includes(key) ? { expectedViewerUserId: identities.get(headers) } : {}),
          ...(staffWrites.includes(key) ? { membershipRevision: 1 } : {}),
          ...(key === 'assignTicket' ? { targetMembershipRevision: 1 } : {}), ...input });
      };
    } });
    const services = commands(rawServices);
    const workspaceServices = runtime.createStaffWorkspaceServices();
    const denyGuest = () => { throw new APIError('FORBIDDEN', { code: 'FIXTURE_GUEST_DENIED' }); };
    const guestProvider = {
      async resolve(headers) {
        const id = headers.get('x-fixture-proof');
        if (!id || !/^[a-f0-9-]{36}$/.test(id)) denyGuest();
        const row = (await pool.query('SELECT id,ticket_id,guest_id FROM fixture_guest_proof WHERE id=$1', [id])).rows[0];
        if (!row) denyGuest();
        return { ticketId: row.ticket_id, guestId: row.guest_id, proofId: row.id };
      },
      async recheck(transaction, binding) {
        const locked = await transaction.execute(sql`SELECT id FROM fixture_guest_proof
        WHERE id=${binding.proofId} AND ticket_id=${binding.ticketId} AND guest_id=${binding.guestId} FOR SHARE`);
        if (!locked.rows.length) denyGuest();
        // Evaluate time after the lock wait, never in the SELECT taking the lock.
        const current = await transaction.execute(sql`SELECT email FROM fixture_guest_proof
        WHERE id=${binding.proofId} AND ticket_id=${binding.ticketId} AND guest_id=${binding.guestId}
          AND live AND expires_at>clock_timestamp()`);
        if (!current.rows[0]) denyGuest();
        return { email: current.rows[0].email };
      },
    };
    const guests = commands(runtime.createGeneralSupportServices({ guestProof: guestProvider }));
    async function person({ kind, legacy = false, verified = true, ready = true, workspaceOnly = false } = {}) {
      const value = await runtime.seed({ emailVerified: verified });
      identities.set(value.headers, value.userId); staffKinds.set(value.headers, kind);
      if (kind || workspaceOnly) await owner.query(`INSERT INTO staff_workspace_membership(user_id,state,role) VALUES($1,'active',$2)`,
        [value.userId, kind === 'founder' ? 'admin' : 'staff']);
      if (kind === 'staff') await owner.query(`INSERT INTO general_support_staff_access(user_id,status,membership_revision) VALUES($1,'active',1)`, [value.userId]);
      if (kind === 'founder') await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
      revision,staff_status,can_handle_support,can_manage_support)
      VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
      if (legacy) await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support) VALUES($1,'active',true,true)`, [value.userId]);
      if (ready) {
        const authenticatorVersion = randomUUID(), recoveryVersion = randomUUID();
        await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
        recovery_codes_acknowledged_version=$3 WHERE id=$1`, [value.userId, authenticatorVersion, recoveryVersion]);
        await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
        VALUES($1,$2,'SYNTHETIC_UNUSED_FACTOR','SYNTHETIC_UNUSED_CODES',true)`, [randomUUID(), value.userId]);
        await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
        factor_authenticator_version=$2 WHERE id=$1`, [value.sessionId, authenticatorVersion]);
      }
      return value;
    }
    const founder = await person({ kind: 'founder' }), staff = await person({ kind: 'staff' });
    const colleague = await person({ kind: 'staff' }), customer = await person(), stranger = await person();
    const legacy = await person({ legacy: true });
    async function denied(work, status, code) {
      await assert.rejects(work, error => {
        assert.equal(error.statusCode, status, error.stack);
        if (code) assert.equal(error.body.code, code);
        return true;
      });
    }
    const create = (person = customer, fields = {}) => services.createTicket(person.headers,
      { subject: 'Synthetic account question', body: 'Synthetic initial public message', requestId: randomUUID(), ...fields });
    const read = (ticketId, person = customer) => services[staffKinds.get(person.headers) ? 'readStaffTicket' : 'readTicket'](person.headers, { ticketId });
    const staffReply = (ticketId, person = staff, fields = {}) => services.replyAsStaff(person.headers,
      { ticketId, requestId: randomUUID(), staffRevision: 1, body: 'Synthetic staff reply', ...fields });
    const state = async id => (await owner.query(`SELECT revision,status,last_message_number,assignee_user_id,
    (SELECT count(*)::int FROM general_support_message WHERE ticket_id=$1) AS messages,
    (SELECT count(*)::int FROM general_support_event WHERE ticket_id=$1) AS events
    FROM general_support_ticket WHERE id=$1`, [id])).rows[0];
    async function assign(ticketId, actor = staff, target = actor, fields = {}) {
      return services.assignTicket(actor.headers, { ticketId, requestId: randomUUID(), expectedRevision: (await state(ticketId)).revision,
        staffRevision: 1, targetUserId: target.userId, targetStaffRevision: 1, ...fields });
    }
    async function resolve(ticketId, actor = staff, fields = {}) {
      return services.resolveTicket(actor.headers, { ticketId, requestId: randomUUID(), staffRevision: 1,
        expectedRevision: (await state(ticketId)).revision, ...fields });
    }
    async function proof({ email = 'synthetic-guest@example.invalid' } = {}) {
      const id = randomUUID(), ticketId = randomUUID(), guestId = randomUUID();
      await owner.query('INSERT INTO fixture_guest_proof(id,ticket_id,guest_id,email) VALUES($1,$2,$3,$4)', [id, ticketId, guestId, email]);
      return { id, ticketId, guestId, headers: new Headers({ 'x-fixture-proof': id }) };
    }
    async function waitBlocked(operation, blockerPid) {
      const deadline = Date.now() + 4500;
      while (Date.now() < deadline) {
        for (const pid of operation.pids) {
          if (pid !== blockerPid && (await owner.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [blockerPid, pid])).rows[0].blocked) return pid;
        }
        await delay(10);
      }
      assert.fail('Expected independent PostgreSQL lock wait was not observed');
    }
    async function gateTicket(ticketId) {
      const client = await owner.connect();
      await client.query('BEGIN');
      await client.query('SELECT id FROM general_support_ticket WHERE id=$1 FOR UPDATE', [ticketId]);
      let released = false;
      return { pid: client.processID, async release() {
        if (released) return; released = true;
        try { await client.query('COMMIT'); } finally { client.release(); }
      } };
    }
    async function outcome(operation, ok, status) {
      const result = await operation.done;
      assert.equal(result.ok, ok, result.error?.stack);
      if (!ok) assert.equal(result.error.statusCode, status, result.error.stack);
      return result;
    }

    await t.test('restricted runtime cannot promote Workspace Admins, rewrite ownership/history or change schema', async () => {
      const flags = (await pool.query('SELECT rolsuper,rolcreatedb,rolcreaterole,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0];
      assert.deepEqual(flags, { rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolbypassrls: false });
      for (const statement of [
        "UPDATE staff_workspace_membership SET role='admin' WHERE false",
        'UPDATE general_support_staff_access SET user_id=user_id WHERE false',
        'UPDATE general_support_staff_access SET created_at=created_at WHERE false',
        'UPDATE general_support_ticket SET requester_email=requester_email WHERE false',
        'UPDATE general_support_ticket SET requester_user_id=requester_user_id WHERE false',
        'UPDATE general_support_message SET body=body WHERE false',
        'UPDATE general_support_event SET revision=revision WHERE false',
        'DELETE FROM general_support_ticket WHERE false', 'DELETE FROM general_support_event WHERE false',
        'CREATE TABLE forbidden_general_support_table(id integer)',
      ]) await assert.rejects(() => pool.query(statement), error => error.code === '42501');
    });
    await t.test('effective general privileges match the column profile without blanket updates or deletion', async () => {
      for (const table of generalSupportRuntimeTables) {
        const relation = `public.${table.table}`;
        const rows = (await pool.query(`SELECT a.attname AS name,
        has_column_privilege(current_user,c.oid,a.attnum,'SELECT') AS read,
        has_column_privilege(current_user,c.oid,a.attnum,'INSERT') AS insert,
        has_column_privilege(current_user,c.oid,a.attnum,'UPDATE') AS update
        FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
        WHERE c.oid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped`, [relation])).rows;
        for (const row of rows) assert.deepEqual(row, { name: row.name, read: true,
          insert: table.insert === true || table.insert.includes(row.name), update: table.update.includes(row.name) });
        const rights = (await pool.query(`SELECT has_table_privilege(current_user,$1,'UPDATE') AS broad_update,
        has_table_privilege(current_user,$1,'DELETE') AS delete,
        has_table_privilege(current_user,$1,'TRUNCATE') AS truncate,
        has_table_privilege(current_user,$1,'TRIGGER') AS trigger`, [relation])).rows[0];
        assert.deepEqual(rights, { broad_update: false, delete: false, truncate: false, trigger: false });
      }
      for (const invalid of ['', 'x;DROP ROLE owner', 'UPPER', null]) assert.throws(() => buildGeneralSupportGrantStatements(invalid));
    });
    await t.test('verified current requester creates one message and truthful event atomically', async () => {
      const result = await create();
      assert.equal(result.message.number, '1'); assert.equal(result.revision, 1);
      assert.deepEqual(await state(result.ticketId), { revision: 1, status: 'open', last_message_number: '1',
        assignee_user_id: null, messages: 1, events: 1 });
      const event = (await owner.query('SELECT * FROM general_support_event WHERE ticket_id=$1', [result.ticketId])).rows[0];
      assert.equal(event.actor_user_id, customer.userId); assert.equal(event.actor_session_id, customer.sessionId);
      assert.equal(event.actor_guest_id, null); assert.equal(event.action, 'ticket.created');
      const serialized = JSON.stringify(await read(result.ticketId));
      for (const secret of [customer.token, 'requesterEmail', 'actorProofId', 'actorSessionId', 'taxFilingCaseId']) assert.ok(!serialized.includes(secret));
    });
    await t.test('creation retries and concurrent retries produce one identical receipt', async () => {
      const input = { subject: ' Retry ', body: ' First\r\nmessage ', requestId: randomUUID() };
      const [a, b] = await Promise.all([services.createTicket(customer.headers, input), services.createTicket(customer.headers, input)]);
      assert.deepEqual(a, b);
      assert.deepEqual(await services.createTicket(customer.headers, { ...input, subject: 'Retry', body: 'First\nmessage' }), a);
      await denied(() => services.createTicket(customer.headers, { ...input, body: 'Changed' }), 409, 'REQUEST_KEY_REUSED');
      assert.equal((await state(a.ticketId)).events, 1);
    });
    await t.test('requester isolation and legacy case/founder powers grant no general inbox access', async () => {
      const ticket = await create();
      await denied(() => read(ticket.ticketId, stranger), 403);
      await denied(() => read(randomUUID(), stranger), 403, 'GENERAL_SUPPORT_ACCESS_DENIED');
      await denied(() => services.listStaffTickets(customer.headers, {}), 403);
      await denied(() => services.listStaffTickets(legacy.headers, {}), 403);
      await denied(() => staffReply(ticket.ticketId, legacy), 403);
      await denied(() => assign(ticket.ticketId, legacy), 403);
      await denied(() => runtime.assertCurrentSupportStaff(staff.headers), 403);
      assert.equal((await services.listOwnTickets(stranger.headers, {})).tickets.length, 0);
    });
    await t.test('missing, unverified, recovery-restricted and incomplete sessions fail closed', async () => {
      const ticket = await create();
      await denied(() => services.readTicket(new Headers(), { ticketId: ticket.ticketId }), 401);
      const unverified = await person({ verified: false });
      await denied(() => create(unverified), 403);
      const incomplete = await person({ ready: false });
      await denied(() => create(incomplete), 403);
      const recovered = await person();
      await owner.query(`UPDATE session SET factor_method='recovery-code',factor_recovery_codes_version=(SELECT recovery_codes_version FROM "user" WHERE id=$2) WHERE id=$1`, [recovered.sessionId, recovered.userId]);
      await denied(() => create(recovered), 403, 'RECOVERY_SESSION_RESTRICTED');
    });
    await t.test('all approved general staff view and reply without assignment; names are bounded candidates', async () => {
      const ticket = await create();
      for (const person of [founder, staff, colleague]) {
        assert.ok((await services.listStaffTickets(person.headers, {})).tickets.some(row => row.id === ticket.ticketId));
        const view = await read(ticket.ticketId, person);
        assert.equal(view.permissions.assign, true); assert.equal(view.permissions.staffRevision, 1);
        await staffReply(ticket.ticketId, person);
      }
      const candidates = await services.listAssignableStaff(staff.headers, { limit: 1 });
      assert.equal(candidates.staff.length, 1); assert.equal(typeof candidates.staff[0].fullName, 'string');
      assert.ok(candidates.nextAfterUserId);
      assert.equal((await state(ticket.ticketId)).status, 'open');
    });
    await t.test('staff assign themselves and reassign; only assignee or founder resolves', async () => {
      const ticket = await create();
      await denied(() => resolve(ticket.ticketId, staff), 403);
      await assign(ticket.ticketId, staff);
      await denied(() => resolve(ticket.ticketId, colleague), 403);
      await assign(ticket.ticketId, colleague, colleague);
      await denied(() => resolve(ticket.ticketId, staff), 403);
      const resolved = await resolve(ticket.ticketId, colleague);
      assert.equal(resolved.action, 'ticket.resolved');
      assert.equal((await state(ticket.ticketId)).status, 'resolved');
      const another = await create();
      await resolve(another.ticketId, founder);
      assert.equal((await state(another.ticketId)).status, 'resolved');
    });
    await t.test('requester explicitly reopens; a reply never changes resolved status', async () => {
      const ticket = await create(); await resolve(ticket.ticketId, founder);
      await staffReply(ticket.ticketId);
      await services.replyAsRequester(customer.headers, { ticketId: ticket.ticketId, body: 'A response', requestId: randomUUID() });
      assert.equal((await state(ticket.ticketId)).status, 'resolved');
      const input = { ticketId: ticket.ticketId, requestId: randomUUID(), expectedRevision: (await state(ticket.ticketId)).revision };
      await denied(() => services.reopenTicket(staff.headers, input), 403);
      const reopened = await services.reopenTicket(customer.headers, input);
      assert.deepEqual(await services.reopenTicket(customer.headers, input), reopened);
      assert.equal((await state(ticket.ticketId)).status, 'open');
      const events = (await owner.query('SELECT action FROM general_support_event WHERE ticket_id=$1 ORDER BY revision', [ticket.ticketId])).rows.map(row => row.action);
      assert.ok(events.includes('ticket.resolved')); assert.equal(events.at(-1), 'ticket.reopened');
    });
    await t.test('reply retry authorization precedes receipt lookup and altered payload/action conflicts', async () => {
      const ticket = await create();
      const input = { ticketId: ticket.ticketId, body: ' Stable\r\nreply ', requestId: randomUUID(), staffRevision: 1 };
      const result = await services.replyAsStaff(staff.headers, input);
      assert.deepEqual(await services.replyAsStaff(staff.headers, { ...input, body: 'Stable\nreply' }), result);
      await denied(() => services.replyAsStaff(staff.headers, { ...input, body: 'Other' }), 409, 'REQUEST_KEY_REUSED');
      await denied(() => services.assignTicket(staff.headers, { ticketId: ticket.ticketId, requestId: input.requestId,
        expectedRevision: result.revision, staffRevision: 1, targetUserId: staff.userId, targetStaffRevision: 1 }), 409, 'REQUEST_KEY_REUSED');
      const temporary = await person({ kind: 'staff' });
      const command = { ...input, requestId: randomUUID() };
      await services.replyAsStaff(temporary.headers, command);
      await owner.query("UPDATE general_support_staff_access SET status='suspended',revision=2 WHERE user_id=$1", [temporary.userId]);
      await denied(() => services.replyAsStaff(temporary.headers, command), 403);
    });
    await t.test('concurrent replies append once and preserve exact bigint sequence numbers', async () => {
      const ticket = await create();
      await owner.query('UPDATE general_support_ticket SET last_message_number=$2 WHERE id=$1', [ticket.ticketId, '9007199254740992']);
      const input = { ticketId: ticket.ticketId, body: 'Exact sequence', requestId: randomUUID(), staffRevision: 1 };
      const results = await Promise.all([services.replyAsStaff(staff.headers, input), services.replyAsStaff(staff.headers, input)]);
      assert.deepEqual(results[0], results[1]); assert.equal(results[0].message.number, '9007199254740993');
      assert.equal((await state(ticket.ticketId)).messages, 2);
    });
    await t.test('assignment retries compare target and revision; stale writes cannot overwrite', async () => {
      const ticket = await create();
      const input = { ticketId: ticket.ticketId, requestId: randomUUID(), expectedRevision: 1,
        staffRevision: 1, targetUserId: staff.userId, targetStaffRevision: 1 };
      const result = await services.assignTicket(staff.headers, input);
      assert.deepEqual(await services.assignTicket(staff.headers, input), result);
      await denied(() => services.assignTicket(staff.headers, { ...input, targetUserId: colleague.userId }), 409);
      await denied(() => services.assignTicket(staff.headers, { ...input, requestId: randomUUID() }), 409);
      await denied(() => assign(ticket.ticketId, staff, legacy), 403);
      const retired = await person({ kind: 'staff' });
      await assign(ticket.ticketId, staff, retired);
      await owner.query('UPDATE general_support_staff_access SET revision=2 WHERE user_id=$1', [retired.userId]);
      await denied(() => resolve(ticket.ticketId, retired, { staffRevision: 2 }), 403);
      await assign(ticket.ticketId, staff, retired, { targetStaffRevision: 2 });
      await resolve(ticket.ticketId, retired, { staffRevision: 2 });
    });
    await t.test('bounded pagination never uses another requester cursor and message cursors stay exact', async () => {
      const a = await create(), foreign = await create(stranger);
      await denied(() => services.listOwnTickets(customer.headers, { afterId: foreign.ticketId }), 403);
      const first = await services.listOwnTickets(customer.headers, { limit: 1 });
      assert.equal(first.tickets.length, 1); assert.ok(first.nextAfterId);
      const next = await services.listOwnTickets(customer.headers, { afterId: first.nextAfterId, limit: 1 });
      assert.notEqual(next.tickets[0].id, first.tickets[0].id);
      await staffReply(a.ticketId); await staffReply(a.ticketId);
      const page = await services.readTicket(customer.headers, { ticketId: a.ticketId, limit: 2 });
      assert.equal(page.nextAfter, '2');
      assert.deepEqual((await services.readTicket(customer.headers, { ticketId: a.ticketId, after: '2' })).messages.map(row => row.number), ['3']);
      for (const input of [{ limit: 51 }, { limit: 0 }, { afterId: 'bad' }, { owner: customer.userId }]) {
        await denied(() => services.listStaffTickets(staff.headers, input), 400);
      }
    });
    await t.test('forged principals, unsupported files, malformed text and excessive bytes are rejected', async () => {
      const ticket = await create();
      for (const extra of [{ actorUserId: founder.userId }, { verified: true }, { attachments: [] }, { email: 'forged@example.invalid' }]) {
        await denied(() => create(customer, extra), 400);
      }
      for (const body of ['', ' \t\n', 'é'.repeat(16385), '\u0000', '\ud800']) await denied(() => staffReply(ticket.ticketId, staff, { body }), 400);
      await denied(() => services.readTicket(staff.headers, { ticketId: ticket.ticketId, after: '9223372036854775808' }), 400);
    });
    await t.test('failed audit insert rolls back ticket counter and message together', async () => {
      const ticket = await create(), before = await state(ticket.ticketId);
      await owner.query(`REVOKE INSERT ON general_support_event FROM ${role}`);
      try { await denied(() => staffReply(ticket.ticketId), 503); }
      finally { await owner.query(`GRANT INSERT ON general_support_event TO ${role}`); }
      assert.deepEqual(await state(ticket.ticketId), before);
    });
    await t.test('default guest entry stays closed; injected proof opens exactly one ticket', async () => {
      const guest = await proof(), input = { subject: 'Guest support', body: 'Synthetic guest question', requestId: randomUUID() };
      await denied(() => services.createGuestTicket(guest.headers, input), 403);
      const result = await guests.createGuestTicket(guest.headers, input);
      assert.equal(result.ticketId, guest.ticketId);
      assert.deepEqual(await guests.createGuestTicket(guest.headers, input), result);
      await denied(() => services.readGuestTicket(guest.headers, { ticketId: guest.ticketId }), 403);
      await denied(() => services.replyAsGuest(guest.headers, { ticketId: guest.ticketId, body: 'No issuer', requestId: randomUUID() }), 403);
      await denied(() => services.reopenGuestTicket(guest.headers, { ticketId: guest.ticketId, expectedRevision: 1, requestId: randomUUID() }), 403);
      await denied(() => guests.createGuestTicket(guest.headers, { ...input, requestId: randomUUID() }), 409);
      await denied(() => guests.createGuestTicket(guest.headers, { ...input, verified: true }), 400);
      const view = await guests.readGuestTicket(guest.headers, { ticketId: guest.ticketId });
      assert.equal(view.permissions.requester, true); assert.equal(view.permissions.assign, false);
      const other = await proof(); await guests.createGuestTicket(other.headers, { ...input, requestId: randomUUID() });
      await denied(() => guests.readGuestTicket(guest.headers, { ticketId: other.ticketId }), 403);
      await denied(() => read(guest.ticketId), 403);
      const row = (await owner.query('SELECT * FROM general_support_event WHERE ticket_id=$1', [guest.ticketId])).rows[0];
      assert.equal(row.actor_kind, 'guest'); assert.equal(row.actor_guest_id, guest.guestId); assert.equal(row.actor_proof_id, guest.id);
      assert.equal(row.actor_user_id, null); assert.equal(row.actor_session_id, null);
    });
    await t.test('guest reply/reopen use current proof; matching account email grants no ownership', async () => {
      const email = (await owner.query('SELECT email FROM "user" WHERE id=$1', [customer.userId])).rows[0].email;
      const guest = await proof({ email });
      await guests.createGuestTicket(guest.headers, { subject: 'Guest history', body: 'Initial', requestId: randomUUID() });
      await denied(() => read(guest.ticketId), 403);
      assert.ok(!(await services.listOwnTickets(customer.headers, {})).tickets.some(ticket => ticket.id === guest.ticketId));
      await guests.replyAsGuest(guest.headers, { ticketId: guest.ticketId, body: 'Guest followup', requestId: randomUUID() });
      await resolve(guest.ticketId, founder);
      const input = { ticketId: guest.ticketId, expectedRevision: (await state(guest.ticketId)).revision, requestId: randomUUID() };
      await guests.reopenGuestTicket(guest.headers, input);
      assert.equal((await state(guest.ticketId)).status, 'open');
      await owner.query('UPDATE fixture_guest_proof SET live=false WHERE id=$1', [guest.id]);
      await denied(() => guests.reopenGuestTicket(guest.headers, input), 403);
      await denied(() => guests.readGuestTicket(guest.headers, { ticketId: guest.ticketId }), 403);
    });
    await t.test('actual Workspace admission projects only current module capabilities and sole Admin authority', async () => {
      const ordinary = await runtime.readWorkspaceAdmission(staff.headers);
      assert.equal(ordinary.membership.role, 'staff');
      assert.equal(ordinary.capabilities.generalSupport, true);
      assert.equal(ordinary.capabilities.manageGeneralSupport, false);
      assert.equal(ordinary.capabilities.caseConversations, false);
      const admin = await runtime.readWorkspaceAdmission(founder.headers);
      assert.equal(admin.membership.role, 'admin');
      assert.equal(admin.capabilities.generalSupport, true);
      assert.equal(admin.capabilities.manageGeneralSupport, true);
      assert.equal(admin.sessionPolicy.policy, 'admin');
      assert.equal((await owner.query('SELECT * FROM general_support_staff_access WHERE user_id=$1', [founder.userId])).rowCount, 0);
      const unenrolled = await person({ workspaceOnly: true });
      const admission = await runtime.readWorkspaceAdmission(unenrolled.headers);
      assert.equal(admission.capabilities.generalSupport, false);
      await denied(() => services.listStaffTickets(unenrolled.headers, {}), 403);
      const forgedAdmin = await person({ workspaceOnly: true });
      await owner.query("UPDATE staff_workspace_membership SET role='admin' WHERE user_id=$1", [forgedAdmin.userId]);
      await denied(() => runtime.readWorkspaceAdmission(forgedAdmin.headers), 403);
      await denied(() => services.listStaffTickets(forgedAdmin.headers, {}), 403);
    });
    await t.test('only a current Admin approves ordinary Staff with atomic typed retry history', async () => {
      const target = await person({ workspaceOnly: true });
      const input = { targetUserId: target.userId, targetMembershipRevision: 1, expectedRevision: 0,
        approved: true, requestId: randomUUID(), staffRevision: 1 };
      await denied(() => services.setAccess(staff.headers, input), 403);
      const saved = await services.setAccess(founder.headers, input);
      assert.equal(saved.action, 'staff.approved'); assert.equal(saved.revision, 1);
      assert.equal(saved.viewerUserId, founder.userId); assert.equal(saved.viewerSessionId, founder.sessionId);
      assert.deepEqual(await services.setAccess(founder.headers, input), saved);
      await denied(() => services.setAccess(founder.headers, { ...input, approved: false }), 409, 'REQUEST_KEY_REUSED');
      assert.equal((await runtime.readWorkspaceAdmission(target.headers)).capabilities.generalSupport, true);
      const event = (await owner.query('SELECT * FROM general_support_event WHERE id=$1', [saved.eventId])).rows[0];
      assert.equal(event.ticket_id, null); assert.equal(event.actor_kind, 'user');
      assert.equal(event.actor_user_id, founder.userId); assert.equal(event.target_membership_revision, 1);
      assert.equal(event.previous_revision, 0); assert.equal(event.target_staff_revision, 1);
      await denied(() => services.setAccess(founder.headers, { ...input, requestId: randomUUID(), targetUserId: founder.userId }), 403);
      const revoke = await services.setAccess(founder.headers, { ...input, expectedRevision: 1, approved: false, requestId: randomUUID() });
      assert.equal(revoke.action, 'staff.revoked'); assert.equal(revoke.revision, 2);
      assert.equal((await runtime.readWorkspaceAdmission(target.headers)).capabilities.generalSupport, false);
      await denied(() => services.listStaffTickets(target.headers, {}), 403);
    });
    await t.test('membership revocation and reinvitation cannot revive old approval or assignment generations', async () => {
      const target = await person({ kind: 'staff' }), ticket = await create();
      await assign(ticket.ticketId, staff, target);
      const own = await create(target);
      await workspaceServices.revokeStaff(founder.headers, { targetUserId: target.userId, expectedRevision: 1,
        requestId: randomUUID(), reason: 'Synthetic general-support removal acceptance' });
      await denied(() => services.listStaffTickets(target.headers, {}), 403);
      await denied(() => services.readStaffTicket(target.headers, { ticketId: ticket.ticketId }), 403);
      assert.equal((await services.readTicket(target.headers, { ticketId: own.ticketId })).permissions.requester, true);
      // Re-enrollment is a fixture writer; no invitation/email ceremony is claimed.
      await owner.query("UPDATE staff_workspace_membership SET state='active',revision=3 WHERE user_id=$1", [target.userId]);
      assert.equal((await runtime.readWorkspaceAdmission(target.headers)).capabilities.generalSupport, false);
      await denied(() => services.listStaffTickets(target.headers, {}), 403);
      await services.setAccess(founder.headers, { targetUserId: target.userId, targetMembershipRevision: 3,
        expectedRevision: 1, approved: true, requestId: randomUUID(), staffRevision: 1 });
      assert.equal((await runtime.readWorkspaceAdmission(target.headers)).capabilities.generalSupport, true);
      await denied(() => resolve(ticket.ticketId, target, { staffRevision: 2, membershipRevision: 3 }), 403);
      await assign(ticket.ticketId, staff, target, { targetStaffRevision: 2, targetMembershipRevision: 3 });
      await resolve(ticket.ticketId, target, { staffRevision: 2, membershipRevision: 3 });
    });
    await t.test('raw mutation viewer bindings fail before any write and every operation returns its actual viewer', async () => {
      const ticket = await create(), before = await state(ticket.ticketId);
      await denied(() => rawServices.createTicket(customer.headers, { subject: 'Missing viewer', body: 'Text', requestId: randomUUID() }), 400);
      await denied(() => rawServices.replyAsStaff(staff.headers, { ticketId: ticket.ticketId, body: 'Forged viewer',
        requestId: randomUUID(), staffRevision: 1, membershipRevision: 1, expectedViewerUserId: stranger.userId }), 403);
      await denied(() => rawServices.replyAsStaff(staff.headers, { ticketId: ticket.ticketId, body: 'Missing generation',
        requestId: randomUUID(), staffRevision: 1, expectedViewerUserId: staff.userId }), 400);
      assert.deepEqual(await state(ticket.ticketId), before);
      for (const result of [await services.listOwnTickets(customer.headers, {}), await services.readTicket(customer.headers, { ticketId: ticket.ticketId })]) {
        assert.equal(result.viewerUserId, customer.userId); assert.equal(result.viewerSessionId, customer.sessionId);
      }
      for (const result of [await services.listStaffTickets(staff.headers, {}), await services.readStaffTicket(staff.headers, { ticketId: ticket.ticketId }),
        await services.listAssignableStaff(staff.headers, {}), await services.listAccess(founder.headers, {})]) {
        assert.ok(result.viewerUserId === staff.userId || result.viewerUserId === founder.userId);
        assert.ok(result.viewerSessionId === staff.sessionId || result.viewerSessionId === founder.sessionId);
      }
      await denied(() => services.readTicket(staff.headers, { ticketId: ticket.ticketId }), 403);
    });
    await t.test('persisted contribution roles distinguish an Admin requester from their staff reply', async () => {
      const ticket = await create(founder);
      assert.equal(ticket.message.author.role, 'requester'); assert.equal(typeof ticket.message.author.fullName, 'string');
      const reply = await staffReply(ticket.ticketId, founder);
      assert.equal(reply.message.author.role, 'admin');
      await services.replyAsRequester(founder.headers, { ticketId: ticket.ticketId, body: 'Requester contribution', requestId: randomUUID() });
      const view = await services.readTicket(founder.headers, { ticketId: ticket.ticketId });
      assert.deepEqual(view.messages.map(message => message.author.role), ['requester', 'admin', 'requester']);
      await assign(ticket.ticketId, staff, founder);
      const assigned = await services.readStaffTicket(staff.headers, { ticketId: ticket.ticketId });
      assert.equal(assigned.ticket.assignee.role, 'admin'); assert.equal(typeof assigned.ticket.assignee.fullName, 'string');
      assert.equal(assigned.ticket.requester.role, 'requester'); assert.equal(typeof assigned.ticket.requester.fullName, 'string');
    });
    await t.test('oversized retained account names remain null across ticket, author and staff projections', async () => {
      const named = await person({ kind: 'staff' }), ticket = await create(named);
      await owner.query('UPDATE "user" SET name=$2 WHERE id=$1', [named.userId, 'x'.repeat(4097)]);
      await assign(ticket.ticketId, staff, named);
      const view = await services.readStaffTicket(staff.headers, { ticketId: ticket.ticketId });
      assert.equal(view.ticket.requester.fullName, null);
      assert.equal(view.ticket.assignee.fullName, null);
      assert.equal(view.messages[0].author.fullName, null);
      assert.equal((await services.listStaffTickets(staff.headers, { limit: 50 })).tickets
        .find(row => row.id === ticket.ticketId)?.requester.fullName, null);
      const after = (await services.listAssignableStaff(staff.headers, { limit: 50 })).staff.find(row => row.userId === named.userId);
      assert.ok(after); assert.equal(after.fullName, null);
      const access = (await services.listAccess(founder.headers, { limit: 50 })).members.find(row => row.userId === named.userId);
      assert.ok(access); assert.equal(access.fullName, null);
      await owner.query('UPDATE "user" SET name=$2 WHERE id=$1', [named.userId, 'x'.repeat(4096)]);
      assert.equal((await services.readStaffTicket(staff.headers, { ticketId: ticket.ticketId })).messages[0].author.fullName.length, 4096);
    });
    await t.test('current Admin keeps thirty-minute idle selection while general-only Staff uses five minutes', async () => {
      const temporary = await person({ kind: 'founder' });
      await owner.query(`WITH clock AS MATERIALIZED(SELECT clock_timestamp() AS now)
      UPDATE sign_in_policy p SET signed_in_at=clock.now-interval '1 hour',absolute_expires_at=clock.now+interval '6 hours',
        last_activity_at=clock.now-interval '10 minutes' FROM clock,session_reference r
      WHERE r.sign_in_id=p.sign_in_id AND r.native_session_id=$1`, [temporary.sessionId]);
      assert.equal((await services.listStaffTickets(temporary.headers, {})).staff.role, 'admin');
      assert.equal((await runtime.readWorkspaceAdmission(temporary.headers)).sessionPolicy.policy, 'admin');
    });
    await t.test('access-event failure rolls back approval and bounded HTTP routes preserve viewer privacy', async () => {
      const target = await person({ workspaceOnly: true });
      const beforeTickets = (await owner.query('SELECT count(*)::int AS count FROM general_support_ticket')).rows[0].count;
      await owner.query(`REVOKE INSERT ON general_support_event FROM ${role}`);
      try {
        await denied(() => services.setAccess(founder.headers, { targetUserId: target.userId, targetMembershipRevision: 1,
          expectedRevision: 0, approved: true, requestId: randomUUID(), staffRevision: 1 }), 503);
        await denied(() => create(), 503);
      }
      finally { await owner.query(`GRANT INSERT ON general_support_event TO ${role}`); }
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM general_support_ticket')).rows[0].count, beforeTickets);
      assert.equal((await owner.query('SELECT * FROM general_support_staff_access WHERE user_id=$1', [target.userId])).rowCount, 0);
      const origin = runtime.caseRequestOrigin, handle = runtime.createGeneralSupportRequestHandler({ origin, services: rawServices });
      const headers = new Headers(customer.headers); headers.set('host', new URL(origin).host);
      headers.set('origin', origin); headers.set('content-type', 'application/json'); headers.set('sec-fetch-site', 'same-origin');
      const request = (operation, input, extra = {}) => new Request(`${origin}/api/general-support`, { method: 'POST', headers,
        body: JSON.stringify({ operation, input, ...extra }) });
      const response = await handle(request('create', { subject: 'HTTP source', body: 'Synthetic account message',
        requestId: randomUUID(), expectedViewerUserId: customer.userId }));
      assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'private, no-store');
      const value = (await response.json()).data;
      assert.equal(value.viewerUserId, customer.userId); assert.equal(value.viewerSessionId, customer.sessionId);
      assert.equal(value.message.author.role, 'requester');
      assert.equal((await handle(request('createGuest', {}))).status, 400);
      assert.equal((await handle(request('listOwn', {}, { actorUserId: founder.userId }))).status, 400);
    });
    await t.test('queued reassignment defeats old assignee resolution after actual ticket-lock wait', async () => {
      const ticket = await create(); await assign(ticket.ticketId);
      const current = (await state(ticket.ticketId)).revision;
      const gate = await gateTicket(ticket.ticketId);
      try {
        const assignment = runtime.observe(() => assign(ticket.ticketId, colleague, colleague, { expectedRevision: current }));
        const assignPid = await waitBlocked(assignment, gate.pid);
        const resolution = runtime.observe(() => services.resolveTicket(staff.headers, { ticketId: ticket.ticketId,
          expectedRevision: current, staffRevision: 1, requestId: randomUUID() }));
        await waitBlocked(resolution, assignPid); await gate.release();
        await outcome(assignment, true); await outcome(resolution, false, 403);
      } finally { await gate.release(); }
      assert.equal((await state(ticket.ticketId)).status, 'open');
    });
    await t.test('native revocation committed first prevents a previously successful reply retry', async () => {
      const temporary = await person({ kind: 'staff' }), ticket = await create();
      const input = { ticketId: ticket.ticketId, staffRevision: 1, body: 'Retained reply', requestId: randomUUID() };
      await services.replyAsStaff(temporary.headers, input);
      assert.equal((await runtime.native('sign-out', temporary)).status, 200);
      await denied(() => services.replyAsStaff(temporary.headers, input), 401);
    });
    await t.test('queued native sign-out wins before a reply acquires the actor user lock', async () => {
      const temporary = await person({ kind: 'staff' }), ticket = await create();
      const before = await state(ticket.ticketId), connection = await owner.connect();
      let logout, reply;
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [temporary.userId]);
        // The maintained native logout queues first. Observed blockers, rather
        // than a timed delay, establish that the later resource read is behind it.
        logout = runtime.observe(() => runtime.native('sign-out', temporary));
        const logoutPid = await waitBlocked(logout, connection.processID);
        reply = runtime.observe(() => staffReply(ticket.ticketId, temporary));
        await waitBlocked(reply, logoutPid);
        await connection.query('COMMIT');
        assert.equal((await outcome(logout, true)).value.status, 200);
        await outcome(reply, false, 401);
      } finally {
        try { await connection.query('ROLLBACK'); }
        finally {
          connection.release();
          await Promise.allSettled([logout?.done, reply?.done].filter(Boolean));
        }
      }
      assert.deepEqual(await state(ticket.ticketId), before);
    });
    await t.test('general-support suspension winning the user lock denies a queued staff reply', async () => {
      const temporary = await person({ kind: 'staff' }), ticket = await create();
      const before = await state(ticket.ticketId), connection = await owner.connect();
      let reply;
      try {
        await connection.query('BEGIN');
        // This fixture-only eligibility writer follows the required user -> staff
        // order. G1a exposes no staff approval or suspension administration API.
        await connection.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [temporary.userId]);
        await connection.query('SELECT user_id FROM general_support_staff_access WHERE user_id=$1 FOR UPDATE', [temporary.userId]);
        reply = runtime.observe(() => staffReply(ticket.ticketId, temporary));
        await waitBlocked(reply, connection.processID);
        await connection.query(`UPDATE general_support_staff_access SET status='suspended',revision=revision+1
        WHERE user_id=$1`, [temporary.userId]);
        await connection.query('COMMIT');
        await outcome(reply, false, 403);
      } finally {
        try { await connection.query('ROLLBACK'); }
        finally {
          connection.release();
          await Promise.allSettled([reply?.done].filter(Boolean));
        }
      }
      assert.deepEqual(await state(ticket.ticketId), before);
      await denied(() => read(ticket.ticketId, temporary), 403);
    });
    await t.test('real Workspace removal winning the user lock prevents a queued general reply', async () => {
      const target = await person({ kind: 'staff' }), ticket = await create();
      const before = await state(ticket.ticketId), connection = await owner.connect();
      let removal, reply;
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [target.userId]);
        removal = runtime.observe(() => workspaceServices.revokeStaff(founder.headers, { targetUserId: target.userId,
          expectedRevision: 1, reason: 'Synthetic queued Workspace removal', requestId: randomUUID() }));
        const removerPid = await waitBlocked(removal, connection.processID);
        reply = runtime.observe(() => staffReply(ticket.ticketId, target));
        await waitBlocked(reply, removerPid);
        await connection.query('COMMIT');
        await outcome(removal, true); await outcome(reply, false, 403);
      } finally {
        try { await connection.query('ROLLBACK'); }
        finally { connection.release(); await Promise.allSettled([removal?.done, reply?.done].filter(Boolean)); }
      }
      assert.deepEqual(await state(ticket.ticketId), before);
      await denied(() => runtime.readWorkspaceAdmission(target.headers), 403);
    });
    await t.test('queued guest proof revocation wins the ticket lock before a guest reply', async () => {
      const guest = await proof();
      await guests.createGuestTicket(guest.headers, { subject: 'Proof revocation', body: 'Initial', requestId: randomUUID() });
      const before = await state(guest.ticketId), gate = await gateTicket(guest.ticketId);
      let revocation, reply;
      try {
        // Only the injected fixture provider/proof table participates. This tests
        // the consumer's ticket -> proof contract, not a production proof issuer.
        revocation = runtime.observe(() => runtime.database.transaction(async transaction => {
          await transaction.execute(sql`SELECT id FROM general_support_ticket WHERE id=${guest.ticketId} FOR UPDATE`);
          await transaction.execute(sql`UPDATE fixture_guest_proof SET live=false WHERE id=${guest.id}`);
        }));
        const revokerPid = await waitBlocked(revocation, gate.pid);
        reply = runtime.observe(() => guests.replyAsGuest(guest.headers, {
          ticketId: guest.ticketId, body: 'Must not save after revocation', requestId: randomUUID(),
        }));
        await waitBlocked(reply, revokerPid);
        await gate.release();
        await outcome(revocation, true);
        await outcome(reply, false, 403);
      } finally {
        try { await gate.release(); }
        finally { await Promise.allSettled([revocation?.done, reply?.done].filter(Boolean)); }
      }
      assert.deepEqual(await state(guest.ticketId), before);
      await denied(() => guests.readGuestTicket(guest.headers, { ticketId: guest.ticketId }), 403);
    });
    await t.test('guest expiry occurring during a ticket wait blocks the queued write', async () => {
      const guest = await proof();
      await guests.createGuestTicket(guest.headers, { subject: 'Expiry', body: 'Initial', requestId: randomUUID() });
      const before = await state(guest.ticketId), gate = await gateTicket(guest.ticketId);
      try {
        const reply = runtime.observe(() => guests.replyAsGuest(guest.headers, { ticketId: guest.ticketId, body: 'Must not save', requestId: randomUUID() }));
        await waitBlocked(reply, gate.pid);
        await owner.query("UPDATE fixture_guest_proof SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [guest.id]);
        await gate.release(); await outcome(reply, false, 403);
      } finally { await gate.release(); }
      assert.deepEqual(await state(guest.ticketId), before);
    });
    await t.test('staff idle lock applies to general-only eligibility and blocks reads and writes', async () => {
      const temporary = await person({ kind: 'staff' }), ticket = await create();
      await owner.query(`WITH clock AS MATERIALIZED(SELECT clock_timestamp() AS now)
      UPDATE sign_in_policy p SET signed_in_at=clock.now-interval '1 hour',
      absolute_expires_at=clock.now+interval '6 hours',last_activity_at=clock.now-interval '6 minutes'
      FROM clock,session_reference r WHERE r.sign_in_id=p.sign_in_id AND r.native_session_id=$1`, [temporary.sessionId]);
      await denied(() => read(ticket.ticketId, temporary), 403, 'SESSION_IDLE_EXPIRED');
      await denied(() => staffReply(ticket.ticketId, temporary), 403, 'SESSION_IDLE_EXPIRED');
      assert.equal((await owner.query('SELECT * FROM staff_access WHERE user_id=$1', [temporary.userId])).rowCount, 0);
    });
    await t.test('absolute expiry after event insertion rolls back every domain write', async () => {
      const temporary = await person({ kind: 'staff' }), ticket = await create(), before = await state(ticket.ticketId);
      await owner.query(`WITH clock AS MATERIALIZED(SELECT clock_timestamp() AS now)
      UPDATE sign_in_policy p SET signed_in_at=clock.now-interval '1 minute',absolute_expires_at=clock.now+interval '0.6 seconds',last_activity_at=clock.now
      FROM clock,session_reference r WHERE r.sign_in_id=p.sign_in_id AND r.native_session_id=$1`, [temporary.sessionId]);
      let delayed = false;
      const reply = runtime.observe(() => staffReply(ticket.ticketId, temporary), async ({ sql: text }, run) => {
        const result = await run();
        if (!delayed && /insert into "general_support_event"/i.test(text)) { delayed = true; await delay(800); }
        return result;
      });
      await outcome(reply, false, 403); assert.equal(delayed, true);
      assert.deepEqual(await state(ticket.ticketId), before);
    });
    await t.test('ticket detail denies a session that expires during a ticket lock wait', async () => {
      const requester = await person(), ticket = await create(requester);
      const gate = await gateTicket(ticket.ticketId);
      try {
        const { rows: [deadline] } = await owner.query(`WITH clock AS MATERIALIZED(SELECT clock_timestamp() AS now)
          UPDATE sign_in_policy p SET signed_in_at=clock.now-interval '1 minute',
            absolute_expires_at=clock.now+interval '1.2 seconds',last_activity_at=clock.now
          FROM clock,session_reference r WHERE r.sign_in_id=p.sign_in_id AND r.native_session_id=$1
          RETURNING p.absolute_expires_at`, [requester.sessionId]);
        assert.ok(deadline);
        const reading = runtime.observe(() => read(ticket.ticketId, requester));
        await waitBlocked(reading, gate.pid);
        const deadlineWait = performance.now() + 4500;
        while (!(await owner.query('SELECT clock_timestamp()>$1::timestamptz AS expired',
          [deadline.absolute_expires_at])).rows[0].expired) {
          assert.ok(performance.now() < deadlineWait, 'The fixture database must reach the absolute deadline');
          await delay(20);
        }
        await gate.release();
        const result = await outcome(reading, false, 403);
        assert.equal(result.error.body.code, 'SESSION_ABSOLUTE_EXPIRED');
      } finally { await gate.release(); }
    });

    if (process.env.JAMBO_SUPPORT_NATIVE_PERFORMANCE === '1') {
      await t.test('opt-in signed-in Support HTTP latency on restricted PostgreSQL', async benchmark => {
        const requester = await person(), writer = await person();
        const origin = runtime.caseRequestOrigin;
        const handle = runtime.createGeneralSupportRequestHandler({ origin, services: rawServices });
        const ticket = await create(requester), longTicket = await create(requester);
        for (let number = 2; number < 26; number++) await create(requester);
        for (let number = 1; number < 26; number++) {
          await services.replyAsRequester(requester.headers, { ticketId: longTicket.ticketId,
            body: 'Synthetic reply text '.repeat(18), requestId: randomUUID() });
        }
        async function request(operation, input, viewer = requester) {
          const headers = new Headers(viewer.headers);
          headers.set('host', new URL(origin).host);
          headers.set('content-type', 'application/json');
          headers.set('sec-fetch-site', 'same-origin');
          const response = await handle(new Request(`${origin}/api/general-support`, { method: 'POST', headers,
            body: JSON.stringify({ operation, input }) }));
          assert.equal(response.status, 200);
          const { data } = await response.json();
          assert.equal(data.viewerUserId, viewer.userId);
          assert.equal(data.viewerSessionId, viewer.sessionId);
          return data;
        }
        const workloads = {
          history: async () => {
            const result = await request('listOwn', {});
            assert.equal(result.tickets.length, 25);
            assert.ok(result.nextAfterId);
          },
          ticket: async () => {
            const result = await request('read', { ticketId: ticket.ticketId });
            assert.equal(result.ticket.id, ticket.ticketId);
            assert.equal(result.messages.length, 1);
          },
          longTicket: async () => {
            const result = await request('read', { ticketId: longTicket.ticketId });
            assert.equal(result.ticket.id, longTicket.ticketId);
            assert.equal(result.messages.length, 25);
            assert.equal(result.nextAfter, '25');
          },
          create: async () => {
            const result = await request('create', { subject: 'Synthetic Support benchmark', body: 'Synthetic first message',
              requestId: randomUUID(), expectedViewerUserId: writer.userId }, writer);
            assert.equal(result.action, 'ticket.created');
            assert.equal(result.message.number, '1');
          },
        };

        const connect = pool.connect;
        let checkouts;
        pool.connect = function (callback) {
          if (!checkouts) return connect.call(this, callback);
          const measurements = checkouts, start = performance.now();
          const record = () => measurements.push(performance.now() - start);
          if (typeof callback !== 'function') return connect.call(this).finally(record);
          return connect.call(this, (error, client, release) => { record(); callback(error, client, release); });
        };
        benchmark.after(() => { pool.connect = connect; });
        const iterations = 20;
        const round = value => Math.round(value * 1000) / 1000;
        const summarize = (rows, field) => {
          const sorted = rows.map(row => row[field]).sort((a, b) => a - b);
          const percentile = fraction => sorted.length ? round(sorted[Math.ceil(sorted.length * fraction) - 1]) : null;
          return { p50: percentile(0.5), p95: percentile(0.95) };
        };
        const cohorts = [];
        for (const [name, workload] of Object.entries(workloads)) {
          await workload(); // Compile and prime both modes before timing.
          for (const mode of ['warm', 'coldPool']) {
            const rows = [];
            let failures = 0;
            for (let sample = 0; sample < iterations; sample++) {
              if (mode === 'coldPool') {
                while (pool.idleCount > 0) (await pool.connect()).release(true);
                assert.equal(pool.totalCount, 0);
              } else assert.ok(pool.idleCount > 0);
              checkouts = [];
              const start = performance.now();
              const observed = runtime.observe(workload);
              const result = await observed.done;
              const elapsedMs = performance.now() - start;
              if (result.ok) rows.push({ elapsedMs, statements: observed.queries.length, checkouts: checkouts.length,
                checkoutTotalMs: checkouts.reduce((total, value) => total + value, 0) });
              else failures++;
              checkouts = undefined;
            }
            cohorts.push({ name, mode, samples: rows.length, failures, elapsedMs: summarize(rows, 'elapsedMs'),
              statements: summarize(rows, 'statements'), checkouts: summarize(rows, 'checkouts'),
              checkoutTotalMs: summarize(rows, 'checkoutTotalMs') });
          }
        }
        const gate = await gateTicket(ticket.ticketId);
        const blockedRead = runtime.observe(() => request('read', { ticketId: ticket.ticketId }));
        let confirmedBlockedMs;
        try {
          await waitBlocked(blockedRead, gate.pid);
          const blockedAt = performance.now();
          await delay(40);
          confirmedBlockedMs = round(performance.now() - blockedAt);
        } finally { await gate.release(); }
        await outcome(blockedRead, true);
        benchmark.diagnostic(`SUPPORT_NATIVE_PERFORMANCE ${JSON.stringify({
          environment: 'In-process Support HTTP handler, native cookie, restricted Unix-socket PostgreSQL. Mail intent stubbed.',
          coldPool: 'Empty app pool before each sample. PostgreSQL and Node caches remain warm.',
          warm: 'Idle app connection available before each sample.',
          lockContention: { confirmedBlockedMs, scope: 'Separate ticket lock trial. Timed cohorts intentionally uncontended.' },
          cohorts,
        })}`);
        assert.equal(cohorts.reduce((count, cohort) => count + cohort.failures, 0), 0, 'All benchmark samples must succeed');
      });
    }
  });
});

describe('Guest', () => {
  const app = fileURLToPath(new URL('../../', import.meta.url)), requireApp = createRequire(path.join(app, 'package.json'));
  const ts = requireApp('typescript'), { drizzle } = requireApp('drizzle-orm/node-postgres');
  const { generateDrizzleJson, generateMigration } = requireApp('drizzle-kit/api');
  const { Headers } = globalThis;
  const names = ['database/authentication', 'database/staff-workspace', 'database/general-support', 'database/general-support-access',
    'server/general-support/contracts', 'server/general-support/validation', 'server/general-support/capabilities',
    'server/general-support/transactions', 'server/general-support/tickets', 'server/general-support/guest-proof', 'server/general-support/guest-requests'];

  test('guest proof and ticket consumer use owned PostgreSQL transactions without account authority', { timeout: 180000 }, async t => {
    const fixture = await createGeneralSupportFixture(), pool = fixture.pool, database = drizzle({ client: pool });
    t.after(() => fixture.close());
    const compiled = new Map(await Promise.all(names.map(async name => [path.join(app, 'src', `${name}.ts`),
      ts.transpileModule(await readFile(path.join(app, 'src', `${name}.ts`), 'utf8'), { compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
      } }).outputText])));
    const modules = new Map(), sourcePath = name => path.join(app, 'src', `${name}.ts`);
    const forbiddenAccount = () => assert.fail('Guest proof must not call account/session/recovery services');
    const replacements = new Map([
      [sourcePath('server/database'), { getDatabase: () => database }],
      [sourcePath('server/authentication/current-session'), { resolveCurrentSession: forbiddenAccount, recheckCurrentSession: forbiddenAccount }],
      [sourcePath('server/authentication/session-access'), { recheckSessionAccess: forbiddenAccount }],
      [sourcePath('server/staff-session/policy-selection'), { selectApplicationSessionPolicy: forbiddenAccount }],
      [sourcePath('server/staff-session/founder-evidence'), { hasRetainedFounderEvidence: forbiddenAccount }],
      [sourcePath('server/staff-workspace/access'), { membershipWriteLock: 'jambo-finance.staff-workspace-membership.v1', recheckWorkspaceMembership: forbiddenAccount }],
      [sourcePath('server/general-support/notifications'), {
        enqueueGeneralSupportNotice: () => assert.fail('Proof-only fixture must explicitly inject its notification boundary'),
        supportRequestLocale: headers => headers.get('x-jambo-finance-locale') === 'sw' ? 'sw' : 'en',
      }],
    ]);
    function load(filename) {
      if (replacements.has(filename)) return replacements.get(filename);
      if (modules.has(filename)) return modules.get(filename).exports;
      assert.ok(compiled.has(filename), `Unexpected proof fixture source ${filename}`);
      const entry = { exports: {} }; modules.set(filename, entry);
      new Function('module', 'exports', 'require', compiled.get(filename))(entry, entry.exports, specifier => {
        if (specifier === 'server-only') return {};
        return specifier.startsWith('.') ? load(path.resolve(path.dirname(filename), `${specifier}.ts`)) : requireApp(specifier);
      });
      return entry.exports;
    }
    const schema = load(sourcePath('database/general-support-access'));
    for (const statement of await generateMigration(generateDrizzleJson({}), generateDrizzleJson(schema))) await pool.query(statement);
    await pool.query('CREATE TABLE fixture_guest_code_intent(challenge_id uuid PRIMARY KEY,code text NOT NULL,purged boolean NOT NULL DEFAULT false)');
    const core = load(sourcePath('server/general-support/tickets'));
    const { createGuestRequestServices } = load(sourcePath('server/general-support/guest-requests'));
    const { sql } = requireApp('drizzle-orm');
    // This fixture proves proof issuance/consumption and domain atomicity. Its
    // synthetic intent table and explicit no-op notice callback are not the mail
    // package/worker; root's composed G1c suite proves that separate delivery path.
    const proofKey = 'synthetic-guest-proof-hmac-key-32-characters';
    const serviceOptions = { database, proofKey,
      enqueueProofCode: (tx, delivery) => tx.execute(sql`INSERT INTO fixture_guest_code_intent(challenge_id,code) VALUES(${delivery.challengeId},${delivery.code})`),
      consumeProofCode: (tx, challengeId) => tx.execute(sql`UPDATE fixture_guest_code_intent SET purged=true WHERE challenge_id=${challengeId}`),
      ticketServices: provider => core.createGeneralSupportServices({ guestProof: provider, notifications: async () => {} }),
    };
    const services = createGuestRequestServices(serviceOptions);
    let browserNumber = 0;
    const browser = () => ({ cookie: '', context: { origin: 'http://localhost:43001', clientAddress: `192.0.2.${++browserNumber}` } });
    async function call(operation, agent, input) {
      const result = await services[operation](new Headers({ cookie: agent.cookie, 'x-jambo-finance-locale': 'en' }), input, agent.context);
      if (result.cookie) agent.cookie = result.cookie.split(';')[0];
      return result.data;
    }
    const denied = (work, code) => assert.rejects(work, error => { assert.equal(error.body.code, code); return true; });
    async function issue(agent, recipient = `guest-${randomUUID()}@example.invalid`, ticketId) {
      await call('status', agent, {});
      const input = { email: recipient, requestId: randomUUID(), locale: 'en', ...(ticketId ? { ticketId } : {}) };
      const state = await call('challenge', agent, input);
      const code = (await pool.query('SELECT code FROM fixture_guest_code_intent WHERE challenge_id=$1', [state.challenge.id])).rows[0]?.code;
      return { input, state, code };
    }
    async function verify(agent, issued) {
      const input = { challengeId: issued.state.challenge.id, code: issued.code, requestId: randomUUID() };
      return { input, state: await call('verify', agent, input) };
    }
    const observe = work => Promise.resolve().then(work).then(value => ({ ok: true, value }), error => ({ ok: false, error }));
    async function blockedBy(pid) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const result = await pool.query(`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
        AND usename=current_user AND pid<>pg_backend_pid() AND $1::int=ANY(pg_blocking_pids(pid)) ORDER BY pid`, [pid]);
        if (result.rows[0]) return result.rows[0].pid;
        await delay(5);
      }
      assert.fail('Expected actual proof/ticket lock wait');
    }
    async function crossDatabaseDeadline(expiresAt) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if ((await pool.query('SELECT clock_timestamp()>$1::timestamptz AS expired', [expiresAt])).rows[0].expired) return;
        await delay(5);
      }
      assert.fail('Expected the bounded fixture deadline to pass on the database clock');
    }

    await t.test('status is stateless, proof email precedes ticket content, exact redemption/creation retry is stable', async () => {
      const agent = browser(), initial = await call('status', agent, {});
      assert.equal(initial.state, 'required'); assert.equal(initial.binding, null);
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM general_support_guest_access')).rows[0].count, 0);
      const issued = await issue(agent);
      assert.match(issued.code, /^[0-9]{6}$/); assert.equal(issued.state.ticketCreated, false);
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM general_support_ticket')).rows[0].count, 0);
      assert.deepEqual((await call('challenge', agent, issued.input)).challenge, issued.state.challenge);
      const verified = await verify(agent, issued);
      assert.equal(verified.state.state, 'active'); assert.equal(verified.state.ticketCreated, false);
      const replay = await call('verify', agent, verified.input);
      assert.deepEqual(replay.binding, verified.state.binding);
      await denied(() => call('verify', agent, { ...verified.input, requestId: randomUUID() }), 'GENERAL_GUEST_CODE_INVALID');
      assert.equal((await pool.query('SELECT purged FROM fixture_guest_code_intent WHERE challenge_id=$1', [issued.state.challenge.id])).rows[0].purged, true);
      const input = { subject: 'Synthetic guest question', body: 'Initial public text', requestId: randomUUID(), expectedBinding: verified.state.binding };
      const created = await call('create', agent, input), retried = await call('create', agent, input);
      assert.equal(created.ticketCreated, true); assert.equal(created.ticketId, verified.state.binding.ticketId);
      assert.equal(retried.eventId, created.eventId); assert.equal(retried.message.id, created.message.id);
      const view = await call('read', agent, { ticketId: created.ticketId });
      const serialized = JSON.stringify(view);
      for (const forbidden of ['viewerUserId', 'viewerSessionId', 'guestId', 'proofId', 'userId', 'codeDigest', 'browserDigest']) assert.ok(!serialized.includes(`"${forbidden}"`));
    });
    await t.test('thread status returns one bounded page for the exact current browser ticket', async () => {
      const agent = browser(), issued = await issue(agent);
      const pending = await call('status', agent, { ticketId: randomUUID(), includeThread: true });
      assert.equal(pending.state, 'challenge');
      assert.equal('ticket' in pending, false);
      await denied(() => call('status', agent, { includeThread: true }), 'GENERAL_GUEST_INVALID_INPUT');
      await denied(() => call('status', agent, { ticketId: randomUUID(), challengeRequestId: issued.input.requestId, includeThread: true }),
        'GENERAL_GUEST_INVALID_INPUT');
      const verified = await verify(agent, issued), ticketId = verified.state.binding.ticketId;
      const input = { ticketId, includeThread: true };
      const reserved = await call('status', agent, input);
      assert.equal(reserved.state, 'active');
      assert.equal(reserved.ticketCreated, false);
      assert.equal('ticket' in reserved, false);

      await call('create', agent, { subject: 'Exact browser ticket', body: 'Initial message', requestId: randomUUID(),
        expectedBinding: verified.state.binding });
      await pool.query(`INSERT INTO general_support_message(ticket_id,message_number,request_id,body,author_guest_id,author_role)
      SELECT t.id, n, gen_random_uuid(), 'Synthetic history', t.requester_guest_id, 'guest'
      FROM general_support_ticket t CROSS JOIN generate_series(2,26) n WHERE t.id=$1`, [ticketId]);
      const view = await call('status', agent, input);
      const normal = await call('read', agent, { ticketId });
      assert.deepEqual({ ...view, serverNow: normal.serverNow }, normal);
      assert.equal(view.messages.length, 25);
      assert.equal(view.nextAfter, '25');
      assert.deepEqual(view.binding, verified.state.binding);
      assert.equal('ticket' in await call('status', agent, { ticketId }), false);

      const other = browser();
      const anonymous = await call('status', other, input);
      assert.equal(anonymous.state, 'required');
      assert.equal('ticket' in anonymous, false);
      const otherProof = await verify(other, await issue(other));
      const otherTicket = await call('create', other, { subject: 'Different browser ticket', body: 'Separate message',
        requestId: randomUUID(), expectedBinding: otherProof.state.binding });
      const mismatch = await call('status', agent, { ticketId: otherTicket.ticketId, includeThread: true });
      const unknown = await call('status', agent, { ticketId: randomUUID(), includeThread: true });
      assert.deepEqual({ ...mismatch, serverNow: unknown.serverNow }, unknown);
      assert.deepEqual(mismatch.binding, verified.state.binding);
      assert.equal('ticket' in mismatch, false);
      assert.equal('messages' in mismatch, false);
    });
    await t.test('thread status conceals expired proof both after locking the ticket and after reading the page', async () => {
      for (const wait of ['ticket', 'page']) {
        const agent = browser(), verified = await verify(agent, await issue(agent));
        const { ticketId } = await call('create', agent, { subject: 'Proof deadline while reading', body: 'Private guest body',
          requestId: randomUUID(), expectedBinding: verified.state.binding });
        const connection = await pool.connect();
        let opening;
        try {
          await connection.query('BEGIN');
          if (wait === 'ticket') await connection.query('SELECT id FROM general_support_ticket WHERE id=$1 FOR UPDATE', [ticketId]);
          else await connection.query('LOCK TABLE general_support_message IN ACCESS EXCLUSIVE MODE');
          const { rows: [{ expires_at: expiresAt }] } = await pool.query(`UPDATE general_support_guest_access
          SET expires_at=clock_timestamp()+interval '3 seconds' WHERE viewer_id=$1 RETURNING expires_at`, [verified.state.binding.viewerId]);
          opening = observe(() => call('status', agent, { ticketId, includeThread: true }));
          await blockedBy(connection.processID);
          assert.equal((await pool.query('SELECT clock_timestamp()<$1::timestamptz AS valid', [expiresAt])).rows[0].valid, true);
          await crossDatabaseDeadline(expiresAt);
          await connection.query('COMMIT');
          const result = await opening;
          assert.equal(result.ok, true);
          assert.equal(result.value.state, 'required');
          assert.equal(result.value.binding, null);
          assert.equal('ticket' in result.value, false);
          assert.equal('messages' in result.value, false);
        } finally {
          try { await connection.query('ROLLBACK'); }
          finally { connection.release(); await Promise.allSettled([opening].filter(Boolean)); }
        }
      }
    });
    await t.test('other browser redemption fails and independent verified browsers remain valid', async () => {
      const first = browser(), recipient = `multi-${randomUUID()}@example.invalid`, issued = await issue(first, recipient), verified = await verify(first, issued);
      const created = await call('create', first, { subject: 'Two browsers', body: 'Initial', requestId: randomUUID(), expectedBinding: verified.state.binding });
      const other = browser(), otherIssue = await issue(other, recipient, created.ticketId);
      await denied(() => call('verify', other, { challengeId: issued.state.challenge.id, code: issued.code, requestId: randomUUID() }), 'GENERAL_GUEST_CHALLENGE_CHANGED');
      const secondProof = await verify(other, otherIssue);
      assert.equal((await call('read', first, { ticketId: created.ticketId })).ticket.id, created.ticketId);
      await call('close', first, { expectedBinding: verified.state.binding, requestId: randomUUID() });
      assert.equal((await call('read', other, { ticketId: created.ticketId })).ticket.id, created.ticketId);
      await denied(() => call('reply', other, { ticketId: created.ticketId, body: 'Stale context', requestId: randomUUID(),
        expectedBinding: verified.state.binding }), 'GENERAL_GUEST_CONTEXT_CHANGED');
      assert.notEqual(secondProof.state.binding.viewerId, verified.state.binding.viewerId);
    });
    await t.test('five wrong guesses persist, resends rotate codes, and expired codes never redeem', async () => {
      const agent = browser(), issued = await issue(agent), wrong = issued.code === '000000' ? '999999' : '000000';
      for (let attempt = 1; attempt <= 5; attempt++) await denied(() => call('verify', agent, {
        challengeId: issued.state.challenge.id, code: wrong, requestId: randomUUID(),
      }), attempt === 5 ? 'GENERAL_GUEST_CODE_EXHAUSTED' : 'GENERAL_GUEST_CODE_INVALID');
      assert.equal((await pool.query('SELECT attempts FROM general_support_guest_challenge WHERE id=$1', [issued.state.challenge.id])).rows[0].attempts, 5);
      await denied(() => call('verify', agent, { challengeId: issued.state.challenge.id, code: issued.code, requestId: randomUUID() }), 'GENERAL_GUEST_CODE_EXHAUSTED');
      await pool.query("UPDATE general_support_guest_challenge SET created_at=clock_timestamp()-interval '61 seconds',expires_at=clock_timestamp()+interval '8 minutes' WHERE id=$1", [issued.state.challenge.id]);
      const next = await call('challenge', agent, { ...issued.input, requestId: randomUUID() });
      assert.notEqual(next.challenge.id, issued.state.challenge.id);
      await denied(() => call('verify', agent, { challengeId: issued.state.challenge.id, code: issued.code, requestId: randomUUID() }), 'GENERAL_GUEST_CHALLENGE_CHANGED');
      await pool.query("UPDATE general_support_guest_challenge SET created_at=clock_timestamp()-interval '11 minutes',expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [next.challenge.id]);
      const latest = (await pool.query('SELECT code FROM fixture_guest_code_intent WHERE challenge_id=$1', [next.challenge.id])).rows[0].code;
      await denied(() => call('verify', agent, { challengeId: next.challenge.id, code: latest, requestId: randomUUID() }), 'GENERAL_GUEST_CODE_EXPIRED');
    });
    await t.test('native account tickets and unknown references remain neutral with no account verification writes', async () => {
      const id = randomUUID(), recipient = `native-${randomUUID()}@example.invalid`;
      await pool.query('INSERT INTO "user"(id,name,email,email_verified) VALUES($1,$2,$3,false)', [id, 'Synthetic native requester', recipient]);
      const ticket = (await pool.query(`INSERT INTO general_support_ticket(requester_user_id,requester_email,subject,creation_request_id)
      VALUES($1,$2,'Synthetic native case',$3) RETURNING id`, [id, recipient, randomUUID()])).rows[0];
      for (const target of [ticket.id, randomUUID()]) {
        const agent = browser(), issued = await issue(agent, recipient, target);
        assert.equal(issued.state.state, 'challenge'); assert.equal(issued.state.binding, null); assert.equal(issued.code, undefined);
        await denied(() => call('verify', agent, { challengeId: issued.state.challenge.id, code: '000000', requestId: randomUUID() }), 'GENERAL_GUEST_CODE_INVALID');
      }
      assert.equal((await pool.query('SELECT email_verified FROM "user" WHERE id=$1', [id])).rows[0].email_verified, false);
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM session')).rows[0].count, 0);
    });
    await t.test('expired proof status and explicit close bootstrap fresh contexts without retaining stale write authority', async () => {
      const agent = browser(), issued = await issue(agent), verified = await verify(agent, issued);
      const oldCookie = agent.cookie;
      await pool.query(`WITH clock AS MATERIALIZED(SELECT clock_timestamp() AS now)
      UPDATE general_support_guest_access SET created_at=clock.now-interval '32 minutes',
      verified_at=clock.now-interval '31 minutes',updated_at=clock.now-interval '31 minutes',
      expires_at=clock.now-interval '1 minute' FROM clock WHERE viewer_id=$1`, [verified.state.binding.viewerId]);
      const expired = await call('status', agent, {}); assert.equal(expired.state, 'required'); assert.notEqual(agent.cookie, oldCookie);
      const fresh = await issue(agent), current = await verify(agent, fresh);
      await denied(() => call('close', agent, { expectedBinding: verified.state.binding, requestId: randomUUID() }), 'GENERAL_GUEST_CONTEXT_CHANGED');
      await call('close', agent, { expectedBinding: current.state.binding, requestId: randomUUID() });
      assert.equal((await call('close', agent, { expectedBinding: current.state.binding, requestId: randomUUID() })).state, 'required');
      await call('status', agent, {});
      assert.equal((await call('challenge', agent, { email: `after-close-${randomUUID()}@example.invalid`, requestId: randomUUID(), locale: 'en' })).state, 'challenge');
    });
    await t.test('durable intent or consumption failure rolls back proof authority and defensive state', async () => {
      const agent = browser(); await call('status', agent, {});
      const before = (await pool.query('SELECT count(*)::int AS count FROM general_support_guest_access')).rows[0].count;
      const unavailable = createGuestRequestServices({ ...serviceOptions, enqueueProofCode: async () => { throw new Error('Synthetic intent failure'); } });
      await denied(() => unavailable.challenge(new Headers({ cookie: agent.cookie }), { email: `failure-${randomUUID()}@example.invalid`,
        locale: 'en', requestId: randomUUID() }, agent.context), 'GENERAL_GUEST_UNAVAILABLE');
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM general_support_guest_access')).rows[0].count, before);
      const issued = await issue(agent), input = { challengeId: issued.state.challenge.id, code: issued.code, requestId: randomUUID() };
      const unpurgeable = createGuestRequestServices({ ...serviceOptions, consumeProofCode: async () => { throw new Error('Synthetic purge failure'); } });
      await denied(() => unpurgeable.verify(new Headers({ cookie: agent.cookie }), input, agent.context), 'GENERAL_GUEST_UNAVAILABLE');
      const row = (await pool.query('SELECT a.state,c.consumed_at FROM general_support_guest_access a JOIN general_support_guest_challenge c ON c.access_id=a.id WHERE c.id=$1', [input.challengeId])).rows[0];
      assert.equal(row.state, 'pending'); assert.equal(row.consumed_at, null);
      assert.equal((await call('verify', agent, input)).state, 'active');
    });
    await t.test('persisted recipient/client/global budgets reject before another reservation or email intent', async () => {
      const recipient = `budget-${randomUUID()}@example.invalid`;
      for (let count = 0; count < 3; count++) await issue(browser(), recipient);
      const blocked = browser(); await call('status', blocked, {});
      await denied(() => call('challenge', blocked, { email: recipient, locale: 'en', requestId: randomUUID() }), 'GENERAL_GUEST_RATE_LIMITED');
      const { proofHmac } = load(sourcePath('server/general-support/guest-proof'));
      for (const [scope, value, maximum] of [['client', blocked.context.clientAddress, 20], ['global', 'global', 200]]) {
        const key = proofHmac(proofKey, 'budget', `challenge:${scope}:${value}`);
        await pool.query(`INSERT INTO general_support_guest_budget(key,count) VALUES($1,$2)
        ON CONFLICT(key) DO UPDATE SET count=EXCLUDED.count,window_started_at=clock_timestamp()`, [key, maximum]);
        await denied(() => call('challenge', blocked, { email: `other-${randomUUID()}@example.invalid`, locale: 'en', requestId: randomUUID() }), 'GENERAL_GUEST_RATE_LIMITED');
        await pool.query('UPDATE general_support_guest_budget SET count=0 WHERE key=$1', [key]);
      }
    });
    await t.test('proof close winning actual ticket lock denies the queued reply with no partial history', async () => {
      const agent = browser(), issued = await issue(agent), verified = await verify(agent, issued);
      const created = await call('create', agent, { subject: 'Proof race', body: 'Initial', requestId: randomUUID(), expectedBinding: verified.state.binding });
      const connection = await pool.connect(); let close, reply;
      try {
        await connection.query('BEGIN'); await connection.query('SELECT id FROM general_support_ticket WHERE id=$1 FOR UPDATE', [created.ticketId]);
        close = observe(() => call('close', agent, { expectedBinding: verified.state.binding, requestId: randomUUID() }));
        const closePid = await blockedBy(connection.processID);
        reply = observe(() => call('reply', agent, { ticketId: created.ticketId, body: 'Must not save', requestId: randomUUID(), expectedBinding: verified.state.binding }));
        await blockedBy(closePid); await connection.query('COMMIT');
        assert.equal((await close).ok, true); const deniedReply = await reply;
        assert.equal(deniedReply.ok, false); assert.equal(deniedReply.error.body.code, 'GENERAL_GUEST_ACCESS_REQUIRED');
      } finally {
        try { await connection.query('ROLLBACK'); }
        finally { connection.release(); await Promise.allSettled([close, reply].filter(Boolean)); }
      }
      const state = (await pool.query(`SELECT revision,last_message_number,
      (SELECT count(*)::int FROM general_support_message WHERE ticket_id=$1) AS messages,
      (SELECT count(*)::int FROM general_support_event WHERE ticket_id=$1) AS events FROM general_support_ticket WHERE id=$1`, [created.ticketId])).rows[0];
      assert.deepEqual(state, { revision: 1, last_message_number: '1', messages: 1, events: 1 });
    });
    await t.test('initially valid code expiring during an observed consumption wait rolls back redemption and purge', async () => {
      const agent = browser(), issued = await issue(agent), connection = await pool.connect();
      let verification;
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT challenge_id FROM fixture_guest_code_intent WHERE challenge_id=$1 FOR UPDATE', [issued.state.challenge.id]);
        const expiresAt = (await pool.query(`WITH clock AS MATERIALIZED(SELECT clock_timestamp() AS now)
        UPDATE general_support_guest_challenge SET created_at=clock.now-interval '8 minutes',
        expires_at=clock.now+interval '3 seconds' FROM clock WHERE id=$1 RETURNING expires_at`, [issued.state.challenge.id])).rows[0].expires_at;
        verification = observe(() => call('verify', agent, { challengeId: issued.state.challenge.id, code: issued.code, requestId: randomUUID() }));
        await blockedBy(connection.processID);
        assert.equal((await pool.query('SELECT clock_timestamp()<$1::timestamptz AS valid', [expiresAt])).rows[0].valid, true,
          'The code is still valid after its actual consumption UPDATE has blocked');
        await crossDatabaseDeadline(expiresAt);
        await connection.query('COMMIT');
        const result = await verification; assert.equal(result.ok, false); assert.equal(result.error.body.code, 'GENERAL_GUEST_CODE_EXPIRED');
      } finally {
        try { await connection.query('ROLLBACK'); }
        finally { connection.release(); await Promise.allSettled([verification].filter(Boolean)); }
      }
      const state = (await pool.query(`SELECT a.state,a.revision,a.verified_at,a.expires_at,c.consumed_at,
      c.verified_request_id,c.verified_request_digest,c.attempts,i.purged
      FROM general_support_guest_access a JOIN general_support_guest_challenge c ON c.access_id=a.id
      JOIN fixture_guest_code_intent i ON i.challenge_id=c.id WHERE c.id=$1`, [issued.state.challenge.id])).rows[0];
      assert.deepEqual(state, { state: 'pending', revision: 1, verified_at: null, expires_at: null, consumed_at: null,
        verified_request_id: null, verified_request_digest: null, attempts: 0, purged: false });
    });
    await t.test('initially valid proof expiring during an observed protected-operation wait rolls back all ticket history', async () => {
      const agent = browser(), issued = await issue(agent), verified = await verify(agent, issued), connection = await pool.connect();
      // The proof-only fixture deliberately blocks its synthetic notification
      // boundary after the real core has inserted ticket/message/event rows. The
      // separate composed suite proves the production queue producer itself.
      const waiting = createGuestRequestServices({ ...serviceOptions,
        ticketServices: provider => core.createGeneralSupportServices({ guestProof: provider,
          notifications: context => context.transaction.execute(sql`SELECT challenge_id FROM fixture_guest_code_intent
          WHERE challenge_id=${issued.state.challenge.id} FOR UPDATE`),
        }),
      });
      let creation;
      try {
        await connection.query('BEGIN');
        await connection.query('SELECT challenge_id FROM fixture_guest_code_intent WHERE challenge_id=$1 FOR UPDATE', [issued.state.challenge.id]);
        const expiresAt = (await pool.query(`UPDATE general_support_guest_access SET expires_at=clock_timestamp()+interval '3 seconds'
        WHERE viewer_id=$1 RETURNING expires_at`, [verified.state.binding.viewerId])).rows[0].expires_at;
        const expectedBinding = { ...verified.state.binding, expiresAt: expiresAt.toISOString() };
        creation = observe(() => waiting.create(new Headers({ cookie: agent.cookie }), { subject: 'Must roll back after expiry',
          body: 'Synthetic protected content', requestId: randomUUID(), expectedBinding }, agent.context));
        await blockedBy(connection.processID);
        assert.equal((await pool.query('SELECT clock_timestamp()<$1::timestamptz AS valid', [expiresAt])).rows[0].valid, true,
          'The proof is still valid after the real protected creation reaches its blocked notification boundary');
        await crossDatabaseDeadline(expiresAt);
        await connection.query('COMMIT');
        const result = await creation; assert.equal(result.ok, false); assert.equal(result.error.body.code, 'GENERAL_GUEST_ACCESS_REQUIRED');
      } finally {
        try { await connection.query('ROLLBACK'); }
        finally { connection.release(); await Promise.allSettled([creation].filter(Boolean)); }
      }
      const state = (await pool.query(`SELECT
      (SELECT count(*)::int FROM general_support_ticket WHERE id=$1) AS tickets,
      (SELECT count(*)::int FROM general_support_message WHERE ticket_id=$1) AS messages,
      (SELECT count(*)::int FROM general_support_event WHERE ticket_id=$1) AS events`, [verified.state.binding.ticketId])).rows[0];
      assert.deepEqual(state, { tickets: 0, messages: 0, events: 0 });
      assert.equal((await pool.query('SELECT purged FROM fixture_guest_code_intent WHERE challenge_id=$1', [issued.state.challenge.id])).rows[0].purged, true,
        'A later ticket failure does not undo an earlier successful code consumption');
    });
  });
});
