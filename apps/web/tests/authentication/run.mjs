import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { constants, accessSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import console from 'node:console';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const webSuites = {
  'authentication-client': {
    label: 'Authentication',
    file: 'tests/authentication/authentication-client.test.mjs',
    sections: {
      'passkey-capability': 'Passkey capability',
      'account-setup': 'Account setup progression',
      'password-reset': 'Password reset page and client',
      'email-verification': 'Email verification delivery',
      'email-transport': 'Email verification transport',
      'email-code': 'Verification code rendering and capture',
      'native-options': 'Native passkey options and reset quotas',
      'redirects': 'Auth origin redirects',
      'ingress': 'Auth ingress policy',
      'routes': 'Mounted Auth routes',
      'synthetic-signup': 'Synthetic signup fixture',
      'continuation': 'Auth continuation',
      'route-provider': 'Routed authentication',
      'flow-store': 'Authentication flow state',
      'signup-policy': 'Development signup policy',
    },
  },
  home: {
    label: 'Public homepage',
    file: 'tests/browser/home.test.mjs',
    sections: { entry: 'Homepage entry' },
  },
  dashboard: {
    label: 'Client Dashboard',
    file: 'tests/browser/dashboard.test.mjs',
    sections: {
      drafts: 'Dashboard draft actions',
      recovery: 'Dashboard session recovery',
    },
  },
  account: {
    label: 'Account pages',
    file: 'tests/browser/account.test.mjs',
    sections: {
      home: 'Account home',
      intake: 'Account intake',
      'case-conversation': 'Account case conversation',
      'identity-route': 'Account identity route',
    },
    browserSections: {
      browser: 'All rendered Account checks',
      'browser-keep-working': 'Account Keep working in the browser',
      'browser-session-retry': 'Account session retry in the browser',
      'browser-intake-recovery': 'Phone Intake recovery after sign-in',
      'browser-access-layout': 'Dashboard and Account access layout in the browser',
      'browser-auth-access-layout': 'Authenticated setup access layout in the browser',
      'browser-password-reset': 'Account password reset request in the browser',
      'browser-mobile': 'Account mobile layout in the browser',
    },
  },
  staff: {
    label: 'Staff pages',
    file: 'tests/browser/staff.test.mjs',
    sections: {
      workspace: 'Staff workspace',
      'case-list': 'Staff case list',
      'case-detail': 'Staff case detail',
      'identity-route': 'Staff identity route',
      'workspace-http': 'Staff mounted HTTP routes',
      'session-request': 'Staff session request',
      'session-http': 'Staff session HTTP client',
    },
  },
  support: {
    label: 'Support pages and shared ticket clients',
    file: 'tests/browser/support.test.mjs',
    sections: {
      'guest-controller': 'Guest controller',
      'guest-http-client': 'Guest HTTP client',
      'signed-in-controller': 'Signed-in controller',
      'signed-in-http-client': 'Signed-in HTTP client',
    },
    browserSections: { 'browser-guest-flows': 'Guest support flows in the browser' },
  },
  identity: {
    label: 'Identity review',
    file: 'tests/database/identity-review-services.test.mjs',
    sections: {
      policy: 'Identity review policy',
      services: 'C2 actual identity services',
    },
  },
  cases: {
    label: 'Tax filing case services and transport',
    file: 'tests/database/tax-filing-case-services.test.mjs',
    sections: {
      'client-writes': 'Client writes',
      'staff-writes': 'Staff writes',
      inbox: 'Inbox',
      'support-team': 'Support team',
      'conversation-facade': 'Conversation facade',
      'staff-route': 'Staff route',
      'account-route': 'Account route',
      http: 'HTTP transport',
    },
  },
  'synthetic-browser': {
    label: 'Synthetic browser fixtures',
    file: 'tests/database/synthetic-browser-run.test.mjs',
    sections: { targets: 'Local target guards', ledger: 'Synthetic browser ledger' },
  },
  'support-http': {
    label: 'Support HTTP and proof',
    file: 'tests/database/general-support-http.test.mjs',
    sections: {
      'signed-in': 'Signed-in support HTTP',
      guest: 'Guest support HTTP',
      'guest-proof': 'Guest proof',
      'mail-worker': 'Mail worker control',
      'mail-origin': 'Mail origin',
    },
  },
  'support-migrations': {
    label: 'Support and mail migrations',
    file: 'tests/database/support-mail-migrations.test.mjs',
    sections: {
      'registered-schema': 'registered0011–0014 preserve the frozen prefix',
      'registered-upgrade': 'maintained migrator preserves populated0010',
      'historical-support': 'Historical General Support draft',
      'historical-mail': 'Historical General mail draft',
    },
  },
  'support-db': {
    label: 'General Support database and delivery',
    file: 'tests/database/general-support-services.test.mjs',
    sections: {
      'signed-in': 'Signed-in service',
      guest: 'Guest service',
      'base-schema': 'Base schema',
      'guest-schema': 'Guest schema',
      delivery: 'Delivery',
      notifications: 'Notifications',
      worker: 'Supervised worker',
    },
  },
  'passkey-permissions': {
    label: 'Passkey permissions',
    file: 'tests/database/passkey-management-profile.test.mjs',
    sections: { profile: 'Passkey runtime profile', operator: 'Passkey permission operator' },
  },
};

const suites = {
  verification: '--authenticator-race',
  cancellation: '--authenticator-disable',
  replacement: '--authenticator-replacement',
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

const authChoices = Object.fromEntries(['all', ...Object.keys(suites), 'onboarding', 'policy']
  .map(name => [name, name === 'all' ? 'All authentication checks' : name.replaceAll('-', ' ')]));
const authUsage = `Usage: pnpm test:auth [--menu | ${Object.keys(authChoices).join(' | ')}]`;
const webUsage = [
  'Usage: pnpm test [--menu | suite [section]]',
  ...Object.entries(webSuites).map(([name, suite]) => `  ${name}: ${Object.keys({ ...suite.sections, ...suite.browserSections }).join(', ')}`),
].join('\n');

function usageError(message, usage) {
  console.error(`${message}\n${usage}`);
  process.exitCode = 2;
  return null;
}

async function withMenu(usage, select) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return usageError('The menu needs an interactive terminal. Use a named command instead.', usage);
  }
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const canceled = new globalThis.AbortController();
  const cancel = () => canceled.abort();
  input.on('SIGINT', cancel);
  input.once('close', cancel);
  try {
    return await select(async (title, choices) => {
      const entries = Object.entries(choices);
      console.log(title);
      for (const [index, [, label]] of entries.entries()) console.log(`  ${index + 1}. ${label}`);
      for (;;) {
        const answer = (await input.question('Choose a number, or press Enter to cancel: ', { signal: canceled.signal })).trim();
        if (!answer || answer.toLowerCase() === 'q') return null;
        const index = Number(answer) - 1;
        if (Number.isInteger(index) && entries[index]) return entries[index][0];
        console.log('Choose one of the listed numbers.');
      }
    });
  } catch (error) {
    if (canceled.signal.aborted) return null;
    throw error;
  } finally {
    input.close();
  }
}

async function runWeb(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(webUsage);
    return;
  }
  let [group, section] = args;
  if (args.length === 1 && group === '--menu') {
    const selection = await withMenu(webUsage, async choose => {
      const names = Object.fromEntries(Object.entries(webSuites).map(([name, suite]) => [name, suite.label]));
      const selectedGroup = await choose('Test suites', names);
      if (!selectedGroup) return null;
      const suite = webSuites[selectedGroup];
      const all = suite.browserSections ? 'All offline sections' : 'All sections';
      const selectedSection = await choose(suite.label, { all, ...suite.sections, ...suite.browserSections });
      return selectedSection ? [selectedGroup, selectedSection] : null;
    });
    if (!selection) return;
    [group, section] = selection;
  } else if (args.length > 2 || (group && !Object.hasOwn(webSuites, group))) {
    return usageError('Unknown test suite or extra arguments.', webUsage);
  }

  const suite = group ? webSuites[group] : null;
  const browserSection = Object.entries(suite?.browserSections ?? {})
    .find(([name, label]) => name === section || label === section)?.[0];
  if (browserSection) {
    const selection = browserSection === 'browser' ? 'all' : browserSection.slice('browser-'.length);
    const browserArgs = selection === 'auth-access-layout'
      ? ['tests/browser/auth-session-browser.mjs', '--run', '--access-layout']
      : selection === 'guest-flows'
        ? ['tests/browser/general-support-guest-render.mjs', '--run', '--flows-only']
        : ['tests/browser/client-account-browser.mjs', '--run', selection];
    const result = spawnSync(process.execPath, browserArgs,
      { cwd: app, stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    return;
  }
  const pattern = section && section !== 'all'
    ? Object.entries(suite.sections).find(([name, label]) => name === section || label === section)?.[1]
    : null;
  if (section && section !== 'all' && !pattern) return usageError(`Unknown section for ${group}: ${section}`, webUsage);
  const files = suite ? [suite.file] : [webSuites.home.file, webSuites.dashboard.file, webSuites.account.file, webSuites.staff.file, webSuites.support.file];
  const filter = pattern ? ['--test-name-pattern', pattern] : [];
  const result = spawnSync(process.execPath, ['--test', ...filter, ...files], { cwd: app, stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

async function selectAuth(args) {
  const [name = 'all'] = args;
  if (args.length === 1 && name === '--help') {
    console.log(authUsage);
    return null;
  }
  if (args.length === 1 && name === '--menu') {
    return withMenu(authUsage, choose => choose('Authentication checks', authChoices));
  }
  if (args.length > 1 || !Object.hasOwn(authChoices, name)) return usageError('Unknown authentication selection.', authUsage);
  return name;
}

const args = process.argv.slice(2);
let selection = null;
if (args[0] === '--web') await runWeb(args.slice(1));
else selection = await selectAuth(args);

const runtime = fileURLToPath(new URL('./runtime.mjs', import.meta.url));
const reports = path.join(app, 'test-results/authentication');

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

const binaries = selection ? postgresBinaries() : null;
const selected = selection === 'all' ? Object.entries(suites) : Object.hasOwn(suites, selection) ? [[selection, suites[selection]]] : [];
if (selected.length > 0) {
  mkdirSync(reports, { recursive: true });
  assert.equal(realpathSync(reports), reports, 'Test output must not be a symlink');
}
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
    'tests/authentication/authentication-client.test.mjs',
    'tests/authentication/account-setup-server.test.mjs',
    'tests/authentication/session-policy-routes.test.mjs',
    'tests/browser/staff-session-controller.test.mjs',
    'tests/authentication/email-sender.test.mjs',
    'tests/authentication/password-reset-email.test.mjs',
    'tests/authentication/passkey-management-handler.test.mjs',
    'tests/database/passkey-management-profile.test.mjs',
    'tests/authentication/account-profile.test.mjs',
    'tests/authentication/account-policy-selection.test.mjs',
    'tests/authentication/account-routes.test.mjs',
    'tests/browser/session-redirect.test.mjs',
    'tests/browser/reauthentication-dialog.test.mjs',
    'tests/browser/account.test.mjs',
    'tests/browser/staff.test.mjs',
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
