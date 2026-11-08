import { Logo } from "@/components/branding/logo";
import type { Locale } from "@/localization/routing";
import type { LandingContinuationLabels } from "./continuation/continuation-labels";

export function LandingFooter({
  labels,
  currentLocale,
  homeLabel,
  navigation,
  homeHref = "#jambo-finance-hero-purpose",
}: {
  labels: Pick<LandingContinuationLabels, "Footer" | "Accessibility">;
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
