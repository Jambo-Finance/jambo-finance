import { Link } from "@/localization/navigation";
import type { Locale } from "@/localization/routing";
import { DashboardNavigationLink } from "./entry-context";

export type PublicPageName = "about" | "blog" | "help" | "tax-estimate";

export type PublicLinkLabels = {
  howItWorks: string;
  estimatePreview: string;
  about: string;
  help: string;
  blog: string;
};

const navigationIcons = {
  howItWorks: "M4 5h4v4H4zM16 15h4v4h-4zM8 7h6a4 4 0 0 1 4 4v4",
  estimate: "M6 3h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm2 5h8m-8 5h1m6 0h1m-8 4h1m6 0h1",
  about: "M12 11v6M12 7h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0",
  help: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M9 9a3 3 0 1 1 5 2c-1 1-2 1.5-2 3M12 17h.01",
  blog: "M6 3h9l4 4v14H6zM14 3v5h5M9 12h7M9 16h7",
  dashboard: "M4 4h7v7H4zM13 4h7v4h-7zM13 10h7v10h-7zM4 13h7v7H4z",
};

export function PublicNavigationLinks({
  labels,
  currentLocale,
  currentPage,
  icons = false,
  howItWorksHref = "#welcome-begin",
  dashboardLabel,
}: {
  labels: PublicLinkLabels;
  currentLocale: Locale;
  currentPage?: PublicPageName;
  icons?: boolean;
  howItWorksHref?: string;
  dashboardLabel?: string;
}) {
  const content = (destination: keyof typeof navigationIcons, label: string) => (
    <>
      {icons && (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          <path d={navigationIcons[destination]} />
        </svg>
      )}
      {label}
    </>
  );
  return (
    <>
      <a href={howItWorksHref}>{content("howItWorks", labels.howItWorks)}</a>
      <Link href="/tax-estimate" locale={currentLocale} prefetch={false}
        className="public-estimate-link" aria-current={currentPage === "tax-estimate" ? "page" : undefined}>
        {content("estimate", labels.estimatePreview)}
      </Link>
      <Link href="/about" locale={currentLocale} prefetch={false} aria-current={currentPage === "about" ? "page" : undefined}>
        {content("about", labels.about)}
      </Link>
      <Link href="/blog" locale={currentLocale} prefetch={false} aria-current={currentPage === "blog" ? "page" : undefined}>
        {content("blog", labels.blog)}
      </Link>
      <Link href="/help" locale={currentLocale} prefetch={false} aria-current={currentPage === "help" ? "page" : undefined}>
        {content("help", labels.help)}
      </Link>
      {dashboardLabel && <DashboardNavigationLink locale={currentLocale} reserveSpace={!icons}>
        {content("dashboard", dashboardLabel)}
      </DashboardNavigationLink>}
    </>
  );
}
