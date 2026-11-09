# Read-only Neon connection check

From `apps/web`:

```sh
pnpm exec node scripts/check-neon.mjs --help
pnpm exec node scripts/check-neon.mjs
```

The second command connects to Neon. It reads only the repository root's ignored
`.env.local` and `.neon` context; it does not change application environment files.
The private env file must be an owned regular file, not a symlink, with no
group/other permissions (normally0600). Keep its values out of logs, screenshots
and commits.

The checker requires context/env branch parity, a branch ID, matching direct/pooled
PostgreSQL URLs for the same database/login/password and a Neon hostname on port
5432. Host/socket/authentication/TLS overrides in URL query parameters are rejected.
The direct URL is used with structured `pg` options, an explicit password function
and verified certificate/hostname TLS. There is no environment or pgpass password
fallback. No `@neon/env`, new dependency, application pool or Auth runtime is needed.

One dedicated `pg.Client` uses read-only startup policy and a READ ONLY transaction.
Drizzle executes only current database/login/version/role facts and relation-name
metadata for `public`, `drizzle` and `neon_auth`. It reads no account, credential,
message, tax or migration-history rows, and performs no migration, GRANT, account
creation or email operation. Output contains safe target/context metadata, an
administrator-role flag and missing application-table names; errors contain fixed
phase codes rather than raw driver details. A connection can wake Neon compute.

Exit0 and `connection: "PASS"` establish the tested TLS/login/metadata path. They
do not certify Jambo's schema or grants: `applicationReady` remains false, including
when all fifteen expected names exist. Full schema/history/ownership/runtime-grant
acceptance belongs to the separate [preflight](preflight-neon-founders.md).

The first live root-run probe observed PostgreSQL18.6, `neondb_owner` with
administrative capabilities and no application relations. That owner credential
is suitable here only for the explicitly read-only operator check; never copy it
into normal Jambo runtime settings. At that dated probe the local Auth environment was separate and Auth routes
were closed. Current configured-instance source/deployment status belongs to the
execution board; framework production mode is not a permanent closure policy. A new checker run reports
actual metadata rather than assuming those earlier observations still hold.

The separately authorized November8 development release has since installed
0000–0008 and the three restricted service roles, passed full preflight and remote
synthetic Auth/case acceptance, and renamed the same branch to `development`.
Root `.neon`/`NEON_BRANCH` labels were updated without changing URLs; the active
web environment remains separate. This limited checker intentionally still
reports `applicationReady:false`; use the reviewed full preflight and
[release receipts](apply-neon-development.md) for schema/role/flow acceptance.
