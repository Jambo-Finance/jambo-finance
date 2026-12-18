#!/bin/bash -p
# The only passwordless root command granted to github-deploy. No CLI arguments.
set -euo pipefail
umask 077
export LC_ALL=C
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

reject() { printf 'Deployment request refused: %s\n' "$1" >&2; exit 64; }
(( EUID == 0 )) || reject 'root receiver required'
(( $# == 0 )) || reject 'command-line arguments are forbidden'

# Check ends at EOF. Only a complete delivery header can precede binary input.
request=''
status=0
IFS= read -r -d '' -n 512 -t 5 request || status=$?
if [[ $status == 1 && $request == check ]]; then
  mode=check
elif [[ $status == 0 && $request =~ ^deliver(\ [0-9a-f]{64}){3,4}(\ [0-9a-f]{40}){2}\ [1-9][0-9]{0,9}\ [0-9a-f]{64}$ ]]; then
  mode=deploy
  read -r _ web nginx worker rest <<< "$request"
  web_image=ghcr.io/jambo-finance/web@sha256:$web
  proxy_image=ghcr.io/jambo-finance/nginx@sha256:$nginx
  worker_image=ghcr.io/jambo-finance/worker@sha256:$worker
  document_worker_image=''
  if [[ ${rest%% *} =~ ^[0-9a-f]{64}$ ]]; then
    document_worker_image=ghcr.io/jambo-finance/document-worker@sha256:${rest%% *}
    rest=${rest#* }
  fi
  read -r revision baseline bytes checksum <<< "$rest"
else
  reject 'expected check or the exact approved repositories, digests and commit'
fi

installation=/usr/local/lib/jambo-finance/deployment
# Protect the code AND its Compose inputs. No component may be a symlink or be
# writable by the deployment account through group/other directory permissions.
protected_path() {
  local path=$1 metadata owner permissions
  [[ ! -L $path && ( -d $path || -f $path ) ]] || reject "missing or linked installation path: $path"
  metadata=$(/usr/bin/stat -c '%u %a' -- "$path")
  read -r owner permissions <<< "$metadata"
  [[ $owner == 0 && $permissions =~ ^[0-7]{3,4}$ ]] || reject "installation is not root-owned: $path"
  (( (8#$permissions & 0022) == 0 )) || reject "installation is writable by group/other: $path"
}
for path in /usr /usr/local /usr/local/lib /usr/local/lib/jambo-finance "$installation" \
  "$installation/command.sh" "$installation/receive.sh" "$installation/deploy.sh" \
  "$installation/compose.web.yaml" "$installation/compose.nginx.yaml"; do
  protected_path "$path"
done
if [[ $mode == deploy && -n $worker_image ]]; then
  protected_path "$installation/compose.worker.yaml"
  protected_path "$installation/compose.web-mail.yaml"
  if [[ -n $document_worker_image ]]; then protected_path "$installation/refresh-scanner.py"; fi
fi

if [[ $mode == check ]]; then
  # Capture a single accepted release without Docker, recovery or filesystem
  # writes. Its immutable metadata is the planner's baseline, not a secret dump.
  state=/etc/jambo-finance/deployment
  baseline_revision=''
  baseline_web=''
  baseline_proxy=''
  baseline_worker=''
  baseline_document_worker=''
  baseline_staged_document_worker=''
  if [[ -e $state || -L $state ]]; then
    for path in /etc /etc/jambo-finance "$state" "$state/releases"; do
      protected_path "$path"
      [[ -d $path ]] || reject 'accepted state directory is invalid'
    done
    if [[ -e $state/current || -L $state/current ]]; then
      [[ -L $state/current && $(/usr/bin/stat -c '%u' -- "$state/current") == 0 ]] ||
        reject 'accepted release pointer must be a root-owned symlink'
      target=$(readlink "$state/current")
      [[ $target =~ ^releases/[a-z0-9-]+$ ]] || reject 'invalid accepted release pointer'
      directory=$state/$target
      protected_path "$directory"
      [[ -d $directory ]] || reject 'accepted release directory is invalid'
      protected_path "$directory/release.env"
      [[ -f $directory/release.env ]] || reject 'accepted metadata must be a regular file'

      # Clean EOF from this bounded read is required; reject NUL/truncated input.
      metadata=''
      status=0
      IFS= read -r -d '' -n 4096 -t 5 metadata < "$directory/release.env" || status=$?
      (( status == 1 )) || reject 'accepted metadata is oversized or malformed'
      seen_revision=false
      seen_web=false
      seen_proxy=false
      while IFS= read -r line; do
        case $line in
          REVISION=*)
            [[ $seen_revision == false ]] || reject 'duplicate accepted revision'
            seen_revision=true; baseline_revision=${line#REVISION=} ;;
          WEB_IMAGE=*)
            [[ $seen_web == false ]] || reject 'duplicate accepted web image'
            seen_web=true; baseline_web=${line#WEB_IMAGE=} ;;
          WORKER_IMAGE=*)
            [[ -z $baseline_worker && ${line#WORKER_IMAGE=} =~ ^ghcr[.]io/jambo-finance/worker@sha256:[0-9a-f]{64}$ ]] || reject 'invalid worker'
            baseline_worker=${line#WORKER_IMAGE=} ;;
          DOCUMENT_WORKER_IMAGE=*)
            [[ -z $baseline_document_worker$baseline_staged_document_worker && ${line#DOCUMENT_WORKER_IMAGE=} =~ ^ghcr[.]io/jambo-finance/document-worker@sha256:[0-9a-f]{64}$ ]] || reject 'invalid document worker'
            baseline_document_worker=${line#DOCUMENT_WORKER_IMAGE=} ;;
          STAGED_DOCUMENT_WORKER_IMAGE=*)
            [[ -z $baseline_document_worker$baseline_staged_document_worker && ${line#STAGED_DOCUMENT_WORKER_IMAGE=} =~ ^ghcr[.]io/jambo-finance/document-worker@sha256:[0-9a-f]{64}$ ]] || reject 'invalid staged document worker'
            baseline_staged_document_worker=${line#STAGED_DOCUMENT_WORKER_IMAGE=} ;;
          PROXY_IMAGE=*)
            [[ $seen_proxy == false ]] || reject 'duplicate accepted proxy image'
            seen_proxy=true; baseline_proxy=${line#PROXY_IMAGE=} ;;
        esac
      done <<< "$metadata"
      [[ $seen_revision == true && $seen_web == true && $seen_proxy == true ]] ||
        reject 'accepted metadata is incomplete'
      if [[ $baseline_revision == legacy ]]; then
        [[ $baseline_web =~ ^jambo-finance-web:recovery-[a-z0-9-]+$ &&
          $baseline_proxy =~ ^jambo-finance-nginx:recovery-[a-z0-9-]+$ ]] ||
          reject 'legacy accepted metadata is malformed'
        baseline_revision=''
      else
        [[ $baseline_revision =~ ^[0-9a-f]{40}$ &&
          $baseline_web =~ ^ghcr[.]io/jambo-finance/web@sha256:[0-9a-f]{64}$ &&
          $baseline_proxy =~ ^ghcr[.]io/jambo-finance/nginx@sha256:[0-9a-f]{64}$ ]] ||
          reject 'accepted metadata has invalid image references or revision'
      fi
    fi
  fi
  printf 'Restricted SSH and sudo entrypoint ready; no deployment was started.\n'
  if [[ -n $baseline_revision ]]; then
    printf 'JAMBO_BASELINE_REVISION=%s\nJAMBO_BASELINE_WEB_IMAGE=%s\nJAMBO_BASELINE_PROXY_IMAGE=%s\n' \
      "$baseline_revision" "$baseline_web" "$baseline_proxy"
  fi
  [[ -z $baseline_worker ]] || printf 'JAMBO_BASELINE_WORKER_IMAGE=%s\n' "$baseline_worker"
  [[ -z $baseline_document_worker ]] || printf 'JAMBO_BASELINE_DOCUMENT_WORKER_IMAGE=%s\n' "$baseline_document_worker"
  [[ -z $baseline_staged_document_worker ]] || printf 'JAMBO_BASELINE_STAGED_DOCUMENT_WORKER_IMAGE=%s\n' "$baseline_staged_document_worker"
  echo JAMBO_TRANSFER=1
  echo JAMBO_DOCUMENT_TRANSFER=1
  echo JAMBO_SCANNER_REFRESH=1
  exit 0
fi

# Avoid first-adoption behavior over SSH: an administrator must own that step.
[[ -L /etc/jambo-finance/deployment/current ]] || reject 'an accepted baseline is required'
protected_path "$installation/transfer.py"
exec 8<"$installation/receive.sh"
flock -n 8 || reject 'delivery in progress'
images=("$web_image" "$proxy_image" "$worker_image")
args=("${images[@]}" "$revision")
if [[ -n $document_worker_image ]]; then
  images+=("$document_worker_image")
  args+=("$document_worker_image")
fi
/usr/bin/env -i HOME=/root PATH="$PATH" LC_ALL=C /usr/bin/python3 -IB "$installation/transfer.py" \
  "$revision" "$baseline" "$bytes" "$checksum" "${images[@]}"
exec </dev/null
cd /
# Neither inherited variables nor the checkout's contents control root execution.
# Keep the existing helper's locking, acceptance, rollback and retention behavior.
exec /usr/bin/env -i HOME=/root PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C \
  /bin/bash --noprofile --norc "$installation/deploy.sh" "${args[@]}"
