import 'server-only';

import { randomUUID } from 'node:crypto';
import { ZeptoMailAcknowledgmentError } from '@jambo-finance/mail/transport';
import type { BetterAuthOptions } from 'better-auth';
import type { EmailOTPOptions } from 'better-auth/plugins/email-otp';
import {
  getAuthenticatorChangedContent, getEmailContent, getEmailVerificationCodeContent, getSelfRecoveryCodeContent,
} from '../../email/copy';
import { renderEmail } from '../../email/render';
import { sendEmail } from '../email';

type SendVerificationEmail = NonNullable<
  NonNullable<BetterAuthOptions['emailVerification']>['sendVerificationEmail']
>;
type SendPasswordResetEmail = NonNullable<
  NonNullable<BetterAuthOptions['emailAndPassword']>['sendResetPassword']
>;

async function sendAuthenticationEmail(
  template: 'verify-email' | 'reset-password',
  { user, url }: { user: { email: string }; url: string },
  request: Request | undefined,
): Promise<void> {
  // Presentation only: the current page supplies its language on this request.
  // Cookies can be stale or belong to another tab; absent/invalid means English.
  const locale = request?.headers.get('x-jambo-finance-locale') === 'sw' ? 'sw' : 'en';
  const message = await renderEmail({
    template,
    locale,
    content: getEmailContent(template, locale),
    actionUrl: url,
    sentAt: new Date(),
  });

  await sendEmail({
    to: user.email,
    ...message,
    omitReplyTo: true,
  });
}

export const sendVerificationEmail: SendVerificationEmail = async (data, request) => {
  await sendAuthenticationEmail('verify-email', data, request);
};

export const sendPasswordResetEmail: SendPasswordResetEmail = async (data, request) => {
  await sendAuthenticationEmail('reset-password', data, request);
};

export async function sendSelfRecoveryEmail(input:
  | { kind: 'code'; email: string; locale: 'en' | 'sw'; code: string }
  | { kind: 'completed'; email: string; locale: 'en' | 'sw' }
): Promise<void> {
  const { locale, email } = input;
  if (input.kind === 'code') {
    const message = await renderEmail({
      template: 'verify-email',
      locale,
      content: getSelfRecoveryCodeContent(locale),
      verificationCode: input.code,
      sentAt: new Date(),
    });
    await sendEmail({ to: email, ...message, omitReplyTo: true });
    return;
  }
  if (input.kind !== 'completed') throw new Error('Unknown authenticator recovery notice.');
  const { getAuthenticationOrigin } = await import('../../configuration/authentication-access');
  const origin = getAuthenticationOrigin();
  if (!origin) throw new Error('A configured origin is required for the support link.');
  const message = await renderEmail({
    template: 'security-update',
    locale,
    content: getAuthenticatorChangedContent(locale),
    actionUrl: new URL(`/${locale}/support`, origin).href,
    sentAt: new Date(),
  });
  await sendEmail({ to: email, ...message, omitReplyTo: true });
}

/** This transport is deliberately limited to signup email-address proof. */
export async function sendEmailVerificationOTP(
  data: Parameters<EmailOTPOptions['sendVerificationOTP']>[0],
  request?: Request,
): Promise<void> {
  if (data.type !== 'email-verification') {
    throw new Error('Only email-verification codes may use this sender.');
  }
  if (typeof data.otp !== 'string' || !/^[0-9]{6}$/.test(data.otp)) {
    throw new Error('Email verification requires exactly six numeric digits.');
  }
  const locale = request?.headers.get('x-jambo-finance-locale') === 'sw' ? 'sw' : 'en';
  const message = await renderEmail({
    template: 'verify-email',
    locale,
    content: getEmailVerificationCodeContent(locale),
    verificationCode: data.otp,
    sentAt: new Date(),
  });
  const clientReference = randomUUID();
  const startedAt = performance.now();
  try {
    await sendEmail({ to: data.email, ...message, omitReplyTo: true, clientReference });
  } catch (error) {
    // The Agent can look up this attempt even if its HTTP receipt was lost.
    const acknowledgment = error instanceof ZeptoMailAcknowledgmentError ? error : undefined;
    console.warn(`Signup verification mail acceptance unconfirmed ${JSON.stringify({
      clientReference,
      elapsedMs: Math.round(performance.now() - startedAt),
      reason: acknowledgment?.reason ?? 'send-failed',
      httpStatus: acknowledgment?.httpStatus,
      receiptChecks: acknowledgment?.receiptChecks,
    })}`);
    throw error;
  }
}
