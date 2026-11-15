import type { WorkspaceAdmission, WorkspaceEntry } from '@/server/staff-workspace/contracts';
import { readStaffSessionStatus } from '../staff-session/http-client';

export class WorkspaceRequestError extends Error {
  constructor(public readonly code: string, public readonly status: number) {
    super('Staff Workspace request failed.');
  }

  get statusCode() { return this.status; }
}

export type WorkspaceClient = ReturnType<typeof createWorkspaceClient>;
export function createWorkspaceClient(endpoint = '/api/staff-workspace') {
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(endpoint)) {
    throw new Error('A same-origin workspace endpoint is required.');
  }
  async function request<Result>(operation: string, input: object = {}, signal?: AbortSignal, locale: 'en' | 'sw' = 'en'): Promise<Result> {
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
        if (bytes > 262_144) throw new Error('Response too large.');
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
  async function membersEntry(signal: AbortSignal): Promise<WorkspaceEntry> {
    const data = await request<WorkspaceEntry>('entry', { members: true }, signal);
    const sessionPolicy = readStaffSessionStatus(data?.sessionPolicy);
    if (sessionPolicy.state !== 'active' && sessionPolicy.state !== 'warning') {
      if (data.admission !== null || data.membersPage !== undefined) throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
      return { sessionPolicy, admission: null };
    }
    const admitted = validateAdmission(data.admission);
    if (admitted.sessionPolicy.signInId !== sessionPolicy.signInId || admitted.sessionPolicy.revision !== sessionPolicy.revision
      || admitted.sessionPolicy.policy !== sessionPolicy.policy || admitted.sessionPolicy.state !== sessionPolicy.state) {
      throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
    }
    const membersPage = data.membersPage;
    if (membersPage !== undefined && (admitted.membership.role !== 'admin'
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
    return { sessionPolicy, admission: { ...admitted, sessionPolicy }, ...(membersPage ? { membersPage } : {}) };
  }
  return { request, admission, membersEntry };
}
