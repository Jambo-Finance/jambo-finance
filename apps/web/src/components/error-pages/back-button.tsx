"use client";

import { useRouter } from "next/navigation";
import type { Locale } from "@/localization/routing";

export function BackButton({ locale, label }: { locale: Locale; label: string }) {
  const router = useRouter();
  return (
    <button type="button" className="error-secondary-action" onClick={() => {
      // Back may leave the site. The explicit homepage link stays available.
      if (window.history.length > 1) router.back();
      else router.replace(`/${locale}`);
    }}>
      {label}
    </button>
  );
}
