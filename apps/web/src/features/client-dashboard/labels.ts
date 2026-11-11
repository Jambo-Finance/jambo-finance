import en from '../../../message-catalogs/dashboard/en.json';
import sw from '../../../message-catalogs/dashboard/sw.json';

export type DashboardLabels = typeof en;

export const dashboardLabels = { en, sw } satisfies Record<'en' | 'sw', DashboardLabels>;
