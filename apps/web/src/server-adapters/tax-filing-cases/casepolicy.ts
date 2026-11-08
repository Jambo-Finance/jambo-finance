import 'server-only';

import { APIError } from 'better-auth/api';
import { and, eq, sql } from 'drizzle-orm';
import { session, twoFactor, user } from '../../database/authentication';
import type { TaxFilingCaseResourceAccess } from './context';

const versionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Bounded local setup assurance, not production idle/unlock/export policy.
 * The caller must already hold its Auth user and rechecked session SHARE locks.
 * Native factor/batch writers use the conflicting user lock, so this statement
 * sees their committed result when they won the lock order. No new locks or
 * default-connection Auth calls are introduced beneath the domain locks. */
export const recheckSetupForTaxFilingCase: TaxFilingCaseResourceAccess = async (transaction, binding) => {
  const [state] = await transaction.select({
    emailVerified: user.emailVerified,
    twoFactorEnabled: user.twoFactorEnabled,
    authenticatorVersion: user.authenticatorVersion,
    recoveryVersion: user.recoveryCodesVersion,
    acknowledgedVersion: user.recoveryCodesAcknowledgedVersion,
    factorMethod: session.factorMethod,
    factorTimeValid: sql<boolean>`${session.factorVerifiedAt} <= clock_timestamp()`,
    factorConfigured: sql<boolean>`(SELECT count(*) = 1 AND bool_and(${twoFactor.verified} IS TRUE)
      FROM ${twoFactor} WHERE ${twoFactor.userId} = ${user}.${sql.identifier('id')})`,
  }).from(user).innerJoin(session, and(eq(session.userId, user.id), eq(session.id, binding.sessionId)))
    .where(eq(user.id, binding.userId));

  if (!state || !state.emailVerified || state.twoFactorEnabled !== true || state.factorConfigured !== true
    || !state.authenticatorVersion || !versionPattern.test(state.authenticatorVersion)
    || !state.recoveryVersion || !versionPattern.test(state.recoveryVersion)
    || state.acknowledgedVersion !== state.recoveryVersion || state.factorTimeValid !== true
    || !['totp', 'passkey'].includes(state.factorMethod ?? '')) {
    throw new APIError('FORBIDDEN', {
      code: 'TAX_FILING_CASE_SETUP_REQUIRED', message: 'Account setup is required for this tax filing case.',
    });
  }
};
