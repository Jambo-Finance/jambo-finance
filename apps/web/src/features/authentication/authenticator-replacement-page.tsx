import 'server-only';

import type { Metadata } from 'next';
import { hasLocale } from 'next-intl';
import { notFound } from 'next/navigation';
import { routing, type Locale } from '@/localization/routing';
import { AuthenticatorReplacement } from './authenticator-replacement';
import { getAuthenticationMessages } from './messages';
import { requireOnboardingOrigin } from './page-origin';

type Parameters = Promise<{ locale: string }>;

async function replacementMessages(locale: Locale) {
  return (await import(`../../../message-catalogs/authentication/replace-authenticator/${locale}.json`)).default;
}

export async function getAuthenticatorReplacementIntroduction(locale: Locale) {
  return (await replacementMessages(locale)).introduction;
}

export async function getAuthenticatorReplacementMetadata(params: Parameters): Promise<Metadata> {
  await requireOnboardingOrigin();
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const { title, description } = (await replacementMessages(locale)).Metadata;
  return { title, description, referrer: 'no-referrer', robots: { index: false, follow: false } };
}

export async function renderAuthenticatorReplacementPage(params: Parameters) {
  const origin = await requireOnboardingOrigin();
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const [page, messages] = await Promise.all([replacementMessages(locale), getAuthenticationMessages(locale)]);
  return <AuthenticatorReplacement origin={origin} locale={locale} page={page} messages={messages} />;
}
