import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url)), requireApp = createRequire(path.join(app, 'package.json'));
const ts = requireApp('typescript');
const compiled = ts.transpileModule(await readFile(path.join(app, 'src/server/general-support/mail-origin.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const loaded = { exports: {} };
new Function('module', 'exports', 'require', compiled)(loaded, loaded.exports, specifier => {
  if (specifier === 'server-only') return {};
  if (specifier === '@jambo-finance/mail/config') return requireApp(specifier);
  assert.fail(`Mail origin must not load Auth, a database or another dependency: ${specifier}`);
});
const { generalSupportMailOrigin } = loaded.exports;

test('actual mail-origin helper reads only the explicit outbound portal setting', () => {
  for (const origin of ['https://shared-support-portal.example.invalid', 'http://localhost:43001']) {
    const environment = { PUBLIC_APP_ORIGIN: origin };
    for (const key of ['BETTER_AUTH_URL', 'BETTER_AUTH_SECRET', 'DATABASE_URL', 'MAIL_DELIVERY_KEY', 'AWS_PROFILE']) {
      Object.defineProperty(environment, key, { get() { return assert.fail(`Outbound origin must not read ${key}`); } });
    }
    assert.equal(generalSupportMailOrigin(environment), origin);
  }
});

test('actual mail-origin helper rejects missing and noncanonical outbound configuration without an Auth fallback', () => {
  for (const PUBLIC_APP_ORIGIN of [undefined, '', 'https://portal.example.invalid/', 'https://portal.example.invalid/support',
    'https://portal.example.invalid?ticket=1', 'https://portal.example.invalid#ticket', 'https://user:password@portal.example.invalid',
    'http://portal.example.invalid', 'file:///private']) {
    assert.throws(() => generalSupportMailOrigin({ PUBLIC_APP_ORIGIN, BETTER_AUTH_URL: 'https://otherwise-valid-auth.example.invalid' }));
  }
});
