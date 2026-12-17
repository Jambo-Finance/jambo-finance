#!/usr/bin/env bash
# Disposable local/CI verification only; this script does not deploy to the VPS.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  printf 'Usage: bash %s WEB_IMAGE NGINX_IMAGE|--web-only|--registration-only\n' "$0" >&2
  exit 2
fi

web_image=$1
nginx_image=$2

command -v docker >/dev/null

# Prove the one-shot preflight and its dependencies survive standalone packaging.
# No private settings are supplied; the container cannot make network requests.
docker run --rm --interactive --pull never --platform linux/amd64 \
  --network none --read-only --cap-drop ALL \
  --tmpfs /run/jambo-finance-case-notice:rw,noexec,nosuid,nodev,uid=1000,gid=1000,mode=0700,size=1m \
  --security-opt no-new-privileges:true --entrypoint node \
  "$web_image" --input-type=module - "$nginx_image" <<'NODE'
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat } from 'node:fs/promises';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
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
assert.ok(validateRuntime({ ...settings, ZEPTOMAIL_SEND_TOKEN: undefined }).errors.includes('ZEPTOMAIL_SEND_TOKEN_INVALID'));
console.log('Runtime checker and PostgreSQL dependency loaded offline. ZeptoMail settings checked.');

const socketPath = '/run/jambo-finance-case-notice/reader.sock';
const customerTarget = JSON.stringify({
  authOrigin: settings.BETTER_AUTH_URL, databaseHost: 'ep-fixture-pooler.us-east-1.aws.neon.tech',
  databaseName: 'neondb', databasePort: 5432, databaseRole: 'jambo_web',
});
const selected = { ...settings, JAMBO_CUSTOMER_RELEASE_TARGET: customerTarget };
assert.equal(validateRuntime(settings).checks.customerReleaseTarget, undefined);
assert.equal(validateRuntime(selected).checks.customerReleaseTarget, true);
// A different branch can have the same role, database name and public origin.
const differentBranch = { ...selected, DATABASE_URL: settings.DATABASE_URL.replace('ep-fixture-', 'ep-other-') };
assert.equal(validateRuntime(differentBranch).checks.customerReleaseTarget, false);
const port = 41371;
async function stop(child, exited) {
  child.kill();
  if (await Promise.race([exited.then(() => false), delay(2_000, true, { ref: false })])) {
    child.kill('SIGKILL');
    await exited;
  }
}
async function checkSignup(env, expectedCode) {
  const child = spawn(process.execPath, ['/app/apps/web/server.js'], {
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, ...env, PORT: String(port) },
  });
  const exited = once(child, 'exit');
  try {
    // No bound host port, database or mail transport. Exercise the packaged handler.
    let ready = false;
    for (let attempt = 0; attempt < 100 && !ready; attempt++) {
      assert.equal(child.exitCode, null, 'Packaged Web exited before Auth was reachable.');
      const probe = createConnection({ host: '127.0.0.1', port });
      ready = await once(probe, 'connect').then(() => true, () => false);
      probe.destroy();
      if (!ready) await delay(100);
    }
    assert.ok(ready, 'Packaged Auth did not start.');
    const host = new URL(settings.BETTER_AUTH_URL).host;
    const response = await new Promise((resolve, reject) => {
      const signup = request({
        host: '127.0.0.1', port, path: '/api/auth/sign-up/email', method: 'POST',
        signal: AbortSignal.timeout(8_000),
        headers: {
          host, origin: settings.BETTER_AUTH_URL, 'content-type': 'application/json',
          'x-forwarded-host': host, 'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
          'x-forwarded-for': '192.0.2.5', 'x-real-ip': '192.0.2.5', 'sec-fetch-site': 'same-origin',
        },
      }, resolve);
      signup.once('error', reject);
      signup.end('{}');
    });
    assert.equal(response.statusCode, 503);
    assert.equal(response.headers['cache-control'], 'private, no-store');
    let body = '';
    for await (const part of response) body += part;
    assert.equal(response.headers['set-cookie'], undefined);
    assert.deepEqual(JSON.parse(body), { code: expectedCode });
  } finally {
    await stop(child, exited);
  }
}
if (process.argv[2] === '--registration-only') {
  const held = { ...selected, JAMBO_CUSTOMER_REGISTRATION_ENABLED: 'false' };
  const open = { ...selected, JAMBO_CUSTOMER_REGISTRATION_ENABLED: 'true' };
  const mismatch = { ...differentBranch, JAMBO_CUSTOMER_REGISTRATION_ENABLED: 'true' };
  for (const [env, state, code] of [
    [selected, 'held', 'CUSTOMER_REGISTRATION_HELD'],
    [held, 'held', 'CUSTOMER_REGISTRATION_HELD'],
    [mismatch, 'invalid', 'CUSTOMER_RELEASE_UNAVAILABLE'],
    [open, 'open', 'AUTHENTICATION_UNAVAILABLE'],
    [held, 'held', 'CUSTOMER_REGISTRATION_HELD'],
  ]) {
    const { ok, checks } = validateRuntime(env);
    assert.equal(ok, state !== 'invalid');
    assert.equal(checks.customerRegistrationHeld, state === 'held' ? true : undefined);
    assert.equal(checks.customerRegistrationOpen, state === 'open' ? true : undefined);
    // Only the HTTP child lacks a secret. Only an open gate should reach Auth setup.
    await checkSignup({ ...env, BETTER_AUTH_SECRET: '' }, code);
    console.log(`Packaged signup ${state}: ${code} (no account or email).`);
  }
  process.exit(0);
}
await checkSignup(differentBranch, 'CUSTOMER_RELEASE_UNAVAILABLE');
console.log('Packaged Auth refused a different database branch before signup.');
const web = spawn(process.execPath, ['/app/apps/web/server.js'], {
  stdio: ['ignore', 'ignore', 'inherit'],
  env: {
    ...process.env, ...selected, PORT: String(port),
    JAMBO_REVIEWED_RETURN_DEPLOYMENT: JSON.stringify({
      scopes: [{ scopeKey: 'fixture-federal-only', taxYear: 2026, requiredStateCodes: [] }],
      storage: {
        bucket: 'fixture-reviewed-return-custody', expectedBucketOwner: '123456789012', region: 'us-east-2',
        kmsKeyArn: 'arn:aws:kms:us-east-2:123456789012:key/01234567-89ab-cdef-0123-456789abcdef',
      },
    }),
    CASE_NOTICE_READER_SOCKET_PATH: socketPath,
  },
});
const exited = once(web, 'exit');
try {
  let socketFile;
  for (let attempt = 0; attempt < 100; attempt++) {
    assert.equal(web.exitCode, null, 'Packaged Web exited before the notice reader started.');
    socketFile = await lstat(socketPath).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (socketFile?.isSocket() && (socketFile.mode & 0o777) === 0o600) break;
    await delay(100);
  }
  assert.ok(socketFile?.isSocket(), 'Packaged Web did not create its notice socket.');
  assert.equal(socketFile.uid, process.getuid());
  assert.equal(socketFile.mode & 0o777, 0o600);
  const client = createConnection({ path: socketPath, signal: AbortSignal.timeout(3_000) });
  client.once('connect', () => client.write('{"kind":"container-smoke"}\n'));
  let reply = '';
  try {
    for await (const part of client) {
      reply += part.toString('utf8');
      assert.ok(reply.length <= 32, 'Unexpected response from the private notice socket.');
    }
  } finally {
    client.destroy();
  }
  assert.equal(reply, '{"ok":false}\n');
  console.log('Packaged Web started its private notice reader and refused an unsupported request.');
} finally {
  await stop(web, exited);
}
NODE

if [[ $nginx_image == --web-only || $nginx_image == --registration-only ]]; then exit 0; fi

for command in curl openssl node; do
  command -v "$command" >/dev/null
done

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

# Direct visits must still save language changes. Only plain page requests may share HTML.
home_headers="$temporary_directory/home.headers"
home_request() {
  local path=$1 expected=$2
  shift 2
  expect_status 200 "${https_options[@]}" --dump-header "$home_headers" --output /dev/null "$@" "$https_url/$path"
  grep -Eiq "^x-cache-status: ($expected)[[:space:]]*$" "$home_headers"
}
sw_cookie='JAMBO_FINANCE_LOCALE=sw'
home_request en 'HIT|EXPIRED|MISS'
home_request en HIT
home_request sw 'MISS|EXPIRED' --cookie "$sw_cookie"
home_request sw HIT --cookie "$sw_cookie"
if grep -iq '^set-cookie:' "$home_headers"; then exit 1; fi
home_request sw BYPASS
grep -iq "^set-cookie: $sw_cookie;" "$home_headers"
grep -iq '^cache-control: .*no-store' "$home_headers"
home_request 'en?source=test' BYPASS
home_request en BYPASS --cookie 'session=fixture'
home_request en BYPASS --header 'Authorization: Bearer fixture'
# Next.js redirects this partial request to the address with its component query.
expect_status 307 "${https_options[@]}" --header 'RSC: 1' --output /dev/null \
  --dump-header "$home_headers" "$https_url/en"
grep -iq '^x-cache-status: BYPASS' "$home_headers"
expect_status 307 "${https_options[@]}" --cookie "$sw_cookie" --output /dev/null \
  --dump-header "$home_headers" "$https_url/?source=test"
grep -Eiq '^location: (https://jambofinance\.com(:[0-9]+)?)?/sw\?source=test[[:space:]]*$' "$home_headers"
grep -iq '^cache-control: .*no-store' "$home_headers"
printf 'Homepage language, cache reuse and private requests passed.\n'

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
