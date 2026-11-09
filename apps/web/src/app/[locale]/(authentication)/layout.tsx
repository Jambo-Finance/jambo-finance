import { hasLocale } from 'next-intl';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { routing } from '@/localization/routing';
import { requireOnboardingOrigin } from '@/features/authentication/page-origin';
import { AuthenticationHeader } from '@/features/authentication/header';
import { AuthenticationLayout } from '@/features/authentication/layout';
import { OnboardingIntroduction } from '@/features/authentication/introduction';
import { AuthenticationRouteProvider } from '@/features/authentication/route-content';
import { getPasswordResetIntroductions } from '@/features/authentication/password-reset-pages';
import { onboardingNamespaces, onboardingScreens } from '@/features/authentication/setup-state';
import '@/features/authentication/screens.css';

export default async function OnboardingRouteLayout({ children, params }: LayoutProps<'/[locale]'>) {
  const origin = await requireOnboardingOrigin();
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const [shared,navigation,theme] = await Promise.all([
    getTranslations({locale,namespace:'Authentication'}),
    getTranslations({locale,namespace:'LocaleNavigation'}),
    getTranslations({locale,namespace:'ThemeSwitch'}),
  ]);
  const introductionEntries = await Promise.all(onboardingScreens.map(async (screen)=>{
    const translate = await getTranslations({locale,namespace:`Authentication.${onboardingNamespaces[screen]}`});
    return [screen,{heading:translate('introduction.heading'),description:translate('introduction.description')}] as const;
  }));
  const introductions = {
    ...Object.fromEntries(introductionEntries),
    ...await getPasswordResetIntroductions(locale),
  } as Parameters<typeof OnboardingIntroduction>[0]['introductions'];
  return <AuthenticationRouteProvider origin={origin} locale={locale}><AuthenticationLayout
      header={<AuthenticationHeader locale={locale} labels={{home:navigation('home'),language:navigation('label'),toNight:theme('toNight'),toDay:theme('toDay')}} />}
      introductionHeading={<OnboardingIntroduction introductions={introductions} part='heading' />}
      introductionDescription={<OnboardingIntroduction introductions={introductions} part='description' />}
      skipToContentLabel={shared('skipToContent')}
      contentLabel={shared('Onboarding.contentLabel')}
    >{children}</AuthenticationLayout></AuthenticationRouteProvider>;
}
