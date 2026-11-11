import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const { structuredClone } = globalThis;

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const ts = requireApp('typescript');
const modules = new Map();
for (const name of ['flow-store', 'authentication-client', 'setup-state', 'passkey-enrollment-contract']) {
  const source = await readFile(path.join(app, `src/features/authentication/${name}.ts`), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  modules.set(`./${name}`, { source: compiled });
}
function load(name) {
  if (name === 'zustand/vanilla') return requireApp(name);
  if (name === '@better-auth/passkey/client') return { passkeyClient: () => ({}) };
  if (name === 'better-auth/client/plugins') return { twoFactorClient: () => ({}) };
  if (name === 'better-auth/react') return { createAuthClient() { throw new Error('No native transport in store unit tests.'); } };
  const loadedModule = modules.get(name);
  assert(loadedModule, `Unexpected test dependency: ${name}`);
  if (!loadedModule.exports) {
    loadedModule.exports = {};
    new Function('require', 'exports', 'module', loadedModule.source)(load, loadedModule.exports, loadedModule);
  }
  return loadedModule.exports;
}
const { createAuthenticationFlowStore, parseOnboardingStatus, authenticationServerSnapshot } = load('./flow-store');
const firstVersion = '11111111-1111-4111-8111-111111111111';
const nextVersion = '22222222-2222-4222-8222-222222222222';
const uri = 'otpauth://totp/Jambo:fixture?secret=JBSWY3DPEHPK3PXP&issuer=Jambo';
const codes = ['fixture-code-one', 'fixture-code-two'];
function account(overrides = {}) {
  return { state: 'authenticated', account: { id: 'account-one', email: 'fixture@example.invalid', emailVerified: true },
    session: { id: 'session-one', factorMethod: null }, authenticator: 'absent',
    recoveryCodesVersion: null, recoveryCodesAcknowledgedVersion: null, hasPasskey: false, setupComplete: false, ...overrides };
}
function fixture(initial = account(), initialScreen, initialStatus) {
  const state = { status: initial, calls: [], statusReads: 0, lostAck: false, logoutFails: false, lostGeneration: false, readFailure: false };
  const call = name => { state.calls.push(name); };
  const client = {
    async signUp() { call('signUp'); return { data: { token: 'NEVER-RETAIN-TOKEN', emailVerification: 'requested' } }; },
    async resendVerification() { call('resend'); return { data: { success: true } }; },
    async verifyEmail() { call('verifyEmail'); return { data: { status: true, token: null } }; },
    async signIn() { call('signIn'); state.status = account(); return { data: { token: 'NEVER-RETAIN-TOKEN' } }; },
    async verifyTotp() {
      call('verifyTotp'); state.status = { ...state.status, authenticator: 'verified', session: { id: 'rotated-session', factorMethod: 'totp' } };
      return { data: { token: 'NEVER-RETAIN-TOKEN' } };
    },
    async verifyRecoveryCode() { call('verifyRecovery'); state.status = { ...state.status, session: { id: 'recovery-session', factorMethod: 'recovery-code' } }; return { data: {} }; },
    async enableAuthenticator() {
      call('enable'); state.status = { ...state.status, authenticator: 'pending', recoveryCodesVersion: firstVersion };
      if (state.lostGeneration) return { error: { code: 'REQUEST_UNCONFIRMED' } };
      return { data: { totpURI: uri, backupCodes: codes, recoveryCodesVersion: firstVersion } };
    },
    async restoreAuthenticator() { call('restore'); return { data: { totpURI: uri } }; },
    async regenerateRecoveryCodes() {
      call('regenerate'); state.status = { ...state.status, recoveryCodesVersion: nextVersion, recoveryCodesAcknowledgedVersion: null, setupComplete: false };
      if (state.lostGeneration) return { error: { code: 'REQUEST_UNCONFIRMED' } };
      return { data: { backupCodes: ['replacement-code'], recoveryCodesVersion: nextVersion } };
    },
    async addPasskey() { call('addPasskey'); state.status = { ...state.status, hasPasskey: true }; return { data: { id: 'fixture-passkey', userId: state.status.account.id } }; },
    async signInWithPasskey() { call('signInWithPasskey'); state.status = account({ session: { id: 'passkey-session', factorMethod: 'passkey' } }); return { data: {} }; },
    async signOut() { call('signOut'); if (state.logoutFails) return { error: { code: 'LOGOUT_NOT_CONFIRMED', status: 503 } }; state.status = { state: 'signed-out' }; return { data: { success: true } }; },
  };
  const store = createAuthenticationFlowStore({ client,
    async readStatus() {
      state.statusReads++;
      if (state.readFailure) throw new Error('Synthetic transport outage.');
      if (state.nextRead) { const pending = state.nextRead; state.nextRead = null; return pending; }
      return structuredClone(state.status);
    },
    async acknowledge(version) {
      call('acknowledge'); assert.equal(version, state.status.recoveryCodesVersion);
      state.status = { ...state.status, recoveryCodesAcknowledgedVersion: version, setupComplete: state.status.authenticator === 'verified' };
      return state.lostAck ? { error: { code: 'REQUEST_UNCONFIRMED' } } : { data: { ok: true } };
    }, callbackURL: 'http://localhost:3009/?onboarding=sign-in', initialScreen, initialStatus });
  return { state, client, store };
}
async function enrolled() {
  const value = fixture(); await value.store.refresh();
  assert.deepEqual(await value.store.initializeAuthenticator('synthetic-password'), { ok: true });
  assert.deepEqual(await value.store.verifyAuthenticator('123456'), { ok: true });
  return value;
}

test('native status parsing discards credentials and rejects contradictory completion', () => {
  const value = account(); value.token = 'SECRET'; value.session.token = 'SECRET';
  assert(!JSON.stringify(parseOnboardingStatus(value)).includes('SECRET'));
  assert.throws(() => parseOnboardingStatus({ ...value, setupComplete: true }));
  assert(!JSON.stringify(authenticationServerSnapshot).includes('fixture-code'));
});

test('registration has no authenticated completion or retained password/token', async () => {
  const { store } = fixture({ state: 'signed-out' });
  await store.register({ name: 'Local fixture', email: 'fixture@example.invalid', password: 'NEVER-RETAIN-PASSWORD', confirmPassword: 'NEVER-RETAIN-PASSWORD' });
  assert.equal(store.getSnapshot().screen, 'email-verification');
  assert.equal(store.getSnapshot().status.state, 'signed-out');
  assert(!JSON.stringify(store.getSnapshot()).includes('NEVER-RETAIN'));
  assert.equal(store.getSnapshot().emailVerification, 'requested');
});

test('signup receipt distinguishes requested code from post-account issuance failure and missing acknowledgement', async () => {
  for (const [data, expected] of [
    [{ token: null, emailVerification: 'requested' }, 'requested'],
    [{ token: null, emailVerification: 'delivery-unavailable' }, 'delivery-unavailable'],
    [{ token: null, emailVerification: 'unconfirmed' }, 'unconfirmed'],
    [{ token: null }, 'unconfirmed'],
    [undefined, 'unconfirmed'],
  ]) {
    const { store, client } = fixture({ state: 'signed-out' });
    client.signUp = async () => ({ data });
    assert.deepEqual(await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' }), { ok: true });
    assert.equal(store.getSnapshot().screen, 'email-verification');
    assert.equal(store.getSnapshot().emailVerification, expected);
    assert.equal(store.getSnapshot().emailHint, 'fixture@example.invalid');
    assert.equal(store.getSnapshot().status.state, 'signed-out');
    assert.equal(store.getSnapshot().resendAvailableAt, 0, 'Signup never manufactures a successful resend cooldown.');
    assert.deepEqual(await store.resendEmail(), { ok: true }, 'explicit resend can recover after account creation without another signup');
  }
});

test('unknown signup server failure does not infer account creation or manufacture a code request receipt', async () => {
  const { store, client } = fixture({ state: 'signed-out' });
  client.signUp = async () => ({ error: { code: 'UNKNOWN_ERROR', status: 500 } });
  assert.deepEqual(await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' }), { ok: false, message: 'native.requestUnconfirmed' });
  assert.equal(store.getSnapshot().screen, 'registration');
  assert.equal(store.getSnapshot().emailVerification, 'not-requested');
  assert.equal(store.getSnapshot().emailHint, '');
  assert.equal(store.getSnapshot().status.state, 'signed-out');
});

test('email OTP verifies ownership and resumes normal sign-in without a session, factor proof or retained code', async () => {
  const { store, client, state } = fixture({ state: 'signed-out' });
  await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
  const requests = [];
  client.verifyEmail = async (input, language) => {
    requests.push({ input, language });
    return { data: { status: true, token: null, user: { id: 'DO-NOT-RETAIN-NATIVE-USER' } } };
  };
  assert.deepEqual(await store.verifyEmailCode('456789', 'sw'), { ok: true });
  assert.deepEqual(requests, [{ input: { email: 'fixture@example.invalid', otp: '456789' }, language: 'sw' }]);
  assert.equal(store.getSnapshot().screen, 'sign-in');
  assert.equal(store.getSnapshot().emailVerification, 'verified');
  assert.equal(store.getSnapshot().status.state, 'signed-out');
  assert.equal(store.progress().emailVerified, false, 'email ownership is not an authenticated account DTO');
  assert.equal(store.getSnapshot().challengePending, false);
  assert.equal(store.getSnapshot().batch, null);
  assert.equal(state.calls.includes('signIn'), false);
  for (const secret of ['456789', 'DO-NOT-RETAIN-NATIVE-USER']) assert(!JSON.stringify(store.getSnapshot()).includes(secret));
});

test('email OTP rejects malformed input, expired/rejected codes and unconfirmed native acknowledgements', async () => {
  const { store, client } = fixture({ state: 'signed-out' });
  await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
  let calls = 0;
  client.verifyEmail = async () => { calls++; return { data: { status: true, token: null } }; };
  for (const code of ['', '12345', '1234567', '12 3456', '١٢٣٤٥٦']) assert.deepEqual(await store.verifyEmailCode(code), { ok: false, message: 'native.emailCodeInvalid' });
  assert.equal(calls, 0);
  for (const [code, message] of [['INVALID_OTP', 'native.emailCodeInvalid'], ['OTP_EXPIRED', 'native.emailCodeExpired'], ['TOO_MANY_ATTEMPTS', 'native.emailCodeRequired']]) {
    client.verifyEmail = async () => ({ error: { code, status: 400 } });
    assert.deepEqual(await store.verifyEmailCode('123456'), { ok: false, message });
    assert.equal(store.getSnapshot().screen, 'email-verification');
    assert.equal(store.getSnapshot().status.state, 'signed-out');
  }
  for (const data of [null, {}, { status: true }, { status: true, token: 'unexpected-token' }, { status: false, token: null }]) {
    client.verifyEmail = async () => ({ data });
    assert.deepEqual(await store.verifyEmailCode('123456'), { ok: false, message: 'native.requestUnconfirmed' });
  }
});

test('email code requests require native acknowledgement and retain cooldown without claiming inbox delivery', async () => {
  const { store, client } = fixture({ state: 'signed-out' });
  await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
  client.resendVerification = async () => ({ data: { status: true } });
  assert.deepEqual(await store.resendEmail(), { ok: false, message: 'native.emailCodeUnconfirmed' });
  assert.equal(store.getSnapshot().emailVerification, 'unconfirmed');
  client.resendVerification = async () => ({ error: { code: 'TOO_MANY_REQUESTS', status: 429 }, retryAfterSeconds: 45 });
  assert.deepEqual(await store.resendEmail(), { ok: false, message: 'native.rateLimited' });
  assert(store.getSnapshot().resendAvailableAt >= Date.now() + 44_000);
  client.resendVerification = async () => ({ data: { success: true } });
  assert.deepEqual(await store.resendEmail(), { ok: true });
  assert.equal(store.getSnapshot().emailVerification, 'sent', 'native acknowledgement describes the request, not mailbox delivery');
  client.resendVerification = async () => ({ error: { code: 'TOO_MANY_REQUESTS', status: 429 }, retryAfterSeconds: 45 });
  assert.deepEqual(await store.resendEmail(), { ok: false, message: 'native.rateLimited' });
  assert.equal(store.getSnapshot().emailVerification, 'sent', 'a rejected resend does not invalidate the prior code request');
  client.resendVerification = async () => ({ error: { code: 'UNKNOWN_ERROR', status: 503 } });
  assert.deepEqual(await store.resendEmail(), { ok: false, message: 'native.emailCodeUnconfirmed' });
  assert.equal(store.getSnapshot().emailVerification, 'unconfirmed');
});

test('an awaited resend delivery failure replaces earlier success and permits an explicit retry', async () => {
  for (const priorState of ['requested', 'sent']) {
    const { store, client } = fixture({ state: 'signed-out' });
    await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
    if (priorState === 'sent') assert.deepEqual(await store.resendEmail(), { ok: true });
    const priorCooldown = store.getSnapshot().resendAvailableAt;
    let respond;
    client.resendVerification = () => new Promise(resolve => { respond = resolve; });
    const pending = store.resendEmail();
    assert.equal(store.getSnapshot().busy, true);
    assert.equal(store.getSnapshot().emailVerification, priorState);
    respond({ error: { code: 'EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE', status: 503 } });
    assert.deepEqual(await pending, { ok: false, message: 'native.emailCodeDeliveryUnavailable' });
    assert.equal(store.getSnapshot().busy, false);
    assert.equal(store.getSnapshot().emailVerification, 'delivery-unavailable');
    assert.equal(store.getSnapshot().resendAvailableAt, priorCooldown, 'A failed send must not create or extend the success cooldown.');
    assert.equal(store.getSnapshot().screen, 'email-verification');
    assert.equal(store.getSnapshot().status.state, 'signed-out');
    assert.equal(store.getSnapshot().totpURI, '');
    assert.equal(store.getSnapshot().batch, null);
    client.resendVerification = async () => ({ data: { success: true } });
    const retryStartedAt = Date.now();
    assert.deepEqual(await store.resendEmail(), { ok: true });
    assert.equal(store.getSnapshot().emailVerification, 'sent');
    assert.ok(store.getSnapshot().resendAvailableAt >= retryStartedAt + 30_000);
    client.resendVerification = async () => ({ error: { code: 'EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE', status: 429 }, retryAfterSeconds: 45 });
    assert.deepEqual(await store.resendEmail(), { ok: false, message: 'native.rateLimited' });
    assert.equal(store.getSnapshot().emailVerification, 'sent', 'HTTP throttling takes priority over the native error label.');
    assert.ok(store.getSnapshot().resendAvailableAt >= Date.now() + 44_000);
  }
});

test('invalidated email verification cannot move a discarded signup flow or falsely complete sign-in', async () => {
  const { store, client } = fixture({ state: 'signed-out' });
  await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
  let release;
  client.verifyEmail = () => new Promise(resolve=>{ release = resolve; });
  const pending = store.verifyEmailCode('123456');
  store.invalidate();
  release({ data: { status: true, token: null } });
  assert.equal((await pending).ok, false);
  assert.equal(store.getSnapshot().emailVerification, 'not-requested');
  assert.equal(store.getSnapshot().emailHint, '');
  assert.equal(store.getSnapshot().status.state, 'signed-out');
});

test('unavailable authoritative status after email verification cannot claim completion', async () => {
  const { store, state } = fixture({ state: 'signed-out' });
  await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
  state.readFailure = true;
  assert.deepEqual(await store.verifyEmailCode('123456'), { ok: false, message: 'native.requestUnconfirmed' });
  assert.equal(store.getSnapshot().unavailable, true);
  assert.notEqual(store.getSnapshot().emailVerification, 'verified');
});

test('registration and resend pass the current action language without storing it in account state', async () => {
  const { store, client } = fixture({ state: 'signed-out' });
  const requests = [];
  client.signUp = async (input, pageLanguage) => { requests.push({ operation: 'signup', input, pageLanguage }); return { data: {} }; };
  client.resendVerification = async (input, pageLanguage) => { requests.push({ operation: 'resend', input, pageLanguage }); return { data: { success: true } }; };
  await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' }, 'sw');
  await store.resendEmail('en');
  assert.deepEqual(requests.map(({ operation, pageLanguage }) => ({ operation, pageLanguage })), [
    { operation: 'signup', pageLanguage: 'sw' }, { operation: 'resend', pageLanguage: 'en' },
  ]);
  assert.deepEqual(requests[1].input, { email: requests[0].input.email });
  assert.equal(Object.hasOwn(store.getSnapshot(), 'pageLanguage'), false);
});

test('credential success requiring a challenge never pretends to be a signed-in session', async () => {
  const { store, client } = fixture({ state: 'signed-out' });
  client.signIn = async () => ({ data: { twoFactorRedirect: true } });
  await store.signIn('fixture@example.invalid', 'synthetic-password');
  assert.equal(store.getSnapshot().screen, 'challenge');
  assert.equal(store.getSnapshot().status.state, 'signed-out');
});

test('unverified email sign-in restores an explicit resend path without sending mail or claiming a session', async () => {
  const { store, client, state } = fixture({ state: 'signed-out' }, 'sign-in');
  await store.refresh();
  client.signIn = async () => { state.calls.push('signIn'); return { error: { code: 'EMAIL_NOT_VERIFIED', status: 403 } }; };
  assert.deepEqual(await store.signIn('  fixture@example.invalid  ', 'synthetic-password'), { ok: false, message: 'native.emailUnverified' });
  assert.equal(store.getSnapshot().screen, 'email-verification');
  assert.equal(store.getSnapshot().status.state, 'signed-out');
  assert.equal(store.progress().email, 'fixture@example.invalid');
  assert.equal(store.getSnapshot().totpURI, '');
  assert.equal(store.getSnapshot().batch, null);
  assert.deepEqual(state.calls, ['signIn']);
  assert.deepEqual(await store.resendEmail(), { ok: true });
  assert.deepEqual(state.calls, ['signIn', 'resend']);
});

test('unverified email rejection cannot move explicit reauthentication to another account setup', async () => {
  const { store, client } = fixture();
  await store.refresh();
  const previousSession = store.getSnapshot().status.session.id;
  store.startReauthentication();
  client.signIn = async () => ({ error: { code: 'EMAIL_NOT_VERIFIED', status: 403 } });
  assert.equal((await store.signIn('another@example.invalid', 'synthetic-password')).ok, false);
  assert.equal(store.getSnapshot().screen, 'sign-in');
  assert.equal(store.getSnapshot().reauthenticating, true);
  assert.equal(store.getSnapshot().status.session.id, previousSession);
});

test('first codes remain bound to their original UUID through real-style session rotation', async () => {
  const { store } = await enrolled();
  assert.equal(store.getSnapshot().status.session.id, 'rotated-session');
  assert.equal(store.getSnapshot().batch.version, firstVersion);
  assert.deepEqual(store.getSnapshot().batch.codes, codes);
  assert.equal(store.getSnapshot().totpURI, '');
});

test('resume of a pending factor restores its existing QR without another enable', async () => {
  const { store, state } = fixture(account({ authenticator: 'pending', recoveryCodesVersion: firstVersion }));
  await store.refresh(); assert(!state.calls.includes('enable'));
  await store.initializeAuthenticator('synthetic-password');
  assert.deepEqual(state.calls, ['restore']); assert.equal(store.getSnapshot().totpURI, uri);
  assert.equal(store.getSnapshot().batch, null);
});

test('an uncertain enable is reconciled; explicit retry restores rather than replaces enrollment', async () => {
  const { store, state } = fixture(); await store.refresh(); state.lostGeneration = true;
  assert.equal((await store.initializeAuthenticator('synthetic-password')).ok, false);
  assert.equal(store.getSnapshot().status.authenticator, 'pending');
  state.lostGeneration = false; await store.initializeAuthenticator('synthetic-password');
  assert.deepEqual(state.calls, ['enable', 'restore']); assert.equal(store.getSnapshot().batch, null);
});

test('reload with lost plaintext requires explicit password-confirmed replacement', async () => {
  const { store, state } = fixture(account({ authenticator: 'verified', recoveryCodesVersion: firstVersion, session: { id: 'verified', factorMethod: 'totp' } }));
  await store.refresh(); assert.equal(store.getSnapshot().batch, null);
  assert.equal((await store.regenerateRecoveryCodes()).ok, false); assert.deepEqual(state.calls, []);
  await store.regenerateRecoveryCodes('synthetic-password');
  assert.equal(store.getSnapshot().batch.version, nextVersion);
  assert.equal(store.getSnapshot().status.recoveryCodesAcknowledgedVersion, null);
});

test('current-password actions distinguish missing input, rejection and uncertain completion', async () => {
  const operations = [
    { name: 'enable', initial: account(), method: 'enableAuthenticator', action: 'initializeAuthenticator' },
    { name: 'restore', initial: account({ authenticator: 'pending', recoveryCodesVersion: firstVersion }), method: 'restoreAuthenticator', action: 'initializeAuthenticator' },
    { name: 'regenerate', initial: account({ authenticator: 'verified', recoveryCodesVersion: firstVersion }), method: 'regenerateRecoveryCodes', action: 'regenerateRecoveryCodes' },
  ];
  for (const operation of operations) {
    const { store, client, state } = fixture(operation.initial);
    await store.refresh();
    assert.deepEqual(await store[operation.action](''), { ok: false, message: 'native.passwordRequired' }, operation.name);
    assert.deepEqual(state.calls, [], `${operation.name}: missing input must not make a native call`);
    client[operation.method] = async () => {
      state.calls.push(operation.name);
      return { error: { code: 'INVALID_PASSWORD', status: 401 } };
    };
    assert.deepEqual(await store[operation.action]('rejected-synthetic-password'), { ok: false, message: 'native.passwordInvalid' }, operation.name);
    assert.deepEqual(state.calls, [operation.name]);
    assert.equal(store.getSnapshot().batch, null);
    assert.equal(store.getSnapshot().totpURI, '');

    for (const code of ['REQUEST_UNCONFIRMED', 'NEW_UNKNOWN_NATIVE_CODE']) {
      client[operation.method] = async () => ({ error: { code, status: 503 } });
      assert.deepEqual(await store[operation.action]('synthetic-password'), { ok: false, message: 'native.requestUnconfirmed' }, `${operation.name}:${code}`);
      assert.equal(store.getSnapshot().batch, null);
      assert.equal(store.getSnapshot().totpURI, '');
    }
  }
});

test('another tab replacing a batch clears old visible codes and rejects their acknowledgement', async () => {
  const { store, state } = await enrolled();
  state.status = { ...state.status, recoveryCodesVersion: nextVersion }; await store.refresh();
  assert.equal(store.getSnapshot().batch, null);
  assert.equal((await store.acknowledgeRecoveryCodes(firstVersion)).ok, false);
  assert(!state.calls.includes('acknowledge'));
});

test('lost acknowledgement receipt is confirmed by rereading the exact saved batch', async () => {
  const { store, state } = await enrolled(); state.lostAck = true;
  assert.deepEqual(await store.acknowledgeRecoveryCodes(firstVersion), { ok: true });
  assert.equal(store.getSnapshot().status.setupComplete, true);
  assert.equal(store.getSnapshot().batch, null);
});

test('lost regeneration receipt does not relabel old codes with the latest server UUID', async () => {
  const { store, state } = await enrolled(); state.lostGeneration = true;
  assert.equal((await store.regenerateRecoveryCodes('synthetic-password')).message, 'native.requestUnconfirmed');
  assert.equal(store.getSnapshot().status.recoveryCodesVersion, nextVersion);
  assert.equal(store.getSnapshot().batch, null);
});

test('revocation and status outages conceal transient secrets without fabricating logout success', async () => {
  const { store, state } = await enrolled(); state.readFailure = true;
  await store.refresh(); assert.equal(store.getSnapshot().batch, null); assert.equal(store.getSnapshot().unavailable, true);
  state.readFailure = false; state.status = { state: 'signed-out' }; await store.refresh();
  assert.equal(store.getSnapshot().status.state, 'signed-out'); assert.equal(store.getSnapshot().screen, 'sign-in');
});

test('unconfirmed logout blocks other navigation and retries native revocation', async () => {
  const { store, state } = await enrolled(); state.logoutFails = true;
  assert.equal((await store.logout()).message, 'native.logoutUnconfirmed');
  assert.equal(store.getSnapshot().logoutUnconfirmed, true); assert.equal(store.getSnapshot().batch, null);
  const before = store.getSnapshot().screen; store.navigate('registration'); assert.equal(store.getSnapshot().screen, before);
  state.logoutFails = false; assert.deepEqual(await store.logout(), { ok: true });
  assert.equal(store.getSnapshot().logoutUnconfirmed, false); assert.equal(store.getSnapshot().status.state, 'signed-out');
});

test('verified passkey sign-in proceeds directly without issuing a TOTP call', async () => {
  const { store, state } = fixture({ state: 'signed-out' });
  await store.signInWithPasskey();
  assert.equal(store.getSnapshot().status.session.factorMethod, 'passkey');
  assert.deepEqual(state.calls, ['signInWithPasskey']);
});

test('a recovery sign-in remains explicitly distinguishable from TOTP assurance', async () => {
  const { store } = fixture(account({ authenticator: 'verified', recoveryCodesVersion: firstVersion, recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true }));
  await store.verifyChallenge('synthetic-recovery-code', 'recovery-code');
  assert.equal(store.getSnapshot().status.session.factorMethod, 'recovery-code');
  assert.equal(store.getSnapshot().status.setupComplete, true);
});

test('overlapping duplicate operations issue only one native write', async () => {
  const { store, client } = fixture({ state: 'signed-out' }); let release;
  client.signUp = () => new Promise(resolve => { release = resolve; });
  const input = { name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' };
  const first = store.register(input); assert.equal((await store.register(input)).ok, false);
  release({ data: {} }); assert.equal((await first).ok, true);
});

test('another tab replacing pending enrollment clears both the old QR and its codes', async () => {
  const { store, state } = fixture(); await store.refresh();
  await store.initializeAuthenticator('synthetic-password'); assert.equal(store.getSnapshot().totpURI, uri);
  state.status = { ...state.status, recoveryCodesVersion: nextVersion }; await store.refresh();
  assert.equal(store.getSnapshot().totpURI, ''); assert.equal(store.getSnapshot().batch, null);
});

test('unexpected same-account session replacement cannot inherit transient recovery codes', async () => {
  const { store, state } = await enrolled();
  state.status = { ...state.status, session: { id: 'another-sign-in', factorMethod: 'totp' } }; await store.refresh();
  assert.equal(store.getSnapshot().batch, null); assert.equal(store.getSnapshot().totpURI, '');
});

test('a failed logout rejects direct mutation and refresh calls until revocation retry succeeds', async () => {
  const { store, state } = await enrolled(); state.logoutFails = true; await store.logout();
  const count = state.calls.length;
  assert.equal((await store.regenerateRecoveryCodes('synthetic-password')).message, 'native.logoutUnconfirmed');
  assert.equal((await store.refresh()).message, 'native.logoutUnconfirmed');
  assert.equal(state.calls.length, count); assert.equal(store.getSnapshot().batch, null);
});

test('lost successful TOTP receipt resumes only after current rotated TOTP state is confirmed', async () => {
  const { store, client } = fixture(); await store.refresh(); await store.initializeAuthenticator('synthetic-password');
  const original = client.verifyTotp;
  client.verifyTotp = async () => { await original(); return { error: { code: 'REQUEST_UNCONFIRMED' } }; };
  assert.equal((await store.verifyAuthenticator('123456')).ok, true);
  assert.equal(store.getSnapshot().screen, 'recovery-codes');
  assert.equal(store.getSnapshot().batch.version, firstVersion); assert.equal(store.getSnapshot().totpURI, '');
});

test('another tab adding a passkey does not turn this cancelled ceremony into success', async () => {
  const { store, client, state } = fixture(account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
    recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true }));
  await store.refresh();
  client.addPasskey = async () => { state.status = { ...state.status, hasPasskey: true }; return { error: { code: 'AUTH_CANCELLED' } }; };
  assert.equal((await store.addPasskey('Fixture')).message, 'native.passkeyCancelled');
  assert.equal(store.getSnapshot().status.hasPasskey, true);
});

test('a status read started before a newer sign-in cannot restore the previous account', async () => {
  const { store, client, state } = fixture(); let release;
  state.nextRead = new Promise(resolve => { release = resolve; });
  const stale = store.refresh();
  client.signIn = async () => { state.status = account({ account: { id: 'account-two', email: 'other@example.invalid', emailVerified: true } }); return { data: {} }; };
  await store.signIn('other@example.invalid', 'synthetic-password'); release(account()); await stale;
  assert.equal(store.getSnapshot().status.account.id, 'account-two'); assert.equal(store.getSnapshot().unavailable, false);
});

test('out-of-order refresh responses retain the newest server snapshot', async () => {
  const { store, state } = fixture(); let release;
  state.nextRead = new Promise(resolve => { release = resolve; }); const first = store.refresh();
  state.status = account({ account: { id: 'account-two', email: 'other@example.invalid', emailVerified: true } });
  await store.refresh(); release(account()); await first;
  assert.equal(store.getSnapshot().status.account.id, 'account-two');
});

test('account switches discard secret material even when a fixture repeats a version UUID', async () => {
  const { store, state } = await enrolled();
  state.status = { ...state.status, account: { id: 'account-two', email: 'other@example.invalid', emailVerified: true } };
  await store.refresh(); assert.equal(store.getSnapshot().batch, null); assert.equal(store.getSnapshot().totpURI, '');
});

test('discarding a mounted flow clears secrets and invalidates an outstanding old read', async () => {
  const { store, state } = await enrolled(); let release;
  state.nextRead = new Promise(resolve => { release = resolve; });
  const oldRead = store.refresh(); store.invalidate(); release(state.status); await oldRead;
  assert.equal(store.getSnapshot().status.state, 'signed-out');
  assert.equal(store.getSnapshot().batch, null); assert.equal(store.getSnapshot().totpURI, '');
});

test('passkey success requires the native saved credential response for this account', async () => {
  const { store, state, client } = fixture(account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
    recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true }));
  await store.refresh();
  client.addPasskey = async () => { state.status = { ...state.status, hasPasskey: true }; return { data: {} }; };
  assert.equal((await store.addPasskey('Fixture')).message, 'native.requestUnconfirmed');
});

test('a discarded registration response cannot restore an old account hint', async () => {
  const { store, client } = fixture({ state: 'signed-out' }); let release;
  client.signUp = () => new Promise(resolve => { release = resolve; });
  const pending = store.register({ name: 'Fixture', email: 'old@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
  store.invalidate(); const current = store.getSnapshot();
  release({ data: {} }); assert.equal((await pending).ok, false);
  assert.equal(store.getSnapshot(), current); assert.equal(current.emailHint, '');
});

test('a discarded challenge response cannot restore a pending challenge or retry deadline', async () => {
  const { store, client } = fixture({ state: 'signed-out' }); let release;
  client.signIn = () => new Promise(resolve => { release = resolve; });
  const pending = store.signIn('old@example.invalid', 'synthetic');
  store.invalidate(); const current = store.getSnapshot();
  release({ error: { code: 'TOO_MANY_REQUESTS', status: 429 }, retryAfterSeconds: 120 });
  assert.equal((await pending).ok, false); assert.equal(store.getSnapshot(), current);
  assert.equal(current.challengePending, false);
});

test('a discarded resend response cannot change a fresh flow countdown', async () => {
  const { store, client } = fixture({ state: 'signed-out' }); let release;
  await store.register({ name: 'Fixture', email: 'old@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
  client.resendVerification = () => new Promise(resolve => { release = resolve; });
  const pending = store.resendEmail(); store.invalidate(); const current = store.getSnapshot();
  release({ data: {} }); assert.equal((await pending).ok, false);
  assert.equal(store.getSnapshot(), current);
});

test('a late discarded logout cannot overwrite refreshed identity or leave it busy', async () => {
  const { store, client } = fixture(); await store.refresh(); let release;
  client.signOut = () => new Promise(resolve => { release = resolve; });
  const pending = store.logout(); store.invalidate(); await store.refresh();
  const current = store.getSnapshot();
  release({ data: { success: true } }); assert.equal((await pending).ok, false);
  assert.equal(store.getSnapshot(), current);
  assert.equal(current.status.state, 'authenticated'); assert.equal(current.busy, false);
});

test('a discarded rejected write cannot erase a newer flow authenticator material', async () => {
  const { store, client } = fixture(); let rejectRegistration;
  client.signUp = () => new Promise((resolve, reject) => { rejectRegistration = reject; });
  const pending = store.register({ name: 'Fixture', email: 'old@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' });
  store.invalidate(); await store.refresh(); await store.initializeAuthenticator('synthetic');
  const current = store.getSnapshot(); assert.equal(current.totpURI, uri); assert(current.batch);
  rejectRegistration(new Error('Delayed synthetic transport failure.'));
  assert.equal((await pending).ok, false); assert.equal(store.getSnapshot(), current);
});

test('explicit reauthentication clears secrets and status refresh cannot skip its sign-in panel', async () => {
  const { store } = await enrolled();
  const identity = store.getSnapshot().status;
  store.startReauthentication();
  assert.equal(store.getSnapshot().status, identity);
  assert.equal(store.getSnapshot().reauthenticating, true);
  assert.equal(store.getSnapshot().batch, null); assert.equal(store.getSnapshot().totpURI, '');
  await store.refresh(); assert.equal(store.getSnapshot().screen, 'sign-in');
  assert.equal(store.getSnapshot().reauthenticating, true);
});

test('reauthentication remains concealed through a challenge until verified native sign-in', async () => {
  const { store, client, state } = fixture(account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
    recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true }));
  await store.refresh(); store.startReauthentication();
  client.signIn = async () => ({ data: { twoFactorRedirect: true } });
  await store.signIn('fixture@example.invalid', 'synthetic');
  assert.equal(store.getSnapshot().reauthenticating, true); assert.equal(store.getSnapshot().screen, 'challenge');
  state.status = account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
    recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true });
  assert.equal((await store.verifyChallenge('123456', 'totp')).ok, true);
  assert.equal(store.getSnapshot().reauthenticating, false);
});

test('a reauthentication intent invalidates an outstanding older native write', async () => {
  const { store, client } = fixture({ state: 'signed-out' }); let release;
  client.signIn = () => new Promise(resolve => { release = resolve; });
  const pending = store.signIn('fixture@example.invalid', 'synthetic');
  store.startReauthentication(); const current = store.getSnapshot();
  release({ data: { twoFactorRedirect: true } }); assert.equal((await pending).ok, false);
  assert.equal(store.getSnapshot(), current); assert.equal(current.screen, 'sign-in');
});

test('reauthentication cannot bypass an unconfirmed logout retry', async () => {
  const { store, state } = await enrolled(); state.logoutFails = true;
  await store.logout(); const current = store.getSnapshot(); store.startReauthentication();
  assert.equal(store.getSnapshot(), current); assert.equal(current.logoutUnconfirmed, true);
});

test('reauthentication cannot navigate to setup or mutate factors using old setup facts', async () => {
  const { store, state } = await enrolled(); store.startReauthentication();
  const calls = state.calls.length;
  for (const screen of ['setup-complete', 'passkey-setup', 'registration', 'authenticator-setup', 'recovery-codes']) {
    store.navigate(screen); assert.equal(store.getSnapshot().screen, 'sign-in');
  }
  assert.equal((await store.regenerateRecoveryCodes('synthetic')).ok, false);
  assert.equal((await store.addPasskey('Synthetic')).ok, false);
  assert.equal((await store.initializeAuthenticator('synthetic')).ok, false);
  assert.equal(state.calls.length, calls);
});

test('a success-shaped sign-in receipt cannot finish reauthentication using the old native session', async () => {
  const { store, client } = fixture(account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
    recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true }));
  await store.refresh(); store.startReauthentication();
  client.signIn = async () => ({ data: {} });
  assert.equal((await store.signIn('fixture@example.invalid', 'synthetic')).ok, false);
  assert.equal(store.getSnapshot().reauthenticating, true); assert.equal(store.getSnapshot().screen, 'sign-in');
});

test('a seeded reauthentication still requires a live receipt with a different session', async () => {
  const old = account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
    recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true,
    session: { id: 'old-session', factorMethod: 'totp' } });
  const { store, client, state } = fixture(old, 'sign-in', old);
  store.invalidate(); // React's effect replay keeps the original sign-in baseline.
  store.startReauthentication();
  assert.equal(store.getSnapshot().status.session.id, 'old-session');
  assert.equal(state.statusReads, 0);
  client.signIn = async () => ({ data: {} });
  assert.deepEqual(await store.signIn('fixture@example.invalid', 'synthetic'),
    { ok: false, message: 'native.requestUnconfirmed' });
  assert.equal(state.statusReads, 1);
  assert.equal(store.getSnapshot().reauthenticating, true);
  state.status = { ...old, session: { id: 'fresh-session', factorMethod: 'totp' } };
  assert.deepEqual(await store.signIn('fixture@example.invalid', 'synthetic'), { ok: true });
  assert.equal(state.statusReads, 2);
  assert.equal(store.getSnapshot().status.session.id, 'fresh-session');
  assert.equal(store.getSnapshot().reauthenticating, false);
});

test('anonymous email-return and challenge URLs select forms without claiming authentication', async () => {
  for (const screen of ['email-verification', 'challenge']) {
    const { store, state } = fixture({ state: 'signed-out' }, screen);
    await store.refresh();
    assert.equal(store.getSnapshot().screen, screen);
    assert.equal(store.getSnapshot().status.state, 'signed-out');
    assert.deepEqual(state.calls, []);
  }
});

test('effect cleanup preserves only the safe anonymous entry intent while clearing old material', async () => {
  for (const screen of ['email-verification', 'challenge']) {
    const { store } = fixture({ state: 'signed-out' }, screen);
    store.invalidate(); await store.refresh();
    assert.equal(store.getSnapshot().screen, screen);
    assert.equal(store.getSnapshot().status.state, 'signed-out');
    assert.equal(store.getSnapshot().totpURI, ''); assert.equal(store.getSnapshot().batch, null);
    assert.equal(store.getSnapshot().challengePending, screen === 'challenge');
  }
});

test('ended or unavailable sign-in challenges display restart guidance until the existing Back action', async () => {
  const failures = [
    ['TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE', 400, 'native.challengeEnded'],
    ['TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE', 429, 'native.challengeEnded'],
    ['INVALID_TWO_FACTOR_COOKIE', 401, 'native.signInAttemptUnavailable'],
    ['TWO_FACTOR_COOKIE_NOT_FOUND', 401, 'native.signInAttemptUnavailable'],
    ['CHALLENGE_NOT_FOUND', 400, 'native.signInAttemptUnavailable'],
    ['OTP_HAS_EXPIRED', 400, 'native.codeExpired'],
  ];
  for (const method of ['totp', 'recovery-code']) {
    for (const [code, status, message] of failures) {
      const { store, client } = fixture({ state: 'signed-out' });
      client.signIn = async () => ({ data: { twoFactorRedirect: true } });
      await store.signIn('fixture@example.invalid', 'synthetic');
      let verifications = 0;
      client[method === 'totp' ? 'verifyTotp' : 'verifyRecoveryCode'] = async () => {
        verifications++; return { error: { code, status } };
      };
      assert.deepEqual(await store.verifyChallenge('123456', method), { ok: false, message });
      assert.equal(store.getSnapshot().screen, 'challenge'); // Local form alert remains mounted.
      assert.equal(store.getSnapshot().challengePending, false);
      assert.equal(store.getSnapshot().status.state, 'signed-out');
      assert.equal((await store.verifyChallenge('123456', method)).message, 'native.signInAttemptUnavailable');
      assert.equal(verifications, 1); // Never resubmit the known dead challenge.
      store.navigate('sign-in'); assert.equal(store.getSnapshot().screen, 'sign-in');
      await store.signIn('fixture@example.invalid', 'synthetic');
      assert.equal(store.getSnapshot().challengePending, true);
      assert.equal((await store.verifyChallenge('123456', method)).message, message);
      assert.equal(verifications, 2); // A fresh sign-in may create a new native attempt.
    }
  }
});

test('temporary challenge limits retain the current attempt and allow retry after waiting', async () => {
  for (const code of ['TOO_MANY_REQUESTS', 'ACCOUNT_TEMPORARILY_LOCKED', 'UNKNOWN_HTTP_LIMIT']) {
    const { store, client } = fixture({ state: 'signed-out' });
    client.signIn = async () => ({ data: { twoFactorRedirect: true } });
    await store.signIn('fixture@example.invalid', 'synthetic');
    let verifications = 0;
    client.verifyTotp = async () => { verifications++; return { error: { code, status: 429 }, retryAfterSeconds: 3 }; };
    assert.equal((await store.verifyChallenge('123456', 'totp')).message, 'native.rateLimited');
    assert.equal(store.getSnapshot().screen, 'challenge'); assert.equal(store.getSnapshot().challengePending, true);
    assert(store.getSnapshot().resendAvailableAt > Date.now());
    await store.verifyChallenge('123456', 'totp'); assert.equal(verifications, 2);
  }
});

test('passkey ceremony failure retains sign-in or optional setup choices without claiming code expiry', async () => {
  for (const code of ['CHALLENGE_NOT_FOUND', 'INVALID_TWO_FACTOR_COOKIE']) {
    const anonymous = fixture({ state: 'signed-out' }); anonymous.store.navigate('sign-in');
    anonymous.client.signInWithPasskey = async () => ({ error: { code, status: 400 } });
    assert.equal((await anonymous.store.signInWithPasskey()).message, 'native.passkeyRequestUnconfirmed');
    assert.equal(anonymous.store.getSnapshot().screen, 'sign-in');
    assert.equal(anonymous.store.getSnapshot().status.state, 'signed-out');
    const setup = fixture(account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
      recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true }));
    await setup.store.refresh(); setup.store.navigate('passkey-setup');
    setup.client.addPasskey = async () => ({ error: { code, status: 400 } });
    assert.equal((await setup.store.addPasskey('Fixture')).message, 'native.passkeyRequestUnconfirmed');
    assert.equal(setup.store.getSnapshot().screen, 'passkey-setup');
    assert.equal(setup.store.getSnapshot().status.state, 'authenticated');
    assert.equal(setup.store.getSnapshot().status.hasPasskey, false);
    setup.store.navigate('setup-complete'); assert.equal(setup.store.getSnapshot().screen, 'setup-complete');
  }
});

test('authenticated enrollment does not receive sign-in expiry instructions for an unconfirmed ceremony', async () => {
  for (const code of ['CHALLENGE_NOT_FOUND', 'INVALID_TWO_FACTOR_COOKIE', 'OTP_HAS_EXPIRED']) {
    const { store, client } = fixture(); await store.refresh(); await store.initializeAuthenticator('synthetic');
    const before = store.getSnapshot();
    client.verifyTotp = async () => ({ error: { code, status: 400 } });
    assert.equal((await store.verifyAuthenticator('123456')).message, 'native.requestUnconfirmed');
    assert.equal(store.getSnapshot().screen, before.screen);
    assert.equal(store.getSnapshot().status, before.status);
    assert.equal(store.getSnapshot().batch, before.batch);
  }
});

test('unknown server failures on registration and sign-in remain unconfirmed without fabricating success', async () => {
  for (const status of [500, 503, 599]) {
    for (const operation of ['register', 'signIn']) {
      const { store, client, state } = fixture({ state: 'signed-out' });
      store.navigate(operation === 'register' ? 'registration' : 'sign-in');
      const initialScreen = store.getSnapshot().screen;
      let nativeCalls = 0;
      client[operation === 'register' ? 'signUp' : 'signIn'] = async () => {
        nativeCalls++; return { error: { code: 'NEW_UNKNOWN_NATIVE_CODE', status } };
      };
      const result = operation === 'register'
        ? await store.register({ name: 'Fixture', email: 'fixture@example.invalid', password: 'synthetic', confirmPassword: 'synthetic' })
        : await store.signIn('fixture@example.invalid', 'synthetic');
      assert.deepEqual(result, { ok: false, message: 'native.requestUnconfirmed' });
      assert.equal(store.getSnapshot().screen, initialScreen);
      assert.equal(store.getSnapshot().status.state, 'signed-out');
      assert.equal(store.getSnapshot().challengePending, false);
      assert.equal(store.getSnapshot().batch, null); assert.equal(store.getSnapshot().totpURI, '');
      assert.equal(store.getSnapshot().busy, false);
      assert.equal(nativeCalls, 1);
      assert.deepEqual(state.calls, []); // No follow-up native operation or automatic retry.
    }
  }
});

test('refresh publishes revocation, its sign-in route and sensitive clearing in one snapshot', async () => {
  const { store, state } = fixture();
  await store.refresh(); await store.initializeAuthenticator('synthetic-password');
  assert(store.getSnapshot().totpURI); assert(store.getSnapshot().batch);
  assert.equal(store.getSnapshot().emailHint, 'fixture@example.invalid');
  const publications = [];
  const unsubscribe = store.subscribe(() => publications.push(store.getSnapshot()));
  state.status = { state: 'signed-out' };
  assert.deepEqual(await store.refresh(), { ok: true });
  unsubscribe();
  assert.equal(publications.length, 1);
  const current = publications[0];
  assert.equal(current.status.state, 'signed-out'); assert.equal(current.screen, 'sign-in');
  assert.equal(current.emailHint, ''); assert.equal(current.challengePending, false);
  assert.equal(current.totpURI, ''); assert.equal(current.batch, null);
  assert.equal(current.loading, false); assert.equal(current.unavailable, false);
  assert.equal(current.logoutUnconfirmed, false);
});

test('registration navigation queued after refresh reconciliation survives its outer continuation', async () => {
  const { store, state } = fixture(); await store.refresh();
  state.status = { state: 'signed-out' };
  const publications = [];
  let navigationQueued = false;
  const unsubscribe = store.subscribe(() => {
    const current = store.getSnapshot();
    publications.push({ state: current.status.state, screen: current.screen, emailHint: current.emailHint });
    if (!navigationQueued && current.status.state === 'signed-out') {
      navigationQueued = true;
      // Deliberately exercise the gap between a read's publication and the
      // refresh caller's next microtask; this is not a simulated browser click.
      globalThis.queueMicrotask(() => store.navigate('registration'));
    }
  });
  assert.deepEqual(await store.refresh(), { ok: true });
  unsubscribe();
  assert.deepEqual(publications, [
    { state: 'signed-out', screen: 'sign-in', emailHint: '' },
    { state: 'signed-out', screen: 'registration', emailHint: '' },
  ]);
  assert.equal(store.getSnapshot().screen, 'registration');
});

test('confirmed logout followed by registration retains the entry through an anonymous refresh', async () => {
  const { store, state } = await enrolled();
  assert.deepEqual(await store.logout(), { ok: true });
  store.navigate('registration');
  assert.deepEqual(await store.refresh(), { ok: true });
  const current = store.getSnapshot();
  assert.equal(current.status.state, 'signed-out'); assert.equal(current.screen, 'registration');
  assert.equal(current.logoutUnconfirmed, false); assert.equal(current.busy, false);
  assert.equal(current.emailHint, ''); assert.equal(current.challengePending, false);
  assert.equal(current.totpURI, ''); assert.equal(current.batch, null);
  assert.equal(state.calls.filter(call => call === 'signOut').length, 1);
});

test('an authenticated read started before logout cannot replace the newer registration entry', async () => {
  const { store, state } = await enrolled();
  const previousAccount = structuredClone(state.status);
  let release;
  state.nextRead = new Promise(resolve => { release = resolve; });
  const stale = store.refresh();
  assert.deepEqual(await store.logout(), { ok: true });
  store.navigate('registration');
  const current = store.getSnapshot();
  release(previousAccount);
  assert.equal((await stale).ok, false);
  assert.equal(store.getSnapshot(), current);
  assert.equal(current.status.state, 'signed-out'); assert.equal(current.screen, 'registration');
  assert.equal(current.unavailable, false); assert.equal(current.busy, false);
});

test('fresh authenticated facts and their required route replace an anonymous entry atomically', async () => {
  const stages = [
    { expected: 'email-verification', status: account({ account: { id: 'account-one', email: 'fixture@example.invalid', emailVerified: false } }) },
    { expected: 'authenticator-setup', status: account() },
    { expected: 'recovery-codes', status: account({ authenticator: 'verified', recoveryCodesVersion: firstVersion }) },
    { expected: 'setup-complete', status: account({ authenticator: 'verified', recoveryCodesVersion: firstVersion,
      recoveryCodesAcknowledgedVersion: firstVersion, setupComplete: true }) },
  ];
  for (const { expected, status } of stages) {
    const { store, state } = fixture({ state: 'signed-out' }); await store.refresh();
    store.navigate('registration'); state.status = status;
    const publications = [];
    const unsubscribe = store.subscribe(() => publications.push(store.getSnapshot()));
    assert.deepEqual(await store.refresh(), { ok: true });
    unsubscribe();
    assert.equal(publications.length, 1, expected);
    const current = publications[0];
    assert.equal(current.status.state, 'authenticated', expected);
    assert.equal(current.screen, expected);
    assert.equal(current.emailHint, status.account.email); assert.equal(current.challengePending, false);
    store.navigate('registration'); assert.equal(store.getSnapshot(), current);
  }
});

test('anonymous refresh preserves the current native sign-in challenge and its email hint', async () => {
  const { store, client } = fixture({ state: 'signed-out' }); await store.refresh();
  client.signIn = async () => ({ data: { twoFactorRedirect: true } });
  assert.deepEqual(await store.signIn('fixture@example.invalid', 'synthetic-password'), { ok: true });
  assert.deepEqual(await store.refresh(), { ok: true });
  const current = store.getSnapshot();
  assert.equal(current.status.state, 'signed-out'); assert.equal(current.screen, 'challenge');
  assert.equal(current.challengePending, true); assert.equal(current.emailHint, 'fixture@example.invalid');
  assert.equal(current.totpURI, ''); assert.equal(current.batch, null);
});

test('independent provider stores isolate pending reads, invalidation and logout from another account secrets', async () => {
  const first = fixture();
  const second = fixture(account({
    account: { id: 'account-two', email: 'other@example.invalid', emailVerified: true },
    session: { id: 'session-two', factorMethod: null },
  }));
  const secondURI = 'otpauth://totp/Jambo:other?secret=MFRGGZDFMZTWQ2LK&issuer=Jambo';
  second.client.enableAuthenticator = async () => {
    second.state.calls.push('enable');
    second.state.status = { ...second.state.status, authenticator: 'pending', recoveryCodesVersion: nextVersion };
    return { data: { totpURI: secondURI, backupCodes: ['other-account-code'], recoveryCodesVersion: nextVersion } };
  };
  await Promise.all([first.store.refresh(), second.store.refresh()]);
  const enrollmentResults = await Promise.all([
    first.store.initializeAuthenticator('first-synthetic-password'),
    second.store.initializeAuthenticator('second-synthetic-password'),
  ]);
  assert.deepEqual(enrollmentResults, [{ ok: true }, { ok: true }]);
  const firstBeforeRead = first.store.getSnapshot();
  const secondBeforeRead = second.store.getSnapshot();
  assert.equal(firstBeforeRead.batch.accountId, 'account-one');
  assert.equal(secondBeforeRead.batch.accountId, 'account-two');
  assert.equal(firstBeforeRead.totpURI, uri); assert.equal(secondBeforeRead.totpURI, secondURI);
  assert.notEqual(firstBeforeRead.batch.version, secondBeforeRead.batch.version);

  let firstPublications = 0, secondPublications = 0;
  const unsubscribeFirst = first.store.subscribe(() => { firstPublications++; });
  const unsubscribeSecond = second.store.subscribe(() => { secondPublications++; });
  const oldFirstStatus = structuredClone(first.state.status);
  let release;
  first.state.nextRead = new Promise(resolve => { release = resolve; });
  const pendingFirstRead = first.store.refresh();
  assert.equal(first.store.getSnapshot(), firstBeforeRead);
  assert.equal(second.store.getSnapshot(), secondBeforeRead);

  first.store.invalidate();
  first.state.logoutFails = true;
  assert.equal((await first.store.logout()).message, 'native.logoutUnconfirmed');
  assert.equal(first.store.getSnapshot().logoutUnconfirmed, true);
  assert.equal(first.store.getSnapshot().totpURI, ''); assert.equal(first.store.getSnapshot().batch, null);
  assert.equal(second.store.getSnapshot(), secondBeforeRead);
  assert.equal(secondPublications, 0);

  first.state.logoutFails = false;
  assert.deepEqual(await first.store.logout(), { ok: true });
  const firstAfterLogout = first.store.getSnapshot();
  release(oldFirstStatus);
  assert.equal((await pendingFirstRead).ok, false);
  assert.equal(first.store.getSnapshot(), firstAfterLogout);
  assert.equal(firstAfterLogout.status.state, 'signed-out');
  assert.equal(second.store.getSnapshot(), secondBeforeRead);
  assert.equal(secondPublications, 0);
  assert.deepEqual(second.state.calls, ['enable']);
  assert(firstPublications > 0);

  unsubscribeFirst();
  const detachedFirstPublications = firstPublications;
  first.store.navigate('registration');
  const firstAfterNavigation = first.store.getSnapshot();
  assert.equal(firstPublications, detachedFirstPublications);
  assert.deepEqual(await second.store.refresh(), { ok: true });
  assert.equal(secondPublications, 1);
  assert.equal(second.store.getSnapshot().status.account.id, 'account-two');
  assert.equal(second.store.getSnapshot().totpURI, secondURI);
  assert.equal(second.store.getSnapshot().batch, secondBeforeRead.batch);
  assert.deepEqual(second.store.getSnapshot().batch.codes, ['other-account-code']);
  assert.equal(first.store.getSnapshot(), firstAfterNavigation);
  assert.equal(firstPublications, detachedFirstPublications);
  unsubscribeSecond();
});

test('provider-facing snapshots stay stable between updates and subscriptions detach from only their own store', async () => {
  const first = fixture({ state: 'signed-out' }), second = fixture({ state: 'signed-out' });
  const emptyServerSnapshot = JSON.stringify(authenticationServerSnapshot);
  const firstInitial = first.store.getSnapshot(), secondInitial = second.store.getSnapshot();
  assert.equal(first.store.getSnapshot(), firstInitial); assert.equal(second.store.getSnapshot(), secondInitial);
  assert.notEqual(firstInitial, secondInitial);
  let firstPublications = 0, secondPublications = 0;
  const unsubscribeFirst = first.store.subscribe(() => { firstPublications++; });
  const unsubscribeSecond = second.store.subscribe(() => { secondPublications++; });

  await first.store.refresh();
  const firstCurrent = first.store.getSnapshot();
  assert.notEqual(firstCurrent, firstInitial); assert.equal(first.store.getSnapshot(), firstCurrent);
  assert.equal(firstPublications, 1); assert.equal(secondPublications, 0);
  assert.equal(second.store.getSnapshot(), secondInitial);
  unsubscribeFirst();
  first.store.navigate('sign-in');
  assert.equal(firstPublications, 1);

  await second.store.refresh();
  const secondCurrent = second.store.getSnapshot();
  assert.notEqual(secondCurrent, secondInitial); assert.equal(second.store.getSnapshot(), secondCurrent);
  assert.equal(secondPublications, 1); assert.equal(firstPublications, 1);
  unsubscribeSecond();
  second.store.navigate('sign-in');
  assert.equal(secondPublications, 1);
  assert.equal(JSON.stringify(authenticationServerSnapshot), emptyServerSnapshot);
});
