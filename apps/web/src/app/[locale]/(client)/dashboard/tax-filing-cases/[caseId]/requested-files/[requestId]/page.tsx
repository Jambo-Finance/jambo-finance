import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { hasLocale } from 'next-intl';
import { IntakeRequestedFiles } from '@/features/client-account/intake-requested-files';
import { intakeLabels } from '@/features/client-account/labels';
import { dashboardLabels } from '@/features/client-dashboard/labels';
import { clientRequestedFilesPath } from '@/features/tax-filing-cases/client-routes';
import { routing } from '@/localization/routing';

type PageProps = {
  params: Promise<{ locale: string; caseId: string; requestId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  const title = `${dashboardLabels[locale].caseView.fileRequest.upload} | Jambo Finance`;
  const description = intakeLabels[locale].Documents.requestedFiles.linkDescription;
  return { title, description, robots: { index: false, follow: false }, openGraph: { title, description },
    twitter: { card: 'summary', title, description } };
}

export default async function RequestedFilesPage({ params, searchParams }: PageProps) {
  const [{ locale, caseId, requestId }, query] = await Promise.all([params, searchParams]);
  if (!hasLocale(routing.locales, locale)) notFound();
  if (!clientRequestedFilesPath(caseId, requestId) || caseId !== caseId.toLowerCase() || requestId !== requestId.toLowerCase()
    || Object.keys(query).length > 0) {
    return <section className='account-sheet grid gap-4' data-intake-requested-files>
      <h1>{dashboardLabels[locale].caseView.fileRequest.upload}</h1>
      <p role='alert' className='account-status' data-tone='error'>{intakeLabels[locale].Documents.requestedFiles.unavailable}</p>
    </section>;
  }
  return <IntakeRequestedFiles taxFilingCaseId={caseId} requestId={requestId} />;
}
