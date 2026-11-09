import type { Metadata } from 'next';
import { hasLocale } from 'next-intl';
import { notFound } from 'next/navigation';
import { requireOnboardingOrigin } from './page-origin';
import { routing, type Locale } from '@/localization/routing';
import type { AuthenticationScreen } from './contracts';
import { getAuthenticationMessages } from './messages';
import { AuthenticationRouteContent } from './route-content';
import { authenticationRoutes } from './routes';
import { onboardingRoutes } from './setup-state';

type Parameters = Promise<{ locale: Locale }>;

export async function getOnboardingMetadata(screen: AuthenticationScreen, params: Parameters): Promise<Metadata> {
  await requireOnboardingOrigin();
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const messages = await getAuthenticationMessages(locale);
  const { title, description, imageAlt } = messages.pages[screen].Metadata;
  const localizedPagePath = `/${locale}${authenticationRoutes[screen]}`;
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
  await requireOnboardingOrigin();
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const messages = await getAuthenticationMessages(locale);
  const error = (await searchParams)?.error;
  const verificationReturnError = error === undefined ? undefined : error === 'TOKEN_EXPIRED' ? 'expiredLink' : 'invalidLink';
  return <AuthenticationRouteContent locale={locale} messages={messages} verificationReturnError={verificationReturnError} />;
}
