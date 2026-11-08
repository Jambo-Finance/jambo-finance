import {
  getOnboardingMetadata,
  renderOnboardingPage,
} from "@/features/authentication/onboarding-page";
import type { Locale } from "@/localization/routing";

type PageProps = {
  params: Promise<{ locale: Locale }>;
};

export async function generateMetadata({ params }: PageProps) {
  return getOnboardingMetadata("setup-complete", params);
}

export default function SetupCompletePage({ params }: PageProps) {
  return renderOnboardingPage("setup-complete", params);
}
