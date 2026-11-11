import { hasLocale } from 'next-intl';
import { notFound, redirect } from 'next/navigation';
import { defaultAuthenticationContinuation, readAuthenticationContinuation } from '@/features/authentication/continuation';
import { routing } from '@/localization/routing';

type PageProps = {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

// Retain old bookmarks as a redirect; the destination rechecks account access.
export default async function SetupCompletePage({ params, searchParams }: PageProps) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const values = await searchParams;
  const continuation = readAuthenticationContinuation({ getAll(key) {
    const value = values[key];
    return typeof value === 'string' ? [value] : value ?? [];
  } });
  redirect(`/${locale}${continuation ?? defaultAuthenticationContinuation}`);
}
