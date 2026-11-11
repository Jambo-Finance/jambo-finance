'use client';

import { useId, useRef, useState, type ReactNode, type Ref } from 'react';
import { Button } from '@/components/controls/button';
import { Timestamp as FormattedTimestamp } from '@/components/formatting/timestamp';
import type { AdminRemoval, Invitation, WorkspaceMember } from '@/server/staff-workspace/contracts';
import { useWorkspace } from './context';
import { useWorkspaceList } from './data';
import { MutationDialog } from './mutation-dialog';

type Records<T> = ReturnType<typeof useWorkspaceList<T>>;
function ListControls<T>({ records }: { records: Records<T> }) {
  const { labels } = useWorkspace();
  return <>
    {records.loading && <p role="status">{labels.common.loading}</p>}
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
function Page({ title, headingRef, receipt, children }: {
  title: string; headingRef: Ref<HTMLHeadingElement>; receipt?: string | null; children: ReactNode;
}) {
  return <section className="workspace-panel"><h1 ref={headingRef} tabIndex={-1}>{title}</h1>{receipt && <p role="status">{receipt}</p>}{children}</section>;
}

export function AdminMembersPage() {
  const { state, labels } = useWorkspace();
  const records = useWorkspaceList<WorkspaceMember>('listMembers', 'members');
  const heading = useRef<HTMLHeadingElement>(null);
  const [selected, setSelected] = useState<{ member: WorkspaceMember; opener: HTMLButtonElement } | null>(null);
  const [reason, setReason] = useState(''), [receipt, setReceipt] = useState<string | null>(null);
  if (state.phase !== 'active' || state.admission?.membership.role !== 'admin') return null;
  const viewer = state.admission.viewer.userId;
  function close() { setSelected(null); setReason(''); }
  function refresh() { close(); records.refresh(); }
  const removingAdmin = selected?.member.role === 'admin';
  return <Page title={labels.members.title} headingRef={heading} receipt={receipt}>
    {records.rows.length > 0 && <div className="workspace-table-wrap"><table className="workspace-table">
      <thead><tr><th scope="col">{labels.members.member}</th><th scope="col">{labels.common.role}</th>
        <th scope="col">{labels.members.workAccess}</th><th scope="col">{labels.permissions.caseConversations}</th>
        <th scope="col">{labels.common.actions}</th></tr></thead>
      <tbody>{records.rows.map(member => <tr key={member.userId}>
        <th scope="row"><Identity member={member} /></th><td data-label={labels.common.role}>{labels.roles[member.role]}</td>
        <td data-label={labels.members.workAccess}>{labels.states.membership[member.state]}</td>
        <td data-label={labels.permissions.caseConversations}>{member.canHandleCaseConversations ? labels.permissions.enabled : labels.permissions.notEnabled}</td>
        <td data-label={labels.common.actions}>{member.state === 'active' && (member.role === 'staff' || member.userId !== viewer) &&
          <Button type="button" variant="secondary" onClick={event => {
            setReason(''); setReceipt(null); setSelected({ member, opener: event.currentTarget });
          }}>
            {member.role === 'staff' ? labels.members.revokeStaff : labels.removal.request}
          </Button>}</td>
      </tr>)}</tbody>
    </table></div>}
    <ListControls records={records} />
    {selected && <MutationDialog title={removingAdmin ? labels.removal.request : labels.members.revokeStaff}
      returnFocus={{ opener: selected.opener, fallbackRef: heading }}
      operation={removingAdmin ? 'requestAdminRemoval' : 'revokeStaff'}
      input={() => ({ targetUserId: selected.member.userId, expectedRevision: selected.member.revision, reason })}
      submitLabel={removingAdmin ? labels.removal.request : labels.members.confirmRevoke}
      busyLabel={removingAdmin ? labels.removal.submitting : labels.members.revoking} destructive={!removingAdmin}
      onClose={close} onRefresh={refresh} onSuccess={() => {
        setReceipt(removingAdmin ? labels.removal.requested : labels.members.revoked); refresh();
      }}>
      <Identity member={selected.member} />
      <Reason label={removingAdmin ? labels.removal.reason : labels.members.revokeReason} value={reason} onChange={setReason} />
    </MutationDialog>}
  </Page>;
}

type InvitationAction = { kind: 'invite' } | { kind: 'resend' | 'cancel'; invitation: Invitation };
type IssuedInvitation = { invitation: Invitation; replayed: boolean; deliveryState: 'not_sent' | 'submitted' | 'failed' | 'replayed' };

export function StaffInvitationsPage() {
  const { state, labels } = useWorkspace();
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
  return <Page title={labels.invitations.title} headingRef={heading} receipt={receipt}>
    <div className="workspace-actions"><Button type="button" onClick={event => open({ kind: 'invite' }, event.currentTarget)}>{labels.invitations.inviteStaff}</Button></div>
    {records.rows.length > 0 && <div className="workspace-table-wrap"><table className="workspace-table">
      <thead><tr><th scope="col">{labels.common.emailAddress}</th><th scope="col">{labels.common.status}</th>
        <th scope="col">{labels.permissions.caseConversations}</th><th scope="col">{labels.invitations.expiresAt}</th>
        <th scope="col">{labels.common.actions}</th></tr></thead>
      <tbody>{records.rows.map(invitation => <tr key={invitation.id}>
        <th scope="row">{invitation.email}</th><td data-label={labels.common.status}>{labels.states.invitation[invitation.state]}</td>
        <td data-label={labels.permissions.caseConversations}>{invitation.canHandleCaseConversations ? labels.permissions.enabled : labels.permissions.notEnabled}</td>
        <td data-label={labels.invitations.expiresAt}><Timestamp value={invitation.expiresAt} /></td>
        <td data-label={labels.common.actions}>{['pending', 'expired'].includes(invitation.state) && <div className="workspace-actions">
          <Button type="button" variant="secondary" onClick={event => open({ kind: 'resend', invitation }, event.currentTarget)}>{labels.invitations.resend}</Button>
          <Button type="button" variant="secondary" onClick={event => open({ kind: 'cancel', invitation }, event.currentTarget)}>{labels.invitations.cancel}</Button>
        </div>}</td>
      </tr>)}</tbody>
    </table></div>}
    <ListControls records={records} />
    {selected && <MutationDialog title={title}
      returnFocus={{ opener: selected.opener, fallbackRef: heading }}
      operation={action === 'invite' ? 'invite' : action === 'resend' ? 'resendInvitation' : 'cancelInvitation'}
      input={() => selected.kind === 'invite' ? { email: recipient, canHandleCaseConversations: permission }
        : { invitationId: selected.invitation.id, expectedRevision: selected.invitation.revision }}
      submitLabel={submitLabel} busyLabel={busyLabel} destructive={action === 'cancel'} onClose={close} onRefresh={refresh}
      onSuccess={result => {
        if (action === 'cancel') setReceipt(labels.invitations.cancelled);
        else {
          const issued = result as IssuedInvitation;
          setReceipt(issued.deliveryState === 'failed' ? labels.invitations.deliveryUnconfirmed
            : issued.deliveryState === 'not_sent' ? labels.invitations.emailNotSent
            : action === 'invite' ? labels.invitations.created : labels.invitations.updated);
        }
        refresh();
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
  const records = useWorkspaceList<AdminRemoval>('listAdminRemovalRequests', 'requests');
  const heading = useRef<HTMLHeadingElement>(null);
  const [selected, setSelected] = useState<{ request: AdminRemoval; consent: boolean; opener: HTMLButtonElement } | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  if (state.phase !== 'active' || state.admission?.membership.role !== 'admin') return null;
  const viewer = state.admission.viewer.userId;
  function close() { setSelected(null); }
  function refresh() { close(); records.refresh(); }
  return <Page title={labels.removal.title} headingRef={heading} receipt={receipt}>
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
        <Button type="button" variant="secondary" className="workspace-danger" onClick={event => { setReceipt(null); setSelected({ request, consent: true, opener: event.currentTarget }); }}>{labels.removal.confirmMyRemoval}</Button>
        <Button type="button" variant="secondary" onClick={event => { setReceipt(null); setSelected({ request, consent: false, opener: event.currentTarget }); }}>{labels.removal.decline}</Button>
      </div>}
    </article>)}
    <ListControls records={records} />
    {selected && <MutationDialog title={selected.consent ? labels.removal.confirmMyRemoval : labels.removal.decline}
      returnFocus={{ opener: selected.opener, fallbackRef: heading }}
      operation="respondToAdminRemoval" input={() => ({ removalRequestId: selected.request.id,
        expectedRevision: selected.request.revision, consent: selected.consent })}
      submitLabel={selected.consent ? labels.removal.confirmMyRemoval : labels.removal.decline}
      busyLabel={selected.consent ? labels.removal.confirming : labels.common.loading} destructive={selected.consent}
      onClose={close} onRefresh={refresh} onSuccess={() => {
        if (selected.consent) { controller.denied(); return; }
        setReceipt(labels.removal.declined); refresh();
      }}>
      <dl><dt>{labels.removal.target}</dt><dd><Identity member={selected.request.target} /></dd>
        <dt>{labels.removal.requestedBy}</dt><dd><Identity member={selected.request.requestedBy} /></dd>
        <dt>{labels.removal.reason}</dt><dd>{selected.request.reason}</dd></dl>
    </MutationDialog>}
  </Page>;
}
