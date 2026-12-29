import 'server-only';

import { readHostedSpouseTargetSettings, readCustomerReleaseTargetStatus, readDevelopmentDraftTargetSettings, readDevelopmentPracticeTargetSettings,
  readDevelopmentUploadTargetSettings } from '../../scripts/customer-release-target.mjs';
import { getAuthenticationOrigin } from './authentication-access';

/** Opt in only after the operator has verified the separate customer database. */
export function readCustomerReleaseStatus(): 'not-selected' | 'ready' | 'unavailable' {
  return readCustomerReleaseTargetStatus(process.env, getAuthenticationOrigin());
}

export function readDevelopmentPracticeTarget(origin: string | undefined) {
  if (!origin || origin !== getAuthenticationOrigin()) return undefined;
  return readDevelopmentPracticeTargetSettings(process.env, origin);
}

export function readDevelopmentDraftTarget(origin: string | undefined) {
  if (!origin || origin !== getAuthenticationOrigin()) return undefined;
  return readDevelopmentDraftTargetSettings(process.env, origin);
}

export function readHostedSpouseTarget(origin: string | undefined) {
  if (!origin || origin !== getAuthenticationOrigin()) return;
  return readHostedSpouseTargetSettings(process.env, origin);
}

export function readDevelopmentUploadTarget(origin: string) {
  if (origin !== getAuthenticationOrigin()) return;
  return readDevelopmentUploadTargetSettings(process.env, origin);
}

type CustomerRegistrationPolicy = { state: 'development' | 'open' }
  | { state: 'blocked'; code: 'CUSTOMER_REGISTRATION_HELD' | 'CUSTOMER_RELEASE_UNAVAILABLE' };

/** A ready customer database can serve existing accounts while signup is held. */
export function readCustomerRegistrationPolicy(): CustomerRegistrationPolicy {
  const enabled = process.env.JAMBO_CUSTOMER_REGISTRATION_ENABLED;
  if (enabled !== undefined && enabled !== 'false' && enabled !== 'true') {
    return { state: 'blocked', code: 'CUSTOMER_RELEASE_UNAVAILABLE' };
  }

  const target = readCustomerReleaseStatus();
  if (target === 'unavailable' || (target === 'not-selected' && enabled === 'true')) {
    return { state: 'blocked', code: 'CUSTOMER_RELEASE_UNAVAILABLE' };
  }
  if (target === 'not-selected') return { state: 'development' };
  return enabled === 'true' ? { state: 'open' } : { state: 'blocked', code: 'CUSTOMER_REGISTRATION_HELD' };
}
