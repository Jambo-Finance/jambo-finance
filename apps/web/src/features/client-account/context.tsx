'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import { usePathname } from '@/localization/navigation';
import { isGuidedDocumentPart, type GuidedDocumentPart, type GuidedDocumentSource } from './intake-contracts';
import { routing, type Locale } from '@/localization/routing';
import { isUuidV4 } from '../../lib/route-identifiers';
import { clientCaseIntakePath, clientRequestedFilesPath } from '../tax-filing-cases/client-routes';
import type { AccountSettingsLabels } from '../account-settings/sections';
import type { AuthenticationMessages } from '../authentication/messages';
import { createDashboardClient } from '../client-dashboard/dashboard-client';
import { createClientAccountController, type ClientAccountController } from './controller';
import { createIntakeClient, type IntakeClient } from './intake-client';
import type { ClientAccountLabels, IntakeLabels } from './labels';

type AccountContext = {
  controller: ClientAccountController;
  origin: string;
  locale: Locale;
  labels: ClientAccountLabels;
  settingsLabels: AccountSettingsLabels;
  intakeLabels: IntakeLabels;
  authenticationMessages: AuthenticationMessages;
  navigationLabels: { home: string; language: string; toNight: string; toDay: string };
};
const Context = createContext<AccountContext | null>(null);

export type IntakeFilePickerContext = {
  caseId: string;
  apiPath: string;
  target: { kind: 'w2' | 'support'; owner: 'primary' | 'spouse'; formNumber: number;
    part: GuidedDocumentPart; source?: GuidedDocumentSource };
  caption: string;
  fromChecklist: 'upload' | 'replacement' | null;
  replacesVersionId: string | null;
  step: 'file' | 'confirm';
  accept: string;
  photoOnly: boolean;
  purpose?: 'upload';
  /** Presentation binding only. The caller must re-read this exact native request before using a File. */
  replacementRequestId?: string;
  spouseInvitationId?: string;
  fileRequest?: Readonly<{ requestId: string; slotId: string }>;
};
export type IntakeFilePickerSelection = {
  id: string; binding: string; address: string; expiresAt: number;
  context: IntakeFilePickerContext; file: File | null;
  uploadStarted?: boolean;
};
type IntakeFilePickerPort = {
  choice: IntakeFilePickerSelection | null;
  open(context: IntakeFilePickerContext): string | null;
  clear(id?: string): void;
  updateStep(id: string, step: 'file' | 'confirm'): void;
  claimAutoUpload(id: string): boolean;
  isCurrent(choice: IntakeFilePickerSelection): boolean;
  subscribe(listener: (choice: IntakeFilePickerSelection | null) => void): () => void;
  getChoice(): IntakeFilePickerSelection | null;
};
const FilePickerContext = createContext<IntakeFilePickerPort | null>(null);

function emptyNativeFileList(event: Event) {
  if (event.currentTarget instanceof HTMLInputElement) event.currentTarget.value = '';
}

/** One tab's temporary presentation state; native services still authorize every use. */
export function createIntakeFilePicker(controller: ClientAccountController) {
  const lifetimeMs = 90_000;
  let retained: IntakeFilePickerSelection | null = null;
  let exposed: IntakeFilePickerSelection | null = null;
  let identity: { userId: string; sessionId: string; signInId: string; policy: string } | null = null;
  let host: HTMLSpanElement | null = null;
  let input: HTMLInputElement | null = null;
  let retireInput: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = false;
  let nativeActivity: { id: string; binding: string } | null = null;
  const listeners = new Set<(choice: IntakeFilePickerSelection | null) => void>();

  function replacementContextMatchesAddress(context: IntakeFilePickerContext) {
    const requestId = context.replacementRequestId, source = context.target.source;
    if (typeof window === 'undefined' || requestId === undefined || !isUuidV4(requestId) || !isUuidV4(context.caseId)
      || context.fromChecklist !== 'replacement' || context.purpose !== undefined
      || !context.replacesVersionId || !isUuidV4(context.replacesVersionId)
      || context.target.kind !== 'w2' || context.target.owner !== 'primary'
      || !Number.isSafeInteger(context.target.formNumber) || context.target.formNumber < 1
      || !isGuidedDocumentPart(context.target.part) || source?.type !== 'employer' || source.record !== 'w2'
      || !isUuidV4(source.id) || source.personId !== undefined) return false;
    try {
      const api = new URL(context.apiPath, window.location.href), address = new URL(window.location.href);
      const apiCases = api.searchParams.getAll('caseId'), apiRequests = api.searchParams.getAll('replacementRequestId');
      const pageRequests = address.searchParams.getAll('replacementRequestId');
      return context.apiPath.startsWith('/') && !context.apiPath.startsWith('//') && !context.apiPath.includes('\\')
        && api.origin === address.origin && api.pathname === '/api/account/intake/documents'
        && !api.hash && !api.username && !api.password && !address.hash && !address.username && !address.password
        && apiCases.length === 1 && apiCases[0] === context.caseId
        && apiRequests.length === 1 && apiRequests[0] === requestId
        && [...api.searchParams.keys()].every(key => key === 'caseId' || key === 'replacementRequestId')
        && routing.locales.some(locale => address.pathname === `/${locale}${clientCaseIntakePath(context.caseId)}`)
        && pageRequests.length === 1 && (pageRequests[0] === requestId || pageRequests[0] === 'current')
        && [...address.searchParams.keys()].every(key => key === 'replacementRequestId');
    } catch { return false; }
  }

  function fileRequestMatchesAddress(context: IntakeFilePickerContext) {
    const request = context.fileRequest;
    if (!request || !isUuidV4(request.slotId) || context.replacementRequestId !== undefined
      || context.replacesVersionId !== null || context.fromChecklist !== null || context.target.kind !== 'support'
      || context.target.owner !== 'primary' || context.target.formNumber !== 1 || context.target.part !== 'whole'
      || context.target.source !== undefined) return false;
    const path = clientRequestedFilesPath(context.caseId, request.requestId);
    const api = `/api/account/intake/documents?caseId=${context.caseId}&fileRequestId=${request.requestId}`;
    return path !== null && context.apiPath === api && !window.location.search && !window.location.hash
      && routing.locales.some(locale => window.location.pathname === `/${locale}${path}`);
  }

  function spouseUploadMatchesAddress(context: IntakeFilePickerContext) {
    const { caseId, spouseInvitationId, target } = context;
    if (!spouseInvitationId || !isUuidV4(spouseInvitationId) || !isUuidV4(caseId)
      || context.fileRequest || context.replacementRequestId !== undefined || target.owner !== 'spouse'
      || context.purpose !== 'upload' || context.replacesVersionId !== null || context.accept !== 'application/pdf'
      || target.kind !== 'w2' || target.part !== 'whole' || target.formNumber !== 1 || target.source?.type !== 'employer'
      || !target.source.personId || !isUuidV4(target.source.personId) || !isUuidV4(target.source.id)) return false;
    const path = clientCaseIntakePath(caseId);
    return context.apiPath === `/api/account/intake/documents?caseId=${caseId}&spouseInvitationId=${spouseInvitationId}`
      && window.location.search === '?participant=spouse' && !window.location.hash
      && routing.locales.some(locale => window.location.pathname === `/${locale}${path}`);
  }

  function admitted(context: IntakeFilePickerContext) {
    if (typeof window === 'undefined' || !active || document.visibilityState !== 'visible') return null;
    const account = controller.getSnapshot(), session = controller.session.getSnapshot(), draft = controller.intake.getSnapshot();
    const profile = account.profile, status = session.status;
    if (account.phase !== 'active' || account.reauthenticationKey !== null || account.recoveryFallback || !profile
      || !['ready', 'warning'].includes(session.phase) || !status || !['active', 'warning'].includes(status.state)
      || status.reason !== null || !status.signInId || profile.session.signInId !== status.signInId
      || profile.session.policy !== status.policy) return null;
    // The accepted spouse has a separate question editor, never the primary's draft.
    // The document reader rechecks the named grant and current file slot on return.
    if (context.spouseInvitationId !== undefined) {
      if (!spouseUploadMatchesAddress(context)) return null;
    } else if (context.fileRequest) {
      if (!fileRequestMatchesAddress(context)) return null;
    } else if (context.replacementRequestId !== undefined) {
      if (!replacementContextMatchesAddress(context)) return null;
    } else if (draft.phase !== 'editing' || draft.viewerUserId !== profile.viewer.userId
      || draft.intake?.taxFilingCaseId !== context.caseId) return null;
    return { userId: profile.viewer.userId, sessionId: profile.viewer.sessionId, signInId: status.signInId, policy: status.policy };
  }
  function binding(value: NonNullable<ReturnType<typeof admitted>>, context: IntakeFilePickerContext, address: string) {
    return JSON.stringify([value.userId, value.sessionId, value.signInId, value.policy, context.caseId, context.apiPath, address,
      ...(context.replacementRequestId === undefined ? [] : [context.replacementRequestId]),
      ...(context.fileRequest ? [context.fileRequest.requestId, context.fileRequest.slotId] : [])]);
  }
  function isCurrent(choice: IntakeFilePickerSelection) {
    if (!retained || retained.id !== choice.id || retained.binding !== choice.binding || retained.address !== choice.address
      || retained.expiresAt !== choice.expiresAt || retained.file !== choice.file || retained.context.target !== choice.context.target
      || retained.context.caseId !== choice.context.caseId || retained.context.apiPath !== choice.context.apiPath
      || retained.context.caption !== choice.context.caption || retained.context.fromChecklist !== choice.context.fromChecklist
      || retained.context.replacesVersionId !== choice.context.replacesVersionId || retained.context.accept !== choice.context.accept
      || retained.context.photoOnly !== choice.context.photoOnly || retained.context.purpose !== choice.context.purpose
      || retained.context.replacementRequestId !== choice.context.replacementRequestId
      || retained.context.spouseInvitationId !== choice.context.spouseInvitationId
      || retained.context.fileRequest?.requestId !== choice.context.fileRequest?.requestId
      || retained.context.fileRequest?.slotId !== choice.context.fileRequest?.slotId
      || Date.now() >= choice.expiresAt || typeof window === 'undefined'
      || window.location.href !== choice.address) return false;
    const current = admitted(choice.context);
    return current !== null && binding(current, choice.context, window.location.href) === choice.binding;
  }
  function publish() {
    let next = retained && isCurrent(retained) ? retained : null;
    if (next?.file && nativeActivity?.id === next.id && nativeActivity.binding === next.binding) {
      // Consume before the existing activity path can notify subscribers again.
      // Checking/concealment cannot spend this genuine, request-bound intent.
      nativeActivity = null;
      controller.recordActivity(true);
      next = retained && isCurrent(retained) ? retained : null;
    }
    if (next === exposed) return;
    exposed = next;
    for (const listener of listeners) listener(exposed);
  }
  function clear(id?: string) {
    if (id !== undefined && retained?.id !== id) return;
    retained = null;
    identity = null;
    nativeActivity = null;
    clearTimeout(timer); timer = undefined;
    const retire = retireInput;
    retireInput = null; input = null;
    retire?.();
    publish();
  }
  function reconcile() {
    if (!retained) return;
    const account = controller.getSnapshot(), session = controller.session.getSnapshot(), draft = controller.intake.getSnapshot();
    const profile = account.profile, status = session.status;
    const terminal = ['signing-out', 'logout-unconfirmed', 'signed-out'].includes(account.phase)
      || account.error === 'SESSION_REQUIRED' || account.reauthenticationKey !== null || account.recoveryFallback
      || ['locking', 'lock-unconfirmed', 'locked', 'reauthenticate', 'denied'].includes(session.phase)
      || session.sessionRequired || status?.reason !== null && status?.reason !== undefined;
    const changedIdentity = identity && (profile && (profile.viewer.userId !== identity.userId
      || profile.viewer.sessionId !== identity.sessionId || profile.session.signInId !== identity.signInId
      || profile.session.policy !== identity.policy)
      || status && (status.signInId !== identity.signInId || status.policy !== identity.policy)
      || retained.context.replacementRequestId === undefined && retained.context.fileRequest === undefined
        && retained.context.spouseInvitationId === undefined
        && (draft.viewerUserId !== null && draft.viewerUserId !== identity.userId
        || draft.phase === 'editing' && draft.intake?.taxFilingCaseId !== retained.context.caseId));
    if (terminal || changedIdentity || Date.now() >= retained.expiresAt || window.location.href !== retained.address) {
      clear(retained.id); return;
    }
    publish();
  }
  function open(context: IntakeFilePickerContext) {
    reconcile();
    const current = admitted(context);
    if (!current || !host?.isConnected || !context.caseId || !context.apiPath.startsWith('/')
      || context.apiPath.startsWith('//') || context.apiPath.includes('\\')) return null;
    const currentHost = host;
    const api = new URL(context.apiPath, window.location.href);
    if (api.origin !== window.location.origin || api.hash || api.username || api.password
      || context.spouseInvitationId === undefined && api.searchParams.has('spouseInvitationId')
      || context.replacementRequestId === undefined && api.searchParams.has('replacementRequestId')
      || context.fileRequest === undefined && api.searchParams.has('fileRequestId')) return null;
    const frozenContext: IntakeFilePickerContext = Object.freeze({ ...context,
      ...(context.fileRequest ? { fileRequest: Object.freeze({ ...context.fileRequest }) } : {}),
      target: Object.freeze({ ...context.target, ...(context.target.source ? { source: Object.freeze({ ...context.target.source }) } : {}) }) });
    const address = window.location.href, id = crypto.randomUUID();
    // A fresh tap can replace an earlier chooser that returned without a file or cancel event.
    clear();
    identity = current;
    retained = Object.freeze({ id, binding: binding(current, frozenContext, address), address,
      expiresAt: Date.now() + lifetimeMs, context: frozenContext, file: null });
    timer = setTimeout(() => clear(id), lifetimeMs);
    // A distinct native node makes a chooser's eventual events request-specific.
    const element = document.createElement('input');
    element.type = 'file'; element.hidden = true;
    element.accept = frozenContext.accept;
    element.setAttribute('data-intake-native-file-picker', '');
    element.setAttribute('aria-label', currentHost.getAttribute('aria-label') ?? '');
    element.value = '';
    const changed = (event: Event) => receive(element, id, event.isTrusted);
    const cancelled = () => {
      element.value = '';
      if (element === input && retained?.id === id) clear(id);
    };
    element.addEventListener('change', changed, { once: true });
    element.addEventListener('cancel', cancelled, { once: true });
    input = element;
    retireInput = () => {
      element.value = '';
      element.removeEventListener('change', changed);
      element.removeEventListener('cancel', cancelled);
      // An expired native dialog may still deliver a FileList to its old node.
      // This detached node can empty that list, but can never update the store.
      element.addEventListener('change', emptyNativeFileList, { once: true });
      element.remove();
    };
    currentHost.append(element);
    publish();
    if (element !== input || retained?.id !== id || !currentHost.isConnected) return null;
    // Keep this synchronous: only the originating user gesture opens the native picker.
    try { element.click(); } catch { clear(id); return null; }
    return id;
  }
  function receive(element: HTMLInputElement, id: string, trusted: boolean) {
    const files = element.files, file = files?.length === 1 ? files[0] : null;
    element.value = '';
    if (element !== input || retained?.id !== id) return;
    reconcile();
    if (element !== input || retained?.id !== id) return;
    if (!file) { clear(id); return; }
    retained = Object.freeze({ ...retained, file });
    nativeActivity = trusted ? { id, binding: retained.binding } : null;
    // Native change can precede focus/visibility handling. Conceal through the
    // existing coalesced admission boundary before exposing any returned File.
    if (document.visibilityState === 'visible' && controller.getSnapshot().phase === 'active') {
      try { void controller.refreshAccess().catch(() => clear(id)); }
      catch { clear(id); return; }
    }
    publish();
  }

  function updateStep(id: string, step: 'file' | 'confirm') {
    reconcile();
    if (!retained || retained.id !== id || !['file', 'confirm'].includes(step)) return;
    retained = Object.freeze({ ...retained, context: Object.freeze({ ...retained.context, step }) });
    publish();
  }
  function claimAutoUpload(id: string) {
    const choice = retained;
    if (!choice || choice.id !== id || choice.context.purpose !== 'upload' || !choice.file
      || choice.uploadStarted || !isCurrent(choice)) return false;
    // Claim before notifying consumers so reentrant listeners cannot claim twice.
    retained = Object.freeze({ ...choice, uploadStarted: true });
    publish();
    return true;
  }
  function attachHost(element: HTMLSpanElement | null) {
    if (host !== element) clear();
    host = element;
  }
  function start() {
    active = true;
    const stopAccount = controller.subscribe(reconcile), stopSession = controller.session.subscribe(reconcile), stopIntake = controller.intake.subscribe(reconcile);
    const leave = () => clear();
    window.addEventListener('pagehide', leave);
    window.addEventListener('popstate', leave);
    window.addEventListener('hashchange', reconcile);
    document.addEventListener('visibilitychange', reconcile);
    return () => {
      active = false;
      stopAccount(); stopSession(); stopIntake();
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('popstate', leave);
      window.removeEventListener('hashchange', reconcile);
      document.removeEventListener('visibilitychange', reconcile);
      clear();
    };
  }
  const subscribe = (listener: (choice: IntakeFilePickerSelection | null) => void) => {
    listeners.add(listener); return () => { listeners.delete(listener); };
  };
  return { open, clear, updateStep, claimAutoUpload, isCurrent, subscribe, getChoice: () => exposed, getServerSnapshot: () => null,
    subscribeStore: (listener: () => void) => subscribe(() => listener()), attachHost, reconcile, start };
}

export function useIntakeFilePicker() { return useContext(FilePickerContext); }

export function ClientAccountProvider({ children, intake, ...options }: Omit<AccountContext, 'controller'> & {
  children: ReactNode;
  intake?: IntakeClient;
}) {
  const [controller] = useState(() => createClientAccountController({ origin: options.origin, dashboard: createDashboardClient(),
    intake: intake ?? createIntakeClient('/api/account/intake', { allowGuidedAnswers: true }) }));
  const [picker] = useState(() => createIntakeFilePicker(controller));
  const attachPickerHost = useCallback((element: HTMLSpanElement | null) => { picker.attachHost(element); }, [picker]);
  const choice = useSyncExternalStore(picker.subscribeStore, picker.getChoice, picker.getServerSnapshot);
  const pathname = usePathname(), search = useSearchParams().toString();
  useEffect(() => picker.start(), [picker]);
  useEffect(() => { picker.reconcile(); }, [picker, pathname, search]);
  const port = useMemo<IntakeFilePickerPort>(() => ({ choice, open: picker.open, clear: picker.clear,
    updateStep: picker.updateStep, claimAutoUpload: picker.claimAutoUpload, isCurrent: picker.isCurrent,
    subscribe: picker.subscribe, getChoice: picker.getChoice }), [choice, picker]);
  useEffect(() => () => {
    // Conceal rather than permanently disposing a retained Strict Mode instance.
    // Browser listeners belong to the session panel and are removed by it.
    controller.conceal(); controller.session.conceal();
  }, [controller]);
  return <Context value={{ ...options, controller }}><FilePickerContext value={port}>
    <span hidden ref={attachPickerHost} aria-label={options.intakeLabels.Documents.file} />
    {children}
  </FilePickerContext></Context>;
}

export function useClientAccount() {
  const value = useContext(Context);
  if (!value) throw new Error('Client account content requires its provider.');
  const state = useSyncExternalStore(value.controller.subscribe, value.controller.getSnapshot, value.controller.getServerSnapshot);
  return { ...value, state };
}
