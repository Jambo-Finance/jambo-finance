import { Logo } from "@/components/branding/logo";
import { Button } from "@/components/controls/button";
import { LanguageSelector } from "@/components/navigation/language-selector";
import { ThemeSwitch } from "@/components/theme/theme-switch";
import type { Locale } from "@/localization/routing";

type AuthenticationHeaderProps = {
  locale: Locale;
  labels: {
    home: string;
    language: string;
    toNight: string;
    toDay: string;
  };
};

export function AuthenticationHeader({
  locale,
  labels,
}: AuthenticationHeaderProps) {
  return (
    <header className="authentication-header">
      <Logo locale={locale} homeLabel={labels.home} />
      <div className="authentication-settings">
        <LanguageSelector
          currentLocale={locale}
          label={labels.language}
          className="authentication-language"
          preserveSearchParams
        />
        <Button
          asChild
          variant="secondary"
          size="icon"
          className="authentication-theme"
        >
          <ThemeSwitch labels={{ toNight: labels.toNight, toDay: labels.toDay }} />
        </Button>
      </div>
    </header>
  );
}
