"use client";

import { useEffect, useRef } from "react";
import type { Locale } from "@/localization/routing";
import { PublicErrorPage } from "./public-error-page";

export default function LocalizedErrorContent({ locale, error, retry }: {
  locale: Locale;
  error: unknown;
  retry: () => void;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { headingRef.current?.focus(); }, [error]);
  return <PublicErrorPage locale={locale} kind="unexpected" retry={retry} headingRef={headingRef} />;
}
