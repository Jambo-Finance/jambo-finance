'use client';

import { usePathname } from '@/localization/navigation';
import { onboardingRoutes, type AccountSetupScreen } from './setup-state';

export function OnboardingIntroduction({ introductions, part }: {
  introductions: Record<AccountSetupScreen, { heading:string; description:string }>;
  part:'heading' | 'description';
}) {
  const pathname = usePathname();
  const screen = (Object.keys(onboardingRoutes) as AccountSetupScreen[]).find((screen)=>onboardingRoutes[screen] === pathname) ?? 'registration';
  return introductions[screen][part];
}
