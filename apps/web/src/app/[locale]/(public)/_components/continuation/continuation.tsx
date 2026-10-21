import type { ReactNode } from "react";
import { GetStartedButton } from "../get-started-button";
import { LandingChoices } from "./choices";
import type {
  LandingChapterLabels,
  LandingContinuationLabels,
} from "./continuation-labels";
import { LandingSymbol } from "./symbol";
import { Journey } from "../journey/journey";
import { ClientAtHomeImage } from "./client-at-home";

export type LandingContinuationProps = {
  labels: LandingContinuationLabels;
  primaryActionLabel: string;
};

function ChapterCopy({
  id,
  labels,
  children,
}: {
  id: string;
  labels: LandingChapterLabels;
  children?: ReactNode;
}) {
  return (
    <div className="chapter-copy">
      <h2 id={`welcome-${id}-heading`}>{labels.heading}</h2>
      <p className="chapter-description">{labels.copy}</p>
      {children}
      <p className="chapter-note">{labels.note}</p>
    </div>
  );
}

export function LandingContinuation({
  labels,
  primaryActionLabel,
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
        id="welcome-protection"
        className="landing-chapter protection-chapter"
        aria-labelledby="welcome-protection-heading"
      >
        <ChapterCopy id="protection" labels={protection}>
          <ul className="protection-flow">
            <li>
              <LandingSymbol name="user-round-check" />
              {protection.Flow.protectedAccount}
            </li>
            <li>
              <LandingSymbol name="folder-lock" />
              {protection.Flow.privateCase}
            </li>
            <li>
              <LandingSymbol name="hand-heart" />
              {protection.Flow.humanCare}
            </li>
          </ul>
        </ChapterCopy>
        <LandingChoices
          kind="protection"
          groupLabel={labels.Accessibility.protectionChoices}
          choices={Object.entries(protection.Choices).map(([id, choice]) => ({
            id,
            ...choice,
          }))}
        />
      </section>
      <section
        id="welcome-begin"
        className="begin-chapter"
        aria-labelledby="welcome-begin-heading"
      >
        <div className="landing-chapter chapter-introduction">
          <ChapterCopy id="begin" labels={begin} />
        </div>
        <aside
          className="household-explanation"
          aria-labelledby="welcome-household-heading"
        >
          <h3 id="welcome-household-heading">{begin.Household.question}</h3>
          <p>{begin.Household.answer}</p>
        </aside>
        <Journey heading={begin.journeyHeading} steps={begin.Steps} />
      </section>
      <section
        id="welcome-people"
        className="landing-chapter people-chapter"
        aria-labelledby="welcome-people-heading"
      >
        <ChapterCopy id="people" labels={people} />
        <LandingChoices
          kind="people"
          groupLabel={labels.Accessibility.peopleChoices}
          choices={Object.entries(people.Choices).map(([id, choice]) => ({
            id,
            ...choice,
          }))}
          rows={{
            client: people.Scene.information,
            team: people.Scene.preparation,
            review: people.Scene.review,
          }}
        />
      </section>
      <section
        id="welcome-support"
        className="support-chapter"
        aria-labelledby="welcome-support-heading"
      >
        <ClientAtHomeImage
          alt={support.photoAlt}
          sizes="(min-width: 1000px) 52vw, 100vw"
        />
        <div className="support-copy">
          <ChapterCopy id="support" labels={support} />
          <p className="case-note">{support.Scene.questionContext}</p>
          <p className="case-note">{support.Scene.nextRequest}</p>
        </div>
      </section>
      <section
        id="welcome-review"
        className="landing-chapter review-chapter"
        aria-labelledby="welcome-review-heading"
      >
        <ChapterCopy id="review" labels={review} />
        <div className="review-summary">
          <LandingSymbol name="file-search" />
          <h3>{review.Scene.heading}</h3>
          <ul>
            {[
              review.Scene.readReturn,
              review.Scene.signatures,
              review.Scene.filingFollowUp,
            ].map((line) => <li key={line}>{line}</li>)}
          </ul>
        </div>
      </section>
      <section
        id="welcome-faq"
        className="landing-chapter faq-chapter"
        aria-labelledby="welcome-faq-heading"
      >
        <h2 id="welcome-faq-heading">{labels.FAQ.heading}</h2>
        <div className="faq-grid">
          {Object.entries(labels.FAQ.Questions).map(([id, item]) => (
            <article key={id} className="faq-card">
              <h3>{item.question}</h3>
              <p>{item.answer}</p>
            </article>
          ))}
        </div>
      </section>
      <section
        id="welcome-close"
        className="close-chapter"
        aria-labelledby="welcome-close-heading"
      >
        <div>
          <h2 id="welcome-close-heading">{labels.Close.heading}</h2>
          <p>{labels.Close.copy}</p>
        </div>
        <div className="close-action">
          <GetStartedButton label={primaryActionLabel} />
          <p>{labels.Close.registrationHelper}</p>
        </div>
      </section>
    </div>
  );
}

