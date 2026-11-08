import {
  getOnboardingMetadata,
  renderOnboardingPage,
} from "@/features/authentication/onboarding-page";
import type { Locale } from "@/localization/routing";

type PageProps = {
  params: Promise<{ locale: Locale }>;
};

export async function generateMetadata({ params }: PageProps) {
  return getOnboardingMetadata("recovery-codes", params);
}

export default function RecoveryCodesPage({ params }: PageProps) {
  return renderOnboardingPage("recovery-codes", params);
}
