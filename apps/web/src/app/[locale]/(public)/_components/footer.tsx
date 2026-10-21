import { Logo } from "@/components/branding/logo";
import type { Locale } from "@/localization/routing";
import type { LandingContinuationLabels } from "./continuation/continuation-labels";

export function LandingFooter({
  labels,
  currentLocale,
  homeLabel,
}: {
  labels: LandingContinuationLabels;
  currentLocale: Locale;
  homeLabel: string;
}) {
  return (
    <footer className="landing-footer">
      <div>
        <Logo locale={currentLocale} homeLabel={homeLabel} />
        <p>{labels.Footer.description}</p>
      </div>
      <nav aria-label={labels.Accessibility.footerNavigation}>
        <a href="#welcome-begin">{labels.Footer.howItWorks}</a>
        {(["about", "privacy", "terms"] as const).map((destination) => (
          <button
            key={destination}
            type="button"
            aria-disabled="true"
            data-jambo-finance-pending-destination={destination}
          >
            {labels.Footer[destination]}
          </button>
        ))}
      </nav>
    </footer>
  );
}
