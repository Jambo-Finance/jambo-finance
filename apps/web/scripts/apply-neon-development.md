# Neon development database operations

Use these operator tools to inspect the selected development database, review
a release and prepare support-founder access. Application startup runs none of
these tools. For local code changes start with the
[disposable database suites](../tests/database/README.md).

## Inspect without writes

Run from `apps/web` with the repository's pinned Node and pnpm.

```sh
pnpm exec node scripts/check-neon.mjs --help
pnpm exec node scripts/preflight-neon-founders.mjs --plan /private/reviewed/neon-plan.json
```

The preflight validates the private plan and schema files offline by default.
Its reviewed inputs pin the provider project, branch, direct endpoint, database,
PostgreSQL major, three distinct roles, portable schema and owners, exact
migration hashes and effective runtime ACL. Use a known-good rehearsal to
prepare this baseline and compare provider metadata separately. An observed
target snapshot does not approve itself.

Running `check-neon.mjs` without arguments connects with TLS using the root's
private env/context files. It checks login and relation metadata and can wake
compute. `connection: "PASS"` establishes the connection, while
`applicationReady: false` remains intentional. The full preflight with
`--connect` uses verified direct TLS and its separately supplied
`NEON_FOUNDER_PREFLIGHT_PASSWORD` to compare schema, owners, roles, effective
privileges and history in bounded read-only transactions. Keep private inputs
owner-only and credentials out of arguments and output.

## Plan an existing target release

1. Freeze the exact source, journal and intended target. Verify recovery for
   retained data before applying DDL.
2. Use the reviewed direct migrator connection, the saved numbered SQL and the
   [migration guide](../migrations/README.md). Recheck history, ownership,
   grants and a no-op rerun. Keep the migration login outside the app.
3. Review the [restricted runtime profile](neon-runtime-profile.md) and any
   feature-specific supplements. Check effective rights, including PUBLIC,
   inherited and default grants. New column grants cannot narrow broader rights.
4. Run the reviewed read-only preflight and approved synthetic acceptance.
   Qualify readiness, app connection changes, founder grants and route
   exposure independently. A production data cutover needs separate approval.
5. Use the restricted pooled runtime login. Keep locks, savepoints and local
   settings inside their transaction. On an uncertain write, reconcile the same
   operation key before retrying. Before switching settings, plan how to retain
   or reconcile writes made after the switch.

### Initial release tool

`apply-neon-development.mjs` prepared the one-time release for a pinned,
empty target with fresh role names. It defaults to help or, with complete
reviewed arguments, a connected read-only preview. `--apply` is a separate
operator write. The historical initial release is complete. Use the existing
target procedure above for subsequent migrations.

The initial release wrote generated role passwords once to an ignored,
owner-only file. It applied the saved chain directly as the migrator and enabled
restricted logins after grants. A later fault triggers a best-effort login
disable when the role-creation checkpoint is known. Inspect the stage and
private checkpoint after a failure. Drizzle setup can leave its schema or
journal, and an unconfirmed role transaction can require inspection. Blind
retry or destructive rollback can lose the only recovery state.

## Founder provisioning

Existing verified Auth accounts qualify only after the owner's onboarding
approval and the applicable Auth, mail and exposure checks. The dedicated role
and target-bound manifest are separate from app settings.

```sh
pnpm exec node scripts/provision-founders.mjs --help
pnpm exec node scripts/provision-founders.mjs --manifest /private/reviewed/founders.json
```

The second command is a read-only preview. The manifest schema is enforced by
[`validateManifest`](provision-founders.mjs). It requires a UUIDv4 request ID, a
reviewed target with schema fingerprint and migration history, and one of these
initial-only shapes.

| Version | Required account fields |
| --- | --- |
| `1` | `founderUserIds` with exactly two distinct existing Auth user IDs |
| `2` | `stage: "single-initial"` and one `founderUserId` |

Use an owner-only regular manifest (at most 32 KiB). A verified TLS connection
uses a dedicated `FOUNDER_PROVISION_PASSWORD` from the private operator secret
mechanism. The manifest contains no password. Its fingerprint covers the four
founder-related relations, so use the full preflight for broader acceptance.

`--apply` requires separate authorization for the selected accounts. It
rechecks the target and history, locks the named users before staff rows and
commits support handling, management and attributable audit together. An
exact completed request returns `already_provisioned`. Different or ambiguous
state stops. Retain the approved request UUID on an uncertain commit. V2
reports a separate deterministic audit UUID. Neither version adds to an
existing bootstrap. Preparation, document access, export and signing have
their own controls.

## Synthetic acceptance

The [connected Neon driver](../tests/database/neon-development-flow.mjs)
defaults to help and needs separate connectivity and write approval. It
requires an empty, pinned development baseline and private reviewed paths.

```sh
pnpm exec node tests/database/neon-development-flow.mjs --help
```

The explicit `--run-synthetic` run requires `--plan` and `--secrets`. It
exercises native Auth, restricted founder setup, pooled Case transactions and
savepoints, exact retry, revocation and denied writes. The optional
`--use-local-app-database` checks the unmodified configured application
adapter and requires the authorized connection switch first. Both modes
capture email, serialize cooperating runs and record a private ownership
manifest. Cleanup removes only owned synthetic rows and rechecks the empty
baseline and full preflight. Keep the manifest if cleanup stops for recovery.
This run cannot establish full browser, hardware, live mail or production
acceptance.

### Named local checks

From the repository root, use the installed PostgreSQL tools and prerequisites
in the [database test guide](../tests/database/README.md).

```sh
pnpm test founders preflight
pnpm test founders provisioning
pnpm test neon-release
pnpm test migrations chain
pnpm test runtime-profile effective-grants
pnpm test runtime-profile restricted-auth
pnpm test synthetic-browser database
pnpm test cases conversation-facade
```

Expect passes against synthetic fixtures. Use PostgreSQL 18 for the dedicated
baseline check. Local results cover test behavior, not the selected Neon target.

If you have the private reference pack, see the
[initial release and recovery record](../../../docs/output/neon-development-cutover-2026-11-08/checkpoint.md)
for the target, historical commands and observed results. Use the
[execution board](../../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board)
for the current selection and holds.
