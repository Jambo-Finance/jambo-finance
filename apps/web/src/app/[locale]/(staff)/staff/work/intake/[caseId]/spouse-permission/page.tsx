import { notFound } from 'next/navigation';
import { isUuidV4 } from '@/lib/route-identifiers';
import { WorkspaceSpousePermissionPage } from '@/features/staff-workspace/intake-submissions';

export default async function StaffSpousePermissionPage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  if (!isUuidV4(caseId)) notFound();
  return <WorkspaceSpousePermissionPage caseId={caseId} />;
}
