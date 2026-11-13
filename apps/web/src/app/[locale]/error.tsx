"use client";

import { useLocale } from "next-intl";
import { useEffect, useRef } from "react";
import { PublicErrorPage } from "@/components/error-pages/public-error-page";

export default function LocalizedError({ error, retry }: { error: unknown; retry: () => void }) {
  const locale = useLocale();
  const currentLocale = locale === "sw" ? "sw" : "en";
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [error]);
  return <>
    <meta name="robots" content="noindex, nofollow" />
    <PublicErrorPage locale={currentLocale} kind="unexpected" retry={retry} headingRef={heading} />
  </>;
}
