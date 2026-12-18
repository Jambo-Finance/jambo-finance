#!/usr/bin/env bash
# Image-only production deployment. Run with sudo -H; never builds on this VPS.
set -Eeuo pipefail
umask 077
export LC_ALL=C

stop() { printf '%s\n' "$1" >&2; exit 1; }
usage() {
  printf 'Usage: sudo -H bash %s [--clear-build-cache] WEB_IMAGE PROXY_IMAGE WORKER_IMAGE SOURCE_COMMIT [DOCUMENT_WORKER_IMAGE]\n' "$0" >&2
  printf '       sudo -H bash %s --rehearse-rollback CURRENT_RELEASE PREVIOUS_RELEASE\n' "$0" >&2
  printf '       sudo -H bash %s --rehearse-edge-rollback CURRENT_RELEASE PREVIOUS_RELEASE\n' "$0" >&2
  printf '       sudo -H bash %s --rollback-staff-notices CURRENT_RELEASE PREVIOUS_RELEASE\n' "$0" >&2
  printf '       sudo -H bash %s --start-upload-test | --end-upload-test SOURCE_COMMIT\n' "$0"
  printf '       sudo -H bash %s --refresh-scanner | --recover-only\n' "$0" >&2
  printf 'Images: full ghcr.io/jambo-finance/...@sha256: digest or downloaded sha256: image ID.\n' >&2
  exit 2
}

(( EUID == 0 )) || stop 'Run with sudo -H.'
clear_cache=false
mode=deploy
delivered_document_image=''
case ${1:-} in
  --start-upload-test) mode=start-test ;;
  --end-upload-test) mode=end-test ;;
  --refresh-scanner) mode=scanner-refresh ;;
  --recover-only) mode=recover-only ;;
  --rehearse-rollback) mode=rehearse ;;
  --rehearse-edge-rollback) mode=edge-rehearsal ;;
  --rollback-staff-notices) mode=staff-rollback ;;
esac
if [[ $mode == scanner-refresh || $mode == recover-only ]]; then
  (( $# == 1 )) || usage
elif [[ $mode == start-test || $mode == end-test ]]; then
  (( $# == 2 )) && [[ $2 =~ ^[0-9a-f]{40}$ ]] || usage
  revision=$2
elif [[ $mode != deploy ]]; then
  (( $# == 3 )) || usage
  reviewed_current=$2
  reviewed_previous=$3
else
  if [[ ${1:-} == --clear-build-cache ]]; then clear_cache=true; shift; fi
  (( $# == 4 || $# == 5 )) || usage
  if (( $# == 5 )); then
    [[ $5 =~ ^ghcr[.]io/jambo-finance/document-worker@sha256:[0-9a-f]{64}$ ]] || usage
    delivered_document_image=$5
  fi
  revision=$4
  [[ $revision =~ ^[0-9a-f]{40}$ ]] || usage
  [[ -n $3 ]] || usage
fi
source_directory=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
state=/etc/jambo-finance/deployment
runtime_source=/etc/jambo-finance/runtime/web.env
worker_runtime_source=/etc/jambo-finance/runtime/worker.env
document_runtime_source=/etc/jambo-finance/runtime/document-worker.env
document_image_source=/etc/jambo-finance/runtime/document-worker-image.env
runtime_check_container=''
runtime_claim_gate=false
baseline_directory=''

# Explicit local daemon/credential location; inherited shell variables must not
# silently override a saved release's Compose interpolation values.
docker() { command docker --config /root/.docker --host unix:///var/run/docker.sock "$@"; }
unset WEB_IMAGE PROXY_IMAGE WORKER_IMAGE TLS_GID COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES
unset DOCUMENT_WORKER_IMAGE DOCUMENT_PROFILE_VOLUME DOCUMENT_PROFILE_EXTERNAL
unset COMPOSE_ENV_FILES COMPOSE_DISABLE_ENV_FILE DOCKER_CONTEXT DOCKER_HOST
install -d -o root -g root -m 0700 "$state" "$state/releases"
if [[ $mode == scanner-refresh || $mode == recover-only || $mode == start-test || $mode == end-test ]]; then
  exec 8<"$source_directory/receive.sh"
  flock -n 8 || stop 'A delivery is in progress. Leave the accepted release running.'
fi
exec 9>/run/lock/jambo-finance-deploy.lock
flock -n 9 || stop 'Another deployment is running.'
if [[ $mode == scanner-refresh && ( -e $state/pending || -L $state/pending ) ]]; then
  [[ -f $state/pending && ! -L $state/pending && $(<"$state/pending") =~ ^[a-z0-9-]+\ [a-z0-9-]+\ [a-z0-9-]+\ (scanner-refresh|upload-close|upload-open)$ ]] ||
    stop 'Finish deployment recovery before updating the scanner.'
fi

edge_settings=/etc/jambo-finance/leaseweb
edge_compose=compose.nginx.leaseweb.yaml
shared_edge=false
edge_tls_gid=''
# GNU stat returns one record per path. Keep all the checks in one call.
protected_paths() {
  local scope=$1 metadata path owner permissions count=0
  shift
  for path; do [[ ! -L $path && ( -d $path || -f $path ) ]] || return 1; done
  metadata=$(stat -c '%u %a' -- "$@") || return 1
  while read -r owner permissions; do
    [[ $owner == 0 && $permissions =~ ^[0-7]{3,4}$ ]] && (( (8#$permissions & 0022) == 0 )) || return 1
    case $scope:$count in
      runtime:0) [[ $permissions == 600 ]] || return 1 ;;
      runtime:1) [[ $permissions == 700 ]] || return 1 ;;
    esac
    count=$((count + 1))
  done <<< "$metadata"
  (( count == $# ))
}
protected_edge_file() { [[ -f $1 ]] && protected_paths edge "$1"; }
shared_edge_tls_gid() {
  local named gid indexed
  if named=$(getent group jambo-finance-tls) &&
     [[ $named =~ ^jambo-finance-tls:[^:]*:([1-9][0-9]*):[^:]*$ ]]; then
    gid=${BASH_REMATCH[1]}
    if indexed=$(getent group "$gid") && [[ $indexed =~ ^jambo-finance-tls:[^:]*:${gid}:[^:]*$ ]]; then
      printf '%s\n' "$gid"
      return 0
    fi
  fi
  printf 'Shared-edge TLS requires a dedicated nonzero jambo-finance-tls group ID.\n' >&2; return 1
}
# A copied accepted snapshot also identifies this host's required topology.
# A missing host profile or incomplete recovery copy must never revert to
# Docker's standalone 80/443 bindings.
if [[ -e $edge_settings || -L $edge_settings ||
      -e $state/current/$edge_compose || -L $state/current/$edge_compose ||
      -e $state/previous/$edge_compose || -L $state/previous/$edge_compose ]]; then
  shared_edge=true
  [[ -d $edge_settings ]] && protected_paths edge /etc /etc/jambo-finance "$edge_settings" || exit 1
  for path in "$edge_settings/$edge_compose" "$edge_settings/upstream-ca.pem" \
    "$edge_settings/probe.pem" "$edge_settings/probe.key"; do
    protected_edge_file "$path" || stop 'Shared-edge configuration is incomplete or unprotected.'
  done
  [[ $(stat -c '%a' -- "$edge_settings/probe.key") == 600 ]]
  for path in "$state/current" "$state/previous"; do
    if [[ -e $path || -L $path ]]; then
      protected_edge_file "$path/$edge_compose" || stop 'Accepted release lacks its protected shared-edge routing.'
    fi
  done
  [[ $clear_cache == false ]] || stop 'Host-wide cache cleanup is disabled on the shared edge.'
  edge_tls_gid=$(shared_edge_tls_gid) || exit 1
fi

# Read validated, newline-prefixed data into trusted local names (variable:KEY).
# All values stay literal, including spaces, quotes, dollar signs and equals.
read_fields() {
  local data=$1 spec tail
  shift
  for spec; do
    tail=${data#*$'\n'"${spec#*:}="}
    if [[ $tail == "$data" ]]; then tail=''; fi
    printf -v "${spec%%:*}" '%s' "${tail%%$'\n'*}"
  done
}
value() {
  local line
  while IFS= read -r line || [[ -n $line ]]; do
    if [[ $line == "$2="* ]]; then printf '%s\n' "${line#*=}"; fi
  done < "$1/release.env"
}
release_path() {
  [[ $1 =~ ^[a-z0-9-]+$ ]] || return 1
  [[ -d $state/releases/$1 && ! -L $state/releases/$1 ]] || return 1
  printf '%s/releases/%s\n' "$state" "$1"
}
pointer() {
  local target
  [[ -L $state/$1 ]] || return 1
  target=$(readlink "$state/$1") || return 1
  [[ $target == releases/* && $target != */*/* ]] || return 1
  release_path "${target#releases/}" >/dev/null || return 1
  printf '%s\n' "${target#releases/}"
}
write_pending() {
  printf '%s\n' "$*" > "$state/.pending-$$" && mv -T "$state/.pending-$$" "$state/pending"
}
set_pointer() {
  ln -s "releases/$2" "$state/.$1-$$" || return 1
  mv -Tf "$state/.$1-$$" "$state/$1"
}
compose() {
  local -a files=(--file "$1/compose.$2.yaml")
  if [[ $2 == nginx && $shared_edge == true ]]; then
    protected_edge_file "$1/$edge_compose" || { printf 'Missing protected release routing.\n' >&2; return 1; }
    files+=(--file "$1/$edge_compose")
    # Copied snapshots retain the source GID. Only shared Nginx uses the
    # destination host's certificate group when Compose interpolates it.
    local -x TLS_GID="$edge_tls_gid"
  fi
  if [[ $2 == web ]] && has_worker "$1"; then files+=(--file "$1/compose.web-mail.yaml"); fi
  # Bind the directories so atomic session replacements survive rotation.
  # Saved releases and settings-only probes never contain credentials.
  if [[ $2 == web ]] && has_documents "$1"; then
    docker compose --project-name jambo-finance-web --env-file "$1/release.env" "${files[@]}" \
      --file - --profile documents "${@:3}" <<'DOCUMENT_MOUNTS'
services:
  web:
    volumes:
      - type: bind
        source: /run/jambo-finance-aws/web
        target: /run/jambo-finance-aws
        read_only: true
        bind: {create_host_path: false}
  document-worker:
    volumes:
      - type: bind
        source: /run/jambo-finance-aws/scanner
        target: /run/jambo-finance-aws
        read_only: true
        bind: {create_host_path: false}
DOCUMENT_MOUNTS
    return $?
  fi
  docker compose --project-name "jambo-finance-$2" --env-file "$1/release.env" "${files[@]}" "${@:3}"
}

# Private settings use literal KEY=value lines, never shell source/eval. Reject
# unsafe process overrides before Docker/Node sees them (including NODE_OPTIONS).
check_runtime_file() {
  local file=$1 scope=${2:-web} transport=${3:-ses} path content='' status=0 line key seen=' '
  local feedback_enabled=false feedback_keys=0 feedback_agent
  local feedback_agent_pattern='^[A-Za-z0-9._:-]+$'
  local feedback_secret_pattern='^[!-~]+$'
  local feedback_database_pattern='^postgresql://jambo_mail_feedback_writer:[^@/?#[:space:]]+@ep-[a-z0-9-]+-pooler(\.c-[0-9]+)?\.[a-z0-9-]+\.(aws|azure)\.neon\.tech(:5432)?/[A-Za-z0-9_-]+\?sslmode=verify-full(&channel_binding=require)?$'
  local -a paths=("$file")
  [[ -f $file && $file == /*/* ]] || { printf 'Runtime settings must be a protected regular file.\n' >&2; return 1; }
  path=${file%/*}
  while [[ -n $path ]]; do paths+=("$path"); path=${path%/*}; done
  protected_paths runtime "${paths[@]}" ||
    { printf 'Runtime settings require a protected root-owned path, file mode 600 and directory mode 700.\n' >&2; return 1; }
  IFS= read -r -d '' -n 65536 content < "$file" || status=$?
  (( status == 1 )) || { printf 'Runtime settings are oversized or contain NUL.\n' >&2; return 1; }
  while IFS= read -r line || [[ -n $line ]]; do
    [[ -n $line && $line != \#* ]] || continue
    if [[ $line == *[[:cntrl:]]* || ! $line =~ ^[A-Z][A-Z0-9_]*= ]]; then
      printf 'Runtime settings require literal single-line KEY=value entries.\n' >&2; return 1;
    fi
    key=${line%%=*}
    case $transport:$scope:$key in
      zeptomail:documents:DATABASE_URL|zeptomail:documents:DOCUMENT_PROCESSOR_DATABASE_URL|zeptomail:documents:JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT) ;;
      zeptomail:document-image:DOCUMENT_WORKER_IMAGE|zeptomail:document-image:DOCUMENT_PROFILE_VOLUME|zeptomail:document-image:DOCUMENT_APPROVED_REVISION) ;;
      *:documents:*|*:document-image:*) printf 'Unsupported document worker setting.\n' >&2; return 1 ;;
      zeptomail:web:JAMBO_INTAKE_DOCUMENT_DEPLOYMENT|zeptomail:web:JAMBO_DOCUMENT_WAKE_SOCKET_PATH|zeptomail:web:JAMBO_DEVELOPMENT_UPLOAD_TARGET) ;;
      zeptomail:web:JAMBO_PREPARATION_QUOTE_DEPLOYMENT) ;;
      zeptomail:web:JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID)
        [[ ${line#*=} =~ ^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$ ]] ||
          { printf 'Invalid Intake approval reference.\n' >&2; return 1; } ;;
      *:*:PUBLIC_APP_ORIGIN|*:*:MAIL_DELIVERY_KEY|*:*:DATABASE_URL) ;;
      ses:*:AWS_REGION|ses:*:SES_FROM_ADDRESS|ses:*:SES_CONFIGURATION_SET|ses:*:SES_REPLY_TO_ADDRESS|ses:*:SES_FEEDBACK_ADDRESS|ses:*:AWS_ACCESS_KEY_ID|ses:*:AWS_SECRET_ACCESS_KEY|ses:*:AWS_SESSION_TOKEN) ;;
      zeptomail:*:ZEPTOMAIL_API_URL|zeptomail:*:ZEPTOMAIL_FROM_ADDRESS|zeptomail:*:ZEPTOMAIL_REPLY_TO_ADDRESS|zeptomail:*:ZEPTOMAIL_SEND_TOKEN|zeptomail:*:CASE_NOTICE_READER_SOCKET_PATH) ;;
      zeptomail:web:ZEPTOMAIL_FEEDBACK_ENABLED)
        feedback_enabled=${line#*=}
        [[ $feedback_enabled == true || $feedback_enabled == false ]] ||
          { printf 'ZeptoMail feedback must use true or false.\n' >&2; return 1; } ;;
      zeptomail:web:ZEPTOMAIL_FEEDBACK_AGENT_KEY)
        feedback_agent=${line#*=}
        [[ $feedback_agent =~ $feedback_agent_pattern && ${#feedback_agent} -le 512 ]] ||
          { printf 'ZeptoMail feedback requires a valid Agent key.\n' >&2; return 1; }
        feedback_keys=$((feedback_keys + 1)) ;;
      zeptomail:web:ZEPTOMAIL_FEEDBACK_SIGNING_KEY)
        [[ ${line#*=} =~ $feedback_secret_pattern ]] ||
          { printf 'ZeptoMail feedback requires a nonempty raw signing key.\n' >&2; return 1; }
        feedback_keys=$((feedback_keys + 1)) ;;
      zeptomail:web:ZEPTOMAIL_FEEDBACK_DATABASE_URL)
        [[ ${line#*=} =~ $feedback_database_pattern ]] ||
          { printf 'ZeptoMail feedback requires the dedicated pooled writer role and verified TLS.\n' >&2; return 1; }
        feedback_keys=$((feedback_keys + 1)) ;;
      zeptomail:worker:CASE_EMAIL_REFERENCE_CAPTURE_ENABLED)
        [[ ${line#*=} == true || ${line#*=} == false ]] ||
          { printf 'Reference capture must use true or false.\n' >&2; return 1; } ;;
      zeptomail:web:JAMBO_REVIEW_READY_MAIL_ENABLED|zeptomail:web:CASE_SUPPORT_QUEUE_NOTICE_ENABLED|zeptomail:web:GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED|zeptomail:web:GENERAL_SUPPORT_STAFF_NOTICES_ENABLED|zeptomail:*:STAFF_NOTICE_DELIVERY_ENABLED|zeptomail:*:STAFF_WEB_PUSH_ENABLED|\
      zeptomail:web:JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED|*:web:JAMBO_CUSTOMER_REGISTRATION_ENABLED|*:web:JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED)
        [[ ${line#*=} == true || ${line#*=} == false ]] ||
          { printf '%s requires true or false.\n' "$key" >&2; return 1; } ;;
      zeptomail:*:STAFF_WEB_PUSH_PUBLIC_KEY|zeptomail:worker:STAFF_WEB_PUSH_PRIVATE_KEY|zeptomail:worker:STAFF_WEB_PUSH_SUBJECT) ;;
      *:web:BETTER_AUTH_URL|*:web:BETTER_AUTH_SECRET|*:web:GENERAL_SUPPORT_PROOF_KEY|*:web:MAIL_WAKE_RELAY_SECRET|*:web:JAMBO_CUSTOMER_RELEASE_TARGET|*:web:JAMBO_REVIEWED_RETURN_DEPLOYMENT) ;;
      *:worker:MAIL_POLL_SECONDS|*:worker:MAIL_WORKER_CONCURRENCY|*:worker:MAIL_SEND_STARTS_PER_SECOND) ;;
      *:worker:CASE_LARK_IMAP_PASSWORD_BASE64) ;;
      zeptomail:worker:ZEPTOMAIL_REFERENCE_CLIENT_ID|zeptomail:worker:ZEPTOMAIL_REFERENCE_CLIENT_SECRET|zeptomail:worker:ZEPTOMAIL_REFERENCE_REFRESH_TOKEN|zeptomail:worker:ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY|zeptomail:worker:CASE_EMAIL_REFERENCE_DATABASE_URL|zeptomail:worker:CASE_EMAIL_REFERENCE_CAPTURE_SINCE) ;;
      *) printf 'Runtime settings contain an unsupported key.\n' >&2; return 1 ;;
    esac
    [[ $seen != *" $key "* ]] || { printf 'Runtime settings contain a duplicate key.\n' >&2; return 1; }
    seen+="$key "
  done <<< "$content"
  if [[ $feedback_enabled == true || $feedback_keys != 0 ]] && [[ $feedback_keys != 3 ]]; then
    printf 'ZeptoMail feedback requires the complete Web settings bundle.\n' >&2; return 1
  fi
}
check_staff_pair() {
  local web=$1 worker=$2 public_key worker_public private_key subject
  local web_push worker_push delivery personal queue case_queue consumer
  web=$'\n'"$(<"$web")" && worker=$'\n'"$(<"$worker")" || return 1
  read_fields "$web" personal:GENERAL_SUPPORT_STAFF_NOTICES_ENABLED queue:GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED \
    case_queue:CASE_SUPPORT_QUEUE_NOTICE_ENABLED delivery:STAFF_NOTICE_DELIVERY_ENABLED \
    web_push:STAFF_WEB_PUSH_ENABLED public_key:STAFF_WEB_PUSH_PUBLIC_KEY || return 1
  read_fields "$worker" consumer:STAFF_NOTICE_DELIVERY_ENABLED worker_push:STAFF_WEB_PUSH_ENABLED \
    worker_public:STAFF_WEB_PUSH_PUBLIC_KEY private_key:STAFF_WEB_PUSH_PRIVATE_KEY subject:STAFF_WEB_PUSH_SUBJECT || return 1
  if [[ $delivery == true && $personal != true ]] ||
     [[ ( $queue == true || $case_queue == true || $personal == true || $worker_push == true ) && $consumer != true ]]; then
    printf 'Staff notice producers require the compatible Staff consumer and matching notice flags.\n' >&2; return 1
  fi
  if [[ $web_push == true && ( $delivery != true || $worker_push != true ) ]]; then
    printf 'Web Push requires enabled Staff delivery and the configured worker.\n' >&2; return 1
  fi
  if [[ $worker_push == true ]]; then
    local public_pattern='^B[A-Za-z0-9_-]{85}[AEIMQUYcgkosw048]$'
    local private_pattern='^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'
    local subject_pattern='^mailto:[^@[:space:],;<>]+@[^@[:space:],;<>]+\.[^@[:space:],;<>]+$'
    [[ $worker_public =~ $public_pattern && $private_key =~ $private_pattern && $subject =~ $subject_pattern ]] ||
      { printf 'Worker Push requires canonical VAPID keys and a mailto contact.\n' >&2; return 1; }
  elif [[ -n $worker_public || -n $private_key || -n $subject ]]; then
    printf 'Worker Push settings require an enabled Push consumer.\n' >&2; return 1
  fi
  if [[ ( -n $public_key && $public_key != "$worker_public" ) || ( $web_push == true && -z $public_key ) ]]; then
    printf 'Web Push must use the configured worker public key.\n' >&2; return 1
  fi
}
staff_profile() {
  if grep -Eq '^(CASE_SUPPORT_QUEUE_NOTICE_ENABLED|GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED|GENERAL_SUPPORT_STAFF_NOTICES_ENABLED)=true$' "$1/web.env"; then
    printf '%s\n' live
  elif grep -qx 'STAFF_NOTICE_DELIVERY_ENABLED=true' "$1/worker.env"; then
    printf '%s\n' bridge
  else
    printf '%s\n' gated
  fi
}
release_staff_profile() {
  local directory=$1 profile
  if ! grep -q '^STAFF_NOTICE_PROFILE=' "$directory/release.env"; then printf '%s\n' legacy; return 0; fi
  profile=$(value "$directory" STAFF_NOTICE_PROFILE)
  case $profile in gated|bridge|live) printf '%s\n' "$profile" ;; *) return 1 ;; esac
}
same_runtime() {
  local filename=${3:-web.env}
  if [[ -e $1/$filename || -L $1/$filename ]]; then
    [[ -e $2/$filename || -L $2/$filename ]] && cmp -s -- "$1/$filename" "$2/$filename"
  else
    [[ ! -e $2/$filename && ! -L $2/$filename ]]
  fi
}
has_runtime() {
  [[ -e $1/web.env || -L $1/web.env ]] || grep -Fq 'path: ./web.env' "$1/compose.web.yaml"
}
has_worker() { [[ -n $(value "$1" WORKER_IMAGE) ]]; }
has_documents() { grep -q '^DOCUMENT_WORKER_IMAGE=' "$1/release.env"; }

# Either a complete, pinned pair or the existing release without checked uploads.
# Do not pass database URLs, mail settings or long-lived keys between services.
check_document_settings() {
  local directory=$1 file=$1/document-worker.env web=$1/web.env endpoint url role pattern
  if grep -q '^STAGED_DOCUMENT_WORKER_IMAGE=' "$directory/release.env"; then
    ! has_documents "$directory" &&
      [[ $(value "$directory" STAGED_DOCUMENT_WORKER_IMAGE) =~ ^ghcr[.]io/jambo-finance/document-worker@sha256:[0-9a-f]{64}$ ]] || return 1
  fi
  local target development profile socket worker_profile queue processor
  if ! has_documents "$directory"; then
    [[ ! -e $file && ! -L $file ]] &&
      ! grep -Eq '^DOCUMENT_PROFILE_(EXTERNAL|VOLUME)=' "$directory/release.env" &&
      { [[ ! -f $web ]] || ! grep -Eq '^JAMBO_(DEVELOPMENT_UPLOAD_TARGET|INTAKE_DOCUMENT_DEPLOYMENT|DOCUMENT_WAKE_SOCKET_PATH|ORDINARY_INTAKE_RELEASE_APPROVAL_ID)=' "$web"; }
    return $?
  fi
  [[ $(release_mail_transport "$directory") == zeptomail &&
    $(value "$directory" DOCUMENT_WORKER_IMAGE) =~ ^ghcr\.io/jambo-finance/document-worker@sha256:[0-9a-f]{64}$ &&
    $(value "$directory" DOCUMENT_PROFILE_VOLUME) =~ ^jambo-finance-scanner-[0-9a-f]{64}$ &&
    $(value "$directory" DOCUMENT_PROFILE_EXTERNAL) == true &&
    $(grep -Ec '^DOCUMENT_(WORKER_IMAGE|PROFILE_VOLUME|PROFILE_EXTERNAL)=' "$directory/release.env") == 3 ]] || return 1
  check_runtime_file "$file" documents zeptomail || return 1
  read_fields $'\n'"$(<"$web")" target:JAMBO_CUSTOMER_RELEASE_TARGET profile:JAMBO_INTAKE_DOCUMENT_DEPLOYMENT \
    development:JAMBO_DEVELOPMENT_UPLOAD_TARGET socket:JAMBO_DOCUMENT_WAKE_SOCKET_PATH endpoint:DATABASE_URL
  read_fields $'\n'"$(<"$file")" queue:DATABASE_URL processor:DOCUMENT_PROCESSOR_DATABASE_URL worker_profile:JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT
  [[ -n $profile && -n $worker_profile && $socket == /run/jambo-finance-document/worker.sock ]] || return 1
  if grep -q '^JAMBO_DEVELOPMENT_UPLOAD_TARGET=' "$web"; then
    [[ -n $development ]] && grep -qx 'JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED=true' "$web" &&
      ! grep -Eq '^JAMBO_(CUSTOMER_RELEASE_TARGET|ORDINARY_INTAKE_RELEASE_APPROVAL_ID|REVIEWED_RETURN_DEPLOYMENT)=' "$web" || return 1
  else
    [[ -n $target ]] || return 1
  fi
  if grep -q '^JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID=' "$web"; then
    grep -qx 'JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED=true' "$web" || return 1
  fi
  # check_mail_pair already verifies the Web and Mail endpoint and roles.
  endpoint=${endpoint##*@}; endpoint=${endpoint/:5432\//\/}
  for role in jambo_document_queue jambo_document_processor; do
    if [[ $role == jambo_document_queue ]]; then url=$queue; else url=$processor; fi
    pattern="^postgres(ql)?://$role:"'[^@/?#[:space:]]+@[^@/?#[:space:]]+/[a-zA-Z0-9_-]+\?sslmode=verify-full(&channel_binding=require)?$'
    [[ $url =~ $pattern ]] || return 1
    url=${url##*@}; url=${url/:5432\//\/}
    [[ ${url%%\?*} == "${endpoint%%\?*}" ]] || return 1
  done
}

check_document_image() {
  local directory=$1 revision image
  revision=$(value "$directory" REVISION) || return 1
  image=$(value "$directory" DOCUMENT_WORKER_IMAGE) || return 1
  [[ $revision =~ ^[a-f0-9]{40}$ ]] && docker image inspect "$image" >/dev/null &&
    check_image "$image" node && docker volume inspect "$(value "$directory" DOCUMENT_PROFILE_VOLUME)" >/dev/null 2>&1
}
check_document_sessions() {
  local root=/run/jambo-finance-aws role folder file
  [[ -d $root && ! -L $root && $(stat -c '%u %a' -- "$root") == '0 700' ]] || return 1
  for role in web scanner; do
    folder=$root/$role
    file=$folder/credentials.json
    [[ -d $folder && ! -L $folder && -f $file && ! -L $file && -s $file &&
      $(stat -c '%u %g %a' -- "$folder" "$file") == $'0 1000 750\n0 1000 440' ]] || return 1
  done
  [[ ! $root/web/credentials.json -ef $root/scanner/credentials.json ]]
}

# A transferred scanner has its own local repository name. Never pull a
# substitute for that name or give an engine check access to real documents.
verify_document_package() {
  local image=$1
  check_image "$image" node || return 1
  docker run --rm --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,mode=0700,uid=1000,gid=1000,size=32m \
    "$image" node /app/check-mail-worker.mjs document-host || return 1
  echo "JAMBO_SCANNER_TESTED=$image"
}

# The updater only writes new, verified, read-only volumes. Replace the
# paired pins in a new candidate, never in the running or recovery snapshot.
refresh_scanner_profile() {
  local ref=$1 helper=$source_directory/refresh-scanner.py
  protected_edge_file "$helper" || return 1
  scanner_pin=$(/usr/bin/python3 -IB "$helper" "$ref") || return 1
  [[ $scanner_pin =~ ^[0-9a-f]{64}$ ]] || return 1
  printf 'JAMBO_SCANNER_VERIFIED=%s\n' "$scanner_pin"
}
retire_scanner_profiles() {
  /usr/bin/python3 -IB "$source_directory/refresh-scanner.py" --remove-superseded ||
    echo 'Previous scanner files retained. Check the update service journal.' >&2
}
select_scanner_profile() {
  local directory=$1 pin=$2 old file key
  old=$(value "$directory" DOCUMENT_PROFILE_VOLUME) || return 1
  [[ $old =~ ^jambo-finance-scanner-[a-f0-9]{64}$ && $pin =~ ^[a-f0-9]{64}$ ]] || return 1
  old=${old#jambo-finance-scanner-}
  for file in web document-worker; do
    key=JAMBO_INTAKE_DOCUMENT_DEPLOYMENT
    if [[ $file == document-worker ]]; then key=JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT; fi
    grep -Eq "^$key=.*\"processorProfileSha256\"[ ]*:[ ]*\"$old\"" "$directory/$file.env" || return 1
    sed -E "/^$key=/s/(\"processorProfileSha256\"[ ]*:[ ]*\")$old\"/\\1$pin\"/" "$directory/$file.env" > "$directory/$file.next" &&
      mv -Tf "$directory/$file.next" "$directory/$file.env" || return 1
  done
  sed "s/^DOCUMENT_PROFILE_VOLUME=jambo-finance-scanner-$old$/DOCUMENT_PROFILE_VOLUME=jambo-finance-scanner-$pin/" "$directory/release.env" > "$directory/release.next" &&
    mv -Tf "$directory/release.next" "$directory/release.env"
}

# Keep the name available to the failure trap until removal is confirmed.
finish_probe() {
  docker rm --force "$runtime_check_container" >/dev/null 2>&1 || true
  if docker inspect "$runtime_check_container" >/dev/null 2>&1; then
    printf 'Runtime check cleanup failed; release acceptance is blocked.\n' >&2; return 1
  fi
  runtime_check_container=''
}
check_document_pair() {
  local directory=$1 output status=0
  local -x JAMBO_INTAKE_DOCUMENT_DEPLOYMENT JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT DOCUMENT_PROFILE_VOLUME
  JAMBO_INTAKE_DOCUMENT_DEPLOYMENT=$(sed -n 's/^JAMBO_INTAKE_DOCUMENT_DEPLOYMENT=//p' "$directory/web.env") || return 1
  JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT=$(sed -n 's/^JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT=//p' "$directory/document-worker.env") || return 1
  DOCUMENT_PROFILE_VOLUME=$(value "$directory" DOCUMENT_PROFILE_VOLUME) || return 1
  # Never swap databases or storage under queued work. A branch move needs a separate drain.
  local -x JAMBO_PRIOR_DOCUMENT_DEPLOYMENT=''
  if [[ -n ${baseline_directory:-} && $directory != "$baseline_directory" ]]; then
    if has_documents "$baseline_directory"; then
      same_document_target "$baseline_directory" "$directory" || return 1
      read_fields $'\n'"$(<"$baseline_directory/web.env")" JAMBO_PRIOR_DOCUMENT_DEPLOYMENT:JAMBO_INTAKE_DOCUMENT_DEPLOYMENT
      [[ -n $JAMBO_PRIOR_DOCUMENT_DEPLOYMENT ]] || return 1
    elif grep -q '^JAMBO_DEVELOPMENT_UPLOAD_TARGET=' "$directory/web.env"; then
      # A matching pair of newly edited settings alone cannot establish that
      # this is the same development database as the accepted website.
      local before after
      read_fields $'\n'"$(<"$baseline_directory/web.env")" before:DATABASE_URL
      read_fields $'\n'"$(<"$directory/web.env")" after:DATABASE_URL
      [[ -n $before && ${before##*@} == "${after##*@}" ]] &&
        ! grep -q '^JAMBO_CUSTOMER_RELEASE_TARGET=' "$baseline_directory/web.env" ||
        { echo 'Keep the accepted development database and signup policy for the test draft.' >&2; return 1; }
    fi
  fi
  runtime_check_container=jambo-finance-runtime-check-$$
  output=$(timeout 15s docker --config /root/.docker --host unix:///var/run/docker.sock \
    run --network none --read-only --cap-drop ALL --security-opt no-new-privileges --rm --pull never \
    --name "$runtime_check_container" -e JAMBO_INTAKE_DOCUMENT_DEPLOYMENT -e JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT \
    -e DOCUMENT_PROFILE_VOLUME -e JAMBO_PRIOR_DOCUMENT_DEPLOYMENT --entrypoint node "$(value "$directory" WEB_IMAGE)" \
    /app/apps/web/check-runtime.mjs intake-document-pair 2>/dev/null) || status=$?
  finish_probe || return 1
  [[ $status == 0 && $output == '{"ok":true,"mode":"intake-document-pair","checks":{"intakeDocumentPair":true,"intakeDocumentProfileVolume":true},"errors":[]}' ]] ||
    { printf 'Web and scanner must agree on the selected profile, storage and separate roles.\n' >&2; return 1; }
}

check_mail_pair() {
  local web worker transport=$3 web_url worker_url relay key auth proof endpoint
  local access secret token worker_token reply worker_reply name web_value worker_value
  local key_pattern='^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$' token_pattern='^[!-~]+$'
  local -a required=(PUBLIC_APP_ORIGIN MAIL_DELIVERY_KEY)
  case $transport in
    ses) required+=(AWS_REGION SES_FROM_ADDRESS SES_CONFIGURATION_SET) ;;
    zeptomail) required+=(ZEPTOMAIL_API_URL ZEPTOMAIL_FROM_ADDRESS) ;;
    *) return 1 ;;
  esac
  web=$'\n'"$(<"$1")" && worker=$'\n'"$(<"$2")" || return 1
  for name in "${required[@]}"; do
    read_fields "$web" "web_value:$name" && read_fields "$worker" "worker_value:$name" || return 1
    [[ -n $web_value && $web_value == "$worker_value" ]] ||
      { printf 'Web and worker must have matching %s settings.\n' "$name" >&2; return 1; }
  done
  read_fields "$web" key:MAIL_DELIVERY_KEY web_url:DATABASE_URL relay:MAIL_WAKE_RELAY_SECRET \
    auth:BETTER_AUTH_SECRET proof:GENERAL_SUPPORT_PROOF_KEY token:ZEPTOMAIL_SEND_TOKEN reply:ZEPTOMAIL_REPLY_TO_ADDRESS || return 1
  read_fields "$worker" worker_url:DATABASE_URL access:AWS_ACCESS_KEY_ID secret:AWS_SECRET_ACCESS_KEY \
    worker_token:ZEPTOMAIL_SEND_TOKEN worker_reply:ZEPTOMAIL_REPLY_TO_ADDRESS || return 1
  local socket=$'\nCASE_NOTICE_READER_SOCKET_PATH=' reader=/run/jambo-finance-case-notice/reader.sock
  local request_mail review_mail approval reviewed
  read_fields "$web" request_mail:JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED review_mail:JAMBO_REVIEW_READY_MAIL_ENABLED \
    approval:JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID reviewed:JAMBO_REVIEWED_RETURN_DEPLOYMENT || return 1
  if [[ $web == *"$socket"* || $worker == *"$socket"* || $review_mail == true || $request_mail == true ]]; then
    [[ $web$'\n' == *"$socket$reader"$'\n'* && $worker$'\n' == *"$socket$reader"$'\n'* &&
       ( $request_mail != true || -n $approval ) &&
       ( -n $reviewed || ( $request_mail == true && $review_mail != true ) ) ]] ||
      { printf 'Case notices require the paired private Case notice reader and the matching release policy.\n' >&2; return 1; }
  fi
  if [[ $transport == ses ]]; then
    [[ -n $access && -n $secret ]] ||
      { printf 'Saved SES worker runtime requires its protected credential pair.\n' >&2; return 1; }
  else
    [[ $reply == "$worker_reply" ]] ||
      { printf 'Web and worker must have matching ZeptoMail Reply-To settings.\n' >&2; return 1; }
    [[ $token =~ $token_pattern && $worker_token =~ $token_pattern ]] ||
      { printf 'Both mail runtimes require a raw ZeptoMail send token.\n' >&2; return 1; }
  fi
  [[ $relay =~ $key_pattern && $relay != "$key" && $relay != "$auth" && $relay != "$proof" ]] ||
    { printf 'Web requires a dedicated canonical mail wake relay key.\n' >&2; return 1; }
  endpoint='ep-[a-z0-9-]+-pooler(\.c-[0-9]+)?\.[a-z0-9-]+\.(aws|azure)\.neon\.tech(:5432)?/[a-zA-Z0-9_-]+'
  [[ $web_url =~ ^postgres(ql)?://jambo_web:[^@]+@$endpoint\? &&
     $worker_url =~ ^postgres(ql)?://jambo_mail_worker:[A-Za-z0-9_-]{43}@$endpoint\?sslmode=verify-full(\&channel_binding=require)?$ ]] ||
    { printf 'Mail runtime requires the restricted web and worker Neon URLs and worker verify-full TLS.\n' >&2; return 1; }
  # Compare the authority and database path, independently of connection flags.
  web_url=${web_url##*@}; worker_url=${worker_url##*@}
  web_url=${web_url/:5432\//\/}; worker_url=${worker_url/:5432\//\/}
  [[ ${web_url%%\?*} == "${worker_url%%\?*}" ]] ||
    { printf 'Web and worker must target the same pooled Neon database.\n' >&2; return 1; }
}
release_mail_transport() {
  local directory=$1
  [[ -f $directory/release.env && ! -L $directory/release.env ]] || return 1
  if ! grep -q '^MAIL_TRANSPORT=' "$directory/release.env"; then
    printf '%s\n' ses
  elif [[ $(value "$directory" MAIL_TRANSPORT) == zeptomail ]]; then
    printf '%s\n' zeptomail
  else
    printf 'Unsupported saved mail transport.\n' >&2; return 1
  fi
}
check_saved_runtime() {
  local directory=$1 transport profile
  transport=$(release_mail_transport "$directory") || return 1
  profile=$(release_staff_profile "$directory") || return 1
  if has_runtime "$directory"; then
    check_runtime_file "$directory/web.env" web "$transport" || return 1
    if grep -q '^JAMBO_PREPARATION_QUOTE_DEPLOYMENT=' "$directory/web.env" &&
       ! grep -q '^JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID=' "$directory/web.env"; then
      printf 'Preparation terms require the selected Intake approval.\n' >&2; return 1
    fi
    if grep -qx 'JAMBO_CUSTOMER_REGISTRATION_ENABLED=true' "$directory/web.env" &&
       ! grep -q '^JAMBO_CUSTOMER_RELEASE_TARGET=' "$directory/web.env"; then
      printf 'Opening customer registration requires a selected customer target.\n' >&2; return 1
    fi
  elif [[ $transport == zeptomail ]]; then
    return 1
  fi
  if has_worker "$directory"; then
    [[ $(value "$directory" WORKER_IMAGE) =~ ^ghcr\.io/jambo-finance/worker@sha256:[0-9a-f]{64}$ ]] || return 1
    check_runtime_file "$directory/worker.env" worker "$transport" &&
      check_mail_pair "$directory/web.env" "$directory/worker.env" "$transport" || return 1
  elif [[ $transport == zeptomail ]]; then
    printf 'ZeptoMail releases require a worker snapshot.\n' >&2; return 1
  fi
  check_document_settings "$directory" ||
    { printf 'Document worker settings, image, restricted roles or database target do not match.\n' >&2; return 1; }
  if [[ $transport == zeptomail ]]; then
    check_staff_pair "$directory/web.env" "$directory/worker.env" || return 1
    [[ $profile != legacy ]] || profile=gated
    [[ $profile == "$(staff_profile "$directory")" ]] || return 1
  else
    [[ $profile == legacy ]] || return 1
  fi
}
has_zeptomail_feedback_settings() {
  [[ -f $1/web.env ]] && grep -Eq '^ZEPTOMAIL_FEEDBACK_(ENABLED|AGENT_KEY|SIGNING_KEY|DATABASE_URL)=' "$1/web.env"
}
has_customer_settings() {
  [[ -f $1/web.env ]] && grep -Eq '^JAMBO_(CUSTOMER_RELEASE_TARGET|CUSTOMER_REGISTRATION_ENABLED|DEVELOPMENT_UPLOAD_TARGET)=' "$1/web.env"
}
same_document_target() {
  local pattern='^JAMBO_(CUSTOMER_RELEASE_TARGET|DEVELOPMENT_UPLOAD_TARGET)=' prior current
  prior=$(grep -E "$pattern" "$1/web.env") && current=$(grep -E "$pattern" "$2/web.env") || return 1
  [[ $prior != *$'\n'* && $prior == "$current" ]] ||
    { echo 'The selected upload target or draft changed. Keep the saved release.' >&2; return 1; }
}
# Only trust complete fields in a single successful checker record. Ignore Compose chatter.
require_checks() {
  local report=$1 message=$2 field
  shift 2
  for field; do
    [[ $report == '{"ok":true,'*'"'"$field"'":true'[,\}]* ]] || { printf '%s\n' "$message" >&2; return 1; }
  done
}
check_web_report() {
  local directory=$1 mode=$2 line report='' policy=Config
  while IFS= read -r line; do
    [[ $line == '{"ok":'* ]] || continue
    [[ -z $report ]] || return 1
    report=$line
    printf '%s\n' "$line"
  done <<< "$3"
  (( $4 == 0 )) || { printf '%s\n' "$5" >&2; return 1; }
  if [[ $mode != running ]]; then
    runtime_claim_gate=false
    if [[ $report == '{"ok":true,'*'"staffClaimGate":true'[,\}]* ]]; then runtime_claim_gate=true; fi
  fi
  if has_documents "$directory"; then
    require_checks "$report" 'Web did not verify the selected upload and scanner connection.' intakeDocumentConfig documentWakeConfig || return 1
  fi
  if [[ $report == *'"officePreparationFee":true'* ]]; then
    require_checks "$report" 'This image must keep checkout closed without a direct provider link.' providerCheckoutOnly || return 1
  fi
  if [[ -f $directory/web.env ]] && grep -q '^JAMBO_DEVELOPMENT_UPLOAD_TARGET=' "$directory/web.env"; then
    has_documents "$directory" &&
      require_checks "$report" 'Web did not confirm the selected draft and restricted signup.' \
        developmentUploadTarget developmentRegistrationRestricted || return 1
    [[ $report != *'"customerReleaseTarget":true'* && $report != *'"customerRegistrationOpen":true'* ]] || return 1
  elif has_customer_settings "$directory"; then
    if grep -q '^JAMBO_CUSTOMER_RELEASE_TARGET=' "$directory/web.env"; then
      require_checks "$report" 'Customer release requires a compatible Web image and a matching production data target.' customerReleaseTarget || return 1
      policy=Held
      if grep -qx 'JAMBO_CUSTOMER_REGISTRATION_ENABLED=true' "$directory/web.env"; then policy=Open; fi
    fi
    require_checks "$report" 'Web did not confirm the saved customer registration policy.' "customerRegistration$policy" || return 1
  fi
  if has_zeptomail_feedback_settings "$directory"; then
    require_checks "$report" 'ZeptoMail feedback requires a compatible Web image and validated settings.' zeptomailFeedbackConfig || return 1
  fi
  [[ $mode != running ]] || return 0
  if [[ $mode == readiness && $report == *'"officePreparationFee":true'* ]]; then
    require_checks "$report" 'Office checkout requires its installed schema and restricted Web permissions.' \
      officePreparationFeeSchema officePreparationFeePrivileges || return 1
  fi
  while IFS= read -r line || [[ -n $line ]]; do
    case $line in
      JAMBO_REVIEWED_RETURN_DEPLOYMENT=*) require_checks "$report" 'Web did not verify reviewed return settings.' reviewedReturnDeployment || return 1 ;;
      CASE_NOTICE_READER_SOCKET_PATH=*) require_checks "$report" 'Web did not verify the Case notice reader.' caseNoticeReaderConfig || return 1 ;;
      JAMBO_REVIEW_READY_MAIL_ENABLED=*) require_checks "$report" 'Web did not verify review-ready mail.' reviewReadyMailConfig || return 1 ;;
      JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID=*) require_checks "$report" 'Web did not verify Intake selection.' ordinaryIntakeConfig || return 1 ;;
      JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED=*) require_checks "$report" 'Web did not verify document request mail.' documentRequestMailConfig || return 1 ;;
      JAMBO_PREPARATION_QUOTE_DEPLOYMENT=*) require_checks "$report" 'Web did not verify preparation terms.' preparationQuoteConfig || return 1 ;;
    esac
    [[ $mode == readiness ]] || continue
    case $line in
      JAMBO_REVIEW_READY_MAIL_ENABLED=true) require_checks "$report" 'Review-ready mail requires its schema and Web grants.' reviewReadyMailSchema reviewReadyMailPrivileges || return 1 ;;
      JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID=*) require_checks "$report" 'Intake requires current approval and restricted Web permissions.' ordinaryIntakeSchema ordinaryIntakePrivileges ordinaryIntakeApproval || return 1 ;;
      JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED=true) require_checks "$report" 'Document requests require request and mail permissions.' documentRequestMailSchema documentRequestMailPrivileges || return 1 ;;
      JAMBO_PREPARATION_QUOTE_DEPLOYMENT=*) require_checks "$report" 'Preparation requires quote and file request permissions.' preparationQuoteSchema preparationQuotePrivileges || return 1 ;;
      CASE_SUPPORT_QUEUE_NOTICE_ENABLED=true) require_checks "$report" 'Case alerts require migration 0018.' caseAlertSchema || return 1 ;;
      JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED=true) require_checks "$report" 'Intake requires migration 0019 and Web grants.' guidedIntakeSchema guidedIntakePrivileges || return 1 ;;
      ZEPTOMAIL_FEEDBACK_ENABLED=true) require_checks "$report" 'Feedback requires migration 0026 and its writer.' zeptomailFeedbackSchema zeptomailFeedbackWriter || return 1 ;;
    esac
  done < "$directory/web.env"
}
check_registration_restore() {
  local source=$1 restore=$2
  if has_documents "$source" && has_documents "$restore"; then
    same_document_target "$source" "$restore" || return 1
  fi
  if [[ -f $restore/web.env ]] && grep -qx 'JAMBO_CUSTOMER_REGISTRATION_ENABLED=true' "$restore/web.env" &&
     ! grep -qx 'JAMBO_CUSTOMER_REGISTRATION_ENABLED=true' "$source/web.env"; then
    printf 'Recovery would reopen customer registration. Keep the journal for owner review.\n' >&2; return 1
  fi
}
# A one-shot check never starts the service or its dependencies. Only Web
# returns a report to the caller. The trap must see the active container name.
compose_probe() {
  local directory=$1 service=$2 mode=$3 project=web limit=15s checker=/app/check-mail-worker.mjs status=0 result
  local -a files
  runtime_check_container=jambo-finance-runtime-check-$$
  case $service in
    web) limit=40s; checker=/app/apps/web/check-runtime.mjs ;;
    worker) project=worker; runtime_check_container=jambo-finance-worker-check-$$ ;;
    document-worker) [[ $mode == document-queue-empty ]] || return 1; limit=30s ;;
    *) return 1 ;;
  esac
  files=(--file "$directory/compose.$project.yaml")
  if [[ $service == document-worker ]]; then files+=(--profile documents); fi
  if [[ $service == worker && $mode != case-reference-readiness ]]; then files+=(--file -); fi
  result=$(timeout "$limit" docker --config /root/.docker --host unix:///var/run/docker.sock \
    compose --project-name "jambo-finance-$project" --env-file "$directory/release.env" "${files[@]}" \
    run --rm --no-deps --pull never --name "$runtime_check_container" -T "$service" node "$checker" "$mode" \
    <<<'{"services":{"worker":{"network_mode":"none"}}}' 2>&1) || status=$?
  finish_probe || return 1
  if [[ $service == web ]]; then
    check_web_report "$directory" "$mode" "$result" "$status" 'Candidate runtime check failed; services have not been replaced by this check.'
  else
    (( status == 0 ))
  fi
}
runtime_check() {
  local directory=$1 mode=$2
  has_runtime "$directory" || return 0
  check_saved_runtime "$directory" || return 1
  if has_documents "$directory"; then
    check_document_sessions ||
      { echo 'Prepare separate protected Web and scanner sessions before starting uploads.' >&2; return 1; }
    check_document_image "$directory" && check_document_pair "$directory" || return 1
  fi
  compose_probe "$directory" web "$mode"
}
has_case_reference_settings() {
  grep -Eq '^(ZEPTOMAIL_REFERENCE_(CLIENT_ID|CLIENT_SECRET|REFRESH_TOKEN|MAIL_AGENT_KEY)|CASE_EMAIL_REFERENCE_(CAPTURE_ENABLED|DATABASE_URL|CAPTURE_SINCE))=' "$1/worker.env"
}
staff_worker_config() {
  local directory=$1 profile mode reference_status=0
  local -a modes=()
  profile=$(release_staff_profile "$directory") || return 1
  if [[ $profile == bridge || $profile == live ]]; then
    mode=staff-config
    if grep -qx 'CASE_SUPPORT_QUEUE_NOTICE_ENABLED=true' "$directory/web.env"; then mode=case-alert-config; fi
    modes+=("$mode")
  fi
  if grep -q '^CASE_LARK_IMAP_PASSWORD_BASE64=' "$directory/worker.env"; then modes+=(case-mailbox-config); fi
  if grep -q '^CASE_NOTICE_READER_SOCKET_PATH=' "$directory/worker.env"; then modes+=(case-notice-reader-config); fi
  has_case_reference_settings "$directory" || reference_status=$?
  (( reference_status <= 1 )) || return 1
  if (( reference_status == 0 )); then
    modes+=(case-reference-config)
    if grep -qx 'CASE_EMAIL_REFERENCE_CAPTURE_ENABLED=true' "$directory/worker.env"; then
      modes+=(case-reference-readiness)
    fi
  fi
  (( ${#modes[@]} > 0 )) || return 0
  for mode in "${modes[@]}"; do
    compose_probe "$directory" worker "$mode" ||
      { printf 'Worker configuration or image capability check failed.\n' >&2; return 1; }
  done
}
# Project/service labels survive a container rename and remain compatible with
# older saved Compose files. Exclude temporary `compose run` containers.
service_container() {
  local service=$1 project=$1 allow_missing=${2:-false} ids
  [[ $service != document-worker ]] || project=web
  ids=$(docker ps --all --quiet --no-trunc \
    --filter "label=com.docker.compose.project=jambo-finance-$project" \
    --filter "label=com.docker.compose.service=$service" \
    --filter label=com.docker.compose.oneoff=False) || return 1
  [[ -z $ids && $allow_missing == true ]] && return 0
  [[ $ids =~ ^[0-9a-f]{64}$ ]] || { printf 'Expected exactly one %s service container.\n' "$service" >&2; return 1; }
  printf '%s\n' "$ids"
}
write_release() {
  local directory=$1 image volume approved
  mkdir -m 0700 "$directory"
  printf 'WEB_IMAGE=%s\nPROXY_IMAGE=%s\nTLS_GID=%s\nREVISION=%s\n' \
    "$2" "$3" "$tls_gid" "$4" > "$directory/release.env"
  cp -- "$5/compose.web.yaml" "$5/compose.nginx.yaml" "$directory/"
  if [[ $shared_edge == true ]]; then
    install -o root -g root -m 0600 -- "$edge_settings/$edge_compose" "$directory/$edge_compose" || return 1
  fi
  install -o root -g root -m 0600 -- "$6" "$directory/web.env"
  printf 'WORKER_IMAGE=%s\nMAIL_TRANSPORT=zeptomail\n' "$worker_image" >> "$directory/release.env"
  cp -- "$5/compose.worker.yaml" "$5/compose.web-mail.yaml" "$directory/"
  install -o root -g root -m 0600 -- "$worker_runtime_source" "$directory/worker.env"
  if [[ -e $document_image_source || -L $document_image_source || -e $document_runtime_source || -L $document_runtime_source ]]; then
    check_runtime_file "$document_image_source" document-image zeptomail &&
      check_runtime_file "$document_runtime_source" documents zeptomail || return 1
    image=$(sed -n 's/^DOCUMENT_WORKER_IMAGE=//p' "$document_image_source") || return 1
    volume=$(sed -n 's/^DOCUMENT_PROFILE_VOLUME=//p' "$document_image_source") || return 1
    if grep -q '^DOCUMENT_APPROVED_REVISION=' "$document_image_source"; then
      # An owner can select the exact first source before CI knows its
      # digest. This is only for one restricted development draft. The
      # delivered image and signed profile were both verified above.
      approved=$(sed -n 's/^DOCUMENT_APPROVED_REVISION=//p' "$document_image_source") || return 1
      [[ $approved =~ ^[a-f0-9]{40}$ && -n ${delivered_document_image:-} && -n ${baseline_directory:-} &&
         ${scanner_pin:-} =~ ^[a-f0-9]{64}$ ]] &&
        ! grep -q '^DOCUMENT_WORKER_IMAGE=' "$document_image_source" &&
        grep -q '^JAMBO_DEVELOPMENT_UPLOAD_TARGET=.' "$directory/web.env" &&
        { has_documents "$baseline_directory" || [[ $approved == "$4" ]]; } ||
        { echo 'Check the first approved upload revision and the selected draft.' >&2; return 1; }
      image=$delivered_document_image
    fi
    [[ $image =~ ^ghcr\.io/jambo-finance/document-worker@sha256:[0-9a-f]{64}$ &&
       $volume =~ ^jambo-finance-scanner-[0-9a-f]{64}$ ]] || return 1
    if [[ -n ${delivered_document_image:-} ]]; then
      # First activation must match the owner's reviewed image. Subsequent
      # releases use their own exact worker, retaining the saved older one.
      if [[ -z ${baseline_directory:-} ]] || ! has_documents "$baseline_directory"; then
        [[ $image == "$delivered_document_image" ]] || { echo 'First scanner image differs from the owner selection.' >&2; return 1; }
      fi
      image=$delivered_document_image
    fi
    install -o root -g root -m 0600 -- "$document_runtime_source" "$directory/document-worker.env" || return 1
    printf 'DOCUMENT_WORKER_IMAGE=%s\nDOCUMENT_PROFILE_VOLUME=%s\nDOCUMENT_PROFILE_EXTERNAL=true\n' \
      "$image" "$volume" >> "$directory/release.env"
  elif [[ -n ${delivered_document_image:-} ]]; then
    printf 'STAGED_DOCUMENT_WORKER_IMAGE=%s\n' "$delivered_document_image" >> "$directory/release.env"
  fi
  local profile
  profile=$(staff_profile "$directory") || return 1
  if [[ $profile != gated ]]; then printf 'STAFF_NOTICE_PROFILE=%s\n' "$profile" >> "$directory/release.env"; fi
  check_saved_runtime "$directory"
}
ensure_image() {
  docker image inspect "$1" >/dev/null 2>&1 || docker pull "$1" || return 1
}
resolve_image() {
  local selector=$1 repository=$2 references reference selected='' count=0
  if [[ $selector =~ ^ghcr\.io/jambo-finance/(web|nginx|worker)@sha256:[0-9a-f]{64}$ && $selector == "$repository@"* ]]; then
    ensure_image "$selector" >&2 || return 1
    printf '%s\n' "$selector"
  elif [[ $selector =~ ^sha256:[0-9a-f]{64}$ ]]; then
    references=$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$selector") || return 1
    while IFS= read -r reference; do
      if [[ $reference == "$repository@sha256:"* && ${reference#*@sha256:} =~ ^[0-9a-f]{64}$ ]]; then
        selected=$reference; count=$((count + 1))
      fi
    done <<< "$references"
    (( count == 1 )) || { printf 'Expected exactly one registry digest for %s.\n' "$repository" >&2; return 1; }
    printf '%s\n' "$selected"
  else
    printf 'Invalid image selector for %s.\n' "$repository" >&2; return 1
  fi
}
check_image() {
  local actual platform user image_revision source extra accepted=${3:-}
  actual=$(docker image inspect --format '{{.Os}}/{{.Architecture}}|{{.Config.User}}|{{index .Config.Labels "org.opencontainers.image.revision"}}|{{index .Config.Labels "org.opencontainers.image.source"}}' "$1") || return 1
  IFS='|' read -r platform user image_revision source extra <<< "$actual"
  # A different digest must originate from this release. Reusing the exact
  # accepted-current digest preserves its genuine, older component revision.
  [[ $image_revision =~ ^[0-9a-f]{40}$ &&
    $actual == "linux/amd64|$2|$image_revision|https://github.com/Jambo-Finance/jambo-finance" &&
    ( $image_revision == "$revision" || ( -n $accepted && $1 == "$accepted" ) ) ]] ||
    { printf 'Unexpected platform, user, revision or source for %s.\n' "$1" >&2; return 1; }
}
# One immutable container ID and one inspection per service for the whole check.
running_service() {
  local selected image actual format='{{.State.Running}}|{{.State.Health.Status}}|{{.Config.Image}}' expected='true|healthy'
  selected=$(service_container "$2") && image=$(value "$1" "$3") || return 1
  if [[ $2 == nginx ]]; then format='{{.State.Running}}|{{.Config.Image}}'; expected=true; fi
  actual=$(docker inspect --format "$format" "$selected") || return 1
  [[ -n $image && $actual == "$expected|$image" ]] && printf '%s\n' "$selected"
}
check_release() {
  local directory=$1 pause_worker=${2:-false} web proxy url status attempt output
  web=$(running_service "$directory" web WEB_IMAGE) && proxy=$(running_service "$directory" nginx PROXY_IMAGE) || return 1
  if [[ $shared_edge == true ]]; then
    [[ $(docker port "$proxy") == '8443/tcp -> 127.0.0.1:18443' ]] || return 1
    docker exec "$proxy" nginx -t -c /tmp/jambo-finance-leaseweb.conf || return 1
  else
    docker exec "$proxy" nginx -t || return 1
  fi
  if [[ $pause_worker == true ]]; then
    local paused
    paused=$(service_container worker true) && [[ -z $paused ]] || return 1
  elif has_worker "$directory"; then
    running_service "$directory" worker WORKER_IMAGE >/dev/null || return 1
    docker exec "$web" node /app/check-mail-worker.mjs ||
      { printf 'Running web cannot reach the private mail worker socket.\n' >&2; return 1; }
  fi
  if has_documents "$directory"; then
    running_service "$directory" document-worker DOCUMENT_WORKER_IMAGE >/dev/null || return 1
    docker exec "$web" node /app/check-mail-worker.mjs document-ready ||
      { printf 'Web cannot confirm the private scanner queue is ready.\n' >&2; return 1; }
  fi
  for url in https://jambofinance.com/healthz https://jambofinance.com/en https://jambofinance.com/sw; do
    status=''
    for attempt in 1 2 3 4 5 6; do
      status=$(release_http_status "$url") || status=''
      [[ $status == 200 ]] && break
      sleep 2
    done
    [[ $status == 200 ]] || { printf 'Acceptance failed: %s (%s).\n' "$url" "$status" >&2; return 1; }
  done
  if has_runtime "$directory"; then
    check_saved_runtime "$directory" || return 1
    status=0
    output=$(docker exec "$web" node /app/apps/web/check-runtime.mjs config 2>&1) || status=$?
    check_web_report "$directory" running "$output" "$status" 'Running web runtime configuration check failed.' || return 1
    for url in https://jambofinance.com/en/register https://jambofinance.com/sw/register \
      https://jambofinance.com/en/sign-in https://jambofinance.com/sw/sign-in \
      https://jambofinance.com/api/auth/get-session; do
      status=$(release_http_status "$url") || status=''
      [[ $status == 200 ]] || { printf 'Auth acceptance failed: %s (%s).\n' "$url" "$status" >&2; return 1; }
    done
  fi
}
release_http_status() {
  local url=$1 status
  local -a options=(--silent --show-error --output /dev/null --write-out '%{http_code}' --connect-timeout 5 --max-time 10)
  if [[ $shared_edge == true ]]; then
    # Before DNS moves, a green public URL may still belong to the old VPS.
    # Verify the local private service with its own mTLS probe credential too.
    status=$(curl --disable "${options[@]}" --noproxy '*' --cacert "$edge_settings/upstream-ca.pem" \
      --cert "$edge_settings/probe.pem" --key "$edge_settings/probe.key" \
      --connect-to jambofinance.com:443:127.0.0.1:18443 --header 'X-Real-IP: 127.0.0.1' "$url") || return 1
    [[ $status == 200 ]] || { printf '%s' "$status"; return 1; }
  fi
  curl --disable "${options[@]}" "$url"
}
check_staff_transition() {
  local baseline=$1 target=$2 current next name before after old new
  current=$(release_staff_profile "$baseline") || return 1
  next=$(release_staff_profile "$target") || return 1
  case $current:$next in
    legacy:legacy|legacy:gated|legacy:bridge|gated:gated|gated:bridge|bridge:bridge) return 0 ;;
    bridge:live|live:live) ;;
    *) printf 'The Staff release requires an accepted, compatible Claim and worker checkpoint.\n' >&2; return 1 ;;
  esac
  if grep -qx 'CASE_SUPPORT_QUEUE_NOTICE_ENABLED=true' "$target/web.env" &&
     ! grep -qx 'CASE_SUPPORT_QUEUE_NOTICE_ENABLED=true' "$baseline/web.env"; then
    # Rollback turns off the producer but must retain a worker that can
    # safely process Case alerts that are already queued.
    [[ $current == bridge && $(value "$baseline" WORKER_IMAGE) == "$(value "$target" WORKER_IMAGE)" ]] ||
      { printf 'First Case alert activation requires the same worker in an accepted bridge.\n' >&2; return 1; }
  elif grep -qx 'CASE_SUPPORT_QUEUE_NOTICE_ENABLED=true' "$baseline/web.env" &&
       ! grep -qx 'CASE_SUPPORT_QUEUE_NOTICE_ENABLED=true' "$target/web.env"; then
    [[ $(value "$baseline" WORKER_IMAGE) == "$(value "$target" WORKER_IMAGE)" ]] ||
      { printf 'Keep the Case alert worker when disabling its producer.\n' >&2; return 1; }
  fi
  before=$'\n'"$(<"$baseline/worker.env")" && after=$'\n'"$(<"$target/worker.env")" || return 1
  for name in STAFF_WEB_PUSH_ENABLED STAFF_WEB_PUSH_PUBLIC_KEY STAFF_WEB_PUSH_PRIVATE_KEY STAFF_WEB_PUSH_SUBJECT; do
    read_fields "$before" "old:$name" && read_fields "$after" "new:$name" || return 1
    [[ $old == "$new" ]] ||
      { printf 'The saved Staff worker must retain matching Push settings for rollback.\n' >&2; return 1; }
  done
}

start_release() {
  local directory=$1 pause_worker=${2:-false} phase=${3:-restore} profile selected reference_status=0
  check_saved_runtime "$directory" || return 1
  profile=$(release_staff_profile "$directory") || return 1
  # The locked, newly written candidate just passed both preflights. Recheck
  # saved releases on every recovery, including a restart in a new process.
  if [[ $phase != staged ]]; then
    ensure_image "$(value "$directory" WEB_IMAGE)" && ensure_image "$(value "$directory" PROXY_IMAGE)" || return 1
    if has_zeptomail_feedback_settings "$directory" || has_customer_settings "$directory"; then
      runtime_check "$directory" readiness || return 1
    fi
  fi
  if has_documents "$directory"; then
    compose "$directory" web up --detach --no-deps --no-build --pull never --wait --wait-timeout 180 document-worker || return 1
  fi
  if [[ $pause_worker == false ]] && has_worker "$directory"; then
    if [[ $phase != staged ]]; then
      ensure_image "$(value "$directory" WORKER_IMAGE)" || return 1
      has_case_reference_settings "$directory" || reference_status=$?
      (( reference_status <= 1 )) || return 1
      if (( reference_status == 0 )) || grep -q '^CASE_LARK_IMAP_PASSWORD_BASE64=' "$directory/worker.env"; then
        staff_worker_config "$directory" || return 1
      fi
    fi
    compose "$directory" worker up --detach --no-deps --no-build --pull never --wait --wait-timeout 120 worker || return 1
    if [[ $profile == bridge || $profile == live ]]; then
      selected=$(service_container worker) || return 1
      docker exec "$selected" node /app/check-mail-worker.mjs staff-ready ||
        { printf 'Staff worker did not verify its configured queues before the Web switch.\n' >&2; return 1; }
    fi
  fi
  compose "$directory" web up --detach --no-deps --no-build --pull never --wait --wait-timeout 120 web || return 1
  compose "$directory" nginx up --detach --no-deps --no-build --pull never --wait --wait-timeout 30 nginx || return 1
  check_release "$directory" "$pause_worker"
}

# The first failed activation has no previous scanner. Retire the exact
# candidate only, leaving the Web project and all persistent volumes intact.
stop_document_worker() {
  local directory=$1 selected actual
  selected=$(service_container document-worker true) || return 1
  if [[ -n $selected ]]; then
    actual=$(docker inspect --format '{{.Config.Image}}' "$selected") || return 1
    [[ $actual == "$(value "$directory" DOCUMENT_WORKER_IMAGE)" ]] || return 1
  fi
  # Use the saved queue even if the interrupted scanner is stopped or missing.
  compose_probe "$directory" document-worker document-queue-empty ||
    { printf 'Document jobs may remain. Keeping the scanner and recovery journal.\n' >&2; return 1; }
  [[ -n $selected ]] || return 0
  compose "$directory" web rm --stop --force document-worker || return 1
  selected=$(service_container document-worker true) || return 1
  [[ -z $selected ]]
}

stop_interrupted_web() {
  local directory=$1 selected expected actual protected_image=''
  selected=$(service_container web true) || return 1
  [[ -n $selected ]] || return 0
  expected=$(value "$directory" WEB_IMAGE) || return 1
  [[ $expected =~ ^ghcr\.io/jambo-finance/web@sha256:[0-9a-f]{64}$ ]] || return 1
  if [[ -n ${2:-} ]]; then protected_image=$(value "$2" WEB_IMAGE) || return 1; fi
  if [[ $expected == "$protected_image" ]]; then
    # Reuse the saved Compose configuration hash to distinguish different
    # private Web snapshots on the same image. This output has no env values.
    local config_hash
    if config_hash=$(compose "$2" web config --hash web 2>/dev/null); then
      config_hash=${config_hash#web }
      actual=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$selected") || return 1
      if [[ $config_hash =~ ^[0-9a-f]{64}$ && $actual == "$config_hash" ]]; then return 0; fi
    fi
  fi
  actual=$(docker inspect --format '{{.State.Running}}|{{.Config.Image}}' "$selected") || return 1
  if [[ $actual == "true|$expected" ]]; then
    docker stop "$selected" >/dev/null || return 1
    printf 'Stopped the interrupted Web release. The recovery journal was retained.\n' >&2
  fi
}
finish_staff_rollback() {
  local live=$1 bridge=$2 current=$3
  if ! check_saved_runtime "$live" || ! check_saved_runtime "$bridge" ||
     ! same_runtime "$live" "$bridge" document-worker.env ||
     ! check_registration_restore "$live" "$bridge" ||
     [[ $(release_staff_profile "$live") != live || $(release_staff_profile "$bridge") != bridge ]] ||
     ! check_staff_transition "$bridge" "$live"; then
    stop_interrupted_web "$live" || return 1
    return 1
  fi
  if [[ $current == "${live##*/}" ]]; then
    if ! start_release "$bridge"; then
      stop_interrupted_web "$live" "$bridge" || return 1
      return 1
    fi
    set_pointer current "${bridge##*/}" || return 1
  elif [[ $current != "${bridge##*/}" ]]; then
    return 1
  elif has_customer_settings "$bridge"; then
    runtime_check "$bridge" readiness || return 1
  fi
  set_pointer previous "${live##*/}" || return 1
  rm -- "$state/pending"
}

check_edge_bridge() {
  local directory=$1 revision service field reference expected_user accepted file
  [[ $shared_edge == true ]] || return 1
  for file in release.env compose.web.yaml compose.web-mail.yaml compose.nginx.yaml compose.worker.yaml "$edge_compose"; do
    protected_edge_file "$directory/$file" || return 1
  done
  [[ $(release_staff_profile "$directory") == bridge && $(release_mail_transport "$directory") == zeptomail ]] || return 1
  check_saved_runtime "$directory" || return 1
  revision=$(value "$directory" REVISION) || return 1
  [[ $revision =~ ^[0-9a-f]{40}$ ]] || return 1
  for service in web worker nginx; do
    expected_user=node
    accepted=''
    case $service in web) field=WEB_IMAGE ;; worker) field=WORKER_IMAGE ;; nginx) field=PROXY_IMAGE; expected_user=nginx ;; esac
    reference=$(value "$directory" "$field") || return 1
    [[ $reference =~ ^ghcr\.io/jambo-finance/$service@sha256:[0-9a-f]{64}$ ]] || return 1
    # Nginx can retain an older revision at its exact saved digest.
    if [[ $service == nginx ]]; then accepted=$reference; fi
    ensure_image "$reference" && check_image "$reference" "$expected_user" "$accepted" || return 1
    compose "$directory" "$service" config --quiet || return 1
  done
  runtime_check "$directory" readiness && [[ $runtime_claim_gate == true ]] || return 1
  staff_worker_config "$directory" || return 1
  compose "$directory" nginx run --rm --no-deps --pull never -T nginx nginx -t
}

# A single development draft may use the scanner already staged with this
# release. Restore the same Web image without uploads before draining its jobs.
finish_upload_test() {
  local live=$1 saved=$2 current=$3 prior field
  prior=$(value "$live" UPLOAD_TEST_PREVIOUS) || return 1
  [[ -n $prior && $prior != "${live##*/}" && $prior != "${saved##*/}" &&
     ( $current == "${live##*/}" || $current == "${saved##*/}" ) ]] &&
    release_path "$prior" >/dev/null && check_saved_runtime "$live" && check_saved_runtime "$saved" &&
    grep -q '^JAMBO_DEVELOPMENT_UPLOAD_TARGET=' "$live/web.env" &&
    has_documents "$live" && ! has_documents "$saved" &&
    same_runtime "$live" "$saved" worker.env &&
    [[ $(value "$saved" STAGED_DOCUMENT_WORKER_IMAGE) == "$(value "$live" DOCUMENT_WORKER_IMAGE)" ]] || return 1
  for field in REVISION WEB_IMAGE PROXY_IMAGE WORKER_IMAGE; do
    [[ -n $(value "$live" "$field") && $(value "$live" "$field") == "$(value "$saved" "$field")" ]] || return 1
  done
  # The original, upload-free website can serve while the scanner finishes.
  start_release "$saved" && stop_document_worker "$live" || return 1
  if [[ -f /etc/systemd/system/jambo-finance-scanner-refresh.timer ]]; then
    systemctl disable --now jambo-finance-scanner-refresh.timer || return 1
  fi
  set_pointer current "${saved##*/}" && set_pointer previous "$prior" || return 1
  local root=/run/jambo-finance-aws item
  if [[ -e $root || -L $root ]]; then
    [[ -d $root && ! -L $root && $(stat -c '%u %a' -- "$root") == '0 700' ]] || return 1
    for item in "$root"/{web,scanner}; do
      [[ ! -L $item && ( ! -e $item || -d $item ) ]] || return 1
      rm -f -- "$item/credentials.json" || return 1
    done
    rm -f -- "$root"/{web,document-worker,document-worker-image}.env || return 1
  fi
  rm -- "$state/pending"
}

# A journal is written before replacing either service. A crash before the
# current pointer advances restores the baseline; after it advances, acceptance
# already passed and the next invocation only finishes the bookkeeping.
recover_pending() {
  local baseline candidate prior action current directory interrupted baseline_transport interrupted_transport baseline_profile interrupted_profile pause_worker=false
  [[ -f $state/pending ]] || return 0
  [[ ! -L $state/pending ]] || return 1
  read -r baseline candidate prior action < "$state/pending" || return 1
  [[ $candidate != "$baseline" && $candidate != "$prior" ]] || return 1
  directory=$(release_path "$baseline") || return 1
  interrupted=$(release_path "$candidate") || return 1
  current=$(pointer current) || return 1
  if [[ $action == edge-rehearsal && $prior == none ]]; then
    [[ $shared_edge == true && $current == "$baseline" && $(pointer previous) == "$candidate" ]] || return 1
    check_edge_bridge "$directory" && start_release "$directory" || return 1
    # Neither snapshot is disposable. Always recover to the accepted current
    # release even if power was lost partway through the previous release.
    rm -- "$state/pending"
    return $?
  fi
  if [[ $action == upload-close && $prior == none ]]; then
    finish_upload_test "$directory" "$interrupted" "$current"
    return $?
  fi
  if [[ $action == staff-rollback && $prior == none ]]; then
    finish_staff_rollback "$directory" "$interrupted" "$current"
    return $?
  fi
  if [[ $action == upload-open ]]; then
    [[ $prior != none && $(value "$interrupted" UPLOAD_TEST_PREVIOUS) == "$prior" ]] || return 1
    if [[ $current == "$baseline" ]] || ! check_document_sessions; then
      finish_upload_test "$interrupted" "$directory" "$current"
      return $?
    fi
  fi
  [[ -z $action || $action == scanner-refresh || $action == upload-open ]] || return 1
  if [[ $action == scanner-refresh ]]; then
    [[ $prior != none && $prior != "$baseline" && $(pointer previous) == "$prior" ]] &&
      has_documents "$directory" && has_documents "$interrupted" &&
      same_document_target "$directory" "$interrupted" || return 1
    # The timer is only allowed to rotate definitions for the same release.
    local field saved
    for field in REVISION WEB_IMAGE PROXY_IMAGE WORKER_IMAGE DOCUMENT_WORKER_IMAGE; do
      saved=$(value "$directory" "$field") || return 1
      [[ -n $saved && $saved == "$(value "$interrupted" "$field")" ]] || return 1
    done
  fi
  if [[ $action == scanner-refresh && -n $(value "$directory" UPLOAD_TEST_PREVIOUS) ]] && ! check_document_sessions; then
    saved=$(release_path "$prior") || return 1
    finish_upload_test "$state/releases/$current" "$saved" "$current"
    return $?
  fi
  if [[ $current == "$candidate" ]]; then
    if ! check_saved_runtime "$interrupted" ||
       { has_documents "$directory" && has_documents "$interrupted" && ! same_document_target "$directory" "$interrupted"; } ||
       { has_customer_settings "$interrupted" && ! runtime_check "$interrupted" readiness; }; then
      stop_interrupted_web "$interrupted" || return 1
      return 1
    fi
    if [[ $action != scanner-refresh ]]; then set_pointer previous "$baseline" || return 1; fi
  else
    [[ $current == "$baseline" ]] || return 1
    printf 'Restoring the last accepted release %s.\n' "$baseline"
    if ! check_saved_runtime "$directory" || ! check_saved_runtime "$interrupted"; then
      stop_interrupted_web "$interrupted" || return 1
      return 1
    fi
    check_registration_restore "$interrupted" "$directory" || return 1
    if has_documents "$interrupted" && ! has_documents "$directory"; then
      stop_interrupted_web "$interrupted" "$directory" &&
        stop_document_worker "$interrupted" || return 1
    fi
    baseline_profile=$(release_staff_profile "$directory") || return 1
    interrupted_profile=$(release_staff_profile "$interrupted") || return 1
    if ! check_staff_transition "$directory" "$interrupted" &&
       [[ $baseline_profile != legacy || $interrupted_profile != legacy ]]; then
      stop_interrupted_web "$interrupted" || return 1
      return 1
    fi
    if [[ $baseline_profile == legacy && $interrupted_profile != legacy ]]; then
      # The first gated Web may have served requests. Keep the journal and
      # avoid restoring an image that permits ordinary Staff assignment.
      stop_interrupted_web "$interrupted" || return 1
      printf 'Automatic recovery cannot restore a Web image before the Staff Claim gate.\n' >&2; return 1
    fi
    baseline_transport=$(release_mail_transport "$directory") || return 1
    interrupted_transport=$(release_mail_transport "$interrupted") || return 1
    if has_worker "$interrupted"; then
      if ! has_worker "$directory"; then
        compose "$interrupted" worker down || return 1
      elif [[ $baseline_transport == ses && $interrupted_transport == zeptomail ]]; then
        # Restore web and proxy with the saved settings, leaving the SES sender paused.
        compose "$interrupted" worker rm --stop --force worker || return 1
        pause_worker=true
      fi
    fi
    if ! start_release "$directory" "$pause_worker"; then
      if [[ $interrupted_profile != legacy ]]; then stop_interrupted_web "$interrupted" "$directory" || return 1; fi
      return 1
    fi
    if [[ $pause_worker == true ]]; then
      printf 'Previous web and proxy restored. Legacy SES worker remains paused.\n' >&2
    fi
    if [[ $prior != none ]]; then
      release_path "$prior" >/dev/null || return 1
      set_pointer previous "$prior" || return 1
    else
      rm -f -- "$state/previous" || return 1
    fi
    rm -rf -- "$state/releases/$candidate" || return 1
  fi
  rm -- "$state/pending"
}

rehearse_edge_rollback() {
  local current=$1 previous=$2 current_directory previous_directory previous_status=0
  [[ $shared_edge == true && $current != "$previous" &&
    $(pointer current) == "$current" && $(pointer previous) == "$previous" &&
    ! -e $state/pending && ! -L $state/pending ]] || return 1
  current_directory=$(release_path "$current") || return 1
  previous_directory=$(release_path "$previous") || return 1
  check_edge_bridge "$current_directory" && check_edge_bridge "$previous_directory" || return 1
  same_runtime "$current_directory" "$previous_directory" && same_runtime "$current_directory" "$previous_directory" worker.env &&
    same_runtime "$current_directory" "$previous_directory" document-worker.env ||
    { printf 'The shared-edge rehearsal requires matching protected Web and worker settings.\n' >&2; return 1; }
  check_release "$current_directory" || return 1
  write_pending "$current" "$previous" none edge-rehearsal && sync -f "$state/pending" || return 1
  start_release "$previous_directory" || previous_status=$?
  recover_pending || return 1
  if (( previous_status != 0 )); then
    printf 'Previous failed its rehearsal; restored and verified current.\n' >&2; return 1
  fi
  printf 'Verified previous and restored current on the shared edge. Both release pointers are unchanged.\n'
}

failed() {
  local status=${1:-$?}
  trap - ERR INT TERM
  if [[ -n $runtime_check_container ]]; then
    docker rm --force "$runtime_check_container" >/dev/null 2>&1 || true
    runtime_check_container=''
  fi
  printf 'Deployment stopped; cleanup will not run before recovery.\n' >&2
  if ! recover_pending; then
    printf 'Automatic recovery failed. Retained release files and images were preserved in %s.\n' "$state" >&2
  fi
  # A rejected preflight has never replaced a service and needs no release record.
  if [[ ! -e $state/pending && -n ${candidate_directory:-} && -d $candidate_directory ]]; then
    local accepted
    accepted=$(pointer current) || accepted=''
    if [[ $accepted != "${candidate:-}" ]]; then rm -rf -- "$candidate_directory"; fi
  fi
  exit "$status"
}
trap failed ERR
trap 'failed 130' INT
trap 'failed 143' TERM

if [[ $mode == edge-rehearsal ]]; then
  [[ $shared_edge == true && -n $reviewed_current && -n $reviewed_previous &&
    $reviewed_current != "$reviewed_previous" && $(pointer current) == "$reviewed_current" &&
    $(pointer previous) == "$reviewed_previous" ]] || stop 'Review the shared-edge release pair again.'
  if [[ -e $state/pending || -L $state/pending ]]; then
    [[ -f $state/pending && ! -L $state/pending &&
      $(<"$state/pending") == "$reviewed_current $reviewed_previous none edge-rehearsal" ]] ||
      stop 'Another release operation is pending.'
    recover_pending
    printf 'Recovered and verified current after interruption. Run the full rehearsal again before switching traffic.\n' >&2
    exit 1
  fi
fi
recover_pending
[[ -L $state/current ]] || stop 'Runtime-config rollout requires an accepted release baseline; bootstrap needs separate administrator review.'
baseline=$(pointer current)
baseline_directory=$(release_path "$baseline")
# The reuse exception must come from protected accepted state, never caller
# arguments, a previous release, or a writable/link-substituted metadata file.
[[ $(stat -c '%u' -- "$state/current") == 0 ]] || stop 'Accepted release pointer is not root-owned.'
protected_paths baseline /etc /etc/jambo-finance "$state" "$state/releases" "$baseline_directory" "$baseline_directory/release.env" &&
  [[ -f $baseline_directory/release.env ]] || stop 'Accepted baseline path is missing, linked or unprotected.'
check_saved_runtime "$baseline_directory"
if [[ $mode == recover-only ]]; then
  check_release "$baseline_directory" false
  echo 'Recovery complete. The accepted release passed its service checks.'
  exit 0
fi
accepted_proxy_image=$(value "$baseline_directory" PROXY_IMAGE)
[[ $accepted_proxy_image =~ ^ghcr[.]io/jambo-finance/nginx@sha256:[0-9a-f]{64}$ ]] || accepted_proxy_image=''
# Only the owner can open this window. GitHub can stage the fourth image,
# but cannot supply the private settings or displace the saved recovery pair.
test_prior=$(value "$baseline_directory" UPLOAD_TEST_PREVIOUS)
if [[ $mode == scanner-refresh && -n $test_prior ]] && ! check_document_sessions; then
  # On a reboot /run is empty. Recover the original Web without its mounts.
  mode=end-test
  revision=$(value "$baseline_directory" REVISION)
fi
if [[ $mode == end-test ]]; then
  [[ -n $test_prior ]] || { echo 'No active upload test.'; exit 0; }
  [[ $(value "$baseline_directory" REVISION) == "$revision" ]] || stop 'The selected upload test changed.'
  saved=$(pointer previous) && [[ $saved != "$baseline" && $saved != "$test_prior" ]] ||
    stop 'Check the saved website before ending the test.'
  write_pending "$baseline" "$saved" none upload-close
  sync -f "$state/pending"
  recover_pending || stop 'Keep the scanner and recovery record. Check pending jobs before retrying.'
  echo 'The saved website is serving again. The test scanner stopped.'
  exit 0
fi
if [[ $mode == start-test ]]; then
  [[ -z $test_prior && $(value "$baseline_directory" REVISION) == "$revision" &&
     $shared_edge == true ]] && saved=$(pointer previous) && [[ $saved != "$baseline" ]] &&
    ! has_documents "$baseline_directory" && same_runtime "$baseline_directory" /etc/jambo-finance/runtime &&
    same_runtime "$baseline_directory" /etc/jambo-finance/runtime worker.env ||
    stop 'Check the staged release and unchanged runtime before starting the upload test.'
  delivered_document_image=$(value "$baseline_directory" STAGED_DOCUMENT_WORKER_IMAGE)
  [[ $delivered_document_image =~ ^ghcr[.]io/jambo-finance/document-worker@sha256:[a-f0-9]{64}$ ]] ||
    stop 'This release has no staged scanner.'
  runtime_source=/run/jambo-finance-aws/web.env
  document_image_source=/run/jambo-finance-aws/document-worker-image.env
  document_runtime_source=/run/jambo-finance-aws/document-worker.env
  [[ -f $document_image_source && -f $document_runtime_source ]] && check_document_sessions ||
    stop 'Complete the protected owner transfer first.'
  set -- "$(value "$baseline_directory" WEB_IMAGE)" "$(value "$baseline_directory" PROXY_IMAGE)" \
    "$(value "$baseline_directory" WORKER_IMAGE)" "$revision"
elif [[ -n $test_prior && $mode != scanner-refresh ]]; then
  stop 'Finish the owner upload test before another release.'
fi
if [[ $mode == scanner-refresh ]]; then
  selected=$(value "$baseline_directory" DOCUMENT_WORKER_IMAGE)
  [[ -n $selected ]] || stop 'No active scanner. Check the selected release.'
  check_document_image "$baseline_directory"
  refresh_scanner_profile "$selected"
  if [[ $(value "$baseline_directory" DOCUMENT_PROFILE_VOLUME) == "jambo-finance-scanner-$scanner_pin" ]]; then
    echo 'The current scanner definitions are still valid. No service changed.'
    exit 0
  fi
  prior=$(pointer previous)
  [[ $prior != "$baseline" ]] || stop 'Review the previous release before changing scanner settings.'
  candidate=release-$(date -u +%Y%m%dt%H%M%Sz)-$$
  candidate_directory=$state/releases/$candidate
  cp -aT -- "$baseline_directory" "$candidate_directory"
  select_scanner_profile "$candidate_directory" "$scanner_pin"
  runtime_check "$candidate_directory" readiness
  write_pending "$baseline" "$candidate" "$prior" scanner-refresh
  sync -f "$state/pending"
  start_release "$candidate_directory" false staged
  set_pointer current "$candidate"
  recover_pending
  [[ $(pointer previous) == "$prior" && $(pointer current) == "$candidate" ]] || stop 'Check recovery pointers.'
  rm -rf -- "$baseline_directory"
  retire_scanner_profiles
  echo 'Accepted new signed scanner definitions for Web and scanner. Previous app release retained.'
  exit 0
fi
if [[ $mode == edge-rehearsal ]]; then
  rehearse_edge_rollback "$reviewed_current" "$reviewed_previous"
  exit 0
fi
if [[ $mode == rehearse || $mode == staff-rollback ]]; then
  prior=$(pointer previous)
  [[ $baseline == "$reviewed_current" && $prior == "$reviewed_previous" && $baseline != "$prior" ]] ||
    stop 'Saved releases changed since review. Review current and previous again.'
  previous_directory=$(release_path "$prior")
fi
if [[ $mode == rehearse ]]; then
  ! has_worker "$baseline_directory" && ! has_worker "$previous_directory" ||
    stop 'The container-naming rehearsal only applies to the historical web/proxy releases.'
  [[ ! -e $state/pending ]] || { printf 'Recovery journal is still present.\n' >&2; false; }
  cmp -s "$baseline_directory/release.env" "$previous_directory/release.env" ||
    stop 'This naming rehearsal requires identical image/settings references.'
  same_runtime "$baseline_directory" "$previous_directory" || stop 'Naming rehearsal requires identical runtime settings.'
  check_release "$baseline_directory"
  candidate=rehearsal-$(date -u +%Y%m%dt%H%M%Sz)-$$
  candidate_directory=$state/releases/$candidate
  mkdir -m 0700 "$candidate_directory"
  for service in web nginx; do
    current_file=$baseline_directory/compose.$service.yaml
    previous_file=$previous_directory/compose.$service.yaml
    [[ $(docker inspect --format '{{.Name}}' "$(service_container "$service")") == "/jambo-finance-$service" ]] ||
      { printf 'Current %s container does not have its expected fixed name.\n' "$service" >&2; false; }
    grep -Fxq "    container_name: jambo-finance-$service" "$current_file"
    sed "/^    container_name: jambo-finance-$service$/d" "$current_file" > "$candidate_directory/compare.yaml"
    cmp -s "$candidate_directory/compare.yaml" "$previous_file" ||
      { printf 'Rehearsal refused: %s configuration differs beyond the approved names.\n' "$service" >&2; false; }
    cp -- "$previous_file" "$candidate_directory/compose.$service.yaml"
  done
  rm -- "$candidate_directory/compare.yaml"
  if [[ $shared_edge == true ]]; then
    cmp -s "$baseline_directory/$edge_compose" "$previous_directory/$edge_compose" ||
      { printf 'Naming rehearsal requires identical shared-edge routing.\n' >&2; false; }
    install -o root -g root -m 0600 -- "$previous_directory/$edge_compose" "$candidate_directory/$edge_compose"
  fi
  cp -- "$previous_directory/release.env" "$candidate_directory/release.env"
  if [[ -e $previous_directory/web.env || -L $previous_directory/web.env ]]; then
    check_runtime_file "$previous_directory/web.env"
    install -o root -g root -m 0600 -- "$previous_directory/web.env" "$candidate_directory/web.env"
  fi
  compose "$candidate_directory" web config --quiet
  compose "$candidate_directory" nginx config --quiet
  compose "$candidate_directory" nginx run --rm --no-deps --pull never -T nginx nginx -t
  write_pending "$baseline" "$candidate" "$prior"
  start_release "$candidate_directory"
  show_names() {
    printf '%s configuration restored and verified:\n' "$1"
    for service in web nginx; do docker inspect --format '{{.Name}}' "$(service_container "$service")"; done
  }
  show_names Previous
  recover_pending
  [[ $(pointer current) == "$baseline" && $(pointer previous) == "$prior" ]] ||
    { printf 'Release pointers changed during rehearsal; review saved state.\n' >&2; false; }
  show_names Current
  printf 'Rollback rehearsal complete; current/previous history is unchanged.\n'
  exit 0
fi
if [[ $mode == staff-rollback ]]; then
  check_saved_runtime "$previous_directory"
  [[ $(release_staff_profile "$baseline_directory") == live && $(release_staff_profile "$previous_directory") == bridge ]] ||
    stop 'Staff rollback requires the accepted notice release and its exact saved bridge.'
  check_staff_transition "$previous_directory" "$baseline_directory"
  same_runtime "$baseline_directory" "$previous_directory" document-worker.env ||
    stop 'Staff rollback requires matching document worker settings.'
  check_registration_restore "$baseline_directory" "$previous_directory"
  revision=$(value "$previous_directory" REVISION)
  [[ $revision =~ ^[0-9a-f]{40}$ ]] || exit 1
  for service in web worker; do
    if [[ $service == web ]]; then field=WEB_IMAGE; else field=WORKER_IMAGE; fi
    reference=$(value "$previous_directory" "$field")
    [[ $reference =~ ^ghcr\.io/jambo-finance/$service@sha256:[0-9a-f]{64}$ ]] || exit 1
    ensure_image "$reference"
    check_image "$reference" node
  done
  runtime_check "$previous_directory" readiness
  [[ $runtime_claim_gate == true ]] || stop 'The saved Web image does not report the Staff Claim gate.'
  staff_worker_config "$previous_directory"
  write_pending "$baseline" "$prior" none staff-rollback
  recover_pending
  printf 'Restored saved Staff notice bridge %s.\n' "$prior"
  exit 0
fi
check_runtime_file "$runtime_source" web zeptomail
check_runtime_file "$worker_runtime_source" worker zeptomail
check_mail_pair "$runtime_source" "$worker_runtime_source" zeptomail
tls_gid=${edge_tls_gid:-$(getent group jambo-finance-tls | cut -d: -f3)}
[[ $tls_gid =~ ^[1-9][0-9]*$ ]]
docker network inspect jambo-finance-proxy >/dev/null
web_image=$(resolve_image "$1" ghcr.io/jambo-finance/web)
proxy_image=$(resolve_image "$2" ghcr.io/jambo-finance/nginx)
check_image "$proxy_image" nginx "$accepted_proxy_image"
worker_image=$(resolve_image "$3" ghcr.io/jambo-finance/worker)
# Web and worker images must be published from the same source revision.
check_image "$web_image" node
check_image "$worker_image" node
if [[ -n $delivered_document_image ]]; then
  verify_document_package "$delivered_document_image"
  if [[ -e $document_image_source || -e $document_runtime_source ]]; then
    refresh_scanner_profile "$delivered_document_image"
  fi
fi

stamp=$(date -u +%Y%m%dt%H%M%sz)-$$
prior=none
if [[ -e $state/previous || -L $state/previous ]]; then prior=$(pointer previous); fi
# Refuse to discard an unrecorded manual deployment's rollback baseline.
for service in web nginx worker document-worker; do
  case $service in web) field=WEB_IMAGE ;; nginx) field=PROXY_IMAGE ;; worker) field=WORKER_IMAGE ;; document-worker) field=DOCUMENT_WORKER_IMAGE ;; esac
  reference=$(value "$baseline_directory" "$field")
  expected=''
  if [[ -n $reference ]] && ! expected=$(docker image inspect --format '{{.Id}}' "$reference" 2>/dev/null); then
    [[ $service != document-worker ]] || stop 'Restore the accepted scanner image from its delivery before continuing.'
    docker pull "$reference"
    expected=$(docker image inspect --format '{{.Id}}' "$reference")
  fi
  selected=$(service_container "$service" true)
  actual=''
  if [[ -n $selected ]]; then actual=$(docker inspect --format '{{.Image}}' "$selected"); fi
  [[ -z $actual || $actual == "$expected" ]] ||
    stop 'Running images differ from the retained baseline; review manual changes first.'
done
candidate=release-$stamp
candidate_directory=$state/releases/$candidate
write_release "$candidate_directory" "$web_image" "$proxy_image" "$revision" "$source_directory" "$runtime_source"
if [[ $mode == start-test ]]; then
  grep -q '^JAMBO_DEVELOPMENT_UPLOAD_TARGET=' "$candidate_directory/web.env"
  has_documents "$candidate_directory"
  printf 'UPLOAD_TEST_PREVIOUS=%s\n' "$prior" >> "$candidate_directory/release.env"
fi
if has_documents "$candidate_directory" && [[ -n $delivered_document_image ]]; then
  select_scanner_profile "$candidate_directory" "$scanner_pin"
fi
if has_documents "$baseline_directory" && ! has_documents "$candidate_directory"; then
  printf 'Removing a live document worker requires a separate plan for pending uploads.\n' >&2; false
fi
compose "$candidate_directory" web config --quiet
compose "$candidate_directory" nginx config --quiet
if has_worker "$candidate_directory"; then compose "$candidate_directory" worker config --quiet; fi
runtime_check "$candidate_directory" readiness
profile=$(release_staff_profile "$candidate_directory")
if [[ $runtime_claim_gate == true && $profile == legacy ]]; then
  printf 'STAFF_NOTICE_PROFILE=gated\n' >> "$candidate_directory/release.env"
elif [[ $profile != legacy && $runtime_claim_gate != true ]]; then
  stop 'Staff notice rollout requires the Web image with the Admin-only Claim gate.'
fi
check_staff_transition "$baseline_directory" "$candidate_directory"
staff_worker_config "$candidate_directory"
compose "$candidate_directory" nginx run --rm --no-deps --pull never -T nginx nginx -t

same_worker_settings() {
  has_worker "$candidate_directory" || return 0
  cmp -s "$candidate_directory/compose.worker.yaml" "$baseline_directory/compose.worker.yaml" &&
    cmp -s "$candidate_directory/compose.web-mail.yaml" "$baseline_directory/compose.web-mail.yaml" &&
    same_runtime "$candidate_directory" "$baseline_directory" document-worker.env &&
    same_runtime "$candidate_directory" "$baseline_directory" worker.env
}
release_metadata_filter=(-e '/^REVISION=/d')
if [[ $shared_edge == true ]]; then release_metadata_filter+=(-e '/^TLS_GID=/d'); fi
if cmp -s <(sed "${release_metadata_filter[@]}" "$candidate_directory/release.env") \
    <(sed "${release_metadata_filter[@]}" "$baseline_directory/release.env") && \
   cmp -s "$candidate_directory/compose.web.yaml" "$baseline_directory/compose.web.yaml" && \
   cmp -s "$candidate_directory/compose.nginx.yaml" "$baseline_directory/compose.nginx.yaml" && \
   { [[ $shared_edge == false ]] || cmp -s "$candidate_directory/$edge_compose" "$baseline_directory/$edge_compose"; } && \
   same_runtime "$candidate_directory" "$baseline_directory" && same_worker_settings; then
  # A source-only revision must not rotate away the last distinct rollback pair.
  # Let Compose reconcile the saved environment as well as images. Identical
  # configuration stays running; an operator's valid-but-different env converges.
  start_release "$baseline_directory"
  rm -rf -- "$candidate_directory"
  printf 'The requested images and configuration are already running; no new source release was accepted.\n'
else
  if [[ $mode == start-test ]]; then
    /usr/bin/python3 -IB "$source_directory/refresh-scanner.py" --install-timer
    write_pending "$baseline" "$candidate" "$prior" upload-open
    sync -f "$state/pending"
  else
    write_pending "$baseline" "$candidate" "$prior"
  fi
  start_release "$candidate_directory" false staged
  set_pointer current "$candidate"
  recover_pending
  printf 'Accepted release %s.\n' "$candidate"
fi

# A cleanup problem must never undo an accepted, healthy deployment.
trap - ERR INT TERM
if [[ -n $delivered_document_image ]]; then
  if has_documents "$state/current"; then
    if [[ $mode != start-test ]]; then
      /usr/bin/python3 -IB "$source_directory/refresh-scanner.py" --install-timer ||
        stop 'Release accepted. Check the automatic scanner update service.'
    fi
    echo JAMBO_SCANNER_SCHEDULED=1
  else
    [[ $(value "$state/current" STAGED_DOCUMENT_WORKER_IMAGE) == "$delivered_document_image" ]] ||
      stop 'Staged scanner differs from the delivered image.'
    echo JAMBO_SCANNER_STAGED=1
  fi
fi
# Call only after release acceptance, while holding the deployment lock.
# Keep the original recovery pair intact until the test has closed.
if [[ $mode == start-test ]]; then exit 0; fi

# keep_images must contain every current and previous release image reference.
# Stopped services can be waiting for recovery. Keep their images too.
cleanup_project_resources() {
  local reference image_id keep_ids=$'\n' image_ids used_by references
  local remaining removal_output incomplete=0 unrelated
  local -a owned_refs

  declare -p keep_images >/dev/null 2>&1 ||
    { printf 'Cleanup refused: retained image references are missing.\n' >&2; return 1; }
  (( ${#keep_images[@]} )) || { printf 'Cleanup refused: retained image references are empty.\n' >&2; return 1; }
  for reference in "${keep_images[@]}"; do
    image_id=$(docker image inspect --format '{{.Id}}' "$reference") ||
      { printf 'Cleanup refused: cannot identify retained image %s.\n' "$reference" >&2; return 1; }
    [[ $image_id =~ ^sha256:[0-9a-f]{64}$ ]] ||
      { printf 'Cleanup refused: invalid retained image identity.\n' >&2; return 1; }
    keep_ids+="$image_id"$'\n'
  done

  if ! image_ids=$(docker image ls --all --no-trunc --quiet | sort -u); then
    printf 'Cleanup incomplete: cannot list local images.\n' >&2; return 1
  fi
  while IFS= read -r image_id; do
    [[ -n $image_id ]] || continue
    if ! [[ $image_id =~ ^sha256:[0-9a-f]{64}$ ]]; then
      printf 'Cleanup skipped an unrecognized local image identity.\n' >&2
      incomplete=1; continue
    fi
    [[ $keep_ids == *$'\n'"$image_id"$'\n'* ]] && continue

    if ! used_by=$(docker ps --all --quiet --filter "ancestor=$image_id"); then
      printf 'Cleanup skipped %s: container usage could not be verified.\n' "$image_id" >&2
      incomplete=1; continue
    fi
    [[ -z $used_by ]] || continue

    if ! references=$(docker image inspect --format '{{range .RepoTags}}{{println .}}{{end}}{{range .RepoDigests}}{{println .}}{{end}}' "$image_id"); then
      printf 'Cleanup skipped %s: references could not be inspected.\n' "$image_id" >&2
      incomplete=1; continue
    fi
    owned_refs=()
    unrelated=0
    while IFS= read -r reference; do
      [[ -n $reference ]] || continue
      if [[ $reference =~ ^(ghcr\.io/jambo-finance/(web|nginx|worker|document-worker)|jambo-finance-(web|nginx|worker))(:[A-Za-z0-9_][A-Za-z0-9_.-]*|@sha256:[0-9a-f]{64})$ ]]; then
        owned_refs+=("$reference")
      else
        unrelated=1
      fi
    done <<< "$references"
    # Unknown/dangling images and images with any unrelated alias are preserved.
    (( ${#owned_refs[@]} > 0 && unrelated == 0 )) || continue

    # No force: Docker also refuses deletion if a container starts using it.
    # Removing one name can also remove its digest alias; verify the final state.
    removal_output=$(docker image rm --no-prune "${owned_refs[@]}" 2>&1) || true
    if ! remaining=$(docker image ls --all --no-trunc --quiet); then
      printf 'Cleanup incomplete: could not verify image removal.\n' >&2; return 1
    fi
    if [[ $'\n'"$remaining"$'\n' == *$'\n'"$image_id"$'\n'* ]]; then
      printf 'Cleanup incomplete: retained unused image %s.\n%s\n' "$image_id" "$removal_output" >&2
      incomplete=1
    else
      printf 'Removed older project image %s.\n' "$image_id"
    fi
  done <<< "$image_ids"
  return "$incomplete"
}

# Recognize only snapshots produced by write_release. A recovery copy or
# unexpected file is never a reason to recursively erase a directory.
cleanup_saved_release() {
  local directory=$1 action=$2 file entries web proxy worker scanner staged
  local -a files=("$directory/release.env" "$directory/web.env" "$directory/worker.env"
    "$directory/compose.web.yaml" "$directory/compose.web-mail.yaml"
    "$directory/compose.worker.yaml" "$directory/compose.nginx.yaml")
  [[ $directory == "$state/releases/${directory##*/}" && -d $directory && ! -L $directory &&
    -f $directory/release.env && ! -L $directory/release.env ]] || return 1
  if [[ $shared_edge == true ]]; then files+=("$directory/$edge_compose"); fi
  if has_documents "$directory"; then files+=("$directory/document-worker.env"); fi
  for file in "${files[@]}"; do [[ -f $file ]] || return 1; done
  protected_paths runtime "$directory/release.env" "$directory" "${files[@]}" || return 1
  web=$(value "$directory" WEB_IMAGE) && proxy=$(value "$directory" PROXY_IMAGE) &&
    worker=$(value "$directory" WORKER_IMAGE) && scanner=$(value "$directory" DOCUMENT_WORKER_IMAGE) &&
    staged=$(value "$directory" STAGED_DOCUMENT_WORKER_IMAGE) || return 1
  [[ $(value "$directory" REVISION) =~ ^[0-9a-f]{40}$ &&
    $web =~ ^ghcr[.]io/jambo-finance/web@sha256:[0-9a-f]{64}$ &&
    $proxy =~ ^ghcr[.]io/jambo-finance/nginx@sha256:[0-9a-f]{64}$ &&
    $worker =~ ^ghcr[.]io/jambo-finance/worker@sha256:[0-9a-f]{64}$ ]] &&
    check_saved_runtime "$directory" || return 1
  if [[ $action == keep ]]; then
    keep_images+=("$web" "$proxy" "$worker")
    if [[ -n ${scanner:-$staged} ]]; then keep_images+=("${scanner:-$staged}"); fi
    return 0
  fi
  [[ $action == remove && ${directory##*/} =~ ^release-[0-9]{8}t([0-9]{6}|[0-9]{14})z-[1-9][0-9]*$ ]] || return 1
  # Count hidden entries, subdirectories and links too. Delete named files only.
  entries=$(shopt -s dotglob nullglob; set -- "$directory"/*; printf '%s' "$#") || return 1
  (( entries == ${#files[@]} )) || return 1
  rm -- "${files[@]}" && rmdir -- "$directory" || return 2
}

cleanup_release_snapshots() {
  local current previous directory retained
  local -a keep_images=()
  [[ ! -e $state/pending && ! -L $state/pending ]] &&
    protected_paths baseline "$state" "$state/releases" &&
    current=$(pointer current) && previous=$(pointer previous) &&
    [[ $current != "$previous" && ! $state/current -ef $state/previous ]] &&
    cleanup_saved_release "$state/releases/$current" keep &&
    cleanup_saved_release "$state/releases/$previous" keep ||
    { printf 'Cleanup refused: check recovery and both saved releases.\n' >&2; return 1; }
  cleanup_project_resources || return 1
  for directory in "$state/releases/"*; do
    retained=${directory##*/}
    [[ $retained == "$current" || $retained == "$previous" ]] && continue
    [[ $retained == release-* && -d $directory && ! -L $directory ]] || continue
    cleanup_saved_release "$directory" remove || {
      [[ $? == 1 ]] || { printf 'Could not remove an obsolete release snapshot.\n' >&2; return 1; }
      printf 'Kept an unrecognized or incomplete release directory for review.\n' >&2
    }
  done
}

cleanup_status=0
cleanup_release_snapshots || cleanup_status=1
if [[ $cleanup_status == 0 && -n $delivered_document_image ]]; then retire_scanner_profiles; fi

if [[ $cleanup_status == 0 && $clear_cache == true ]]; then
  # Explicit opt-in for this dedicated VPS's old default-builder cache. Future
  # image-only deployments create no local build cache. Volumes are never pruned.
  docker buildx --builder default prune --all --force || cleanup_status=1
  if docker image inspect hello-world:latest >/dev/null 2>&1; then
    demo_id=$(docker image inspect --format '{{.Id}}' hello-world:latest)
    demo_users=$(docker ps --all --quiet --filter "ancestor=$demo_id")
    if [[ -z $demo_users ]]; then
      docker image rm --no-prune hello-world:latest || cleanup_status=1
    fi
  fi
fi
docker system df || cleanup_status=1
if (( cleanup_status != 0 )); then
  printf 'Release is running; some cleanup needs attention. Re-run this command to retry.\n' >&2
  exit 1
fi
printf 'Retention complete: current and previous release retained.\n'
