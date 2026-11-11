import type { Metadata } from 'next';
import { hasLocale } from 'next-intl';
import { notFound } from 'next/navigation';
import { ClientDashboard } from '@/features/client-dashboard/dashboard';
import { dashboardLabels } from '@/features/client-dashboard/labels';
import { routing } from '@/localization/routing';

export async function generateMetadata({ params }: PageProps<'/[locale]/dashboard'>): Promise<Metadata> {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  return { ...dashboardLabels[locale].Metadata, robots: { index: false, follow: false } };
}

export default function DashboardPage() {
  return <ClientDashboard />;
}
