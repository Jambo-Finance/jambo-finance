# Read-only Neon founder preparation

This operator tool validates reviewed deployment inputs before real founder
onboarding. It creates no accounts, migrations, roles, grants or provider resources.
There is no apply mode. It uses existing `pg` and is never imported by a route.

From `apps/web`:

```sh
pnpm exec node scripts/preflight-neon-founders.mjs --help
pnpm exec node scripts/preflight-neon-founders.mjs --plan /private/reviewed/neon-plan.json
pnpm exec node scripts/preflight-neon-founders.mjs --plan /private/reviewed/neon-plan.json --connect
```

No arguments show help. With a plan, the default validates files and release
history **offline**. Only explicit `--connect` opens a connection and runs
database-enforced read-only inspections. A read-only Neon connection can still
wake compute and consume its allowance. The November7 read-only inventory has
selected an existing development project with PostgreSQL18.6; its bootstrap role
is not an application runtime. The separately authorized November8 release has
installed the reviewed migrations/restricted roles and passed native synthetic
acceptance. Its branch is now `development`. This tool still performs no migration
or founder grant. Follow the [staged cutover plan](neon-cutover.md); the running
app's connection switch and real founder onboarding remain separate.

## Reviewed inputs

The plan and portable schema file must be owned regular files, not symlinks,
with no group/other permissions (normally `0600`). Limits are64KiB and512KiB,
respectively. Unknown fields fail closed. This incomplete template is deliberately
not a valid approved plan:

```json
{
  "version": 1,
  "mapping": {
    "projectId": "reviewed-project-id",
    "branchId": "br-reviewed-branch",
    "region": "aws-us-east-2",
    "endpointId": "ep-reviewed-endpoint"
  },
  "target": {
    "host": "ep-reviewed-endpoint.us-east-2.aws.neon.tech",
    "port": 5432,
    "database": "jambo_finance"
  },
  "roles": {
    "operator": "jambo_founder_operator",
    "runtime": "jambo_web",
    "migration": "jambo_migration_owner"
  },
  "postgresMajor": 18,
  "schema": {
    "path": "/private/reviewed/portable-schema.json",
    "sha256": "replace-with-reviewed-file-SHA256",
    "owners": { "public.user": "jambo_migration_owner" }
  },
  "history": [
    { "hash": "replace-with-reviewed-migration-SHA256", "createdAt": "reviewed-timestamp" }
  ],
  "runtimePrivilegesSha256": "replace-with-reviewed-effective-privileges-SHA256"
}
```

The operator must verify project/branch/region/compute mapping in the Neon console
or separately reviewed provider metadata. SQL does not prove that mapping. Exact
endpoint, region suffix and direct hostname must agree; pooler hosts, embedded
addressing, aliases and alternate ports are rejected. Optional `c-N` routing labels
are accepted and still pinned exactly. The three roles must be distinct.

The schema file is `{version:1,tables:[...]}`. Each table records schema/name,
kind/RLS settings, ordered column type/null/default/identity/generated facts,
validated constraints, valid/ready indexes and noninternal triggers with function
source. OIDs, owners and ACLs are excluded from that portable shape. Every owner
is pinned separately in the plan; the owners map must match the full composition.
Unexpected tables, views, partitions, RLS and invalid objects fail closed.

Build the baseline through a reviewed migration rehearsal and Auth's approved
runtime privilege profile, then review and pin its exact bytes. Exported
`readPortableNeonSchema(client)` and `readNeonEffectivePrivileges(client,role,major)`
collect fixture metadata on a caller-owned dedicated connection. Use
transaction-local `search_path=pg_catalog`, as the preflight does. Runtime privilege
hashing is SHA256 of `JSON.stringify(profile)` in collector order, covering effective
column/table, schema and sequence permissions. **A fresh remote snapshot is not
automatically approved.** There is no snapshot-to-plan CLI or automatic approval.

Expected history must match both the current repository journal's SQL
hashes/timestamps and the database. The current source composition includes
`0008_session_access_policy` and fifteen public application tables, including
`sign_in_policy`; the migration-history table remains separate in `drizzle`.
Counts are not hardcoded. The reviewed schema/owner/privilege/history inputs must
include this release before connection inspection can pass. This describes the
source and disposable rehearsal, not an existing-owner or Neon database migration.
Do not copy broad fixture Auth CRUD grants into a real profile.

## Connection and checks

Supply `NEON_FOUNDER_PREFLIGHT_PASSWORD` through the operator's private secret
mechanism before `--connect`. There is no application env-file, `DATABASE_URL`,
pgpass or `PGPASSWORD` credential fallback. Connection identity comes from the
plan and the dedicated password-provider function. Passwords never enter arguments,
output or the plan. Errors expose bounded codes rather than raw driver details.

The actual `pg.Client` must match the direct target. Its real TLS socket must be
encrypted, certificate-authorized and valid for that hostname, with
`rejectUnauthorized:true`. Channel binding is enabled when offered; this does not
claim a URL parameter enforces it. Backend `pg_stat_ssl` is diagnostic because a
managed proxy can terminate the external TLS hop. The existing founder provisioner
reuses the same socket proof.

Dedicated repeatable-read READ ONLY transactions, local search path and bounded
statement time protect the inspections. They verify:

- Database/current/login role, PostgreSQL major, schema, owners and history.
- Operator/runtime attributes, ownership/CREATE privileges and unexpected role
  memberships, including inherited administrators.
- PUBLIC relation/column access, schema CREATE, explicit PUBLIC default table/
  sequence grants and unreviewed application security-definer functions.
- The narrow founder-operator profile across all application columns/sequences,
  including grant options, and the separately reviewed runtime privilege hash.

The existing provisioner's four-relation/history inspection runs afterward in a
separate read-only snapshot. Its fingerprint is evidence for later review, not a
reserved or automatically approved bootstrap manifest. These checks are bounded,
not an exhaustive function/extension/provider/future-grant security audit. Default
Neon administrative credentials must not be runtime or founder-operator credentials;
use selectively granted SQL roles. [Neon roles](https://neon.com/docs/manage/roles),
[Neon pooling](https://neon.com/docs/connect/connection-pooling),
[node-postgres TLS](https://node-postgres.com/features/ssl).

## After preparation

A pass grants nothing and evaluates no founder account or MFA state. After Auth,
mail and exposure gates pass, both founders complete actual signup, verified email
and required factor/recovery setup. The operator reviews their stable account IDs
and uses the existing [founder provisioner](provision-founders.md), preview first;
real apply requires that environment's provisioning authorization. It grants support
handling/management only. Auth resource checks still own current session, idle,
recovery and factor assurance. Document/preparation/export/signing remain separate.

## Disposable verification

```sh
pnpm exec node --test tests/database/neon-founder-preflight.test.mjs
```

Tests apply the current saved migration chain in a private socket-only PostgreSQL
fixture behind a locally generated certificate-verified TLS proxy. Coverage includes
plaintext-backend TLS, certificate/hostname failures, offline/private-file behavior,
role/ACL/owner/history/schema/RLS/trigger drift, composition additions and controlled
promotion locking. Temporary CA/key files, sockets and database are removed.
Tests read no private application configuration and contact no existing database,
Neon or mail provider. Local evidence does not establish real Neon permissions,
provider acceptance, live mail or production readiness.
