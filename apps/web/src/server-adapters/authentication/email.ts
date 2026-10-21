import 'server-only';

import type { BetterAuthOptions } from 'better-auth';
import { parseCookies } from 'better-auth/cookies/utils';
import { createTranslator, hasLocale } from 'next-intl';
import englishMessages from '../../../message-catalogs/authentication/verification-email/en.json';
import swahiliMessages from '../../../message-catalogs/authentication/verification-email/sw.json';
import { routing, type Locale } from '../../localization/routing';
import { sendEmail } from '../email';

type SendVerificationEmail = NonNullable<
  NonNullable<BetterAuthOptions['emailVerification']>['sendVerificationEmail']
>;

const verificationMessages = {
  en: englishMessages,
  sw: swahiliMessages,
} satisfies Record<Locale, typeof englishMessages>;

export const sendVerificationEmail: SendVerificationEmail = async (
  { user, url: verificationUrl },
  request,
) => {
  const cookies = parseCookies(request?.headers.get('cookie') ?? '');
  const cookieName =
    typeof routing.localeCookie === 'object'
      ? routing.localeCookie.name
      : undefined;
  const preferredLocale = cookieName ? cookies.get(cookieName) : undefined;
  const locale = hasLocale(routing.locales, preferredLocale)
    ? preferredLocale
    : routing.defaultLocale;
  const translate = createTranslator({
    locale,
    messages: verificationMessages[locale],
  });

  await sendEmail({
    to: user.email,
    subject: translate('subject'),
    text: translate('body', { verificationUrl }),
  });
};
