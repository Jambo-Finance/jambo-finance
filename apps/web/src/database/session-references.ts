import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';

// Application-owned revocation metadata, separate from Better Auth's generated
// schema. References never authenticate requests or make retired tokens valid.
export const sessionReference = pgTable(
  'session_reference',
  {
    // SHA-256 hex of the library-verified token; never another raw token copy.
    tokenFingerprint: text('token_fingerprint').primaryKey(),
    // No session FK: this reference must survive native rotation/deletion.
    nativeSessionId: text('native_session_id').notNull().unique(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    // Explicit assignment is required: new authentication creates a group;
    // rotation inherits its parent's group instead of getting a random default.
    signInId: uuid('sign_in_id').notNull(),
    // A future writer must choose a reviewed retention deadline. This is not
    // the native session's authorization expiry and never extends access.
    retainUntil: timestamp('retain_until', { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      'session_reference_fingerprint_check',
      sql`${table.tokenFingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'session_reference_native_session_id_check',
      sql`char_length(btrim(${table.nativeSessionId})) > 0`,
    ),
    check(
      'session_reference_retention_finite_check',
      sql`isfinite(${table.retainUntil})`,
    ),
    index('session_reference_user_sign_in_idx').on(table.userId, table.signInId),
    index('session_reference_retention_idx').on(table.retainUntil),
  ],
);
