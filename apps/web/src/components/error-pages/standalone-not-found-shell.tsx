"use client";

import type { ReactNode } from "react";
import { NextIntlClientProvider } from "next-intl";
import { ThemeProvider } from "@/components/theme/theme-provider";
import type { Locale } from "@/localization/routing";
import PublicErrorChrome from "./public-error-chrome";

export function StandaloneNotFoundShell({ children, locale }: { children: ReactNode; locale: Locale }) {
  // Use next-intl's client navigation within this independent document.
  return (
    <ThemeProvider>
      <NextIntlClientProvider locale={locale} messages={null}>
        <div className="public-page public-error-page" data-error-kind="not-found">
          <div className="error-header-wrap">
            <PublicErrorChrome locale={locale} slot="header" />
          </div>
          {children}
          <PublicErrorChrome locale={locale} slot="footer" />
        </div>
      </NextIntlClientProvider>
    </ThemeProvider>
  );
}
