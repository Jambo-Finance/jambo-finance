import english from "../../../message-catalogs/error-pages/en.json";
import swahili from "../../../message-catalogs/error-pages/sw.json";
import type { Locale } from "@/localization/routing";

export function getErrorMessages(locale: Locale) {
  return locale === "sw" ? swahili : english;
}
