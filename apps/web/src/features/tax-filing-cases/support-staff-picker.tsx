'use client';

import { useEffect, useRef } from 'react';
import { Button } from '@/components/controls/button';
import type { ConversationController } from './conversation-controller';
import type { SupportPickerState, SupportTeamPage, ConversationLabels } from './conversation-contracts';

type StaffPickerProps = {
  id: string;
  controller: ConversationController;
  picker: SupportPickerState;
  team: SupportTeamPage;
  labels: ConversationLabels;
  blocked: boolean;
  onClose: () => void;
};

export function SupportStaffPicker({ id, controller, picker, team, labels, blocked, onClose }: StaffPickerProps) {
  const select = useRef<HTMLSelectElement>(null);
  const focused = useRef(false);

  useEffect(() => {
    if (!picker.open) focused.current = false;
    else if (!picker.loading && !focused.current) {
      select.current?.focus();
      focused.current = true;
    }
  }, [picker.open, picker.loading]);

  if (!picker.open) return null;
  const locked = picker.submitting || picker.uncertain;
  function reference(userId: string, fullName: string | null) {
    const peers = picker.staff.filter((member) => member.fullName === fullName);
    if (peers.length < 2) return '';
    const short = Array.from(userId).slice(-10).join('');
    const unique = peers.filter((member) => Array.from(member.userId).slice(-10).join('') === short).length === 1;
    const value = unique && Array.from(userId).length > 10 ? '…' + short : userId;
    return ' · ' + value;
  }
  const current = team.members.find((member) => member.userId === picker.selectedUserId);
  const demotesPrimary = current?.supportRole === 'primary' && picker.kind === 'escalation';
  const sameAssignment = current?.supportRole === (picker.kind === 'primary' ? 'primary' : 'additional');
  const canonicalReason = picker.reason.replace(/\r\n?/g, '\n').trim();
  const reasonError = canonicalReason.includes('\u0000') || !canonicalReason.isWellFormed() ? labels.invalidText
    : new TextEncoder().encode(canonicalReason).length > 1024 ? labels.assignmentReasonLimit : null;
  const canAssign = Boolean(picker.selectedUserId && canonicalReason) && !reasonError
    && !picker.loading && !locked && !blocked && !demotesPrimary && !sameAssignment;

  return (
    <section id={id} className='filing-workspace-picker' aria-labelledby={id + '-heading'}
      aria-busy={picker.loading || picker.submitting} data-testid='staff-picker'>
      <h2 id={id + '-heading'}>{labels.pickerTitle}</h2>
      {picker.error && (
        <p className='filing-workspace-notice filing-workspace-error' role='alert'>
          {labels.notices[picker.error]}
        </p>
      )}
      {picker.loading && <p className='filing-workspace-muted' role='status'>{labels.loading}</p>}
      <form onSubmit={(event) => {
        event.preventDefault();
        if (canAssign) void controller.assignSupportStaff();
      }}>
        <div className='filing-workspace-field'>
          <label htmlFor={id + '-staff'}>{labels.staffLabel}</label>
          <select ref={select} id={id + '-staff'} value={picker.selectedUserId ?? ''}
            disabled={locked || picker.loading} required
            onChange={(event) => controller.selectStaff(event.target.value)} data-testid='staff-select'>
            <option value='' disabled>{labels.chooseStaff}</option>
            {picker.staff.map((member) => (
              <option key={member.userId} value={member.userId}>
                {member.fullName ?? labels.missingName} · {member.role === 'founder' ? labels.founderRole : labels.staff}{reference(member.userId, member.fullName)}
              </option>
            ))}
          </select>
        </div>
        {!picker.loading && !picker.staff.length && !picker.error
          && <p className='filing-workspace-muted'>{labels.noStaff}</p>}
        {picker.nextAfterUserId && (
          <Button variant='secondary' disabled={locked || picker.loading}
            onClick={() => void controller.loadMoreStaff()} data-testid='load-more-staff'>
            {labels.moreStaff}
          </Button>
        )}
        {picker.error === 'staffFailed' && !locked && (
          <Button variant='secondary' disabled={picker.loading}
            onClick={() => void (picker.staff.length ? controller.loadMoreStaff() : controller.openPicker())}>
            {labels.retry}
          </Button>
        )}
        <fieldset className='filing-workspace-fieldset' disabled={locked}>
          <legend>{labels.assignmentKind}</legend>
          <label className='filing-workspace-radio'>
            <input type='radio' name={id + '-kind'} value='escalation' checked={picker.kind === 'escalation'}
              disabled={current?.supportRole === 'primary'}
              onChange={() => controller.setAssignmentKind('escalation')} />
            <span>{labels.assignAdditional}</span>
          </label>
          <label className='filing-workspace-radio'>
            <input type='radio' name={id + '-kind'} value='primary' checked={picker.kind === 'primary'}
              onChange={() => controller.setAssignmentKind('primary')} />
            <span>{labels.assignPrimary}</span>
          </label>
        </fieldset>
        {(picker.kind === 'primary' || current?.supportRole === 'primary')
          && <p className='filing-workspace-warning'>{labels.primaryWarning}</p>}
        <div className='filing-workspace-field'>
          <label htmlFor={id + '-reason'}>{labels.assignmentReason}</label>
          <textarea id={id + '-reason'} value={picker.reason} rows={3} required disabled={locked}
            aria-invalid={Boolean(reasonError)} aria-describedby={reasonError ? id + '-reason-error' : undefined}
            onChange={(event) => controller.setAssignmentReason(event.target.value)} data-testid='assignment-reason' />
        </div>
        {reasonError && <p id={id + '-reason-error'} className='filing-workspace-field-error' role='alert'>{reasonError}</p>}
        {picker.uncertain && (
          <div className='filing-workspace-notice' role='status'>
            <p>{labels.retryAssignmentHint}</p>
            <Button disabled={blocked || picker.submitting}
              onClick={() => void controller.retryAssignment()} data-testid='retry-assignment'>
              {labels.retryAssignment}
            </Button>
          </div>
        )}
        <div className='filing-workspace-actions'>
          {!picker.uncertain && (
            <Button type='submit' disabled={!canAssign} data-testid='assign-staff'>
              {picker.submitting ? labels.assigning : labels.assign}
            </Button>
          )}
          <Button variant='secondary' disabled={locked} onClick={onClose} data-testid='close-picker'>
            {labels.cancel}
          </Button>
        </div>
      </form>
    </section>
  );
}
