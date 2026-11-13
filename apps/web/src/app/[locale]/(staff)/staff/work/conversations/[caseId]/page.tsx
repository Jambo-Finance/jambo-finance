import { notFound } from 'next/navigation';
import { isUuid } from '@/lib/route-identifiers';
import { WorkspaceConversationPage } from '@/features/staff-workspace/conversations';

export default async function ConversationPage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  if (!isUuid(caseId)) notFound();
  return <WorkspaceConversationPage caseId={caseId} />;
}
