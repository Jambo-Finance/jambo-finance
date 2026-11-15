import { hasLocale } from 'next-intl';
import { notFound } from 'next/navigation';
import { getSignInHelpMetadata, SignInHelpContent } from '@/features/authentication/sign-in-help-page';
import { routing } from '@/localization/routing';

type PageProps = { params: Promise<{ locale: string }> };

async function getLocale(params: PageProps['params']) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  return locale;
}

export async function generateMetadata({ params }: PageProps) {
  return getSignInHelpMetadata({ locale: await getLocale(params) });
}

export default async function GetHelpSigningInPage({ params }: PageProps) {
  return <SignInHelpContent locale={await getLocale(params)} />;
}
