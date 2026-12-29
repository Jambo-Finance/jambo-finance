'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { Camera, ChevronLeft, ChevronRight, Files, FileText, X } from 'lucide-react';
import { Popover } from 'radix-ui';
import { z } from 'zod';
import { Button } from '@/components/controls/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle, type DialogFocusReturn } from '@/components/controls/dialog';
import { TextField } from '@/components/controls/text-field';
import type { GuidedDocumentPart, GuidedDocumentSource, GuidedIntakeAnswers, IntakeAnswers, IntakeDocumentSafety, IntakeDocumentSnapshot, IntakeRecord, IntakeUploadReceiptResult } from '@/features/client-account/intake-contracts';
import { guidedIntakeMaximumReceipts, hasCompleteGuidedW2Parts, nextGuidedW2Part, isGuidedDocumentReceipts, isIntakeDocumentSafety, orderSubmittedFiles } from '@/features/client-account/intake-contracts';
import type { ClientW2Selection } from '../tax-filing-cases/client-routes';
import { getGuidedDocumentRequirements } from '@/features/client-account/intake-review-model';
import { IntakeDisclosure, IntakeDisclosureAction, IntakeDisclosureGroup } from '@/features/client-account/intake-disclosures';
import type { Locale } from '@/localization/routing';
import { intakeLabels } from './labels';
import { useIntakeFilePicker, type IntakeFilePickerSelection } from './context';
import { fetchIntakeDocumentPreview, IntakeRequestError, isIntakeUploadReceiptResult, practiceFileStatusDelay,
  readPracticeFileStatus, type IntakeFileRequestPreviewScope } from './intake-client';
import { PracticeW2PhotoPreview } from './practice-w-2-preview';
import { DocumentCamera, type DocumentPageCorners } from './document-camera';
import { W2PhoneHandoff } from './w2-phone-handoff';

type Person = 'primary' | 'spouse';
type Kind = 'w2' | 'support';
type FormNumber = number;
type Part = GuidedDocumentPart;
type SampleFormat = 'image' | 'pdf';
type Step = 'review' | 'add' | 'document' | 'owner' | 'form' | 'part' | 'caption' | 'file' | 'camera' | 'confirm';
type DocumentSource = GuidedDocumentSource;
type FileTarget = { kind: Kind; owner: Person; formNumber: FormNumber; part: Part; source?: DocumentSource };
type Employer = NonNullable<GuidedIntakeAnswers['employers']>[number];
type Business = NonNullable<GuidedIntakeAnswers['businesses']>[number];
type Form1099 = NonNullable<GuidedIntakeAnswers['forms1099']>[number];
type ChecklistGroup = { key: string; kind: Kind; owner: Person; formNumber: FormNumber;
  source?: DocumentSource; requested?: boolean; files: (Item | FailedUpload)[] };
export type Printed1099File = Readonly<{ source: DocumentSource; versionId: string }>;
type Receipt = { versionId: string; documentId?: string; sha256?: string; sizeBytes?: number };
type Item = FileTarget & { uploadedBy: Person; versionId: string; caption: string | null; contentType: string; receipt: Receipt };
type FailedUpload = FileTarget & { requestId: string; contentType: string };
type MissingRequired = 'primary-w2' | 'spouse-page-1';
type Walkthrough = {
  caseId: string;
  target?: FileTarget;
  missingRequired?: MissingRequired[];
  idApproved: boolean;
  currentVersionId: string | null;
  status: 'collecting' | 'correction-requested' | 'replacement-received' | 'approved' | 'handed-off';
  versions: { versionId: string; safety: 'pending' | 'simulated-safe' }[];
  correction: { id: string; versionId: string; reason: 'clearer-page' } | null;
  approvedVersionId: string | null;
  handoff: { id: string; caseId: string; versionId: string } | null;
};
type WalkthroughAccess = { apiPath: string; caseId: string };
type SpouseFileAccess = Readonly<{ invitationId: string; personId: string; userId: string; employerId: string }>;
type Snapshot = { actor: Person; onBehalfAllowed: boolean; items: Item[]; safety?: readonly IntakeDocumentSafety[]; failedUpload: FailedUpload | null; walkthrough?: Walkthrough; receiptAcknowledgement?: IntakeUploadReceiptResult; receiptAcknowledgements?: IntakeUploadReceiptResult[] };
type SelectionSource = 'file' | 'camera' | 'sample';
type Selection = { file: File; requestId: string; url: string; source: SelectionSource; corners?: DocumentPageCorners };
type CameraPermissionReturn = {
  binding: string;
  address: string;
  selection: ClientW2Selection;
  granted: Promise<boolean>;
  clear: () => void;
};

// The account boundary unmounts private components on a foreground check.
// This one tab may remember which button the user pressed, never image bytes,
// a camera stream, or permission to see the case again.
let interruptedCamera: CameraPermissionReturn | undefined;
export function cameraPermissionReturn(binding: string) {
  return interruptedCamera?.binding === binding && interruptedCamera.address === window.location.href
    ? interruptedCamera : undefined;
}

function rememberCameraPermission(binding: string, selection: ClientW2Selection, granted: Promise<boolean>) {
  interruptedCamera?.clear();
  const lifetime = new AbortController();
  const clear = () => {
    if (interruptedCamera === entry) interruptedCamera = undefined;
    lifetime.abort();
    window.clearTimeout(timeout);
  };
  const entry = { binding, selection, granted, address: window.location.href, clear };
  const timeout = window.setTimeout(clear, 90_000);
  interruptedCamera = entry;
  for (const event of ['pagehide', 'popstate', 'pointerdown', 'keydown']) {
    window.addEventListener(event, clear, { capture: true, signal: lifetime.signal });
  }
}
type Operation =
  | { operation: 'switch-actor'; actor: Person }
  | { operation: 'set-on-behalf'; allowed: boolean }
  | { operation: 'reset' }
  | { operation: 'retry-upload'; requestId: string }
  | (FileTarget & { operation: 'upload'; caption: string | null; requestId: string; failOnce?: true;
      replacesVersionId?: string; contentType: string; sizeBytes: number; sha256: string; fileData: string });
type FixtureError = 'filesChanged' | 'loadError' | 'denied' | 'retry' | 'sampleError';
type DirectUploadState = { requestId: string; target: FileTarget; state: 'uploading' | 'unconfirmed' };
type PostOutcome = 'received' | 'pending' | 'denied' | 'changed' | 'unconfirmed' | 'interrupted' | 'busy';
type ValidationError = 'document' | 'owner' | 'form' | 'part' | 'caption' | 'file' | 'badFile' | 'badPhoto';

const people: Person[] = ['primary', 'spouse'];
const formNumbers = [1, 2] as const;
const parts = ['whole', 'page-1', 'page-2'] as const;
const photoTypes: ('image/jpeg' | 'image/png')[] = ['image/jpeg', 'image/png'];
const acceptedTypes: ('application/pdf' | typeof photoTypes[number])[] = ['application/pdf', ...photoTypes];
const maxFileBytes = 256 * 1024;
const validationSchemas = {
  document: z.enum(['w2', 'support']),
  owner: z.enum(['primary', 'spouse']),
  form: z.union([z.literal(1), z.literal(2)]),
  part: z.enum(parts),
  caption: z.string().trim().min(1).max(120),
  file: z.file().min(1).max(maxFileBytes).mime(acceptedTypes),
  photo: z.file().min(1).max(maxFileBytes).mime(photoTypes),
};
const validationId = 'practice-joint-validation';
const addPanelId = 'practice-joint-add-panel';
const missingDocumentsId = 'practice-joint-missing-documents';
const missingRequiredSchema = z.array(z.enum(['primary-w2', 'spouse-page-1'])).min(1);

const photoTips = [
  { key: 'w2', src: '/practice-joint-photos/find-w2.jpg' },
  { key: 'pages', src: '/practice-joint-photos/pages.jpg' },
  { key: 'quality', src: '/practice-joint-photos/clear-photo.jpg' },
] as const;
type Labels = (typeof intakeLabels)[Locale]['Documents'];

function formLabel(labels: Labels, kind: Kind, formNumber: FormNumber) {
  if (kind === 'support') return labels.kinds.support;
  if (formNumber === 1) return labels.firstForm;
  return formNumber === 2 ? labels.secondForm : labels.formNumber.replace('{number}', String(formNumber));
}

function partLabel(labels: Labels, part: Part) {
  return part === 'whole' ? labels.whole : labels.pageNumber.replace('{number}', part.slice(5));
}

function w2FileLabel(labels: Labels, part: Part, contentType?: string) {
  return part === 'whole' && (!contentType || contentType === 'application/pdf') ? labels.firstFile
    : partLabel(labels, part === 'whole' ? 'page-1' : part);
}

const phoneInput = '(pointer: coarse) and (hover: none) and (max-width: 48rem), '
  + '(pointer: coarse) and (hover: none) and (orientation: landscape) and (max-height: 32rem)';
function subscribeToPhoneInput(listener: () => void) {
  const query = window.matchMedia(phoneInput);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}
function hasPhoneInput() { return window.matchMedia(phoneInput).matches; }
function serverPhoneInput() { return false; }

function samplePdf(title: string, owner: string, pageNames: readonly string[]) {
  const encoder = new TextEncoder();
  const literal = (text: string) => `(${text.replace(/[()\\]/g, '\\$&')})`;
  const stream = (page: string) => {
    const content = `BT /F1 18 Tf 32 148 Td ${literal(title)} Tj 0 -36 Td ${literal(owner)} Tj 0 -36 Td ${literal(page)} Tj ET`;
    return `<< /Length ${encoder.encode(content).length} >>\nstream\n${content}\nendstream`;
  };
  const page = (content: number) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 200] /Resources << /Font << /F1 5 0 R >> >> /Contents ${content} 0 R >>`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    page(6),
    page(7),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...pageNames.map(stream),
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = encoder.encode(pdf).length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const startXref = encoder.encode(pdf).length;
  return `${pdf}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${startXref}\n%%EOF\n`;
}

function sampleFile({ kind, owner, formNumber, part }: FileTarget, format: SampleFormat, labels: Labels,
  { replacement = false, reviewPage = false } = {}) {
  const title = formLabel(labels, kind, formNumber) + (replacement ? ` - ${labels.walkthrough.sampleReplacement}` : '');
  const name = `sample-${owner}-${kind}-${formNumber}-${part}${replacement ? '-replacement' : ''}`;
  if (format === 'pdf') {
    const pdf = samplePdf(title, labels.people[owner], [labels.pageOne, labels.pageTwo]);
    return new File([pdf], `${name}.pdf`, { type: 'application/pdf' });
  }
  const canvas = document.createElement('canvas');
  canvas.width = reviewPage ? 600 : 360;
  canvas.height = reviewPage ? 300 : 180;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Sample canvas is unavailable');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#20202b';
  context.font = '18px sans-serif';
  context.fillText(title, 20, 52);
  context.fillText(labels.people[owner], 20, 90);
  if (kind === 'w2') context.fillText(partLabel(labels, part), 20, 128);
  if (reviewPage) {
    context.strokeRect(20, 154, 263, 95);
    context.strokeRect(299, 154, 263, 95);
    context.fillText('1', 32, 182);
    context.fillText('10', 311, 182);
    context.save();
    if (!replacement) {
      context.beginPath();
      context.rect(38, 209, 25, 4);
      context.clip();
    }
    context.fillText('0.00', 38, 226);
    context.restore();
  }
  const type = kind === 'w2' && owner === 'primary' ? 'image/jpeg' : 'image/png';
  const content = canvas.toDataURL(type).split(',')[1];
  canvas.width = 0;
  canvas.height = 0;
  const bytes = Uint8Array.from(atob(content), character => character.charCodeAt(0));
  return new File([bytes], `${name}.${type === 'image/jpeg' ? 'jpg' : 'png'}`, { type });
}

export function intakeFileAccept(photoOnly = false) {
  return (photoOnly ? photoTypes : acceptedTypes).join(',');
}
export function validIntakeUploadFile(file: File, photoOnly = false): file is File & { type: typeof acceptedTypes[number] } {
  return (photoOnly ? validationSchemas.photo : validationSchemas.file).safeParse(file).success;
}

export async function encodeIntakeUploadFile(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const checksum = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const sha256 = Array.from(checksum, byte => byte.toString(16).padStart(2, '0')).join('');
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  }
  return { sizeBytes: bytes.length, sha256, fileData: btoa(binary) };
}

async function uploadOperation({ file, requestId }: Selection, target: FileTarget, caption: string, failOnce: boolean,
  replacesVersionId?: string): Promise<Operation> {
  return { operation: 'upload', ...target, caption: target.kind === 'support' ? caption.trim() : null, requestId,
    ...(replacesVersionId ? { replacesVersionId } : {}),
    ...(failOnce && { failOnce: true as const }),
    contentType: file.type, ...await encodeIntakeUploadFile(file) };
}

function sourceKey(source: DocumentSource) {
  return `${source.personId ? `spouse:${source.personId}:` : ''}${source.type}:${source.id}:${source.record}`;
}

function checklistGroups({ items, failedUpload }: Snapshot, w2Requested: boolean | undefined,
  employers?: readonly Employer[], businesses?: readonly Business[], forms1099?: readonly Form1099[], intakeAnswers?: IntakeAnswers) {
  const groups = new Map<string, ChecklistGroup>();
  const requestedFilers: readonly Person[] = employers !== undefined ? [] : w2Requested === undefined ? people : w2Requested ? ['primary'] : [];
  for (const owner of requestedFilers) {
    const key = `${owner}:1`;
    groups.set(key, { key, kind: 'w2', owner, formNumber: 1, files: [] });
  }
  const requirements = getGuidedDocumentRequirements(intakeAnswers ?? { filingStatus: null, residenceState: null, dependentCount: null,
    guided: { wages: w2Requested ? 'yes' : 'no', employers, business: businesses === undefined ? 'no' : 'yes', businesses,
      has1099Forms: forms1099 === undefined ? 'no' : 'yes', forms1099 } });
  for (const requirement of requirements) {
    const { id: key, source } = requirement;
    groups.set(key, { key, kind: requirement.kind === 'w2' ? 'w2' : 'support', owner: source.personId ? 'spouse' : 'primary', formNumber: 1,
      source, requested: true, files: [] });
  }
  for (const file of [...items, ...(failedUpload ? [failedUpload] : [])]) {
    const { kind, owner, formNumber } = file;
    if (w2Requested !== undefined && (owner !== 'primary' && !intakeAnswers?.guided?.joint
      || owner === 'primary' && !w2Requested && kind === 'w2' && !('versionId' in file))) continue;
    const sourceGroup = file.source && sourceKey(file.source);
    const key = sourceGroup ? (kind === 'w2' && formNumber > 1 ? `${sourceGroup}:form:${formNumber}` : sourceGroup)
      : kind === 'w2' ? `${owner}:${formNumber}` : 'versionId' in file ? file.versionId : file.requestId;
    let group = groups.get(key);
    if (!group) {
      group = { key, kind, owner, formNumber, ...(file.source ? { source: file.source } : {}),
        requested: sourceGroup ? groups.get(sourceGroup)?.requested : undefined, files: [] };
      groups.set(key, group);
    }
    group.files.push(file);
  }
  return Array.from(groups.values(), group => ({ ...group, files:
    group.files.sort((first, second) => Number(first.part.slice(5) || 0) - Number(second.part.slice(5) || 0)) }));
}

function canSendFile(snapshot: Snapshot, kind: Kind, owner: Person, spouseRecords = false) {
  return owner === snapshot.actor || ((kind === 'w2' || spouseRecords) && snapshot.actor === 'primary' && snapshot.onBehalfAllowed);
}

function documentSnapshot(value: unknown, strict: boolean, spouse?: SpouseFileAccess): Snapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Document state is unconfirmed');
  const result = value as Record<string, unknown>;
  if (!people.includes(result.actor as Person) || typeof result.onBehalfAllowed !== 'boolean'
    || !Array.isArray(result.items) || !Object.hasOwn(result, 'failedUpload')
    || result.failedUpload !== null && (typeof result.failedUpload !== 'object' || Array.isArray(result.failedUpload))) {
    throw new Error('Document state is unconfirmed');
  }
  if (strict && !isGuidedDocumentReceipts(result.items)) throw new Error('Received documents are unconfirmed');
  if (result.safety !== undefined && (!isGuidedDocumentReceipts(result.items)
    || !isIntakeDocumentSafety(result.safety, result.items))) throw new Error('File checks are unconfirmed');
  const snapshot = result as Snapshot;
  if (spouse) {
    const ownFile = (file: FileTarget) => file.owner === 'spouse' && file.kind === 'w2' && file.formNumber === 1
      && file.part === 'whole' && file.source?.personId === spouse.personId && file.source.id === spouse.employerId;
    if (snapshot.actor !== 'spouse' || snapshot.onBehalfAllowed || snapshot.walkthrough || !snapshot.safety || snapshot.items.length > 1
      || snapshot.items.some(file => file.uploadedBy !== 'spouse' || !ownFile(file))
      || snapshot.failedUpload && !ownFile(snapshot.failedUpload)
      || [snapshot.receiptAcknowledgement, ...(snapshot.receiptAcknowledgements ?? [])].some(receipt =>
        receipt && (receipt.viewerUserId !== spouse.userId || !ownFile(receipt.documentReceipt)))) {
      throw new IntakeRequestError('FORBIDDEN', 403);
    }
  }
  return snapshot;
}

function fileSafety(snapshot: Snapshot, file: Item): IntakeDocumentSafety | undefined {
  return snapshot.safety?.find(check => check.versionId === file.versionId
    && check.documentId === file.receipt.documentId && check.sha256 === file.receipt.sha256
    && check.sizeBytes === file.receipt.sizeBytes);
}

// Time can withdraw a preview, never grant one. A current server read owns
// the next decision, including any final hold after an expired check.
function expireChecks(snapshot: Snapshot, now: number): Snapshot {
  if (!snapshot.safety?.some(row => row.validUntil && Date.parse(row.validUntil) <= now)) return snapshot;
  return { ...snapshot, safety: snapshot.safety.map(row => row.status === 'safe' && row.validUntil
    && Date.parse(row.validUntil) <= now
    ? { ...row, status: 'pending', checkedAt: null, preview: null, validUntil: undefined } : row) };
}

function sameFileTarget(file: FileTarget, target: FileTarget) {
  return file.kind === target.kind && file.owner === target.owner && file.formNumber === target.formNumber
    && file.part === target.part && (file.source ? target.source && sourceKey(file.source) === sourceKey(target.source) : !target.source);
}

function sameReceivedFile(first: Item, second: Item) {
  return sameFileTarget(first, second) && first.versionId === second.versionId
    && first.uploadedBy === second.uploadedBy && first.caption === second.caption && first.contentType === second.contentType
    && first.receipt.versionId === second.receipt.versionId && first.receipt.documentId === second.receipt.documentId
    && first.receipt.sha256 === second.receipt.sha256 && first.receipt.sizeBytes === second.receipt.sizeBytes;
}

function confirmedAcknowledgement(value: unknown, snapshot: Snapshot, apiPath: string, upload?: Extract<Operation, { operation: 'upload' }>) {
  if (!isIntakeUploadReceiptResult(value)
    || value.taxFilingCaseId !== new URL(apiPath, 'http://localhost').searchParams.get('caseId')
    || !snapshot.items.some(file => sameReceivedFile(file, value.documentReceipt))) {
    throw new Error('Upload receipt is unconfirmed');
  }
  if (upload) {
    const file = value.documentReceipt;
    if (!sameFileTarget(file, upload) || file.caption !== upload.caption || file.contentType !== upload.contentType
      || file.receipt.sha256 !== upload.sha256 || file.receipt.sizeBytes !== upload.sizeBytes) {
      throw new Error('Upload receipt does not match the selected file');
    }
  }
  return value;
}

function currentReplacement(snapshot: Snapshot, target: FileTarget, explicit: string | null) {
  if (!explicit) return undefined;
  const file = snapshot.items.find(item => item.versionId === explicit && sameFileTarget(item, target));
  if (!file || fileSafety(snapshot, file)?.current !== true) throw new Error('Replacement version is unconfirmed');
  return explicit;
}

export function CheckedDocumentPreview({ caseId, replacementRequestId, fileRequest, spouseInvitationId, safety, labels, title, host, returnFocus, onClose, onDenied }: {
  caseId: string; replacementRequestId?: string; fileRequest?: IntakeFileRequestPreviewScope;
  spouseInvitationId?: string;
  safety: IntakeDocumentSafety; labels: Labels; title: string; host: HTMLElement;
  returnFocus: DialogFocusReturn;
  onClose: () => void; onDenied: () => void;
}) {
  const [page, setPage] = useState(1);
  const [actualSize, setActualSize] = useState(false);
  const pageRegionId = useId();
  const [asset, setAsset] = useState<{ page: number; url: string } | null>(null);
  const [failedPage, setFailedPage] = useState<number | null>(null);
  const preview = safety.preview!;
  const hasFileRequest = fileRequest !== undefined;
  const requestId = fileRequest?.requestId, slotId = fileRequest?.slotId;
  const close = useRef(onClose);
  const denied = useRef(onDenied);
  useEffect(() => { close.current = onClose; denied.current = onDenied; }, [onClose, onDenied]);
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    const conceal = () => {
      if (!document.hidden) return;
      controller.abort();
      if (url) URL.revokeObjectURL(url);
      close.current();
    };
    document.addEventListener('visibilitychange', conceal);
    // Let an abandoned development mount cancel before dispatching private I/O.
    void Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return fetchIntakeDocumentPreview({ caseId, replacementRequestId, versionId: safety.versionId, previewId: preview.id, page,
        ...(spouseInvitationId ? { spouseInvitationId } : {}),
        ...(hasFileRequest ? { fileRequest: { requestId: requestId ?? '', slotId: slotId ?? '' } } : {}) }, controller.signal);
    })
      .then(blob => {
        controller.signal.throwIfAborted();
        url = URL.createObjectURL(blob);
        setFailedPage(null);
        setAsset({ page, url });
      }).catch(error => {
        if (controller.signal.aborted) return;
        setFailedPage(page);
        if (error instanceof IntakeRequestError && [401, 403].includes(error.statusCode)) denied.current();
      });
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', conceal);
      if (url) URL.revokeObjectURL(url);
    };
  }, [caseId, replacementRequestId, spouseInvitationId, hasFileRequest, requestId, slotId, safety.versionId, preview.id, page]);
  const url = asset?.page === page && failedPage !== page ? asset.url : undefined;
  const pageLabel = labels.Safety.page.replace('{page}', String(page)).replace('{count}', String(preview.pageCount));
  function turnPage(next: number) {
    setActualSize(false);
    setAsset(null);
    setFailedPage(null);
    setPage(next);
  }
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent container={host} returnFocus={returnFocus} data-joint-checked-preview
      className='grid h-[min(52rem,calc(100dvh_-_2rem))] w-[min(56rem,calc(100%_-_2rem))] min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[auto_auto_minmax(0,1fr)_auto] gap-3 overflow-y-auto rounded-lg border border-border bg-background p-4 text-foreground shadow-lg'>
      <DialogTitle>{labels.Safety.preview}</DialogTitle>
      <DialogDescription aria-live='polite' aria-atomic='true'>{title} · {pageLabel}</DialogDescription>
      <div key={page} id={pageRegionId} data-joint-preview-page
        role='region' aria-label={`${title} · ${pageLabel}`} tabIndex={url && actualSize ? 0 : undefined}
        className={`min-h-0 min-w-0 overflow-auto overscroll-contain ${actualSize ? '' : 'flex items-center justify-center'}`}>
        {/* Both sizes use the same checked PNG and its existing Blob lifetime. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {url ? <img data-joint-checked-image src={url} alt={`${title} · ${pageLabel}`}
          className={actualSize ? 'mx-auto block h-auto w-auto max-w-none' : 'block h-auto w-auto max-h-full max-w-full object-contain'}
          onError={() => setFailedPage(page)} />
          : <p role={failedPage === page ? 'alert' : 'status'}>{failedPage === page ? labels.Safety.previewError : labels.Safety.previewLoading}</p>}
      </div>
      <div className='account-action-row'>
        <Button type='button' variant='secondary' data-joint-preview-size disabled={!url} aria-controls={pageRegionId}
          onClick={() => setActualSize(value => !value)}>{actualSize ? labels.Safety.fitPage : labels.Safety.actualSize}</Button>
        <Button type='button' variant='secondary' disabled={page === 1} onClick={() => turnPage(page - 1)}>{labels.Safety.previous}</Button>
        <Button type='button' variant='secondary' disabled={page === preview.pageCount} onClick={() => turnPage(page + 1)}>{labels.Safety.next}</Button>
        <Button type='button' variant='secondary' onClick={onClose}>{labels.Safety.close}</Button>
      </div>
    </DialogContent>
  </Dialog>;
}

async function readJointSnapshot(apiPath: string, signal: AbortSignal, strict = false, spouse?: SpouseFileAccess): Promise<Snapshot> {
  const response = await fetch(apiPath, { signal, cache: 'no-store' });
  if ([401, 403].includes(response.status)) {
    void response.body?.cancel().catch(() => {});
    throw new IntakeRequestError(response.status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN', response.status);
  }
  if (!response.ok) throw new Error('Practice case could not load');
  const snapshot = documentSnapshot(await response.json(), strict, spouse);
  signal.throwIfAborted();
  return snapshot;
}

export async function readOrdinaryReviewFileSelection(intake: IntakeRecord, signal: AbortSignal): Promise<readonly string[] | 'checking' | null> {
  if (intake.ordinaryReviewEnabled !== true) return null;
  const requirements = getGuidedDocumentRequirements(intake.answers).filter(requirement => requirement.kind === 'w2' && !requirement.source.personId);
  if (requirements.length !== 1) return null;
  const source = sourceKey(requirements[0].source);
  const snapshot = await readJointSnapshot(`/api/account/intake/documents?caseId=${encodeURIComponent(intake.taxFilingCaseId)}`, signal, true);
  if (snapshot.actor !== 'primary' || snapshot.failedUpload || !snapshot.safety) return null;
  const files = snapshot.items.filter(file => file.kind === 'w2' && file.owner === 'primary' && file.uploadedBy === 'primary'
    && file.formNumber === 1 && file.source && sourceKey(file.source) === source && fileSafety(snapshot, file)?.current === true);
  const saved = intake.documentReceipts;
  if (!isGuidedDocumentReceipts(files) || !saved || !files.every(file => saved.some(receipt => sameReceivedFile(receipt, file)))) return null;
  const ordered = orderSubmittedFiles(files);
  if (!ordered) return null;
  const states = ordered.map(file => fileSafety(snapshot, file)?.status);
  if (states.every(status => status === 'safe')) return ordered.map(file => file.versionId);
  return states.every(status => status === 'safe' || status === 'pending' || status === 'processing') ? 'checking' : null;
}

function putFileInPicker(picker: HTMLInputElement, file: File) {
  const transfer = new DataTransfer();
  transfer.items.add(file);
  picker.files = transfer.files;
}

function JointPhotoTips({ locale }: { locale: Locale }) {
  const [index, setIndex] = useState(0);
  const labels = intakeLabels[locale].Documents.photoTips;
  const { key, src } = photoTips[index];
  const tip = labels.tips[key];

  return <details data-joint-photo-tips open>
    <summary data-joint-photo-tips-toggle className='min-h-11 cursor-pointer py-3 text-sm font-semibold'>{labels.heading}</summary>
    <div data-joint-photo-gallery>
      <figure data-joint-photo-figure data-joint-photo-tip={key} className='min-w-0'>
        {/* The practice guide serves bounded, same-origin sample images from its local fixture. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img data-joint-tip-image src={src} alt={tip.alt} width={640} height={480} decoding='async' />
        <figcaption data-joint-tip-caption aria-live='polite' aria-atomic='true'>
          <p className='font-semibold'>{tip.title}</p>
          <p className='text-sm text-muted-foreground'>{tip.caption}</p>
        </figcaption>
      </figure>
      <div data-joint-tip-controls className='flex items-center gap-2'>
        <Button type='button' variant='secondary' size='icon' className='rounded-full' data-joint-tip-previous
          aria-label={labels.previous} disabled={index === 0} onClick={() => setIndex(index - 1)}>
          <ChevronLeft aria-hidden='true' size={18} />
        </Button>
        <span data-joint-tip-count className='text-sm tabular-nums'>{index + 1} {labels.of} {photoTips.length}</span>
        <Button type='button' variant='secondary' size='icon' className='rounded-full' data-joint-tip-next
          aria-label={labels.next} disabled={index === photoTips.length - 1} onClick={() => setIndex(index + 1)}>
          <ChevronRight aria-hidden='true' size={18} />
        </Button>
      </div>
    </div>
  </details>;
}

export function IntakeDocuments({ apiPath, locale, standalone = false, sessionBound = false, walkthroughAccess, taxYear, w2Requested,
  businessRequested = false, business1099, employers, businesses, forms1099, intakeAnswers, practiceControls = false, onReceiptSaved,
  initialSnapshot, onInitialSnapshotUsed, phoneHandoff, questionUpload, printed1099, onBusinessRecordVersions, spouseAccess }: {
  spouseAccess?: SpouseFileAccess;
  questionUpload?: { source: GuidedDocumentSource; close(): void };
  phoneHandoff?: { origin: string; caseId: string; selection?: ClientW2Selection; cameraBinding?: string };
  apiPath: string; locale: Locale; standalone?: boolean; sessionBound?: boolean; walkthroughAccess?: WalkthroughAccess;
  taxYear?: { label: string; value: number }; w2Requested?: boolean;
  businessRequested?: boolean; business1099?: 'yes' | 'no' | 'unsure';
  employers?: readonly Employer[]; businesses?: readonly Business[]; forms1099?: readonly Form1099[];
  intakeAnswers?: IntakeAnswers;
  practiceControls?: boolean; onReceiptSaved?: (result: IntakeUploadReceiptResult, currentVersion?: boolean) => void;
  initialSnapshot?: IntakeDocumentSnapshot;
  onInitialSnapshotUsed?: (snapshot: IntakeDocumentSnapshot) => void;
  onBusinessRecordVersions?: (versions: readonly string[]) => void;
  printed1099?: {
    disabled: boolean;
    choose: (files: readonly Printed1099File[], mode: 'staff' | 'manual') => void;
    retry?: () => void;
  };
}) {
  const labels = intakeLabels[locale].Documents;
  const nativePicker = useIntakeFilePicker();
  const returnedPickerId = nativePicker?.choice?.file ? nativePicker.choice.id : null;
  const restoredPicker = useRef<string | null>(null);
  const normalDocuments = sessionBound && !walkthroughAccess;
  const guided = w2Requested !== undefined;
  const spouseRecords = Boolean(intakeAnswers?.guided?.joint);
  const container = useRef<HTMLElement>(null);
  const panel = useRef<HTMLElement>(null);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const focusStep = useRef(false);
  const filePicker = useRef<HTMLInputElement>(null);
  const fileNext = useRef<HTMLButtonElement>(null);
  const focusFileNext = useRef(false);
  const cameraPicker = useRef<HTMLInputElement>(null);
  const cameraLaunch = useRef<HTMLButtonElement>(null);
  const reviewPractice = useRef<HTMLDetailsElement>(null);
  const pending = useRef<AbortController | null>(null);
  const questionReceipt = useRef<{ source: string; versionId: string } | null>(null);
  const questionPanel = useRef<HTMLDivElement>(null);
  const focusedQuestionSource = useRef<string | null>(null);
  const questionScope = useRef(questionUpload);
  useLayoutEffect(() => { questionScope.current = questionUpload; });
  const walkthroughRead = useRef<AbortController | null>(null);
  // Only the admitted normal page supplies a seed. A different URL, reload or
  // later mount must use the ordinary server read and pending-receipt recovery.
  const admittedSnapshot = sessionBound && !walkthroughAccess && initialSnapshot
    && new URL(apiPath, 'http://localhost').searchParams.get('caseId') === initialSnapshot.taxFilingCaseId
    ? initialSnapshot : null;
  const initialDocuments = useRef(admittedSnapshot ? { apiPath, snapshot: admittedSnapshot } : null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(() => admittedSnapshot
    ? { actor: admittedSnapshot.actor, onBehalfAllowed: admittedSnapshot.onBehalfAllowed,
      items: [...admittedSnapshot.items], ...(admittedSnapshot.safety ? { safety: admittedSnapshot.safety } : {}), failedUpload: null } : null);
  useEffect(() => {
    if (!onBusinessRecordVersions || !snapshot) return;
    const files = snapshot.items.filter(file => file.kind === 'support' && file.owner === 'primary'
      && file.source?.type === 'business' && file.part === 'whole');
    const results = files.map(file => ({ versionId: file.versionId, current: fileSafety(snapshot, file)?.current }));
    // A refresh without version decisions must not erase an acknowledged receipt.
    if (results.some(result => result.current === undefined)) return;
    onBusinessRecordVersions(results.filter(result => result.current).map(result => result.versionId));
  }, [onBusinessRecordVersions, snapshot]);
  const [dialogHost, setDialogHost] = useState<HTMLElement | null>(null);
  const attachDialogHost = useCallback((node: HTMLDivElement | null) => {
    // Keep dialogs inside admitted private content, outside the scene's clipping
    // and stacking context so the masthead cannot cover a phone preview.
    setDialogHost(node?.closest<HTMLElement>('.account-content') ?? node);
  }, []);
  const addOpener = useRef<HTMLButtonElement>(null);
  const returnToAddOpener = useRef(false);
  const [addTarget, setAddTarget] = useState<string | null>(null);
  const [walkthrough, setWalkthrough] = useState<Walkthrough | null>(null);
  const [walkthroughAttempt, setWalkthroughAttempt] = useState(0);
  const [walkthroughError, setWalkthroughError] = useState<'refreshError' | 'handoffError' | null>(null);
  const [step, setStep] = useState<Step>('review');
  const [cameraReturn, setCameraReturn] = useState<'review' | 'file' | 'add' | 'confirm'>('file');
  const [fromChecklist, setFromChecklist] = useState<'upload' | 'replacement' | null>(null);
  const [validation, setValidation] = useState<ValidationError | null>(null);
  const [recentW2, setRecentW2] = useState<FileTarget | null>(null);
  const [busy, setBusy] = useState<Operation['operation'] | 'handoff' | null>(null);
  const [delayedChecks, setDelayedChecks] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [error, setError] = useState<FixtureError | null>(null);
  const [kind, setKind] = useState<Kind>('w2');
  const [owner, setOwner] = useState<Person>('primary');
  const [formNumber, setFormNumber] = useState<FormNumber>(1);
  const [part, setPart] = useState<Part>('whole');
  const [documentSource, setDocumentSource] = useState<DocumentSource | undefined>();
  const [sampleFormat, setSampleFormat] = useState<SampleFormat>('image');
  const [failOnce, setFailOnce] = useState(false);
  const [caption, setCaption] = useState('');
  const [selection, setSelection] = useState<Selection | null>(null);
  const [directUpload, setDirectUpload] = useState<DirectUploadState | null>(null);
  const [recentDirectVersion, setRecentDirectVersion] = useState<string | null>(null);
  const directDispatch = useRef<(choice: IntakeFilePickerSelection, fresh: Snapshot, automatic: boolean) => Promise<void>>(async () => {});
  const cameraDispatch = useRef<(target: FileTarget, caption: string, predecessor?: string | null) => void>(() => {});
  const [replacementVersionId, setReplacementVersionId] = useState<string | null>(null);
  const [checkedVersion, setCheckedVersion] = useState<{ versionId: string; previewId: string; opener: HTMLElement } | null>(null);
  const phone = useSyncExternalStore(subscribeToPhoneInput, hasPhoneInput, serverPhoneInput);
  const previewCaseId = new URL(apiPath, 'http://localhost').searchParams.get('caseId');
  // The admitted app supplies its exact case. Rehearsal pages share this
  // component but use their own guided exercise. Server authority is unchanged.
  const configuredEntry = normalDocuments && (phoneHandoff?.caseId === previewCaseId || Boolean(spouseAccess)) && Boolean(previewCaseId);
  const selectedChecks = configuredEntry && spouseAccess && snapshot?.actor === 'spouse'
    && apiPath === `/api/account/intake/documents?caseId=${previewCaseId}&spouseInvitationId=${spouseAccess.invitationId}`;
  const directW2 = configuredEntry && kind === 'w2' && documentSource?.type === 'employer';
  const resumedHandoff = useRef<string | undefined>(undefined);
  const target: FileTarget = { kind, owner, formNumber: kind === 'w2' && (owner === 'primary' || directW2) ? formNumber : 1,
    part: kind === 'w2' ? part : 'whole', ...(documentSource ? { source: documentSource } : {}) };
  const canChooseSampleFormat = kind === 'w2' && part === 'whole';
  const sendFileLabel = kind === 'support' ? labels.upload : part === 'whole' ? labels.uploadW2 : labels.uploadPage;
  const cameraReview = step === 'confirm' && selection?.source === 'camera';
  const walkthroughApiPath = walkthroughAccess?.apiPath;
  const walkthroughCaseId = walkthroughAccess?.caseId;
  const hasWalkthrough = Boolean(walkthroughApiPath && snapshot?.walkthrough?.caseId === walkthroughCaseId);
  const hasDocumentSafety = normalDocuments && snapshot?.safety !== undefined;
  const walkthroughTarget = snapshot?.walkthrough?.target;
  const jointWalkthrough = walkthroughTarget !== undefined;
  const groups = snapshot ? checklistGroups(snapshot, w2Requested, employers, businessRequested ? businesses : [], forms1099, intakeAnswers)
    .filter(group => spouseAccess ? group.kind === 'w2' && group.owner === 'spouse' && group.formNumber === 1
      && group.source?.personId === spouseAccess.personId && group.requested
      : !hasWalkthrough || walkthroughTarget || group.owner === 'primary') : [];
  const offeredParts = hasWalkthrough && !walkthroughTarget ? [parts[0]]
    : walkthroughTarget && owner === 'spouse' && walkthrough?.currentVersionId ? [parts[1]] : parts;
  const reviewPage = walkthroughTarget?.kind === target.kind && walkthroughTarget.owner === target.owner
    && walkthroughTarget.formNumber === target.formNumber && walkthroughTarget.part === target.part;
  const correction = walkthrough?.correction;
  const replacementFile = walkthrough?.status === 'correction-requested' && correction
    ? snapshot?.items.find(item => item.kind === 'w2' && item.versionId === correction.versionId) : undefined;
  const missingRequired = walkthrough?.missingRequired ?? [];
  function canStartOrdinaryUpload(person: Person) {
    if (!walkthrough) return true;
    if (!walkthroughTarget) return walkthrough.status === 'collecting' && !walkthrough.currentVersionId;
    if (walkthrough.status === 'handed-off') return false;
    return person === 'primary' ? missingRequired.includes('primary-w2')
      : !walkthrough.currentVersionId || missingRequired.includes('spouse-page-1');
  }
  const selectionUrl = selection?.url;
  const checkedFile = checkedVersion && snapshot && !error && normalDocuments
    ? snapshot.items.find(file => file.versionId === checkedVersion.versionId) : undefined;
  const requestedCheckedFile = checkedFile && groups.some(group => group.files.includes(checkedFile)
    && (group.source ? group.requested : !(employers !== undefined || w2Requested === false) || group.kind !== 'w2'));
  const checkedSafety = requestedCheckedFile && snapshot ? fileSafety(snapshot, checkedFile!) : undefined;
  const steps: Step[] = ['review'];
  if (!fromChecklist) {
    steps.push('document');
    if (!guided) steps.push('owner');
    if (kind === 'w2' && owner === 'primary') steps.push('form');
  }
  if (fromChecklist !== 'replacement') steps.push(kind === 'w2' ? 'part' : 'caption');
  steps.push('file', 'confirm');
  const composerStep = step !== 'review' && step !== 'add' && step !== 'camera' && step !== 'confirm' ? step : null;
  const inlineTarget = step === 'add' ? addTarget : null;
  const fieldStatus = { 'aria-invalid': Boolean(validation), 'aria-describedby': validation ? validationId : undefined };
  const focusCamera = useCallback(() => cameraLaunch.current?.focus({ preventScroll: true }), []);

  const pickerTargetAllowed = useCallback((choice: IntakeFilePickerSelection, fresh: Snapshot) => {
    const context = choice.context, requested = context.target;
    if (spouseAccess && (context.spouseInvitationId !== spouseAccess.invitationId || context.purpose !== 'upload'
      || context.replacesVersionId !== null || requested.kind !== 'w2' || requested.owner !== 'spouse'
      || requested.formNumber !== 1 || requested.part !== 'whole' || requested.source?.personId !== spouseAccess.personId
      || requested.source.id !== spouseAccess.employerId)) return false;
    const scoped = questionScope.current;
    if (scoped && (!requested.source || sourceKey(requested.source) !== sourceKey(scoped.source))) return false;
    const currentGroups = checklistGroups(fresh, w2Requested, employers, businessRequested ? businesses : [], forms1099, intakeAnswers);
    const matching = currentGroups.filter(group => group.kind === requested.kind && group.owner === requested.owner
      && group.formNumber === requested.formNumber && (requested.source
        ? group.source && sourceKey(group.source) === sourceKey(requested.source) && group.requested : !group.source));
    const family = requested.kind === 'w2' && requested.source?.type === 'employer'
      ? currentGroups.filter(group => group.kind === 'w2' && group.owner === requested.owner && group.requested
        && group.source && sourceKey(group.source) === sourceKey(requested.source!)) : [];
    const lastForm = Math.max(0, ...family.map(group => group.formNumber));
    const newW2Form = matching.length === 0 && requested.formNumber === lastForm + 1
      && requested.formNumber <= guidedIntakeMaximumReceipts && requested.part === 'whole'
      && family.some(group => group.formNumber === lastForm && group.files.some(file => 'versionId' in file))
      && !family.some(group => group.files.some(file => 'requestId' in file));
    const allowedTarget = requested.source ? matching.length === 1 && !matching[0].files.some(file => 'requestId' in file) || newW2Form
      : requested.kind === 'support' || matching.length === 1;
    const currentW2Slot = requested.kind === 'w2' && !context.replacesVersionId
      && !(context.purpose === 'upload' && choice.uploadStarted)
      && fresh.items.some(file => sameFileTarget({ ...file, part: requested.part }, requested)
        && (file.part === requested.part || ['whole', 'page-1'].includes(file.part) && ['whole', 'page-1'].includes(requested.part)));
    let validReplacement = true;
    try { currentReplacement(fresh, requested, context.replacesVersionId); } catch { validReplacement = false; }
    return allowedTarget && !currentW2Slot && validReplacement && canSendFile(fresh, requested.kind, requested.owner, spouseRecords);
  }, [businessRequested, businesses, employers, forms1099, intakeAnswers, spouseAccess, spouseRecords, w2Requested]);

  const restoreNativePicker = useCallback((choice: IntakeFilePickerSelection | null, fresh: Snapshot | null) => {
    if (!nativePicker || !normalDocuments || !choice?.file || !fresh || restoredPicker.current === choice.id) return;
    if (!nativePicker.isCurrent(choice)) return;
    if (choice.context.apiPath !== apiPath || choice.context.caseId !== previewCaseId) { nativePicker.clear(choice.id); return; }
    const context = choice.context, requested = context.target;
    if (!pickerTargetAllowed(choice, fresh)) {
      nativePicker.clear(choice.id); setError('filesChanged'); return;
    }
    const parsed = (context.photoOnly ? validationSchemas.photo : validationSchemas.file).safeParse(choice.file);
    if (!parsed.success || context.spouseInvitationId && choice.file.type !== 'application/pdf') {
      nativePicker.clear(choice.id);
      setValidation(context.photoOnly ? 'badPhoto' : 'badFile');
      return;
    }
    restoredPicker.current = choice.id;
    if (context.purpose === 'upload') {
      setSelection(null); setStep('review'); setAddTarget(null);
      void directDispatch.current(choice, fresh, true);
      return;
    }
    setCheckedVersion(null);
    setKind(requested.kind); setOwner(requested.owner); setFormNumber(requested.formNumber); setPart(requested.part);
    setDocumentSource(requested.source); setReplacementVersionId(context.replacesVersionId);
    setCaption(context.caption); setFromChecklist(context.fromChecklist); setFailOnce(false);
    setAddTarget(requested.source ? sourceKey(requested.source) : null); setError(null); setValidation(null);
    setSelection({ file: parsed.data, requestId: choice.id, url: URL.createObjectURL(parsed.data), source: 'file' });
    focusStep.current = true;
    setStep(context.step);
  }, [apiPath, nativePicker, normalDocuments, pickerTargetAllowed, previewCaseId]);

  const restorePickerSnapshot = useRef<(fresh: Snapshot) => void>(() => {});
  useLayoutEffect(() => {
    restorePickerSnapshot.current = fresh => restoreNativePicker(nativePicker?.getChoice() ?? null, fresh);
  }, [nativePicker, restoreNativePicker]);
  useEffect(() => nativePicker?.subscribe(choice => {
    if (!choice && restoredPicker.current) {
      restoredPicker.current = null;
      setSelection(null); setDirectUpload(null); setAddTarget(null); setValidation(null);
      focusStep.current = true; setStep('review');
    }
  }), [nativePicker]);

  useEffect(() => () => { if (selectionUrl) URL.revokeObjectURL(selectionUrl); }, [selectionUrl]);

  useEffect(() => {
    const picker = cameraPicker.current;
    if (step !== 'camera' || !picker) return;
    picker.addEventListener('cancel', focusCamera);
    return () => picker.removeEventListener('cancel', focusCamera);
  }, [step, focusCamera]);

  useEffect(() => {
    if (standalone || window.location.hash !== '#practice-joint-case') return;
    const frame = requestAnimationFrame(() => container.current?.scrollIntoView({ block: 'start' }));
    return () => cancelAnimationFrame(frame);
  }, [standalone]);

  useEffect(() => {
    const initial = initialDocuments.current;
    if (loadAttempt === 0 && !returnedPickerId && initial?.apiPath === apiPath) {
      onInitialSnapshotUsed?.(initial.snapshot);
      return () => { pending.current?.abort(); };
    }
    initialDocuments.current = null;
    const controller = new AbortController();
    async function load() {
      try {
        const next = await readJointSnapshot(apiPath, controller.signal, normalDocuments, spouseAccess);
        controller.signal.throwIfAborted();
        for (const receipt of next.receiptAcknowledgements ?? []) {
          if (!isIntakeUploadReceiptResult(receipt)) throw new Error('Upload receipt is unconfirmed');
          const saved = normalDocuments ? confirmedAcknowledgement(receipt, next, apiPath) : receipt;
          onReceiptSaved?.(saved, next.safety?.find(check => check.versionId === saved.documentReceipt.versionId)?.current);
        }
        setSnapshot(next);
        setError(null);
        if (walkthroughCaseId && next.walkthrough?.caseId === walkthroughCaseId) setWalkthrough(next.walkthrough);
        setOwner(next.actor);
        restorePickerSnapshot.current(next);
      } catch (error) {
        if (!controller.signal.aborted) {
          if (error instanceof IntakeRequestError && [401, 403].includes(error.statusCode)) setSnapshot(null);
          setError(error instanceof IntakeRequestError && [401, 403].includes(error.statusCode) ? 'denied' : 'loadError');
        }
      }
    }
    queueMicrotask(() => { if (!controller.signal.aborted) void load(); });
    return () => { controller.abort(); pending.current?.abort(); };
  }, [apiPath, loadAttempt, walkthroughCaseId, onReceiptSaved, onInitialSnapshotUsed, normalDocuments, returnedPickerId, spouseAccess]);

  const nextExpiry = selectedChecks ? Math.min(...(snapshot?.safety ?? []).flatMap(row =>
    row.current && row.status === 'safe' && row.validUntil ? [Date.parse(row.validUntil)] : [])) : Infinity;
  const previewExpiry = checkedSafety?.validUntil ? Date.parse(checkedSafety.validUntil) : Infinity;
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(() => {
      const now = Math.max(Date.now(), nextExpiry);
      if (previewExpiry <= now) setCheckedVersion(null);
      setSnapshot(previous => previous && expireChecks(previous, now));
    }, Math.max(0, nextExpiry - Date.now()));
    return () => clearTimeout(timer);
  }, [nextExpiry, previewExpiry]);

  // One timer covers every current file. Unchanged replies and the transition
  // from pending to processing never restart the observation window.
  const waitingChecks = selectedChecks && snapshot?.safety ? snapshot.safety.filter(row =>
    row.current && (row.status === 'pending' || row.status === 'processing')).map(row => row.versionId).sort().join(',') : '';
  const statusUnavailable = Boolean(waitingChecks && waitingChecks === delayedChecks);
  const watchChecks = Boolean(waitingChecks && !questionUpload
    && step === 'review' && !error && !busy && !returnedPickerId);
  useEffect(() => {
    if (!watchChecks || !previewCaseId || !spouseAccess || document.visibilityState !== 'visible') return;
    const controller = new AbortController();
    const { signal } = controller;
    const caseId = previewCaseId, { invitationId } = spouseAccess;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    let errors = 0;
    const stop = () => { clearTimeout(timer); controller.abort(); };
    const concealed = () => { if (document.visibilityState !== 'visible') stop(); };
    const current = () => !signal.aborted && document.visibilityState === 'visible' && !pending.current;
    function schedule() {
      const delay = errors >= 3 ? 30_000 : practiceFileStatusDelay(Date.now() - started);
      timer = setTimeout(() => { void read(); }, delay);
    }
    async function read() {
      if (!current()) return;
      try {
        const value = await readPracticeFileStatus({ caseId, spouseInvitationId: invitationId }, signal);
        if (!current()) return;
        const next = documentSnapshot(value, true, spouseAccess);
        if (!next.safety) {
          throw new IntakeRequestError('FORBIDDEN', 403);
        }
        const updated = expireChecks(next, Date.now());
        setCheckedVersion(open => open && updated.safety?.some(row => row.current && row.status === 'safe'
          && row.versionId === open.versionId && row.preview?.id === open.previewId) ? open : null);
        setSnapshot(updated);
        setDelayedChecks('');
        errors = 0;
      } catch (failure) {
        if (!current()) return;
        if (failure instanceof IntakeRequestError && [401, 403].includes(failure.statusCode)) {
          setCheckedVersion(null); setSnapshot(null); setError('denied');
          return;
        }
        if (!(failure instanceof IntakeRequestError) || failure.statusCode < 500) {
          setCheckedVersion(null); setSnapshot(null); setError('loadError');
          return;
        }
        if (++errors >= 3) { setCheckedVersion(null); setDelayedChecks(waitingChecks); }
      }
      schedule();
    }
    schedule();
    document.addEventListener('visibilitychange', concealed);
    return () => { document.removeEventListener('visibilitychange', concealed); stop(); };
  }, [previewCaseId, spouseAccess, waitingChecks, watchChecks]);

  useEffect(() => {
    if (!hasWalkthrough || !walkthroughApiPath || !walkthroughCaseId || step !== 'review') return;
    const controller = new AbortController();
    walkthroughRead.current = controller;
    const url = new URL(walkthroughApiPath, window.location.origin);
    url.searchParams.set('caseId', walkthroughCaseId);
    url.searchParams.set('operation', 'case');
    async function load() {
      try {
        let next: Walkthrough;
        if (jointWalkthrough) {
          const updated = await readJointSnapshot(apiPath, controller.signal);
          controller.signal.throwIfAborted();
          if (!updated.walkthrough || updated.walkthrough.caseId !== walkthroughCaseId) {
            throw new Error('Practice walkthrough returned a different case');
          }
          setSnapshot(updated);
          next = updated.walkthrough;
        } else {
          const response = await fetch(url, { signal: controller.signal, cache: 'no-store' });
          if (!response.ok) throw new Error('Practice walkthrough could not load');
          next = await response.json() as Walkthrough;
        }
        controller.signal.throwIfAborted();
        if (next.caseId !== walkthroughCaseId) throw new Error('Practice walkthrough returned a different case');
        setWalkthrough(next);
        setWalkthroughError(null);
      } catch {
        if (!controller.signal.aborted) setWalkthroughError('refreshError');
      }
    }
    void load();
    return () => controller.abort();
  }, [apiPath, hasWalkthrough, jointWalkthrough, step, walkthroughApiPath, walkthroughAttempt, walkthroughCaseId]);

  useEffect(() => {
    if (!focusStep.current) return;
    focusStep.current = false;
    if (composerStep || step === 'add' || step === 'confirm' || returnToAddOpener.current) return;
    if (step === 'review' && configuredEntry && recentW2) {
      const addPage = panel.current?.querySelector<HTMLButtonElement>('[data-joint-add-file]');
      if (addPage?.checkVisibility()) {
        addPage.focus({ preventScroll: true });
        addPage.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        return;
      }
    }
    stepHeading.current?.focus({ preventScroll: step !== 'camera' });
  }, [composerStep, step, recentW2, configuredEntry]);

  useLayoutEffect(() => {
    if (step !== 'add') return;
    const group = panel.current?.querySelector<HTMLElement>('[data-w2-add-options]');
    const action = group?.querySelector<HTMLElement>('[data-w2-scan], [data-w2-choose-file]');
    action?.focus({ preventScroll: true });
    group?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [step, addTarget]);

  // A phone link opens only the visible choices for a currently admitted source.
  // The user initiates camera access and final upload separately.
  const cameraBinding = configuredEntry ? phoneHandoff?.cameraBinding : undefined;
  const permissionReturn = cameraBinding ? cameraPermissionReturn(cameraBinding) : undefined;
  const linkSelection = phoneHandoff?.caseId === previewCaseId ? phoneHandoff?.selection : undefined;
  const inboundW2 = permissionReturn?.selection ?? linkSelection;
  useEffect(() => {
    if (!normalDocuments || !snapshot || !inboundW2 || step !== 'review') return;
    const key = JSON.stringify(linkSelection);
    if (!permissionReturn && resumedHandoff.current === key) return;
    const cards = Array.from(panel.current?.querySelectorAll<HTMLElement>('[data-w2-source]') ?? [])
      .filter(card => card.dataset.w2Source === inboundW2.sourceId && card.dataset.w2Person === (inboundW2.personId ?? ''));
    if (!cards.length) { permissionReturn?.clear(); return; }
    const slot = inboundW2.slot;
    const buttons = cards.flatMap(card => Array.from(card.querySelectorAll<HTMLButtonElement>('button[data-w2-part]:enabled')));
    const matchesSlot = (button: HTMLButtonElement) => slot
      ? button.dataset.w2Form === String(slot.formNumber) && button.dataset.w2Part === slot.part
        && button.dataset.jointReplaceCurrent === slot.replacesVersionId
      : cards.length === 1 && button.dataset.w2FirstUpload !== undefined;
    const matches = buttons.filter(matchesSlot);
    const target = matches.length === 1 ? matches[0] : cards[0].querySelector<HTMLElement>('h3,h4');
    if (!target) return;
    for (let parent = target.parentElement; parent; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
    }
    if (permissionReturn && matches.length === 1 && phone) {
      const action = matches[0];
      let mounted = true;
      void permissionReturn.granted.then(granted => {
        if (!mounted || document.hidden || cameraPermissionReturn(permissionReturn.binding) !== permissionReturn) return;
        permissionReturn.clear();
        if (!action.isConnected || action.disabled || !matchesSlot(action) || !cards.some(card => card.contains(action))) return;
        resumedHandoff.current = key;
        if (granted) {
          const source = { type: 'employer' as const, id: inboundW2.sourceId, record: 'w2' as const,
            ...(inboundW2.personId ? { personId: inboundW2.personId } : {}) };
          cameraDispatch.current({ kind: 'w2', owner: inboundW2.personId ? 'spouse' : 'primary', source,
            formNumber: slot?.formNumber ?? Number(action.dataset.w2Form), part: slot?.part ?? action.dataset.w2Part as Part }, '', slot?.replacesVersionId ?? null);
        } else action.focus({ preventScroll: true });
      });
      return () => { mounted = false; };
    }
    permissionReturn?.clear();
    resumedHandoff.current = key;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'nearest' });
  }, [inboundW2, linkSelection, snapshot, normalDocuments, permissionReturn, phone, step]);

  function focusComposer() {
    const focus = focusFileNext.current ? fileNext.current ?? stepHeading.current : stepHeading.current;
    focusFileNext.current = false;
    focus?.focus({ preventScroll: true });
  }

  useEffect(() => {
    if (composerStep && stepHeading.current) focusComposer();
  }, [composerStep]);

  useEffect(() => {
    if (step !== 'file' || !selection) return;
    const picker = filePicker.current;
    if (picker && !picker.files?.length) putFileInPicker(picker, selection.file);
  }, [step, selection]);

  function openStep(next: Step) {
    const held = nativePicker?.getChoice();
    if (held && held.context.apiPath === apiPath && held.id === selection?.requestId && (next === 'file' || next === 'confirm')) {
      nativePicker?.updateStep(held.id, next);
    }
    setCheckedVersion(null);
    setError(null);
    setValidation(null);
    if (next === step) {
      stepHeading.current?.focus({ preventScroll: true });
      return;
    }
    focusStep.current = true;
    if (next === 'review') setAddTarget(null);
    setStep(next);
  }

  function recordAddOpener(target: string, button: HTMLButtonElement) {
    if (step !== 'review' && step !== 'add') return false;
    addOpener.current = button;
    setAddTarget(target);
    return true;
  }

  function addTriggerProps(key: string, inline = false) {
    if (inline) {
      const expanded = inlineTarget === key;
      return { 'aria-expanded': expanded, 'aria-controls': expanded ? addPanelId : undefined };
    }
    const expanded = composerStep !== null && addTarget === key;
    return { 'aria-haspopup': 'dialog' as const, 'aria-expanded': expanded,
      'aria-controls': expanded ? addPanelId : undefined };
  }

  function closeComposer() {
    returnToAddOpener.current = step !== 'add';
    if (step === 'add') addOpener.current?.focus();
    clearFile();
    openStep('review');
    if (step === 'add') focusStep.current = false;
  }

  function onComposerOpenChange(open: boolean) {
    if (!open) closeComposer();
  }

  const composerFocus = {
    onOpenAutoFocus(event: Event) {
      event.preventDefault();
      focusComposer();
    },
    onCloseAutoFocus(event: Event) {
      event.preventDefault();
      if (questionUpload) return;
      if (!returnToAddOpener.current) return;
      returnToAddOpener.current = false;
      addOpener.current?.focus({ preventScroll: true });
    },
  };

  function chooseNativeFile() {
    if (configuredEntry && nativePicker && previewCaseId) {
      nativePicker.open({ caseId: previewCaseId, apiPath, target: { ...target }, caption, fromChecklist,
        ...(spouseAccess ? { spouseInvitationId: spouseAccess.invitationId } : {}),
        replacesVersionId: replacementVersionId, step: 'confirm',
        accept: (part === 'whole' ? acceptedTypes : photoTypes).join(','), photoOnly: directW2 && part !== 'whole' });
      return;
    }
    filePicker.current?.click();
  }

  function clearFile() {
    const held = nativePicker?.getChoice();
    if (held?.context.apiPath === apiPath) nativePicker?.clear(held.id);
    restoredPicker.current = null;
    setDirectUpload(null);
    setSelection(null);
    if (filePicker.current) filePicker.current.value = '';
    if (cameraPicker.current) cameraPicker.current.value = '';
  }

  function openCamera(returnTo: 'file' | 'add' | 'confirm') {
    if (configuredEntry && !phone) return;
    setCameraReturn(returnTo);
    openStep('camera');
  }

  function closePreview() {
    if (busy !== null) return;
    if (error === 'filesChanged') {
      clearFile();
      setSnapshot(null);
      openStep('review');
      setLoadAttempt(attempt => attempt + 1);
      return;
    }
    focusFileNext.current = !directW2;
    if (directW2) clearFile();
    openStep(directW2 ? 'add' : 'file');
  }

  function resetDocument(nextOwner: Person) {
    clearFile();
    setReplacementVersionId(null);
    setFromChecklist(null);
    setCaption('');
    setFailOnce(false);
    setKind('w2');
    setOwner(nextOwner);
    setFormNumber(1);
    setPart('whole');
    setDocumentSource(undefined);
    setSampleFormat('image');
  }

  function nextPart(form: { owner: Person; formNumber: FormNumber; source?: DocumentSource }) {
    const receivedParts = snapshot?.items.filter(file => file.kind === 'w2' && file.owner === form.owner
      && file.formNumber === form.formNumber
      && (form.source ? file.source && sourceKey(file.source) === sourceKey(form.source) : !file.source)).map(file => file.part) ?? [];
    if (configuredEntry && form.source?.type === 'employer') return nextGuidedW2Part(receivedParts);
    if (receivedParts.includes('whole')) return 'whole';
    if (receivedParts.includes('page-1') && !receivedParts.includes('page-2')) return 'page-2';
    if (receivedParts.includes('page-2') && !receivedParts.includes('page-1')) return 'page-1';
    return 'whole';
  }

  function addFile(form: { owner: Person; formNumber: FormNumber; source?: DocumentSource }, replacementPart?: Part) {
    clearFile();
    setReplacementVersionId(null);
    setFromChecklist(replacementPart ? 'replacement' : 'upload');
    setKind('w2');
    setOwner(form.owner);
    setFormNumber(form.formNumber);
    setDocumentSource(form.source);
    setCaption('');
    setFailOnce(false);
    const selectedPart = walkthroughTarget && form.owner === 'spouse' && walkthrough?.currentVersionId ? 'page-1' : nextPart(form);
    setPart(replacementPart ?? selectedPart);
    setSampleFormat('image');
    openStep(configuredEntry && form.source?.type === 'employer' ? 'add' : replacementPart ? 'file' : 'part');
  }

  function openSourceGroup(group: ChecklistGroup, opener: HTMLButtonElement) {
    if (!snapshot || error || busy !== null || !group.requested || !group.source
      || group.files.some(file => 'requestId' in file)
      || !canSendFile(snapshot, group.kind, group.owner, spouseRecords)
      || !canStartOrdinaryUpload(group.owner) || walkthrough?.idApproved === false
      || !recordAddOpener(group.key, opener)) return false;
    if (group.kind === 'w2') addFile(group);
    else {
      const records = group.source.personId !== undefined && group.source.personId === intakeAnswers?.guided?.joint?.spouseId
        ? intakeAnswers?.guided?.joint?.spouseIncome : { employers, businesses, forms1099 };
      resetDocument(group.owner);
      setKind('support');
      setDocumentSource(group.source);
      if (group.source.type === 'business') {
        setCaption(records?.businesses?.find(business => business.id === group.source?.id)?.name || labels.businessRecords);
      } else {
        const form = records?.forms1099?.find(form => form.id === group.source?.id);
        setCaption((form?.payer?.trim() || (form ? form1099Label(form) : labels.form1099)).slice(0, 120));
      }
      setFromChecklist('upload');
      openStep('caption');
    }
    return true;
  }

  function replaceFile(file: Item) {
    if (!snapshot || fileSafety(snapshot, file)?.current !== true) return;
    clearFile();
    setKind(file.kind);
    setOwner(file.owner);
    setFormNumber(file.formNumber);
    setPart(file.part);
    setDocumentSource(file.source);
    setCaption(file.caption ?? '');
    setReplacementVersionId(file.versionId);
    setFromChecklist('replacement');
    setFailOnce(false);
    openStep(configuredEntry && file.kind === 'w2' && file.source?.type === 'employer' ? 'add' : 'file');
  }

  function refreshFileStatus() {
    setCheckedVersion(null);
    setDelayedChecks('');
    // Old status cannot authorize another preview while a new read is pending.
    setSnapshot(current => current?.safety === undefined ? current : { ...current, safety: [] });
    setLoadAttempt(attempt => attempt + 1);
  }

  function showValidation(message: ValidationError) {
    setValidation(message);
    const currentStep = stepHeading.current?.closest('[data-joint-composer]') ?? panel.current;
    currentStep?.querySelector<HTMLElement>('[data-joint-answer]')?.focus();
  }

  function selectFile(file: File | null, source: SelectionSource, corners?: DocumentPageCorners) {
    const camera = source === 'camera';
    if (!file) {
      if (camera) focusCamera();
      return;
    }
    const photoOnly = camera || (directW2 && part !== 'whole');
    const result = (photoOnly ? validationSchemas.photo : validationSchemas.file).safeParse(file);
    if (!result.success) {
      if (!camera) clearFile();
      showValidation(photoOnly ? 'badPhoto' : 'badFile');
      return;
    }
    setSelection({ file: result.data, requestId: crypto.randomUUID(), url: URL.createObjectURL(result.data), source, corners });
    if (camera || step === 'add' || (step === 'camera' && directW2)) openStep('confirm');
    else {
      setValidation(null);
      setError(null);
    }
  }

  function loadSample() {
    if (!filePicker.current) return;
    try {
      const file = sampleFile(target, canChooseSampleFormat ? sampleFormat : 'image', labels,
        { replacement: fromChecklist === 'replacement', reviewPage });
      putFileInPicker(filePicker.current, file);
      selectFile(file, 'sample');
    } catch {
      setError('sampleError');
    }
  }

  function loadCameraSample() {
    try {
      selectFile(sampleFile(target, 'image', labels, { replacement: fromChecklist === 'replacement', reviewPage }), 'camera');
    } catch {
      setError('sampleError');
    }
  }

  async function post(action: Operation['operation'], createOperation: () => Operation | Promise<Operation>,
    options: { before?: Snapshot; access?: () => boolean; direct?: boolean } = {}): Promise<PostOutcome> {
    if (pending.current) return 'busy';
    const before = options.before ?? snapshot;
    setCheckedVersion(null);
    walkthroughRead.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(action);
    setError(null);
    try {
      if (options.access && !options.access()) { setError('denied'); return 'denied'; }
      const operation = await createOperation();
      controller.signal.throwIfAborted();
      if (options.access && !options.access()) { setError('denied'); return 'denied'; }
      const response = await fetch(apiPath, { method: 'POST', signal: controller.signal, cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(operation) });
      if (response.status === 403) {
        if (sessionBound && operation.operation === 'retry-upload') {
          const updated = await readJointSnapshot(apiPath, controller.signal, normalDocuments, spouseAccess).catch(() => null);
          controller.signal.throwIfAborted();
          if (updated) {
            if (!updated.failedUpload) stepHeading.current?.focus({ preventScroll: true });
            setSnapshot(updated);
          }
        }
        setError('denied');
        return 'denied';
      }
      if (normalDocuments && operation.operation === 'upload' && response.status === 409) {
        void response.body?.cancel().catch(() => {});
        setError('filesChanged');
        return 'changed';
      }
      const receiptPending = response.status === 503 && (operation.operation === 'upload'
        || normalDocuments && operation.operation === 'retry-upload');
      if (!response.ok && !receiptPending) throw new Error('Practice action is unconfirmed');
      const next = documentSnapshot(await response.json(), normalDocuments, spouseAccess);
      controller.signal.throwIfAborted();
      if (receiptPending && next.failedUpload?.requestId !== operation.requestId) {
        throw new Error('Practice upload is unconfirmed');
      }
      if (!receiptPending && onReceiptSaved && (operation.operation === 'upload' || operation.operation === 'retry-upload')) {
        if (!isIntakeUploadReceiptResult(next.receiptAcknowledgement)) throw new Error('Upload receipt is unconfirmed');
        if (normalDocuments && before?.items.some(previous => next.items.some(file => file.versionId === previous.versionId
          && !sameReceivedFile(previous, file)))) throw new Error('Received document changed');
        const saved = normalDocuments ? confirmedAcknowledgement(next.receiptAcknowledgement, next, apiPath,
          operation.operation === 'upload' ? operation : undefined) : next.receiptAcknowledgement;
        onReceiptSaved(saved, next.safety?.find(check => check.versionId === saved.documentReceipt.versionId)?.current);
        const file = saved.documentReceipt;
        if (configuredEntry && questionUpload && file.source
          && sourceKey(file.source) === sourceKey(questionUpload.source)) {
          questionReceipt.current = { source: sourceKey(file.source), versionId: file.versionId };
        }
      }
      setSnapshot(next);
      if (options.direct && !receiptPending && next.receiptAcknowledgement) {
        setRecentDirectVersion(next.receiptAcknowledgement.documentReceipt.versionId);
      }
      if (walkthroughCaseId && next.walkthrough?.caseId === walkthroughCaseId) setWalkthrough(next.walkthrough);
      if (operation.operation === 'upload') {
        clearFile();
        setCaption('');
        setFailOnce(false);
        if (!receiptPending) setRecentW2(operation.kind === 'w2'
          ? { kind: operation.kind, owner: operation.owner, formNumber: operation.formNumber, part: operation.part,
            ...(operation.source ? { source: operation.source } : {}) }
          : null);
        openStep('review');
      }
      if (operation.operation === 'retry-upload') {
        const retried = receiptPending ? null : snapshot?.failedUpload;
        setRecentW2(retried?.kind === 'w2' && retried.requestId === operation.requestId ? retried : null);
        openStep('review');
      }
      if (operation.operation === 'switch-actor' || operation.operation === 'reset') {
        resetDocument(next.actor);
        setRecentW2(null);
      }
      if (operation.operation === 'reset') {
        if (reviewPractice.current) reviewPractice.current.open = false;
        if (hasWalkthrough) setWalkthroughAttempt(attempt => attempt + 1);
        openStep('review');
      }
      return receiptPending ? 'pending' : 'received';
    } catch {
      if (!controller.signal.aborted) setError('retry');
      return controller.signal.aborted ? 'interrupted' : 'unconfirmed';
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(null);
    }
  }

  async function dispatchDirectFile(choice: IntakeFilePickerSelection, fresh: Snapshot, automatic: boolean) {
    if (!nativePicker || !choice.file || !nativePicker.isCurrent(choice) || !pickerTargetAllowed(choice, fresh)) return;
    if (automatic && !nativePicker.claimAutoUpload(choice.id)) {
      setDirectUpload({ requestId: choice.id, target: choice.context.target, state: 'unconfirmed' });
      return;
    }
    const target = choice.context.target;
    setDirectUpload({ requestId: choice.id, target, state: 'uploading' });
    const selected: Selection = { file: choice.file, requestId: choice.id, source: 'file', url: '' };
    const result = await post('upload', () => uploadOperation(selected, target, choice.context.caption, false,
      choice.context.replacesVersionId ?? undefined), { before: fresh, direct: true, access: () => nativePicker.isCurrent(choice) });
    if (['unconfirmed', 'interrupted', 'busy'].includes(result) && nativePicker.isCurrent(choice)) {
      setDirectUpload({ requestId: choice.id, target, state: 'unconfirmed' });
    } else if (result === 'denied' || result === 'changed') {
      nativePicker.clear(choice.id);
      setDirectUpload(null);
    }
  }
  useLayoutEffect(() => { directDispatch.current = dispatchDirectFile; });

  async function retryDirectFile() {
    const choice = nativePicker?.getChoice();
    if (!nativePicker || !choice?.file || choice.context.purpose !== 'upload' || !nativePicker.isCurrent(choice) || pending.current) return;
    const reading = new AbortController(); pending.current = reading; setBusy('upload');
    setDirectUpload({ requestId: choice.id, target: choice.context.target, state: 'uploading' });
    try {
      const fresh = await readJointSnapshot(apiPath, reading.signal, normalDocuments, spouseAccess);
      reading.signal.throwIfAborted();
      if (!nativePicker.isCurrent(choice)) return;
      const received = fresh.failedUpload?.requestId === choice.id
        && sameFileTarget(fresh.failedUpload, choice.context.target);
      const checked = received ? { ...fresh, failedUpload: null } : fresh;
      if (!pickerTargetAllowed(choice, checked)) { nativePicker.clear(choice.id); setError('filesChanged'); return; }
      setSnapshot(fresh); pending.current = null;
      if (received) {
        // This current read confirms the server has the original bytes. Keep
        // the existing receipt-only recovery and release the local File.
        clearFile();
        await post('retry-upload', () => ({ operation: 'retry-upload', requestId: choice.id }), { before: fresh, direct: true });
        return;
      }
      await dispatchDirectFile(choice, fresh, false);
    } catch (error) {
      if (!reading.signal.aborted && error instanceof IntakeRequestError && [401, 403].includes(error.statusCode)) {
        nativePicker.clear(choice.id); setError('denied');
      } else if (!reading.signal.aborted && nativePicker.isCurrent(choice)) {
        setDirectUpload({ requestId: choice.id, target: choice.context.target, state: 'unconfirmed' });
      }
    } finally {
      if (pending.current === reading) pending.current = null;
      if (!reading.signal.aborted) setBusy(null);
    }
  }

  async function handoff(versionId: string) {
    if (!walkthroughApiPath || !walkthroughCaseId || pending.current) return;
    walkthroughRead.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setBusy('handoff');
    setWalkthroughError(null);
    try {
      const response = await fetch(walkthroughApiPath, { method: 'POST', signal: controller.signal, cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation: 'handoff', caseId: walkthroughCaseId, versionId }) });
      const next: Walkthrough & { code?: string } = await response.json();
      controller.signal.throwIfAborted();
      if (response.status === 409 && next.code === 'JOINT_REQUIRED_DOCUMENTS_MISSING' && next.caseId === walkthroughCaseId
        && next.status === 'approved' && missingRequiredSchema.safeParse(next.missingRequired).success) {
        setWalkthrough(next);
        return;
      }
      if (!response.ok) throw new Error('Practice case handoff is unconfirmed');
      if (next.caseId !== walkthroughCaseId || next.status !== 'handed-off' || next.handoff?.caseId !== walkthroughCaseId
        || next.handoff.versionId !== versionId) {
        throw new Error('Practice case handoff receipt is unconfirmed');
      }
      setWalkthrough(next);
    } catch {
      if (!controller.signal.aborted) setWalkthroughError('handoffError');
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(null);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy !== null || !snapshot || error === 'filesChanged') return;
    if (step === 'document' && !validationSchemas.document.safeParse(kind).success) return showValidation('document');
    if (step === 'owner') {
      if (!validationSchemas.owner.safeParse(owner).success) return showValidation('owner');
      if (!canSendFile(snapshot, kind, owner, spouseRecords)) return;
    }
    if (step === 'form' && !validationSchemas.form.safeParse(formNumber).success) return showValidation('form');
    if (step === 'part' && !validationSchemas.part.safeParse(part).success) return showValidation('part');
    if (step === 'caption') {
      const result = validationSchemas.caption.safeParse(caption);
      if (!result.success) return showValidation('caption');
      setCaption(result.data);
    }
    if (step === 'file' || step === 'confirm') {
      const result = validationSchemas.file.safeParse(selection?.file);
      if (!result.success) {
        if (step === 'confirm') openStep(directW2 ? 'add' : 'file');
        return showValidation(selection || validation === 'badFile' ? 'badFile' : 'file');
      }
    }
    if (step !== 'confirm') {
      const next = steps[steps.indexOf(step) + 1];
      if (next) openStep(next);
      return;
    }
    if (!selection || !canSendFile(snapshot, kind, owner, spouseRecords)) return;
    void post('upload', () => uploadOperation(selection, target, caption, failOnce,
      normalDocuments ? currentReplacement(snapshot, target, replacementVersionId) : undefined));
  }

  function permissionHelp(documentKind: Kind) {
    if (spouseRecords) return intakeAnswers?.guided?.joint?.uploadChoice === 'spouse'
      ? intakeLabels[locale].guided.joint.selfUploadPending : labels.spousePermissionPending;
    return snapshot?.actor === 'primary' && documentKind === 'w2' ? labels.noSpousePermission : labels.ownerMustSend;
  }

  function rowFileTarget(group: ChecklistGroup, number = group.formNumber): FileTarget {
    const selected = { owner: group.owner, formNumber: number, source: group.source };
    return { kind: group.kind, ...selected, part: group.kind === 'w2' ? nextPart(selected) : 'whole' };
  }
  function rowFileCaption(selected: FileTarget) {
    if (selected.kind === 'w2') return '';
    const source = selected.source;
    const records = source?.personId === intakeAnswers?.guided?.joint?.spouseId && source?.personId
      ? intakeAnswers?.guided?.joint?.spouseIncome : { businesses, forms1099 };
    const text = source?.type === 'business' ? records?.businesses?.find(row => row.id === source.id)?.name || labels.businessRecords
      : source?.type === 'form1099' ? records?.forms1099?.find(row => row.id === source.id)?.payer?.trim()
        || form1099Label(records?.forms1099?.find(row => row.id === source.id) ?? { id: source.id }) : labels.kinds.support;
    return text.slice(0, 120);
  }
  function startRowFile(group: ChecklistGroup, button: HTMLButtonElement, number = group.formNumber) {
    if (!nativePicker || !previewCaseId || !snapshot || busy !== null || !group.requested || !group.source
      || !canSendFile(snapshot, group.kind, group.owner, spouseRecords) || !canStartOrdinaryUpload(group.owner)
      || group.files.some(file => 'requestId' in file) || walkthrough?.idApproved === false) return;
    const selected = rowFileTarget(group, number);
    clearFile(); addOpener.current = button;
    nativePicker.open({ caseId: previewCaseId, apiPath, target: selected, caption: rowFileCaption(selected),
      ...(spouseAccess ? { spouseInvitationId: spouseAccess.invitationId } : {}),
      fromChecklist: 'upload', replacesVersionId: null, step: 'confirm', purpose: 'upload',
      accept: spouseAccess ? 'application/pdf' : (selected.kind === 'w2' && selected.part !== 'whole' ? photoTypes : acceptedTypes).join(','),
      photoOnly: selected.kind === 'w2' && selected.part !== 'whole' });
  }
  function startCameraForTarget(selected: FileTarget, fileCaption: string, predecessor: string | null = null) {
    if (!snapshot || !phone || busy !== null || !canSendFile(snapshot, selected.kind, selected.owner, spouseRecords)) return;
    clearFile(); setCheckedVersion(null);
    setKind(selected.kind); setOwner(selected.owner); setFormNumber(selected.formNumber); setPart(selected.part);
    setDocumentSource(selected.source); setCaption(fileCaption); setReplacementVersionId(predecessor);
    setFromChecklist(predecessor ? 'replacement' : 'upload'); setSampleFormat('image'); setFailOnce(false);
    setCameraReturn('review'); openStep('camera');
  }
  useLayoutEffect(() => { cameraDispatch.current = startCameraForTarget; });
  function startRowCamera(group: ChecklistGroup, button: HTMLButtonElement, number = group.formNumber) {
    if (!snapshot || !group.requested || group.files.some(file => 'requestId' in file)) return;
    const selected = rowFileTarget(group, number);
    addOpener.current = button; startCameraForTarget(selected, rowFileCaption(selected));
  }
  function directStateForGroup(group: ChecklistGroup) {
    if (!directUpload || group.kind !== directUpload.target.kind || group.owner !== directUpload.target.owner) return null;
    const selected = directUpload.target;
    if (group.source ? !selected.source || sourceKey(group.source) !== sourceKey(selected.source) : selected.source) return null;
    const lastForm = Math.max(...groups.filter(row => row.kind === group.kind && row.owner === group.owner
      && (row.source ? selected.source && sourceKey(row.source) === sourceKey(selected.source) : !selected.source)).map(row => row.formNumber));
    return group.formNumber === selected.formNumber || selected.kind === 'w2' && group.formNumber === lastForm
      && selected.formNumber === lastForm + 1 ? directUpload : null;
  }

  function w2Label(person: Person) {
    return snapshot?.actor === person ? labels.yourW2 : labels.spouseW2;
  }

  function sourceTitle(source: DocumentSource) {
    const spouse = source.personId === intakeAnswers?.guided?.joint?.spouseId ? intakeAnswers?.guided?.joint : undefined;
    const records = spouse ? spouse.spouseIncome : { employers, businesses, forms1099 };
    const person = spouse?.spouseName ? `${spouse.spouseName} · ` : '';
    if (source.type === 'employer') {
      const index = records?.employers?.findIndex(employer => employer.id === source.id) ?? -1;
      if (index < 0) return `${person}${spouse && !spouseAccess ? labels.spouseW2 : labels.yourW2}`;
      const name = records?.employers?.[index].name?.trim() || intakeLabels[locale].guided.employerNumber.replace('{number}', String(index + 1));
      return `${person}W-2 · ${name}`;
    }
    if (source.type === 'form1099') {
      const index = records?.forms1099?.findIndex(form => form.id === source.id) ?? -1;
      const form = records?.forms1099?.[index];
      if (!form) return labels.form1099;
      const number = intakeLabels[locale].guided.form1099Number.replace('{number}', String(index + 1));
      const job = records?.businesses?.find(business => business.id === form.businessId)?.name?.trim();
      return [`${person}${number}`, form1099Label(form), job].filter(Boolean).join(' · ');
    }
    const index = records?.businesses?.findIndex(business => business.id === source.id) ?? -1;
    const name = index < 0 ? null : records?.businesses?.[index]?.name?.trim()
      || intakeLabels[locale].guided.businessNumber.replace('{number}', String(index + 1));
    const record = source.record === 'expenses' ? labels.expenseRecords : labels.incomeRecords;
    return `${person}${name ? `${name} · ${record}` : record}`;
  }

  function form1099Label(form: Form1099) {
    return form.type === 'other' ? labels.otherForm1099
      : !form.type || form.type === 'unsure' ? labels.form1099 : form.type.toUpperCase();
  }

  function renderPrinted1099Choice() {
    if (!configuredEntry || !printed1099 || !snapshot || step !== 'review') return null;
    const forms = groups.flatMap(group => {
      const { source } = group;
      if (!source || source.type !== 'form1099' || !group.requested || !canSendFile(snapshot, group.kind, group.owner, spouseRecords)) return [];
      const records = source.personId ? intakeAnswers?.guided?.joint?.spouseIncome : { forms1099 };
      const form = records?.forms1099?.find(row => row.id === source.id);
      if (!form) return [];
      const current = group.files.filter((file): file is Item => 'versionId' in file && fileSafety(snapshot, file)?.current === true);
      const file = current.length === 1 && current[0].part === 'whole' ? current[0] : undefined;
      const status = file && fileSafety(snapshot, file)?.status;
      const saved = form.staffReadPrintedDetailsVersionId;
      const known = form.type && form.type !== 'unsure' && form.payer?.trim();
      const next = file && !known && !snapshot.failedUpload && status && ['pending', 'processing', 'safe'].includes(status)
        && file.versionId !== saved ? file.versionId : null;
      return saved || next ? [{ source, saved, next, current: file?.versionId }] : [];
    });
    return people.map(owner => {
      const rows = forms.filter(row => (row.source.personId ? 'spouse' : 'primary') === owner);
      if (!rows.length) return null;
      const offered = rows.flatMap(row => row.next ? [{ source: row.source, versionId: row.next }] : []);
      const manual = rows.flatMap(row => row.saved ? [{ source: row.source, versionId: row.saved }] : []);
      const hint = `${addPanelId}-printed-1099-${owner}`;
      const disabled = printed1099.disabled || busy !== null || directUpload !== null;
      return <section key={owner} data-guided-printed-1099={owner} aria-label={labels.printed1099Action}
        className='grid min-w-0 justify-items-start gap-2'>
        <p id={hint} className='text-sm text-muted-foreground'>{labels.printed1099Hint}</p>
        <ul className='list-disc ps-5 text-sm'>
          {rows.map(row => <li key={sourceKey(row.source)}>
            {sourceTitle(row.source)}
            {row.saved && <small className='block text-muted-foreground'>
              {row.saved === row.current ? labels.printed1099Saved : labels.printed1099Changed}
            </small>}
          </li>)}
        </ul>
        <div className='account-action-row'>
          {offered.length > 0 && <Button type='button' variant='secondary' data-guided-printed-1099-action
            disabled={disabled} aria-describedby={hint} onClick={() => printed1099.choose(offered, 'staff')}>{labels.printed1099Action}</Button>}
          {manual.length > 0 && <Button type='button' variant='secondary' data-guided-printed-1099-manual
            disabled={disabled} aria-describedby={hint} onClick={() => printed1099.choose(manual, 'manual')}>{labels.printed1099Manual}</Button>}
        </div>
      </section>;
    });
  }

  const documentDetails: string[] = [w2Label(target.owner)];
  if (target.formNumber === 2) documentDetails.push(labels.secondForm);
  if (fromChecklist === 'replacement' && target.part !== 'whole') documentDetails.push(partLabel(labels, target.part));
  const formAndPage = `${labels.formNumber.replace('{number}', String(target.formNumber))} · ${w2FileLabel(labels, target.part, selection?.file.type)}`;
  const documentName = directW2 && target.source ? `${sourceTitle(target.source)} · ${formAndPage}`
    : target.source ? sourceTitle(target.source)
    : target.kind === 'w2' ? documentDetails.join(' · ') : labels.kinds.support;
  const checklistTitleId = step === 'review' ? 'practice-joint-step-title' : 'practice-joint-checklist-title';
  const ChecklistHeading = guided ? 'h3' : 'h2';
  const DocumentHeading = guided ? 'h4' : 'h3';
  const operationError = error && !directUpload && <p data-joint-error className='account-status' data-tone='error' role='alert'>{labels[error]}</p>;

  const questionGroups = configuredEntry && questionUpload ? groups.filter(group => group.requested && group.source
    && sourceKey(group.source) === sourceKey(questionUpload.source)) : [];
  const questionUploadPending = questionGroups.some(group => group.files.some(file => 'requestId' in file));
  function closeQuestionUpload() {
    const scoped = questionScope.current;
    if (!scoped || busy !== null || pending.current) return;
    const held = nativePicker?.getChoice();
    if (held?.context.apiPath === apiPath && held.context.caseId === previewCaseId && held.context.target.source
      && sourceKey(held.context.target.source) === sourceKey(scoped.source)) {
      nativePicker?.clear(held.id);
      restoredPicker.current = null;
      setDirectUpload(null); setSelection(null);
      if (filePicker.current) filePicker.current.value = '';
      if (cameraPicker.current) cameraPicker.current.value = '';
    }
    questionReceipt.current = null;
    scoped.close();
  }
  function focusQuestionUpload(opening = false) {
    if (!questionUpload || !questionPanel.current) return;
    const key = sourceKey(questionUpload.source);
    if (!opening && focusedQuestionSource.current === key) return;
    const action = questionPanel.current.querySelector<HTMLButtonElement>('[data-joint-upload-file]:enabled');
    if (!action) {
      if (opening) stepHeading.current?.focus({ preventScroll: true });
      return;
    }
    focusedQuestionSource.current = key;
    // A delayed read may reveal the row after the person has moved to Back or
    // recovery. Only replace our initial loading-heading focus in that case.
    if (!opening && questionPanel.current.contains(document.activeElement) && document.activeElement !== stepHeading.current) return;
    action.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    if (!questionUpload) focusedQuestionSource.current = null;
    else if (step === 'review' && !checkedVersion) focusQuestionUpload();
  });
  useEffect(() => {
    const confirmed = questionReceipt.current;
    if (!confirmed) return;
    if (!questionUpload || confirmed.source !== sourceKey(questionUpload.source)) {
      questionReceipt.current = null;
      return;
    }
    if (!snapshot || busy !== null || pending.current || step !== 'review' || error || checkedVersion
      || directUpload?.state === 'unconfirmed' || questionUploadPending) return;
    const file = snapshot.items.find(item => item.versionId === confirmed.versionId);
    if (!file?.source || sourceKey(file.source) !== confirmed.source) return;
    if (fileSafety(snapshot, file)?.current === false) {
      questionReceipt.current = null;
      return;
    }
    if (file.kind === 'w2' && !hasCompleteGuidedW2Parts(snapshot.items.filter(item => item.kind === 'w2'
      && item.owner === file.owner && item.formNumber === file.formNumber && item.source
      && sourceKey(item.source) === confirmed.source && fileSafety(snapshot, item)?.current !== false).map(item => item.part))) return;
    questionReceipt.current = null;
    questionUpload.close();
  }, [busy, checkedVersion, directUpload, error, questionUploadPending, questionUpload, snapshot, step]);

  if (standalone && !snapshot && !error) {
    return <div data-joint-checklist-loading><p className='sr-only' role='status'>{labels.loading}</p></div>;
  }

  function isRecentGroup(group: ChecklistGroup) {
    return !snapshot?.failedUpload && group.kind === 'w2' && recentW2?.owner === group.owner
      && recentW2.formNumber === group.formNumber
      && (group.source ? recentW2.source && sourceKey(recentW2.source) === sourceKey(group.source) : !recentW2.source);
  }

  const receivedGroups = guided ? groups.filter(group => {
    if (selectedChecks && group.requested) return false;
    if (configuredEntry && group.requested && (isRecentGroup(group) || directStateForGroup(group)
      || group.files.some(file => 'versionId' in file && file.versionId === recentDirectVersion))) return false;
    if (group.files.some(file => 'requestId' in file)) return false;
    const files = group.files.filter(file => 'versionId' in file);
    return group.kind === 'w2' ? hasCompleteGuidedW2Parts(files.map(file => file.part)) : files.length > 0;
  }) : [];
  const receivedKeys = new Set(receivedGroups.map(group => group.key));
  const visibleGroups = guided ? groups.filter(group => !receivedKeys.has(group.key)) : groups;
  const receivedFileCount = receivedGroups.reduce((count, group) => count + group.files.filter(file => 'versionId' in file).length, 0);
  const renderGroup = (group: ChecklistGroup) => {
    if (!snapshot) return null;
    const records = group.source?.personId !== undefined && group.source.personId === intakeAnswers?.guided?.joint?.spouseId
      ? intakeAnswers?.guided?.joint?.spouseIncome : { employers, businesses, forms1099 };
    const requested = group.source ? group.requested && group.source.type === 'employer'
      && group.source.id === employers?.[0]?.id : employers === undefined && group.kind === 'w2' && group.formNumber === 1;
    const historical = group.source ? !group.requested
      : (employers !== undefined || w2Requested === false) && group.kind === 'w2';
    const allowed = canSendFile(snapshot, group.kind, group.owner, spouseRecords);
    const canAdd = canStartOrdinaryUpload(group.owner) && (!spouseAccess || Boolean(nativePicker) && !group.files.length);
    const needsOtherFiler = !allowed && (!jointWalkthrough || canAdd || replacementFile?.owner === group.owner);
    const hasReceipt = group.files.some(file => 'versionId' in file);
    const receivedFiles = group.files.filter(file => 'versionId' in file);
    const failedFiles = group.files.filter(file => 'requestId' in file);
    const hasFailure = group.files.some(file => 'requestId' in file);
    const isRecentW2 = isRecentGroup(group);
    const addW2 = group.owner === snapshot.actor ? labels.addYourW2 : labels.addSpouseW2;
    const inline = configuredEntry && group.kind === 'w2' && group.source?.type === 'employer' && group.requested === true;
    const formFamily = inline ? groups.filter(candidate => candidate.source && sourceKey(candidate.source) === sourceKey(group.source!)) : [];
    const newForm = inline && hasReceipt && group.formNumber === Math.max(...formFamily.map(candidate => candidate.formNumber))
      && group.formNumber < guidedIntakeMaximumReceipts ? group.formNumber + 1 : null;
    const newFormKey = `${group.key}:new`;
    const openingNew = inline && inlineTarget === newFormKey;
    const directTarget = rowFileTarget(group, openingNew && newForm ? newForm : group.formNumber);
    const nativeRowEnabled = configuredEntry && nativePicker && group.requested && group.source
      && !historical && canAdd && allowed && !hasFailure;
    const addingHere = inline && inlineTarget === group.key;
    const addLabel = !hasReceipt ? addW2 : inline || nextPart(group) !== 'whole' ? labels.addPage : labels.editW2;
    const title = inline && group.source && formFamily.length > 1
      ? `${sourceTitle(group.source)} · ${labels.formNumber.replace('{number}', String(group.formNumber))}`
      : group.source ? sourceTitle(group.source)
      : requested ? w2Label(group.owner) : formLabel(labels, group.kind, group.formNumber);
    const formSender = group.source?.type === 'form1099'
      ? records?.forms1099?.find(form => form.id === group.source?.id)?.payer?.trim() : undefined;
    const rowDirect = directStateForGroup(group);
    const titleId = group.source ? `practice-source-${group.source.personId ?? 'primary'}-${group.source.id}-${group.source.record}-${group.formNumber}`
      : group.kind === 'w2' ? `practice-joint-${group.owner}-w2-${group.formNumber}` : undefined;
    const fileChoices = inline && allowed && canAdd && !hasFailure && step === 'add' && <div
      id={addPanelId} data-w2-add-options role='group' aria-labelledby={titleId}
      className='grid min-w-0 justify-items-start gap-2 border-t border-border pt-2' onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); closeComposer(); }
      }}>
      {hasReceipt && <p data-w2-upload-target className='text-sm font-semibold'>{formAndPage}</p>}
      <div className='account-action-row'>
        {phone && <Button type='button' data-w2-scan onClick={() => openCamera('add')}>
          <Camera aria-hidden='true' className='size-4' />{labels.scanPage}
        </Button>}
        <Button type='button' variant={phone ? 'secondary' : 'primary'} data-w2-choose-file
          onClick={chooseNativeFile}>{part === 'whole' ? labels.file : labels.choosePhoto}</Button>
        <input hidden id='practice-joint-file' type='file' ref={filePicker} data-joint-file
          accept={(part === 'whole' ? acceptedTypes : photoTypes).join(',')} aria-label={part === 'whole' ? labels.file : labels.choosePhoto}
          onChange={event => selectFile(event.currentTarget.files?.[0] ?? null, 'file')} />
      </div>
      {!phone && phoneHandoff && group.source && phoneHandoff.caseId === previewCaseId &&
        <W2PhoneHandoff origin={phoneHandoff.origin} locale={locale} caseId={phoneHandoff.caseId}
          selection={{ sourceId: group.source.id, personId: group.source.personId,
            ...(hasReceipt && { slot: { formNumber: target.formNumber, part: target.part,
              ...(replacementVersionId && { replacesVersionId: replacementVersionId }) } }) }} />}
      {validation && <p id={validationId} role='alert' data-joint-validation>{labels.validation[validation]}</p>}
    </div>;
    const renderFile = (file: Item | FailedUpload) => 'versionId' in file
      ? <li key={file.versionId} data-joint-item data-kind={file.kind} data-owner={file.owner}
          data-uploader={file.uploadedBy} data-version-id={file.versionId} data-form-number={file.formNumber}
          data-source-id={file.source?.id} data-source-type={file.source?.type} data-record={file.source?.record}
          data-part={file.part} data-content-type={file.contentType} data-receipt-version-id={file.receipt?.versionId}>
          {file.kind === 'w2' && <p>{configuredEntry ? w2FileLabel(labels, file.part, file.contentType) : partLabel(labels, file.part)}
            {file.contentType === 'application/pdf' ? ' · PDF' : ''}</p>}
          {file.caption && <p className='wrap-anywhere'>{file.caption}</p>}
          <p>{labels.uploadedBy} · {labels.people[file.uploadedBy]}</p>
          <p data-joint-safety-state={hasDocumentSafety ? fileSafety(snapshot, file)?.status ?? 'pending' : undefined}
            role={hasDocumentSafety ? 'status' : undefined}>{hasDocumentSafety
              ? fileSafety(snapshot, file)?.current === false ? labels.Safety.earlier
                : labels.Safety[fileSafety(snapshot, file)?.status ?? 'pending']
              : guided ? labels.reviewFileStatus : walkthrough?.versions.find(version => version.versionId === file.versionId)?.safety === 'simulated-safe'
            ? labels.walkthrough.safetyComplete : walkthroughTarget && file.versionId !== walkthrough?.currentVersionId
              ? labels.walkthrough.received : labels.safety}</p>
          {hasDocumentSafety && !selectedChecks && <Button type='button' variant='secondary' data-joint-refresh-safety={file.versionId}
            disabled={busy !== null} onClick={refreshFileStatus}>{labels.Safety.refresh}</Button>}
          {hasDocumentSafety && !historical && !error && !statusUnavailable
            && fileSafety(snapshot, file)?.status === 'safe'
            && fileSafety(snapshot, file)?.current === true && fileSafety(snapshot, file)?.preview && <Button
              type='button' variant='secondary' data-joint-view-checked={file.versionId} disabled={busy !== null}
              onClick={event => setCheckedVersion({ versionId: file.versionId, previewId: fileSafety(snapshot, file)!.preview!.id,
                opener: event.currentTarget })}>
              {labels.Safety.preview}</Button>}
          {hasDocumentSafety && !spouseAccess && !historical && allowed && fileSafety(snapshot, file)?.current === true && <>
            <Button type='button' variant='secondary' data-joint-replace-current={file.versionId}
              data-w2-form={inline ? file.formNumber : undefined} data-w2-part={inline ? file.part : undefined}
              {...(inline && addTriggerProps(file.versionId, true))}
              disabled={busy !== null || Boolean(snapshot.failedUpload)} onClick={event => {
                if (inline && inlineTarget === file.versionId) { closeComposer(); return; }
                if (inline && !recordAddOpener(file.versionId, event.currentTarget)) return;
                replaceFile(file);
              }}>{inlineTarget === file.versionId ? labels.close : inline && file.contentType !== 'application/pdf'
                ? labels.retakePage.replace('{number}', file.part === 'whole' ? '1' : file.part.slice(5)) : labels.Safety.replace}</Button>
            {inlineTarget === file.versionId && fileChoices}
          </>}
        </li>
      : <li key={file.requestId} data-joint-failed data-kind={file.kind} data-owner={file.owner}
          data-form-number={file.formNumber} data-part={file.part} data-content-type={file.contentType}
          data-source-id={file.source?.id} data-source-type={file.source?.type} data-record={file.source?.record}
          data-request-id={file.requestId} className='space-y-2'>
          {normalDocuments && file.kind === 'w2' && <p>{w2FileLabel(labels, file.part, file.contentType)}</p>}
          <p role='status'>{normalDocuments ? labels.uploadAwaitingReceipt : file.part === 'page-2' ? labels.pageTwoFailed
            : file.part === 'page-1' ? labels.pageOneFailed : labels.uploadFailed}</p>
          {snapshot.items.length > 0 && <p>{labels.otherFilesSaved}</p>}
          <Button data-joint-retry variant='secondary' disabled={busy !== null || !allowed || Boolean(file.source && !group.requested)}
            onClick={() => { void post('retry-upload', () => ({ operation: 'retry-upload', requestId: file.requestId })); }}>
            {normalDocuments ? (busy === 'retry-upload' ? labels.savingReceipt : intakeLabels[locale].retry)
              : busy === 'retry-upload' ? labels.uploading : file.part === 'page-2' ? labels.retryPageTwo
              : file.part === 'page-1' ? labels.retryPageOne : labels.retryFile}
          </Button>
        </li>;
    return <li key={group.key} data-joint-form data-kind={group.kind} data-owner={group.owner}
      data-w2-source={inline ? group.source?.id : undefined} data-w2-person={inline ? group.source?.personId ?? '' : undefined}
      data-source-id={group.source?.id} data-source-type={group.source?.type} data-record={group.source?.record}
      data-guided-business-records={group.source?.type === 'business' && group.requested
        && group.source.id === businesses?.[0]?.id && group.source.record === 'income' ? '' : undefined}
      data-joint-receipt-history={historical ? '' : undefined}
      data-form-number={group.formNumber} className={guided ? 'guided-document-card grid min-w-0 content-start gap-2'
        : 'grid min-w-0 gap-1 border-b border-border pb-2'}>
      <div className='flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1'>
        {(standalone || guided) && <span data-joint-document-icon aria-hidden='true'
          className='inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground'>
          {group.kind === 'w2' && group.owner === 'spouse'
            ? <Files className='size-4' strokeWidth={guided ? 1.5 : undefined} />
            : <FileText className='size-4' strokeWidth={guided ? 1.5 : undefined} />}
        </span>}
        <div className='min-w-0 grow'>
          <DocumentHeading id={titleId} tabIndex={inline ? -1 : undefined} className='font-semibold'>{title}</DocumentHeading>
          {formSender && <p data-guided-form-sender className='text-sm text-muted-foreground'>{labels.formSender.replace('{name}', formSender)}</p>}
          {historical && <p className='text-sm text-muted-foreground'>{labels.sentEarlier}</p>}
          {allowed && group.files.length === 0 && <p className='text-sm text-muted-foreground'>{labels.stillNeeded}</p>}
          {guided && hasReceipt && <p data-joint-receipt-summary className='text-sm text-muted-foreground'>
            {receivedFiles.length === 1 ? labels.receivedFile : labels.receivedFiles.replace('{count}', String(receivedFiles.length))}
          </p>}
          {nativeRowEnabled && group.kind === 'w2' && (hasReceipt || openingNew) && <p data-w2-upload-target className='text-sm'>
            {labels.formNumber.replace('{number}', String(directTarget.formNumber))} · {partLabel(labels, directTarget.part)}
          </p>}
        </div>
        {configuredEntry && nativePicker && group.requested && group.source && !historical ? <div className='flex min-w-0 basis-full flex-wrap items-center gap-2'>
          {canAdd && allowed && !hasFailure && <>
            <Button type='button' variant='secondary' data-joint-upload-file data-guided-source-action={group.key}
              data-guided-add-employer={group.source.type === 'employer' ? group.source.id : undefined}
              data-guided-add-record={group.source.type === 'business' ? group.source.id : undefined} data-record={group.source.record}
              data-guided-add-business={group.source.type === 'business' && group.source.id === businesses?.[0]?.id && group.source.record === 'income' ? '' : undefined}
              data-guided-add-1099={group.source.type === 'form1099' ? group.source.id : undefined}
              data-w2-choose-file={group.kind === 'w2' ? '' : undefined}
              data-w2-first-upload={group.kind === 'w2' && !hasReceipt ? '' : undefined}
              data-w2-form={group.kind === 'w2' ? directTarget.formNumber : undefined}
              data-w2-part={group.kind === 'w2' ? directTarget.part : undefined}
              disabled={busy !== null} aria-label={`${labels.uploadFile} · ${title}`}
              aria-describedby={`${titleId} ${checklistTitleId}-upload-hint`}
              onClick={event => startRowFile(group, event.currentTarget, directTarget.formNumber)}>
              {labels.uploadFile}
            </Button>
            {phone && !spouseAccess && <Button type='button' variant='secondary' data-joint-scan-page data-w2-scan={group.kind === 'w2' ? '' : undefined}
              disabled={busy !== null} aria-label={`${labels.scanPage} · ${title}`} aria-describedby={titleId}
              onClick={event => startRowCamera(group, event.currentTarget, directTarget.formNumber)}>
              <Camera aria-hidden='true' className='size-4' />{labels.scanPage}
            </Button>}
          </>}
        </div> : <>
        {!historical && canAdd && allowed && group.kind === 'w2' && (requested || !hasFailure) &&
          <div className={inline && hasReceipt ? 'col-span-full flex min-w-0 flex-wrap items-center gap-2 [&>button]:max-w-full'
            : guided ? 'flex min-w-0 basis-full flex-wrap items-center gap-2 sm:basis-auto [&>button]:max-w-full' : 'contents'}
            data-w2-page-actions={inline && hasReceipt ? '' : undefined}>
            <Button
              data-joint-request={requested ? group.owner : undefined} data-joint-add-file={isRecentW2 ? '' : undefined}
              data-guided-add-employer={group.source?.type === 'employer' ? group.source.id : undefined}
              data-guided-source-action={group.source ? group.key : undefined}
              data-w2-form={inline ? group.formNumber : undefined} data-w2-part={inline ? nextPart(group) : undefined}
              data-w2-first-upload={inline && !hasReceipt ? '' : undefined}
              variant='secondary' disabled={busy !== null || hasFailure || walkthrough?.idApproved === false}
              data-joint-add-close={addingHere ? '' : undefined} aria-label={addingHere ? labels.close : addLabel}
              aria-describedby={titleId} {...addTriggerProps(group.key, inline)} onClick={event => {
                if (addingHere) { closeComposer(); return; }
                if (group.source) openSourceGroup(group, event.currentTarget);
                else if (recordAddOpener(group.key, event.currentTarget)) addFile(group);
              }}>
              {addingHere ? labels.close : inline && hasReceipt ? labels.anotherPage : guided ? addLabel : hasReceipt ? addLabel : labels.addW2}
            </Button>
            {newForm && !hasFailure && <Button type='button' variant='secondary'
              data-w2-new-form data-w2-form={newForm} data-w2-part='whole' disabled={busy !== null}
              aria-describedby={titleId} {...addTriggerProps(newFormKey, true)} onClick={event => {
                if (openingNew) { closeComposer(); return; }
                if (recordAddOpener(newFormKey, event.currentTarget)) addFile({ ...group, formNumber: newForm });
              }}>{openingNew ? labels.close : labels.startNewW2}</Button>}
          </div>}
        {!historical && canAdd && allowed && group.source?.type === 'business' && <Button
          data-guided-add-record={group.source.id} data-record={group.source.record}
          data-guided-source-action={group.key}
          data-guided-add-business={group.source.id === businesses?.[0]?.id && group.source.record === 'income' ? '' : undefined}
          variant='secondary' className='basis-full sm:basis-auto' disabled={busy !== null || hasFailure}
          aria-label={`${labels.addBusinessRecords} · ${title}`} aria-describedby={titleId}
          {...addTriggerProps(group.key)} onClick={event => {
            openSourceGroup(group, event.currentTarget);
          }}>{labels.addBusinessRecords}</Button>}
        {!historical && canAdd && allowed && group.source?.type === 'form1099' && <Button
          data-guided-add-1099={group.source.id} data-guided-source-action={group.key}
          variant='secondary' className='basis-full sm:basis-auto' disabled={busy !== null || hasFailure}
          aria-label={`${labels.addForm1099} · ${title}`} aria-describedby={titleId}
          {...addTriggerProps(group.key)} onClick={event => {
            openSourceGroup(group, event.currentTarget);
          }}>{labels.addForm1099}</Button>}
        </>}
      </div>
      {nativeRowEnabled && (newForm || (!phone && phoneHandoff && group.source?.type === 'employer'
        && phoneHandoff.caseId === previewCaseId)) && <div className='flex min-w-0 flex-wrap items-center gap-2'>
            {newForm && <Button type='button' variant='secondary' data-w2-new-form data-w2-form={newForm} data-w2-part='whole'
              disabled={busy !== null} aria-describedby={titleId} onClick={event => {
                if (openingNew) { closeComposer(); return; }
                if (recordAddOpener(newFormKey, event.currentTarget)) addFile({ ...group, formNumber: newForm });
              }}>{openingNew ? labels.close : labels.startNewW2}</Button>}
            {!phone && phoneHandoff && group.source?.type === 'employer' && phoneHandoff.caseId === previewCaseId &&
              <W2PhoneHandoff origin={phoneHandoff.origin} locale={locale} caseId={phoneHandoff.caseId}
                selection={{ sourceId: group.source.id, personId: group.source.personId,
                  ...(hasReceipt && { slot: { formNumber: directTarget.formNumber, part: directTarget.part } }) }} />}
      </div>}
      {!nativePicker && (addingHere || openingNew) && fileChoices}
      {rowDirect && <div data-direct-upload-state={rowDirect.state} className='grid gap-2'>
        <p role={rowDirect.state === 'unconfirmed' ? 'alert' : 'status'}>
          {rowDirect.state === 'unconfirmed' ? labels.uploadUnconfirmed : labels.uploadingFile}
        </p>
        {rowDirect.state === 'unconfirmed' && <Button type='button' variant='secondary' data-direct-upload-retry
          disabled={busy !== null} aria-describedby={titleId} onClick={() => void retryDirectFile()}>{intakeLabels[locale].retry}</Button>}
      </div>}
      {needsOtherFiler && <p data-joint-unavailable={group.owner} className='text-sm text-muted-foreground'>
        {spouseRecords ? permissionHelp(group.kind)
          : group.kind === 'w2' && snapshot.actor === 'primary' ? labels.spouseCanSend : labels.spouseMustSend}
      </p>}
      {group.source?.type === 'business' && group.requested && group.source.record === 'income' && <>
        <p data-guided-business-review='tax-team-review' className='text-sm text-muted-foreground'>{labels.businessReview}</p>
        {businesses?.find(business => business.id === group.source?.id)?.has1099 === 'no'
          && <p data-guided-business-no-1099 className='text-sm text-muted-foreground'>{labels.noBusiness1099}</p>}
      </>}
      {guided ? <>
        {hasReceipt && selectedChecks && !historical
          ? <ul className='grid min-w-0 list-none gap-2'>{receivedFiles.map(renderFile)}</ul>
          : hasReceipt && <>
          <IntakeDisclosure data-joint-receipt-details className='guided-document-receipts group/receipts min-w-0'>
            <summary data-joint-receipt-details-toggle aria-label={`${labels.receiptDetails} · ${title}`}
              className='flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm font-semibold [&::-webkit-details-marker]:hidden'>
              <span>{labels.receiptDetails}<small data-joint-receipt-safety className='block font-normal text-muted-foreground'>{labels.reviewFileStatus}</small></span>
              <IntakeDisclosureAction locale={locale} />
            </summary>
            <ul className='grid min-w-0 list-disc gap-2 ps-5'>{receivedFiles.map(renderFile)}</ul>
          </IntakeDisclosure>
        </>}
        {failedFiles.length > 0 && <ul className='grid min-w-0 list-disc gap-2 ps-5'>{failedFiles.map(renderFile)}</ul>}
      </> : group.files.length > 0 && <ul className='grid min-w-0 list-disc gap-2 ps-5'>{group.files.map(renderFile)}</ul>}
    </li>;
  };

  const content = <>
    <div data-joint-preview-host ref={attachDialogHost} className='contents' />
      {questionUpload && dialogHost && <Dialog open={step === 'review' && !checkedVersion} onOpenChange={open => {
        if (!open) closeQuestionUpload();
      }}>
        <DialogContent ref={questionPanel} container={dialogHost} data-guided-question-upload data-intake-activity
          aria-busy={!snapshot || busy !== null}
          className='grid max-h-[calc(100dvh_-_2rem)] w-[min(40rem,calc(100%_-_2rem))] min-w-0 gap-3 overflow-y-auto rounded-lg border border-border bg-background p-4 text-foreground shadow-lg'
          onEscapeKeyDown={event => { if (busy !== null) event.preventDefault(); }}
          onOpenAutoFocus={event => { event.preventDefault(); focusQuestionUpload(true); }}
          onCloseAutoFocus={event => event.preventDefault()}>
          <DialogTitle id={checklistTitleId} ref={stepHeading} tabIndex={-1} className='text-lg font-semibold'>
            {sourceTitle(questionUpload.source)}
          </DialogTitle>
          <DialogDescription>{labels.uploadFileHint}</DialogDescription>
          {operationError}
          {!snapshot ? error
            ? <Button variant='secondary' onClick={() => { setError(null); setLoadAttempt(attempt => attempt + 1); }}>{labels.reload}</Button>
            : <p role='status'>{labels.loading}</p>
            : questionGroups.length > 0
              ? <ul className='guided-document-cards grid min-w-0 gap-3'>{questionGroups.map(renderGroup)}</ul>
              : <p role='alert' className='account-status' data-tone='error'>{labels.denied}</p>}
          <Button type='button' variant='secondary' disabled={busy !== null} onClick={closeQuestionUpload}>{labels.back}</Button>
        </DialogContent>
      </Dialog>}
    {!questionUpload && step !== 'confirm' && operationError}
    {!questionUpload && step === 'review' && selectedChecks && (statusUnavailable || error === 'loadError') && <div className='grid justify-items-start gap-2'>
      {statusUnavailable && <p className='account-status' role='status'>{labels.Safety.delayed}</p>}
      <Button type='button' variant='secondary' data-joint-refresh-safety
        disabled={busy !== null} onClick={refreshFileStatus}>{labels.Safety.refresh}</Button>
    </div>}
    {step === 'review' && validation && <p id={validationId} data-joint-validation role='alert' className='account-status' data-tone='error'>{labels.validation[validation]}</p>}
    {!questionUpload && !snapshot && (error
      ? <Button variant='secondary' onClick={() => { setError(null); setLoadAttempt(attempt => attempt + 1); }}>{labels.reload}</Button>
      : <p role='status'>{labels.loading}</p>)}
    {snapshot && <section ref={panel} data-joint-step={step} className='grid min-w-0 gap-2'>
      {step === 'camera' && normalDocuments && dialogHost && <Dialog open onOpenChange={open => {
        if (!open) openStep(cameraReturn);
      }}>
        <DialogContent container={dialogHost} data-intake-camera-dialog
          aria-labelledby='practice-joint-step-title' aria-describedby='intake-camera-instructions'
          onOpenAutoFocus={event => { event.preventDefault(); stepHeading.current?.focus({ preventScroll: true }); }}
          onCloseAutoFocus={event => event.preventDefault()}>
          <DialogTitle id='practice-joint-step-title' ref={stepHeading} tabIndex={-1}>{directW2 ? labels.scanPage : labels.steps.camera}</DialogTitle>
          <p data-joint-camera-target>{documentName}</p>
          <DialogDescription id='intake-camera-instructions' data-joint-camera-instructions>
            {labels.BrowserCamera.instructions}
          </DialogDescription>
          <div data-joint-camera-panel className='grid min-w-0 gap-3'>
            {directW2 && <input type='file' hidden ref={filePicker} data-camera-fallback-file
              accept={(part === 'whole' ? acceptedTypes : photoTypes).join(',')}
              onChange={event => selectFile(event.currentTarget.files?.[0] ?? null, 'file')} />}
            <DocumentCamera key={JSON.stringify([apiPath, snapshot.actor, target.owner, target.source?.type,
              target.source?.id, target.source?.personId, target.source?.record, target.kind, target.formNumber,
              target.part, replacementVersionId, snapshot.onBehalfAllowed])}
              labels={labels.BrowserCamera} retakeLabel={labels.cameraRetake} autoStart={directW2} maxFileBytes={maxFileBytes}
              onPermissionInterrupted={directW2 && cameraBinding && documentSource ? granted =>
                rememberCameraPermission(cameraBinding, { sourceId: documentSource.id, personId: documentSource.personId,
                  slot: { formNumber, part, ...(replacementVersionId && { replacesVersionId: replacementVersionId }) } }, granted)
                : undefined}
              onCapture={(file, corners) => selectFile(file, 'camera', corners)}
              onChooseFile={() => { if (directW2) chooseNativeFile(); else openStep('file'); }} />
            {validation && <p id={validationId} role='alert' data-joint-validation>{labels.validation[validation]}</p>}
            <Button type='button' variant='secondary' data-joint-back onClick={() => openStep(cameraReturn)}>{labels.back}</Button>
          </div>
        </DialogContent>
      </Dialog>}
      {step === 'camera' && !normalDocuments && <>
        {standalone
          ? <h1 id='practice-joint-step-title' ref={stepHeading} tabIndex={-1}>{labels.steps.camera}</h1>
          : <h2 id='practice-joint-step-title' ref={stepHeading} tabIndex={-1}>{labels.steps.camera}</h2>}
        <p data-joint-camera-target title={documentName} className='truncate text-sm text-muted-foreground'>{documentName}</p>
      </>}
      {step === 'camera' && !normalDocuments && <div data-joint-camera-panel className='grid min-w-0 gap-3'>
        <input id='practice-joint-camera' type='file' data-joint-camera data-joint-camera-input ref={cameraPicker} hidden
          accept={photoTypes.join(',')} capture='environment' onChange={event => {
            const photo = event.currentTarget.files?.[0] ?? null;
            event.currentTarget.value = '';
            selectFile(photo, 'camera');
          }} />
        <Popover.Root>
          <Popover.Trigger asChild>
            <Button type='button' variant='secondary' data-joint-camera-hint className='justify-self-start'>{labels.cameraHint}</Button>
          </Popover.Trigger>
          <Popover.Content data-joint-camera-hint-content sideOffset={6} align='start' collisionPadding={12}
            aria-label={labels.cameraHint} aria-describedby='practice-joint-camera-hint-copy'
            className='z-30 grid w-72 max-w-[calc(100vw_-_1.5rem)] gap-2 rounded-lg border border-border bg-background p-3 text-sm text-foreground'>
            <div id='practice-joint-camera-hint-copy' className='grid gap-1'>
              <p>{labels.cameraCorners}</p>
              <p>{labels.cameraSteady}</p>
            </div>
            <Popover.Close asChild><Button type='button' variant='secondary' data-joint-camera-hint-close
              className='justify-self-start'>{labels.cameraCloseHint}</Button></Popover.Close>
          </Popover.Content>
        </Popover.Root>
        {validation && <p id={validationId} data-joint-validation role='alert' className='account-status' data-tone='error'>
          {labels.validation[validation]}
        </p>}
        <div className='account-action-row' data-joint-camera-controls>
          <Button type='button' data-joint-camera-launch data-joint-answer ref={cameraLaunch} {...fieldStatus}
            onClick={() => cameraPicker.current?.click()}>
            <Camera aria-hidden='true' className='size-4 shrink-0' />
            {labels.cameraLaunch}
          </Button>
          {practiceControls && <Button type='button' variant='secondary' data-joint-camera-sample onClick={loadCameraSample}>{labels.cameraSample}</Button>}
        </div>
        <div className='account-action-row' data-joint-camera-exit>
          <Button type='button' variant='secondary' data-joint-camera-choose-file
            onClick={() => openStep('file')}>{labels.cameraChooseFile}</Button>
          <Button type='button' variant='secondary' data-joint-back onClick={() => openStep(cameraReturn)}>{labels.back}</Button>
        </div>
      </div>}
      <div data-joint-inline-uploads hidden={step === 'camera'}>
        <div className='grid min-w-0 gap-2'>
          {composerStep && dialogHost && <Dialog open onOpenChange={onComposerOpenChange}>
          <DialogContent container={dialogHost} id={addPanelId} data-joint-add-dialog overlayClassName='joint-add-backdrop'
            aria-labelledby='practice-joint-step-title' aria-describedby={undefined} {...composerFocus}>
          <div data-joint-composer className='grid min-w-0 gap-2'>
            <div className='flex min-w-0 items-start justify-between gap-3'>
              <DialogTitle id='practice-joint-step-title' ref={stepHeading} tabIndex={-1} className='font-semibold'>
                {labels.steps[composerStep]}
              </DialogTitle>
              <Button type='button' variant='secondary' size='icon' className='shrink-0' data-joint-add-close
                aria-label={labels.close} onClick={closeComposer}>
                <X aria-hidden='true' className='size-4' />
              </Button>
            </div>
            {(step === 'form' || step === 'part' || step === 'caption' || step === 'file') && <p
              data-joint-file-target={step === 'file' ? '' : undefined} title={documentName}
              className='truncate text-sm text-muted-foreground'>{documentName}</p>}
            <form className='grid min-w-0 max-w-160 gap-2' noValidate onSubmit={submit}>
              {step === 'document' && <div className='account-intake-field'>
                <label htmlFor='practice-joint-kind' className='sr-only'>{labels.steps.document}</label>
                <select id='practice-joint-kind' data-joint-kind data-joint-answer value={kind} {...fieldStatus} onChange={event => {
                  const next = event.currentTarget.value as Kind;
                  if (next !== kind) clearFile();
                  setKind(next);
                  setValidation(null);
                }}>
                  <option value='w2'>{labels.kinds.w2}</option>
                  <option value='support'>{labels.kinds.support}</option>
                </select>
              </div>}
              {step === 'owner' && <>
                <div className='account-intake-field'>
                  <label htmlFor='practice-joint-owner' className='sr-only'>{labels.steps.owner}</label>
                  <select id='practice-joint-owner' data-joint-owner data-joint-answer value={owner} {...fieldStatus} onChange={event => {
                    const next = event.currentTarget.value as Person;
                    if (next !== owner) clearFile();
                    setOwner(next);
                    setValidation(null);
                  }}>
                    {people.map(person => <option key={person} value={person}>
                      {snapshot.actor === person ? labels.myself : labels.mySpouse}
                    </option>)}
                  </select>
                </div>
                {!canSendFile(snapshot, kind, owner, spouseRecords) && <p className='account-status'>{permissionHelp(kind)}</p>}
              </>}
              {step === 'form' && <div className='account-intake-field'>
                <label htmlFor='practice-joint-form-number' className='sr-only'>{labels.steps.form}</label>
                <select id='practice-joint-form-number' data-joint-form-number data-joint-answer value={formNumber}
                  {...fieldStatus} onChange={event => {
                    const next = Number(event.currentTarget.value) as FormNumber;
                    if (next !== formNumber) clearFile();
                    setFormNumber(next);
                    setValidation(null);
                  }}>
                  {formNumbers.map(number => <option key={number} value={number}>{formLabel(labels, 'w2', number)}</option>)}
                </select>
              </div>}
              {step === 'part' && <div className='account-intake-field'>
                <label htmlFor='practice-joint-part' className='sr-only'>{labels.steps.part}</label>
                <select id='practice-joint-part' data-joint-part data-joint-answer value={part} {...fieldStatus} onChange={event => {
                  const next = event.currentTarget.value as Part;
                  if (next !== part && selection?.source === 'sample') clearFile();
                  setPart(next);
                  setValidation(null);
                }}>
                  {offeredParts.map(value => <option key={value} value={value}>{partLabel(labels, value)}</option>)}
                </select>
              </div>}
              {step === 'caption' && <TextField data-joint-caption data-joint-answer label={labels.steps.caption} required maxLength={120}
                {...fieldStatus} value={caption} onChange={event => { setCaption(event.currentTarget.value); setValidation(null); }} />}
              {step === 'file' && <>
                <div className='account-intake-field'>
                  <label htmlFor='practice-joint-file' className='sr-only'>{labels.file}</label>
                  <input id='practice-joint-file' type='file' data-joint-file data-joint-answer ref={filePicker}
                    onClick={event => { if (configuredEntry && nativePicker) { event.preventDefault(); chooseNativeFile(); } }}
                    accept={acceptedTypes.join(',')} {...fieldStatus}
                    onChange={event => selectFile(event.currentTarget.files?.[0] ?? null, 'file')} />
                </div>
                {(!configuredEntry || phone) && <Button type='button' variant='secondary' data-joint-camera-button className='justify-self-start'
                  onClick={() => openCamera('file')}>
                  <Camera aria-hidden='true' className='size-4 shrink-0' />
                  {labels.camera}
                </Button>}
              </>}
              {validation && <p id={validationId} data-joint-validation role='alert' className='account-status' data-tone='error'>
                {labels.validation[validation]}
              </p>}
              <div className='account-action-row'>
                <Button type='submit' ref={step === 'file' ? fileNext : undefined} data-joint-continue={step !== 'file' ? '' : undefined}
                  data-joint-file-next={step === 'file' ? '' : undefined}
                  disabled={busy !== null || (step === 'owner' && !canSendFile(snapshot, kind, owner, spouseRecords))}>
                  {labels.continue}
                </Button>
                <Button data-joint-back data-joint-review={step === 'document' ? '' : undefined}
                  disabled={busy !== null} variant='secondary' onClick={() => {
                    const previous = steps[steps.indexOf(step) - 1] ?? 'review';
                    if (previous === 'review') closeComposer();
                    else openStep(previous);
                  }}>
                  {labels.back}
                </Button>
              </div>
              {practiceControls && step === 'file' && <details data-joint-practice>
                <summary data-joint-practice-toggle className='cursor-pointer py-2 font-semibold'>{labels.practice}</summary>
                <div className='grid justify-items-start gap-2'>
                  {canChooseSampleFormat && <div className='account-intake-field w-full'>
                    <label htmlFor='practice-joint-sample-format'>{labels.format}</label>
                    <select id='practice-joint-sample-format' data-joint-sample-format value={sampleFormat} onChange={event => {
                      setSampleFormat(event.currentTarget.value as SampleFormat);
                      if (selection?.source === 'sample') clearFile();
                    }}>
                      <option value='image'>{labels.image}</option>
                      <option value='pdf'>{labels.pdf}</option>
                    </select>
                  </div>}
                  <Button data-joint-load-sample variant='secondary' onClick={loadSample}>{labels.loadSample}</Button>
                  <label className='flex min-h-11 items-center gap-2'>
                    <input type='checkbox' data-joint-fail-once checked={failOnce} disabled={snapshot.failedUpload !== null}
                      onChange={event => setFailOnce(event.currentTarget.checked)} />
                    {labels.failOnce}
                  </label>
                </div>
              </details>}
            </form>
          </div>
          </DialogContent>
          </Dialog>}
          {!questionUpload && <>
          {!standalone && <>
            <ChecklistHeading id={checklistTitleId} ref={step === 'review' ? stepHeading : undefined}
              tabIndex={-1} className={guided ? 'font-semibold' : 'text-lg font-semibold'}>
              {labels.steps.review}
            </ChecklistHeading>
            <p className='text-sm text-muted-foreground'>{labels.sampleOnly}</p>
          </>}
          {hasWalkthrough && walkthrough && <div data-joint-walkthrough data-case-id={walkthrough.caseId}
            data-status={walkthrough.status} className='grid gap-2'>
            {!walkthrough.idApproved && <p data-joint-upload-approval role='status'>{labels.walkthrough.identity}</p>}
            {walkthrough.status === 'correction-requested' && correction && <div data-joint-correction
              data-correction-id={correction.id} data-version-id={correction.versionId} className='grid gap-2 border-b border-border pb-2'>
              <p role='status'>{labels.walkthrough.request}</p>
              {walkthroughTarget && <p>{w2Label(walkthroughTarget.owner)} · {partLabel(labels, walkthroughTarget.part)}</p>}
              {replacementFile && canSendFile(snapshot, replacementFile.kind, replacementFile.owner, spouseRecords) && <Button data-joint-replace
                variant='primary' className='justify-self-start' disabled={busy !== null || Boolean(snapshot.failedUpload) || !walkthrough.idApproved}
                {...addTriggerProps('replacement')} onClick={event => {
                  if (recordAddOpener('replacement', event.currentTarget)) addFile(replacementFile, replacementFile.part);
                }}>{labels.walkthrough.replace}</Button>}
            </div>}
            {walkthrough.status === 'replacement-received' && <p role='status'>{labels.walkthrough.replacementReceived}</p>}
            {step === 'review' && walkthrough.status === 'approved' && walkthrough.approvedVersionId && <div className='grid gap-2'>
              <p role='status'>{labels.walkthrough.approved}</p>
              {snapshot.actor === 'primary' && <>
                {missingRequired.length > 0 && <div id={missingDocumentsId} data-joint-missing-required role='status'>
                  {missingRequired.map(document => <p key={document}>{labels.walkthrough[document]}</p>)}
                </div>}
                <Button data-joint-handoff data-version-id={walkthrough.approvedVersionId} variant='primary'
                  className='justify-self-start' disabled={busy !== null || missingRequired.length > 0}
                  aria-describedby={missingRequired.length > 0 ? missingDocumentsId : undefined}
                  onClick={() => { if (walkthrough.approvedVersionId) void handoff(walkthrough.approvedVersionId); }}>
                  {busy === 'handoff' ? labels.walkthrough.handingOff : labels.walkthrough.handoff}
                </Button>
              </>}
            </div>}
            {walkthrough.handoff && <p data-joint-handoff-receipt data-handoff-id={walkthrough.handoff.id}
              data-version-id={walkthrough.handoff.versionId} role='status'>{labels.walkthrough.handedOff}</p>}
            {walkthroughError && <p className='account-status' data-tone='error' role='alert'>{labels.walkthrough[walkthroughError]}</p>}
          </div>}
          <div data-joint-review-layout={standalone && step !== 'camera' ? '' : undefined} className='min-w-0'>
            <div data-joint-checklist-column={standalone ? '' : undefined} className='grid min-w-0 gap-2'>
              {standalone && <h2 data-joint-checklist-heading className='font-semibold'>{labels.documents.checklist}</h2>}
              {configuredEntry && nativePicker && (!spouseAccess || snapshot.items.length === 0) && <p id={`${checklistTitleId}-upload-hint`}
                className='text-sm text-muted-foreground'>{labels.uploadFileHint}</p>}
              <ul id='practice-joint-checklist' className={guided ? 'guided-document-cards grid min-w-0 gap-3' : 'grid gap-2'}>
                {visibleGroups.map(renderGroup)}
                {guided && receivedGroups.length > 0 && <li className='col-span-full min-w-0'>
                  <IntakeDisclosure data-joint-received-groups className='guided-document-received-groups group/received-groups min-w-0'>
                    <summary data-joint-received-groups-toggle
                      className='flex min-h-11 cursor-pointer list-none items-center gap-2 font-semibold [&::-webkit-details-marker]:hidden'>
                      <span>{labels.receivedGroups} · {receivedFileCount}
                        <small className='block font-normal text-muted-foreground'>{labels.reviewFileStatus}</small>
                      </span>
                      <IntakeDisclosureAction locale={locale} />
                    </summary>
                    <IntakeDisclosureGroup>
                      <ul className='guided-document-cards grid min-w-0 gap-3'>{receivedGroups.map(renderGroup)}</ul>
                    </IntakeDisclosureGroup>
                  </IntakeDisclosure>
                </li>}
              </ul>
              {renderPrinted1099Choice()}
              {step === 'review' && printed1099?.retry && <Button type='button' variant='secondary'
                data-guided-printed-1099-retry onClick={printed1099.retry}>{intakeLabels[locale].retry}</Button>}
              {guided && businessRequested && businesses === undefined && <section data-guided-business-records
                aria-labelledby='practice-guided-business-records' className='grid gap-2 border-b border-border pb-2'>
                <DocumentHeading id='practice-guided-business-records' className='font-semibold'>{labels.businessRecords}</DocumentHeading>
                <p data-guided-business-review='tax-team-review' className='text-sm text-muted-foreground'>{labels.businessReview}</p>
                {business1099 === 'no' && <p data-guided-business-no-1099 className='text-sm text-muted-foreground'>{labels.noBusiness1099}</p>}
                <Button data-guided-add-business variant='secondary' className='justify-self-start' disabled={busy !== null}
                  {...addTriggerProps('business-records')} onClick={event => {
                    if (!recordAddOpener('business-records', event.currentTarget)) return;
                    resetDocument('primary');
                    setKind('support');
                    setCaption(labels.businessRecords);
                    setFromChecklist('upload');
                    openStep('caption');
                  }}>{labels.addBusinessRecords}</Button>
              </section>}
              <div className='account-action-row' data-joint-checklist-footer={standalone ? '' : undefined}>
                {standalone && <p data-joint-sample-only className='text-sm text-muted-foreground'>{labels.sampleOnly}</p>}
                {!hasWalkthrough && !spouseAccess && <Button data-joint-add-document variant='secondary' disabled={busy !== null}
                  {...addTriggerProps('another-document')} onClick={event => {
                  if (!recordAddOpener('another-document', event.currentTarget)) return;
                  resetDocument(guided ? 'primary' : snapshot.actor);
                  if (w2Requested === false || employers !== undefined) {
                    setKind('support');
                    setFromChecklist('upload');
                    openStep('caption');
                    return;
                  }
                  if (snapshot.actor === 'primary' && snapshot.items.some(file => file.kind === 'w2' && file.owner === 'primary'
                    && file.formNumber === 1)) setFormNumber(2);
                  openStep('document');
                }}>{w2Requested === false || employers !== undefined ? labels.addSupport : labels.addDocument}</Button>}
                {hasWalkthrough && <Button data-joint-walkthrough-refresh variant='secondary' disabled={busy !== null}
                  onClick={() => setWalkthroughAttempt(attempt => attempt + 1)}>{labels.walkthrough.refresh}</Button>}
              </div>
            </div>
            {standalone && <JointPhotoTips locale={locale} />}
          </div>
          {w2Requested !== false && <details data-joint-w2-help>
            <summary data-joint-w2-help-toggle className='min-h-11 cursor-pointer py-3 text-sm font-semibold'>{labels.w2HelpToggle}</summary>
            <p className='text-sm text-muted-foreground'>{labels.w2Help}</p>
          </details>}
          {practiceControls && !guided && (!sessionBound || snapshot.actor === 'spouse') && <details data-joint-practice ref={reviewPractice}>
            <summary data-joint-practice-toggle className='min-h-11 cursor-pointer py-3 text-sm font-semibold'>{labels.practice}</summary>
            <fieldset disabled={busy !== null} className='grid gap-2'>
              {!sessionBound && !hasWalkthrough && <legend>{labels.actor}</legend>}
              {!sessionBound && !hasWalkthrough && <div className='flex flex-wrap gap-2'>
                {people.map(person => <Button key={person} data-joint-actor={person} aria-pressed={snapshot.actor === person}
                  variant={snapshot.actor === person ? 'primary' : 'secondary'}
                  onClick={() => { if (snapshot.actor !== person) void post('switch-actor', () => ({ operation: 'switch-actor', actor: person })); }}>
                  {labels.people[person]}
                </Button>)}
              </div>}
              {(!hasWalkthrough || walkthroughTarget) && (snapshot.actor === 'spouse' ? <label className='flex min-h-11 items-center gap-2'>
                <input type='checkbox' data-joint-delegation checked={snapshot.onBehalfAllowed} onChange={event => {
                  const allowed = event.currentTarget.checked;
                  void post('set-on-behalf', () => ({ operation: 'set-on-behalf', allowed }));
                }} />
                {labels.delegation}
              </label> : <p>{snapshot.onBehalfAllowed ? labels.delegationOn : labels.delegationOff}</p>)}
              {!sessionBound && <Button data-joint-reset variant='secondary' className='justify-self-start'
                onClick={() => { void post('reset', () => ({ operation: 'reset' })); }}>{labels.reset}</Button>}
            </fieldset>
          </details>}
          </>}
        </div>
      </div>
      {dialogHost && previewCaseId && checkedVersion && checkedFile && checkedSafety?.status === 'safe' && checkedSafety.current === true
        && checkedSafety.preview?.id === checkedVersion.previewId && <CheckedDocumentPreview
          key={`${checkedVersion.versionId}:${checkedVersion.previewId}`} caseId={previewCaseId} safety={checkedSafety}
          spouseInvitationId={spouseAccess?.invitationId}
          labels={labels} title={checkedFile.source?.type === 'employer'
            ? [sourceTitle(checkedFile.source), labels.formNumber.replace('{number}', String(checkedFile.formNumber)),
              w2FileLabel(labels, checkedFile.part, checkedFile.contentType)].join(' · ')
            : checkedFile.source ? sourceTitle(checkedFile.source)
            : checkedFile.caption ?? `${formLabel(labels, checkedFile.kind, checkedFile.formNumber)} · ${partLabel(labels, checkedFile.part)}`}
          host={dialogHost} returnFocus={{ opener: checkedVersion.opener, fallbackRef: stepHeading }}
          onClose={() => setCheckedVersion(null)} onDenied={() => {
            setCheckedVersion(null);
            setSnapshot(null);
            setError('denied');
          }} />}
      <Dialog open={step === 'confirm'} onOpenChange={open => {
        if (!open && step === 'confirm') closePreview();
      }}>
        {dialogHost && <DialogContent container={dialogHost} data-joint-preview-dialog
          className='grid max-h-[calc(100dvh_-_2rem)] w-[min(40rem,calc(100%_-_2rem))] min-w-0 gap-3 overflow-y-auto rounded-lg border border-border bg-background p-4 text-foreground shadow-lg'
          onEscapeKeyDown={event => {
            if (busy !== null || event.target instanceof Element && event.target.closest('[data-camera-corner-editor]')) {
              event.preventDefault();
            }
          }}
          onOpenAutoFocus={event => { event.preventDefault(); stepHeading.current?.focus({ preventScroll: true }); }}
          onCloseAutoFocus={event => event.preventDefault()}>
          <DialogTitle data-joint-preview-title ref={stepHeading} tabIndex={-1} className='text-lg font-semibold'>
            {replacementVersionId ? labels.confirmReplacement : labels.steps.confirm}
          </DialogTitle>
          <DialogDescription data-joint-file-target title={documentName} className='wrap-anywhere text-sm text-muted-foreground'>
            {documentName}
          </DialogDescription>
          <form className='grid min-w-0 gap-3' aria-busy={busy === 'upload'} noValidate onSubmit={submit}>
            {selection && <fieldset className='min-w-0' disabled={busy !== null} inert={busy !== null}>
              {selection.file.type === 'application/pdf'
              ? <div className='grid min-w-0 justify-items-start gap-1'>
                <p className='max-w-full truncate' data-joint-pdf-name title={selection.file.name}>{selection.file.name}</p>
                <Button asChild variant='secondary'><a data-joint-open-pdf href={selection.url} target='_blank'
                  rel='noreferrer'>{labels.openPdf}</a></Button>
              </div>
              : <figure className='grid min-w-0 grid-cols-[minmax(0,1fr)] justify-items-start gap-2'>
                <PracticeW2PhotoPreview key={selection.url} locale={locale} assetPath='/document-capture/'
                  url={selection.url} alt={labels.photoPreview} enableMl={false} capturedCorners={selection.corners}
                  cornerLabels={normalDocuments && cameraReview ? labels.BrowserCamera.corners : undefined}
                  sizeLabels={normalDocuments && cameraReview ? labels.Safety : undefined}
                  imageClassName='h-auto max-h-[min(44dvh,28rem)] max-w-full object-contain'
                  onImageError={() => showValidation('badPhoto')} />
                {kind === 'w2' && <figcaption className='text-sm text-muted-foreground'>{labels.photoCheck}</figcaption>}
                <p className='text-sm text-muted-foreground'>{labels.Safety.original}</p>
              </figure>}
            </fieldset>}
            {operationError}
            <div className='account-action-row' data-joint-send-actions>
              <Button type='submit' data-joint-submit disabled={busy !== null || error === 'filesChanged'}>
                {busy === 'upload' ? labels.uploading : replacementVersionId ? labels.sendReplacement : sendFileLabel}
              </Button>
              <Button data-joint-back disabled={busy !== null} variant='secondary' onClick={closePreview}>
                {labels.back}
              </Button>
              {cameraReview && (!configuredEntry || phone) && <Button data-joint-retake variant='secondary' disabled={busy !== null}
                onClick={() => openCamera('confirm')}>{labels.cameraRetake}</Button>}
            </div>
          </form>
        </DialogContent>}
      </Dialog>
    </section>}
  </>;

  const twoFilerExample = groups.some(group => group.kind === 'w2' && group.owner === 'spouse');
  return <section id='practice-joint-case' ref={container} data-joint-case
    aria-labelledby={snapshot ? step === 'camera' ? 'practice-joint-step-title' : checklistTitleId : undefined}
    className={`scroll-mt-[calc(var(--account-masthead-height,0px)_+_.5rem)]${standalone ? '' : guided ? ' grid gap-2' : ' account-sheet grid gap-2'}`}>
    {standalone && snapshot && step !== 'camera' && <header className='account-heading'>
      {taxYear && <p data-joint-tax-year>{twoFilerExample
        ? `${labels.documents.jointExample} · ${taxYear.value}` : `${taxYear.label} ${taxYear.value}`}</p>}
      <h1 id={checklistTitleId} ref={step === 'review' ? stepHeading : undefined} tabIndex={-1}>{labels.documents.title}</h1>
      <p data-joint-intro>{twoFilerExample ? labels.documents.startTogether : labels.documents.startSingle} {labels.documents.resume}</p>
    </header>}
    {standalone ? <div className='account-sheet grid gap-2'>{content}</div> : content}
  </section>;
}
