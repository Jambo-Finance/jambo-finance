import { lazy, Suspense, type Ref } from "react";
import type { Locale } from "@/localization/routing";
import { BackButton } from "./back-button";
import { getErrorMessages } from "./error-messages";
import { PaperIllustration } from "./paper-illustration";

const PublicErrorChrome = lazy(() => import("./public-error-chrome"));

type PublicErrorPageProps = { locale: Locale; headingRef?: Ref<HTMLHeadingElement> } & (
  | { kind: "not-found"; retry?: never }
  | { kind: "unexpected"; retry: () => void }
);

export function PublicErrorPage({ locale, kind, retry, headingRef }: PublicErrorPageProps) {
  const messages = getErrorMessages(locale);
  const content = kind === "not-found" ? messages.NotFound : messages.Unexpected;
  const homeHref = `/${locale}`;

  return (
    <div className="public-page public-error-page" data-error-kind={kind}>
      <div className="error-header-wrap">
        <Suspense fallback={<div className="public-header" aria-hidden="true" />}>
          <PublicErrorChrome locale={locale} slot="header" />
        </Suspense>
      </div>
      <main className="error-recovery-main" aria-labelledby="error-page-heading">
        <PaperIllustration status={kind === "not-found" ? "404" : "500"} />
        <div className="error-recovery-copy">
          <h1 id="error-page-heading" tabIndex={-1} ref={headingRef}>{content.heading}</h1>
          <p>{content.description}</p>
          <div className="error-recovery-actions">
            {kind === "not-found" ? <>
              <a className="error-primary-action" href={homeHref}>{messages.Actions.home}</a>
              <BackButton locale={locale} label={messages.Actions.back} />
            </> : <>
              <button type="button" className="error-primary-action" onClick={retry}>{messages.Actions.retry}</button>
              <a className="error-secondary-action" href={homeHref}>{messages.Actions.home}</a>
            </>}
          </div>
        </div>
      </main>
      <Suspense fallback={null}>
        <PublicErrorChrome locale={locale} slot="footer" />
      </Suspense>
    </div>
  );
}
