#!/bin/bash -p
# Forced command for the dedicated github-deploy SSH key; run as that account.
set -euo pipefail
export LC_ALL=C
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

reject() { printf 'Only check or a digest-pinned deployment request is allowed.\n' >&2; exit 64; }
(( $# == 0 )) || reject
request=${SSH_ORIGINAL_COMMAND:-}
pattern='^deploy ghcr[.]io/jambo-finance/web@sha256:[0-9a-f]{64} ghcr[.]io/jambo-finance/nginx@sha256:[0-9a-f]{64}( ghcr[.]io/jambo-finance/worker@sha256:[0-9a-f]{64})? [0-9a-f]{40}$'
if [[ $request != check && ! $request =~ $pattern ]]; then reject; fi

# Forward data, never shell code. Client stdin is not used. sudo cannot prompt.
printf '%s' "$request" |
  /usr/bin/sudo -n -H /usr/local/lib/jambo-finance/deployment/receive.sh
