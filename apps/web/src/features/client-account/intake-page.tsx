'use client';

import { useEffect, useRef, useSyncExternalStore, type FormEvent } from 'react';
import { Button } from '@/components/controls/button';
import { Link } from '@/localization/navigation';
import { dashboardLabels } from '../client-dashboard/labels';
import type { FilingStatus } from './intake-contracts';
import { useClientAccount } from './context';
import { residenceStates } from './residence-states';
import { ClientConversationLink } from '../tax-filing-cases/client-conversation-link';

const filingStatuses: FilingStatus[] = ['single', 'marriedFilingJointly', 'marriedFilingSeparately', 'headOfHousehold', 'qualifyingSurvivingSpouse'];

export function ClientIntakePage() {
  const { controller, state: account, intakeLabels: labels, locale } = useClientAccount();
  const state = useSyncExternalStore(controller.intake.subscribe, controller.intake.getSnapshot, controller.intake.getServerSnapshot);
  const current = controller.intake;
  const firstAnswer = useRef<HTMLSelectElement>(null);
  const focusRequested = useRef(false);
  useEffect(() => {
    if (state.phase === 'editing' && (controller.takeDashboardIntakeEntry() || focusRequested.current)) {
      focusRequested.current = false;
      firstAnswer.current?.focus();
    } else if (!state.busy && (state.phase === 'selecting' || state.phase === 'unavailable')) {
      focusRequested.current = false;
    }
  }, [controller, state.phase, state.busy]);
  if (account.phase !== 'active' || !account.profile) return null;
  const uncertain = state.saveState === 'unconfirmed';
  const saving = state.saveState === 'saving';
  const conflict = state.saveState === 'conflict';
  const disabled = state.busy || uncertain || conflict;
  const updated = (value: string) => new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
    timeZone: 'UTC', timeZoneName: 'short',
  }).format(new Date(value));

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void current.save();
  }
  function createDraft() { focusRequested.current = true; void current.createOrResume(); }
  const notice = conflict ? labels.conflict : uncertain ? labels.saveUnconfirmed
    : state.error === 'INVALID_REQUEST' ? labels.invalidAnswers
      : state.error ? labels.unavailable : saving ? labels.saving : state.saveState === 'saved' ? labels.saved
        : state.dirty ? labels.unsaved : '';

  return <>
    <Link href='/dashboard' className='account-back-link' onNavigate={event => {
      if (state.pendingOperation) {
        if (!window.confirm(labels.saveUnconfirmed)) event.preventDefault();
      } else if (state.hasUnsavedWork && !window.confirm(labels.leaveWarning)) event.preventDefault();
      else current.discardUnsavedAnswers();
    }}>{dashboardLabels[locale].navigation.backToDashboard}</Link>
    <header className='account-heading'><h1>{labels.title}</h1><p>{labels.description}</p></header>
    <section className='account-sheet' aria-busy={state.busy}>
      {state.phase === 'checking' && <p className='account-status account-settings-section' role='status'>{labels.loading}</p>}
      {state.phase === 'unavailable' && <div className='account-access'>
        <p role='alert'>{labels.unavailable}</p>
        <Button variant='secondary' onClick={() => void current.open(account.profile!.viewer.userId)}>{labels.retry}</Button>
      </div>}
      {state.phase === 'selecting' && <div className='account-access'>
        {state.drafts.length > 0 ? <><h2>{labels.selectDraft}</h2><ul className='account-draft-list'>
          {state.drafts.map(draft => <li key={draft.taxFilingCaseId}><Button variant='secondary' disabled={disabled}
            onClick={() => { focusRequested.current = true; void current.select(draft.taxFilingCaseId); }}><span className='account-draft-label'>
              <span>{labels.draftTitle} · {draft.taxYear}</span><small>{labels.updatedOn} {updated(draft.updatedAt)}</small>
            </span></Button></li>)}
        </ul></> : <>
          {!uncertain && <p>{labels.noDraft}</p>}
          {!uncertain && <Button disabled={state.busy} onClick={createDraft}>{labels.createDraft}</Button>}
        </>}
        {notice && <p role={state.error ? 'alert' : 'status'}>{notice}</p>}
        {uncertain && <Button disabled={state.busy} onClick={() => {
          if (state.pendingOperation === 'create') createDraft(); else void current.retrySave();
        }}>{labels.retry}</Button>}
      </div>}
      {state.phase === 'editing' && state.intake && state.answers && <form className='account-intake-form' onSubmit={submit}>
        <p>{labels.draftOnly}</p>
        <fieldset disabled={disabled}>
          <div className='account-intake-field'><label htmlFor='intake-tax-year'>{labels.fields.taxYear}</label>
            <input id='intake-tax-year' value={state.intake.taxYear} readOnly /></div>
          <div className='account-intake-field'><label htmlFor='intake-filing-status'>{labels.fields.filingStatus}</label>
            <select id='intake-filing-status' ref={firstAnswer} value={state.answers.filingStatus ?? ''}
              onChange={event => current.edit({ filingStatus: event.target.value === '' ? null : event.target.value as FilingStatus })}>
              <option value=''>{labels.unanswered}</option>
              {filingStatuses.map(status => <option key={status} value={status}>{labels.filingStatuses[status]}</option>)}
            </select></div>
          <div className='account-intake-field'><label htmlFor='intake-residence-state'>{labels.fields.residenceState}</label>
            <select id='intake-residence-state' value={state.answers.residenceState ?? ''}
              onChange={event => current.edit({ residenceState: event.target.value || null })}>
              <option value=''>{labels.unanswered}</option>
              {residenceStates.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
            </select></div>
          <div className='account-intake-field'><label htmlFor='intake-dependents'>{labels.fields.dependentCount}</label>
            <input id='intake-dependents' type='number' min={0} max={99} step={1} inputMode='numeric'
              value={state.answers.dependentCount ?? ''} onChange={event => current.edit({
                dependentCount: event.target.value === '' || !Number.isFinite(event.target.valueAsNumber) ? null : event.target.valueAsNumber,
              })} /></div>
        </fieldset>
        {notice && <p className='account-status' data-tone={state.error ? 'error' : undefined}
          role={state.error ? 'alert' : 'status'}>{notice}</p>}
        <div className='account-action-row'>
          {uncertain ? <Button type='button' disabled={state.busy} onClick={() => {
            if (state.pendingOperation === 'create') createDraft(); else void current.retrySave();
          }}>{labels.retry}</Button>
            : <Button type='submit' disabled={state.busy || !state.dirty || conflict}>{saving ? labels.saving : labels.save}</Button>}
          {conflict && <Button type='button' variant='secondary' onClick={() => {
            if (window.confirm(labels.leaveWarning)) { focusRequested.current = true; void current.reload(); }
          }}>{labels.reload}</Button>}
        </div>
        <p>{labels.documentsUnavailable}</p>
      </form>}
      {state.phase === 'editing' && state.intake && <ClientConversationLink
        taxFilingCaseId={state.intake.taxFilingCaseId} locale={locale}
        onBeforeNavigate={() => !state.hasUnsavedWork || window.confirm(labels.leaveWarning)} />}
    </section>
  </>;
}
