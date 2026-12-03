# CI builds, cache and deployment

The [CI workflow](../../.github/workflows/ci.yml) validates the locked workspace
and Compose definitions, publishes tested Web, Nginx and worker images and
deploys their immutable digests. A main push runs all three jobs. Pull requests
and manual validation build and smoke-test the images without publication.
The deploy job uses the restricted VPS helper, host-key pinning and serialized
releases. [Owner-controlled VPS access](../../AGENTS.md#owner-controlled-vps-access).

BuildKit imports and updates the private `buildcache` tags for Web, Nginx and
worker. Use the build log to identify cached steps. Runtime tags publish after
the smoke tests pass, and recovery uses the saved release images and settings.

## Verify locally

Use the pinned Node and pnpm versions from the repository root.

```sh
pnpm test ci-runtime
pnpm test ci-runtime saved-release
```

CI tests both Nginx log channels and the [Web/Nginx pair](smoke-containers.sh)
before publication. [Worker smoke check](smoke-mail-worker.sh) exercises wake,
socket permissions and idle PostgreSQL cleanup with a disposable database:

```sh
bash scripts/ci/smoke-mail-worker.sh WORKER_IMAGE WEB_IMAGE
```

## Manual controls and protected deployment

| Manual selection | Effect |
| --- | --- |
| No selections | Validate only |
| Publish | Build, test and publish the three images |
| Deploy | Publish and deploy the three verified digests |
| SSH check | Run only the restricted SSH check |

The owner installs the reviewed helper and provisions private packages and an
accepted baseline before deployment. Main pushes use the protected host files
already installed. The helper locks deployment, saves exact images, Compose and
settings, checks health and retains current and previous releases. Environment-only
changes create a release. Use the saved images and their matching settings for
recovery. Keep protected off-host backups for current and previous snapshots.
`--rehearse-rollback` is for the identical-settings check. Use
`--rollback-staff-notices CURRENT_RELEASE PREVIOUS_RELEASE` only when the previous
release is the verified two-queue checkpoint.
[Owner rollout and recovery](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#staff-notice-two-queue-rollout).

## Owner-controlled application settings

Use [Web](../../infrastructure/web.env.example) and
[worker](../../infrastructure/worker.env.example) templates. The owner enters
private values in the existing `/etc/jambo-finance/runtime` files, root-owned
0600 files under a root-owned 0700 directory. Use raw `KEY=value` lines with
Compose 2.30+ `format: raw`. Preserve the selected development database, compatible
Auth secret and shared delivery/proof keys. Use reviewed rotation procedures for
pending proof and mail. `NODE_ENV=production` selects the runtime mode.

The helper validates file permissions and settings before replacing services.
Config checks validate literal settings. Bounded readiness checks verify TLS
and database identity and role. Post-start checks include running config, public
EN/SW registration/sign-in and anonymous session API admission. Public health is
liveness. Verify the actual inbox, recipient and feedback separately.
Use the saved provider and settings on rollback. An older SES web/proxy baseline
keeps its worker paused after a failed first ZeptoMail rollout.
[ZeptoMail release settings](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md).

## Mail worker deployment

Use a matching Web and worker build with the worker's own restricted database
role, verified TLS and compatible ZeptoMail settings, delivery key and outbound
origin. Auth, proof and wake-relay keys stay with Web. The deployment shares the
worker-owned socket through the existing volume and verifies that the replacement
Web can reach it. The worker runs before Web replacement. If the saved release
predates the worker, recovery removes the candidate sender and retains durable jobs.
[Worker settings](../../apps/worker/README.md) ·
[Owner acceptance](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#owner-acceptance).

## Optional Case Lark credential preparation

`CASE_LARK_IMAP_PASSWORD_BASE64` is an optional worker-only key. Use the reviewed
helper and an image that supports the silent `case-mailbox-config` check. A saved
release containing this key runs the same check at recovery. The owner enters
the bounded canonical base64 value in the existing protected `worker.env` under
the deployment lock. The credential is for later owner-reviewed activation.

Run the read-only pre-entry check before adding a key:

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

Stop if the check fails. Open the existing file under the lock:

```bash
sudo -H /bin/bash -p -c '
  export PATH=/usr/sbin:/usr/bin:/sbin:/bin
  umask 077
  exec flock -n /run/lock/jambo-finance-deploy.lock \
    nano --ignorercfiles /etc/jambo-finance/runtime/worker.env
'
```

Paste the single unquoted encoded key, preserving the other settings. Keep the
value out of the command line and accepted release snapshots. Check the saved
file using the protected, read-only check:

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

PASS establishes protected storage and exact canonical base64. The candidate
worker's config check establishes image support and password validity. Saving
the file does not restart a service. Run `pnpm test worker settings` and the
saved-release check for synthetic coverage.
[Verified scope and owner checkpoint](../../docs/architecture/DEVELOPMENT_HANDOFF.md#current-execution-board) ·
[Dated helper verification](../../docs/output/.tmp/lark-credential-runtime-2f9dbhml/verification.json).

### Read-only worker image inventory

The owner can read the installed worker image metadata before selecting a
reviewed image for a separate, network-disabled config check:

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

Match the digest and revision to the release receipt before using the image.
Image metadata establishes identity. A separate capability check verifies the
compiled decoder. Neither step activates Case import or notices.

## Optional automatic Case reference capture

Use the worker-only keys in the [worker settings example](../../infrastructure/worker.env.example).
Supply all three `ZEPTOMAIL_REFERENCE_*` OAuth credentials together. The enabled
profile also requires an exact Agent key, a separate narrow capture database URL
with verified TLS and an explicit UTC since boundary. Capture defaults off. Any
new key, including a false flag, requires the actual image's network-disabled
`case-reference-config` capability. Enablement adds bounded read-only
`case-reference-readiness` on the exact schema, queue and grants. Recheck saved
settings on recovery. Incoming mail import and Staff alerts stay independently
controlled. [Worker contract](../../apps/worker/README.md#case-reply-routing-and-trusted-references).

### Actual compiled configuration check

Set `JAMBO_CASE_REFERENCE_COMPILED_ROOT` to a private repository-shaped build
with `apps/worker/dist` and compiled Mail and Case mailbox packages.

```sh
JAMBO_CASE_REFERENCE_COMPILED_ROOT=/absolute/path/to/private-build pnpm test ci-runtime reference-config
```

This opt-in check uses synthetic child settings with networking disabled and
plain exit status. A skipped run leaves compiled capability unverified.
[Exact check results](../../docs/output/.tmp/reference-runtime-7uk8bxa1/compiled-config/verification.json).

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

The owner should see `MISSING` for all seven reference keys under Web. Worker
status lines distinguish missing, empty, present and duplicate entries. The
report also classifies activation flags without printing their values. It
checks literal stored entries. Follow the separate image and readiness checks
before owner-approved activation.

For synthetic verification use `pnpm test ci-runtime env-presence` with
`JAMBO_RUNTIME_PRESENCE_IMAGE` set to an already-cached Linux image ID with
Bash and GNU tools. The native suite leaves host settings outside its fixture.
[97 native scenarios and cleanup](../../docs/output/.tmp/reference-runtime-7uk8bxa1/env-presence/verification.json).
