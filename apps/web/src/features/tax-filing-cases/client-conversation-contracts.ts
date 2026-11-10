import type { EmailDeliveryState } from './email-delivery';

export type ClientConversationBinding = Readonly<{ userId: string; sessionId: string; generation: string }>;
export type ClientConversationMessage = Readonly<{
  id: string; number: string; authorUserId: string; authorName: string | null; body: string; createdAt: string;
  emailDelivery?: EmailDeliveryState;
}>;
export type ClientConversationWorkspace = Readonly<{
  taxFilingCase: Readonly<{ id: string; taxYear: number; workflowState: string; revision: number }>;
  membershipRevision: number;
  messages: readonly ClientConversationMessage[];
  nextAfter: string | null;
}>;
type ExpectedViewer = Readonly<{ expectedViewerUserId: string; expectedViewerSessionId: string }>;
export type ClientConversationRead = ExpectedViewer & Readonly<{ taxFilingCaseId: string; after?: string; limit?: number }>;
export type ClientConversationReply = ExpectedViewer & Readonly<{
  taxFilingCaseId: string; membershipRevision: number; clientRequestId: string; body: string;
}>;
export type ClientConversationResponse = Readonly<{
  viewerUserId: string; viewerSessionId: string; workspace: ClientConversationWorkspace;
}>;
export type ClientConversationReplyResponse = Readonly<{
  viewerUserId: string; viewerSessionId: string; message: ClientConversationMessage;
}>;
export type ClientConversationPort = Readonly<{
  read(input: ClientConversationRead, signal: AbortSignal): Promise<ClientConversationResponse>;
  reply(input: ClientConversationReply, signal: AbortSignal): Promise<ClientConversationReplyResponse>;
}>;
export type ClientConversationNotice = 'loadFailed' | 'accessLost' | 'sessionExpired' | 'replySaved'
  | 'replyUnconfirmed' | 'replyRejected' | 'changed' | 'moreFailed' | 'invalidReply';
export type ClientConversationState = Readonly<{
  phase: 'idle' | 'loading' | 'ready' | 'concealed' | 'unavailable' | 'error';
  taxFilingCaseId: string | null; binding: ClientConversationBinding | null;
  workspace: ClientConversationWorkspace | null; draft: string;
  sending: boolean; uncertain: boolean; loadingMore: boolean; notice: ClientConversationNotice | null;
}>;
