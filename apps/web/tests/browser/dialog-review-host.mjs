import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { startWorkspaceHost } from './workspace-host.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const fixtureFile = fileURLToPath(new URL('./dialog-review-fixture.tsx', import.meta.url));
await startWorkspaceHost({ fixtureFile, async prepare({ temporaryDirectory, appDirectory, publicOrigin }) {
  await symlink(path.join(app, 'public'), path.join(temporaryDirectory, 'public'), 'dir');
  await rm(path.join(appDirectory, 'layout.tsx'));
  await rm(path.join(appDirectory, 'page.tsx'));
  const localeRoot = path.join(appDirectory, '[locale]');
  const page = path.join(localeRoot, 'review/[view]');
  await mkdir(page, { recursive: true });
  await writeFile(path.join(localeRoot, 'layout.tsx'), `import type {ReactNode} from 'react';
import localFont from 'next/font/local';
import '../review.css';
const outfit=localFont({src:'../outfit.woff2',weight:'100 900',style:'normal',display:'swap',variable:'--font-jambo-finance-sans'});
export const metadata={title:'Synthetic shared dialog review',robots:{index:false,follow:false}};
export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:string}>}){
const {locale}=await params;return <html lang={locale==='sw'?'sw-TZ':'en'} className={outfit.variable} suppressHydrationWarning><body>{children}</body></html>;}`);
  await writeFile(path.join(page, 'page.tsx'), `import {notFound} from 'next/navigation';
import Fixture from ${JSON.stringify(fixtureFile)};
import {getAuthenticationMessages} from ${JSON.stringify(path.join(app, 'src/features/authentication/messages'))};
export default async function Page({params}:{params:Promise<{locale:'en'|'sw';view:string}>}){
const {locale,view}=await params;if(!['en','sw'].includes(locale)||!['case','recovery','reauth','sign-in','registration','forgot-password','reset-password'].includes(view))notFound();
return <Fixture locale={locale} view={view} origin=${JSON.stringify(publicOrigin)} messages={await getAuthenticationMessages(locale)}/>;}`);
  const status = path.join(appDirectory, 'api/onboarding/status');
  await mkdir(status, { recursive: true });
  await writeFile(path.join(status, 'route.ts'), "export function GET(){return Response.json({state:'signed-out'},{headers:{'Cache-Control':'no-store'}});}");
  const syntheticAuth = path.join(appDirectory, 'api/auth/[...segments]');
  await mkdir(syntheticAuth, { recursive: true });
  await writeFile(path.join(syntheticAuth, 'route.ts'), `
const origin=${JSON.stringify(publicOrigin)};
const headers={'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'};
function reply(value:unknown,status=200){return Response.json(value,{status,headers});}
function sameOrigin(request:Request){
  const supplied=request.headers.get('origin'),site=request.headers.get('sec-fetch-site');
  return request.headers.get('host')===new URL(origin).host
    && (supplied===null||supplied===origin)&&(site===null||site==='same-origin');
}
// These disposable routes return fictional receipts/errors only. No native Auth,
// account storage, password hashing, token consumption or email service is loaded.
export async function POST(request:Request){
  if(!sameOrigin(request)||request.headers.get('origin')!==origin)return reply({code:'FORBIDDEN'},403);
  const operation=new URL(request.url).pathname.slice('/api/auth/'.length);
  if(!['sign-in/email','sign-up/email','request-password-reset','reset-password','sign-out'].includes(operation))
    return reply({code:'SYNTHETIC_ROUTE_NOT_FOUND'},404);
  let input:Record<string,unknown>;
  try{const value:unknown=await request.json();if(!value||typeof value!=='object'||Array.isArray(value))return reply({code:'INVALID_REQUEST'},400);input=value as Record<string,unknown>;}
  catch{return reply({code:'INVALID_REQUEST'},400);}
  await new Promise(resolve=>setTimeout(resolve,250));
  if(operation==='reset-password')return input.token==='fixture-password-reset-token'
    ?reply({status:true}):reply({code:'INVALID_TOKEN'},400);
  if(operation==='sign-out')return reply({status:true});
  if(typeof input.email!=='string'||!input.email.endsWith('.invalid'))return reply({code:'INVALID_REQUEST'},400);
  if(operation==='request-password-reset')return reply({status:true});
  return operation==='sign-in/email'?reply({code:'INVALID_EMAIL_OR_PASSWORD'},401)
    :reply({code:'DEVELOPMENT_SIGNUP_RESTRICTED'},403);
}
export function GET(request:Request){
  return sameOrigin(request)?reply({code:'PASSKEY_UNAVAILABLE'},400):reply({code:'FORBIDDEN'},403);
}
`);
  const css = path.join(appDirectory, 'review.css');
  await writeFile(css, await readFile(css, 'utf8') + '\n@source ' + JSON.stringify(path.join(app, 'src/features/staff-workspace')) + ';\n');
} });
