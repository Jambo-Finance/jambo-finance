import { notFound } from 'next/navigation';
import { CaseIntakeContent, NormalIntakeMockProvider } from '@/features/client-account/case-intake-content';
import { clientCaseIntakePageMetadata } from '@/features/client-account/page-settings';
import { isUuidV4 } from '@/lib/route-identifiers';
import { getIntakeMockConfiguration } from '@/server/tax-filing-cases/intake-mock-runtime';
import { configuredSpouseIntakeCaseIds } from '@/server/tax-filing-cases/intake-spouse-configuration';

import { readHostedSpouseTarget } from '@/configuration/customer-release';
import { getAuthenticationOrigin } from '@/configuration/authentication-access';

export const generateMetadata = clientCaseIntakePageMetadata;

export default async function CaseIntakePage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  if (!isUuidV4(caseId)) notFound();
  const mock = getIntakeMockConfiguration();
  const spouseCaseIds = configuredSpouseIntakeCaseIds(process.env, mock?.caseIds ?? []);
  const hosted = process.env.JAMBO_DEVELOPMENT_UPLOAD_TARGET !== undefined
    && readHostedSpouseTarget(getAuthenticationOrigin())?.taxFilingCaseId === caseId;
  return <NormalIntakeMockProvider enabled={Boolean(mock?.caseIds.includes(caseId))} spouseCaseIds={spouseCaseIds}>
    <CaseIntakeContent caseId={caseId} spouseEnabled={hosted || spouseCaseIds.includes(caseId)} developmentSpouseInvitation={hosted} />
  </NormalIntakeMockProvider>;
}
