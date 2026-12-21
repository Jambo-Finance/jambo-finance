import type { GuidedDocumentReceipt, GuidedIntakeAnswers, GuidedJointAnswers, HouseholdConfirmationInput, IntakeAdmissionDraft, IntakeAnswers, IntakeDocumentSnapshot, IntakeDraftSummary, IntakeListResult, IntakeOpenInput, IntakeRecord, IntakeResult, IntakeUploadReceiptResult } from './intake-contracts';
import { currentGuidedQuestionnaireVersion, guidedQuestionnaireVersion, householdConfirmationTopics, isIntakeDocumentSnapshot, isPristineQuestionsIntake } from './intake-contracts';
import { isIntakeAnswers, isIntakeUploadReceiptResult, IntakeRequestError, type IntakeClient, type IntakeConfiguredVersionsUpgrade } from './intake-client';

type SaveState = 'idle' | 'saving' | 'saved' | 'unconfirmed' | 'conflict' | 'error';
export type IntakeSnapshot = Readonly<{
  phase: 'checking' | 'summary' | 'selecting' | 'editing' | 'unavailable' | 'concealed';
  viewerUserId: string | null;
  drafts: readonly IntakeDraftSummary[];
  intake: IntakeRecord | null;
  documents: IntakeDocumentSnapshot | null;
  answers: IntakeAnswers | null;
  dirty: boolean;
  /** Navigation warning only; no concealed answers or identity are exposed. */
  hasUnsavedWork: boolean;
  busy: boolean;
  backgroundSaving: boolean;
  saveState: SaveState;
  pendingOperation: 'create' | 'save' | 'upgrade' | null;
  error: string | null;
}>;
const initial: IntakeSnapshot = Object.freeze({ phase: 'concealed', viewerUserId: null, drafts: [],
  intake: null, documents: null, answers: null, dirty: false, hasUnsavedWork: false, busy: false, backgroundSaving: false, saveState: 'idle', pendingOperation: null, error: null });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function copyGuided(answers: GuidedIntakeAnswers): GuidedIntakeAnswers {
  const confirmation = answers.householdConfirmation;
  return Object.freeze({ ...answers,
    ...(answers.forms1099 ? { forms1099: Object.freeze(answers.forms1099.map(row => Object.freeze({ ...row }))) } : {}),
    ...(answers.dependents ? { dependents: Object.freeze(answers.dependents.map(row => Object.freeze({ ...row }))) } : {}),
    ...(answers.employers ? { employers: Object.freeze(answers.employers.map(row => Object.freeze({ ...row }))) } : {}),
    ...(answers.businesses ? { businesses: Object.freeze(answers.businesses.map(row => Object.freeze({ ...row }))) } : {}),
    ...(confirmation ? { householdConfirmation: Object.freeze({ ...confirmation,
      people: Object.freeze(confirmation.people.map(person => {
        const row = { ...person };
        for (const topic of householdConfirmationTopics) if (row[topic]) row[topic] = Object.freeze({ ...row[topic] });
        return Object.freeze(row);
      })),
    }) } : {}),
    ...(answers.joint ? { joint: Object.freeze({ ...answers.joint,
      ...(answers.joint.spouseIncome ? { spouseIncome: copyGuided(answers.joint.spouseIncome) } : {}) }) } : {}),
  });
}
function sameSources(first: readonly object[] | undefined, second: readonly object[] | undefined) {
  if (first === undefined || second === undefined) return first === second;
  return first.length === second.length && first.every((row, index) => {
    const other = second[index] as Record<string, unknown>;
    const fields = new Set([...Object.keys(row), ...Object.keys(other)]);
    return [...fields].every(key => (row as Record<string, unknown>)[key] === other[key]);
  });
}
const copy = (answers: IntakeAnswers): IntakeAnswers => ({ filingStatus: answers.filingStatus,
  residenceState: answers.residenceState, dependentCount: answers.dependentCount,
  ...(answers.guided ? { guided: copyGuided(answers.guided) } : {}) });
function copyReceipt(file: GuidedDocumentReceipt): GuidedDocumentReceipt {
  return Object.freeze({ ...file, receipt: Object.freeze({ ...file.receipt }),
    ...(file.source ? { source: Object.freeze({ ...file.source }) } : {}) });
}
function sameReceipt(first: GuidedDocumentReceipt, second: GuidedDocumentReceipt) {
  const { receipt: firstReceipt, source: firstSource, ...firstFile } = first;
  const { receipt: secondReceipt, source: secondSource, ...secondFile } = second;
  return sameSources([firstFile], [secondFile]) && sameSources([firstReceipt], [secondReceipt])
    && sameSources(firstSource ? [firstSource] : undefined, secondSource ? [secondSource] : undefined);
}
function copyDocuments(documents: IntakeDocumentSnapshot): IntakeDocumentSnapshot {
  return Object.freeze({ ...documents, items: Object.freeze(documents.items.map(copyReceipt)),
    ...(documents.safety ? { safety: Object.freeze(documents.safety.map(check => Object.freeze({ ...check,
      preview: check.preview ? Object.freeze({ ...check.preview }) : null }))) } : {}) });
}
function copyRecord(intake: IntakeRecord): IntakeRecord {
  return Object.freeze({ ...intake, answers: Object.freeze(copy(intake.answers)),
    ...(intake.documentReceipts ? { documentReceipts: Object.freeze(intake.documentReceipts.map(copyReceipt)) } : {}),
  });
}
function sameJoint(first: GuidedJointAnswers | undefined, second: GuidedJointAnswers | undefined): boolean {
  if (!first || !second) return first === second;
  return (['spouseId', 'spouseName', 'agreement', 'maritalChange', 'differentStates', 'spouseResidenceState', 'uploadChoice'] as const)
    .every(key => first[key] === second[key])
    && same({ filingStatus: null, residenceState: null, dependentCount: null, guided: first.spouseIncome },
      { filingStatus: null, residenceState: null, dependentCount: null, guided: second.spouseIncome });
}
const same = (first: IntakeAnswers, second: IntakeAnswers): boolean => first.filingStatus === second.filingStatus
  && first.residenceState === second.residenceState && first.dependentCount === second.dependentCount
  && (first.guided?.questionnaireVersion ?? 1) === (second.guided?.questionnaireVersion ?? 1)
  && first.guided?.hasDependents === second.guided?.hasDependents
  && sameSources(first.guided?.dependents, second.guided?.dependents)
  && first.guided?.has1099Forms === second.guided?.has1099Forms
  && sameSources(first.guided?.forms1099, second.guided?.forms1099)
  && first.guided?.qualifyingPerson === second.guided?.qualifyingPerson
  && first.guided?.homeCosts === second.guided?.homeCosts && first.guided?.wages === second.guided?.wages
  && sameSources(first.guided?.employers, second.guided?.employers)
  && sameSources(first.guided?.businesses, second.guided?.businesses)
  && first.guided?.business === second.guided?.business
  && first.guided?.businessActivity === second.guided?.businessActivity
  && first.guided?.businessPayment === second.guided?.businessPayment
  && first.guided?.business1099 === second.guided?.business1099
  && first.guided?.businessIncomeRecords === second.guided?.businessIncomeRecords
  && first.guided?.businessExpenses === second.guided?.businessExpenses
  && first.guided?.businessExpenseRecords === second.guided?.businessExpenseRecords
  && sameJoint(first.guided?.joint, second.guided?.joint);
type SaveIntent = Readonly<{ viewerUserId: string; taxFilingCaseId: string; expectedRevision: number;
  requestId: string; answers: Readonly<IntakeAnswers>; householdConfirmation?: HouseholdConfirmationInput }>;

function matchesSavedAnswers(saved: IntakeRecord, intent: SaveIntent): boolean {
  const sent = intent.answers;
  const before = new Map(sent.guided?.householdConfirmation?.people.map(person => [person.personId, person]));
  const after = new Map(saved.answers.guided?.householdConfirmation?.people.map(person => [person.personId, person]));
  const submitted = new Map(intent.householdConfirmation?.answers.map(person => [person.personId, person]));
  if (!before.size && !submitted.size) return after.size === 0 && same(saved.answers, sent);
  if (!sent.guided || !saved.answers.guided) return false;
  if (!sent.guided.dependents || !saved.answers.guided.dependents) {
    // An explicit zero removes the current people and all their confirmation
    // stamps. Require the same saved answers and the server's empty envelope.
    return sent.dependentCount === 0 && sent.guided.hasDependents === 'no'
      && !sent.guided.dependents && !saved.answers.guided.dependents && submitted.size === 0 && after.size === 0
      && saved.answers.guided.householdConfirmation?.people.length === 0 && same(saved.answers, sent);
  }
  if ([...after.keys()].some(id => !before.has(id) && !submitted.has(id))) return false;

  const dependents = sent.guided.dependents.map(person => ({ ...person }));
  for (const [index, person] of dependents.entries()) {
    const accepted = saved.answers.guided.dependents[index];
    if (accepted?.id !== person.id) return false;
    for (const topic of householdConfirmationTopics) {
      const previous = before.get(person.id)?.[topic];
      const stamp = after.get(person.id)?.[topic];
      const reported = submitted.get(person.id)?.[topic];
      if (reported !== undefined) {
        if (stamp?.answer !== reported || stamp.scopeRevision !== saved.revision || stamp.actorUserId !== intent.viewerUserId) return false;
        person[topic] = reported;
      } else if (stamp) {
        if (!previous || !sameSources([stamp], [previous])) return false;
      } else if (previous?.answer === person[topic] && accepted[topic] === undefined) {
        // The server removes a copied answer when a change invalidates its confirmation.
        delete person[topic];
      }
    }
  }
  return same(saved.answers, { ...sent, guided: { ...sent.guided, dependents } });
}

function keepHouseholdAcknowledgement(edited: IntakeAnswers, sent: IntakeAnswers, saved: IntakeAnswers): IntakeAnswers {
  if (!edited.guided || (!sent.guided?.householdConfirmation && !saved.guided?.householdConfirmation)) return edited;
  const guided = { ...edited.guided };
  const confirmation = saved.guided?.householdConfirmation;
  if (confirmation) guided.householdConfirmation = confirmation;
  else delete guided.householdConfirmation;
  const earlier = new Map(sent.guided?.dependents?.map(person => [person.id, person]));
  const accepted = new Map(saved.guided?.dependents?.map(person => [person.id, person]));
  if (guided.dependents) guided.dependents = guided.dependents.map(person => {
    const acknowledged = accepted.get(person.id);
    const prior = earlier.get(person.id);
    if (!acknowledged || !prior) return person;
    const result = { ...person };
    for (const topic of householdConfirmationTopics) if (person[topic] === prior[topic]) {
      const answer = acknowledged[topic];
      if (answer === undefined) delete result[topic];
      else result[topic] = answer;
    }
    return result;
  });
  return { ...edited, guided };
}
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
  let backgroundRequest: Promise<void> | undefined;
  let createIntent: { viewerUserId: string; requestId: string } | null = null;
  let upgradeIntent: { viewerUserId: string; input: Parameters<IntakeConfiguredVersionsUpgrade>[0];
    answers: IntakeAnswers; upgrade: IntakeConfiguredVersionsUpgrade } | null = null;
  let selectionId: string | null = null;
  let selectionCaseId: string | null = null;
  let preparedIntake: IntakeResult | null = null;
  let dashboardReadCaseId: string | null = null;
  const listeners = new Set<() => void>();
  const newRequestId = options.newRequestId ?? (() => crypto.randomUUID());
  function update(patch: Partial<IntakeSnapshot>) {
    if (disposed) return;
    const next = { ...state, ...patch };
    if (!next.busy || next.saveState !== 'saving' || next.pendingOperation !== 'save') next.backgroundSaving = false;
    if (next.phase !== 'editing' || next.busy || next.dirty || next.pendingOperation || !next.intake || !next.viewerUserId
      || next.documents && !isIntakeDocumentSnapshot(next.documents, { viewerUserId: next.viewerUserId, intake: next.intake })) {
      next.documents = null;
    }
    // Concealment clears published content but may retain this viewer's dirty
    // draft in memory. Leaving the layout would still destroy that work.
    const retainedDirty = retained?.dirty && (next.phase !== 'editing'
      || next.intake?.taxFilingCaseId !== retained.taxFilingCaseId);
    state = Object.freeze({ ...next, hasUnsavedWork: Boolean(next.dirty || retainedDirty || saveIntent || createIntent || upgradeIntent) });
    for (const listener of listeners) listener();
  }
  function stop() { generation++; pending?.abort(); pending = undefined; preparedIntake = null; dashboardReadCaseId = null; }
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
    stop(); viewer = null; retained = null; saveIntent = null; createIntent = null; upgradeIntent = null; selectionId = null; selectionCaseId = null;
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
      busy: true, error: null, saveState: saveIntent || createIntent || upgradeIntent ? 'unconfirmed' : 'idle',
      pendingOperation: upgradeIntent ? 'upgrade' : saveIntent ? 'save' : createIntent ? 'create' : null });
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
    if (accessDenied) { retained = null; saveIntent = null; createIntent = null; upgradeIntent = null; selectionId = null; }
    const visibleDrafts = accessDenied ? undefined : dashboardDrafts;
    update({ phase: visibleDrafts ? 'summary' : 'unavailable',
      intake: null, answers: null, drafts: visibleDrafts ?? [], dirty: false,
      busy: false, error: safeError(error), saveState: saveIntent || createIntent || upgradeIntent ? 'unconfirmed' : 'idle',
      pendingOperation: upgradeIntent ? 'upgrade' : saveIntent ? 'save' : createIntent ? 'create' : null });
  }
  function accept(value: IntakeResult, actor: string, epoch: number, expectedCase?: string) {
    if (!resultViewer(value, epoch, actor)) return;
    if (value.intake.taxYear !== 2026 || expectedCase && value.intake.taxFilingCaseId !== expectedCase) {
      failRead(new IntakeRequestError('INTAKE_UNAVAILABLE', 502)); return;
    }
    value = { ...value, intake: copyRecord(value.intake) };
    const previous = retained?.viewerUserId === actor && retained.taxFilingCaseId === value.intake.taxFilingCaseId ? retained : null;
    const intent = saveIntent?.viewerUserId === actor && saveIntent.taxFilingCaseId === value.intake.taxFilingCaseId ? saveIntent : null;
    const draft = copy(previous?.dirty ? previous.answers : intent?.answers ?? value.intake.answers);
    const conflict = previous?.dirty && previous.revision !== value.intake.revision;
    update({ phase: 'editing', viewerUserId: actor, intake: value.intake,
      documents: value.documents && isIntakeDocumentSnapshot(value.documents, value) ? copyDocuments(value.documents) : null,
      answers: Object.freeze(draft),
      drafts: [], dirty: intent !== null || !same(draft, value.intake.answers), busy: false,
      saveState: intent || createIntent || upgradeIntent ? 'unconfirmed' : conflict ? 'conflict' : 'idle',
      pendingOperation: upgradeIntent ? 'upgrade' : intent ? 'save' : createIntent ? 'create' : null,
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
    const prepared = { ...value, intake: copyRecord(value.intake),
      ...(value.documents ? { documents: copyDocuments(value.documents) } : {}) };
    preparedIntake = prepared;
    update({ busy: false, error: null, saveState: saveIntent || upgradeIntent ? 'unconfirmed' : 'idle',
      pendingOperation: upgradeIntent ? 'upgrade' : saveIntent ? 'save' : null });
    return current(epoch, actor) && preparedIntake === prepared ? prepared.intake.taxFilingCaseId : null;
  }
  async function read(taxFilingCaseId: string, actor: string, dashboard = false) {
    const drafts = dashboard ? state.drafts : undefined;
    const { epoch, signal } = begin(actor, dashboard ? 'summary' : 'checking', drafts);
    if (!current(epoch, actor)) return null;
    if (dashboard) dashboardReadCaseId = taxFilingCaseId;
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
    if (upgradeIntent?.viewerUserId === expectedViewerUserId) return { exactTaxFilingCaseId: upgradeIntent.input.taxFilingCaseId };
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
    if (disposed || !viewer || state.phase !== 'selecting' || state.busy || saveIntent || createIntent || upgradeIntent
      || !state.drafts.some(draft => draft.taxFilingCaseId === taxFilingCaseId)) return;
    retained = null;
    await read(taxFilingCaseId, viewer);
  }
  async function requestCreateOrResume(dashboard: boolean) {
    const phase = state.phase;
    const canCreate = dashboard ? phase === 'summary' : phase === 'selecting' || phase === 'editing' && createIntent;
    if (disposed || !viewer || state.busy || saveIntent || upgradeIntent || !canCreate) return null;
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
      let value = await client.createOrResume({ taxYear: 2026, requestId: intent.requestId }, signal);
      if (!resultViewer(value, epoch, actor)) return null;
      if ((value.intake.questionnaireMode === 'questions-only' || value.intake.answers.filingStatus === 'marriedFilingJointly')
        && guidedQuestionnaireVersion(value.intake.answers.guided) < currentGuidedQuestionnaireVersion) {
        const taxFilingCaseId = value.intake.taxFilingCaseId;
        value = await client.read({ taxFilingCaseId }, signal);
        if (!resultViewer(value, epoch, actor)) return null;
        if (value.intake.taxFilingCaseId !== taxFilingCaseId) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      }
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
  function openDashboard(expectedViewerUserId: string, taxFilingCaseId?: string): Promise<string | null> | null {
    if (disposed || !viewer || viewer !== expectedViewerUserId || state.phase !== 'summary'
      || state.busy || preparedIntake) return null;
    if (taxFilingCaseId === undefined) {
      if (state.drafts.length && !createIntent) return null;
      return requestCreateOrResume(true);
    }
    if (createIntent || upgradeIntent && upgradeIntent.input.taxFilingCaseId !== taxFilingCaseId
      || saveIntent && saveIntent.taxFilingCaseId !== taxFilingCaseId
      || !state.drafts.some(draft => draft.taxFilingCaseId === taxFilingCaseId)) return null;
    return read(taxFilingCaseId, viewer, true);
  }
  function usePreparedDashboardIntake(expectedViewerUserId: string, expectedCaseId: string): boolean {
    const value = preparedIntake;
    if (disposed || !viewer || viewer !== expectedViewerUserId || state.phase !== 'summary') return false;
    if (!value) {
      if (dashboardReadCaseId === expectedCaseId && !state.busy) {
        dashboardReadCaseId = null;
        update({ phase: 'unavailable', drafts: [], error: state.error ?? 'INTAKE_UNAVAILABLE' });
      }
      return false;
    }
    if (value.intake.taxFilingCaseId !== expectedCaseId) return false;
    preparedIntake = null; dashboardReadCaseId = null;
    accept(value, viewer, generation);
    return state.intake?.taxFilingCaseId === value.intake.taxFilingCaseId;
  }
  function cancelDashboardOpen(expectedViewerUserId: string, expectedCaseId: string): boolean {
    if (disposed || viewer !== expectedViewerUserId || state.phase !== 'summary' || state.busy
      || (dashboardReadCaseId !== expectedCaseId && preparedIntake?.intake.taxFilingCaseId !== expectedCaseId)) return false;
    stop();
    update({ error: null });
    return true;
  }
  function canOpenExactCase(expectedViewerUserId: string, caseId: string) {
    return createIntent?.viewerUserId !== expectedViewerUserId
      && !(upgradeIntent?.viewerUserId === expectedViewerUserId && upgradeIntent.input.taxFilingCaseId !== caseId)
      && !(saveIntent?.viewerUserId === expectedViewerUserId && saveIntent.taxFilingCaseId !== caseId);
  }
  function dashboardPendingSaveCaseId(expectedViewerUserId: string): string | null {
    const intentViewer = upgradeIntent?.viewerUserId ?? saveIntent?.viewerUserId;
    const caseId = upgradeIntent?.input.taxFilingCaseId ?? saveIntent?.taxFilingCaseId;
    if (viewer !== expectedViewerUserId || intentViewer !== expectedViewerUserId
      || state.phase !== 'summary') return null;
    return state.drafts.some(draft => draft.taxFilingCaseId === caseId) ? caseId ?? null : null;
  }
  function edit(patch: Partial<IntakeAnswers>) {
    if (disposed || state.phase !== 'editing' || (state.busy || saveIntent) && !state.backgroundSaving
      || createIntent || upgradeIntent || !state.answers || !state.intake) return;
    const next = copy(state.answers);
    for (const key of ['filingStatus', 'residenceState', 'dependentCount'] as const) {
      if (Object.hasOwn(patch, key)) Object.assign(next, { [key]: patch[key] });
    }
    if (patch.guided) next.guided = copyGuided(patch.guided);
    if (isPristineQuestionsIntake(state.intake) && next.filingStatus
      && next.filingStatus !== 'single' && next.filingStatus !== 'headOfHousehold'
      && !(next.filingStatus === 'marriedFilingJointly' && next.guided?.questionnaireVersion === 3)
      && (next.guided?.questionnaireVersion === 2 || next.guided?.questionnaireVersion === 3)
      && Object.keys(next.guided).length === 1) {
      delete next.guided;
    }
    update({ answers: Object.freeze(next), documents: null, dirty: !same(next, state.intake.answers)
      || Boolean(saveIntent && !same(next, saveIntent.answers)),
      saveState: state.backgroundSaving ? 'saving' : state.saveState === 'conflict' ? 'conflict' : 'idle', error: state.saveState === 'conflict' ? state.error : null });
    remember();
  }
  function discardUnsavedAnswers() {
    if (disposed || state.phase !== 'editing' || !state.intake || !state.dirty
      || state.busy || saveIntent || createIntent || upgradeIntent) return;
    const answers = Object.freeze(copy(state.intake.answers));
    retained = null;
    update({ answers, dirty: false, saveState: 'idle', error: null });
    remember();
  }
  /** An upload acknowledgement changes file references, never the answers being edited. */
  function acknowledgeDocumentReceipt(value: IntakeUploadReceiptResult): boolean {
    if (!isIntakeUploadReceiptResult(value) || disposed || state.phase !== 'editing' || !state.intake || !viewer
      || value.viewerUserId !== viewer || state.viewerUserId !== viewer
      || value.taxFilingCaseId !== state.intake.taxFilingCaseId) return false;
    const receipts = state.intake.documentReceipts ?? [];
    const retainedReceipt = receipts.find(file => file.versionId === value.documentReceipt.versionId);
    if (retainedReceipt) {
      if (state.documents) update({ documents: null });
      return sameReceipt(retainedReceipt, value.documentReceipt);
    }
    update({ documents: null, intake: copyRecord({ ...state.intake, documentReceipts: [...receipts, value.documentReceipt] }) });
    return true;
  }
  /** A matching admitted seed can initialize Documents only once in this session. */
  function consumeDocumentSnapshot(value: IntakeDocumentSnapshot) {
    if (!disposed && state.documents === value) update({ documents: null });
  }
  async function sendSave(intent: SaveIntent, inBackground = false) {
    const actor = viewer;
    if (!actor || intent.viewerUserId !== actor || state.phase !== 'editing' || state.busy) return;
    stop(); const epoch = generation;
    pending = new AbortController(); const signal = pending.signal;
    update({ busy: true, backgroundSaving: inBackground, saveState: 'saving', pendingOperation: 'save', error: null });
    if (!current(epoch, actor)) return;
    try {
      const result = await client.save({ taxFilingCaseId: intent.taxFilingCaseId, expectedRevision: intent.expectedRevision,
        requestId: intent.requestId, answers: copy(intent.answers),
        ...(intent.householdConfirmation ? { householdConfirmation: intent.householdConfirmation } : {}) }, signal);
      if (!resultViewer(result, epoch, actor)) return;
      if (result.intake.taxFilingCaseId !== intent.taxFilingCaseId || result.intake.taxYear !== 2026
        || result.intake.revision <= intent.expectedRevision || !matchesSavedAnswers(result.intake, intent)) {
        throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      }
      saveIntent = null;
      // An exact answer-save replay may precede a receipt-only commit. Keep
      // acknowledged immutable versions even when that historical ACK arrives later.
      const receipts = new Map((result.intake.documentReceipts ?? []).map(file => [file.versionId, file]));
      for (const file of state.intake?.documentReceipts ?? []) receipts.set(file.versionId, file);
      const accepted = state.intake && state.intake.taxFilingCaseId === intent.taxFilingCaseId
        && state.intake.revision > result.intake.revision ? state.intake : result.intake;
      const intake = receipts.size ? { ...accepted, documentReceipts: [...receipts.values()] } : accepted;
      // Keep edits made after dispatch, including reverting to the previous saved value.
      const answers = state.answers && !same(state.answers, intent.answers)
        ? keepHouseholdAcknowledgement(state.answers, intent.answers, accepted.answers) : accepted.answers;
      const dirty = !same(answers, accepted.answers);
      const conflict = dirty && accepted.revision > result.intake.revision;
      if (!conflict) retained = null;
      update({ intake: copyRecord(intake), answers: Object.freeze(copy(answers)), dirty,
        busy: false, saveState: conflict ? 'conflict' : dirty ? 'idle' : 'saved', pendingOperation: null,
        error: conflict ? 'INTAKE_CHANGED' : null });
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
  async function writeDraft(inBackground: boolean, householdConfirmation?: HouseholdConfirmationInput) {
    if (disposed || !viewer || state.phase !== 'editing' || !state.intake || !state.answers || !state.dirty && !householdConfirmation
      || state.busy || saveIntent || createIntent || upgradeIntent || state.saveState === 'conflict') return;
    const requestId = newRequestId();
    if (!uuid.test(requestId)) { update({ saveState: 'error', error: 'INVALID_REQUEST' }); return; }
    saveIntent = Object.freeze({ viewerUserId: viewer, taxFilingCaseId: state.intake.taxFilingCaseId,
      expectedRevision: state.intake.revision, requestId, answers: Object.freeze(copy(state.answers)),
      ...(householdConfirmation ? { householdConfirmation: Object.freeze({
        scopePersonIds: Object.freeze([...householdConfirmation.scopePersonIds]),
        answers: Object.freeze(householdConfirmation.answers.map(answer => Object.freeze({ ...answer }))),
      }) } : {}) });
    await sendSave(saveIntent, inBackground);
  }
  async function save() {
    if (state.backgroundSaving && backgroundRequest) {
      const epoch = generation;
      await backgroundRequest;
      if (epoch !== generation || state.saveState !== 'idle') return;
    }
    await writeDraft(false);
  }
  async function confirmHousehold(taxFilingCaseId: string, expectedRevision: number, confirmation: HouseholdConfirmationInput) {
    if (state.intake?.taxFilingCaseId !== taxFilingCaseId || state.intake.revision !== expectedRevision || state.dirty) return;
    await writeDraft(false, confirmation);
  }
  /** The mounted, admitted form owns one trailing timer. Inactive tabs never dispatch. */
  function scheduleAutosave() {
    const edited = state;
    if (edited.phase !== 'editing' || !edited.dirty || edited.busy || edited.saveState !== 'idle'
      || !isIntakeAnswers(edited.answers, true)) return;
    const timer = setTimeout(() => {
      if (state !== edited || disposed || typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      const request = writeDraft(true);
      backgroundRequest = request;
      void request.finally(() => { if (backgroundRequest === request) backgroundRequest = undefined; });
    }, 650);
    return () => clearTimeout(timer);
  }
  async function retrySave() {
    if (upgradeIntent && state.saveState === 'unconfirmed') { await upgradeConfiguredVersions(upgradeIntent.upgrade); return; }
    if (disposed || !saveIntent || state.saveState !== 'unconfirmed') return;
    await sendSave(saveIntent);
  }
  /** Explicit adoption keeps its native request identity through uncertain replies. */
  async function upgradeConfiguredVersions(upgrade: IntakeConfiguredVersionsUpgrade): Promise<boolean> {
    if (disposed || !viewer || state.phase !== 'editing' || !state.intake || !state.answers
      || state.busy || state.dirty || saveIntent || createIntent || state.saveState === 'conflict') return false;
    if (!upgradeIntent) {
      const requestId = newRequestId();
      if (!uuid.test(requestId)) { update({ error: 'INVALID_REQUEST' }); return false; }
      upgradeIntent = { viewerUserId: viewer, answers: copy(state.intake.answers), upgrade,
        input: { taxFilingCaseId: state.intake.taxFilingCaseId, expectedRevision: state.intake.revision,
          expectedSelectionId: selectionCaseId === state.intake.taxFilingCaseId ? selectionId : null, requestId } };
    }
    const intent = upgradeIntent, actor = viewer;
    if (intent.viewerUserId !== actor || intent.input.taxFilingCaseId !== state.intake.taxFilingCaseId) return false;
    stop(); const epoch = generation;
    pending = new AbortController(); const signal = pending.signal;
    update({ busy: true, saveState: 'saving', pendingOperation: 'upgrade', error: null });
    if (!current(epoch, actor)) return false;
    try {
      const result = await intent.upgrade(intent.input, signal);
      if (!resultViewer(result, epoch, actor)) return false;
      const next = result.intake;
      if (next.taxFilingCaseId !== intent.input.taxFilingCaseId || next.taxYear !== 2026
        || next.revision < intent.input.expectedRevision
        || !uuid.test(result.selectionId) || next.questionnaireMode !== 'questions-only'
        || (next.answers.guided?.questionnaireVersion ?? 1) < 2
        || next.answers.filingStatus !== intent.answers.filingStatus
        || next.answers.residenceState !== intent.answers.residenceState
        || next.answers.dependentCount !== intent.answers.dependentCount) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      const preserved = copy(next.answers);
      if (preserved.guided) {
        const guided = { ...preserved.guided };
        if (!intent.answers.guided?.joint && guided.joint) {
          if (Object.keys(guided.joint).length !== 1 || !uuid.test(guided.joint.spouseId)) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
          delete guided.joint;
        }
        if (intent.answers.guided?.questionnaireVersion === undefined) delete guided.questionnaireVersion;
        else guided.questionnaireVersion = intent.answers.guided.questionnaireVersion;
        if (!intent.answers.guided && Object.keys(guided).length === 0) delete preserved.guided;
        else preserved.guided = guided;
      }
      if (!same(preserved, intent.answers)) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      const newer = state.intake && state.intake.revision > next.revision ? state.intake : null;
      const accepted = newer ?? next;
      const acceptedAnswers = newer ? state.answers : next.answers;
      const receipts = new Map((next.documentReceipts ?? []).map(file => [file.versionId, file]));
      for (const file of state.intake?.documentReceipts ?? []) receipts.set(file.versionId, file);
      selectionId = newer ? null : result.selectionId; selectionCaseId = newer ? null : next.taxFilingCaseId;
      upgradeIntent = null; retained = null;
      update({ intake: copyRecord({ ...accepted, documentReceipts: [...receipts.values()] }), answers: Object.freeze(copy(acceptedAnswers!)),
        busy: false, dirty: false, saveState: 'saved', pendingOperation: null, error: null });
      if (current(epoch, actor)) remember();
      // An exact retry acknowledges its historical snapshot. Keep a newer
      // admitted draft, settle that intent, then check the configured pair
      // against its current revision before opening Review.
      if (newer && current(epoch, actor)) return upgradeConfiguredVersions(upgrade);
      return current(epoch, actor);
    } catch (error) {
      if (!current(epoch, actor)) return false;
      if (denied(error)) { upgradeIntent = null; failRead(error); return false; }
      const conflict = error instanceof IntakeRequestError && error.statusCode === 409;
      const uncertain = !(error instanceof IntakeRequestError) || error.statusCode >= 500;
      if (!uncertain) upgradeIntent = null;
      update({ busy: false, saveState: conflict ? 'conflict' : uncertain ? 'unconfirmed' : 'error',
        pendingOperation: uncertain ? 'upgrade' : null, error: safeError(error) });
      return false;
    }
  }
  /** Explicitly replace a conflicted local draft. Uncertain writes must first be retried/reconciled. */
  async function reload() {
    if (disposed || !viewer || state.phase !== 'editing' || !state.intake || state.busy || saveIntent || createIntent || upgradeIntent) return;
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
    openDashboard, usePreparedDashboardIntake, cancelDashboardOpen, canOpenExactCase, dashboardPendingSaveCaseId,
    open, openInput, select, createOrResume, edit, discardUnsavedAnswers, acknowledgeDocumentReceipt, consumeDocumentSnapshot, scheduleAutosave, save, confirmHousehold, retrySave, upgradeConfiguredVersions,
    reload, conceal, invalidate, dispose };
}
export type IntakeController = ReturnType<typeof createIntakeController>;
