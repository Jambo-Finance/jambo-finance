'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { ThemeProvider } from '@/components/theme/theme-provider';
import { ToastProvider } from '@/components/feedback/toast';
import { WorkspaceProvider, useWorkspace } from '@/features/staff-workspace/context';
import { WorkspaceFrame } from '@/features/staff-workspace/frame';
import { AdminMembersPage } from '@/features/staff-workspace/administration';
import { workspaceLabels } from '@/features/staff-workspace/labels';
import type { StaffPasswordResetInput, StaffPasswordResetReceipt } from '@/features/staff-workspace/password-reset-contract';
import type { WorkspaceMember } from '@/server/staff-workspace/contracts';
import type { AuthenticationMessages } from '@/features/authentication/messages';
import type { NotificationMessages } from '@/features/notifications/messages';
import type { Locale } from '@/localization/routing';
import en from '../../message-catalogs/en.json';
import sw from '../../message-catalogs/sw.json';

const scenarios = ['submitted', 'failed', 'replayed', 'rate-limited', 'stale', 'uncertain', 'pending', 'pending-viewer-change', 'staff-viewer', 'revoked-viewer', 'mutation-uncertain', 'mutation-pending'] as const;
type Scenario = typeof scenarios[number];
const catalogs = { en, sw };
const admin = { userId: 'fixture-admin', sessionId: 'fixture-admin-session', fullName: 'Asha Mrema', email: 'asha@example.invalid' };
const staff = { userId: 'fixture-acting-staff', sessionId: 'fixture-staff-session', fullName: 'Rehema Mushi', email: 'rehema@example.invalid' };
const changedViewer = { userId: 'fixture-other-admin', sessionId: 'fixture-other-admin-session', fullName: 'Salma Mwinyi', email: 'salma@example.invalid' };
const target = { userId: 'fixture-reset-recipient', fullName: 'Neema Kweka', email: 'neema@example.invalid' };

function createModel(initial: string) {
  const model = {
    scenario: scenarios.includes(initial as Scenario) ? initial as Scenario : 'submitted' as Scenario,
    viewerChanged: false, revision: 4, limited: false, stale: false,
    requests: [] as StaffPasswordResetInput[], requestCount: 0, issuances: 0,
    receipts: new Map<string, { body: string; receipt: StaffPasswordResetReceipt }>(),
    release: null as (() => void) | null, notify: null as (() => void) | null,
    concealPending: null as (() => void) | null, pendingTimer: null as number | null,
  };
  const viewer = () => model.viewerChanged ? changedViewer : model.scenario === 'staff-viewer' ? staff : admin;
  const role = () => !model.viewerChanged && model.scenario === 'staff-viewer' ? 'staff' as const : 'admin' as const;
  const policy = () => {
    const now = Date.now(), isAdmin = role() === 'admin';
    return { state: 'active', policy: isAdmin ? 'admin' : 'staff', reason: null,
      signInId: model.viewerChanged ? '33333333-3333-4333-8333-333333333333' : '11111111-1111-4111-8111-111111111111',
      revision: '22222222-2222-4222-8222-222222222222', serverNow: new Date(now).toISOString(),
      warningAt: new Date(now + (isAdmin ? 29 : 4) * 60_000).toISOString(),
      idleExpiresAt: new Date(now + (isAdmin ? 30 : 5) * 60_000).toISOString(),
      absoluteExpiresAt: new Date(now + 8 * 60 * 60_000).toISOString() };
  };
  const members = (): WorkspaceMember[] => [
    { userId: admin.userId, fullName: admin.fullName, email: admin.email,
      emailVerified: true, role: 'admin', state: 'active', revision: 1, canHandleCaseConversations: false },
    { userId: changedViewer.userId, fullName: changedViewer.fullName, email: changedViewer.email,
      emailVerified: true, role: 'admin', state: 'active', revision: 1, canHandleCaseConversations: false },
    { ...target, emailVerified: true, role: 'staff', state: 'active', revision: model.revision, canHandleCaseConversations: false },
    { userId: 'fixture-revoked-staff', fullName: 'Baraka Mallya', email: 'baraka@example.invalid', emailVerified: true,
      role: 'staff', state: 'revoked', revision: 2, canHandleCaseConversations: false },
    { userId: 'fixture-unverified-staff', fullName: 'Esther Makori', email: 'esther@example.invalid', emailVerified: false,
      role: 'staff', state: 'active', revision: 3, canHandleCaseConversations: false },
  ];
  const json = (value: unknown, status = 200) => Response.json(value, { status,
    headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
  async function fetchFixture(input: RequestInfo | URL, init?: RequestInit) {
    const request = new Request(input instanceof Request ? input : new URL(String(input), window.location.origin), init);
    const url = new URL(request.url);
    if (url.origin !== window.location.origin) throw new Error('Synthetic reset fixture blocks external requests.');
    if (url.pathname.startsWith('/api/staff-workspace/session/')) return json(policy());
    if (url.pathname !== '/api/staff-workspace' || request.method !== 'POST') return json({ code: 'SYNTHETIC_ROUTE_NOT_FOUND' }, 404);
    const payload = await request.json() as { operation: string; input: StaffPasswordResetInput };
    if (model.scenario === 'revoked-viewer') return json({ code: 'WORKSPACE_REQUIRED' }, 403);
    if (payload.operation === 'admission' || payload.operation === 'entry') {
      const sessionPolicy = policy();
      const admission = { viewer: viewer(), membership: { role: role(), state: 'active', revision: 1 }, sessionPolicy,
        capabilities: { caseConversations: false, manageCaseConversations: false, generalSupport: false, manageGeneralSupport: false } };
      return json({ data: payload.operation === 'entry' ? { sessionPolicy, admission } : admission });
    }
    if (role() !== 'admin') return json({ code: 'WORKSPACE_ADMIN_REQUIRED' }, 403);
    if (payload.operation === 'listMembers') {
      const { userId, sessionId } = viewer();
      return json({ data: { viewer: { userId, sessionId }, members: members(), nextAfter: null } });
    }
    if (payload.operation === 'revokeStaff' && model.scenario.startsWith('mutation-')) {
      if (model.scenario === 'mutation-pending') await new Promise<void>((resolve, reject) => {
        const abort = () => { request.signal.removeEventListener('abort', abort); reject(new DOMException('Synthetic request aborted.', 'AbortError')); };
        model.release = () => { request.signal.removeEventListener('abort', abort); model.release = null; model.notify?.(); resolve(); };
        request.signal.addEventListener('abort', abort, { once: true });
        if (request.signal.aborted) abort();
        model.notify?.();
      });
      return json({ code: 'WORKSPACE_UNAVAILABLE' }, 503);
    }
    if (payload.operation !== 'requestStaffPasswordReset') return json({ code: 'SYNTHETIC_ROUTE_NOT_FOUND' }, 404);
    const body = payload.input, actor = viewer();
    model.requestCount++; model.requests.push(body);
    if (model.requests.length > 20) model.requests.shift();
    model.notify?.();
    if (body.viewer.userId !== actor.userId || body.viewer.sessionId !== actor.sessionId) return json({ code: 'SESSION_CHANGED' }, 401);
    if (body.targetUserId !== target.userId || body.expectedEmail !== target.email || body.expectedRevision !== model.revision) {
      return json({ code: 'WORKSPACE_CHANGED' }, 409);
    }
    if (model.scenario === 'rate-limited' && !model.limited) {
      model.limited = true; return json({ code: 'STAFF_PASSWORD_RESET_RATE_LIMITED' }, 429);
    }
    if (model.scenario === 'stale' && !model.stale) {
      model.stale = true; model.revision++; return json({ code: 'WORKSPACE_CHANGED' }, 409);
    }
    const previous = model.receipts.get(body.requestId), serialized = JSON.stringify(body);
    if (previous) return previous.body === serialized
      ? json({ data: { ...previous.receipt, deliveryState: 'replayed' } }) : json({ code: 'REQUEST_KEY_REUSED' }, 409);
    const receipt: StaffPasswordResetReceipt = { viewer: { userId: actor.userId, sessionId: actor.sessionId },
      targetUserId: body.targetUserId, requestId: body.requestId,
      deliveryState: model.scenario === 'failed' ? 'failed' : model.scenario === 'replayed' ? 'replayed' : 'submitted' };
    model.receipts.set(body.requestId, { body: serialized, receipt });
    if (model.scenario !== 'replayed') model.issuances++;
    model.notify?.();
    if (model.scenario === 'uncertain') return json({ code: 'WORKSPACE_UNAVAILABLE' }, 503);
    if (model.scenario === 'pending' || model.scenario === 'pending-viewer-change') await new Promise<void>((resolve, reject) => {
      const abort = () => { request.signal.removeEventListener('abort', abort); reject(new DOMException('Synthetic request aborted.', 'AbortError')); };
      model.release = () => { request.signal.removeEventListener('abort', abort); model.release = null; model.notify?.(); resolve(); };
      request.signal.addEventListener('abort', abort, { once: true });
      if (request.signal.aborted) abort();
      if (model.scenario === 'pending-viewer-change') model.pendingTimer = window.setTimeout(() => {
        model.pendingTimer = null; model.concealPending?.(); model.release?.();
      }, 300);
      model.notify?.();
    });
    return json({ data: receipt });
  }
  function reset(scenario: Scenario) {
    if (model.pendingTimer !== null) { window.clearTimeout(model.pendingTimer); model.pendingTimer = null; }
    model.release?.(); model.scenario = scenario; model.viewerChanged = false; model.revision = 4;
    model.limited = false; model.stale = false; model.requests = []; model.requestCount = 0; model.issuances = 0; model.receipts.clear();
    model.notify?.();
  }
  return {
    fetchFixture, reset,
    status: () => ({ scenario: model.scenario, requestCount: model.requestCount, syntheticIssuances: model.issuances,
      pending: model.release !== null, viewerChanged: model.viewerChanged, requests: [...model.requests] }),
    setNotify(callback: (() => void) | null) { model.notify = callback; },
    setConcealPending(callback: (() => void) | null) { model.concealPending = callback; },
    switchViewer() { model.viewerChanged = true; model.notify?.(); },
    releasePending() { model.release?.(); },
    dispose() {
      if (model.pendingTimer !== null) window.clearTimeout(model.pendingTimer);
      model.notify = null; model.release?.();
    },
  };
}
type Model = ReturnType<typeof createModel>;

/** Test controls stay outside the actual protected frame; all records are fictional. */
function FixtureControls({ fixture, reset }: { fixture: Model; reset: (scenario: Scenario) => void }) {
  const { controller } = useWorkspace();
  const status = fixture.status();
  const [scenario, setScenario] = useState(status.scenario);
  useEffect(() => {
    fixture.setConcealPending(() => {
      controller.conceal(); controller.session.conceal(); fixture.switchViewer();
    });
    return () => { fixture.setConcealPending(null); };
  }, [controller, fixture]);
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); controller.conceal(); controller.session.conceal(); reset(scenario);
  }
  return <details style={{ borderBottom: '1px solid var(--border)', padding: '.75rem', overflowWrap: 'anywhere' }}>
    <summary>Synthetic password reset fixture controls</summary>
    <p>Fictional UI records only. No native authentication, password, email or database operation occurs.</p>
    <form onSubmit={apply} style={{ display: 'flex', flexWrap: 'wrap', gap: '.75rem', alignItems: 'end' }}>
      <label>Fixture scenario<select id="staff-reset-scenario" value={scenario}
        onChange={event => setScenario(event.target.value as Scenario)}>{scenarios.map(value => <option key={value}>{value}</option>)}</select></label>
      <button id="staff-reset-apply" type="submit">Apply scenario</button>
      <button id="staff-reset-release" type="button" disabled={!status.pending}
        onClick={() => fixture.releasePending()}>Release pending response</button>
      <button id="staff-reset-switch-viewer" type="button" onClick={() => {
        controller.conceal(); controller.session.conceal(); fixture.switchViewer();
      }}>Switch viewer and conceal</button>
      <button id="staff-reset-resume" type="button" onClick={() => void controller.refresh()}>Refresh workspace</button>
    </form>
    <output id="staff-reset-status" style={{ display: 'block', marginTop: '.5rem' }}>{JSON.stringify(status)}</output>
  </details>;
}

/** Actual product composition. Only same-origin fixture HTTP responses are substituted. */
export default function StaffPasswordResetFixture({ locale, origin, authenticationMessages, notifications, initialScenario = 'submitted' }: {
  locale: Locale; origin: string; authenticationMessages: AuthenticationMessages;
  notifications: NotificationMessages; initialScenario?: string;
}) {
  const [fixture] = useState(() => createModel(initialScenario));
  const [ready, setReady] = useState(false), [generation, setGeneration] = useState(0);
  const [, render] = useState(0);
  useEffect(() => {
    let current = true;
    const original = window.fetch;
    const intercept: typeof fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), window.location.origin);
      if (url.origin !== window.location.origin) return Promise.reject(new Error('Synthetic fixture blocks external fetch.'));
      return url.pathname.startsWith('/api/') ? fixture.fetchFixture(input, init) : original.call(window, input, init);
    };
    fixture.setNotify(() => render(value => value + 1));
    window.fetch = intercept;
    queueMicrotask(() => { if (current) setReady(true); });
    return () => {
      current = false; fixture.dispose();
      if (window.fetch === intercept) window.fetch = original;
    };
  }, [fixture]);
  const navigation = catalogs[locale].LocaleNavigation, theme = catalogs[locale].ThemeSwitch;
  return <NextIntlClientProvider locale={locale} messages={null} timeZone="UTC"><ThemeProvider>
    <ToastProvider dismissLabel={notifications.dismissLabel} viewportLabel={notifications.viewportLabel}>
      {ready ? <WorkspaceProvider key={generation} locale={locale} origin={origin} labels={workspaceLabels[locale]}>
        <FixtureControls fixture={fixture} reset={scenario => { fixture.reset(scenario); setGeneration(value => value + 1); }} />
        <WorkspaceFrame authenticationMessages={authenticationMessages} navigationLabels={{ home: navigation.home,
          language: navigation.label, toNight: theme.toNight, toDay: theme.toDay }}><AdminMembersPage /></WorkspaceFrame>
      </WorkspaceProvider> : <p>Preparing synthetic password reset fixture.</p>}
    </ToastProvider>
  </ThemeProvider></NextIntlClientProvider>;
}
