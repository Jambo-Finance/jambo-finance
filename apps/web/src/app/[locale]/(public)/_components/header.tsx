import { Button } from "@/components/controls/button";
import { LanguageSelector } from "@/components/navigation/language-selector";
import { ThemeSwitch } from "@/components/theme/theme-switch";
import type { Locale } from "@/localization/routing";
import { Logo } from "@/components/branding/logo";

type PublicHeaderProps = {
  currentLocale: Locale;
  labels: {
    home: string;
    navigation: string;
    language: string;
    howItWorks: string;
    toNight: string;
    toDay: string;
  };
};

export function PublicHeader({
  currentLocale,
  labels,
}: PublicHeaderProps) {
  return (
    <header className="public-header">
      <Logo locale={currentLocale} homeLabel={labels.home} appearance="shadow" />
      <nav
        aria-label={labels.navigation}
        className="public-navigation"
      >
        <Button
          variant="secondary"
          asChild
          className="how-it-works"
        >
          <a href="#welcome-begin">{labels.howItWorks}</a>
        </Button>
        <LanguageSelector
          currentLocale={currentLocale}
          label={labels.language}
          className="language-selector min-h-11 cursor-pointer appearance-none rounded-lg border py-2.5 ps-3 pe-8 text-base forced-colors:appearance-auto focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
        />
        <Button asChild variant="secondary" size="icon">
          <ThemeSwitch
            labels={{ toNight: labels.toNight, toDay: labels.toDay }}
          />
        </Button>
      </nav>
    </header>
  );
}
