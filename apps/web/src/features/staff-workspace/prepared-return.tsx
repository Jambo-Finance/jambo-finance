'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { z } from 'zod';
import { Button } from '@/components/controls/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/controls/dialog';
import { NativeSelect } from '@/components/controls/native-select';
import { TextField } from '@/components/controls/text-field';
import { Timestamp } from '@/components/formatting/timestamp';
import { residenceStates } from '@/features/client-account/residence-states';
import { fictionalSigningEnabled, PracticeSigning } from '@/features/client-identity/practice-signing';
import { CaseReference, shortCaseReference } from '@/features/tax-filing-cases/case-reference';
import type { ReturnArtifactSelection, ReturnOutcome, ReturnResult, ReturnReviewCommand,
  ReturnReviewExpected, StaffReturnReview } from '@/features/tax-filing-cases/reviewed-return-contract';
import { useWorkspace } from './context';
import type { WorkspaceController } from './controller';
import { createWorkspaceClient, WorkspaceRequestError } from './http-client';
import type { WorkspaceLabels } from './labels';
import { StaffReturnEvidence } from './return-evidence';

type Copy = WorkspaceLabels['preparedReturn'];
type ResultEntry = Pick<ReturnResult, 'outcome' | 'amountCents'>;
type ResultDraft = { outcome: ReturnOutcome; amount: string };
type Decision = 'approve' | 'request-changes';
type WorkspaceScope = Readonly<{ userId: string; sessionId: string; signInId: string;
  membershipRevision: number; epoch: number }>;
export type WorkspacePreparedReturnProps = Readonly<{
  review: StaffReturnReview;
  scope: WorkspaceScope;
  reviewerName?: string;
  feedback: 'pending' | 'uncertain' | 'changed' | 'denied' | null;
  onAction: (action: ReturnReviewCommand) => void;
  onRetry?: () => void;
  onOpenCopy?: (returnVersionId: string, copy: ReturnArtifactSelection) => void;
}>;

const outcomes: readonly ReturnOutcome[] = ['unknown', 'refund', 'due', 'even'];
const hasAmount = (outcome: ReturnOutcome) => outcome === 'refund' || outcome === 'due';
const fractionText = (cents: number) => String(cents % 100).padStart(2, '0');
const moneyText = (cents: number | null) => cents === null ? '' : `${Math.floor(cents / 100)}.${fractionText(cents)}`;
const stateNames = new Map<string, string>(residenceStates);
const stateName = (code: string, copy: Copy) => stateNames.get(code) ?? `${copy.state} ${code}`;
const noResult: ResultEntry = { outcome: 'unknown', amountCents: null };
const artifactKey = (artifact: ReturnArtifactSelection | null) => artifact ? JSON.stringify([artifact.artifactId, artifact.artifactVersionId]) : '';
const artifactSelection = (artifact: ReturnArtifactSelection | null): ReturnArtifactSelection | null => artifact
  && { artifactId: artifact.artifactId, artifactVersionId: artifact.artifactVersionId };

const uuid = z.uuid();
const revision = z.number().int().positive();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const stateCode = z.string().regex(/^[A-Z]{2}$/);
const phase = z.enum(['draft', 'in-review', 'approved', 'changes-requested', 'declined']);
const action = z.enum(['record', 'submit-review', 'approve', 'request-changes', 'decline']);
const staffAction = action.exclude(['decline']);
const artifact = z.object({ artifactId: uuid, artifactVersionId: uuid, sha256: digest,
  sizeBytes: revision, contentType: z.literal('application/pdf') });
const reading = { outcome: z.enum(['refund', 'due', 'even', 'unknown']), amountCents: z.number().int().nonnegative().nullable() };
const result = z.discriminatedUnion('jurisdiction', [z.object({ jurisdiction: z.literal('federal'), ...reading }),
  z.object({ jurisdiction: z.literal('state'), stateCode, ...reading })]).refine(({ outcome, amountCents }) =>
    outcome === 'unknown' ? amountCents === null : outcome === 'even' ? amountCents === 0 : amountCents !== null && amountCents > 0);
const event = z.object({ eventId: uuid, requestId: uuid, taxFilingCaseId: uuid, returnVersionId: uuid,
  reviewRevision: revision, action, phase, actorKind: z.enum(['staff', 'client']), actorUserId: z.string().min(1).max(256),
  reason: z.string().max(1024).nullable(), recordedAt: z.iso.datetime() });
const version = z.object({ taxFilingCaseId: uuid, taxYear: z.number().int(), returnVersionId: uuid, returnRevision: revision,
  source: z.object({ sourceSubmissionId: uuid, sourceReviewToken: digest, sourceDocumentVersionIds: z.array(uuid) }),
  returnCopy: artifact.nullable(), form8879: artifact.nullable(), results: z.array(result).max(57),
  agreedPreparationFeeCents: z.number().int().nonnegative().nullable() });
const reviewResponse = z.object({ taxFilingCaseId: uuid, taxYear: z.number().int(), caseRevision: revision,
  sourceSubmissionId: uuid, sourceMatchesCurrent: z.boolean(), requiredStateCodes: z.array(stateCode).max(56),
  record: z.object({ taxFilingCaseId: uuid, taxYear: z.number().int(), reviewRevision: revision, phase, version,
    approval: event.nullable(), lastEvent: event }).nullable(), allowedActions: z.array(staffAction).max(4),
  artifacts: z.array(z.object({ kind: z.enum(['return-copy', 'form-8879']), artifact })).max(100) });
const acknowledgment = z.object({ receipt: event, matchesCurrent: z.boolean() });
type SelectedSubmission = Readonly<{ caseId: string; submissionId: string }>;

export function createPreparedReturnClient() {
  const client = createWorkspaceClient('/api/tax-filing-cases/reviewed-return');
  return {
    async read(selection: SelectedSubmission, scope: WorkspaceScope, signal: AbortSignal, locale: 'en' | 'sw'): Promise<StaffReturnReview> {
      const response = reviewResponse.safeParse(await client.request<unknown>('staffRead', { taxFilingCaseId: selection.caseId,
        expectedViewerUserId: scope.userId, expectedViewerSessionId: scope.sessionId }, signal, locale));
      if (!response.success || response.data.taxFilingCaseId !== selection.caseId) {
        throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
      }
      if (response.data.sourceSubmissionId !== selection.submissionId) throw new WorkspaceRequestError('RETURN_SOURCE_CHANGED', 409);
      return response.data;
    },
    async write(command: ReturnReviewCommand, signal: AbortSignal, locale: 'en' | 'sw') {
      const response = acknowledgment.safeParse(await client.request<unknown>('staffWrite', command, signal, locale));
      const receipt = response.success ? response.data.receipt : null;
      if (!receipt || receipt.taxFilingCaseId !== command.taxFilingCaseId || receipt.requestId !== command.requestId
        || receipt.actorKind !== 'staff' || receipt.actorUserId !== command.expectedViewerUserId || receipt.action !== command.action
        || receipt.reviewRevision !== command.expectedReviewRevision + 1
        || (command.action === 'record' ? receipt.returnVersionId === command.expectedReturnVersionId
          : receipt.returnVersionId !== command.expectedReturnVersionId)) {
        throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
      }
      return receipt;
    },
  };
}

const returnClient = createPreparedReturnClient();

/** Undefined is invalid, null is unknown, and zero is a recorded amount. */
export function parsePreparedReturnAmount(value: string): number | null | undefined {
  const text = value.trim();
  if (!text) return null;
  const match = /^([0-9]{1,14})(?:\.([0-9]{1,2}))?$/.exec(text);
  if (!match) return;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  if (Number.isSafeInteger(cents)) return cents;
}

function initialResult(result: ResultEntry): ResultDraft {
  return { outcome: result.outcome, amount: hasAmount(result.outcome) ? moneyText(result.amountCents) : '' };
}

function enteredResult(draft: ResultDraft): ResultEntry | undefined {
  if (!hasAmount(draft.outcome)) return { outcome: draft.outcome, amountCents: draft.outcome === 'even' ? 0 : null };
  const cents = parsePreparedReturnAmount(draft.amount);
  if (cents !== null && cents !== undefined && cents > 0) return { outcome: draft.outcome, amountCents: cents };
}

function ResultField({ label, value, copy, onChange }: {
  label: string; value: ResultDraft; copy: Copy; onChange: (result: ResultDraft) => void;
}) {
  const id = useId();
  return <fieldset className={hasAmount(value.outcome) ? 'grid min-w-0 gap-3 border-0 p-0 lg:grid-cols-2'
    : 'grid min-w-0 gap-3 border-0 p-0'}>
    <legend className='mb-2 font-semibold'>{label}</legend>
    <div className='workspace-field'>
      <label htmlFor={id}>{copy.result}</label>
      <NativeSelect id={id} value={value.outcome} containerClassName='w-full' onChange={event => {
        const outcome = outcomes.find(item => item === event.currentTarget.value);
        if (outcome) onChange({ outcome, amount: hasAmount(outcome) ? value.amount : '' });
      }}>
        {outcomes.map(outcome => <option key={outcome} value={outcome}>{copy.outcomes[outcome]}</option>)}
      </NativeSelect>
    </div>
    {hasAmount(value.outcome) && <TextField label={copy.amount} inputMode='decimal' required maxLength={17}
      value={value.amount} pattern='[0-9]{1,14}(\.[0-9]{1,2})?' onChange={event => onChange({ ...value, amount: event.target.value })} />}
  </fieldset>;
}

function ResultSummary({ result, copy, money }: { result: ResultEntry; copy: Copy; money: Intl.NumberFormat }) {
  if (result.amountCents === null) return <>{copy.outcomes.unknown}</>;
  return <>{copy.outcomes[result.outcome]} · <span className='tabular-nums'>{formatAmount(result.amountCents, money)}</span></>;
}

function formatAmount(cents: number, money: Intl.NumberFormat) {
  return money.formatToParts(Math.floor(cents / 100)).map(part => part.type === 'fraction' ? fractionText(cents) : part.value).join('');
}

function ArtifactField({ label, empty, value, options, onChange }: {
  label: string; empty: string; value: ReturnArtifactSelection | null; options: readonly ReturnArtifactSelection[];
  onChange: (artifact: ReturnArtifactSelection | null) => void;
}) {
  const id = useId();
  const selection = artifactKey(value);
  return <div className='workspace-field'>
    <label htmlFor={id}>{label}</label>
    <NativeSelect id={id} value={selection} containerClassName='w-full' onChange={event => {
      const key = event.currentTarget.value;
      onChange(artifactSelection(options.find(option => artifactKey(option) === key) ?? null));
    }}>
      <option value=''>{empty}</option>
      {value && !options.some(option => artifactKey(option) === selection)
        && <option value={selection} title={value.artifactVersionId} disabled>{shortCaseReference(value.artifactVersionId)}</option>}
      {options.map(option => <option key={artifactKey(option)} value={artifactKey(option)} title={option.artifactVersionId}>
        {shortCaseReference(option.artifactVersionId)}
      </option>)}
    </NativeSelect>
  </div>;
}

function sameScope(snapshot: ReturnType<WorkspaceController['getSnapshot']>, scope: WorkspaceScope) {
  const admission = snapshot.admission;
  return snapshot.phase === 'active' && snapshot.reauthenticationKey === null && snapshot.epoch === scope.epoch
    && admission?.viewer.userId === scope.userId && admission.viewer.sessionId === scope.sessionId
    && admission.membership.revision === scope.membershipRevision && admission.sessionPolicy.signInId === scope.signInId;
}

export function WorkspacePreparedReturnEntry({ showFilingEvidence = true, ...selection }: SelectedSubmission & { showFilingEvidence?: boolean }) {
  const { state, locale } = useWorkspace();
  const admission = state.admission;
  if (!admission?.sessionPolicy.signInId) return null;
  const scope = { userId: admission.viewer.userId, sessionId: admission.viewer.sessionId,
    membershipRevision: admission.membership.revision, signInId: admission.sessionPolicy.signInId, epoch: state.epoch };
  if (!sameScope(state, scope)) return null;
  return <PreparedReturnDisclosure key={JSON.stringify([selection.caseId, selection.submissionId, scope, locale])}
    selection={selection} scope={scope} showFilingEvidence={showFilingEvidence} />;
}

function PreparedReturnDisclosure({ selection, scope, showFilingEvidence }: {
  selection: SelectedSubmission; scope: WorkspaceScope; showFilingEvidence: boolean;
}) {
  const { labels, controller, locale } = useWorkspace();
  const [attempt, setAttempt] = useState<number | null>(null);
  const [review, setReview] = useState<StaffReturnReview | null>(null);
  const [feedback, setFeedback] = useState<WorkspacePreparedReturnProps['feedback'] | 'unavailable'>(null);
  const lifetime = useRef<AbortController | null>(null);
  const queued = useRef<ReturnReviewCommand | null>(null);
  const writing = useRef(false);
  const section = useRef<HTMLDivElement>(null);
  const { caseId, submissionId } = selection;
  const { userId, sessionId, signInId, membershipRevision, epoch } = scope;

  useEffect(() => {
    if (attempt === null) return;
    const abort = new AbortController();
    lifetime.current = abort;
    const boundScope = { userId, sessionId, signInId, membershipRevision, epoch };
    const current = () => !abort.signal.aborted && !document.hidden && sameScope(controller.getSnapshot(), boundScope);
    if (current()) void returnClient.read({ caseId, submissionId }, boundScope, abort.signal, locale).then(data => {
      if (current()) setReview(data);
    }, error => {
      if (!current()) return;
      if (error instanceof WorkspaceRequestError && error.status === 401) void controller.recheckSession();
      setFeedback(returnReadFailure(error));
    });
    return () => abort.abort();
  }, [attempt, caseId, controller, epoch, locale, membershipRevision, sessionId, signInId, submissionId, userId]);

  useEffect(() => {
    const currentSection = section.current;
    if (review && currentSection === document.activeElement) currentSection?.scrollIntoView({ block: 'start' });
  }, [review]);

  function open() {
    if (writing.current) return;
    section.current?.focus();
    setReview(null);
    setFeedback(null);
    setAttempt(value => (value ?? 0) + 1);
  }

  async function write(command: ReturnReviewCommand) {
    const lifetimeSignal = lifetime.current?.signal;
    const current = () => !lifetimeSignal?.aborted && !document.hidden && sameScope(controller.getSnapshot(), scope);
    if (!lifetimeSignal || writing.current || !review || !current() || (queued.current && queued.current !== command)) return;
    queued.current = command;
    writing.current = true;
    setFeedback('pending');
    try {
      const receipt = await returnClient.write(command, lifetimeSignal, locale);
      if (!current()) return;
      const fresh = await returnClient.read(selection, scope, lifetimeSignal, locale);
      if (!current()) return;
      if (!fresh.record || fresh.record.reviewRevision < receipt.reviewRevision
        || (fresh.record.reviewRevision === receipt.reviewRevision && fresh.record.lastEvent.eventId !== receipt.eventId)) {
        throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
      }
      queued.current = null;
      setReview(fresh);
      setFeedback(null);
    } catch (error) {
      if (!current()) return;
      const failure = returnReadFailure(error);
      if (failure !== 'unavailable') {
        queued.current = null;
        setReview(null);
      }
      setFeedback(failure === 'unavailable' ? 'uncertain' : failure);
      if (error instanceof WorkspaceRequestError && error.status === 401) void controller.recheckSession();
    } finally {
      writing.current = false;
    }
  }

  const approvedVersion = review?.record?.phase === 'approved' && review.record.approval && review.sourceMatchesCurrent
    ? review.record : null;
  return <div ref={section} tabIndex={-1} aria-label={labels.preparedReturn.title} role='region'>
    {review && feedback !== 'denied' && feedback !== 'unavailable' ?
      <>
        <WorkspacePreparedReturn review={review} scope={scope} feedback={feedback}
          onAction={command => void write(command)} onRetry={() => { if (queued.current) void write(queued.current); }} />
        {fictionalSigningEnabled && approvedVersion && feedback === null && <PracticeSigning
          key={`practice:${approvedVersion.version.returnVersionId}:${approvedVersion.reviewRevision}`}
          audience='ero' locale={locale} entry={{ taxFilingCaseId: caseId, expectedViewer: { userId, sessionId },
            returnVersionId: approvedVersion.version.returnVersionId, reviewRevision: approvedVersion.reviewRevision }}
          isCurrent={() => sameScope(controller.getSnapshot(), scope)} onAccessDenied={() => void controller.recheckSession()} />}
        {approvedVersion && feedback === null && <StaffReturnEvidence
          key={`${approvedVersion.version.returnVersionId}:${approvedVersion.reviewRevision}`}
          approval={{ taxFilingCaseId: caseId, expectedViewerUserId: userId, expectedViewerSessionId: sessionId,
            returnVersionId: approvedVersion.version.returnVersionId, reviewRevision: approvedVersion.reviewRevision }}
          jurisdictions={showFilingEvidence ? ['federal', ...review.requiredStateCodes] : []} feeAvailable
          isCurrent={() => sameScope(controller.getSnapshot(), scope)} />}
      </>
      : attempt === null ? <Button variant='secondary' onClick={open}>{labels.preparedReturn.title}</Button>
      : !feedback ? <p role='status'>{labels.common.loading}</p>
      : <div className='grid gap-2'>
        <p role='alert'>{feedback === 'changed' ? labels.preparedReturn.changed : feedback === 'denied'
          ? labels.preparation.denied : labels.preparation.unavailable}</p>
        {feedback !== 'denied' && <div><Button variant='secondary' onClick={open}>{labels.common.retry}</Button></div>}
      </div>}
  </div>;
}

function returnReadFailure(error: unknown) {
  if (error instanceof WorkspaceRequestError) {
    if (error.status === 401 || error.status === 403 || error.status === 404) return 'denied';
    if (error.status === 409) return 'changed';
  }
  return 'unavailable';
}

export function WorkspacePreparedReturn(props: WorkspacePreparedReturnProps) {
  const workspace = useWorkspace();
  const { taxFilingCaseId, taxYear, caseRevision, sourceSubmissionId, sourceMatchesCurrent, record, requiredStateCodes } = props.review;
  if (!sameScope(workspace.state, props.scope) || props.feedback === 'denied'
    || record && (record.taxFilingCaseId !== taxFilingCaseId || record.version.taxFilingCaseId !== taxFilingCaseId
      || record.taxYear !== taxYear || record.version.taxYear !== taxYear)) return null;
  if (props.feedback === 'changed') return <p role='alert'>{workspace.labels.preparedReturn.changed}</p>;
  return <PreparedReturnPanel key={JSON.stringify([props.scope, taxFilingCaseId, caseRevision, sourceSubmissionId, sourceMatchesCurrent,
    record?.reviewRevision, record?.version.returnVersionId, requiredStateCodes])} {...props} />;
}

function PreparedReturnPanel({ review, scope, reviewerName, feedback, onAction, onRetry, onOpenCopy }: WorkspacePreparedReturnProps) {
  const { controller, locale, labels } = useWorkspace();
  const copy = labels.preparedReturn;
  const { record, requiredStateCodes, allowedActions } = review;
  const returnCopies = review.artifacts.filter(choice => choice.kind === 'return-copy').map(choice => choice.artifact);
  const authorizationForms = review.artifacts.filter(choice => choice.kind === 'form-8879').map(choice => choice.artifact);
  const version = record?.version;
  const sourceChanged = Boolean(version && (!review.sourceMatchesCurrent || version.source.sourceSubmissionId !== review.sourceSubmissionId));
  const canEdit = allowedActions.includes('record');
  const previousResults = sourceChanged ? [] : version?.results ?? [];
  const federalResult = previousResults.find(result => result.jurisdiction === 'federal') ?? noResult;
  const initialStates = requiredStateCodes.map(code => initialResult(previousResults.find(result =>
    result.jurisdiction === 'state' && result.stateCode === code) ?? noResult));
  const initialFee = moneyText(sourceChanged ? null : version?.agreedPreparationFeeCents ?? null);
  const savedCopy = sourceChanged ? null : artifactSelection(version?.returnCopy ?? null);
  const savedForm = sourceChanged ? null : artifactSelection(version?.form8879 ?? null);
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const started = useRef(false);
  const [submitted, setSubmitted] = useState(false);
  const [federal, setFederal] = useState(() => initialResult(federalResult));
  const [states, setStates] = useState(initialStates);
  const [fee, setFee] = useState(initialFee);
  const [returnCopy, setReturnCopy] = useState(savedCopy);
  const [form8879, setForm8879] = useState(savedForm);
  const [invalid, setInvalid] = useState(false);
  const [decision, setDecision] = useState<{ action: Decision; opener: HTMLButtonElement } | null>(null);
  const [note, setNote] = useState('');
  const reason = note.trim();
  const noteAllowed = Boolean(reason) && reason.isWellFormed() && !reason.includes('\u0000') && new TextEncoder().encode(reason).length <= 1024;

  const pending = feedback === 'pending' || submitted && feedback === null;
  const busy = pending || feedback === 'uncertain';
  const canReview = Boolean(version) && !sourceChanged;
  const money = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' });
  const dirty = canEdit && (!version || sourceChanged || JSON.stringify([federal, states, fee, returnCopy, form8879])
    !== JSON.stringify([initialResult(federalResult), initialStates, initialFee, savedCopy, savedForm]));

  function isCurrent() {
    const phase = controller.session.getSnapshot().phase;
    return !document.hidden && (phase === 'ready' || phase === 'warning') && sameScope(controller.getSnapshot(), scope);
  }
  function expected(): ReturnReviewExpected {
    return { taxFilingCaseId: review.taxFilingCaseId, expectedViewerUserId: scope.userId,
      expectedViewerSessionId: scope.sessionId, expectedCaseRevision: review.caseRevision,
      expectedReviewRevision: record?.reviewRevision ?? 0, expectedReturnVersionId: version?.returnVersionId ?? null,
      requestId: crypto.randomUUID() };
  }
  function dispatch(command: ReturnReviewCommand) {
    if (busy || started.current || !allowedActions.includes(command.action) || !isCurrent()) return;
    started.current = true;
    setSubmitted(true);
    onAction(command);
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canEdit || !dirty) return;
    const federalResult = enteredResult(federal), feeCents = parsePreparedReturnAmount(fee);
    const stateResults: ReturnResult[] = requiredStateCodes.flatMap((stateCode, index) => {
      const result = enteredResult(states[index]);
      return result ? [{ jurisdiction: 'state' as const, stateCode, ...result }] : [];
    });
    if (!federalResult || feeCents === undefined || stateResults.length !== requiredStateCodes.length) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    dispatch({ ...expected(), action: 'record', sourceSubmissionId: review.sourceSubmissionId,
      returnCopy, form8879, results: [{ jurisdiction: 'federal', ...federalResult }, ...stateResults], agreedPreparationFeeCents: feeCents });
  }
  function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canReview || dirty || !decision || busy || !isCurrent() || !allowedActions.includes(decision.action)) return;
    if (decision.action === 'request-changes' && !noteAllowed) return;
    setDecision(null);
    dispatch(decision.action === 'approve' ? { ...expected(), action: 'approve' }
      : { ...expected(), action: 'request-changes', reason });
  }

  const copyVersion = version?.returnCopy;
  return <section className='workspace-work-section grid min-w-0 gap-3' aria-labelledby={headingId}
    aria-busy={pending} data-prepared-return={version?.returnVersionId ?? ''}>
    <header className='flex flex-wrap items-start justify-between gap-2'>
      <h2 id={headingId} ref={heading} tabIndex={-1}>{copy.title}</h2>
      <p role='status' className='font-semibold'>{sourceChanged ? copy.earlierSource : copy.stages[record?.phase ?? 'draft']}</p>
    </header>
    <dl className='grid min-w-0 grid-cols-2 gap-x-3 gap-y-2 text-sm sm:grid-cols-3'>
      <div><dt className='workspace-muted'>{labels.preparation.caseReference}</dt><dd><CaseReference value={review.taxFilingCaseId} /></dd></div>
      <div><dt className='workspace-muted'>{copy.taxYear}</dt><dd>{review.taxYear}</dd></div>
      {reviewerName && <div className='col-span-full sm:col-span-1'><dt className='workspace-muted'>{copy.reviewer}</dt>
        <dd className='break-words'>{reviewerName}</dd></div>}
    </dl>
    <details className='min-w-0 rounded-lg border border-[var(--workspace-divider)] px-3 text-sm open:pb-3'>
      <summary className='cursor-pointer font-semibold'>{copy.versionDetails}</summary>
      <dl className='mt-2 grid gap-2 text-sm sm:grid-cols-2'>
        <div><dt className='workspace-muted'>{copy.savedSubmission}</dt><dd className='break-all'>{version?.source.sourceSubmissionId ?? review.sourceSubmissionId}</dd></div>
        <div><dt className='workspace-muted'>{copy.returnVersion}</dt><dd className='break-all'>{version?.returnVersionId ?? copy.versionPending}</dd></div>
        {version && <div><dt className='workspace-muted'>{copy.revision}</dt><dd>{version.returnRevision}</dd></div>}
        {copyVersion && <div><dt className='workspace-muted'>{copy.copyVersion}</dt><dd className='break-all'>{copyVersion.artifactVersionId}</dd></div>}
        {copyVersion && <div className='sm:col-span-2'><dt className='workspace-muted'>{copy.copyFingerprint}</dt>
          <dd className='break-all'>{copyVersion.sha256}</dd></div>}
      </dl>
    </details>
    {version && copyVersion && onOpenCopy && <div><Button type='button' variant='secondary' disabled={pending}
      onClick={() => {
        if (isCurrent()) onOpenCopy(version.returnVersionId, { artifactId: copyVersion.artifactId, artifactVersionId: copyVersion.artifactVersionId });
      }}>
      {copy.openCopy}
    </Button></div>}
    {record && <p className='workspace-muted text-sm'>{copy.decisionDate} <Timestamp value={record.lastEvent.recordedAt} locale={locale} /></p>}
    {record?.lastEvent.reason && <p className='break-words'><strong>{copy.decisionReason}</strong> {record.lastEvent.reason}</p>}
    {canEdit ? <form className='workspace-form gap-3!' onSubmit={save}>
      <fieldset disabled={busy} className='grid min-w-0 gap-3'>
        <ResultField label={copy.federal} value={federal} copy={copy} onChange={setFederal} />
        {requiredStateCodes.map((code, index) => <ResultField key={code} label={stateName(code, copy)} value={states[index]} copy={copy}
          onChange={result => setStates(previous => previous.map((value, item) => item === index ? result : value))} />)}
        <TextField label={copy.fee} hint={copy.feeHint} inputMode='decimal' maxLength={17} pattern='[0-9]{1,14}(\.[0-9]{1,2})?'
          value={fee} onChange={event => setFee(event.target.value)} />
        <div className='grid min-w-0 gap-3 sm:grid-cols-2'>
          <ArtifactField label={copy.returnCopy} empty={copy.copyUnselected} options={returnCopies} value={returnCopy} onChange={setReturnCopy} />
          {(authorizationForms.length > 0 || form8879) && <ArtifactField label={copy.authorizationForm}
            empty={copy.copyUnselected} options={authorizationForms} value={form8879} onChange={setForm8879} />}
        </div>
        {invalid && <p role='alert'>{copy.invalidFigures}</p>}
        <div className='flex justify-end'><Button type='submit' disabled={!dirty}>{copy.saveFigures}</Button></div>
      </fieldset>
    </form> : <dl className='grid gap-2'>
      {(version?.results ?? []).map(result => <div key={result.jurisdiction === 'federal' ? 'federal' : result.stateCode}
        className='flex flex-wrap justify-between gap-2 border-b border-[var(--workspace-divider)] pb-2'>
        <dt>{result.jurisdiction === 'federal' ? copy.federal : stateName(result.stateCode, copy)}</dt>
        <dd className='font-semibold'><ResultSummary result={result} copy={copy} money={money} /></dd>
      </div>)}
      <div className='flex flex-wrap justify-between gap-2'><dt>{copy.fee}</dt>
        <dd className='font-semibold tabular-nums'>{typeof version?.agreedPreparationFeeCents === 'number'
          ? formatAmount(version.agreedPreparationFeeCents, money) : copy.feeUnrecorded}</dd></div>
    </dl>}
    {feedback === 'uncertain' && <div>
      <p role='alert'>{copy.unconfirmed}</p>
      {onRetry && <Button type='button' variant='secondary' onClick={() => { if (isCurrent()) onRetry(); }}>{copy.retry}</Button>}
    </div>}
    {allowedActions.includes('submit-review') && canReview
      && <div><Button type='button' disabled={busy || dirty} onClick={() => dispatch({ ...expected(), action: 'submit-review' })}>
        {copy.submitForReview}
      </Button></div>}
    {canReview && <div className='workspace-actions'>
      {(['request-changes', 'approve'] as const).filter(action => allowedActions.includes(action)).map(action => <Button key={action}
        type='button' variant={action === 'approve' ? 'primary' : 'secondary'} disabled={busy || dirty} aria-haspopup='dialog'
        onClick={event => { setNote(''); setDecision({ action, opener: event.currentTarget }); }}>
        {action === 'approve' ? copy.approve : copy.requestChanges}
      </Button>)}
    </div>}
    {decision && canReview && allowedActions.includes(decision.action) && <Dialog open onOpenChange={open => { if (!open) setDecision(null); }}>
      <DialogContent className='workspace-dialog overflow-y-auto p-4!' lang={locale}
        returnFocus={{ opener: decision.opener, fallbackRef: heading }}>
        <form className='workspace-form gap-3!' onSubmit={confirm}>
          <DialogTitle>{decision.action === 'approve' ? copy.approve : copy.requestChanges}</DialogTitle>
          <DialogDescription>{decision.action === 'approve' ? copy.approveHelp : copy.changesHelp}</DialogDescription>
          <p className='break-all text-sm'>{copy.returnVersion} {version?.returnVersionId} · {copy.revision} {version?.returnRevision}</p>
          {decision.action === 'request-changes' && <label className='workspace-field'>
            {copy.reviewNote}<textarea required maxLength={1024} value={note} onChange={event => setNote(event.target.value)} />
          </label>}
          <div className='workspace-actions'>
            <Button type='submit' disabled={busy || decision.action === 'request-changes' && !noteAllowed}>
              {decision.action === 'approve' ? copy.approve : copy.requestChanges}
            </Button>
            <Button type='button' variant='secondary' onClick={() => setDecision(null)}>{copy.cancel}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>}
  </section>;
}
