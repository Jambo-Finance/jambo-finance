import type { Metadata } from "next";
import { hasLocale } from "next-intl";
import { getLocale } from "next-intl/server";
import { PublicErrorPage } from "@/components/error-pages/public-error-page";
import { getNotFoundMetadata } from "@/components/error-pages/error-metadata";
import { routing } from "@/localization/routing";

export async function generateMetadata({ params }: LayoutProps<"/[locale]">): Promise<Metadata> {
  const { locale } = await params;
  return getNotFoundMetadata(hasLocale(routing.locales, locale) ? locale : routing.defaultLocale);
}

export default async function LocalizedNotFound() {
  const locale = await getLocale();
  return <PublicErrorPage locale={locale === "sw" ? "sw" : "en"} kind="not-found" />;
}
