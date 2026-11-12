import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const require = createRequire(import.meta.url), ts = require('typescript');
const compile = async name => ts.transpileModule(await readFile(new URL(`../../src/server/${name}.ts`, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const [accountSource, applicationSource] = await Promise.all([
  compile('authentication/account-session-policy'), compile('staff-session/policy-selection'),
]);
const staffAccess = { userId: 'staff.user', status: 'staff.status', canHandleSupport: 'staff.handles', canManageSupport: 'staff.manages' };
const workspaceMembership = { userId: 'member.user', role: 'member.role', state: 'member.state' };
const user = { id: 'user.id' };
const application = { exports: {} };
new Function('require', 'module', 'exports', applicationSource)(name => {
  if (name === 'server-only') return {};
  if (name === 'drizzle-orm') return require(name);
  if (name === '../../database/authentication') return { user };
  if (name === '../../database/staff-access') return { staffAccess };
  if (name === '../../database/staff-workspace') return { workspaceMembership };
  if (name === './founder-evidence') return { hasRetainedFounderEvidence: transaction => transaction.founderEvidence() };
  assert.fail(`Unexpected application policy import ${name}`);
}, application, application.exports);
const account = { exports: {} };
new Function('require', 'module', 'exports', accountSource)(name => {
  if (name === 'server-only') return {};
  if (name === '../staff-session/policy-selection') return application.exports;
  assert.fail(`Unexpected account policy import ${name}`);
}, account, account.exports);

async function select({ staff, membership, founder = false, failure } = {}) {
  const reads = [];
  const transaction = {
    async founderEvidence() { reads.push('evidence'); if (failure === 'evidence') throw new Error('missing SELECT permission'); return founder; },
    select() {
      const joined = [];
      const query = {
        from(table) { assert.equal(table, user); reads.push('authority'); return query; },
        leftJoin(table) { joined.push(table); return query; },
        async where() {
          assert.deepEqual(joined, [staffAccess, workspaceMembership]);
          if (failure === 'staff' || failure === 'workspace') throw new Error('missing table or SELECT permission');
          return [{ staff: staff ?? null, membership: membership ?? null }];
        },
      };
      return query;
    },
  };
  return { policy: await account.exports.selectAccountSessionPolicy(transaction, 'synthetic-user'), reads };
}
const founderStaff = { status: 'active', canHandleSupport: true, canManageSupport: true };
const activeAdmin = { role: 'admin', state: 'active' };

for (const scenario of [
  { name: 'a client without staff or membership', expected: 'client' },
  { name: 'retained provenance alone', founder: true, expected: 'client' },
  { name: 'ordinary active staff', staff: { status: 'active', canHandleSupport: true, canManageSupport: false }, expected: 'staff' },
  { name: 'suspended staff presence', staff: { status: 'suspended' }, expected: 'staff' },
  { name: 'ordinary active membership', membership: { role: 'staff', state: 'active' }, expected: 'staff' },
  { name: 'revoked Admin membership alone', membership: { role: 'admin', state: 'revoked' }, founder: true, expected: 'staff' },
  { name: 'management flags without controlled provenance', staff: founderStaff, expected: 'staff' },
  { name: 'Admin membership without controlled provenance', membership: activeAdmin, expected: 'staff' },
  { name: 'current founder with controlled provenance', staff: founderStaff, founder: true, expected: 'admin' },
  { name: 'current Workspace Admin with controlled provenance', membership: activeAdmin, founder: true, expected: 'admin' },
  { name: 'independent active Workspace Admin despite suspended case eligibility', staff: { status: 'suspended' }, membership: activeAdmin, founder: true, expected: 'admin' },
  { name: 'independent current founder despite revoked Workspace membership', staff: founderStaff, membership: { role: 'admin', state: 'revoked' }, founder: true, expected: 'admin' },
  { name: 'both current authorities lost', staff: { status: 'suspended' }, membership: { role: 'admin', state: 'revoked' }, founder: true, expected: 'staff' },
]) test(`${scenario.name} selects ${scenario.expected} timing without granting admission`, async () => {
  const result = await select(scenario);
  assert.equal(result.policy, scenario.expected);
  assert.equal(result.reads[0], 'authority');
  assert.equal(result.reads.filter(read => read === 'authority').length, 1);
});

test('missing current schema or provenance SELECT fails closed instead of choosing longer timing', async () => {
  for (const failure of ['staff', 'workspace', 'evidence']) {
    await assert.rejects(select({ staff: founderStaff, founder: true, failure }), /missing .*SELECT permission/);
  }
});
