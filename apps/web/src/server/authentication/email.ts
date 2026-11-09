import 'server-only';

import type { BetterAuthOptions } from 'better-auth';
import { getEmailContent } from '../../email/copy';
import { renderEmail } from '../../email/render';
import { sendEmail } from '../email';

type SendVerificationEmail = NonNullable<
  NonNullable<BetterAuthOptions['emailVerification']>['sendVerificationEmail']
>;

export const sendVerificationEmail: SendVerificationEmail = async (
  { user, url: verificationUrl },
  request,
) => {
  // Presentation only: the current page supplies its language on this request.
  // Cookies can be stale or belong to another tab; absent/invalid means English.
  const locale = request?.headers.get('x-jambo-finance-locale') === 'sw' ? 'sw' : 'en';
  const message = await renderEmail({
    template: 'verify-email',
    locale,
    content: getEmailContent('verify-email', locale),
    actionUrl: verificationUrl,
    sentAt: new Date(),
  });

  await sendEmail({
    to: user.email,
    ...message,
  });
};
