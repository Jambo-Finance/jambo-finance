import { createConversationController } from '../tax-filing-cases/conversation-controller';
import { createConversationHttpClient } from '../tax-filing-cases/conversation-client';
import { createConversationListController } from '../tax-filing-cases/list-controller';
import { createConversationListHttpClient } from '../tax-filing-cases/list-client';
import { createStaffSessionController } from '../staff-session/controller';
import { createStaffSessionHttpPort } from '../staff-session/http-client';
import type { WorkspaceAdmission, WorkspaceEntry } from '@/server/staff-workspace/contracts';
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
const initial: Snapshot = Object.freeze({ phase: 'checking', admission: null, error: null, epoch: 0,
  reauthenticationKey: null, reauthenticationMode: null, reauthenticationOpen: false });

/** The shell owns reveal/concealment; each module still authorizes its requests. */
export function createWorkspaceController(client: WorkspaceClient = createWorkspaceClient()) {
  let snapshot = initial, generation = 0, disposed = false;
  let request: AbortController | undefined;
  let currentViewer: string | null = null;
  let membersRoute: symbol | undefined;
  let pendingMembersEntry: { route: symbol; entry: WorkspaceEntry } | undefined;
  let membersPage: WorkspaceEntry['membersPage'];
  let deferredCaseOpen = false;
  let lastAdmission: ReauthenticationBinding | null = null;
  let reauthenticationBinding: ReauthenticationBinding | null = null;
  let announcedSession: string | null = null;
  let reauthenticationSequence = 0;
  let sessionRecheck: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  const conversation = createConversationController(createConversationHttpClient());
  const conversations = createConversationListController(createConversationListHttpClient(), {
    onConceal: () => conversation.conceal(),
    onViewerChanged: () => conversation.invalidate(),
  });
  function update(patch: Partial<Snapshot>) {
    if (disposed) return;
    snapshot = Object.freeze({ ...snapshot, ...patch });
    for (const listener of listeners) listener();
  }
  function conceal() {
    generation++; request?.abort(); request = undefined;
    pendingMembersEntry = undefined; membersPage = undefined; deferredCaseOpen = false;
    conversations.conceal(); conversation.conceal();
    update({ phase: 'concealed', admission: null, error: null, epoch: generation });
  }
  function denied() { conceal(); update({ phase: 'unavailable', error: 'WORKSPACE_REQUIRED' }); }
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
      const route = membersRoute;
      if (!route || sessionRecheck || snapshot.reauthenticationKey !== null) return sessionPort.status(signal);
      const entry = await client.membersEntry(signal);
      signal.throwIfAborted();
      if (route === membersRoute) pendingMembersEntry = { route, entry };
      return entry.sessionPolicy;
    },
  }, { onConceal() { conceal(); reflectSessionFailure(); } });
  async function openCaseConversations(admission: WorkspaceAdmission) {
    if (!admission.capabilities.caseConversations) { conversations.invalidate(); return; }
    if (membersRoute) { deferredCaseOpen = true; return; }
    await conversations.open(admission.capabilities.manageCaseConversations ? 'manager' : 'staff');
  }
  async function admit() {
    if (disposed || snapshot.reauthenticationKey !== null) return;
    generation++; request?.abort(); const active = request = new AbortController(), epoch = generation;
    const bundled = pendingMembersEntry;
    pendingMembersEntry = undefined;
    update({ phase: 'checking', admission: null, error: null, epoch });
    try {
      const entry = bundled && bundled.route === membersRoute ? bundled.entry : undefined;
      const admission = entry?.admission ?? await client.admission(active.signal);
      if (disposed || active.signal.aborted || generation !== epoch) return;
      if (!['ready', 'warning'].includes(session.getSnapshot().phase)) return;
      if (admission.sessionPolicy.signInId !== session.getSnapshot().status?.signInId
        || admission.sessionPolicy.policy !== session.getSnapshot().status?.policy) {
        session.invalidate(); await session.resume(); return;
      }
      if (currentViewer !== null && currentViewer !== admission.viewer.userId) {
        conversations.invalidate(); conversation.invalidate();
      }
      currentViewer = admission.viewer.userId;
      lastAdmission = { userId: admission.viewer.userId, sessionId: admission.viewer.sessionId, signInId: admission.sessionPolicy.signInId! };
      membersPage = bundled && bundled.route === membersRoute ? entry?.membersPage : undefined;
      update({ phase: 'active', admission, error: null, epoch });
      if (disposed || active.signal.aborted || generation !== epoch || snapshot.phase !== 'active') return;
      // This is a requested view. The case server independently checks its scope.
      await openCaseConversations(admission);
    } catch (error) {
      if (disposed || active.signal.aborted || generation !== epoch) return;
      conversations.invalidate(); conversation.invalidate(); currentViewer = null;
      if (error instanceof WorkspaceRequestError && error.status === 401) {
        void recheckSession(); return;
      }
      update({ phase: 'unavailable', admission: null,
        error: error instanceof WorkspaceRequestError ? error.code : 'WORKSPACE_UNAVAILABLE', epoch });
    }
  }
  let wasAdmitted = false;
  const stopSession = session.subscribe(() => {
    const allowed = ['ready', 'warning'].includes(session.getSnapshot().phase);
    if (allowed && !wasAdmitted) { wasAdmitted = true; if (!sessionRecheck) void admit(); }
    else if (!allowed) { wasAdmitted = false; reflectSessionFailure(); }
  });
  function exitReauthentication() {
    conceal(); conversations.invalidate(); conversation.invalidate();
    currentViewer = null; lastAdmission = null; reauthenticationBinding = null;
    session.conceal();
    update({ reauthenticationOpen: false });
  }
  async function resumeAfterReauthentication(status: AccountSetupStatus): Promise<ReauthenticationResult> {
    const proof = reauthenticationProof(status), key = snapshot.reauthenticationKey;
    if (disposed || !proof || key === null || snapshot.reauthenticationMode !== 'dialog' || !snapshot.reauthenticationOpen) return 'ignored';
    const previous = reauthenticationBinding;
    if (previous?.userId === proof.userId && proof.sessionId === previous.sessionId) return 'unavailable';
    if (announcedSession !== proof.sessionId) { announcedSession = proof.sessionId; notifySessionChange(); }
    if (!previous || proof.userId !== previous.userId) { exitReauthentication(); return 'account-changed'; }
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
        || admission.sessionPolicy.signInId === previous.signInId || admission.sessionPolicy.signInId !== policy.status?.signInId
        || admission.sessionPolicy.policy !== policy.status?.policy) return 'unavailable';
      currentViewer = proof.userId;
      lastAdmission = { userId: proof.userId, sessionId: proof.sessionId, signInId: admission.sessionPolicy.signInId! };
      reauthenticationBinding = null;
      update({ phase: 'active', admission, error: null, epoch, reauthenticationKey: null, reauthenticationMode: null, reauthenticationOpen: false });
      if (!disposed && generation === epoch && snapshot.phase === 'active' && admission.capabilities.caseConversations) {
        await openCaseConversations(admission);
      }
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
    setMembersEntryActive(active: boolean) {
      if (active === Boolean(membersRoute)) return;
      membersRoute = active ? Symbol() : undefined;
      pendingMembersEntry = undefined; membersPage = undefined;
      if (!active && deferredCaseOpen && snapshot.phase === 'active' && snapshot.admission) {
        deferredCaseOpen = false;
        void openCaseConversations(snapshot.admission);
      }
    },
    readEntryMembersPage() {
      const admission = snapshot.admission;
      if (!membersRoute || snapshot.phase !== 'active' || admission?.membership.role !== 'admin'
        || membersPage?.viewer.userId !== admission.viewer.userId || membersPage.viewer.sessionId !== admission.viewer.sessionId) return;
      return membersPage;
    },
    conceal,
    async refresh() { if (sessionRecheck) await sessionRecheck; if (!disposed) await session.resume(); },
    recheckSession,
    reauthenticate(mode: 'inline' | 'dialog' = 'inline') {
      if (disposed) return;
      reauthenticationBinding = lastAdmission;
      conceal(); session.invalidate();
      update({ reauthenticationKey: ++reauthenticationSequence, reauthenticationMode: mode, reauthenticationOpen: mode === 'dialog' });
    },
    closeReauthentication() {
      if (snapshot.reauthenticationMode !== 'dialog') return;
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
    resumeAfterReauthentication, exitReauthentication,
    async selectConversation(id: string) {
      if (snapshot.phase !== 'active') return;
      const current = conversation.getSnapshot();
      if (current.taxFilingCaseId === id && currentViewer === snapshot.admission?.viewer.userId) await conversation.refresh();
      else await conversation.open(id);
    },
    denied,
    dispose() {
      conceal(); disposed = true; stopSession(); stopList(); stopConversation(); session.dispose(); conversations.dispose(); conversation.dispose(); listeners.clear();
    },
  };
}
export type WorkspaceController = ReturnType<typeof createWorkspaceController>;
