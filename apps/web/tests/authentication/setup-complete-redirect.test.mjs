import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const ts = requireApp('typescript');
async function compile(file) {
  const result = ts.transpileModule(await readFile(path.join(app, file), 'utf8'), {
    fileName: file, reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  assert.equal(result.diagnostics.filter(item => item.category === ts.DiagnosticCategory.Error).length, 0);
  return result.outputText;
}
function evaluate(source, dependencies) {
  const loaded = { exports: {} };
  new Function('module', 'exports', 'require', source)(loaded, loaded.exports, name => {
    assert(Object.hasOwn(dependencies, name), `Unexpected redirect dependency: ${name}`);
    return dependencies[name];
  });
  return loaded.exports;
}
const continuation = evaluate(await compile('src/features/authentication/continuation.ts'), {});
const page = evaluate(await compile('src/app/[locale]/(authentication)/setup-complete/page.tsx'), {
  'next-intl': { hasLocale: requireApp('next-intl').hasLocale },
  'next/navigation': {
    redirect(destination) { throw Object.assign(new Error('redirect'), { destination }); },
    notFound() { throw new Error('not-found'); },
  },
  '@/features/authentication/continuation': continuation,
  '@/localization/routing': { routing: { locales: ['en', 'sw'] } },
}).default;

test('old completion bookmarks redirect to the localized Account without rendering a summary', async () => {
  for (const locale of ['en', 'sw']) {
    await assert.rejects(page({ params: Promise.resolve({ locale }), searchParams: Promise.resolve({}) }),
      error => error.destination === `/${locale}/account`);
  }
});

test('legacy completion entry preserves only one supported continuation', async () => {
  for (const locale of ['en', 'sw']) {
    for (const next of ['/account/intake', '/staff/account',
      '/account/tax-filing-cases/11111111-1111-4111-8111-111111111111/conversation']) {
      await assert.rejects(page({ params: Promise.resolve({ locale }),
        searchParams: Promise.resolve({ next, token: 'synthetic-private', email: 'synthetic@example.invalid' }) }),
      error => error.destination === `/${locale}${next}`);
    }
    for (const next of [['/account', '/staff'], 'https://foreign.invalid', '//foreign.invalid',
      '/staff?role=admin', '%2Fstaff', '/staff\n']) {
      await assert.rejects(page({ params: Promise.resolve({ locale }), searchParams: Promise.resolve({ next }) }),
        error => error.destination === `/${locale}/account`);
    }
  }
});

test('unsupported locale cannot become part of a completion redirect', async () => {
  await assert.rejects(page({ params: Promise.resolve({ locale: 'invalid' }), searchParams: Promise.resolve({}) }),
    { message: 'not-found' });
});
