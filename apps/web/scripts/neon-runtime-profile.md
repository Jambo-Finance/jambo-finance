# Restricted runtime profile candidate

`neon-runtime-profile.mjs` is data and a pure grant renderer for the current nine
Auth and six tax-filing-case tables. It imports no application code, driver,
filesystem, environment or network client. It has no CLI and executes no SQL.
The profile remains a Neon cutover candidate. The November7 PostgreSQL18.6
rehearsal passed111 database/case/preflight checks and15 actual native Auth checks
without widening normal-path grants. Local broad CRUD and an administrative Neon
connection are not approval. The owner-local receipt is
`docs/output/neon-pg18-rehearsal-2026-11-07/`; the maintained tests reproduce the
acceptance, including real failures when required grants are deliberately removed.

The separately authorized November8 development release installed this exact
default profile on `jambo_web`. Full remote schema/ACL preflight and fourteen
native Auth/case checkpoints passed through the verified Neon pooler without
widening grants. All synthetic rows were removed. This is development evidence;
the descriptor's candidate status does not approve production or a running-app
connection switch. See [release guidance](apply-neon-development.md).

The source is Auth's [November7 ACL proposal](../../../docs/output/authentication-email-readiness/local-onboarding-2026-11-07/neon-runtime-acl.md)
and the maintained [case grant contract](../migrations/README.md). Auth and Case
share one logical database per environment: case/session locks and foreign keys
depend on that boundary. This changes no Auth table or migration.

## Data contract

`getNeonRuntimeProfile({pendingSetupCancellation:false})` returns deeply frozen
version/status/options, fifteen table descriptors and effective-access boundaries.
Each descriptor has `schema`, `table`, `select`, `insert`, `update` (database column
names) and `delete`. There is no UPDATE wildcard. SELECT/INSERT cover each table's
current columns because pinned Drizzle inserts enumerate DEFAULT columns and its
adapter reads/returns complete models. This includes server-only credential data;
end users never receive the database credential or direct SQL authority.

`buildNeonRuntimeGrantStatements(role,options)` accepts one bounded lowercase ASCII
PostgreSQL role identifier and renders only public-schema USAGE and exact
table/column grants. It provides no role creation, ownership, CONNECT grant,
REVOKE, migration, journal or apply mechanism. The caller must have independently
created and verified its disposable fixture role. Never add this profile on top
of broad CRUD: grants are additive and cannot deny an existing privilege.

## Why each write exists

All tables permit SELECT; all except `staff_access` permit INSERT. The exact
update/delete boundary is:

| Table | UPDATE columns | DELETE and reason |
| --- | --- | --- |
| `user` | `email_verified`, `two_factor_enabled`, `authenticator_version`, `recovery_codes_version`, `recovery_codes_acknowledged_version`, `updated_at` | Denied; account erasure/cascades are outside these flows. Email/name/account-identity edits are also absent. |
| `account` | None | Denied. Signup inserts a credential; password checks read it. Password reset/change or unlink needs a separately reviewed delta. |
| `session` | `factor_method`, `factor_verified_at`, `factor_authenticator_version`, `factor_recovery_codes_version`, `factor_passkey_id`, `updated_at` | Allowed for native expiry/failed issuance, factor replacement and confirmed group logout. SQL cannot constrain the DELETE predicate; application ownership/transaction checks remain mandatory. |
| `two_factor` | `secret`, `backup_codes`, `verified`, `failed_verification_count`, `locked_until` | Denied by default. The explicit cancellation option below adds only this DELETE. |
| `passkey` | `counter` | Denied. Key removal and UPDATE(`name`) are outside currently admitted endpoints. |
| `verification` | None | Allowed for single-use challenge/attempt consumption and expired-row pruning. Current attempt rewrites consume/recreate rows. |
| `rate_limit` | `count`, `last_request` | Allowed for stale-window pruning in the enabled native limiter. |
| `session_reference` | None | Denied; retained fingerprints/groups survive native session deletion for retry. No retention-deletion worker is selected. |
| `sign_in_policy` | `last_activity_at`, `locked_at`, `revision` | Denied; sign-in identity/start/absolute deadline are immutable through this runtime profile. |
| `staff_access` | `updated_at` only | Denied, and INSERT denied. Timestamp privilege supports row locks, not staff approval/promotion. |
| `tax_filing_case` | `revision`, `last_message_number`, `updated_at` | Denied; filing identity/workflow/creator updates are outside this slice. |
| `tax_filing_case_client_access` | None | Denied; INSERT supports initial self-membership, not later membership administration. |
| `tax_filing_case_support_grant` | `revoked_at`, `revoked_by_user_id`, `revocation_reason` | Denied; grant identity/generation cannot be rewritten. |
| `tax_filing_case_message`, `audit_event` | None | Denied; retained bodies/audit records are append-only for this runtime. |

`updated_at` on user/session also covers Drizzle's `$onUpdate`. No
UPDATE(`session.expires_at`) is selected because native refresh is disabled and
replacement INSERT clamps expiry. Legitimate user/session/passkey/policy updates
provide the UPDATE privilege PostgreSQL additionally requires for row-locking
SELECT. The staff timestamp update serves that same requirement. No UPDATE on ID
or ownership keys is needed merely to acquire a lock.

## Optional pending cancellation

`pendingSetupCancellation:true` adds DELETE on `two_factor` and changes no other
permission. It supports only the existing guarded pending-enrollment cancellation
operation. The current browser HTTP allowlist excludes `/two-factor/disable`;
choosing the test option does not expose that endpoint or authorize removal of an
active factor. Tests must prove pending cancellation succeeds, active removal
fails and the default profile denies direct factor deletion. Do not select this
option for Neon without the corresponding operation/admission decision.

## Effective-access boundaries and cutover

`neonRuntimeBoundaries` records checks for the caller, not an SQL DENY mechanism:
LOGIN, no privileged role attributes/memberships or ownership, database CONNECT
without CREATE, public USAGE without schema CREATE, no drizzle/journal/sequence
access, grant options, TRUNCATE/REFERENCES/TRIGGER/MAINTAIN, PUBLIC table/column
grants, broad future-object defaults or unreviewed security-definer functions.
Database TEMP is not needed; its effective PUBLIC grant remains a separate
inventory/cutover decision. Do not certify its absence from schema CREATE checks.

The original November7 implementation task authorized PostgreSQL18 disposable
migration and native-Auth/case testing only; November8 development installation is
recorded above. Future changes require their own target/scope acceptance. The fixture must install this profile on a fresh
restricted role, record actual emitted SQL/effective rights, test denied writes,
and report any justified profile correction. Keep the optional cancellation run
separate. The [staged cutover plan](neon-cutover.md) records what remains. Before a Neon cutover, freeze reviewed source/history, reconcile actual
ownership/PUBLIC/default grants and generate the reviewed portable schema/runtime
ACL inputs for the [read-only preflight](preflight-neon-founders.md). Real role/
grant installation, migrations, account bootstrap and route exposure remain
separately held; this data module changes none of them.
