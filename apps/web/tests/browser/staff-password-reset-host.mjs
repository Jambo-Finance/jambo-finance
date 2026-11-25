import assert from 'node:assert/strict';
import console from 'node:console';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { startWorkspaceHost } from './workspace-host.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const fixture = fileURLToPath(new URL('./staff-password-reset-fixture.tsx', import.meta.url));
assert.equal(process.argv.length, 2, 'Usage: node tests/browser/staff-password-reset-host.mjs');

async function prepare({ temporaryDirectory, appDirectory, publicOrigin }) {
  const selected = name => JSON.stringify(path.join(app, 'src', name));
  await symlink(path.join(app, 'public'), path.join(temporaryDirectory, 'public'), 'dir');
  await rm(path.join(appDirectory, 'layout.tsx'));
  await rm(path.join(appDirectory, 'page.tsx'));
  const localeRoot = path.join(appDirectory, '[locale]');
  const page = path.join(localeRoot, 'staff/administration/members');
  await mkdir(page, { recursive: true });
  await writeFile(path.join(localeRoot, 'layout.tsx'), [
    "import type { ReactNode } from 'react';", "import { notFound } from 'next/navigation';",
    "import localFont from 'next/font/local';", "import '../review.css';",
    "const outfit = localFont({ src: '../outfit.woff2', weight: '100 900', style: 'normal', display: 'swap', variable: '--font-jambo-finance-sans' });",
    "export const metadata = { title: 'Jambo Finance — synthetic staff reset review', robots: { index: false, follow: false } };",
    "export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:'en'|'sw'}>}){",
    " const {locale}=await params;if(locale!=='en'&&locale!=='sw')notFound();",
    " return <html lang={locale==='sw'?'sw-TZ':'en'} className={outfit.variable} suppressHydrationWarning><body>{children}</body></html>;}",
  ].join('\n'));
  await writeFile(path.join(page, 'page.tsx'), [
    'import Fixture from ' + JSON.stringify(fixture) + ';',
    'import { getAuthenticationMessages } from ' + selected('features/authentication/messages') + ';',
    'import { getNotificationMessages } from ' + selected('features/notifications/messages') + ';',
    "export default async function Page({params,searchParams}:{params:Promise<{locale:'en'|'sw'}>;searchParams:Promise<{scenario?:string}>}){",
    ' const {locale}=await params;const {scenario}=await searchParams;',
    ' return <Fixture locale={locale} origin=' + JSON.stringify(publicOrigin)
      + ' initialScenario={scenario} authenticationMessages={await getAuthenticationMessages(locale)} notifications={await getNotificationMessages(locale)} />;}',
  ].join('\n'));
  const css = path.join(appDirectory, 'review.css');
  await writeFile(css, await readFile(css, 'utf8') + '\n@source '
    + JSON.stringify(path.join(app, 'src/features/staff-workspace')) + ';\n');
}

await startWorkspaceHost({ fixtureFile: fixture, hostname: '127.0.0.1', prepare,
  onReady({ publicOrigin, temporaryDirectory, child }) {
    console.log(JSON.stringify({ fixture: 'synthetic-staff-password-reset-ui-only', publicOrigin,
      entryUrl: publicOrigin + '/en/staff/administration/members', launcherPid: process.pid,
      serverPid: child.pid, temporaryDirectory, nativeAuthentication: false, database: false, email: false }));
  },
});
