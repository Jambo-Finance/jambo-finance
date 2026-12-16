import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { getAuthenticationOrigin, isAuthenticationRequest } from '@/configuration/authentication-access';
import { isUuidV4 } from '@/lib/route-identifiers';
import { WorkspaceIntakeSubmissionsPage } from '@/features/staff-workspace/intake-submissions';
import { isLocalPreparationPilotEnabled } from '@/server/tax-filing-cases/preparation-pilot';

export default async function StaffIntakeSubmissionPage({ params, searchParams }: {
  params: Promise<{ caseId: string }>;
  searchParams: Promise<{ submissionId?: string | string[] }>;
}) {
  const [{ caseId }, query] = await Promise.all([params, searchParams]);
  const submissionId = query.submissionId;
  if (!isUuidV4(caseId) || submissionId !== undefined && (typeof submissionId !== 'string' || !isUuidV4(submissionId))) notFound();
  let preparedReturnEnabled = false;
  let practiceFilingEnabled = false;
  let manualFilingEnabled = false;
  const pilot = isLocalPreparationPilotEnabled();
  if (submissionId && (pilot || caseId === process.env.JAMBO_LOCAL_REVIEWED_RETURN_CAPTURE_CASE_ID || process.env.JAMBO_REVIEWED_RETURN_DEPLOYMENT)) {
    const { getReviewedReturnRuntime } = await import('@/server/tax-filing-cases/reviewed-return-handler');
    const origin = pilot ? undefined : getAuthenticationOrigin();
    const runtime = pilot || origin && isAuthenticationRequest(new Request(origin, { headers: await headers() }))
      ? await getReviewedReturnRuntime(origin) : undefined;
    preparedReturnEnabled = Boolean(runtime?.policy.deployment
      || runtime?.policy.practiceCases.some(practice => practice.taxFilingCaseId === caseId));
    practiceFilingEnabled = preparedReturnEnabled && runtime?.policy.filingPracticeEnabled === true;
    manualFilingEnabled = runtime?.staffOperations?.manualFiling?.caseId === caseId;
  }
  return <WorkspaceIntakeSubmissionsPage caseId={caseId} submissionId={submissionId}
    preparedReturnEnabled={preparedReturnEnabled} practiceFilingEnabled={practiceFilingEnabled} manualFilingEnabled={manualFilingEnabled} />;
}
