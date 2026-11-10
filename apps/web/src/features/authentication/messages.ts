import 'server-only';

import type { AbstractIntlMessages } from 'next-intl';
import type { Locale } from '@/localization/routing';
import type { AuthenticationScreen } from './contracts';

export type ReauthenticationLabels = Readonly<{
  title: string;
  description: string;
  close: string;
  reopen: string;
  fullSignIn: string;
  checking: string;
  unavailable: string;
  retry: string;
  setupRequired: string;
  recoveryRestricted: string;
  accessDenied: string;
}>;

export type AuthenticationMessages = {
  common: AbstractIntlMessages;
  reauthentication: ReauthenticationLabels;
  pages: Record<AuthenticationScreen, AbstractIntlMessages & {
    Metadata: {
      title: string;
      description: string;
      imageAlt?: string;
    };
  }>;
};

// Both the application routes and isolated host receive only their selected
// locale from owned catalogs; no design/docs artifact is a dependency.
export async function getAuthenticationMessages(locale: Locale): Promise<AuthenticationMessages> {
  const [shared, registration, verification, authenticator, recovery, passkey, complete, signIn, challenge] = await Promise.all([
    import(`../../../message-catalogs/authentication/shared/${locale}.json`),
    import(`../../../message-catalogs/authentication/registration/${locale}.json`),
    import(`../../../message-catalogs/authentication/email-verification/${locale}.json`),
    import(`../../../message-catalogs/authentication/authenticator-setup/${locale}.json`),
    import(`../../../message-catalogs/authentication/recovery-codes/${locale}.json`),
    import(`../../../message-catalogs/authentication/passkey-setup/${locale}.json`),
    import(`../../../message-catalogs/authentication/setup-complete/${locale}.json`),
    import(`../../../message-catalogs/authentication/sign-in/${locale}.json`),
    import(`../../../message-catalogs/authentication/challenge/${locale}.json`),
  ]);
  return {
    common: shared.default.Onboarding,
    reauthentication: shared.default.Reauthentication,
    pages: {
      registration: registration.default,
      'email-verification': verification.default,
      'authenticator-setup': authenticator.default,
      'recovery-codes': recovery.default,
      'passkey-setup': passkey.default,
      'setup-complete': complete.default,
      'sign-in': signIn.default,
      challenge: challenge.default,
    },
  };
}
