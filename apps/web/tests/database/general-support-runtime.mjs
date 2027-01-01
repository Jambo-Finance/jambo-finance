import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { createRuntime } from './runtime.mjs';

const appDirectory = fileURLToPath(new URL('../../', import.meta.url));
const appRequire = createRequire(path.join(appDirectory, 'package.json'));
const typescript = appRequire('typescript');
const sourceNames = [
  'lib/general-support-topics',
  'database/authentication', 'database/session-references', 'database/staff-access', 'database/general-support', 'database/staff-workspace', 'database/audit-events', 'database/tax-filing-cases',
  'database/general-support-claims', 'database/general-support-staff-notices',
  'database/staff-push-subscriptions', 'server/staff-session/policy-selection',
  'server/general-support/contracts', 'server/general-support/validation',
  'server/general-support/transactions', 'server/general-support/tickets',
  'server/general-support/capabilities', 'server/general-support/http-handler', 'server/tax-filing-cases/request',
  'server/general-support/staff-notices', 'server/general-support/staff-push-config', 'server/general-support/staff-push-handler',
  'server/general-support/mail-origin',
  'server/tax-filing-cases/document-model', 'features/client-account/intake-contracts',
  'server/staff-workspace/access', 'server/staff-workspace/contracts', 'server/staff-workspace/validation',
  'server/staff-workspace/services',
];

export async function createGeneralSupportRuntime(pool, { fixtureOwnerPool = pool, mail = false, captureSelfRecoveryEmail,
  mailOrigin = 'https://tax-filing-case-fixture.example.test' } = {}) {
  // The existing runtime first verifies the owned disposable target. Its native
  // Auth instance, current-session credential WeakMap, SQL observation and network
  // prohibition remain shared; recompiling current-session would sever that map.
  if (captureSelfRecoveryEmail) {
    assert.ok(!mail && typeof captureSelfRecoveryEmail === 'function' && pool.options.user === 'fixture_support_recovery');
  }
  const runtime = await createRuntime(pool, { fixtureOwnerPool, captureRecovery: captureSelfRecoveryEmail });
  try {
    const compiled = new Map();
    const additionalSources = mail ? ['database/general-support-access', 'database/general-support-notifications',
      'server/general-support/notifications', 'server/general-support/guest-proof', 'server/general-support/guest-requests',
      'server/general-support/guest-handler', 'server/general-support/guest-runtime'] : [];
    for (const name of [...sourceNames, ...additionalSources]) {
      const filename = path.join(appDirectory, 'src', `${name}.ts`);
      compiled.set(filename, typescript.transpileModule(await readFile(filename, 'utf8'), {
        compilerOptions: {
          module: typescript.ModuleKind.CommonJS,
          target: typescript.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
        fileName: filename,
      }).outputText);
    }
    const sourcePath = (name) => path.join(appDirectory, 'src', `${name}.ts`);
    const replacements = new Map([
      [sourcePath('server/staff-session/policy-selection'), { selectApplicationSessionPolicy: runtime.selectApplicationSessionPolicy }],
      [sourcePath('server/staff-session/founder-evidence'), runtime],
      [sourcePath('server/database'), { getDatabase: () => runtime.database }],
      [sourcePath('server/authentication/current-session'), {
        resolveCurrentSession: runtime.resolveCurrentSession,
        recheckCurrentSession: runtime.recheckCurrentSession,
      }],
      [sourcePath('server/authentication/session-access'), runtime],
      [sourcePath('server/tax-filing-cases/case-lists'), runtime],
      [sourcePath('server/tax-filing-cases/conversations'), runtime],
      [sourcePath('server/tax-filing-cases/staff-notices'), runtime],
    ]);
    if (mail) {
      replacements.set(sourcePath('features/general-support/guest-labels'), { guestSupportLabels: {
        en: appRequire('./message-catalogs/general-support/guest/en.json'),
        sw: appRequire('./message-catalogs/general-support/guest/sw.json'),
      } });
    }
    // Legacy G1b service tests deliberately isolate mail intent. Full G1c tests
    // opt into the actual writer, actual delivery tables and actual queue.
    if (!mail) replacements.set(sourcePath('server/general-support/notifications'), {
      enqueueGeneralSupportNotice: async () => {}, supportRequestLocale: () => 'en',
    });
    const modules = new Map();
    function load(filename) {
      if (replacements.has(filename)) return replacements.get(filename);
      if (modules.has(filename)) return modules.get(filename).exports;
      assert.ok(compiled.has(filename), `Unexpected general-support fixture source import: ${filename}`);
      const entry = { exports: {} };
      modules.set(filename, entry);
      function requireSource(specifier) {
        if (specifier === 'server-only') return {};
        if (specifier === '../../../message-catalogs/general-support/guest/en.json'
          || specifier === '../../../message-catalogs/general-support/guest/sw.json') {
          return appRequire(specifier.replace('../../../', './'));
        }
        if (!specifier.startsWith('.')) return appRequire(specifier);
        return load(path.resolve(path.dirname(filename), specifier.endsWith('.ts') ? specifier : `${specifier}.ts`));
      }
      // This explicit repository allowlist is the sole additional source loaded.
      const execute = new Function('require', 'module', 'exports', compiled.get(filename));
      execute(requireSource, entry, entry.exports);
      return entry.exports;
    }
    // Use the actual outbound-origin validator with explicit public fixture
    // configuration. Its default never reads the runner's private environment.
    const originFile = sourcePath('server/general-support/mail-origin');
    const { generalSupportMailOrigin, guestSupportWakeEnvironment } = load(originFile);
    replacements.set(originFile, { guestSupportWakeEnvironment, generalSupportMailOrigin: environment =>
      generalSupportMailOrigin(environment ?? { PUBLIC_APP_ORIGIN: mailOrigin }) });
    const { createGeneralSupportServices } = load(sourcePath('server/general-support/tickets'));
    assert.equal(typeof createGeneralSupportServices, 'function');
    const { readWorkspaceAdmission } = load(sourcePath('server/staff-workspace/access'));
    const { readGeneralSupportCapabilities } = load(sourcePath('server/general-support/capabilities'));
    const { createGeneralSupportRequestHandler } = load(sourcePath('server/general-support/http-handler'));
    const { handleStaffDesktopNotification } = load(sourcePath('server/general-support/staff-push-handler'));
    const { createStaffWorkspaceServices } = load(sourcePath('server/staff-workspace/services'));
    const guest = mail ? {
      ...load(sourcePath('server/general-support/guest-proof')),
      ...load(sourcePath('server/general-support/guest-requests')),
      ...load(sourcePath('server/general-support/guest-handler')),
      ...load(sourcePath('server/general-support/guest-runtime')),
    } : {};
    return { ...runtime, ...guest, createGeneralSupportServices, readWorkspaceAdmission, readGeneralSupportCapabilities,
      createGeneralSupportRequestHandler, handleStaffDesktopNotification, createStaffWorkspaceServices };
  } catch (error) {
    runtime.close();
    throw error;
  }
}
