'use client';

import { createContext, Fragment, useCallback, useContext, useEffect, useId, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import { Button } from '@/components/controls/button';
import type { Locale } from '@/localization/routing';
import type { AccountProfile } from '../authentication/account-contract';
import { authenticationContinuationForLocation, spouseIntakeContinuation } from '../authentication/continuation';
import { dashboardLabels } from '../client-dashboard/labels';
import { clientCaseIntakePath, readIntakeReceiptSelection, readReplacementSelection, readW2Selection } from '../tax-filing-cases/client-routes';
import { useClientAccount, useIntakeFilePicker } from './context';
import { ClientIntakePage } from './intake-page';
import { IntakePageReplacement } from './intake-page-replacement';
import { SpouseIntake } from './spouse-intake';
import { createIntakePreparationOfferController, createIntakePreparationQuoteClient, createIntakeReviewClient,
  IntakeRequestError, readIntakeSubmissionReceipt, type IntakePreparationOfferState, type IntakeReviewClient, type IntakeSubmissionReceipt } from './intake-client';
import { cameraPermissionReturn, IntakeDocuments, readOrdinaryReviewFileSelection, type Printed1099File } from './intake-documents';
import type { IntakeQuestionUpload } from './controller';
import { isIntakeDocumentSnapshot, type IntakeDocumentSnapshot, type IntakeUploadReceiptResult } from './intake-contracts';
import { getGuidedDocumentRequirements, matchesStaffReadPrinted1099File } from './intake-review-model';

type JointDocuments = { caseId: string; content: ReactNode };
const JointDocumentsContext = createContext<JointDocuments | null>(null);
type GuidedDocuments = { content: ReactNode; reviewClient?: IntakeReviewClient;
  practiceChecks?: { complete(signal: AbortSignal): Promise<void> } };
const GuidedDocumentsContext = createContext<GuidedDocuments | null>(null);
type IntakeDocumentsOptions = { apiPath: string; practiceControls?: boolean; reviewClient?: IntakeReviewClient; phoneOrigin?: string; spouseCaseIds?: readonly string[] };
const IntakeDocumentsContext = createContext<IntakeDocumentsOptions | null>(null);
const normalIntakeDocuments = {
  apiPath: '/api/account/intake/documents',
  reviewClient: createIntakeReviewClient('/api/account/intake', { allowGuidedAnswers: true, requireVersionSelection: true }),
} satisfies IntakeDocumentsOptions;
const ordinaryReviewClient: IntakeReviewClient = {
  ...createIntakeReviewClient('/api/account/intake', { allowGuidedAnswers: true, mode: 'ordinary' }),
  readFileSelection: readOrdinaryReviewFileSelection,
};

export function IntakeDocumentsProvider({ apiPath, practiceControls = false, reviewClient, phoneOrigin, spouseCaseIds, children }: IntakeDocumentsOptions & { children: ReactNode }) {
  return <IntakeDocumentsContext value={{ apiPath, practiceControls, reviewClient, phoneOrigin, spouseCaseIds }}>{children}</IntakeDocumentsContext>;
}

/** Server-selected configuration; ordinary cookies and resource admission still own access. */
export function NormalIntakeMockProvider({ enabled, spouseCaseIds, children }: {
  enabled: boolean; spouseCaseIds?: readonly string[]; children: ReactNode;
}) {
  return enabled ? <IntakeDocumentsProvider {...normalIntakeDocuments} spouseCaseIds={spouseCaseIds}>
    {children}
  </IntakeDocumentsProvider> : children;
}

/** The generic entry retains this component when its admitted case updates the address. */
export function NormalIntakeEntryContent({ caseIds, spouseCaseIds }: { caseIds: readonly string[]; spouseCaseIds?: readonly string[] }) {
  return <AdmittedIntakeDocumentsPage options={{ ...normalIntakeDocuments, spouseCaseIds }} configuredCaseIds={caseIds} />;
}

export function GuidedCaseIntakeProvider({ content, reviewClient, practiceChecks, children }: GuidedDocuments & { children: ReactNode }) {
  return <GuidedDocumentsContext value={{ content, reviewClient, practiceChecks }}>{children}</GuidedDocumentsContext>;
}

export function JointCaseDocumentsProvider({ caseId, content, children }: JointDocuments & { children: ReactNode }) {
  return <JointDocumentsContext value={{ caseId, content }}>{children}</JointDocumentsContext>;
}

export function CaseIntakeContent({ caseId, spouseEnabled = false, developmentSpouseInvitation = false }: {
  caseId: string; spouseEnabled?: boolean; developmentSpouseInvitation?: boolean;
}) {
  const documents = useContext(JointDocumentsContext);
  const guidedDocuments = useContext(GuidedDocumentsContext);
  const intakeDocuments = useContext(IntakeDocumentsContext);
  const parameters = useSearchParams();
  const { intakeLabels, state } = useClientAccount();
  const profile = state.profile;
  if (parameters.has('participant')) {
    const destination = spouseIntakeContinuation(caseId);
    if (!spouseEnabled || !destination || authenticationContinuationForLocation(clientCaseIntakePath(caseId), parameters) !== destination
      || developmentSpouseInvitation && (state.reauthenticationKey !== null || state.recoveryFallback)) {
      return <p role='alert' className='account-status'>{intakeLabels.Documents.denied}</p>;
    }
    return state.phase === 'active' && profile && <SpouseIntake
      key={JSON.stringify([destination, profile.viewer.userId, profile.viewer.sessionId, profile.session.signInId, developmentSpouseInvitation])}
      caseId={caseId.toLowerCase()} viewer={profile.viewer} destination={destination} documentsOnly={developmentSpouseInvitation} />;
  }
  const receipt = readIntakeReceiptSelection(parameters);
  const replacement = readReplacementSelection(parameters);
  if (receipt) return receipt.valid
    ? state.phase === 'active' && profile && <SavedIntakeReceipt caseId={caseId.toLowerCase()} receiptId={receipt.receiptId}
      key={JSON.stringify([caseId, receipt.receiptId, profile.viewer.userId, profile.viewer.sessionId, profile.session.signInId, profile.session.policy])} />
    : <p role='alert' className='account-status'>{intakeLabels.Documents.denied}</p>;
  if (replacement) return replacement.valid
    ? state.phase === 'active' && profile && <IntakePageReplacement
      key={JSON.stringify([caseId, replacement.replacementRequestId, profile.viewer.userId, profile.viewer.sessionId, profile.session.signInId, profile.session.policy])} caseId={caseId} requestId={replacement.replacementRequestId} />
    : <p role='alert' className='account-status'>{intakeLabels.Documents.denied}</p>;
  if (guidedDocuments) return <ClientIntakePage guidedCaseId={caseId} documentStep={guidedDocuments.content}
    reviewClient={guidedDocuments.reviewClient} practiceChecks={guidedDocuments.practiceChecks} />;
  if (intakeDocuments) return <AdmittedIntakeDocumentsPage caseId={caseId} options={intakeDocuments} />;
  if (documents?.caseId === caseId) return <AdmittedJointDocuments documents={documents} />;
  return <AdmittedIntakeDocumentsPage caseId={caseId} options={normalIntakeDocuments} configuredCaseIds={[]} />;
}

function SavedIntakeReceipt({ caseId, receiptId }: { caseId: string; receiptId: string }) {
  const { controller, state, locale, intakeLabels: labels } = useClientAccount();
  const viewer = state.profile?.viewer.userId;
  const sessionId = state.profile?.viewer.sessionId;
  const signInId = state.profile?.session.signInId;
  const policy = state.profile?.session.policy;
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<IntakeSubmissionReceipt | 'denied' | 'unavailable' | null>(null);

  const isCurrent = useCallback(() => {
    const account = controller.getSnapshot();
    const session = controller.session.getSnapshot();
    return document.visibilityState === 'visible' && account.phase === 'active'
      && account.reauthenticationKey === null && !account.recoveryFallback && account.profile?.viewer.userId === viewer
      && account.profile?.viewer.sessionId === sessionId && (session.phase === 'ready' || session.phase === 'warning')
      && session.status?.reason === null && session.status.signInId === signInId && session.status.policy === policy;
  }, [controller, policy, sessionId, signInId, viewer]);
  const isOfferCurrent = useCallback(() => {
    if (!isCurrent() || window.location.pathname !== `/${locale}${clientCaseIntakePath(caseId)}`) return false;
    const selection = readIntakeReceiptSelection(new URLSearchParams(window.location.search));
    return selection?.valid === true && selection.receiptId === receiptId;
  }, [caseId, isCurrent, locale, receiptId]);

  useEffect(() => {
    const request = new AbortController();
    const current = () => !request.signal.aborted && isCurrent();
    if (!current()) return;
    void readIntakeSubmissionReceipt({ taxFilingCaseId: caseId, submissionId: receiptId }, request.signal).then(receipt => {
      if (current()) setResult(receipt.viewerUserId === viewer ? receipt : 'denied');
    }).catch(error => {
      if (current()) setResult(error instanceof IntakeRequestError && (error.statusCode === 401 || error.statusCode === 403)
        ? 'denied' : 'unavailable');
    });
    return () => request.abort();
  }, [attempt, caseId, isCurrent, receiptId, viewer]);

  if (result === null) return <p className='account-status' role='status'>{labels.Review.loading}</p>;
  if (result === 'denied') return <p className='account-status' role='alert'>{labels.Documents.denied}</p>;
  if (result === 'unavailable') return <div className='account-sheet account-access'>
    <p className='account-status' role='alert'>{labels.Review.errors.load}</p>
    <Button variant='secondary' onClick={() => { setResult(null); setAttempt(previous => previous + 1); }}>{labels.retry}</Button>
  </div>;
  const date = new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
    dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(result.confirmation.sentAt));
  return <section className='account-sheet grid gap-2' data-review-confirmation={result.confirmation.id}>
    <h2 className='font-semibold'>{labels.Submission.confirmationTitle}</h2>
    <p>{labels.Review.confirmationDate.replace('{date}', date)}</p>
    <p>{result.receivedFileCount === 1 ? labels.Review.oneFile
      : labels.Review.fileCount.replace('{count}', String(result.receivedFileCount))}</p>
    {result.confirmation.mode !== 'ordinary' && <p className='account-status'>{labels.Submission.confirmationNotice}</p>}
    {result.confirmation.mode === 'ordinary' && state.profile && <SavedPreparationOffer key={locale} receipt={result}
      viewer={state.profile.viewer} locale={locale} retryLabel={labels.retry} isCurrent={isOfferCurrent} />}
  </section>;
}

function SavedPreparationOffer({ receipt, viewer, locale, retryLabel, isCurrent }: {
  receipt: IntakeSubmissionReceipt; viewer: AccountProfile['viewer']; locale: Locale; retryLabel: string; isCurrent: () => boolean;
}) {
  const [controller] = useState(() => createIntakePreparationOfferController(createIntakePreparationQuoteClient(receipt, viewer), isCurrent));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  useEffect(() => {
    void controller.read();
    return () => controller.conceal();
  }, [controller]);
  return <PreparationOfferView state={state} locale={locale} retryLabel={retryLabel}
    onRead={controller.read} onAccept={controller.accept} />;
}

export function PreparationOfferView({ state, locale, retryLabel, onRead, onAccept }: {
  state: IntakePreparationOfferState; locale: Locale; retryLabel: string; onRead: () => void; onAccept: () => void;
}) {
  const heading = useId();
  const { offer, working, feedback } = state;
  const copy = dashboardLabels[locale].caseView.customer.feeTerms;
  if (!offer && !feedback) return null;
  const canAccept = offer?.state === 'approved';
  const actionLabel = feedback === 'changed' ? copy.review : feedback ? retryLabel : copy.accept;
  return <section className='mt-3 grid min-w-0 gap-3 border-t border-border pt-3' aria-labelledby={heading}>
    <h3 id={heading} className='font-semibold'>{copy.fee}</h3>
    {offer && <>
      <p className='text-xl font-semibold tabular-nums'>{new Intl.NumberFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
        style: 'currency', currency: offer.reference.currency, minimumFractionDigits: 2,
      }).format(offer.reference.amountCents / 100)}</p>
      <p className='whitespace-pre-wrap wrap-break-word'>{offer.termsText}</p>
      {offer.state === 'accepted' && <p role='status'>{copy.accepted}</p>}
    </>}
    {working && <p role='status'>{working === 'read' ? copy.loading : copy.saving}</p>}
    {feedback && <p role='alert'>{copy[feedback]}</p>}
    {(canAccept || !offer && feedback) && <div><Button type='button' variant={canAccept ? 'primary' : 'secondary'}
      disabled={Boolean(working)} onClick={canAccept ? onAccept : onRead}>
      {actionLabel}
    </Button></div>}
  </section>;
}

function AdmittedIntakeDocumentsPage({ caseId: exactCaseId, configuredCaseIds, options }: {
  caseId?: string; configuredCaseIds?: readonly string[]; options: IntakeDocumentsOptions;
}) {
  const { controller, state, locale, intakeLabels, origin } = useClientAccount();
  const search = useSearchParams();
  const nativePicker = useIntakeFilePicker();
  const draft = useSyncExternalStore(controller.intake.subscribe, controller.intake.getSnapshot, controller.intake.getServerSnapshot);
  const [businessRecordEvidence, setBusinessRecordEvidence] = useState<{ binding: string; versions: ReadonlySet<string> } | null>(null);
  const [printedChoiceBinding, setPrintedChoiceBinding] = useState<string | null>(null);
  const currentBinding = state.phase === 'active' && state.profile && draft.phase === 'editing'
    && draft.viewerUserId === state.profile.viewer.userId && draft.intake
    ? JSON.stringify([state.profile.viewer.userId, state.profile.viewer.sessionId,
      state.profile.session.signInId, state.profile.session.policy, draft.intake.taxFilingCaseId]) : null;
  const reportBusinessRecords = useCallback((versions: readonly string[]) => {
    if (!currentBinding) return;
    setBusinessRecordEvidence(previous => previous?.binding === currentBinding && previous.versions.size === versions.length
      && versions.every(version => previous.versions.has(version)) ? previous : { binding: currentBinding, versions: new Set(versions) });
  }, [currentBinding]);
  const businessRecordVersions = businessRecordEvidence && businessRecordEvidence.binding === currentBinding
    ? businessRecordEvidence.versions : undefined;
  if (businessRecordEvidence && !businessRecordVersions) setBusinessRecordEvidence(null);
  const acknowledgeReceipt = useCallback((result: IntakeUploadReceiptResult, currentVersion?: boolean) => {
    const accepted = controller.intake.acknowledgeDocumentReceipt(result);
    const file = result.documentReceipt;
    if (!accepted || !currentBinding || file.owner !== 'primary' || file.kind !== 'support' || file.part !== 'whole'
      || file.source?.type !== 'business' || file.source.personId
      || file.source.record !== 'income' && file.source.record !== 'expenses') return;
    // The upload has a saved receipt even while its safety status is loading.
    setBusinessRecordEvidence(previous => {
      const versions = previous?.binding === currentBinding ? previous.versions : undefined;
      const hasVersion = versions?.has(file.versionId) === true;
      if (hasVersion === (currentVersion !== false)) return previous;
      const next = new Set(versions);
      if (currentVersion === false) next.delete(file.versionId);
      else next.add(file.versionId);
      return { binding: currentBinding, versions: next };
    });
  }, [controller, currentBinding]);
  const consumeInitialSnapshot = useCallback((documents: IntakeDocumentSnapshot) => {
    controller.intake.consumeDocumentSnapshot(documents);
  }, [controller]);
  const viewer = state.profile?.viewer;
  const caseId = exactCaseId ?? draft.intake?.taxFilingCaseId;
  if (state.phase !== 'active' || !viewer || draft.phase !== 'editing' || draft.viewerUserId !== viewer.userId
    || !caseId || draft.intake?.taxFilingCaseId !== caseId) return <ClientIntakePage />;
  const configured = !configuredCaseIds || configuredCaseIds.includes(caseId);
  if (!configured && draft.intake.checkedDocumentsEnabled !== true) return <ClientIntakePage />;
  const ordinary = draft.intake.ordinaryReviewEnabled === true;
  const reviewClient = ordinary ? ordinaryReviewClient : configured ? options.reviewClient : undefined;
  if (draft.intake.questionnaireMode !== 'questions-only') return <ClientIntakePage reviewClient={reviewClient} />;

  const admittedIntake = draft.intake, admittedViewer = viewer, admittedCaseId = caseId;
  const guided = admittedIntake.answers.guided;
  function choosePrinted1099(files: readonly Printed1099File[], mode: 'staff' | 'manual') {
    const account = controller.getSnapshot();
    const session = controller.session.getSnapshot(), saved = controller.intake.getSnapshot();
    const record = saved.intake, currentViewer = account.profile?.viewer;
    if (!record || !currentBinding || document.visibilityState !== 'visible' || account.phase !== 'active'
      || !currentViewer || !['ready', 'warning'].includes(session.phase) || session.status?.reason !== null
      || account.profile?.session.signInId !== session.status.signInId || account.profile.session.policy !== session.status.policy
      || saved.phase !== 'editing' || saved.viewerUserId !== currentViewer.userId || saved.busy || saved.dirty
      || !['saved', 'idle'].includes(saved.saveState) || record.taxFilingCaseId !== caseId
      || record.revision !== draft.intake?.revision || record.questionnaireMode !== 'questions-only'
      || JSON.stringify([currentViewer.userId, currentViewer.sessionId, session.status.signInId, session.status.policy, caseId]) !== currentBinding
      || !files.length) return;
    const all = record.answers.guided, personId = files[0].source.personId;
    const income = personId ? all?.joint?.spouseId === personId ? all.joint.spouseIncome : undefined : all;
    if (!all || all.questionnaireVersion !== 3 || !income?.forms1099 || income.has1099Forms !== 'yes') return;
    const requested = new Set(getGuidedDocumentRequirements(record.answers)
      .filter(requirement => requirement.kind === 'form1099' && requirement.source.personId === personId)
      .map(requirement => requirement.source.id));
    const byForm = new Map<string, string>();
    for (const { source, versionId } of files) {
      const form = income.forms1099.find(row => row.id === source.id);
      if (!form || !requested.has(source.id) || source.type !== 'form1099' || source.record !== '1099'
        || source.personId !== personId || byForm.has(source.id)) return;
      const currentChoice = { source, versionId, active: true, missingPaymentPurpose: false };
      if (mode === 'manual' ? form.staffReadPrintedDetailsVersionId !== versionId
        : !record.documentReceipts?.some(file => matchesStaffReadPrinted1099File(currentChoice, file))) return;
      byForm.set(source.id, versionId);
    }
    const forms1099 = income.forms1099.map(form => {
      const versionId = byForm.get(form.id);
      if (!versionId) return form;
      if (mode === 'staff') return { ...form, staffReadPrintedDetailsVersionId: versionId };
      const next = { ...form };
      delete next.staffReadPrintedDetailsVersionId;
      return next;
    });
    const answers = personId && all.joint
      ? { ...all, joint: { ...all.joint, spouseIncome: { ...income, forms1099 } } } : { ...all, forms1099 };
    setPrintedChoiceBinding(currentBinding);
    controller.intake.edit({ guided: answers });
    void controller.intake.save().then(() => {
      if (controller.intake.getSnapshot().saveState !== 'unconfirmed') {
        setPrintedChoiceBinding(value => value === currentBinding ? null : value);
      }
    });
  }
  const cameraBinding = JSON.stringify([viewer.userId, viewer.sessionId, state.profile?.session.signInId, caseId]);
  const selection = exactCaseId ? readW2Selection(search) : null;
  const matches = selection ? getGuidedDocumentRequirements(draft.intake.answers)
    .filter(requirement => requirement.kind === 'w2' && requirement.sourceId === selection.sourceId
      && requirement.source.personId === selection.personId) : [];
  const admittedSelection = selection && matches.length === 1 ? selection : undefined;
  const pickerReturn = nativePicker?.choice?.context.caseId === caseId
    && nativePicker.choice.context.apiPath === `${options.apiPath}?caseId=${encodeURIComponent(caseId)}`;
  const initialSnapshot = !pickerReturn && !draft.dirty && draft.documents && isIntakeDocumentSnapshot(draft.documents,
    { viewerUserId: viewer.userId, intake: draft.intake }) ? draft.documents : undefined;
  function renderDocuments(upload?: IntakeQuestionUpload, close?: () => void) {
    if (upload) {
      const current = controller.intakeQuestionUpload(admittedCaseId);
      const saved = controller.intake.getSnapshot(), savedIntake = saved.intake;
      if (!close || !current || current.step !== upload.step || current.openerId !== upload.openerId
        || current.source.type !== upload.source.type || current.source.id !== upload.source.id
        || current.source.record !== upload.source.record || current.source.personId !== upload.source.personId
        || !savedIntake || savedIntake.revision !== admittedIntake.revision) return null;
      const requested = getGuidedDocumentRequirements(savedIntake.answers).filter(requirement =>
        requirement.source.type === upload.source.type && requirement.source.id === upload.source.id
        && requirement.source.record === upload.source.record && requirement.source.personId === upload.source.personId);
      if (requested.length !== 1) return null;
    }
    return <div data-guided-documents data-intake-activity>
    <IntakeDocuments key={`${admittedViewer.userId}:${admittedViewer.sessionId}:${admittedCaseId}`}
      apiPath={`${options.apiPath}?caseId=${encodeURIComponent(admittedCaseId)}`} locale={locale} sessionBound
      questionUpload={upload && close ? { source: upload.source, close } : undefined}
      onBusinessRecordVersions={guided?.questionnaireVersion === 3 ? reportBusinessRecords : undefined}
      phoneHandoff={{ origin: options.phoneOrigin ?? origin, caseId: admittedCaseId, selection: admittedSelection, cameraBinding }}
      initialSnapshot={initialSnapshot} onInitialSnapshotUsed={consumeInitialSnapshot}
      practiceControls={options.practiceControls}
      intakeAnswers={admittedIntake.answers}
      taxYear={{ label: intakeLabels.fields.taxYear, value: admittedIntake.taxYear }}
      w2Requested={guided?.wages === 'yes'} businessRequested={guided?.business === 'yes'}
      business1099={guided?.business1099} employers={guided?.employers} businesses={guided?.businesses}
      forms1099={guided?.has1099Forms === 'yes' ? guided.forms1099 : undefined}
      printed1099={!ordinary && configured && guided?.questionnaireVersion === 3 ? {
        disabled: draft.busy || draft.dirty || !['saved', 'idle'].includes(draft.saveState),
        choose: choosePrinted1099,
        ...(currentBinding && currentBinding === printedChoiceBinding && !draft.busy
          && draft.saveState === 'unconfirmed' && draft.pendingOperation === 'save'
          ? { retry: () => {
            void controller.intake.retrySave().then(() => {
              if (controller.intake.getSnapshot().saveState !== 'unconfirmed') setPrintedChoiceBinding(null);
            });
          } } : {}),
      } : undefined}
      onReceiptSaved={acknowledgeReceipt} />
    </div>;
  }
  return <ClientIntakePage reviewClient={reviewClient} businessRecordVersions={businessRecordVersions}
    spouseInvitationEnabled={options.spouseCaseIds?.includes(caseId)}
    renderQuestionDocuments={(upload, close) => renderDocuments(upload, close)}
    initialDocuments={Boolean(pickerReturn || admittedSelection || cameraPermissionReturn(cameraBinding))}
    documentStep={renderDocuments()} />;
}

function AdmittedJointDocuments({ documents }: { documents: JointDocuments }) {
  const { controller, state } = useClientAccount();
  const draft = useSyncExternalStore(controller.intake.subscribe, controller.intake.getSnapshot, controller.intake.getServerSnapshot);
  const viewer = state.profile?.viewer;
  if (state.phase !== 'active' || !viewer || draft.phase !== 'editing'
    || draft.viewerUserId !== viewer.userId || draft.intake?.taxFilingCaseId !== documents.caseId
    || draft.intake.answers.filingStatus !== 'marriedFilingJointly') return <ClientIntakePage />;

  return <Fragment key={`${viewer.userId}:${viewer.sessionId}:${documents.caseId}`}>{documents.content}</Fragment>;
}
