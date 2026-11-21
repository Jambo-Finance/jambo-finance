'use client';

import { createContext, useContext, type ReactNode } from 'react';
import type { AccountSetupProgress, RegistrationValues } from './setup-state';
import type { AuthenticationScreen, AccountSetupStatus, PasskeySignInOptions } from './contracts';

export type OnboardingResult = { ok: true } | { ok: false; message: string };
export type AuthenticationFlowActions = {
  screen: AuthenticationScreen;
  status: AccountSetupStatus;
  loading: boolean;
  foregroundPending?: boolean;
  unavailable: boolean;
  busy: boolean;
  logoutUnconfirmed: boolean;
  reauthenticating: boolean;
  /** Only false confirms an ended challenge; non-challenge hosts may omit it. */
  challengePending?: boolean;
  challengeRetryAvailableAt?: number;
  emailVerification: 'not-requested' | 'requested' | 'sent' | 'unconfirmed' | 'delivery-unavailable' | 'verified-pending-status' | 'verified';
  hasEnrollment: boolean;
  navigate(screen: AuthenticationScreen): void;
  initializeAuthenticator(password: string): Promise<OnboardingResult>;
  signIn(email: string, password: string): Promise<OnboardingResult>;
  verifyEmailCode(code: string, signupEmail?: string): Promise<OnboardingResult>;
  verifyChallenge(code: string, method: 'totp' | 'recovery-code'): Promise<OnboardingResult>;
  signInWithPasskey(options?: PasskeySignInOptions): Promise<OnboardingResult>;
  refresh(): Promise<OnboardingResult>;
  logout(): Promise<OnboardingResult>;
  finish(): Promise<OnboardingResult>;
};
export type AuthenticationFlowController = {
  testData?: boolean;
  native?: AuthenticationFlowActions;
  progress: AccountSetupProgress;
  enrollment: { qr: ReactNode; manualKey: string };
  recoveryCodes: readonly string[];
  resendAvailableAt: number;
  register(values: RegistrationValues): Promise<OnboardingResult>;
  checkEmail(): Promise<OnboardingResult>;
  resendEmail(signupEmail?: string): Promise<OnboardingResult>;
  verifyAuthenticator(code: string): Promise<OnboardingResult>;
  regenerateRecoveryCodes(password?: string): Promise<OnboardingResult>;
  acknowledgeRecoveryCodes(version: string): Promise<OnboardingResult>;
  addPasskey(name: string): Promise<OnboardingResult>;
  skipPasskey(): void;
};

export const AuthenticationFlowContext = createContext<AuthenticationFlowController | null>(null);

export function useAuthenticationFlow(): AuthenticationFlowController {
  const controller = useContext(AuthenticationFlowContext);
  if (!controller) throw new Error('Onboarding requires a controller.');
  return controller;
}
