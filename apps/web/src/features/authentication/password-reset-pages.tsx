import 'server-only';

import type { Metadata } from 'next';
import { hasLocale, type AbstractIntlMessages } from 'next-intl';
import { notFound } from 'next/navigation';
import { routing, type Locale } from '@/localization/routing';
import { requireOnboardingOrigin } from './page-origin';
import { PasswordResetContent } from './password-reset';
import { passwordResetRoutes, readPasswordResetToken, type PasswordResetPage, type PasswordResetParameters } from './password-reset-state';

type Parameters = Promise<{ locale: Locale }>;
type PasswordResetCatalog = AbstractIntlMessages & {
  Metadata: { title: string; description: string };
  introduction: { heading: string; description: string };
};

async function pageMessages(page: PasswordResetPage, locale: Locale): Promise<PasswordResetCatalog> {
  return (await import(`../../../message-catalogs/authentication/${page}/${locale}.json`)).default;
}

export async function getPasswordResetMessages(page: PasswordResetPage, locale: Locale) {
  const [messages, shared] = await Promise.all([
    pageMessages(page, locale), import(`../../../message-catalogs/authentication/shared/${locale}.json`),
  ]);
  return { page: messages, common: shared.default.Onboarding as AbstractIntlMessages };
}

export async function getPasswordResetIntroductions(locale: Locale) {
  const [request, reset] = await Promise.all([
    pageMessages('forgot-password', locale), pageMessages('reset-password', locale),
  ]);
  return { 'forgot-password': request.introduction, 'reset-password': reset.introduction };
}

export async function getPasswordResetMetadata(page: PasswordResetPage, params: Parameters): Promise<Metadata> {
  await requireOnboardingOrigin();
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const { title, description } = (await pageMessages(page, locale)).Metadata;
  return {
    title, description,
    referrer: 'no-referrer',
    robots: { index: false, follow: false },
    openGraph: {
      type: 'website', siteName: 'Jambo Finance', url: `/${locale}${passwordResetRoutes[page]}`,
      title, description, locale: locale === 'sw' ? 'sw_TZ' : 'en_US',
      alternateLocale: [locale === 'sw' ? 'en_US' : 'sw_TZ'],
    },
    twitter: { card: 'summary', title, description },
  };
}

export async function renderPasswordResetPage(page: PasswordResetPage, params: Parameters,
  searchParams?: Promise<PasswordResetParameters>) {
  const origin = await requireOnboardingOrigin();
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const messages = await getPasswordResetMessages(page, locale);
  const token = page === 'reset-password' ? readPasswordResetToken(await searchParams ?? {}) : null;
  return <PasswordResetContent page={page} origin={origin} locale={locale} token={token}
    messages={messages} />;
}
