import 'server-only';

import { selectApplicationSessionPolicy } from '../staff-session/policy-selection';
import type { SessionPolicyStatus } from '../../features/authentication/session-policy-contract';
import type { AuthenticationTransaction } from './transaction-scope';

/** Compatibility entry for Account consumers. All surfaces use the same current
 * server selection while holding the Auth user lock; timing is not admission. */
export async function selectAccountSessionPolicy(
  transaction: AuthenticationTransaction,
  userId: string,
): Promise<SessionPolicyStatus['policy']> {
  return selectApplicationSessionPolicy(transaction, userId);
}
