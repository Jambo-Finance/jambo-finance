import {
  getOnboardingMetadata,
  renderOnboardingPage,
} from "@/features/authentication/onboarding-page";
import type { Locale } from "@/localization/routing";

type PageProps = {
  params: Promise<{ locale: Locale }>;
};

export async function generateMetadata({ params }: PageProps) {
  return getOnboardingMetadata("passkey-setup", params);
}

export default function PasskeySetupPage({ params }: PageProps) {
  return renderOnboardingPage("passkey-setup", params);
}
