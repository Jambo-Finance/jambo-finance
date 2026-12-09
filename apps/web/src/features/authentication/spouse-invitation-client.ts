import { readAuthenticationResponse } from './authentication-response';
import { readAuthenticationContinuation, spouseIntakeContinuation, type SpouseIntakeContinuation } from './continuation';

export type SpouseInvitationViewer = Readonly<{ userId: string; sessionId: string }>;
export type SpouseInvitationResult =
  | { state: 'eligible' | 'unavailable' | 'sign-in-required' }
  | { state: 'accepted'; destination: SpouseIntakeContinuation };

export function readSpouseInvitationToken(value: string | string[] | undefined): string | null {
  // The last character has two padding bits in the unpadded encoding of 32 bytes.
  return typeof value === 'string' && value.length === 43 && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value)
    ? value : null;
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/** The Intake service owns admission. Only its current viewer can use a response. */
export async function readSpouseInvitation(
  token: string,
  viewer: SpouseInvitationViewer,
  signal: AbortSignal,
  requestId?: string,
): Promise<SpouseInvitationResult> {
  const operation = requestId === undefined ? 'spouse-invitation-status' : 'accept-spouse-invitation';
  const input = requestId === undefined ? { token } : { token, requestId, expectedViewer: viewer };
  const response = await fetch('/api/account/intake', {
    method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operation, input }),
  });
  if (response.status === 401) return { state: 'sign-in-required' };
  if (response.status === 403 || response.status === 404) return { state: 'unavailable' };
  if (!response.ok) throw new Error('Unconfirmed invitation response.');

  const result = await readAuthenticationResponse(response);
  const data = record(result) ? result.data : null;
  if (!record(data) || !record(data.viewer)
    || data.viewer.userId !== viewer.userId || data.viewer.sessionId !== viewer.sessionId) {
    return { state: 'sign-in-required' };
  }
  if (requestId === undefined) {
    if (data.state === 'eligible' || data.state === 'unavailable') return { state: data.state };
    if (data.state !== 'accepted') throw new Error('Unconfirmed invitation response.');
  }
  const href = data.href;
  if (typeof href === 'string') {
    const destination = readAuthenticationContinuation(new URLSearchParams([['next', href]]));
    if (destination === href && destination.endsWith('?participant=spouse')
      && (requestId === undefined || typeof data.taxFilingCaseId === 'string' && spouseIntakeContinuation(data.taxFilingCaseId) === destination)) {
      return { state: 'accepted', destination: destination as SpouseIntakeContinuation };
    }
  }
  throw new Error('Unconfirmed invitation destination.');
}
