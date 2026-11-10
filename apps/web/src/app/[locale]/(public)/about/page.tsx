import type { Metadata } from "next";
import { hasLocale } from "next-intl";
import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";
import { AboutPage } from "@/features/about/page";
import { getAboutMessages } from "@/features/about/messages";
import { routing } from "@/localization/routing";

type AboutRouteProps = { params: Promise<{ locale: string }> };

async function getPageContent(params: AboutRouteProps["params"]) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  return { locale, messages: await getAboutMessages(locale) };
}

export async function generateMetadata({ params }: AboutRouteProps): Promise<Metadata> {
  const { locale, messages } = await getPageContent(params);
  const { title, description } = messages.Metadata;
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
    alternates: {
      canonical: `/${locale}/about`,
      languages: { en: "/en/about", "sw-TZ": "/sw/about" },
    },
    openGraph: { type: "website", siteName: "Jambo Finance", url: `/${locale}/about`, title, description, images: [image] },
    twitter: { card: "summary_large_image", title, description, images: [image] },
  };
}

export default async function AboutRoute({ params }: AboutRouteProps) {
  const { locale, messages } = await getPageContent(params);
  return <AboutPage locale={locale} messages={messages} />;
}
