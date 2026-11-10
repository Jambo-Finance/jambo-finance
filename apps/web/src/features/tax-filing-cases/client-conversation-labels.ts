import en from '../../../message-catalogs/tax-filing-cases/client-conversation/en.json';
import sw from '../../../message-catalogs/tax-filing-cases/client-conversation/sw.json';

export type ClientConversationLabels = typeof en;
/** Swahili is an authored draft pending qualified/native review. */
export const clientConversationLabels = { en, sw } satisfies Record<'en' | 'sw', ClientConversationLabels>;
