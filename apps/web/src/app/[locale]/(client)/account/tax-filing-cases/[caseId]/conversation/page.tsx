import { hasLocale } from 'next-intl';
import { notFound, redirect } from 'next/navigation';
import { clientCaseConversationPath } from '@/features/tax-filing-cases/client-routes';
import { isUuidV4 } from '@/lib/route-identifiers';
import { routing } from '@/localization/routing';

export default async function LegacyConversationPage({ params }: { params: Promise<{ locale: string; caseId: string }> }) {
  const { locale, caseId } = await params;
  if (!hasLocale(routing.locales, locale) || !isUuidV4(caseId)) notFound();
  redirect(`/${locale}${clientCaseConversationPath(caseId)}`);
}
