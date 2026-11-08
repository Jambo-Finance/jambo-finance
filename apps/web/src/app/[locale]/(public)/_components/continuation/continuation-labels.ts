import type { JourneySteps } from "../journey/journey";

export type LandingChapterLabels = {
  heading: string;
  copy: string;
  note: string;
};

type ProtectionDetail = {
  title: string;
  detail: string;
};

export type LandingContinuationLabels = {
  Protection: {
    heading: string;
    copy: string;
    Choices: Record<"encryption" | "access" | "account", ProtectionDetail>;
  };
  Begin: LandingChapterLabels & {
    journeyHeading: string;
    Steps: JourneySteps;
    Household: { question: string; answer: string };
  };
  People: LandingChapterLabels;
  Support: LandingChapterLabels & {
    photoAlt: string;
  };
  Review: LandingChapterLabels & {
    Scene: { heading: string; readReturn: string; signatures: string; filingFollowUp: string };
  };
  FAQ: {
    heading: string;
    Questions: Record<"protection" | "access" | "checklist" | "replacement" | "filing", { question: string; answer: string }>;
  };
  Close: { heading: string; copy: string; registrationHelper: string };
  Footer: { description: string; about: string; privacy: string; terms: string };
  Accessibility: { skipToContent: string; footerNavigation: string };
};
