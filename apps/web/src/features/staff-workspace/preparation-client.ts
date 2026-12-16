'use client';

import { useEffect, useRef, useState } from 'react';
import { isUuid, isUuidV4 } from '@/lib/route-identifiers';
import { isSessionPolicyReason } from '../staff-session/http-client';
import { useWorkspace } from './context';
import type { WorkspaceController } from './controller';
import { createWorkspaceClient, WorkspaceRequestError } from './http-client';

const client = createWorkspaceClient('/api/staff-workspace/preparation');
const states = ['pending', 'assigned', 'declined', 'withdrawn', 'expired', 'ineligible', 'transferred'] as const;
type PickupState = typeof states[number];
type Viewer = { userId: string; sessionId: string };
type CaseRow = { caseId: string; taxYear: number };
type AvailableRow = CaseRow & { level: 'senior' | 'junior' };
type RequestRow = CaseRow & {
  id: string; requesterName: string | null; state: PickupState;
  requestedAt: string | null; expiresAt: string | null;
  flaggedForOperations: boolean; canActivateBackup: boolean; sourceAssignmentId: string | null;
  intakeSubmissionId?: string;
};
type PreparationPerson = { userId: string; fullName: string };
export type PreparationCandidate = PreparationPerson & { level: 'senior' | 'junior' };
export type PreparationAssignment = CaseRow & {
  assignmentId: string; responsiblePreparer: PreparationPerson; contributors: PreparationPerson[];
  canJoin: boolean; canTakeOver: boolean; canReassign: boolean;
  pendingTransfer: { id: string; fullName: string; expiresAt: string } | null;
};
export type PreparationData = {
  viewer: Viewer; available: AvailableRow[]; mine: RequestRow[]; approvals: RequestRow[]; operations: RequestRow[];
  assigned: PreparationAssignment[];
};
export type PreparationAction = { operation: 'pickup'; caseId: string }
  | { operation: 'approve' | 'decline' | 'withdraw' | 'activateBackup'; id: string }
  | { operation: 'join' | 'takeOver'; assignmentId: string }
  | { operation: 'reassign'; assignmentId: string; targetUserId: string };
type ActionOutcome = 'updated' | 'conflict' | 'unavailable' | undefined;
const assignmentUpdates = { join: 'joined', takeOver: 'takenOver', reassign: 'reassigned' } as const;
type Feedback = 'conflict' | 'unavailable' | 'updated' | 'reassignmentPending' | typeof assignmentUpdates[keyof typeof assignmentUpdates]
  | Pick<RequestRow, 'id' | 'caseId'> | null;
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
  && (value.sourceAssignmentId === null || uuid(value.sourceAssignmentId))
  && typeof value.flaggedForOperations === 'boolean' && typeof value.canActivateBackup === 'boolean'
  && (value.intakeSubmissionId === undefined || value.state === 'assigned' && isUuidV4(value.caseId)
    && typeof value.intakeSubmissionId === 'string' && isUuidV4(value.intakeSubmissionId));
const preparer = (value: unknown): value is PreparationPerson & Record<string, unknown> => record(value)
  && typeof value.userId === 'string' && Boolean(value.userId)
  && typeof value.fullName === 'string';
const candidate = (value: unknown): value is PreparationCandidate => preparer(value) && (value.level === 'senior' || value.level === 'junior');
const pendingTransfer = (value: unknown): boolean => value === null || record(value) && uuid(value.id)
  && typeof value.fullName === 'string' && typeof value.expiresAt === 'string' && instant(value.expiresAt);
const assignmentRow = (value: unknown): value is PreparationAssignment => caseRow(value) && uuid(value.assignmentId)
  && preparer(value.responsiblePreparer) && Array.isArray(value.contributors) && value.contributors.every(preparer)
  && typeof value.canJoin === 'boolean' && typeof value.canTakeOver === 'boolean' && typeof value.canReassign === 'boolean'
  && pendingTransfer(value.pendingTransfer);

function readData(value: unknown): PreparationData {
  if (!record(value) || !record(value.viewer) || typeof value.viewer.userId !== 'string' || typeof value.viewer.sessionId !== 'string'
    || !Array.isArray(value.available) || !value.available.every(availableRow)
    || !Array.isArray(value.mine) || !value.mine.every(requestRow)
    || !Array.isArray(value.approvals) || !value.approvals.every(requestRow)
    || !Array.isArray(value.operations) || !value.operations.every(requestRow)
    || !Array.isArray(value.assigned) || !value.assigned.every(assignmentRow)) {
    throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
  }
  return { viewer: { userId: value.viewer.userId, sessionId: value.viewer.sessionId }, available: value.available,
    mine: value.mine, approvals: value.approvals, operations: value.operations, assigned: value.assigned };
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

  async function loadCandidates(assignmentId: string, selectionSignal: AbortSignal): Promise<PreparationCandidate[] | 'conflict' | undefined> {
    if (!active.current || !userId || !sessionId || !scope
      || !state.data?.assigned.some(row => row.assignmentId === assignmentId && row.canReassign)) return;
    const signal = AbortSignal.any([active.current.signal, selectionSignal]);
    if (!current(controller, scope, epoch, signal)) return;
    try {
      const data = await client.request<unknown>('transferCandidates',
        { assignmentId, expectedViewerUserId: userId, expectedViewerSessionId: sessionId }, signal, locale);
      if (!current(controller, scope, epoch, signal)) return;
      if (!record(data) || data.assignmentId !== assignmentId || !record(data.viewer)
        || !Array.isArray(data.candidates) || !data.candidates.every(candidate)) {
        throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
      }
      if (data.viewer.userId !== userId || data.viewer.sessionId !== sessionId) {
        void controller.recheckSession();
        return;
      }
      return data.candidates;
    } catch (error) {
      if (!current(controller, scope, epoch, signal) || handleAdmissionFailure(controller, error)) return;
      if (error instanceof WorkspaceRequestError && (error.status === 403 || error.status === 409)) {
        reload('conflict');
        return 'conflict';
      }
      throw error;
    }
  }

  async function perform(action: PreparationAction): Promise<ActionOutcome> {
    const signal = active.current?.signal;
    if (writing.current || state.phase !== 'ready' || !scope || !userId || !sessionId || !signal
      || !current(controller, scope, epoch, signal)) return;
    const { operation, ...input } = action;
    let caseId: string | undefined, existingId: string | undefined;
    if ('assignmentId' in action) {
      const row = state.data?.assigned.find(row => row.assignmentId === action.assignmentId);
      if (!row || !(action.operation === 'join' ? row.canJoin : action.operation === 'takeOver' ? row.canTakeOver : row.canReassign)) return;
      caseId = row.caseId;
      if (action.operation === 'join') existingId = action.assignmentId;
    } else if ('caseId' in action) caseId = action.caseId;
    else existingId = action.id;
    const key = JSON.stringify([operation, 'assignmentId' in action ? action.assignmentId : existingId ?? caseId,
      operation === 'reassign' ? action.targetUserId : null]);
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
        || !record(receipt.viewer) || (caseId !== undefined && receipt.caseId !== caseId)
        || (existingId !== undefined && receipt.id !== existingId)) {
        throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
      }
      if (receipt.viewer.userId !== userId || receipt.viewer.sessionId !== sessionId) {
        void controller.recheckSession();
        return;
      }
      attempt.ids.delete(key);
      const approvingTransfer = operation === 'approve' && state.data?.approvals.some(row => row.id === existingId && row.sourceAssignmentId);
      const feedback = operation === 'pickup' ? { id: receipt.id, caseId: receipt.caseId }
        : operation === 'reassign' && receipt.state === 'pending' ? 'reassignmentPending'
        : approvingTransfer && receipt.state === 'assigned' ? 'reassigned'
        : 'assignmentId' in action && receipt.state === 'assigned' ? assignmentUpdates[action.operation] : 'updated';
      reload(feedback);
      return 'updated';
    } catch (error) {
      if (!current(controller, scope, epoch, signal)) return;
      if (handleAdmissionFailure(controller, error)) return;
      if (error instanceof WorkspaceRequestError) {
        if (error.status === 409 || error.status === 403) {
          attempt.ids.delete(key);
          reload('conflict');
          return 'conflict';
        }
      }
      setResult({ scope, epoch, state: { ...state, pending: null, feedback: 'unavailable' } });
      return 'unavailable';
    } finally { writing.current = false; }
  }

  return { state, perform, loadCandidates, retry: () => { if (!writing.current) reload(); } };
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
