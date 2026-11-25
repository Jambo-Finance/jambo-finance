import "server-only";

import type { ReactNode } from "react";
import type { Locale } from "@/localization/routing";
import { PublicFooter } from "./footer";
import { PublicHeader } from "./header";
import type { getPublicLabels } from "./labels";
import type { PublicPageName } from "./navigation-links";
import "./page-shell.css";

type PublicPageShellProps = {
  locale: Locale;
  currentPage: PublicPageName;
  headingId: string;
  labels: ReturnType<typeof getPublicLabels>;
  className?: string;
  mainClassName: string;
  footerClassName?: string;
  children: ReactNode;
};

export function PublicPageShell({
  locale,
  currentPage,
  headingId,
  labels,
  className,
  mainClassName,
  footerClassName,
  children,
}: PublicPageShellProps) {
  const homeHref = `/${locale}`;

  return (
    <div className={["public-page public-page-shell public-wallpaper-scope", className].filter(Boolean).join(" ")}>
      <a
        className="jambo-finance-skip-navigation sr-only z-50 rounded-md bg-background text-foreground focus:outline-2 focus:outline-offset-2 focus:outline-ring"
        href={`#${headingId}`}
      >
        {labels.footer.Accessibility.skipToContent}
      </a>
      <PublicHeader
        currentLocale={locale}
        currentPage={currentPage}
        labels={labels.header}
        appearance="surface"
        howItWorksHref={`${homeHref}#welcome-begin`}
      />
      <main className={mainClassName} aria-labelledby={headingId}>
        {children}
      </main>
      <PublicFooter
        className={footerClassName}
        labels={labels.footer}
        currentLocale={locale}
        currentPage={currentPage}
        homeLabel={labels.header.home}
        navigation={labels.navigation}
        homeHref={homeHref}
      />
    </div>
  );
}
