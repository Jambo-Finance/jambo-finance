import { NormalIntakeEntryContent } from '@/features/client-account/case-intake-content';
import { clientIntakePageMetadata } from '@/features/client-account/page-settings';
import { getIntakeMockConfiguration } from '@/server/tax-filing-cases/intake-mock-runtime';

export const generateMetadata = clientIntakePageMetadata;

export default function IntakePage() {
  const mock = getIntakeMockConfiguration();
  return <NormalIntakeEntryContent caseIds={mock?.caseIds ?? []} />;
}
