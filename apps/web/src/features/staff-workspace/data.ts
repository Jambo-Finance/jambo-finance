'use client';

import { useEffect, useRef, useState } from 'react';
import { useWorkspace, workspaceError } from './context';
import { WorkspaceRequestError } from './http-client';

type ListOperation = 'listMembers' | 'listInvitations' | 'listAdminRemovalRequests';
type ListState<T> = { rows: T[]; nextAfter: string | null; loading: boolean; error: string | null; epoch: number };

/** Module reads share shell admission, cancellation and membership-generation checks. */
export function useWorkspaceList<T>(operation: ListOperation, field: 'members' | 'invitations' | 'requests') {
  const { controller, state, locale, labels } = useWorkspace();
  const epoch = state.epoch;
  const admitted = state.phase === 'active' && state.admission?.membership.role === 'admin';
  const userId = state.admission?.viewer.userId;
  const sessionId = state.admission?.viewer.sessionId;
  const sequence = useRef(0);
  const [query, setQuery] = useState<{ after?: string; version: number }>({ version: 0 });
  const [result, setResult] = useState<ListState<T>>({ rows: [], nextAfter: null, loading: true, error: null, epoch });

  useEffect(() => {
    if (!admitted) return;
    const abort = new AbortController(), generation = ++sequence.current;
    const current = () => !abort.signal.aborted && sequence.current === generation
      && controller.getSnapshot().phase === 'active' && controller.getSnapshot().epoch === epoch;
    async function read() {
      try {
        const entryPage = operation === 'listMembers' && query.version === 0 ? controller.readEntryMembersPage() : undefined;
        const page = entryPage ?? await controller.client.request<Record<string, unknown> & { viewer?: { userId: string; sessionId: string } }>(operation,
          { limit: 50, ...(query.after ? { after: query.after } : {}) }, abort.signal, locale);
        if (!current()) return;
        if (operation === 'listMembers' && (page.viewer?.userId !== userId || page.viewer?.sessionId !== sessionId)) {
          controller.denied(); return;
        }
        const rowsFromPage = (page as Record<string, unknown>)[field];
        if (!Array.isArray(rowsFromPage) || !(page.nextAfter === null || typeof page.nextAfter === 'string')
          || (page.nextAfter !== null && page.nextAfter === query.after)) {
          throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
        }
        const rows = rowsFromPage as T[], nextAfter = page.nextAfter as string | null;
        if (current()) setResult(previous => ({ rows: query.after && previous.epoch === epoch
          ? [...previous.rows, ...rows] : rows, nextAfter, loading: false, error: null, epoch }));
      } catch (error) {
        if (!current()) return;
        if (error instanceof WorkspaceRequestError && error.status === 401) { void controller.recheckSession(); return; }
        if (error instanceof WorkspaceRequestError && error.status === 403) { controller.denied(); return; }
        setResult(previous => ({ ...previous, loading: false, error: workspaceError(labels, error), epoch }));
      }
    }
    // A replayed mount is canceled before it dispatches a directory request.
    queueMicrotask(() => { if (current()) void read(); });
    return () => abort.abort();
  }, [admitted, controller, epoch, field, labels, locale, operation, query, sessionId, userId]);

  function refresh() {
    sequence.current++;
    setResult({ rows: [], nextAfter: null, loading: true, error: null, epoch });
    setQuery(previous => ({ version: previous.version + 1 }));
  }
  function loadMore() {
    if (result.loading || !result.nextAfter || result.epoch !== epoch) return;
    sequence.current++;
    setResult(previous => ({ ...previous, loading: true, error: null }));
    setQuery(previous => ({ after: result.nextAfter!, version: previous.version + 1 }));
  }
  const visible = admitted && result.epoch === epoch;
  return { rows: visible ? result.rows : [], nextAfter: visible ? result.nextAfter : null,
    loading: visible ? result.loading : admitted, error: visible ? result.error : null, refresh, loadMore };
}
