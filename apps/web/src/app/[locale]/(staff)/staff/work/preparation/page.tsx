import { notFound } from 'next/navigation';
import { WorkspacePreparationPage } from '@/features/staff-workspace/preparation';
import { isLocalPreparationPilotEnabled } from '@/server/tax-filing-cases/preparation-pilot';

export default function StaffPreparationPage() {
  if (!isLocalPreparationPilotEnabled()) notFound();
  return <WorkspacePreparationPage />;
}
