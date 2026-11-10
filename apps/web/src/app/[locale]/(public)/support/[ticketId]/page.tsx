import type { Metadata } from 'next';
import { hasLocale } from 'next-intl';
import { notFound } from 'next/navigation';
import { routing } from '@/localization/routing';
import { getPublicLabels } from '@/components/public/labels';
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
  if (!hasLocale(routing.locales, locale) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(ticketId)) notFound();
  return <GuestSupportPage locale={locale} ticketId={ticketId.toLowerCase()} publicLabels={getPublicLabels(locale)} />;
}
