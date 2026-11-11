import { defineRouting } from "next-intl/routing";

export const routing = defineRouting({
  locales: ["en", "sw"],
  defaultLocale: "en",
  localePrefix: "always",
  // Explicit URL prefixes select the language; unprefixed links start in English.
  localeDetection: false,
  localeCookie: {
    name: "JAMBO_FINANCE_LOCALE",
    path: "/",
    sameSite: "lax",
    maxAge: 60 * 60 * 24 * 180,
  },
});

export type Locale = (typeof routing.locales)[number];
