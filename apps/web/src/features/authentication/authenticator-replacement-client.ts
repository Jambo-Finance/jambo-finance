import { readAuthenticationResponse } from './authentication-response';
import type { Locale } from '@/localization/routing';
import { isUuid } from '../../lib/route-identifiers';
import { authenticatorReplacementApi, type AuthenticatorReplacementAttempt, type AuthenticatorReplacementViewer } from './authenticator-replacement-contract';
import { parseOnboardingStatus } from './flow-store';

type ReplacementAction = {
  start: { password: string; expectedViewer: AuthenticatorReplacementViewer };
  confirm: { attemptId: string; code: string };
  cancel: { attemptId: string };
};

function requestOptions(signal?: AbortSignal): RequestInit {
  const timeout = AbortSignal.timeout(15_000);
  return {
    credentials: 'include', cache: 'no-store', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  };
}

export async function readReplacementSession(origin: string) {
  const response = await fetch(`${origin}/api/onboarding/status`, requestOptions());
  if (!response.ok) throw new Error('Authentication status unavailable.');
  return parseOnboardingStatus(await readAuthenticationResponse(response));
}

export async function sendReplacementAction<Action extends keyof ReplacementAction>(
  origin: string, action: Action, payload: ReplacementAction[Action],
) {
  const response = await fetch(`${origin}${authenticatorReplacementApi}/${action}`, {
    ...requestOptions(), method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (response.status === 429) return { ok: false, code: 'RATE_LIMITED' } as const;
  const result = await readAuthenticationResponse(response);
  if (response.ok) return { ok: true, result } as const;
  return { ok: false, code: response.status < 500 && result && typeof result === 'object'
    && 'code' in result && typeof result.code === 'string' ? result.code : 'UNAVAILABLE' } as const;
}

export function readReplacementAttempt(value: unknown): AuthenticatorReplacementAttempt {
  if (value && typeof value === 'object' && 'attemptId' in value && typeof value.attemptId === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.attemptId)
    && 'totpURI' in value && typeof value.totpURI === 'string'
    && 'expiresAt' in value && typeof value.expiresAt === 'string' && Number.isFinite(Date.parse(value.expiresAt))) {
    const uri = new URL(value.totpURI);
    if (uri.protocol === 'otpauth:' && uri.hostname === 'totp' && /^[A-Z2-7]+=*$/i.test(uri.searchParams.get('secret') ?? '')) {
      return { attemptId: value.attemptId, totpURI: value.totpURI, expiresAt: value.expiresAt };
    }
  }
  throw new Error('Authenticator setup response unavailable.');
}

export function requireReplacementSuccess(value: unknown): void {
  if (!value || typeof value !== 'object' || !('success' in value) || value.success !== true) {
    throw new Error('Authenticator replacement outcome unavailable.');
  }
}

export type RecoveryProof = { expectedViewer: AuthenticatorReplacementViewer } | { mode: 'original-password' };
export type RecoveryAction = { action: 'send' }
  | { action: 'begin'; challengeId: string; emailCode: string; password: string }
  | { action: 'confirm'; challengeId: string; attemptId: string; code: string };

/** Only a response matching the action we issued may advance this form. */
export async function recoverAuthenticator(locale: Locale, proof: RecoveryProof, command: RecoveryAction, signal: AbortSignal) {
  const response = await fetch('/api/onboarding/recover-authenticator', {
    ...requestOptions(signal), method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ locale, ...proof, ...command }),
  });
  if (response.status === 429) return { state: 'limited' } as const;
  if (response.status >= 500) return { state: 'uncertain' } as const;
  if (!response.ok) return { state: 'denied' } as const;
  const value = await readAuthenticationResponse(response);
  if (value && typeof value === 'object' && 'state' in value) {
    if (value.state === 'expired' || value.state === 'incorrect') return { state: value.state } as const;
    if (command.action === 'send' && value.state === 'sent'
      && 'challengeId' in value && typeof value.challengeId === 'string' && isUuid(value.challengeId)
      && 'expiresAt' in value && typeof value.expiresAt === 'string' && Number.isFinite(Date.parse(value.expiresAt))
      && 'resendAt' in value && typeof value.resendAt === 'string' && Number.isFinite(Date.parse(value.resendAt))) {
      return { state: 'sent', challengeId: value.challengeId, expiresAt: value.expiresAt, resendAt: value.resendAt } as const;
    }
    if (command.action === 'begin' && value.state === 'setup') return { state: 'setup', ...readReplacementAttempt(value) } as const;
    if (command.action === 'confirm' && value.state === 'completed') return { state: 'completed' } as const;
  }
  return { state: 'uncertain' } as const;
}
