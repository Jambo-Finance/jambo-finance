import type { JourneySteps } from "../journey/journey";
import type { PublicFooterLabels } from "@/components/public/footer";

export type LandingChapterLabels = {
  heading: string;
  copy: string;
  note: string;
};

type ProtectionDetail = {
  title: string;
  detail: string;
};

export type LandingContinuationLabels = PublicFooterLabels & {
  Protection: {
    heading: string;
    copy: string;
    Choices: Record<"encryption" | "access" | "account", ProtectionDetail>;
  };
  Begin: LandingChapterLabels & {
    availability: string;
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
    moreHelp: string;
    Questions: Record<"protection" | "access" | "checklist" | "replacement" | "filing", { question: string; answer: string }>;
  };
  Close: { heading: string; copy: string; registrationHelper: string };
  Accessibility: PublicFooterLabels["Accessibility"] & { skipToContent: string };
};
