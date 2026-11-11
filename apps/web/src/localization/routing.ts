import { defineRouting } from "next-intl/routing";

export const localeCookieName = "JAMBO_FINANCE_LOCALE";

export const routing = defineRouting({
  locales: ["en", "sw"],
  defaultLocale: "en",
  localePrefix: "always",
  // Explicit URL prefixes select the language; unprefixed links start in English.
  localeDetection: false,
  localeCookie: {
    name: localeCookieName,
    path: "/",
    sameSite: "lax",
    maxAge: 60 * 60 * 24 * 180,
  },
});

export type Locale = (typeof routing.locales)[number];
