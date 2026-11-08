import type { NativeOnboardingScreen } from './onboarding-native-contract';
import { onboardingRoutes } from './onboarding-state';

// The six setup pages keep their approved routes and artwork. Sign-in and its
// challenge are separate native account entry points, not extra setup steps.
export const nativeOnboardingRoutes: Record<NativeOnboardingScreen, string> = {
  ...onboardingRoutes,
  'sign-in': '/sign-in',
  challenge: '/challenge',
};

export function nativeOnboardingScreenForPathname(pathname: string): NativeOnboardingScreen | undefined {
  return (Object.keys(nativeOnboardingRoutes) as NativeOnboardingScreen[])
    .find(screen => nativeOnboardingRoutes[screen] === pathname);
}
