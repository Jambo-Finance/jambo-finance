import { Logo } from "@/components/branding/logo";
import type { Locale } from "@/localization/routing";

export type PublicFooterLabels = {
  Footer: { description: string; about: string; privacy: string; terms: string };
  Accessibility: { footerNavigation: string };
};

export function PublicFooter({
  labels,
  currentLocale,
  homeLabel,
  navigation,
  homeHref = "#jambo-finance-hero-purpose",
}: {
  labels: PublicFooterLabels;
  currentLocale: Locale;
  homeLabel: string;
  navigation: { home: string; contact: string; blog: string };
  homeHref?: string;
}) {
  return (
    <footer className="landing-footer">
      <div>
        <Logo locale={currentLocale} homeLabel={homeLabel} />
        <p>{labels.Footer.description}</p>
      </div>
      <nav aria-label={labels.Accessibility.footerNavigation}>
        <a href={homeHref}>{navigation.home}</a>
        {(["about", "contact", "blog", "privacy", "terms"] as const).map((destination) => (
          <button
            key={destination}
            type="button"
            aria-disabled="true"
            data-jambo-finance-pending-destination={destination}
          >
            {destination === "contact" || destination === "blog" ? navigation[destination] : labels.Footer[destination]}
          </button>
        ))}
      </nav>
    </footer>
  );
}
