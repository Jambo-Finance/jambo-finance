import 'server-only';

import { and, eq, or, sql } from 'drizzle-orm';
import { APIError, isAPIError } from 'better-auth/api';
import { staffPushEndpoint, staffPushKey } from '@jambo-finance/mail/config';
import { enqueueStaffPushTest, fromDrizzle, StaffPushTestRateLimitError } from '@jambo-finance/mail/queue';
import { staffPushSubscription as subscriptions } from '../../database/staff-push-subscriptions';
import { readStaffPushPublicKey } from './staff-push-config';
import { requireStaff, withAccount } from './transactions';
import { accessDenied, accountId, changed, inputObject, invalidInput, uuid } from './validation';

const maximumBytes = 4096;
const maximumBrowsers = 8;

async function readBody(request: Request): Promise<unknown> {
  if (!request.body) invalidInput();
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maximumBytes) invalidInput();
      chunks.push(value);
    }
    signal.throwIfAborted();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch { invalidInput(); }
  finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

function respond(value: object, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff', Vary: 'Cookie, Origin, Sec-Fetch-Site' } });
}

export async function handleStaffDesktopNotification(request: Request) {
  const url = new URL(request.url);
  if (url.pathname !== '/api/staff-workspace/desktop-notifications' || url.search || url.hash || request.method !== 'POST'
    || request.headers.get('host') !== url.host || request.headers.get('origin') !== url.origin
    || (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')) {
    return respond({ code: 'FORBIDDEN' }, 403);
  }
  if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
    || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return respond({ code: 'INVALID_REQUEST' }, 415);
  try {
    const envelope = inputObject(await readBody(request), ['operation', 'input']);
    const operation = envelope.operation;
    if (operation !== 'status' && operation !== 'enable' && operation !== 'disable' && operation !== 'test') invalidInput();
    const input = inputObject(envelope.input, ['expectedViewerUserId', 'expectedViewerSessionId',
      ...(operation === 'enable' ? ['subscription'] : operation === 'test' ? ['endpoint', 'requestId'] : ['endpoint'])]);
    const expectedViewerUserId = accountId(input.expectedViewerUserId);
    const expectedViewerSessionId = accountId(input.expectedViewerSessionId);
    const subscription = operation === 'enable' ? inputObject(input.subscription, ['endpoint', 'keys']) : null;
    const rawEndpoint = subscription ? subscription.endpoint : input.endpoint;
    const endpoint = staffPushEndpoint(rawEndpoint);
    if (!endpoint && (operation !== 'status' || rawEndpoint !== undefined)) invalidInput();
    const keys = subscription && inputObject(subscription.keys, ['p256dh', 'auth']);
    const p256dh = keys && staffPushKey(keys.p256dh, 65), auth = keys && staffPushKey(keys.auth, 16);
    if (subscription && (!p256dh || !auth)) invalidInput();
    const requestId = operation === 'test' ? uuid(input.requestId) : null;
    const publicKey = readStaffPushPublicKey();
    const data = await withAccount(request.headers, { mode: 'staff', expectedViewerUserId,
      ...(operation === 'enable' ? { creation: true } : {}) }, async context => {
      if (context.actor.sessionId !== expectedViewerSessionId) accessDenied();
      const staff = requireStaff(context);
      const result = (enabled: boolean) => ({ publicKey, enabled });
      if (!publicKey && (operation === 'enable' || operation === 'test')) changed('STAFF_PUSH_UNAVAILABLE');
      if (!endpoint || process.env.GENERAL_SUPPORT_STAFF_NOTICES_ENABLED !== 'true') return result(false);
      const { transaction, actor } = context;
      const owned = and(eq(subscriptions.endpoint, endpoint), eq(subscriptions.userId, actor.userId),
        eq(subscriptions.sessionId, actor.sessionId), eq(subscriptions.membershipRevision, staff.membershipRevision));
      const [current] = await transaction.select({ id: subscriptions.id, locale: subscriptions.locale,
        p256dh: subscriptions.p256dh, auth: subscriptions.auth })
        .from(subscriptions).where(owned);
      if (operation === 'status') return result(!!current);
      if (operation === 'disable') {
        await transaction.delete(subscriptions).where(owned);
        return result(false);
      }
      if (operation === 'test') {
        if (!current) changed('STAFF_PUSH_SUBSCRIPTION_CHANGED');
        if (!requestId) invalidInput();
        // Serializes clicks for this browser across tabs and web replicas.
        await transaction.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${current.id},0))`);
        const stillOwned = await transaction.select({ id: subscriptions.id }).from(subscriptions).where(owned).for('share');
        if (!stillOwned.some(row => row.id === current.id)) changed('STAFF_PUSH_SUBSCRIPTION_CHANGED');
        try {
          await enqueueStaffPushTest(fromDrizzle(transaction, sql), { subscriptionId: current.id, requestId, locale: current.locale });
        } catch (error) {
          if (error instanceof StaffPushTestRateLimitError) {
            throw new APIError('TOO_MANY_REQUESTS', { code: 'STAFF_PUSH_TEST_RATE_LIMIT' });
          }
          throw error;
        }
        return { ...result(true), queued: true };
      }
      if (!auth || !p256dh) invalidInput();
      // Explicit opt-in on a shared profile transfers that endpoint. Replacing
      // the row ID also invalidates delivery jobs for the preceding sign-in.
      const locale = request.headers.get('x-jambo-finance-locale') === 'sw' ? 'sw' : 'en';
      if (current?.locale === locale && current.p256dh === p256dh && current.auth === auth) return result(true);
      if (!current) {
        await transaction.delete(subscriptions).where(and(eq(subscriptions.userId, actor.userId), sql`
          (${subscriptions.membershipRevision} <> ${staff.membershipRevision}
            OR NOT EXISTS (SELECT 1 FROM session s WHERE s.id = ${subscriptions.sessionId}
              AND s.user_id = ${actor.userId} AND s.expires_at > clock_timestamp()))`));
        const count = await transaction.execute<{ count: number }>(sql`
          SELECT count(*)::integer AS count FROM staff_push_subscription p
          JOIN session s ON s.id=p.session_id AND s.user_id=p.user_id AND s.expires_at>clock_timestamp()
          WHERE p.user_id=${actor.userId} AND p.membership_revision=${staff.membershipRevision}`);
        if (count.rows[0].count >= maximumBrowsers) changed('STAFF_PUSH_DEVICE_LIMIT');
      }
      const [saved] = await transaction.insert(subscriptions).values({ userId: actor.userId, sessionId: actor.sessionId,
        membershipRevision: staff.membershipRevision, endpoint, p256dh, auth, locale })
        .onConflictDoUpdate({ target: subscriptions.endpoint, set: { id: sql`gen_random_uuid()`,
          userId: actor.userId, sessionId: actor.sessionId, membershipRevision: staff.membershipRevision,
          p256dh, auth, locale, createdAt: sql`clock_timestamp()` },
        setWhere: or(eq(subscriptions.userId, actor.userId), and(eq(subscriptions.p256dh, p256dh), eq(subscriptions.auth, auth))),
      }).returning({ id: subscriptions.id });
      if (!saved) changed('STAFF_PUSH_SUBSCRIPTION_CHANGED');
      return result(true);
    });
    return respond({ data });
  } catch (error) {
    if (isAPIError(error) && [400, 401, 403, 409, 429].includes(error.statusCode)) {
      return respond({ code: error.body?.code ?? 'STAFF_PUSH_UNAVAILABLE' }, error.statusCode);
    }
    return respond({ code: 'STAFF_PUSH_UNAVAILABLE' }, 503);
  }
}
