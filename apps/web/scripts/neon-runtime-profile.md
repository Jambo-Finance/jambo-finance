# Restricted runtime profile candidate

`neon-runtime-profile.mjs` is data and a pure grant renderer for the current nine
Auth and six tax-filing-case tables by default, with an explicit Staff Workspace
extension described below. It imports no application code, driver,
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
names) and `delete`. `insert` is either the existing boolean table permission or
an explicit list of database columns. There is no UPDATE wildcard. In the default
profile SELECT/INSERT cover each permitted table's current columns because pinned
Drizzle inserts enumerate DEFAULT columns and its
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

## Optional Staff Workspace rights

`getNeonRuntimeProfile({staffWorkspace:true})` and the corresponding renderer
option select version2 with nineteen tables. Omission or `false` preserves the
version1 descriptor and emitted grant bytes, including the independent pending
factor-cancellation option. Existing initial-release/preflight consumers keep
their fifteen-table contract until an upgrade explicitly selects this extension.
Neither option applies a migration, grants a real role or activates a person.

The additional rights follow the current
[workspace service contract](../src/server/staff-workspace/README.md). Every table
below has SELECT and explicit column INSERT, without table-wide INSERT/UPDATE or
DELETE. The normal runtime cannot choose an Admin role or operator provenance.

| Table | INSERT columns | UPDATE columns |
| --- | --- | --- |
| `staff_access` | `user_id,status,can_handle_support,revision` | `status,can_handle_support,revision,updated_at` |
| `staff_workspace_membership` | `user_id,state,revision` | `state,revision,updated_at` |
| `staff_workspace_invitation` | `id,email,token_hash,state,can_handle_case_conversations,invited_by_user_id,accepted_by_user_id,revision,expires_at,created_at,updated_at` | `token_hash,state,accepted_by_user_id,revision,expires_at,updated_at` |
| `staff_workspace_admin_removal` | `id,requested_by_user_id,target_user_id,target_membership_revision,reason,state,revision,responded_at,created_at` | `state,revision,responded_at` |
| `staff_workspace_event` | `actor_user_id,actor_session_id,target_user_id,request_id,action,payload_hash,resource_id,revision,reason` | None |

Membership `role` defaults to Staff; event `actor_kind` defaults to a user event.
Their protected role/operator columns are omitted by the actual service SQL.
Invitations/removals use pinned Drizzle INSERTs that enumerate DEFAULT columns,
so their current defaulted columns also need INSERT permission. Explicit lists
avoid automatically granting writes to a future column. Recipient, creator,
target and conversation-capability fields remain immutable after creation.

Legacy `can_manage_support` is never insertable/updatable by this extension.
Revocation can suspend eligibility while preserving stored management flags.
All existing Auth/credential/factor grants and other case grants are unchanged;
this extension is not a new password, email-change, signing or general-support
permission. SQL privileges still cannot enforce the caller, target, invitation
state or lifecycle predicate. Current native session proof and transactional
application authorization remain mandatory.

Use this source profile only after the separately reviewed workspace schema
upgrade and an effective-privilege comparison. A table-wide/inherited prior grant
would defeat a column restriction; the renderer does not revoke it. Founder/Admin
membership uses the separate controlled operator, never this runtime renderer.
The November9 source task prepares only existing founder1 activation while
retaining that same Auth identity and client permissions; no actual target,
grants, migration, account, membership or mail action is performed here.

From the repository root:

```sh
pnpm test staff workspace-grants
```

The dedicated test compares both old descriptor/SQL modes byte for byte, reads
effective column ACLs for every current table, runs actual invitation/removal
services on a fresh restricted socket-only PostgreSQL login, rejects protected
writes, and proves a missing event privilege rolls back invitation creation.
It uses the saved workspace draft over a disposable schema, not a live Neon
target or the separately owned numbered-chain upgrade rehearsal. No packages,
application build, shared `.next`, private env or existing database is needed.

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
separate. The [staged cutover plan](apply-neon-development.md#plan-an-existing-target-release) records what remains. Before a Neon cutover, freeze reviewed source/history, reconcile actual
ownership/PUBLIC/default grants and generate the reviewed portable schema/runtime
ACL inputs for the [read-only preflight](apply-neon-development.md#inspect-without-writes). Real role/
grant installation, migrations, account bootstrap and route exposure remain
separately held; this data module changes none of them.

## Optional saved-passkey management

`getNeonRuntimeProfile({passkeyManagement:true})` selects version4. It preserves
all independently selected Staff Workspace, intake and pending-cancellation
options. Existing calls without this option, or with `false`, retain their exact
older descriptors and generated grant statements.

This capability adds only `UPDATE(name)` and `DELETE` on `public.passkey` to the
existing counter-update capability. It does not permit updating credential IDs,
public keys or ownership, deleting users or factors, changing roles, changing
schema or reading the migration journal. Effective inherited/table grants still
need the existing checks; adding a column grant cannot narrow an earlier grant.

The application keeps native passkey list/update/delete HTTP paths closed. Its
own-account list reads a bounded safe projection; rename/removal call Better
Auth's maintained handler with existing origin, current-session, recent-factor,
exact-key ownership, transaction and database-backed quota checks. SQL privileges
cannot enforce the row owner or these policies; the server boundary must remain.

The original management-source batch prepared this profile and tested disposable
roles only. On November 9 the owner separately selected agent activation on the
existing development target. `passkey-permissions.mjs` applied only name UPDATE
and passkey DELETE to the verified `jambo_web` login, preserving every other
effective/raw grant, schema/history and inspected account row versions. It then
verified the rights through the pooled application login over verified TLS.
No account/passkey records, environment settings or deployed application source
were changed. No schema migration is required.

## Existing-development passkey activation

From the repository root, using the pinned Node binary:

```sh
node_modules/.bin/node apps/web/scripts/passkey-permissions.mjs
node_modules/.bin/node apps/web/scripts/passkey-permissions.mjs --apply
```

The first command defaults to read-only inspection. The second requires explicit
operator authorization; an already-active target is verified without repeating
the grants. The helper reuses private credential/TLS loaders, not the initial
empty-target installer's `main`. It exposes no target/role overrides and never
reads account or credential bodies. Six account-related tables are compared using
row-version aggregates inside one repeatable-read transaction. This proves that
the helper changed none of those records; it does not freeze concurrent normal
activity. Application authorization still enforces current ownership and proof.

The helper checks runtime role attributes/memberships, ownership, PUBLIC/default
rights, all grant options including DELETE, protected-column rights, full schema
and numbered migration history. After the two fixed grants, the entire inspected
state must equal the previous state plus only the two expected ACL additions.
Failure before commit rolls back both; an unconfirmed commit requires inspection
before retry. Post-commit pooled runtime and owner checks must also pass.

The [activation receipt](../../../docs/output/client-account-c1-2026-11-09/passkey-permissions-apply.json)
and [actual-code walkthrough](../../../docs/output/client-account-c1-2026-11-09/passkey-permissions-walkthrough.md)
record the result and limits. At activation there was one retained account and
no saved passkeys. Owner device enrollment and rename/removal acceptance remain
separate; do not run empty-baseline synthetic Neon cleanup against this target.

## Optional versioned intake and mock spouse permission

`intakeSubmissions:true` selects version6 and requires intake, guided questions
and Staff Workspace. It adds six relations: append-only handoff, rule selection
and submission-version rows; read-only rule, mapping and case-review grants.
The separately owner-approved0021 migration and six grants were applied to the
existing development database on November20:22 migrations/44 public tables,
with earlier records, definitions, ACL/defaults and queue metadata preserved.
See the [current board](../../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board)
for activation and the [Account guide](../README.md#normal-intake-submissions-and-staff-review)
for behavior and owning named checks. Do not rerun the initial empty-target installer.

`intakeSpousePermissions:true` is a separate version7 opt-in requiring
`intakeSubmissions:true`. It adds exactly SELECT and INSERT on
`public.tax_filing_case_intake_spouse_permission`; UPDATE, DELETE and grant option
remain absent. False/omitted preserves the version6 descriptor and statements.
The owner separately approved this one-table0022 increment, applied on November20
with its one grant:23 migrations/45 public tables, prior records/definitions/ACLs/
defaults/queue metadata preserved. The pure source profile itself installs nothing. Runtime service checks still require a
native current Admin, an explicit revision-bound case-review grant and the
configured mock case. Its append-only grant/revoke history simulates upload
permission only; it grants no real spouse consent, signing or taxpayer identity.

The existing named `runtime-profile grant-shape` covers unchanged predecessors,
option prerequisites and the exact one-statement delta. The Account
`intake-submissions` section owns native permission/revocation, custody-lock and
recovery behavior using an opt-in disposable draft fixture.
