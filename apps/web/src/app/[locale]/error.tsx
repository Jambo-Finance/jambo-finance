"use client";

import { useLocale } from "next-intl";
import { lazy, Suspense } from "react";
import { ErrorRecoveryPending } from "@/components/error-pages/error-recovery-pending";

const LocalizedErrorContent = lazy(() => import("@/components/error-pages/localized-error-content"));

export default function LocalizedError({ error, retry }: { error: unknown; retry: () => void }) {
  const locale = useLocale();
  const currentLocale = locale === "sw" ? "sw" : "en";
  return <>
    <meta name="robots" content="noindex, nofollow" />
    <Suspense fallback={<ErrorRecoveryPending locale={currentLocale} retry={retry} />}>
      <LocalizedErrorContent locale={currentLocale} error={error} retry={retry} />
    </Suspense>
  </>;
}
