import assert from 'node:assert/strict';
import console from 'node:console';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { startWorkspaceHost } from './workspace-host.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const fixture = fileURLToPath(new URL('./client-identity-fixture.tsx', import.meta.url));
assert.ok(process.argv.slice(2).every(argument => argument === '--run') && process.argv.length <= 3,
  'Usage: node apps/web/tests/browser/client-identity-host.mjs [--run]');

/** Changes only the existing launcher's disposable review app, never product routes. */
async function prepare({ appDirectory }) {
  await rm(path.join(appDirectory, 'layout.tsx'));
  await rm(path.join(appDirectory, 'page.tsx'));
  const localeRoot = path.join(appDirectory, '[locale]');
  await mkdir(path.join(localeRoot, 'account', 'intake'), { recursive: true });
  await mkdir(path.join(localeRoot, 'account', 'support'), { recursive: true });
  await writeFile(path.join(localeRoot, 'layout.tsx'), `import type { ReactNode } from 'react';
import { notFound } from 'next/navigation';
import localFont from 'next/font/local';
import '../review.css';
const outfit=localFont({src:'../outfit.woff2',weight:'100 900',style:'normal',display:'swap',variable:'--font-jambo-finance-sans'});
export const metadata={title:'Synthetic client identity panel review',robots:{index:false,follow:false}};
export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:string}>}){
 const {locale}=await params;if(locale!=='en'&&locale!=='sw')notFound();
 return <html lang={locale==='sw'?'sw-TZ':'en'} className={outfit.variable} suppressHydrationWarning><body>{children}</body></html>;
}
`);
  await writeFile(path.join(localeRoot, 'account', 'intake', 'page.tsx'), `import Fixture from ${JSON.stringify(fixture)};
export default async function Page({params}:{params:Promise<{locale:'en'|'sw'}>}){
 const {locale}=await params;return <Fixture locale={locale}/>;
}
`);
  await writeFile(path.join(localeRoot, 'account', 'support', 'page.tsx'), `export default function Page(){return <main data-fixture-destination='support'>Synthetic destination only. No support request is made.</main>;}
`);
  const api = path.join(appDirectory, 'api', '[...segments]');
  await mkdir(api, { recursive: true });
  await writeFile(path.join(api, 'route.ts'), `function close(){return new Response(null,{status:404,headers:{'Cache-Control':'private, no-store'}});}
export {close as GET,close as POST,close as PUT,close as PATCH,close as DELETE,close as HEAD,close as OPTIONS};
`);
  const css = path.join(appDirectory, 'review.css');
  await writeFile(css, await readFile(css, 'utf8')
    + '\n@source ' + JSON.stringify(path.join(app, 'src/features/client-account')) + ';'
    + '\n@source ' + JSON.stringify(path.join(app, 'src/features/client-identity')) + ';\n');
}

if (!process.argv.includes('--run')) {
  process.stdout.write('Client identity synthetic fixture prepared. No Next/server/browser process started.\n');
  process.stdout.write('After the coordinated runtime window: ./node_modules/.bin/node apps/web/tests/browser/client-identity-host.mjs --run\n');
} else await startWorkspaceHost({ fixtureFile: fixture, hostname: '127.0.0.1', prepare,
  onReady({ publicOrigin, temporaryDirectory, child }) {
    console.log(JSON.stringify({ fixture: 'client-identity-component-only', publicOrigin,
      entryUrl: publicOrigin + '/en/account/intake', swEntryUrl: publicOrigin + '/sw/account/intake',
      launcherPid: process.pid, serverPid: child.pid, temporaryDirectory,
      nativeAuthentication: false, database: false, identityProvider: false, realUploads: false }));
  },
});
