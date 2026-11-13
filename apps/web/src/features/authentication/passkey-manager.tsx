'use client';

import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { Button } from '@/components/controls/button';
import { TextField } from '@/components/controls/text-field';
import { Skeleton } from '@/components/feedback/skeleton';
import type { Locale } from '@/localization/routing';
import type { AccountSettingsLabels } from '../account-settings/sections';
import { createPasskeyManagementClient } from './passkey-management-client';
import { maximumPasskeyNameLength, type PasskeyManagementViewer, type SavedPasskey } from './passkey-management-contract';
import { createPasskeyManagerController } from './passkey-manager-controller';

type Labels = AccountSettingsLabels['security']['passkeyManager'];
type Props = {
  expectedViewer: PasskeyManagementViewer;
  locale: Locale;
  labels: Labels;
  refreshKey?: number;
  onChanged(): Promise<boolean>;
  onAccessDenied?(): void | Promise<void>;
  onReauthenticate(): void;
};
type Editor = { id: string; mode: 'rename' | 'remove' };

/** A new displayed account/session receives a new local controller and no old edit. */
export function PasskeyManager(props: Props) {
  return <BoundPasskeyManager key={JSON.stringify([props.expectedViewer.userId, props.expectedViewer.sessionId])} {...props} />;
}

function BoundPasskeyManager({ expectedViewer, locale, labels, refreshKey = 0, onChanged, onAccessDenied, onReauthenticate }: Props) {
  const { userId, sessionId } = expectedViewer;
  const controller = useMemo(() => createPasskeyManagerController({
    viewer: { userId, sessionId }, client: createPasskeyManagementClient(), onChanged, onAccessDenied,
  }), [userId, sessionId, onChanged, onAccessDenied]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [nameError, setNameError] = useState(false);
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const cancelRemoval = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const previousEditor = useRef<Editor | null>(null);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    let current = true;
    // Let cleanup cancel a replayed mount before it sends a request.
    queueMicrotask(() => { if (current) void controller.refresh(); });
    return () => { current = false; mounted.current = false; controller.conceal(); };
  }, [controller, refreshKey]);

  useEffect(() => {
    if (editor?.mode === 'rename') nameInput.current?.focus();
    else if (editor?.mode === 'remove') cancelRemoval.current?.focus();
    else if (previousEditor.current) {
      if (trigger.current?.isConnected) trigger.current.focus();
      else heading.current?.focus();
    }
    previousEditor.current = editor;
  }, [editor]);

  const selected = editor ? state.passkeys.find(key => key.id === editor.id) : undefined;
  const loading = state.phase === 'loading' || state.phase === 'idle';
  const canEdit = state.phase === 'ready' && !state.busy && !state.uncertain;
  const formatter = useMemo(() => new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en', { dateStyle: 'medium' }), [locale]);
  const keyName = (key: SavedPasskey) => key.name?.trim() || labels.unnamed;
  const error = state.phase === 'reauthenticate' ? labels.freshSignIn : state.uncertain ? labels.uncertain
    : state.error === 'PASSKEY_NOT_FOUND' ? labels.notFound : state.error === 'RATE_LIMITED' ? labels.rateLimited : labels.unavailable;

  function openEditor(key: SavedPasskey, mode: Editor['mode'], button: HTMLButtonElement) {
    trigger.current = button; setNameError(false); setEditor({ id: key.id, mode });
  }
  function cancel() { if (!state.busy) { setEditor(null); setNameError(false); } }
  async function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || !canEdit) return;
    const name = String(new FormData(event.currentTarget).get('savedPasskeyName') ?? '').trim();
    if (!name || name.length > maximumPasskeyNameLength || /\p{Cc}/u.test(name)) { setNameError(true); return; }
    const confirmed = await controller.rename(selected.id, name);
    if (mounted.current && confirmed) setEditor(null);
  }
  async function remove() {
    if (!selected || !canEdit) return;
    const confirmed = await controller.remove(selected.id);
    if (mounted.current && confirmed) setEditor(null);
  }
  async function refresh() {
    setEditor(null); setNameError(false);
    await controller.refresh();
  }

  return <div className='passkey-manager' data-account-settings-pending={loading || undefined} aria-labelledby={titleId} aria-busy={loading || state.busy}>
    <div className='passkey-manager-heading'>
      <div><h4 id={titleId} ref={heading} tabIndex={-1}>{labels.title}</h4><p>{labels.hint}</p></div>
      {state.phase !== 'reauthenticate' && <Button variant='secondary' disabled={loading || state.busy}
        onClick={() => void refresh()}>{labels.refresh}</Button>}
    </div>
    {loading && <p role='status' className='sr-only'>{labels.loading}</p>}
    {state.notice && <p className='account-positive' role='status'>{state.notice === 'renamed' ? labels.renamed : labels.removed}</p>}
    {state.error && <p role={state.phase === 'reauthenticate' ? 'status' : 'alert'}>{error}</p>}
    {state.phase === 'reauthenticate' && <Button onClick={onReauthenticate}>{labels.signIn}</Button>}
    {state.phase === 'ready' && state.passkeys.length === 0 && <p role='status'>{labels.empty}</p>}
    {loading && state.passkeys.length === 0 && <div className='passkey-list' aria-hidden='true'>
      <div className='passkey-list-item passkey-list-summary'>
        <div className='grid gap-2'><Skeleton className='h-4 w-32' /><Skeleton className='h-4 w-40' /></div>
        <Skeleton className='h-11 w-36 rounded-lg' />
      </div>
    </div>}
    {state.passkeys.length > 0 && <ul className='passkey-list'>
      {state.passkeys.map(key => <li key={key.id} className='passkey-list-item'>
        <div className='passkey-list-summary'>
          <div><h5>{keyName(key)}</h5><p>{key.createdAt ? <>{labels.addedOn}{' '}
            <time dateTime={key.createdAt}>{formatter.format(new Date(key.createdAt))}</time></> : labels.dateUnavailable}</p></div>
          <div className='account-settings-actions'>
            <Button variant='secondary' disabled={!canEdit} aria-expanded={editor?.id === key.id && editor.mode === 'rename'}
              aria-controls={editor?.id === key.id ? titleId + '-editor-' + key.id : undefined}
              onClick={event => openEditor(key, 'rename', event.currentTarget)}>{labels.rename}</Button>
            <Button variant='secondary' disabled={!canEdit} aria-expanded={editor?.id === key.id && editor.mode === 'remove'}
              aria-controls={editor?.id === key.id ? titleId + '-editor-' + key.id : undefined}
              onClick={event => openEditor(key, 'remove', event.currentTarget)}>{labels.remove}</Button>
          </div>
        </div>
        {editor?.id === key.id && editor.mode === 'rename' && <form id={titleId + '-editor-' + key.id} className='passkey-edit' onSubmit={event => void rename(event)}>
          <TextField ref={nameInput} name='savedPasskeyName' label={labels.nameLabel} hint={labels.nameHint}
            defaultValue={key.name ?? ''} maxLength={maximumPasskeyNameLength} required autoComplete='off'
            disabled={state.busy} onChange={() => setNameError(false)} error={nameError ? labels.nameError : undefined} />
          <div className='account-settings-actions'>
            <Button type='submit' disabled={!canEdit}>{state.busy ? labels.saving : labels.save}</Button>
            <Button variant='secondary' disabled={state.busy} onClick={cancel}>{labels.cancel}</Button>
          </div>
        </form>}
        {editor?.id === key.id && editor.mode === 'remove' && <div id={titleId + '-editor-' + key.id} className='passkey-edit passkey-removal-confirmation'>
          <h6>{labels.removeTitle}</h6><p>{labels.removeWarning}</p>
          <div className='account-settings-actions'>
            <Button variant='secondary' ref={cancelRemoval} disabled={state.busy} onClick={cancel}>{labels.cancel}</Button>
            <Button disabled={!canEdit} onClick={() => void remove()}>{state.busy ? labels.removing : labels.remove}</Button>
          </div>
        </div>}
      </li>)}
    </ul>}
    {state.nextCursor && <Button variant='secondary' disabled={state.busy || state.phase !== 'ready'}
      onClick={() => void controller.loadMore()}>{labels.loadMore}</Button>}
  </div>;
}
