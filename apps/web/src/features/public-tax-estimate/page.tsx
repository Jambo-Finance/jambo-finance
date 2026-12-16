import { Button } from "@/components/controls/button";
import { getPublicLabels } from "@/components/public/labels";
import { PublicPageShell } from "@/components/public/page-shell";
import { defaultAuthenticationContinuation, withAuthenticationContinuation } from "@/features/authentication/continuation";
import { Link } from "@/localization/navigation";
import type { Locale } from "@/localization/routing";
import { EstimateInputPanel } from "./input-panel";
import { getPublicTaxEstimateMessages } from "./messages";
import styles from "./estimate.module.css";

export function PublicTaxEstimatePage({ locale }: { locale: Locale }) {
  const messages = getPublicTaxEstimateMessages(locale);
  const signInHref = withAuthenticationContinuation("/sign-in", defaultAuthenticationContinuation);
  return (
    <PublicPageShell
      locale={locale}
      currentPage="tax-estimate"
      headingId="tax-estimate-heading"
      labels={getPublicLabels(locale)}
      mainClassName={styles.page + " public-glass-surface"}
    >
      <div className="public-content-width">
        <header className={styles.intro}>
          <h1 id="tax-estimate-heading" tabIndex={-1}>{messages.heading}</h1>
          <p>{messages.intro}</p>
          <p className={styles.notice}>{messages.proposal}</p>
        </header>
        <div className={styles.layout}>
          <EstimateInputPanel messages={messages} />
          <aside className={styles.nextSteps} aria-labelledby="estimate-next-heading">
            <section className={styles.nextPanel + " public-glass-surface"}>
              <h2 id="estimate-next-heading">{messages.quoteHeading}</h2>
              <p>{messages.quoteHelp}</p>
              <Button asChild>
                <Link href="/support" locale={locale} prefetch={false}>{messages.actions.quote}</Link>
              </Button>
            </section>
            <section className={styles.nextPanel + " public-glass-surface"} aria-labelledby="estimate-account-heading">
              <h2 id="estimate-account-heading">{messages.accountHeading}</h2>
              <p>{messages.signInHelp}</p>
              <Button asChild variant="secondary">
                <Link href={signInHref} locale={locale} prefetch={false}>{messages.actions.signIn}</Link>
              </Button>
            </section>
            <p className={styles.secondary}>{messages.noDocuments}</p>
            <a className={styles.resourceLink} href="https://www.irs.gov/individuals/tax-withholding-estimator">
              {messages.actions.irs}
            </a>
          </aside>
        </div>
      </div>
    </PublicPageShell>
  );
}
