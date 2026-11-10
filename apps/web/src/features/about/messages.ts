import "server-only";

import type { Locale } from "@/localization/routing";

const catalogs = {
  en: () => import("../../../message-catalogs/about/en.json").then(module => module.default),
  sw: () => import("../../../message-catalogs/about/sw.json").then(module => module.default),
};

export function getAboutMessages(locale: Locale) {
  return catalogs[locale]();
}

export type AboutMessages = Awaited<ReturnType<typeof getAboutMessages>>;
