import type { Metadata } from "next";
import { hasLocale } from "next-intl";
import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";
import { LandingHero } from "./hero/hero";
import { LandingContinuation } from "./continuation/continuation";
import { PublicFooter } from "@/components/public/footer";
import type { LandingContinuationLabels } from "./continuation/continuation-labels";
import { PublicHeader } from "@/components/public/header";
import { routing } from "@/localization/routing";
import { LandingEntryProvider } from "./landing-entry";

export async function getLandingMetadata({
  params,
}: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;

  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }

  const t = await getTranslations({ locale, namespace: "Metadata" });
  const title = t("title");
  const description = t("description");
  const canonical = `/${locale}`;
  const image = {
    url: locale === "sw" ? "/images/homepage-social-preview.sw.png" : "/images/homepage-social-preview.png",
    width: 1200,
    height: 630,
    type: "image/png",
    alt: t("socialImageAlt"),
  };

  return {
    alternates: { canonical },
    openGraph: {
      type: "website",
      siteName: "Jambo Finance",
      url: canonical,
      title,
      description,
      images: [image],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [image],
    },
  };
}

export async function PublicLandingPage({
  params,
}: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;

  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }

  const getHeroTranslation = await getTranslations({
    locale,
    namespace: "Landing.Hero",
  });
  const getNavigationTranslation = await getTranslations({
    locale,
    namespace: "LocaleNavigation",
  });
  const getThemeTranslation = await getTranslations({
    locale,
    namespace: "ThemeSwitch",
  });
  const getLandingTranslation = await getTranslations({ locale, namespace: "Landing" });
  const continuationLabels = getLandingTranslation.raw("Continuation") as LandingContinuationLabels;

  return (
    <div className="public-page @container/jambo-finance-hero relative">
      <a href="#jambo-finance-hero-purpose" className="jambo-finance-skip-navigation sr-only z-50 rounded-md bg-background text-foreground shadow-lg focus:outline-2 focus:outline-offset-2 focus:outline-ring">
        {continuationLabels.Accessibility.skipToContent}
      </a>
      <LandingEntryProvider labels={{
        registration: getHeroTranslation("getStarted"),
        returningSignIn: getHeroTranslation("signIn"),
        dashboard: getHeroTranslation("openDashboard"),
        setup: getHeroTranslation("finishSetup"),
        signIn: getHeroTranslation("signInAgain"),
      }}>
        <PublicHeader currentLocale={locale} labels={{
          home: getNavigationTranslation("home"),
          navigation: getNavigationTranslation("navigation"),
          language: getNavigationTranslation("label"),
          howItWorks: getHeroTranslation("howItWorks"),
          estimatePreview: getLandingTranslation("Navigation.estimatePreview"),
          toNight: getThemeTranslation("toNight"),
          toDay: getThemeTranslation("toDay"),
          about: continuationLabels.Footer.about,
          help: getLandingTranslation("Navigation.help"),
          blog: getLandingTranslation("Navigation.blog"),
          openMenu: getLandingTranslation("Navigation.openMenu"),
          closeMenu: getLandingTranslation("Navigation.closeMenu"),
        }} />
        <main id="jambo-finance-main" aria-labelledby="jambo-finance-hero-purpose" tabIndex={-1}>
          <LandingHero
            labels={{
              heading: getHeroTranslation("heading"),
              guide: getHeroTranslation("guide"),
              registrationHelper: getHeroTranslation("registrationHelper"),
              scope: continuationLabels.Footer.description,
            }}
          />
          <LandingContinuation labels={continuationLabels} locale={locale} />
        </main>
      </LandingEntryProvider>
      <PublicFooter
        labels={continuationLabels}
        currentLocale={locale}
        homeLabel={getNavigationTranslation("home")}
        navigation={{ home: getLandingTranslation("Navigation.home"), help: getLandingTranslation("Navigation.help"), blog: getLandingTranslation("Navigation.blog") }}
      />
    </div>
  );
}
