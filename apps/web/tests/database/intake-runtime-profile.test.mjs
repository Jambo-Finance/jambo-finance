import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { buildNeonRuntimeGrantStatements, getNeonRuntimeProfile } from '../../scripts/neon-runtime-profile.mjs';

const role = 'fixture_intake_runtime';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const intakeNames = ['tax_filing_case_intake', 'tax_filing_case_intake_command'];

test('intake omission and false preserve all four released profile and SQL modes byte for byte', () => {
  for (const [options, profileHash, grantsHash] of [
    [{}, '19121e3d91b3f3654639502556847ba6484a940c4606b648ba390ce1277b683b',
      'b1a23cf8f75d35e48b476a34d0115cec0e8e257e02d8fa9cfaa7673b0a6bd5e9'],
    [{ pendingSetupCancellation: true }, '53a7e21a20565cb271a595e2be858cad4b0d609fc740d93526998377ecbf83e9',
      '96b0d508c5a1a8d866f43042e381da955b35385e183b946770913c661280a733'],
    [{ staffWorkspace: true }, 'a4bf96fdc4283d2004fc338b2d52150a8e8faea9bfef3343ba4e7b6087a9eaf2',
      '12834655711f5b93ad2c5e33c28a00c7edc330213e49b62346a5786462a54724'],
    [{ staffWorkspace: true, pendingSetupCancellation: true }, '58aabbabec9d4cd7d072fbec94b18c97d784a18724ec0cfa8e06152d14ed96b4',
      '640704b7147967ba8085cf22cab41455834e7f910c5e342d8e1fa63b27189677'],
  ]) {
    assert.equal(digest(getNeonRuntimeProfile(options)), profileHash);
    assert.equal(digest(buildNeonRuntimeGrantStatements(role, options)), grantsHash);
    for (const intake of [false, undefined]) {
      assert.deepEqual(getNeonRuntimeProfile({ ...options, intake }), getNeonRuntimeProfile(options));
      assert.deepEqual(buildNeonRuntimeGrantStatements(role, { ...options, intake }), buildNeonRuntimeGrantStatements(role, options));
    }
  }
});

test('intake is an explicit boolean option and cannot smuggle identifiers or optional capabilities', () => {
  for (const options of [{ intake: 'true' }, { intake: 1 }, { intake: null }, { intake: {} },
    { intake: true, typo: true }, Object.assign(Object.create({ intake: true }), {})]) {
    assert.throws(() => getNeonRuntimeProfile(options), /INVALID_RUNTIME_PROFILE_OPTIONS/);
    assert.throws(() => buildNeonRuntimeGrantStatements(role, options), /INVALID_RUNTIME_PROFILE_OPTIONS/);
  }
  for (const invalidRole of ['', 'Role', 'runtime;GRANT ALL', 'x'.repeat(64)]) {
    assert.throws(() => buildNeonRuntimeGrantStatements(invalidRole, { intake: true }), /INVALID_RUNTIME_ROLE_IDENTIFIER/);
  }
});

test('intake alone adds own-draft writes and only the retained-membership read needed for account timing', () => {
  const baseline = getNeonRuntimeProfile(), enabled = getNeonRuntimeProfile({ intake: true });
  assert.equal(enabled.version, 3); assert.equal(enabled.intake, true);
  assert.equal(enabled.tables.length, 18);
  assert.equal(Object.hasOwn(enabled, 'staffWorkspace'), false);
  assert.deepEqual(enabled.tables.slice(0, baseline.tables.length), baseline.tables);
  assert.deepEqual(enabled.tables.find(row => row.table === 'staff_workspace_membership'), {
    schema: 'public', table: 'staff_workspace_membership', select: true, insert: false, update: [], delete: false,
  });
  assert.deepEqual(enabled.tables.find(row => row.table === 'tax_filing_case_intake'), {
    schema: 'public', table: 'tax_filing_case_intake', select: true, insert: true,
    update: ['revision', 'filing_status', 'residence_state', 'dependent_count', 'updated_at'], delete: false,
  });
  assert.deepEqual(enabled.tables.find(row => row.table === 'tax_filing_case_intake_command'), {
    schema: 'public', table: 'tax_filing_case_intake_command', select: true, insert: true, update: [], delete: false,
  });
  assert.deepEqual(enabled.boundaries, baseline.boundaries);
});

test('intake composes with workspace permissions without duplicate relations or changing its existing rights', () => {
  const workspace = getNeonRuntimeProfile({ staffWorkspace: true });
  const enabled = getNeonRuntimeProfile({ staffWorkspace: true, intake: true });
  assert.equal(enabled.version, 3); assert.equal(enabled.staffWorkspace, true);
  assert.equal(enabled.tables.length, 21);
  assert.equal(new Set(enabled.tables.map(row => row.table)).size, enabled.tables.length);
  assert.deepEqual(enabled.tables.slice(0, workspace.tables.length), workspace.tables);
  assert.deepEqual(enabled.tables.slice(workspace.tables.length).map(row => row.table), intakeNames);
  assert.deepEqual(buildNeonRuntimeGrantStatements(role, { staffWorkspace: true, intake: true })
    .slice(0, buildNeonRuntimeGrantStatements(role, { staffWorkspace: true }).length),
  buildNeonRuntimeGrantStatements(role, { staffWorkspace: true }));
});

test('rendered intake grants are append-only for receipts and exclude ownership, workflow and identity writes', () => {
  const baseline = buildNeonRuntimeGrantStatements(role);
  const enabled = buildNeonRuntimeGrantStatements(role, { intake: true });
  assert.deepEqual(enabled.slice(0, baseline.length), baseline);
  assert.deepEqual(enabled.slice(baseline.length), [
    `GRANT SELECT ON TABLE "public"."staff_workspace_membership" TO "${role}"`,
    `GRANT SELECT, INSERT ON TABLE "public"."tax_filing_case_intake" TO "${role}"`,
    `GRANT UPDATE ("revision", "filing_status", "residence_state", "dependent_count", "updated_at") ON TABLE "public"."tax_filing_case_intake" TO "${role}"`,
    `GRANT SELECT, INSERT ON TABLE "public"."tax_filing_case_intake_command" TO "${role}"`,
  ]);
  for (const statement of enabled.slice(baseline.length)) {
    assert.doesNotMatch(statement, /\b(DELETE|TRUNCATE|REFERENCES|TRIGGER|MAINTAIN|GRANT OPTION|ALL|CREATE|ROLE)\b/);
    assert.doesNotMatch(statement, /"(?:actor_user_id|request_id|tax_filing_case_id|created_at|result_revision|workflow_state|role)"/);
  }
});

test('pending setup cancellation stays independent and the resulting profile remains immutable', () => {
  for (const staffWorkspace of [false, true]) {
    const options = { intake: true, staffWorkspace };
    const normal = getNeonRuntimeProfile(options);
    const cancellation = getNeonRuntimeProfile({ ...options, pendingSetupCancellation: true });
    assert.deepEqual(cancellation.tables.filter(row => row.table !== 'two_factor'), normal.tables.filter(row => row.table !== 'two_factor'));
    assert.equal(normal.tables.find(row => row.table === 'two_factor').delete, false);
    assert.equal(cancellation.tables.find(row => row.table === 'two_factor').delete, true);
    assert.throws(() => normal.tables.find(row => row.table === intakeNames[0]).update.push('created_at'), TypeError);
    assert.throws(() => normal.tables.push({ table: 'forged' }), TypeError);
  }
});
