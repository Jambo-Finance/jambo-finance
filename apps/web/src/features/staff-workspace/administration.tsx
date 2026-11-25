'use client';

import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import { ArrowLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/controls/button';
import { Skeleton } from '@/components/feedback/skeleton';
import { Timestamp as FormattedTimestamp } from '@/components/formatting/timestamp';
import { isUuid } from '@/lib/route-identifiers';
import { Link } from '@/localization/navigation';
import type { AdminRemoval, Invitation, WorkspaceMember } from '@/server/staff-workspace/contracts';
import { useWorkspaceActionToast } from './action-feedback';
import { useWorkspace } from './context';
import { useWorkspaceList } from './data';
import { MutationDialog } from './mutation-dialog';
import { MemberPreparationAccess } from './member-preparation-access';
import { PasswordResetDialog } from './password-reset-dialog';
import { StaffInvitationRowsSkeleton, StaffInvitationTable } from './invitations-skeleton';

type Records<T> = ReturnType<typeof useWorkspaceList<T>>;
function ListControls<T>({ records, showLoadingLabel = true }: { records: Records<T>; showLoadingLabel?: boolean }) {
  const { labels } = useWorkspace();
  return <>
    {records.loading && showLoadingLabel && <p role="status">{labels.common.loading}</p>}
    {records.error && <p role="alert">{records.error}</p>}
    {!records.loading && !records.error && !records.rows.length && <p>{labels.common.noRecords}</p>}
    <div className="workspace-actions">
      <Button type="button" variant="secondary" disabled={records.loading} onClick={records.refresh}>{labels.common.refresh}</Button>
      {records.nextAfter && <Button type="button" variant="secondary" disabled={records.loading} onClick={records.loadMore}>{labels.common.loadMore}</Button>}
    </div>
  </>;
}
function Identity({ member }: { member: Pick<WorkspaceMember, 'fullName' | 'email'> | undefined }) {
  const { labels } = useWorkspace();
  return <div><strong>{member?.fullName ?? labels.common.nameUnavailable}</strong>{member && <div>{member.email}</div>}</div>;
}
function Timestamp({ value }: { value: string }) {
  const { locale } = useWorkspace();
  return <FormattedTimestamp value={value} locale={locale} />;
}
function Reason({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  const id = useId();
  return <label className="workspace-field" htmlFor={id}>{label}<textarea id={id} required rows={3} maxLength={1024}
    value={value} onChange={event => onChange(event.target.value)} /></label>;
}
function Page({ title, headingRef, receipt, busy, children }: {
  title: string; headingRef: Ref<HTMLHeadingElement>; receipt?: string | null; busy?: boolean; children: ReactNode;
}) {
  return <section className="workspace-panel" aria-busy={busy || undefined} data-staff-resource-pending={busy || undefined}>
    <h1 ref={headingRef} tabIndex={-1}>{title}</h1>{receipt && <p role="status">{receipt}</p>}{children}
  </section>;
}

const wideDirectory = '(width > 44rem)';
function subscribeDirectoryLayout(notify: () => void) {
  const query = window.matchMedia(wideDirectory);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
}
const readDirectoryLayout = () => window.matchMedia(wideDirectory).matches;
const readInitialDirectoryLayout = () => false;

function MembersDirectory({ records, actions }: { records: Records<WorkspaceMember>; actions: (member: WorkspaceMember) => ReactNode }) {
  const { labels } = useWorkspace();
  const wide = useSyncExternalStore(subscribeDirectoryLayout, readDirectoryLayout, readInitialDirectoryLayout);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const focus = useRef<'detail' | 'roster' | null>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const rosterHeading = useRef<HTMLHeadingElement>(null);
  const rosterTitleId = useId();
  const detailTitleId = useId();
  const selected = records.rows.find(member => member.userId === selectedId);
  const member = selected ?? (wide ? records.rows[0] : undefined);
  const { members, permissions, roles, states, common } = labels;

  useEffect(() => {
    if (focus.current === 'detail') detailHeading.current?.focus({ preventScroll: wide });
    else if (focus.current === 'roster') rosterHeading.current?.focus();
    focus.current = null;
  }, [selectedId, wide]);

  return <div className="workspace-directory" data-staff-directory="" data-selected={Boolean(selected)}>
    <section className="workspace-panel workspace-directory-roster" aria-labelledby={rosterTitleId}
      aria-busy={records.loading || undefined}>
      <h2 id={rosterTitleId} ref={rosterHeading} tabIndex={-1}>{members.roster}</h2>
      {records.loading && !records.rows.length && <div className="grid gap-2" aria-hidden="true">
        <Skeleton className="h-11 w-full" /><Skeleton className="h-11 w-full" /><Skeleton className="h-11 w-full" />
      </div>}
      <ul className="workspace-directory-list">
        {records.rows.map(row => {
          const name = row.fullName?.trim() || common.nameUnavailable;
          const initials = name === common.nameUnavailable ? '—' : name.split(/\s+/).slice(0, 2).map(part => Array.from(part)[0]?.toLocaleUpperCase()).join('');
          return <li key={row.userId}>
            <button type="button" data-staff-directory-member={row.userId}
              className="workspace-directory-member" aria-pressed={member?.userId === row.userId}
              onClick={() => {
                if (selectedId === row.userId) { detailHeading.current?.focus({ preventScroll: wide }); return; }
                focus.current = 'detail'; setSelectedId(row.userId);
              }}>
              <span className="workspace-directory-initials" aria-hidden="true">{initials}</span>
              <span className="min-w-0 flex-1 wrap-anywhere"><strong className="block">{name}</strong>
                <span className="workspace-muted">{row.email}</span></span>
              <ChevronRight size={16} aria-hidden="true" className="shrink-0" />
            </button>
          </li>;
        })}
      </ul>
      <ListControls records={records} />
    </section>
    {member && <section className="workspace-panel workspace-directory-detail" aria-labelledby={detailTitleId}
      data-staff-directory-detail={member.userId}>
      <button type="button" className="workspace-link workspace-directory-back" onClick={() => {
        focus.current = 'roster'; setSelectedId(null);
      }}><ArrowLeft size={16} aria-hidden="true" />{members.backToRoster}</button>
      <header className="workspace-directory-identity">
        <div className="min-w-0 wrap-anywhere">
          <h2 id={detailTitleId} ref={detailHeading} tabIndex={-1}>{member.fullName?.trim() || common.nameUnavailable}</h2>
          <p className="workspace-muted">{member.email}</p>
        </div>
        <span className="workspace-directory-state">{roles[member.role]} · {states.membership[member.state]}</span>
      </header>
      <h3>{members.workAccess}</h3>
      <dl className="workspace-directory-facts">
        <div><dt>{permissions.caseConversations}</dt>
          <dd>{member.canHandleCaseConversations ? permissions.enabled : permissions.notEnabled}</dd></div>
      </dl>
      {member.state === 'active' && <MemberPreparationAccess key={`${member.userId}:${member.revision}`} member={member} />}
      {actions(member)}
    </section>}
  </div>;
}

export function AdminMembersPage({ preparationEnabled = false }: { preparationEnabled?: boolean }) {
  const { controller, state, labels } = useWorkspace();
  const notify = useWorkspaceActionToast(controller);
  const records = useWorkspaceList<WorkspaceMember>('listMembers', 'members');
  const heading = useRef<HTMLHeadingElement>(null);
  const [selected, setSelected] = useState<{ member: WorkspaceMember; opener: HTMLButtonElement } | null>(null);
  const [resetSelection, setResetSelection] = useState<{
    member: WorkspaceMember; opener: HTMLButtonElement; viewerUserId: string; viewerSessionId: string; epoch: number;
  } | null>(null);
  const [resetReceipt, setResetReceipt] = useState<{
    message: string; viewerUserId: string; viewerSessionId: string; epoch: number;
  } | null>(null);
  const [reason, setReason] = useState('');
  if (state.phase !== 'active' || state.admission?.membership.role !== 'admin') return null;
  const viewer = state.admission.viewer.userId;
  const viewerSessionId = state.admission.viewer.sessionId;
  function close() { setSelected(null); setReason(''); setResetSelection(null); }
  function refresh() { close(); records.refresh(); }
  const removingAdmin = selected?.member.role === 'admin';
  const reset = resetSelection?.epoch === state.epoch && resetSelection.viewerUserId === viewer
    && resetSelection.viewerSessionId === viewerSessionId ? resetSelection : null;
  const visibleResetReceipt = resetReceipt?.epoch === state.epoch && resetReceipt.viewerUserId === viewer
    && resetReceipt.viewerSessionId === viewerSessionId ? resetReceipt : null;
  function memberActions(member: WorkspaceMember) {
    return <div className="workspace-actions [&>button]:max-w-full [&>button]:shrink">
      {member.state === 'active' && member.role === 'staff' && member.emailVerified && member.userId !== viewer
        && <Button type="button" variant="secondary" onClick={event => {
          close(); setResetReceipt(null);
          setResetSelection({ member, opener: event.currentTarget, viewerUserId: viewer, viewerSessionId, epoch: state.epoch });
        }}>{labels.passwordReset.action}</Button>}
      {member.state === 'active' && (member.role === 'staff' || member.userId !== viewer)
        && <Button type="button" variant="secondary" onClick={event => {
          close(); setResetReceipt(null); setSelected({ member, opener: event.currentTarget });
        }}>{member.role === 'staff' ? labels.members.revokeStaff : labels.removal.request}</Button>}
    </div>;
  }
  return <div>
    {preparationEnabled
      ? <><div className="workspace-heading workspace-directory-heading">
        <div><p>{labels.nav.administration}</p><h1 ref={heading} tabIndex={-1}>{labels.members.title}</h1></div>
        <Button asChild variant="secondary"><Link href="/staff/administration/invitations">{labels.nav.staffInvitations}</Link></Button>
      </div>
      {visibleResetReceipt && <p className="workspace-panel" role="alert">{visibleResetReceipt.message}</p>}
      <MembersDirectory records={records} actions={memberActions} /></>
      : <Page title={labels.members.title} headingRef={heading} busy={records.loading && !records.rows.length}>
        {visibleResetReceipt && <p role="alert">{visibleResetReceipt.message}</p>}
        {records.rows.length > 0 && <div className="workspace-table-wrap"><table className="workspace-table">
      <thead><tr><th scope="col">{labels.members.member}</th><th scope="col">{labels.common.role}</th>
        <th scope="col">{labels.members.workAccess}</th><th scope="col">{labels.permissions.caseConversations}</th>
        <th scope="col">{labels.common.actions}</th></tr></thead>
      <tbody>{records.rows.map(member => <tr key={member.userId}>
        <th scope="row"><Identity member={member} /></th><td data-label={labels.common.role}>{labels.roles[member.role]}</td>
        <td data-label={labels.members.workAccess}>{labels.states.membership[member.state]}</td>
        <td data-label={labels.permissions.caseConversations}>{member.canHandleCaseConversations ? labels.permissions.enabled : labels.permissions.notEnabled}</td>
        <td data-label={labels.common.actions}>{memberActions(member)}</td>
      </tr>)}</tbody>
    </table></div>}
        <ListControls records={records} />
      </Page>}
    {reset && <PasswordResetDialog member={reset.member} returnFocus={{ opener: reset.opener, fallbackRef: heading }} onClose={close} onRefresh={refresh}
      onReceipt={result => {
        const title = labels.passwordReset[result.deliveryState];
        if (result.deliveryState === 'failed') {
          setResetReceipt({ message: title, viewerUserId: result.viewer.userId,
            viewerSessionId: result.viewer.sessionId, epoch: state.epoch });
        } else {
          notify({ title, variant: result.deliveryState === 'submitted' ? 'success' : 'info' });
        }
        close();
      }} />}
    {selected && <MutationDialog title={removingAdmin ? labels.removal.request : labels.members.revokeStaff}
      returnFocus={{ opener: selected.opener, fallbackRef: heading }}
      operation={removingAdmin ? 'requestAdminRemoval' : 'revokeStaff'}
      input={() => ({ targetUserId: selected.member.userId, expectedRevision: selected.member.revision, reason })}
      submitLabel={removingAdmin ? labels.removal.request : labels.members.confirmRevoke}
      busyLabel={removingAdmin ? labels.removal.submitting : labels.members.revoking} destructive={!removingAdmin}
      onClose={close} onRefresh={refresh} onSuccess={result => {
        const member = selected.member;
        if (removingAdmin) {
          const receipt = result as AdminRemoval | null;
          if (typeof receipt?.id !== 'string' || !isUuid(receipt.id) || receipt.targetUserId !== member.userId
            || receipt.targetMembershipRevision !== member.revision || receipt.requestedByUserId !== viewer
            || !['pending', 'accepted', 'rejected'].includes(receipt.state ?? '')) return false;
        } else {
          const revoked = result as { userId?: string; state?: string; revision?: number } | null;
          if (revoked?.userId !== member.userId || revoked.state !== 'revoked' || revoked.revision !== member.revision + 1) return false;
        }
        notify({ title: removingAdmin ? labels.removal.requested : labels.members.revoked, variant: 'success' });
        refresh();
        return true;
      }}>
      <Identity member={selected.member} />
      <Reason label={removingAdmin ? labels.removal.reason : labels.members.revokeReason} value={reason} onChange={setReason} />
    </MutationDialog>}
  </div>;
}

type InvitationAction = { kind: 'invite' } | { kind: 'resend' | 'cancel'; invitation: Invitation };
type IssuedInvitation = { invitation: Invitation; replayed: boolean; deliveryState: 'not_sent' | 'submitted' | 'failed' | 'replayed' };

export function StaffInvitationsPage() {
  const { controller, state, labels } = useWorkspace();
  const notify = useWorkspaceActionToast(controller);
  const records = useWorkspaceList<Invitation>('listInvitations', 'invitations');
  const heading = useRef<HTMLHeadingElement>(null);
  const [selected, setSelected] = useState<(InvitationAction & { opener: HTMLButtonElement }) | null>(null);
  const [recipient, setRecipient] = useState(''), [permission, setPermission] = useState(false);
  const [receipt, setReceipt] = useState<string | null>(null);
  const emailId = useId(), permissionId = useId();
  if (state.phase !== 'active' || state.admission?.membership.role !== 'admin') return null;
  function close() { setSelected(null); setRecipient(''); setPermission(false); }
  function refresh() { close(); records.refresh(); }
  function open(action: InvitationAction, opener: HTMLButtonElement) {
    setReceipt(null); setRecipient(''); setPermission(false); setSelected({ ...action, opener });
  }
  const action = selected?.kind;
  const title = action === 'invite' ? labels.invitations.staffInvitation
    : action === 'resend' ? labels.invitations.resend : labels.invitations.cancel;
  const submitLabel = action === 'invite' ? labels.invitations.inviteStaff
    : action === 'resend' ? labels.invitations.resend : labels.invitations.cancel;
  const busyLabel = action === 'invite' ? labels.invitations.creating
    : action === 'resend' ? labels.invitations.resending : labels.invitations.cancelling;
  const loadingRows = records.loading && !records.rows.length;
  return <Page title={labels.invitations.title} headingRef={heading} receipt={receipt} busy={loadingRows}>
    <div className="workspace-actions"><Button type="button" onClick={event => open({ kind: 'invite' }, event.currentTarget)}>{labels.invitations.inviteStaff}</Button></div>
    {loadingRows && <StaffInvitationRowsSkeleton labels={labels} />}
    {records.rows.length > 0 && <StaffInvitationTable labels={labels}>
      {records.rows.map(invitation => <tr key={invitation.id}>
        <th scope="row">{invitation.email}</th><td data-label={labels.common.status}>{labels.states.invitation[invitation.state]}</td>
        <td data-label={labels.permissions.caseConversations}>{invitation.canHandleCaseConversations ? labels.permissions.enabled : labels.permissions.notEnabled}</td>
        <td data-label={labels.invitations.expiresAt}><Timestamp value={invitation.expiresAt} /></td>
        <td data-label={labels.common.actions}>{['pending', 'expired'].includes(invitation.state) && <div className="workspace-actions">
          <Button type="button" variant="secondary" onClick={event => open({ kind: 'resend', invitation }, event.currentTarget)}>{labels.invitations.resend}</Button>
          <Button type="button" variant="secondary" onClick={event => open({ kind: 'cancel', invitation }, event.currentTarget)}>{labels.invitations.cancel}</Button>
        </div>}</td>
      </tr>)}
    </StaffInvitationTable>}
    <ListControls records={records} showLoadingLabel={!loadingRows} />
    {selected && <MutationDialog title={title}
      returnFocus={{ opener: selected.opener, fallbackRef: heading }}
      operation={action === 'invite' ? 'invite' : action === 'resend' ? 'resendInvitation' : 'cancelInvitation'}
      input={() => selected.kind === 'invite' ? { email: recipient, canHandleCaseConversations: permission }
        : { invitationId: selected.invitation.id, expectedRevision: selected.invitation.revision }}
      submitLabel={submitLabel} busyLabel={busyLabel} destructive={action === 'cancel'} onClose={close} onRefresh={refresh}
      onSuccess={result => {
        const text = labels.invitations;
        if (selected.kind === 'cancel') {
          const cancelled = result as Invitation | null;
          if (cancelled?.id !== selected.invitation.id || cancelled.state !== 'cancelled'
            || cancelled.revision !== selected.invitation.revision + 1) return false;
          notify({ title: text.cancelled, variant: 'success' });
        } else {
          const issued = result as IssuedInvitation | null;
          const invitation = issued?.invitation;
          const expectedRevision = selected.kind === 'invite' ? 1 : selected.invitation.revision + 1;
          const expectedEmail = selected.kind === 'invite' ? recipient.trim().toLowerCase() : selected.invitation.email;
          if (!issued || typeof issued.replayed !== 'boolean' || issued.replayed !== (issued.deliveryState === 'replayed')
            || typeof invitation?.id !== 'string' || !isUuid(invitation.id) || invitation.role !== 'staff'
            || !['pending', 'accepted', 'cancelled', 'expired'].includes(invitation.state)
            || invitation.email !== expectedEmail || !Number.isSafeInteger(invitation.revision)
            || (selected.kind === 'resend' && invitation.id !== selected.invitation.id)
            || (issued.replayed ? invitation.revision < expectedRevision
              : invitation.revision !== expectedRevision || invitation.state !== 'pending')) return false;
          switch (issued.deliveryState) {
            case 'submitted':
              notify({ title: selected.kind === 'invite' ? text.created : text.updated,
                description: text.emailSubmitted, variant: 'success' });
              break;
            case 'failed':
              setReceipt(text.deliveryUnconfirmed);
              notify({ title: text.emailUnconfirmedTitle, variant: 'error' });
              break;
            case 'not_sent':
              setReceipt(text.emailNotSent);
              notify({ title: text.emailNotSentTitle, variant: 'info' });
              break;
            case 'replayed':
              notify({ title: text.requestRecorded, variant: 'info' });
              break;
            default:
              return false;
          }
        }
        refresh();
        return true;
      }}>
      {selected.kind === 'invite' ? <>
        <label className="workspace-field" htmlFor={emailId}>{labels.common.emailAddress}<input id={emailId} type="email" autoComplete="off"
          required maxLength={254} value={recipient} onChange={event => setRecipient(event.target.value)} /></label>
        <label className="workspace-check" htmlFor={permissionId}><input id={permissionId} type="checkbox" checked={permission}
          onChange={event => setPermission(event.target.checked)} />{labels.permissions.caseConversations}</label>
        <p>{labels.permissions.caseConversationsHint}</p>
      </> : <><p>{selected.invitation.email}</p>{selected.kind === 'resend' && <p>{labels.invitations.resendHint}</p>}</>}
    </MutationDialog>}
  </Page>;
}

export function AdminRemovalRequestsPage() {
  const { state, controller, labels } = useWorkspace();
  const notify = useWorkspaceActionToast(controller);
  const records = useWorkspaceList<AdminRemoval>('listAdminRemovalRequests', 'requests');
  const heading = useRef<HTMLHeadingElement>(null);
  const [selected, setSelected] = useState<{ request: AdminRemoval; consent: boolean; opener: HTMLButtonElement } | null>(null);
  if (state.phase !== 'active' || state.admission?.membership.role !== 'admin') return null;
  const viewer = state.admission.viewer.userId;
  function close() { setSelected(null); }
  function refresh() { close(); records.refresh(); }
  return <Page title={labels.removal.title} headingRef={heading} busy={records.loading && !records.rows.length}>
    {records.rows.map(request => <article className="workspace-panel" key={request.id}>
      <dl>
        <dt>{labels.removal.target}</dt><dd><Identity member={request.target} /></dd>
        <dt>{labels.removal.requestedBy}</dt><dd><Identity member={request.requestedBy} /></dd>
        <dt>{labels.removal.reason}</dt><dd>{request.reason}</dd>
        <dt>{labels.removal.requestedOn}</dt><dd><Timestamp value={request.createdAt} /></dd>
        <dt>{labels.common.status}</dt><dd>{request.state === 'pending' && request.targetUserId === viewer
          ? labels.removal.awaitingYourConfirmation : labels.states.removal[request.state]}</dd>
      </dl>
      {request.state === 'pending' && request.targetUserId === viewer && <div className="workspace-actions">
        <Button type="button" variant="secondary" className="workspace-danger" onClick={event => setSelected({ request, consent: true, opener: event.currentTarget })}>{labels.removal.confirmMyRemoval}</Button>
        <Button type="button" variant="secondary" onClick={event => setSelected({ request, consent: false, opener: event.currentTarget })}>{labels.removal.decline}</Button>
      </div>}
    </article>)}
    <ListControls records={records} />
    {selected && <MutationDialog title={selected.consent ? labels.removal.confirmMyRemoval : labels.removal.decline}
      returnFocus={{ opener: selected.opener, fallbackRef: heading }}
      operation="respondToAdminRemoval" input={() => ({ removalRequestId: selected.request.id,
        expectedRevision: selected.request.revision, consent: selected.consent })}
      submitLabel={selected.consent ? labels.removal.confirmMyRemoval : labels.removal.decline}
      busyLabel={selected.consent ? labels.removal.confirming : labels.common.loading} destructive={selected.consent}
      onClose={close} onRefresh={refresh} onSuccess={result => {
        const response = result as AdminRemoval | null;
        if (response?.id !== selected.request.id || response.targetUserId !== viewer
          || response.state !== (selected.consent ? 'accepted' : 'rejected')
          || response.revision !== selected.request.revision + 1) return false;
        if (selected.consent) controller.denied();
        else {
          notify({ title: labels.removal.declined, variant: 'success' });
          refresh();
        }
        return true;
      }}>
      <dl><dt>{labels.removal.target}</dt><dd><Identity member={selected.request.target} /></dd>
        <dt>{labels.removal.requestedBy}</dt><dd><Identity member={selected.request.requestedBy} /></dd>
        <dt>{labels.removal.reason}</dt><dd>{selected.request.reason}</dd></dl>
    </MutationDialog>}
  </Page>;
}
