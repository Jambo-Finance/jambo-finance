import type { WorkspaceAdmission, WorkspaceCaseStaffNoticePage, WorkspaceEntry, WorkspaceEntryTarget } from '@/server/staff-workspace/contracts';
import { isUuid } from '../../lib/route-identifiers';
import { readStaffSessionStatus } from '../staff-session/http-client';
import { readConversationListResponse } from '../tax-filing-cases/list-client';

export class WorkspaceRequestError extends Error {
  constructor(public readonly code: string, public readonly status: number) {
    super('Staff Workspace request failed.');
  }

  get statusCode() { return this.status; }
}

export function readWorkspaceCaseStaffNotices(value: unknown): WorkspaceCaseStaffNoticePage {
  const invalid = () => { throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const page = value as Partial<WorkspaceCaseStaffNoticePage>;
  if (Object.keys(page).sort().join(',') !== 'nextAfterId,notices,viewerSessionId,viewerUserId'
    || typeof page.viewerUserId !== 'string' || !page.viewerUserId || typeof page.viewerSessionId !== 'string' || !page.viewerSessionId
    || !Array.isArray(page.notices) || page.notices.length > 25
    || page.notices.some(notice => !notice || typeof notice !== 'object' || Array.isArray(notice)
      || Object.keys(notice).sort().join(',') !== 'createdAt,id,kind,taxFilingCaseId'
      || typeof notice.id !== 'string' || !isUuid(notice.id)
      || typeof notice.taxFilingCaseId !== 'string' || !isUuid(notice.taxFilingCaseId)
      || !['assigned', 'client-reply'].includes(notice.kind)
      || typeof notice.createdAt !== 'string' || notice.createdAt.length > 40 || !Number.isFinite(Date.parse(notice.createdAt))
      || new Date(notice.createdAt).toISOString() !== notice.createdAt)
    || new Set(page.notices.map(notice => notice.id)).size !== page.notices.length
    || !(page.nextAfterId === null || typeof page.nextAfterId === 'string' && isUuid(page.nextAfterId)
      && page.nextAfterId === page.notices.at(-1)?.id)) return invalid();
  return page as WorkspaceCaseStaffNoticePage;
}

function validSummaryCount(value: number | null, allowed: boolean, maximum = Number.MAX_SAFE_INTEGER) {
  return allowed ? value !== null && Number.isSafeInteger(value) && value >= 0 && value <= maximum : value === null;
}

export type WorkspaceClient = ReturnType<typeof createWorkspaceClient>;
export function createWorkspaceClient(endpoint = '/api/staff-workspace') {
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(endpoint)) {
    throw new Error('A same-origin workspace endpoint is required.');
  }
  async function request<Result>(operation: string, input: object = {}, signal?: AbortSignal, locale: 'en' | 'sw' = 'en',
    maximumBytes = 262_144): Promise<Result> {
    const timeout = AbortSignal.timeout(15_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: requestSignal,
        headers: { accept: 'application/json', 'content-type': 'application/json', 'x-jambo-finance-locale': locale },
        body: JSON.stringify({ operation, input }),
      });
    } catch {
      signal?.throwIfAborted();
      throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 503);
    }
    if (response.redirected || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
      throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = []; let bytes = 0;
    try {
      while (true) {
        requestSignal.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > maximumBytes) throw new Error('Response too large.');
        chunks.push(chunk.value);
      }
    } catch {
      signal?.throwIfAborted();
      throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
    } finally {
      void reader.cancel().catch(() => {}); reader.releaseLock();
    }
    let value: unknown;
    try {
      const joined = new Uint8Array(bytes); let offset = 0;
      for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(joined));
    } catch { throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502); }
    signal?.throwIfAborted();
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
    if (!response.ok) {
      const code = 'code' in value && typeof value.code === 'string' ? value.code : 'WORKSPACE_UNAVAILABLE';
      throw new WorkspaceRequestError(code, response.status);
    }
    if (!('data' in value)) throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
    return value.data as Result;
  }
  function validateAdmission(data: WorkspaceAdmission | null) {
    if (!data || !data.viewer || Object.keys(data.viewer).sort().join(',') !== 'email,fullName,sessionId,userId'
      || typeof data.viewer.userId !== 'string' || !data.viewer.userId
      || typeof data.viewer.sessionId !== 'string' || !data.viewer.sessionId
      || typeof data.viewer.email !== 'string' || !(data.viewer.fullName === null || typeof data.viewer.fullName === 'string')
      || !data.membership || !['admin', 'staff'].includes(data.membership.role) || data.membership.state !== 'active'
      || !Number.isSafeInteger(data.membership.revision) || data.membership.revision < 1
      || !data.capabilities || typeof data.capabilities.caseConversations !== 'boolean'
      || typeof data.capabilities.manageCaseConversations !== 'boolean'
      || typeof data.capabilities.generalSupport !== 'boolean'
      || typeof data.capabilities.manageGeneralSupport !== 'boolean'
      || data.capabilities.manageGeneralSupport && (!data.capabilities.generalSupport || data.membership.role !== 'admin')
      || !data.sessionPolicy || !['admin', 'staff'].includes(data.sessionPolicy.policy)
      || !['active', 'warning'].includes(data.sessionPolicy.state)) {
      throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
    }
    return data;
  }
  async function admission(signal?: AbortSignal) {
    return validateAdmission(await request<WorkspaceAdmission>('admission', {}, signal));
  }
  async function entry(signal: AbortSignal, target?: WorkspaceEntryTarget): Promise<WorkspaceEntry> {
    const requestMembers = target !== undefined && 'members' in target;
    const requestOverview = target !== undefined && 'overview' in target;
    const caseTarget = target && !('members' in target) && !('overview' in target) ? target : undefined;
    const input = requestMembers ? { members: true } : requestOverview ? { overview: true } : caseTarget ? { case: caseTarget } : {};
    // A first page can contain 25 bounded case messages, including JSON escapes.
    const data = await request<WorkspaceEntry>('entry', input, signal, 'en',
      caseTarget?.taxFilingCaseId ? 6 * 1024 * 1024 : undefined);
    const sessionPolicy = readStaffSessionStatus(data?.sessionPolicy);
    if (sessionPolicy.state !== 'active' && sessionPolicy.state !== 'warning') {
      if (data.admission !== null || data.case !== undefined || data.membersPage !== undefined || data.overviewSummary !== undefined) {
        throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
      }
      return { sessionPolicy, admission: null };
    }
    const admitted = validateAdmission(data.admission);
    if (admitted.sessionPolicy.signInId !== sessionPolicy.signInId || admitted.sessionPolicy.revision !== sessionPolicy.revision
      || admitted.sessionPolicy.policy !== sessionPolicy.policy || admitted.sessionPolicy.state !== sessionPolicy.state) {
      throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
    }
    const result = data.case;
    if (result !== undefined) {
      if (!caseTarget || !admitted.capabilities.caseConversations || !result
        || result.kind !== (caseTarget.taxFilingCaseId ? 'conversation' : 'inbox')) {
        throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
      }
      if ('status' in result) {
        if (![403, 409].includes(result.status)) throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
      } else if (!result.data || result.data.viewerUserId !== admitted.viewer.userId
        || (result.kind === 'conversation' && result.data.workspace?.taxFilingCase?.id !== caseTarget.taxFilingCaseId?.toLowerCase())
        || (result.kind === 'inbox' && result.data.scope !== (admitted.capabilities.manageCaseConversations ? 'manager' : 'staff'))) {
        throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
      }
      if (result.kind === 'inbox' && 'data' in result) {
        readConversationListResponse(result.data, admitted.capabilities.manageCaseConversations ? 'manager' : 'staff');
      }
    }
    const membersPage = data.membersPage;
    if (membersPage !== undefined && (!requestMembers || admitted.membership.role !== 'admin'
      || membersPage?.viewer?.userId !== admitted.viewer.userId || membersPage.viewer.sessionId !== admitted.viewer.sessionId
      || !Array.isArray(membersPage.members) || membersPage.members.length > 50
      || membersPage.members.some(member => !member || typeof member.userId !== 'string' || !member.userId
        || !(member.fullName === null || typeof member.fullName === 'string') || typeof member.email !== 'string'
        || typeof member.emailVerified !== 'boolean' || typeof member.canHandleCaseConversations !== 'boolean'
        || !['admin', 'staff'].includes(member.role) || !['active', 'revoked'].includes(member.state)
        || !Number.isSafeInteger(member.revision) || member.revision < 1)
      || (membersPage.nextAfter !== null && (membersPage.members.length !== 50
        || membersPage.nextAfter !== membersPage.members.at(-1)?.userId)))) {
      throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
    }
    const overviewSummary = data.overviewSummary;
    if (overviewSummary !== undefined) {
      const admin = admitted.membership.role === 'admin';
      const caseConversations = admitted.capabilities.caseConversations;
      if (!requestOverview || (!admin && !caseConversations)
        || overviewSummary?.viewer?.userId !== admitted.viewer.userId || overviewSummary.viewer.sessionId !== admitted.viewer.sessionId
        || !validSummaryCount(overviewSummary.activeMembers, admin) || !validSummaryCount(overviewSummary.pendingInvitations, admin)
        || !validSummaryCount(overviewSummary.conversationsShown, caseConversations, 25)) {
        throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
      }
    }
    return { sessionPolicy, admission: { ...admitted, sessionPolicy }, ...(result ? { case: result } : {}),
      ...(membersPage ? { membersPage } : {}), ...(overviewSummary ? { overviewSummary } : {}) };
  }
  return { request, admission, entry };
}
