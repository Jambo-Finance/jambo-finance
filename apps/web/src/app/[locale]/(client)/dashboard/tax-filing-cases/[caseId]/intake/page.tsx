import { notFound } from 'next/navigation';
import { CaseIntakeContent, NormalIntakeMockProvider } from '@/features/client-account/case-intake-content';
import { clientCaseIntakePageMetadata } from '@/features/client-account/page-settings';
import { isUuidV4 } from '@/lib/route-identifiers';
import { getIntakeMockConfiguration } from '@/server/tax-filing-cases/intake-mock-runtime';
import { configuredSpouseIntakeCaseIds } from '@/server/tax-filing-cases/intake-spouse-configuration';

export const generateMetadata = clientCaseIntakePageMetadata;

export default async function CaseIntakePage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  if (!isUuidV4(caseId)) notFound();
  const mock = getIntakeMockConfiguration();
  const spouseCaseIds = configuredSpouseIntakeCaseIds(process.env, mock?.caseIds ?? []);
  return <NormalIntakeMockProvider enabled={Boolean(mock?.caseIds.includes(caseId))} spouseCaseIds={spouseCaseIds}>
    <CaseIntakeContent caseId={caseId} spouseEnabled={spouseCaseIds.includes(caseId)} />
  </NormalIntakeMockProvider>;
}
