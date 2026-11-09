import "server-only";

import type { Locale } from "@/localization/routing";

const catalogs = {
  en: () => import("../../../../../message-catalogs/blog/en.json").then(module => module.default),
  sw: () => import("../../../../../message-catalogs/blog/sw.json").then(module => module.default),
};

export function getBlogMessages(locale: Locale) {
  return catalogs[locale]();
}
