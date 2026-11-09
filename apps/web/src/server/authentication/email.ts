import 'server-only';

import type { BetterAuthOptions } from 'better-auth';
import { getEmailContent } from '../../email/copy';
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
  });
}

export const sendVerificationEmail: SendVerificationEmail = async (data, request) => {
  await sendAuthenticationEmail('verify-email', data, request);
};

export const sendPasswordResetEmail: SendPasswordResetEmail = async (data, request) => {
  await sendAuthenticationEmail('reset-password', data, request);
};
