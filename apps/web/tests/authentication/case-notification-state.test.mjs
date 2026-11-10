import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const requireApp = createRequire(new URL('../../package.json', import.meta.url));
const ts = requireApp('typescript');
const source = await readFile(new URL('../../src/server/tax-filing-cases/notification-state.ts', import.meta.url), 'utf8');
const entry = { exports: {} };
new Function('module', 'exports', ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
} }).outputText)(entry, entry.exports);
const { caseEmailDelivery } = entry.exports;

test('case delivery state never promotes a pending, skipped or failed copy to accepted', () => {
  for (const [states, expected] of [[[], 'not-requested'], [['pending'], 'queued'], [['sending'], 'queued'],
    [['accepted', 'pending'], 'queued'], [['accepted', 'accepted'], 'accepted'], [['skipped'], 'not-sent'],
    [['accepted', 'skipped'], 'not-sent'], [['failed', 'accepted'], 'failed'], [['failed', 'pending'], 'failed']]) {
    assert.equal(caseEmailDelivery(states), expected);
  }
});
test('unknown delivery states fail closed rather than inventing delivered status', () => {
  assert.throws(() => caseEmailDelivery(['delivered']));
});
