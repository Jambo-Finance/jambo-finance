'use client';

import { Fragment, useEffect, useRef, useSyncExternalStore, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/controls/button';
import { formatTimestamp } from '@/components/formatting/format-timestamp';
import { usePathname } from '@/localization/navigation';
import { intakeFilingStatuses, type FilingStatus } from './intake-contracts';
import { useClientAccount } from './context';
import { residenceStates } from './residence-states';
import { ClientIdentityPanel } from '../client-identity/panel';
import { FilingArtwork } from '../client-dashboard/filing-artwork';
import { ClientConversationLink } from '../tax-filing-cases/client-conversation-link';
import { clientConversationLabels } from '../tax-filing-cases/client-conversation-labels';
import { clientCaseIntakePath, clientIntakePath } from '../tax-filing-cases/client-routes';
import { GuidedIntake } from './guided-intake';
import { IntakeDisclosure, IntakeDisclosureAction } from './intake-disclosures';
import { requestSpouseIntake, type IntakeReviewClient } from './intake-client';
import { createPrimarySpouseInvitationClient, IntakeSpouseInvitation } from './intake-spouse-invitation';
import type { IntakeQuestionUpload } from './controller';

const spouseInvitationClient = createPrimarySpouseInvitationClient(requestSpouseIntake);

export function ClientIntakePage({ showIdentityReview = false, documentStep, guidedCaseId, initialDocuments, reviewClient, practiceChecks, renderQuestionDocuments, businessRecordVersions, spouseInvitationEnabled }: {
  renderQuestionDocuments?: (upload: IntakeQuestionUpload, close: () => void) => ReactNode;
  businessRecordVersions?: ReadonlySet<string>;
  showIdentityReview?: boolean;
  documentStep?: ReactNode;
  guidedCaseId?: string;
  spouseInvitationEnabled?: boolean;
  initialDocuments?: boolean;
  reviewClient?: IntakeReviewClient;
  practiceChecks?: { complete(signal: AbortSignal): Promise<void> };
}) {
  const { controller, state: account, intakeLabels: labels, locale } = useClientAccount();
  const pathname = usePathname();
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
  useEffect(() => {
    if (pathname !== clientIntakePath || account.phase !== 'active' || account.profile?.viewer.userId !== state.viewerUserId
      || state.phase !== 'editing' || !state.intake || state.pendingOperation === 'create') return;
    // The generic and exact route render the same form. Replacing only its
    // address preserves the admitted answers, cursor position and save intent.
    const { search, hash } = window.location;
    window.history.replaceState(null, '', `/${locale}${clientCaseIntakePath(state.intake.taxFilingCaseId)}${search}${hash}`);
  }, [account.phase, account.profile?.viewer.userId, locale, pathname, state.intake, state.pendingOperation, state.phase, state.viewerUserId]);
  useEffect(() => {
    if (account.phase === 'active' && account.profile?.viewer.userId === state.viewerUserId) {
      return current.scheduleAutosave();
    }
  }, [account.phase, account.profile?.viewer.userId, account.profile?.viewer.sessionId, current, state]);
  if (account.phase !== 'active' || !account.profile) return null;
  if (state.phase === 'concealed' || state.phase === 'summary' || state.phase === 'checking'
    || state.phase === 'selecting' && state.busy) return null;
  const questionsOnly = state.intake?.questionnaireMode === 'questions-only';
  const guidedId = guidedCaseId ?? (questionsOnly ? state.intake?.taxFilingCaseId : undefined);
  if (guidedId && state.phase === 'editing') {
    const viewer = account.profile.viewer;
    if (state.viewerUserId !== viewer.userId || state.intake?.taxFilingCaseId !== guidedId || !state.answers) return null;
    const joint = state.intake.answers.guided?.joint;
    return <><GuidedIntake key={`${viewer.userId}:${viewer.sessionId}:${guidedId}`}
      state={{ ...state, intake: state.intake, answers: state.answers }} documents={documentStep}
      initialDocuments={initialDocuments}
      questionnaireMode={questionsOnly ? 'questions-only' : undefined}
      reviewClient={reviewClient} practiceChecks={practiceChecks} renderQuestionDocuments={renderQuestionDocuments}
      businessRecordVersions={businessRecordVersions} />
      {spouseInvitationEnabled && state.intake.answers.filingStatus === 'marriedFilingJointly'
        && joint?.agreement === 'yes' && joint.spouseName?.trim() && <IntakeSpouseInvitation
          key={JSON.stringify([guidedId, joint.spouseId, viewer.userId, viewer.sessionId, account.profile.session.signInId])}
          taxFilingCaseId={guidedId} spousePersonId={joint.spouseId} revision={state.intake.revision}
          enabled={!state.dirty && !state.busy} client={spouseInvitationClient} />}
    </>;
  }
  const uncertain = state.saveState === 'unconfirmed';
  const saving = state.saveState === 'saving';
  const conflict = state.saveState === 'conflict';
  const disabled = state.busy && !state.backgroundSaving || uncertain || conflict;
  const dateLocale = locale === 'sw' ? 'sw-TZ' : 'en-US';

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
    <section className='account-sheet' aria-busy={state.busy}>
      {state.phase === 'unavailable' && <div className='account-access'>
        <p role='alert'>{labels.unavailable}</p>
        <Button variant='secondary' onClick={() => void controller.retryIntake()}>{labels.retry}</Button>
      </div>}
      {state.phase === 'selecting' && <div className='account-access'>
        {state.drafts.length > 0 ? <><h2>{labels.selectDraft}</h2><ul className='account-draft-list'>
          {state.drafts.map(draft => <li key={draft.taxFilingCaseId}><Button variant='secondary' disabled={disabled}
            onClick={() => { focusRequested.current = true; void current.select(draft.taxFilingCaseId); }}><span className='account-draft-label'>
              <span>{labels.draftTitle} · {draft.taxYear}</span>
              <small>{labels.updatedOn} {formatTimestamp(draft.updatedAt, dateLocale, 'utcWithSeconds')}</small>
            </span></Button></li>)}
        </ul></> : <>
          {!uncertain && <p>{labels.noDraft}</p>}
          {!uncertain && <Button disabled={state.busy} onClick={createDraft}>{labels.createDraft}</Button>}
        </>}
        {notice && <p role={state.error ? 'alert' : 'status'}>{notice}</p>}
        {uncertain && <Button disabled={state.busy} data-intake-activity={state.pendingOperation === 'save' || undefined} onClick={() => {
          if (state.pendingOperation === 'create') createDraft(); else void current.retrySave();
        }}>{labels.retry}</Button>}
      </div>}
      {state.phase === 'editing' && state.intake && <div className='account-intake-conversation'>
        <ClientConversationLink taxFilingCaseId={state.intake.taxFilingCaseId} locale={locale}
          descriptionId='intake-conversation-hint'
          onBeforeNavigate={() => !state.hasUnsavedWork || window.confirm(labels.leaveWarning)} />
        <p id='intake-conversation-hint'>{clientConversationLabels[locale].openConversationHint}</p>
      </div>}
      {state.phase === 'editing' && state.intake && state.answers && <form className='account-intake-form' data-intake-activity onSubmit={submit}>
        {reviewClient?.upgradeConfiguredVersions && <IntakeDisclosure className='guided-intake-notes' data-guided-upgrade open>
          <summary><span>{labels.Questions.updateAvailable}</span><IntakeDisclosureAction locale={locale} /></summary>
          <p>{labels.Questions.updateHint}</p>
          <Button type='button' data-guided-upgrade-action disabled={state.busy || conflict || state.dirty
            || uncertain && state.pendingOperation !== 'upgrade' || !state.answers.filingStatus || !state.answers.residenceState}
            onClick={() => void current.upgradeConfiguredVersions(reviewClient.upgradeConfiguredVersions!)}>
            {uncertain ? labels.retry : labels.Questions.updateAction}
          </Button>
        </IntakeDisclosure>}
        <p>{labels.draftOnly}</p>
        <fieldset disabled={disabled}>
          <div className='account-intake-field'><label htmlFor='intake-tax-year'>{labels.fields.taxYear}</label>
            <input id='intake-tax-year' value={state.intake.taxYear} readOnly /></div>
          <div className='account-intake-field'><label htmlFor='intake-filing-status'>{labels.fields.filingStatus}</label>
            <select id='intake-filing-status' ref={firstAnswer} value={state.answers.filingStatus ?? ''}
              onChange={event => current.edit({ filingStatus: event.target.value === '' ? null : event.target.value as FilingStatus })}>
              <option value=''>{labels.unanswered}</option>
              {intakeFilingStatuses.map(status => <option key={status} value={status}>{labels.filingStatuses[status]}</option>)}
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
            : state.saveState === 'error' && <Button type='submit'>{labels.retry}</Button>}
          {conflict && <Button type='button' variant='secondary' onClick={() => {
            if (window.confirm(labels.leaveWarning)) { focusRequested.current = true; void current.reload(); }
          }}>{labels.reload}</Button>}
        </div>
        {!documentStep && <div className='intake-documents-notice'>
          <p>{labels.documentsUnavailable}</p>
          <FilingArtwork stage='documents' />
        </div>}
      </form>}
      {state.phase === 'editing' && state.intake && documentStep
        && <Fragment key={`${account.profile.viewer.userId}:${account.profile.viewer.sessionId}:${state.intake.taxFilingCaseId}`}>
          {documentStep}
        </Fragment>}
      {state.phase === 'editing' && state.intake && showIdentityReview
        && <ClientIdentityPanel key={`${account.profile.viewer.userId}:${account.profile.viewer.sessionId}:${state.intake.taxFilingCaseId}`}
          viewerUserId={account.profile.viewer.userId} taxFilingCaseId={state.intake.taxFilingCaseId}
          locale={locale} onAccessDenied={() => { void controller.refreshAccess(); }}
          onBeforeNavigate={() => !state.hasUnsavedWork || window.confirm(labels.leaveWarning)} />}
    </section>
  </>;
}
