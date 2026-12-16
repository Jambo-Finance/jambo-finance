import { Button } from "@/components/controls/button";
import { Link } from "@/localization/navigation";
import type { Locale } from "@/localization/routing";
import { getPublicTaxEstimateMessages, type PublicTaxEstimateMessages } from "./messages";
import styles from "./estimate-preview-callout.module.css";

type EstimatePreviewPlacement = keyof PublicTaxEstimateMessages["entry"]["headings"];

export function EstimatePreviewCallout({ locale, placement }: { locale: Locale; placement: EstimatePreviewPlacement }) {
  const messages = getPublicTaxEstimateMessages(locale);
  const sectionId = `estimate-preview-${placement}`;
  const headingId = `${sectionId}-heading`;
  const descriptionId = `${sectionId}-description`;
  const Heading = placement === "article" || placement === "about" ? "h3" : "h2";
  const action = placement === "about" || placement === "help"
    ? messages.entry.requirementsAction
    : messages.entry.action;

  return (
    <section className={styles.callout} data-estimate-preview={placement} aria-labelledby={headingId}>
      <div className={styles.copy}>
        <Heading id={headingId} className={styles.title}>{messages.entry.headings[placement]}</Heading>
        <p id={descriptionId}>{messages.intro}</p>
      </div>
      <Button asChild className={styles.action}>
        <Link href="/tax-estimate" locale={locale} prefetch={false} aria-describedby={descriptionId}>{action}</Link>
      </Button>
      {placement === "help" && (
        <Link className={styles.quote} href="/support" locale={locale} prefetch={false}>{messages.actions.quote}</Link>
      )}
    </section>
  );
}
