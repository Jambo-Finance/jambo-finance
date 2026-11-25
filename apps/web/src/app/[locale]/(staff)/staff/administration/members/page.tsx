import { AdminMembersPage } from '@/features/staff-workspace/administration';
import { isLocalPreparationPilotEnabled } from '@/server/tax-filing-cases/preparation-pilot';

export default function MembersPage() {
  return <AdminMembersPage preparationEnabled={isLocalPreparationPilotEnabled()} />;
}
