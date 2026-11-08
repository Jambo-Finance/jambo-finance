'use client';

import { usePathname } from '@/localization/navigation';
import { onboardingRoutes, type OnboardingScreen } from './onboarding-state';

export function OnboardingIntroduction({ introductions, part }: {
  introductions: Record<OnboardingScreen, { heading:string; description:string }>;
  part:'heading' | 'description';
}) {
  const pathname = usePathname();
  const screen = (Object.keys(onboardingRoutes) as OnboardingScreen[]).find((screen)=>onboardingRoutes[screen] === pathname) ?? 'registration';
  return introductions[screen][part];
}
