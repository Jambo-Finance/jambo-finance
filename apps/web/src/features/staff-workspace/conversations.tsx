'use client';

import { useEffect } from 'react';
import { CaseConversationList } from '@/features/tax-filing-cases/conversation-list';
import { CaseConversationWorkspace } from '@/features/tax-filing-cases/conversation-workspace';
import { conversationListLabels } from '@/features/tax-filing-cases/list-labels';
import { conversationLabels } from '@/features/tax-filing-cases/conversation-labels';
import { Link, useRouter } from '@/localization/navigation';
import { useWorkspace } from './context';

export function WorkspaceConversationsPage() {
  const { controller, locale, labels, state } = useWorkspace();
  const router = useRouter();
  if (!state.admission?.capabilities.caseConversations) return <p role='alert'>{labels.admission.unavailableBody}</p>;
  return <><header className='workspace-heading'><div><p>{labels.nav.work}</p><h1>{labels.nav.caseConversations}</h1></div></header>
    <CaseConversationList controller={controller.conversations} labels={conversationListLabels[locale]}
      workflowStates={conversationLabels[locale].workflowStates} unknownStatus={conversationLabels[locale].unknownStatus}
      onSelect={id => router.push(`/staff/work/conversations/${encodeURIComponent(id)}`)} /></>;
}

export function WorkspaceConversationPage({ caseId }: { caseId: string }) {
  const { controller, locale, labels, state } = useWorkspace();
  useEffect(() => {
    if (state.admission?.capabilities.caseConversations) void controller.selectConversation(caseId);
    return () => controller.conversation.conceal();
  }, [caseId, controller, state.epoch, state.admission?.capabilities.caseConversations]);
  if (!state.admission?.capabilities.caseConversations) return <p role='alert'>{labels.admission.unavailableBody}</p>;
  return <><Link href='/staff/work/conversations' className='workspace-link'>{labels.common.back}</Link>
    <CaseConversationWorkspace controller={controller.conversation} labels={conversationLabels[locale]} locale={locale} /></>;
}
