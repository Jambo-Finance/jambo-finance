import type { ReactNode } from "react";
import { GetStartedButton } from "../get-started-button";
import { BronzeGreeting } from "./bronze-greeting";
import { SavannaLandscape } from "./savanna-landscape";

export type HeroLabels = {
  heading: string;
  guide: string;
  getStarted: string;
  registrationHelper: string;
  scope: string;
};

export function LandingHero({ labels, header }: { labels: HeroLabels; header: ReactNode }) {
  return (
    <section aria-labelledby="jambo-finance-hero-purpose" data-jambo-finance-landing-hero="bronze-painted-greeting" className="landing-hero">
      <div className="hero-landscape" aria-hidden="true"><SavannaLandscape /></div>
      <div className="hero-content">
        {header}
        <div className="hero-copy">
          <p className="hero-scope">{labels.scope}</p>
          <h1 id="jambo-finance-hero-purpose" tabIndex={-1}>{labels.heading}</h1>
          <p className="hero-guide">{labels.guide}</p>
          <div className="hero-action">
            <GetStartedButton label={labels.getStarted} />
            <p className="hero-registration">{labels.registrationHelper}</p>
          </div>
        </div>
      </div>
      <div className="hero-art" aria-hidden="true"><BronzeGreeting /></div>
    </section>
  );
}
