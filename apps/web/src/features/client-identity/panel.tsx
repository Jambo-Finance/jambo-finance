'use client';

import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { Button } from '@/components/controls/button';
import { Link } from '@/localization/navigation';
import type { IdentityClient } from './contracts';
import { createIdentityController } from './controller';
import { createIdentityClient } from './http-client';
import { clientIdentityLabels } from './labels';
import './identity.css';

/** Host mounts only inside current account access and keys by its native session. */
export function ClientIdentityPanel({ viewerUserId, taxFilingCaseId, locale, onAccessDenied, onBeforeNavigate, client }: {
  viewerUserId: string;
  taxFilingCaseId: string;
  locale: 'en' | 'sw';
  onAccessDenied?: () => void;
  onBeforeNavigate?: () => boolean;
  client?: IdentityClient;
}) {
  const [controller] = useState(() => createIdentityController(client ?? createIdentityClient()));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  const labels = clientIdentityLabels[locale];
  const headingId = useId();
  useEffect(() => {
    controller.setOnAccessDenied(onAccessDenied);
    return () => controller.setOnAccessDenied(undefined);
  }, [controller, onAccessDenied]);
  useEffect(() => {
    void controller.open(viewerUserId, taxFilingCaseId);
    // Strict Mode may remount this retained controller; cleanup conceals only.
    return () => controller.conceal();
  }, [controller, viewerUserId, taxFilingCaseId]);
  // Render-time binding prevents a changed prop from showing the old private
  // result for even one render before the effect aborts and reloads it.
  const status = state.phase === 'ready' && state.status?.viewerUserId === viewerUserId
    && state.status.taxFilingCaseId === taxFilingCaseId ? state.status : null;
  const busy = state.phase === 'checking' || state.phase === 'concealed' || state.phase === 'ready' && !status;
  const message = status ? labels.states[status.state] : null;
  const submittedAt = status?.submission?.submittedAt;
  return <section className='client-identity' aria-labelledby={headingId} aria-busy={busy}>
    <h2 id={headingId}>{labels.title}</h2><p>{labels.description}</p><p className='identity-note'>{labels.emailNote}</p>
    <div role='status' aria-live='polite' aria-atomic='true' className='identity-status'>
      {busy ? <p>{labels.loading}</p> : message && <><h3>{message.title}</h3><p>{message.description}</p></>}
    </div>
    {state.phase === 'unavailable' && <p role='alert' className='identity-error'>{labels.unavailable}</p>}
    {status && <>
      <dl className='identity-facts'><div><dt>{labels.taxYear}</dt><dd>{status.taxYear}</dd></div>
        {submittedAt && <div><dt>{labels.submittedOn}</dt><dd><time dateTime={submittedAt}>
          {new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
            year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short',
          }).format(new Date(submittedAt))}
        </time></dd></div>}
      </dl>
      {status.state === 'corrections-requested' && status.submission?.correctionReason && <div className='identity-corrections'>
        <h3>{labels.correctionReason}</h3><p>{status.submission.correctionReason}</p>
      </div>}
      {/* No collection adapter exists. Even collectionEnabled=true must not
          manufacture a form/file picker or an operator artifact-ID field. */}
      <p>{labels.collectionUnavailable}</p><p>{labels.taxDocumentsUnavailable}</p><p className='identity-note'>{labels.scopeNote}</p>
    </>}
    <div className='identity-actions'>
      <Button variant='secondary' disabled={busy} onClick={() => void controller.refresh()}>{state.phase === 'unavailable' ? labels.retry : labels.refresh}</Button>
      <Button asChild variant='secondary'><Link href='/account/support' onClick={event => {
        if (!event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey
          && !event.shiftKey && !event.altKey && onBeforeNavigate?.() === false) event.preventDefault();
      }}>{labels.getHelp}</Link></Button>
    </div>
  </section>;
}
