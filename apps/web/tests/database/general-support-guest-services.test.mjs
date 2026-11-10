import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { createGeneralSupportFixture } from './general-support-fixture.mjs';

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
