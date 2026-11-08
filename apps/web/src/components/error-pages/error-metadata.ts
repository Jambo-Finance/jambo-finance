import type { Metadata } from "next";
import type { Locale } from "@/localization/routing";
import { getErrorMessages } from "./error-messages";

export function getNotFoundMetadata(locale: Locale): Metadata {
  return {
    ...getErrorMessages(locale).NotFound.Metadata,
    robots: { index: false, follow: false },
    openGraph: null,
    twitter: null,
  };
}
