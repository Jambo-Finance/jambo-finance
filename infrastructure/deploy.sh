#!/usr/bin/env bash
# Image-only production deployment. Run with sudo -H; never builds on this VPS.
set -Eeuo pipefail
umask 077
export LC_ALL=C

usage() {
  printf 'Usage: sudo -H bash %s [--clear-build-cache] WEB_IMAGE PROXY_IMAGE WORKER_IMAGE SOURCE_COMMIT\n' "$0" >&2
  printf '       sudo -H bash %s --rehearse-rollback CURRENT_RELEASE PREVIOUS_RELEASE\n' "$0" >&2
  printf '       sudo -H bash %s --rollback-staff-notices CURRENT_RELEASE PREVIOUS_RELEASE\n' "$0" >&2
  printf 'Images: full ghcr.io/jambo-finance/...@sha256: digest or downloaded sha256: image ID.\n' >&2
  exit 2
}

(( EUID == 0 )) || { printf 'Run with sudo -H.\n' >&2; exit 1; }
clear_cache=false
mode=deploy
worker_selector=''
if [[ ${1:-} == --rehearse-rollback || ${1:-} == --rollback-staff-notices ]]; then
  if [[ $1 == --rehearse-rollback ]]; then mode=rehearse; else mode=staff-rollback; fi
  shift
  (( $# == 2 )) || usage
  reviewed_current=$1
  reviewed_previous=$2
else
  if [[ ${1:-} == --clear-build-cache ]]; then clear_cache=true; shift; fi
  (( $# == 4 )) || usage
  revision=${!#}
  [[ $revision =~ ^[0-9a-f]{40}$ ]] || usage
  worker_selector=$3; [[ -n $worker_selector ]] || usage
fi
source_directory=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
state=/etc/jambo-finance/deployment
runtime_source=/etc/jambo-finance/runtime/web.env
worker_runtime_source=/etc/jambo-finance/runtime/worker.env
runtime_check_container=''
runtime_claim_gate=false

# Explicit local daemon/credential location; inherited shell variables must not
# silently override a saved release's Compose interpolation values.
docker() { command docker --config /root/.docker --host unix:///var/run/docker.sock "$@"; }
unset WEB_IMAGE PROXY_IMAGE WORKER_IMAGE TLS_GID COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES
unset COMPOSE_ENV_FILES COMPOSE_DISABLE_ENV_FILE DOCKER_CONTEXT DOCKER_HOST
install -d -o root -g root -m 0700 "$state" "$state/releases"
exec 9>/run/lock/jambo-finance-deploy.lock
flock -n 9 || { printf 'Another deployment is running.\n' >&2; exit 1; }

value() { sed -n "s/^$2=//p" "$1/release.env"; }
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
set_pointer() {
  ln -s "releases/$2" "$state/.$1-$$" || return 1
  mv -Tf "$state/.$1-$$" "$state/$1"
}
compose() {
  local -a files=(--file "$1/compose.$2.yaml")
  if [[ $2 == web ]] && has_worker "$1"; then files+=(--file "$1/compose.web-mail.yaml"); fi
  docker compose --project-name "jambo-finance-$2" --env-file "$1/release.env" "${files[@]}" "${@:3}"
}

# Private settings use literal KEY=value lines, never shell source/eval. Reject
# unsafe process overrides before Docker/Node sees them (including NODE_OPTIONS).
check_runtime_file() {
  local file=$1 scope=${2:-web} transport=${3:-ses} path owner permissions content='' status=0 line key seen=' '
  [[ -f $file && ! -L $file ]] || {
    printf 'Runtime settings must be a protected regular file.\n' >&2; return 1;
  }
  path=$file
  while [[ $path != / ]]; do
    [[ ! -L $path ]] || { printf 'Runtime settings path must not contain symlinks.\n' >&2; return 1; }
    read -r owner permissions <<< "$(stat -c '%u %a' -- "$path")"
    [[ $owner == 0 && $permissions =~ ^[0-7]{3,4}$ ]] &&
      (( (8#$permissions & 0022) == 0 )) || {
      printf 'Runtime settings path must be root-owned and protected.\n' >&2; return 1;
    }
    if [[ $path == "$file" && $permissions != 600 ]]; then
      printf 'Runtime settings require mode 600.\n' >&2; return 1;
    fi
    path=${path%/*}; [[ -n $path ]] || path=/
  done
  [[ $(stat -c '%a' -- "${file%/*}") == 700 ]] || {
    printf 'Runtime settings directory requires mode 700.\n' >&2; return 1;
  }
  IFS= read -r -d '' -n 65536 content < "$file" || status=$?
  (( status == 1 )) || { printf 'Runtime settings are oversized or contain NUL.\n' >&2; return 1; }
  while IFS= read -r line || [[ -n $line ]]; do
    [[ -n $line && $line != \#* ]] || continue
    if [[ $line == *[[:cntrl:]]* || ! $line =~ ^[A-Z][A-Z0-9_]*= ]]; then
      printf 'Runtime settings require literal single-line KEY=value entries.\n' >&2; return 1;
    fi
    key=${line%%=*}
    case $transport:$scope:$key in
      *:*:PUBLIC_APP_ORIGIN|*:*:MAIL_DELIVERY_KEY|*:*:DATABASE_URL) ;;
      ses:*:AWS_REGION|ses:*:SES_FROM_ADDRESS|ses:*:SES_CONFIGURATION_SET|ses:*:SES_REPLY_TO_ADDRESS|ses:*:SES_FEEDBACK_ADDRESS|ses:*:AWS_ACCESS_KEY_ID|ses:*:AWS_SECRET_ACCESS_KEY|ses:*:AWS_SESSION_TOKEN) ;;
      zeptomail:*:ZEPTOMAIL_API_URL|zeptomail:*:ZEPTOMAIL_FROM_ADDRESS|zeptomail:*:ZEPTOMAIL_REPLY_TO_ADDRESS|zeptomail:*:ZEPTOMAIL_SEND_TOKEN) ;;
      zeptomail:web:CASE_SUPPORT_QUEUE_NOTICE_ENABLED|zeptomail:web:GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED|zeptomail:web:GENERAL_SUPPORT_STAFF_NOTICES_ENABLED|zeptomail:*:STAFF_NOTICE_DELIVERY_ENABLED|zeptomail:*:STAFF_WEB_PUSH_ENABLED)
        [[ ${line#*=} == true || ${line#*=} == false ]] || {
          printf 'Mail notice flags must use true or false.\n' >&2; return 1;
        } ;;
      zeptomail:*:STAFF_WEB_PUSH_PUBLIC_KEY|zeptomail:worker:STAFF_WEB_PUSH_PRIVATE_KEY|zeptomail:worker:STAFF_WEB_PUSH_SUBJECT) ;;
      *:web:JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED)
        [[ ${line#*=} == true || ${line#*=} == false ]] || {
          printf 'The Intake questions flag must use true or false.\n' >&2; return 1;
        } ;;
      *:web:BETTER_AUTH_URL|*:web:BETTER_AUTH_SECRET|*:web:GENERAL_SUPPORT_PROOF_KEY|*:web:MAIL_WAKE_RELAY_SECRET) ;;
      *:worker:MAIL_POLL_SECONDS|*:worker:MAIL_WORKER_CONCURRENCY|*:worker:MAIL_SEND_STARTS_PER_SECOND) ;;
      *:worker:CASE_LARK_IMAP_PASSWORD_BASE64) ;;
      zeptomail:worker:ZEPTOMAIL_REFERENCE_CLIENT_ID|zeptomail:worker:ZEPTOMAIL_REFERENCE_CLIENT_SECRET|zeptomail:worker:ZEPTOMAIL_REFERENCE_REFRESH_TOKEN|zeptomail:worker:ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY|zeptomail:worker:CASE_EMAIL_REFERENCE_DATABASE_URL|zeptomail:worker:CASE_EMAIL_REFERENCE_CAPTURE_SINCE) ;;
      zeptomail:worker:CASE_EMAIL_REFERENCE_CAPTURE_ENABLED)
        [[ ${line#*=} == true || ${line#*=} == false ]] || {
          printf 'Reference capture must use true or false.\n' >&2; return 1;
        } ;;
      *) printf 'Runtime settings contain an unsupported key.\n' >&2; return 1 ;;
    esac
    [[ $seen != *" $key "* ]] || { printf 'Runtime settings contain a duplicate key.\n' >&2; return 1; }
    seen+="$key "
  done <<< "$content"
}
check_staff_pair() {
  local web=$1 worker=$2 public_key worker_public private_key subject
  local web_push worker_push delivery personal queue case_queue consumer
  personal=$(sed -n 's/^GENERAL_SUPPORT_STAFF_NOTICES_ENABLED=//p' "$web")
  queue=$(sed -n 's/^GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED=//p' "$web")
  case_queue=$(sed -n 's/^CASE_SUPPORT_QUEUE_NOTICE_ENABLED=//p' "$web")
  delivery=$(sed -n 's/^STAFF_NOTICE_DELIVERY_ENABLED=//p' "$web")
  consumer=$(sed -n 's/^STAFF_NOTICE_DELIVERY_ENABLED=//p' "$worker")
  web_push=$(sed -n 's/^STAFF_WEB_PUSH_ENABLED=//p' "$web")
  worker_push=$(sed -n 's/^STAFF_WEB_PUSH_ENABLED=//p' "$worker")
  public_key=$(sed -n 's/^STAFF_WEB_PUSH_PUBLIC_KEY=//p' "$web")
  worker_public=$(sed -n 's/^STAFF_WEB_PUSH_PUBLIC_KEY=//p' "$worker")
  private_key=$(sed -n 's/^STAFF_WEB_PUSH_PRIVATE_KEY=//p' "$worker")
  subject=$(sed -n 's/^STAFF_WEB_PUSH_SUBJECT=//p' "$worker")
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
    [[ $worker_public =~ $public_pattern && $private_key =~ $private_pattern && $subject =~ $subject_pattern ]] || {
      printf 'Worker Push requires canonical VAPID keys and a mailto contact.\n' >&2; return 1;
    }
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

check_mail_pair() {
  local web=$1 worker=$2 transport=$3 name web_value worker_value web_url worker_url relay key auth proof endpoint
  local -a required=(PUBLIC_APP_ORIGIN MAIL_DELIVERY_KEY)
  case $transport in
    ses) required+=(AWS_REGION SES_FROM_ADDRESS SES_CONFIGURATION_SET) ;;
    zeptomail) required+=(ZEPTOMAIL_API_URL ZEPTOMAIL_FROM_ADDRESS) ;;
    *) return 1 ;;
  esac
  local key_pattern='^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$'
  for name in "${required[@]}"; do
    web_value=$(sed -n "s/^$name=//p" "$web")
    worker_value=$(sed -n "s/^$name=//p" "$worker")
    [[ -n $web_value && $web_value == "$worker_value" ]] || {
      printf 'Web and worker must have matching %s settings.\n' "$name" >&2; return 1;
    }
  done
  if [[ $transport == ses ]]; then
    for name in AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do
      [[ -n $(sed -n "s/^$name=//p" "$worker") ]] || {
        printf 'Saved SES worker runtime requires its protected credential pair.\n' >&2; return 1;
      }
    done
  else
    web_value=$(sed -n 's/^ZEPTOMAIL_REPLY_TO_ADDRESS=//p' "$web")
    worker_value=$(sed -n 's/^ZEPTOMAIL_REPLY_TO_ADDRESS=//p' "$worker")
    [[ $web_value == "$worker_value" ]] || {
      printf 'Web and worker must have matching ZeptoMail Reply-To settings.\n' >&2; return 1;
    }
    local token_pattern='^[!-~]+$'
    for name in "$web" "$worker"; do
      [[ $(sed -n 's/^ZEPTOMAIL_SEND_TOKEN=//p' "$name") =~ $token_pattern ]] || {
        printf 'Both mail runtimes require a raw ZeptoMail send token.\n' >&2; return 1;
      }
    done
  fi
  relay=$(sed -n 's/^MAIL_WAKE_RELAY_SECRET=//p' "$web")
  key=$(sed -n 's/^MAIL_DELIVERY_KEY=//p' "$web")
  auth=$(sed -n 's/^BETTER_AUTH_SECRET=//p' "$web")
  proof=$(sed -n 's/^GENERAL_SUPPORT_PROOF_KEY=//p' "$web")
  [[ $relay =~ $key_pattern && $relay != "$key" && $relay != "$auth" && $relay != "$proof" ]] || {
    printf 'Web requires a dedicated canonical mail wake relay key.\n' >&2; return 1;
  }
  web_url=$(sed -n 's/^DATABASE_URL=//p' "$web")
  worker_url=$(sed -n 's/^DATABASE_URL=//p' "$worker")
  endpoint='ep-[a-z0-9-]+-pooler(\.c-[0-9]+)?\.[a-z0-9-]+\.(aws|azure)\.neon\.tech(:5432)?/[a-zA-Z0-9_-]+'
  [[ $web_url =~ ^postgres(ql)?://jambo_web:[^@]+@$endpoint\? &&
     $worker_url =~ ^postgres(ql)?://jambo_mail_worker:[A-Za-z0-9_-]{43}@$endpoint\?sslmode=verify-full(\&channel_binding=require)?$ ]] || {
    printf 'Mail runtime requires the restricted web and worker Neon URLs and worker verify-full TLS.\n' >&2; return 1;
  }
  # Compare the authority and database path, independently of connection flags.
  web_url=${web_url##*@}; worker_url=${worker_url##*@}
  web_url=${web_url/:5432\//\/}; worker_url=${worker_url/:5432\//\/}
  [[ ${web_url%%\?*} == "${worker_url%%\?*}" ]] || {
    printf 'Web and worker must target the same pooled Neon database.\n' >&2; return 1;
  }
}
release_mail_transport() {
  local directory=$1
  [[ -f $directory/release.env && ! -L $directory/release.env ]] || return 1
  if ! grep -q '^MAIL_TRANSPORT=' "$directory/release.env"; then
    printf '%s\n' ses
  elif [[ $(value "$directory" MAIL_TRANSPORT) == zeptomail ]]; then
    printf '%s\n' zeptomail
  else
    printf 'Unsupported saved mail transport.\n' >&2
    return 1
  fi
}
check_saved_runtime() {
  local directory=$1 transport profile
  transport=$(release_mail_transport "$directory") || return 1
  profile=$(release_staff_profile "$directory") || return 1
  if has_runtime "$directory"; then
    check_runtime_file "$directory/web.env" web "$transport" || return 1
  elif [[ $transport == zeptomail ]]; then
    return 1
  fi
  if has_worker "$directory"; then
    [[ $(value "$directory" WORKER_IMAGE) =~ ^ghcr\.io/jambo-finance/worker@sha256:[0-9a-f]{64}$ ]] || return 1
    check_runtime_file "$directory/worker.env" worker "$transport" &&
      check_mail_pair "$directory/web.env" "$directory/worker.env" "$transport" || return 1
  elif [[ $transport == zeptomail ]]; then
    printf 'ZeptoMail releases require a worker snapshot.\n' >&2
    return 1
  fi
  if [[ $transport == zeptomail ]]; then
    check_staff_pair "$directory/web.env" "$directory/worker.env" || return 1
    if [[ $profile == legacy ]]; then
      [[ $(staff_profile "$directory") == gated ]] || return 1
    else
      [[ $profile == "$(staff_profile "$directory")" ]] || return 1
    fi
  else
    [[ $profile == legacy ]] || return 1
  fi
}
runtime_check() {
  local directory=$1 mode=$2 output status=0
  has_runtime "$directory" || return 0
  check_saved_runtime "$directory" || return 1
  runtime_check_container=jambo-finance-runtime-check-$$
  # No service ports, no application startup and no sends. A timeout must not
  # leave a one-off container behind. Only the checker's fixed safe record logs.
  output=$(timeout 40s docker --config /root/.docker --host unix:///var/run/docker.sock \
    compose --project-name jambo-finance-web --env-file "$directory/release.env" \
    --file "$directory/compose.web.yaml" run --rm --no-deps --pull never \
    --name "$runtime_check_container" -T web node /app/apps/web/check-runtime.mjs "$mode" 2>&1) || status=$?
  docker rm --force "$runtime_check_container" >/dev/null 2>&1 || true
  if docker inspect "$runtime_check_container" >/dev/null 2>&1; then
    printf 'Runtime check cleanup failed; release acceptance is blocked.\n' >&2
    return 1
  fi
  runtime_check_container=''
  printf '%s\n' "$output" | sed -n '/^{"ok":/p'
  (( status == 0 )) || {
    printf 'Candidate runtime check failed; services have not been replaced by this check.\n' >&2; return 1;
  }
  runtime_claim_gate=false
  if printf '%s\n' "$output" | grep -Eq '^\{"ok":true,.*"staffClaimGate":true'; then runtime_claim_gate=true; fi
  if [[ $mode == readiness ]] && grep -qx 'CASE_SUPPORT_QUEUE_NOTICE_ENABLED=true' "$directory/web.env" &&
     ! printf '%s\n' "$output" | grep -Eq '^\{"ok":true,.*"caseAlertSchema":true'; then
    printf 'The Case alert requires a Web image that verifies migration 0018 before switching services.\n' >&2
    return 1
  fi
  if [[ $mode == readiness ]] && grep -qx 'JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED=true' "$directory/web.env"; then
    if ! printf '%s\n' "$output" | grep -Eq '^\{"ok":true,.*"guidedIntakeSchema":true' ||
       ! printf '%s\n' "$output" | grep -Eq '^\{"ok":true,.*"guidedIntakePrivileges":true'; then
      printf 'Intake questions require a Web image that verifies migration 0019 and its restricted permissions before switching services.\n' >&2
      return 1
    fi
  fi
}
has_case_reference_settings() {
  grep -Eq '^(ZEPTOMAIL_REFERENCE_(CLIENT_ID|CLIENT_SECRET|REFRESH_TOKEN|MAIL_AGENT_KEY)|CASE_EMAIL_REFERENCE_(CAPTURE_ENABLED|DATABASE_URL|CAPTURE_SINCE))=' "$1/worker.env"
}
staff_worker_config() {
  local directory=$1 profile status mode reference_status=0
  local -a command
  local -a modes=()
  profile=$(release_staff_profile "$directory") || return 1
  if [[ $profile == bridge || $profile == live ]]; then
    mode=staff-config
    if grep -qx 'CASE_SUPPORT_QUEUE_NOTICE_ENABLED=true' "$directory/web.env"; then mode=case-alert-config; fi
    modes+=("$mode")
  fi
  if grep -q '^CASE_LARK_IMAP_PASSWORD_BASE64=' "$directory/worker.env"; then
    modes+=(case-mailbox-config)
  fi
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
    status=0
    runtime_check_container=jambo-finance-worker-check-$$
    # Pure configuration checks have no network; readiness may query only the
    # separately scoped database. Neither path starts the worker or sends mail.
    command=(timeout 15s docker --config /root/.docker --host unix:///var/run/docker.sock
      compose --project-name jambo-finance-worker --env-file "$directory/release.env"
      --file "$directory/compose.worker.yaml")
    if [[ $mode != case-reference-readiness ]]; then command+=(--file -); fi
    command+=(run --rm --no-deps --pull never --name "$runtime_check_container" -T worker
      node /app/check-mail-worker.mjs "$mode")
    "${command[@]}" <<<'{"services":{"worker":{"network_mode":"none"}}}' >/dev/null 2>&1 || status=$?
    docker rm --force "$runtime_check_container" >/dev/null 2>&1 || true
    if docker inspect "$runtime_check_container" >/dev/null 2>&1; then
      printf 'Worker preflight container cleanup failed.\n' >&2; return 1
    fi
    runtime_check_container=''
    (( status == 0 )) || { printf 'Worker configuration or image capability check failed.\n' >&2; return 1; }
  done
}
# Project/service labels survive a container rename and remain compatible with
# older saved Compose files. Exclude temporary `compose run` containers.
service_container() {
  local service=$1 allow_missing=${2:-false} ids id selected='' count=0
  ids=$(docker ps --all --quiet --no-trunc \
    --filter "label=com.docker.compose.project=jambo-finance-$service" \
    --filter "label=com.docker.compose.service=$service" \
    --filter label=com.docker.compose.oneoff=False) || return 1
  while IFS= read -r id; do
    [[ -n $id ]] || continue
    [[ $id =~ ^[0-9a-f]{64}$ ]] || return 1
    selected=$id; count=$((count + 1))
  done <<< "$ids"
  if (( count == 1 )); then
    printf '%s\n' "$selected"
  elif (( count == 0 )) && [[ $allow_missing == true ]]; then
    return 0
  else
    printf 'Expected one %s service container; found %s.\n' "$service" "$count" >&2
    return 1
  fi
}
write_release() {
  local directory=$1
  mkdir -m 0700 "$directory"
  printf 'WEB_IMAGE=%s\nPROXY_IMAGE=%s\nTLS_GID=%s\nREVISION=%s\n' \
    "$2" "$3" "$tls_gid" "$4" > "$directory/release.env"
  cp -- "$5/compose.web.yaml" "$5/compose.nginx.yaml" "$directory/"
  install -o root -g root -m 0600 -- "$6" "$directory/web.env"
  printf 'WORKER_IMAGE=%s\nMAIL_TRANSPORT=zeptomail\n' "$worker_image" >> "$directory/release.env"
  cp -- "$5/compose.worker.yaml" "$5/compose.web-mail.yaml" "$directory/"
  install -o root -g root -m 0600 -- "$worker_runtime_source" "$directory/worker.env"
  local profile
  profile=$(staff_profile "$directory") || return 1
  if [[ $profile != gated ]]; then
    printf 'STAFF_NOTICE_PROFILE=%s\n' "$profile" >> "$directory/release.env"
  fi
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
    ( $image_revision == "$revision" || ( -n $accepted && $1 == "$accepted" ) ) ]] || {
    printf 'Unexpected platform, user, revision or source for %s.\n' "$1" >&2; return 1;
  }
}
check_release() {
  local directory=$1 pause_worker=${2:-false} service selected actual url status attempt output
  for service in web nginx; do
    selected=$(service_container "$service") || return 1
    actual=$(docker inspect --format '{{.State.Running}}|{{.Config.Image}}' "$selected") || return 1
    if [[ $service == web ]]; then
      [[ $actual == "true|$(value "$directory" WEB_IMAGE)" ]] || return 1
      [[ $(docker inspect --format '{{.State.Health.Status}}' "$selected") == healthy ]] || return 1
    else
      [[ $actual == "true|$(value "$directory" PROXY_IMAGE)" ]] || return 1
    fi
  done
  docker exec "$selected" nginx -t || return 1
  if [[ $pause_worker == true ]]; then
    selected=$(service_container worker true) || return 1
    [[ -z $selected ]] || return 1
  elif has_worker "$directory"; then
    selected=$(service_container worker) || return 1
    actual=$(docker inspect --format '{{.State.Running}}|{{.Config.Image}}' "$selected") || return 1
    [[ $actual == "true|$(value "$directory" WORKER_IMAGE)" ]] || return 1
    [[ $(docker inspect --format '{{.State.Health.Status}}' "$selected") == healthy ]] || return 1
    selected=$(service_container web) || return 1
    docker exec "$selected" node /app/check-mail-worker.mjs || {
      printf 'Running web cannot reach the private mail worker socket.\n' >&2; return 1;
    }
  fi
  for url in https://jambofinance.com/healthz https://jambofinance.com/en https://jambofinance.com/sw; do
    status=''
    for attempt in 1 2 3 4 5 6; do
      status=$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
        --connect-timeout 5 --max-time 10 "$url") || status=''
      [[ $status == 200 ]] && break
      sleep 2
    done
    [[ $status == 200 ]] || { printf 'Acceptance failed: %s (%s).\n' "$url" "$status" >&2; return 1; }
  done
  if has_runtime "$directory"; then
    check_saved_runtime "$directory" || return 1
    selected=$(service_container web) || return 1
    status=0
    output=$(docker exec "$selected" node /app/apps/web/check-runtime.mjs config 2>&1) || status=$?
    printf '%s\n' "$output" | sed -n '/^{"ok":/p'
    (( status == 0 )) || {
      printf 'Running web runtime configuration check failed.\n' >&2; return 1;
    }
    for url in https://jambofinance.com/en/register https://jambofinance.com/sw/register \
      https://jambofinance.com/en/sign-in https://jambofinance.com/sw/sign-in \
      https://jambofinance.com/api/auth/get-session; do
      status=$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
        --connect-timeout 5 --max-time 10 "$url") || status=''
      [[ $status == 200 ]] || { printf 'Auth acceptance failed: %s (%s).\n' "$url" "$status" >&2; return 1; }
    done
  fi
}
check_staff_transition() {
  local baseline=$1 target=$2 current next name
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
    [[ $current == bridge && $(value "$baseline" WORKER_IMAGE) == "$(value "$target" WORKER_IMAGE)" ]] || {
      printf 'First Case alert activation requires the same worker in an accepted bridge.\n' >&2; return 1
    }
  elif grep -qx 'CASE_SUPPORT_QUEUE_NOTICE_ENABLED=true' "$baseline/web.env" &&
       ! grep -qx 'CASE_SUPPORT_QUEUE_NOTICE_ENABLED=true' "$target/web.env"; then
    [[ $(value "$baseline" WORKER_IMAGE) == "$(value "$target" WORKER_IMAGE)" ]] || {
      printf 'Keep the Case alert worker when disabling its producer.\n' >&2; return 1
    }
  fi
  for name in STAFF_WEB_PUSH_ENABLED STAFF_WEB_PUSH_PUBLIC_KEY STAFF_WEB_PUSH_PRIVATE_KEY STAFF_WEB_PUSH_SUBJECT; do
    [[ $(sed -n "s/^$name=//p" "$baseline/worker.env") == "$(sed -n "s/^$name=//p" "$target/worker.env")" ]] || {
      printf 'The saved Staff worker must retain matching Push settings for rollback.\n' >&2; return 1;
    }
  done
}

start_release() {
  local directory=$1 pause_worker=${2:-false} profile selected reference_status=0
  check_saved_runtime "$directory" || return 1
  profile=$(release_staff_profile "$directory") || return 1
  ensure_image "$(value "$directory" WEB_IMAGE)" || return 1
  ensure_image "$(value "$directory" PROXY_IMAGE)" || return 1
  if [[ $pause_worker == false ]] && has_worker "$directory"; then
    ensure_image "$(value "$directory" WORKER_IMAGE)" || return 1
    has_case_reference_settings "$directory" || reference_status=$?
    (( reference_status <= 1 )) || return 1
    if (( reference_status == 0 )) || grep -q '^CASE_LARK_IMAP_PASSWORD_BASE64=' "$directory/worker.env"; then
      staff_worker_config "$directory" || return 1
    fi
    compose "$directory" worker up --detach --no-deps --no-build --pull never --wait --wait-timeout 120 worker || return 1
    if [[ $profile == bridge || $profile == live ]]; then
      selected=$(service_container worker) || return 1
      docker exec "$selected" node /app/check-mail-worker.mjs staff-ready || {
        printf 'Staff worker did not verify its configured queues before the Web switch.\n' >&2; return 1;
      }
    fi
  fi
  compose "$directory" web up --detach --no-deps --no-build --pull never --wait --wait-timeout 120 web || return 1
  compose "$directory" nginx up --detach --no-deps --no-build --pull never --wait --wait-timeout 30 nginx || return 1
  check_release "$directory" "$pause_worker"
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
  fi
  set_pointer previous "${live##*/}" || return 1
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
  if [[ $action == staff-rollback && $prior == none ]]; then
    finish_staff_rollback "$directory" "$interrupted" "$current"
    return $?
  fi
  [[ -z $action ]] || return 1
  if [[ $current == "$candidate" ]]; then
    if ! check_saved_runtime "$interrupted"; then
      stop_interrupted_web "$interrupted" || return 1
      return 1
    fi
    set_pointer previous "$baseline" || return 1
  else
    [[ $current == "$baseline" ]] || return 1
    printf 'Restoring the last accepted release %s.\n' "$baseline"
    if ! check_saved_runtime "$directory" || ! check_saved_runtime "$interrupted"; then
      stop_interrupted_web "$interrupted" || return 1
      return 1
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
      printf 'Automatic recovery cannot restore a Web image before the Staff Claim gate.\n' >&2
      return 1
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

recover_pending
baseline_directory=''
accepted_proxy_image=''
if [[ -e $state/current || -L $state/current ]]; then
  baseline=$(pointer current)
  baseline_directory=$(release_path "$baseline")
  # The reuse exception must come from protected accepted state, never caller
  # arguments, a previous release, or a writable/link-substituted metadata file.
  [[ $(stat -c '%u' -- "$state/current") == 0 ]] || {
    printf 'Accepted release pointer is not root-owned.\n' >&2; exit 1;
  }
  for path in /etc /etc/jambo-finance "$state" "$state/releases" \
    "$baseline_directory" "$baseline_directory/release.env"; do
    [[ ! -L $path && ( -d $path || -f $path ) ]] || {
      printf 'Accepted baseline path is missing or linked.\n' >&2; exit 1;
    }
    read -r owner permissions <<< "$(stat -c '%u %a' -- "$path")"
    [[ $owner == 0 && $permissions =~ ^[0-7]{3,4}$ ]] &&
      (( (8#$permissions & 0022) == 0 )) || {
      printf 'Accepted baseline path is not protected by root.\n' >&2; exit 1;
    }
  done
  [[ -f $baseline_directory/release.env ]] || {
    printf 'Accepted release metadata must be a regular file.\n' >&2; exit 1;
  }
  check_saved_runtime "$baseline_directory"
  accepted_proxy_image=$(value "$baseline_directory" PROXY_IMAGE)
  [[ $accepted_proxy_image =~ ^ghcr[.]io/jambo-finance/nginx@sha256:[0-9a-f]{64}$ ]] || accepted_proxy_image=''
fi
[[ -n $baseline_directory ]] || {
  printf 'Runtime-config rollout requires an accepted release baseline; bootstrap needs separate administrator review.\n' >&2
  exit 1
}
if [[ $mode == rehearse ]]; then
  baseline=$(pointer current)
  prior=$(pointer previous)
  [[ $baseline == "$reviewed_current" && $prior == "$reviewed_previous" ]] || {
    printf 'Saved releases changed since review; stop and review current/previous again.\n' >&2; exit 1;
  }
  baseline_directory=$(release_path "$baseline")
  previous_directory=$(release_path "$prior")
  if has_worker "$baseline_directory" || has_worker "$previous_directory"; then
    printf 'The container-naming rehearsal only applies to the historical web/proxy releases.\n' >&2; exit 1
  fi
  [[ ! -e $state/pending ]] || { printf 'Recovery journal is still present.\n' >&2; false; }
  cmp -s "$baseline_directory/release.env" "$previous_directory/release.env" || {
    printf 'This naming rehearsal requires identical image/settings references.\n' >&2; exit 1;
  }
  same_runtime "$baseline_directory" "$previous_directory" || {
    printf 'Naming rehearsal requires identical runtime settings.\n' >&2; exit 1;
  }
  check_release "$baseline_directory"
  candidate=rehearsal-$(date -u +%Y%m%dt%H%M%Sz)-$$
  candidate_directory=$state/releases/$candidate
  mkdir -m 0700 "$candidate_directory"
  for service in web nginx; do
    current_file=$baseline_directory/compose.$service.yaml
    previous_file=$previous_directory/compose.$service.yaml
    [[ $(docker inspect --format '{{.Name}}' "$(service_container "$service")") == "/jambo-finance-$service" ]] || {
      printf 'Current %s container does not have its expected fixed name.\n' "$service" >&2; false;
    }
    grep -Fxq "    container_name: jambo-finance-$service" "$current_file"
    sed "/^    container_name: jambo-finance-$service$/d" "$current_file" > "$candidate_directory/compare.yaml"
    cmp -s "$candidate_directory/compare.yaml" "$previous_file" || {
      printf 'Rehearsal refused: %s configuration differs beyond the approved names.\n' "$service" >&2; false;
    }
    cp -- "$previous_file" "$candidate_directory/compose.$service.yaml"
  done
  rm -- "$candidate_directory/compare.yaml"
  cp -- "$previous_directory/release.env" "$candidate_directory/release.env"
  if [[ -e $previous_directory/web.env || -L $previous_directory/web.env ]]; then
    check_runtime_file "$previous_directory/web.env"
    install -o root -g root -m 0600 -- "$previous_directory/web.env" "$candidate_directory/web.env"
  fi
  compose "$candidate_directory" web config --quiet
  compose "$candidate_directory" nginx config --quiet
  compose "$candidate_directory" nginx run --rm --no-deps --pull never -T nginx nginx -t
  printf '%s %s %s\n' "$baseline" "$candidate" "$prior" > "$state/.pending-$$"
  mv -T "$state/.pending-$$" "$state/pending"
  start_release "$candidate_directory"
  printf 'Previous configuration restored and verified:\n'
  for service in web nginx; do
    docker inspect --format '{{.Name}}' "$(service_container "$service")"
  done
  recover_pending
  [[ $(pointer current) == "$baseline" && $(pointer previous) == "$prior" ]] || {
    printf 'Release pointers changed during rehearsal; review saved state.\n' >&2; false;
  }
  printf 'Current configuration restored and verified:\n'
  for service in web nginx; do
    docker inspect --format '{{.Name}}' "$(service_container "$service")"
  done
  printf 'Rollback rehearsal complete; current/previous history is unchanged.\n'
  exit 0
fi
if [[ $mode == staff-rollback ]]; then
  prior=$(pointer previous)
  [[ $baseline == "$reviewed_current" && $prior == "$reviewed_previous" && $baseline != "$prior" ]] || {
    printf 'Saved releases changed since review. Review current and previous again.\n' >&2; exit 1;
  }
  previous_directory=$(release_path "$prior")
  check_saved_runtime "$previous_directory"
  [[ $(release_staff_profile "$baseline_directory") == live && $(release_staff_profile "$previous_directory") == bridge ]] || {
    printf 'Staff rollback requires the accepted notice release and its exact saved bridge.\n' >&2; exit 1;
  }
  check_staff_transition "$previous_directory" "$baseline_directory"
  revision=$(value "$previous_directory" REVISION)
  [[ $revision =~ ^[0-9a-f]{40}$ ]] || exit 1
  for service in web worker; do
    case $service in web) field=WEB_IMAGE ;; worker) field=WORKER_IMAGE ;; esac
    reference=$(value "$previous_directory" "$field")
    [[ $reference =~ ^ghcr\.io/jambo-finance/$service@sha256:[0-9a-f]{64}$ ]] || exit 1
    ensure_image "$reference"
    check_image "$reference" node
  done
  runtime_check "$previous_directory" readiness
  [[ $runtime_claim_gate == true ]] || { printf 'The saved Web image does not report the Staff Claim gate.\n' >&2; exit 1; }
  staff_worker_config "$previous_directory"
  printf '%s %s none staff-rollback\n' "$baseline" "$prior" > "$state/.pending-$$"
  mv -T "$state/.pending-$$" "$state/pending"
  recover_pending
  printf 'Restored saved Staff notice bridge %s.\n' "$prior"
  exit 0
fi
check_runtime_file "$runtime_source" web zeptomail
check_runtime_file "$worker_runtime_source" worker zeptomail
check_mail_pair "$runtime_source" "$worker_runtime_source" zeptomail
tls_gid=$(getent group jambo-finance-tls | cut -d: -f3)
[[ $tls_gid =~ ^[1-9][0-9]*$ ]]
docker network inspect jambo-finance-proxy >/dev/null
web_image=$(resolve_image "$1" ghcr.io/jambo-finance/web)
proxy_image=$(resolve_image "$2" ghcr.io/jambo-finance/nginx)
check_image "$proxy_image" nginx "$accepted_proxy_image"
worker_image=$(resolve_image "$worker_selector" ghcr.io/jambo-finance/worker)
# Web and worker images must be published from the same source revision.
check_image "$web_image" node
check_image "$worker_image" node

stamp=$(date -u +%Y%m%dt%H%M%sz)-$$
prior=none
if [[ -e $state/previous || -L $state/previous ]]; then prior=$(pointer previous); fi
# Refuse to discard an unrecorded manual deployment's rollback baseline.
for service in web nginx worker; do
  case $service in web) field=WEB_IMAGE ;; nginx) field=PROXY_IMAGE ;; worker) field=WORKER_IMAGE ;; esac
  reference=$(value "$baseline_directory" "$field")
  expected=''
  if [[ -n $reference ]]; then
    ensure_image "$reference"
    expected=$(docker image inspect --format '{{.Id}}' "$reference")
  fi
  selected=$(service_container "$service" true)
  actual=''
  if [[ -n $selected ]]; then actual=$(docker inspect --format '{{.Image}}' "$selected"); fi
  [[ -z $actual || $actual == "$expected" ]] || {
    printf 'Running images differ from the retained baseline; review manual changes first.\n' >&2; exit 1;
  }
done
candidate=release-$stamp
candidate_directory=$state/releases/$candidate
write_release "$candidate_directory" "$web_image" "$proxy_image" "$revision" "$source_directory" "$runtime_source"
compose "$candidate_directory" web config --quiet
compose "$candidate_directory" nginx config --quiet
if has_worker "$candidate_directory"; then compose "$candidate_directory" worker config --quiet; fi
runtime_check "$candidate_directory" readiness
profile=$(release_staff_profile "$candidate_directory")
if [[ $runtime_claim_gate == true && $profile == legacy ]]; then
  printf 'STAFF_NOTICE_PROFILE=gated\n' >> "$candidate_directory/release.env"
elif [[ $profile != legacy && $runtime_claim_gate != true ]]; then
  printf 'Staff notice rollout requires the Web image with the Admin-only Claim gate.\n' >&2; exit 1
fi
check_staff_transition "$baseline_directory" "$candidate_directory"
staff_worker_config "$candidate_directory"
compose "$candidate_directory" nginx run --rm --no-deps --pull never -T nginx nginx -t

same_worker_settings() {
  has_worker "$candidate_directory" || return 0
  cmp -s "$candidate_directory/compose.worker.yaml" "$baseline_directory/compose.worker.yaml" &&
    cmp -s "$candidate_directory/compose.web-mail.yaml" "$baseline_directory/compose.web-mail.yaml" &&
    same_runtime "$candidate_directory" "$baseline_directory" worker.env
}
if cmp -s <(sed '/^REVISION=/d' "$candidate_directory/release.env") \
    <(sed '/^REVISION=/d' "$baseline_directory/release.env") && \
   cmp -s "$candidate_directory/compose.web.yaml" "$baseline_directory/compose.web.yaml" && \
   cmp -s "$candidate_directory/compose.nginx.yaml" "$baseline_directory/compose.nginx.yaml" && \
   same_runtime "$candidate_directory" "$baseline_directory" && same_worker_settings; then
  # A source-only revision must not rotate away the last distinct rollback pair.
  # Let Compose reconcile the saved environment as well as images. Identical
  # configuration stays running; an operator's valid-but-different env converges.
  start_release "$baseline_directory"
  rm -rf -- "$candidate_directory"
  printf 'The requested images and configuration are already running; no new source release was accepted.\n'
else
  printf '%s %s %s\n' "$baseline" "$candidate" "$prior" > "$state/.pending-$$"
  mv -T "$state/.pending-$$" "$state/pending"
  start_release "$candidate_directory"
  set_pointer current "$candidate"
  recover_pending
  printf 'Accepted release %s.\n' "$candidate"
fi

# A cleanup problem must never undo an accepted, healthy deployment.
trap - ERR INT TERM
# Call only after release acceptance, while holding the deployment lock.
# keep_images must contain every current and previous release image reference.
# This function never removes volumes, build caches, or other projects' images.
cleanup_project_resources() {
  local reference image_id keep_ids=$'\n' image_ids used_by references
  local project remaining removal_output incomplete=0 unrelated
  local -a owned_refs

  if ! declare -p keep_images >/dev/null 2>&1; then
    printf 'Cleanup refused: retained image references are missing.\n' >&2
    return 1
  fi
  if (( ${#keep_images[@]} == 0 )); then
    printf 'Cleanup refused: retained image references are empty.\n' >&2
    return 1
  fi
  for reference in "${keep_images[@]}"; do
    if ! image_id=$(docker image inspect --format '{{.Id}}' "$reference"); then
      printf 'Cleanup refused: cannot identify retained image %s.\n' "$reference" >&2
      return 1
    fi
    if ! [[ $image_id =~ ^sha256:[0-9a-f]{64}$ ]]; then
      printf 'Cleanup refused: invalid retained image identity.\n' >&2
      return 1
    fi
    keep_ids+="$image_id"$'\n'
  done

  for project in jambo-finance-web jambo-finance-nginx jambo-finance-worker; do
    if ! docker container prune --force --filter "label=com.docker.compose.project=$project"; then
      printf 'Cleanup incomplete: could not remove stopped %s containers.\n' "$project" >&2
      incomplete=1
    fi
  done

  if ! image_ids=$(docker image ls --all --no-trunc --quiet | sort -u); then
    printf 'Cleanup incomplete: cannot list local images.\n' >&2
    return 1
  fi
  while IFS= read -r image_id; do
    [[ -n $image_id ]] || continue
    if ! [[ $image_id =~ ^sha256:[0-9a-f]{64}$ ]]; then
      printf 'Cleanup skipped an unrecognized local image identity.\n' >&2
      incomplete=1
      continue
    fi
    [[ $keep_ids == *$'\n'"$image_id"$'\n'* ]] && continue

    if ! used_by=$(docker ps --all --quiet --filter "ancestor=$image_id"); then
      printf 'Cleanup skipped %s: container usage could not be verified.\n' "$image_id" >&2
      incomplete=1
      continue
    fi
    [[ -z $used_by ]] || continue

    if ! references=$(docker image inspect --format '{{range .RepoTags}}{{println .}}{{end}}{{range .RepoDigests}}{{println .}}{{end}}' "$image_id"); then
      printf 'Cleanup skipped %s: references could not be inspected.\n' "$image_id" >&2
      incomplete=1
      continue
    fi
    owned_refs=()
    unrelated=0
    while IFS= read -r reference; do
      [[ -n $reference ]] || continue
      if [[ $reference =~ ^(ghcr\.io/jambo-finance/(web|nginx|worker)|jambo-finance-(web|nginx|worker))(:[A-Za-z0-9_][A-Za-z0-9_.-]*|@sha256:[0-9a-f]{64})$ ]]; then
        owned_refs+=("$reference")
      else
        unrelated=1
      fi
    done <<< "$references"
    # Unknown/dangling images and images with any unrelated alias are preserved.
    (( ${#owned_refs[@]} > 0 && unrelated == 0 )) || continue

    # No force: Docker also refuses deletion if a container starts using it.
    # Removing one name can also remove its digest alias; verify the final state.
    if removal_output=$(docker image rm --no-prune "${owned_refs[@]}" 2>&1); then
      :
    fi
    if ! remaining=$(docker image ls --all --no-trunc --quiet); then
      printf 'Cleanup incomplete: could not verify image removal.\n' >&2
      return 1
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

keep_images=()
current=$(pointer current)
previous=none
if [[ -L $state/previous ]]; then previous=$(pointer previous); fi
for retained in "$current" "$previous"; do
  [[ $retained != none ]] || continue
  directory=$(release_path "$retained")
  keep_images+=("$(value "$directory" WEB_IMAGE)" "$(value "$directory" PROXY_IMAGE)")
  if has_worker "$directory"; then keep_images+=("$(value "$directory" WORKER_IMAGE)"); fi
done
cleanup_status=0
cleanup_project_resources || cleanup_status=1
for directory in "$state/releases/"*; do
  [[ -d $directory && ! -L $directory ]] || continue
  retained=${directory##*/}
  [[ $retained == "$current" || $retained == "$previous" ]] && continue
  rm -rf -- "$directory" || cleanup_status=1
done
for temporary in "$state"/.current-* "$state"/.previous-* "$state"/.pending-*; do
  [[ -L $temporary || -f $temporary ]] || continue
  rm -f -- "$temporary" || cleanup_status=1
done

if [[ $clear_cache == true ]]; then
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
