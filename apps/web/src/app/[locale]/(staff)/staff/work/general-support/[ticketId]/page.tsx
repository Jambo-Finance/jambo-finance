import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { hasLocale } from 'next-intl';
import { routing } from '@/localization/routing';
import { isUuid } from '@/lib/route-identifiers';
import { staffQueue } from '@/features/general-support/contracts';
import { generalSupportLabels } from '@/features/general-support/labels';
import { StaffGeneralSupportPage } from '@/features/general-support/pages';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  return { ...generalSupportLabels[locale].Metadata, robots: { index: false, follow: false } };
}

export default async function TicketPage({ params, searchParams }: {
  params: Promise<{ ticketId: string }>; searchParams: Promise<{ queue?: string | string[] }>;
}) {
  const { ticketId } = await params;
  if (!isUuid(ticketId)) notFound();
  return <StaffGeneralSupportPage ticketId={ticketId} queue={staffQueue((await searchParams).queue)} />;
}
