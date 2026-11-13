import type { Metadata, Viewport } from 'next';
import { notFound } from 'next/navigation';
import { hasLocale } from 'next-intl';
import { routing } from '@/localization/routing';
import { isUuidV4 } from '@/lib/route-identifiers';
import { ClientConversationPage } from '@/features/tax-filing-cases/client-conversation';
import { clientConversationLabels } from '@/features/tax-filing-cases/client-conversation-labels';

export const viewport: Viewport = { interactiveWidget: 'resizes-content' };

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const copy = clientConversationLabels[locale].Metadata;
  return { ...copy, robots: { index: false, follow: false }, openGraph: copy, twitter: copy };
}

export default async function ConversationPage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  if (!isUuidV4(caseId)) notFound();
  return <ClientConversationPage taxFilingCaseId={caseId.toLowerCase()} />;
}
