import { hasLocale } from "next-intl";
import { getRequestConfig } from "next-intl/server";
import { notFound } from "next/navigation";
import * as rootParams from "next/root-params";
import { routing } from "./routing";

export default getRequestConfig(async ({ locale }) => {
  const requestedLocale = locale ?? (await rootParams.locale());

  if (!hasLocale(routing.locales, requestedLocale)) {
    notFound();
  }

  const [
    baseMessages,
    sharedAuthenticationMessages,
    authenticationPreviewMessages,
    registrationMessages,
    emailVerificationMessages,
    authenticatorSetupMessages,
    recoveryCodeMessages,
    passkeySetupMessages,
    setupCompleteMessages,
  ] = await Promise.all([
    import(`../../message-catalogs/${requestedLocale}.json`),
    import(`../../message-catalogs/authentication/shared/${requestedLocale}.json`),
    import(`../../message-catalogs/authentication/preview/${requestedLocale}.json`),
    import(`../../message-catalogs/authentication/registration/${requestedLocale}.json`),
    import(`../../message-catalogs/authentication/email-verification/${requestedLocale}.json`),
    import(`../../message-catalogs/authentication/authenticator-setup/${requestedLocale}.json`),
    import(`../../message-catalogs/authentication/recovery-codes/${requestedLocale}.json`),
    import(`../../message-catalogs/authentication/passkey-setup/${requestedLocale}.json`),
    import(`../../message-catalogs/authentication/setup-complete/${requestedLocale}.json`),
  ]);

  const messages = {
    ...baseMessages.default,
    Authentication: {
      ...sharedAuthenticationMessages.default,
      Preview: authenticationPreviewMessages.default,
      Registration: registrationMessages.default,
      EmailVerification: emailVerificationMessages.default,
      AuthenticatorSetup: authenticatorSetupMessages.default,
      RecoveryCodes: recoveryCodeMessages.default,
      PasskeySetup: passkeySetupMessages.default,
      SetupComplete: setupCompleteMessages.default,
    },
  };

  return { locale: requestedLocale, messages };
});
