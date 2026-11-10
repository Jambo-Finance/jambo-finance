import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { URL } from 'node:url';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { createFixture } from './fixture.mjs';
import { clientConversationPreferenceStatements, createClientCaseConversationRuntime } from './client-case-conversation-runtime.mjs';

const require = createRequire(new URL('../../package.json', import.meta.url));
const { Pool } = require('pg');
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

  async function assurance(person) {
    const authenticator = randomUUID(), recovery = randomUUID();
    await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,
      recovery_codes_version=$3,recovery_codes_acknowledged_version=$3 WHERE id=$1`, [person.userId, authenticator, recovery]);
    await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'synthetic-unused-secret','synthetic-unused-encrypted-codes',true)`, [randomUUID(), person.userId]);
    await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$2,factor_recovery_codes_version=NULL,factor_passkey_id=NULL WHERE id=$1`, [person.sessionId, authenticator]);
  }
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
    if (assured) await assurance(value);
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
