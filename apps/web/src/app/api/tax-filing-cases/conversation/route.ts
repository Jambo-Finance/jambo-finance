import { closeClientCaseConversationRequest, handleClientCaseConversationRequest } from '@/server/tax-filing-cases/client-conversation-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export { handleClientCaseConversationRequest as POST };
export { closeClientCaseConversationRequest as GET, closeClientCaseConversationRequest as HEAD,
  closeClientCaseConversationRequest as OPTIONS, closeClientCaseConversationRequest as PUT,
  closeClientCaseConversationRequest as PATCH, closeClientCaseConversationRequest as DELETE };
