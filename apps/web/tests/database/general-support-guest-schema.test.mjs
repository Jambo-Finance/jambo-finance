import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { createFixture } from './fixture.mjs';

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
