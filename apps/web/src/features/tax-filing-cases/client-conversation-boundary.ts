import type { ClientConversationBinding } from './client-conversation-contracts';
import type { ClientConversationController } from './client-conversation-controller';

export type ClientConversationParent = Readonly<{
  binding(): ClientConversationBinding | null;
  subscribe(listener: () => void): () => void;
  conceal(): void;
  resume(): Promise<unknown>;
  deny(): void;
}>;

/** The Account controller owns authentication. This consumer never restores a
 * hidden-tab conversation until Account has checked current server access. */
export function connectClientConversationBoundary(parent: ClientConversationParent, conversation: ClientConversationController,
  caseId: string, page: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>) {
  let stopped = false;
  function sync() {
    if (stopped) return;
    const binding = parent.binding();
    if (page.hidden || !binding) conversation.conceal();
    else void conversation.open(caseId, binding);
  }
  function visibility() {
    if (page.hidden) { parent.conceal(); conversation.conceal(); }
    else { conversation.conceal(); void parent.resume(); }
  }
  const stop = parent.subscribe(sync);
  page.addEventListener('visibilitychange', visibility);
  if (page.hidden) parent.conceal();
  // Effect replay can dispose this subscription before initial admission work.
  queueMicrotask(sync);
  return () => { stopped = true; stop(); page.removeEventListener('visibilitychange', visibility); conversation.conceal(); };
}
