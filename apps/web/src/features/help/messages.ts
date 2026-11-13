import "server-only";

import type { Locale } from "@/localization/routing";

const catalogs = {
  en: () => import("../../../message-catalogs/help/en.json").then(module => module.default),
  sw: () => import("../../../message-catalogs/help/sw.json").then(module => module.default),
};

export function getHelpMessages(locale: Locale) {
  return catalogs[locale]();
}

export type HelpMessages = Awaited<ReturnType<typeof getHelpMessages>>;
