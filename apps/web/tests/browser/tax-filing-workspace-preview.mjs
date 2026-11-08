import assert from 'node:assert/strict';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { startWorkspaceHost } from './workspace-host.mjs';

const args = process.argv.slice(2);
let port = 0;
if (args.length) {
  assert.equal(args.length, 2, 'Use only --port NUMBER.');
  assert.equal(args[0], '--port');
  port = Number(args[1]);
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
}
await startWorkspaceHost({
  fixtureFile: fileURLToPath(new URL('./tax-filing-workspace-fixture.tsx', import.meta.url)), port,
});
