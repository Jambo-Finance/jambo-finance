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

## Local document and preparation permissions

The November25 local integration adds separate pure builders. No older runtime
option selects these capabilities, and existing runtime descriptors and Mail
grant statements retain their earlier output. Rendering SQL does not apply it,
create a role, seed authority, register a queue or start a worker. The selected
existing development database still needs its separately reviewed additive
migration and effective-rights comparison before these capabilities can be used.

`getNeonDocumentProfile(profile)` returns the frozen additional public-table
matrix. `buildNeonDocumentGrantStatements(role, profile)` renders that matrix and,
for web and processor profiles, the existing document producer's queue rights.
The accepted profiles are `web`, `processor` and `operator`; an omitted profile
means `web`. These are additional capabilities, not replacement Auth profiles.

| Profile | Additional application rights |
|---|---|
| `web` | Read the five safety and eight preparation/facts tables. Insert immutable document versions, current pointers and fact-review outcomes. Update only current pointer version/revision/timestamp. Case and existing General Support access timestamp rights support their unchanged row locks. |
| `processor` | Read Case, version, current pointer, attempts and results. Insert attempts/results. Only the Case timestamp is updatable for locking. No Auth, preview-grant, facts or pointer-write rights. |
| `operator` | Insert explicit preparation enrollment, qualification, Case policy, assignment/contributor and package/facts/preview grant columns. Grant updates are limited to revocation fields; enrollment can be revoked and an assignment ended. Identity, scope, generation, capability and expiry fields cannot be updated. Immutable versions, results, facts and command history stay read-only. |

The setup operator reads only selected user, membership and Case columns, with
timestamp rights for the existing user-before-Case locking protocol. It cannot
create accounts, grant Workspace roles, change membership, write Auth evidence,
insert fact-review outcomes, alter schema or manage queue jobs. An INSERT right
does not establish qualification, consent or an authorized assignment. Use only
the separately authorized synthetic setup and current grant/lock predicates;
SQL grants cannot constrain the target row or replace service authorization.

`buildPgBossQueueGrantStatements(role, profile)` in
`general-support-mail-permissions.mjs` separates queue rights from Mail payloads.
The `producer` profile grants schema usage, job SELECT and the exact thirteen
INSERT columns used by the owning document producer, including
`heartbeat_seconds`. It does not use the wider installed `PgBoss.send` SQL, read
queue configuration, create queues or update/delete jobs. Both web upload and
processor reconciliation enqueue on their existing transaction connection.

The `worker` profile reuses the existing native PgBoss lifecycle statements,
including its narrow queue/version coordination updates. It grants no public
Mail, Auth or document payload rights. This queue capability can operate on
existing jobs in the shared queue schema; it is not a row-level restriction to
documents. The separately composed document-only worker must consume only the
document queue and construct no Mail/provider lane. Domain processing uses its
separate processor connection. No RLS, shared queue policy, default privileges
or existing Mail worker configuration is changed by these renderers.

The planned domain login is `jambo_document_processor`; the planned queue login
is `jambo_document_queue`. Each builder validates its caller-supplied role name.
Root owns role creation, private credentials, target verification and any actual
grant installation. Neither runtime login receives operator rights or membership
in the setup role. Existing ownership, inherited/PUBLIC rights and grant options
must still be inspected: narrow additive grants cannot remove a broader grant.

The closest existing pure permission checks remain in the named grant section:

```sh
pnpm test runtime-profile grant-shape
```

The new cases cover explicit selection, protected fields, append-only history,
the exact heartbeat-aware producer, isolated queue permissions and preserved
Mail defaults. They are authored but **not run** in this private source packet.
The integration owner runs them with the affected native denied-write and
transactional upload/processing checks. No live processing, browser timing or
database acceptance follows from this source review. Selected wording checks
also remain pending in that same integration batch.

### Ordinary Intake Staff handoff

After migration 0047, use the explicitly selected Web option
`ordinaryIntakeStaffHandoff: true` with the existing Intake and document
permissions. It reads the current release approval and Case evidence,
appends the exact Send handoff and permits the bounded Staff pickup writes.
Approval and evidence writes stay with their authorized operators.
`pnpm test runtime-profile ordinary-intake-staff-handoff` checks the grant
shape against the maintained renderer.

### Preparation quote history

After 0049, `preparationQuotes: true` on the Web profile adds only column
reads and inserts for `tax_filing_preparation_quote_event`. The database
sets the recording time and required completeness operation. Existing
profiles omit these rights. Processor and operator profiles reject the
option. See the [disposable verification](../migrations/README.md#preparation-quote-history).

### Admin preparation admission

The separately selected Admin self-preparation capability is an explicit Web
option. Use `getNeonDocumentProfile('web', {adminSelfPreparation:true})` or
`buildNeonDocumentGrantStatements(role, 'web', {adminSelfPreparation:true})`.
This selects descriptor version2. Omitting the option, passing `false` or using
the older runtime builders preserves the prior descriptors and SQL. Processor
and operator profiles reject an enabled option.

The additional capability grants column-level INSERT on preparation Case scope,
pickup and action rows, plus UPDATE of the Case workflow state. The existing
timestamp lock right remains. It grants no UPDATE or DELETE on an existing
assignment, scope or action. Form, preview and intake-review grants remain under
separate controlled administration; qualification, enrollment and membership
writes are not added. Existing queue, document and facts permissions are unchanged.

Installed Drizzle0.45.4 emitted eight Case-scope, eleven pickup and nine action
columns from the actual private schema and final service values. The pickup and
action lists include nullable columns emitted as DEFAULT. The profile grants
those exact current columns; it does not grant INSERT on an entire table. This
was a pure `drizzle.mock().insert(...).values(...).toSQL()` observation with no
connection, query, database change or functional test.

These SQL rights support only the owning `admitFacts` service command and its
separate0024 schema increment. The command checks current native Admin admission,
retained founder evidence, the exact actor/session/member generation and explicit
case/form/source/preview grants. After confirmation it atomically changes the
Case from DRAFT to PREP_IN_PROGRESS, creates its actor-bound preparation scope
and one assignment, and appends the command receipt. The explicit Admin mode
allows the Admin to prepare and approve their own work without recording a false
senior qualification. The delegated senior path keeps its own admission rules.

A database UPDATE privilege cannot limit the transition or target row by itself.
The service must retain its current guards, locks, final checks and exact retry
receipt. The profile cannot promote an account, authorize a source or bypass
versioned document safety. Root alone applies the separately reviewed grants;
rendering this option activates nothing.

Three additional cases in the existing `runtime-profile grant-shape` selection
cover default compatibility, exact inserted columns/workflow rights and the
absence of authority or existing-assignment writes. They are authored but not
run in this private amendment. Native admission, rollback, exact retry and denied
access checks, plus selected wording checks, remain with the sole combined
integration checker.

### Requested pages, reviewed returns, practice authorization, filing and spouse invitations

Pass the options below to `getNeonDocumentProfile(profile, options)` or
`buildNeonDocumentGrantStatements(role, profile, options)`. Each defaults off.
The requested-page, reviewed-return and practice-authorization options retain
descriptor version 3. Practice filing selects version 4. Spouse invitations
select version 5. With the optional
capabilities off, the existing descriptor and SQL still apply.

| Option | Role | Additional rights |
|---|---|---|
| `requestedPageReplacement` | `web` | Read and append exact request and response columns. The existing Case workflow-state column can change when Staff requests a page and the client sends it back. |
| `requestedPageReplacement` | `operator` | Set `can_request_replacement` when issuing a new preparation fact-review grant. Existing grants keep their revocation-only update rights. |
| `reviewedReturn` | `web` | Read artifact and access-grant columns. Read and append the exact return version and review event columns. |
| `practiceAuthorization` | `web` | Read the identity subject and signer grant. Read and append the exact practice confirmation and request history. |
| `practiceFiling` | `web` | Read the filing grant and exact jurisdiction artifact. Read and append filing events. |
| `spouseIntakeInvitations` | `web` | Read and insert invitations and command receipts. Update only the invitation's acceptance and revocation columns. |

The joined Web flow selects `reviewedReturn` with `practiceAuthorization`.
Without `practiceFiling`, `reviewedReturn` reads only the case ID and action
from filing events to check for an earlier release before changing a return.
It cannot write filing events or read their other columns.
The separate fictional filing flow selects `practiceFiling` with `reviewedReturn`
and uses the disabled-by-default local filing flag inside the approved pilot.
Filing grant and artifact setup remain with the separately authorized fixture
operator. The Web role can append events but cannot change previous outcomes.
The practice role has no access to identity inputs or documents. Return and
signer access grants and protected artifact registration need their separate
operator authority. History uses explicit column grants without row updates
or deletion. Spouse invitation rights use existing Intake permissions for
the shared draft and grant no broader case access. Existing Case and session
locks still protect each command. Mail permissions are separate.

The `originalDocumentExport: true` document option is Web-only. It reads the
nine grant columns used to check one account, case, document version, purpose,
and expiry. Web appends the authorization record without audit read access.
Grant creation and revocation stay with the separately authorized custodian
setup. This option does not activate a route or provide original storage access.

After migration 0038, add `originalDocumentExportCustody: true` together
with `originalDocumentExport: true` for the download route. Web can read
only the case ID, version ID, retention and hold decisions, and their
revision. The custody operator alone records changes under the Case lock.

After migration 0040, the opt-in Web `fileRequests: true` option reads the
request and slot columns and inserts their bindings and optional request
instruction. The slot's `version_id` is the only column it can update. Case
checks the assignment, recipient and file before writing. The option does not
grant worker or operator access.

After migrations 0042 and 0043, `manualFiling: true` and `preparationFees: true`
are separate Web options. Filing authority and verified filing evidence are
read-only to Web. Web can append an authorized filing event and can append a
fee agreement, invoice or settlement event when admitted by the owning Case
service. Web cannot issue authority, edit these records or grant access to
trusted provider evidence. Only the approved office and fee workflows select
the options. Worker and setup profiles receive neither capability.

After migration 0046 the Web options `preparationFees: true` and
`preparationFeeEvidence: true` can be selected together. The second option
adds read access to the exact invoice, checkout and event evidence fields.
Only the private finance registrar can append verification or withdrawal
records. The approved checkout URL stays behind an opaque reference.

Run `pnpm test runtime-profile grant-shape` for the role selection and generated
SQL checks. This selection uses no database. Migration registration and any
application of the rendered grants are separate.
