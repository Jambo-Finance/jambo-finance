import 'server-only';

import { randomUUID } from 'node:crypto';
import type { BetterAuthRateLimitOptions } from 'better-auth';
import { APIError } from 'better-auth/api';
import { and, asc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { rateLimit } from '../../database/authentication';
import { emailVerificationResendCooldownSeconds } from '../../features/authentication/contracts';
import type { getDatabase } from '../database';

type RateLimitStorage = NonNullable<BetterAuthRateLimitOptions['customStorage']>;
type Database = ReturnType<typeof getDatabase>;
const cleanupIntervalMilliseconds = 5 * 60 * 1000;
const minimumRetentionMilliseconds = Math.max(
  24 * 60 * 60 * 1000,
  emailVerificationResendCooldownSeconds * 1000,
);
const databaseMilliseconds = sql`floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint`;

/** Better Auth still selects the IP/path key, rule, and 429 response. */
export function createAuthenticationRateLimitStorage(
  database: Database,
  scheduleCleanup: (work: () => Promise<void>) => void,
): RateLimitStorage {
  let nextCleanupAt = Date.now() + cleanupIntervalMilliseconds;
  let retentionMilliseconds = minimumRetentionMilliseconds;

  function pruneOccasionally() {
    const now = Date.now();
    if (now < nextCleanupAt) return;
    nextCleanupAt = now + cleanupIntervalMilliseconds;
    try {
      scheduleCleanup(async () => {
        const stale = and(
          // Better Auth builds native keys as IP|path. Keep the recipient
          // namespace's full cooldown and leave unrelated markers untouched.
          or(
            sql`strpos(${rateLimit.key}, '|/') > 0`,
            sql`${rateLimit.key} ~ '^email-verification-send:[0-9a-f]{64}$'`,
          ),
          lt(rateLimit.lastRequest, now - retentionMilliseconds),
        );
        try {
          const oldest = database.select({ id: rateLimit.id }).from(rateLimit)
            .where(stale).orderBy(asc(rateLimit.lastRequest)).limit(1_000);
          // Repeat the age predicate on DELETE so a refreshed row survives.
          await database.delete(rateLimit).where(and(stale, inArray(rateLimit.id, oldest)));
        } catch {
          console.warn('Could not prune expired authentication rate-limit rows.');
        }
      });
    } catch {
      // Direct callers may have no Next request lifecycle. Cleanup can wait.
    }
  }

  return {
    async consume(key, rule) {
      const windowMilliseconds = rule.window * 1000;
      retentionMilliseconds = Math.max(retentionMilliseconds, windowMilliseconds);
      const allowed = { allowed: true, retryAfter: null };
      try {
        const expired = sql`${rateLimit.lastRequest} <= excluded.last_request - ${windowMilliseconds}::bigint`;
        const [accepted] = await database.insert(rateLimit).values({
          id: randomUUID(), key, count: 1, lastRequest: databaseMilliseconds,
        }).onConflictDoUpdate({
          target: rateLimit.key,
          set: {
            count: sql`CASE WHEN ${expired} THEN 1 ELSE ${rateLimit.count} + 1 END`,
            lastRequest: sql`greatest(${rateLimit.lastRequest}, excluded.last_request)`,
          },
          setWhere: sql`${expired} OR ${rateLimit.count} < ${rule.max}`,
        }).returning({ count: rateLimit.count });
        pruneOccasionally();
        if (accepted) return allowed;

        // A denied request must not update the window. Only this path needs
        // a second statement to calculate the actual remaining delay.
        const [current] = await database.select({
          retryAfter: sql<number>`greatest(1, least(${rule.window},
            ceil((${rateLimit.lastRequest} + ${windowMilliseconds}::bigint - ${databaseMilliseconds}) / 1000.0)))::int`,
        }).from(rateLimit).where(eq(rateLimit.key, key));
        return { allowed: false, retryAfter: current?.retryAfter ?? rule.window };
      } catch {
        // ORM errors can include the IP and path in their parameters.
        throw new APIError('SERVICE_UNAVAILABLE', { code: 'AUTHENTICATION_RATE_LIMIT_UNAVAILABLE' });
      }
    },
  };
}
