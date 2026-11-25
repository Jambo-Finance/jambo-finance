import type { Metadata } from "next";
import { hasLocale } from "next-intl";
import { notFound } from "next/navigation";
import { getPublicPageAlternates } from "@/components/public/page-alternates";
import { getHelpMessages } from "@/features/help/messages";
import { HelpPage } from "@/features/help/page";
import { getPublicMeetingLocation } from "@/localization/public-meeting-location";
import { routing } from "@/localization/routing";

type HelpRouteProps = PageProps<"/[locale]/help">;

async function getHelpLocale(params: HelpRouteProps["params"]) {
  const { locale } = await params;
  if (!hasLocale(routing.locales, locale)) notFound();
  return locale;
}

export async function generateMetadata({ params }: HelpRouteProps): Promise<Metadata> {
  const locale = await getHelpLocale(params);
  const { Metadata: { title, description } } = await getHelpMessages(locale);
  const alternates = getPublicPageAlternates(locale, "help");

  return {
    title,
    description,
    alternates,
    openGraph: { type: "website", siteName: "Jambo Finance", url: alternates.canonical, title, description },
    twitter: { card: "summary", title, description },
  };
}

export default async function HelpRoute({ params }: HelpRouteProps) {
  const locale = await getHelpLocale(params);
  const messages = await getHelpMessages(locale);
  return <HelpPage locale={locale} messages={messages} location={getPublicMeetingLocation(locale)} />;
}
