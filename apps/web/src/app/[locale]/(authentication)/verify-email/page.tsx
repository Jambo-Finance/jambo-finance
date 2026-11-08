import {
  getOnboardingMetadata,
  renderOnboardingPage,
} from "@/features/authentication/onboarding-page";
import type { Locale } from "@/localization/routing";

type PageProps = {
  params: Promise<{ locale: Locale }>;
  searchParams: Promise<{ error?: string | string[] }>;
};

export async function generateMetadata({ params }: PageProps) {
  return getOnboardingMetadata("email-verification", params);
}

export default function EmailVerificationPage({ params, searchParams }: PageProps) {
  return renderOnboardingPage(params, searchParams);
}
