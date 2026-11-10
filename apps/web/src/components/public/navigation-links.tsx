import { Link } from "@/localization/navigation";
import type { Locale } from "@/localization/routing";

export type PublicLinkLabels = {
  howItWorks: string;
  about: string;
  contact: string;
  blog: string;
};

const navigationIcons = {
  howItWorks: "M4 5h4v4H4zM16 15h4v4h-4zM8 7h6a4 4 0 0 1 4 4v4",
  about: "M12 11v6M12 7h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0",
  contact: "M4 5h16v14H4zM4 6l8 7 8-7",
  blog: "M6 3h9l4 4v14H6zM14 3v5h5M9 12h7M9 16h7",
};

// Upcoming destinations stay disabled until their pages exist.
export function PublicNavigationLinks({
  labels,
  currentLocale,
  currentPage,
  icons = false,
  howItWorksHref = "#welcome-begin",
}: {
  labels: PublicLinkLabels;
  currentLocale: Locale;
  currentPage?: "about" | "blog";
  icons?: boolean;
  howItWorksHref?: string;
}) {
  const content = (destination: keyof PublicLinkLabels) => (
    <>
      {icons && (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          <path d={navigationIcons[destination]} />
        </svg>
      )}
      {labels[destination]}
    </>
  );
  return (
    <>
      <a href={howItWorksHref}>{content("howItWorks")}</a>
      <Link href="/about" locale={currentLocale} prefetch={false} aria-current={currentPage === "about" ? "page" : undefined}>
        {content("about")}
      </Link>
      <button
          type="button"
          disabled
          aria-disabled="true"
          data-jambo-finance-pending-destination="contact"
        >
          {content("contact")}
      </button>
      <Link href="/blog" locale={currentLocale} prefetch={false} aria-current={currentPage === "blog" ? "page" : undefined}>
        {content("blog")}
      </Link>
    </>
  );
}
