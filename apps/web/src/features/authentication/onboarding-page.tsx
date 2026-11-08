import type { Metadata } from 'next';
import { NextIntlClientProvider } from 'next-intl';
import { getMessages, getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import type { Locale } from '@/localization/routing';
import { OnboardingScreenContent } from './onboarding-screen';
import { onboardingNamespaces, onboardingRoutes, type OnboardingScreen } from './onboarding-state';

type Parameters = Promise<{ locale: Locale }>;

export async function getOnboardingMetadata(screen: OnboardingScreen, params: Parameters): Promise<Metadata> {
  const { locale } = await params;
  const translate = await getTranslations({ locale, namespace:`Authentication.${onboardingNamespaces[screen]}` });
  const title = translate('Metadata.title');
  const description = translate('Metadata.description');
  const localizedPagePath = `/${locale}${onboardingRoutes[screen]}`;
  const socialPreviewImage = {
    url: `/images/authentication/social-previews/${screen}.png`,
    width: 1200,
    height: 630,
    type: 'image/png',
    alt: translate('Metadata.imageAlt'),
  };

  // The locale layout supplies metadataBase. These static paths contain no
  // account details or request tokens, and the artwork is never a body image.
  return {
    title,
    description,
    robots: { index:false, follow:false },
    openGraph: {
      type: 'website',
      siteName: 'Jambo Finance',
      url: localizedPagePath,
      title,
      description,
      locale: locale === 'sw' ? 'sw_TZ' : 'en_US',
      alternateLocale: [locale === 'sw' ? 'en_US' : 'sw_TZ'],
      images: [socialPreviewImage],
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      images: [socialPreviewImage],
    },
  };
}

export async function renderOnboardingPage(screen: OnboardingScreen, params: Parameters) {
  if (process.env.NODE_ENV !== 'development') notFound();
  const { locale } = await params;
  const messages = await getMessages({ locale });
  const authentication = messages.Authentication;
  if (typeof authentication !== 'object' || authentication === null) throw new Error('Authentication messages are required.');
  return <NextIntlClientProvider locale={locale} messages={{
    Page:authentication[onboardingNamespaces[screen]],
    Common:authentication.Onboarding,
  }}>
    <OnboardingScreenContent screen={screen} />
  </NextIntlClientProvider>;
}
