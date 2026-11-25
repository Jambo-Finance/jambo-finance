'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/controls/button';
import { useWorkspace } from './context';
import { createWorkspaceClient, WorkspaceRequestError } from './http-client';

const workerScope = '/staff-notifications/';
const workerScript = `${workerScope}push-worker.js`;
const notificationsClient = createWorkspaceClient('/api/staff-workspace/desktop-notifications');

type Ready = {
  state: 'ready';
  registration: ServiceWorkerRegistration;
  applicationServerKey: Uint8Array<ArrayBuffer> | null;
  subscription: PushSubscription | null;
  enabled: boolean;
};
type Settings = Ready | { state: 'loading' | 'unsupported' | 'unavailable' | 'error' };
type Receipt = {
  viewerUserId: string;
  viewerSessionId: string;
  publicKey: string | null;
  enabled: boolean;
  queued?: boolean;
};
type Action = 'enable' | 'disable' | 'test';

function decodePublicKey(key: string) {
  if (!/^[A-Za-z0-9_-]{87}$/.test(key)) throw new Error('Invalid notification key.');
  const bytes = Uint8Array.from(atob(`${key.replaceAll('-', '+').replaceAll('_', '/')}=`), value => value.charCodeAt(0));
  if (bytes.byteLength !== 65 || bytes[0] !== 4) throw new Error('Invalid notification key.');
  return bytes;
}

async function waitForActivation(registration: ServiceWorkerRegistration, signal: AbortSignal) {
  if (registration.active?.state === 'activated') return;
  const worker = registration.installing ?? registration.waiting ?? registration.active;
  if (!worker) throw new Error('Notification worker is missing.');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      worker.removeEventListener('statechange', check);
      deadline.removeEventListener('abort', check);
    };
    const check = () => {
      if (deadline.aborted || worker.state === 'redundant') {
        cleanup();
        reject(new Error('Notification worker could not activate.'));
      } else if (worker.state === 'activated') {
        cleanup();
        resolve();
      }
    };
    worker.addEventListener('statechange', check);
    deadline.addEventListener('abort', check, { once: true });
    check();
  });
}

export function WorkspaceDesktopNotifications({ viewerUserId, viewerSessionId, epoch }: {
  viewerUserId: string; viewerSessionId: string; epoch: number;
}) {
  const { controller, labels, locale } = useWorkspace();
  const copy = labels.desktopNotifications;
  const [settings, setSettings] = useState<Settings>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [permission, setPermission] = useState<NotificationPermission>('default');
  const [pending, setPending] = useState<Action | null>(null);
  const [notice, setNotice] = useState<'actionError' | 'deviceLimit' | 'queued' | 'subscriptionChanged' | 'testRateLimited' | null>(null);
  const mutation = useRef<AbortController | null>(null);
  const testRequest = useRef<{ endpoint: string; id: string } | null>(null);

  const isCurrent = useCallback((signal: AbortSignal) => {
    const state = controller.getSnapshot();
    return !signal.aborted && document.visibilityState === 'visible' && state.phase === 'active' && state.epoch === epoch
      && state.admission?.viewer.userId === viewerUserId && state.admission.viewer.sessionId === viewerSessionId
      && state.admission.capabilities.generalSupport;
  }, [controller, epoch, viewerSessionId, viewerUserId]);

  const request = useCallback(async (operation: 'status' | Action, input: object, signal: AbortSignal) => {
    const receipt = await notificationsClient.request<Receipt>(operation,
      { expectedViewerUserId: viewerUserId, expectedViewerSessionId: viewerSessionId, ...input }, signal, locale, 4096);
    if (!isCurrent(signal)) throw new Error('Staff admission changed.');
    if (receipt?.viewerUserId !== viewerUserId || receipt.viewerSessionId !== viewerSessionId) {
      controller.denied();
      throw new Error('Staff admission changed.');
    }
    if (typeof receipt.enabled !== 'boolean' || !(receipt.publicKey === null || typeof receipt.publicKey === 'string')) {
      throw new Error('Invalid desktop notification receipt.');
    }
    return receipt;
  }, [controller, isCurrent, locale, viewerSessionId, viewerUserId]);

  const handleAccessError = useCallback((error: unknown) => {
    if (error instanceof WorkspaceRequestError && error.status === 401) { void controller.recheckSession(); return true; }
    if (error instanceof WorkspaceRequestError && error.status === 403) { controller.denied(); return true; }
    return false;
  }, [controller]);

  useEffect(() => {
    const abort = new AbortController();
    async function prepare() {
      if (!window.isSecureContext || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
        setSettings({ state: 'unsupported' });
        return;
      }
      setPermission(Notification.permission);
      const scope = new URL(workerScope, location.origin).href;
      try {
        let registration = await navigator.serviceWorker.getRegistration(scope);
        if (registration?.scope !== scope) registration = undefined;
        const subscription = await registration?.pushManager.getSubscription() ?? null;
        if (!isCurrent(abort.signal)) return;
        const status = await request('status', subscription ? { endpoint: subscription.endpoint } : {}, abort.signal);
        if (!status.publicKey) {
          setSettings(status.enabled && registration && subscription
            ? { state: 'ready', registration, applicationServerKey: null, subscription, enabled: true }
            : { state: 'unavailable' });
          return;
        }
        const applicationServerKey = decodePublicKey(status.publicKey);
        // Prepare without prompting so push subscription can start directly in the Enable click.
        registration ??= await navigator.serviceWorker.register(workerScript, { scope: workerScope });
        await waitForActivation(registration, abort.signal);
        if (isCurrent(abort.signal)) setSettings({ state: 'ready', registration, applicationServerKey, subscription, enabled: status.enabled });
      } catch (error) {
        if (isCurrent(abort.signal) && !handleAccessError(error)) setSettings({ state: 'error' });
      }
    }
    queueMicrotask(() => { if (isCurrent(abort.signal)) void prepare(); });
    return () => {
      abort.abort();
      mutation.current?.abort();
      mutation.current = null;
    };
  }, [attempt, handleAccessError, isCurrent, request]);

  async function act(action: Action) {
    if (settings.state !== 'ready' || mutation.current) return;
    const abort = new AbortController();
    if (!isCurrent(abort.signal)) return;
    mutation.current = abort;
    setPending(action);
    setNotice(null);
    try {
      let subscription = settings.subscription;
      if (action === 'enable') {
        const applicationServerKey = settings.applicationServerKey;
        if (!applicationServerKey) return;
        const previousKey = subscription?.options.applicationServerKey;
        if (subscription && previousKey && (previousKey.byteLength !== applicationServerKey.byteLength
          || !new Uint8Array(previousKey).every((byte, index) => byte === applicationServerKey[index]))) {
          await subscription.unsubscribe();
          if (!isCurrent(abort.signal)) return;
        }
        subscription = await settings.registration.pushManager.subscribe({
          userVisibleOnly: true, applicationServerKey,
        });
        if (!isCurrent(abort.signal)) return;
        const keys = subscription.toJSON().keys;
        if (!keys?.p256dh || !keys.auth) throw new Error('Notification keys are missing.');
        const receipt = await request(action, { subscription: { endpoint: subscription.endpoint, keys: {
          p256dh: keys.p256dh, auth: keys.auth,
        } } }, abort.signal);
        if (!receipt.enabled) throw new Error('Desktop notifications were not enabled.');
        setSettings({ ...settings, subscription, enabled: true });
      } else {
        if (!subscription) throw new Error('Notification subscription is missing.');
        const endpoint = subscription.endpoint;
        if (action === 'disable') {
          const receipt = await request(action, { endpoint }, abort.signal);
          if (receipt.enabled) throw new Error('Desktop notifications were not disabled.');
          testRequest.current = null;
          setSettings(settings.applicationServerKey ? { ...settings, subscription: null, enabled: false } : { state: 'unavailable' });
          // The server has stopped delivery. Leave the browser's site permission under its own controls.
          await subscription.unsubscribe().catch(() => {});
        } else {
          if (testRequest.current?.endpoint !== endpoint) testRequest.current = { endpoint, id: crypto.randomUUID() };
          const receipt = await request(action, { endpoint, requestId: testRequest.current.id }, abort.signal);
          if (receipt.queued !== true) {
            if (!receipt.enabled) setSettings({ ...settings, enabled: false });
            throw new Error('Test delivery was not queued.');
          }
          testRequest.current = null;
          setNotice('queued');
        }
      }
    } catch (error) {
      if (!isCurrent(abort.signal) || handleAccessError(error)) return;
      if (action === 'enable' && error instanceof WorkspaceRequestError && error.code === 'STAFF_PUSH_DEVICE_LIMIT') {
        setNotice('deviceLimit');
      } else if (action === 'test' && error instanceof WorkspaceRequestError && error.code === 'STAFF_PUSH_TEST_RATE_LIMIT') {
        testRequest.current = null;
        setNotice('testRateLimited');
      } else if (action === 'test' && error instanceof WorkspaceRequestError && error.code === 'STAFF_PUSH_SUBSCRIPTION_CHANGED') {
        testRequest.current = null;
        setSettings({ ...settings, enabled: false });
        setNotice('subscriptionChanged');
      } else setNotice('actionError');
    } finally {
      if (mutation.current === abort) {
        mutation.current = null;
        if (isCurrent(abort.signal)) {
          setPermission(Notification.permission);
          setPending(null);
        }
      }
    }
  }

  const status = settings.state === 'ready'
    ? !settings.applicationServerKey ? copy.unavailable : permission === 'denied' ? copy.blocked : settings.enabled ? copy.on : copy.off
    : copy[settings.state];
  return <section id='desktop-notifications' className='account-settings-section' aria-labelledby='desktop-notifications-title'>
    <h2 id='desktop-notifications-title'>{copy.title}</h2>
    <p className='account-settings-note'>{copy.description}</p>
    <p role='status' className='account-settings-note'>{pending ? copy[pending === 'test' ? 'sendingTest' : 'saving'] : status}</p>
    {notice && <p role={notice === 'queued' ? 'status' : 'alert'} className='account-settings-note'>{copy[notice]}</p>}
    {settings.state === 'ready' && <div className='workspace-actions'>
      {settings.enabled ? <>
        <Button variant='secondary' disabled={pending !== null || permission === 'denied' || !settings.applicationServerKey} onClick={() => void act('test')}>{copy.test}</Button>
        <Button variant='secondary' disabled={pending !== null} onClick={() => void act('disable')}>{copy.disable}</Button>
      </> : permission !== 'denied' &&
        <Button variant='secondary' disabled={pending !== null} onClick={() => void act('enable')}>{copy.enable}</Button>}
    </div>}
    {settings.state === 'error' && <div className='workspace-actions'>
      <Button variant='secondary' onClick={() => { setSettings({ state: 'loading' }); setAttempt(value => value + 1); }}>{labels.common.retry}</Button>
    </div>}
  </section>;
}
