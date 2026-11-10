import en from '../../../message-catalogs/staff-workspace/en.json';
import sw from '../../../message-catalogs/staff-workspace/sw.json';
import type { Locale } from '@/localization/routing';

export type WorkspaceLabels = typeof en;
export const workspaceLabels = { en, sw } satisfies Record<Locale, WorkspaceLabels>;
