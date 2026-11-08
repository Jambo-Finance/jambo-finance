import { relations, sql } from 'drizzle-orm';
import {
  pgTable,
  text,
  bigint,
  timestamp,
  boolean,
  integer,
  index,
  check,
} from 'drizzle-orm/pg-core';

export const user = pgTable(
  'user',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    email: text('email').notNull().unique(),
    emailVerified: boolean('email_verified').default(false).notNull(),
    image: text('image'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    twoFactorEnabled: boolean('two_factor_enabled').default(false),

    authenticatorVersion: text('authenticator_version'),
    recoveryCodesVersion: text('recovery_codes_version'),
    recoveryCodesAcknowledgedVersion: text(
      'recovery_codes_acknowledged_version',
    ),
  },
  (table) => [
    check(
      'user_recovery_codes_acknowledgement_check',
      sql`${table.recoveryCodesAcknowledgedVersion} IS NULL OR (
        ${table.recoveryCodesVersion} IS NOT NULL
        AND ${table.recoveryCodesAcknowledgedVersion} = ${table.recoveryCodesVersion}
      )`,
    ),
  ],
);

export const session = pgTable(
  'session',
  {
    id: text('id').primaryKey(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    token: text('token').notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    factorMethod: text('factor_method', {
      enum: ['totp', 'passkey', 'recovery-code'],
    }),
    factorVerifiedAt: timestamp('factor_verified_at', {
      withTimezone: true,
    }),
    factorAuthenticatorVersion: text('factor_authenticator_version'),
    factorRecoveryCodesVersion: text('factor_recovery_codes_version'),
    factorPasskeyId: text('factor_passkey_id'),
  },
  (table) => [
    index('session_userId_idx').on(table.userId),

    check(
      'session_factor_method_check',
      sql`${table.factorMethod} IS NULL OR
        ${table.factorMethod} IN ('totp', 'passkey', 'recovery-code')`,
    ),

    check(
      'session_factor_evidence_check',
      sql`(${table.factorMethod} IS NULL) =
        (${table.factorVerifiedAt} IS NULL)`,
    ),
    check(
      'session_factor_binding_check',
      sql`(
        ${table.factorMethod} IS NULL
        AND ${table.factorAuthenticatorVersion} IS NULL
        AND ${table.factorRecoveryCodesVersion} IS NULL
        AND ${table.factorPasskeyId} IS NULL
      ) OR (
        ${table.factorMethod} IS NOT NULL AND ${table.factorMethod} = 'totp'
        AND ${table.factorAuthenticatorVersion} IS NOT NULL
        AND ${table.factorRecoveryCodesVersion} IS NULL
        AND ${table.factorPasskeyId} IS NULL
      ) OR (
        ${table.factorMethod} IS NOT NULL AND ${table.factorMethod} = 'recovery-code'
        AND ${table.factorAuthenticatorVersion} IS NOT NULL
        AND ${table.factorRecoveryCodesVersion} IS NOT NULL
        AND ${table.factorPasskeyId} IS NULL
      ) OR (
        ${table.factorMethod} IS NOT NULL AND ${table.factorMethod} = 'passkey'
        AND ${table.factorAuthenticatorVersion} IS NULL
        AND ${table.factorRecoveryCodesVersion} IS NULL
        AND ${table.factorPasskeyId} IS NOT NULL
      )`,
    ),
  ],
);

export const account = pgTable(
  'account',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', {
      withTimezone: true,
    }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', {
      withTimezone: true,
    }),
    scope: text('scope'),
    password: text('password'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index('account_userId_idx').on(table.userId)],
);

export const verification = pgTable(
  'verification',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    authenticatorVersion: text('authenticator_version'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index('verification_identifier_idx').on(table.identifier)],
);

export const twoFactor = pgTable(
  'two_factor',
  {
    id: text('id').primaryKey(),
    secret: text('secret').notNull(),
    backupCodes: text('backup_codes').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    verified: boolean('verified').default(true),
    failedVerificationCount: integer('failed_verification_count').default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
  },
  (table) => [
    index('twoFactor_secret_idx').on(table.secret),
    index('twoFactor_userId_idx').on(table.userId),
  ],
);

export const passkey = pgTable(
  'passkey',
  {
    id: text('id').primaryKey(),
    name: text('name'),
    publicKey: text('public_key').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    // Authentication resolves a credential globally, not by account + ID.
    credentialID: text('credential_id')
      .notNull()
      .unique('passkey_credential_id_unique'),
    counter: integer('counter').notNull(),
    deviceType: text('device_type').notNull(),
    backedUp: boolean('backed_up').notNull(),
    transports: text('transports'),
    createdAt: timestamp('created_at', { withTimezone: true }),
    aaguid: text('aaguid'),
  },
  (table) => [
    index('passkey_userId_idx').on(table.userId),
  ],
);

export const rateLimit = pgTable('rate_limit', {
  id: text('id').primaryKey(),
  key: text('key').notNull().unique(),
  count: integer('count').notNull(),
  lastRequest: bigint('last_request', { mode: 'number' }).notNull(),
});

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
  twoFactors: many(twoFactor),
  passkeys: many(passkey),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id],
  }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}));

export const twoFactorRelations = relations(twoFactor, ({ one }) => ({
  user: one(user, {
    fields: [twoFactor.userId],
    references: [user.id],
  }),
}));

export const passkeyRelations = relations(passkey, ({ one }) => ({
  user: one(user, {
    fields: [passkey.userId],
    references: [user.id],
  }),
}));
