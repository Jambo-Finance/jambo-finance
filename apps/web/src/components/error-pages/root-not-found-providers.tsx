"use client";

import type { ReactNode } from "react";
import { NextIntlClientProvider } from "next-intl";
import { ThemeProvider } from "@/components/theme/theme-provider";

export function RootNotFoundProviders({ children }: { children: ReactNode }) {
  // The client entry avoids implicit server request-config inheritance on a
  // nonlocalized URL. This is a new healthy tree, never the root-crash fallback.
  return <ThemeProvider>
    <NextIntlClientProvider locale="en" messages={null}>{children}</NextIntlClientProvider>
  </ThemeProvider>;
}
