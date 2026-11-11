import type { IdentityClient, IdentityErrorCode, IdentityStatusResult } from './contracts';
import { IdentityRequestError, validIdentityStatus } from './http-client';

export type IdentitySnapshot = Readonly<{
  phase: 'concealed' | 'checking' | 'ready' | 'unavailable';
  status: IdentityStatusResult | null;
  error: IdentityErrorCode | null;
}>;
const initial: IdentitySnapshot = Object.freeze({ phase: 'concealed', status: null, error: null });

/** Memory-only status reader. It never collects identity inputs or grants access. */
export function createIdentityController(client: IdentityClient, options: { onAccessDenied?: () => void } = {}) {
  let state = initial, generation = 0, disposed = false;
  let onAccessDenied = options.onAccessDenied;
  let binding: { viewerUserId: string; taxFilingCaseId: string } | null = null;
  let request: AbortController | null = null;
  const listeners = new Set<() => void>();
  function update(next: IdentitySnapshot) {
    if (disposed) return;
    state = Object.freeze(next); listeners.forEach(listener => listener());
  }
  function conceal() {
    generation++; request?.abort(); request = null; binding = null; update(initial);
  }
  function denied() { conceal(); onAccessDenied?.(); }
  async function open(viewerUserId: string, taxFilingCaseId: string) {
    if (disposed) return;
    generation++; request?.abort();
    const epoch = generation, active = request = new AbortController();
    binding = { viewerUserId, taxFilingCaseId };
    const current = () => !disposed && epoch === generation && !active.signal.aborted;
    update({ phase: 'checking', status: null, error: null });
    if (!current()) return;
    if (!viewerUserId.trim() || viewerUserId.length > 256) {
      update({ phase: 'unavailable', status: null, error: 'INVALID_REQUEST' }); return;
    }
    try {
      const result = await client.read(taxFilingCaseId, active.signal);
      if (!current()) return;
      if (!validIdentityStatus(result)) throw new IdentityRequestError('IDENTITY_UNAVAILABLE', 502);
      if (result.viewerUserId !== viewerUserId || result.taxFilingCaseId !== taxFilingCaseId) { denied(); return; }
      update({ phase: 'ready', status: Object.freeze({ ...result,
        submission: result.submission ? Object.freeze({ ...result.submission }) : null }), error: null });
    } catch (error) {
      if (!current()) return;
      if (error instanceof IdentityRequestError && [401, 403].includes(error.statusCode)) { denied(); return; }
      update({ phase: 'unavailable', status: null, error: error instanceof IdentityRequestError ? error.code : 'IDENTITY_UNAVAILABLE' });
    }
  }
  return {
    getSnapshot: () => state,
    getServerSnapshot: () => initial,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setOnAccessDenied(callback: (() => void) | undefined) { if (!disposed) onAccessDenied = callback; },
    open,
    async refresh() { if (binding) await open(binding.viewerUserId, binding.taxFilingCaseId); },
    conceal,
    dispose() {
      if (disposed) return;
      generation++; request?.abort(); request = null; binding = null;
      state = initial; disposed = true; onAccessDenied = undefined;
      listeners.forEach(listener => listener()); listeners.clear();
    },
  };
}
