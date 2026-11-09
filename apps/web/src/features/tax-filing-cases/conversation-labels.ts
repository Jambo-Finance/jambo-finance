import en from '../../../message-catalogs/tax-filing-cases/workspace/en.json';
import sw from '../../../message-catalogs/tax-filing-cases/workspace/sw.json';
import type { ConversationLabels } from './conversation-contracts';

// Passed explicitly to this isolated feature; no global client message-provider
// change. Swahili remains a draft awaiting qualified/native language review.
export const conversationLabels = { en, sw } satisfies Record<'en' | 'sw', ConversationLabels>;
