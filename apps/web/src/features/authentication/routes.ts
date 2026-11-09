import type { AuthenticationScreen } from './contracts';
import { onboardingRoutes } from './setup-state';

// The six setup pages keep their approved routes and artwork. Sign-in and its
// challenge are separate native account entry points, not extra setup steps.
export const authenticationRoutes: Record<AuthenticationScreen, string> = {
  ...onboardingRoutes,
  'sign-in': '/sign-in',
  challenge: '/challenge',
};

export function authenticationScreenForPathname(pathname: string): AuthenticationScreen | undefined {
  return (Object.keys(authenticationRoutes) as AuthenticationScreen[])
    .find(screen => authenticationRoutes[screen] === pathname);
}
