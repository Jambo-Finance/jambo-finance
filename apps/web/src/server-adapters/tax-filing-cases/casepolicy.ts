import 'server-only';

import { recheckSessionAccess } from '../authentication/resource-session';
import { selectApplicationSessionPolicy } from '../staff-session/profile';
import type { TaxFilingCaseResourceAccess } from './context';

/** Profile selection is application-owned; assurance is Auth-owned. The caller
 * holds its user and native-session locks. Eligibility writers must take the
 * conflicting user NO KEY UPDATE lock before inserting/changing staff state.
 * Do not lock a staff row here ahead of the case service's sorted staff locks. */
export const recheckSetupForTaxFilingCase: TaxFilingCaseResourceAccess = async (transaction, binding) => {
  const policy = await selectApplicationSessionPolicy(transaction, binding.userId);
  await recheckSessionAccess(transaction, binding, { policy, action: 'resource' });
};
