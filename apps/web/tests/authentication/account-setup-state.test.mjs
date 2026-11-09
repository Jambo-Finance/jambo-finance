import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

// These are frontend progression/validation checks, not server authorization.
// Compile the saved pure TypeScript module in memory: no app startup, private
// settings, generated bundle, database, network or credential operation.
const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const typescript = require('typescript');
const source = await readFile(path.join(app, 'src/features/authentication/setup-state.ts'), 'utf8');
const compiled = typescript.transpileModule(source, {
  fileName: 'setup-state.ts',
  reportDiagnostics: true,
  compilerOptions: {
    module: typescript.ModuleKind.CommonJS,
    target: typescript.ScriptTarget.ES2022,
  },
});
assert.equal(compiled.diagnostics.filter((item) => item.category === typescript.DiagnosticCategory.Error).length, 0);
const loaded = { exports: {} };
const rejectImport = () => { throw new Error('The frontend progression module must remain independent of runtime services.'); };
new Function('exports', 'module', 'require', compiled.outputText)(loaded.exports, loaded, rejectImport);
const { initialAccountSetupProgress, advanceAccountSetup, canOpenAccountSetupScreen, validateRegistration } = loaded.exports;

const email = 'onboarding-fixture@example.invalid';
const initialBatchId = '8c7b112b-5002-4b80-94e3-1779c8993a91';
const replacementBatchId = '9f27dbea-cbb1-435d-87db-09e69a9984fd';
const unrelatedBatchId = '0eab18d5-0499-48f4-8b9a-afb5f1204134';
function registered() {
  return advanceAccountSetup(initialAccountSetupProgress(), { type: 'registered', email });
}
function verifiedEmail() {
  return advanceAccountSetup(registered(), { type: 'email-verified' });
}
function verifiedAuthenticator() {
  return advanceAccountSetup(verifiedEmail(), { type: 'authenticator-verified', recoveryVersion: initialBatchId });
}
function acknowledged() {
  const progress = verifiedAuthenticator();
  return advanceAccountSetup(progress, { type: 'recovery-acknowledged', version: progress.recoveryVersion });
}
function completed(outcome) {
  return advanceAccountSetup(acknowledged(), { type: outcome });
}
function values(overrides = {}) {
  return { name: 'Onboarding fixture', email, password: 'fixture-password', confirmPassword: 'fixture-password', ...overrides };
}
function blocked(screen, progress) {
  assert.equal(canOpenAccountSetupScreen(screen, progress), false, `${screen} must remain inaccessible at this UI step`);
}
function rejectsEvent(progress, event) {
  assert.throws(() => advanceAccountSetup(progress, event), /ONBOARDING_PROGRESS_REQUIRES_PREVIOUS_STEP/);
}

test('a fresh frontend flow cannot jump to later screens', () => {
  const progress = initialAccountSetupProgress();
  assert.equal(canOpenAccountSetupScreen('registration', progress), true);
  for (const screen of ['email-verification', 'authenticator-setup', 'recovery-codes', 'passkey-setup', 'setup-complete']) blocked(screen, progress);
});

test('premature completion events reject without changing the current frontend progress', () => {
  const progress = Object.freeze(initialAccountSetupProgress());
  for (const event of [
    { type: 'email-verified' }, { type: 'authenticator-verified', recoveryVersion: initialBatchId },
    { type: 'recovery-regenerated', version: replacementBatchId }, { type: 'recovery-acknowledged', version: initialBatchId },
    { type: 'passkey-added' }, { type: 'passkey-skipped' },
  ]) rejectsEvent(progress, event);
  assert.deepEqual(progress, initialAccountSetupProgress());
});

test('registration opens email verification and cannot bypass verification or factor setup', () => {
  const progress = registered();
  assert.equal(progress.email, email);
  assert.equal(canOpenAccountSetupScreen('email-verification', progress), true);
  for (const screen of ['authenticator-setup', 'recovery-codes', 'passkey-setup', 'setup-complete']) blocked(screen, progress);
  rejectsEvent(progress, { type: 'authenticator-verified', recoveryVersion: initialBatchId });
});

test('email verification opens authenticator setup but cannot finish onboarding by itself', () => {
  const progress = verifiedEmail();
  assert.equal(canOpenAccountSetupScreen('authenticator-setup', progress), true);
  for (const screen of ['recovery-codes', 'passkey-setup', 'setup-complete']) blocked(screen, progress);
  rejectsEvent(progress, { type: 'recovery-acknowledged', version: initialBatchId });
});

test('confirmed authenticator still requires acknowledgement of the displayed recovery-code batch', () => {
  const progress = verifiedAuthenticator();
  assert.equal(canOpenAccountSetupScreen('recovery-codes', progress), true);
  blocked('passkey-setup', progress);
  blocked('setup-complete', progress);
  rejectsEvent(progress, { type: 'passkey-skipped' });
  rejectsEvent(progress, { type: 'passkey-added' });
});

test('current recovery-code acknowledgement opens the optional passkey choice, not completion', () => {
  const progress = acknowledged();
  assert.equal(canOpenAccountSetupScreen('passkey-setup', progress), true);
  blocked('setup-complete', progress);
});

test('the full normal flow can complete after explicitly skipping the optional passkey', () => {
  const progress = completed('passkey-skipped');
  assert.equal(progress.passkey, 'skipped');
  assert.equal(progress.authenticatorVerified, true);
  assert.equal(progress.emailVerified, true);
  assert.equal(progress.acknowledgedVersion, progress.recoveryVersion);
  assert.equal(canOpenAccountSetupScreen('setup-complete', progress), true);
});

test('the full normal flow can complete after adding the optional passkey while retaining authenticator progress', () => {
  const progress = completed('passkey-added');
  assert.equal(progress.passkey, 'added');
  assert.equal(progress.authenticatorVerified, true);
  assert.equal(progress.acknowledgedVersion, progress.recoveryVersion);
  assert.equal(canOpenAccountSetupScreen('setup-complete', progress), true);
});

test('acknowledgement requires the exact opaque recovery-code batch ID', () => {
  const first = verifiedAuthenticator();
  const next = advanceAccountSetup(first, { type: 'recovery-regenerated', version: replacementBatchId });
  for (const version of [first.recoveryVersion, unrelatedBatchId, replacementBatchId.toUpperCase(), '', undefined, null, 1]) {
    rejectsEvent(next, { type: 'recovery-acknowledged', version });
  }
  assert.equal(next.acknowledgedVersion, null);
  blocked('passkey-setup', next);
  const accepted = advanceAccountSetup(next, { type: 'recovery-acknowledged', version: next.recoveryVersion });
  assert.equal(canOpenAccountSetupScreen('passkey-setup', accepted), true);
});

test('authenticator confirmation requires a nonempty opaque string batch ID', () => {
  const progress = Object.freeze(verifiedEmail());
  for (const recoveryVersion of [undefined, null, '', '   ', 0, 1, true, {}, []]) {
    rejectsEvent(progress, { type: 'authenticator-verified', recoveryVersion });
  }
  assert.equal(progress.authenticatorVerified, false);
  assert.equal(progress.recoveryVersion, '');
  const next = advanceAccountSetup(progress, { type: 'authenticator-verified', recoveryVersion: initialBatchId });
  assert.equal(next.recoveryVersion, initialBatchId);
  assert.equal(next.authenticatorVerified, true);
});

test('recovery regeneration requires a new nonempty opaque string batch ID', () => {
  const progress = Object.freeze(completed('passkey-added'));
  for (const version of [undefined, null, '', '   ', 0, 1, true, {}, [], initialBatchId]) {
    rejectsEvent(progress, { type: 'recovery-regenerated', version });
  }
  assert.equal(progress.recoveryVersion, initialBatchId);
  assert.equal(progress.acknowledgedVersion, initialBatchId);
  assert.equal(progress.passkey, 'added');
  assert.equal(canOpenAccountSetupScreen('setup-complete', progress), true);
});

test('regenerating recovery codes resets acknowledgement and the completion decision', () => {
  for (const outcome of ['passkey-added', 'passkey-skipped']) {
    const original = completed(outcome);
    const replacement = advanceAccountSetup(original, { type: 'recovery-regenerated', version: replacementBatchId });
    assert.equal(replacement.recoveryVersion, replacementBatchId);
    assert.notEqual(replacement.recoveryVersion, original.recoveryVersion);
    assert.equal(replacement.acknowledgedVersion, null);
    assert.equal(replacement.passkey, 'not-chosen');
    assert.equal(replacement.registered, true);
    assert.equal(replacement.emailVerified, true);
    assert.equal(replacement.authenticatorVerified, true);
    blocked('passkey-setup', replacement);
    blocked('setup-complete', replacement);
    const saved = advanceAccountSetup(replacement, { type: 'recovery-acknowledged', version: replacement.recoveryVersion });
    blocked('setup-complete', saved);
    assert.equal(canOpenAccountSetupScreen('setup-complete', advanceAccountSetup(saved, { type: outcome })), true);
  }
});

test('re-registration clears the prior account flow, recovery batch and passkey decision', () => {
  const regenerated = advanceAccountSetup(completed('passkey-added'), { type: 'recovery-regenerated', version: replacementBatchId });
  const saved = advanceAccountSetup(regenerated, { type: 'recovery-acknowledged', version: replacementBatchId });
  const original = advanceAccountSetup(saved, { type: 'passkey-added' });
  const replacement = advanceAccountSetup(original, { type: 'registered', email: 'different-fixture@example.invalid' });
  assert.deepEqual(replacement, { ...initialAccountSetupProgress(), email: 'different-fixture@example.invalid', registered: true });
  assert.equal(original.email, email);
  blocked('authenticator-setup', replacement);
  blocked('setup-complete', replacement);
});

test('successful transitions return new progress without mutating frozen prior values', () => {
  const original = Object.freeze(registered());
  const next = advanceAccountSetup(original, { type: 'email-verified' });
  assert.notEqual(next, original);
  assert.equal(original.emailVerified, false);
  assert.equal(next.emailVerified, true);
  const another = initialAccountSetupProgress();
  assert.notEqual(another, initialAccountSetupProgress());
});

test('registration accepts password lengths8 and128 and rejects7 and129', () => {
  for (const length of [8, 128]) {
    const password = 'a'.repeat(length);
    assert.deepEqual(validateRegistration(values({ password, confirmPassword: password })), {});
  }
  for (const [length, error] of [[7, 'passwordTooShort'], [129, 'passwordTooLong']]) {
    const password = 'a'.repeat(length);
    assert.deepEqual(validateRegistration(values({ password, confirmPassword: password })), { password: error });
  }
});

test('password spaces are preserved when checking length and exact confirmation', () => {
  const password = '  pass  ';
  assert.equal(password.length, 8);
  assert.deepEqual(validateRegistration(values({ password, confirmPassword: password })), {});
  assert.deepEqual(validateRegistration(values({ password, confirmPassword: password.trim() })), { confirmPassword: 'passwordMismatch' });
});

test('password confirmation requires exact characters and case', () => {
  assert.deepEqual(validateRegistration(values({ confirmPassword: 'Fixture-password' })), { confirmPassword: 'passwordMismatch' });
  assert.deepEqual(validateRegistration(values({ confirmPassword: '' })), { confirmPassword: 'passwordMismatch' });
});

test('blank display names fail while padded meaningful names remain accepted without modifying input', () => {
  for (const name of ['', '   ', '\t\n', '\u2003']) assert.equal(validateRegistration(values({ name })).name, 'nameRequired');
  const input = Object.freeze(values({ name: '  Onboarding fixture  ' }));
  assert.deepEqual(validateRegistration(input), {});
  assert.equal(input.name, '  Onboarding fixture  ');
});

test('email syntax rejects malformed addresses and accepts trimmed plus-addresses without rewriting input', () => {
  for (const address of ['', 'missing-at.example.invalid', 'missing-domain@', 'one@@example.invalid', 'has space@example.invalid', 'one@example']) {
    assert.equal(validateRegistration(values({ email: address })).email, 'emailInvalid', address);
  }
  const input = Object.freeze(values({ email: '  onboarding+fixture@example.invalid  ' }));
  assert.deepEqual(validateRegistration(input), {});
  assert.equal(input.email, '  onboarding+fixture@example.invalid  ');
});

test('invalid registration fields report independent actionable errors together', () => {
  assert.deepEqual(validateRegistration({ name: ' ', email: 'invalid', password: 'short', confirmPassword: 'different' }), {
    name: 'nameRequired', email: 'emailInvalid', password: 'passwordTooShort', confirmPassword: 'passwordMismatch',
  });
});
