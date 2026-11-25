import { notFound } from 'next/navigation';
import { isUuidV4 } from '@/lib/route-identifiers';
import { WorkspaceIntakeSubmissionsPage } from '@/features/staff-workspace/intake-submissions';

export default async function StaffIntakeSubmissionPage({ params, searchParams }: {
  params: Promise<{ caseId: string }>;
  searchParams: Promise<{ submissionId?: string | string[] }>;
}) {
  const [{ caseId }, query] = await Promise.all([params, searchParams]);
  const submissionId = query.submissionId;
  if (!isUuidV4(caseId) || submissionId !== undefined && (typeof submissionId !== 'string' || !isUuidV4(submissionId))) notFound();
  return <WorkspaceIntakeSubmissionsPage caseId={caseId} submissionId={submissionId} />;
}
