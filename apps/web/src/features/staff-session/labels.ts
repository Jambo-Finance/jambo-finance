import en from '../../../message-catalogs/staff-session/en.json';
import sw from '../../../message-catalogs/staff-session/sw.json';

export type StaffSessionLabels = typeof en;
// Explicit feature catalogs; no global message-provider or Auth-catalog edits.
export const staffSessionLabels = { en, sw } satisfies Record<'en' | 'sw', StaffSessionLabels>;
