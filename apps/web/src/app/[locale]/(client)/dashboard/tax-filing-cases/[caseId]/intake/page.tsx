import { notFound } from 'next/navigation';
import { CaseIntakeContent, NormalIntakeMockProvider } from '@/features/client-account/case-intake-content';
import { clientIntakePageMetadata } from '@/features/client-account/page-settings';
import { isUuidV4 } from '@/lib/route-identifiers';
import { getIntakeMockConfiguration } from '@/server/tax-filing-cases/intake-mock-runtime';

export const generateMetadata = clientIntakePageMetadata;

export default async function CaseIntakePage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  if (!isUuidV4(caseId)) notFound();
  const mock = getIntakeMockConfiguration();
  return <NormalIntakeMockProvider enabled={Boolean(mock?.caseIds.includes(caseId))}>
    <CaseIntakeContent caseId={caseId} />
  </NormalIntakeMockProvider>;
}
