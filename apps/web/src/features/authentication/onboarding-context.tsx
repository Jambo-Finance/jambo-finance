'use client';

import { createContext, useContext, type ReactNode } from 'react';
import type { OnboardingProgress, RegistrationValues } from './onboarding-state';
import type { NativeOnboardingScreen, OnboardingStatus } from './onboarding-native-contract';

export type OnboardingResult = { ok: true } | { ok: false; message: string };
export type NativeOnboardingActions = {
  screen: NativeOnboardingScreen;
  status: OnboardingStatus;
  loading: boolean;
  unavailable: boolean;
  busy: boolean;
  logoutUnconfirmed: boolean;
  reauthenticating: boolean;
  hasEnrollment: boolean;
  navigate(screen: NativeOnboardingScreen): void;
  initializeAuthenticator(password: string): Promise<OnboardingResult>;
  signIn(email: string, password: string): Promise<OnboardingResult>;
  verifyChallenge(code: string, method: 'totp' | 'recovery-code'): Promise<OnboardingResult>;
  signInWithPasskey(): Promise<OnboardingResult>;
  refresh(): Promise<OnboardingResult>;
  logout(): Promise<OnboardingResult>;
  finish(): void;
};
export type OnboardingController = {
  testData?: boolean;
  native?: NativeOnboardingActions;
  progress: OnboardingProgress;
  enrollment: { qr: ReactNode; manualKey: string };
  recoveryCodes: readonly string[];
  resendAvailableAt: number;
  register(values: RegistrationValues): Promise<OnboardingResult>;
  checkEmail(): Promise<OnboardingResult>;
  resendEmail(): Promise<OnboardingResult>;
  verifyAuthenticator(code: string): Promise<OnboardingResult>;
  regenerateRecoveryCodes(password?: string): Promise<OnboardingResult>;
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
