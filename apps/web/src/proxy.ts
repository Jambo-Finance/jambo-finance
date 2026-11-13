import createMiddleware from 'next-intl/middleware';
import { NextRequest, NextResponse } from 'next/server';
import { isAuthenticationPagePath, isAuthenticationRequest } from './configuration/authentication-access';
import { isUuid, isUuidV4 } from './lib/route-identifiers';
import { routing } from './localization/routing';

const handleLocaleRouting = createMiddleware(routing);
const invalidPageHeader = 'x-jambo-finance-invalid-page';
const uuidV4Page = /^\/(?:en|sw)\/(?:support\/([^/]+)|account\/tax-filing-cases\/([^/]+)\/conversation)\/?$/;
const uuidPage = /^\/(?:en|sw)\/(?:account\/support|staff\/work\/(?:conversations|general-support))\/([^/]+)\/?$/;

function hasInvalidPagePath(pathname: string): boolean {
  if (process.env.NODE_ENV !== 'development' && /^\/(?:en|sw)\/preview\/slideshow\/?$/.test(pathname)) return true;
  const strict = uuidV4Page.exec(pathname);
  const id = strict ? strict[1] ?? strict[2] : uuidPage.exec(pathname)?.[1];
  if (!id) return false;
  try {
    return !(strict ? isUuidV4 : isUuid)(decodeURIComponent(id));
  } catch {
    return true;
  }
}

export default function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const headers = new Headers(request.headers);
  headers.delete(invalidPageHeader);
  // The independent 404 document has no locale route parameters.
  headers.set('x-jambo-finance-not-found-locale', /^\/sw(?:\/|$)/.test(pathname) ? 'sw' : routing.defaultLocale);
  const dotted = pathname.includes('.');
  const invalidPage = (request.method === 'GET' || request.method === 'HEAD') && hasInvalidPagePath(pathname);
  // Preserve direct routing for dotted URLs outside the malformed page cases.
  if (dotted && !invalidPage) return NextResponse.next({ request: { headers } });

  const staffPage = /^(?:\/(?:en|sw))?\/staff(?:\/|$)/.test(request.nextUrl.pathname);
  const staffInvitation = /^(?:\/(?:en|sw))?\/staff-invitation\/?$/.test(request.nextUrl.pathname);
  const clientPage = /^(?:\/(?:en|sw))?\/(?:account|dashboard)(?:\/|$)/.test(request.nextUrl.pathname);
  if (isAuthenticationPagePath(request.nextUrl.pathname) || staffPage || staffInvitation || clientPage) {
    if (!isAuthenticationRequest(request)) {
      return new NextResponse(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
    }
  }

  if (invalidPage) headers.set(invalidPageHeader, '1');
  if (dotted) return NextResponse.next({ request: { headers } });

  // Preserve next-intl's URL/cookie handling without automatic browser-language selection.
  headers.set('accept-language', routing.defaultLocale);

  const response = handleLocaleRouting(new NextRequest(request, { headers }));

  // Apply before document parsing on pages that handle credential changes.
  if (/^(?:\/(?:en|sw))?\/(?:reset-password|replace-authenticator)\/?$/.test(request.nextUrl.pathname)) {
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('Cache-Control', 'private, no-store');
  }
  if (staffPage || staffInvitation || clientPage) response.headers.set('Cache-Control', 'private, no-store');
  if (staffInvitation) response.headers.set('Referrer-Policy', 'no-referrer');

  // A shared cache must not reuse a visitor's language redirect or preference cookie.
  if (
    (response.status >= 300 && response.status < 400) ||
    response.headers.has('set-cookie')
  ) {
    response.headers.set('Cache-Control', 'private, no-store');
  }

  return response;
}

export const config = {
  matcher: [
    '/((?!api|healthz/?$|_next|_vercel|.*\\..*).*)',
    {
      source: '/((?!api|_next|_vercel).*\\..*)',
      missing: [{ type: 'header', key: 'sec-fetch-dest', value: '(?!document$|iframe$).+' }],
    },
    {
      // Strip caller-supplied rewrite markers even when the URL would skip Proxy.
      source: '/:locale(en|sw)/:path*',
      has: [{ type: 'header', key: 'x-jambo-finance-invalid-page' }],
    },
  ],
};
