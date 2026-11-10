import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { constants, accessSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import console from 'node:console';
import { fileURLToPath, URL } from 'node:url';

const suites = {
  verification: '--authenticator-race',
  cancellation: '--authenticator-disable',
  challenges: '--pending-challenge',
  versions: '--authenticator-version',
  session: '--current-session',
  'recovery-codes': '--exact-batch-disposable',
  logout: '--logout-confirmation',
  passkeys: '--passkey-policy',
  'password-reset': '--password-reset',
  'email-otp': '--email-verification-otp',
  account: '--account-access',
};
const [selection = 'all', ...extra] = process.argv.slice(2);
assert(extra.length === 0 && (selection === 'all' || selection === 'onboarding' || selection === 'policy' || Object.hasOwn(suites, selection)),
  `Usage: pnpm test:auth [all|${Object.keys(suites).join('|')}|onboarding|policy]`);

const app = fileURLToPath(new URL('../../', import.meta.url));
const runtime = fileURLToPath(new URL('./runtime.mjs', import.meta.url));
const reports = path.join(app, 'test-results/authentication');
mkdirSync(reports, { recursive: true });
assert.equal(realpathSync(reports), reports, 'Test output must not be a symlink');

function postgresBinaries() {
  const candidates = [];
  if (process.env.AUTH_TEST_POSTGRES_BIN) {
    candidates.push(process.env.AUTH_TEST_POSTGRES_BIN);
  } else {
    try {
      candidates.push(execFileSync('pg_config', ['--bindir'], {
        encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'],
      }).trim());
    } catch { /* Try existing conventional installations. Never install tools. */ }
    candidates.push('/opt/homebrew/opt/postgresql@17/bin', '/usr/lib/postgresql/17/bin');
  }
  for (const candidate of candidates) {
    try {
      for (const name of ['initdb', 'pg_ctl', 'postgres']) {
        accessSync(path.join(candidate, name), constants.X_OK);
      }
      return candidate;
    } catch { /* Missing tools are not installed by a test. */ }
  }
  throw new Error('PostgreSQL server tools are required. Set AUTH_TEST_POSTGRES_BIN to an existing installation.');
}

const binaries = postgresBinaries();
const selected = selection === 'all' ? Object.entries(suites) : Object.hasOwn(suites, selection) ? [[selection, suites[selection]]] : [];
for (const [name, mode] of selected) {
  // Validate selection before making temporary data. A private Unix socket is
  // the only listener; no DATABASE_URL or application environment is inherited.
  const directory = mkdtempSync('/tmp/auth-race-');
  const dataDirectory = path.join(directory, 'data');
  const environment = { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', TMPDIR: directory };
  let startAttempted = false;
  let runFailure;
  let shutdownFailure;
  function postgres(program, args) {
    execFileSync(path.join(binaries, program), args, {
      env: environment, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000,
    });
  }
  console.log(`Checking Auth: ${name}`);
  try {
    postgres('initdb', ['-D', dataDirectory, '--username', 'auth_race_fixture', '--auth-local=trust', '--auth-host=reject', '--no-locale']);
    startAttempted = true;
    postgres('pg_ctl', ['-D', dataDirectory, '-l', path.join(directory, 'postgres.log'), '-o', `-c listen_addresses='' -c unix_socket_directories=${directory} -p 59437`, '-w', 'start']);
    const result = spawnSync(process.execPath, [runtime, mode], {
      stdio: 'inherit',
      timeout: 120_000,
      env: {
        ...environment,
        AUTH_RACE_DATA_DIRECTORY: dataDirectory,
        AUTH_RACE_SOCKET_DIRECTORY: directory,
        AUTH_RACE_SOCKET_PORT: '59437',
        AUTH_TEST_REPORT_DIRECTORY: reports,
      },
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `${name} suite failed`);
  } catch (error) {
    runFailure = error;
  } finally {
    if (startAttempted) {
      try {
        postgres('pg_ctl', ['-D', dataDirectory, '-m', 'fast', '-w', 'stop']);
      } catch {
        // Never unlink the data of a server whose shutdown was not confirmed.
        shutdownFailure = new Error(`PostgreSQL shutdown could not be confirmed. Retained fixture: ${directory}`, { cause: runFailure });
      }
    }
    if (!shutdownFailure) rmSync(directory, { recursive: true, force: true });
    writeFileSync(path.join(reports, `${name}-fixture-cleanup.json`), JSON.stringify({
      suite: name,
      checkedAt: new Date().toISOString(),
      fixtureDirectory: directory,
      serverStartAttempted: startAttempted,
      serverShutdownConfirmed: startAttempted && !shutdownFailure,
      fixtureDirectoryRemoved: !existsSync(directory),
      testSucceeded: !runFailure && !shutdownFailure,
    }, null, 2) + '\n');
  }
  if (shutdownFailure) throw shutdownFailure;
  if (runFailure) throw runFailure;
}

if (selection === 'all' || selection === 'onboarding') {
  console.log('Checking Auth: onboarding');
  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1',
    'tests/authentication/account-setup-state.test.mjs',
    'tests/authentication/authentication-client.test.mjs',
    'tests/authentication/authentication-flow-store.test.mjs',
    'tests/authentication/account-setup-server.test.mjs',
    'tests/authentication/authentication-page-origin.test.mjs',
    'tests/authentication/development-signup-policy.test.mjs',
    'tests/authentication/passkey-origin.test.mjs',
    'tests/authentication/synthetic-signup-policy.test.mjs',
    'tests/authentication/authentication-access.test.mjs',
    'tests/authentication/authentication-routes.test.mjs',
    'tests/authentication/authentication-redirects.test.mjs',
    'tests/authentication/resource-request.test.mjs',
    'tests/authentication/session-policy-routes.test.mjs',
    'tests/browser/staff-session-request.test.mjs',
    'tests/browser/staff-session-http.test.mjs',
    'tests/browser/staff-session-controller.test.mjs',
    'tests/authentication/email-sender.test.mjs',
    'tests/authentication/password-reset-email.test.mjs',
    'tests/authentication/password-reset-ui.test.mjs',
    'tests/authentication/password-reset-rate-limit.test.mjs',
    'tests/authentication/passkey-capability.test.mjs',
    'tests/authentication/passkey-enrollment.test.mjs',
    'tests/authentication/passkey-enrollment-transport.test.mjs',
    'tests/authentication/account-profile.test.mjs',
    'tests/authentication/account-policy-selection.test.mjs',
    'tests/authentication/account-routes.test.mjs',
    'tests/authentication/authentication-continuation.test.mjs',
    'tests/authentication/authentication-route-provider.test.mjs',
    'tests/authentication/authentication-sign-in-completion.test.mjs',
    'tests/authentication/setup-complete-redirect.test.mjs',
    'tests/authentication/email-verification-transport.test.mjs',
    'tests/authentication/email-verification-otp-delivery.test.mjs',
    'tests/authentication/email-verification-code.test.mjs',
    'tests/authentication/captured-verification.test.mjs',
    'tests/browser/session-redirect.test.mjs',
    'tests/browser/reauthentication-dialog.test.mjs',
    'tests/browser/client-account-controller.test.mjs',
    'tests/browser/staff-workspace-controller.test.mjs',
    'tests/browser/staff-workspace-logout.test.mjs',
    'tests/browser/toast.test.mjs',
  ], {
    cwd: app, stdio: 'inherit', timeout: 120_000,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C',
      TAX_FILING_CASE_SCHEMA_POSTGRES_BIN: binaries },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'Onboarding suite failed');
}

if (selection === 'all' || selection === 'policy') {
  console.log('Checking Auth: resource policy');
  const result = spawnSync(process.execPath, ['--test', 'tests/authentication/session-policy.test.mjs'], {
    cwd: app, stdio: 'inherit', timeout: 120_000,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C',
      TAX_FILING_CASE_SCHEMA_POSTGRES_BIN: binaries },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'Resource policy suite failed');
}
