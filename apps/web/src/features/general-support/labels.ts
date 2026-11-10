import en from '../../../message-catalogs/general-support/en.json';
import sw from '../../../message-catalogs/general-support/sw.json';

export type GeneralSupportLabels = typeof en;
// New Swahili copy remains a draft pending qualified/native review.
export const generalSupportLabels = { en, sw } satisfies Record<'en' | 'sw', GeneralSupportLabels>;
