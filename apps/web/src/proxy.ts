import createMiddleware from 'next-intl/middleware';
import { NextRequest, NextResponse } from 'next/server';
import { getLocalAuthenticationOrigin,
  isLocalAuthenticationPagePath, isLocalAuthenticationRequest } from './configuration/local-authentication';
import { routing } from './localization/routing';

const handleLocaleRouting = createMiddleware(routing);

export default function proxy(request: NextRequest) {
  if (getLocalAuthenticationOrigin() && isLocalAuthenticationPagePath(request.nextUrl.pathname)) {
    if (!isLocalAuthenticationRequest(request)) {
      return new NextResponse(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
    }
  }

  // Preserve next-intl's URL/cookie handling without automatic browser-language selection.
  const headers = new Headers(request.headers);
  headers.set('accept-language', routing.defaultLocale);

  const response = handleLocaleRouting(new NextRequest(request, { headers }));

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
