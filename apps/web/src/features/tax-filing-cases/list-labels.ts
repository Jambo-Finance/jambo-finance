import en from '../../../message-catalogs/tax-filing-cases/list/en.json';
import sw from '../../../message-catalogs/tax-filing-cases/list/sw.json';
import type { ConversationListLabels } from './list-contracts';

export const conversationListLabels = { en, sw } satisfies Record<'en' | 'sw', ConversationListLabels>;
