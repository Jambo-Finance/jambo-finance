import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const ts = requireApp('typescript');
const source = await readFile(path.join(app, 'src/features/authentication/page-origin.ts'), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;

function fixture() {
  const state = { origin: undefined, reads: 0 };
  let release;
  const connection = new Promise(resolve => { release = resolve; });
  const dependencies = {
    'server-only': {},
    'next/server': { connection: () => connection },
    'next/navigation': { notFound() { throw new Error('NEXT_NOT_FOUND'); } },
    '@/configuration/authentication-access': {
      getAuthenticationOrigin() { state.reads++; return state.origin; },
    },
  };
  const loaded = { exports: {} };
  new Function('require', 'exports', 'module', compiled)(name => {
    assert(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
    return dependencies[name];
  }, loaded.exports, loaded);
  return { state, release, requireOrigin: loaded.exports.requireOnboardingOrigin };
}

test('onboarding waits for a request before reading the current runtime origin', async () => {
  const f = fixture();
  const pending = f.requireOrigin();
  assert.equal(f.state.reads, 0);
  f.state.origin = 'https://jambofinance.com';
  f.release();
  assert.equal(await pending, f.state.origin);
  assert.equal(f.state.reads, 1);
});

test('a missing runtime origin closes onboarding after request-time resolution', async () => {
  const f = fixture();
  const pending = f.requireOrigin();
  assert.equal(f.state.reads, 0);
  f.release();
  await assert.rejects(pending, { message: 'NEXT_NOT_FOUND' });
  assert.equal(f.state.reads, 1);
});
