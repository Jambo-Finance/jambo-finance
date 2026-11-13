import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { before, describe, test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { buildNeonRuntimeGrantStatements, getNeonRuntimeProfile } from '../../scripts/neon-runtime-profile.mjs';

describe('Passkey runtime profile', () => {
  test('passkey management is an explicit opt-in preserving existing profile descriptors and grant bytes', () => {
    for (const staffWorkspace of [false, true]) for (const intake of [false, true]) {
      const options = { pendingSetupCancellation: true, staffWorkspace, intake };
      const prior = getNeonRuntimeProfile(options);
      const before = JSON.stringify(prior);
      assert.deepEqual(getNeonRuntimeProfile({ ...options, passkeyManagement: false }), prior);
      assert.deepEqual(buildNeonRuntimeGrantStatements('runtime_fixture', { ...options, passkeyManagement: false }),
        buildNeonRuntimeGrantStatements('runtime_fixture', options));
      const managed = getNeonRuntimeProfile({ ...options, passkeyManagement: true });
      assert.equal(managed.version, 4);
      assert.equal(managed.passkeyManagement, true);
      assert.equal(JSON.stringify(prior), before, 'Selecting management cannot mutate a frozen earlier profile.');
      for (const row of prior.tables) {
        const next = managed.tables.find(value => value.table === row.table);
        assert.deepEqual(next, row.table === 'passkey' ? { ...row, update: ['counter', 'name'], delete: true } : row);
      }
      assert.equal(Object.isFrozen(managed.tables.find(row => row.table === 'passkey').update), true);
    }
  });

  test('management grants passkey naming and deletion without credential, ownership or general role writes', () => {
    const statements = buildNeonRuntimeGrantStatements('runtime_fixture', { passkeyManagement: true });
    const keyStatements = statements.filter(value => value.includes('"passkey"'));
    assert.deepEqual(keyStatements, [
      'GRANT SELECT, INSERT, DELETE ON TABLE "public"."passkey" TO "runtime_fixture"',
      'GRANT UPDATE ("counter", "name") ON TABLE "public"."passkey" TO "runtime_fixture"',
    ]);
    assert(!keyStatements.some(value => /UPDATE ON TABLE|credential_id|public_key|user_id|TRUNCATE|GRANT OPTION/.test(value)));
    assert.deepEqual(statements.filter(value => !value.includes('"passkey"')),
      buildNeonRuntimeGrantStatements('runtime_fixture').filter(value => !value.includes('"passkey"')));
  });

  test('invalid management options cannot silently select a permissive capability', () => {
    for (const value of [1, 'true', null, {}, []]) {
      assert.throws(() => getNeonRuntimeProfile({ passkeyManagement: value }), /INVALID_RUNTIME_PROFILE_OPTIONS/);
    }
  });
});

describe('Passkey permission operator', () => {
  let permissions;
  before(async () => {
    permissions = await import('../../scripts/passkey-permissions.mjs');
  });

  const owner = 'jambo_migration_owner';
  const history = [{ hash: 'reviewed-migration-hash', createdAt: '1794260668945' }];
  const passkeyColumns = ['id', 'name', 'public_key', 'user_id', 'credential_id', 'counter',
    'device_type', 'backed_up', 'transports', 'created_at', 'aaguid'];
  const forbidden = ['references', 'selectGrant', 'insertGrant', 'updateGrant',
    'referencesGrant', 'truncate', 'trigger', 'maintain'];

  function pendingState() {
    const column = name => ({ relation: 'public.passkey', column: name, select: true, insert: true,
      update: name === 'counter', delete: false, ...Object.fromEntries(forbidden.map(key => [key, false])) });
    return {
      identity: { database: 'neondb', role: owner, login: owner, version: 180006 },
      roles: { rolname: 'jambo_web', rolcanlogin: true, rolsuper: false, rolcreatedb: false,
        rolcreaterole: false, rolreplication: false, rolbypassrls: false, membership: false,
        database_owner: false, database_create: false, database_temp: false },
      runtimeOid: '16385',
      schema: { version: 1, tables: [{ schema: 'public', name: 'passkey', rls: false, forceRls: false,
        columns: passkeyColumns.map(name => ({ name })), triggers: [], constraints: [], indexes: [] }] },
      effective: {
        columns: [...passkeyColumns.map(column), { ...column('updated_at'), relation: 'public.staff_access',
          insert: false, update: true }],
        schemas: [{ schema: 'public', usage: true, create: false }, { schema: 'drizzle', usage: false, create: false }],
        sequences: [],
      },
      relations: [{ relation: 'public.passkey', owner }, { relation: 'public.staff_access', owner }],
      acls: [{ relation: 'public.passkey', column: '', grantor: owner, grantee: '16385', privilege: 'SELECT', grantable: false }],
      other: { schemas: [], database_acl: 'saved-database-acl', defaults: null, future_grants: false, security_definer: false },
      history: globalThis.structuredClone(history),
      records: { user: { count: '2', versions: 'user-row-versions' }, passkey: { count: '3', versions: 'passkey-row-versions' } },
    };
  }

  function transactionFixture(states, { failQuery, locked = true } = {}) {
    const events = [];
    let index = 0;
    const client = { async query(sql) {
      events.push(sql);
      if (failQuery?.(sql)) throw new Error('Synthetic transport failure; never publish this raw message.');
      return { rows: [{ locked }] };
    } };
    const inspect = async actual => {
      assert.equal(actual, client, 'Every inspection must use the caller connection.');
      events.push('INSPECT');
      assert(index < states.length, 'Unexpected metadata reread or automatic retry.');
      return globalThis.structuredClone(states[index++]);
    };
    return { client, events, inspect, inspections: () => index };
  }

  test('the CLI defaults to preview and rejects alternate targets or ambiguous modes', () => {
    assert.deepEqual(permissions.parsePasskeyPermissionArguments([]), { apply: false, help: false });
    assert.deepEqual(permissions.parsePasskeyPermissionArguments(['--apply']), { apply: true, help: false });
    assert.deepEqual(permissions.parsePasskeyPermissionArguments(['--help']), { apply: false, help: true });
    for (const args of [null, ['--apply', '--apply'], ['--help', '--apply'], ['--role', 'neondb_owner'], ['--host=x'], ['--reset']]) {
      assert.throws(() => permissions.parsePasskeyPermissionArguments(args), /INVALID_PASSKEY_PERMISSION_ARGUMENTS/);
    }
  });

  test('the activation contains only the selected column UPDATE and table DELETE grants', () => {
    assert.deepEqual(permissions.passkeyPermissionStatements, [
      'GRANT UPDATE ("name") ON TABLE "public"."passkey" TO "jambo_web"',
      'GRANT DELETE ON TABLE "public"."passkey" TO "jambo_web"',
    ]);
    assert.equal(Object.isFrozen(permissions.passkeyPermissionStatements), true);
  });

  test('the expected delta preserves account records and independent permissions without mutating its input', () => {
    const before = pendingState(), original = globalThis.structuredClone(before);
    const after = permissions.expectedPasskeyPermissionState(before);
    assert.equal(permissions.assertPasskeyPermissionState(before, { history }), 'pending');
    assert.equal(permissions.assertPasskeyPermissionState(after, { history }), 'active');
    assert.deepEqual(before, original);
    assert.deepEqual(after.records, before.records);
    assert.deepEqual(after.other, before.other);
    assert.deepEqual(after.history, before.history);
    assert.deepEqual(after.effective.columns.filter(row => row.relation !== 'public.passkey'),
      before.effective.columns.filter(row => row.relation !== 'public.passkey'));
    assert.equal(after.acls.length - before.acls.length, 2);
    assert.deepEqual(permissions.expectedPasskeyPermissionState(after), after, 'Planning twice cannot duplicate ACL rows.');
  });

  test('unsafe target, role, schema and inherited authority are rejected', () => {
    const changes = [
      state => { state.identity.database = 'other_database'; },
      state => { state.identity.login = 'neondb_owner'; },
      state => { state.roles.rolsuper = true; },
      state => { state.roles.membership = true; },
      state => { state.relations[0].owner = 'jambo_web'; },
      state => { state.schema.tables[0].columns.pop(); },
      state => { state.schema.tables[0].triggers.push({ name: 'unreviewed_trigger' }); },
      state => { state.effective.schemas[0].create = true; },
      state => { state.effective.columns[0].updateGrant = true; },
      state => { state.acls[0].grantee = '0'; },
      state => { state.other.future_grants = true; },
      state => { state.other.security_definer = true; },
    ];
    for (const change of changes) {
      const state = pendingState(); change(state);
      assert.throws(() => permissions.assertPasskeyPermissionState(state, { history }));
    }
    assert.throws(() => permissions.assertPasskeyPermissionState(pendingState(), { history: [] }), /UNEXPECTED_PASSKEY_MIGRATION_HISTORY/);
  });

  test('credential and ownership columns cannot gain UPDATE through the management activation', () => {
    for (const name of passkeyColumns.filter(name => !['name', 'counter'].includes(name))) {
      const state = permissions.expectedPasskeyPermissionState(pendingState());
      state.effective.columns.find(row => row.relation === 'public.passkey' && row.column === name).update = true;
      assert.throws(() => permissions.assertPasskeyPermissionState(state, { history }), /UNSAFE_PASSKEY_COLUMN_ACCESS/, name);
    }
  });

  test('runtime DELETE grant options are denied while unrelated owner grant options remain intact', () => {
    const before = pendingState();
    const ownerGrant = { relation: 'public.session', column: '', grantor: owner,
      grantee: '16384', privilege: 'DELETE', grantable: true };
    before.acls.push(ownerGrant);
    assert.equal(permissions.assertPasskeyPermissionState(before, { history }), 'pending');
    const after = permissions.expectedPasskeyPermissionState(before);
    assert.equal(permissions.assertPasskeyPermissionState(after, { history }), 'active');
    assert(after.acls.some(row => JSON.stringify(row) === JSON.stringify(ownerGrant)));
    const unsafe = pendingState();
    unsafe.acls.push({ ...ownerGrant, grantee: unsafe.runtimeOid });
    assert.throws(() => permissions.assertPasskeyPermissionState(unsafe, { history }), /UNSAFE_PASSKEY_INHERITED_ACCESS/);
  });

  test('partial or inconsistent prior activation stops before any grant', async () => {
    for (const mutation of [
      state => { state.effective.columns.find(row => row.column === 'name').update = true; },
      state => { for (const row of state.effective.columns.filter(row => row.relation === 'public.passkey')) row.delete = true; },
      state => { state.effective.columns[0].delete = true; },
    ]) {
      const state = pendingState(); mutation(state);
      const fixture = transactionFixture([state]);
      await assert.rejects(permissions.runPasskeyPermissionChange(fixture.client, { apply: true, inspect: fixture.inspect, history }),
        /PARTIAL_PASSKEY_PERMISSIONS/);
      assert.equal(fixture.events.some(sql => sql.startsWith('GRANT ')), false);
      assert.equal(fixture.events.at(-1), 'ROLLBACK');
    }
  });

  test('preview inspects one read-only transaction without issuing grants or a commit', async () => {
    const fixture = transactionFixture([pendingState()]);
    const receipt = await permissions.runPasskeyPermissionChange(fixture.client, { inspect: fixture.inspect, history });
    assert.equal(fixture.events[0], 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    assert.equal(fixture.events.at(-1), 'ROLLBACK');
    assert.equal(fixture.inspections(), 1);
    assert.equal(fixture.events.some(sql => sql.startsWith('GRANT ') || sql === 'COMMIT'), false);
    assert.deepEqual({ status: receipt.status, mode: receipt.mode, grants: receipt.grants }, { status: 'pending', mode: 'preview', grants: 0 });
  });

  test('an already active target is verified without replaying the grants', async () => {
    const fixture = transactionFixture([permissions.expectedPasskeyPermissionState(pendingState())]);
    const receipt = await permissions.runPasskeyPermissionChange(fixture.client, { apply: true, inspect: fixture.inspect, history });
    assert.equal(receipt.status, 'active'); assert.equal(receipt.grants, 0);
    assert.equal(fixture.events.at(-1), 'ROLLBACK');
    assert.equal(fixture.events.some(sql => sql.startsWith('GRANT ') || sql === 'COMMIT'), false);
  });

  test('activation verifies the exact delta on the same connection before committing both grants', async () => {
    const before = pendingState(), after = permissions.expectedPasskeyPermissionState(before);
    const fixture = transactionFixture([before, after]);
    const receipt = await permissions.runPasskeyPermissionChange(fixture.client, { apply: true, inspect: fixture.inspect, history });
    assert.deepEqual(fixture.events.filter(sql => sql.startsWith('GRANT ')), permissions.passkeyPermissionStatements);
    assert(fixture.events.indexOf('INSPECT') < fixture.events.indexOf(permissions.passkeyPermissionStatements[0]));
    assert.equal(fixture.events.at(-2), 'INSPECT'); assert.equal(fixture.events.at(-1), 'COMMIT');
    assert.equal(fixture.inspections(), 2);
    assert.equal(receipt.status, 'active'); assert.equal(receipt.grants, 2);
    assert.equal(receipt.exactDeltaVerified, true); assert.equal(receipt.accountRecordsPreserved, true);
  });

  test('a failed second grant rolls back the whole activation and never reports success', async () => {
    const fixture = transactionFixture([pendingState()], { failQuery: sql => sql === permissions.passkeyPermissionStatements[1] });
    await assert.rejects(permissions.runPasskeyPermissionChange(fixture.client, { apply: true, inspect: fixture.inspect, history }), /Synthetic transport failure/);
    assert.equal(fixture.inspections(), 1);
    assert.equal(fixture.events.includes('COMMIT'), false);
    assert.equal(fixture.events.at(-1), 'ROLLBACK');
  });

  test('postflight detects unrelated privilege or account-row drift and rolls back', async () => {
    for (const mutation of [
      state => { state.effective.columns.find(row => row.relation === 'public.staff_access').insert = true; },
      state => { state.records.user.versions = 'unexpected-row-write'; },
      state => { state.other.database_acl = 'unexpected-grant'; },
    ]) {
      const before = pendingState(), after = permissions.expectedPasskeyPermissionState(before); mutation(after);
      const fixture = transactionFixture([before, after]);
      await assert.rejects(permissions.runPasskeyPermissionChange(fixture.client, { apply: true, inspect: fixture.inspect, history }),
        /UNEXPECTED_PASSKEY_PERMISSION_DELTA/);
      assert.equal(fixture.events.includes('COMMIT'), false);
      assert.equal(fixture.events.at(-1), 'ROLLBACK');
    }
  });

  test('a held permission-writer lease prevents inspection and writes', async () => {
    const fixture = transactionFixture([], { locked: false });
    await assert.rejects(permissions.runPasskeyPermissionChange(fixture.client, { apply: true, inspect: fixture.inspect, history }), /PASSKEY_PERMISSION_WRITER_BUSY/);
    assert.equal(fixture.inspections(), 0);
    assert.equal(fixture.events.some(sql => sql.startsWith('GRANT ')), false);
    assert.equal(fixture.events.at(-1), 'ROLLBACK');
  });

  test('an uncertain commit has a fixed inspection-required error and never replays writes', async () => {
    const before = pendingState();
    const fixture = transactionFixture([before, permissions.expectedPasskeyPermissionState(before)], { failQuery: sql => sql === 'COMMIT' });
    await assert.rejects(permissions.runPasskeyPermissionChange(fixture.client, { apply: true, inspect: fixture.inspect, history }),
      { message: 'PASSKEY_PERMISSION_COMMIT_UNCONFIRMED' });
    assert.equal(fixture.events.filter(sql => sql === 'COMMIT').length, 1);
    assert.deepEqual(fixture.events.filter(sql => sql.startsWith('GRANT ')), permissions.passkeyPermissionStatements);
    assert.equal(fixture.inspections(), 2);
    assert.equal(fixture.events.at(-1), 'ROLLBACK');
  });

  test('help exits without private inputs and invalid arguments expose only a fixed code', () => {
    const script = fileURLToPath(new URL('../../scripts/passkey-permissions.mjs', import.meta.url));
    const output = execFileSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
    assert.match(output, /Default: read-only preview/);
    assert.throws(() => execFileSync(process.execPath, [script, '--password=synthetic-secret'], { encoding: 'utf8', stdio: 'pipe' }), error => {
      assert.equal(error.status, 1);
      assert.equal(error.stdout, '');
      const value = JSON.parse(error.stderr);
      assert.equal(value.code, 'INVALID_PASSKEY_PERMISSION_ARGUMENTS');
      assert.equal(value.committed, false); assert.equal(value.inspectBeforeRetry, false);
      assert.equal(error.stderr.includes('synthetic-secret'), false);
      return true;
    });
  });
});
