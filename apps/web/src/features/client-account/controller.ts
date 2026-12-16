import type { AccountProfile } from '../authentication/account-contract';
import { createAuthenticationClient, type AuthenticationRequestResult } from '../authentication/authentication-client';
import { notifySessionChange } from '../authentication/session-change';
import type { AccountSetupStatus } from '../authentication/contracts';
import { reauthenticationProof, type ReauthenticationBinding, type ReauthenticationResult } from '../authentication/reauthentication-state';
import { clearClientRecovery, completeClientRecovery, readAdmittedClientRecovery, rememberClientRecovery,
  type ClientSessionRecovery } from '../authentication/client-session-recovery';
import { defaultAuthenticationContinuation, type AuthenticationContinuation } from '../authentication/continuation';
import type { ClientCaseViewAdmission } from '../client-dashboard/case-view-contract';
import type { DashboardClient } from '../client-dashboard/dashboard-client';
import type { DashboardAdmission } from '../client-dashboard/dashboard-contract';
import { createAccountSessionController, type AccountSessionPort } from '../staff-session/controller';
import { createAccountSessionHttpPort } from '../staff-session/http-client';
import { clientIntakePath, readClientIntakePath } from '../tax-filing-cases/client-routes';
import { createAccountClient, AccountRequestError, type AccountClient } from './account-client';
import { createIntakeClient, type IntakeClient } from './intake-client';
import { createIntakeController } from './intake-controller';
import type { GuidedDocumentSource, IntakeAdmission, IntakeOpenInput } from './intake-contracts';
import type { Step } from './intake-flow-model';

export type IntakeQuestionUpload = { step: Step; source: GuidedDocumentSource; openerId: string };

type Snapshot = Readonly<{
  phase: 'checking' | 'active' | 'concealed' | 'unavailable' | 'signing-out' | 'logout-unconfirmed' | 'signed-out';
  profile: AccountProfile | null;
  staffAccess: boolean | null;
  caseView: ClientCaseViewAdmission | null;
  error: string | null;
  refreshing: boolean;
  reauthenticationKey: number | null;
  reauthenticationMode: 'inline' | 'dialog' | null;
  reauthenticationOpen: boolean;
  recoveryFallback: boolean;
}>;
type IntakeView = 'summary' | 'dashboard' | 'intake' | null;
type PageAdmission = { view: 'dashboard'; data: DashboardAdmission }
  | { view: 'intake'; data: IntakeAdmission; recovery: ClientSessionRecovery | null;
    exactCaseId?: string; expectedViewerUserId?: string };
type DashboardIntakeNavigation = {
  viewer: AccountProfile['viewer'];
  sourceCaseId: string | null;
  targetCaseId: string;
  readEpoch: number;
  signInId: AccountProfile['session']['signInId'];
  policy: AccountProfile['session']['policy'];
  pending: Promise<string | null> | null;
  failed: boolean;
  entered: boolean;
  focusIntake: boolean;
};
type DashboardResumeActivity = {
  id: number;
  viewer: AccountProfile['viewer'];
  signInId: AccountProfile['session']['signInId'];
  policy: AccountProfile['session']['policy'];
  accountEpoch: number;
  caseId: string;
  opening: Promise<string | null> | null;
  released: boolean;
};
const initial: Snapshot = Object.freeze({ phase: 'checking', profile: null, staffAccess: null, caseView: null, error: null, refreshing: false,
  reauthenticationKey: null, reauthenticationMode: null, reauthenticationOpen: false, recoveryFallback: false });
const allowed = (phase: string) => phase === 'ready' || phase === 'warning';
const intakeActivityDelayMs = 180;
// An activation that never opens must not outlive the normal 15s Intake HTTP horizon.
const dashboardResumeGestureLimitMs = 15_000;

/** In-memory account boundary. Services still authorize every protected action. */
export function createClientAccountController(options: {
  origin: string;
  account?: AccountClient;
  dashboard?: DashboardClient;
  intake?: IntakeClient;
  session?: AccountSessionPort;
  signOut?: () => Promise<AuthenticationRequestResult>;
}) {
  const account = options.account ?? createAccountClient();
  const { dashboard } = options;
  const logout = options.signOut ?? (() => createAuthenticationClient(options.origin).signOut());
  let snapshot = initial, epoch = 0, reauthenticationSequence = 0, disposed = false;
  let request: AbortController | undefined;
  let viewer: string | null = null;
  let intakeView: IntakeView | undefined;
  let intakeCaseId: string | null = null;
  let documentReturn: { caseId: string; step: Step; viewer: AccountProfile['viewer'];
    signInId: string; policy: AccountProfile['session']['policy']; upload?: IntakeQuestionUpload } | null = null;
  let recoveryPathname: string | undefined;
  let dashboardIntakeNavigation: DashboardIntakeNavigation | null = null;
  let pageAdmission: PageAdmission | null = null;
  let intakeRecovery: ClientSessionRecovery | null = null;
  let applyingIntakeAdmission = false;
  let pendingIntakeActivity = false;
  let intakeActivityTimer: ReturnType<typeof setTimeout> | undefined;
  let dashboardResumeActivity: DashboardResumeActivity | null = null;
  let dashboardResumeSequence = 0;
  let dashboardResumeTimer: ReturnType<typeof setTimeout> | undefined;
  let hasAdmittedProfile = false;
  let lastAdmission: ReauthenticationBinding | null = null;
  let reauthenticationBinding: ReauthenticationBinding | null = null;
  let announcedSession: string | null = null;
  let logoutPromise: Promise<boolean> | undefined;
  let sessionRecheck: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  const intakeClient = options.intake ?? createIntakeClient();
  const intake = createIntakeController(intakeClient, { onViewerChanged: () => deny() });
  const logoutState = () => snapshot.phase === 'signing-out' || snapshot.phase === 'logout-unconfirmed' || snapshot.phase === 'signed-out';
  function update(patch: Partial<Snapshot>) {
    if (disposed) return;
    snapshot = Object.freeze({ ...snapshot, ...patch });
    listeners.forEach(listener => listener());
  }
  function conceal() {
    epoch++; request?.abort(); request = undefined;
    clearIntakeActivity();
    clearDashboardResumeActivity();
    dashboardIntakeNavigation = null;
    pageAdmission = null;
    intake.conceal();
    // Session-panel cleanup also conceals. It cannot erase the native logout
    // outcome or remount an admission path after an uncertain/confirmed logout.
    update({ phase: logoutState() ? snapshot.phase : 'concealed', profile: null, staffAccess: null, caseView: null, error: null, refreshing: false });
  }
  function invalidate() { conceal(); documentReturn = null; viewer = null; lastAdmission = null; intake.invalidate(); }
  function deny() { invalidate(); update({ phase: 'unavailable', error: 'SESSION_REQUIRED' }); }
  const sessionPort = options.session ?? createAccountSessionHttpPort();
  const session = createAccountSessionController({
    ...sessionPort,
    async status(signal) {
      if (!logoutState() && snapshot.reauthenticationKey === null) {
        const view = intakeView;
        const routeCaseId = intakeCaseId;
        let admission: PageAdmission | undefined;
        if (view === 'dashboard' && dashboard) admission = { view, data: await dashboard.read(signal) };
        if (view === 'intake') {
          const recovery = intakeRecovery ??= readAdmittedClientRecovery(recoveryPathname ?? clientIntakePath);
          const exactCaseId = routeCaseId ?? recovery?.draftId;
          const open: IntakeOpenInput = exactCaseId ? { exactTaxFilingCaseId: exactCaseId } : viewer ? intake.openInput(viewer) : {};
          const expectedViewerUserId = recovery?.viewerUserId
            ?? (open.exactTaxFilingCaseId || open.preferredTaxFilingCaseId ? viewer ?? undefined : undefined);
          admission = { view, data: await intakeClient.admit({ open, expectedViewerUserId }, signal), recovery,
            exactCaseId, expectedViewerUserId };
        }
        if (admission) {
          signal.throwIfAborted();
          // The session controller still owns the request epoch, deadline and lock gate.
          if (intakeView === view && intakeCaseId === routeCaseId) pageAdmission = admission;
          return admission.data.session;
        }
      }
      return sessionPort.status(signal);
    },
  }, {
    canRenewActivity() {
      const draft = intake.getSnapshot();
      if (currentIntakeActivity() && (pendingIntakeActivity || draft.saveState === 'saving')) return false;
      const activity = dashboardResumeActivity;
      return !activity || !currentDashboardResumeActivity(activity) || activity.released && !activity.opening;
    },
    onConceal() {
      conceal();
      // The initial constructor invokes no callback before session is assigned.
      const phase = session.getSnapshot().phase;
      if (!logoutState() && (phase === 'denied' || phase === 'unavailable')) update({ phase: 'unavailable', error: 'ACCOUNT_UNAVAILABLE' });
    },
  });
  function clearIntakeActivity() {
    pendingIntakeActivity = false;
    clearTimeout(intakeActivityTimer);
    intakeActivityTimer = undefined;
  }
  function currentIntakeActivity() {
    const draft = intake.getSnapshot(), profile = snapshot.profile, status = session.getSnapshot().status;
    return intakeView === 'intake' && profile && currentIntakeViewer(profile.viewer)
      && profile.session.signInId === status?.signInId && profile.session.policy === status?.policy
      && draft.phase === 'editing' && draft.viewerUserId === profile.viewer.userId && draft.intake
      && (intakeCaseId === null || draft.intake.taxFilingCaseId === intakeCaseId);
  }
  function flushIntakeActivity() {
    if (!pendingIntakeActivity) return;
    const phase = session.getSnapshot().phase;
    if (intakeView !== 'intake' || !admittedIntakeViewer()
      || typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      clearIntakeActivity();
      return;
    }
    if (session.getSnapshot().busy || phase === 'ready' && intake.getSnapshot().saveState === 'saving') return;
    clearIntakeActivity();
    void session.activity();
  }
  function scheduleIntakeActivity() {
    intakeActivityTimer = setTimeout(() => {
      intakeActivityTimer = undefined;
      flushIntakeActivity();
    }, intakeActivityDelayMs);
  }
  function clearDashboardResumeActivity() {
    clearTimeout(dashboardResumeTimer);
    dashboardResumeTimer = undefined;
    dashboardResumeActivity = null;
  }
  function currentDashboardResumeActivity(activity: DashboardResumeActivity) {
    const status = session.getSnapshot().status;
    return activity.accountEpoch === epoch && currentIntakeViewer(activity.viewer)
      && snapshot.profile?.session.signInId === activity.signInId && snapshot.profile.session.policy === activity.policy
      && status?.signInId === activity.signInId && status.policy === activity.policy
      && (intakeView === 'dashboard' || intakeView === 'intake' && intakeCaseId === activity.caseId);
  }
  function flushDashboardResumeActivity() {
    const activity = dashboardResumeActivity;
    if (!activity) return;
    if (!currentDashboardResumeActivity(activity)
      || typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      clearDashboardResumeActivity();
      return;
    }
    const state = session.getSnapshot(), delay = session.nextCheckDelay();
    const urgent = state.phase === 'warning' || delay !== null && delay <= 1000;
    if (!urgent && (!activity.released || activity.opening)) return;
    // activity() ignores a busy session. Retain the genuine intent until its
    // current request settles instead of consuming it without dispatch.
    if (state.busy) return;
    clearDashboardResumeActivity();
    void session.activity();
  }
  function cancelDashboardResumeActivity(id: number | string, discard = false) {
    const activity = dashboardResumeActivity;
    if (!activity || (typeof id === 'number' ? activity.id !== id : activity.caseId !== id)
      || activity.opening && !discard) return;
    if (discard) { clearDashboardResumeActivity(); return; }
    activity.released = true;
    flushDashboardResumeActivity();
    void session.flushPendingActivity();
  }
  function reserveDashboardResumeActivity(caseId: string): number | null {
    const current = admittedIntakeViewer(), profile = snapshot.profile, status = session.getSnapshot(), delay = session.nextCheckDelay();
    if (intakeView !== 'dashboard' || !current || !profile || status.phase !== 'ready' || delay === null || delay <= 1000
      || profile.session.signInId !== status.status?.signInId
      || profile.session.policy !== status.status?.policy
      || !intake.getSnapshot().drafts.some(draft => draft.taxFilingCaseId === caseId)) return null;
    const existing = dashboardResumeActivity;
    if (existing && currentDashboardResumeActivity(existing)
      && (existing.opening || existing.caseId === caseId && !existing.released)) return existing.id;
    clearDashboardResumeActivity();
    const activity: DashboardResumeActivity = { id: ++dashboardResumeSequence, viewer: current,
      signInId: profile.session.signInId, policy: profile.session.policy,
      accountEpoch: epoch, caseId, opening: null, released: false };
    dashboardResumeActivity = activity;
    dashboardResumeTimer = setTimeout(() => {
      dashboardResumeTimer = undefined;
      cancelDashboardResumeActivity(activity.id);
    }, Math.min(dashboardResumeGestureLimitMs, delay));
    return activity.id;
  }
  function recordActivity(inIntakeForm: boolean, dashboardResumeCaseId?: string): number | null {
    if (dashboardResumeCaseId) {
      const reserved = reserveDashboardResumeActivity(dashboardResumeCaseId);
      if (reserved !== null) return reserved;
    }
    const resume = dashboardResumeActivity;
    if (resume) {
      if (resume.opening && currentDashboardResumeActivity(resume)) {
        // Repeated presses and ordinary input belong to the already-started
        // read. Warning/deadline renewal still takes the immediate path.
        flushDashboardResumeActivity();
        return null;
      }
      // Unrelated input must not wait behind an activation that never opened.
      clearDashboardResumeActivity();
    }
    const delay = session.nextCheckDelay();
    if (!inIntakeForm || intakeView !== 'intake' || session.getSnapshot().phase !== 'ready'
      || delay === null || delay <= 1000) {
      clearIntakeActivity();
      void session.activity();
      return null;
    }
    if (pendingIntakeActivity) return null;
    // The trusted event may be the start of a Save gesture. Keep one normal
    // renewal pending while Save is in flight, with no change to local expiry.
    pendingIntakeActivity = true;
    scheduleIntakeActivity();
    return null;
  }
  function recheckSession(restoreAccount = false) {
    if (sessionRecheck) return sessionRecheck;
    conceal();
    sessionRecheck = Promise.resolve().then(async () => {
      try {
        await session.refresh();
        // A returned file waits for a fresh profile when the current page has
        // no bundled draft or Dashboard admission. Failures still need Retry.
        if (restoreAccount && !disposed && snapshot.phase === 'concealed' && !logoutState()
          && snapshot.reauthenticationKey === null && allowed(session.getSnapshot().phase)) await admit();
        // Conflicting server responses are not permission to retry forever.
        // Leave the concealed account recoverable through an explicit Retry.
        if (!disposed && snapshot.phase === 'concealed' && !logoutState()
          && snapshot.reauthenticationKey === null && allowed(session.getSnapshot().phase)) {
          update({ phase: 'unavailable', error: 'ACCOUNT_UNAVAILABLE' });
        }
      } finally { sessionRecheck = undefined; }
    });
    return sessionRecheck;
  }
  function loadIntake(userId: string) {
    if (intakeView === 'summary') return intake.loadSummary(userId);
    if (intakeView === 'dashboard') return intake.loadDashboard(userId);
    if (intakeView === 'intake') return intake.open(userId, undefined, intakeCaseId ?? undefined);
  }
  function admittedIntakeViewer(): AccountProfile['viewer'] | null {
    return !disposed && snapshot.phase === 'active' && allowed(session.getSnapshot().phase)
      ? snapshot.profile?.viewer ?? null : null;
  }
  function currentIntakeViewer(expected: AccountProfile['viewer']) {
    const current = admittedIntakeViewer();
    return current?.userId === expected.userId && current.sessionId === expected.sessionId;
  }
  function rememberIntakeDocumentReturn(caseId: string, step: Step, upload?: Omit<IntakeQuestionUpload, 'step'>): boolean {
    const admitted = admittedIntakeViewer(), profile = snapshot.profile, status = session.getSnapshot().status;
    const draft = intake.getSnapshot();
    if (!admitted || !profile || intakeView !== 'intake' || draft.intake?.taxFilingCaseId !== caseId
      || !status?.signInId || status.signInId !== profile.session.signInId || status.policy !== profile.session.policy) return false;
    if (upload && (!upload.openerId || snapshot.reauthenticationKey !== null || snapshot.recoveryFallback
      || status.reason !== null || !['active', 'warning'].includes(status.state)
      || typeof document !== 'undefined' && document.visibilityState !== 'visible'
      || draft.phase !== 'editing' || draft.viewerUserId !== admitted.userId || draft.intake.questionnaireMode !== 'questions-only'
      || draft.busy || draft.dirty || !['saved', 'idle'].includes(draft.saveState))) return false;
    documentReturn = { caseId, step, viewer: admitted, signInId: status.signInId, policy: status.policy,
      ...(upload ? { upload: Object.freeze({ step, source: Object.freeze({ ...upload.source }), openerId: upload.openerId }) } : {}) };
    return true;
  }
  function intakeDocumentReturn(caseId: string): Step | null {
    const status = session.getSnapshot().status;
    return intakeView === 'intake' && documentReturn?.caseId === caseId && currentIntakeViewer(documentReturn.viewer)
      && status?.signInId === documentReturn.signInId && status.policy === documentReturn.policy ? documentReturn.step : null;
  }
  function clearIntakeDocumentReturn(caseId: string) {
    if (documentReturn?.caseId === caseId) documentReturn = null;
  }
  function intakeQuestionUpload(caseId: string): IntakeQuestionUpload | null {
    const upload = documentReturn?.upload, draft = intake.getSnapshot(), status = session.getSnapshot().status;
    return upload && intakeDocumentReturn(caseId) !== null && snapshot.reauthenticationKey === null && !snapshot.recoveryFallback
      && status?.reason === null && ['active', 'warning'].includes(status.state)
      && (typeof document === 'undefined' || document.visibilityState === 'visible')
      && draft.phase === 'editing' && draft.viewerUserId === snapshot.profile?.viewer.userId
      && draft.intake?.taxFilingCaseId === caseId && draft.intake.questionnaireMode === 'questions-only'
      && !draft.busy && !draft.dirty && ['saved', 'idle'].includes(draft.saveState) ? upload : null;
  }
  function currentDashboardNavigation(navigation: DashboardIntakeNavigation) {
    const status = session.getSnapshot().status;
    return navigation.readEpoch === epoch && currentIntakeViewer(navigation.viewer)
      && snapshot.profile?.session.signInId === navigation.signInId && snapshot.profile.session.policy === navigation.policy
      && status?.signInId === navigation.signInId && status.policy === navigation.policy;
  }
  function abandonDashboardNavigation(navigation: DashboardIntakeNavigation) {
    if (dashboardIntakeNavigation !== navigation) return;
    // A real return to Dashboard owns its fresh admission and return focus.
    // An older read must not clear that newer state.
    if (intakeView === 'dashboard' && navigation.entered) return;
    dashboardIntakeNavigation = null;
    const current = admittedIntakeViewer();
    if (intakeView === 'intake' && intakeCaseId === navigation.targetCaseId
      && current?.userId === navigation.viewer.userId) {
      void recheckSession();
    } else if (intakeView === 'dashboard' && current?.userId === navigation.viewer.userId) {
      intake.cancelDashboardOpen(navigation.viewer.userId, navigation.targetCaseId);
      const status = session.getSnapshot().status;
      if (snapshot.profile?.session.signInId !== status?.signInId || snapshot.profile?.session.policy !== status?.policy) {
        void recheckSession();
      }
    }
  }
  function setIntakeView(view: IntakeView, caseId: string | null = null) {
    if (disposed || intakeView === view && intakeCaseId === caseId) return;
    const previousView = intakeView;
    const previousCaseId = intakeCaseId;
    intakeView = view;
    intakeCaseId = caseId;
    if (view !== 'dashboard' && snapshot.caseView !== null) update({ caseView: null });
    if (view !== 'intake' || caseId !== null && documentReturn?.caseId !== caseId) documentReturn = null;
    // The chooser may adopt the URL of the draft it just read or created.
    // That is the same admitted form, with no further request or focus change.
    if (previousView === 'intake' && previousCaseId === null && view === 'intake'
      && caseId !== null && admittedIntakeViewer()
      && intake.getSnapshot().intake?.taxFilingCaseId === caseId) return;
    if (previousView === 'intake' && intakeRecovery) finishDraftRecovery(intakeRecovery);
    if (snapshot.recoveryFallback) update({ recoveryFallback: false });
    clearIntakeActivity();
    const navigation = dashboardIntakeNavigation;
    if (!(previousView === 'dashboard' && view === 'intake' && navigation
      && navigation.targetCaseId === caseId && dashboardResumeActivity?.caseId === caseId
      && currentDashboardNavigation(navigation) && currentDashboardResumeActivity(dashboardResumeActivity))) {
      clearDashboardResumeActivity();
    }
    if (previousView === 'dashboard' && view === 'intake' && navigation && !navigation.entered
      && navigation.targetCaseId === caseId && currentDashboardNavigation(navigation)) {
      if (navigation.pending) {
        // The same admitted viewer's exact read is already running. The frame
        // shows its existing loading panel until that result can be accepted.
        navigation.entered = true;
        return;
      }
      if (navigation.failed) {
        intake.usePreparedDashboardIntake(navigation.viewer.userId, navigation.targetCaseId);
        const failed = intake.getSnapshot();
        if (failed.phase === 'unavailable' && failed.viewerUserId === navigation.viewer.userId) {
          navigation.entered = true;
          return;
        }
      }
      if (intake.usePreparedDashboardIntake(navigation.viewer.userId, navigation.targetCaseId)) {
        navigation.entered = true;
        navigation.focusIntake = true;
        return;
      }
    }
    const returningFromIntake = previousView === 'intake' && view === 'dashboard' && navigation?.entered;
    if (!returningFromIntake) dashboardIntakeNavigation = null;
    pageAdmission = null;
    intake.conceal();
    const admitted = admittedIntakeViewer();
    // The session panel starts the first read. Later route entries supersede
    // any access read that began on another Account page.
    const pageChecksAccess = view === 'intake' || view === 'dashboard' && dashboard;
    const pendingPageCheck = session.getSnapshot().phase === 'checking'
      && (previousView === 'intake' || previousView === 'dashboard' && dashboard);
    if ((pageChecksAccess || pendingPageCheck) && (previousView !== undefined || admitted)
      && !logoutState() && snapshot.reauthenticationKey === null) {
      void session.refresh();
      // The return focus is usable only after the same viewer's draft is admitted again.
      if (returningFromIntake && intakeView === view && session.getSnapshot().phase === 'checking') {
        dashboardIntakeNavigation = navigation;
      }
    } else if (admitted) void loadIntake(admitted.userId);
  }
  async function openDashboardIntake(taxFilingCaseId?: string, onOpening?: (caseId: string) => void): Promise<string | null> {
    const activity = dashboardResumeActivity?.caseId === taxFilingCaseId ? dashboardResumeActivity : null;
    try { return await startDashboardIntake(taxFilingCaseId, onOpening, activity); }
    finally { if (activity) cancelDashboardResumeActivity(activity.id); }
  }
  async function startDashboardIntake(taxFilingCaseId?: string, onOpening?: (caseId: string) => void,
    activity: DashboardResumeActivity | null = null): Promise<string | null> {
    const admitted = admittedIntakeViewer();
    if (intakeView !== 'dashboard' || !admitted) return null;
    const status = session.getSnapshot().status;
    if (snapshot.profile?.session.signInId !== status?.signInId || snapshot.profile?.session.policy !== status?.policy) {
      void recheckSession();
      return null;
    }
    const previous = dashboardIntakeNavigation;
    if (previous && !previous.entered && !previous.pending) {
      dashboardIntakeNavigation = null;
      intake.cancelDashboardOpen(admitted.userId, previous.targetCaseId);
    }
    const started = epoch;
    const opening = intake.openDashboard(admitted.userId, taxFilingCaseId);
    if (!opening) return null;
    if (activity && dashboardResumeActivity === activity && currentDashboardResumeActivity(activity)) {
      clearTimeout(dashboardResumeTimer); dashboardResumeTimer = undefined;
      activity.opening = opening;
      const settled = () => {
        if (dashboardResumeActivity !== activity || activity.opening !== opening) return;
        activity.opening = null; activity.released = true;
        flushDashboardResumeActivity();
        void session.flushPendingActivity();
      };
      void opening.then(settled, settled);
    }
    if (started !== epoch || intakeView !== 'dashboard' || !currentIntakeViewer(admitted)) {
      void opening.catch(() => {});
      return null;
    }
    const navigation: DashboardIntakeNavigation | null = taxFilingCaseId === undefined ? null : {
      viewer: admitted, sourceCaseId: taxFilingCaseId, targetCaseId: taxFilingCaseId,
      readEpoch: started, signInId: snapshot.profile!.session.signInId, policy: snapshot.profile!.session.policy,
      pending: opening, failed: false, entered: false, focusIntake: false,
    };
    if (navigation) {
      // Register before navigation can synchronously mount the destination.
      dashboardIntakeNavigation = navigation;
      if (!currentDashboardNavigation(navigation)) {
        abandonDashboardNavigation(navigation);
        void opening.catch(() => {});
        return null;
      }
      onOpening?.(navigation.targetCaseId);
    }
    const admittedCaseId = await opening;
    if (started !== epoch || !currentIntakeViewer(admitted)) {
      if (navigation) abandonDashboardNavigation(navigation);
      return null;
    }
    if (navigation) {
      if (!currentDashboardNavigation(navigation)) {
        abandonDashboardNavigation(navigation);
        return null;
      }
      if (dashboardIntakeNavigation !== navigation
        || (intakeView !== 'dashboard' && (intakeView !== 'intake' || intakeCaseId !== navigation.targetCaseId))) return null;
      navigation.pending = null;
      if (!admittedCaseId) {
        navigation.failed = true;
        if (navigation.entered) intake.usePreparedDashboardIntake(admitted.userId, navigation.targetCaseId);
        else if (!onOpening) dashboardIntakeNavigation = null;
        return null;
      }
      if (admittedCaseId !== navigation.targetCaseId) {
        dashboardIntakeNavigation = null;
        intake.conceal();
        return null;
      }
      if (navigation.entered) {
        navigation.focusIntake = true;
        if (!intake.usePreparedDashboardIntake(admitted.userId, navigation.targetCaseId)) {
          navigation.focusIntake = false;
          return null;
        }
      }
      return admittedCaseId;
    }
    if (!admittedCaseId || intakeView !== 'dashboard') return null;
    dashboardIntakeNavigation = { viewer: admitted, sourceCaseId: taxFilingCaseId ?? null,
      targetCaseId: admittedCaseId, readEpoch: started, signInId: snapshot.profile!.session.signInId,
      policy: snapshot.profile!.session.policy, pending: null, failed: false, entered: false, focusIntake: false };
    return admittedCaseId;
  }
  async function retryDashboardIntake(): Promise<boolean> {
    const admitted = admittedIntakeViewer(), started = epoch;
    if (intakeView !== 'dashboard' || !admitted || intake.getSnapshot().busy
      || (dashboardIntakeNavigation && !dashboardIntakeNavigation.entered)) return false;
    await intake.loadDashboard(admitted.userId);
    return started === epoch && intakeView === 'dashboard' && currentIntakeViewer(admitted)
      && intake.getSnapshot().phase === 'summary';
  }
  function retryIntake() {
    const admitted = admittedIntakeViewer();
    if (intakeView !== 'intake' || !admitted) return;
    if (intakeRecovery && intakeRecovery.expiresAt <= Date.now()) {
      fallBackFromRecovery(intakeRecovery);
      return;
    }
    return intakeRecovery || intakeCaseId ? recheckSession() : intake.open(admitted.userId);
  }
  function dashboardPendingSaveCaseId(): string | null {
    const admitted = admittedIntakeViewer();
    return intakeView === 'dashboard' && admitted ? intake.dashboardPendingSaveCaseId(admitted.userId) : null;
  }
  function takeDashboardIntakeEntry(): boolean {
    const navigation = dashboardIntakeNavigation;
    if (intakeView !== 'intake' || !navigation?.focusIntake || !currentIntakeViewer(navigation.viewer)
      || intake.getSnapshot().phase !== 'editing') return false;
    navigation.focusIntake = false;
    return true;
  }
  function takeDashboardIntakeReturn(): string | null {
    const navigation = dashboardIntakeNavigation;
    const drafts = intake.getSnapshot();
    if (intakeView !== 'dashboard' || !navigation?.entered || !currentIntakeViewer(navigation.viewer)
      || drafts.phase !== 'summary' || drafts.busy) return null;
    dashboardIntakeNavigation = null;
    return drafts.drafts.some(draft => draft.taxFilingCaseId === navigation.sourceCaseId) ? navigation.sourceCaseId : null;
  }
  function acceptProfile(profile: AccountProfile, dashboardAdmission?: DashboardAdmission) {
    if (viewer !== null && viewer !== profile.viewer.userId) intake.invalidate();
    viewer = profile.viewer.userId;
    hasAdmittedProfile = true;
    lastAdmission = { userId: profile.viewer.userId, sessionId: profile.viewer.sessionId, signInId: profile.session.signInId! };
    const record = dashboardAdmission?.caseView;
    update({ phase: 'active', profile, staffAccess: dashboardAdmission?.staffAccess ?? null,
      caseView: record ? { viewer: profile.viewer, session: { signInId: profile.session.signInId,
        serverNow: profile.session.serverNow }, record } : null, error: null });
  }
  function finishDraftRecovery(recovery: ClientSessionRecovery) {
    clearClientRecovery(recovery);
    if (intakeRecovery === recovery) intakeRecovery = null;
  }
  function fallBackFromRecovery(recovery: ClientSessionRecovery) {
    finishDraftRecovery(recovery);
    invalidate();
    update({ recoveryFallback: true });
  }
  function applyIntakeAdmission(profile: AccountProfile, draft: IntakeAdmission['draft'],
    recovery: ClientSessionRecovery | null, exactCaseId?: string) {
    // A case-only denial here already includes a fresh Account access check.
    applyingIntakeAdmission = true;
    try {
      void intake.open(profile.viewer.userId, draft, exactCaseId);
      if (recovery && intake.getSnapshot().intake?.taxFilingCaseId === recovery.draftId) finishDraftRecovery(recovery);
    } finally { applyingIntakeAdmission = false; }
  }
  function draftRecoveryDenied(profile: AccountProfile, draft: IntakeAdmission['draft'], recovery: ClientSessionRecovery) {
    return recovery.expiresAt <= Date.now() || profile.viewer.userId !== recovery.viewerUserId
      || draft?.kind === 'unavailable' && draft.code === 'FORBIDDEN';
  }
  async function admit(admission?: PageAdmission) {
    if (disposed || logoutPromise || logoutState() || snapshot.reauthenticationKey !== null || !allowed(session.getSnapshot().phase)) return;
    clearDashboardResumeActivity();
    request?.abort(); const active = request = new AbortController(), started = ++epoch;
    update({ phase: 'checking', profile: null, caseView: null, error: null, refreshing: false });
    try {
      const profile = admission ? admission.data.profile : await account.profile(active.signal);
      if (disposed || active.signal.aborted || started !== epoch || !allowed(session.getSnapshot().phase)) return;
      if (!profile) throw new AccountRequestError('ACCOUNT_UNAVAILABLE', 502);
      if (profile.session.signInId !== session.getSnapshot().status?.signInId
        || profile.session.policy !== session.getSnapshot().status?.policy) {
        // A native cookie changed between the policy read and profile read.
        // Rebind timing and identity together before revealing either account.
        if (admission) throw new AccountRequestError('ACCOUNT_UNAVAILABLE', 502);
        session.invalidate(); await session.resume(); return;
      }
      const recovery = admission?.view === 'intake' ? admission.recovery
        : recoveryPathname ? readAdmittedClientRecovery(recoveryPathname) : null;
      if (recovery && (profile.viewer.userId !== recovery.viewerUserId
        || admission?.view === 'intake' && draftRecoveryDenied(profile, admission.data.draft, recovery))) {
        fallBackFromRecovery(recovery);
        return;
      }
      if (admission?.view === 'intake' && admission.exactCaseId
        && (admission.expectedViewerUserId && profile.viewer.userId !== admission.expectedViewerUserId
          || !intake.canOpenExactCase(profile.viewer.userId, admission.exactCaseId))) {
        conceal();
        update({ recoveryFallback: true });
        return;
      }
      acceptProfile(profile, admission?.view === 'dashboard' && intakeView === 'dashboard' ? admission.data : undefined);
      if (disposed || started !== epoch || snapshot.phase !== 'active') return;
      if (admission?.view === 'dashboard' && intakeView === 'dashboard') {
        await intake.loadDashboard(profile.viewer.userId, admission.data.drafts);
      } else if (admission?.view === 'intake' && intakeView === 'intake') {
        applyIntakeAdmission(profile, admission.data.draft, admission.recovery, admission.exactCaseId);
      } else await loadIntake(profile.viewer.userId);
    } catch (error) {
      if (disposed || active.signal.aborted || started !== epoch) return;
      intake.conceal();
      const denied = error instanceof AccountRequestError && error.statusCode === 401;
      if (denied && !sessionRecheck) {
        void recheckSession(); return;
      }
      update({ phase: 'unavailable', profile: null, caseView: null,
        error: !denied && error instanceof AccountRequestError ? error.code : 'ACCOUNT_UNAVAILABLE' });
    }
  }
  let wasAllowed = false;
  const stopSession = session.subscribe(() => {
    const active = allowed(session.getSnapshot().phase);
    if (active && !wasAllowed) {
      wasAllowed = true;
      const admission = pageAdmission;
      pageAdmission = null;
      if (admission || !sessionRecheck) void admit(admission ?? undefined);
    }
    else if (!active) wasAllowed = false;
    if (session.getSnapshot().phase === 'warning' || !session.getSnapshot().busy) {
      flushDashboardResumeActivity();
      if (pendingIntakeActivity && (session.getSnapshot().phase === 'warning' || intakeActivityTimer === undefined)) flushIntakeActivity();
    }
  });
  let previousIntakeActivity = intake.getSnapshot();
  const stopIntake = intake.subscribe(() => {
    const previous = previousIntakeActivity;
    const value = previousIntakeActivity = intake.getSnapshot();
    const saveSettled = previous.busy && previous.saveState === 'saving' && !value.busy && value.saveState !== 'saving'
      && previous.viewerUserId === value.viewerUserId
      && previous.intake?.taxFilingCaseId === value.intake?.taxFilingCaseId && currentIntakeActivity();
    if (!applyingIntakeAdmission && snapshot.phase === 'active' && value.phase === 'unavailable'
      && (value.error === 'UNAUTHORIZED' || value.error === 'FORBIDDEN')) {
      // Recheck account access after a private operation loses access. A case
      // revocation may leave the own account usable; a session lock must conceal it.
      void recheckSession();
    } else if (pendingIntakeActivity && intakeActivityTimer === undefined && value.saveState !== 'saving') {
      scheduleIntakeActivity();
    }
    if (saveSettled) void session.flushPendingActivity();
  });
  async function refreshProfile(): Promise<AccountProfile | null> {
    const previous = snapshot.profile;
    if (disposed || snapshot.phase !== 'active' || !previous || logoutPromise || !allowed(session.getSnapshot().phase)) return null;
    clearDashboardResumeActivity();
    request?.abort(); const active = request = new AbortController(), started = ++epoch;
    update({ refreshing: true });
    try {
      const profile = await account.profile(active.signal);
      if (disposed || active.signal.aborted || started !== epoch || !allowed(session.getSnapshot().phase)) return null;
      if (profile.viewer.userId !== previous.viewer.userId || profile.viewer.sessionId !== previous.viewer.sessionId) {
        deny(); return null;
      }
      if (profile.session.signInId !== session.getSnapshot().status?.signInId
        || profile.session.policy !== session.getSnapshot().status?.policy) {
        session.invalidate(); await session.resume(); return null;
      }
      update({ profile, refreshing: false });
      return profile;
    } catch (error) {
      if (!disposed && !active.signal.aborted && started === epoch) {
        conceal();
        // This own-account facade has no Staff/case admission gate. Its403 may
        // mean that removing this sign-in's passkey invalidated its proof.
        // Ask the session service for the actual reason before offering recovery.
        if (error instanceof AccountRequestError && (error.statusCode === 401 || error.statusCode === 403)) void recheckSession();
        else update({ phase: 'unavailable', error: 'ACCOUNT_UNAVAILABLE' });
      }
      return null;
    }
  }
  async function signOut(): Promise<boolean> {
    if (disposed) return false;
    if (logoutPromise) return logoutPromise;
    invalidate(); session.invalidate(); update({ phase: 'signing-out' });
    logoutPromise = Promise.resolve().then(async () => {
      try {
        const result = await logout();
        if (disposed) return false;
        if (result.error || !result.data || typeof result.data !== 'object'
          || !('success' in result.data) || result.data.success !== true) {
          update({ phase: 'logout-unconfirmed', profile: null }); return false;
        }
        notifySessionChange();
        rememberClientRecovery(null);
        intakeRecovery = null;
        invalidate(); session.invalidate(); update({ phase: 'signed-out', reauthenticationKey: null, reauthenticationMode: null, reauthenticationOpen: false });
        return true;
      } catch {
        if (!disposed) update({ phase: 'logout-unconfirmed', profile: null });
        return false;
      } finally { logoutPromise = undefined; }
    });
    return logoutPromise;
  }
  function exitReauthentication() {
    reauthenticationBinding = null;
    invalidate(); session.conceal();
    // Keep the private render gate closed until the fixed Dashboard document
    // navigation destroys this controller, even if that URL is already current.
    update({ reauthenticationOpen: false });
  }
  function recoveryTarget(pathname: string, binding: ReauthenticationBinding | null) {
    if (!binding) return null;
    const intakeRoute = readClientIntakePath(pathname);
    const open: IntakeOpenInput = intakeRoute ? intake.openInput(binding.userId) : {};
    const priorDraft = intakeRoute && intakeRecovery?.viewerUserId === binding.userId
      && intakeRecovery.expiresAt > Date.now() ? intakeRecovery.draftId : undefined;
    const draftId = intakeRoute?.caseId ?? open.exactTaxFilingCaseId ?? open.preferredTaxFilingCaseId ?? priorDraft;
    return { pathname, viewerUserId: binding.userId, draftId };
  }
  function rememberRecovery(pathname: string, selectedDestination?: AuthenticationContinuation) {
    const target = recoveryTarget(pathname, reauthenticationBinding ?? lastAdmission);
    rememberClientRecovery(target && { ...target, selectedDestination });
  }
  async function resumeAfterReauthentication(status: AccountSetupStatus, pathname?: string): Promise<ReauthenticationResult> {
    const proof = reauthenticationProof(status), key = snapshot.reauthenticationKey;
    if (disposed || !proof || key === null || snapshot.reauthenticationMode !== 'dialog' || !snapshot.reauthenticationOpen) return 'ignored';
    const previous = reauthenticationBinding;
    if (previous?.userId === proof.userId && proof.sessionId === previous.sessionId) return 'unavailable';
    if (announcedSession !== proof.sessionId) { announcedSession = proof.sessionId; notifySessionChange(); }
    if (!previous || proof.userId !== previous.userId) {
      // This deliberately signed-in account gets its own landing page. It must
      // not inherit the old account's case, draft or continuation intent.
      exitReauthentication(); return 'account-changed';
    }
    await session.resume();
    if (disposed || snapshot.reauthenticationKey !== key || !snapshot.reauthenticationOpen) return 'ignored';
    const current = session.getSnapshot();
    if (!allowed(current.phase)) return current.phase === 'denied' ? 'forbidden' : 'unavailable';
    request?.abort(); const active = request = new AbortController(), started = ++epoch;
    try {
      const target = pathname ? recoveryTarget(pathname, previous) : null;
      const admission = target?.draftId ? await intakeClient.admit({ open: { exactTaxFilingCaseId: target.draftId },
        expectedViewerUserId: target.viewerUserId }, active.signal) : null;
      const profile = admission ? admission.profile : await account.profile(active.signal);
      if (disposed || active.signal.aborted || started !== epoch || snapshot.reauthenticationKey !== key || !snapshot.reauthenticationOpen) return 'ignored';
      const policy = session.getSnapshot();
      // A native rotation may change a session ID inside one sign-in group.
      // Requiring a new retained group proves this is a full new sign-in.
      if (!profile || !allowed(policy.phase) || profile.viewer.userId !== proof.userId || profile.viewer.sessionId !== proof.sessionId
        || profile.session.signInId === previous.signInId || profile.session.signInId !== policy.status?.signInId
        || profile.session.policy !== policy.status?.policy) return 'unavailable';
      let recovery: ClientSessionRecovery | null = null;
      if (pathname && pathname !== defaultAuthenticationContinuation) {
        rememberClientRecovery(target);
        if (completeClientRecovery(proof.userId) === defaultAuthenticationContinuation) {
          exitReauthentication(); return 'dashboard';
        }
        recovery = readAdmittedClientRecovery(pathname, proof.userId);
        if (recovery && admission && draftRecoveryDenied(profile, admission.draft, recovery)) {
          finishDraftRecovery(recovery);
          exitReauthentication(); return 'dashboard';
        }
        if (admission) intakeRecovery = recovery;
      }
      viewer = proof.userId;
      lastAdmission = { userId: proof.userId, sessionId: proof.sessionId, signInId: profile.session.signInId! };
      reauthenticationBinding = null;
      update({ phase: 'active', profile, error: null, reauthenticationKey: null, reauthenticationMode: null, reauthenticationOpen: false });
      if (!disposed && started === epoch && snapshot.phase === 'active') {
        if (admission) applyIntakeAdmission(profile, admission.draft, recovery, target?.draftId);
        else await loadIntake(proof.userId);
      }
      return 'resumed';
    } catch (error) {
      if (disposed || active.signal.aborted || started !== epoch || snapshot.reauthenticationKey !== key || !snapshot.reauthenticationOpen) return 'ignored';
      return error instanceof AccountRequestError && error.statusCode === 403 ? 'forbidden' : 'unavailable';
    }
  }
  return {
    session, intake, setIntakeView, openDashboardIntake, retryDashboardIntake, retryIntake, dashboardPendingSaveCaseId,
    takeDashboardIntakeEntry, takeDashboardIntakeReturn, rememberIntakeDocumentReturn,
    intakeDocumentReturn, clearIntakeDocumentReturn, intakeQuestionUpload,
    getSnapshot: () => snapshot,
    getServerSnapshot: () => initial,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    conceal, invalidate, deny, refreshProfile, signOut, recordActivity, cancelDashboardResumeActivity,
    refreshAccess: () => recheckSession(true),
    reauthenticate(mode: 'inline' | 'dialog' = 'inline') {
      if (disposed || logoutPromise || logoutState()) return;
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
    resumeAfterReauthentication, exitReauthentication, rememberRecovery,
    hasPriorAdmission(pathname: string) {
      return hasAdmittedProfile || Boolean(readAdmittedClientRecovery(pathname));
    },
    setRecoveryPathname(pathname: string) { recoveryPathname = pathname; },
    completeReauthentication() {
      notifySessionChange();
      session.invalidate();
      update({ reauthenticationKey: null, reauthenticationMode: null, reauthenticationOpen: false });
    },
    async refresh() {
      if (sessionRecheck) await sessionRecheck;
      if (!disposed && !logoutPromise && snapshot.phase !== 'logout-unconfirmed') await session.resume();
    },
    dispose() {
      if (disposed) return;
      invalidate(); stopSession(); stopIntake(); session.dispose(); intake.dispose(); disposed = true; listeners.clear();
    },
  };
}
export type ClientAccountController = ReturnType<typeof createClientAccountController>;
