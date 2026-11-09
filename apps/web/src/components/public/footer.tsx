import { Logo } from "@/components/branding/logo";
import type { Locale } from "@/localization/routing";
import { Link } from "@/localization/navigation";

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
  currentPage,
  className,
}: {
  labels: PublicFooterLabels;
  currentLocale: Locale;
  homeLabel: string;
  navigation: { home: string; contact: string; blog: string };
  homeHref?: string;
  currentPage?: "blog";
  className?: string;
}) {
  return (
    <footer className={["public-footer", className].filter(Boolean).join(" ")}>
      <div className="landing-footer">
        <div>
          <Logo locale={currentLocale} homeLabel={homeLabel} />
          <p>{labels.Footer.description}</p>
        </div>
        <nav aria-label={labels.Accessibility.footerNavigation}>
          <a href={homeHref}>{navigation.home}</a>
          {(["about", "contact"] as const).map((destination) => (
            <button
              key={destination}
              type="button"
              aria-disabled="true"
              data-jambo-finance-pending-destination={destination}
            >
              {destination === "contact" ? navigation.contact : labels.Footer.about}
            </button>
          ))}
          <Link href="/blog" locale={currentLocale} prefetch={false} aria-current={currentPage === "blog" ? "page" : undefined}>{navigation.blog}</Link>
          <span className="public-footer-legal">
            {(["privacy", "terms"] as const).map((destination) => (
              <button key={destination} type="button" aria-disabled="true" data-jambo-finance-pending-destination={destination}>
                {labels.Footer[destination]}
              </button>
            ))}
          </span>
        </nav>
      </div>
    </footer>
  );
}
