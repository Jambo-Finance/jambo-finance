import { hasLocale, NextIntlClientProvider } from 'next-intl';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { routing } from '@/localization/routing';
import { AuthenticationHeader } from '@/features/authentication/header';
import { AuthenticationLayout } from '@/features/authentication/layout';
import { OnboardingIntroduction } from '@/features/authentication/onboarding-introduction';
import { OnboardingPreviewProvider } from '@/features/authentication/onboarding-preview-provider';
import { OnboardingPreviewTools, OnboardingTestNotice } from '@/features/authentication/onboarding-preview-tools';
import { onboardingNamespaces, onboardingScreens } from '@/features/authentication/onboarding-state';
import '@/features/authentication/onboarding.css';

export default async function OnboardingRouteLayout({ children, params }: LayoutProps<'/[locale]'>) {
  // UI fixture only. Production and the public Better Auth catch-all stay closed.
  if (process.env.NODE_ENV !== 'development') notFound();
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
  const introductions = Object.fromEntries(introductionEntries) as Parameters<typeof OnboardingIntroduction>[0]['introductions'];
  return <OnboardingPreviewProvider><AuthenticationLayout
      header={<AuthenticationHeader locale={locale} labels={{home:navigation('home'),language:navigation('label'),toNight:theme('toNight'),toDay:theme('toDay')}} />}
      introductionHeading={<OnboardingIntroduction introductions={introductions} part='heading' />}
      introductionDescription={<OnboardingIntroduction introductions={introductions} part='description' />}
      skipToContentLabel={shared('skipToContent')}
      contentLabel={shared('Onboarding.contentLabel')}
      footer={<NextIntlClientProvider locale={locale} messages={{Common:shared.raw('Onboarding')}}>
        <footer className='authentication-preview-footer'><OnboardingTestNotice /><OnboardingPreviewTools /></footer>
      </NextIntlClientProvider>}
    >{children}</AuthenticationLayout></OnboardingPreviewProvider>;
}
