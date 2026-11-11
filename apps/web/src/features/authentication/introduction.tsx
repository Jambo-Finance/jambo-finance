'use client';

import { usePathname } from '@/localization/navigation';
import { onboardingRoutes, type AccountSetupScreen } from './setup-state';
import { passwordResetRoutes, type PasswordResetPage } from './password-reset-state';
import { authenticatorReplacementPath } from './authenticator-replacement-contract';

export function OnboardingIntroduction({ introductions, part }: {
  introductions: Record<AccountSetupScreen | PasswordResetPage | 'replace-authenticator', { heading:string; description:string }>;
  part:'heading' | 'description';
}) {
  const pathname = usePathname();
  if (pathname === authenticatorReplacementPath) return introductions['replace-authenticator'][part];
  const resetPage = (Object.keys(passwordResetRoutes) as PasswordResetPage[])
    .find(page => passwordResetRoutes[page] === pathname);
  if (resetPage) return introductions[resetPage][part];
  const screen = (Object.keys(onboardingRoutes) as AccountSetupScreen[]).find((screen)=>onboardingRoutes[screen] === pathname) ?? 'registration';
  return introductions[screen][part];
}
