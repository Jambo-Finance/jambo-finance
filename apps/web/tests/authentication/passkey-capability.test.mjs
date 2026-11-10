import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const require = createRequire(new URL('../../package.json', import.meta.url));
const ts = require('typescript');
const source = await readFile(new URL('../../src/features/authentication/passkey-capability.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const loaded = { exports: {} };
new Function('module', 'exports', compiled.outputText)(loaded, loaded.exports);
const { inspectPasskeyAvailability } = loaded.exports;

function browser(probe = async () => true) {
  return { isSecureContext: true, PublicKeyCredential: { isUserVerifyingPlatformAuthenticatorAvailable: probe },
    navigator: { credentials: { create() {}, get() {} } } };
}

test('absent WebAuthn or insecure origins are unavailable without invoking a native authenticator', async () => {
  let probes = 0;
  const supported = browser(async () => { probes++; return true; });
  for (const environment of [
    { ...supported, isSecureContext: false },
    { ...supported, PublicKeyCredential: undefined },
    { ...supported, navigator: {} },
    { ...supported, navigator: { credentials: { create() {} } } },
  ]) assert.equal(await inspectPasskeyAvailability(environment), 'unsupported');
  assert.equal(probes, 0);
});

test('no built-in authenticator is distinct from no WebAuthn; external-key and phone paths remain possible', async () => {
  assert.equal(await inspectPasskeyAvailability(browser(async () => false)), 'no-platform');
  assert.equal(await inspectPasskeyAvailability(browser()), 'available');
});

test('older missing probes, rejected probes and SSR are unknown rather than unsupported', async () => {
  assert.equal(await inspectPasskeyAvailability({ ...browser(), PublicKeyCredential: {} }), 'unknown');
  assert.equal(await inspectPasskeyAvailability(browser(async () => { throw new Error('probe refused'); })), 'unknown');
  assert.equal(await inspectPasskeyAvailability(), 'unknown');
});

test('the platform probe retains its native receiver', async () => {
  const environment = browser();
  environment.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = async function () {
    assert.equal(this, environment.PublicKeyCredential);
    return true;
  };
  assert.equal(await inspectPasskeyAvailability(environment), 'available');
});
