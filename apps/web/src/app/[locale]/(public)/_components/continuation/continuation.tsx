import { GetStartedButton } from "../get-started-button";
import type {
  LandingChapterLabels,
  LandingContinuationLabels,
} from "./continuation-labels";
import { Journey } from "../journey/journey";
import { ClientAtHomeImage } from "@/components/imagery/client-at-home";
import { EstimatePreviewCallout } from "@/features/public-tax-estimate/estimate-preview-callout";
import { Link } from "@/localization/navigation";
import type { Locale } from "@/localization/routing";

export type LandingContinuationProps = {
  labels: LandingContinuationLabels;
  locale: Locale;
};

// Match the photo's .85 / 2 grid share, responsive gaps and 73.75rem content cap.
const clientAtHomeSizes = [
  "(max-width: 355px) calc(100vw - 2rem)",
  "(max-width: 650px) calc(100vw - 2.5rem)",
  "(max-width: 1000px) calc((100vw - 2 * clamp(1.25rem, 4vw, 2.75rem) - 2.375rem) * .425)",
  "min(29.21875rem, calc((100vw - 2 * clamp(1.25rem, 4vw, 2.75rem) - 5rem) * .425))",
].join(", ");

function ChapterCopy({
  id,
  labels,
}: {
  id: string;
  labels: LandingChapterLabels;
}) {
  return (
    <div className="chapter-copy">
      <h2 id={`welcome-${id}-heading`}>{labels.heading}</h2>
      <p className="chapter-description">{labels.copy}</p>
      <p className="chapter-note">{labels.note}</p>
    </div>
  );
}

export function LandingContinuation({
  labels,
  locale,
}: LandingContinuationProps) {
  const {
    Protection: protection,
    Begin: begin,
    People: people,
    Support: support,
    Review: review,
  } = labels;

  return (
    <div className="landing-continuation">
      <section
        id="welcome-begin"
        className="begin-chapter"
        aria-labelledby="welcome-begin-heading"
      >
        <div className="chapter-introduction">
          <div className="landing-section-content begin-layout">
            <h2 id="welcome-begin-heading">{begin.heading}</h2>
            <div className="begin-explanation">
              <p className="chapter-note">{begin.availability}</p>
              <p className="chapter-description">{begin.copy}</p>
              <p className="chapter-note">{begin.note}</p>
              <aside
                className="household-explanation"
                aria-labelledby="welcome-household-heading"
              >
                <h3 id="welcome-household-heading">{begin.Household.question}</h3>
                <p>{begin.Household.answer}</p>
              </aside>
            </div>
          </div>
        </div>
        <Journey heading={begin.journeyHeading} steps={begin.Steps} />
      </section>
      <div className="landing-section-content">
        <EstimatePreviewCallout locale={locale} placement="home" />
      </div>
      <section
        id="welcome-protection"
        className="landing-chapter protection-chapter"
        aria-labelledby="welcome-protection-heading"
      >
        <div className="landing-section-content">
          <div className="protection-introduction">
            <h2 id="welcome-protection-heading">{protection.heading}</h2>
            <p className="chapter-description">{protection.copy}</p>
          </div>
          <div className="protection-details">
            {(["encryption", "access", "account"] as const).map((id) => (
              <div key={id} className="protection-detail">
                <h3>{protection.Choices[id].title}</h3>
                <p>{protection.Choices[id].detail}</p>
              </div>
            ))}
          </div>
        </div>
      </section>
      <section
        id="welcome-people"
        className="landing-chapter people-chapter"
        aria-labelledby="welcome-people-heading"
      >
        <div className="landing-section-content">
          <div className="people-introduction">
            <ClientAtHomeImage
              alt={support.photoAlt}
              sizes={clientAtHomeSizes}
            />
            <ChapterCopy id="people" labels={people} />
          </div>
          <div className="case-context">
            <div>
              <h3 id="welcome-support-heading">{support.heading}</h3>
              <p>{support.copy}</p>
            </div>
            <p>{support.note}</p>
          </div>
        </div>
      </section>
      <section
        id="welcome-review"
        className="landing-chapter review-chapter"
        aria-labelledby="welcome-review-heading"
      >
        <div className="landing-section-content review-layout">
          <ChapterCopy id="review" labels={review} />
          <aside className="review-summary" aria-labelledby="prepared-return-heading">
            <h3 id="prepared-return-heading">{review.Scene.heading}</h3>
            <ul>
              {[review.Scene.readReturn, review.Scene.signatures].map((line) => (
                <li key={line}>
                  <span aria-hidden="true">✓</span>
                  {line}
                </li>
              ))}
            </ul>
            <p className="chapter-note">{review.Scene.filingFollowUp}</p>
          </aside>
        </div>
      </section>
      <section
        id="welcome-faq"
        className="landing-chapter faq-chapter public-wallpaper-scope"
        aria-labelledby="welcome-faq-heading"
      >
        <div className="landing-section-content">
          <h2 id="welcome-faq-heading">{labels.FAQ.heading}</h2>
          <div className="faq-grid">
            {Object.entries(labels.FAQ.Questions).map(([id, item]) => (
              <article key={id} className="faq-card public-glass-surface">
                <h3>{item.question}</h3>
                <p>{item.answer}</p>
              </article>
            ))}
          </div>
          <Link className="faq-help-link" href="/help" locale={locale} prefetch={false}>{labels.FAQ.moreHelp}</Link>
        </div>
      </section>
      <section
        id="welcome-close"
        className="close-chapter"
        aria-labelledby="welcome-close-heading"
      >
        <div className="landing-section-content">
          <div className="close-copy">
            <h2 id="welcome-close-heading">{labels.Close.heading}</h2>
            <p>{labels.Close.copy}</p>
          </div>
          <div className="close-action">
            <GetStartedButton registrationHelper={labels.Close.registrationHelper} />
          </div>
        </div>
      </section>
    </div>
  );
}

