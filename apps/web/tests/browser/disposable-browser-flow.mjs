// Test-account lifecycle for the owned disposable browser cluster, never a route.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { URL } from 'node:url';
import { validateSyntheticBrowserNativeRequests } from '../../scripts/prepare-local-tax-filing-cases.mjs';
import { getDisposableCaseDatabase, provisionDisposableCaseFounders } from './disposable-case-database.mjs';

const require = createRequire(import.meta.url);
const { drizzle } = require('drizzle-orm/node-postgres');
const { sql } = require('drizzle-orm');
const { Headers } = globalThis;

export async function createDisposableBrowserFlow(handle, { origin, onProgress }) {
  const database = getDisposableCaseDatabase(handle);
  const location = new URL(origin);
  assert.ok(location.origin === origin && location.hostname === 'localhost' && location.protocol === 'http:' && location.port);
  assert.equal(typeof onProgress, 'function');
  const runId = randomUUID();
  const founderRequestId = randomUUID();
  const approvalRequestId = randomUUID();
  const names = { 'founder-1': 'Synthetic Founder One', 'founder-2': 'Synthetic Founder Two',
    client: 'Synthetic Client', staff: 'Synthetic Support Staff' };
  const plan = Object.freeze(Object.entries(names).map(([key, name], index) => Object.freeze({
    key, name: `${name} (development)`, email: `jambo-case-${runId}-${key}@example.invalid`,
    // Better Auth normalizes IPv6 to /64. Give each synthetic actor a distinct
    // /64 so a fast four-account run does not share one signup attempt bucket.
    ip: `2001:db8:${runId.slice(0, 4)}:${index + 1}::${runId.slice(4, 8)}`,
  })));
  const registered = new Map();
  await onProgress({ runId, target: 'owned-disposable', plannedEmails: plan.map(person => person.email), userIds: [] });
  async function register(runtime, auth, headers) {
    const session = await auth.api.getSession({ headers, query: { disableCookieCache: true, disableRefresh: true } });
    const person = plan.find(value => value.email === session?.user.email);
    assert.ok(person && session.user.emailVerified && session.session.userId === session.user.id);
    const stored = (await database.ownerPool.query(`SELECT u.id,u.email,u.email_verified FROM public."user" u
      JOIN public.session s ON s.user_id=u.id WHERE u.id=$1 AND s.id=$2 AND s.token=$3
      AND s.expires_at>clock_timestamp()`, [session.user.id, session.session.id, session.session.token])).rows;
    assert.ok(stored.length === 1 && stored[0].email === person.email && stored[0].email_verified);
    const status = await runtime.readAccountSetupStatus(new Headers(headers));
    assert.ok(status.state === 'authenticated' && status.account.id === session.user.id && status.setupComplete
      && ['totp', 'passkey'].includes(status.session.factorMethod));
    assert.ok(!registered.has(person.key) || registered.get(person.key).userId === session.user.id);
    const result = Object.freeze({ key: person.key, userId: session.user.id, email: person.email });
    registered.set(person.key, result);
    await onProgress({ runId, target: 'owned-disposable', plannedEmails: plan.map(value => value.email),
      userIds: [...registered.values()].map(value => value.userId) });
    return result;
  }
  async function prepare(runtime, auth, headers) {
    for (const name of ['resolveCurrentSession', 'recheckCurrentSession', 'recheckSessionAccess']) {
      assert.equal(typeof runtime[name], 'function', 'The captured native policy exports must be complete before provisioning.');
    }
    const actor = await register(runtime, auth, headers);
    assert.ok(actor.key === 'founder-1' && registered.size === 4);
    const ids = [registered.get('founder-1').userId, registered.get('founder-2').userId];
    const intent = { founderUserIds: ids, requestId: founderRequestId };
    await provisionDisposableCaseFounders(handle, intent);
    await provisionDisposableCaseFounders(handle, { ...intent, mode: 'apply' });
    const staffId = registered.get('staff').userId;
    const binding = await runtime.resolveCurrentSession(new Headers(headers));
    assert.equal(binding.userId, actor.userId);
    // Synthetic ordinary-staff approval only. The real founder bootstrap above
    // uses the restricted provisioner; this fixture does not expose admin SQL.
    await drizzle({ client: database.ownerPool }).transaction(async transaction => {
      for (const id of [actor.userId, staffId].sort()) {
        await transaction.execute(sql`SELECT id FROM public."user" WHERE id=${id} FOR NO KEY UPDATE`);
      }
      await runtime.recheckCurrentSession(transaction, binding);
      await runtime.recheckTaxFilingCaseSessionAccess(transaction, binding);
      const manager = await transaction.execute(sql`SELECT status,can_handle_support,can_manage_support
        FROM public.staff_access WHERE user_id=${actor.userId} FOR UPDATE`);
      assert.ok(manager.rows[0]?.status === 'active' && manager.rows[0].can_handle_support && manager.rows[0].can_manage_support);
      const existing = await transaction.execute(sql`SELECT user_id FROM public.staff_access WHERE user_id=${staffId} FOR UPDATE`);
      if (!existing.rows.length) {
        await transaction.execute(sql`INSERT INTO public.staff_access(user_id,status,can_handle_support,can_manage_support)
          VALUES(${staffId},'active',true,false)`);
        await transaction.execute(sql`INSERT INTO public.audit_event(actor_kind,actor_user_id,actor_session_id,subject_user_id,
          action,request_id,revision,staff_status,can_handle_support,can_manage_support)
          VALUES('user',${actor.userId},${binding.sessionId},${staffId},'staff.approved',${approvalRequestId},1,'active',true,false)`);
      }
      await runtime.recheckTaxFilingCaseSessionAccess(transaction, binding);
    });
  }
  async function agePolicy(runtime, headers, operation) {
    assert.ok(['warnSession', 'expireSession', 'expireAbsolute'].includes(operation));
    const binding = await runtime.resolveCurrentSession(new Headers(headers));
    assert.ok([...registered.values()].some(value => value.userId === binding.userId));
    const status = await runtime.readSessionPolicyStatus(new Headers(headers));
    const timing = runtime.sessionTiming(status.policy);
    const offset = `${operation === 'warnSession' ? timing.idleSeconds - timing.warningSeconds + 5 : timing.idleSeconds + 1} seconds`;
    // Fixed test transitions only. Neither timestamps nor arbitrary IDs are
    // accepted from a browser. Current native identity selects its own group.
    const result = await database.ownerPool.query(`WITH current_clock AS (SELECT clock_timestamp() AS at)
      UPDATE public.sign_in_policy p SET signed_in_at=LEAST(p.signed_in_at,c.at-interval '1 hour'),
      absolute_expires_at=LEAST(p.absolute_expires_at,c.at+interval '7 hours'),
      last_activity_at=LEAST(p.last_activity_at,c.at-$2::interval),revision=$3
      FROM public.session_reference r,current_clock c WHERE r.native_session_id=$1
      AND p.sign_in_id=r.sign_in_id AND p.user_id=$4 AND p.locked_at IS NULL RETURNING p.sign_in_id`,
    [binding.sessionId, offset, randomUUID(), binding.userId]);
    assert.equal(result.rowCount, 1);
    if (operation === 'expireAbsolute') await database.ownerPool.query(`WITH current_clock AS (SELECT clock_timestamp() AS at)
      UPDATE public.sign_in_policy p SET signed_in_at=LEAST(p.signed_in_at,c.at-interval '8 hours 2 seconds'),
      absolute_expires_at=LEAST(p.absolute_expires_at,c.at-interval '2 seconds',p.signed_in_at+interval '8 hours'),
      last_activity_at=LEAST(p.last_activity_at,c.at-interval '3 seconds'),revision=$2
      FROM public.session_reference r,current_clock c WHERE r.native_session_id=$1
      AND p.sign_in_id=r.sign_in_id AND p.user_id=$3 AND p.locked_at IS NULL`,
    [binding.sessionId, randomUUID(), binding.userId]);
  }
  return Object.freeze({ plan, register, prepare, agePolicy,
    record(key, path) {
      validateSyntheticBrowserNativeRequests([{ key, path }]);
      const person = plan.find(value => value.key === key); assert.ok(person);
      return { key, path, ip: person.ip };
    },
    registeredCount: () => registered.size,
  });
}
