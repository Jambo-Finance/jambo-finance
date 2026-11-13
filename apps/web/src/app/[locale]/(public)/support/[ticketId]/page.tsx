import type { Metadata } from 'next';
import { hasLocale } from 'next-intl';
import { notFound } from 'next/navigation';
import { routing } from '@/localization/routing';
import { getPublicLabels } from '@/components/public/labels';
import { isUuidV4 } from '@/lib/route-identifiers';
import { GuestSupportPage } from '@/features/general-support/guest-pages';
import { guestSupportLabels } from '@/features/general-support/guest-labels';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const { title, description } = guestSupportLabels[locale].Metadata;
  return { title, description, robots: { index: false, follow: false },
    openGraph: { title, description }, twitter: { card: 'summary', title, description } };
}

export default async function SupportTicketPage({ params }: { params: Promise<{ locale: string; ticketId: string }> }) {
  const { locale, ticketId } = await params;
  if (!hasLocale(routing.locales, locale) || !isUuidV4(ticketId)) notFound();
  return <GuestSupportPage locale={locale} ticketId={ticketId.toLowerCase()} publicLabels={getPublicLabels(locale)} />;
}
