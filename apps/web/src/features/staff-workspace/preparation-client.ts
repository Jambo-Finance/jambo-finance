'use client';

import { useEffect, useRef, useState } from 'react';
import { isUuid } from '@/lib/route-identifiers';
import { isSessionPolicyReason } from '../staff-session/http-client';
import { useWorkspace } from './context';
import type { WorkspaceController } from './controller';
import { createWorkspaceClient, WorkspaceRequestError } from './http-client';

const client = createWorkspaceClient('/api/staff-workspace/preparation');
const states = ['pending', 'assigned', 'declined', 'withdrawn', 'expired', 'ineligible'] as const;
type PickupState = typeof states[number];
type Viewer = { userId: string; sessionId: string };
type CaseRow = { caseId: string; taxYear: number };
type AvailableRow = CaseRow & { level: 'senior' | 'junior' };
type RequestRow = CaseRow & {
  id: string; requesterName: string | null; state: PickupState;
  requestedAt: string | null; expiresAt: string | null;
  flaggedForOperations: boolean; canActivateBackup: boolean;
};
export type PreparationData = {
  viewer: Viewer; available: AvailableRow[]; mine: RequestRow[]; approvals: RequestRow[]; operations: RequestRow[];
};
export type PreparationAction = { operation: 'pickup'; caseId: string }
  | { operation: 'approve' | 'decline' | 'withdraw' | 'activateBackup'; id: string };
type Feedback = 'conflict' | 'unavailable' | 'updated' | Pick<RequestRow, 'id' | 'caseId'> | null;
type Result = { phase: 'loading' | 'error' | 'denied' | 'ready'; data: PreparationData | null; pending: PreparationAction | null; feedback: Feedback };
const loading: Result = { phase: 'loading', data: null, pending: null, feedback: null };

const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const uuid = (value: unknown): value is string => typeof value === 'string' && isUuid(value);
const instant = (value: unknown) => value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
const pickupState = (value: unknown): value is PickupState => states.some(state => state === value);
const caseRow = (value: unknown): value is CaseRow & Record<string, unknown> => record(value) && uuid(value.caseId)
  && Number.isSafeInteger(value.taxYear);
const availableRow = (value: unknown): value is AvailableRow => caseRow(value) && (value.level === 'senior' || value.level === 'junior');
const requestRow = (value: unknown): value is RequestRow => caseRow(value) && uuid(value.id) && pickupState(value.state)
  && (value.requesterName === null || typeof value.requesterName === 'string') && instant(value.requestedAt) && instant(value.expiresAt)
  && typeof value.flaggedForOperations === 'boolean' && typeof value.canActivateBackup === 'boolean';

function readData(value: unknown): PreparationData {
  if (!record(value) || !record(value.viewer) || typeof value.viewer.userId !== 'string' || typeof value.viewer.sessionId !== 'string'
    || !Array.isArray(value.available) || !value.available.every(availableRow)
    || !Array.isArray(value.mine) || !value.mine.every(requestRow)
    || !Array.isArray(value.approvals) || !value.approvals.every(requestRow)
    || !Array.isArray(value.operations) || !value.operations.every(requestRow)) {
    throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
  }
  return { viewer: { userId: value.viewer.userId, sessionId: value.viewer.sessionId }, available: value.available,
    mine: value.mine, approvals: value.approvals, operations: value.operations };
}

// A hidden tab unmounts the page. Keep action and request identifiers for the same admitted sign-in.
const attempts = new WeakMap<WorkspaceController, { scope: string; ids: Map<string, string> }>();
function admissionScope(snapshot: ReturnType<WorkspaceController['getSnapshot']>) {
  const admission = snapshot.admission;
  return snapshot.phase === 'active' && snapshot.reauthenticationKey === null && admission
    ? JSON.stringify([admission.viewer.userId, admission.viewer.sessionId, admission.membership.revision, admission.sessionPolicy.signInId])
    : null;
}

export function usePreparation() {
  const { controller, state: workspace, locale } = useWorkspace();
  const scope = admissionScope(workspace), epoch = workspace.epoch;
  const userId = workspace.admission?.viewer.userId, sessionId = workspace.admission?.viewer.sessionId;
  const active = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const [generation, setGeneration] = useState(0);
  const [result, setResult] = useState<{ scope: string | null; epoch: number; state: Result }>({ scope, epoch, state: loading });
  const state = scope !== null && result.scope === scope && result.epoch === epoch ? result.state : loading;

  function reload(feedback: Feedback = null) {
    active.current?.abort();
    setResult({ scope, epoch, state: { ...loading, feedback } });
    setGeneration(previous => previous + 1);
  }

  useEffect(() => {
    if (!scope) return;
    const abort = new AbortController();
    active.current = abort;
    const previous = attempts.get(controller);
    if (previous && previous.scope !== scope) attempts.delete(controller);
    async function read() {
      if (!current(controller, scope, epoch, abort.signal)) return;
      try {
        const data = readData(await client.request<unknown>('read', {}, abort.signal, locale));
        if (!current(controller, scope, epoch, abort.signal)) return;
        if (data.viewer.userId !== userId || data.viewer.sessionId !== sessionId) {
          void controller.recheckSession();
          return;
        }
        setResult(previous => ({ scope, epoch, state: { phase: 'ready', data, pending: null,
          feedback: previous.scope === scope && previous.epoch === epoch ? previous.state.feedback : null } }));
      } catch (error) {
        if (!current(controller, scope, epoch, abort.signal)) return;
        if (handleAdmissionFailure(controller, error)) return;
        const denied = error instanceof WorkspaceRequestError && error.status === 403;
        setResult({ scope, epoch, state: { ...loading, phase: denied ? 'denied' : 'error' } });
      }
    }
    queueMicrotask(() => { void read(); });
    return () => abort.abort();
  }, [controller, epoch, generation, locale, scope, sessionId, userId]);

  async function perform(action: PreparationAction) {
    const signal = active.current?.signal;
    if (writing.current || state.phase !== 'ready' || !scope || !userId || !sessionId || !signal
      || !current(controller, scope, epoch, signal)) return;
    const { operation, ...input } = action;
    const id = 'id' in input ? input.id : input.caseId;
    const key = `${operation}:${id}`;
    let attempt = attempts.get(controller);
    if (attempt?.scope !== scope) {
      attempt = { scope, ids: new Map() };
      attempts.set(controller, attempt);
    }
    const requestId = attempt.ids.get(key) ?? crypto.randomUUID();
    attempt.ids.set(key, requestId);
    writing.current = true;
    setResult({ scope, epoch, state: { ...state, pending: action, feedback: null } });
    try {
      const receipt = await client.request<unknown>(operation,
        { ...input, requestId, expectedViewerUserId: userId, expectedViewerSessionId: sessionId }, signal, locale);
      if (!current(controller, scope, epoch, signal)) return;
      if (!record(receipt) || !uuid(receipt.id) || !uuid(receipt.caseId) || !pickupState(receipt.state)
        || !record(receipt.viewer) || (operation === 'pickup' ? receipt.caseId !== id : receipt.id !== id)) {
        throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
      }
      if (receipt.viewer.userId !== userId || receipt.viewer.sessionId !== sessionId) {
        void controller.recheckSession();
        return;
      }
      attempt.ids.delete(key);
      reload(operation === 'pickup' ? { id: receipt.id, caseId: receipt.caseId } : 'updated');
    } catch (error) {
      if (!current(controller, scope, epoch, signal)) return;
      if (handleAdmissionFailure(controller, error)) return;
      if (error instanceof WorkspaceRequestError) {
        if (error.status === 409 || error.status === 403) {
          attempt.ids.delete(key);
          reload('conflict');
          return;
        }
      }
      setResult({ scope, epoch, state: { ...state, pending: null, feedback: 'unavailable' } });
    } finally { writing.current = false; }
  }

  return { state, perform, retry: () => { if (!writing.current) reload(); } };
}

function handleAdmissionFailure(controller: WorkspaceController, error: unknown) {
  if (!(error instanceof WorkspaceRequestError)) return false;
  if (error.status === 401 || error.code === 'WORKSPACE_CHANGED' || isSessionPolicyReason(error.code)) {
    void controller.recheckSession();
    return true;
  }
  if (error.status === 403 && error.code === 'WORKSPACE_REQUIRED') { controller.denied(); return true; }
  return false;
}

function current(controller: WorkspaceController, scope: string | null, epoch: number, signal: AbortSignal) {
  if (signal.aborted || document.hidden) return false;
  const snapshot = controller.getSnapshot();
  const session = controller.session.getSnapshot().phase;
  return (session === 'ready' || session === 'warning') && snapshot.epoch === epoch && admissionScope(snapshot) === scope;
}
