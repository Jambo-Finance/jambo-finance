import en from '../../../message-catalogs/client-identity/en.json';
import sw from '../../../message-catalogs/client-identity/sw.json';

export type ClientIdentityLabels = typeof en;
export const clientIdentityLabels = { en, sw } satisfies Record<'en' | 'sw', ClientIdentityLabels>;
