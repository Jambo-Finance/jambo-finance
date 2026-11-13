#!/usr/bin/env bash
# Disposable local/CI verification only; this script does not deploy to the VPS.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  printf 'Usage: bash %s WEB_IMAGE NGINX_IMAGE\n' "$0" >&2
  exit 2
fi

web_image=$1
nginx_image=$2

for command in docker curl openssl node; do
  command -v "$command" >/dev/null
done

# Prove the one-shot preflight and its dependencies survive standalone packaging.
# No private settings are supplied; the container cannot make network requests.
docker run --rm --interactive --pull never --platform linux/amd64 \
  --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true --entrypoint node \
  "$web_image" --input-type=module - <<'NODE'
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
const { validateRuntime } = await import('/app/apps/web/check-runtime.mjs');
assert.equal(validateRuntime({}).ok, false);
const require = createRequire('/app/apps/web/server.js');
const { Client } = require('pg');
assert.equal(typeof new Client({ host: 'fixture.invalid' }).connect, 'function');
const settings = {
  NODE_ENV: 'production', HOSTNAME: '0.0.0.0', PORT: '3000',
  BETTER_AUTH_URL: 'https://jambofinance.com',
  BETTER_AUTH_SECRET: 'disposable-auth-secret-for-container-smoke',
  PUBLIC_APP_ORIGIN: 'https://jambofinance.com',
  MAIL_DELIVERY_KEY: Buffer.alloc(32, 7).toString('base64'),
  GENERAL_SUPPORT_PROOF_KEY: Buffer.alloc(32, 9).toString('base64'),
  DATABASE_URL: 'postgresql://jambo_web:fixture@ep-fixture-pooler.us-east-1.aws.neon.tech/neondb?sslmode=verify-full',
  ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
  ZEPTOMAIL_FROM_ADDRESS: 'accounts@jambofinance.com',
  ZEPTOMAIL_SEND_TOKEN: 'disposable-token-for-container-smoke',
  ZEPTOMAIL_REPLY_TO_ADDRESS: 'reply@example.com',
};
assert.equal(validateRuntime(settings).ok, true);
delete settings.ZEPTOMAIL_SEND_TOKEN;
assert.ok(validateRuntime(settings).errors.includes('ZEPTOMAIL_SEND_TOKEN_INVALID'));
console.log('Runtime checker and PostgreSQL dependency loaded offline. ZeptoMail settings checked.');
NODE

temporary_directory=$(mktemp -d)
test_name="jambo-finance-ci-$$-$RANDOM"
network="$test_name-network"
web="$test_name-web"
nginx="$test_name-nginx"

cleanup() {
  local status=$?
  trap - EXIT

  if [[ $status -ne 0 ]]; then
    for container in "$web" "$nginx"; do
      if docker inspect "$container" >/dev/null 2>&1; then
        docker logs --tail 60 "$container" >&2 || true
      fi
    done
  fi

  docker rm --force "$nginx" "$web" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  rm -rf -- "$temporary_directory"
  exit "$status"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir "$temporary_directory/tls"
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 \
  -keyout "$temporary_directory/tls/origin.key" \
  -out "$temporary_directory/tls/origin.pem" \
  -subj '/CN=jambofinance.com' \
  -addext 'subjectAltName=DNS:jambofinance.com,DNS:www.jambofinance.com' \
  >/dev/null 2>&1
# Only this disposable test key is world-readable, inside the private temp folder.
chmod 0444 "$temporary_directory/tls/origin.key" "$temporary_directory/tls/origin.pem"

docker network create "$network" >/dev/null

docker run --detach --pull never --name "$web" \
  --platform linux/amd64 \
  --network "$network" --network-alias jambo-finance-web \
  --init --cap-drop ALL --security-opt no-new-privileges:true \
  "$web_image" >/dev/null

docker run --detach --pull never --name "$nginx" \
  --platform linux/amd64 \
  --network "$network" \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=32m \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --publish 127.0.0.1::8080 --publish 127.0.0.1::8443 \
  --mount "type=bind,source=$temporary_directory/tls,target=/etc/nginx/tls,readonly" \
  "$nginx_image" >/dev/null

http_address=$(docker port "$nginx" 8080/tcp)
https_address=$(docker port "$nginx" 8443/tcp)
https_port=${https_address##*:}
https_url="https://jambofinance.com:$https_port"
https_options=(
  --cacert "$temporary_directory/tls/origin.pem"
  --resolve "jambofinance.com:$https_port:127.0.0.1"
)

ready=false
for ((attempt = 0; attempt < 30; attempt++)); do
  if health_status=$(curl --noproxy '*' --fail --silent --show-error \
    --connect-timeout 1 --max-time 2 "${https_options[@]}" \
    --output "$temporary_directory/health.json" --write-out '%{http_code}' \
    "$https_url/healthz" 2>"$temporary_directory/readiness.log") && \
    [[ $health_status == 200 ]]; then
    ready=true
    break
  fi
  sleep 1
done

if [[ $ready != true ]]; then
  cat "$temporary_directory/readiness.log" >&2
  printf 'The HTTPS proxy did not become ready.\n' >&2
  exit 1
fi

node -e 'if(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).status!=="ok") process.exit(1)' \
  "$temporary_directory/health.json"
printf 'HTTPS health: 200, status=ok\n'

expect_status() {
  local expected=$1 actual
  shift
  actual=$(curl --noproxy '*' --silent --show-error \
    --connect-timeout 2 --max-time 10 --write-out '%{http_code}' "$@")
  if [[ $actual != "$expected" ]]; then
    printf 'Expected HTTP %s; received %s.\n' "$expected" "$actual" >&2
    return 1
  fi
}

for locale in en sw; do
  expect_status 200 "${https_options[@]}" \
    --output "$temporary_directory/$locale.html" "$https_url/$locale"
  language=$locale
  if [[ $locale == sw ]]; then language=sw-TZ; fi
  grep -q "<html[^>]*lang=\"$language\"" "$temporary_directory/$locale.html"
  printf 'HTTPS /%s: 200, correct document language\n' "$locale"
done

asset=$(node -e '
  const html=require("node:fs").readFileSync(process.argv[1],"utf8");
  const match=html.match(/\/_next\/static\/[^"\s<>]+\.(?:js|css)(?:\?[^"\s<>]*)?/);
  if(!match) process.exit(1);
  process.stdout.write(match[0].replaceAll("&amp;","&"));
' "$temporary_directory/en.html")
expect_status 200 "${https_options[@]}" --output /dev/null "$https_url$asset"
printf 'Built static asset: 200\n'

expect_status 308 --header 'Host: jambofinance.com' \
  --dump-header "$temporary_directory/redirect.headers" --output /dev/null \
  "http://$http_address/en"
grep -iq '^location: https://jambofinance.com/en[[:space:]]*$' \
  "$temporary_directory/redirect.headers"
printf 'HTTP: 308 redirect to HTTPS\n'

expect_status 404 --header 'Host: unknown.invalid' \
  --output /dev/null "http://$http_address/"
printf 'Unknown HTTP host: 404\n'

expect_status 200 "${https_options[@]}" --header 'Accept-Encoding: br' \
  --dump-header "$temporary_directory/brotli.headers" \
  --output "$temporary_directory/en.br" "$https_url/en"
grep -iq '^content-encoding: br[[:space:]]*$' "$temporary_directory/brotli.headers"
node -e '
  const html=require("node:zlib").brotliDecompressSync(require("node:fs").readFileSync(process.argv[1])).toString();
  if(!/<html[^>]*lang="en"/.test(html)) process.exit(1);
' "$temporary_directory/en.br"
printf 'Brotli: negotiated and successfully decoded\n'
