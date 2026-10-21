import type { JourneySteps } from "../journey/journey";

export type LandingChapterLabels = {
  heading: string;
  copy: string;
  note: string;
};

export type LandingChoice = {
  label: string;
  title: string;
  detail: string;
  visualCopy?: string;
};

export type LandingContinuationLabels = {
  Protection: LandingChapterLabels & {
    Choices: Record<"encryption" | "access" | "account", LandingChoice>;
    Flow: { protectedAccount: string; privateCase: string; humanCare: string };
  };
  Begin: LandingChapterLabels & {
    journeyHeading: string;
    Steps: JourneySteps;
    Household: { question: string; answer: string };
  };
  People: LandingChapterLabels & {
    Choices: Record<"client" | "team" | "review", LandingChoice>;
    Scene: { information: string; preparation: string; review: string };
  };
  Support: LandingChapterLabels & {
    photoAlt: string;
    Scene: { questionContext: string; nextRequest: string };
  };
  Review: LandingChapterLabels & {
    Scene: { heading: string; readReturn: string; signatures: string; filingFollowUp: string };
  };
  FAQ: {
    heading: string;
    Questions: Record<"protection" | "access" | "checklist" | "replacement" | "filing", { question: string; answer: string }>;
  };
  Close: { heading: string; copy: string; registrationHelper: string };
  Footer: { description: string; howItWorks: string; about: string; privacy: string; terms: string };
  Accessibility: { skipToContent: string; protectionChoices: string; peopleChoices: string; footerNavigation: string };
};
