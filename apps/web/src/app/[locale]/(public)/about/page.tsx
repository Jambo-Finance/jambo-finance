import type { Metadata } from "next";
import { hasLocale } from "next-intl";
import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";
import { getPublicPageAlternates } from "@/components/public/page-alternates";
import { AboutPage } from "@/features/about/page";
import { getAboutMessages } from "@/features/about/messages";
import { getPublicMeetingLocation } from "@/localization/public-meeting-location";
import { routing } from "@/localization/routing";

type AboutRouteProps = PageProps<"/[locale]/about">;

async function getPageContent(params: AboutRouteProps["params"]) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  return { locale, messages: await getAboutMessages(locale) };
}

export async function generateMetadata({ params }: AboutRouteProps): Promise<Metadata> {
  const { locale, messages } = await getPageContent(params);
  const { title, description } = messages.Metadata;
  const alternates = getPublicPageAlternates(locale, "about");
  const t = await getTranslations({ locale, namespace: "Metadata" });
  const image = {
    url: locale === "sw" ? "/images/homepage-social-preview.sw.png" : "/images/homepage-social-preview.png",
    width: 1200,
    height: 630,
    type: "image/png",
    alt: t("socialImageAlt"),
  };

  return {
    title,
    description,
    alternates,
    openGraph: { type: "website", siteName: "Jambo Finance", url: alternates.canonical, title, description, images: [image] },
    twitter: { card: "summary_large_image", title, description, images: [image] },
  };
}

export default async function AboutRoute({ params }: AboutRouteProps) {
  const { locale, messages } = await getPageContent(params);
  return <AboutPage locale={locale} messages={messages} location={getPublicMeetingLocation(locale)} />;
}
