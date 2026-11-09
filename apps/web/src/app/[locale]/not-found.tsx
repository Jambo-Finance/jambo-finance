import type { Metadata } from "next";
import { hasLocale } from "next-intl";
import { getLocale } from "next-intl/server";
import { NotFoundContent } from "@/components/error-pages/not-found-content";
import { getNotFoundMetadata } from "@/components/error-pages/error-metadata";
import { routing } from "@/localization/routing";

export async function generateMetadata({ params }: LayoutProps<"/[locale]">): Promise<Metadata> {
  const { locale } = await params;
  return getNotFoundMetadata(hasLocale(routing.locales, locale) ? locale : routing.defaultLocale);
}

export default async function LocalizedNotFound() {
  const locale = await getLocale();
  return <NotFoundContent locale={locale === "sw" ? "sw" : "en"} />;
}
