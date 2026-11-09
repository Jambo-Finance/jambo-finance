import 'server-only';

import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { getAuthenticationOrigin } from '@/configuration/authentication-access';

export async function requireOnboardingOrigin(): Promise<string> {
  // Read server runtime settings after a request arrives, rather than fixing
  // route availability to whichever settings were present during next build.
  await connection();
  const origin = getAuthenticationOrigin();
  if (!origin) notFound();
  return origin;
}
