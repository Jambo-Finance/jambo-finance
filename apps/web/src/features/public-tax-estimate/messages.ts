import "server-only";

import english from "../../../message-catalogs/public-tax-estimate/en.json";
import swahili from "../../../message-catalogs/public-tax-estimate/sw.json";
import type { Locale } from "@/localization/routing";

export type PublicTaxEstimateMessages = typeof english;
const messages = { en: english, sw: swahili } satisfies Record<Locale, PublicTaxEstimateMessages>;

export function getPublicTaxEstimateMessages(locale: Locale): PublicTaxEstimateMessages {
  return messages[locale];
}
