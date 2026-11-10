import type { Metadata } from 'next';
import { ClientIntakePage } from '@/features/client-account/intake-page';
import { clientAccountPageSettings } from '@/features/client-account/page-settings';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { intakeLabels } = await clientAccountPageSettings(params);
  return { ...intakeLabels.Metadata, robots: { index: false, follow: false } };
}

export default function IntakePage() { return <ClientIntakePage />; }
