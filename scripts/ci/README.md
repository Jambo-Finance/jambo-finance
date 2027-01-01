# CI builds, cache and deployment

The [CI workflow](../../.github/workflows/ci.yml) validates the locked workspace
and Compose definitions, publishes Web, Nginx, mail and scanner images and
automatically delivers their exact contents on a successful main release.
Pull requests and manual validation run without building images. A main
release builds and tests all four images before publication.

[Dependabot](../../.github/dependabot.yml) groups compatible workspace security
fixes. Routine version updates stay off. Its pull requests also report
`pnpm audit` findings for review. Only a verified Dependabot change confined
to `pnpm-lock.yaml` skips Web lint and type checks. The frozen install,
package builds, Mail and Worker tests and Compose checks still run.

The release runner checks all three package destinations are private, uses
GitHub's temporary login to copy the published images by digest, signs out
and sends the files directly over the restricted connection. Only the
transfer step receives the server login. No image archive is uploaded to
Actions and no registry token goes to Leaseweb. Protect write access to
main. The same runner runs the release checks and the transfer.
The [receiver](../../infrastructure/ssh/transfer.py) verifies the size, checksum,
source, platform, worker commands and four identities before loading the
images. Scanner tags use `worker:document-…` in the existing private package.
Leaseweb saves the same digest locally as `document-worker`. Keep its exact
image with each release. No registry login is available for recovery.
[Owner-controlled VPS access](../../AGENTS.md#owner-controlled-vps-access).

BuildKit imports and updates the private `buildcache` tags for Web, Nginx and
worker. Use the build log to identify cached steps. Runtime tags publish after
the smoke tests pass, and recovery uses the saved release images and settings.

## Verify locally

Use the pinned Node and pnpm versions from the repository root.

```sh
pnpm test ci-runtime
pnpm test ci-runtime saved-release
```

For a verified pull request merge or main push from its immediate parent,
changes limited to Web views (`.tsx`), CSS, message catalogs or Web tests
skip the saved release rehearsals. Changes confined to excluded Web tests
also skip image builds, publication and deployment on main. Manual releases,
forced pushes, mixed changes and uncertain comparisons keep full source checks.

The Web, mail worker and document worker builds share the [Linux pnpm installer](../../apps/web/scripts/install-linux-pnpm.sh).
It verifies the matching local Linux archive in `apps/web/scripts` against the
lockfile checksum and downloads the pinned package only if the archive is absent.
For the packaged Web check alone, run `bash scripts/ci/smoke-containers.sh WEB_IMAGE --web-only`.
This uses fictional settings with networking disabled. A different database
endpoint must close signup even when the database name and login still match.
The matching configuration must start the private notice reader.

For the registration gate alone, use
`bash scripts/ci/smoke-containers.sh WEB_IMAGE --registration-only`.
This opt-in check needs a local Linux x64 Web image. Networking stays off.
On December 15 image `84ad992bd1da` held signup by default and on false,
refused a target mismatch and reached the deliberately unconfigured Auth
service only on a matching true setting. Restoring false held signup again.
The same image loaded terms tied to the chosen Intake approval and started
the private file-request reader with review-ready mail off.

After the owner put checkout on hold, image `2ead4863feb9` refused checkout
read, acceptance and Open with both an exact saved URL and an office
profile without a provider. All six Next.js calls returned private 403
responses without redirects or cookies. Image `c60eace72772` separated
office status from checkout. With two scopes, Staff's read rejected an
extra invoice key (400) and Open stayed closed (403). The five fee inputs
matched after build. Case was changing three Intake files, so this image
does not establish replacement readiness. The builds used the verified
local pnpm archive. All three temporary image tags were removed. No
external service was contacted by these checks.

CI tests both Nginx log channels and the [Web/Nginx pair](smoke-containers.sh)
before publication. Run `bash scripts/ci/smoke-containers.sh WEB_IMAGE NGINX_IMAGE`
to check saved language, homepage reuse, private requests and compression.
[Worker smoke check](smoke-mail-worker.sh) exercises wake,
socket permissions and idle PostgreSQL cleanup with a disposable database:

```sh
bash scripts/ci/smoke-mail-worker.sh WORKER_IMAGE WEB_IMAGE
```

## Manual controls and protected deployment

| Manual selection | Effect |
| --- | --- |
| No selections | Validate only |
| Publish | Build, test and publish the four images |
| Deploy | Build, test, publish and deploy the current main commit |
| SSH check | Test the restricted login without building or deploying |

Once the server is prepared, push a fresh commit. Deployment runs only for
the original repository on main. It rejects stale commits and retried jobs.
The separate login test is skipped on pushes. Delivery uses the same
restricted `github-deploy` login to check the installed version before
transfer and confirm the new version and all four images afterward.
Docker checks the Web process on its own `/healthz`. Before acceptance,
Leaseweb checks Web, Nginx, the active mail worker and the health, English
and Swahili routes both privately and through Cloudflare. GitHub verifies
the deployment receipt and installed images without repeating the public
requests. Keep Bot Fight Mode enabled. Use the signed-out browser check
below for independent public verification after routing changes.
Firewall and IPv6 checks stay in the initial setup.
While the source is public, keep package access separate from public readers
and review outside contributors' workflows before allowing them to run.
[GitHub package access](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility).

Run `pnpm test ci-runtime saved-release` with Python 3 for offline policy,
binary delivery and recovery checks. On a Mac with a reserved local Docker
Desktop window, prefix it with `JAMBO_TRANSFER_LOCAL_DOCKER=1` for a tiny
fictional import, save, removal, restore and exact digest check.

The protected helper serializes deployment, checks health and retains matching
image digests, Compose and settings for the current and previous releases.
Settings-only changes also create releases. Keep protected off-host recovery
copies. Use the [owner rollout and recovery procedure](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#staff-notice-two-queue-rollout)
for exact host steps and the compatible two-queue rollback checkpoint.

<a id="start-here-in-terminal"></a>
<a id="one-owner-transfer-window"></a>

### Proposed shared Leaseweb edge

The host owns Caddy's [language redirect](../../infrastructure/leaseweb-home.caddy).
Keep `/` private. Actions delivers Web and Nginx. Use the owner's
[Cloudflare settings](leaseweb-terminal-handoff.txt#L4320) in order. Cap shared
homepage copies at 60 seconds. Only ordinary English and matching-language
visits to `/en` or `/sw` qualify. First Swahili visits and language changes
must save the preference privately. Other cookies, authorization, partial
requests and queries bypass both caches. Check `CF-Cache-Status` first.
On a hit, Cloudflare can replay an older Nginx `X-Cache-Status`.

Before enabling the rule, the owner sets the Actions variable
`CLOUDFLARE_ZONE_ID` and secret `CLOUDFLARE_PURGE_TOKEN` with only Cache Purge
for jambofinance.com. With both settings absent, Actions reports a skipped
purge. Keep homepage caching disabled during that stage. A missing half
of the pair fails the purge step. After Leaseweb confirms delivery, Actions asks
Cloudflare to clear both pages. A failed purge leaves the release running.
After a failure or manual rollback, use Custom Purge by URL for
`https://jambofinance.com/en` and `https://jambofinance.com/sw`.
Verify a fresh page then a cache hit for each language. If a private
response is reused, disable the homepage exception first and clear both URLs.

For the one-draft exercise, the owner uses the private [Terminal handoff](leaseweb-terminal-handoff.txt).
`scanner-install` checks the running website and the exact saved release before
accepting new delivery tools. Actions stages the scanner and tests Linux
isolation. Only `upload-start` opens the test, using the same four images
and two temporary storage logins. The [updater](../../infrastructure/refresh-scanner.py)
checks signed definitions, clean examples and a blocked example before
activation. Hourly updates leave unchanged expiry dates intact. `upload-stop`
restores Web first and keeps the scanner if work remains. Hold releases
until the original pair is restored. Use `pnpm test ci-runtime document-worker-release`
for offline recovery and the [native check](../../apps/web/scripts/apply-neon-development.md#native-scanner-check)
on the exact Linux image.
Keep the original November package for recovery of the host tools.
The [Leaseweb Edge Field Guide](<../../../jambo-codex-dev-edge/output/pdf/Leaseweb Edge Field Guide.pdf#page=13>)
covers migration on pages 12–13, including Jambo Finance’s checkpoint, and
operations and recovery on pages 14–16.
The [verified host-tools package](../../docs/output/.tmp/jambo-finance-leaseweb-e97cd928-host-tools.tar.gz)
uses Leaseweb’s dedicated certificate group for shared Nginx while preserving
the saved Vefixy settings. Verify SHA-256
`42cf8f61deb51e11aa1f194661761e22e1e09cfe5b6ff86d0dc898f7be4a16b4`
before staging it.

Repeat the signed-out browser comparison using the same Chrome installation.
Set the tool root to an installed package such as Lighthouse that resolves
Puppeteer Core.

```sh
JAMBO_BROWSER_TOOL_ROOT=/path/to/installed/lighthouse pnpm test ci-runtime transfer-browser
```

## Owner-controlled application settings

Use the [Web](../../infrastructure/web.env.example) and
[worker](../../infrastructure/worker.env.example) templates and keep credentials
in owner-controlled settings. Use raw `KEY=value` with Compose 2.30+
`format: raw`. Preserve the selected database, compatible Auth secret and shared
delivery/proof keys, and run the deployed Web in `NODE_ENV=production`.

The helper verifies permissions and settings before service replacement.
Readiness checks cover TLS, database identity and role. Post-start checks cover
running configuration and public English/Kiswahili entry and session admission.
Check inbox delivery and feedback separately from public health. Restore the
saved provider and settings on rollback using the
[private release procedures](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md).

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

The optional worker-only `CASE_LARK_IMAP_PASSWORD_BASE64` key requires
the reviewed worker's silent `case-mailbox-config` check. It stays separate
from owner-approved import activation. For protected entry, saved-file
verification and recovery, use the
[owner's credential procedure](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#optional-case-lark-credential-preparation)
in the private operator reference. The local check is `pnpm test worker settings`.

### Read-only worker image inventory

The [owner's inventory procedure](../../docs/output/ses-cutover-and-archive-review-2026-11-12/zeptomail-runtime-release.md#read-only-worker-image-inventory)
matches installed image metadata to the release record before a separate
network-disabled capability check.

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
settings exist, without displaying their values. It uses the existing
deployment lock and reads only the two protected runtime files.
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
