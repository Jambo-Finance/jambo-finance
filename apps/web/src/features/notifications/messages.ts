import 'server-only';

import type { Locale } from '@/localization/routing';

export type NotificationMessages = Readonly<{
  dismissLabel: string;
  viewportLabel: string;
  sessionEnded: Readonly<{ title: string; body: string }>;
}>;

/** A small selected-locale dictionary, separate from global/page catalogs. */
export async function getNotificationMessages(locale: Locale): Promise<NotificationMessages> {
  return (await import(`../../../message-catalogs/notifications/${locale}.json`)).default;
}
