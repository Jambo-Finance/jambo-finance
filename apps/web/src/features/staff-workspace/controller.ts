import { createConversationController } from '../tax-filing-cases/conversation-controller';
import { createConversationHttpClient } from '../tax-filing-cases/conversation-client';
import { createConversationListController } from '../tax-filing-cases/list-controller';
import { createConversationListHttpClient } from '../tax-filing-cases/list-client';
import { createStaffSessionController } from '../staff-session/controller';
import { createStaffSessionHttpPort } from '../staff-session/http-client';
import type { WorkspaceAdmission, WorkspaceEntryTarget, WorkspaceEntry } from '@/server/staff-workspace/contracts';
import type { AccountSetupStatus } from '../authentication/contracts';
import { notifySessionChange } from '../authentication/session-change';
import { reauthenticationProof, type ReauthenticationBinding, type ReauthenticationResult } from '../authentication/reauthentication-state';
import { createWorkspaceClient, WorkspaceRequestError, type WorkspaceClient } from './http-client';

type Snapshot = Readonly<{
  phase: 'checking' | 'active' | 'concealed' | 'unavailable';
  admission: WorkspaceAdmission | null;
  error: string | null;
  epoch: number;
  reauthenticationKey: number | null;
  reauthenticationMode: 'inline' | 'dialog' | null;
  reauthenticationOpen: boolean;
}>;
type OriginalDownloadSelection = Readonly<{ caseId: string; submissionId: string; versionId: string }>;
const initial: Snapshot = Object.freeze({ phase: 'checking', admission: null, error: null, epoch: 0,
  reauthenticationKey: null, reauthenticationMode: null, reauthenticationOpen: false });

function sameEntryTarget(target?: WorkspaceEntryTarget, current?: WorkspaceEntryTarget) {
  if (target === current) return true;
  if (!target || !current) return false;
  if ('members' in target || 'members' in current) return 'members' in target && 'members' in current;
  if ('overview' in target || 'overview' in current) return 'overview' in target && 'overview' in current;
  return target.taxFilingCaseId === current.taxFilingCaseId;
}

/** The shell owns reveal/concealment; each module still authorizes its requests. */
export function createWorkspaceController(client: WorkspaceClient = createWorkspaceClient()) {
  let snapshot = initial, generation = 0, disposed = false;
  let request: AbortController | undefined;
  let currentViewer: string | null = null;
  let entryTarget: WorkspaceEntryTarget | undefined;
  let isCaseQueueVisible: (() => boolean) | undefined;
  let pendingCaseQueue: { abort: AbortController; entry: Promise<WorkspaceEntry | null | undefined> } | undefined;
  let pendingEntry: { entry: WorkspaceEntry; target: WorkspaceEntryTarget | undefined } | null = null;
  let caseEntry: WorkspaceEntry['case'];
  let membersPage: WorkspaceEntry['membersPage'];
  let overviewSummary: WorkspaceEntry['overviewSummary'];
  let lastAdmission: ReauthenticationBinding | null = null;
  let reauthenticationBinding: ReauthenticationBinding | null = null;
  let reauthenticationSignInId: string | null = null;
  let announcedSession: string | null = null;
  let reauthenticationSequence = 0;
  let originalDownloadReturn: { selection: OriginalDownloadSelection; sessionId: string | null } | null = null;
  let sessionRecheck: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  const conversation = createConversationController(createConversationHttpClient());
  const conversations = createConversationListController(createConversationListHttpClient());
  function clearCaseQueue() {
    pendingCaseQueue?.abort.abort();
    pendingCaseQueue = undefined;
  }
  function update(patch: Partial<Snapshot>) {
    if (disposed) return;
    snapshot = Object.freeze({ ...snapshot, ...patch });
    for (const listener of listeners) listener();
  }
  function conceal() {
    generation++; request?.abort(); request = undefined;
    pendingEntry = null;
    clearCaseQueue();
    caseEntry = undefined;
    membersPage = undefined;
    overviewSummary = undefined;
    conversations.conceal(); conversation.conceal();
    update({ phase: 'concealed', admission: null, error: null, epoch: generation });
  }
  function denied() {
    originalDownloadReturn = null;
    conceal(); update({ phase: 'unavailable', error: 'WORKSPACE_REQUIRED' });
  }
  function recheckSession() {
    if (sessionRecheck) return sessionRecheck;
    conceal();
    sessionRecheck = Promise.resolve().then(async () => {
      try {
        await session.refresh();
        if (!disposed && snapshot.phase === 'concealed' && ['ready', 'warning'].includes(session.getSnapshot().phase)) {
          update({ phase: 'unavailable', admission: null, error: 'WORKSPACE_UNAVAILABLE' });
        }
      } finally { sessionRecheck = undefined; }
    });
    return sessionRecheck;
  }
  // Module requests independently resolve the native cookie. A cookie change
  // between shell admission and a module response cannot mix two identities.
  function checkModuleViewer(viewer: string | null, notice: string | null) {
    if (snapshot.phase !== 'active') return;
    if (notice === 'sessionExpired') {
      // A module401 triggers a current session read. Its label alone cannot
      // distinguish a missing session from an absolute deadline or a lock.
      void recheckSession(); return;
    }
    if (viewer && viewer !== currentViewer) denied();
  }
  const stopList = conversations.subscribe(() => {
    const current = conversations.getSnapshot(); checkModuleViewer(current.viewerUserId, current.notice);
  });
  const stopConversation = conversation.subscribe(() => {
    const current = conversation.getSnapshot(); checkModuleViewer(current.viewerUserId, current.notice);
  });
  function reflectSessionFailure() {
    const phase = session.getSnapshot().phase;
    if (phase === 'denied' || phase === 'unavailable') update({ phase: 'unavailable', admission: null,
      error: phase === 'denied' ? 'WORKSPACE_REQUIRED' : 'WORKSPACE_UNAVAILABLE' });
  }
  const sessionPort = createStaffSessionHttpPort('/api/staff-workspace/session');
  const session = createStaffSessionController({
    ...sessionPort,
    async status(signal) {
      if (sessionRecheck || snapshot.reauthenticationKey !== null) return sessionPort.status(signal);
      const target = entryTarget;
      const reading = client.entry(signal, target);
      if (target && 'taxFilingCaseId' in target && target.taxFilingCaseId && isCaseQueueVisible?.()) {
        // Use the existing protected Case inbox entry and its server-selected scope.
        const abort = new AbortController();
        const entry = client.entry(AbortSignal.any([signal, abort.signal]), {}).catch(error =>
          error instanceof WorkspaceRequestError && [401, 403].includes(error.status) ? null : undefined);
        pendingCaseQueue = { abort, entry };
      }
      const entry = await reading;
      signal.throwIfAborted();
      if (target === entryTarget && (entry.case?.kind !== 'conversation' || 'status' in entry.case)) clearCaseQueue();
      pendingEntry = { entry, target };
      return entry.sessionPolicy;
    },
  }, {
    broadcastRoutineActivity: false,
    onConceal() { conceal(); reflectSessionFailure(); },
  });
  function admit(admission: WorkspaceAdmission, signInId: string, entry: WorkspaceEntry | undefined) {
    // The session panel rechecks admission when it returns after sign-in.
    // Keep the selection only through a refresh of that same Admin session.
    if (originalDownloadReturn?.sessionId && (originalDownloadReturn.sessionId !== admission.viewer.sessionId
      || admission.membership.role !== 'admin')) originalDownloadReturn = null;
    if (lastAdmission && (lastAdmission.userId !== admission.viewer.userId || lastAdmission.sessionId !== admission.viewer.sessionId
      || lastAdmission.signInId !== signInId)) {
      conversations.invalidate(); conversation.invalidate();
    }
    currentViewer = admission.viewer.userId;
    lastAdmission = { userId: admission.viewer.userId, sessionId: admission.viewer.sessionId, signInId };
    caseEntry = entry?.case;
    membersPage = entry?.membersPage;
    overviewSummary = entry?.overviewSummary;
    update({ phase: 'active', admission, error: null, epoch: generation });
  }
  const stopSession = session.subscribe(() => {
    const { phase, status } = session.getSnapshot();
    if (phase !== 'ready' && phase !== 'warning') { reflectSessionFailure(); return; }
    if (disposed || sessionRecheck || snapshot.reauthenticationKey !== null || !status?.signInId) return;
    if (pendingEntry) {
      const { entry, target } = pendingEntry;
      const admission = entry.admission;
      pendingEntry = null;
      if (admission && status.signInId === admission.sessionPolicy.signInId && status.policy === admission.sessionPolicy.policy) {
        admit(admission, status.signInId, target === entryTarget ? entry : undefined);
      } else denied();
    } else if (snapshot.admission && (status.signInId !== lastAdmission?.signInId
      || status.policy !== snapshot.admission.sessionPolicy.policy)) {
      void session.refresh();
    }
  });
  function exitReauthentication() {
    originalDownloadReturn = null;
    conceal(); conversations.invalidate(); conversation.invalidate();
    currentViewer = null; lastAdmission = null; reauthenticationBinding = null; reauthenticationSignInId = null;
    session.conceal();
    update({ reauthenticationOpen: false });
  }
  async function resumeAfterReauthentication(status: AccountSetupStatus): Promise<ReauthenticationResult> {
    const proof = reauthenticationProof(status), key = snapshot.reauthenticationKey;
    if (disposed || !proof || key === null || snapshot.reauthenticationMode !== 'dialog' || !snapshot.reauthenticationOpen) return 'ignored';
    const previous = reauthenticationBinding;
    if (previous?.userId === proof.userId && proof.sessionId === previous.sessionId) return 'unavailable';
    if (announcedSession !== proof.sessionId) { announcedSession = proof.sessionId; notifySessionChange(); }
    // A locked direct open has no previous Workspace admission. It must earn
    // current access below; only a known different account leaves this context.
    if (previous && proof.userId !== previous.userId) { exitReauthentication(); return 'account-changed'; }
    await session.resume();
    if (disposed || snapshot.reauthenticationKey !== key || !snapshot.reauthenticationOpen) return 'ignored';
    const current = session.getSnapshot();
    if (!['ready', 'warning'].includes(current.phase)) return current.phase === 'denied' ? 'forbidden' : 'unavailable';
    request?.abort(); const active = request = new AbortController(), epoch = ++generation;
    try {
      const admission = await client.admission(active.signal);
      if (disposed || active.signal.aborted || generation !== epoch || snapshot.reauthenticationKey !== key || !snapshot.reauthenticationOpen) return 'ignored';
      const policy = session.getSnapshot();
      // Native rotation stays inside the retained sign-in group. A fresh full
      // sign-in creates another group; current Workspace admission is separate.
      if (!['ready', 'warning'].includes(policy.phase) || admission.viewer.userId !== proof.userId || admission.viewer.sessionId !== proof.sessionId
        || admission.sessionPolicy.signInId === reauthenticationSignInId || admission.sessionPolicy.signInId !== policy.status?.signInId
        || admission.sessionPolicy.policy !== policy.status?.policy) return 'unavailable';
      currentViewer = proof.userId;
      lastAdmission = { userId: proof.userId, sessionId: proof.sessionId, signInId: admission.sessionPolicy.signInId! };
      reauthenticationBinding = null;
      reauthenticationSignInId = null;
      if (originalDownloadReturn) {
        if (admission.membership.role === 'admin') originalDownloadReturn.sessionId = proof.sessionId;
        else originalDownloadReturn = null;
      }
      update({ phase: 'active', admission, error: null, epoch, reauthenticationKey: null, reauthenticationMode: null, reauthenticationOpen: false });
      return 'resumed';
    } catch (error) {
      if (disposed || active.signal.aborted || generation !== epoch || snapshot.reauthenticationKey !== key || !snapshot.reauthenticationOpen) return 'ignored';
      return error instanceof WorkspaceRequestError && error.status === 403 ? 'forbidden' : 'unavailable';
    }
  }
  return {
    client, session, conversation, conversations,
    getSnapshot: () => snapshot,
    getServerSnapshot: () => initial,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setEntryTarget(target: WorkspaceEntryTarget | undefined, queueVisible?: () => boolean) {
      isCaseQueueVisible = queueVisible;
      if (sameEntryTarget(target, entryTarget)) return;
      clearCaseQueue();
      entryTarget = target;
      caseEntry = undefined;
      membersPage = undefined;
      overviewSummary = undefined;
    },
    readEntryMembersPage() {
      const admission = snapshot.admission;
      if (snapshot.phase !== 'active' || admission?.membership.role !== 'admin'
        || !entryTarget || !('members' in entryTarget)
        || membersPage?.viewer.userId !== admission.viewer.userId || membersPage.viewer.sessionId !== admission.viewer.sessionId) return;
      return membersPage;
    },
    readEntryOverviewSummary() {
      const admission = snapshot.admission;
      if (snapshot.phase !== 'active' || snapshot.reauthenticationKey !== null || !admission
        || (!admission.capabilities.caseConversations && admission.membership.role !== 'admin')
        || !entryTarget || !('overview' in entryTarget)
        || overviewSummary?.viewer.userId !== admission.viewer.userId || overviewSummary.viewer.sessionId !== admission.viewer.sessionId) return;
      return overviewSummary;
    },
    conceal,
    async refresh() { if (sessionRecheck) await sessionRecheck; if (!disposed) await session.resume(); },
    recheckSession,
    reauthenticate(mode: 'inline' | 'dialog' = 'inline', originalDownload?: OriginalDownloadSelection) {
      if (disposed) return;
      originalDownloadReturn = mode === 'dialog' && originalDownload && lastAdmission
        && snapshot.phase === 'active' && snapshot.admission?.membership.role === 'admin'
        ? { selection: originalDownload, sessionId: null } : null;
      reauthenticationBinding = lastAdmission;
      reauthenticationSignInId = lastAdmission?.signInId ?? session.getSnapshot().status?.signInId ?? null;
      conceal(); session.invalidate();
      update({ reauthenticationKey: ++reauthenticationSequence, reauthenticationMode: mode, reauthenticationOpen: mode === 'dialog' });
    },
    closeReauthentication() {
      if (snapshot.reauthenticationMode !== 'dialog') return;
      originalDownloadReturn = null;
      conceal(); session.conceal(); update({ reauthenticationOpen: false });
    },
    reopenReauthentication() {
      if (snapshot.reauthenticationMode !== 'dialog' || disposed) return;
      conceal(); session.invalidate(); update({ reauthenticationKey: ++reauthenticationSequence, reauthenticationOpen: true });
    },
    completeReauthentication() {
      notifySessionChange(); session.invalidate();
      update({ reauthenticationKey: null, reauthenticationMode: null, reauthenticationOpen: false });
    },
    clearOriginalDownloadReturn() { originalDownloadReturn = null; },
    takeOriginalDownloadReturn(caseId: string, submissionId: string) {
      const pending = originalDownloadReturn;
      if (!pending?.sessionId || snapshot.phase !== 'active' || snapshot.reauthenticationKey !== null
        || snapshot.admission?.viewer.sessionId !== pending.sessionId) return;
      originalDownloadReturn = null;
      if (pending.selection.caseId === caseId && pending.selection.submissionId === submissionId) return pending.selection.versionId;
    },
    resumeAfterReauthentication, exitReauthentication,
    async loadConversations() {
      const admission = snapshot.admission;
      if (snapshot.phase !== 'active' || !admission?.capabilities.caseConversations) return;
      const scope = admission.capabilities.manageCaseConversations ? 'manager' : 'staff';
      const list = conversations.getSnapshot();
      if (list.scope === scope && (list.phase === 'loading'
        || (list.phase === 'ready' && list.viewerUserId === admission.viewer.userId))) return;
      if (caseEntry?.kind === 'inbox') {
        const result = caseEntry;
        caseEntry = undefined;
        await conversations.open(scope, async () => {
          if ('status' in result) throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', result.status);
          return result.data;
        });
        return;
      }
      const queued = pendingCaseQueue;
      if (queued) {
        const seed = await queued.entry;
        if (pendingCaseQueue !== queued || snapshot.admission !== admission) return;
        clearCaseQueue();
        const owner = seed?.admission, result = seed?.case;
        if (seed === null || seed && (!owner || owner.viewer.userId !== admission.viewer.userId || owner.viewer.sessionId !== admission.viewer.sessionId
          || owner.membership.role !== admission.membership.role || owner.membership.revision !== admission.membership.revision
          || owner.sessionPolicy.signInId !== admission.sessionPolicy.signInId
          || owner.sessionPolicy.policy !== admission.sessionPolicy.policy
          || owner.sessionPolicy.revision !== admission.sessionPolicy.revision
          || owner.capabilities.caseConversations !== admission.capabilities.caseConversations
          || owner.capabilities.manageCaseConversations !== admission.capabilities.manageCaseConversations
          || (result?.kind === 'inbox' && 'data' in result
            && (result.data.scope !== scope || result.data.viewerUserId !== admission.viewer.userId)))) {
          // A conflicting admission requires a fresh check before any module reads.
          await recheckSession();
          return;
        }
        if (result?.kind === 'inbox' && 'data' in result) {
          await conversations.open(scope, async () => result.data);
          return;
        }
      }
      await conversations.open(scope);
    },
    async selectConversation(id: string) {
      if (snapshot.phase !== 'active') return;
      const current = conversation.getSnapshot();
      const result = caseEntry?.kind === 'conversation' && entryTarget && !('members' in entryTarget) && !('overview' in entryTarget)
        && entryTarget.taxFilingCaseId === id ? caseEntry : undefined;
      if (result) caseEntry = undefined;
      const read = result && (async () => {
        if ('status' in result) throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', result.status);
        return result.data;
      });
      if (current.taxFilingCaseId === id && currentViewer === snapshot.admission?.viewer.userId) await conversation.refresh(read);
      else await conversation.open(id, read);
    },
    denied,
    dispose() {
      originalDownloadReturn = null;
      conceal(); disposed = true; stopSession(); stopList(); stopConversation(); session.dispose(); conversations.dispose(); conversation.dispose(); listeners.clear();
    },
  };
}
export type WorkspaceController = ReturnType<typeof createWorkspaceController>;
