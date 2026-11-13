import { hasLocale } from 'next-intl';
import { notFound, redirect } from 'next/navigation';
import { clientIntakePath } from '@/features/tax-filing-cases/client-routes';
import { routing } from '@/localization/routing';

export default async function LegacyIntakePage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  redirect(`/${locale}${clientIntakePath}`);
}
