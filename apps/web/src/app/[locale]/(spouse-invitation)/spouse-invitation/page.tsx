import type { Metadata } from 'next';
import { hasLocale } from 'next-intl';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { routing } from '@/localization/routing';
import { getLocalAuthenticationOrigin } from '@/configuration/authentication-access';
import { AuthenticationHeader } from '@/features/authentication/header';
import { AuthenticationLayout } from '@/features/authentication/layout';
import { getAuthenticationMessages } from '@/features/authentication/messages';
import { requireOnboardingOrigin } from '@/features/authentication/page-origin';
import { SpouseInvitation } from '@/features/authentication/spouse-invitation';
import { readSpouseInvitationToken } from '@/features/authentication/spouse-invitation-client';
import '@/features/authentication/screens.css';

type Props = {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

async function invitationLocale(params: Props['params']) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  return locale;
}

async function getInvitationLabels(locale: typeof routing.locales[number]) {
  const { default: labels } = await import(`../../../../../message-catalogs/authentication/spouse-invitation/${locale}.json`);
  return labels;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const labels = await getInvitationLabels(await invitationLocale(params));
  return { title: labels.title, robots: { index: false, follow: false }, referrer: 'no-referrer' };
}

export default async function SpouseInvitationPage({ params, searchParams }: Props) {
  const [origin, locale, query] = await Promise.all([requireOnboardingOrigin(), invitationLocale(params), searchParams]);
  if (getLocalAuthenticationOrigin() !== origin || process.env.JAMBO_INTAKE_SPOUSE_INVITATIONS_ENABLED !== 'true') notFound();

  const token = Object.keys(query).length === 1 ? readSpouseInvitationToken(query.token) : null;
  const [labels, messages, common, navigation, theme] = await Promise.all([
    getInvitationLabels(locale), getAuthenticationMessages(locale),
    getTranslations({ locale, namespace: 'Authentication' }),
    getTranslations({ locale, namespace: 'LocaleNavigation' }),
    getTranslations({ locale, namespace: 'ThemeSwitch' }),
  ]);
  return <AuthenticationLayout header={<AuthenticationHeader locale={locale} labels={{
    home: navigation('home'), language: navigation('label'), toNight: theme('toNight'), toDay: theme('toDay'),
  }} />} introductionHeading={labels.title} introductionDescription={labels.introduction}
  skipToContentLabel={common('skipToContent')} contentLabel={labels.title}>
    <SpouseInvitation key={token ?? 'unavailable'} token={token} locale={locale} origin={origin} labels={labels} messages={messages} />
  </AuthenticationLayout>;
}
