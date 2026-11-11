import assert from 'node:assert/strict';
import test from 'node:test';
import { buildNeonRuntimeGrantStatements, getNeonRuntimeProfile } from '../../scripts/neon-runtime-profile.mjs';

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
