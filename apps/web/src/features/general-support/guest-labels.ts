import en from '../../../message-catalogs/general-support/guest/en.json';
import sw from '../../../message-catalogs/general-support/guest/sw.json';

export type GuestSupportLabels = typeof en;
// Draft Tanzanian Swahili; source checks do not establish native approval.
export const guestSupportLabels = { en, sw } satisfies Record<'en' | 'sw', GuestSupportLabels>;
