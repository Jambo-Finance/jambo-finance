'use client';

import { Button } from '@/components/controls/button';
import { useEffect, useRef } from 'react';
import type { SupportTeamPage, ConversationLabels, SupportRevocationState } from './conversation-contracts';

type SupportTeamProps = {
  id: string;
  page: SupportTeamPage;
  labels: ConversationLabels;
  loading: boolean;
  onLoadMore: () => void;
  hideHeading?: boolean;
  removal?: { state: SupportRevocationState; blocked: boolean; onChoose: (grantId: string) => void;
    onReason: (reason: string) => void; onCancel: () => void; onConfirm: () => void; onRetry: () => void };
};

export function SupportTeam({ id, page, labels, loading, onLoadMore, removal, hideHeading = false }: SupportTeamProps) {
  const reasonField = useRef<HTMLTextAreaElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const previousTarget = useRef<string | null>(null);
  const target = removal?.state.target;
  useEffect(() => {
    if (target && previousTarget.current !== target.grantId) reasonField.current?.focus();
    else if (!target && previousTarget.current) (triggers.current.get(previousTarget.current) ?? heading.current)?.focus();
    previousTarget.current = target?.grantId ?? null;
  }, [target]);
  const locked = Boolean(removal?.state.submitting || removal?.state.uncertain);
  const reason = removal?.state.reason.replace(/\r\n?/g, '\n').trim() ?? '';
  const reasonError = reason.includes('\u0000') || !reason.isWellFormed() ? labels.invalidText
    : new TextEncoder().encode(reason).length > 1024 ? labels.assignmentReasonLimit : null;
  const canConfirm = Boolean(reason && !reasonError && !locked && !removal?.blocked);
  return (
    <section className='filing-workspace-team' aria-labelledby={id} data-testid='support-team' aria-busy={loading}>
      <div className='filing-workspace-section-heading'>
        <h2 ref={heading} tabIndex={-1} id={id} className={hideHeading ? 'filing-case-visually-hidden' : undefined}>{labels.team}</h2>
        <p className='filing-workspace-count'>{page.members.length} {labels.countLabel}</p>
      </div>
      {page.members.length ? (
        <div className='filing-workspace-team-scroll' tabIndex={0} role='region' aria-labelledby={id} data-scroll-region='team'>
          <ul className='filing-workspace-people'>
          {page.members.map((member) => (
            <li key={member.userId} data-support-role={member.supportRole}>
              <strong className='filing-workspace-person-name'>{member.fullName ?? labels.missingName}</strong>
              <div className='filing-workspace-person-roles'>
                <span>{member.supportRole === 'primary' ? labels.primary : labels.additional}</span>
                <span>{member.role === 'founder' ? labels.founder : labels.staff}</span>
              </div>
              {removal && page.members.filter((person) => person.fullName === member.fullName).length > 1
                && <p className='filing-workspace-account-reference'>{member.userId}</p>}
              {removal && (
                <Button variant='secondary' ref={(element) => {
                  if (element) triggers.current.set(member.grantId, element);
                  else triggers.current.delete(member.grantId);
                }} disabled={removal.blocked || Boolean(target)}
                aria-label={labels.removeSupport + ': ' + (member.fullName ?? labels.missingName)}
                onClick={() => removal.onChoose(member.grantId)} data-testid={'remove-support-' + member.userId}>
                  {labels.removeSupport}
                </Button>
              )}
            </li>
          ))}
          </ul>
        </div>
      ) : <p className='filing-workspace-muted'>{labels.noSupport}</p>}
      {page.nextCursor && (
        <Button variant='secondary' disabled={loading} onClick={onLoadMore} data-testid='load-more-team'>
          {loading ? labels.loading : labels.moreTeam}
        </Button>
      )}
      {removal && target && (
        <section className='filing-workspace-picker' aria-labelledby={id + '-removal-heading'}
          aria-busy={removal.state.submitting} data-testid='support-removal'>
          <h3 id={id + '-removal-heading'}>{labels.revocationTitle}</h3>
          <p className='filing-workspace-person-name'>{target.fullName ?? labels.missingName}</p>
          <p className='filing-workspace-account-reference'>{target.userId}</p>
          <p className='filing-workspace-warning'>{labels.revocationWarning}</p>
          {removal.state.error && <p className='filing-workspace-field-error' role='alert'>{labels.notices[removal.state.error]}</p>}
          <form onSubmit={(event) => { event.preventDefault(); if (canConfirm) removal.onConfirm(); }}>
            <div className='filing-workspace-field'>
              <label htmlFor={id + '-removal-reason'}>{labels.revocationReason}</label>
              <textarea ref={reasonField} id={id + '-removal-reason'} rows={3} required
                value={removal.state.reason} disabled={locked} aria-invalid={Boolean(reasonError)}
                aria-describedby={reasonError ? id + '-removal-error' : undefined}
                onChange={(event) => removal.onReason(event.target.value)} data-testid='removal-reason' />
              {reasonError && <p id={id + '-removal-error'} className='filing-workspace-field-error' role='alert'>{reasonError}</p>}
            </div>
            {removal.state.uncertain ? (
              <div className='filing-workspace-notice' role='status'>
                <p>{labels.retryRevocationHint}</p>
                <Button disabled={removal.state.submitting || removal.blocked} onClick={removal.onRetry} data-testid='retry-removal'>
                  {labels.retryRevocation}
                </Button>
              </div>
            ) : <Button type='submit' disabled={!canConfirm} data-testid='confirm-removal'>
              {removal.state.submitting ? labels.revoking : labels.confirmRevocation}
            </Button>}
            <Button variant='secondary' disabled={locked} onClick={removal.onCancel} data-testid='cancel-removal'>{labels.cancel}</Button>
          </form>
        </section>
      )}
    </section>
  );
}
