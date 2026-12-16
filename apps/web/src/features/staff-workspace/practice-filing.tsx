'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { z } from 'zod';
import { Button } from '@/components/controls/button';
import { NativeSelect } from '@/components/controls/native-select';
import { TextField } from '@/components/controls/text-field';
import { Timestamp } from '@/components/formatting/timestamp';
import { residenceStates } from '@/features/client-account/residence-states';
import type { FilingJurisdiction, FilingViewer, PracticeFilingCommand, PracticeFilingReceipt,
  StaffFilingHistory } from '@/features/tax-filing-cases/filing-attempt-contract';
import { useWorkspace } from './context';
import type { WorkspaceController } from './controller';
import { createWorkspaceClient, WorkspaceRequestError } from './http-client';
import type { WorkspaceLabels } from './labels';

type Copy = WorkspaceLabels['practiceFiling'];
type Scope = FilingViewer & { signInId: string; membershipRevision: number; epoch: number };
const status = z.enum(['SUBMITTED', 'VALIDATION_FAILED', 'ACCEPTED', 'REJECTED_RETRYABLE', 'REJECTED_FINAL']);
const reported = status.extract(['ACCEPTED', 'REJECTED_RETRYABLE', 'REJECTED_FINAL']);
const nextAction = z.enum(['none', 'await-acknowledgment', 'staff-correction', 'staff-follow-up']);
const uuid = z.uuid();
const revision = z.number().int().min(1).max(2_147_483_647);
const time = z.iso.datetime();
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const jurisdiction = z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('federal') }),
  z.strictObject({ kind: z.literal('state'), stateCode: z.string().regex(/^[A-Z]{2}$/u) })]);
const releaseOption = z.object({ jurisdiction, returnVersionId: uuid, reviewRevision: revision, artifactVersionId: uuid,
  artifactSha256: sha256, previousAttemptId: uuid.nullable() });
const observationOption = z.object({ jurisdiction, attemptId: uuid, attemptNumber: revision, occurredAt: time });
const receipt = z.object({ eventId: uuid, requestId: uuid, taxFilingCaseId: uuid, revision, jurisdiction, attemptId: uuid,
  attemptNumber: revision, previousAttemptId: uuid.nullable(), returnVersionId: uuid, reviewRevision: revision,
  artifactVersionId: uuid, artifactSha256: sha256, action: z.enum(['release', 'validation-failed', 'observe', 'evidence-conflict']),
  status, reportedStatus: reported.nullable(), reason: z.string().max(500).nullable(), evidenceReference: uuid.nullable(),
  practiceDueAt: time.nullable(), occurredAt: time, recordedAt: time, actorUserId: z.string().min(1).max(256), nextAction });
const historyResponse = z.object({ taxFilingCaseId: uuid, revision: revision.or(z.literal(0)),
  jurisdictions: z.array(z.object({ jurisdiction, status: status.or(z.literal('NOT_CREATED')), attemptNumber: revision.nullable(),
    recordedAt: time.nullable(), nextAction })).max(57), permissions: z.array(z.enum(['release', 'reconcile'])).max(2),
  grantIds: z.object({ release: uuid.optional(), reconcile: uuid.optional() }), entries: z.array(receipt).max(40),
  beforeRevision: revision.nullable(), releaseOptions: z.array(releaseOption).max(100), observationOptions: z.array(observationOption).max(57) });

const jurisdictionKey = (value: FilingJurisdiction) => value.kind === 'federal' ? 'federal' : value.stateCode;
const states = new Map<string, string>(residenceStates);
function jurisdictionName(value: FilingJurisdiction, federal: string) {
  return value.kind === 'federal' ? federal : states.get(value.stateCode) ?? value.stateCode;
}

function matchesReceipt(saved: PracticeFilingReceipt, command: PracticeFilingCommand) {
  if (saved.taxFilingCaseId !== command.taxFilingCaseId || saved.requestId !== command.requestId
    || saved.actorUserId !== command.expectedViewerUserId || saved.revision !== command.expectedRevision + 1
    || jurisdictionKey(saved.jurisdiction) !== jurisdictionKey(command.jurisdiction)
    || 'reason' in command && (saved.reason !== command.reason || saved.practiceDueAt !== command.practiceDueAt)) return false;
  if (command.action === 'observe') return saved.attemptId === command.attemptId
    && saved.evidenceReference === command.evidenceReference && saved.occurredAt === command.occurredAt
    && (saved.action === 'observe' && saved.status === command.outcome
      || saved.action === 'evidence-conflict' && saved.reportedStatus === command.outcome);
  return saved.action === command.action && saved.returnVersionId === command.returnVersionId
    && saved.reviewRevision === command.reviewRevision && saved.artifactVersionId === command.artifactVersionId
    && saved.previousAttemptId === command.previousAttemptId
    && saved.status === (command.action === 'release' ? 'SUBMITTED' : 'VALIDATION_FAILED');
}

export function createPracticeFilingClient() {
  const client = createWorkspaceClient('/api/tax-filing-cases/reviewed-return');
  const unavailable = () => new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
  return {
    async read(viewer: FilingViewer, signal: AbortSignal, locale: 'en' | 'sw'): Promise<StaffFilingHistory> {
      const result = historyResponse.safeParse(await client.request<unknown>('filingStaffRead', { ...viewer, beforeRevision: null }, signal, locale));
      if (!result.success || result.data.taxFilingCaseId !== viewer.taxFilingCaseId
        || result.data.entries.some(row => row.taxFilingCaseId !== viewer.taxFilingCaseId || row.revision > result.data.revision)) throw unavailable();
      return result.data;
    },
    async write(command: PracticeFilingCommand, signal: AbortSignal, locale: 'en' | 'sw') {
      const result = receipt.safeParse(await client.request<unknown>('filingStaffWrite', command, signal, locale));
      if (!result.success || !matchesReceipt(result.data, command)) throw unavailable();
      return result.data;
    },
  };
}

const filingClient = createPracticeFilingClient();

function currentScope(state: ReturnType<WorkspaceController['getSnapshot']>, scope: Scope) {
  const admission = state.admission;
  return state.phase === 'active' && state.reauthenticationKey === null && state.epoch === scope.epoch
    && admission?.viewer.userId === scope.expectedViewerUserId && admission.viewer.sessionId === scope.expectedViewerSessionId
    && admission.membership.revision === scope.membershipRevision && admission.sessionPolicy.signInId === scope.signInId;
}

export function WorkspacePracticeFilingEntry({ caseId, submissionId }: { caseId: string; submissionId: string }) {
  const { state, locale } = useWorkspace();
  const admission = state.admission;
  if (!admission?.sessionPolicy.signInId) return null;
  const scope = { taxFilingCaseId: caseId, expectedViewerUserId: admission.viewer.userId,
    expectedViewerSessionId: admission.viewer.sessionId, signInId: admission.sessionPolicy.signInId,
    membershipRevision: admission.membership.revision, epoch: state.epoch };
  return currentScope(state, scope) ? <PracticeFilingPanel key={JSON.stringify([scope, submissionId, locale])} scope={scope} /> : null;
}

type Feedback = 'loading' | 'saving' | 'saved' | 'uncertain' | 'invalid' | 'changed' | 'denied' | 'unavailable';
function requestFailure(error: unknown): Feedback {
  if (error instanceof WorkspaceRequestError) {
    if (error.status === 401 || error.status === 403 || error.status === 404) return 'denied';
    if (error.status === 409) return 'changed';
    if (error.status === 400) return 'invalid';
  }
  return 'unavailable';
}

function PracticeFilingPanel({ scope }: { scope: Scope }) {
  const { controller, labels, locale } = useWorkspace();
  const copy = labels.practiceFiling;
  const [history, setHistory] = useState<StaffFilingHistory | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const queued = useRef<PracticeFilingCommand | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  const { taxFilingCaseId, expectedViewerUserId, expectedViewerSessionId } = scope;
  const viewer = { taxFilingCaseId, expectedViewerUserId, expectedViewerSessionId };
  const admitted = () => !document.hidden && currentScope(controller.getSnapshot(), scope);
  useEffect(() => () => lifetime.current?.abort(), []);

  function handleFailure(error: unknown, writing: boolean) {
    const failure = requestFailure(error);
    if (!writing || failure !== 'unavailable') queued.current = null;
    if (failure === 'denied' || failure === 'changed') setHistory(null);
    setFeedback(writing && failure === 'unavailable' ? 'uncertain' : failure);
    if (error instanceof WorkspaceRequestError && error.status === 401) void controller.recheckSession();
  }

  async function refresh() {
    if (writing.current || queued.current || !admitted()) return;
    lifetime.current?.abort();
    const abort = new AbortController();
    lifetime.current = abort;
    const current = () => !abort.signal.aborted && admitted();
    heading.current?.focus();
    setHistory(null);
    setFeedback('loading');
    try {
      const result = await filingClient.read(viewer, abort.signal, locale);
      if (!current()) return;
      setHistory(result);
      setFeedback(null);
    } catch (error) { if (current()) handleFailure(error, false); }
  }

  async function write(command: PracticeFilingCommand) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || !history || writing.current || !admitted() || queued.current && queued.current !== command) return;
    const current = () => !signal.aborted && admitted();
    queued.current = command;
    writing.current = true;
    setFeedback('saving');
    try {
      const saved = await filingClient.write(command, signal, locale);
      if (!current()) return;
      const updated = await filingClient.read(viewer, signal, locale);
      if (!current()) return;
      if (updated.revision < saved.revision || !updated.entries.some(row => row.eventId === saved.eventId && row.revision === saved.revision)) {
        throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
      }
      queued.current = null;
      setHistory(updated);
      setFeedback('saved');
    } catch (error) { if (current()) handleFailure(error, true); }
    finally { writing.current = false; }
  }

  const pending = feedback === 'loading' || feedback === 'saving';
  return <section className='workspace-work-section grid min-w-0 gap-3' aria-labelledby={headingId} aria-busy={pending}>
    <h2 id={headingId} ref={heading} tabIndex={-1}>{copy.title}</h2>
    <p className='workspace-muted'>{copy.practiceOnly}</p>
    {feedback && <p role={['uncertain', 'invalid', 'changed', 'denied', 'unavailable'].includes(feedback) ? 'alert' : 'status'}>
      {feedback === 'loading' ? labels.common.loading : copy.feedback[feedback]}</p>}
    {history && <>
      <dl className='grid gap-2'>
        {history.jurisdictions.map(row => <div key={jurisdictionKey(row.jurisdiction)}
          data-filing-jurisdiction={jurisdictionKey(row.jurisdiction)} data-filing-status={row.status}
          className='flex flex-wrap justify-between gap-2'>
          <dt>{jurisdictionName(row.jurisdiction, labels.preparedReturn.federal)}</dt>
          <dd className='grid min-w-0 max-w-full gap-1'>
            <span>{copy.statuses[row.status]}</span>
            {row.nextAction !== 'none' && <span className='workspace-muted text-sm'>{copy.nextActions[row.nextAction]}</span>}
          </dd>
        </div>)}
      </dl>
      <PracticeFilingForm key={history.revision} history={history} viewer={viewer} disabled={pending || feedback === 'uncertain'}
        copy={copy} federal={labels.preparedReturn.federal} onSubmit={command => void write(command)} />
      {history.entries.length > 0 && <details className='min-w-0 rounded-lg border border-[var(--workspace-divider)] p-3'>
        <summary className='cursor-pointer font-semibold'>{copy.recentActivity}</summary>
        <ol className='mt-2 grid gap-3'>
          {history.entries.map(row => <li key={row.eventId} data-filing-event={row.action}
            data-filing-attempt={row.attemptNumber} className='grid gap-1'>
            <p><strong>{jurisdictionName(row.jurisdiction, labels.preparedReturn.federal)} · {copy.attempt.replace('{number}', String(row.attemptNumber))}</strong>
              {' · '}{row.action === 'evidence-conflict' ? copy.conflict : copy.statuses[row.status]}</p>
            <p className='workspace-muted text-sm'><Timestamp value={row.recordedAt} locale={locale} /></p>
            {row.reason && <p className='break-words'>{row.reason}</p>}
            {row.practiceDueAt && <p>{copy.due} <Timestamp value={row.practiceDueAt} locale={locale} /></p>}
          </li>)}
        </ol>
      </details>}
    </>}
    {feedback === 'uncertain' ? <div><Button variant='secondary' onClick={() => { if (queued.current) void write(queued.current); }}>
      {labels.preparedReturn.retry}</Button></div> : !pending && feedback !== 'denied'
      && <div><Button variant='secondary' onClick={() => void refresh()}>{history ? labels.common.refresh : feedback ? labels.common.retry : copy.open}</Button></div>}
  </section>;
}

function localTime(value: FormDataEntryValue | null) {
  if (typeof value !== 'string' || !value) return;
  const date = new Date(value);
  if (Number.isFinite(date.valueOf())) return date.toISOString();
}

function PracticeFilingForm({ history, viewer, disabled, copy, federal, onSubmit }: {
  history: StaffFilingHistory; viewer: FilingViewer; disabled: boolean; copy: Copy; federal: string;
  onSubmit: (command: PracticeFilingCommand) => void;
}) {
  const id = useId();
  const [selection, setSelection] = useState('');
  const [decision, setDecision] = useState('');
  const [invalid, setInvalid] = useState(false);
  const releases = history.permissions.includes('release') && history.grantIds.release ? history.releaseOptions : [];
  const observations = history.permissions.includes('reconcile') && history.grantIds.reconcile ? history.observationOptions : [];
  const release = releases.find(row => `release:${row.artifactVersionId}` === selection);
  const observation = observations.find(row => `observe:${row.attemptId}` === selection);
  const needsFollowUp = ['validation-failed', 'REJECTED_FINAL', 'REJECTED_RETRYABLE'].includes(decision);
  if (releases.length === 0 && observations.length === 0) return <p>{copy.noActions}</p>;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const form = new FormData(event.currentTarget);
    const reason = String(form.get('reason') ?? '').trim(), practiceDueAt = localTime(form.get('due'));
    const occurredAt = localTime(form.get('occurred'));
    const now = new Date().toISOString();
    const hasControl = Array.from(reason, character => character.charCodeAt(0)).some(code => code < 32 || code === 127);
    if (needsFollowUp && (!reason || !reason.isWellFormed() || hasControl
      || new TextEncoder().encode(reason).length > 1024 || !practiceDueAt || practiceDueAt < (occurredAt ?? now))
      || observation && (!occurredAt || occurredAt < observation.occurredAt || occurredAt > now)) {
      setInvalid(true);
      return;
    }
    const base = { ...viewer, requestId: crypto.randomUUID(), expectedRevision: history.revision };
    setInvalid(false);
    if (release && history.grantIds.release) {
      const { jurisdiction, returnVersionId, reviewRevision, artifactVersionId, previousAttemptId } = release;
      const expected = { ...base, expectedGrantId: history.grantIds.release, jurisdiction, returnVersionId, reviewRevision,
        artifactVersionId, previousAttemptId };
      if (decision === 'release') onSubmit({ ...expected, action: 'release' });
      else if (decision === 'validation-failed' && practiceDueAt) onSubmit({ ...expected, action: decision, reason, practiceDueAt });
    } else if (observation && history.grantIds.reconcile && occurredAt) {
      const { jurisdiction, attemptId } = observation;
      const expected = { ...base, expectedGrantId: history.grantIds.reconcile, jurisdiction, attemptId, occurredAt,
        evidenceReference: crypto.randomUUID(), action: 'observe' as const };
      if (decision === 'ACCEPTED') onSubmit({ ...expected, outcome: decision });
      else if ((decision === 'REJECTED_FINAL' || decision === 'REJECTED_RETRYABLE') && practiceDueAt) {
        onSubmit({ ...expected, outcome: decision, reason, practiceDueAt });
      }
    }
  }

  return <form className='workspace-form' onSubmit={submit}>
    <fieldset disabled={disabled} className='grid gap-3'>
      <div className='workspace-field'><label htmlFor={`${id}-target`}>{copy.target}</label>
        <NativeSelect id={`${id}-target`} required value={selection} containerClassName='w-full' onChange={event => {
          setSelection(event.currentTarget.value);
          setDecision('');
          setInvalid(false);
        }}>
          <option value=''>{copy.choose}</option>
          {releases.map(row => <option key={row.artifactVersionId} value={`release:${row.artifactVersionId}`}>
            {jurisdictionName(row.jurisdiction, federal)} · {copy.approvedFile.replace('{revision}', String(row.reviewRevision))} · {row.artifactSha256.slice(0, 8)}
          </option>)}
          {observations.map(row => <option key={row.attemptId} value={`observe:${row.attemptId}`}>
            {jurisdictionName(row.jurisdiction, federal)} · {copy.attempt.replace('{number}', String(row.attemptNumber))}
          </option>)}
        </NativeSelect>
      </div>
      {(release || observation) && <div className='workspace-field'><label htmlFor={`${id}-outcome`}>{copy.outcome}</label>
        <NativeSelect id={`${id}-outcome`} required value={decision} containerClassName='w-full'
          onChange={event => { setDecision(event.currentTarget.value); setInvalid(false); }}>
          <option value=''>{copy.choose}</option>
          {release ? <><option value='release'>{copy.release}</option><option value='validation-failed'>{copy.statuses.VALIDATION_FAILED}</option></>
            : reported.options.map(value => <option key={value} value={value}>{copy.statuses[value]}</option>)}
        </NativeSelect>
      </div>}
      {observation && <TextField label={copy.occurred} type='datetime-local' name='occurred' step='0.001' required />}
      {needsFollowUp && <>
        <TextField label={copy.reason} name='reason' maxLength={500} required />
        <TextField label={copy.due} type='datetime-local' name='due' required />
      </>}
      {invalid && <p role='alert'>{copy.feedback.invalid}</p>}
      {(release || observation) && <div><Button type='submit' disabled={!decision}>{copy.save}</Button></div>}
    </fieldset>
  </form>;
}
