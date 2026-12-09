import { NormalIntakeEntryContent } from '@/features/client-account/case-intake-content';
import { clientIntakePageMetadata } from '@/features/client-account/page-settings';
import { getIntakeMockConfiguration } from '@/server/tax-filing-cases/intake-mock-runtime';
import { configuredSpouseIntakeCaseIds } from '@/server/tax-filing-cases/intake-spouse-configuration';

export const generateMetadata = clientIntakePageMetadata;

export default function IntakePage() {
  const mock = getIntakeMockConfiguration();
  const caseIds = mock?.caseIds ?? [];
  return <NormalIntakeEntryContent caseIds={caseIds} spouseCaseIds={configuredSpouseIntakeCaseIds(process.env, caseIds)} />;
}
