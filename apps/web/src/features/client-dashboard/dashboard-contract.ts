import type { AccountProfile } from '../authentication/account-contract';
import type { SessionPolicyStatus } from '../authentication/session-policy-contract';
import type { IntakeListResult } from '../client-account/intake-contracts';
import type { ClientCaseViewRecord } from './case-view-contract';

export type DashboardAdmission = {
  session: SessionPolicyStatus;
  profile: AccountProfile | null;
  drafts: IntakeListResult | null;
  staffAccess: boolean;
  caseView?: ClientCaseViewRecord;
};
