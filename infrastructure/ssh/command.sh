#!/bin/bash -p
# Forced command for the dedicated github-deploy SSH key; run as that account.
set -euo pipefail
export LC_ALL=C
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

reject() { printf 'Only check or a digest-pinned deployment request is allowed.\n' >&2; exit 64; }
(( $# == 0 )) || reject
request=${SSH_ORIGINAL_COMMAND:-}
receiver=/usr/local/lib/jambo-finance/deployment/receive.sh
if [[ $request == check ]]; then
  printf check | /usr/bin/sudo -n -H "$receiver"
  exit
fi
[[ $request =~ ^deliver(\ [0-9a-f]{64}){3,4}(\ [0-9a-f]{40}){2}\ [1-9][0-9]{0,9}\ [0-9a-f]{64}$ ]] || reject
{ printf '%s\0' "$request"; cat; } | /usr/bin/sudo -n -H "$receiver"
