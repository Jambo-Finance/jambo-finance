'use client';

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Button } from '@/components/controls/button';
import { createConversationController } from '@/features/tax-filing-cases/conversation-controller';
import { conversationLabels } from '@/features/tax-filing-cases/conversation-labels';
import { CaseConversationInbox } from '@/features/tax-filing-cases/conversation-inbox';
import { createConversationListController } from '@/features/tax-filing-cases/list-controller';
import { conversationListLabels } from '@/features/tax-filing-cases/list-labels';
import type { ConversationListOperations } from '@/features/tax-filing-cases/list-contracts';
import type { SupportAssignmentInput, SupportAssignmentReceipt, ConversationMessage, StaffReplyInput, StaffMember,
  SupportMember, TeamCursor, ConversationResponse, ConversationOperations, SupportRevocationInput } from '@/features/tax-filing-cases/conversation-contracts';

type Viewer = 'founder' | 'staff' | 'client';
type Failure = 'transport' | 'expired' | 'forbidden' | 'changed' | null;
type Grant = { id: string; member: SupportMember };
type SyntheticCase = { id: string; taxYear: number; revision: number;
  grants: Grant[]; messages: ConversationMessage[] };

const caseIds = ['b44d0020-78c1-4040-9701-000000000001', 'b44d0020-78c1-4040-9701-000000000002'];
const viewerIds = { founder: 'founder-maya', staff: 'support-amina', client: 'client-salma' };
const names = ['Amina Wanjiku', 'Mariam Suleiman', 'Josephine Nyerere', 'Peter Okello',
  'Fatima Hassan', 'Daniel Mwangi', 'Zawadi Mushi', 'Hassan Ali'];

function failure(statusCode: number, code: string) {
  return Object.assign(new Error('Synthetic fixture response'), { statusCode, body: { code } });
}

function clone<T>(value: T): T { return structuredClone(value); }

function createSyntheticEngine() {
  const directory: StaffMember[] = [
    { userId: 'founder-maya', fullName: 'Maya Mbeki', role: 'founder' as const },
    { userId: 'founder-neema', fullName: 'Neema Charles', role: 'founder' as const },
    { userId: 'support-amina', fullName: 'Amina Wanjiku', role: 'supportStaff' as const },
    ...Array.from({ length: 54 }, (_, index): StaffMember => ({
      userId: `support-${String(index).padStart(3, '0')}`,
      fullName: index === 3 ? null : names[index % names.length], role: 'supportStaff',
    })),
  ].sort((a, b) => a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0);
  const firstCase: SyntheticCase = {
    id: caseIds[0], taxYear: 2026, revision: 1,
    grants: directory.filter((person) => person.userId !== 'founder-maya').map((person): Grant => {
      const id = crypto.randomUUID();
      return { id, member: { ...person, grantId: id,
        supportRole: person.userId === 'support-amina' ? 'primary' : 'additional' } };
    }),
    messages: Array.from({ length: 31 }, (_, index): ConversationMessage => ({
      id: crypto.randomUUID(), number: String(index + 1),
      authorUserId: index % 2 ? 'support-amina' : 'client-salma',
      body: index === 0
        ? 'I have a question about the next step in my tax filing case.'
        : index % 2 ? 'Thank you. We have received your message and will follow up here.'
          : 'Thank you for the update. I will check this conversation for the next step.',
      createdAt: new Date(Date.UTC(2026, 10, 6, 10, index)).toISOString(),
    })),
  };
  const cases = new Map<string, SyntheticCase>([
    [firstCase.id, firstCase],
    [caseIds[1], { id: caseIds[1], taxYear: 2025, revision: 1, grants: [], messages: [] }],
  ]);
  const assignmentRetries = new Map<string, { input: SupportAssignmentInput; receipt: SupportAssignmentReceipt }>();
  const revocationRetries = new Map<string, { input: SupportRevocationInput; receipt: SupportAssignmentReceipt }>();
  const replyRetries = new Map<string, { input: StaffReplyInput; receipt: ConversationMessage }>();
  const counts = { conversationReads: 0, listReads: 0 };
  const engine = {
    viewer: 'founder' as Viewer, delayMs: 180, nextFailure: null as Failure,
    revoked: false, sessionExpired: false, loseReplyReceipt: false, loseAssignmentReceipt: false,
    failAssignmentRefresh: false, pendingReadFailure: false,
  };

  async function before(signal: AbortSignal, isRead = false) {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, engine.delayMs);
      signal.addEventListener('abort', abort, { once: true });
    });
    signal.throwIfAborted();
    if (engine.sessionExpired) throw failure(401, 'UNAUTHORIZED');
    if (engine.revoked) throw failure(403, 'TAX_FILING_CASE_ACCESS_DENIED');
    if (isRead && engine.pendingReadFailure) {
      engine.pendingReadFailure = false;
      throw new TypeError('Synthetic refresh interruption');
    }
    const selectedFailure = engine.nextFailure;
    engine.nextFailure = null;
    if (selectedFailure === 'transport') throw new TypeError('Synthetic transport interruption');
    if (selectedFailure === 'expired') throw failure(401, 'UNAUTHORIZED');
    if (selectedFailure === 'forbidden') throw failure(403, 'TAX_FILING_CASE_ACCESS_DENIED');
    if (selectedFailure === 'changed') throw failure(409, 'TAX_FILING_CASE_CHANGED');
  }

  function getCase(id: string) {
    const record = cases.get(id);
    if (!record) throw failure(403, 'TAX_FILING_CASE_ACCESS_DENIED');
    return record;
  }
  function currentGrant(record: SyntheticCase) {
    return record.grants.find((grant) => grant.member.userId === viewerIds[engine.viewer]);
  }
  function authorizeInternal(record: SyntheticCase) {
    if (engine.viewer !== 'founder' && (engine.viewer !== 'staff' || !currentGrant(record))) {
      throw failure(403, 'TAX_FILING_CASE_ACCESS_DENIED');
    }
  }
  function orderedTeam(record: SyntheticCase) {
    return record.grants.map((grant) => ({ ...grant.member, grantId: grant.id })).sort((a, b) =>
      (a.supportRole === 'primary' ? 0 : 1) - (b.supportRole === 'primary' ? 0 : 1)
      || (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
  }
  function teamPage(record: SyntheticCase, cursor?: TeamCursor) {
    const rows = orderedTeam(record).filter((member) => !cursor
      || (member.supportRole === 'additional' && cursor.supportRole === 'primary')
      || (member.supportRole === cursor.supportRole && member.userId > cursor.userId));
    const members = rows.slice(0, 25);
    const last = members.at(-1);
    return { members: clone(members), nextCursor: rows.length > 25 && last
      ? { supportRole: last.supportRole, userId: last.userId } : null };
  }

  const port: ConversationOperations = {
    async read(input, signal): Promise<ConversationResponse> {
      counts.conversationReads++;
      await before(signal, true);
      const record = getCase(input.taxFilingCaseId);
      const client = engine.viewer === 'client';
      if (!client) authorizeInternal(record);
      const grant = currentGrant(record);
      const rows = record.messages.filter((message) => BigInt(message.number) > BigInt(input.after ?? '0'));
      const messages = rows.slice(0, 25);
      return clone({ viewerUserId: viewerIds[engine.viewer], workspace: {
        taxFilingCase: { id: record.id, taxYear: record.taxYear, workflowState: 'DRAFT', revision: record.revision },
        access: engine.viewer === 'founder' ? { kind: 'manager' }
          : client ? { kind: 'client', membershipRevision: 1 } : { kind: 'staff', grantId: grant!.id },
        permissions: { manageSupport: engine.viewer === 'founder',
          staffReply: !client && grant ? { grantId: grant.id } : null,
          clientReply: client ? { membershipRevision: 1 } : null,
          ...(!client ? { pickSupportStaff: engine.viewer === 'founder' } : {}),
        },
        ...(!client ? { supportTeam: teamPage(record) } : {}), messages,
        nextAfter: rows.length > 25 ? messages.at(-1)!.number : null,
      } });
    },
    async team(input, signal) {
      await before(signal);
      const record = getCase(input.taxFilingCaseId);
      authorizeInternal(record);
      return { ...teamPage(record, input.cursor), viewerUserId: viewerIds[engine.viewer] };
    },
    async staff(input, signal) {
      await before(signal);
      getCase(input.taxFilingCaseId);
      if (engine.viewer !== 'founder') throw failure(403, 'TAX_FILING_CASE_ACCESS_DENIED');
      const rows = directory.filter((person) => !input.afterUserId || person.userId > input.afterUserId);
      const staff = rows.slice(0, 25);
      return { viewerUserId: viewerIds[engine.viewer], staff: clone(staff), nextAfterUserId: rows.length > 25 ? staff.at(-1)!.userId : null };
    },
    async reply(input, signal) {
      await before(signal);
      const record = getCase(input.taxFilingCaseId);
      authorizeInternal(record);
      if (currentGrant(record)?.id !== input.grantId) throw failure(403, 'TAX_FILING_CASE_ACCESS_DENIED');
      const key = `${viewerIds[engine.viewer]}:${record.id}:${input.clientRequestId}`;
      const previous = replyRetries.get(key);
      if (previous) {
        if (JSON.stringify(previous.input) !== JSON.stringify(input)) throw failure(409, 'REQUEST_KEY_REUSED');
        return { ...clone(previous.receipt), viewerUserId: viewerIds[engine.viewer] };
      }
      const message = { id: crypto.randomUUID(), number: String(record.messages.length + 1),
        authorUserId: viewerIds[engine.viewer], body: input.body, createdAt: new Date().toISOString() };
      record.messages.push(message);
      replyRetries.set(key, { input: clone(input), receipt: clone(message) });
      if (engine.loseReplyReceipt) {
        engine.loseReplyReceipt = false;
        throw new TypeError('Synthetic response lost after saving');
      }
      return { ...clone(message), viewerUserId: viewerIds[engine.viewer] };
    },
    async revoke(input, signal) {
      await before(signal);
      if (engine.viewer !== 'founder') throw failure(403, 'TAX_FILING_CASE_ACCESS_DENIED');
      const record = getCase(input.taxFilingCaseId);
      const key = `${viewerIds[engine.viewer]}:${record.id}:${input.requestId}`;
      const previous = revocationRetries.get(key);
      if (previous) {
        if (JSON.stringify(previous.input) !== JSON.stringify(input)) throw failure(409, 'REQUEST_KEY_REUSED');
        return { ...clone(previous.receipt), viewerUserId: viewerIds[engine.viewer] };
      }
      if (record.revision !== input.expectedTaxFilingCaseRevision) throw failure(409, 'TAX_FILING_CASE_CHANGED');
      if (!record.grants.some((grant) => grant.id === input.grantId)) throw failure(403, 'TAX_FILING_CASE_ACCESS_DENIED');
      record.grants = record.grants.filter((grant) => grant.id !== input.grantId);
      const receipt = { grantId: input.grantId, taxFilingCaseRevision: ++record.revision };
      revocationRetries.set(key, { input: clone(input), receipt });
      return { ...clone(receipt), viewerUserId: viewerIds[engine.viewer] };
    },
    async assign(input, signal) {
      await before(signal);
      if (engine.viewer !== 'founder') throw failure(403, 'TAX_FILING_CASE_ACCESS_DENIED');
      const record = getCase(input.taxFilingCaseId);
      const selected = directory.find((person) => person.userId === input.staffUserId);
      if (!selected) throw failure(403, 'TAX_FILING_CASE_ACCESS_DENIED');
      const key = `${viewerIds[engine.viewer]}:${record.id}:${input.requestId}`;
      const previous = assignmentRetries.get(key);
      if (previous) {
        if (JSON.stringify(previous.input) !== JSON.stringify(input)) throw failure(409, 'REQUEST_KEY_REUSED');
        return { ...clone(previous.receipt), viewerUserId: viewerIds[engine.viewer] };
      }
      if (record.revision !== input.expectedTaxFilingCaseRevision) throw failure(409, 'TAX_FILING_CASE_CHANGED');
      record.grants = record.grants.filter((grant) => grant.member.userId !== selected.userId
        && !(input.kind === 'primary' && grant.member.supportRole === 'primary'));
      const grantId = crypto.randomUUID();
      record.grants.push({ id: grantId, member: { ...selected, grantId,
        supportRole: input.kind === 'primary' ? 'primary' : 'additional' } });
      const receipt = { grantId, taxFilingCaseRevision: ++record.revision };
      assignmentRetries.set(key, { input: clone(input), receipt });
      if (engine.failAssignmentRefresh) {
        engine.failAssignmentRefresh = false;
        engine.pendingReadFailure = true;
      }
      if (engine.loseAssignmentReceipt) {
        engine.loseAssignmentReceipt = false;
        throw new TypeError('Synthetic assignment response lost after saving');
      }
      return { ...clone(receipt), viewerUserId: viewerIds[engine.viewer] };
    },
  };
  const listPort: ConversationListOperations = { async list(input, signal) {
    counts.listReads++;
    await before(signal);
    if (engine.viewer === 'client' || (input.scope === 'manager' && engine.viewer !== 'founder')) throw failure(403, 'FORBIDDEN');
    // Two real fixture records, bounded to one per page, exercise the selected
    // route being absent from the current page without implying lost access.
    const candidates = [...cases.values()]
      .filter(record => input.scope === 'manager' || !!currentGrant(record))
      .filter(record => !input.cursor || record.id > input.cursor.id)
      .sort((a, b) => a.id.localeCompare(b.id));
    const rows = candidates.slice(0, 1);
    const last = rows.at(-1);
    return { viewerUserId: viewerIds[engine.viewer], scope: input.scope,
      nextCursor: candidates.length > 1 && last ? { createdAt: '2026-11-08T00:00:00.000000Z', id: last.id } : null,
      taxFilingCases: rows.map(record => {
        const primary = record.grants.find(grant => grant.member.supportRole === 'primary')?.member;
        return { id: record.id, taxYear: record.taxYear, revision: record.revision,
          workflowState: 'DRAFT', createdAt: '2026-11-08T00:00:00.000000Z',
          primarySupport: primary ? { userId: primary.userId, fullName: primary.fullName,
            role: primary.role, supportRole: 'primary' as const } : null };
      }) };
  } };
  return { controls: {
    configure(patch: Partial<typeof engine>) { Object.assign(engine, patch); },
    inspect: () => ({ ...counts, savedReplies: replyRetries.size }),
  }, port, listPort };
}

const reviewStyle = {
  margin: '0 auto', padding: '18px 24px', maxWidth: '1440px', borderBottom: '1px solid var(--border)',
} as const;

export default function TaxFilingWorkspaceFixture() {
  const engine = useMemo(() => createSyntheticEngine(), []);
  const [viewer, setViewer] = useState<Viewer>('founder');
  const [caseId, setCaseId] = useState<string | undefined>(caseIds[0]);
  const [locale, setLocale] = useState<'en' | 'sw'>('en');
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [slow, setSlow] = useState(false);
  const [visible, setVisible] = useState(true);
  const [admissionEpoch, setAdmissionEpoch] = useState(1);
  const [reviewNotice, setReviewNotice] = useState('Synthetic data only. No messages leave this browser.');
  const controller = useMemo(() => createConversationController(engine.port), [engine]);
  const listController = useMemo(() => createConversationListController(engine.listPort), [engine]);
  // Subscribe only to keep the visible fixture counters current. These do not
  // confer admission or replace the real stores used by the inbox.
  useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useSyncExternalStore(listController.subscribe, listController.getSnapshot, listController.getSnapshot);
  const counts = engine.controls.inspect();
  const openConversation = useCallback(async (id: string) => {
    if (controller.getSnapshot().taxFilingCaseId === id) await controller.refresh();
    else await controller.open(id);
  }, [controller]);
  const loadList = useCallback(async () => {
    const { phase } = listController.getSnapshot();
    if (phase !== 'ready' && phase !== 'loading') await listController.open(viewer === 'founder' ? 'manager' : 'staff');
  }, [listController, viewer]);

  useEffect(() => {
    function visibility() {
      const shown = document.visibilityState !== 'hidden';
      if (!shown) { listController.conceal(); controller.conceal(); }
      setVisible(shown);
    }
    document.addEventListener('visibilitychange', visibility);
    visibility();
    // Conceal aborts pending work and permits Strict Mode's setup/cleanup replay.
    // No permanent dispose is used for that development-only lifecycle replay.
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      listController.conceal(); controller.conceal();
    };
  }, [controller, listController]);
  useEffect(() => { document.documentElement.lang = locale === 'sw' ? 'sw-TZ' : 'en'; }, [locale]);
  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  useEffect(() => { engine.controls.configure({ delayMs: slow ? 1800 : 180 }); }, [engine, slow]);

  function nextFailure(value: Failure, message: string) {
    engine.controls.configure({ nextFailure: value });
    setReviewNotice(message);
  }

  function changeViewer(value: Viewer) {
    listController.invalidate(); controller.invalidate();
    engine.controls.configure({ viewer: value, revoked: false, sessionExpired: false });
    setViewer(value);
  }

  function reread() {
    listController.conceal(); controller.conceal();
    setAdmissionEpoch(previous => previous + 1);
  }

  return <>
    <style>{`
      [data-workspace-review-controls] label { min-inline-size: 0; max-inline-size: 100%; }
      [data-workspace-review-controls] label:has(select) { display: grid; gap: 4px; }
      [data-workspace-review-controls] select { min-inline-size: 0; max-inline-size: 100%; inline-size: 100%; box-sizing: border-box; }
    `}</style>
    <aside data-workspace-review-controls aria-label='Synthetic browser review controls' style={reviewStyle}>
      <p style={{ margin: '0 0 12px', fontWeight: 700 }}>Jambo Finance · browser review · synthetic data</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '12px 20px' }}>
        <label>Review actor <select value={viewer} onChange={(event) => changeViewer(event.target.value as Viewer)}>
          <option value='founder'>Founder — Maya Mbeki</option>
          <option value='staff'>Assigned staff — Amina Wanjiku</option>
          <option value='client'>Client-only access — rejected by staff UI</option>
        </select></label>
        <label>Tax filing case <select value={caseId ?? ''} onChange={(event) => setCaseId(event.target.value || undefined)}>
          <option value=''>Case list</option>
          <option value={caseIds[0]}>2026 · populated synthetic case</option>
          <option value={caseIds[1]}>2025 · empty, unassigned synthetic case</option>
        </select></label>
        <label>Language <select value={locale} onChange={(event) => setLocale(event.target.value as 'en' | 'sw')}>
          <option value='en'>English</option><option value='sw'>Kiswahili · draft copy</option>
        </select></label>
        <label>Theme <select value={theme} onChange={(event) => setTheme(event.target.value as 'light' | 'dark')}>
          <option value='light'>Light</option><option value='dark'>Dark</option>
        </select></label>
        <label><input type='checkbox' checked={slow} onChange={(event) => setSlow(event.target.checked)} /> Slow responses</label>
      </div>
      <details style={{ marginTop: 12 }}>
        <summary>Review failure, retry and access-loss states</summary>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 12 }}>
          <button type='button' onClick={() => nextFailure('transport', 'The next operation will fail before saving.')}>Fail next operation</button>
          <button type='button' onClick={() => nextFailure('changed', 'The next operation will return a revision conflict.')}>Conflict next operation</button>
          <button type='button' onClick={() => { engine.controls.configure({ loseReplyReceipt: true });
            setReviewNotice('The next reply will save, but its first response will be lost. Retry must not duplicate it.'); }}>Lose next reply receipt</button>
          <button type='button' onClick={() => { engine.controls.configure({ loseAssignmentReceipt: true });
            setReviewNotice('The next assignment will save, but its first response will be lost. Retry must reuse the same request.'); }}>Lose next assignment receipt</button>
          <button type='button' onClick={() => { engine.controls.configure({ failAssignmentRefresh: true });
            setReviewNotice('The next assignment will succeed, then its read-after refresh will fail.'); }}>Fail assignment refresh</button>
          <button type='button' onClick={() => { engine.controls.configure({ revoked: true }); listController.invalidate(); controller.invalidate();
            setReviewNotice('Current synthetic case access is revoked.'); }}>Revoke current access</button>
          <button type='button' onClick={() => { engine.controls.configure({ sessionExpired: true });
            reread(); setReviewNotice('The next read is denied as an expired synthetic session.'); }}>Expire session</button>
          <button type='button' onClick={() => { engine.controls.configure({ revoked: false, sessionExpired: false, nextFailure: null });
            reread(); setReviewNotice('Synthetic current access restored.'); }}>Restore review access</button>
        </div>
      </details>
      <p role='status' style={{ margin: '12px 0 0', fontSize: 14 }}>{reviewNotice}</p>
      <output data-testid='review-engine-counts' data-conversation-reads={counts.conversationReads}
        data-list-reads={counts.listReads} data-saved-replies={counts.savedReplies} style={{ fontSize: 12 }}>
        Fixture reads: {counts.conversationReads} conversation / {counts.listReads} list · Saved replies: {counts.savedReplies}
      </output>
    </aside>
    <div style={reviewStyle}>
      <CaseConversationInbox conversations={listController} conversation={controller}
        labels={conversationLabels[locale]} listLabels={conversationListLabels[locale]} locale={locale}
        selectedId={caseId} viewerUserId={viewerIds[viewer]} admissionEpoch={admissionEpoch}
        active={visible && viewer !== 'client'} onLoadList={loadList} onOpen={openConversation} onSelect={setCaseId}
        backNavigation={blocked => <Button className='conversation-inbox-back' variant='secondary' disabled={blocked}
          aria-label={conversationLabels[locale].phoneActions.backToConversations}
          onClick={() => setCaseId(undefined)}>
          <ArrowLeft aria-hidden='true' className='conversation-inbox-back-icon' size={18} />
          <span>{locale === 'sw' ? 'Rudi' : 'Back'}</span>
        </Button>} />
    </div>
  </>;
}
