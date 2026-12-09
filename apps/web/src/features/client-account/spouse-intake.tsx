'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import { Button } from '@/components/controls/button';
import { Link } from '@/localization/navigation';
import { withAuthenticationContinuation, type SpouseIntakeContinuation } from '../authentication/continuation';
import { useClientAccount } from './context';
import { GuidedIntake } from './guided-intake';
import { createSpouseIntakeClient } from './intake-client';
import { createIntakeController } from './intake-controller';
import type { SpouseIntakeViewer } from './intake-spouse-invitation-contract';

export function SpouseIntake({ caseId, viewer, destination }: {
  caseId: string; viewer: SpouseIntakeViewer; destination: SpouseIntakeContinuation;
}) {
  const { intakeLabels: labels, labels: accountLabels } = useClientAccount();
  const [editor] = useState(() => createIntakeController(createSpouseIntakeClient(caseId, viewer)));
  const state = useSyncExternalStore(editor.subscribe, editor.getSnapshot, editor.getServerSnapshot);
  const { userId } = viewer;
  useEffect(() => {
    let mounted = true;
    queueMicrotask(() => { if (mounted) void editor.open(userId, undefined, caseId); });
    return () => { mounted = false; editor.invalidate(); };
  }, [caseId, editor, userId]);
  useEffect(() => editor.scheduleAutosave(), [editor, state]);

  if (state.phase === 'editing' && state.intake && state.answers) {
    return <GuidedIntake state={{ ...state, intake: state.intake, answers: state.answers }}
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
