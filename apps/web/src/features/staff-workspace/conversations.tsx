'use client';

import { ArrowLeft } from 'lucide-react';
import { CaseConversationInbox } from '@/features/tax-filing-cases/conversation-inbox';
import { conversationListLabels } from '@/features/tax-filing-cases/list-labels';
import { conversationLabels } from '@/features/tax-filing-cases/conversation-labels';
import { Link, useRouter } from '@/localization/navigation';
import { useWorkspace } from './context';

function WorkspaceConversationInbox({ caseId }: { caseId?: string }) {
  const { controller, locale, labels, state } = useWorkspace();
  const router = useRouter();
  if (!state.admission?.capabilities.caseConversations) return <p role='alert'>{labels.admission.unavailableBody}</p>;
  return <CaseConversationInbox conversations={controller.conversations} conversation={controller.conversation}
    labels={conversationLabels[locale]} listLabels={conversationListLabels[locale]} locale={locale}
    selectedId={caseId} active={state.phase === 'active' && state.reauthenticationKey === null}
    viewerUserId={state.admission.viewer.userId} admissionEpoch={state.epoch}
    onLoadList={controller.loadConversations}
    onOpen={controller.selectConversation}
    onSelect={id => router.push(`/staff/work/conversations/${encodeURIComponent(id)}`)}
    backNavigation={blocked => <Link href='/staff/work/conversations' className='conversation-inbox-back'
      aria-label={conversationLabels[locale].phoneActions.backToConversations}
      aria-disabled={blocked || undefined} onClick={event => { if (blocked) event.preventDefault(); }}>
      <ArrowLeft aria-hidden='true' className='conversation-inbox-back-icon' size={18} />
      <span>{labels.common.back}</span>
    </Link>} />;
}

export function WorkspaceConversationsPage() {
  return <WorkspaceConversationInbox />;
}

export function WorkspaceConversationPage({ caseId }: { caseId: string }) {
  return <WorkspaceConversationInbox caseId={caseId} />;
}
