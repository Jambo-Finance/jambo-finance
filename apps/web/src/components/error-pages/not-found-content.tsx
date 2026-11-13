"use client";

import type { Locale } from "@/localization/routing";
import { PublicErrorPage } from "./public-error-page";

export function NotFoundContent({ locale }: { locale: Locale }) {
  return <PublicErrorPage locale={locale} kind="not-found" />;
}
