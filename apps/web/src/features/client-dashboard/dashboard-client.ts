import { AccountRequestError, readAccountJson, readAccountProfile } from '../client-account/account-client';
import { isIntakeListResult } from '../client-account/intake-client';
import { readAccountSessionStatus } from '../staff-session/http-client';
import type { DashboardAdmission } from './dashboard-contract';

function invalidResponse(): never {
  throw new AccountRequestError('ACCOUNT_UNAVAILABLE', 502);
}

export function createDashboardClient() {
  return { async read(signal: AbortSignal): Promise<DashboardAdmission> {
    const value = await readAccountJson('/api/account/dashboard', signal, 65_536);
    const keys = ['session', 'profile', 'drafts', 'staffAccess'];
    if (value === null || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) return invalidResponse();

    const data = value as Record<string, unknown>;
    const session = readAccountSessionStatus(data.session);
    const { drafts, staffAccess } = data;
    if (typeof staffAccess !== 'boolean' || staffAccess && session.policy === 'client') return invalidResponse();
    if (session.state !== 'active' && session.state !== 'warning') {
      if (data.profile !== null || drafts !== null || staffAccess) return invalidResponse();
      return { session, profile: null, drafts: null, staffAccess: false };
    }

    const profile = readAccountProfile(data.profile);
    const sessionKeys = Object.keys(session) as (keyof typeof session)[];
    if (sessionKeys.some(key => session[key] !== profile.session[key])) return invalidResponse();
    if (drafts !== null && (!isIntakeListResult(drafts, true) || drafts.viewerUserId !== profile.viewer.userId)) return invalidResponse();
    return { session, profile, drafts, staffAccess };
  } };
}

export type DashboardClient = ReturnType<typeof createDashboardClient>;
