# Reviewed Neon cutover sequence — not an apply command

**November8 development execution:** The owner authorized and completed the
initial development release using [the preview-first release tool](apply-neon-development.md).
All0000–0008 migrations and three restricted service roles are installed. The
full schema/history/ownership/ACL preflight, verified TLS1.3 pooler, interactive
transactions/savepoints and fourteen actual native Auth/case acceptance checkpoints
passed. Five synthetic users and their records were removed; all fifteen app
tables are empty again. The owner also renamed the branch to `development`,
preserving its ID/endpoint/database/roles. The running app's connection setting,
real founder access and production route exposure remain unchanged. The Auth
chat owns the separately requested read-only app-connection review and mode choice.

This plan prepares the existing `jambo-finance-development` project for the next
owner-authorized application step. The document itself does not change Neon, credentials, application
environment files, Auth routes, migrations or real staff permissions. The application connection at that recorded checkpoint used the existing local
database. Consult the live execution board for later connection evidence; this
runbook does not inspect private current settings. Keep self-hosted Better Auth;
do not enable managed Neon Auth or split Auth and cases into different databases.

The last read-only target inventory observed PostgreSQL18.6, Ohio
(`aws-us-east-2`), project `lucky-mud-36999140`, branch `development`
(`br-muddy-poetry-bdig5pqy`), database `neondb`. The project name identifies it as
development. The owner renamed the original `production` branch on November8;
the same branch ID, endpoint, database and roles were retained.
The bootstrap login is `neondb_owner` and is too privileged for the application.
That earlier pre-release inventory observed no application relations; the recorded
release above supersedes that emptiness observation. Re-inspect before any new
change; do not reuse an empty-target plan against populated data.

## What this rehearsal establishes

Use the maintained tests and the owner-local
`docs/output/neon-pg18-rehearsal-2026-11-07/` receipt for the actual result.
The rehearsal uses official PostgreSQL18.6 in private socket-only temporary
clusters. It applies the saved0000–0008 chain with a distinct migration owner,
compares journal hashes/timestamps and current source shape, tests populated0008
upgrade behavior, and reruns migrations to check that nothing changes.

A fresh restricted runtime role receives the exact candidate grants in
[neon-runtime-profile.mjs](neon-runtime-profile.mjs), without earlier broad grants.
Native Auth, case services and real lock waits test the role's useful and denied
operations. Ordinary case tests include synthetic factor-proof fixtures; the
separate native suite exercises the actual pinned Better Auth handlers, captured
verification mail and software WebAuthn signatures. Neither is a hardware-passkey
or live-email test. No package, Auth source or SQL migration is changed here.

Local PostgreSQL is not Neon: the minimal local build has no TLS/ICU, runs no
PgBouncer and does not suspend. It proves neither remote transport/security nor
Neon pooling, cold-start latency, provider ACL behavior or production capacity.

## Recorded stages and remaining steps

Steps1–6 below describe the now-completed initial development release. Step7 has
the bounded synthetic acceptance above; it does not establish cold-resume, actual
network-fault/uncertain-COMMIT, load/memory, hardware or public-browser acceptance.
Steps8–9 remain separate and must not be inferred from the database release.

1. **Freeze the release and target.** Reconfirm project/branch/compute/database,
   PostgreSQL major, current migration journal and source hashes. Review the
   existing Auth gates and the scoped enabled endpoints. Keep routes closed.
   Decide which environment this database serves; a later production project
   should have its own credentials, data and release acceptance.
2. **Prepare recovery before DDL.** Record the current empty/populated state;
   review the available restore window and take a verified logical backup if
   data exists. Rehearse restore or use an explicitly authorized isolated Neon
   branch. Neither a restore point nor a backup has been created by this plan.
3. **Create distinct SQL roles after authorization.** Proposed names are
   `jambo_migration_owner`, `jambo_web` and `jambo_founder_operator`.
   Use SQL-created roles with reviewed attributes and no administrator
   memberships, rather than assuming provider-created roles are restricted.
   Give only the migrator the ownership/DDL needed for the reviewed migration
   and journal. Neither runtime nor founder operator owns application objects.
   Keep bootstrap/migration/operator credentials outside the normal app process.
4. **Apply the reviewed migration chain through a direct connection.** Use the
   existing `drizzle-migration.config.ts` and `MIGRATION_DATABASE_URL`, privately
   supplied for the migrator. Do not use schema push, regenerate old migrations,
   copy current-schema DDL over migration history or run it as the runtime.
   Inspect all15 tables, nine journal rows, owners, constraints and indexes;
   verify the rerun is a no-op. Apply no real founder grants yet.
5. **Install and inspect the explicit ACLs.** Review SQL for a fresh runtime role
   from the pure profile renderer. It executes nothing. Add the selected
   database CONNECT grant and public USAGE; restrict database/schema CREATE,
   PUBLIC/default privileges, inherited membership, grant options, ownership,
   sequences and security-definer functions. TEMP is unnecessary: inventory
   its effective PUBLIC grant and review the impact before any revoke.
   Column grants are additive; they cannot narrow an earlier table-wide or
   inherited UPDATE. The default profile excludes factor cancellation, password
   changes, user/account/key deletion and staff promotion.
6. **Build reviewed preflight inputs.** From a known-good rehearsal, export the
   portable schema, owners, migration history and effective privilege baseline.
   Review and pin those bytes in a private0600 plan with PostgreSQL major18 and
   the exact target/roles. Then run the existing
   [read-only preflight](preflight-neon-founders.md). Do not approve a remote
   snapshot merely because it matches itself. The portable schema/effective ACL
   collectors omit role names, ownership, OIDs and database names, so those
   hashes are portable when physical schema and effective rights match. The
   plan's separate owners map must identify the actual release migrator.
7. **Test remote runtime behavior while exposure stays closed.** With synthetic
   accounts and separate test transport, prove actual pg/Drizzle transactions,
   nested savepoint rollback, lock/revocation ordering, exact retry and current
   Auth flows on the intended pooled runtime endpoint. Migrations, dumps and
   operator work retain direct connections. Check TLS certificate/hostname,
   pool exhaustion, suspension/resume and failed/uncertain COMMIT handling.
   A timeout must not create a fresh duplicate operation: reconcile the same
   idempotency key. Do not automatically replay whole Auth transactions.
8. **Switch private runtime configuration only after acceptance.** Replace the
   intended environment's runtime URL with the restricted login, keep the
   migrator URL out of the web process, restart/drain its pool and repeat the
   controlled application flow. Preserve the old local settings for rollback.
   A configuration rollback must not discard writes made after cutover; reconcile
   them or hold writes during a failed switch. This is not an instruction to
   change the current `.env.development.local` now.
9. **Onboard real founders separately.** Use native signup, verified email and
   approved factors, then review two stable account IDs with the existing
   preview-first founder provisioner. Company email or Lark membership grants
   no authority. Case support grants remain separate from preparation, document
   custody, original exports and Form8879 signing. Expose routes only after
   their separate acceptance gates pass.

## Connection choices and remaining gates

The November7 rehearsal also exported private owner-local
`portable-schema.json`, `effective-runtime-privileges.json` and
`proposed-neon-plan.json` under the receipt directory. The existing preflight's
offline file/history validation passed. That plan proposes the three role names
above and targets the previously inspected development branch. It is not a remote
snapshot, an executed role/migration plan or deployment approval. Reconfirm target
mapping, release hashes and owner selections before using `--connect` or applying
anything. No credentials are stored in those exports.

Keep `pg` plus Drizzle. Our long-running Next.js server already has an interactive
transaction driver; no serverless HTTP driver or new auth service is needed.
Neon's pooler uses transaction pooling: do not depend on a persistent backend
between transactions or session-level `SET`, temporary tables or advisory locks.
Locks, local settings and savepoints must remain on the caller's transaction.
Start with the existing bounded application pool; measure concurrent web/worker
connections and memory before changing its size.

The rehearsal covers the November 8 database release. Capacity, the delivery
estimate, current ZeptoMail inbox and feedback acceptance, Lark reply import,
attachments and document/signing workflows each need their own evidence. The
current mail guidance covers ZeptoMail outbound, Lark human replies and the
separately authorized domain writes for future import.
[Current mail guidance](../../../docs/architecture/ARCHITECTURE.md#61-support-and-attachment-direction).

References checked November7,2026:
[Neon SQL roles](https://neon.com/docs/manage/roles),
[pooling/direct connections](https://neon.com/docs/connect/connection-pooling),
[PostgreSQL18 row-lock privileges](https://www.postgresql.org/docs/18/sql-select.html).

## Reproduce locally

No command here connects to Neon. Supply existing PostgreSQL18 tools explicitly;
the fixtures never install tools or accept a database URL. From the project root:

```sh
TAX_FILING_CASE_SCHEMA_POSTGRES_BIN=/absolute/path/to/postgresql18/bin \
  pnpm --filter @jambo-finance/web exec node --test --test-concurrency=1 \
  tests/database/neon-runtime-profile.test.mjs \
  tests/database/migration-chain.test.mjs \
  tests/database/disposable-case-browser.test.mjs \
  tests/authentication/restricted-runtime-profile.test.mjs

TAX_FILING_CASE_SCHEMA_POSTGRES_BIN=/absolute/path/to/postgresql18/bin \
  pnpm --filter @jambo-finance/web exec node --test --test-concurrency=1 \
  --test-name-pattern='Conversation facade' tests/database/tax-filing-case-services.test.mjs
```

The dedicated18 baseline test fails if the actual server is another major.
Each fixture stops its own server and verifies/removes its own temporary files.
Owner-local receipts retain the exact version, source checksum, commands,
counts, limitations and cleanup evidence; they are not deployment manifests.
