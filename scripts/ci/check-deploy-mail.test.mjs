import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const deploy = readFileSync(new URL('../../infrastructure/deploy.sh', import.meta.url), 'utf8');
const functions = ['value', 'release_path', 'pointer', 'set_pointer', 'check_runtime_file',
  'has_runtime', 'has_worker', 'check_mail_pair', 'release_mail_transport', 'check_saved_runtime',
  'start_release', 'recover_pending'].map(name => {
  const signature = name + '() {';
  const start = deploy.indexOf(signature);
  assert.notEqual(start, -1, name);
  const end = deploy.indexOf('\n}', start);
  return deploy.slice(start, end < 0 ? undefined : end + 2).split('\n')
    .slice(0, name === 'value' || name === 'has_worker' ? 1 : undefined).join('\n');
}).join('\n');

const shared = 'PUBLIC_APP_ORIGIN=https://jambofinance.com\nMAIL_DELIVERY_KEY=' + Buffer.alloc(32, 7).toString('base64') + '\n';
const legacy = 'AWS_REGION=us-east-2\nSES_FROM_ADDRESS=accounts@jambofinance.com\nSES_CONFIGURATION_SET=fixture\n';
const zeptomail = 'ZEPTOMAIL_API_URL=https://cpaas.zoho.com/v1.1/email\nZEPTOMAIL_FROM_ADDRESS=accounts@jambofinance.com\n'
  + 'ZEPTOMAIL_SEND_TOKEN=DISPOSABLE_TOKEN_MARKER\nZEPTOMAIL_REPLY_TO_ADDRESS=reply@example.com\n';
const pooler = 'ep-fixture-pooler.us-east-1.aws.neon.tech/neondb';
const web = shared + 'BETTER_AUTH_SECRET=disposable-auth-secret\nMAIL_WAKE_RELAY_SECRET='
  + Buffer.alloc(32, 9).toString('base64') + '\nDATABASE_URL=postgresql://jambo_web:fixture@' + pooler + '?sslmode=verify-full\n';
const worker = shared + 'DATABASE_URL=postgresql://jambo_mail_worker:' + 'a'.repeat(43) + '@' + pooler + '?sslmode=verify-full\n';
const digest = service => 'ghcr.io/jambo-finance/' + service + '@sha256:' + 'a'.repeat(64);

function snapshot(state, name, transport, {
  webMail = transport === 'ses' ? legacy : zeptomail,
  workerMail = transport === 'ses' ? legacy + 'AWS_ACCESS_KEY_ID=fixture\nAWS_SECRET_ACCESS_KEY=fixture\n' : zeptomail,
} = {}) {
  const directory = join(state, 'releases', name);
  mkdirSync(directory, { mode: 0o700 });
  const metadata = ['WEB_IMAGE=' + digest('web'), 'PROXY_IMAGE=' + digest('nginx'), 'WORKER_IMAGE=' + digest('worker')];
  if (transport !== 'ses') metadata.push('MAIL_TRANSPORT=' + transport);
  writeFileSync(join(directory, 'release.env'), metadata.join('\n') + '\n', { mode: 0o600 });
  writeFileSync(join(directory, 'web.env'), web + webMail, { mode: 0o600 });
  writeFileSync(join(directory, 'worker.env'), worker + workerMail, { mode: 0o600 });
  return directory;
}

function fixture(t) {
  const state = mkdtempSync(join(realpathSync(tmpdir()), 'jambo-deploy-mail-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  mkdirSync(join(state, 'releases'), { mode: 0o700 });
  return state;
}

function run(state, operation, ...arguments_) {
  const program = functions + String.raw`
state=$1
shift
export LC_ALL=C
# These disposable fixtures exercise provider decisions without host root access.
stat() {
  if [[ $2 == %a ]]; then printf '700\n';
  elif [[ $4 == *.env ]]; then printf '0 600\n'; else printf '0 700\n'; fi
}
ensure_image() { return 0; }
compose() { printf 'compose %s %s %s\n' "$(basename "$1")" "$2" "$3"; }
check_release() { printf 'accept %s pause=%s\n' "$(basename "$1")" "$2"; }
` + operation;
  return spawnSync('bash', ['-euc', program, 'fixture', state, ...arguments_], { encoding: 'utf8' });
}

test('saved SES and ZeptoMail snapshots validate under their own provider contracts', t => {
  const state = fixture(t);
  const old = snapshot(state, 'old', 'ses');
  const current = snapshot(state, 'new', 'zeptomail');
  for (const path of [old, current]) {
    const result = run(state, 'check_saved_runtime "$1"', path);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.notEqual(run(state, 'check_runtime_file "$1/web.env" web zeptomail', old).status, 0);
});

test('ZeptoMail snapshots reject missing or prefixed tokens, mixed providers and different Reply-To addresses', t => {
  const state = fixture(t);
  const badSettings = [
    zeptomail.replace(/^ZEPTOMAIL_SEND_TOKEN=.*\n/m, ''),
    zeptomail.replace('DISPOSABLE_TOKEN_MARKER', 'Zoho-enczapikey DISPOSABLE_TOKEN_MARKER'),
    zeptomail + 'SES_FROM_ADDRESS=accounts@jambofinance.com\n',
    zeptomail.replace('reply@example.com', 'other@example.com'),
  ];
  for (const [index, workerMail] of badSettings.entries()) {
    const path = snapshot(state, 'bad-' + index, 'zeptomail', { workerMail });
    const result = run(state, 'check_saved_runtime "$1"', path);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /DISPOSABLE_TOKEN_MARKER/);
  }
  assert.notEqual(run(state, 'check_saved_runtime "$1"', snapshot(state, 'unknown', 'unknown')).status, 0);
});

for (const transport of ['ses', 'zeptomail']) {
  test('failed ZeptoMail candidate restores matching ' + transport + ' snapshot', t => {
    const state = fixture(t);
    snapshot(state, 'baseline', transport);
    snapshot(state, 'candidate', 'zeptomail');
    symlinkSync('releases/baseline', join(state, 'current'));
    writeFileSync(join(state, 'pending'), 'baseline candidate none\n');
    const result = run(state, 'recover_pending');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /compose baseline web up\ncompose baseline nginx up/);
    if (transport === 'ses') {
      assert.match(result.stdout, /compose candidate worker rm/);
      assert.doesNotMatch(result.stdout, /compose baseline worker up/);
      assert.match(result.stdout, /accept baseline pause=true/);
    } else {
      assert.match(result.stdout, /compose baseline worker up/);
      assert.match(result.stdout, /accept baseline pause=false/);
    }
    assert.throws(() => readFileSync(join(state, 'pending')), { code: 'ENOENT' });
  });
}
