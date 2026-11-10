import 'server-only';

import { hasLocale } from 'next-intl';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { routing } from '@/localization/routing';
import { workspaceLabels } from './labels';

export async function workspacePageSettings(params: Promise<{ locale: string }>) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const [navigation, theme] = await Promise.all([
    getTranslations({ locale, namespace: 'LocaleNavigation' }),
    getTranslations({ locale, namespace: 'ThemeSwitch' }),
  ]);
  return { locale, labels: workspaceLabels[locale], navigationLabels: {
    home: navigation('home'), language: navigation('label'), toNight: theme('toNight'), toDay: theme('toDay'),
  } };
}
