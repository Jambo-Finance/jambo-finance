# Initial development Neon release

`apply-neon-development.mjs` is a one-time operator tool for the reviewed empty
Jambo Finance development target. It is never imported by the application. No
arguments show help; complete arguments default to a read-only connected preview.
Only explicit `--apply` creates roles, runs the saved migrations and grants rights.
It creates no user accounts or real founder permissions, opens no route and does
not switch the running app's environment.

The exact project, organization, branch, endpoint, database, PostgreSQL major and
three role names are pinned. Provider metadata must identify the development
project and its `development` branch. The owner renamed the original `production`
branch on November8 without changing its ID, endpoint, data or roles. The private
reviewed plan pins portable schema, owners, nine migration hashes/timestamps and
effective runtime permissions. The tool requires fresh role names, no application
relations and no existing Drizzle schema. It refuses a populated target or an
already-applied release; it is not a general upgrade or automatic retry command.

The November8 release applied successfully. Before applying, the database was
empty. All0000–0008 migrations ran through the installed Drizzle migrator under
`jambo_migration_owner`; the full read-only preflight matched the reviewed schema,
owners, history and runtime ACL. A second migration run was a no-op. Runtime
database CREATE/TEMP and journal access were denied. No existing local database
or app environment was changed. Current target evidence is owner-local under
`docs/output/neon-development-cutover-2026-11-08/`; do not rerun initial apply.

## Credentials and invocation

The tool reads only the ignored root `.env.local` bootstrap credential and `.neon`
context. It rejects alternate database/host/login/TLS overrides, checks direct and
pooled URL parity, and uses structured `pg` connections with certificate/hostname
verification and channel binding when offered. Private inputs must be owned
regular files with no group/other permissions, read through `O_NOFOLLOW`.

Generated32-byte random role passwords are written once, with exclusive creation
and mode0600, to the fixed ignored root `.env.neon-development-roles.json`.
They never enter command arguments, stdout, the plan, test logs or Git. The file
contains credentials for all three service roles; normal application configuration
must receive only the runtime credential. Neither this file nor the bootstrap env
is automatically loaded into the web app.

From `apps/web`, the initial preview invocation was:

```sh
pnpm exec node scripts/apply-neon-development.mjs \
  --plan /absolute/private/path/proposed-neon-plan.json \
  --metadata /absolute/private/path/target-metadata.json \
  --secrets /absolute/project/root/.env.neon-development-roles.json
```

Adding `--apply` is a remote mutation and requires explicit owner authorization.
That authorization and execution have already occurred for the recorded initial
development release. Future migrations use the separately reviewed release plan
and migrator credential, rather than creating these roles again or using schema
push. The existing read-only founder preflight remains available for rechecking.

## Why the stages are separate

1. Review private inputs/history and prove the exact target over verified TLS.
   Preview uses a READ ONLY transaction and records initial database/schema ACLs.
2. Freeze exact journal/SQL bytes in an owned temporary directory; verify count,
   tag/order, hashes and times before the first remote write.
3. In one bootstrap transaction, recheck emptiness under a transaction advisory
   lock, restrict PUBLIC database privileges, and create fresh non-admin SQL
   roles. Only the migrator starts with LOGIN. Runtime/operator start NOLOGIN.
4. Connect directly as the migrator. The standard Drizzle migrator owns its own
   transaction, creates its journal, applies the saved chain, and reruns no-op.
   Do not put an outer `BEGIN` around it and claim the entire release is atomic.
5. Grant table/Drizzle-schema rights as the actual migration owner. Bootstrap
   grants public-schema USAGE and enables the two restricted logins afterward.
6. Run full read-only schema/history/ownership/role/ACL acceptance as the founder
   operator, check runtime CREATE/TEMP separately, and prove no users/staff/cases
   were created. This preflight grants no founder accounts.

The grants reuse `neon-runtime-profile.mjs`, not broad fixture CRUD. The optional
pending-factor cancellation grant stays off. Role identity/permissions are
separate from human staff eligibility, support assignments, documents and signing.

## Failure and recovery

Errors report only a stage, bounded code/SQLSTATE and whether restricted logins
were disabled. No raw query, token, password or driver message is printed.
After a confirmed role-creation checkpoint, a later failure attempts NOLOGIN on
runtime/operator and reports whether that succeeded. It never drops data, replays
an uncertain commit or retries apply automatically. Retain the private credentials
and inspect the exact remote checkpoint before proceeding.

Drizzle can leave its empty schema/journal if migration setup fails before its
transaction. An uncertain initial role-transaction COMMIT may require inspection;
runtime/operator were created NOLOGIN in that transaction. No automatic database
restore or destructive rollback is provided. The initial empty inventory and
provider retention metadata are evidence, not a tested Neon restore.

The [cutover sequence](neon-cutover.md) and [runtime profile](neon-runtime-profile.md)
own the wider boundaries. Pooled runtime and native Auth/case acceptance use a
separate opt-in synthetic test process, captured mail and exact cleanup. No real
founder bootstrap or running-app configuration switch follows automatically.
