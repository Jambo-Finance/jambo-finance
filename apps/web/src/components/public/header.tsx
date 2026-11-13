import { Button } from "@/components/controls/button";
import { LanguageSelector } from "@/components/navigation/language-selector";
import { ThemeSwitch } from "@/components/theme/theme-switch";
import type { Locale } from "@/localization/routing";
import { Logo } from "@/components/branding/logo";
import { PublicNavigationLinks, type PublicLinkLabels, type PublicPageName } from "./navigation-links";
import { PublicMenu } from "./menu";

type PublicHeaderProps = {
  currentLocale: Locale;
  howItWorksHref?: string;
  currentPage?: PublicPageName;
  appearance?: "hero" | "surface";
  labels: PublicLinkLabels & {
    home: string;
    navigation: string;
    language: string;
    toNight: string;
    toDay: string;
    openMenu: string;
    closeMenu: string;
  };
};

export function PublicHeader({
  currentLocale,
  labels,
  howItWorksHref,
  currentPage,
  appearance = "hero",
}: PublicHeaderProps) {
  const themeLabels = { toNight: labels.toNight, toDay: labels.toDay };

  return (
    <header className="public-header" data-appearance={appearance}>
      <Logo locale={currentLocale} homeLabel={labels.home} appearance={appearance === "hero" ? "shadow" : "plain"} />
      <nav className="public-page-links" aria-label={labels.navigation}>
        <PublicNavigationLinks labels={labels} currentLocale={currentLocale} currentPage={currentPage} howItWorksHref={howItWorksHref} />
      </nav>
      <div className="public-navigation">
        <LanguageSelector
          currentLocale={currentLocale}
          label={labels.language}
          className="language-selector min-h-11 cursor-pointer appearance-none rounded-lg border py-2.5 ps-3 pe-8 text-base forced-colors:appearance-auto focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
        />
        <span className="public-theme-control">
          <Button asChild variant="secondary" size="icon">
            <ThemeSwitch labels={themeLabels} />
          </Button>
        </span>
      </div>
      <PublicMenu labels={labels}>
        <PublicNavigationLinks labels={labels} currentLocale={currentLocale} currentPage={currentPage} icons howItWorksHref={howItWorksHref} />
      </PublicMenu>
    </header>
  );
}
