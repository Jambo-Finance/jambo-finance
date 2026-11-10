import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { createFixture } from './fixture.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const ts = requireApp('typescript');
const { generateDrizzleJson, generateMigration } = requireApp('drizzle-kit/api');
const draft = path.join(app, 'migrations/drafts');
const addedColumns = ['case_message_id', 'case_payload_hash', 'membership_revision', 'tax_filing_case_id'];
const statements = sql => sql.split('--> statement-breakpoint')
  .map(value => value.replace(/^--[^\n]*(?:\n|$)/gm, '').trim()).filter(Boolean);
async function currentDeliverySnapshot() {
  const filename = path.resolve(app, '../../packages/mail/src/delivery-schema.ts');
  const compiled = ts.transpileModule(await readFile(filename, 'utf8'), {
    fileName: filename, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', compiled)(name => {
    assert.ok(['drizzle-orm', 'drizzle-orm/pg-core'].includes(name), 'Only trusted schema libraries are imported');
    return requireApp(name);
  }, loaded, loaded.exports);
  return generateDrizzleJson(loaded.exports);
}
async function artifacts() {
  const [before, after, sql] = await Promise.all([
    readFile(path.join(draft, 'case-mail-delivery.general.snapshot.json'), 'utf8').then(JSON.parse),
    readFile(path.join(draft, 'case-mail-delivery.case.snapshot.json'), 'utf8').then(JSON.parse),
    readFile(path.join(draft, 'case-mail-delivery.sql'), 'utf8'),
  ]);
  return { before, after, sql: statements(sql) };
}

test('additive draft matches the frozen General baseline and current Case mail schema', async () => {
  const { before, after, sql } = await artifacts();
  assert.deepEqual(Object.keys(before.tables), ['public.mail_delivery']);
  assert.deepEqual(Object.keys(after.tables), ['public.mail_delivery']);
  assert.equal(after.prevId, before.id);
  const old = before.tables['public.mail_delivery'], current = after.tables['public.mail_delivery'];
  assert.deepEqual(Object.keys(current.columns).filter(key => !Object.hasOwn(old.columns, key)).sort(), addedColumns);
  for (const [name, column] of Object.entries(old.columns)) {
    assert.deepEqual(current.columns[name], name === 'ticket_id' ? { ...column, notNull: false } : column,
      `Existing ${name} retains its complete definition except reviewed ticket nullability`);
  }
  assert.deepEqual(sql, (await generateMigration(before, after)).map(value => value.trim()));
  assert.deepEqual(await generateMigration(after, await currentDeliverySnapshot()), []);
  assert.equal(sql.filter(value => value.includes(' ADD COLUMN ')).length, 4);
  assert.ok(sql.some(value => value.includes('ALTER COLUMN "ticket_id" DROP NOT NULL')));
  assert.ok(sql.some(value => value.startsWith('CREATE UNIQUE INDEX "mail_delivery_case_recipient_uq"')));
  assert.ok(sql.some(value => value.startsWith('CREATE INDEX "mail_delivery_case_expiry_ix"')));
  for (const value of sql) {
    assert.match(value, /^(ALTER TABLE "mail_delivery"|CREATE (UNIQUE )?INDEX)/);
    assert.doesNotMatch(value, /DROP TABLE|DROP COLUMN|TRUNCATE|^INSERT|^UPDATE|^DELETE/);
  }
});

const columns = {
  id: 'id', kind: 'kind', sourceId: 'source_id', ticketId: 'ticket_id', requesterUserId: 'requester_user_id',
  requesterGuestId: 'requester_guest_id', recipientEmail: 'recipient_email', locale: 'locale', origin: 'origin',
  challengeGeneration: 'challenge_generation', encryptedPayload: 'encrypted_payload', expiresAt: 'expires_at',
  taxFilingCaseId: 'tax_filing_case_id', caseMessageId: 'case_message_id', membershipRevision: 'membership_revision',
  casePayloadHash: 'case_payload_hash', createdAt: 'created_at', state: 'state', payloadPurgedAt: 'payload_purged_at',
  payloadPurgeReason: 'payload_purge_reason', acceptedAt: 'accepted_at', providerMessageId: 'provider_message_id',
};
async function insert(client, values) {
  const entries = Object.entries(values);
  for (const [key] of entries) assert.ok(Object.hasOwn(columns, key), 'Test insert fields are explicitly bounded');
  return client.query(`INSERT INTO mail_delivery (${entries.map(([key]) => `"${columns[key]}"`).join(',')})
    VALUES (${entries.map((_, index) => `$${index + 1}`).join(',')}) RETURNING id`, entries.map(([, value]) => value));
}

test('populated General mail rows survive the private additive upgrade and Case constraints reject invalid data', { timeout: 120000 }, async t => {
  const fixture = await createFixture({ schema: 'empty' });
  const client = await fixture.pool.connect();
  try {
    const version = (await client.query('SHOW server_version')).rows[0].server_version;
    assert.match(version, /^18\./, 'Use existing PostgreSQL18 server tools for this planned acceptance');
    const { before, sql } = await artifacts();
    for (const statement of await generateMigration(generateDrizzleJson({}), before)) await client.query(statement);
    const now = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now;
    const oldRows = [];
    for (const kind of ['proof-code', 'received', 'staff-reply', 'resolved']) {
      const row = { id: randomUUID(), kind, sourceId: randomUUID(), ticketId: randomUUID(), recipientEmail: 'synthetic@example.invalid',
        locale: 'en', origin: 'https://example.invalid', createdAt: now,
        ...(kind === 'proof-code' ? { requesterGuestId: randomUUID(), challengeGeneration: 1,
          encryptedPayload: 'v1.synthetic-private-code', expiresAt: new Date(now.getTime() + 600000) }
          : { requesterUserId: 'synthetic-client' }) };
      await insert(client, row); oldRows.push(row);
    }
    const originals = async () => (await client.query(`SELECT id,xmin::text,ctid::text,
      (to_jsonb(d)-$1::text[])::text AS retained FROM mail_delivery d WHERE id=ANY($2::uuid[]) ORDER BY id`,
    [addedColumns, oldRows.map(row => row.id)])).rows;
    const retained = await originals();
    await client.query('BEGIN');
    try { for (const statement of sql) await client.query(statement); await client.query('COMMIT'); }
    catch (error) { await client.query('ROLLBACK'); throw error; }
    await t.test('General values, row versions, physical rows and single-requester uniqueness remain intact', async () => {
      assert.deepEqual(await originals(), retained);
      assert.equal((await client.query('SELECT count(*)::integer AS count FROM mail_delivery')).rows[0].count, 4);
      const previous = oldRows.find(row => row.kind === 'received');
      await assert.rejects(insert(client, { ...previous, id: randomUUID() }), error => error.code === '23505');
    });
    const caseRow = changes => ({ id: randomUUID(), kind: 'case-reply', sourceId: randomUUID(), ticketId: null,
      requesterUserId: 'synthetic-client', recipientEmail: 'synthetic@example.invalid', locale: 'sw', origin: 'https://example.invalid',
      taxFilingCaseId: randomUUID(), caseMessageId: randomUUID(), membershipRevision: 1, casePayloadHash: 'a'.repeat(64),
      encryptedPayload: 'case-v1.synthetic-ciphertext', expiresAt: new Date(now.getTime() + 3600000), createdAt: now, ...changes });
    await t.test('one canonical message may notify two explicitly separate client participants', async () => {
      const row = caseRow(); await insert(client, row);
      await insert(client, { ...row, id: randomUUID(), sourceId: randomUUID(), requesterUserId: 'synthetic-spouse', recipientEmail: 'synthetic+spouse@example.invalid' });
      await assert.rejects(insert(client, { ...row, id: randomUUID(), sourceId: randomUUID() }), error => error.code === '23505');
    });
    await t.test('Case fields are mandatory, positive and separate from General ticket fields', async () => {
      for (const change of [{ taxFilingCaseId: null }, { caseMessageId: null }, { membershipRevision: null }, { membershipRevision: 0 },
        { casePayloadHash: null }, { casePayloadHash: 'invalid' }, { ticketId: randomUUID() }, { requesterUserId: null },
        { requesterGuestId: randomUUID() }, { challengeGeneration: 1 }, { expiresAt: null }]) {
        await assert.rejects(insert(client, caseRow(change)), error => error.code === '23514', JSON.stringify(change));
      }
      const previous = oldRows.find(row => row.kind === 'received');
      await assert.rejects(insert(client, { ...previous, id: randomUUID(), sourceId: randomUUID(), taxFilingCaseId: randomUUID() }), error => error.code === '23514');
    });
    await t.test('Case ciphertext accepts its exact bounded maximum and rejects overflow or overlong retention', async () => {
      await insert(client, caseRow({ encryptedPayload: 'x'.repeat(786432) }));
      for (const change of [{ encryptedPayload: 'x'.repeat(786433) }, { expiresAt: new Date(now.getTime() + 604800001) },
        { expiresAt: new Date(now.getTime() - 1) }]) {
        await assert.rejects(insert(client, caseRow(change)), error => error.code === '23514');
      }
    });
    await t.test('Case payload purging retains only honest outcome metadata', async () => {
      await insert(client, caseRow({ state: 'accepted', encryptedPayload: null, payloadPurgedAt: new Date(now.getTime() + 1),
        payloadPurgeReason: 'accepted', acceptedAt: new Date(now.getTime() + 1), providerMessageId: 'synthetic-provider' }));
      for (const change of [{ encryptedPayload: null }, { encryptedPayload: null, payloadPurgedAt: now, payloadPurgeReason: 'consumed' },
        { encryptedPayload: null, payloadPurgedAt: now, payloadPurgeReason: 'expired' }]) {
        await assert.rejects(insert(client, caseRow(change)), error => error.code === '23514');
      }
      assert.deepEqual(await originals(), retained);
    });
  } finally { client.release(); await fixture.close(); }
});
