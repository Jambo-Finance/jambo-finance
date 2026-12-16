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

## Production cutover handoff

Use this handoff when the customer journey and operator steps have passed on
the chosen release source. A production build can still use development
data. Select the data target, Auth policy and application features explicitly.
The current Better Auth adapter and Case service use the application's
`DATABASE_URL`. A move to a separate Auth database or a new identity provider
would need its own integration and evidence.

### Prepare before owner action

1. Pin the exact Web and worker release, migration journal, effective roles,
   required queues and settings. Include the selected private document and
   return storage. Verify on disposable, fictional data that the release can
   create the schema, run with the restricted roles and process both document
   and notification jobs. Keep the reviewed migrator on a direct connection
   and the app on its restricted pooled connection. Use the
   [migration guide](../migrations/README.md) and
   [runtime profile](neon-runtime-profile.md).
   Before opening checked uploads on Linux, use the existing Web checker’s
   `intake-document-pair` mode with the two credential-free JSON settings
   `JAMBO_INTAKE_DOCUMENT_DEPLOYMENT` on Web and
   `JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT` on the document worker.
   It checks the common processor profile hash, matching
   private store and separate workload roles. Complete the
   [native scanner check](#native-scanner-check) before opening uploads.
   The optional `documents` profile in the existing Web Compose file runs
   one document worker from the existing scanner image. It opens no public
   port and uses a separate private settings file. Keep the profile off
   until the exact image, current signed definitions, selected S3 and KMS
   access, and both restricted document database logins are verified.
   Web and the worker use `/var/lib/jambo-finance-intake` for private upload
   and preview metadata. The worker's temporary scratch is mounted separately.
   Stage the exact checked profile, definitions and verification receipt in the
   shared read-only scanner volume. Use the same profile hash on Web and the
   worker. Set `JAMBO_DOCUMENT_WAKE_SOCKET_PATH=/run/jambo-finance-document/worker.sock`
   on Web when enabling uploads. Compose sets the worker side to the same
   private socket.
   Web saves the receipt and the scan job together, then signals the worker
   after responding. A status read for a still-pending file can signal again
   at most once every five seconds per Web process. The worker also sweeps at
   startup and every two minutes while idle, before the queued file's
   five-minute deadline. This fallback can keep the selected database awake
   while the document service is enabled. Mail uses a separate socket.
   Keep this first version on the supervised TypeScript worker and its
   existing durable PostgreSQL jobs. Neon suspends after five idle minutes,
   and its pooled connection does not support `LISTEN`/`NOTIFY`. If measured
   idle compute justifies another service, consider SQS carrying an opaque
   wake signal to the same worker. Confirm how a missed publication recovers
   before removing the database sweep. An S3 object-created event can precede
   the saved application receipt and may arrive twice. Only a current database
   job can authorize a scan.
   [Neon suspension](https://neon.com/docs/introduction/scale-to-zero) ·
   [Neon pooling](https://neon.com/docs/connect/connection-pooling) ·
   [S3 event delivery](https://docs.aws.amazon.com/AmazonS3/latest/userguide/EventNotifications.html)
   `pnpm test ci-runtime intake-document-wake` checks the new configuration.
   The [release helper](../../../infrastructure/deploy.sh) snapshots the optional
   scanner alongside Web and Mail. The owner stages two protected files beside
   `web.env`, both root-owned and mode 600 in the mode 700 runtime directory.
   `document-worker-image.env` selects `DOCUMENT_WORKER_IMAGE` by registry digest
   and `DOCUMENT_PROFILE_VOLUME=jambo-finance-scanner-<profile SHA-256>`.
   `document-worker.env` contains the worker profile above, `DATABASE_URL`
   for `jambo_document_queue` and `DOCUMENT_PROCESSOR_DATABASE_URL` for
   `jambo_document_processor`. Keep the versioned volumes immutable and stage
   current signed definitions for both activation and recovery. The scanner
   image must carry the reviewed source and revision labels. Its publication
   and separate short-lived AWS identities for Web and scanner are still open.
   The opt-in `pnpm test ci-runtime document-worker-release` uses simulated
   Docker operations and queue observations. Expect wrong targets, stale
   queue status, missing volumes and unsafe removal to stop the release.
   The [Worker checks](../../worker/README.md#optional-case-document-processing)
   cover a private socket, definition expiry and the read-only queue check.
2. Demonstrate a new fictional customer's signup, email verification,
   sign-in and recovery under release settings, then the protected case and
   the current approved return. Check that development accounts, sessions,
   secrets, signup exceptions, test origins and capture transports are excluded
   from the production configuration. Record how authorized Staff and founder
   accounts will be verified and granted access.
   The Web-only `JAMBO_CUSTOMER_RELEASE_TARGET` records the canonical Auth
   origin, database host, port, name and runtime role. It holds no password.
   Its match against a verified-TLS `DATABASE_URL` is checked by both signup
   and the release preflight. With a matching target, leaving the Web-only
   `JAMBO_CUSTOMER_REGISTRATION_ENABLED` unset or setting it to `false`
   holds all new signup while keeping existing account access available.
   Without a target the development signup list still applies. Only a
   matching target accepts `true`. The local offline checks
   `pnpm test ci-runtime customer-release-target` and
   `pnpm test ci-runtime registration-hold` use fictional settings and saved
   releases. Expect an older image that cannot confirm the registration state
   to fail before startup. Verify the selected target and effective
   permissions separately with the read-only workflow.
   Ordinary Review, Send and Staff pickup also need guided Intake, the paired
   scanner and the Web-only `JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID`.
   Use the current approved record in the selected database. The checker
   verifies its active dates, revision, fingerprint and restricted 0047
   access. Case rechecks the actual rule, consents, identity and assignment.
   For quotes, Web accepts `JAMBO_PREPARATION_QUOTE_DEPLOYMENT` as one JSON
   object with `approvalId`, `founderUserId`, `termsId`, `termsText` and
   `termsSha256` (lowercase SHA-256 of the exact UTF-8 text). Use the same
   approval ID and a designated founder. Check completeness, quote history
   and private file request permissions before Start. Staff proposes the case
   price. An independent founder approves and the named customer accepts.
   Leave these settings absent until those authorities are selected.
3. Verify each new document, signing, filing and fee handoff with the
   supported practice provider or a captured receipt. Record exactly what
   the live account must demonstrate, including public signup and inbox
   delivery, private object access, correct signer and filing version, provider
   settlement and staff handling of failures. Save the recovery point and
   rollback sequence with the reviewed release.

   Reviewed-return release uses `JAMBO_REVIEWED_RETURN_DEPLOYMENT` for the
   approved scopes and private versioned store. The private notice reader
   additionally requires the same `CASE_NOTICE_READER_SOCKET_PATH` on Web and
   Worker. The protected release uses
   `/run/jambo-finance-case-notice/reader.sock`. Web owns the writable
   directory. Worker mounts the same volume read-only. Leave both socket
   settings absent until the deployed policy and the exact release pair pass
   `pnpm test ci-runtime case-notice-reader` and the image smoke check.
   The independent Web switch `JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED=true`
   requires ordinary approval, matching sockets, private request permissions,
   and the queue and delivery schema. Off stops new requests. Each saved
   request still requires current recipient and case access. Verify any
   pending deliveries before removing a reader from a saved release.
   After the approval rehearsal and the release checks,
   the owner can enable the approval producer with the Web-only
   `JAMBO_REVIEW_READY_MAIL_ENABLED=true`. The existing preflight requires the
   installed notice schema and the Web role’s rights to record and queue the
   notice. Verify the chosen ZeptoMail Agent, sender, and bounce and complaint
   handling, then prove inbox delivery and the exact protected link.
   Use the approved office’s [payment provider handoff](../../../docs/JAMBO_MVP_LIVING_GUIDE.md#owner-proweb-eps-handoff)
   to select the firm-fee merchant and checkout origin. The owner chose to
   keep checkout closed until the provider supplies the link directly on
   authorized Open. Never copy invoice links into settings. A legacy case
   selection may identify ledger history only. An approved office profile
   can show the named payer's verified status without a payment link.
   The checkout panel and its detailed receipt stay unavailable while
   the provider is disconnected. Verify settlement, ACH returns and reversals
   separately. For the optional `officePreparationFee` profile the
   release check requires the installed 0043 and 0046 tables and scoped Web
   fee grants. Provision and verify the separate finance registrar before
   recording live evidence. [Runtime permissions](neon-runtime-profile.md)

### Native scanner check

Use a disposable Intel or AMD Linux runner on an x86‑64 host, with the exact
candidate checkout, a local Docker engine at `/var/run/docker.sock`, and
the repository's Node and pnpm versions. Use Linux 6.12 or later with Landlock
ABI 6 or later enabled and support for seccomp user notifications. The packaged
check verifies that isolation works under Docker's default restrictions. To
confirm the machine before preparing the image, run:

```sh
uname -smr
docker --host unix:///var/run/docker.sock info --format '{{.OSType}}/{{.Architecture}}'
```

The host must report Linux and `x86_64`. Docker must report `linux/x86_64` or
`linux/amd64`. A production server, customer data, and production credentials
are unnecessary for this check.

The release team supplies a clean copy of the candidate source and builds the
exact image from [`Dockerfile.document-worker`](../Dockerfile.document-worker).
Use the same image labels as Web. Set `org.opencontainers.image.source` to
`https://github.com/Jambo-Finance/jambo-finance` and
`org.opencontainers.image.revision` to the reviewed 40-character commit.
For deployment, record the published `ghcr.io/jambo-finance/document-worker@sha256:…`
digest separately from the local image ID used for the check.
Keep local runtime settings, credentials and customer files outside that copy.
For a local pnpm source, put the official `exe.linux-x64-12.18.0.tgz` at
`apps/web/scripts/exe.linux-x64-12.18.0.tgz` in the build checkout. Docker checks
the same pinned checksum for both sources. It downloads from npm only when
the archive is absent. A supplied archive with a different checksum stops the
build. Git ignores this local copy.
Case prepares the pinned Linux profile against the image's tools, loader,
libraries and isolation executable. Include the signed ClamAV definitions and
verification receipt. The publication and verification timestamps must both
be less than 24 hours old at the time of the check. Set the following in the
candidate checkout on the runner:

| Setting | Value |
| --- | --- |
| `JAMBO_NATIVE_SCANNER_IMAGE` | Local image ID beginning with `sha256:` |
| `JAMBO_NATIVE_SCANNER_PROFILE_DIR` | Canonical absolute directory containing `profile.json`, definitions and receipt |
| `JAMBO_NATIVE_SCANNER_PROFILE_SHA256` | SHA-256 of `profile.json` |

The directory mounts read-only at `/run/jambo-scanner-check`. Use this prefix
inside the profile for the definitions and receipt. The profile must be owned
by root or UID 1000, readable by the worker, and writable only by its owner.
Run `pnpm test ci-runtime document-scanner-linux`. Success is one offline pass:
the packaged isolation check works, a clean PDF and PNG produce checked
images, and the harmless antivirus test file is blocked. Save the check's
result line with the exact image and profile hashes.

### Owner switch and verification

The production move includes live document scanning and email. The owner
authorizes each activation. Changing the Neon connection grants no approval
to send mail, open uploads or register customers. Keep development isolated.

1. **Prepare the branch.** Confirm the production branch ID and endpoint,
   recovery point, approved migrations and effective grants. Keep test accounts,
   sessions, jobs and test transports out. Pause old producers, drain or
   reconcile pending documents and mail, and stop the old consumer for each
   queue before moving it. A running scanner blocks an ordinary change of
   database or storage. Plan that transition separately before switching.
2. **Verify the selected release privately.** Match Web and Auth, Mail,
   the document queue and processor to the intended branch under distinct
   restricted roles. Check enabled feedback and reference logins separately.
   Confirm `customerRegistrationHeld`. A signup hold still allows existing
   users and workers to act. Keep traffic and triggers controlled. Starting
   the mail worker can immediately send pending jobs.
3. **Verify scanning.** After the native check, confirm both workload identities,
   versioned S3, KMS and the private socket. With approval, follow one synthetic
   file from its exact saved version and encrypted bytes to automatic scanning
   and assigned preview. Verify missed-wake recovery, refusal of a superseded
   file and independent restore. Record image and profile hashes, definition
   expiry and the next refresh. Expired definitions make the worker unavailable.
   Queue health alone cannot establish file access or a successful scan.
   Stop writers before rollback. On first activation, queued, retrying,
   active or unreadable work blocks removal and retains the recovery record,
   even if the scanner stopped before the check.
4. **Verify delivery.** Confirm the ZeptoMail sender, feedback receiver,
   bounce and complaint handling, suppression and named reviewer. Authorize
   only controlled recipients for the first sends. Check an Auth message and
   a queued notice separately through inbox receipt, headers and the correct
   protected destination. Verify one active sender per queue, current recipient,
   retry and restart behavior. Reconcile uncertain sends before retrying.
   Enable only verified notice types. Keep live signing, payment and filing
   subject to separate approval.
5. **Open registration last.** Verify the normal proxied HTTPS routes and
   authorized access. Save sanitized results with the release. Only after
   owner approval and the live provider checks, set
   `JAMBO_CUSTOMER_REGISTRATION_ENABLED=true` on Web through the protected
   release process. Confirm `customerRegistrationOpen`. Automatic recovery
   refuses a saved release that would reopen registration after a hold.
   Preserve the recovery journal and verify the actual running state before
   choosing the next release. If verification fails, pause new admissions and jobs,
   preserve any records made since the switch and reconcile open operations
   before reverting settings. Keep additive migrations and retained records.
   Record the exact step and its outcome before retrying.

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

The [Neon release suite](../tests/database/neon-development-release.test.mjs)
includes the connected acceptance command. This command requires separate
connectivity and write approval, the reviewed empty development database,
and private input paths.

From `apps/web`, print the connected command and its options:

```sh
pnpm exec node tests/database/neon-development-release.test.mjs --help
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
