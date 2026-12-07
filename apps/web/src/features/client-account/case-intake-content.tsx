'use client';

import { createContext, Fragment, useCallback, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { useClientAccount } from './context';
import { ClientIntakePage } from './intake-page';
import { createIntakeReviewClient, type IntakeReviewClient } from './intake-client';
import { IntakeDocuments } from './intake-documents';
import { isIntakeDocumentSnapshot, type IntakeDocumentSnapshot, type IntakeUploadReceiptResult } from './intake-contracts';

type JointDocuments = { caseId: string; content: ReactNode };
const JointDocumentsContext = createContext<JointDocuments | null>(null);
type GuidedDocuments = { content: ReactNode; reviewClient?: IntakeReviewClient;
  practiceChecks?: { complete(signal: AbortSignal): Promise<void> } };
const GuidedDocumentsContext = createContext<GuidedDocuments | null>(null);
type IntakeDocumentsOptions = { apiPath: string; practiceControls?: boolean; reviewClient?: IntakeReviewClient };
const IntakeDocumentsContext = createContext<IntakeDocumentsOptions | null>(null);

export function IntakeDocumentsProvider({ apiPath, practiceControls = false, reviewClient, children }: IntakeDocumentsOptions & { children: ReactNode }) {
  return <IntakeDocumentsContext value={{ apiPath, practiceControls, reviewClient }}>{children}</IntakeDocumentsContext>;
}

/** Server-selected configuration; ordinary cookies and resource admission still own access. */
export function NormalIntakeMockProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const reviewClient = useMemo(() => createIntakeReviewClient('/api/account/intake', {
    allowGuidedAnswers: true, requireVersionSelection: true,
  }), []);
  return enabled ? <IntakeDocumentsProvider apiPath='/api/account/intake/documents' reviewClient={reviewClient}>
    {children}
  </IntakeDocumentsProvider> : children;
}

export function GuidedCaseIntakeProvider({ content, reviewClient, practiceChecks, children }: GuidedDocuments & { children: ReactNode }) {
  return <GuidedDocumentsContext value={{ content, reviewClient, practiceChecks }}>{children}</GuidedDocumentsContext>;
}

export function JointCaseDocumentsProvider({ caseId, content, children }: JointDocuments & { children: ReactNode }) {
  return <JointDocumentsContext value={{ caseId, content }}>{children}</JointDocumentsContext>;
}

export function CaseIntakeContent({ caseId }: { caseId: string }) {
  const documents = useContext(JointDocumentsContext);
  const guidedDocuments = useContext(GuidedDocumentsContext);
  const intakeDocuments = useContext(IntakeDocumentsContext);
  if (guidedDocuments) return <ClientIntakePage guidedCaseId={caseId} documentStep={guidedDocuments.content}
    reviewClient={guidedDocuments.reviewClient} practiceChecks={guidedDocuments.practiceChecks} />;
  if (intakeDocuments) return <AdmittedIntakeDocumentsPage caseId={caseId} options={intakeDocuments} />;
  return documents?.caseId === caseId ? <AdmittedJointDocuments documents={documents} /> : <ClientIntakePage />;
}

function AdmittedIntakeDocumentsPage({ caseId, options }: { caseId: string; options: IntakeDocumentsOptions }) {
  const { controller, state, locale, intakeLabels } = useClientAccount();
  const draft = useSyncExternalStore(controller.intake.subscribe, controller.intake.getSnapshot, controller.intake.getServerSnapshot);
  const acknowledgeReceipt = useCallback((result: IntakeUploadReceiptResult) => {
    controller.intake.acknowledgeDocumentReceipt(result);
  }, [controller]);
  const consumeInitialSnapshot = useCallback((documents: IntakeDocumentSnapshot) => {
    controller.intake.consumeDocumentSnapshot(documents);
  }, [controller]);
  const viewer = state.profile?.viewer;
  if (state.phase !== 'active' || !viewer || draft.phase !== 'editing' || draft.viewerUserId !== viewer.userId
    || draft.intake?.taxFilingCaseId !== caseId) return <ClientIntakePage />;
  if (draft.intake.questionnaireMode !== 'questions-only') return <ClientIntakePage reviewClient={options.reviewClient} />;

  const guided = draft.intake.answers.guided;
  const initialSnapshot = !draft.dirty && draft.documents && isIntakeDocumentSnapshot(draft.documents,
    { viewerUserId: viewer.userId, intake: draft.intake }) ? draft.documents : undefined;
  return <ClientIntakePage reviewClient={options.reviewClient} documentStep={<div data-guided-documents data-intake-activity>
    <IntakeDocuments key={`${viewer.userId}:${viewer.sessionId}:${caseId}`}
      apiPath={`${options.apiPath}?caseId=${encodeURIComponent(caseId)}`} locale={locale} sessionBound
      initialSnapshot={initialSnapshot} onInitialSnapshotUsed={consumeInitialSnapshot}
      practiceControls={options.practiceControls}
      intakeAnswers={draft.intake.answers}
      taxYear={{ label: intakeLabels.fields.taxYear, value: draft.intake.taxYear }}
      w2Requested={guided?.wages === 'yes'} businessRequested={guided?.business === 'yes'}
      business1099={guided?.business1099} employers={guided?.employers} businesses={guided?.businesses}
      forms1099={guided?.has1099Forms === 'yes' ? guided.forms1099 : undefined}
      onReceiptSaved={acknowledgeReceipt} />
  </div>} />;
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
