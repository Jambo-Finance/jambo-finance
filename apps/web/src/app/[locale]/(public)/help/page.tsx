import type { Metadata } from "next";
import { hasLocale } from "next-intl";
import { notFound } from "next/navigation";
import { getAboutMessages } from "@/features/about/messages";
import { getHelpMessages } from "@/features/help/messages";
import { HelpPage } from "@/features/help/page";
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
  const canonical = `/${locale}/help`;

  return {
    title,
    description,
    alternates: { canonical, languages: { en: "/en/help", "sw-TZ": "/sw/help" } },
    openGraph: { type: "website", siteName: "Jambo Finance", url: canonical, title, description },
    twitter: { card: "summary", title, description },
  };
}

export default async function HelpRoute({ params }: HelpRouteProps) {
  const locale = await getHelpLocale(params);
  const [messages, about] = await Promise.all([getHelpMessages(locale), getAboutMessages(locale)]);
  return <HelpPage locale={locale} messages={messages} location={about.Location} />;
}
