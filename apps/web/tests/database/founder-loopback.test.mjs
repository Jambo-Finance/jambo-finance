import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { validateManifest } from '../../scripts/provision-founders.mjs';

function manifest(target = {}) {
  return { version: 1, requestId: randomUUID(), founderUserIds: ['synthetic-founder-b', 'synthetic-founder-a'],
    target: { host: '127.0.0.1', port: 5433, transport: 'loopback',
      database: 'jambo_finance_development', role: 'synthetic_founder_operator',
      schemaFingerprint: 'a'.repeat(64), history: [{ hash: 'b'.repeat(64), createdAt: '1000' }], ...target } };
}

test('loopback provisioning pins the literal reviewed target and copies its immutable manifest', () => {
  const input = manifest();
  const result = validateManifest(input);
  assert.deepEqual(result.founderUserIds, ['synthetic-founder-a', 'synthetic-founder-b']);
  assert.equal(result.target.host, '127.0.0.1');
  assert.equal(result.target.port, 5433);
  assert.equal(result.target.database, 'jambo_finance_development');
  input.target.host = '192.0.2.1';
  input.target.history[0].hash = 'c'.repeat(64);
  assert.equal(result.target.host, '127.0.0.1');
  assert.equal(result.target.history[0].hash, 'b'.repeat(64));
  for (const value of [result, result.target, result.target.history, result.target.history[0], result.founderUserIds]) {
    assert.equal(Object.isFrozen(value), true);
  }
});

test('unencrypted provisioning refuses loopback aliases, embedded addressing and target coercion', () => {
  const variants = [
    ...['localhost', 'LOCALHOST', '127.1', '127.000.000.001', '2130706433', '0x7f000001',
      '127.0.0.1.', '127.0.0.1 ', '::1', '[::1]', '::ffff:127.0.0.1',
      '127.0.0.1:5433', 'operator@127.0.0.1', '127.0.0.1/path'].map((host) => ({ host })),
    ...[5432, '5433', 0, 65536].map((port) => ({ port })),
    ...['postgres', 'production', 'JAMBO_FINANCE_DEVELOPMENT', 'jambo_finance_development ']
      .map((database) => ({ database })),
    { transport: 'tcp' }, { transport: 'loopback ' }, { ssl: false },
  ];
  for (const target of variants) assert.throws(() => validateManifest(manifest(target)),
    { code: 'INVALID_MANIFEST' }, `Unexpected acceptance: ${JSON.stringify(target)}`);
});

test('the local exception preserves separately validated Unix and TLS manifest modes', () => {
  const unix = validateManifest(manifest({ transport: 'unix', host: '/tmp/synthetic-founder-fixture',
    port: 59438, database: 'postgres' }));
  const tls = validateManifest(manifest({ transport: 'tls', host: 'database.example.invalid',
    port: 5432, database: 'reviewed_remote_database' }));
  assert.equal(unix.target.transport, 'unix');
  assert.equal(tls.target.transport, 'tls');
  assert.throws(() => validateManifest(manifest({ transport: 'unix', host: 'relative/socket' })),
    { code: 'INVALID_MANIFEST' });
  assert.throws(() => validateManifest(manifest({ transport: 'tls', host: 'user@database.example.invalid' })),
    { code: 'INVALID_MANIFEST' });
});
