import 'server-only';

import { lockResourceSessionAccess, recheckSessionAccess } from '../authentication/session-access';
import { selectApplicationSessionPolicy } from '../staff-session/policy-selection';
import type { TaxFilingCaseResourceAccess, TaxFilingCaseStaffReadAccess } from './transactions';

/** Profile selection is application-owned; assurance is Auth-owned. The caller
 * holds its user and native-session locks. Eligibility writers must take the
 * conflicting user NO KEY UPDATE lock before inserting/changing staff state.
 * Do not lock a staff row here ahead of the case service's sorted staff locks. */
export const recheckTaxFilingCaseSessionAccess: TaxFilingCaseResourceAccess = async (transaction, binding) => {
  const policy = await selectApplicationSessionPolicy(transaction, binding.userId);
  await recheckSessionAccess(transaction, binding, { policy, action: 'resource' });
};

/** Keeps Auth's proof locked for one read; each checkpoint uses a fresh
 * database clock and rechecks the exact token and retained sign-in. */
export const lockTaxFilingCaseStaffReadAccess: TaxFilingCaseStaffReadAccess = async (transaction, binding) => {
  const guard = await lockResourceSessionAccess(transaction, binding, selectApplicationSessionPolicy);
  return async () => { await guard.assertCurrent(); };
};
