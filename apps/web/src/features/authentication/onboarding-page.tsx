import type { Metadata } from 'next';
import { hasLocale } from 'next-intl';
import { notFound } from 'next/navigation';
import { getLocalAuthenticationOrigin } from '@/configuration/local-authentication';
import { routing, type Locale } from '@/localization/routing';
import type { NativeOnboardingScreen } from './onboarding-native-contract';
import { getNativeOnboardingMessages } from './onboarding-native-messages';
import { NativeOnboardingRouteContent } from './onboarding-native-route';
import { nativeOnboardingRoutes } from './onboarding-native-routes';
import { onboardingRoutes } from './onboarding-state';

type Parameters = Promise<{ locale: Locale }>;

export async function getOnboardingMetadata(screen: NativeOnboardingScreen, params: Parameters): Promise<Metadata> {
  if (!getLocalAuthenticationOrigin()) notFound();
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const messages = await getNativeOnboardingMessages(locale);
  const { title, description, imageAlt } = messages.pages[screen].Metadata;
  const localizedPagePath = `/${locale}${nativeOnboardingRoutes[screen]}`;
  const socialPreviewImage = Object.hasOwn(onboardingRoutes, screen) ? {
    url: `/images/authentication/social-previews/${screen}${locale === 'sw' ? '.sw' : ''}.png`,
    width: 1200,
    height: 630,
    type: 'image/png',
    alt: imageAlt,
  } : undefined;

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
      ...(socialPreviewImage ? { images: [socialPreviewImage] } : {}),
    },
    twitter: {
      card: socialPreviewImage ? 'summary_large_image' : 'summary',
      title,
      description,
      ...(socialPreviewImage ? { images: [socialPreviewImage] } : {}),
    },
  };
}

export async function renderOnboardingPage(params: Parameters, searchParams?: Promise<{ error?: string | string[] }>) {
  if (!getLocalAuthenticationOrigin()) notFound();
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const messages = await getNativeOnboardingMessages(locale);
  const error = (await searchParams)?.error;
  const verificationReturnError = error === undefined ? undefined : error === 'TOKEN_EXPIRED' ? 'expiredLink' : 'invalidLink';
  return <NativeOnboardingRouteContent locale={locale} messages={messages} verificationReturnError={verificationReturnError} />;
}
