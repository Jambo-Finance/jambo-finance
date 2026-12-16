import { notFound } from 'next/navigation';
import { getAuthenticationOrigin } from '@/configuration/authentication-access';
import { WorkspacePreparationPage } from '@/features/staff-workspace/preparation';
import { isOrdinaryPreparationPickupConfigured } from '@/server/tax-filing-cases/ordinary-intake-review-runtime';
import { isLocalPreparationPilotEnabled } from '@/server/tax-filing-cases/preparation-pilot';

export default function StaffPreparationPage() {
  if (!isLocalPreparationPilotEnabled() && !isOrdinaryPreparationPickupConfigured(getAuthenticationOrigin())) notFound();
  return <WorkspacePreparationPage />;
}
