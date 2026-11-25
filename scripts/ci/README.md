# CI builds, cache and deployment

The owner operates private VPS checks. Coding agents use public HTTPS routes and
owner-supplied Actions summaries/sanitized results; they must not connect directly
to the VPS, use its keys or run SSH polling. The existing GitHub Actions deployment
is approved automation, not permission for agent server access. See the root
[owner-controlled access policy](../../AGENTS.md#owner-controlled-vps-access).

The [workflow](../../.github/workflows/ci.yml) has three jobs:

1. **Validate** installs locked dependencies, checks lint/types and Compose, and tests
   runtime settings and saved-release recovery.
2. **Publish** builds web, Nginx and the mail worker. It tests web and Nginx
   together, both Nginx log channels, and the worker with its matching web
   image and disposable PostgreSQL. Then it pushes the tested images to private GHCR.
3. **Deploy** sends their immutable digests and source commit through restricted
   SSH to the existing VPS helper. Main pushes automatically run all three jobs.

Main images are built once, in Publish. Pull requests and manual branch checks
build and test all three in Validate, without registry credentials or VPS secrets.
The VPS-key job checks out no repository code and has no GitHub token permissions.
Main releases remain serialized so a newer push cannot interrupt a rollout.

## Standard Docker caching

Each main publication runs the three Dockerfiles with `docker buildx build --load`.
BuildKit decides which layers it can reuse from these private registry tags:

| Image | Disposable build cache |
| --- | --- |
| Web | `ghcr.io/jambo-finance/web:buildcache` |
| Nginx | `ghcr.io/jambo-finance/nginx:buildcache` |
| Mail worker | `ghcr.io/jambo-finance/worker:buildcache` |

`--cache-from` imports earlier build results. `--cache-to` saves them for the next
GitHub runner; a runner's own disk does not persist between runs. `mode=max` keeps
intermediate multi-stage layers, including pnpm installation and Brotli compilation.
The official pinned Buildx action starts a temporary `docker-container` builder;
this does not install anything on the VPS or change its Docker configuration.

The Dockerfiles own cache invalidation through their COPY inputs and build steps:

- A web source edit can reuse dependency layers but still runs the Next.js build.
- An unchanged Nginx build can reuse its compiler layers. An `nginx.conf` edit
  happens after module compilation and can reuse those earlier layers too.
- Dependency, base-image and build-command changes invalidate affected layers.

There is no custom changed-file map, full-history comparison or pre-build VPS
baseline request. A cold/missing cache builds normally. `ignore-error=true` makes
cache export failures nonfatal; it does not forgive build, test, runtime-image
publication or deployment failures. Check the build log's `CACHED` steps and
cache-import/export warnings before drawing timing conclusions. Caching is no
guarantee of a particular duration, and warm caches do not refresh pinned base
images or rerun cached OS-package installation; dependency maintenance remains
an explicit responsibility.

Cache manifests are separate from runtime release tags. They contain intermediate
source and dependencies, so the package-privacy check runs before any cache write.
Only trusted main publication receives the temporary GitHub package-write token.
Existing Docker contexts continue excluding private env/key files. Do not put
credentials in Dockerfile ARG/COPY instructions or make these packages public.

Cache export happens during the build, before tests; it is disposable build
material, never a deployable release. `--load` puts the finished runtime images
on the runner so the existing integration tests can exercise them. Only after
the smoke suites pass does `docker push` publish the runtime tags. The workflow resolves
their SHA256 digests for deployment; it never deploys a mutable cache tag.

The first run populates the cache. Later runs still create current-commit image
metadata, test all three images and may recreate the VPS containers. This simplifies
the release contract rather than promising zero-work releases. Cache data stays
in GHCR, not on your Mac or VPS; it is unnecessary for recovery and can be rebuilt.
The worker is a separate container on the existing VPS. Registry/package storage
and account billing remain subject to GitHub's terms and settings.

## Manual controls and protected deployment

- **Publish** builds, tests and publishes the three images.
- **Deploy** includes publication and deploys the three tested digests.
- **SSH check** overrides both choices and skips validation/build/publication.
- With no boxes selected, a manual run validates only.

The Compose files own runtime configuration. Before the first worker release,
the owner installs the reviewed worker-capable host helper and provisions the
private worker package. A push does not replace the protected host files.
Accepted-image compatibility and read-only baseline diagnostics remain available.

Restricted SSH, host-key pinning, image metadata checks, deployment locking,
health checks, recovery journal, rollback, current/previous release retention and
project-scoped cleanup cover the three-image release. Runtime images and snapshots
are recovery artifacts; the disposable build cache is not. A new VPS still needs
the existing administrator bootstrap and private configuration before deployment.

## Owner-controlled application settings

`infrastructure/web.env.example` lists names and safe public defaults only. The
owner privately populates `/etc/jambo-finance/runtime/web.env`, root0600 under a
root0700 directory, using the **existing development database and compatible Auth
secret**. Do not edit the tracked example to hold real values. Use raw `KEY=value`
lines. Avoid `export`, shell quoting, interpolation and multiline values. Literal
dollars and quotes remain part of the value. For current app mail, supply the
approved `ZEPTOMAIL_API_URL`, `ZEPTOMAIL_FROM_ADDRESS`, private raw
`ZEPTOMAIL_SEND_TOKEN`, and the optional monitored Lark `ZEPTOMAIL_REPLY_TO_ADDRESS`.
Use the tracked runtime examples and the configuration checker bundled with the
image being released.
[ZeptoMail release settings](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md).

`web.env` identifies the Compose service receiving these settings. It is not a
special Next.js filename. Next's `.env.production` convention is also valid, but
this flow explicitly loads a host-side file through Compose into `process.env`,
which Next reads before its dotenv files. No private dotenv file is copied into
the image. Renaming it would require matching changes to Compose, the helper,
fixtures and owner instructions; the filename itself provides no protection.
`NODE_ENV=production` selects the optimized runtime, independently of the owner's
selected development Neon data target.

General/Case mail also requires the explicit outbound `PUBLIC_APP_ORIGIN` and two
independently generated canonical base64 32-byte keys: `MAIL_DELIVERY_KEY` and
`GENERAL_SUPPORT_PROOF_KEY`. The deployed website checker requires the selected
`https://jambofinance.com` outbound origin. This does not change local/ngrok Auth
origins or cookie scope. Producers sharing proof rows need compatible proof keys;
producers and the worker sharing mail ciphertext need a compatible delivery key
and outbound origin. The worker receives neither the proof key nor Auth secret.

The checker rejects malformed keys and obvious key reuse, without printing them.
It cannot prove independent generation or decrypt existing queued records. Keep
the existing Auth secret; deployments must never generate replacement keys.
Rotation needs a separately reviewed pending-proof/mail drain or invalidation plan.
The release helper records `MAIL_TRANSPORT=zeptomail` for the new runtime and
validates unmarked saved snapshots using their earlier SES settings. A rollback
uses the saved images, Compose files and matching settings. A failed first
ZeptoMail release restores the previous web and proxy with the SES worker paused.
Recovery to an accepted ZeptoMail release restores its matching worker.

For each candidate release, the helper validates file protection and the exact
allowed keys before Docker sees it. This rejects unsafe startup overrides such as
`NODE_OPTIONS`. It copies a private `web.env` snapshot next to that release's saved
Compose files. Compose2.30+ reads that relative snapshot using `format: raw` and
injects the process environment without mounting the root-only file into Node.

The consumed `apps/web/scripts/check-runtime.mjs` is copied beside standalone
`server.js`. The release includes the PostgreSQL package for the checker.
Its `config` mode checks the approved ZeptoMail endpoint and the shape of From,
token and optional Reply-To. `readiness` also verifies TLS and runs a bounded
read-only database identity and role check. Output contains
fixed labels/booleans, never input values or raw provider errors. The helper removes
the temporary checker container even after a timeout. Failure prevents replacement
of either running service.

After startup, private-setting releases also require the running config check and
public EN/SW registration/sign-in plus anonymous session API admission. Public
health remains inexpensive liveness, without a recurring Neon query. Passing these
gates does not prove branch selection/shared-key compatibility, every database
grant, email sending permission/inbox delivery, passkey ceremonies or key renewal;
the owner retains those explicit acceptance checks.

Environment-only changes are distinct releases. Recovery restores the saved image,
Compose and matching private settings rather than today's mutable candidate file.
Existing env-free accepted releases remain valid public-only rollback baselines.
The helper requires an accepted baseline and refuses first adoption; new-host
bootstrap is a separate administrator operation. The naming-only
`--rehearse-rollback` requires identical settings and is not a generic rollback
command. Current/previous secret snapshots require protected off-host backups;
rollback cannot restore an expired/revoked credential or undo data writes/mail.

The Staff notice rollout saves a Claim-capable Web release with its new
producers off and the two-queue worker ready. A failed producer rollout
recovers through that saved release. The owner can also restore it explicitly
with `--rollback-staff-notices CURRENT_RELEASE PREVIOUS_RELEASE` when the
previous release is that verified checkpoint. Later live releases can rotate
it out of the two retained slots. The [owner rollout and recovery steps](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#staff-notice-two-queue-rollout)
cover the runtime flags and separate Push activation.

Run `node --test scripts/ci/check-runtime.test.mjs` locally with Node and Bash.
For the saved provider and rollback checks alone, pass
`--test-name-pattern='Saved mail release and rollback'` before the filename.
CI runs the runtime and saved-release checks with synthetic settings, injected
clients and simulated Compose calls. Quiet Compose validation uses
`--no-env-resolution`, keeping real
runtime settings out of CI builds/caches. No real DB, provider or account is used.

The [logging regression](../../apps/nginx/README.md) checks synthetic requests in
both access and error logs. `smoke-containers.sh` separately checks the finished
image's runtime checker and PostgreSQL import in a read-only container with
networking disabled, then checks the pair, routes, TLS and compression. The
offline smoke check uses synthetic ZeptoMail settings and verifies that a missing
token fails. Both suites use disposable containers and networks and run
before every main image publication and during pull-request packaging checks.

## Optional Case Lark credential preparation

This helper carries forward the already reviewed Guided Intake guard: its optional
Web-only boolean still requires schema and restricted privileges to be attested
before a readiness switch. The earlier Guided Intake installation archive remains
unchanged; the Lark archive is a distinct subsequent update over that helper.

`CASE_LARK_IMAP_PASSWORD_BASE64` is optional and worker-only. Leave its template
line commented until the reviewed helper is installed and the next matching worker
release is planned. Canonical
base64 preserves a privately entered UTF-8 password; it is encoding, not encryption.
Case owns the strict decoder and exact password bounds. Invalid or empty presence
fails quietly; absence preserves legacy accepted releases. The raw password key
and either key in Web settings are unsupported.

The helper performs the existing required Staff/Case checks and an additional
silent `case-mailbox-config` check whenever the encoded key is present, even when
Staff notices are off. This checks the actual candidate worker's decoder and
ordinary settings, without connecting to Lark, querying the database, starting
polling or observing the wake socket. Older images cannot accept the new mode.
Saved-key recovery performs the same check before starting services. Each release
retains its exact `worker.env`; rollback does not borrow today's mutable credential.

Run `pnpm test ci-runtime saved-release` for synthetic helper/rollback checks and
`pnpm test worker settings` for the owning decoder/settings checks. The direct
existing Node test command below remains supported. No browser p95 claim follows
from these configuration checks.

Production entry belongs only in the owner's existing VPS file
`/etc/jambo-finance/runtime/worker.env`. The owner first checks metadata and absence
of either password key; this prints no values and changes nothing:

```bash
sudo -H /bin/bash -p <<'CHECK'
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
umask 077
for path in /etc /etc/jambo-finance /etc/jambo-finance/runtime; do
  [[ -d $path && ! -L $path ]]
  [[ $(stat -c '%u:%g' -- "$path") == 0:0 ]]
  mode=$(stat -c '%a' -- "$path")
  (( (8#$mode & 0022) == 0 ))
done
file=/etc/jambo-finance/runtime/worker.env
[[ -f $file && ! -L $file ]]
[[ $(stat -c '%u:%g %a %h' -- "$file") == '0:0 600 1' ]]
[[ $(stat -c '%a' -- "${file%/*}") == 700 ]]
key_status=0
grep -Eq '^CASE_LARK_IMAP_PASSWORD(_BASE64)?=' "$file" || key_status=$?
if [[ $key_status != 1 ]]; then
  printf 'STOP: a Lark key exists or the file could not be checked.\n' >&2
  exit 1
fi
printf 'Worker runtime metadata PASS; no Lark password key exists.\n'
CHECK
```

Stop on failure; do not create a missing file. After reviewed helper installation
and a passing check, use the existing private editor under the deployment lock:

```bash
sudo -H /bin/bash -p -c '
  export PATH=/usr/sbin:/usr/bin:/sbin:/bin
  umask 077
  exec flock -n /run/lock/jambo-finance-deploy.lock \
    nano --ignorercfiles /etc/jambo-finance/runtime/worker.env
'
```

These are later owner steps, not local verification commands. Paste only the one
encoded key line from the privately completed development settings, unquoted;
preserve every other setting. Do not create a local production copy, put a secret
in a command argument or edit accepted release snapshots. Entry does not restart
services or enable import/notices.

After saving, use this read-only storage/encoding check. It opens only the existing
shared lock and files, prints fixed PASS/STOP, and creates no VPS script file:

```bash
sudo -H /usr/bin/env -i /bin/bash -p <<'CHECK'
#!/bin/bash -p
set +x
set -euo pipefail
stop() { printf 'STOP: saved worker-file check failed; no values displayed.\n' >&2; exit 1; }
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
umask 077
(( EUID == 0 && $# == 0 )) || stop
for directory in /etc /etc/jambo-finance /run; do
  [[ -d $directory && ! -L $directory ]] || stop
  [[ $(stat -c '%u:%g' -- "$directory" 2>/dev/null) == 0:0 ]] || stop
  mode=$(stat -c '%a' -- "$directory" 2>/dev/null) || stop
  [[ $mode =~ ^[0-7]{3,4}$ ]] || stop
  (( (8#$mode & 0022) == 0 )) || stop
done
[[ -d /run/lock && ! -L /run/lock ]] || stop
[[ $(stat -c '%u' -- /run/lock 2>/dev/null) == 0 ]] || stop
mode=$(stat -c '%a' -- /run/lock 2>/dev/null) || stop
[[ $mode =~ ^[0-7]{3,4}$ ]] || stop
(( (8#$mode & 0022) == 0 || (8#$mode & 01000) != 0 )) || stop
lock=/run/lock/jambo-finance-deploy.lock
[[ -f $lock && ! -L $lock ]] || stop
[[ $(stat -c '%u %h' -- "$lock" 2>/dev/null) == '0 1' ]] || stop
mode=$(stat -c '%a' -- "$lock" 2>/dev/null) || stop
[[ $mode =~ ^[0-7]{3,4}$ ]] || stop
(( (8#$mode & 0022) == 0 )) || stop
{ exec 9< "$lock"; } 2>/dev/null || stop
flock -sn 9 2>/dev/null || stop
file=/etc/jambo-finance/runtime/worker.env
parent=${file%/*}
[[ -d $parent && ! -L $parent ]] || stop
[[ $(stat -c '%u:%g %a' -- "$parent" 2>/dev/null) == '0:0 700' ]] || stop
[[ -f $file && ! -L $file ]] || stop
[[ $(stat -c '%u:%g %a %h' -- "$file" 2>/dev/null) == '0:0 600 1' ]] || stop
file_size=$(stat -c '%s' -- "$file" 2>/dev/null) || stop
[[ $file_size =~ ^[0-9]+$ ]] || stop
(( file_size < 65536 )) || stop
content=
read_status=0
{ IFS= read -r -d '' -n 65536 content < "$file"; } 2>/dev/null || read_status=$?
[[ $read_status == 1 && ${#content} == "$file_size" ]] || stop
entry_count=0
encoded=
while IFS= read -r line || [[ -n $line ]]; do
  case "$line" in
    CASE_LARK_IMAP_PASSWORD=*) stop ;;
    CASE_LARK_IMAP_PASSWORD_BASE64=*)
      entry_count=$((entry_count + 1))
      encoded=${line#*=}
      ;;
  esac
done <<< "$content" || stop
[[ $entry_count == 1 && ${#encoded} -gt 0 && ${#encoded} -le 16384 ]] || stop
[[ $encoded =~ ^[A-Za-z0-9+/]+={0,2}$ ]] || stop
canonical=$( { printf '%s' "$encoded" | base64 --decode | base64 | tr -d '\r\n'; } 2>/dev/null) || stop
[[ $canonical == "$encoded" ]] || stop
unset content line encoded canonical
printf 'PASS: worker file protected; one canonical Base64 Lark key saved.\n'
CHECK
```

PASS covers the protected file/ancestors, bounded NUL-free reading, exactly one
encoded Lark key and canonical Base64. It does not attest other settings grammar,
UTF-8/password bounds, worker-image capability or Lark authentication. The later
matching release must run the canonical worker checks before switching services;
an old image must fail that capability check. Saving the file does not update the
running container. Local development settings remain separate.

### Read-only worker image inventory

The owner reported worker image77561c66/sourcee97cd92 and Python3.12.3.
That released source lacks the new Lark decoder; no actual image-content check
or reviewed matching cached image is established. Do not repeat the metadata
request. The following inventory is a fallback only if additional already-cached
worker images need identification. It prints selected Docker metadata, no
environment/credential values, and contacts no registry. It does not execute/start
a container, pull/build an image or restart anything.

```bash
sudo -H /usr/bin/env -i /bin/bash -p <<'CHECK'
set +x
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
docker --config /root/.docker --host unix:///var/run/docker.sock container inspect \
  --format 'CONTAINER={{.Name}} RUNNING={{.State.Running}} IMAGE_REFERENCE={{.Config.Image}} IMAGE_ID={{.Image}} SOURCE_REVISION={{index .Config.Labels "org.opencontainers.image.revision"}}' \
  jambo-finance-worker
docker --config /root/.docker --host unix:///var/run/docker.sock image ls \
  --digests --no-trunc --format '{{.Repository}} {{.Tag}} {{.Digest}} {{.ID}}' | \
  awk '$1 == "ghcr.io/jambo-finance/worker" {print "LOCAL_WORKER_IMAGE " $0}'
CHECK
```

Metadata alone does not prove `case-mailbox-config` or the canonical Lark reader
exists. Do not assume the running image contains unshipped source. Review the
returned digest/revision before any separate, network-disabled config-only check
of an already available reviewed image. If none is available, defer the worker
image check; the independently approved owner-only standalone IMAP probe can
proceed without claiming worker/import readiness. No live import or shared-alert
activation follows from either diagnostic.

November 20 local closeout: 90 runtime checks, 20 named-menu checks and 32 native
Linux installer checks passed. Case's matching code passed four settings tests
with 11 silent child scenarios, three private compiles and scoped lint. The
owner precheck also passed synthetic present/absent/read-error cases: only
confirmed absence reaches PASS, and neither password form is printed. The
separate Lark archive requires the installed Guided helper first; no VPS entry,
release, live import or browser p95 is attested.
[Exact pins, commands, recovery and cleanup](../../docs/output/.tmp/lark-credential-runtime-2f9dbhml/verification.json).

## Optional automatic Case reference capture

This is local candidate support, not an installed helper or an enabled collector.
The existing protected `/etc/jambo-finance/runtime/worker.env` is the only deployed
file for these settings; Web rejects them. Do not copy a Mac production file or
add keys to the VPS until its reviewed helper and matching worker are available.
The three OAuth log-reader credentials are separate from the send token:

| Worker setting | Contract |
| --- | --- |
| `ZEPTOMAIL_REFERENCE_CLIENT_ID`, `ZEPTOMAIL_REFERENCE_CLIENT_SECRET`, `ZEPTOMAIL_REFERENCE_REFRESH_TOKEN` | All three or none. Supplied values validate even when capture is off. |
| `ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY` | Exact full approved Agent key; required when enabled. |
| `CASE_EMAIL_REFERENCE_CAPTURE_ENABLED` | Optional literal `true`/`false`; absent means off. This never enables inbound import or Staff alerts. |
| `CASE_EMAIL_REFERENCE_DATABASE_URL` | Separate narrowly granted capture role, not Web or outbound-worker authority; required when enabled. |
| `CASE_EMAIL_REFERENCE_CAPTURE_SINCE` | Explicit reviewed UTC start boundary; required when enabled, never inferred from existing mail. |

Mail owns the canonical reader, collector, queue and readiness contract in the
[worker guide](../../apps/worker/README.md#case-reply-routing-and-trusted-references).
The helper accepts these keys only in ZeptoMail worker snapshots. Any new-key
presence, including an explicit false flag, requires the actual image's silent
`case-reference-config` mode. Pure config modes run with networking disabled via
a Compose stdin override, without starting the worker, opening a socket or
contacting a provider/database. Enabled capture additionally requires bounded
`case-reference-readiness`: separate restricted database identity, exact schema,
queue and capabilities, with no migration, send or provider request. Failure
blocks replacement. These checks run again before recovery starts saved services.

Each release retains its exact settings. Recovery uses its saved credentials,
Agent and boundary; it never borrows a rotated mutable file. Releases without
new keys retain legacy behavior. New tables/queue/grants remain unregistered
local drafts and need separate activation review. Run the existing
`pnpm test ci-runtime saved-release` for helper/config/recovery coverage and Mail's
named worker checks for the canonical reader and actual collector. These
background checks make no browser-response-time or inbox-delivery claim.

November 20 local helper closeout: the exact materialized source passed97/97 CI
runtime checks, with27 saved-release tests including14 silent reference-checker
scenarios. Scoped Node24 lint and native offline Compose merges for three saved
worker definitions passed; patch replay reproduced all five owned source paths.
The real Mail reader/readiness compilation remains a separate integration gate;
CI boundary stubs do not certify its database or provider behavior. Existing
Guided/Lark helper packets are unchanged; no follow-up host installation occurred.
[Source pins, checks and cleanup](../../docs/output/.tmp/reference-runtime-7uk8bxa1/verification.json).

### Actual compiled configuration check

The opt-in `ci-runtime reference-config` section tests a prepared private build,
using synthetic child environments and blocked network APIs. Set
`JAMBO_CASE_REFERENCE_COMPILED_ROOT` to its absolute repository-shaped build root
(with `apps/worker/dist` and compiled Mail/Case packages), then run from the
repository root:

```bash
JAMBO_CASE_REFERENCE_COMPILED_ROOT=/absolute/path/to/private-build pnpm test ci-runtime reference-config
```

The check copies only public compiled code/manifests and links dependency modules
read-only into its owned fixture. It reads no private settings and never invokes
worker main, database readiness, providers or a socket. Each child must report
only silent exit0/1 with zero attempted network calls; fixtures are removed at
completion. A missing build skips this opt-in check and provides no certification.
Supplied reference URLs require explicit `sslmode=verify-full` even while capture
is off. This source check does not attest a published image, installed helper,
private VPS settings or actual database readiness.

November 20 actual compiled check:69/69 synthetic configuration scenarios passed
on Node24, with silent results and zero observed network/private-file attempts.
All eight blocking families passed independent refusal self-checks. Exact pure
source/dist pins matched before/after; the missing-TLS finding was corrected in
the owning parser before this run. Fixture code copies and links were removed.
[Exact inputs, results and limits](../../docs/output/.tmp/reference-runtime-7uk8bxa1/compiled-config/verification.json).

### Read-only production settings presence

The owner can run this one command on the VPS to report whether the reference
settings exist, without displaying their values. It reuses the protected-file
and existing shared-lock checks [above](#optional-case-lark-credential-preparation)
and creates or changes no file. Do not run it against Mac development files.
It needs both existing protected runtime files and the existing deployment lock;
any metadata, reading or structural error stops the whole report before output.

```bash
sudo -H /usr/bin/env -i /bin/bash -p <<'PRESENCE'
#!/bin/bash -p
set +x
set -euo pipefail
stop() { printf 'STOP: runtime presence check failed; no values displayed.\n' >&2; exit 1; }
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
umask 077
ulimit -c 0 2>/dev/null || stop
(( EUID == 0 && $# == 0 )) || stop
for directory in /etc /etc/jambo-finance /run; do
  [[ -d $directory && ! -L $directory ]] || stop
  [[ $(stat -c '%u:%g' -- "$directory" 2>/dev/null) == 0:0 ]] || stop
  mode=$(stat -c '%a' -- "$directory" 2>/dev/null) || stop
  [[ $mode =~ ^[0-7]{3,4}$ ]] || stop
  (( (8#$mode & 0022) == 0 )) || stop
done
[[ -d /run/lock && ! -L /run/lock ]] || stop
[[ $(stat -c '%u' -- /run/lock 2>/dev/null) == 0 ]] || stop
mode=$(stat -c '%a' -- /run/lock 2>/dev/null) || stop
[[ $mode =~ ^[0-7]{3,4}$ ]] || stop
(( (8#$mode & 0022) == 0 || (8#$mode & 01000) != 0 )) || stop
lock=/run/lock/jambo-finance-deploy.lock
[[ -f $lock && ! -L $lock ]] || stop
[[ $(stat -c '%u %h' -- "$lock" 2>/dev/null) == '0 1' ]] || stop
mode=$(stat -c '%a' -- "$lock" 2>/dev/null) || stop
[[ $mode =~ ^[0-7]{3,4}$ ]] || stop
(( (8#$mode & 0022) == 0 )) || stop
{ exec 9< "$lock"; } 2>/dev/null || stop
flock -sn 9 2>/dev/null || stop
keys=(ZEPTOMAIL_REFERENCE_CLIENT_ID ZEPTOMAIL_REFERENCE_CLIENT_SECRET
  ZEPTOMAIL_REFERENCE_REFRESH_TOKEN ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY
  CASE_EMAIL_REFERENCE_CAPTURE_ENABLED CASE_EMAIL_REFERENCE_DATABASE_URL
  CASE_EMAIL_REFERENCE_CAPTURE_SINCE CASE_LARK_IMAP_PASSWORD_BASE64)
producer_keys=(CASE_SUPPORT_QUEUE_NOTICE_ENABLED GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED)
results=()
import_review=false
for scope in WEB WORKER; do
  if [[ $scope == WEB ]]; then file=/etc/jambo-finance/runtime/web.env
  else file=/etc/jambo-finance/runtime/worker.env; fi
  parent=${file%/*}
  [[ -d $parent && ! -L $parent ]] || stop
  [[ $(stat -c '%u:%g %a' -- "$parent" 2>/dev/null) == '0:0 700' ]] || stop
  [[ -f $file && ! -L $file ]] || stop
  [[ $(stat -c '%u:%g %a %h' -- "$file" 2>/dev/null) == '0:0 600 1' ]] || stop
  file_size=$(stat -c '%s' -- "$file" 2>/dev/null) || stop
  [[ $file_size =~ ^[0-9]+$ ]] || stop
  (( file_size < 65536 )) || stop
  content=
  read_status=0
  { exec 8< "$file"; } 2>/dev/null || stop
  { IFS= read -r -d '' -n 65536 content <&8; } 2>/dev/null || read_status=$?
  { exec 8<&-; } 2>/dev/null || stop
  [[ $read_status == 1 && ${#content} == "$file_size" ]] || stop
  counts=(0 0 0 0 0 0 0 0)
  states=(MISSING MISSING MISSING MISSING MISSING MISSING MISSING MISSING)
  flag_counts=(0 0 0)
  flag_states=(ABSENT_DEFAULT_OFF ABSENT_DEFAULT_OFF ABSENT_DEFAULT_OFF)
  while IFS= read -r line || [[ -n $line ]]; do
    [[ $line != *[[:cntrl:]]* ]] || stop
    [[ -n $line && $line != \#* ]] || continue
    [[ $line =~ ^[A-Z][A-Z0-9_]*= ]] || stop
    key=${line%%=*}
    [[ $key != *IMPORT* ]] || import_review=true
    for index in "${!keys[@]}"; do
      [[ $key == "${keys[$index]}" ]] || continue
      counts[$index]=$(( ${counts[$index]} + 1 ))
      if (( ${counts[$index]} > 1 )); then states[$index]=DUPLICATE
      elif [[ -n ${line#*=} ]]; then states[$index]=PRESENT
      else states[$index]=EMPTY; fi
    done
    flag_index=-1
    if [[ $scope == WEB ]]; then
      case $key in
        CASE_SUPPORT_QUEUE_NOTICE_ENABLED) flag_index=0 ;;
        GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED) flag_index=1 ;;
      esac
    elif [[ $key == CASE_EMAIL_REFERENCE_CAPTURE_ENABLED ]]; then flag_index=2; fi
    if (( flag_index >= 0 )); then
      flag_counts[$flag_index]=$(( ${flag_counts[$flag_index]} + 1 ))
      if (( ${flag_counts[$flag_index]} > 1 )); then flag_states[$flag_index]=DUPLICATE
      else
        case ${line#*=} in
          true) flag_states[$flag_index]=TRUE ;;
          false) flag_states[$flag_index]=FALSE ;;
          *) flag_states[$flag_index]=INVALID ;;
        esac
      fi
    fi
  done <<< "$content" || stop
  unset content line key
  for index in "${!keys[@]}"; do
    if [[ $scope == WEB && $index == 7 ]]; then continue; fi
    results+=("$scope.${keys[$index]}=${states[$index]}")
  done
  if [[ $scope == WEB ]]; then
    for index in "${!producer_keys[@]}"; do
      results+=("WEB.${producer_keys[$index]}=${flag_states[$index]}")
    done
  else
    results+=("WORKER.CASE_EMAIL_REFERENCE_CAPTURE_ENABLED_FLAG=${flag_states[2]}")
  fi
  unset counts states flag_counts flag_states
done
printf '%s\n' "${results[@]}"
if [[ $import_review == true ]]; then printf 'IMPORT_LIKE_SETTINGS=REVIEW_REQUIRED\n'; fi
printf 'LIVE_IMPORT_RUNTIME=NOT_ATTESTED\n'
PRESENCE
```

Each `WORKER.<key>` line reports `MISSING`, `EMPTY`, `PRESENT` or `DUPLICATE`.
All seven reference-key lines under `WEB` should be `MISSING`; any other state
means a worker setting is misplaced. The two Web producer flags and the worker
capture `_FLAG` line distinguish `ABSENT_DEFAULT_OFF`, `FALSE`, `TRUE`, `INVALID`
and `DUPLICATE`. These are fixed classifications, never the original values.
An unknown import-like key produces only `IMPORT_LIKE_SETTINGS=REVIEW_REQUIRED`,
without its name or value. No live-import runtime setting is selected by this
report; its final line always remains `LIVE_IMPORT_RUNTIME=NOT_ATTESTED`.

The report reads literal entry structure but does not validate credential values,
the complete runtime allowlist, database/Agent/recipient identity, provider login,
image support or running-container settings. It neither decodes the Lark key nor
repeats its earlier storage proof. Use the separate matching-image and readiness
checks above before any future owner-approved activation. No restart follows.

Maintainer verification uses the existing `pnpm test ci-runtime env-presence`
menu. Set `JAMBO_RUNTIME_PRESENCE_IMAGE` to an already-cached Linux image ID
(`sha256:…`) with Bash/GNU tools on the local Docker Unix socket; no image pull,
host settings mount or database is used. Native coverage checks97 scenarios,
including one explicitly controlled file-removal race; ordinary cases preserve
bytes/security metadata and the race records its separate fixture mutation.
The production command remains read-only and needs no Docker or image.
[Exact report proof and cleanup](../../docs/output/.tmp/reference-runtime-7uk8bxa1/env-presence/verification.json).

## Mail worker deployment

The worker gets its own protected `worker.env` with `jambo_mail_worker`, verified
TLS and approved ZeptoMail settings. The endpoint, From, optional Lark Reply-To,
mail delivery key and outbound origin match web. The web alone gets Auth, proof
and wake-relay keys. A named Docker
volume shares the worker-owned socket with web through a read-only mount. The
health probe requests status from the socket without querying Neon.

Release `7bed92c` routes human replies to General Support notices to
`support@jambofinance.com` in Lark. Case and Staff invitations keep the configured
Lark Reply-To. Auth and signed-out support proof omit it. Use the owner receipt
to distinguish scoped delivery and reply observations from the pending live Auth
and Case inbox, raw headers, and feedback checks.
[Owner acceptance](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#owner-acceptance).

The restricted receiver accepts an optional digest from the exact worker package.
New worker releases require web and worker images from the same revision. The
helper checks their private settings, snapshots Compose and both env files, starts
one worker before replacing web, and verifies that web can reach its socket. A
failed rollout restores the saved pair and settings. Recovery to a release without
a worker stops and removes the candidate sender while preserving durable jobs.

Run the container check from a clean release checkout with the built images
and local Docker available. It uses synthetic PostgreSQL on a private Docker
network and checks that web can wake the worker, the worker returns to zero
database sessions, and a different UID is denied by the socket permissions.

```bash
bash scripts/ci/smoke-mail-worker.sh WORKER_IMAGE WEB_IMAGE
```

Reference: [Docker registry cache](https://docs.docker.com/build/cache/backends/registry/),
[GitHub Actions cache examples](https://docs.docker.com/build/ci/github-actions/cache/).
