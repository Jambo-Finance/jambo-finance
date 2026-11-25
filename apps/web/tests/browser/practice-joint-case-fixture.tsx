'use client';

import { useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { Button } from '@/components/controls/button';
import { useClientAccount } from '@/features/client-account/context';
import { GuidedCaseIntakeProvider } from '@/features/client-account/case-intake-content';
import { createIntakeReviewClient } from '@/features/client-account/intake-client';
import { IntakeDocuments } from '@/features/client-account/intake-documents';
import type { Locale } from '@/localization/routing';

function LocalizedJointCase({ apiPath }: { apiPath: string }) {
  const { locale } = useClientAccount();
  return <IntakeDocuments practiceControls key={apiPath} apiPath={apiPath} locale={locale} />;
}

export function PracticeJointCaseFixture({ apiPath, locale }: { apiPath: string; locale?: Locale }) {
  return locale ? <IntakeDocuments practiceControls key={apiPath} apiPath={apiPath} locale={locale} /> : <LocalizedJointCase apiPath={apiPath} />;
}

export function PracticeGuidedIntakeProvider({ apiPath, reviewPath, practiceChecksPath = reviewPath, caseId, locale, children }: {
  apiPath: string; reviewPath: string; practiceChecksPath?: string; caseId: string; locale: Locale; children: ReactNode;
}) {
  const reviewClient = useMemo(() => createIntakeReviewClient(reviewPath, { allowGuidedAnswers: true }), [reviewPath]);
  const practiceChecks = useMemo(() => ({
    async complete(signal: AbortSignal) {
      const response = await fetch(practiceChecksPath, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation: 'complete-practice-checks', input: { taxFilingCaseId: caseId } }), signal, cache: 'no-store' });
      if (!response.ok) throw new Error('Practice checks could not complete.');
    },
  }), [practiceChecksPath, caseId]);
  return <GuidedCaseIntakeProvider
    content={<div data-guided-documents><AdmittedPracticeJointCaseFixture apiPath={apiPath} caseId={caseId} locale={locale} guided /></div>}
    reviewClient={reviewClient} practiceChecks={practiceChecks}>
    {children}
  </GuidedCaseIntakeProvider>;
}

export function AdmittedPracticeJointCaseFixture({ apiPath, caseId, locale, walkthroughApiPath, sessionBound = false, guided = false }: {
  apiPath: string; caseId: string; locale: Locale; walkthroughApiPath?: string; sessionBound?: boolean; guided?: boolean;
}) {
  const { controller, state: account, intakeLabels } = useClientAccount();
  const intake = useSyncExternalStore(controller.intake.subscribe, controller.intake.getSnapshot, controller.intake.getServerSnapshot);
  if (account.phase !== 'active' || !account.profile) return null;
  if (intake.phase === 'unavailable') return <div className='account-access'>
    <p role='alert'>{intakeLabels.unavailable}</p>
    <Button variant='secondary' onClick={() => void controller.retryIntake()}>{intakeLabels.retry}</Button>
  </div>;
  const { userId, sessionId } = account.profile.viewer;
  if (intake.phase !== 'editing' || intake.viewerUserId !== userId || intake.intake?.taxFilingCaseId !== caseId) return null;
  return <IntakeDocuments practiceControls key={`${userId}:${sessionId}:${caseId}`}
    apiPath={sessionBound || guided ? `${apiPath}?caseId=${encodeURIComponent(caseId)}` : apiPath} locale={locale}
    standalone={!guided} sessionBound={sessionBound || guided}
    w2Requested={guided ? intake.intake.answers.guided?.wages === 'yes' : undefined}
    businessRequested={guided && intake.intake.answers.guided?.business === 'yes'}
    business1099={guided ? intake.intake.answers.guided?.business1099 : undefined}
    employers={guided ? intake.intake.answers.guided?.employers : undefined}
    businesses={guided ? intake.intake.answers.guided?.businesses : undefined}
    forms1099={guided && intake.intake.answers.guided?.has1099Forms === 'yes'
      ? intake.intake.answers.guided.forms1099 : undefined}
    taxYear={{ label: intakeLabels.fields.taxYear, value: intake.intake.taxYear }}
    walkthroughAccess={walkthroughApiPath ? { apiPath: walkthroughApiPath, caseId } : undefined} />;
}

export default PracticeJointCaseFixture;
