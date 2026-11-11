import createMiddleware from 'next-intl/middleware';
import { NextRequest, NextResponse } from 'next/server';
import { isAuthenticationPagePath, isAuthenticationRequest } from './configuration/authentication-access';
import { routing } from './localization/routing';

const handleLocaleRouting = createMiddleware(routing);

export default function proxy(request: NextRequest) {
  // Bare root has a document-only entry handler. Explicit locale homes remain
  // ordinary public routes under next-intl.
  if (request.nextUrl.pathname === '/') return NextResponse.next();
  const staffPage = /^(?:\/(?:en|sw))?\/staff(?:\/|$)/.test(request.nextUrl.pathname);
  const staffInvitation = /^(?:\/(?:en|sw))?\/staff-invitation\/?$/.test(request.nextUrl.pathname);
  const clientPage = /^(?:\/(?:en|sw))?\/(?:account|dashboard)(?:\/|$)/.test(request.nextUrl.pathname);
  if (isAuthenticationPagePath(request.nextUrl.pathname) || staffPage || staffInvitation || clientPage) {
    if (!isAuthenticationRequest(request)) {
      return new NextResponse(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
    }
  }

  // Preserve next-intl's URL/cookie handling without automatic browser-language selection.
  const headers = new Headers(request.headers);
  headers.set('accept-language', routing.defaultLocale);

  const response = handleLocaleRouting(new NextRequest(request, { headers }));

  // Apply before document parsing: reset tokens must not become image/link referrers.
  if (/^(?:\/(?:en|sw))?\/reset-password\/?$/.test(request.nextUrl.pathname)) {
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
  matcher: '/((?!api|healthz/?$|_next|_vercel|.*\\..*).*)',
};
