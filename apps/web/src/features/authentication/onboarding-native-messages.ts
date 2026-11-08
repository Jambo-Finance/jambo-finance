import 'server-only';

import type { AbstractIntlMessages } from 'next-intl';
import type { Locale } from '@/localization/routing';
import type { NativeOnboardingScreen } from './onboarding-native-contract';

export type NativeOnboardingMessages = {
  common: AbstractIntlMessages;
  pages: Record<NativeOnboardingScreen, AbstractIntlMessages & {
    Metadata: {
      title: string;
      description: string;
      imageAlt?: string;
    };
  }>;
};

// Both the application routes and isolated host receive only their selected
// locale from owned catalogs; no design/docs artifact is a dependency.
export async function getNativeOnboardingMessages(locale: Locale): Promise<NativeOnboardingMessages> {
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
