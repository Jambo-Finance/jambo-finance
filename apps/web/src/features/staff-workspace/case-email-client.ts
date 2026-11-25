'use client';

import { useEffect, useRef, useState } from 'react';
import { isSessionPolicyReason } from '../staff-session/http-client';
import { useWorkspace } from './context';
import type { WorkspaceController } from './controller';
import { createWorkspaceClient, WorkspaceRequestError } from './http-client';
import { readCaseEmailPage, readCaseEmailReceipt, type CaseEmailAction, type CaseEmailOperation,
  type CaseEmailPage } from './case-email-contract';

const client = createWorkspaceClient('/api/staff-workspace/case-email');
type Result = { phase: 'loading' | 'ready' | 'error' | 'denied'; data: CaseEmailPage | null;
  pending: boolean; feedback: 'queued' | 'failed' | 'uncertain' | null };
const loading: Result = { phase: 'loading', data: null, pending: false, feedback: null };
type Query = { mailboxId?: string; cursors: string[] };
const firstPage: Query = { cursors: [] };
const attempts = new WeakMap<WorkspaceController, { scope: string; ids: Map<string, string> }>();
function scopeOf(state: ReturnType<WorkspaceController['getSnapshot']>) {
  const a = state.admission;
  return state.phase === 'active' && state.reauthenticationKey === null && a?.membership.role === 'admin'
    ? JSON.stringify([a.viewer.userId, a.viewer.sessionId, a.membership.revision, a.sessionPolicy.signInId]) : null;
}
function current(controller: WorkspaceController, scope: string | null, epoch: number, signal: AbortSignal) {
  const phase = controller.session.getSnapshot().phase;
  const now = controller.getSnapshot();
  return !signal.aborted && !document.hidden && (phase === 'ready' || phase === 'warning')
    && scope !== null && scopeOf(now) === scope && now.epoch === epoch;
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

export function useCaseEmail() {
  const { controller, state: workspace, locale } = useWorkspace();
  const scope = scopeOf(workspace), epoch = workspace.epoch;
  const viewer = workspace.admission?.viewer;
  const userId = viewer?.userId, sessionId = viewer?.sessionId;
  const active = useRef<AbortController | null>(null), writing = useRef(false);
  const [selection, setSelection] = useState<{ scope: string | null; query: Query }>({ scope, query: firstPage });
  const query = selection.scope === scope ? selection.query : firstPage;
  const [generation, setGeneration] = useState(0);
  const [result, setResult] = useState<{ scope: string | null; epoch: number; value: Result }>({ scope, epoch, value: loading });
  const state = scope && result.scope === scope && result.epoch === epoch ? result.value : loading;

  useEffect(() => {
    if (!scope || !userId || !sessionId) return;
    const abort = new AbortController(); active.current = abort;
    const previous = attempts.get(controller);
    if (previous?.scope !== scope) attempts.delete(controller);
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      if (!current(controller, scope, epoch, abort.signal)) return;
      try {
        const data = readCaseEmailPage(await client.request('read', { viewer: { userId, sessionId },
          ...(query.mailboxId ? { mailboxId: query.mailboxId } : {}),
          ...(query.cursors.length ? { after: query.cursors.at(-1) } : {}) }, abort.signal, locale));
        if (!current(controller, scope, epoch, abort.signal)) return;
        if (data.viewer.userId !== userId || data.viewer.sessionId !== sessionId) { void controller.recheckSession(); return; }
        if (query.mailboxId && data.available && data.selectedMailboxId !== query.mailboxId) throw new Error('Mailbox changed.');
        const retained = attempts.get(controller);
        if (retained?.scope === scope) for (const job of data.operations) {
          const key = JSON.stringify([job.action, job.mailboxId, job.messageId]);
          if (['succeeded', 'failed'].includes(job.status) && retained.ids.get(key) === job.requestId) retained.ids.delete(key);
        }
        setResult(previous => ({ scope, epoch, value: { phase: 'ready', data, pending: previous.scope === scope
          && previous.epoch === epoch && previous.value.pending, feedback: previous.scope === scope
          && previous.epoch === epoch ? previous.value.feedback : null } }));
        if (data.operations.some(job => ['queued', 'running'].includes(job.status))) timer = setTimeout(() => { void read(); }, 1500);
      } catch (error) {
        if (!current(controller, scope, epoch, abort.signal) || admissionFailure(controller, error)) return;
        setResult({ scope, epoch, value: { ...loading,
          phase: error instanceof WorkspaceRequestError && error.status === 403 ? 'denied' : 'error' } });
      }
    }
    queueMicrotask(() => { void read(); });
    return () => { clearTimeout(timer); abort.abort(); };
  }, [controller, epoch, generation, locale, query, scope, sessionId, userId]);

  function refresh() { setGeneration(value => value + 1); }
  function changeQuery(next: Query) {
    active.current?.abort();
    setResult({ scope, epoch, value: loading }); setSelection({ scope, query: next });
  }
  function selectMailbox(mailboxId: string) {
    if (state.pending || !state.data?.mailboxes.some(row => row.id === mailboxId)) return;
    changeQuery({ mailboxId, cursors: [] });
  }
  function nextPage() {
    if (state.pending || !state.data?.nextAfter || !state.data.selectedMailboxId) return;
    changeQuery({ mailboxId: state.data.selectedMailboxId, cursors: [...query.cursors, state.data.nextAfter] });
  }
  function previousPage() {
    if (state.pending || !query.cursors.length || !state.data?.selectedMailboxId) return;
    changeQuery({ mailboxId: state.data.selectedMailboxId, cursors: query.cursors.slice(0, -1) });
  }

  async function run(action: CaseEmailAction, mailboxId: string, messageId: string | null = null): Promise<CaseEmailOperation | undefined> {
    const abort = active.current, data = state.data;
    if (!scope || !userId || !sessionId || !abort || writing.current || !data?.available
      || !current(controller, scope, epoch, abort.signal) || data.selectedMailboxId !== mailboxId) return;
    const row = data.messages.find(item => item.id === messageId);
    if (action === 'checkReplies' ? messageId !== null || !data.mailboxes.find(item => item.id === mailboxId)?.canCheckReplies
      : !row || !(action === 'retryOriginal' ? row.canRetry : action === 'verifyOriginal' && row.canVerify)) return;
    if (data.operations.some(job => job.action === action && job.messageId === messageId && ['queued', 'running'].includes(job.status))) return;
    let retained = attempts.get(controller);
    if (!retained || retained.scope !== scope) { retained = { scope, ids: new Map() }; attempts.set(controller, retained); }
    const key = JSON.stringify([action, mailboxId, messageId]);
    const requestId = retained.ids.get(key) ?? crypto.randomUUID(); retained.ids.set(key, requestId);
    writing.current = true;
    setResult(previous => ({ ...previous, value: { ...previous.value, pending: true, feedback: null } }));
    try {
      const receipt = readCaseEmailReceipt(await client.request('enqueue', { viewer: { userId, sessionId },
        action, mailboxId, messageId, requestId }, abort.signal, locale));
      if (!current(controller, scope, epoch, abort.signal)) return;
      if (receipt.viewer.userId !== userId || receipt.viewer.sessionId !== sessionId) { void controller.recheckSession(); return; }
      const job = receipt.operation;
      if (job.action !== action || job.mailboxId !== mailboxId || job.messageId !== messageId || job.requestId !== requestId) {
        throw new Error('Operation changed.');
      }
      // Keep this request ID until a fresh authoritative read proves completion.
      setResult(previous => ({ ...previous, value: { ...previous.value, pending: false,
        feedback: ['queued', 'running'].includes(job.status) ? 'queued' : job.status === 'failed' ? 'failed' : null,
        data: previous.value.data ? { ...previous.value.data,
          operations: [job, ...previous.value.data.operations.filter(item => item.id !== job.id)].slice(0, 25) } : null } }));
      refresh(); return job;
    } catch (error) {
      if (!current(controller, scope, epoch, abort.signal) || admissionFailure(controller, error)) return;
      if (error instanceof WorkspaceRequestError && error.status === 403) {
        setResult({ scope, epoch, value: { ...loading, phase: 'denied' } }); return;
      }
      setResult(previous => ({ ...previous, value: { ...previous.value, pending: false,
        feedback: error instanceof WorkspaceRequestError && [400, 409, 429].includes(error.status) ? 'failed' : 'uncertain' } }));
    } finally { writing.current = false; }
  }
  return { state, refresh, selectMailbox, nextPage, previousPage, hasPreviousPage: query.cursors.length > 0, run };
}
