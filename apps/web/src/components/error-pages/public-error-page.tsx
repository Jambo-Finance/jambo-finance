import type { Ref } from "react";
import { PublicHeader } from "@/app/[locale]/(public)/_components/header";
import { LandingFooter } from "@/app/[locale]/(public)/_components/footer";
import { Button } from "@/components/controls/button";
import type { Locale } from "@/localization/routing";
import { BackButton } from "./back-button";
import { getErrorMessages } from "./error-messages";
import { getPublicErrorLabels } from "./public-error-labels";
import { PaperIllustration } from "./paper-illustration";

type PublicErrorPageProps = { locale: Locale; headingRef?: Ref<HTMLHeadingElement> } & (
  | { kind: "not-found"; retry?: never }
  | { kind: "unexpected"; retry: () => void }
);

export function PublicErrorPage({ locale, kind, retry, headingRef }: PublicErrorPageProps) {
  const messages = getErrorMessages(locale);
  const content = kind === "not-found" ? messages.NotFound : messages.Unexpected;
  const labels = getPublicErrorLabels(locale);
  const homeHref = `/${locale}`;

  return (
    <div className="public-error-page" data-error-kind={kind}>
      <a className="jambo-finance-skip-navigation sr-only z-50 rounded-md bg-background text-foreground focus:outline-2 focus:outline-offset-2 focus:outline-ring" href="#error-page-heading">
        {labels.footer.Accessibility.skipToContent}
      </a>
      <div className="error-header-wrap">
        <PublicHeader currentLocale={locale} labels={labels.header} appearance="surface" howItWorksHref={`${homeHref}#welcome-begin`} />
      </div>
      <main className="error-recovery-main" aria-labelledby="error-page-heading">
        <PaperIllustration status={kind === "not-found" ? "404" : "500"} />
        <div className="error-recovery-copy">
          <h1 id="error-page-heading" tabIndex={-1} ref={headingRef}>{content.heading}</h1>
          <p>{content.description}</p>
          <div className="error-recovery-actions">
            {kind === "not-found" ? <>
              <Button asChild className="error-primary-action"><a href={homeHref}>{messages.Actions.home}</a></Button>
              <BackButton locale={locale} label={messages.Actions.back} />
            </> : <>
              <Button className="error-primary-action" onClick={retry}>{messages.Actions.retry}</Button>
              <a className="error-secondary-action" href={homeHref}>{messages.Actions.home}</a>
            </>}
          </div>
        </div>
      </main>
      <LandingFooter labels={labels.footer} currentLocale={locale} homeLabel={labels.header.home} navigation={labels.navigation} homeHref={homeHref} />
    </div>
  );
}
