import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const ts = requireApp('typescript');
const source = await readFile(path.join(app, 'tests/browser/fixture-verification-return.ts'), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;
const signedOut = Object.freeze({ state: 'signed-out' });
const origin = 'http://localhost:43210';

// Execute the saved hook. Only React ref/callback plumbing and Next navigation
// are replaced; URL parsing and the callback's decisions remain real.
function fixture(href, onReplace) {
  const location = { href };
  const calls = [];
  const refs = [];
  let refIndex = 0;
  const router = { replace(destination, options) {
    calls.push({ destination, options });
    onReplace?.(calls);
  } };
  const dependencies = {
    react: {
      useRef(initial) { return refs[refIndex++] ??= { current: initial }; },
      useCallback(callback) { return callback; },
    },
    'next/navigation': { useRouter: () => router },
  };
  const loadedModule = { exports: {} };
  new Function('require', 'exports', 'module', 'window', compiled)(name => {
    assert.ok(Object.hasOwn(dependencies, name), `Unexpected hook dependency: ${name}`);
    return dependencies[name];
  }, loadedModule.exports, loadedModule, { location });
  function render() {
    refIndex = 0;
    return loadedModule.exports.useFixtureVerificationReturn();
  }
  return { location, calls, render, callback: render() };
}

test('null provider status leaves the return pending for later confirmation', () => {
  const f = fixture(`${origin}/?onboarding=sign-in`);
  f.callback(null); f.callback(null);
  assert.deepEqual(f.calls, []);
  f.callback(signedOut);
  assert.deepEqual(f.calls, [{ destination: '/', options: { scroll: false } }]);
});

test('error callbacks remain untouched and do not consume a later valid return', () => {
  for (const error of ['invalidLink', '']) {
    const f = fixture(`${origin}/?onboarding=sign-in&error=${error}#notice`);
    f.callback(signedOut);
    assert.deepEqual(f.calls, []);
    f.location.href = `${origin}/?onboarding=sign-in`;
    f.callback(signedOut);
    assert.deepEqual(f.calls, [{ destination: '/', options: { scroll: false } }]);
  }
});

test('confirmed return removes only onboarding and preserves parameters and hash', () => {
  const f = fixture(`${origin}/?keep=first&onboarding=sign-in&keep=second#conversation`);
  f.callback(signedOut);
  assert.deepEqual(f.calls, [{ destination: '/?keep=first&keep=second#conversation', options: { scroll: false } }]);
});

test('return is consumed before navigation and only once across repeated callbacks', () => {
  let f;
  f = fixture(`${origin}/?onboarding=sign-in`, calls => {
    if (calls.length === 1) f.callback(signedOut);
  });
  f.callback(signedOut);
  f.callback(signedOut);
  f.render()(signedOut);
  assert.deepEqual(f.calls, [{ destination: '/', options: { scroll: false } }]);
});

test('ordinary URLs remain untouched without consuming the verification intent', () => {
  for (const href of [`${origin}/?keep=yes#conversation`, `${origin}/?onboarding=registration`]) {
    const f = fixture(href);
    f.callback(signedOut);
    assert.deepEqual(f.calls, []);
    f.location.href = `${origin}/?onboarding=sign-in`;
    f.callback(signedOut);
    assert.deepEqual(f.calls, [{ destination: '/', options: { scroll: false } }]);
  }
});
