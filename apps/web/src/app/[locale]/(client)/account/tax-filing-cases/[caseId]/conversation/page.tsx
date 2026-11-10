import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { hasLocale } from 'next-intl';
import { routing } from '@/localization/routing';
import { ClientConversationPage } from '@/features/tax-filing-cases/client-conversation';
import { clientConversationLabels } from '@/features/tax-filing-cases/client-conversation-labels';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const copy = clientConversationLabels[locale].Metadata;
  return { ...copy, robots: { index: false, follow: false }, openGraph: copy, twitter: copy };
}

export default async function ConversationPage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  if (caseId.length !== 36 || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(caseId)) notFound();
  return <ClientConversationPage taxFilingCaseId={caseId} />;
}
