'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Camera, ChevronLeft, ChevronRight, Files, FileText, X } from 'lucide-react';
import { Popover } from 'radix-ui';
import { z } from 'zod';
import { Button } from '@/components/controls/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/controls/dialog';
import { TextField } from '@/components/controls/text-field';
import type { GuidedDocumentSource, GuidedIntakeAnswers, IntakeAnswers, IntakeDocumentSnapshot, IntakeUploadReceiptResult } from '@/features/client-account/intake-contracts';
import { getGuidedDocumentRequirements } from '@/features/client-account/intake-review-model';
import { IntakeDisclosure, IntakeDisclosureAction, IntakeDisclosureGroup } from '@/features/client-account/intake-disclosures';
import type { Locale } from '@/localization/routing';
import { intakeLabels } from './labels';
import { isIntakeUploadReceiptResult } from './intake-client';

type Person = 'primary' | 'spouse';
type Kind = 'w2' | 'support';
type FormNumber = 1 | 2;
type Part = 'whole' | 'page-1' | 'page-2';
type SampleFormat = 'image' | 'pdf';
type Step = 'review' | 'document' | 'owner' | 'form' | 'part' | 'caption' | 'file' | 'camera' | 'confirm';
type DocumentSource = GuidedDocumentSource;
type FileTarget = { kind: Kind; owner: Person; formNumber: FormNumber; part: Part; source?: DocumentSource };
type Employer = NonNullable<GuidedIntakeAnswers['employers']>[number];
type Business = NonNullable<GuidedIntakeAnswers['businesses']>[number];
type Form1099 = NonNullable<GuidedIntakeAnswers['forms1099']>[number];
type ChecklistGroup = { key: string; kind: Kind; owner: Person; formNumber: FormNumber;
  source?: DocumentSource; requested?: boolean; files: (Item | FailedUpload)[] };
type Receipt = { versionId: string };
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
type Snapshot = { actor: Person; onBehalfAllowed: boolean; items: Item[]; failedUpload: FailedUpload | null; walkthrough?: Walkthrough; receiptAcknowledgement?: IntakeUploadReceiptResult; receiptAcknowledgements?: IntakeUploadReceiptResult[] };
type SelectionSource = 'file' | 'camera' | 'sample';
type Selection = { file: File; requestId: string; url: string; source: SelectionSource };
type Operation =
  | { operation: 'switch-actor'; actor: Person }
  | { operation: 'set-on-behalf'; allowed: boolean }
  | { operation: 'reset' }
  | { operation: 'retry-upload'; requestId: string }
  | (FileTarget & { operation: 'upload'; caption: string | null; requestId: string; failOnce?: true;
      contentType: string; sizeBytes: number; sha256: string; fileData: string });
type FixtureError = 'loadError' | 'denied' | 'retry' | 'sampleError';
type ValidationError = 'document' | 'owner' | 'form' | 'part' | 'caption' | 'file' | 'badFile' | 'badPhoto';

const people: Person[] = ['primary', 'spouse'];
const formNumbers = [1, 2] as const;
const parts = ['whole', 'page-1', 'page-2'] as const;
const photoTypes = ['image/jpeg', 'image/png'];
const acceptedTypes = ['application/pdf', ...photoTypes];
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
  return kind === 'support' ? labels.kinds.support : formNumber === 1 ? labels.firstForm : labels.secondForm;
}

function partLabels(labels: Labels): Record<Part, string> {
  return { whole: labels.whole, 'page-1': labels.pageOne, 'page-2': labels.pageTwo };
}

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
  if (kind === 'w2') context.fillText(partLabels(labels)[part], 20, 128);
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

async function uploadOperation(selection: Selection, target: FileTarget, caption: string, failOnce: boolean): Promise<Operation> {
  const { file, requestId } = selection;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const checksum = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const sha256 = Array.from(checksum, byte => byte.toString(16).padStart(2, '0')).join('');
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  }
  return { operation: 'upload', ...target, caption: target.kind === 'support' ? caption.trim() : null, requestId,
    ...(failOnce && { failOnce: true as const }),
    contentType: file.type, sizeBytes: bytes.length, sha256, fileData: btoa(binary) };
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
    const key = file.source ? sourceKey(file.source)
      : kind === 'w2' ? `${owner}:${formNumber}` : 'versionId' in file ? file.versionId : file.requestId;
    let group = groups.get(key);
    if (!group) {
      group = { key, kind, owner, formNumber, ...(file.source ? { source: file.source } : {}), files: [] };
      groups.set(key, group);
    }
    group.files.push(file);
  }
  return Array.from(groups.values(), group => ({ ...group, files:
    group.files.sort((first, second) => parts.indexOf(first.part) - parts.indexOf(second.part)) }));
}

function canSendFile(snapshot: Snapshot, kind: Kind, owner: Person, spouseRecords = false) {
  return owner === snapshot.actor || ((kind === 'w2' || spouseRecords) && snapshot.actor === 'primary' && snapshot.onBehalfAllowed);
}

async function readJointSnapshot(apiPath: string, signal: AbortSignal): Promise<Snapshot> {
  const response = await fetch(apiPath, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error('Practice case could not load');
  const snapshot: Snapshot = await response.json();
  signal.throwIfAborted();
  return snapshot;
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
  initialSnapshot, onInitialSnapshotUsed }: {
  apiPath: string; locale: Locale; standalone?: boolean; sessionBound?: boolean; walkthroughAccess?: WalkthroughAccess;
  taxYear?: { label: string; value: number }; w2Requested?: boolean;
  businessRequested?: boolean; business1099?: 'yes' | 'no' | 'unsure';
  employers?: readonly Employer[]; businesses?: readonly Business[]; forms1099?: readonly Form1099[];
  intakeAnswers?: IntakeAnswers;
  practiceControls?: boolean; onReceiptSaved?: (result: IntakeUploadReceiptResult) => void;
  initialSnapshot?: IntakeDocumentSnapshot;
  onInitialSnapshotUsed?: (snapshot: IntakeDocumentSnapshot) => void;
}) {
  const labels = intakeLabels[locale].Documents;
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
  const walkthroughRead = useRef<AbortController | null>(null);
  // Only the admitted normal page supplies a seed. A different URL, reload or
  // later mount must use the ordinary server read and pending-receipt recovery.
  const admittedSnapshot = sessionBound && !walkthroughAccess && initialSnapshot
    && new URL(apiPath, 'http://localhost').searchParams.get('caseId') === initialSnapshot.taxFilingCaseId
    ? initialSnapshot : null;
  const initialDocuments = useRef(admittedSnapshot ? { apiPath, snapshot: admittedSnapshot } : null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(() => admittedSnapshot
    ? { actor: admittedSnapshot.actor, onBehalfAllowed: admittedSnapshot.onBehalfAllowed,
      items: [...admittedSnapshot.items], failedUpload: null } : null);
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
  const [cameraReturn, setCameraReturn] = useState<'file' | 'confirm'>('file');
  const [fromChecklist, setFromChecklist] = useState<'upload' | 'replacement' | null>(null);
  const [validation, setValidation] = useState<ValidationError | null>(null);
  const [recentW2, setRecentW2] = useState<FileTarget | null>(null);
  const [busy, setBusy] = useState<Operation['operation'] | 'handoff' | null>(null);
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
  const fileParts = partLabels(labels);
  const target: FileTarget = { kind, owner, formNumber: kind === 'w2' && owner === 'primary' ? formNumber : 1,
    part: kind === 'w2' ? part : 'whole', ...(documentSource ? { source: documentSource } : {}) };
  const canChooseSampleFormat = kind === 'w2' && part === 'whole';
  const sendFileLabel = kind === 'support' ? labels.upload : part === 'whole' ? labels.uploadW2 : labels.uploadPage;
  const cameraReview = step === 'confirm' && selection?.source === 'camera';
  const walkthroughApiPath = walkthroughAccess?.apiPath;
  const walkthroughCaseId = walkthroughAccess?.caseId;
  const hasWalkthrough = Boolean(walkthroughApiPath && snapshot?.walkthrough?.caseId === walkthroughCaseId);
  const walkthroughTarget = snapshot?.walkthrough?.target;
  const jointWalkthrough = walkthroughTarget !== undefined;
  const groups = snapshot ? checklistGroups(snapshot, w2Requested, employers, businessRequested ? businesses : [], forms1099, intakeAnswers)
    .filter(group => !hasWalkthrough || walkthroughTarget || group.owner === 'primary') : [];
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
  const steps: Step[] = ['review'];
  if (!fromChecklist) {
    steps.push('document');
    if (!guided) steps.push('owner');
    if (kind === 'w2' && owner === 'primary') steps.push('form');
  }
  if (fromChecklist !== 'replacement') steps.push(kind === 'w2' ? 'part' : 'caption');
  steps.push('file', 'confirm');
  const composerStep = step !== 'review' && step !== 'camera' && step !== 'confirm' ? step : null;
  const fieldStatus = { 'aria-invalid': Boolean(validation), 'aria-describedby': validation ? validationId : undefined };
  const focusCamera = useCallback(() => cameraLaunch.current?.focus({ preventScroll: true }), []);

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
    if (loadAttempt === 0 && initial?.apiPath === apiPath) {
      onInitialSnapshotUsed?.(initial.snapshot);
      return () => { pending.current?.abort(); };
    }
    initialDocuments.current = null;
    const controller = new AbortController();
    async function load() {
      try {
        const next = await readJointSnapshot(apiPath, controller.signal);
        controller.signal.throwIfAborted();
        for (const receipt of next.receiptAcknowledgements ?? []) {
          if (!isIntakeUploadReceiptResult(receipt)) throw new Error('Upload receipt is unconfirmed');
          onReceiptSaved?.(receipt);
        }
        setSnapshot(next);
        if (walkthroughCaseId && next.walkthrough?.caseId === walkthroughCaseId) setWalkthrough(next.walkthrough);
        setOwner(next.actor);
      } catch {
        if (!controller.signal.aborted) setError('loadError');
      }
    }
    void load();
    return () => { controller.abort(); pending.current?.abort(); };
  }, [apiPath, loadAttempt, walkthroughCaseId, onReceiptSaved, onInitialSnapshotUsed]);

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
    if (composerStep || step === 'confirm' || returnToAddOpener.current) return;
    stepHeading.current?.focus({ preventScroll: step !== 'camera' });
  }, [composerStep, step]);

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
    if (step !== 'review') return false;
    addOpener.current = button;
    setAddTarget(target);
    return true;
  }

  function addTriggerProps(key: string) {
    const expanded = composerStep !== null && addTarget === key;
    return { 'aria-haspopup': 'dialog' as const, 'aria-expanded': expanded,
      'aria-controls': expanded ? addPanelId : undefined };
  }

  function closeComposer() {
    returnToAddOpener.current = true;
    clearFile();
    openStep('review');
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
      if (!returnToAddOpener.current) return;
      returnToAddOpener.current = false;
      addOpener.current?.focus({ preventScroll: true });
    },
  };

  function clearFile() {
    setSelection(null);
    if (filePicker.current) filePicker.current.value = '';
    if (cameraPicker.current) cameraPicker.current.value = '';
  }

  function openCamera(returnTo: 'file' | 'confirm') {
    setCameraReturn(returnTo);
    openStep('camera');
  }

  function closePreview() {
    if (busy !== null) return;
    focusFileNext.current = true;
    openStep('file');
  }

  function resetDocument(nextOwner: Person) {
    clearFile();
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
    if (receivedParts.includes('whole')) return 'whole';
    if (receivedParts.includes('page-1') && !receivedParts.includes('page-2')) return 'page-2';
    if (receivedParts.includes('page-2') && !receivedParts.includes('page-1')) return 'page-1';
    return 'whole';
  }

  function addFile(form: { owner: Person; formNumber: FormNumber; source?: DocumentSource }, replacementPart?: Part) {
    clearFile();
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
    openStep(replacementPart ? 'file' : 'part');
  }

  function showValidation(message: ValidationError) {
    setValidation(message);
    const currentStep = stepHeading.current?.closest('[data-joint-composer]') ?? panel.current;
    currentStep?.querySelector<HTMLElement>('[data-joint-answer]')?.focus();
  }

  function selectFile(file: File | null, source: SelectionSource) {
    const camera = source === 'camera';
    if (!file) {
      if (camera) focusCamera();
      return;
    }
    const result = (camera ? validationSchemas.photo : validationSchemas.file).safeParse(file);
    if (!result.success) {
      if (!camera) clearFile();
      showValidation(camera ? 'badPhoto' : 'badFile');
      return;
    }
    setSelection({ file: result.data, requestId: crypto.randomUUID(), url: URL.createObjectURL(result.data), source });
    if (camera) openStep('confirm');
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

  async function post(action: Operation['operation'], createOperation: () => Operation | Promise<Operation>) {
    if (pending.current) return;
    walkthroughRead.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(action);
    setError(null);
    try {
      const operation = await createOperation();
      controller.signal.throwIfAborted();
      const response = await fetch(apiPath, { method: 'POST', signal: controller.signal, cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(operation) });
      if (response.status === 403) {
        if (sessionBound && operation.operation === 'retry-upload') {
          const updated = await readJointSnapshot(apiPath, controller.signal).catch(() => null);
          controller.signal.throwIfAborted();
          if (updated) {
            if (!updated.failedUpload) stepHeading.current?.focus({ preventScroll: true });
            setSnapshot(updated);
          }
        }
        setError('denied');
        return;
      }
      const simulatedFailure = response.status === 503 && operation.operation === 'upload';
      if (!response.ok && !simulatedFailure) throw new Error('Practice action is unconfirmed');
      const next: Snapshot = await response.json();
      controller.signal.throwIfAborted();
      if (simulatedFailure && next.failedUpload?.requestId !== operation.requestId) {
        throw new Error('Practice upload is unconfirmed');
      }
      if (!simulatedFailure && onReceiptSaved && (operation.operation === 'upload' || operation.operation === 'retry-upload')) {
        if (!isIntakeUploadReceiptResult(next.receiptAcknowledgement)) throw new Error('Upload receipt is unconfirmed');
        onReceiptSaved(next.receiptAcknowledgement);
      }
      setSnapshot(next);
      if (walkthroughCaseId && next.walkthrough?.caseId === walkthroughCaseId) setWalkthrough(next.walkthrough);
      if (operation.operation === 'upload') {
        clearFile();
        setCaption('');
        setFailOnce(false);
        if (!simulatedFailure) setRecentW2(operation.kind === 'w2'
          ? { kind: operation.kind, owner: operation.owner, formNumber: operation.formNumber, part: operation.part,
            ...(operation.source ? { source: operation.source } : {}) }
          : null);
        openStep('review');
      }
      if (operation.operation === 'retry-upload') {
        const retried = snapshot?.failedUpload;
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
    } catch {
      if (!controller.signal.aborted) setError('retry');
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(null);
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
    if (busy !== null || !snapshot) return;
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
        if (step === 'confirm') openStep('file');
        return showValidation(selection || validation === 'badFile' ? 'badFile' : 'file');
      }
    }
    if (step !== 'confirm') {
      const next = steps[steps.indexOf(step) + 1];
      if (next) openStep(next);
      return;
    }
    if (!selection || !canSendFile(snapshot, kind, owner, spouseRecords)) return;
    void post('upload', () => uploadOperation(selection, target, caption, failOnce));
  }

  function permissionHelp(documentKind: Kind) {
    if (spouseRecords) return intakeAnswers?.guided?.joint?.uploadChoice === 'spouse'
      ? intakeLabels[locale].guided.joint.selfUploadPending : labels.spousePermissionPending;
    return snapshot?.actor === 'primary' && documentKind === 'w2' ? labels.noSpousePermission : labels.ownerMustSend;
  }

  function w2Label(person: Person) {
    return snapshot?.actor === person ? labels.yourW2 : labels.spouseW2;
  }

  function sourceTitle(source: DocumentSource) {
    const spouse = source.personId ? intakeAnswers?.guided?.joint : undefined;
    const records = spouse ? spouse.spouseIncome : { employers, businesses, forms1099 };
    const person = spouse?.spouseName ? `${spouse.spouseName} · ` : '';
    if (source.type === 'employer') {
      const name = records?.employers?.find(employer => employer.id === source.id)?.name;
      return `${person}${name ? `W-2 · ${name}` : spouse ? labels.spouseW2 : labels.yourW2}`;
    }
    if (source.type === 'form1099') {
      const form = records?.forms1099?.find(form => form.id === source.id);
      if (!form) return labels.form1099;
      return `${person}${form1099Label(form)} · ${form.payer?.trim() || labels.notSure}`;
    }
    const name = records?.businesses?.find(business => business.id === source.id)?.name;
    const record = source.record === 'expenses' ? labels.expenseRecords : labels.incomeRecords;
    return `${person}${name ? `${name} · ${record}` : record}`;
  }

  function form1099Label(form: Form1099) {
    return form.type === 'other' ? labels.otherForm1099
      : !form.type || form.type === 'unsure' ? labels.form1099 : form.type.toUpperCase();
  }

  const documentDetails: string[] = [w2Label(target.owner)];
  if (target.formNumber === 2) documentDetails.push(labels.secondForm);
  if (fromChecklist === 'replacement' && target.part !== 'whole') documentDetails.push(fileParts[target.part]);
  const documentName = target.source ? sourceTitle(target.source)
    : target.kind === 'w2' ? documentDetails.join(' · ') : labels.kinds.support;
  const checklistTitleId = step === 'review' ? 'practice-joint-step-title' : 'practice-joint-checklist-title';
  const ChecklistHeading = guided ? 'h3' : 'h2';
  const DocumentHeading = guided ? 'h4' : 'h3';
  const operationError = error && <p data-joint-error className='account-status' data-tone='error' role='alert'>{labels[error]}</p>;

  if (standalone && !snapshot && !error) {
    return <div data-joint-checklist-loading><p className='sr-only' role='status'>{labels.loading}</p></div>;
  }

  const receivedGroups = guided ? groups.filter(group => {
    if (group.files.some(file => 'requestId' in file)) return false;
    const files = group.files.filter(file => 'versionId' in file);
    return group.kind === 'w2' ? files.some(file => file.part === 'whole')
      || ['page-1', 'page-2'].every(part => files.some(file => file.part === part)) : files.length > 0;
  }) : [];
  const receivedKeys = new Set(receivedGroups.map(group => group.key));
  const visibleGroups = guided ? groups.filter(group => !receivedKeys.has(group.key)) : groups;
  const receivedFileCount = receivedGroups.reduce((count, group) => count + group.files.filter(file => 'versionId' in file).length, 0);
  const renderGroup = (group: ChecklistGroup) => {
    if (!snapshot) return null;
    const records = group.source?.personId ? intakeAnswers?.guided?.joint?.spouseIncome : { employers, businesses, forms1099 };
    const requested = group.source ? group.requested && group.source.type === 'employer'
      && group.source.id === employers?.[0]?.id : employers === undefined && group.kind === 'w2' && group.formNumber === 1;
    const historical = group.source ? !group.requested
      : (employers !== undefined || w2Requested === false) && group.kind === 'w2';
    const allowed = canSendFile(snapshot, group.kind, group.owner, spouseRecords);
    const canAdd = canStartOrdinaryUpload(group.owner);
    const needsOtherFiler = !allowed && (!jointWalkthrough || canAdd || replacementFile?.owner === group.owner);
    const hasReceipt = group.files.some(file => 'versionId' in file);
    const receivedFiles = group.files.filter(file => 'versionId' in file);
    const failedFiles = group.files.filter(file => 'requestId' in file);
    const hasFailure = group.files.some(file => 'requestId' in file);
    const isRecentW2 = !snapshot.failedUpload && group.kind === 'w2' && recentW2?.owner === group.owner
      && recentW2.formNumber === group.formNumber
      && (group.source ? recentW2.source && sourceKey(recentW2.source) === sourceKey(group.source) : !recentW2.source);
    const addW2 = group.owner === snapshot.actor ? labels.addYourW2 : labels.addSpouseW2;
    const addLabel = !hasReceipt ? addW2 : nextPart(group) === 'whole' ? labels.editW2 : labels.addPage;
    const title = group.source ? sourceTitle(group.source)
      : requested ? w2Label(group.owner) : formLabel(labels, group.kind, group.formNumber);
    const titleId = group.source ? `practice-source-${group.source.id}-${group.source.record}`
      : group.kind === 'w2' ? `practice-joint-${group.owner}-w2-${group.formNumber}` : undefined;
    const renderFile = (file: Item | FailedUpload) => 'versionId' in file
      ? <li key={file.versionId} data-joint-item data-kind={file.kind} data-owner={file.owner}
          data-uploader={file.uploadedBy} data-version-id={file.versionId} data-form-number={file.formNumber}
          data-source-id={file.source?.id} data-source-type={file.source?.type} data-record={file.source?.record}
          data-part={file.part} data-content-type={file.contentType} data-receipt-version-id={file.receipt?.versionId}>
          {file.kind === 'w2' && <p>{fileParts[file.part]}{file.contentType === 'application/pdf' ? ' · PDF' : ''}</p>}
          {file.caption && <p className='wrap-anywhere'>{file.caption}</p>}
          <p>{labels.uploadedBy} · {labels.people[file.uploadedBy]}</p>
          <p>{guided ? labels.reviewFileStatus : walkthrough?.versions.find(version => version.versionId === file.versionId)?.safety === 'simulated-safe'
            ? labels.walkthrough.safetyComplete : walkthroughTarget && file.versionId !== walkthrough?.currentVersionId
              ? labels.walkthrough.received : labels.safety}</p>
        </li>
      : <li key={file.requestId} data-joint-failed data-kind={file.kind} data-owner={file.owner}
          data-form-number={file.formNumber} data-part={file.part} data-content-type={file.contentType}
          data-source-id={file.source?.id} data-source-type={file.source?.type} data-record={file.source?.record}
          data-request-id={file.requestId} className='space-y-2'>
          <p role='status'>{file.part === 'page-2' ? labels.pageTwoFailed
            : file.part === 'page-1' ? labels.pageOneFailed : labels.uploadFailed}</p>
          {snapshot.items.length > 0 && <p>{labels.otherFilesSaved}</p>}
          <Button data-joint-retry variant='secondary' disabled={busy !== null || !allowed || Boolean(file.source && !group.requested)}
            onClick={() => { void post('retry-upload', () => ({ operation: 'retry-upload', requestId: file.requestId })); }}>
            {busy === 'retry-upload' ? labels.uploading : file.part === 'page-2' ? labels.retryPageTwo
              : file.part === 'page-1' ? labels.retryPageOne : labels.retryFile}
          </Button>
        </li>;
    return <li key={group.key} data-joint-form data-kind={group.kind} data-owner={group.owner}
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
          <DocumentHeading id={titleId} className='font-semibold'>{title}</DocumentHeading>
          {historical && <p className='text-sm text-muted-foreground'>{labels.sentEarlier}</p>}
          {allowed && group.files.length === 0 && <p className='text-sm text-muted-foreground'>{labels.stillNeeded}</p>}
          {guided && hasReceipt && <p data-joint-receipt-summary className='text-sm text-muted-foreground'>
            {receivedFiles.length === 1 ? labels.receivedFile : labels.receivedFiles.replace('{count}', String(receivedFiles.length))}
          </p>}
        </div>
        {!historical && canAdd && allowed && group.kind === 'w2' && (requested || !hasFailure) && <Button
          data-joint-request={requested ? group.owner : undefined} data-joint-add-file={isRecentW2 ? '' : undefined}
          data-guided-add-employer={group.source?.type === 'employer' ? group.source.id : undefined}
          variant='secondary' disabled={busy !== null || hasFailure || walkthrough?.idApproved === false} aria-label={addLabel}
          aria-describedby={hasReceipt ? titleId : undefined} {...addTriggerProps(group.key)} onClick={event => {
            if (recordAddOpener(group.key, event.currentTarget)) addFile(group);
          }}>
          {guided ? labels.addW2 : hasReceipt ? addLabel : labels.addW2}
        </Button>}
        {!historical && canAdd && allowed && group.source?.type === 'business' && <Button
          data-guided-add-record={group.source.id} data-record={group.source.record}
          data-guided-add-business={group.source.id === businesses?.[0]?.id && group.source.record === 'income' ? '' : undefined}
          variant='secondary' disabled={busy !== null || hasFailure} aria-label={`${labels.addBusinessRecords} · ${title}`}
          {...addTriggerProps(group.key)} onClick={event => {
            if (!recordAddOpener(group.key, event.currentTarget)) return;
            resetDocument(group.owner);
            setKind('support');
            setDocumentSource(group.source);
            setCaption(records?.businesses?.find(business => business.id === group.source?.id)?.name ?? labels.businessRecords);
            setFromChecklist('upload');
            openStep('caption');
          }}>{guided ? labels.addW2 : labels.addBusinessRecords}</Button>}
        {!historical && canAdd && allowed && group.source?.type === 'form1099' && <Button
          data-guided-add-1099={group.source.id}
          variant='secondary' disabled={busy !== null || hasFailure} aria-label={`${labels.addForm1099} · ${title}`}
          {...addTriggerProps(group.key)} onClick={event => {
            if (!recordAddOpener(group.key, event.currentTarget)) return;
            const form = records?.forms1099?.find(form => form.id === group.source?.id);
            resetDocument(group.owner);
            setKind('support');
            setDocumentSource(group.source);
            setCaption((form?.payer?.trim() || (form ? form1099Label(form) : labels.form1099)).slice(0, 120));
            setFromChecklist('upload');
            openStep('caption');
          }}>{labels.addW2}</Button>}
      </div>
      {needsOtherFiler && <p data-joint-unavailable={group.owner} className='text-sm text-muted-foreground'>
        {spouseRecords ? intakeAnswers?.guided?.joint?.uploadChoice === 'spouse'
          ? intakeLabels[locale].guided.joint.selfUploadPending : labels.spousePermissionPending
          : group.kind === 'w2' && snapshot.actor === 'primary' ? labels.spouseCanSend : labels.spouseMustSend}
      </p>}
      {group.source?.type === 'business' && group.requested && group.source.record === 'income' && <>
        <p data-guided-business-review='tax-team-review' className='text-sm text-muted-foreground'>{labels.businessReview}</p>
        {businesses?.find(business => business.id === group.source?.id)?.has1099 === 'no'
          && <p data-guided-business-no-1099 className='text-sm text-muted-foreground'>{labels.noBusiness1099}</p>}
      </>}
      {guided ? <>
        {hasReceipt && <>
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
    {step !== 'confirm' && operationError}
    {!snapshot && (error
      ? <Button variant='secondary' onClick={() => { setError(null); setLoadAttempt(attempt => attempt + 1); }}>{labels.reload}</Button>
      : <p role='status'>{labels.loading}</p>)}
    {snapshot && <section ref={panel} data-joint-step={step} className='grid min-w-0 gap-2'>
      {step === 'camera' && <>
        {standalone
          ? <h1 id='practice-joint-step-title' ref={stepHeading} tabIndex={-1}>{labels.steps.camera}</h1>
          : <h2 id='practice-joint-step-title' ref={stepHeading} tabIndex={-1}>{labels.steps.camera}</h2>}
        <p data-joint-camera-target title={documentName} className='truncate text-sm text-muted-foreground'>{documentName}</p>
      </>}
      {step === 'camera' && <div data-joint-camera-panel className='grid min-w-0 gap-3'>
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
                  {offeredParts.map(value => <option key={value} value={value}>{fileParts[value]}</option>)}
                </select>
              </div>}
              {step === 'caption' && <TextField data-joint-caption data-joint-answer label={labels.steps.caption} required maxLength={120}
                {...fieldStatus} value={caption} onChange={event => { setCaption(event.currentTarget.value); setValidation(null); }} />}
              {step === 'file' && <>
                <div className='account-intake-field'>
                  <label htmlFor='practice-joint-file' className='sr-only'>{labels.file}</label>
                  <input id='practice-joint-file' type='file' data-joint-file data-joint-answer ref={filePicker}
                    accept={acceptedTypes.join(',')} {...fieldStatus}
                    onChange={event => selectFile(event.currentTarget.files?.[0] ?? null, 'file')} />
                </div>
                <Button type='button' variant='secondary' data-joint-camera-button className='justify-self-start'
                  onClick={() => openCamera('file')}>
                  <Camera aria-hidden='true' className='size-4 shrink-0' />
                  {labels.camera}
                </Button>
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
              {walkthroughTarget && <p>{w2Label(walkthroughTarget.owner)} · {fileParts[walkthroughTarget.part]}</p>}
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
                {!hasWalkthrough && <Button data-joint-add-document variant='secondary' disabled={busy !== null}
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
        </div>
      </div>
      <div data-joint-preview-host ref={attachDialogHost} className='contents' />
      <Dialog open={step === 'confirm'} onOpenChange={open => {
        if (!open && step === 'confirm') closePreview();
      }}>
        {dialogHost && <DialogContent container={dialogHost} data-joint-preview-dialog
          className='grid max-h-[calc(100dvh_-_2rem)] w-[min(40rem,calc(100%_-_2rem))] min-w-0 gap-3 overflow-y-auto rounded-lg border border-border bg-background p-4 text-foreground shadow-lg'
          onEscapeKeyDown={event => { if (busy !== null) event.preventDefault(); }}
          onOpenAutoFocus={event => { event.preventDefault(); stepHeading.current?.focus({ preventScroll: true }); }}
          onCloseAutoFocus={event => event.preventDefault()}>
          <DialogTitle data-joint-preview-title ref={stepHeading} tabIndex={-1} className='text-lg font-semibold'>
            {labels.steps.confirm}
          </DialogTitle>
          <DialogDescription data-joint-file-target title={documentName} className='truncate text-sm text-muted-foreground'>
            {documentName}
          </DialogDescription>
          <form className='grid min-w-0 gap-3' noValidate onSubmit={submit}>
            {selection && (selection.file.type === 'application/pdf'
              ? <div className='grid min-w-0 justify-items-start gap-1'>
                <p className='max-w-full truncate' data-joint-pdf-name title={selection.file.name}>{selection.file.name}</p>
                <Button asChild variant='secondary'><a data-joint-open-pdf href={selection.url} target='_blank'
                  rel='noreferrer'>{labels.openPdf}</a></Button>
              </div>
              : <figure className='grid justify-items-start gap-2'>
                {/* The selected preview is local and uses a short-lived Blob URL. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img data-joint-photo-preview src={selection.url} alt={labels.photoPreview}
                  className='h-auto max-h-[min(44dvh,28rem)] max-w-full object-contain' />
                {kind === 'w2' && <figcaption className='text-sm text-muted-foreground'>{labels.photoCheck}</figcaption>}
              </figure>)}
            {operationError}
            <div className={cameraReview
              ? 'flex flex-wrap gap-2.5 max-[23rem]:grid max-[23rem]:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] max-[23rem]:gap-1.5 max-[23rem]:[&>button]:px-2'
              : 'account-action-row'}>
              <Button type='submit' data-joint-submit disabled={busy !== null}>
                {busy === 'upload' ? labels.uploading : sendFileLabel}
              </Button>
              <Button data-joint-back disabled={busy !== null} variant='secondary' onClick={closePreview}>
                {labels.back}
              </Button>
              {cameraReview && <Button data-joint-retake variant='secondary' disabled={busy !== null}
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
