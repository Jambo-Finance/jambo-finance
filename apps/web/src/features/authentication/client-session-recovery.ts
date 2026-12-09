import { authenticationContinuationForPathname, defaultAuthenticationContinuation, readAuthenticationContinuation, type AuthenticationContinuation } from './continuation';
import { isUuidV4 } from '../../lib/route-identifiers';
import { readClientCasePath, readClientIntakePath } from '../tax-filing-cases/client-routes';

const key = 'jambo-finance:client-session-recovery';
const lifetimeMs = 15 * 60 * 1000;

type Target = { pathname: string; viewerUserId: string; draftId?: string; selectedDestination?: AuthenticationContinuation };
export type ClientSessionRecovery = Readonly<Target & {
  pathname: AuthenticationContinuation;
  expiresAt: number;
  state: 'pending' | 'admitted';
}>;

function recoveryPath(pathname: string): AuthenticationContinuation | null {
  const destination = authenticationContinuationForPathname(pathname);
  return destination && (readClientIntakePath(destination) || readClientCasePath(destination)
    || destination === '/account/support' || destination.startsWith('/account/support/'))
    ? destination : null;
}

function normalizeDraft(pathname: string, draftId: unknown): string | undefined | null {
  const intake = readClientIntakePath(pathname);
  if (!intake) return draftId === undefined ? undefined : null;
  if (draftId === undefined) return intake.caseId;
  if (typeof draftId !== 'string' || !isUuidV4(draftId)) return null;
  const id = draftId.toLowerCase();
  return intake.caseId && intake.caseId !== id ? null : id;
}

function selectedW2Destination(pathname: string, value: unknown): AuthenticationContinuation | undefined {
  if (typeof value !== 'string' || !value.startsWith(`${pathname}?w2=`)) return undefined;
  return readAuthenticationContinuation(new URLSearchParams([['next', value]])) ?? undefined;
}

function read(): ClientSessionRecovery | null {
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw || raw.length > 1024) return null;
    const value = JSON.parse(raw) as Partial<ClientSessionRecovery> | null;
    const pathname = typeof value?.pathname === 'string' ? recoveryPath(value.pathname) : null;
    const draftId = pathname ? normalizeDraft(pathname, value?.draftId) : null;
    if (!value || !pathname || draftId === null
      || typeof value.viewerUserId !== 'string' || !value.viewerUserId.trim() || value.viewerUserId.length > 256
      || (value.state !== 'pending' && value.state !== 'admitted')
      || typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt)
      || value.expiresAt <= Date.now() || value.expiresAt > Date.now() + lifetimeMs) {
      window.sessionStorage.removeItem(key); return null;
    }
    const selectedDestination = selectedW2Destination(pathname, value.selectedDestination);
    return { pathname, draftId, ...(selectedDestination && { selectedDestination }),
      viewerUserId: value.viewerUserId, expiresAt: value.expiresAt, state: value.state };
  } catch { return null; }
}

function write(intent: ClientSessionRecovery | null): boolean {
  try {
    if (intent) window.sessionStorage.setItem(key, JSON.stringify(intent));
    else window.sessionStorage.removeItem(key);
    return true;
  } catch { return false; }
}

/** Same-tab navigation hint only. Never store answers, credentials or session
 * proof here. Current server admission remains the authority on the next page. */
export function rememberClientRecovery(target: Target | null): boolean {
  const pathname = target && recoveryPath(target.pathname);
  const draftId = pathname ? normalizeDraft(pathname, target?.draftId) : null;
  if (!target || !pathname || draftId === null
    || !target.viewerUserId.trim() || target.viewerUserId.length > 256) {
    write(null); return false;
  }
  const selectedDestination = selectedW2Destination(pathname, target.selectedDestination);
  return write({ pathname, viewerUserId: target.viewerUserId, draftId, ...(selectedDestination && { selectedDestination }),
    expiresAt: Date.now() + lifetimeMs, state: 'pending' });
}

export function completeClientRecovery(viewerUserId: string | undefined): AuthenticationContinuation {
  const intent = read();
  if (intent?.state === 'pending' && intent.viewerUserId === viewerUserId && write({ ...intent, state: 'admitted' })) {
    return intent.selectedDestination ?? intent.pathname;
  }
  write(null);
  return defaultAuthenticationContinuation;
}

export function readAdmittedClientRecovery(pathname: string, viewerUserId?: string): ClientSessionRecovery | null {
  const intent = read();
  return intent?.state === 'admitted' && intent.pathname === recoveryPath(pathname)
    && (viewerUserId === undefined || intent.viewerUserId === viewerUserId) ? intent : null;
}

export function clearClientRecovery(intent: ClientSessionRecovery): void {
  const current = read();
  if (current && current.state === intent.state && current.pathname === intent.pathname
    && current.viewerUserId === intent.viewerUserId && current.draftId === intent.draftId
    && current.selectedDestination === intent.selectedDestination && current.expiresAt === intent.expiresAt) write(null);
}
