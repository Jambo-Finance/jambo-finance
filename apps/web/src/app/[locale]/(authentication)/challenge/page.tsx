import { getOnboardingMetadata, renderOnboardingPage } from '@/features/authentication/onboarding-page';
import type { Locale } from '@/localization/routing';

type PageProps = { params: Promise<{ locale: Locale }> };

export async function generateMetadata({ params }: PageProps) {
  return getOnboardingMetadata('challenge', params);
}

export default function SignInChallengePage({ params }: PageProps) {
  return renderOnboardingPage(params);
}
