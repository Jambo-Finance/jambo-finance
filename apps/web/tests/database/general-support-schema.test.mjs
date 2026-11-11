import { createFixture } from './fixture.mjs';
import { createGeneralSupportFixture } from './general-support-fixture.mjs';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { describe } from 'node:test';
import { URL, fileURLToPath } from 'node:url';

describe('Base', () => {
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

describe('Guest', () => {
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
