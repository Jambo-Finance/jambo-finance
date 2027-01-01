'use client';

import { useEffect, useRef, useState } from 'react';
import { isSessionPolicyReason } from '../staff-session/http-client';
import { useWorkspace } from '../staff-workspace/context';
import type { WorkspaceController } from '../staff-workspace/controller';
import { createWorkspaceClient, WorkspaceRequestError } from '../staff-workspace/http-client';
import { engineeringResponseMatchesViewer, readEngineeringHealthResponse, type EngineeringHealthReadResult } from './response';

const client = createWorkspaceClient('/api/staff-workspace/engineering-settings');
type Resource<Value> = { phase: 'loading' | 'ready' | 'error' | 'strong-sign-in'; data: Value | null };
type Result = { health: Resource<EngineeringHealthReadResult> };
const loading = (): Result => ({ health: { phase: 'loading', data: null } });

const reportRefreshMilliseconds = 60_000;

/** One read cycle at a time. Cancellation stops scheduled work, while the
 * caller's signal also aborts the current authorized request. */
export function scheduleEngineeringReportRefresh(signal: AbortSignal,
  canRead: () => boolean, read: () => Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    if (!signal.aborted) timer = setTimeout(() => { void run(); }, reportRefreshMilliseconds);
  }
  async function run() {
    timer = undefined;
    if (signal.aborted) return;
    try { if (canRead()) await read(); }
    finally { schedule(); }
  }
  function stop() { if (timer !== undefined) clearTimeout(timer); }
  signal.addEventListener('abort', stop, { once: true });
  schedule();
}

function scopeOf(state: ReturnType<WorkspaceController['getSnapshot']>) {
  const admission = state.admission;
  return state.phase === 'active' && state.reauthenticationKey === null && admission?.membership.role === 'admin'
    && admission.membership.state === 'active' && admission.sessionPolicy.signInId
    && ['active', 'warning'].includes(admission.sessionPolicy.state)
    ? JSON.stringify([admission.viewer.userId, admission.viewer.sessionId,
      admission.membership.revision, admission.sessionPolicy.signInId]) : null;
}
function current(controller: WorkspaceController, scope: string, epoch: number, signal: AbortSignal) {
  const state = controller.getSnapshot(), session = controller.session.getSnapshot();
  return !signal.aborted && !document.hidden && ['ready', 'warning'].includes(session.phase)
    && scopeOf(state) === scope && state.epoch === epoch;
}
function admissionFailure(controller: WorkspaceController, error: unknown) {
  if (!(error instanceof WorkspaceRequestError)) return false;
  if (error.status === 401 || error.code === 'WORKSPACE_CHANGED' || isSessionPolicyReason(error.code)) {
    void controller.recheckSession(); return true;
  }
  if (error.status === 403 && ['WORKSPACE_REQUIRED', 'WORKSPACE_ADMIN_REQUIRED'].includes(error.code)) {
    controller.denied(); return true;
  }
  return false;
}

export function useEngineeringSettings() {
  const { controller, state: workspace, locale } = useWorkspace();
  const scope = scopeOf(workspace), epoch = workspace.epoch;
  const userId = workspace.admission?.viewer.userId, sessionId = workspace.admission?.viewer.sessionId;
  const active = useRef<AbortController | null>(null);
  const [visible, setVisible] = useState(false), [generation, setGeneration] = useState(0);
  const [result, setResult] = useState<{ scope: string | null; epoch: number; value: Result }>({ scope, epoch, value: loading() });
  const state = scope && visible && result.scope === scope && result.epoch === epoch ? result.value : loading();

  useEffect(() => {
    let disposed = false, visibilityGeneration = 0;
    async function visibilityChanged() {
      const turn = ++visibilityGeneration;
      active.current?.abort();
      setVisible(false);
      setResult({ scope: null, epoch: -1, value: loading() });
      if (document.hidden) return;
      // Returning to a tab requires current server admission before another read.
      try { await controller.recheckSession(); }
      catch { return; }
      if (!disposed && turn === visibilityGeneration && !document.hidden) setVisible(true);
    }
    document.addEventListener('visibilitychange', visibilityChanged);
    queueMicrotask(() => { if (!disposed) setVisible(!document.hidden); });
    return () => {
      disposed = true; visibilityGeneration++;
      active.current?.abort();
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [controller]);

  useEffect(() => {
    if (!scope || !visible || !userId || !sessionId) return;
    const abort = new AbortController(); active.current = abort;
    function publish<Key extends keyof Result>(key: Key, value: Result[Key]) {
      if (!current(controller, scope!, epoch, abort.signal)) return;
      setResult(previous => ({ scope, epoch, value: {
        ...(previous.scope === scope && previous.epoch === epoch ? previous.value : loading()), [key]: value,
      } }));
    }
    async function read<Key extends keyof Result>(key: Key, operation: string, requestScope: string,
      decode: (value: unknown, viewerUserId: string, viewerSessionId: string) => Result[Key]['data']) {
      if (!current(controller, scope!, epoch, abort.signal)) return;
      try {
        const value = await client.request(operation, { scope: requestScope, expectedViewer: { userId, sessionId } }, abort.signal, locale);
        if (!current(controller, scope!, epoch, abort.signal)) return;
        if (!engineeringResponseMatchesViewer(value, userId!, sessionId!)) { void controller.recheckSession(); return; }
        const data = decode(value, userId!, sessionId!);
        publish(key, { phase: 'ready', data } as Result[Key]);
        return data;
      } catch (error) {
        if (!current(controller, scope!, epoch, abort.signal)) return;
        if (error instanceof WorkspaceRequestError && error.code === 'ENGINEERING_SETTINGS_STRONG_SIGN_IN_REQUIRED') {
          publish(key, { phase: 'strong-sign-in', data: null }); return;
        }
        if (admissionFailure(controller, error)) return;
        publish(key, { phase: 'error', data: null });
      }
    }
    queueMicrotask(() => {
      if (!current(controller, scope, epoch, abort.signal)) return;
      async function readReports() {
        await read('health', 'readHealth', 'system-health', readEngineeringHealthResponse);
      }
      void readReports().then(() => {
        if (!current(controller, scope, epoch, abort.signal)) return;
        scheduleEngineeringReportRefresh(abort.signal,
          () => current(controller, scope, epoch, abort.signal), readReports);
      });
    });
    return () => { abort.abort(); };
  }, [controller, epoch, generation, locale, scope, sessionId, userId, visible]);

  function refresh() {
    active.current?.abort();
    // A manual refresh can keep its own visible reading until the response.
    // Concealment, a new session or a new admission always drops it.
    setResult({ scope, epoch, value: { ...loading(), health: { phase: 'loading', data: state.health.data } } });
    setGeneration(value => value + 1);
  }

  return { state, refresh, allowed: !!scope && visible,
    reauthenticate() { active.current?.abort(); controller.reauthenticate('dialog'); } };
}
