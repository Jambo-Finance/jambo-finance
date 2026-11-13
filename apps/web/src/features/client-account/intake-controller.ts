import type { IntakeAdmissionDraft, IntakeAnswers, IntakeDraftSummary, IntakeListResult, IntakeOpenInput, IntakeRecord, IntakeResult } from './intake-contracts';
import { IntakeRequestError, type IntakeClient } from './intake-client';

type SaveState = 'idle' | 'saving' | 'saved' | 'unconfirmed' | 'conflict' | 'error';
export type IntakeSnapshot = Readonly<{
  phase: 'checking' | 'summary' | 'selecting' | 'editing' | 'unavailable' | 'concealed';
  viewerUserId: string | null;
  drafts: readonly IntakeDraftSummary[];
  intake: IntakeRecord | null;
  answers: IntakeAnswers | null;
  dirty: boolean;
  /** Navigation warning only; no concealed answers or identity are exposed. */
  hasUnsavedWork: boolean;
  busy: boolean;
  saveState: SaveState;
  pendingOperation: 'create' | 'save' | null;
  error: string | null;
}>;
const initial: IntakeSnapshot = Object.freeze({ phase: 'concealed', viewerUserId: null, drafts: [],
  intake: null, answers: null, dirty: false, hasUnsavedWork: false, busy: false, saveState: 'idle', pendingOperation: null, error: null });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const copy = (answers: IntakeAnswers): IntakeAnswers => ({ filingStatus: answers.filingStatus,
  residenceState: answers.residenceState, dependentCount: answers.dependentCount });
const same = (first: IntakeAnswers, second: IntakeAnswers) => first.filingStatus === second.filingStatus
  && first.residenceState === second.residenceState && first.dependentCount === second.dependentCount;
type SaveIntent = Readonly<{ viewerUserId: string; taxFilingCaseId: string; expectedRevision: number;
  requestId: string; answers: Readonly<IntakeAnswers> }>;
type RetainedDraft = { viewerUserId: string; taxFilingCaseId: string; revision: number; answers: IntakeAnswers; dirty: boolean };
type IntakeListView = 'summary' | 'dashboard';

/** Memory-only presentation state. Every operation still authorizes native identity on the server. */
export function createIntakeController(client: IntakeClient, options: {
  onViewerChanged?: () => void;
  newRequestId?: () => string;
} = {}) {
  let state = initial, generation = 0, disposed = false;
  let viewer: string | null = null;
  let pending: AbortController | undefined;
  let retained: RetainedDraft | null = null;
  let saveIntent: SaveIntent | null = null;
  let createIntent: { viewerUserId: string; requestId: string } | null = null;
  let preparedIntake: IntakeResult | null = null;
  const listeners = new Set<() => void>();
  const newRequestId = options.newRequestId ?? (() => crypto.randomUUID());
  function update(patch: Partial<IntakeSnapshot>) {
    if (disposed) return;
    const next = { ...state, ...patch };
    // Concealment clears published content but may retain this viewer's dirty
    // draft in memory. Leaving the layout would still destroy that work.
    const retainedDirty = retained?.dirty && (next.phase !== 'editing'
      || next.intake?.taxFilingCaseId !== retained.taxFilingCaseId);
    state = Object.freeze({ ...next, hasUnsavedWork: Boolean(next.dirty || retainedDirty || saveIntent || createIntent) });
    for (const listener of listeners) listener();
  }
  function stop() { generation++; pending?.abort(); pending = undefined; preparedIntake = null; }
  function current(epoch: number, actor: string) { return !disposed && epoch === generation && actor === viewer; }
  function remember() {
    if (viewer && state.intake && state.answers) retained = { viewerUserId: viewer,
      taxFilingCaseId: state.intake.taxFilingCaseId,
      revision: state.saveState === 'conflict' && retained?.viewerUserId === viewer
        && retained.taxFilingCaseId === state.intake.taxFilingCaseId ? retained.revision : state.intake.revision,
      answers: copy(state.answers), dirty: state.dirty };
  }
  function conceal() {
    if (disposed) return;
    remember(); stop(); update({ ...initial });
  }
  function invalidate() {
    if (disposed) return;
    stop(); viewer = null; retained = null; saveIntent = null; createIntent = null;
    update({ ...initial });
  }
  function changedViewer() {
    invalidate();
    // Clear first. The callback may synchronously conceal/dispose the parent.
    options.onViewerChanged?.();
  }
  function resultViewer(value: { viewerUserId: string }, epoch: number, actor: string): boolean {
    if (!current(epoch, actor)) return false;
    if (value.viewerUserId !== actor) { changedViewer(); return false; }
    return true;
  }
  function begin(actor: string, phase: IntakeSnapshot['phase'], drafts: IntakeSnapshot['drafts'] = []) {
    stop(); const epoch = generation;
    pending = new AbortController(); const signal = pending.signal;
    update({ phase, viewerUserId: actor, drafts, intake: null, answers: null, dirty: false,
      busy: true, error: null, saveState: saveIntent || createIntent ? 'unconfirmed' : 'idle',
      pendingOperation: saveIntent ? 'save' : createIntent ? 'create' : null });
    return { epoch, signal };
  }
  function safeError(error: unknown) {
    return error instanceof IntakeRequestError ? error.code : 'INTAKE_UNAVAILABLE';
  }
  function denied(error: unknown) {
    return error instanceof IntakeRequestError && [401, 403].includes(error.statusCode);
  }
  function failRead(error: unknown, dashboardDrafts?: IntakeSnapshot['drafts']) {
    const accessDenied = denied(error);
    if (accessDenied) { retained = null; saveIntent = null; createIntent = null; }
    const visibleDrafts = accessDenied ? undefined : dashboardDrafts;
    update({ phase: visibleDrafts ? 'summary' : 'unavailable',
      intake: null, answers: null, drafts: visibleDrafts ?? [], dirty: false,
      busy: false, error: safeError(error), saveState: saveIntent || createIntent ? 'unconfirmed' : 'idle',
      pendingOperation: saveIntent ? 'save' : createIntent ? 'create' : null });
  }
  function accept(value: IntakeResult, actor: string, epoch: number, expectedCase?: string) {
    if (!resultViewer(value, epoch, actor)) return;
    if (value.intake.taxYear !== 2026 || expectedCase && value.intake.taxFilingCaseId !== expectedCase) {
      failRead(new IntakeRequestError('INTAKE_UNAVAILABLE', 502)); return;
    }
    const previous = retained?.viewerUserId === actor && retained.taxFilingCaseId === value.intake.taxFilingCaseId ? retained : null;
    const intent = saveIntent?.viewerUserId === actor && saveIntent.taxFilingCaseId === value.intake.taxFilingCaseId ? saveIntent : null;
    const draft = intent ? copy(intent.answers) : previous?.dirty ? copy(previous.answers) : copy(value.intake.answers);
    const conflict = previous?.dirty && previous.revision !== value.intake.revision;
    update({ phase: 'editing', viewerUserId: actor, intake: value.intake, answers: Object.freeze(draft),
      drafts: [], dirty: intent !== null || !same(draft, value.intake.answers), busy: false,
      saveState: intent || createIntent ? 'unconfirmed' : conflict ? 'conflict' : 'idle',
      pendingOperation: intent ? 'save' : createIntent ? 'create' : null,
      error: conflict && !intent ? 'INTAKE_CHANGED' : null });
    if (!current(epoch, actor)) return;
    // Keep the original expected revision until the owner explicitly reloads a conflict.
    retained = { viewerUserId: actor, taxFilingCaseId: value.intake.taxFilingCaseId,
      revision: previous?.dirty ? previous.revision : value.intake.revision, answers: draft, dirty: state.dirty };
  }
  /** Hold the authorized result until the shared layout enters the questions.
   * The Dashboard snapshot continues to expose only the list projection. */
  function prepareDashboardIntake(value: IntakeResult, actor: string, epoch: number, expectedCase?: string): string | null {
    if (!resultViewer(value, epoch, actor)) return null;
    if (value.intake.taxYear !== 2026 || expectedCase && value.intake.taxFilingCaseId !== expectedCase) {
      failRead(new IntakeRequestError('INTAKE_UNAVAILABLE', 502), state.drafts);
      return null;
    }
    createIntent = null;
    preparedIntake = value;
    update({ busy: false, error: null, saveState: saveIntent ? 'unconfirmed' : 'idle',
      pendingOperation: saveIntent ? 'save' : null });
    return current(epoch, actor) && preparedIntake === value ? value.intake.taxFilingCaseId : null;
  }
  async function read(taxFilingCaseId: string, actor: string, dashboard = false) {
    const drafts = dashboard ? state.drafts : undefined;
    const { epoch, signal } = begin(actor, dashboard ? 'summary' : 'checking', drafts);
    if (!current(epoch, actor)) return null;
    try {
      const value = await client.read({ taxFilingCaseId }, signal);
      if (dashboard) return prepareDashboardIntake(value, actor, epoch, taxFilingCaseId);
      accept(value, actor, epoch, taxFilingCaseId);
    } catch (error) { if (current(epoch, actor)) failRead(error, drafts); }
    return null;
  }
  function beginLoad(expectedViewerUserId: string) {
    if (disposed) return;
    if (!expectedViewerUserId.trim()) { invalidate(); return; }
    remember();
    if (viewer !== null && viewer !== expectedViewerUserId) invalidate();
    viewer = expectedViewerUserId;
    const actor = viewer, { epoch, signal } = begin(actor, 'checking');
    if (!current(epoch, actor)) return;
    return { actor, epoch, signal };
  }
  function openInput(expectedViewerUserId: string): IntakeOpenInput {
    // An unconfirmed write must reopen its exact case. Never substitute another.
    if (saveIntent?.viewerUserId === expectedViewerUserId) return { exactTaxFilingCaseId: saveIntent.taxFilingCaseId };
    if (retained?.viewerUserId === expectedViewerUserId) return { preferredTaxFilingCaseId: retained.taxFilingCaseId };
    return {};
  }
  async function open(expectedViewerUserId: string, admission?: IntakeAdmissionDraft | null, exactCaseId?: string) {
    const load = beginLoad(expectedViewerUserId);
    if (!load) return;
    const { actor, epoch, signal } = load;
    try {
      const input = exactCaseId ? { exactTaxFilingCaseId: exactCaseId } : openInput(actor);
      const result = admission === undefined ? await client.open(input, signal) : admission;
      if (!current(epoch, actor)) return;
      if (!result || result.kind === 'unavailable') {
        const code = result?.code ?? 'INTAKE_UNAVAILABLE';
        throw new IntakeRequestError(code, code === 'FORBIDDEN' ? 403 : code === 'INTAKE_CHANGED' ? 409 : 503);
      }
      const exactCase = input.exactTaxFilingCaseId;
      if (result.kind === 'selected') { accept(result, actor, epoch, exactCase); return; }
      if (!resultViewer(result, epoch, actor)) return;
      if (exactCase) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      update({ phase: 'selecting', drafts: result.drafts, busy: false });
    } catch (error) { if (current(epoch, actor)) failRead(error); }
  }
  async function loadDrafts(expectedViewerUserId: string, view: IntakeListView, admission?: IntakeListResult | null) {
    const load = beginLoad(expectedViewerUserId);
    if (!load) return;
    const { actor, epoch, signal } = load;
    try {
      const result = admission === undefined
        ? await client.list(view === 'dashboard' ? { includeProgress: true } : {}, signal) : admission;
      if (result === null) { failRead(new IntakeRequestError('INTAKE_UNAVAILABLE', 503)); return; }
      if (!resultViewer(result, epoch, actor)) return;
      update({ phase: 'summary', drafts: result.drafts, busy: false });
    } catch (error) { if (current(epoch, actor)) failRead(error); }
  }
  async function select(taxFilingCaseId: string) {
    if (disposed || !viewer || state.phase !== 'selecting' || state.busy || saveIntent || createIntent
      || !state.drafts.some(draft => draft.taxFilingCaseId === taxFilingCaseId)) return;
    retained = null;
    await read(taxFilingCaseId, viewer);
  }
  async function requestCreateOrResume(dashboard: boolean) {
    const phase = state.phase;
    const canCreate = dashboard ? phase === 'summary' : phase === 'selecting' || phase === 'editing' && createIntent;
    if (disposed || !viewer || state.busy || saveIntent || !canCreate) return null;
    const actor = viewer;
    if (!createIntent) {
      const requestId = newRequestId();
      if (!uuid.test(requestId)) { update({ error: 'INVALID_REQUEST' }); return null; }
      createIntent = Object.freeze({ viewerUserId: actor, requestId });
    }
    const intent = createIntent;
    if (intent.viewerUserId !== actor) { invalidate(); return null; }
    const drafts = dashboard ? state.drafts : undefined;
    const { epoch, signal } = begin(actor, dashboard ? 'summary' : 'checking', drafts);
    if (!current(epoch, actor)) return null;
    try {
      const value = await client.createOrResume({ taxYear: 2026, requestId: intent.requestId }, signal);
      if (dashboard) return prepareDashboardIntake(value, actor, epoch);
      if (!resultViewer(value, epoch, actor)) return null;
      createIntent = null; retained = null; accept(value, actor, epoch);
    } catch (error) {
      if (!current(epoch, actor)) return null;
      if (error instanceof IntakeRequestError && error.code === 'INTAKE_SELECTION_REQUIRED') {
        createIntent = null;
        if (dashboard) await loadDrafts(actor, 'dashboard');
        else await open(actor);
        return null;
      }
      if (denied(error)) { createIntent = null; failRead(error); return null; }
      const uncertain = !(error instanceof IntakeRequestError) || error.statusCode >= 500;
      if (!uncertain) createIntent = null;
      update({ phase: dashboard ? 'summary' : 'selecting', busy: false, error: safeError(error),
        saveState: uncertain ? 'unconfirmed' : 'error',
        pendingOperation: uncertain ? 'create' : null });
    }
    return null;
  }
  async function createOrResume() { await requestCreateOrResume(false); }
  async function openDashboard(expectedViewerUserId: string, taxFilingCaseId?: string): Promise<string | null> {
    if (disposed || !viewer || viewer !== expectedViewerUserId || state.phase !== 'summary'
      || state.busy || preparedIntake) return null;
    if (taxFilingCaseId === undefined) {
      if (state.drafts.length && !createIntent) return null;
      return requestCreateOrResume(true);
    }
    if (createIntent || saveIntent && saveIntent.taxFilingCaseId !== taxFilingCaseId
      || !state.drafts.some(draft => draft.taxFilingCaseId === taxFilingCaseId)) return null;
    return read(taxFilingCaseId, viewer, true);
  }
  function usePreparedDashboardIntake(expectedViewerUserId: string, expectedCaseId: string): boolean {
    const value = preparedIntake;
    if (disposed || !viewer || viewer !== expectedViewerUserId || value?.intake.taxFilingCaseId !== expectedCaseId
      || state.phase !== 'summary') return false;
    preparedIntake = null;
    accept(value, viewer, generation);
    return state.intake?.taxFilingCaseId === value.intake.taxFilingCaseId;
  }
  function canOpenExactCase(expectedViewerUserId: string, caseId: string) {
    return createIntent?.viewerUserId !== expectedViewerUserId
      && !(saveIntent?.viewerUserId === expectedViewerUserId && saveIntent.taxFilingCaseId !== caseId);
  }
  function dashboardPendingSaveCaseId(expectedViewerUserId: string): string | null {
    const intent = saveIntent;
    if (viewer !== expectedViewerUserId || intent?.viewerUserId !== expectedViewerUserId
      || state.phase !== 'summary') return null;
    return state.drafts.some(draft => draft.taxFilingCaseId === intent.taxFilingCaseId)
      ? intent.taxFilingCaseId : null;
  }
  function edit(patch: Partial<IntakeAnswers>) {
    if (disposed || state.phase !== 'editing' || state.busy || saveIntent || createIntent || !state.answers || !state.intake) return;
    const next = copy(state.answers);
    for (const key of ['filingStatus', 'residenceState', 'dependentCount'] as const) {
      if (Object.hasOwn(patch, key)) Object.assign(next, { [key]: patch[key] });
    }
    update({ answers: Object.freeze(next), dirty: !same(next, state.intake.answers),
      saveState: state.saveState === 'conflict' ? 'conflict' : 'idle', error: state.saveState === 'conflict' ? state.error : null });
    remember();
  }
  function discardUnsavedAnswers() {
    if (disposed || state.phase !== 'editing' || !state.intake || !state.dirty
      || state.busy || saveIntent || createIntent) return;
    const answers = Object.freeze(copy(state.intake.answers));
    retained = null;
    update({ answers, dirty: false, saveState: 'idle', error: null });
    remember();
  }
  async function sendSave(intent: SaveIntent) {
    const actor = viewer;
    if (!actor || intent.viewerUserId !== actor || state.phase !== 'editing' || state.busy) return;
    stop(); const epoch = generation;
    pending = new AbortController(); const signal = pending.signal;
    update({ busy: true, saveState: 'saving', pendingOperation: 'save', error: null });
    if (!current(epoch, actor)) return;
    try {
      const result = await client.save({ taxFilingCaseId: intent.taxFilingCaseId, expectedRevision: intent.expectedRevision,
        requestId: intent.requestId, answers: copy(intent.answers) }, signal);
      if (!resultViewer(result, epoch, actor)) return;
      if (result.intake.taxFilingCaseId !== intent.taxFilingCaseId || result.intake.taxYear !== 2026
        || result.intake.revision <= intent.expectedRevision || !same(result.intake.answers, intent.answers)) {
        throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      }
      saveIntent = null; retained = null;
      update({ intake: result.intake, answers: Object.freeze(copy(result.intake.answers)), dirty: false,
        busy: false, saveState: 'saved', pendingOperation: null, error: null });
      if (current(epoch, actor)) remember();
    } catch (error) {
      if (!current(epoch, actor)) return;
      if (denied(error)) { saveIntent = null; retained = null; failRead(error); return; }
      const conflict = error instanceof IntakeRequestError && error.statusCode === 409;
      const uncertain = !(error instanceof IntakeRequestError) || error.statusCode >= 500;
      if (!uncertain) saveIntent = null;
      update({ busy: false, saveState: conflict ? 'conflict' : uncertain ? 'unconfirmed' : 'error',
        pendingOperation: uncertain ? 'save' : null, error: safeError(error) });
    }
  }
  async function save() {
    if (disposed || !viewer || state.phase !== 'editing' || !state.intake || !state.answers || !state.dirty
      || state.busy || saveIntent || createIntent || state.saveState === 'conflict') return;
    const requestId = newRequestId();
    if (!uuid.test(requestId)) { update({ saveState: 'error', error: 'INVALID_REQUEST' }); return; }
    saveIntent = Object.freeze({ viewerUserId: viewer, taxFilingCaseId: state.intake.taxFilingCaseId,
      expectedRevision: state.intake.revision, requestId, answers: Object.freeze(copy(state.answers)) });
    await sendSave(saveIntent);
  }
  async function retrySave() {
    if (disposed || !saveIntent || state.saveState !== 'unconfirmed') return;
    await sendSave(saveIntent);
  }
  /** Explicitly replace a conflicted local draft. Uncertain writes must first be retried/reconciled. */
  async function reload() {
    if (disposed || !viewer || state.phase !== 'editing' || !state.intake || state.busy || saveIntent || createIntent) return;
    retained = null;
    await read(state.intake.taxFilingCaseId, viewer);
  }
  function dispose() {
    if (disposed) return;
    invalidate(); disposed = true; listeners.clear();
  }
  return { getSnapshot: () => state, getServerSnapshot: () => initial,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    loadSummary: (expectedViewerUserId: string) => loadDrafts(expectedViewerUserId, 'summary'),
    loadDashboard: (expectedViewerUserId: string, admission?: IntakeListResult | null) => loadDrafts(expectedViewerUserId, 'dashboard', admission),
    openDashboard, usePreparedDashboardIntake, canOpenExactCase, dashboardPendingSaveCaseId,
    open, openInput, select, createOrResume, edit, discardUnsavedAnswers, save, retrySave, reload, conceal, invalidate, dispose };
}
export type IntakeController = ReturnType<typeof createIntakeController>;
