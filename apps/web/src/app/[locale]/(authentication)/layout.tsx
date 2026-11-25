import { hasLocale } from 'next-intl';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { ToastProvider } from '@/components/feedback/toast';
import { routing } from '@/localization/routing';
import { requireOnboardingOrigin } from '@/features/authentication/page-origin';
import { AuthenticationHeader } from '@/features/authentication/header';
import { AuthenticationLayout } from '@/features/authentication/layout';
import { OnboardingIntroduction } from '@/features/authentication/introduction';
import { AuthenticationRouteProvider } from '@/features/authentication/route-content';
import { getPasswordResetIntroductions } from '@/features/authentication/password-reset-pages';
import { getAuthenticatorReplacementIntroduction } from '@/features/authentication/authenticator-replacement-page';
import { onboardingNamespaces, onboardingScreens } from '@/features/authentication/setup-state';
import { getNotificationMessages } from '@/features/notifications/messages';
import '@/features/authentication/screens.css';

export default async function OnboardingRouteLayout({ children, params }: LayoutProps<'/[locale]'>) {
  const origin = await requireOnboardingOrigin();
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const [shared,navigation,theme,notifications,passwordResetIntroductions,replacementIntroduction] = await Promise.all([
    getTranslations({locale,namespace:'Authentication'}),
    getTranslations({locale,namespace:'LocaleNavigation'}),
    getTranslations({locale,namespace:'ThemeSwitch'}),
    getNotificationMessages(locale),
    getPasswordResetIntroductions(locale),
    getAuthenticatorReplacementIntroduction(locale),
  ]);
  const introductionEntries = await Promise.all(onboardingScreens.map(async (screen)=>{
    const translate = await getTranslations({locale,namespace:`Authentication.${onboardingNamespaces[screen]}`});
    return [screen,{heading:translate('introduction.heading'),description:translate('introduction.description')}] as const;
  }));
  const introductions = {
    ...Object.fromEntries(introductionEntries),
    ...passwordResetIntroductions,
    'replace-authenticator': replacementIntroduction,
  } as Parameters<typeof OnboardingIntroduction>[0]['introductions'];
  return (
    <ToastProvider dismissLabel={notifications.dismissLabel} viewportLabel={notifications.viewportLabel}>
      <AuthenticationRouteProvider origin={origin} locale={locale} sessionEndedNotice={notifications.sessionEnded}>
        <AuthenticationLayout
          header={<AuthenticationHeader locale={locale} labels={{home:navigation('home'),language:navigation('label'),toNight:theme('toNight'),toDay:theme('toDay')}} />}
          introductionHeading={<OnboardingIntroduction introductions={introductions} part='heading' />}
          introductionDescription={<OnboardingIntroduction introductions={introductions} part='description' />}
          skipToContentLabel={shared('skipToContent')}
          contentLabel={shared('Onboarding.contentLabel')}
        >{children}</AuthenticationLayout>
      </AuthenticationRouteProvider>
    </ToastProvider>
  );
}
