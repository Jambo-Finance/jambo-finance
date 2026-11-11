import { getSessionCookie } from 'better-auth/cookies';
import type { NextRequest } from 'next/server';
import { hasLocale } from 'next-intl';
import { isAuthenticationRequest } from '@/configuration/authentication-access';
import { localeCookieName, routing } from '@/localization/routing';

function toPage(pathname: string): Response {
  return new Response(null, {
    status: 307,
    headers: { Location: pathname, 'Cache-Control': 'private, no-store', Vary: 'Cookie' },
  });
}

async function rootEntry(request: NextRequest) {
  const publicHome = '/' + routing.defaultLocale;
  if (!isAuthenticationRequest(request) || !getSessionCookie(request.headers)) return toPage(publicHome);

  try {
    // A cookie only avoids a lookup for anonymous traffic. The same server
    // admission used by Account controls whether the client can open Dashboard.
    const { readAccountSessionStatus } = await import('@/server/authentication/own-account');
    const status = await readAccountSessionStatus(request.headers);
    if (status.state === 'active' || status.state === 'warning') {
      const preference = request.cookies.get(localeCookieName)?.value;
      const locale = hasLocale(routing.locales, preference) ? preference : routing.defaultLocale;
      return toPage('/' + locale + '/dashboard');
    }
  } catch {
    // The public homepage stays available when protected access cannot be confirmed.
  }
  return toPage(publicHome);
}

export { rootEntry as GET, rootEntry as HEAD };
