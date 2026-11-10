import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { hasLocale } from 'next-intl';
import { routing } from '@/localization/routing';
import { generalSupportLabels } from '@/features/general-support/labels';
import { CustomerGeneralSupportPage } from '@/features/general-support/pages';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  return { ...generalSupportLabels[locale].Metadata, robots: { index: false, follow: false } };
}

export default function SupportPage() { return <CustomerGeneralSupportPage />; }
