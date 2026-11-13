import { notFound } from 'next/navigation';
import { ClientIntakePage } from '@/features/client-account/intake-page';
import { clientIntakePageMetadata } from '@/features/client-account/page-settings';
import { isUuidV4 } from '@/lib/route-identifiers';

export const generateMetadata = clientIntakePageMetadata;

export default async function CaseIntakePage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  if (!isUuidV4(caseId)) notFound();
  return <ClientIntakePage />;
}
