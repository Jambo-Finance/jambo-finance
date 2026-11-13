"use client";

import type { Locale } from "@/localization/routing";

export function BackButton({ locale, label }: { locale: Locale; label: string }) {
  return (
    <button type="button" className="error-secondary-action" onClick={() => {
      // Back may leave the site. The explicit homepage link stays available.
      if (window.history.length > 1) window.history.back();
      else window.location.replace(`/${locale}`);
    }}>
      {label}
    </button>
  );
}
