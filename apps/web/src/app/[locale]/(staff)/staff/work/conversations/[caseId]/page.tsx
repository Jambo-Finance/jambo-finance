import { notFound } from 'next/navigation';
import { WorkspaceConversationPage } from '@/features/staff-workspace/conversations';

export default async function ConversationPage({ params }: { params: Promise<{ caseId: string }> }) {
  const { caseId } = await params;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(caseId)) notFound();
  return <WorkspaceConversationPage caseId={caseId} />;
}
