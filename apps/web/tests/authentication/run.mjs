import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { constants, accessSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import console from 'node:console';
import { once } from 'node:events';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const authFile = 'tests/authentication/authentication-client.test.mjs';
const accountFile = 'tests/browser/account.test.mjs';
const staffFile = 'tests/browser/staff.test.mjs';
const supportFile = 'tests/browser/support.test.mjs';
const migrationFile = 'tests/database/migration-chain.test.mjs';
const profileFile = 'tests/database/neon-runtime-profile.test.mjs';
const caseFile = 'tests/database/tax-filing-case-services.test.mjs';
const syntheticBrowserFile = 'tests/database/synthetic-browser-run.test.mjs';
const staffPageProfiles = ['workspace-http', 'session-request', 'session-http'];
const webSuites = {
  'tax-practice': {
    label: 'Tax Practice checks and fictional fixtures',
    file: 'tests/tax-practice.test.mjs',
    sections: {
      'table-examples': 'Tax Practice table examples',
      'input-boundaries': 'Tax Practice input boundaries',
      'reviewed-return-fixtures': 'Tax Practice reviewed return fixtures',
    },
  },
  mail: {
    label: 'Application mail',
    file: '../../packages/mail/tests/mail.test.mjs',
    sections: { transport: 'ZeptoMail transport', 'transport-recipient': 'ZeptoMail transport direct recipient validation',
      feedback: 'ZeptoMail feedback', 'post-send': 'Case post-Send rendering',
      'review-ready': 'Review-ready delivery', 'replacement-needed': 'Replacement-needed delivery',
      'filing-update': 'Filing-update delivery', 'document-request': 'Document-request delivery',
      'practice-signing-request': 'Practice signing request capture',
      rendering: 'General Support rendering' },
    profileSections: {
      'feedback-local': { profile: 'mail-feedback-local', pattern: 'ZeptoMail feedback|ZeptoMail local complaint intake' },
    },
  },
  worker: {
    label: 'Application mail worker',
    file: '../worker/tests/delivery.test.mjs',
    profileSections: {
      'document-missed-wake': { profile: 'document-missed-wake', pattern: 'parked document worker recovers a job without a wake' },
      'document-request-wake': { profile: 'document-request-wake', pattern: 'Ordinary document request wakes a parked Mail worker' },
    },
    sections: {
      settings: 'worker validates',
      'support-queue': 'the internal queue notice uses the exact staff ticket link and fixed mailbox',
      'staff-notices': 'Staff notices',
      'case-delivery': 'Case delivery',
      'review-ready': 'Review-ready worker',
      'replacement-needed': 'Replacement-needed worker',
      'filing-update': 'Filing-update worker',
      'document-request': 'Document-request worker',
      'case-references': 'Case outbound references',
      'case-provider-references': 'Case provider references',
      'case-reference-capture': 'Case reference capture',
      'case-reference-jobs': 'Case reference jobs',
      'case-reference-readiness': 'Case reference readiness',
      documents: 'Document processing jobs',
    },
  },
  'authentication-client': {
    label: 'Authentication',
    file: authFile,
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
      'network-recovery': 'Auth network recovery',
      'signup-policy': 'Development signup policy',
      'web-email-sender': 'Web email sender',
      'session-redirects': 'Session redirects',
      'reauthentication-dialog': 'Reauthentication dialog',
      'reset-email': 'Reset email callbacks',
      'staff-reset-bridge': 'Staff reset bridge',
      'resource-admission': 'Resource admission',
      'legacy-setup-redirect': 'Legacy setup redirect',
    },
    profiles: { 'onboarding-server': 'Account setup server', 'resource-policy': 'Resource session policy',
      'database-trace': 'Private request database timing' },
    commands: {
      production: { label: 'Production authentication', args: ['--production'] },
      'production-customer': { label: 'Disposable production-shaped customer Auth', args: ['--production-customer'] },
      'group-logout': { label: 'Offline group logout', args: ['--group-logout'] },
      'passkey-credentials': { label: 'Offline passkey credentials', args: ['--passkey-credentials'] },
      'passkey-options': { label: 'Offline passkey options', args: ['--passkey-options'] },
      'session-reference': { label: 'Offline session reference', args: ['--session-reference'] },
      browser: { label: 'Auth session browser', args: ['--browser', '--run'] },
      'browser-recovery-code': { label: 'Routed recovery-code challenge in the browser', args: ['--browser', '--run', '--recovery-code'] },
      'browser-email-verification': { label: 'Email-verification recovery in the browser', args: ['--browser', '--run', '--email-verification'] },
      'browser-acknowledgement': { label: 'Recovery-code acknowledgement in the browser', args: ['--browser', '--run', '--acknowledgement'] },
      'browser-sign-in-help': { label: 'Localized sign-in help in the browser', args: ['--browser', '--run', '--sign-in-help'] },
      'dialog-review': { label: 'Dialog review host', args: ['--dialog-review'] },
    },
  },
  home: {
    label: 'Public homepage',
    file: 'tests/browser/home.test.mjs',
    sections: { entry: 'Homepage entry', 'public-shell': 'Shared public page shell' },
  },
  'tax-estimate': {
    label: 'Public tax estimate',
    file: 'tests/browser/tax-estimate.test.mjs',
    sections: {
      profile: 'Public tax estimate profile',
      outcomes: 'Public tax estimate outcomes and privacy',
      examples: 'Public tax estimate Tax Practice examples',
      calculation: 'Public tax estimate private calculation',
      entry: 'Public tax estimate quote and phone entry',
    },
  },
  dashboard: {
    label: 'Client Dashboard',
    file: 'tests/browser/dashboard.test.mjs',
    sections: {
      cases: 'Dashboard case views',
      drafts: 'Dashboard draft actions',
      recovery: 'Dashboard session recovery',
    },
  },
  account: {
    label: 'Account pages',
    file: accountFile,
    sections: {
      home: 'Account home',
      intake: 'Account intake',
      'case-conversation': 'Account case conversation',
      'identity-route': 'Account identity route',
    },
    profiles: {
      'account-policy': 'Account policy selection',
      'account-profile': 'Account profile',
      'account-routes': 'Account API routes',
      'passkey-management': 'Passkey management handlers',
      'intake-db': 'Account intake in PostgreSQL',
    },
    profileSections: {
      'development-upload': { profile: 'account-routes', pattern: 'Development upload target' },
      'intake-rule-versions': { profile: 'intake-db', pattern: 'versioned intake rules and separate TaxSlayer mappings preserve an older case' },
      'intake-questions': { profile: 'intake-db', pattern: 'registered0019 questions-only route preserves legacy drafts, upgrades, receipts and restricted grants' },
      'intake-submissions': { profile: 'intake-db', pattern: 'normal intake submissions preserve versioned packages and staff access' },
    },
    commands: {
      browser: { label: 'All rendered Account checks', args: ['--browser', 'account', '--run', 'all'] },
      'browser-keep-working': { label: 'Account Keep working in the browser', args: ['--browser', 'account', '--run', 'keep-working'] },
      'browser-session-retry': { label: 'Account session retry in the browser', args: ['--browser', 'account', '--run', 'session-retry'] },
      'browser-intake-recovery': { label: 'Phone Intake recovery after sign-in', args: ['--browser', 'account', '--run', 'intake-recovery'] },
      'browser-joint-validation': { label: 'Joint document validation in the browser', args: ['--browser', 'account', '--run', 'joint-validation'] },
      'browser-guided-intake': { label: 'Guided Intake and saved uploads', args: ['--browser', 'account', '--run', 'guided-intake'] },
      'browser-review-checks': { label: 'Document check status in Intake Review', args: ['--browser', 'account', '--run', 'review-checks'] },
      'browser-intake-loading': { label: 'Intake loading and stable panels', args: ['--browser', 'account', '--run', 'guided-loading'] },
      'browser-password-reset': { label: 'Account password reset request in the browser', args: ['--browser', 'account', '--run', 'password-reset'] },
      'browser-access-layout': { label: 'Dashboard and Account access layout in the browser', args: ['--browser', 'account', '--run', 'access-layout'] },
      'browser-auth-access-layout': { label: 'Authenticated setup access layout in the browser', file: authFile, args: ['--browser', '--run', '--access-layout'] },
      'browser-mobile': { label: 'Account mobile layout in the browser', args: ['--browser', 'account', '--run', 'mobile'] },
      'identity-preview': { label: 'Account identity preview', args: ['--browser', 'identity'] },
      'passkey-preview': { label: 'Account passkey preview', args: ['--browser', 'passkey-manager'] },
    },
  },
  staff: {
    label: 'Staff pages',
    file: staffFile,
    sections: {
      workspace: 'Staff workspace',
      'case-list': 'Staff case list',
      'case-detail': 'Staff case detail',
      logout: 'Logout',
      'identity-route': 'Staff identity route',
    },
    profileSections: {
      'workspace-intake': { profile: 'page', pattern: 'Staff workspace Intake submissions' },
      'workspace-intake-saved-receipt': { profile: 'page', pattern: 'Staff workspace Intake submissions',
        skipPattern: '^Staff workspace Intake submissions (?!Preparation Work link opens the original fictional saved receipt$)' },
      'workspace-grants': { profile: 'workspace-db', pattern: 'Runtime profile' },
      'workspace-provisioning': { profile: 'workspace-db', pattern: 'Provisioning' },
    },
    profiles: {
      'session-policy-routes': 'Staff session policy routes',
      'session-controller': 'Staff session controller',
      'workspace-db': 'Staff workspace in PostgreSQL',
      'workspace-http': 'Staff mounted HTTP routes',
      'session-request': 'Staff session request',
      'session-http': 'Staff session HTTP client',
    },
  },
  support: {
    label: 'Support pages and shared ticket clients',
    file: supportFile,
    sections: {
      'guest-controller': 'Guest controller',
      'guest-http-client': 'Guest HTTP client',
      'signed-in-controller': 'Signed-in controller',
      'signed-in-http-client': 'Signed-in HTTP client',
    },
    profiles: { 'support-http': 'Support HTTP and proof', 'support-db': 'Support in PostgreSQL' },
    commands: {
      'browser-guest-flows': { label: 'Guest support flows in the browser', args: ['--browser', 'guest', '--run', '--flows-only'] },
      'browser-guest': { label: 'Guest support browser', args: ['--browser', 'guest'] },
      'browser-signed-in': { label: 'Signed-in support browser', args: ['--browser', 'signed-in'] },
      'browser-hosted-review': { label: 'Production founder review and editable draft with fictional responses', args: ['--browser', 'signed-in', '--run', '--flows-only', '--hosted-review'] },
      'browser-phone-reopen': { label: 'Customer reopens a support ticket on a phone', args: ['--browser', 'phone-reopen'] },
    },
  },
  identity: {
    label: 'Identity review',
    file: 'tests/database/identity-review-services.test.mjs',
    sections: {
      policy: 'Identity review policy',
      services: 'C2 actual identity services',
      'signing-requests': 'Persisted practice signing requests',
    },
    profileSections: {
      'joint-practice': { profile: 'joint-practice', pattern: 'C2 actual identity services',
        skipPattern: '^C2 actual identity services .*?disposable rights (?!saved practice authorizations .*?return history(?:$| joint verification))' },
      'durable-verification': { profile: 'durable-verification', pattern: 'C2 actual identity services',
        skipPattern: '^C2 actual identity services .*?disposable rights (?!saved practice authorizations .*?return history(?:$| durable verification))' },
      'practice-intake': { profile: 'practice-intake', pattern: 'C2 actual identity services',
        skipPattern: '^C2 actual identity services .*?disposable rights (?!saved practice authorizations .*?return history(?:$| protected adult inputs))' },
      'filing-details': { profile: 'filing-details', pattern: 'C2 actual identity services' },
      'executed-copy': { profile: 'filing-details', pattern: 'Fictional completed Form 8879' },
      'practice-signing': { profile: 'filing-details', pattern: 'Fictional three-person signing' },
      'practice-signing-invitation': { profile: 'practice-signing-invitation', pattern: 'Persisted practice signing requests' },
    },
  },
  cases: {
    label: 'Tax filing case services and transport',
    file: caseFile,
    sections: {
      'client-writes': 'Client writes',
      'staff-writes': 'Staff writes',
      'preparation-pickup': 'Preparation pickup rehearsal',
      'joint-w2-replacement-client': 'Preparation pickup rehearsal Texas joint W-2 replacement Client replies',
      'preparation-quote-start': 'Preparation pickup rehearsal saved preparation quote opens assigned Start through protected routes',
      'guided-intake': 'Guided intake persistence',
      documents: 'Document safety and preview',
      'reviewed-facts': 'Reviewed preparation facts',
      inbox: 'Inbox',
      'support-team': 'Support team',
      'conversation-facade': 'Conversation facade',
      'staff-route': 'Staff route',
      'account-route': 'Account route',
      http: 'HTTP transport',
      notifications: 'Case notifications',
      'page-question': 'reviewed page questions stay in the authorized conversation without mail or alerts',
      'document-request-reader': 'Ordinary document request notice reader',
      'notification-content': 'Case notification content',
      'conversation-requests': 'Client conversation requests',
    },
    profileSections: {
      'preparation-quoted-return': {
        profile: 'preparation-quoted-return',
        pattern: 'Preparation pickup rehearsal accepted price follows the saved submission into a joint return',
      },
      'joint-w2-app': {
        profile: 'joint-w2-app',
        pattern: 'Preparation pickup rehearsal Texas joint W-2 checked replacement in the actual Staff app',
      },
      'joint-w2-worker': {
        profile: 'joint-w2-worker',
        pattern: 'Preparation pickup rehearsal Texas joint W-2 worker',
      },
      'joint-w2-replacement': {
        profile: 'joint-w2-replacement',
        pattern: 'Preparation pickup rehearsal Texas joint W-2 replacement',
      },
      'joint-w2-notice': {
        profile: 'joint-w2-notice',
        pattern: 'Preparation pickup rehearsal Texas joint W-2 notice',
      },
      'manual-filing-registrar': {
        profile: 'manual-filing-registrar',
        pattern: 'synthetic W-2 facts bind native authority, exact sources and append-only review outcomes',
      },
      'review-send-checkout-mail': {
        profile: 'review-send-checkout-mail',
        pattern: 'synthetic W-2 facts bind native authority, exact sources and append-only review outcomes',
      },
    },
    commands: {
      'conversation-host': { label: 'Native Case conversation fixture', args: ['--conversation-host'] },
      'browser-quiet-refresh': { label: 'One Staff conversation refresh in Chromium', args: ['--conversation-host', '--quiet-refresh'] },
      'conversation-preview': { label: 'Case conversation preview', args: ['--conversation-preview'] },
    },
  },
  'synthetic-browser': {
    label: 'Synthetic browser fixtures',
    file: syntheticBrowserFile,
    sections: { targets: 'Local target guards', ledger: 'Synthetic browser ledger', database: 'Disposable browser database' },
    commands: {
      connected: { label: 'Connected Auth and Case fixture', args: ['--connected-auth-case'], requiresArguments: true },
    },
  },
  migrations: {
    label: 'Database migration history',
    file: migrationFile,
    sections: {
      chain: 'real migration chain and restricted-role tax filing case flow',
      'case-schema': 'Case schema',
      'case-history': 'Case migration history',
      'preparation-quote-history': 'Preparation quote history',
      'staff-command': 'Staff migration command',
      'staff-upgrade': 'Staff workspace upgrade',
      'support-mail': 'Support and mail migrations',
      'case-mail': 'Case mail upgrade',
      passkey: 'Passkey migration',
      documents: 'Document safety and preparation migration',
      'practice-flow': 'Practice flow migrations',
      'office-fee-release': 'Office preparation fee release catalog',
    },
  },
  founders: {
    label: 'Founder provisioning',
    file: 'tests/database/founder-provisioning.test.mjs',
    sections: {
      provisioning: 'controlled founder provisioning on synthetic accounts only',
      loopback: 'Founder loopback',
      preflight: 'Neon founder preflight',
    },
  },
  'ci-runtime': {
    label: 'Runtime configuration and release recovery',
    file: '../../scripts/ci/check-runtime.test.mjs',
    profileSections: {
      'transfer-browser': { profile: 'transfer-browser', pattern: 'Public transfer browser timings' },
      'document-scanner-linux': { profile: 'document-scanner-linux', pattern: 'Native x86-64 packaged document scanner' },
      'document-worker-release': { profile: 'document-worker-release', pattern: 'Document worker release' },
    },
    sections: {
      'saved-release': 'Saved mail release and rollback',
      'customer-release-target': 'Customer release target',
      'registration-hold': 'Customer registration hold',
      'intake-document-release-config': 'Intake document release config',
      'intake-document-wake': 'Intake document wake config',
      'review-ready-mail-release': 'Review-ready mail release',
      'office-preparation-fee-release': 'Office preparation fee release',
      'case-notice-reader': 'Case notice reader release',
      'reference-config': 'actual compiled Case reference settings',
      'env-presence': 'Owner runtime setting presence',
    },
  },
  'runtime-profile': {
    label: 'Database runtime grants',
    file: profileFile,
    sections: {
      'grant-shape': 'runtime profile cannot render injected roles',
      'ordinary-intake-staff-handoff': 'Ordinary Intake Staff handoff permissions',
      'effective-grants': 'PostgreSQL18 migration baseline',
      intake: 'Intake runtime profile',
      passkeys: 'Passkey permissions',
      'restricted-auth': 'Restricted Auth runtime',
    },
  },
  'neon-release': {
    label: 'Neon development release checks',
    file: 'tests/database/neon-development-release.test.mjs',
    sections: { 'auth-runtime': 'Neon Auth runtime', browser: 'Neon browser flow' },
  },
  'support-http': {
    label: 'Support HTTP and proof',
    file: supportFile,
    profile: 'support-http',
    sections: {
      'signed-in': 'Signed-in support HTTP',
      guest: 'Guest support HTTP',
      'guest-proof': 'Guest proof',
      'mail-worker': 'Mail worker control',
      'mail-origin': 'Mail origin',
      'reply-notification-policy': 'Reply notification policy',
    },
  },
  'support-migrations': {
    label: 'Support and mail migrations',
    file: migrationFile,
    allPattern: 'Support and mail migrations',
    sections: {
      'registered-schema': 'registered0011–0014 preserve the frozen prefix',
      'registered-upgrade': 'maintained migrator preserves populated0010',
      'notice-rollback': 'Claim and Staff notice rollback on the registered schema',
      'case-notice-schema': 'registered0020 Case notices',
      'case-notice-upgrade': 'Case notice upgrade preserves0019',
      'historical-support': 'Historical General Support draft',
      'historical-mail': 'Historical General mail draft',
    },
  },
  'support-db': {
    label: 'General Support database and delivery',
    file: supportFile,
    profile: 'support-db',
    sections: {
      'signed-in': 'Signed-in service',
      guest: 'Guest service',
      'self-recovery': 'Self-service authenticator recovery',
      'base-schema': 'Base schema',
      'guest-schema': 'Guest schema',
      delivery: 'Delivery',
      notifications: 'Notifications',
      worker: 'Supervised worker',
    },
  },
  'password-reset': {
    label: 'Password reset email and Staff bridge',
    file: authFile,
    allPattern: 'Reset email callbacks|Staff reset bridge',
    sections: { email: 'Reset email callbacks', 'staff-bridge': 'Staff reset bridge' },
  },
  'passkey-permissions': {
    label: 'Passkey permissions',
    file: profileFile,
    allPattern: 'Passkey permissions',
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
function webChoices(suite) {
  return {
    ...suite.sections,
    ...suite.profiles,
    ...Object.fromEntries(Object.entries(suite.profileSections ?? {}).map(([key, { pattern }]) => [key, pattern])),
    ...Object.fromEntries(Object.entries(suite.commands ?? {})
      .filter(([, command]) => !command.requiresArguments)
      .map(([key, command]) => [key, command.label])),
  };
}
const webUsage = [
  'Usage: pnpm test [--menu | suite [section [fixture options]]]',
  ...Object.entries(webSuites).map(([name, suite]) => `  ${name}: ${Object.keys({ ...webChoices(suite), ...suite.commands }).join(', ')}`),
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

function runNode(args, { env = process.env, timeout } = {}) {
  const result = spawnSync(process.execPath, args, { cwd: app, stdio: 'inherit', env, timeout });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

async function runFixture(args) {
  const child = spawn(process.execPath, args, { cwd: app, stdio: 'inherit' });
  const forwardInterrupt = () => child.kill('SIGINT');
  const forwardTermination = () => child.kill('SIGTERM');
  process.on('SIGINT', forwardInterrupt);
  process.on('SIGTERM', forwardTermination);
  try {
    const [status, signal] = await once(child, 'exit');
    return status ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1);
  } finally {
    process.off('SIGINT', forwardInterrupt);
    process.off('SIGTERM', forwardTermination);
  }
}

function runChecks(files, { profile, pattern, skipPattern, env, timeout } = {}) {
  const childEnvironment = { ...(env ?? process.env) };
  delete childEnvironment.JAMBO_TEST_SECTION;
  if (profile) childEnvironment.JAMBO_TEST_SECTION = profile;
  const filter = pattern ? ['--test-name-pattern', pattern] : [];
  if (skipPattern) filter.push('--test-skip-pattern', skipPattern);
  return runNode(['--test', ...filter, ...files], { env: childEnvironment, timeout });
}

function runPages(files) {
  let status = runChecks(files);
  if (files.includes(staffFile)) {
    for (const profile of staffPageProfiles) {
      const sectionStatus = runChecks([staffFile], { profile });
      if (status === 0) status = sectionStatus;
    }
  }
  return status;
}

async function runWeb(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(webUsage);
    return;
  }
  let [group, section, ...fixtureArgs] = args;
  if (args.length === 1 && group === '--menu') {
    const selection = await withMenu(webUsage, async choose => {
      const names = Object.fromEntries(Object.entries(webSuites).map(([name, suite]) => [name, suite.label]));
      const selectedGroup = await choose('Test suites', names);
      if (!selectedGroup) return null;
      const suite = webSuites[selectedGroup];
      const all = suite.commands || suite.profiles ? 'Default checks' : 'All sections';
      const selectedSection = await choose(suite.label, { all, ...webChoices(suite) });
      return selectedSection ? [selectedGroup, selectedSection] : null;
    });
    if (!selection) return;
    [group, section] = selection;
  } else if (group && !Object.hasOwn(webSuites, group)) {
    return usageError('Unknown test suite.', webUsage);
  }
  if (!group) {
    process.exitCode = runPages([webSuites.home.file, webSuites.dashboard.file, accountFile, staffFile, supportFile]);
    return;
  }

  const suite = webSuites[group];
  if (group === 'staff' && (!section || section === 'all') && !fixtureArgs.length) {
    process.exitCode = runPages([staffFile]);
    return;
  }
  const command = Object.entries(suite.commands ?? {}).find(([name, value]) => name === section || value.label === section)?.[1];
  if (command) {
    if (command.requiresArguments && !fixtureArgs.length) return usageError('Choose an explicit connected fixture mode.', webUsage);
    process.exitCode = await runFixture([command.file ?? suite.file, ...command.args, ...fixtureArgs]);
    return;
  }
  if (fixtureArgs.length) return usageError('Unexpected fixture options.', webUsage);
  const profile = Object.entries(suite.profiles ?? {}).find(([name, label]) => name === section || label === section)?.[0];
  const profileSection = Object.hasOwn(suite.profileSections ?? {}, section) ? suite.profileSections[section] : undefined;
  const pattern = profileSection?.pattern ?? (!section || section === 'all'
    ? suite.allPattern
    : Object.entries(suite.sections).find(([name, label]) => name === section || label === section)?.[1]);
  if (section && section !== 'all' && !pattern && !profile) return usageError(`Unknown section for ${group}: ${section}`, webUsage);
  process.exitCode = runChecks([suite.file], {
    profile: profileSection?.profile ?? profile ?? suite.profile, pattern, skipPattern: profileSection?.skipPattern,
  });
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

const reports = path.resolve(app, '../../docs/output/.tmp/authentication');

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
    const result = spawnSync(process.execPath, [path.join(app, authFile), '--native', mode], {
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
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C',
    TAX_FILING_CASE_SCHEMA_POSTGRES_BIN: binaries };
  const checks = { env, timeout: 120_000 };
  const sections = [
    ...staffPageProfiles.map(profile => [staffFile, profile]),
    [staffFile, 'session-policy-routes'],
    [staffFile, 'session-controller'],
    [accountFile, 'passkey-management'],
    [accountFile, 'account-profile'],
    [accountFile, 'account-policy'],
    [accountFile, 'account-routes'],
  ];
  assert.equal(runChecks([authFile, accountFile, staffFile, 'tests/browser/toast.test.mjs'], checks),
    0, 'Onboarding page suites failed');
  for (const [file, profile] of sections) {
    assert.equal(runChecks([file], { ...checks, profile }), 0, `Onboarding section failed: ${profile}`);
  }
  assert.equal(runChecks([authFile], { ...checks, profile: 'onboarding-server' }), 0, 'Account setup server failed');
  assert.equal(runChecks([profileFile], { ...checks, pattern: 'Passkey permissions' }), 0, 'Passkey permissions failed');
}

if (selection === 'all' || selection === 'policy') {
  console.log('Checking Auth: resource policy');
  const status = runChecks([authFile], {
    profile: 'resource-policy', timeout: 120_000,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C',
      TAX_FILING_CASE_SCHEMA_POSTGRES_BIN: binaries },
  });
  assert.equal(status, 0, 'Resource policy suite failed');
}
