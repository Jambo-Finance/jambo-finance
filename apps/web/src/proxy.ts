import createMiddleware from 'next-intl/middleware';
import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticationOrigin, isAuthenticationPagePath, isAuthenticationRequest } from './configuration/authentication-access';
import { isUuid, isUuidV4 } from './lib/route-identifiers';
import { routing } from './localization/routing';
import { clientCaseConversationPath, clientIntakePath, legacyClientIntakePath,
  readClientCaseRouteSegments } from './features/tax-filing-cases/client-routes';

const handleLocaleRouting = createMiddleware(routing);
// Only / may use the saved language. The browser header is normalized below.
const handleHome = createMiddleware({ ...routing, localeDetection: true });
const invalidPageHeader = 'x-jambo-finance-invalid-page';
const uuidV4Page = /^\/(?:en|sw)\/support\/([^/]+)\/?$/;
const uuidPage = /^\/(?:en|sw)\/(?:account\/support|staff\/work\/(?:conversations|general-support))\/([^/]+)\/?$/;

function hasInvalidPagePath(pathname: string): boolean {
  if (process.env.NODE_ENV !== 'development' && /^\/(?:en|sw)\/preview\/slideshow\/?$/.test(pathname)) return true;
  const localizedPath = /^\/(?:en|sw)(\/.*)$/.exec(pathname)?.[1];
  const caseRoute = localizedPath ? readClientCaseRouteSegments(localizedPath.replace(/\/$/, '')) : null;
  // The canonical Dashboard address must also match the client navigation
  // and Auth parser. Legacy conversation bookmarks can still decode and redirect.
  if (caseRoute && localizedPath?.startsWith('/dashboard/')) return !isUuidV4(caseRoute.caseId);
  const strictId = uuidV4Page.exec(pathname)?.[1] ?? caseRoute?.caseId;
  const id = strictId ?? uuidPage.exec(pathname)?.[1];
  if (!id) return false;
  try {
    return !(strictId ? isUuidV4 : isUuid)(decodeURIComponent(id));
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
  const invitationPage = /^(?:\/(?:en|sw))?\/(?:staff|spouse)-invitation\/?$/.test(pathname);
  const clientPage = /^(?:\/(?:en|sw))?\/(?:account|dashboard)(?:\/|$)/.test(request.nextUrl.pathname);
  if (isAuthenticationPagePath(pathname) || staffPage || invitationPage || clientPage) {
    if (!isAuthenticationRequest(request)) {
      return new NextResponse(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
    }
  }

  if (!invalidPage && (request.method === 'GET' || request.method === 'HEAD')) {
    const localized = /^\/(en|sw)(\/.*)$/.exec(pathname);
    const path = localized?.[2].replace(/\/$/, '');
    let destination: string | undefined;
    if (path === legacyClientIntakePath) destination = clientIntakePath;
    if (path?.startsWith('/account/')) {
      const legacy = readClientCaseRouteSegments(path);
      if (legacy?.page === 'conversation') destination = clientCaseConversationPath(decodeURIComponent(legacy.caseId));
    }
    // Return an HTTP redirect before the shared layout can start streaming.
    if (localized && destination) {
      const origin = getAuthenticationOrigin();
      if (origin) return NextResponse.redirect(new URL(`/${localized[1]}${destination}`, origin), {
        status: 307, headers: { 'Cache-Control': 'private, no-store' },
      });
    }
  }

  if (invalidPage) headers.set(invalidPageHeader, '1');
  if (dotted) return NextResponse.next({ request: { headers } });

  // Preserve next-intl's URL/cookie handling without automatic browser-language selection.
  headers.set('accept-language', routing.defaultLocale);

  const route = pathname === '/' ? handleHome : handleLocaleRouting;
  const response = route(new NextRequest(request, { headers }));

  // Apply before document parsing on pages that handle credential changes.
  if (/^(?:\/(?:en|sw))?\/(?:reset-password|replace-authenticator)\/?$/.test(request.nextUrl.pathname)) {
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('Cache-Control', 'private, no-store');
  }
  if (staffPage || invitationPage || clientPage) response.headers.set('Cache-Control', 'private, no-store');
  if (invitationPage) response.headers.set('Referrer-Policy', 'no-referrer');

  // A shared cache must not reuse a visitor's language redirect or preference cookie.
  if (
    (response.status >= 300 && response.status < 400) ||
    response.headers.has('set-cookie')
  ) {
    response.headers.set('Cache-Control', 'private, no-store');
  } else if (request.method === 'GET' && (pathname === '/en' || pathname === '/sw')) {
    // Cap Nginx reuse even when the static page has a longer framework lifetime.
    response.headers.set('X-Accel-Expires', '2');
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
