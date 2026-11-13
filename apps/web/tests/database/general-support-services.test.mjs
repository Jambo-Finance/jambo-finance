import { buildGeneralSupportGrantStatements, generalSupportRuntimeTables } from '../../scripts/general-support-permissions.mjs';
import { buildGeneralSupportMailGrantStatements } from '../../scripts/general-support-mail-permissions.mjs';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { createFixture } from './fixture.mjs';
import { createGeneralSupportFixture } from './general-support-fixture.mjs';
import { createGeneralSupportRuntime } from './general-support-runtime.mjs';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path, { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import test, { describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { URL, fileURLToPath } from 'node:url';

describe('Signed-in service', () => {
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

describe('Guest service', () => {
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

describe('Base schema', () => {
  test('general-support integrity in a disposable PostgreSQL cluster', { timeout: 120000 }, async (t) => {
    const fixture = await createGeneralSupportFixture();
    t.after(() => fixture.close());
    const { pool } = fixture;
    t.diagnostic(`Private socket fixture: ${fixture.directory}; ${fixture.statementCount} in-memory DDL statements`);

    const admin = 'general-support-fixture-admin';
    const staff = 'general-support-fixture-staff';
    const otherStaff = 'general-support-fixture-other-staff';
    const requester = 'general-support-fixture-requester';
    const otherRequester = 'general-support-fixture-other-requester';
    const closedStaff = 'general-support-fixture-closed-staff';
    const caseOnlyStaff = 'general-support-fixture-case-only';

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
    async function update(table, key, value, fields) {
      const entries = Object.entries(fields);
      return pool.query(
        `UPDATE ${identifier(table)} SET ${entries.map(([column], i) => `${identifier(column)} = $${i + 1}`).join(', ')} WHERE ${identifier(key)} = $${entries.length + 1}`,
        [...entries.map(([, field]) => field), value],
      );
    }
    async function rejected(operation, code, constraint) {
      await assert.rejects(operation, (error) => {
        if (Array.isArray(code)) assert.ok(code.includes(error.code), error.message);
        else assert.equal(error.code, code, error.message);
        if (constraint) assert.equal(error.constraint, constraint, error.message);
        return true;
      });
    }
    function ticket(fields = {}) {
      return insert('general_support_ticket', {
        requester_user_id: requester, requester_email: 'requester@example.invalid',
        subject: 'Synthetic technical question', creation_request_id: randomUUID(), ...fields,
      });
    }
    function guestTicket(fields = {}) {
      return ticket({ requester_user_id: null, requester_guest_id: randomUUID(), ...fields });
    }
    function message(ticketId, fields = {}) {
      return insert('general_support_message', {
        ticket_id: ticketId, message_number: 1, author_user_id: requester,
        author_role: fields.author_user_id === null && fields.author_guest_id ? 'guest' : 'requester',
        request_id: randomUUID(), body: 'Synthetic public message', ...fields,
      });
    }
    function event(ticketId, messageId, fields = {}) {
      return insert('general_support_event', {
        ticket_id: ticketId, actor_kind: 'user', actor_user_id: admin,
        actor_session_id: 'synthetic-session-correlation', request_id: randomUUID(),
        action: 'ticket.created', revision: 1, message_id: messageId, ...fields,
      });
    }
    function guestEvent(row, messageId, fields = {}) {
      return event(row.id, messageId, {
        actor_kind: 'guest', actor_user_id: null, actor_session_id: null,
        actor_guest_id: row.requester_guest_id, actor_proof_id: randomUUID(), ...fields,
      });
    }
    async function thread(ticketFields = {}, messageFields = {}) {
      const row = await ticket(ticketFields);
      return { ticket: row, message: await message(row.id, messageFields) };
    }

    // Every identity is synthetic; this fixture reads no existing application data.
    for (const id of [admin, staff, otherStaff, requester, otherRequester, closedStaff, caseOnlyStaff]) {
      await insert('user', { id, name: id, email: `${id}@example.invalid` });
    }
    for (const id of [admin, staff, otherStaff]) {
      await insert('staff_workspace_membership', { user_id: id, role: id === admin ? 'admin' : 'staff', state: 'active' });
    }
    for (const id of [staff, otherStaff]) {
      await insert('general_support_staff_access', { user_id: id, status: 'active', membership_revision: 1 });
    }

    await t.test('general eligibility defaults closed and does not follow case support eligibility', async () => {
      const closed = await insert('general_support_staff_access', { user_id: closedStaff, membership_revision: 1 });
      assert.equal(closed.status, 'suspended');
      assert.equal(closed.membership_revision, 1);
      assert.equal(Object.hasOwn(closed, 'kind'), false, 'No independent founder/Admin promotion flag');
      assert.equal(closed.revision, 1);
      await insert('staff_access', {
        user_id: caseOnlyStaff, status: 'active', can_handle_support: true, can_manage_support: true,
      });
      const absent = await pool.query('SELECT * FROM general_support_staff_access WHERE user_id = $1', [caseOnlyStaff]);
      assert.equal(absent.rowCount, 0);
      await rejected(() => insert('general_support_staff_access', { user_id: caseOnlyStaff }), '23502');
      await rejected(() => insert('general_support_staff_access', { user_id: 'missing-synthetic-user', membership_revision: 1 }), '23503');
      for (const [fields, constraint] of [
        [{ status: 'pending' }, 'general_support_staff_status_ck'],
        [{ membership_revision: 0 }, 'general_support_staff_membership_revision_ck'],
        [{ revision: 0 }, 'general_support_staff_revision_ck'],
        [{ created_at: 'infinity' }, 'general_support_staff_time_ck'],
      ]) await rejected(() => update('general_support_staff_access', 'user_id', closedStaff, fields), '23514', constraint);
    });

    await t.test('requester identities are exclusive and retry identities do not merge requesters', async () => {
      await rejected(() => ticket({ requester_user_id: null }), '23514', 'general_support_ticket_requester_ck');
      await rejected(() => ticket({ requester_guest_id: randomUUID() }), '23514', 'general_support_ticket_requester_ck');
      await rejected(() => ticket({ requester_user_id: 'missing-synthetic-user' }), '23503');
      const original = await ticket();
      assert.equal(original.status, 'open');
      assert.equal(original.revision, 1);
      assert.equal(original.last_message_number, '0');
      await rejected(() => ticket({ creation_request_id: original.creation_request_id }),
        '23505', 'general_support_ticket_user_request_uq');
      await ticket({ requester_user_id: otherRequester, creation_request_id: original.creation_request_id });
      const guest = await guestTicket();
      await rejected(() => guestTicket({ requester_guest_id: guest.requester_guest_id }),
        '23505', 'general_support_ticket_guest_uq');
      await guestTicket({ creation_request_id: guest.creation_request_id });
    });

    await t.test('contact and subject limits count UTF-8 bytes and reject control-bearing contacts', async () => {
      for (const requesterEmail of ['', ' \t\n', 'x'.repeat(321), 'é'.repeat(161),
        'synthetic\n@example.invalid', 'synthetic\t@example.invalid', 'synthetic\u0001@example.invalid']) {
        await rejected(() => ticket({ requester_email: requesterEmail }), '23514', 'general_support_ticket_email_ck');
      }
      for (const subject of ['', ' \t\n', 'x'.repeat(513), 'é'.repeat(257)]) {
        await rejected(() => ticket({ subject }), '23514', 'general_support_ticket_subject_ck');
      }
      const ascii = await ticket({ requester_email: 'x'.repeat(320), subject: 'x'.repeat(512) });
      const unicode = await ticket({ requester_email: 'é'.repeat(160), subject: 'é'.repeat(256) });
      assert.equal(Buffer.byteLength(ascii.requester_email), 320);
      assert.equal(Buffer.byteLength(unicode.requester_email), 320);
      assert.equal(Buffer.byteLength(unicode.subject), 512);
      // This proves storage bounds; service contact verification is separate.
    });

    await t.test('assignments preserve role and both approval and membership generations', async () => {
      for (const fields of [
        { assignee_user_id: staff }, { assignee_staff_revision: 1 },
        { assignee_user_id: staff, assignee_role: 'staff', assignee_staff_revision: 1 },
        { assignee_user_id: staff, assignee_role: null, assignee_staff_revision: 1, assignee_membership_revision: 1 },
        { assignee_user_id: staff, assignee_role: 'founder', assignee_staff_revision: 1, assignee_membership_revision: 1 },
        { assignee_user_id: staff, assignee_role: 'staff', assignee_staff_revision: 0, assignee_membership_revision: 1 },
        { assignee_user_id: staff, assignee_role: 'staff', assignee_staff_revision: 1, assignee_membership_revision: 0 },
      ]) await rejected(() => ticket(fields), '23514', 'general_support_ticket_assignee_ck');
      const assignment = { assignee_user_id: staff, assignee_role: 'staff', assignee_staff_revision: 1,
        assignee_membership_revision: 1 };
      await rejected(() => ticket({ ...assignment, assignee_user_id: 'missing-synthetic-user' }),
        '23503', 'general_support_ticket_assignee_fk');
      const row = await ticket(assignment);
      assert.equal(row.assignee_user_id, staff);
      assert.equal(row.assignee_role, 'staff');
      assert.equal(row.assignee_staff_revision, 1);
      assert.equal(row.assignee_membership_revision, 1);
      const adminAssignment = await ticket({ ...assignment, assignee_user_id: admin, assignee_role: 'admin' });
      assert.equal(adminAssignment.assignee_role, 'admin');
      assert.equal((await pool.query('SELECT * FROM general_support_staff_access WHERE user_id=$1', [admin])).rowCount, 0);
      // Admin authority comes from current Workspace evidence, not a duplicate GS row.
      // Current membership, ordinary approval and actor authority are service checks.
    });

    await t.test('resolution metadata agrees with state and counters remain bounded', async () => {
      for (const fields of [
        { resolved_by_user_id: admin }, { resolved_at: '2026-11-08T00:00:00Z' },
        { status: 'resolved' }, { status: 'resolved', resolved_by_user_id: admin },
        { status: 'resolved', resolved_at: '2026-11-08T00:00:00Z' },
      ]) await rejected(() => ticket(fields), '23514', 'general_support_ticket_resolution_ck');
      await rejected(() => ticket({ status: 'closed' }), '23514');
      await rejected(() => ticket({ revision: 0 }), '23514', 'general_support_ticket_revision_ck');
      await rejected(() => ticket({ last_message_number: -1 }), '23514', 'general_support_ticket_message_number_ck');
      const resolved = await ticket({ status: 'resolved', resolved_by_user_id: admin,
        resolved_at: '2026-11-08T00:00:00Z' });
      await update('general_support_ticket', 'id', resolved.id, {
        status: 'open', resolved_by_user_id: null, resolved_at: null, revision: 2,
      });
      const { rows: [reopened] } = await pool.query('SELECT * FROM general_support_ticket WHERE id = $1', [resolved.id]);
      assert.equal(reopened.status, 'open');
      assert.equal(reopened.resolved_at, null);
      for (const fields of [{ created_at: 'infinity' }, { updated_at: '-infinity' },
        { status: 'resolved', resolved_by_user_id: admin, resolved_at: 'infinity' }]) {
        await rejected(() => ticket(fields), '23514', 'general_support_ticket_time_ck');
      }
    });

    await t.test('message authors are truthful and guest identities cannot cross tickets', async () => {
      const own = await guestTicket();
      const other = await guestTicket();
      await message(own.id, { author_user_id: null, author_guest_id: own.requester_guest_id });
      await rejected(() => message(other.id, { author_user_id: null }), '23514', 'general_support_message_author_ck');
      await rejected(() => message(other.id, { author_guest_id: other.requester_guest_id }),
        '23514', 'general_support_message_author_ck');
      await rejected(() => message(other.id, { author_user_id: null, author_guest_id: own.requester_guest_id }),
        '23503', 'general_support_message_guest_fk');
      await rejected(() => message(other.id, { author_user_id: 'missing-synthetic-user' }), '23503');
      await rejected(() => message(randomUUID()), '23503');
      await rejected(async () => message((await ticket()).id, { author_role: null }), '23502');
      await rejected(async () => message((await ticket()).id, { author_role: 'guest' }), '23514', 'general_support_message_author_ck');
      await rejected(() => message(other.id, { author_user_id: null, author_guest_id: other.requester_guest_id,
        author_role: 'staff' }), '23514', 'general_support_message_author_ck');
    });

    await t.test('message ordering and retry identities are independent for users and guests', async () => {
      const row = await ticket();
      const first = await message(row.id);
      await rejected(() => message(row.id), '23505', 'general_support_message_number_uq');
      await rejected(() => message(row.id, { message_number: 2, request_id: first.request_id }),
        '23505', 'general_support_message_user_request_uq');
      await message(row.id, { message_number: 2, author_user_id: otherRequester, request_id: first.request_id });
      const guest = await guestTicket();
      const firstGuest = await message(guest.id, { author_user_id: null, author_guest_id: guest.requester_guest_id });
      await rejected(() => message(guest.id, { message_number: 2, author_user_id: null,
        author_guest_id: guest.requester_guest_id, request_id: firstGuest.request_id }),
      '23505', 'general_support_message_guest_request_uq');
      await rejected(async () => message((await ticket()).id, { message_number: 0 }),
        '23514', 'general_support_message_number_ck');
      const number = '9007199254740993';
      const large = await ticket({ last_message_number: number });
      const largeMessage = await message(large.id, { message_number: number });
      assert.equal(large.last_message_number, number);
      assert.equal(largeMessage.message_number, number);
    });

    await t.test('public message bodies enforce nonblank UTF-8 limits', async () => {
      for (const body of ['', ' \t\n', 'x'.repeat(32769), 'é'.repeat(16385)]) {
        await rejected(async () => message((await ticket()).id, { body }),
          '23514', 'general_support_message_body_ck');
      }
      const ascii = await message((await ticket()).id, { body: 'x'.repeat(32768) });
      const unicode = await message((await ticket()).id, { body: 'é'.repeat(16384) });
      assert.equal(Buffer.byteLength(ascii.body), 32768);
      assert.equal(Buffer.byteLength(unicode.body), 32768);
      await rejected(async () => message((await ticket()).id, { created_at: 'infinity' }),
        '23514', 'general_support_message_time_ck');
    });

    await t.test('event actors distinguish current user correlations from ticket-scoped guest proof', async () => {
      const current = await thread();
      for (const fields of [
        { actor_user_id: null }, { actor_session_id: null }, { actor_session_id: ' \t\n' },
        { actor_guest_id: randomUUID() }, { actor_proof_id: randomUUID() },
        { actor_kind: 'guest', actor_user_id: null, actor_session_id: null },
      ]) await rejected(() => event(current.ticket.id, current.message.id, fields),
        '23514', 'general_support_event_actor_ck');
      await rejected(() => event(current.ticket.id, current.message.id, { actor_kind: 'bootstrap' }), '23514');
      await rejected(() => event(current.ticket.id, current.message.id, { actor_user_id: 'missing-synthetic-user' }), '23503');
      const guest = await guestTicket();
      const guestMessage = await message(guest.id, { author_user_id: null, author_guest_id: guest.requester_guest_id });
      const recorded = await guestEvent(guest, guestMessage.id);
      assert.equal(recorded.actor_user_id, null);
      assert.equal(recorded.actor_session_id, null);
      assert.equal(recorded.actor_guest_id, guest.requester_guest_id);
      assert.ok(recorded.actor_proof_id);
      await rejected(() => guestEvent(guest, guestMessage.id, { actor_proof_id: null }),
        '23514', 'general_support_event_actor_ck');
      await rejected(() => guestEvent(guest, guestMessage.id, { actor_user_id: requester }),
        '23514', 'general_support_event_actor_ck');
      const unrelated = await thread();
      await rejected(() => guestEvent(guest, unrelated.message.id, { ticket_id: unrelated.ticket.id }),
        '23503', 'general_support_event_guest_fk');
    });

    await t.test('event actions preserve revision changes and action-specific references', async () => {
      const current = await thread();
      await event(current.ticket.id, current.message.id);
      for (const fields of [
        { previous_revision: 1 }, { revision: 2 },
        { action: 'message.created', previous_revision: null, revision: 2 },
        { action: 'message.created', previous_revision: 0, revision: 1 },
        { action: 'message.created', previous_revision: 1, revision: 3 },
        { action: 'message.created', previous_revision: 1, revision: 0 },
      ]) await rejected(() => event(current.ticket.id, current.message.id, fields),
        '23514', 'general_support_event_revision_ck');
      await rejected(() => event(current.ticket.id, current.message.id, { action: 'unknown.action' }), '23514');
      await rejected(() => event(current.ticket.id, null), '23514', 'general_support_event_shape_ck');
      await rejected(() => event(current.ticket.id, current.message.id, {
        target_staff_user_id: staff, target_staff_revision: 1, target_membership_revision: 1,
      }), '23514', 'general_support_event_shape_ck');
      const assignment = { action: 'ticket.assigned', previous_revision: 1, revision: 2,
        target_staff_user_id: staff, target_staff_revision: 1, target_membership_revision: 1 };
      await event(current.ticket.id, null, assignment);
      await rejected(() => event(current.ticket.id, current.message.id, assignment),
        '23514', 'general_support_event_shape_ck');
      await rejected(() => event(current.ticket.id, null, { ...assignment, target_staff_revision: 0 }),
        '23514', 'general_support_event_target_ck');
      for (const fields of [{ target_staff_user_id: null }, { target_staff_revision: null }, { target_membership_revision: null }]) {
        await rejected(() => event(current.ticket.id, null, { ...assignment, ...fields }), '23514');
      }
      await rejected(() => event(current.ticket.id, null, { ...assignment, target_staff_user_id: 'missing-synthetic-user' }),
        '23503', 'general_support_event_target_fk');
      for (const action of ['ticket.resolved', 'ticket.reopened']) {
        const change = { action, previous_revision: 2, revision: 3 };
        await event(current.ticket.id, null, change);
        await rejected(() => event(current.ticket.id, current.message.id, change),
          '23514', 'general_support_event_shape_ck');
        await rejected(() => event(current.ticket.id, null, { ...change,
          target_staff_user_id: staff, target_staff_revision: 1, target_membership_revision: 1 }),
        '23514', 'general_support_event_shape_ck');
      }
      await rejected(() => event(current.ticket.id, current.message.id, { created_at: 'infinity' }),
        '23514', 'general_support_event_time_ck');
      const unrelated = await thread();
      await rejected(() => event(current.ticket.id, unrelated.message.id),
        '23503', 'general_support_event_message_fk');
      // SQL integrity does not replace service authorization or current-state checks.
    });

    await t.test('event request keys cannot be reused across actions for the same actor and ticket', async () => {
      const current = await thread();
      const original = await event(current.ticket.id, current.message.id);
      await rejected(() => event(current.ticket.id, null, {
        action: 'ticket.assigned', previous_revision: 1, revision: 2,
        target_staff_user_id: staff, target_staff_revision: 1, target_membership_revision: 1, request_id: original.request_id,
      }), '23505', 'general_support_event_user_request_uq');
      await event(current.ticket.id, current.message.id, {
        actor_user_id: otherStaff, request_id: original.request_id,
      });
      const another = await thread();
      await event(another.ticket.id, another.message.id, { request_id: original.request_id });
      const guest = await guestTicket();
      const guestMessage = await message(guest.id, { author_user_id: null, author_guest_id: guest.requester_guest_id });
      const guestOriginal = await guestEvent(guest, guestMessage.id);
      await rejected(() => guestEvent(guest, null, {
        action: 'ticket.reopened', previous_revision: 1, revision: 2,
        request_id: guestOriginal.request_id, actor_proof_id: randomUUID(),
      }), '23505', 'general_support_event_guest_request_uq');
    });

    await t.test('ordinary Staff approval events have independent typed targets and retry identities', async () => {
      const requestId = randomUUID();
      const approval = { action: 'staff.approved', previous_revision: 0, revision: 1,
        target_staff_user_id: staff, target_staff_revision: 1, target_membership_revision: 1, request_id: requestId };
      const row = await event(null, null, approval);
      assert.equal(row.ticket_id, null);
      assert.equal(row.actor_user_id, admin);
      assert.equal(row.target_membership_revision, 1);
      await rejected(() => event(null, null, { ...approval, request_id: randomUUID() }),
        '23505', 'general_support_event_access_revision_uq');
      await rejected(() => event(null, null, { ...approval, previous_revision: 1, revision: 2, target_staff_revision: 2 }),
        '23505', 'general_support_event_access_request_uq');
      const current = await thread();
      await rejected(() => event(current.ticket.id, null, { ...approval, request_id: randomUUID() }),
        '23514', 'general_support_event_shape_ck');
      await rejected(() => event(null, current.message.id, { ...approval, request_id: randomUUID() }),
        '23514', 'general_support_event_shape_ck');
      await rejected(() => event(null, null, { ...approval, request_id: randomUUID(), target_staff_revision: 2 }),
        '23514', 'general_support_event_shape_ck');
      await rejected(() => event(null, null, { ...approval, request_id: randomUUID(), action: 'staff.revoked' }),
        '23514', 'general_support_event_revision_ck');
      await event(null, null, { ...approval, request_id: randomUUID(), action: 'staff.revoked',
        previous_revision: 1, revision: 2, target_staff_revision: 2 });
      // This establishes typed history integrity only; Admin/session checks stay in services.
    });

    await t.test('session deletion retains actor correlation and history references restrict deletion', async () => {
      const sessionId = 'general-support-fixture-deleted-session';
      await insert('session', { id: sessionId, token: 'synthetic-unused-general-support-token',
        user_id: admin, expires_at: '2027-01-01T00:00:00Z', updated_at: new Date() });
      const current = await thread({ assignee_user_id: staff, assignee_role: 'staff', assignee_staff_revision: 1, assignee_membership_revision: 1 });
      const recorded = await event(current.ticket.id, current.message.id, { actor_session_id: sessionId });
      await pool.query('DELETE FROM session WHERE id = $1', [sessionId]);
      const { rows: [retained] } = await pool.query('SELECT actor_session_id FROM general_support_event WHERE id = $1', [recorded.id]);
      assert.equal(retained.actor_session_id, sessionId);
      // PostgreSQL exposes both foreign_key_violation and restrict_violation.
      // Accept those two integrity codes only; verify every actual FK remains
      // RESTRICT below rather than weakening retention to satisfy an error code.
      // https://www.postgresql.org/docs/18/errcodes-appendix.html
      const retainedReference = ['23503', '23001'];
      await rejected(() => pool.query('DELETE FROM general_support_message WHERE id = $1', [current.message.id]), retainedReference);
      await rejected(() => pool.query('DELETE FROM general_support_ticket WHERE id = $1', [current.ticket.id]), retainedReference);
      await rejected(() => pool.query('DELETE FROM "user" WHERE id = $1', [staff]), retainedReference);
      await rejected(() => pool.query('DELETE FROM "user" WHERE id = $1', [requester]), retainedReference);
      const references = await pool.query(`SELECT c.confdeltype FROM pg_constraint c
      JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE n.nspname = 'public' AND c.contype = 'f'
        AND r.relname = ANY($1::text[])`, [[
        'general_support_staff_access', 'general_support_ticket',
        'general_support_message', 'general_support_event',
      ]]);
      assert.ok(references.rowCount > 0);
      assert.ok(references.rows.every((row) => row.confdeltype === 'r'));
      // This checks retention and SQL integrity, not session revocation enforcement.
    });
  });
});

describe('Guest schema', () => {
  const app = fileURLToPath(new URL('../../', import.meta.url)), requireApp = createRequire(path.join(app, 'package.json'));
  const ts = requireApp('typescript'), { generateDrizzleJson, generateMigration } = requireApp('drizzle-kit/api');

  test('guest reservation, challenge and budget integrity in an owned disposable database', { timeout: 120000 }, async t => {
    const compiled = ts.transpileModule(await readFile(path.join(app, 'src/database/general-support-access.ts'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const loaded = { exports: {} };
    new Function('module', 'exports', 'require', compiled)(loaded, loaded.exports, requireApp);
    const snapshot = generateDrizzleJson(loaded.exports);
    assert.equal(Object.keys(snapshot.tables).length, 3);
    const fixture = await createFixture({ schema: 'empty' });
    t.after(() => fixture.close());
    for (const statement of await generateMigration(generateDrizzleJson({}), snapshot)) await fixture.pool.query(statement);
    const pool = fixture.pool, start = '2026-11-09T00:00:00.123Z', expires = '2026-11-09T00:10:00.123Z';
    async function access(fields = {}) {
      const id = randomUUID(), values = { id, ticket_id: randomUUID(), guest_id: randomUUID(), email: 'synthetic@example.invalid',
        browser_digest: randomUUID().replaceAll('-', '').repeat(2), created_at: start, updated_at: start, ...fields };
      const keys = Object.keys(values);
      return (await pool.query(`INSERT INTO general_support_guest_access(${keys.join(',')}) VALUES(${keys.map((_, index) => `$${index + 1}`).join(',')}) RETURNING *`, Object.values(values))).rows[0];
    }
    async function challenge(accessId, fields = {}) {
      const values = { id: randomUUID(), access_id: accessId, generation: 1, recipient_email: 'synthetic@example.invalid',
        code_digest: 'a'.repeat(64), eligible: true, request_id: randomUUID(), created_at: start, expires_at: expires, ...fields };
      const keys = Object.keys(values);
      return (await pool.query(`INSERT INTO general_support_guest_challenge(${keys.join(',')}) VALUES(${keys.map((_, index) => `$${index + 1}`).join(',')}) RETURNING *`, Object.values(values))).rows[0];
    }
    const rejected = work => assert.rejects(work, error => error.code === '23514');
    await t.test('pending reservations precede tickets but cannot impersonate verified access', async () => {
      const pending = await access(); assert.equal(pending.state, 'pending'); assert.equal(pending.verified_at, null);
      assert.equal((await pool.query("SELECT to_regclass('public.general_support_ticket') AS name")).rows[0].name, null);
      await rejected(() => access({ state: 'verified' }));
      await rejected(() => access({ state: 'pending', verified_at: start, expires_at: expires }));
      await rejected(() => access({ state: 'closed' }));
      const verified = await access({ state: 'verified', verified_at: start, expires_at: '2026-11-09T00:30:00.123Z' });
      assert.equal(verified.state, 'verified');
      await rejected(() => access({ state: 'verified', verified_at: start, expires_at: '2026-11-09T00:30:00.124Z' }));
    });
    await t.test('every access timestamp rejects infinity or broken chronology', async () => {
      for (const fields of [{ created_at: 'infinity', updated_at: 'infinity' }, { updated_at: '-infinity' },
        { updated_at: '2026-11-08T00:00:00Z' }, { state: 'verified', verified_at: '-infinity', expires_at: expires },
        { state: 'verified', verified_at: start, expires_at: 'infinity' }, { state: 'closed', closed_at: 'infinity' }]) await rejected(() => access(fields));
    });
    await t.test('challenge attempts, consumption and all challenge timestamps remain bounded', async () => {
      const row = await access(); await challenge(row.id);
      for (const fields of [{ attempts: 6 }, { created_at: 'infinity' }, { expires_at: 'infinity' },
        { expires_at: start }, { expires_at: '2026-11-09T00:10:00.124Z' },
        { consumed_at: 'infinity', verified_request_id: randomUUID(), verified_request_digest: 'b'.repeat(64) },
        { superseded_at: 'infinity' }, { consumed_at: expires }, { last_attempt_request_id: randomUUID() }]) {
        const reservation = await access();
        await rejected(() => challenge(reservation.id, fields));
      }
      await challenge((await access()).id, { consumed_at: expires, verified_request_id: randomUUID(), verified_request_digest: 'b'.repeat(64), attempts: 5 });
    });
    await t.test('hashed budget keys and their window timestamps reject invalid storage', async () => {
      for (const [key, time, count] of [['plain@email.invalid', start, 0], ['c'.repeat(64), 'infinity', 0], ['d'.repeat(64), start, -1]]) {
        await rejected(() => pool.query('INSERT INTO general_support_guest_budget(key,window_started_at,count) VALUES($1,$2,$3)', [key, time, count]));
      }
    });
  });
});

describe('Delivery', () => {
  const require = createRequire(new URL('../../package.json', import.meta.url));
  const { sql } = require('drizzle-orm');
  const { drizzle } = require('drizzle-orm/node-postgres');
  const deliveryKey = Buffer.alloc(32, 23);
  const origin = 'https://delivery-fixture.example.invalid';

  test('durable general-support delivery on actual disposable PostgreSQL and pg-boss', { timeout: 180000 }, async t => {
    const requireMail = createRequire(new URL('../../../../packages/mail/package.json', import.meta.url));
    const { PgBoss } = requireMail('pg-boss');
    const [
      { createGeneralSupportMailFixture }, { PostgresDeliveryRepository }, { createDeliveryProcessor }, { reviewDeliveries },
      { deliveryQueueName, deliveryReviewReason }, { createDeliveryQueue, enqueueSupportNotice, fromDrizzle, replayDelivery },
    ] = await Promise.all([
      import('./general-support-mail-fixture.mjs'), import('../../../worker/dist/postgres-repository.js'),
      import('../../../worker/dist/process-delivery.js'), import('../../../worker/dist/review.js'),
      import('@jambo-finance/mail/contracts'), import('@jambo-finance/mail/queue'),
    ]);
    const fixture = await createGeneralSupportMailFixture();
    const { pool } = fixture;
    let boss;
    t.after(async () => {
      try { if (boss) await boss.stop({ graceful: true, timeout: 5000 }); }
      finally { await fixture.close(); }
    });
    const database = drizzle(pool);
    const producer = createDeliveryQueue({ deliveryKey });
    const repository = new PostgresDeliveryRepository(pool);
    const requesterId = 'general-delivery-synthetic-requester';
    const staffId = 'general-delivery-synthetic-staff';
    const requesterEmail = 'general-delivery-requester@example.invalid';
    const queueErrors = [];
    const checked = value => { assert.match(value, /^[a-z_]+$/); return `"${value}"`; };
    const query = (runner, text, values) => runner.executeSql ? runner.executeSql(text, values) : runner.query(text, values);
    async function insert(table, fields, runner = pool) {
      const columns = Object.keys(fields);
      const result = await query(runner, `INSERT INTO ${checked(table)} (${columns.map(checked).join(',')})
      VALUES (${columns.map((_, index) => `$${index + 1}`).join(',')}) RETURNING *`, Object.values(fields));
      return result.rows[0];
    }
    async function delivery(id) {
      return (await pool.query('SELECT * FROM mail_delivery WHERE id=$1', [id])).rows[0];
    }
    async function clock() {
      return (await pool.query("SELECT date_trunc('milliseconds',clock_timestamp()) AS now")).rows[0].now;
    }
    const transaction = action => database.transaction(tx => action(fromDrizzle(tx, sql)));
    async function scenario(name, action) {
      await t.test(name, { timeout: 20000 }, async () => {
        // This is only the verified disposable fixture. No worker runs concurrently;
        // queue rows from previous independent scenarios are intentionally isolated.
        await pool.query('DELETE FROM application_jobs.job WHERE name=$1', [deliveryQueueName]);
        await action();
      });
    }
    async function proof({ expired = false } = {}) {
      const now = await clock();
      const created = new Date(now.getTime() - (expired ? 11 * 60_000 : 1000));
      const expiresAt = new Date(now.getTime() + (expired ? -60_000 : 9 * 60_000));
      const ticketId = randomUUID(), guestId = randomUUID(), email = `${randomUUID()}@example.invalid`;
      const access = await insert('general_support_guest_access', {
        ticket_id: ticketId, guest_id: guestId, email, browser_digest: randomBytes(32).toString('hex'),
        created_at: created, updated_at: created,
      });
      const challenge = await insert('general_support_guest_challenge', {
        access_id: access.id, generation: 1, recipient_email: email, code_digest: 'a'.repeat(64),
        eligible: true, request_id: randomUUID(), expires_at: expiresAt, created_at: created,
      });
      const input = { deliveryId: randomUUID(), challengeId: challenge.id, ticketId, guestId,
        generation: 1, recipientEmail: email, locale: 'en', origin, expiresAt, code: '394827' };
      await transaction(db => producer.enqueueProofCode(db, input));
      return { access, challenge, input, id: input.deliveryId };
    }
    async function thread({ guest = false, kind = 'staff-reply', contributionRole = 'staff' } = {}, runner = pool) {
      const guestId = guest ? randomUUID() : null;
      const email = guest ? `${randomUUID()}@example.invalid` : requesterEmail;
      const ticket = await insert('general_support_ticket', {
        requester_user_id: guest ? null : requesterId, requester_guest_id: guestId, requester_email: email,
        subject: 'Synthetic private subject: delivery fixture', creation_request_id: randomUUID(),
        last_message_number: kind === 'staff-reply' ? 2 : 1, revision: kind === 'received' ? 1 : 2,
        ...(kind === 'resolved' ? { status: 'resolved', resolved_by_user_id: staffId, resolved_at: new Date() } : {}),
      }, runner);
      const initial = await insert('general_support_message', {
        ticket_id: ticket.id, message_number: 1, author_user_id: guest ? null : requesterId,
        author_guest_id: guestId, author_role: guest ? 'guest' : 'requester', request_id: ticket.creation_request_id,
        body: 'Synthetic private requester message: not in a notice.',
      }, runner);
      const created = await insert('general_support_event', {
        ticket_id: ticket.id, actor_kind: guest ? 'guest' : 'user', actor_user_id: guest ? null : requesterId,
        actor_session_id: guest ? null : 'synthetic-requester-session', actor_guest_id: guestId,
        actor_proof_id: guest ? randomUUID() : null, request_id: ticket.creation_request_id,
        action: 'ticket.created', revision: 1, message_id: initial.id,
      }, runner);
      let event = created;
      if (kind === 'staff-reply') {
        const actorId = contributionRole === 'requester' ? requesterId : staffId;
        const message = await insert('general_support_message', {
          ticket_id: ticket.id, message_number: 2, author_user_id: actorId, author_role: contributionRole,
          request_id: randomUUID(), body: 'Synthetic private staff message: not in a notice.',
        }, runner);
        event = await insert('general_support_event', {
          ticket_id: ticket.id, actor_kind: 'user', actor_user_id: actorId, actor_session_id: 'synthetic-staff-session',
          request_id: message.request_id, action: 'message.created', previous_revision: 1, revision: 2, message_id: message.id,
        }, runner);
      } else if (kind === 'resolved') {
        event = await insert('general_support_event', {
          ticket_id: ticket.id, actor_kind: 'user', actor_user_id: staffId, actor_session_id: 'synthetic-staff-session',
          request_id: randomUUID(), action: 'ticket.resolved', previous_revision: 1, revision: 2,
        }, runner);
      }
      return { ticket, event, email, guestId, kind };
    }
    async function notice(source, changes = {}, runner) {
      const input = { deliveryId: randomUUID(), eventId: source.event.id, ticketId: source.ticket.id,
        recipient: source.guestId ? { userId: null, guestId: source.guestId } : { userId: requesterId, guestId: null },
        recipientEmail: source.email, locale: 'sw', origin, kind: source.kind, ...changes };
      if (runner) await enqueueSupportNotice(runner, input);
      else await transaction(db => enqueueSupportNotice(db, input));
      return { id: input.deliveryId, input };
    }
    function processor({ sender, customRepository = repository } = {}) {
      const messages = [], logs = [];
      const process = createDeliveryProcessor({ repository: customRepository, deliveryKey, origin,
        async send(message, signal) {
          assert.ok(signal); messages.push(message);
          return sender ? sender(message) : 'synthetic-ses-acceptance';
        }, log(event) { logs.push(event); } });
      return { process, messages, logs };
    }
    async function failedQueueJob(id) {
      await pool.query('UPDATE application_jobs.job SET retry_limit=0 WHERE name=$1 AND id=$2', [deliveryQueueName, id]);
      const jobs = await boss.fetch(deliveryQueueName, { batchSize: 25 });
      const job = jobs.find(value => value.id === id);
      assert.ok(job, 'The actual library claims the fixture job');
      await boss.fail(deliveryQueueName, job, { code: 'synthetic-reviewed-failure' });
      const row = (await pool.query('SELECT state FROM application_jobs.job WHERE name=$1 AND id=$2', [deliveryQueueName, id])).rows[0];
      assert.equal(row.state, 'failed');
    }
    const review = (row, extra = {}) => transaction(db => replayDelivery(db, {
      deliveryId: row.id, expectedRevision: row.revision, reviewId: randomUUID(), acknowledgeDuplicateRisk: true, ...extra,
    }));

    await insert('user', { id: requesterId, name: 'Synthetic Requester', email: requesterEmail, email_verified: true });
    await insert('user', { id: staffId, name: 'Synthetic Staff', email: 'general-delivery-staff@example.invalid', email_verified: true });
    const authBefore = (await pool.query('SELECT * FROM "user" ORDER BY id')).rows;
    boss = new PgBoss({ db: { executeSql: (text, values) => pool.query(text, values) }, schema: 'application_jobs',
      migrate: false, createSchema: false, supervise: false, schedule: false, useListenNotify: false, persistWarnings: false });
    boss.on('error', error => queueErrors.push(error));
    await boss.start({ attempts: 1 });
    assert.equal(await boss.schemaVersion(), 46);

    await scenario('domain row, delivery intent and ID-only job roll back on the same Drizzle transaction', async () => {
      let rolledTicket, rolledDelivery;
      await assert.rejects(transaction(async db => {
        const source = await thread({ kind: 'received' }, db); rolledTicket = source.ticket.id;
        const queued = await notice(source, {}, db); rolledDelivery = queued.id;
        throw new Error('synthetic rollback marker');
      }), /synthetic rollback marker/);
      assert.equal((await pool.query('SELECT id FROM general_support_ticket WHERE id=$1', [rolledTicket])).rowCount, 0);
      assert.equal((await pool.query('SELECT id FROM mail_delivery WHERE id=$1', [rolledDelivery])).rowCount, 0);
      assert.equal((await pool.query("SELECT id FROM application_jobs.job WHERE data->>'deliveryId'=$1", [rolledDelivery])).rowCount, 0);
    });

    await scenario('documented producer rows are ID-only and actual pg-boss fetches/completes immediate and expiry jobs', async () => {
      const value = await proof();
      const jobs = (await pool.query("SELECT * FROM application_jobs.job WHERE data->>'deliveryId'=$1 ORDER BY start_after", [value.id])).rows;
      assert.equal(jobs.length, 2); assert.notEqual(jobs[0].id, jobs[1].id);
      for (const row of jobs) {
        assert.deepEqual(row.data, { deliveryId: value.id }); assert.equal(row.policy, 'standard');
        assert.equal(row.retry_limit, 5); assert.equal(row.retry_delay, 30); assert.equal(row.retry_delay_max, 900);
        assert.equal(row.retry_backoff, true); assert.equal(row.expire_seconds, 120); assert.equal(row.deletion_seconds, 604800);
        assert.ok(!JSON.stringify(row.data).includes(value.input.code));
        assert.ok(!JSON.stringify(row.data).includes(value.input.recipientEmail));
      }
      const immediate = await boss.fetch(deliveryQueueName, { batchSize: 25 });
      assert.equal(immediate.length, 1); assert.equal(immediate[0].id, value.id);
      await boss.complete(deliveryQueueName, immediate[0]);
      assert.equal((await boss.fetch(deliveryQueueName)).length, 0, 'Delayed expiry work stays delayed');
      const expiry = await boss.fetch(deliveryQueueName, { ignoreStartAfter: true });
      assert.equal(expiry.length, 1); assert.equal(expiry[0].id, jobs[1].id);
      await boss.complete(deliveryQueueName, expiry[0]);
    });

    await scenario('pending NULL access expiry sends its current code once and saved acceptance prevents acknowledgement-loss resend', async () => {
      const value = await proof(), work = processor();
      assert.equal(value.access.expires_at, null);
      assert.equal((await work.process(value.id)).state, 'accepted');
      assert.equal((await work.process(value.id)).state, 'already-terminal');
      assert.equal(work.messages.length, 1); assert.ok(work.messages[0].html.includes(value.input.code));
      const row = await delivery(value.id);
      assert.equal(row.state, 'accepted'); assert.equal(row.attempts, 1); assert.equal(row.attempt_token, null);
      assert.equal(row.provider_message_id, 'synthetic-ses-acceptance'); assert.equal(row.encrypted_payload, null);
      assert.equal(row.payload_purge_reason, 'accepted'); assert.ok(row.payload_purged_at);
      const logs = JSON.stringify(work.logs);
      for (const privateValue of [value.input.code, value.input.recipientEmail, value.input.challengeId, value.input.ticketId, 'synthetic-ses-acceptance']) assert.ok(!logs.includes(privateValue));
    });

    await scenario('a provider timeout holds the notice and duplicate queue work does not send it', async () => {
      const value = await notice(await thread());
      const work = processor({ sender() { throw new Error('Synthetic private transport detail'); } });
      assert.equal((await work.process(value.id)).state, 'failed');
      const held = await delivery(value.id);
      assert.equal(held.state, 'failed'); assert.equal(held.attempts, 1);
      assert.equal(held.last_failure_code, 'transport-failed'); assert.ok(held.failed_at);
      assert.equal(held.attempt_token, null);
      assert.equal((await work.process(value.id)).state, 'failed');
      assert.equal(work.messages.length, 1);
    });

    await scenario('known pre-send failures retain their bounded retry budget', async () => {
      const value = await notice(await thread());
      const work = processor({ customRepository: {
        claim: id => repository.claim(id),
        async eligibility() { throw new Error('Synthetic eligibility interruption'); },
        failed: (record, code, terminal) => repository.failed(record, code, terminal),
      } });
      for (let attempt = 0; attempt < 6; attempt++) await assert.rejects(work.process(value.id), /retry or review/);
      const row = await delivery(value.id); assert.equal(row.state, 'failed'); assert.equal(row.attempts, 6);
      assert.equal(row.last_failure_code, 'eligibility-unavailable'); assert.ok(row.failed_at);
      assert.equal((await work.process(value.id)).state, 'already-terminal'); assert.equal(work.messages.length, 0);
    });

    await scenario('receipt and hold write loss recover through an expired lease without resending', async () => {
      const value = await notice(await thread());
      const interrupted = processor({ customRepository: {
        claim: id => repository.claim(id), eligibility: record => repository.eligibility(record),
        skipped: (record, reason) => repository.skipped(record, reason),
        async failed() { throw new Error('Synthetic hold write unavailable'); },
        async accepted() { throw new Error('Synthetic acceptance-receipt interruption'); },
      } });
      await assert.rejects(interrupted.process(value.id), /hold write unavailable/);
      const ambiguous = await delivery(value.id); assert.equal(ambiguous.state, 'sending');
      assert.equal(ambiguous.provider_message_id, null); assert.equal(ambiguous.last_failure_code, null);
      assert.equal(interrupted.messages.length, 1); assert.ok(!interrupted.logs.some(row => row.state === 'accepted'));
      await pool.query("UPDATE mail_delivery SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [value.id]);
      const recovery = processor(); assert.equal((await recovery.process(value.id)).state, 'failed');
      assert.equal(recovery.messages.length, 0);
      const held = await delivery(value.id);
      assert.equal(held.attempts, 1); assert.equal(held.last_failure_code, 'transport-failed');
    });

    await scenario('a committed receipt survives a lost database acknowledgement', async () => {
      const value = await notice(await thread());
      const work = processor({ customRepository: {
        claim: id => repository.claim(id), eligibility: record => repository.eligibility(record),
        failed: (record, code, terminal) => repository.failed(record, code, terminal),
        async accepted(record, id) {
          assert.equal(await repository.accepted(record, id), true);
          throw new Error('Synthetic acknowledgement lost after commit');
        },
      } });
      await assert.rejects(work.process(value.id), /retry or review/);
      assert.equal((await work.process(value.id)).state, 'already-terminal');
      assert.equal((await delivery(value.id)).state, 'accepted'); assert.equal(work.messages.length, 1);
    });

    await scenario('concurrent claims serialize and an expired lease is held while old writes stay fenced', async () => {
      const value = await notice(await thread());
      const claims = await Promise.allSettled([repository.claim(value.id), repository.claim(value.id)]);
      assert.equal(claims.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(claims.filter(result => result.status === 'rejected').length, 1);
      const original = claims.find(result => result.status === 'fulfilled').value;
      await pool.query("UPDATE mail_delivery SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [value.id]);
      assert.equal(await repository.claim(value.id), 'review-required');
      assert.equal(await repository.accepted(original, 'stale-provider-id'), false);
      assert.equal(await repository.failed(original, 'transport-failed', true), false);
      assert.equal(await repository.skipped(original, 'recipient-unavailable'), false);
      assert.equal((await delivery(value.id)).attempt_token, null);
      assert.equal((await delivery(value.id)).state, 'failed');
    });

    await scenario('expired, superseded, consumed and ineligible challenges are skipped without sending', async () => {
      for (const kind of ['expired', 'superseded', 'consumed', 'revoked']) {
        const value = await proof();
        if (kind === 'expired') {
          const now = await clock();
          await pool.query('UPDATE general_support_guest_challenge SET created_at=$2,expires_at=$3 WHERE id=$1',
            [value.challenge.id, new Date(now.getTime() - 11 * 60_000), new Date(now.getTime() - 60_000)]);
        }
        if (kind === 'superseded') await pool.query('UPDATE general_support_guest_challenge SET superseded_at=clock_timestamp() WHERE id=$1', [value.challenge.id]);
        if (kind === 'consumed') await pool.query('UPDATE general_support_guest_challenge SET consumed_at=clock_timestamp(),verified_request_id=$2,verified_request_digest=$3 WHERE id=$1', [value.challenge.id, randomUUID(), 'b'.repeat(64)]);
        if (kind === 'revoked') await pool.query('UPDATE general_support_guest_challenge SET eligible=false WHERE id=$1', [value.challenge.id]);
        const work = processor(); assert.equal((await work.process(value.id)).reason, kind);
        assert.equal(work.messages.length, 0); const row = await delivery(value.id);
        assert.equal(row.state, 'skipped'); assert.equal(row.encrypted_payload, null); assert.equal(row.payload_purge_reason, 'skipped');
      }
    });

    await scenario('generation changes and contact mismatches cannot reuse a previously queued code', async () => {
      const generation = await proof();
      await pool.query('UPDATE general_support_guest_access SET challenge_generation=2 WHERE id=$1', [generation.access.id]);
      const work = processor(); assert.equal((await work.process(generation.id)).reason, 'superseded');
      const contact = await proof();
      await pool.query('UPDATE general_support_guest_challenge SET recipient_email=$2 WHERE id=$1', [contact.challenge.id, 'other@example.invalid']);
      assert.equal((await work.process(contact.id)).reason, 'recipient-unavailable'); assert.equal(work.messages.length, 0);
    });

    await scenario('durable expiry cleanup purges failed and live-attempt ciphertext without replacing state or token', async () => {
      for (const state of ['failed', 'sending']) {
        const value = await proof({ expired: true }), token = randomUUID();
        if (state === 'failed') await pool.query("UPDATE mail_delivery SET state='failed',failed_at=clock_timestamp(),last_failure_code='transport-failed' WHERE id=$1", [value.id]);
        else await pool.query("UPDATE mail_delivery SET state='sending',attempts=1,attempt_token=$2,lease_expires_at=clock_timestamp()+interval '1 minute',last_attempt_at=clock_timestamp() WHERE id=$1", [value.id, token]);
        const before = await delivery(value.id);
        assert.equal(await repository.claim(value.id), state === 'failed' ? 'review-required' : null);
        const after = await delivery(value.id); assert.equal(after.encrypted_payload, null); assert.equal(after.payload_purge_reason, 'expired');
        assert.equal(after.state, before.state); assert.equal(after.attempt_token, before.attempt_token);
        assert.deepEqual(after.lease_expires_at, before.lease_expires_at); assert.deepEqual(after.failed_at, before.failed_at);
        assert.equal(after.last_failure_code, before.last_failure_code); assert.ok(after.payload_purged_at >= after.created_at);
      }
    });

    await scenario('successful consumption and ciphertext purge are atomic even while a delivery lease is live', async () => {
      const value = await proof(); const claimed = await repository.claim(value.id);
      const consume = db => query(db, `UPDATE general_support_guest_challenge SET consumed_at=clock_timestamp(),
      verified_request_id=$2,verified_request_digest=$3 WHERE id=$1`, [value.challenge.id, randomUUID(), 'c'.repeat(64)]);
      const purge = db => query(db, `UPDATE mail_delivery SET encrypted_payload=NULL,payload_purged_at=clock_timestamp(),
      payload_purge_reason='consumed',revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`, [value.id]);
      await assert.rejects(transaction(async db => { await consume(db); await purge(db); throw new Error('synthetic consume rollback'); }), /consume rollback/);
      assert.equal((await pool.query('SELECT consumed_at FROM general_support_guest_challenge WHERE id=$1', [value.challenge.id])).rows[0].consumed_at, null);
      assert.ok((await delivery(value.id)).encrypted_payload);
      await transaction(async db => { await consume(db); await purge(db); });
      const row = await delivery(value.id); assert.equal(row.state, 'sending'); assert.equal(row.attempt_token, claimed.attemptToken);
      assert.equal(row.payload_purge_reason, 'consumed'); assert.equal(row.encrypted_payload, null);
      await pool.query("UPDATE mail_delivery SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [value.id]);
      const work = processor();
      // Consumption proves the code is unusable. It does not establish what
      // happened to the previous provider request.
      assert.equal((await work.process(value.id)).reason, 'transport-failed');
      assert.equal(work.messages.length, 0);
      const held = await delivery(value.id);
      assert.equal(held.state, 'failed');
      assert.equal(held.attempt_token, null);
      assert.equal(held.encrypted_payload, null);
      assert.equal(held.payload_purge_reason, 'consumed');
    });

    await scenario('guest notice uses exact retained verified contact even after browser access closes', async () => {
      const source = await thread({ guest: true }), value = await notice(source);
      const now = await clock(), created = new Date(now.getTime() - 61 * 60_000), verified = new Date(now.getTime() - 60 * 60_000);
      await insert('general_support_guest_access', { ticket_id: source.ticket.id, guest_id: source.guestId,
        email: source.email, browser_digest: randomBytes(32).toString('hex'), state: 'closed',
        created_at: created, updated_at: now, verified_at: verified,
        expires_at: new Date(verified.getTime() + 30 * 60_000), closed_at: now });
      const work = processor(); assert.equal((await work.process(value.id)).state, 'accepted');
      assert.ok(work.messages[0].html.includes(`/sw/support/${source.ticket.id}`));
      const unverified = await notice(await thread({ guest: true }));
      assert.equal((await work.process(unverified.id)).reason, 'recipient-unavailable'); assert.equal(work.messages.length, 1);
    });

    await scenario('wrong-ticket events and requester-authored messages cannot become staff-reply notices', async () => {
      const a = await thread(), b = await thread();
      const wrongTicket = await notice(a, { eventId: b.event.id }), requesterMessage = await notice(await thread({ contributionRole: 'requester' }));
      const work = processor();
      assert.equal((await work.process(wrongTicket.id)).reason, 'source-unavailable');
      assert.equal((await work.process(requesterMessage.id)).reason, 'source-unavailable'); assert.equal(work.messages.length, 0);
    });

    await scenario('exact producer retries retain one intent and changed correlation is rejected', async () => {
      const source = await thread({ kind: 'received' }), value = await notice(source);
      assert.equal(await transaction(db => enqueueSupportNotice(db, value.input)), value.id);
      assert.equal((await pool.query('SELECT id FROM mail_delivery WHERE source_id=$1', [source.event.id])).rowCount, 1);
      assert.equal((await pool.query("SELECT id FROM application_jobs.job WHERE data->>'deliveryId'=$1", [value.id])).rowCount, 1);
      await assert.rejects(transaction(db => enqueueSupportNotice(db, { ...value.input, recipientEmail: 'other@example.invalid' })), /correlation conflicts/);
      const code = await proof(); await transaction(db => producer.enqueueProofCode(db, code.input));
      assert.equal((await pool.query("SELECT id FROM application_jobs.job WHERE data->>'deliveryId'=$1", [code.id])).rowCount, 2);
      await assert.rejects(transaction(db => producer.enqueueProofCode(db, { ...code.input, code: '000000' })), /payload conflicts/);
    });

    await scenario('reviewed replay requires settled failure, current revision, explicit acknowledgement and no queued work', async () => {
      const value = await notice(await thread()); const claim = await repository.claim(value.id);
      assert.equal(await repository.failed(claim, 'transport-failed', true), true);
      let row = await delivery(value.id);
      await assert.rejects(review(row), /not eligible/, 'An original created job prevents replay');
      const missingFailure = await notice(await thread());
      const missingClaim = await repository.claim(missingFailure.id); await repository.failed(missingClaim, 'transport-failed', true);
      await pool.query('DELETE FROM application_jobs.job WHERE name=$1 AND id=$2', [deliveryQueueName, missingFailure.id]);
      await assert.rejects(review(await delivery(missingFailure.id)), /not eligible/, 'No retained settled failed job means no replay');
      await failedQueueJob(value.id); row = await delivery(value.id);
      await assert.rejects(review(row, { expectedRevision: row.revision + 1 }), /not eligible/);
      await assert.rejects(review(row, { acknowledgeDuplicateRisk: false }), /acknowledgement required/);
      const blocker = randomUUID();
      await pool.query('INSERT INTO application_jobs.job(id,name,data,policy) VALUES ($1,$2,$3::jsonb,\'standard\')', [blocker, deliveryQueueName, JSON.stringify({ deliveryId: value.id })]);
      await assert.rejects(review(row), /not eligible/);
      await pool.query('DELETE FROM application_jobs.job WHERE name=$1 AND id=$2', [deliveryQueueName, blocker]);
      const jobId = await review(row); assert.notEqual(jobId, value.id);
      const replayed = await delivery(value.id); assert.equal(replayed.state, 'pending'); assert.equal(replayed.attempts, 0);
      assert.equal(replayed.replay_count, 1); assert.ok(replayed.replay_review_id); assert.equal(replayed.attempt_token, null);
      assert.deepEqual((await pool.query('SELECT data FROM application_jobs.job WHERE name=$1 AND id=$2', [deliveryQueueName, jobId])).rows[0].data, { deliveryId: value.id });
      await assert.rejects(review(row), /not eligible/);
      const work = processor(); assert.equal((await work.process(value.id)).state, 'accepted');
    });

    await scenario('only a queue settlement with the review marker admits replay of a held delivery', async () => {
      for (const reason of ['ordinary-completion', deliveryReviewReason]) {
        const value = await notice(await thread());
        const work = processor({ sender() { throw new Error('Synthetic ambiguous acceptance'); } });
        assert.equal((await work.process(value.id)).state, 'failed');
        const jobs = await boss.fetch(deliveryQueueName, { batchSize: 100, includeMetadata: true });
        const job = jobs.find(row => row.id === value.id);
        assert.ok(job);
        await boss.complete(deliveryQueueName, { id: job.id, retryCount: job.retryCount }, { reason });
        const queue = (await pool.query('SELECT state,output FROM application_jobs.job WHERE id=$1', [value.id])).rows[0];
        assert.deepEqual(queue, { state: 'completed', output: { reason } });
        const held = await delivery(value.id);
        if (reason === deliveryReviewReason) assert.notEqual(await review(held), value.id);
        else await assert.rejects(review(held), /not eligible/);
        assert.equal(work.messages.length, 1);
      }
    });

    await scenario('proof-code replay is refused and inspection contains only safe failure metadata', async () => {
      const value = await proof(); const claim = await repository.claim(value.id);
      await repository.failed(claim, 'transport-failed', true);
      await failedQueueJob(value.id);
      await pool.query("DELETE FROM application_jobs.job WHERE name=$1 AND data->>'deliveryId'=$2 AND id!=$2::uuid", [deliveryQueueName, value.id]);
      await assert.rejects(review(await delivery(value.id)), /not eligible/);
      const address = new URL('postgresql://localhost/postgres');
      address.username = pool.options.user; address.searchParams.set('host', fixture.directory);
      address.searchParams.set('port', String(pool.options.port));
      const inspected = await reviewDeliveries(['inspect'], address.href);
      assert.ok(inspected.some(row => row.id === value.id));
      const publicMetadata = JSON.stringify(inspected);
      for (const privateValue of [value.input.code, value.input.recipientEmail, value.input.challengeId,
        value.input.ticketId, 'Synthetic private', 'synthetic-ses-acceptance']) assert.ok(!publicMetadata.includes(privateValue));
      for (const row of inspected) for (const key of Object.keys(row)) assert.ok(!['recipient_email', 'encrypted_payload', 'code_digest', 'provider_message_id', 'ticket_id'].includes(key));
    });

    assert.deepEqual((await pool.query('SELECT * FROM "user" ORDER BY id')).rows, authBefore, 'Worker delivery does not mutate Auth identities');
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM session')).rows[0].count, 0);
    assert.deepEqual(queueErrors, [], 'Actual pg-boss lifecycle raised no unobserved errors');
  });
});

describe('Notifications', () => {
  const require = createRequire(new URL('../../package.json', import.meta.url)), { Pool } = require('pg');
  const { Headers, Request } = globalThis;
  const webRole = 'fixture_general_support_mail_web', workerRole = 'fixture_general_support_mail_worker';
  const environment = { GENERAL_SUPPORT_PROOF_KEY: Buffer.alloc(32, 17).toString('base64'),
    MAIL_DELIVERY_KEY: Buffer.alloc(32, 29).toString('base64'), PUBLIC_APP_ORIGIN: 'https://shared-support-portal.example.invalid' };

  test('default ticket notices and production guest proof compose with restricted durable mail', { timeout: 180000 }, async t => {
    const [
      { createGeneralSupportMailFixture }, { PostgresDeliveryRepository }, { createDeliveryProcessor }, { decryptProofCode, readDeliveryKey },
    ] = await Promise.all([
      import('./general-support-mail-fixture.mjs'), import('../../../worker/dist/postgres-repository.js'),
      import('../../../worker/dist/process-delivery.js'), import('@jambo-finance/mail/crypto'),
    ]);
    const deliveryKey = readDeliveryKey(environment.MAIL_DELIVERY_KEY);
    const fixture = await createGeneralSupportMailFixture(), owner = fixture.pool;
    let pool, workerPool, runtime;
    t.after(async () => {
      runtime?.close();
      try { await Promise.all([pool?.end(), workerPool?.end()].filter(Boolean)); }
      finally { await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); }
    });
    // This fixture starts only its owned PostgreSQL cluster. Its real application
    // and queue producers run; the worker's send boundary records synthetic sends.
    // No application environment file, real account, recipient or provider is used.
    await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    for (const role of [webRole, workerRole]) await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT
    NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    for (const statement of [...buildNeonRuntimeGrantStatements(webRole, { staffWorkspace: true }),
      ...buildGeneralSupportGrantStatements(webRole), ...buildGeneralSupportMailGrantStatements(webRole, 'web')]) await owner.query(statement);
    for (const statement of buildGeneralSupportMailGrantStatements(workerRole, 'worker')) await owner.query(statement);
    pool = new Pool({ ...owner.options, user: webRole, max: 4, application_name: 'general_support_mail_web_fixture' });
    workerPool = new Pool({ ...owner.options, user: workerRole, max: 2, application_name: 'general_support_mail_worker_fixture' });
    runtime = await createGeneralSupportRuntime(pool, { fixtureOwnerPool: owner, mail: true, mailOrigin: environment.PUBLIC_APP_ORIGIN });
    const services = runtime.createGeneralSupportServices(), origin = runtime.caseRequestOrigin;
    async function person(admin = false) {
      const value = await runtime.seed(), authenticatorVersion = randomUUID(), recoveryVersion = randomUUID();
      if (admin) {
        await owner.query("INSERT INTO staff_workspace_membership(user_id,state,role) VALUES($1,'active','admin')", [value.userId]);
        await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
        revision,staff_status,can_handle_support,can_manage_support)
        VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
      }
      await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
      recovery_codes_acknowledged_version=$3 WHERE id=$1`, [value.userId, authenticatorVersion, recoveryVersion]);
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'SYNTHETIC_UNUSED_FACTOR','SYNTHETIC_UNUSED_CODES',true)`, [randomUUID(), value.userId]);
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$2 WHERE id=$1`, [value.sessionId, authenticatorVersion]);
      const [account] = (await owner.query('SELECT email FROM "user" WHERE id=$1', [value.userId])).rows;
      return Object.assign(value, { email: account.email });
    }
    const admin = await person(true), requester = await person();
    function headers(person, locale = 'en') {
      const value = new Headers(person.headers); value.set('x-jambo-finance-locale', locale); return value;
    }
    const viewer = person => ({ expectedViewerUserId: person.userId });
    const staff = person => ({ ...viewer(person), staffRevision: 1, membershipRevision: 1 });
    const create = (person = requester, input = {}, locale = 'sw') => services.createTicket(headers(person, locale), {
      subject: 'Synthetic notification question', body: 'Synthetic private initial content', requestId: randomUUID(), ...viewer(person), ...input,
    });
    const replyStaff = (ticketId, input = {}, person = admin) => services.replyAsStaff(headers(person, 'en'), {
      ticketId, body: 'Synthetic private staff response', requestId: randomUUID(), ...staff(person), ...input,
    });
    const ticketState = async id => (await owner.query('SELECT revision,status,last_message_number FROM general_support_ticket WHERE id=$1', [id])).rows[0];
    const notices = async id => (await owner.query("SELECT * FROM mail_delivery WHERE ticket_id=$1 AND kind!='proof-code' ORDER BY created_at,id", [id])).rows;
    const counts = async () => (await owner.query(`SELECT
    (SELECT count(*)::int FROM general_support_ticket) AS tickets,
    (SELECT count(*)::int FROM general_support_message) AS messages,
    (SELECT count(*)::int FROM general_support_event) AS events,
    (SELECT count(*)::int FROM general_support_notification_preference) AS preferences,
    (SELECT count(*)::int FROM mail_delivery) AS deliveries,
    (SELECT count(*)::int FROM application_jobs.job) AS jobs`)).rows[0];
    const repository = new PostgresDeliveryRepository(workerPool);
    function processor() {
      const messages = [];
      const process = createDeliveryProcessor({ repository, deliveryKey, origin: environment.PUBLIC_APP_ORIGIN,
        async send(message, signal) { assert.ok(signal); messages.push(message); return 'synthetic-general-support-acceptance'; }, log() {} });
      return { process, messages };
    }
    async function resolve(ticketId, input = {}) {
      return services.resolveTicket(headers(admin), { ticketId, expectedRevision: (await ticketState(ticketId)).revision,
        requestId: randomUUID(), ...staff(admin), ...input });
    }

    await t.test('candidate web and worker roles cannot cross the Auth, history or queue lifecycle boundary', async () => {
      // Native Auth already owns email-verification writes in its base profile.
      // General adds only its domain/mail rights and must preserve that baseline.
      for (const statement of buildGeneralSupportMailGrantStatements(webRole, 'web')) {
        const table = statement.match(/ON TABLE "public"\."([^"]+)"/)?.[1];
        if (table) assert.ok(table.startsWith('general_support_') || table === 'mail_delivery');
      }
      assert.equal((await pool.query("SELECT has_column_privilege(current_user,'public.\"user\"','email_verified','UPDATE') AS allowed")).rows[0].allowed, true);
      for (const statement of ['UPDATE "user" SET email=email WHERE false',
        'DELETE FROM general_support_ticket WHERE false', 'UPDATE general_support_message SET body=body WHERE false',
        'UPDATE application_jobs.job SET state=state WHERE false', 'DELETE FROM mail_delivery WHERE false']) {
        await assert.rejects(() => pool.query(statement), error => error.code === '42501');
      }
      for (const statement of ['SELECT code_digest FROM general_support_guest_challenge WHERE false', 'SELECT * FROM session WHERE false',
        'UPDATE "user" SET email_verified=true WHERE false', 'UPDATE general_support_ticket SET status=status WHERE false',
        'DELETE FROM general_support_event WHERE false', 'CREATE TABLE forbidden_mail_worker_table(id integer)']) {
        await assert.rejects(() => workerPool.query(statement), error => error.code === '42501');
      }
    });

    await t.test('only receipt, staff reply and resolution enqueue once in retained requester language', async () => {
      const creationInput = { requestId: randomUUID() }, created = await create(requester, creationInput);
      assert.equal((await create(requester, creationInput)).eventId, created.eventId);
      let rows = await notices(created.ticketId); assert.deepEqual(rows.map(row => row.kind), ['received']);
      const requesterInput = { ticketId: created.ticketId, body: 'Synthetic requester follow-up', requestId: randomUUID(), ...viewer(requester) };
      await services.replyAsRequester(headers(requester), requesterInput);
      const replyInput = { requestId: randomUUID() }, reply = await replyStaff(created.ticketId, replyInput);
      assert.equal((await replyStaff(created.ticketId, replyInput)).eventId, reply.eventId);
      const assignment = { ticketId: created.ticketId, expectedRevision: (await ticketState(created.ticketId)).revision,
        requestId: randomUUID(), ...staff(admin), targetUserId: admin.userId, targetStaffRevision: 1, targetMembershipRevision: 1 };
      await services.assignTicket(headers(admin), assignment);
      const transition = { requestId: randomUUID(), expectedRevision: (await ticketState(created.ticketId)).revision };
      const resolved = await resolve(created.ticketId, transition);
      assert.equal((await resolve(created.ticketId, transition)).eventId, resolved.eventId);
      await services.reopenTicket(headers(requester), { ticketId: created.ticketId, expectedRevision: resolved.revision,
        requestId: randomUUID(), ...viewer(requester) });
      rows = await notices(created.ticketId);
      assert.deepEqual(rows.map(row => row.kind), ['received', 'staff-reply', 'resolved']);
      for (const row of rows) {
        assert.equal(row.locale, 'sw'); assert.equal(row.requester_user_id, requester.userId); assert.equal(row.requester_guest_id, null);
        assert.equal(row.recipient_email, requester.email); assert.equal(row.encrypted_payload, null); assert.equal(row.origin, environment.PUBLIC_APP_ORIGIN);
        const jobs = (await owner.query("SELECT data FROM application_jobs.job WHERE data->>'deliveryId'=$1", [row.id])).rows;
        assert.deepEqual(jobs, [{ data: { deliveryId: row.id } }]);
        assert.ok(!JSON.stringify(jobs).includes('Synthetic private'));
      }
      assert.equal((await owner.query('SELECT locale FROM general_support_notification_preference WHERE ticket_id=$1', [created.ticketId])).rows[0].locale, 'sw');
      const work = processor(); assert.equal((await work.process(rows[0].id)).state, 'accepted');
      assert.ok(work.messages[0].html.includes(`${environment.PUBLIC_APP_ORIGIN}/sw/account/support/${created.ticketId}`));
    });

    await t.test('an Admin staff contribution to their own requester ticket has no self-reply notice', async () => {
      const created = await create(admin);
      await replyStaff(created.ticketId, {}, admin);
      const view = await services.readTicket(headers(admin), { ticketId: created.ticketId });
      assert.equal(view.messages.at(-1).author.role, 'admin');
      assert.deepEqual((await notices(created.ticketId)).map(row => row.kind), ['received']);
    });

    await t.test('real delivery and queue insertion failures roll back the whole default create operation', async () => {
      await owner.query(`CREATE FUNCTION fixture_reject_general_mail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Synthetic atomic-mail failure'; END $$`);
      try {
        for (const table of ['public.mail_delivery', 'application_jobs.job']) {
          const before = await counts();
          await owner.query(`CREATE TRIGGER fixture_reject_general_mail BEFORE INSERT ON ${table}
          FOR EACH ROW EXECUTE FUNCTION fixture_reject_general_mail()`);
          try { await assert.rejects(() => create()); }
          finally { await owner.query(`DROP TRIGGER fixture_reject_general_mail ON ${table}`); }
          assert.deepEqual(await counts(), before, 'No ticket, body, event, preference, delivery or job survives enqueue failure');
        }
      } finally { await owner.query('DROP FUNCTION fixture_reject_general_mail()'); }
    });

    await t.test('worker rechecks the current verified native recipient before sending default-produced notices', async () => {
      for (const change of ['email', 'verification']) {
        const created = await create(), [notice] = await notices(created.ticketId), work = processor();
        if (change === 'email') await owner.query('UPDATE "user" SET email=$2 WHERE id=$1', [requester.userId, `changed-${randomUUID()}@example.invalid`]);
        else await owner.query('UPDATE "user" SET email_verified=false WHERE id=$1', [requester.userId]);
        try {
          const result = await work.process(notice.id);
          assert.equal(result.state, 'skipped'); assert.equal(result.reason, 'recipient-unavailable'); assert.equal(work.messages.length, 0);
        } finally { await owner.query('UPDATE "user" SET email=$2,email_verified=true WHERE id=$1', [requester.userId, requester.email]); }
      }
    });

    await t.test('production guest HTTP issues, redeems, consumes and uses one ticket without account authority', async guestTest => {
      const authCounts = async () => (await owner.query(`SELECT
      (SELECT count(*)::int FROM "user") AS users,(SELECT count(*)::int FROM session) AS sessions,
      (SELECT count(*)::int FROM account) AS accounts,(SELECT count(*)::int FROM two_factor) AS factors,
      (SELECT count(*)::int FROM verification) AS verifications`)).rows[0];
      const authBefore = await authCounts();
      const guests = runtime.createGuestRuntime(environment), handle = runtime.createGuestRequestHandler({ origin, services: guests });
      let cookie = '';
      async function send(operation, input, expectedStatus = 200) {
        const response = await handle(new Request(`${origin}/api/general-support/guest`, { method: 'POST',
          headers: { host: new URL(origin).host, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
            'x-forwarded-for': '192.0.2.89', 'x-jambo-finance-locale': 'sw', cookie }, body: JSON.stringify({ operation, input }) }));
        assert.equal(response.status, expectedStatus);
        if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
        const value = await response.json();
        return expectedStatus === 200 ? value.data : value;
      }
      assert.equal((await send('status', {})).state, 'required');
      const challengeInput = { email: `general-guest-${randomUUID()}@example.invalid`, locale: 'sw', requestId: randomUUID() };
      const pending = await send('challenge', challengeInput), replay = await send('challenge', challengeInput);
      assert.equal(replay.challenge.id, pending.challenge.id); assert.equal(pending.binding, null); assert.equal(pending.ticketCreated, false);
      const [delivery] = (await owner.query("SELECT * FROM mail_delivery WHERE kind='proof-code' AND source_id=$1", [pending.challenge.id])).rows;
      assert.ok(delivery); assert.ok(delivery.encrypted_payload); assert.equal(delivery.state, 'pending'); assert.equal(delivery.origin, environment.PUBLIC_APP_ORIGIN);
      const code = decryptProofCode(delivery.encrypted_payload, { id: delivery.id, sourceId: delivery.source_id,
        ticketId: delivery.ticket_id, requesterGuestId: delivery.requester_guest_id, challengeGeneration: delivery.challenge_generation,
        recipientEmail: delivery.recipient_email, expiresAt: delivery.expires_at }, deliveryKey);
      const proofJobs = (await owner.query("SELECT data FROM application_jobs.job WHERE data->>'deliveryId'=$1", [delivery.id])).rows;
      assert.equal(proofJobs.length, 2); for (const job of proofJobs) assert.deepEqual(job.data, { deliveryId: delivery.id });
      const wrong = code === '000000' ? '999999' : '000000';
      assert.equal((await send('verify', { challengeId: pending.challenge.id, code: wrong, requestId: randomUUID() }, 400)).code, 'GENERAL_GUEST_CODE_INVALID');
      assert.ok((await owner.query('SELECT encrypted_payload FROM mail_delivery WHERE id=$1', [delivery.id])).rows[0].encrypted_payload);
      const lease = await repository.claim(delivery.id); assert.ok(lease);
      const verifyInput = { challengeId: pending.challenge.id, code, requestId: randomUUID() }, verified = await send('verify', verifyInput);
      assert.equal(verified.state, 'active'); assert.equal(verified.ticketCreated, false);
      assert.deepEqual((await send('verify', verifyInput)).binding, verified.binding);
      const purged = (await owner.query('SELECT state,attempt_token,encrypted_payload,payload_purged_at,payload_purge_reason FROM mail_delivery WHERE id=$1', [delivery.id])).rows[0];
      assert.equal(purged.state, 'sending'); assert.equal(purged.attempt_token, lease.attemptToken); assert.equal(purged.encrypted_payload, null);
      assert.ok(purged.payload_purged_at); assert.equal(purged.payload_purge_reason, 'consumed');
      const creationInput = { subject: 'Synthetic signed-out ticket', body: 'Synthetic private guest body',
        requestId: randomUUID(), expectedBinding: verified.binding };
      const created = await send('create', creationInput), repeated = await send('create', creationInput);
      assert.equal(created.ticketCreated, true); assert.equal(created.ticketId, verified.binding.ticketId); assert.equal(repeated.eventId, created.eventId);
      const view = await send('read', { ticketId: created.ticketId }); assert.equal(view.messages.length, 1);
      const threadRequest = { ticketId: created.ticketId, includeThread: true };
      const bundled = await send('status', threadRequest);
      assert.deepEqual(bundled.binding, verified.binding);
      assert.deepEqual([bundled.ticket, bundled.messages, bundled.nextAfter], [view.ticket, view.messages, view.nextAfter]);
      for (const key of ['viewerUserId', 'viewerSessionId', 'userId', 'guestId', 'proofId', 'codeDigest', 'browserDigest']) assert.ok(!JSON.stringify(view).includes(`"${key}"`));
      const wrongTicket = await send('status', { ticketId: randomUUID(), includeThread: true });
      assert.equal(Object.hasOwn(wrongTicket, 'ticket'), false);
      assert.equal(Object.hasOwn(wrongTicket, 'messages'), false);
      assert.equal((await send('read', { ticketId: randomUUID() }, 403)).code, 'GENERAL_GUEST_ACCESS_REQUIRED');
      await send('reply', { ticketId: created.ticketId, body: 'Synthetic requester follow-up', requestId: randomUUID(), expectedBinding: verified.binding });
      await replyStaff(created.ticketId);
      const resolved = await resolve(created.ticketId);
      await send('reopen', { ticketId: created.ticketId, expectedRevision: resolved.revision, requestId: randomUUID(), expectedBinding: verified.binding });
      assert.equal((await send('read', { ticketId: created.ticketId })).ticket.status, 'open');
      const guestNotices = await notices(created.ticketId);
      assert.deepEqual(guestNotices.map(row => row.kind), ['received', 'staff-reply', 'resolved']);
      for (const notice of guestNotices) { assert.equal(notice.requester_user_id, null); assert.equal(notice.locale, 'sw'); assert.equal(notice.recipient_email, challengeInput.email); assert.equal(notice.origin, environment.PUBLIC_APP_ORIGIN); }
      if (process.env.JAMBO_GUEST_NATIVE_PERFORMANCE === '1') {
        await guestTest.test('time guest first-page requests on the restricted runtime', async benchmark => {
          const methods = {
            async legacy() {
              const status = await send('status', { ticketId: created.ticketId });
              assert.deepEqual(status.binding, verified.binding);
              return send('read', { ticketId: created.ticketId });
            },
            combined: () => send('status', threadRequest),
          };
          const connect = pool.connect;
          let checkouts;
          pool.connect = function (callback) {
            if (!checkouts) return connect.call(this, callback);
            const samples = checkouts, start = performance.now();
            const record = () => samples.push(performance.now() - start);
            if (typeof callback !== 'function') return connect.call(this).finally(record);
            return connect.call(this, (error, client, release) => { record(); callback(error, client, release); });
          };
          benchmark.after(() => { pool.connect = connect; });
          const round = value => Math.round(value * 1000) / 1000;
          const cohorts = [];
          for (const length of ['ordinary', 'long']) {
            if (length === 'long') {
              await owner.query(`INSERT INTO general_support_message(ticket_id,message_number,author_guest_id,author_role,request_id,body)
                SELECT ticket.id,n,ticket.requester_guest_id,'guest',gen_random_uuid(),'Synthetic guest timing message'
                FROM general_support_ticket ticket CROSS JOIN generate_series(4,60) n WHERE ticket.id=$1`, [created.ticketId]);
              await owner.query('UPDATE general_support_ticket SET last_message_number=60 WHERE id=$1', [created.ticketId]);
            }
            const count = length === 'ordinary' ? 3 : 25;
            for (const workload of Object.values(methods)) assert.equal((await workload()).messages.length, count);
            for (const poolState of ['warm', 'coldPool']) {
              const samples = { legacy: [], combined: [] };
              const failures = { legacy: 0, combined: 0 };
              for (let index = 0; index < 20; index++) {
                for (const method of index % 2 ? ['combined', 'legacy'] : ['legacy', 'combined']) {
                  if (poolState === 'coldPool') {
                    while (pool.idleCount) (await pool.connect()).release(true);
                    assert.equal(pool.totalCount, 0);
                  } else assert.ok(pool.idleCount > 0);
                  checkouts = [];
                  const started = performance.now();
                  const observed = runtime.observe(methods[method]);
                  const result = await observed.done;
                  const elapsedMs = performance.now() - started;
                  if (result.ok && result.value.messages.length === count) samples[method].push({ elapsedMs,
                    statements: observed.queries.length, poolWaitMs: checkouts.reduce((total, value) => total + value, 0) });
                  else failures[method]++;
                  checkouts = undefined;
                }
              }
              for (const [method, rows] of Object.entries(samples)) {
                const stats = Object.fromEntries(['elapsedMs', 'statements', 'poolWaitMs'].map(field => {
                  const values = rows.map(row => row[field]).sort((a, b) => a - b);
                  const percentile = fraction => values.length ? round(values[Math.ceil(values.length * fraction) - 1]) : null;
                  return [field, { p50: percentile(0.5), p95: percentile(0.95) }];
                }));
                cohorts.push({ length, poolState, method, samples: rows.length, failures: failures[method], ...stats });
              }
            }
          }
          const blocker = await owner.connect();
          let waiting, observedLockWaitMs;
          try {
            await blocker.query('BEGIN');
            await blocker.query('SELECT id FROM general_support_ticket WHERE id=$1 FOR UPDATE', [created.ticketId]);
            waiting = runtime.observe(methods.combined);
            const deadline = performance.now() + 2_000;
            let blocked = false;
            while (performance.now() < deadline && !blocked) {
              for (const pid of waiting.pids) {
                const { rows: [row] } = await owner.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [blocker.processID, pid]);
                if (row.blocked) { blocked = true; break; }
              }
              if (!blocked) await delay(10);
            }
            assert.ok(blocked, 'The independent ticket lock must block the bundled first page');
            const started = performance.now(); await delay(40); observedLockWaitMs = round(performance.now() - started);
          } finally {
            try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
          }
          assert.equal((await waiting.done).ok, true);
          benchmark.diagnostic(`GUEST_NATIVE_PERFORMANCE ${JSON.stringify({ cohorts, observedLockWaitMs,
            scope: 'Same restricted guest handler and fixture, legacy request sequence and combined request. Cold pool empties app connections. Timed samples are uncontended.' })}`);
          assert.ok(cohorts.every(cohort => cohort.failures === 0 && cohort.samples === 20));
        });
      }
      assert.equal((await send('close', { expectedBinding: verified.binding, requestId: randomUUID() })).state, 'required');
      const work = processor(); assert.equal((await work.process(guestNotices[0].id)).state, 'accepted'); assert.equal(work.messages.length, 1);
      assert.ok(work.messages[0].html.includes(`${environment.PUBLIC_APP_ORIGIN}/sw/support/${created.ticketId}`));
      assert.deepEqual(await authCounts(), authBefore, 'Guest verification creates no Auth account/session/factor or verification record');
    });
    await t.test('local and ngrok guest transport keep their cookies while one shared outbound worker accepts code and ticket notices', async () => {
      const configured = { ...environment }, guests = runtime.createGuestRuntime(configured);
      // A factory captures reviewed outbound configuration; later object changes
      // and request transport do not select a different queue/portal origin.
      configured.PUBLIC_APP_ORIGIN = 'https://later-unselected-origin.example.invalid';
      for (const transport of ['http://localhost:43001', 'https://support-instance.ngrok-free.dev']) {
        assert.notEqual(transport, environment.PUBLIC_APP_ORIGIN);
        const handle = runtime.createGuestRequestHandler({ origin: transport, services: guests });
        let cookie = '', lastSetCookie;
        async function send(operation, input) {
          const response = await handle(new Request(`${transport}/api/general-support/guest`, { method: 'POST',
            headers: { host: new URL(transport).host, origin: transport, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
              'x-forwarded-for': '192.0.2.90', 'x-jambo-finance-locale': 'sw', cookie }, body: JSON.stringify({ operation, input }) }));
          assert.equal(response.status, 200);
          if (response.headers.get('set-cookie')) { lastSetCookie = response.headers.get('set-cookie'); cookie = lastSetCookie.split(';')[0]; }
          return (await response.json()).data;
        }
        assert.equal((await send('status', {})).state, 'required');
        for (const attribute of ['Path=/', 'HttpOnly', 'SameSite=Strict']) assert.ok(lastSetCookie.includes(attribute));
        assert.ok(!lastSetCookie.includes('Domain='));
        const secure = new URL(transport).protocol === 'https:';
        assert.equal(lastSetCookie.startsWith('__Host-jambo-finance-general-support='), secure);
        assert.equal(lastSetCookie.includes('; Secure'), secure);
        if (!secure) assert.ok(lastSetCookie.startsWith('jambo-finance-general-support='));
        const pending = await send('challenge', { email: `transport-${randomUUID()}@example.invalid`, locale: 'sw', requestId: randomUUID() });
        const [delivery] = (await owner.query("SELECT * FROM mail_delivery WHERE kind='proof-code' AND source_id=$1", [pending.challenge.id])).rows;
        assert.equal(delivery.origin, environment.PUBLIC_APP_ORIGIN); assert.notEqual(delivery.origin, transport);
        const code = decryptProofCode(delivery.encrypted_payload, { id: delivery.id, sourceId: delivery.source_id,
          ticketId: delivery.ticket_id, requesterGuestId: delivery.requester_guest_id, challengeGeneration: delivery.challenge_generation,
          recipientEmail: delivery.recipient_email, expiresAt: delivery.expires_at }, deliveryKey);
        const work = processor(); assert.equal((await work.process(delivery.id)).state, 'accepted'); assert.equal(work.messages.length, 1);
        const verified = await send('verify', { challengeId: pending.challenge.id, code, requestId: randomUUID() });
        assert.equal(verified.state, 'active'); assert.equal(lastSetCookie.includes('; Secure'), secure);
        const created = await send('create', { subject: 'Shared outbound origin', body: 'Synthetic transport regression',
          requestId: randomUUID(), expectedBinding: verified.binding });
        const [notice] = await notices(created.ticketId);
        assert.equal(notice.origin, environment.PUBLIC_APP_ORIGIN); assert.notEqual(notice.origin, transport);
        assert.equal((await work.process(notice.id)).state, 'accepted'); assert.equal(work.messages.length, 2);
        assert.ok(work.messages[1].html.includes(`${environment.PUBLIC_APP_ORIGIN}/sw/support/${created.ticketId}`));
        assert.ok(!work.messages[1].html.includes(`${transport}/sw/support/`));
      }
    });
  });
});

describe('Supervised worker', () => {
  const require = createRequire(new URL('../../package.json', import.meta.url));
  const { Request } = globalThis;
  const { Pool } = require('pg');
  const { drizzle } = require('drizzle-orm/node-postgres');
  const { sql } = require('drizzle-orm');

  test('restricted supervised queue lifecycle processes real durable work without provider access', { timeout: 30000 }, async t => {
    const requireMail = createRequire(new URL('../../../../packages/mail/package.json', import.meta.url));
    const { PgBoss } = requireMail('pg-boss');
    const [
      { createGeneralSupportMailFixture }, { PostgresDeliveryRepository }, { createDeliveryProcessor },
      { deliveryQueueName }, { createDeliveryQueue, fromDrizzle },
    ] = await Promise.all([
      import('./general-support-mail-fixture.mjs'), import('../../../worker/dist/postgres-repository.js'),
      import('../../../worker/dist/process-delivery.js'), import('@jambo-finance/mail/contracts'), import('@jambo-finance/mail/queue'),
    ]);
    const fixture = await createGeneralSupportMailFixture(), owner = fixture.pool;
    const role = 'fixture_general_mail_worker';
    let pool, boss;
    t.after(async () => {
      try { if (boss) await boss.stop({ graceful: true, timeout: 3000 }); }
      finally { try { if (pool) await pool.end(); } finally { await fixture.close(); } }
    });
    t.diagnostic(`Owned socket fixture ${fixture.directory}; actual queue/processor with a fake mail sender`);
    await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    for (const statement of buildGeneralSupportMailGrantStatements(role, 'worker')) await owner.query(statement);
    pool = new Pool({ ...owner.options, user: role, max: 2 });
    assert.equal((await pool.query('SELECT inet_server_addr() AS address,current_user AS name')).rows[0].address, null);
    assert.equal((await owner.query('SELECT has_schema_privilege($1,$2,$3) AS allowed', [role, 'application_jobs', 'CREATE'])).rows[0].allowed, false);
    assert.equal((await owner.query('SELECT has_table_privilege($1,$2,$3) AS allowed', [role, 'application_jobs.version', 'UPDATE'])).rows[0].allowed, false);
    assert.equal((await owner.query('SELECT has_column_privilege($1,$2,$3,$4) AS allowed', [role, 'application_jobs.version', 'version', 'UPDATE'])).rows[0].allowed, false);
    assert.equal((await owner.query('SELECT has_column_privilege($1,$2,$3,$4) AS allowed', [role, 'application_jobs.version', 'monitor_backoff_on', 'UPDATE'])).rows[0].allowed, true);
    await assert.rejects(pool.query("SELECT application_jobs.create_queue('forbidden-worker-queue','{}'::jsonb)"), error => error.code === '42501');

    const now = (await owner.query('SELECT clock_timestamp() AS now')).rows[0].now;
    const expiresAt = new Date(now.getTime() + 600000), accessId = randomUUID(), challengeId = randomUUID();
    const ticketId = randomUUID(), guestId = randomUUID(), deliveryId = randomUUID();
    await owner.query(`INSERT INTO general_support_guest_access
    (id,ticket_id,guest_id,email,browser_digest,created_at,updated_at)
    VALUES($1,$2,$3,'worker@example.invalid',$4,$5,$5)`, [accessId, ticketId, guestId, 'a'.repeat(64), now]);
    await owner.query(`INSERT INTO general_support_guest_challenge
    (id,access_id,generation,recipient_email,code_digest,eligible,request_id,expires_at,created_at)
    VALUES($1,$2,1,'worker@example.invalid',$3,true,$4,$5,$6)`, [challengeId, accessId, 'b'.repeat(64), randomUUID(), expiresAt, now]);
    const queue = createDeliveryQueue({ deliveryKey: Buffer.alloc(32, 5) });
    await drizzle({ client: owner }).transaction(transaction => queue.enqueueProofCode(fromDrizzle(transaction, sql), {
      deliveryId, challengeId, ticketId, guestId, generation: 1, recipientEmail: 'worker@example.invalid',
      locale: 'en', origin: 'https://tax-filing-case-fixture.example.test', expiresAt, code: '123456',
    }));
    let sends = 0;
    const processor = createDeliveryProcessor({ repository: new PostgresDeliveryRepository(pool),
      deliveryKey: Buffer.alloc(32, 5), origin: 'https://tax-filing-case-fixture.example.test',
      send: async message => { sends++; assert.equal(message.to, 'worker@example.invalid'); assert.ok(message.text.includes('123456')); return 'synthetic-worker-acceptance'; },
    });
    boss = new PgBoss({ host: owner.options.host, port: owner.options.port, user: role,
      database: 'postgres', password: '', ssl: false, max: 2, connectionTimeoutMillis: 5000,
      options: '-c statement_timeout=5000', schema: 'application_jobs', migrate: false,
      createSchema: false, schedule: false, supervise: true, useListenNotify: false, persistWarnings: false });
    const errors = [];
    boss.on('error', error => errors.push(error.code ?? error.name));
    await boss.start();
    assert.equal(await boss.schemaVersion(), 46);
    await boss.work(deliveryQueueName, { localConcurrency: 1, batchSize: 1, pollingIntervalSeconds: 1 },
      async jobs => { const job = jobs[0]; return processor(job.data.deliveryId, job.signal, job.retryCount >= 5); });
    const deadline = Date.now() + 5000;
    while (true) {
      const row = (await owner.query(`SELECT m.state,j.state AS job_state FROM mail_delivery m
      JOIN application_jobs.job j ON j.id=m.id AND j.name=$2 WHERE m.id=$1`, [deliveryId, deliveryQueueName])).rows[0];
      if (row.state === 'accepted' && row.job_state === 'completed') break;
      assert.ok(Date.now() < deadline, 'Restricted worker must settle its owned job within five seconds');
      await delay(20);
    }
    await boss.supervise(deliveryQueueName, { reindex: false });
    assert.equal(sends, 1);
    assert.deepEqual(errors, []);
    assert.equal((await owner.query('SELECT encrypted_payload FROM mail_delivery WHERE id=$1', [deliveryId])).rows[0].encrypted_payload, null);
    await assert.rejects(pool.query('SELECT secret FROM two_factor WHERE false'), error => error.code === '42501');
    await assert.rejects(pool.query('UPDATE "user" SET email_verified=true WHERE false'), error => error.code === '42501');
  });

  test('the supervised worker wakes from idle and delivers the committed original code after a producer crash', { timeout: 90000 }, async t => {
    const [{ createGeneralSupportMailFixture }, { startWorker }, { deliveryQueueName, deliveryReviewReason }, { readMailWorkerSnapshot }] = await Promise.all([
      import('./general-support-mail-fixture.mjs'), import('../../../worker/dist/main.js'),
      import('@jambo-finance/mail/contracts'), import('@jambo-finance/mail/wake'),
    ]);
    const fixture = await createGeneralSupportMailFixture(), owner = fixture.pool;
    const workerRole = 'fixture_parked_mail_worker', webRole = 'fixture_parked_mail_web';
    const origin = 'https://tax-filing-case-fixture.example.test';
    const socketPath = join(fixture.directory, 'mail.sock');
    const keys = { GENERAL_SUPPORT_PROOF_KEY: Buffer.alloc(32, 61).toString('base64'),
      MAIL_DELIVERY_KEY: Buffer.alloc(32, 62).toString('base64'), PUBLIC_APP_ORIGIN: origin,
      MAIL_WAKE_SOCKET_PATH: socketPath };
    const children = new Map();
    let worker, webPool, runtime;
    t.after(async () => {
      try {
        for (const [child, exited] of children) {
          child.kill('SIGKILL');
          await exited;
        }
        await worker?.stop();
      } finally {
        runtime?.close();
        try { await webPool?.end(); } finally { await fixture.close(); }
      }
    });

    await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    for (const role of [workerRole, webRole]) {
      await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    }
    for (const statement of [...buildGeneralSupportMailGrantStatements(workerRole, 'worker'),
      ...buildNeonRuntimeGrantStatements(webRole, { staffWorkspace: true }), ...buildGeneralSupportGrantStatements(webRole),
      ...buildGeneralSupportMailGrantStatements(webRole, 'web')]) await owner.query(statement);
    await owner.query(`ALTER ROLE ${workerRole} SET log_statement = 'all'`);

    const databaseUrl = new URL('postgresql://localhost/postgres');
    databaseUrl.username = workerRole;
    databaseUrl.searchParams.set('host', fixture.directory);
    databaseUrl.searchParams.set('port', String(owner.options.port));
    const workerEnvironment = { ...keys, DATABASE_URL: databaseUrl.href,
      MAIL_POLL_SECONDS: '1', MAIL_WORKER_CONCURRENCY: '2',
      MAIL_SEND_STARTS_PER_SECOND: '2', ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
      ZEPTOMAIL_FROM_ADDRESS: 'worker@example.invalid', ZEPTOMAIL_SEND_TOKEN: 'synthetic-key' };

    await t.test('the worker rejects a queue with an incompatible schema version', async () => {
      const changed = await owner.query('UPDATE application_jobs.version SET version=47 WHERE version=46');
      assert.equal(changed.rowCount, 1);
      let incompatibleWorker;
      try {
        incompatibleWorker = await startWorker(workerEnvironment, () => {}, {
          async send() { assert.fail('An incompatible queue must never send mail'); },
        });
        const snapshot = await until(async () => {
          const state = await readMailWorkerSnapshot(socketPath);
          return state.phase === 'idle' || state.phase === 'degraded' ? state : undefined;
        }, 'Worker must finish checking the incompatible queue');
        assert.equal(snapshot.phase, 'degraded');
        assert.equal(snapshot.observedAt, null);
        assert.deepEqual((await owner.query('SELECT version FROM application_jobs.version')).rows, [{ version: 47 }]);
      } finally {
        try { await incompatibleWorker?.stop(); }
        finally { await owner.query('UPDATE application_jobs.version SET version=46 WHERE version=47'); }
      }
    });

    webPool = new Pool({ ...owner.options, user: webRole, max: 1, application_name: 'fixture_parked_mail_web' });
    runtime = await createGeneralSupportRuntime(webPool, { fixtureOwnerPool: owner, mail: true, mailOrigin: origin });
    const handle = runtime.createGuestRequestHandler({ origin, services: runtime.createGuestRuntime(keys) });
    const messages = [];
    const sendConnections = [];
    let producerExit;
    let interruptSubmission = false;
    worker = await startWorker(workerEnvironment, () => {}, {
      async send(message) {
        if (producerExit) await producerExit;
        const { rows } = await owner.query('SELECT DISTINCT application_name FROM pg_stat_activity WHERE usename=$1 ORDER BY application_name', [workerRole]);
        sendConnections.push(rows.map(row => row.application_name));
        messages.push(message);
        if (interruptSubmission) throw new Error('Synthetic response lost after submission');
        return 'synthetic-worker-acceptance';
      },
    });

    async function until(predicate, failure, milliseconds = 8000) {
      const end = performance.now() + milliseconds;
      while (performance.now() < end) {
        const result = await predicate();
        if (result) return result;
        await delay(20);
      }
      assert.fail(failure);
    }
    async function idle() {
      return until(async () => {
        const snapshot = await readMailWorkerSnapshot(socketPath);
        if (snapshot.phase !== 'idle') return;
        const { rows: [row] } = await owner.query('SELECT count(*)::int AS count FROM pg_stat_activity WHERE usename=$1', [workerRole]);
        if (!row.count) return snapshot;
      }, 'Worker must report idle after both PostgreSQL pools close');
    }
    const statementCount = async () => (await readFile(join(fixture.directory, 'postgres.log'), 'utf8'))
      .split('\n').filter(line => /LOG:\s+(?:statement:|execute )/.test(line)).length;
    const startupIdle = await idle();
    assert.equal(startupIdle.concurrency, 2);
    assert.equal(startupIdle.sendStartsPerSecond, 2);

    async function request(cookie, operation, input) {
      const response = await handle(new Request(`${origin}/api/general-support/guest`, { method: 'POST',
        headers: { host: new URL(origin).host, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
          'x-forwarded-for': '192.0.2.89', cookie }, body: JSON.stringify({ operation, input }) }));
      assert.equal(response.status, 200);
      return { data: (await response.json()).data, cookie: response.headers.get('set-cookie')?.split(';', 1)[0] };
    }

    async function issue(cookie, input, crash) {
      // The disposable child runs the actual handler and protected transaction.
      // Observe COMMIT on the fixture connection so there is no product failpoint.
      const child = spawn(process.execPath, ['--input-type=module', '--eval', `
        import assert from 'node:assert/strict';
        import { once } from 'node:events';
        import process from 'node:process';
        import pg from 'pg';
        import { createGeneralSupportRuntime } from './tests/database/general-support-runtime.mjs';
        const [fixture] = await once(process, 'message');
        const owner = new pg.Pool({ ...fixture.database, user: 'tax_filing_case_schema_fixture' });
        const pool = new pg.Pool({ ...fixture.database, user: fixture.webRole, application_name: 'fixture_parked_mail_producer' });
        const runtime = await createGeneralSupportRuntime(pool, { fixtureOwnerPool: owner, mail: true, mailOrigin: fixture.origin });
        try {
          const handle = runtime.createGuestRequestHandler({ origin: fixture.origin, services: runtime.createGuestRuntime(fixture.keys) });
          const request = new Request(fixture.origin + '/api/general-support/guest', { method: 'POST',
            headers: { host: new URL(fixture.origin).host, origin: fixture.origin, 'sec-fetch-site': 'same-origin',
              'content-type': 'application/json', 'x-forwarded-for': '192.0.2.89', cookie: fixture.cookie },
            body: JSON.stringify({ operation: 'challenge', input: fixture.input }) });
          const watched = runtime.observe(() => handle(request), async ({ sql }, run) => {
            if (!/^commit\\s*;?$/i.test(sql.trim())) return run();
            const permit = once(process, 'message');
            process.send('before-commit');
            assert.equal((await permit)[0], 'commit');
            const result = await run();
            if (fixture.crash) process.kill(process.pid, 'SIGKILL');
            return result;
          });
          const result = await watched.done;
          assert.ok(result.ok && result.value.status === 200, 'The fixture challenge handler must return success');
        } finally {
          runtime.close();
          await Promise.all([pool.end(), owner.end()]);
          process.disconnect();
        }
      `], { cwd: new URL('../../', import.meta.url), env: { MAIL_WAKE_SOCKET_PATH: socketPath },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
      const exited = once(child, 'exit');
      children.set(child, exited);
      const reachedCommit = Promise.race([once(child, 'message', { signal: globalThis.AbortSignal.timeout(15000) }),
        exited.then(([code, signal]) => { throw new Error(`Fixture web process exited before COMMIT (${code ?? signal}). ${stderr}`); })]);
      child.send({ database: { host: fixture.directory, port: owner.options.port, database: 'postgres',
        ssl: false, max: 1, connectionTimeoutMillis: 5000 }, webRole, keys, origin, cookie, input, crash });
      assert.equal((await reachedCommit)[0], 'before-commit');
      return { child, exited };
    }

    for (const crash of [true, false]) {
      const bootstrap = await request('', 'status', {});
      assert.equal(bootstrap.data.state, 'required');
      assert.ok(bootstrap.cookie);
      const input = { email: `${randomUUID()}@example.invalid`, locale: 'en', requestId: randomUUID() };
      const priorSends = messages.length;
      const producer = await issue(bootstrap.cookie, input, crash);
      // The pre-commit socket signal has already been acknowledged. Keep the
      // producer transaction open to prove the worker does not park on an empty read.
      await until(async () => {
        const { rows: [row] } = await owner.query(`SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE usename=$1 AND wait_event_type='Lock' AND wait_event='advisory'`, [workerRole]);
        return row.count > 0;
      }, 'Worker must wait for the acknowledged producer transaction to settle', 3500);
      assert.equal(messages.length, priorSends);
      assert.equal((await owner.query('SELECT id FROM general_support_guest_challenge WHERE request_id=$1', [input.requestId])).rowCount, 0);

      producerExit = crash ? producer.exited : undefined;
      producer.child.send('commit');
      assert.deepEqual(await producer.exited, crash ? [null, 'SIGKILL'] : [0, null]);
      children.delete(producer.child);
      const send = await until(() => messages[priorSends], 'Worker must submit the original code after the producer settles');
      assert.deepEqual(sendConnections[priorSends], ['jambo-finance-mail-delivery', 'jambo-finance-mail-queue'],
        'Both worker pools must have actual PostgreSQL sessions while sending');
      const code = send.text.match(/\b\d{6}\b/)?.[0];
      assert.ok(code, 'The synthetic sender received a six-digit proof code');
      assert.equal(send.to, input.email);
      const restored = await request(bootstrap.cookie, 'status', { challengeRequestId: input.requestId });
      assert.equal(restored.data.state, 'challenge');
      assert.equal(restored.cookie, undefined, 'The exact read preserves the original proof cookie');
      const verified = await request(bootstrap.cookie, 'verify', { challengeId: restored.data.challenge.id, code, requestId: randomUUID() });
      assert.equal(verified.data.state, 'active');
      const savedProof = await owner.query(`SELECT c.id, m.id AS delivery_id,
        c.consumed_at < c.created_at + interval '60 seconds' AS consumed_before_resend FROM general_support_guest_challenge c
        JOIN mail_delivery m ON m.source_id=c.id AND m.kind='proof-code' WHERE c.request_id=$1`, [input.requestId]);
      assert.equal(savedProof.rowCount, 1, 'Only one original challenge and delivery were created');
      const [saved] = savedProof.rows;
      assert.equal(saved.id, restored.data.challenge.id);
      assert.equal(saved.consumed_before_resend, true, 'Verify the original code before the resend window');
      await until(async () => (await owner.query(`SELECT 1 FROM application_jobs.job
        WHERE id=$1 AND name=$2 AND state='completed'`, [saved.delivery_id, deliveryQueueName])).rowCount,
      'The one original send job must settle');
      await idle();
      assert.equal(messages.length, priorSends + 1);
      assert.equal((await owner.query(`SELECT id FROM application_jobs.job
        WHERE data->>'deliveryId'=$1 AND name=$2`, [saved.delivery_id, deliveryQueueName])).rowCount, 2,
      'Only the original send job and its expiry cleanup exist');
      producerExit = undefined;

      const before = await statementCount();
      assert.ok(before > 0, 'The disposable logger observed worker SQL during a drain');
      await delay(2200);
      assert.equal((await readMailWorkerSnapshot(socketPath)).phase, 'idle');
      assert.equal(await statementCount(), before, 'Idle health checks must not trigger worker SQL');
    }

    const requesterAccount = await runtime.seed(), staffAccount = await runtime.seed();
    await owner.query("INSERT INTO staff_workspace_membership(user_id,state,role) VALUES($1,'active','staff')", [staffAccount.userId]);
    await owner.query("INSERT INTO general_support_staff_access(user_id,status,membership_revision) VALUES($1,'active',1)", [staffAccount.userId]);
    const { rows: [requesterRecord] } = await owner.query('SELECT email FROM "user" WHERE id=$1', [requesterAccount.userId]);
    const oldTicketId = randomUUID(), oldRequestId = randomUUID();
    await owner.query(`INSERT INTO general_support_ticket
      (id,requester_user_id,requester_email,subject,creation_request_id,status,revision,last_message_number,
      created_at,updated_at,resolved_by_user_id,resolved_at)
      VALUES($1,$2,$3,'Synthetic older support ticket',$4,'resolved',2,1,
      clock_timestamp()-interval '90 days',clock_timestamp()-interval '89 days',$5,clock_timestamp()-interval '89 days')`,
    [oldTicketId, requesterAccount.userId, requesterRecord.email, oldRequestId, staffAccount.userId]);
    await owner.query(`INSERT INTO general_support_message
      (ticket_id,message_number,author_user_id,author_role,request_id,body,created_at)
      VALUES($1,1,$2,'requester',$3,'Synthetic historical support request',clock_timestamp()-interval '90 days')`,
    [oldTicketId, requesterAccount.userId, oldRequestId]);
    await idle();
    const requester = await runtime.signIn(requesterAccount), staff = await runtime.signIn(staffAccount);
    // Keep the existing fixture's synthetic factor evidence while exercising
    // fresh native account sessions and the real support service guards.
    for (const person of [requester, staff]) {
      const authenticatorVersion = randomUUID(), recoveryVersion = randomUUID();
      await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
        recovery_codes_acknowledged_version=$3 WHERE id=$1`, [person.userId, authenticatorVersion, recoveryVersion]);
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
        VALUES($1,$2,'SYNTHETIC_UNUSED_FACTOR','SYNTHETIC_UNUSED_CODES',true)`, [randomUUID(), person.userId]);
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
        factor_authenticator_version=$2 WHERE id=$1`, [person.sessionId, authenticatorVersion]);
    }
    const support = runtime.createGeneralSupportServices();
    await support.reopenTicket(requester.headers, { ticketId: oldTicketId, expectedRevision: 2,
      requestId: randomUUID(), expectedViewerUserId: requester.userId });
    const thanks = 'Thank you for the help on this older ticket.';
    await support.replyAsRequester(requester.headers, { ticketId: oldTicketId, body: thanks,
      requestId: randomUUID(), expectedViewerUserId: requester.userId });
    const staffView = await support.readStaffTicket(staff.headers, { ticketId: oldTicketId });
    assert.equal(staffView.ticket.status, 'open');
    assert.equal(staffView.messages.at(-1).body, thanks);
    await idle();
    const earlierSends = messages.length;
    const priorSocket = process.env.MAIL_WAKE_SOCKET_PATH;
    process.env.MAIL_WAKE_SOCKET_PATH = socketPath;
    try {
      await support.replyAsStaff(staff.headers, { ticketId: oldTicketId, body: 'You are welcome.', requestId: randomUUID(),
        staffRevision: 1, membershipRevision: 1, expectedViewerUserId: staff.userId });
    } finally {
      if (priorSocket === undefined) delete process.env.MAIL_WAKE_SOCKET_PATH;
      else process.env.MAIL_WAKE_SOCKET_PATH = priorSocket;
    }
    const notice = await until(() => messages[earlierSends], 'The staff reply on the older ticket must wake the same worker');
    assert.equal(notice.to, requesterRecord.email);
    assert.ok(notice.html.includes(`${origin}/en/account/support/${oldTicketId}`));
    await idle();
    assert.deepEqual((await owner.query('SELECT kind,state FROM mail_delivery WHERE ticket_id=$1', [oldTicketId])).rows,
      [{ kind: 'staff-reply', state: 'accepted' }]);
    assert.equal(messages.length, earlierSends + 1);

    interruptSubmission = true;
    process.env.MAIL_WAKE_SOCKET_PATH = socketPath;
    try {
      await support.replyAsStaff(staff.headers, { ticketId: oldTicketId, body: 'Synthetic mail review check.',
        requestId: randomUUID(), staffRevision: 1, membershipRevision: 1, expectedViewerUserId: staff.userId });
    } finally {
      if (priorSocket === undefined) delete process.env.MAIL_WAKE_SOCKET_PATH;
      else process.env.MAIL_WAKE_SOCKET_PATH = priorSocket;
    }
    const held = await until(async () => (await owner.query(`SELECT m.state,m.attempts,m.last_failure_code,j.output
      FROM mail_delivery m JOIN application_jobs.job j ON j.id=m.id AND j.name=$2
      WHERE m.ticket_id=$1 AND m.state='failed' AND j.state='completed'`, [oldTicketId, deliveryQueueName])).rows[0],
    'Worker must settle an uncertain submission with its review marker');
    assert.deepEqual(held, { state: 'failed', attempts: 1, last_failure_code: 'transport-failed',
      output: { reason: deliveryReviewReason } });
    await idle();
    assert.equal(messages.length, earlierSends + 2);
  });
});
