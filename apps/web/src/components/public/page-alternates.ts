import type { Locale } from "@/localization/routing";
import type { PublicPageName } from "./navigation-links";

export const publicSiteOrigin = "https://jambofinance.com";

export function getPublicPageAlternates(locale: Locale, page: PublicPageName | `blog/${string}`) {
  return {
    canonical: `/${locale}/${page}`,
    languages: { en: `/en/${page}`, "sw-TZ": `/sw/${page}` },
  };
}
