import 'server-only';

import type { Metadata } from 'next';
import { hasLocale } from 'next-intl';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { isUuidV4 } from '@/lib/route-identifiers';
import { routing } from '@/localization/routing';
import { accountSettingsLabels } from '../account-settings/labels';
import { dashboardLabels } from '../client-dashboard/labels';
import { readIntakeReceiptSelection, readReplacementSelection } from '../tax-filing-cases/client-routes';
import { clientAccountLabels, intakeLabels } from './labels';

export async function clientIntakePageMetadata({ params }: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  return { ...intakeLabels[locale].Metadata, robots: { index: false, follow: false } };
}

export async function clientCaseIntakePageMetadata({ params, searchParams }: {
  params: Promise<{ locale: string; caseId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<Metadata> {
  const { locale, caseId } = await params;
  if (!hasLocale(routing.locales, locale) || !isUuidV4(caseId)) notFound();
  const query = await searchParams;
  const selection = {
    getAll(name: string) {
      const value = query[name];
      return typeof value === 'string' ? [value] : value ?? [];
    },
    keys: () => Object.keys(query).values(),
  };
  const labels = intakeLabels[locale];
  const robots = { index: false, follow: false };
  if (readIntakeReceiptSelection(selection)?.valid) {
    return { title: `${dashboardLabels[locale].caseView.submissionReceipt} | Jambo Finance`, robots };
  }
  if (readReplacementSelection(selection)?.valid) {
    return { title: `${labels.Documents.replacementRequested} | Jambo Finance`, robots };
  }
  return { ...labels.Metadata, robots };
}

export async function clientAccountPageSettings(params: Promise<{ locale: string }>) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const [navigation, theme] = await Promise.all([
    getTranslations({ locale, namespace: 'LocaleNavigation' }),
    getTranslations({ locale, namespace: 'ThemeSwitch' }),
  ]);
  return {
    locale,
    labels: clientAccountLabels[locale],
    settingsLabels: accountSettingsLabels[locale],
    intakeLabels: intakeLabels[locale],
    navigationLabels: { home: navigation('home'), language: navigation('label'),
      toNight: theme('toNight'), toDay: theme('toDay') },
  };
}
