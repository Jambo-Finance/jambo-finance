import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const { APIError, isAPIError } = require('better-auth/api');
const { Headers } = globalThis;
const compile = async name => ts.transpileModule(await readFile(new URL(`../../src/${name}.ts`, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const [source, schemaSource, contractSource] = await Promise.all([
  compile('server/authentication/own-account'), compile('database/authentication'), compile('features/authentication/account-contract'),
]);
function evaluate(source, dependencies) {
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', source)(name => {
    assert(Object.hasOwn(dependencies, name), `Unexpected account source dependency ${name}`);
    return dependencies[name];
  }, loaded, loaded.exports);
  return loaded.exports;
}
const schema = evaluate(schemaSource, { 'drizzle-orm': require('drizzle-orm'), 'drizzle-orm/pg-core': require('drizzle-orm/pg-core') });
const binding = { userId: 'own-user', sessionId: 'own-session' };
const policyStatus = { state: 'active', policy: 'client', reason: null,
  signInId: 'fd24c7c2-d362-44bf-b136-28fdddf2b315', revision: '2f4be74e-c172-45ae-bc5c-fbfa388d9f52',
  serverNow: '2026-11-09T12:00:00.000Z', warningAt: '2026-11-09T12:14:00.000Z',
  idleExpiresAt: '2026-11-09T12:15:00.000Z', absoluteExpiresAt: '2026-11-09T20:00:00.000Z' };

// Run the saved own-account service, replacing only its DB/session/policy edges.
// Real native credential/revocation and PostgreSQL races have separate fixtures.
function fixture(options = {}) {
  const events = [], serviceCalls = [];
  let transactionOpen = false, checks = 0;
  const row = { id: binding.userId, name: 'Current Account Name', email: 'synthetic@example.invalid',
    emailVerified: true, hasPasskey: false, password: 'private-hash', role: 'admin',
    authenticatorVersion: 'private-generation', credentialID: 'private-credential', ...options.row };
  const transaction = {
    select(fields) {
      const accountRead = Object.hasOwn(fields, 'name');
      let locked = false;
      const query = {
        from() { return query; }, where() { return query; },
        async for(strength) {
          assert.equal(accountRead, false);
          assert.equal(strength, 'share');
          locked = true; events.push('user-lock');
          return options.missingUser ? [] : [{ id: binding.userId }];
        },
        then(resolve, reject) {
          assert(!locked && accountRead);
          events.push('account-read');
          return Promise.resolve().then(() => {
            if (options.readFailure) throw new Error('private database detail');
            return options.missingAccount ? [] : [row];
          }).then(resolve, reject);
        },
      };
      return query;
    },
  };
  const selectAccountSessionPolicy = async (current, userId) => {
    assert.equal(current, transaction); assert.equal(userId, binding.userId);
    assert(events.includes('user-lock')); events.push('select-policy');
    if (options.policyFailure) throw new Error('missing workspace table or permission');
    return options.policy ?? 'client';
  };
  const exports = evaluate(source, {
    'server-only': {}, 'better-auth/api': { APIError, isAPIError }, 'drizzle-orm': require('drizzle-orm'),
    '../../database/authentication': schema,
    '../database': { getDatabase() { return {
      async transaction(work, configuration) {
        assert.equal(configuration.isolationLevel, 'read committed');
        assert.equal(transactionOpen, false);
        transactionOpen = true; events.push('transaction');
        try { const result = await work(transaction); events.push('commit'); return result; }
        catch (error) { events.push('rollback'); throw error; }
        finally { transactionOpen = false; }
      },
    }; } },
    './current-session': {
      async resolveCurrentSession(headers) {
        assert(!transactionOpen, 'Native resolution must precede the caller transaction');
        assert.equal(headers.get('cookie'), 'synthetic-private-cookie');
        events.push('resolve');
        if (options.signedOut) throw new APIError('UNAUTHORIZED', { code: 'UNAUTHORIZED' });
        return binding;
      },
      async recheckCurrentSession(current, identity) {
        assert.equal(current, transaction); assert.equal(identity, binding);
        assert(transactionOpen); events.push('session-recheck');
      },
    },
    './account-session-policy': { selectAccountSessionPolicy },
    './session-access': {
      async recheckSessionAccess(current, identity, selected) {
        assert.equal(current, transaction); assert.equal(identity, binding);
        assert.equal(selected.policy, options.policy ?? 'client'); assert.equal(selected.action, 'resource');
        events.push('access-recheck'); checks++;
        if (options.restricted || (options.revokedAfterRead && checks === 2)) {
          throw new APIError(options.revokedAfterRead ? 'UNAUTHORIZED' : 'FORBIDDEN',
            { code: options.restricted ?? 'UNAUTHORIZED' });
        }
        return { ...policyStatus, policy: selected.policy, state: options.warning ? 'warning' : 'active' };
      },
      async readSessionPolicyStatus(...args) {
        serviceCalls.push(['status', ...args]);
        return options.statusUnavailable ? { ...policyStatus, state: 'unavailable', reason: 'SESSION_POLICY_UNAVAILABLE' } : policyStatus;
      },
      async recordSessionActivity(...args) { serviceCalls.push(['activity', ...args]); return policyStatus; },
      async lockCurrentSignIn(...args) { serviceCalls.push(['lock', ...args]); return policyStatus; },
    },
  });
  return { ...exports, events, row, serviceCalls, selectAccountSessionPolicy };
}
const headers = () => new Headers({ cookie: 'synthetic-private-cookie' });

for (const policy of ['client', 'staff']) for (const warning of [false, true]) {
  test(`${policy} ${warning ? 'warning' : 'active'} own profile returns a bounded read-only projection`, async () => {
    const f = fixture({ policy, warning, row: { hasPasskey: true } });
    const profile = await f.readOwnAccountProfile(headers());
    assert.deepEqual(profile, {
      viewer: binding,
      account: { id: binding.userId, name: f.row.name, email: f.row.email, emailVerified: true },
      security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: true },
      session: { ...policyStatus, policy, state: warning ? 'warning' : 'active' },
    });
    for (const secret of ['private-hash', 'private-generation', 'private-credential', 'synthetic-private-cookie']) {
      assert(!JSON.stringify(profile).includes(secret));
    }
    assert(!Object.hasOwn(profile, 'roles') && !Object.hasOwn(profile.security, 'canAddPasskey'));
    assert.deepEqual(f.events, ['resolve', 'transaction', 'user-lock', 'session-recheck', 'select-policy',
      'access-recheck', 'account-read', 'select-policy', 'access-recheck', 'commit']);
  });
}

for (const restricted of ['ACCOUNT_SETUP_REQUIRED', 'RECOVERY_SESSION_RESTRICTED', 'SESSION_FACTOR_REQUIRED',
  'SESSION_FACTOR_CHANGED', 'SESSION_LOCKED', 'SESSION_IDLE_EXPIRED', 'SESSION_ABSOLUTE_EXPIRED']) {
  test(`${restricted} prevents own-account fields from being read`, async () => {
    const f = fixture({ restricted });
    await assert.rejects(f.readOwnAccountProfile(headers()), error => isAPIError(error) && error.statusCode === 403);
    assert(!f.events.includes('account-read'));
    assert.equal(f.events.at(-1), 'rollback');
  });
}

test('revocation at the final check prevents a completed account DTO', async () => {
  const f = fixture({ revokedAfterRead: true });
  await assert.rejects(f.readOwnAccountProfile(headers()), error => isAPIError(error) && error.statusCode === 401);
  assert(f.events.includes('account-read'));
  assert.equal(f.events.at(-1), 'rollback');
});

test('signed-out and disappeared accounts cannot return a profile', async () => {
  for (const options of [{ signedOut: true }, { missingUser: true }]) {
    const f = fixture(options);
    await assert.rejects(f.readOwnAccountProfile(headers()), error => isAPIError(error) && error.statusCode === 401);
    assert(!f.events.includes('account-read'));
  }
});

for (const options of [{ policyFailure: true }, { readFailure: true }]) {
  test(`${options.policyFailure ? 'policy prerequisite' : 'database read'} failures are unavailable without falling back to client access`, async () => {
    const f = fixture(options);
    await assert.rejects(f.readOwnAccountProfile(headers()), error => isAPIError(error)
      && error.statusCode === 503 && error.body.code === 'ACCOUNT_UNAVAILABLE');
    assert.equal(f.events.at(-1), 'rollback');
  });
}

test('neutral session wrappers always request application policy on the server', async () => {
  const f = fixture(), input = { signInId: policyStatus.signInId, revision: policyStatus.revision };
  const suppliedHeaders = headers();
  await f.readAccountSessionStatus(suppliedHeaders);
  await f.recordAccountSessionActivity(suppliedHeaders, input);
  await f.lockAccountSession(suppliedHeaders, { signInId: input.signInId });
  assert.deepEqual(f.serviceCalls, [['status', suppliedHeaders, f.selectAccountSessionPolicy],
    ['activity', suppliedHeaders, input, f.selectAccountSessionPolicy],
    ['lock', suppliedHeaders, { signInId: input.signInId }, f.selectAccountSessionPolicy]]);
});

test('an unavailable dynamic account policy becomes503 without exposing fallback client deadlines', async () => {
  const f = fixture({ statusUnavailable: true });
  await assert.rejects(f.readAccountSessionStatus(headers()), error => isAPIError(error)
    && error.statusCode === 503 && error.body.code === 'SESSION_POLICY_UNAVAILABLE');
});

test('the shared account contract has no runtime, server or package dependency', () => {
  const exports = evaluate(contractSource, {});
  assert.deepEqual(exports, {});
});
