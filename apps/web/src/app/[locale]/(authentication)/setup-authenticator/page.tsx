import {
  getOnboardingMetadata,
  renderOnboardingPage,
} from "@/features/authentication/onboarding-page";
import type { Locale } from "@/localization/routing";

type PageProps = {
  params: Promise<{ locale: Locale }>;
};

export async function generateMetadata({ params }: PageProps) {
  return getOnboardingMetadata("authenticator-setup", params);
}

export default function AuthenticatorSetupPage({ params }: PageProps) {
  return renderOnboardingPage("authenticator-setup", params);
}
