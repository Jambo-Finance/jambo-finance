'use client';

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Button } from '@/components/controls/button';
import { Link } from '@/localization/navigation';
import { withAuthenticationContinuation, type SpouseIntakeContinuation } from '../authentication/continuation';
import { useClientAccount } from './context';
import { GuidedIntake } from './guided-intake';
import { IntakeDocuments } from './intake-documents';
import { getGuidedDocumentRequirements } from './intake-review-model';
import { createSpouseIntakeClient } from './intake-client';
import { createIntakeController } from './intake-controller';
import type { SpouseIntakeViewer } from './intake-spouse-invitation-contract';

export function SpouseIntake({ caseId, viewer, destination, documentsOnly = false }: {
  caseId: string; viewer: SpouseIntakeViewer; destination: SpouseIntakeContinuation; documentsOnly?: boolean;
}) {
  const { intakeLabels: labels, labels: accountLabels, locale } = useClientAccount();
  const [editor] = useState(() => createIntakeController(createSpouseIntakeClient(caseId, viewer, documentsOnly)));
  const state = useSyncExternalStore(editor.subscribe, editor.getSnapshot, editor.getServerSnapshot);
  const { userId } = viewer;
  const invitationId = state.intake?.spouseInvitationId, personId = state.intake?.answers.guided?.joint?.spouseId;
  const employers = documentsOnly && state.intake?.answers.guided?.joint?.uploadChoice === 'spouse'
    ? getGuidedDocumentRequirements(state.intake.answers).filter(item => item.kind === 'w2' && item.source.personId === personId) : [];
  const employerId = employers.length === 1 ? employers[0].source.id : undefined;
  const spouseAccess = useMemo(() => invitationId && personId && employerId
    ? { invitationId, personId, userId, employerId } : undefined, [invitationId, personId, userId, employerId]);
  useEffect(() => {
    let mounted = true;
    queueMicrotask(() => { if (mounted) void editor.open(userId, undefined, caseId); });
    return () => { mounted = false; editor.invalidate(); };
  }, [caseId, editor, userId]);
  useEffect(() => documentsOnly ? undefined : editor.scheduleAutosave(), [documentsOnly, editor, state]);

  if (state.phase === 'editing' && state.intake && state.answers) {
    const { answers, taxYear } = state.intake;
    if (documentsOnly && !spouseAccess) {
      return <p role='alert' className='account-status'>{labels.Documents.denied}</p>;
    }
    return <GuidedIntake state={{ ...state, intake: state.intake, answers: state.answers }}
      documents={spouseAccess ? <div data-guided-documents data-intake-activity>
        <IntakeDocuments key={spouseAccess.invitationId} locale={locale} sessionBound w2Requested={false}
          apiPath={`/api/account/intake/documents?caseId=${caseId}&spouseInvitationId=${spouseAccess.invitationId}`}
          spouseAccess={spouseAccess} intakeAnswers={answers}
          taxYear={{ label: labels.fields.taxYear, value: taxYear }} onReceiptSaved={editor.acknowledgeDocumentReceipt} />
      </div> : undefined}
      questionnaireMode='questions-only' spouseEditor={editor} />;
  }
  if (state.phase !== 'unavailable') return <p role='status' className='account-status'>{labels.Review.loading}</p>;
  if (state.error === 'UNAUTHORIZED') return <Button asChild>
    <Link href={withAuthenticationContinuation('/sign-in?notice=session-ended', destination)}>{accountLabels.access.continueSignIn}</Link>
  </Button>;
  if (state.error === 'FORBIDDEN') return <p role='alert' className='account-status'>{labels.Documents.denied}</p>;
  return <div className='account-sheet account-access'>
    <p role='alert' className='account-status'>{labels.Review.errors.load}</p>
    <Button variant='secondary' onClick={() => void editor.open(userId, undefined, caseId)}>{labels.retry}</Button>
  </div>;
}
