import { Button } from "@/components/controls/button";
import { ThemeSwitch } from "@/components/theme/theme-switch";
import type { Locale } from "@/localization/routing";
import { Logo } from "@/components/branding/logo";
import { dashboardLabels } from "@/features/client-dashboard/labels";
import { PublicEntryProvider } from "./entry-context";
import { PublicHeaderFrame } from "./header-frame";
import { PublicLanguageSelector } from "./language-selector";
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
  const dashboardLabel = appearance === "hero" || currentPage
    ? dashboardLabels[currentLocale].navigation.dashboard
    : undefined;
  const themeControl = (
    <span className="public-theme-control">
      <Button asChild variant="secondary" size="icon">
        <ThemeSwitch labels={themeLabels} />
      </Button>
    </span>
  );

  const header = (
    <PublicHeaderFrame appearance={appearance}>
      <Logo locale={currentLocale} homeLabel={labels.home} appearance={appearance === "hero" ? "shadow" : "plain"} />
      <nav className="public-page-links" aria-label={labels.navigation}>
        <PublicNavigationLinks labels={labels} currentLocale={currentLocale} currentPage={currentPage}
          howItWorksHref={howItWorksHref} dashboardLabel={dashboardLabel} />
      </nav>
      <div className="public-navigation">
        <PublicLanguageSelector currentLocale={currentLocale} label={labels.language} placement="header" />
        {themeControl}
      </div>
      <PublicMenu labels={labels} preferences={<>
        <PublicLanguageSelector currentLocale={currentLocale} label={labels.language} placement="menu" />
        {themeControl}
      </>}>
        <PublicNavigationLinks labels={labels} currentLocale={currentLocale} currentPage={currentPage}
          icons howItWorksHref={howItWorksHref} dashboardLabel={dashboardLabel} />
      </PublicMenu>
    </PublicHeaderFrame>
  );
  return dashboardLabel ? <PublicEntryProvider>{header}</PublicEntryProvider> : header;
}
