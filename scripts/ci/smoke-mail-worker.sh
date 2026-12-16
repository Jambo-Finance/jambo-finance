#!/usr/bin/env bash
# Local/CI only. The PostgreSQL and socket fixtures use a private Docker network.
set -euo pipefail

if [[ $# -ne 2 ]]; then
  printf 'Usage: bash %s WORKER_IMAGE WEB_IMAGE\n' "$0" >&2
  exit 2
fi

export WORKER_IMAGE=$1 WEB_IMAGE=$2
repository=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$repository"

umask 077
temporary_directory=$(mktemp -d)
fixture="jambo-finance-mail-ci-$$-$RANDOM"
postgres="$fixture-postgres"
export FIXTURE_WORKER="$fixture-worker"
export FIXTURE_NETWORK="$fixture-network"
export FIXTURE_SOCKET_VOLUME="$fixture-socket"
export FIXTURE_CASE_NOTICE_VOLUME="$fixture-notice-socket"

docker() {
  env -u DOCKER_HOST -u DOCKER_CONTEXT docker --host unix:///var/run/docker.sock "$@"
}

worker_compose() {
  docker compose --project-name "$fixture-worker" --project-directory "$temporary_directory" \
    --env-file /dev/null \
    --file "$repository/infrastructure/compose.worker.yaml" --file "$temporary_directory/worker-fixture.yaml" "$@"
}

web_compose() {
  docker compose --project-name "$fixture-web" --project-directory "$temporary_directory" \
    --env-file /dev/null \
    --file "$repository/infrastructure/compose.web.yaml" --file "$repository/infrastructure/compose.web-mail.yaml" \
    --file "$temporary_directory/web-fixture.yaml" "$@"
}

cleanup() {
  local status=$?
  trap - EXIT
  if [[ $status -ne 0 ]]; then
    docker logs --tail 60 "$FIXTURE_WORKER" >&2 || true
  fi
  docker rm --force --volumes "$FIXTURE_WORKER" "$postgres" >/dev/null 2>&1 || true
  docker volume rm "$FIXTURE_SOCKET_VOLUME" "$FIXTURE_CASE_NOTICE_VOLUME" >/dev/null 2>&1 || true
  docker network rm "$FIXTURE_NETWORK" >/dev/null 2>&1 || true
  rm -rf -- "$temporary_directory"
  exit "$status"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cat > "$temporary_directory/worker-fixture.yaml" <<'YAML'
services:
  worker:
    container_name: ${FIXTURE_WORKER}
networks:
  default:
    external: true
    name: ${FIXTURE_NETWORK}
volumes:
  mail-socket:
    name: ${FIXTURE_SOCKET_VOLUME}
  case-notice-socket:
    name: ${FIXTURE_CASE_NOTICE_VOLUME}
YAML

cat > "$temporary_directory/web-fixture.yaml" <<'YAML'
networks:
  proxy:
    name: ${FIXTURE_NETWORK}
volumes:
  mail-socket:
    name: ${FIXTURE_SOCKET_VOLUME}
  case-notice-socket:
    name: ${FIXTURE_CASE_NOTICE_VOLUME}
YAML

: > "$temporary_directory/web.env"
cat > "$temporary_directory/worker.env" <<'ENV'
DATABASE_URL=postgresql://fixture_mail_worker:synthetic-worker-password@fixture-db/postgres
ZEPTOMAIL_API_URL=https://cpaas.zoho.com/v1.1/email
ZEPTOMAIL_FROM_ADDRESS=fixture@example.invalid
ZEPTOMAIL_SEND_TOKEN=synthetic-key
MAIL_DELIVERY_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
PUBLIC_APP_ORIGIN=https://example.invalid
MAIL_POLL_SECONDS=1
ENV

docker network create --internal "$FIXTURE_NETWORK" >/dev/null
docker run --detach --rm --name "$postgres" --platform linux/amd64 \
  --network "$FIXTURE_NETWORK" --network-alias fixture-db \
  --tmpfs /var/lib/postgresql \
  --env POSTGRES_PASSWORD=synthetic-postgres-password \
  postgres:18.6-bookworm@sha256:f1ea2a1a4fb7b68d4836be1fdcb8a6466a89b072158bf9d97663600538c294c5 >/dev/null

for ((attempt = 0; attempt < 45; attempt++)); do
  if docker exec "$postgres" pg_isready --quiet --host 127.0.0.1 --username postgres; then
    break
  fi
  sleep 1
done

fixture_sql() {
  docker exec --interactive "$postgres" psql -X -qAt --set ON_ERROR_STOP=1 --username postgres "$@"
}

migrations=$(node --input-type=module - <<'NODE'
import { readFileSync } from 'node:fs';
const entries = JSON.parse(readFileSync('apps/web/migrations/meta/_journal.json', 'utf8')).entries;
for (const { tag } of entries) {
  if (!/^\d{4}_[a-z0-9_]+$/.test(tag)) process.exit(1);
  console.log(tag);
}
NODE
)
while IFS= read -r migration; do
  fixture_sql < "apps/web/migrations/$migration.sql"
done <<< "$migrations"
fixture_sql < apps/web/migrations/drafts/application-jobs.sql >/dev/null
fixture_sql <<'SQL'
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE ROLE fixture_mail_worker LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD 'synthetic-worker-password';
SQL

node --input-type=module - <<'NODE' | fixture_sql
import { buildGeneralSupportMailGrantStatements } from './apps/web/scripts/general-support-mail-permissions.mjs';
import { buildCaseNotificationGrantStatements } from './apps/web/scripts/case-notification-permissions.mjs';
const role = 'fixture_mail_worker';
for (const statement of [
  ...buildGeneralSupportMailGrantStatements(role, 'worker'),
  ...buildCaseNotificationGrantStatements(role, 'worker'),
]) console.log(`${statement};`);
NODE

worker_compose up --detach --pull never --no-build --wait --wait-timeout 90 worker
web_compose run --rm --no-deps --pull never -T web node /app/check-mail-worker.mjs

# Neither service is configured to start the private Case notice listener.
# Check that the Web image can create a capability in the mounted directory
# and that the real worker image cannot replace it through its read-only mount.
web_compose run --rm --no-deps --pull never -T web node --input-type=module -e '
  import assert from "node:assert/strict";
  import { stat, writeFile } from "node:fs/promises";
  const directory = "/run/jambo-finance-case-notice";
  const state = await stat(directory);
  assert.equal(state.uid, process.getuid());
  assert.equal(state.mode & 0o777, 0o700);
  assert.equal(process.env.CASE_NOTICE_READER_SOCKET_PATH, undefined);
  await writeFile(directory + "/fixture-marker", "web-owned", { flag: "wx", mode: 0o600 });'
worker_compose exec -T worker node --input-type=module -e '
  import assert from "node:assert/strict";
  import { readFile, writeFile } from "node:fs/promises";
  const marker = "/run/jambo-finance-case-notice/fixture-marker";
  assert.equal(process.env.CASE_NOTICE_READER_SOCKET_PATH, undefined);
  assert.equal(await readFile(marker, "utf8"), "web-owned");
  await assert.rejects(writeFile(marker, "worker-write"), { code: "EROFS" });'

# The one-off web process has the real non-root image user and read-only mount.
# Check that it can wake another drain and observe the worker returning to idle.
web_compose run --rm --no-deps --pull never -T web node --input-type=module - <<'NODE'
import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readMailWorkerSnapshot, sendMailWorkerArm } from '/app/mail-wake/wake.js';

const path = process.env.MAIL_WAKE_SOCKET_PATH;
const directory = await stat(dirname(path));
const socket = await stat(path);
assert.equal(directory.uid, process.getuid());
assert.equal(directory.mode & 0o777, 0o700);
assert.equal(socket.mode & 0o777, 0o600);
assert.ok(socket.isSocket());
const initial = await readMailWorkerSnapshot(path);
assert.equal(initial.phase, 'idle');
assert.equal(initial.queuedCount, 0);
assert.ok(initial.observedAt);
await sendMailWorkerArm(path);
const deadline = performance.now() + 5000;
while (performance.now() < deadline) {
  const current = await readMailWorkerSnapshot(path);
  if (current.phase === 'idle' && current.observedAt !== initial.observedAt) process.exit(0);
  await delay(100);
}
throw new Error('The worker did not return to idle after the web socket wake.');
NODE

[[ $(fixture_sql --command "SELECT count(*) FROM pg_stat_activity WHERE usename='fixture_mail_worker'") == 0 ]]

# Give a different UID the very same mount. Unix permissions must deny it.
docker run --rm --pull never --network none --user 65534:65534 --cap-drop ALL \
  --mount "type=volume,source=$FIXTURE_SOCKET_VOLUME,target=/run/jambo-finance-mail,readonly" \
  --entrypoint node "$WEB_IMAGE" --input-type=module -e '
    import { lstat } from "node:fs/promises";
    try { await lstat("/run/jambo-finance-mail/worker.sock"); process.exitCode = 1; }
    catch (error) { if (error.code !== "EACCES") throw error; }'

printf 'Worker image: restricted queue ready, web wake acknowledged, unrelated UID denied, idle PostgreSQL sessions zero.\n'
