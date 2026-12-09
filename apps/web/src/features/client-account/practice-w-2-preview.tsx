'use client';

import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { Button } from '@/components/controls/button';
import type { Locale } from '@/localization/routing';
import type { DocumentPageCorners } from './document-camera';

type Point = { x: number; y: number };
type Corners = DocumentPageCorners;
type CornerLabels = Record<keyof Corners | 'adjust' | 'instructions' | 'apply' | 'cancel' | 'noEdges', string>;
type CornerEditor = { confirm(): Corners; destroy(): void };
type Detection = { success: boolean; corners: Corners | null; confidence?: number };
type Scanic = {
  scanDocument(image: HTMLImageElement | HTMLCanvasElement, options: { mode: 'detect' }): Promise<Detection>;
  extractDocument(image: HTMLCanvasElement, corners: Corners, options: { output: 'canvas' }):
    Promise<{ output: HTMLCanvasElement | null }>;
  createCornerEditor(options: {
    container: HTMLElement; image: HTMLCanvasElement; corners?: Corners; toolbar: { enabled: false };
    onConfirm(corners: Corners): void; onCancel(): void;
  }): CornerEditor;
};

function loadScanner(root: URL): Promise<Scanic> {
  const moduleUrl = new URL('assets/scanic/1.7.1/scanic.js', root).href;
  return import(/* webpackIgnore: true */ moduleUrl);
}

const labels = {
  en: {
    finding: 'Finding the page edges…',
    fallback: 'Still looking for the page edges…',
    keep: 'Keep full photo',
    original: 'Full photo',
    kept: 'Full photo selected.',
    cropped: 'Cropped page',
    ready: 'Page edges found.',
    improving: 'Cropping to the page edges…',
    unavailable: 'We couldn’t crop this page. Use the full photo or retake it.',
  },
  sw: {
    finding: 'Tunatafuta kingo za ukurasa…',
    fallback: 'Bado tunatafuta kingo za ukurasa…',
    keep: 'Tumia picha nzima',
    original: 'Picha nzima',
    kept: 'Umechagua picha nzima.',
    cropped: 'Ukurasa pekee',
    ready: 'Tumepata kingo za ukurasa.',
    improving: 'Tunakata picha kwenye kingo za ukurasa…',
    unavailable: 'Hatukuweza kukata picha kwenye kingo za ukurasa. Tumia picha nzima au piga picha tena.',
  },
} as const;

// The standalone practice photos use this provisional cutoff for a reliable crop.
const minimumConfidence = 0.42;

function resize(source: HTMLImageElement | HTMLCanvasElement, limit: number) {
  const width = source instanceof HTMLImageElement ? source.naturalWidth : source.width;
  const height = source instanceof HTMLImageElement ? source.naturalHeight : source.height;
  const scale = Math.min(1, limit / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  canvas.getContext('2d')!.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function release(canvas?: HTMLCanvasElement | null) {
  if (canvas) {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function pixels(canvas: HTMLCanvasElement) {
  const { width, height } = canvas;
  return { width, height, buffer: canvas.getContext('2d')!.getImageData(0, 0, width, height).data.buffer };
}

function runWorker<Result>(url: URL, input: ReturnType<typeof pixels>, signal: AbortSignal,
  timeoutMs: number, options?: WorkerOptions) {
  return new Promise<Result>((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(url, options);
    const finish = () => {
      worker.terminate();
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
    };
    const abort = () => { finish(); reject(signal.reason); };
    const fail = () => { finish(); reject(new Error('Could not process the practice photo')); };
    const timeout = setTimeout(fail, timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
    worker.onmessage = ({ data }: MessageEvent<Result>) => { finish(); resolve(data); };
    worker.onerror = event => { event.preventDefault(); fail(); };
    worker.onmessageerror = fail;
    try { worker.postMessage(input, [input.buffer]); }
    catch { fail(); }
  });
}

export function PracticeW2PhotoPreview({ locale, assetPath, url, alt, onImageError, enableMl = true,
  cornerLabels, capturedCorners, sizeLabels, imageClassName = 'h-auto max-h-96 max-w-full object-contain' }: {
  locale: Locale;
  assetPath: string;
  url: string;
  alt: string;
  onImageError: () => void;
  /** Normal Intake keeps optional ML off until its runtime/model pins are accepted. */
  enableMl?: boolean;
  cornerLabels?: CornerLabels;
  capturedCorners?: DocumentPageCorners;
  sizeLabels?: { actualSize: string; fitPage: string };
  imageClassName?: string;
}) {
  type Stage = 'finding' | 'fallback' | 'kept' | 'ready' | 'improving' | 'unavailable';
  const copy = labels[locale];
  const original = useRef<HTMLImageElement>(null);
  const task = useRef<AbortController | null>(null);
  const crop = useRef<{ scanner: Scanic; corners: Corners } | null>(null);
  const croppedUrl = useRef<string | null>(null);
  const [stage, setStage] = useState<Stage>('finding');
  const [hasCrop, setHasCrop] = useState(false);
  const [croppedPhoto, setCroppedPhoto] = useState<string | null>(null);
  const [view, setView] = useState<'original' | 'cropped'>('original');
  const [actualSize, setActualSize] = useState(false);
  const imageRegionId = useId();
  const [editing, setEditing] = useState(false);
  const [editorReady, setEditorReady] = useState(false);
  const [missedEdges, setMissedEdges] = useState(false);
  const editor = useRef<CornerEditor | null>(null);
  const editorHost = useRef<HTMLDivElement>(null);
  const adjust = useRef<HTMLButtonElement>(null);
  const returnToAdjust = useRef(false);

  const showCapturedPage = useEffectEvent(() => { void showCroppedPage(); });

  useEffect(() => {
    const image = original.current;
    const controller = new AbortController();
    task.current = controller;
    const { signal } = controller;
    const root = new URL(assetPath, window.location.origin);

    async function findEdges() {
      if (!image) return;
      let working: HTMLCanvasElement | undefined;
      let small: HTMLCanvasElement | undefined;
      try {
        await image.decode();
        signal.throwIfAborted();
        const scanner = await loadScanner(root);
        signal.throwIfAborted();
        if (document.hidden) return;
        if (Math.max(image.naturalWidth, image.naturalHeight) > 1600) working = resize(image, 1600);
        const width = working?.width ?? image.naturalWidth;
        const height = working?.height ?? image.naturalHeight;
        if (capturedCorners) {
          // The shutter checked these corners on this exact JPEG. The editor uses pixel coordinates.
          const scale = ({ x, y }: Point) => ({ x: x * width, y: y * height });
          const { topLeft, topRight, bottomLeft, bottomRight } = capturedCorners;
          crop.current = { scanner, corners: { topLeft: scale(topLeft), topRight: scale(topRight),
            bottomLeft: scale(bottomLeft), bottomRight: scale(bottomRight) } };
          setHasCrop(true);
          showCapturedPage();
          return;
        }
        let detection = await scanner.scanDocument(working ?? image, { mode: 'detect' });
        signal.throwIfAborted();

        if (!detection.success || !detection.corners || (detection.confidence ?? 0) < minimumConfidence) {
          if (!enableMl) { setMissedEdges(true); setStage('unavailable'); return; }
          if (document.hidden) return;
          small = resize(working ?? image, 800);
          const input = pixels(small);
          release(small);
          release(working);
          small = working = undefined;
          setStage('fallback');
          const answer = await runWorker<{ detection?: Detection }>(new URL('corner-worker.mjs', root),
            input, signal, 45000, { type: 'module' });
          detection = answer.detection ?? { success: false, corners: null };
          if (detection.corners) {
            for (const point of Object.values(detection.corners)) {
              point.x *= width / input.width;
              point.y *= height / input.height;
            }
          }
        }
        signal.throwIfAborted();
        if (!detection.success || !detection.corners) {
          setStage('unavailable');
          return;
        }
        crop.current = { scanner, corners: detection.corners };
        setHasCrop(true);
        setStage('ready');
      } catch {
        if (!signal.aborted) setStage('unavailable');
      } finally {
        release(small);
        release(working);
      }
    }

    void findEdges();
    return () => {
      task.current?.abort();
      crop.current = null;
      if (croppedUrl.current) URL.revokeObjectURL(croppedUrl.current);
    };
  }, [assetPath, capturedCorners, enableMl, url]);

  function keepOriginal() {
    task.current?.abort();
    setView('original');
    setStage(crop.current ? 'ready' : 'kept');
  }

  async function showCroppedPage(edited = false) {
    setActualSize(false);
    if (croppedPhoto && !edited) {
      setView('cropped');
      return;
    }
    const image = original.current;
    if (!image || !crop.current || stage === 'improving') return;
    const { scanner, corners } = crop.current;
    const controller = new AbortController();
    task.current = controller;
    const { signal } = controller;
    const root = new URL(assetPath, window.location.origin);
    let working: HTMLCanvasElement | undefined;
    let corrected: HTMLCanvasElement | null = null;
    let preview: HTMLCanvasElement | undefined;
    setStage('improving');
    try {
      working = resize(image, 1600);
      ({ output: corrected } = await scanner.extractDocument(working, corners, { output: 'canvas' }));
      signal.throwIfAborted();
      if (!corrected) throw new Error('Could not straighten the practice photo');
      release(working);
      working = undefined;
      if (capturedCorners) {
        // The phone already checked this exposure. Keep its printed detail in the straightened view.
        preview = corrected;
        corrected = null;
      } else {
        preview = resize(corrected, 960);
        release(corrected);
        corrected = null;
        const input = pixels(preview);
        const buffer = await runWorker<ArrayBuffer>(new URL('enhance-worker.js', root), input, signal, 12000);
        signal.throwIfAborted();
        preview.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(buffer), input.width, input.height), 0, 0);
      }
      const blob = await new Promise<Blob | null>(resolve => preview!.toBlob(resolve, 'image/jpeg', 0.9));
      signal.throwIfAborted();
      if (!blob) throw new Error('Could not show the practice photo');
      const pageUrl = URL.createObjectURL(blob);
      croppedUrl.current = pageUrl;
      setCroppedPhoto(pageUrl);
      setView('cropped');
      setStage('ready');
    } catch {
      if (!signal.aborted) setStage('unavailable');
    } finally {
      release(working);
      release(corrected);
      release(preview);
    }
  }

  function endEdit() {
    returnToAdjust.current = true;
    setEditing(false);
    setEditorReady(false);
  }

  const confirmCorners = useEffectEvent((scanner: Scanic, corners: Corners) => {
    crop.current = { scanner, corners };
    if (croppedUrl.current) URL.revokeObjectURL(croppedUrl.current);
    croppedUrl.current = null;
    setCroppedPhoto(null);
    setView('original');
    setHasCrop(true);
    setMissedEdges(false);
    endEdit();
    void showCroppedPage(true);
  });
  const cancelCorners = useEffectEvent(endEdit);
  useEffect(() => {
    if (!editing) {
      if (returnToAdjust.current) adjust.current?.focus({ preventScroll: true });
      returnToAdjust.current = false;
      return;
    }
    const controller = new AbortController();
    const leave = () => { if (document.hidden) cancelCorners(); };
    document.addEventListener('visibilitychange', leave);
    async function openEditor() {
      const host = editorHost.current;
      const image = original.current;
      if (!host || !image || !cornerLabels) return;
      let working: HTMLCanvasElement | undefined;
      try {
        await image.decode();
        controller.signal.throwIfAborted();
        const scanner = await loadScanner(new URL(assetPath, window.location.origin));
        controller.signal.throwIfAborted();
        if (document.hidden) { cancelCorners(); return; }
        // Detection and extraction both use this same bounded source pixel grid.
        working = resize(image, 1600);
        editor.current = scanner.createCornerEditor({ container: host, image: working,
          corners: crop.current?.corners, toolbar: { enabled: false },
          onConfirm: corners => confirmCorners(scanner, corners), onCancel: () => cancelCorners() });
        for (const key of ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'] as const) {
          const handle = host.querySelector<HTMLButtonElement>(`button[data-corner="${key}"]`);
          handle?.setAttribute('aria-label', cornerLabels[key]);
          if (key === 'topLeft') handle?.focus({ preventScroll: true });
        }
        setEditorReady(true);
      } catch {
        if (!controller.signal.aborted) { setMissedEdges(false); setStage('unavailable'); cancelCorners(); }
      } finally {
        // The Scanic editor owns its own copy until destroy().
        release(working);
      }
    }
    void openEditor();
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', leave);
      editor.current?.destroy();
      editor.current = null;
    };
  }, [assetPath, cornerLabels, editing, url]);

  const searching = stage === 'finding' || stage === 'fallback';
  return <div className='grid w-full min-w-0 gap-2' data-practice-scan={stage}>
    <figure id={imageRegionId} data-camera-actual-size={actualSize || undefined}
      aria-label={actualSize ? alt : undefined} tabIndex={actualSize ? 0 : undefined}
      className={actualSize ? 'min-w-0 overflow-auto overscroll-contain' : 'min-w-0'} hidden={editing}>
      {/* The signed-in practice view owns these local Blob URLs. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img ref={original} data-practice-photo data-joint-photo-preview src={url} alt={alt} hidden={view !== 'original'}
        className={imageClassName} onError={onImageError} />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {view === 'cropped' && croppedPhoto && <img data-practice-clearer src={croppedPhoto} alt={copy.cropped}
        className={imageClassName} />}
    </figure>
    {editing && cornerLabels && <>
      <p>{cornerLabels.instructions}</p>
      <div ref={editorHost} data-camera-corner-editor />
      <div className='account-action-row'>
        <Button type='button' data-camera-apply-corners disabled={!editorReady}
          onClick={() => editor.current?.confirm()}>{cornerLabels.apply}</Button>
        <Button type='button' variant='secondary' data-camera-cancel-corners onClick={endEdit}>{cornerLabels.cancel}</Button>
      </div>
    </>}
    {!editing && <p role='status' data-practice-scan-status>{stage === 'unavailable' && missedEdges && cornerLabels
      ? cornerLabels.noEdges : copy[stage]}</p>}
    {!editing && searching && <Button type='button' variant='secondary' className='justify-self-start'
      data-practice-keep onClick={keepOriginal}>{copy.keep}</Button>}
    {!editing && hasCrop && <div className='account-action-row' data-camera-preview-views>
      <Button type='button' variant={view === 'cropped' ? 'primary' : 'secondary'} data-practice-choose-clearer
        aria-pressed={view === 'cropped'} aria-controls={imageRegionId}
        disabled={stage === 'improving'} onClick={() => void showCroppedPage()}>{copy.cropped}</Button>
      <Button type='button' variant={view === 'original' ? 'primary' : 'secondary'} data-practice-original
        aria-pressed={view === 'original'} aria-controls={imageRegionId}
        onClick={keepOriginal}>{copy.original}</Button>
    </div>}
    {!editing && (sizeLabels || cornerLabels) && <div className='account-action-row'>
      {sizeLabels && <Button type='button' variant='secondary' data-camera-photo-size aria-controls={imageRegionId}
        onClick={() => setActualSize(value => !value)}>{actualSize ? sizeLabels.fitPage : sizeLabels.actualSize}</Button>}
      {cornerLabels && <Button ref={adjust} type='button' variant='secondary'
        data-camera-edit-corners aria-disabled={stage === 'improving'} onClick={() => {
          if (stage === 'improving') return;
          task.current?.abort();
          setActualSize(false);
          if (searching) setStage('kept');
          setEditing(true);
        }}>{cornerLabels.adjust}</Button>}
    </div>}
  </div>;
}
