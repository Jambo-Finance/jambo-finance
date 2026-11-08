'use client';

import { createContext, useContext, type ReactNode } from 'react';
import type { OnboardingProgress, RegistrationValues } from './onboarding-state';

export type OnboardingResult = { ok: true } | { ok: false; message: string };
export type OnboardingController = {
  testData?: boolean;
  progress: OnboardingProgress;
  enrollment: { qr: ReactNode; manualKey: string };
  recoveryCodes: readonly string[];
  resendAvailableAt: number;
  register(values: RegistrationValues): Promise<OnboardingResult>;
  checkEmail(): Promise<OnboardingResult>;
  resendEmail(): Promise<OnboardingResult>;
  verifyAuthenticator(code: string): Promise<OnboardingResult>;
  regenerateRecoveryCodes(): Promise<OnboardingResult>;
  acknowledgeRecoveryCodes(version: string): Promise<OnboardingResult>;
  addPasskey(name: string): Promise<OnboardingResult>;
  skipPasskey(): void;
};

export const OnboardingContext = createContext<OnboardingController | null>(null);

export function useOnboarding(): OnboardingController {
  const controller = useContext(OnboardingContext);
  if (!controller) throw new Error('Onboarding requires a controller.');
  return controller;
}
