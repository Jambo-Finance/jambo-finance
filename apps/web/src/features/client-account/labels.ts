import overviewEn from '../../../message-catalogs/account/overview/en.json';
import overviewSw from '../../../message-catalogs/account/overview/sw.json';
import intakeEn from '../../../message-catalogs/account/intake/en.json';
import intakeSw from '../../../message-catalogs/account/intake/sw.json';

export type ClientAccountLabels = typeof overviewEn;
export type IntakeLabels = typeof intakeEn;
export const clientAccountLabels = { en: overviewEn, sw: overviewSw } satisfies Record<'en' | 'sw', ClientAccountLabels>;
export const intakeLabels = { en: intakeEn, sw: intakeSw } satisfies Record<'en' | 'sw', IntakeLabels>;
