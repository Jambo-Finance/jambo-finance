# Controlled support-founder provisioning

This operator-only Node.js tool grants **support handling and support management**
to exactly two explicitly approved existing Auth accounts. It does not create
accounts, passwords, factors, document permissions, taxpayer identity approvals,
preparer assignments or signing authority. It is not imported by a route, Server
Action or application startup. It uses the existing `pg` dependency.

Real provisioning and migration application were not performed while building
this tool. Tax filing case tables must first exist through the separately reviewed release
process. Keep Auth/tax filing case routes closed until their remaining exposure gates pass.

The November7 source/rehearsal checkpoint includes `0008_session_access_policy`
and fifteen public application tables. That dated tool checkpoint selected no Neon target and granted neither real
founder permissions nor permission to migrate an existing database. Later
development release evidence is in `apply-neon-development.md`; this command
still supplies no implicit authority for a real account grant. Use the separate offline-first Neon preflight described
below before proposing that target's read-only connection and later provisioning.

## Files and execution

- `provision-founders.mjs`: manifest validation, target inspection, preview/apply
  transaction and CLI entry. No migration or Auth runtime is imported.
- `../tests/database/founder-provisioning.test.mjs`: synthetic accounts/roles in a
  private disposable PostgreSQL fixture. Its migration-history rows are explicit
  **test stubs**, not evidence that the real migration chain was applied.

From `apps/web`, help is safe and requires no database:

```sh
pnpm exec node scripts/provision-founders.mjs --help
```

The later operator commands are:

```sh
pnpm exec node scripts/provision-founders.mjs --manifest /private/reviewed/founders.json
pnpm exec node scripts/provision-founders.mjs --manifest /private/reviewed/founders.json --apply
```

The first is the default **read-only preview**. The second is an explicit write
request; do not run it against a real environment without that environment's
separate release/provisioning authorization. The tool never auto-applies a preview.

## Private manifest and credential source

The manifest must be an owned regular file, not a symlink, with no group/other
permissions (for example0600), at most32768 bytes and valid UTF-8/JSON. Unknown
fields are rejected. A template is shown below; its placeholders are deliberately
not a valid approved manifest:

```json
{
  "version": 1,
  "requestId": "replace-with-the-reviewed-request-UUID-v4",
  "founderUserIds": ["existing-Auth-user-id-one", "existing-Auth-user-id-two"],
  "target": {
    "host": "db.example.invalid",
    "port": 5432,
    "transport": "tls",
    "database": "reviewed-database-name",
    "role": "reviewed-operator-role",
    "schemaFingerprint": "replace-with-reviewed-lowercase-SHA256",
    "history": [
      { "hash": "reviewed-migration-SHA256", "createdAt": "reviewed-decimal-timestamp" }
    ]
  }
}
```

Account IDs are opaque strings, not assumed to be UUIDs. Their order is irrelevant;
the request UUID and exact pair identify the bootstrap intent. Capabilities are
fixed by code and cannot be selected through JSON. Email/domain/Lark membership
never grants a role. Retain the manifest and operator approval receipt privately,
correlated by the request UUID. This is not a cryptographic multi-person approval
system, and the database does not store every byte of the approval document.

Connection host, port, database and role come only from this manifest. A TLS target
requires certificate verification and a nonempty `FOUNDER_PROVISION_PASSWORD`
supplied through the operator's secret mechanism. A Unix target requires an
absolute socket directory and does not enable TCP. The explicit `loopback`
transport permits unencrypted TCP only for `127.0.0.1:5433` and database
`jambo_finance_development`, with a nonempty dedicated operator password. It is
for the separately authorized local synthetic browser fixture; remote hosts,
`localhost`, alternate ports and database names are rejected. Unix peer policy
and remote TLS requirements stay unchanged. The tool reads no application
environment file or DATABASE_URL. A password-provider function prevents pg from
falling back to PGPASSWORD, PGPASSFILE or the default password file. Never put a
password in the manifest, command arguments, source, receipts or this chat.

TLS evidence comes from the actual connected `pg` TLS socket: encryption,
certificate authorization and hostname validation must all pass. Backend
`pg_stat_ssl` is diagnostic for TLS targets because a managed proxy may terminate
the client-facing TLS connection. This behavior is tested with a disposable local
TLS proxy and plaintext backend, not established by a real Neon connection.
The separate [Neon preflight](preflight-neon-founders.md) validates reviewed
deployment inputs without granting permissions.

The release operator must pin the expected schema/history before approval.
`inspectProvisioningTarget(connectedClient)` provides read-only metadata for that
review: the fingerprint of public.user, public.staff_access, public.audit_event
and drizzle.__drizzle_migrations, plus ordered history hash/time pairs. It includes
their columns/defaults/owners/checks/indexes and noninternal trigger definitions/
function source, and rejects unexpected RLS or relation kinds. It does **not**
fingerprint every application table or certify the database's entire security
configuration. Inspecting current values is not approval to trust them.

## Why preview and apply are separate

Preview opens a repeatable-read, database-enforced READ ONLY transaction. It checks
the exact connection/database/login role, restricted role attributes, table/schema
ownership, fingerprint and migration history before inspecting account/staff/audit
state. It takes no row/advisory locks and writes no audit or permission records.
Its `ready` result describes that snapshot, not a reserved right to apply later.

Apply independently repeats these checks in a new transaction. One stable
transaction advisory lock (`jambo-finance.support-founder-bootstrap.v1`) serializes
all cooperating bootstrap tools. It then locks **all sorted Auth users first**
with `FOR NO KEY UPDATE`,
then sorted staff records, and checks the target/state again. Other privileged
founder-management tools must follow the same serialization protocol; the web role
must not have management-write privileges.

Acquiring the stronger user lock upfront serializes an absent-staff-to-staff
promotion against a case transaction's user `FOR SHARE` policy check. It uses the
existing narrow `UPDATE(updated_at)` lock privilege and changes no Auth timestamp;
no later shared-to-exclusive lock upgrade is needed.

Both approved accounts must exist with verified email. First-time provisioning
requires no selected-user staff rows, no current managers (including suspended
managers), and no historical bootstrap events or reused request ID. Existing
ordinary staff outside the pair do not acquire privileges from this command.

The new rows are active handlers/managers at eligibility revision1. Each receives
a typed `staff.bootstrap` audit in the same transaction. Bootstrap actor/session
fields are null because the separate operator approval is the authority; no fake
interactive session is recorded. A failed second insert/audit rolls back both
people. Target/schema/history checks run again before commit. Success is returned
only after PostgreSQL acknowledges commit.

An exact completed request/pair/audit/current-state retry returns
`already_provisioned` without another write. Changed pair/request, partial history,
an extra manager/bootstrap event or later altered eligibility fails closed. The
tool never reactivates, promotes an existing row, resets revisions, or repairs
ambiguous state. A lost commit response is reported as unconfirmed; investigate
and retry the **same** approved request rather than inventing a new UUID.

The exported core expects an **idle, dedicated connected pg.Client**, not a Pool
or a client already in another transaction. The CLI always creates its own client.

## Restricted credentials

Preview works with SELECT-only access to required columns/tables and schema USAGE.
Apply uses a separate non-owner, non-superuser LOGIN role with:

- Auth user SELECT(id,email_verified) and narrowly UPDATE(updated_at) for row locks.
- staff_access SELECT, INSERT(user_id,status,can_handle_support,can_manage_support,
  revision), and narrowly UPDATE(updated_at) for row locks.
- audit_event SELECT and INSERT(actor_kind,subject_user_id,action,request_id,
  revision,staff_status,can_handle_support,can_manage_support).
- Read-only migration-history access and required schema USAGE.

PostgreSQL requires UPDATE privilege on at least one column even for the shared
Auth-user row lock. The tool does not actually update either timestamp. It rejects
credential/factor/staff-capability UPDATE rights, Auth/history writes, retained-
audit mutation rights and obvious ownership/role-attribute hazards. These checks
supplement the release operator's review of effective role memberships, grants,
functions and deployment configuration; they are not an exhaustive privilege audit.
No role or GRANT is installed automatically by the tool.

## Synthetic checks

```sh
pnpm exec node --test tests/database/founder-provisioning.test.mjs
```

Tests use a fresh private socket-only cluster, synthetic opaque account IDs,
dedicated fixture LOGIN roles and stub history. They do not read private app
environment files or execute migration scripts. Permission writes and GRANTs in
the test run exist only inside that disposable cluster. Real target preparation,
actual migration-chain rehearsal, TLS/provider acceptance and Auth's remaining
MFA/idle/recovery/rotation/browser gates remain separate work.
