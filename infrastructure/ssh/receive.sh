#!/bin/bash -p
# The only passwordless root command granted to github-deploy. No CLI arguments.
set -euo pipefail
umask 077
export LC_ALL=C
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

reject() { printf 'Deployment request refused: %s\n' "$1" >&2; exit 64; }
(( EUID == 0 )) || reject 'root receiver required'
(( $# == 0 )) || reject 'command-line arguments are forbidden'

# EOF must arrive within five seconds, with fewer than 512 bytes and no NUL.
# -d '' makes NUL a delimiter rather than silently ignoring it. Reaching a NUL
# or the size limit succeeds (status 0), which we reject; clean EOF is status 1.
request=''
status=0
IFS= read -r -d '' -n 512 -t 5 request || status=$?
(( status == 1 )) || reject 'oversized, NUL-containing or unfinished input'
pattern='^deploy (ghcr[.]io/jambo-finance/web@sha256:[0-9a-f]{64}) (ghcr[.]io/jambo-finance/nginx@sha256:[0-9a-f]{64}) ([0-9a-f]{40})$'
if [[ $request == check ]]; then
  mode=check
elif [[ $request =~ $pattern ]]; then
  mode=deploy
  web_image=${BASH_REMATCH[1]}
  proxy_image=${BASH_REMATCH[2]}
  revision=${BASH_REMATCH[3]}
else
  reject 'expected check or the exact approved repositories, digests and commit'
fi

installation=/usr/local/lib/jambo-finance/deployment
# Protect the code AND its Compose inputs. No component may be a symlink or be
# writable by the deployment account through group/other directory permissions.
for path in /usr /usr/local /usr/local/lib /usr/local/lib/jambo-finance "$installation" \
  "$installation/command.sh" "$installation/receive.sh" "$installation/deploy.sh" \
  "$installation/compose.web.yaml" "$installation/compose.nginx.yaml"; do
  [[ ! -L $path && ( -d $path || -f $path ) ]] || reject "missing or linked installation path: $path"
  metadata=$(/usr/bin/stat -c '%u %a' -- "$path")
  read -r owner permissions <<< "$metadata"
  [[ $owner == 0 && $permissions =~ ^[0-7]{3,4}$ ]] || reject "installation is not root-owned: $path"
  (( (8#$permissions & 0022) == 0 )) || reject "installation is writable by group/other: $path"
done

if [[ $mode == check ]]; then
  printf 'Restricted SSH and sudo entrypoint ready; no deployment was started.\n'
  exit 0
fi

# Avoid first-adoption behavior over SSH: an administrator must own that step.
[[ -L /etc/jambo-finance/deployment/current ]] || reject 'an accepted baseline is required'
cd /
# Neither inherited variables nor the checkout's contents control root execution.
# Keep the existing helper's locking, acceptance, rollback and retention behavior.
exec /usr/bin/env -i HOME=/root PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C \
  /bin/bash --noprofile --norc "$installation/deploy.sh" "$web_image" "$proxy_image" "$revision"
