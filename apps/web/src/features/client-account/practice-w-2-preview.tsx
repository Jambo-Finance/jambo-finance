'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/controls/button';
import type { Locale } from '@/localization/routing';

type Point = { x: number; y: number };
type Corners = Record<'topLeft' | 'topRight' | 'bottomRight' | 'bottomLeft', Point>;
type Detection = { success: boolean; corners: Corners | null; confidence?: number };
type Scanic = {
  scanDocument(image: HTMLImageElement | HTMLCanvasElement, options: { mode: 'detect' }): Promise<Detection>;
  extractDocument(image: HTMLCanvasElement, corners: Corners, options: { output: 'canvas' }):
    Promise<{ output: HTMLCanvasElement | null }>;
};

const labels = {
  en: {
    finding: 'Finding the page edges…',
    fallback: 'Still looking for the page edges. You can keep the original photo now.',
    keep: 'Keep original photo',
    original: 'Original photo',
    kept: 'Original photo kept.',
    clearer: 'Clearer photo',
    ready: 'You can compare the two photos.',
    improving: 'Making the clearer photo…',
    unavailable: 'We couldn’t make a clearer photo. Use the original or take a new photo.',
  },
  sw: {
    finding: 'Tunatafuta kingo za ukurasa…',
    fallback: 'Bado tunatafuta kingo za ukurasa. Unaweza kuendelea na picha asili.',
    keep: 'Tumia picha asili',
    original: 'Picha asili',
    kept: 'Umechagua picha asili.',
    clearer: 'Picha iliyo wazi zaidi',
    ready: 'Unaweza kulinganisha picha hizo mbili.',
    improving: 'Tunaifanya picha iwe wazi zaidi…',
    unavailable: 'Hatukuweza kuboresha picha. Tumia picha asili au piga picha mpya.',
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

export function PracticeW2PhotoPreview({ locale, assetPath, url, alt, onImageError }: {
  locale: Locale;
  assetPath: string;
  url: string;
  alt: string;
  onImageError: () => void;
}) {
  type Stage = 'finding' | 'fallback' | 'kept' | 'ready' | 'improving' | 'unavailable';
  const copy = labels[locale];
  const original = useRef<HTMLImageElement>(null);
  const task = useRef<AbortController | null>(null);
  const crop = useRef<{ scanner: Scanic; corners: Corners } | null>(null);
  const clearerUrl = useRef<string | null>(null);
  const [stage, setStage] = useState<Stage>('finding');
  const [hasCrop, setHasCrop] = useState(false);
  const [clearerPhoto, setClearerPhoto] = useState<string | null>(null);
  const [view, setView] = useState<'original' | 'clearer'>('original');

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
        const moduleUrl = new URL('assets/scanic/1.7.1/scanic.js', root).href;
        const scanner: Scanic = await import(/* webpackIgnore: true */ moduleUrl);
        signal.throwIfAborted();
        if (document.hidden) return;
        if (Math.max(image.naturalWidth, image.naturalHeight) > 1600) working = resize(image, 1600);
        const width = working?.width ?? image.naturalWidth;
        const height = working?.height ?? image.naturalHeight;
        let detection = await scanner.scanDocument(working ?? image, { mode: 'detect' });
        signal.throwIfAborted();

        if (!detection.success || !detection.corners || (detection.confidence ?? 0) < minimumConfidence) {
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
      if (clearerUrl.current) URL.revokeObjectURL(clearerUrl.current);
    };
  }, [assetPath, url]);

  function keepOriginal() {
    task.current?.abort();
    setView('original');
    setStage(crop.current ? 'ready' : 'kept');
  }

  async function showClearer() {
    if (clearerPhoto) {
      setView('clearer');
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
      preview = resize(corrected, 960);
      release(working);
      release(corrected);
      working = undefined;
      corrected = null;
      const input = pixels(preview);
      const buffer = await runWorker<ArrayBuffer>(new URL('enhance-worker.js', root), input, signal, 12000);
      signal.throwIfAborted();
      preview.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(buffer), input.width, input.height), 0, 0);
      const blob = await new Promise<Blob | null>(resolve => preview!.toBlob(resolve, 'image/jpeg', 0.9));
      signal.throwIfAborted();
      if (!blob) throw new Error('Could not show the practice photo');
      const enhanced = URL.createObjectURL(blob);
      clearerUrl.current = enhanced;
      setClearerPhoto(enhanced);
      setView('clearer');
      setStage('ready');
    } catch {
      if (!signal.aborted) setStage('unavailable');
    } finally {
      release(working);
      release(corrected);
      release(preview);
    }
  }

  const searching = stage === 'finding' || stage === 'fallback';
  return <div className='grid min-w-0 gap-2' data-practice-scan={stage}>
    <figure className='min-w-0'>
      {/* The signed-in practice view owns these local Blob URLs. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img ref={original} data-practice-photo src={url} alt={alt} hidden={view !== 'original'}
        className='h-auto max-h-96 max-w-full object-contain' onError={onImageError} />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {view === 'clearer' && clearerPhoto && <img data-practice-clearer src={clearerPhoto} alt={copy.clearer}
        className='h-auto max-h-96 max-w-full object-contain' />}
    </figure>
    <p role='status' data-practice-scan-status>{copy[stage]}</p>
    {searching && <Button type='button' variant='secondary' data-practice-keep onClick={keepOriginal}>{copy.keep}</Button>}
    {hasCrop && <div className='flex flex-wrap gap-2'>
      <Button type='button' variant='secondary' data-practice-original aria-pressed={view === 'original'}
        onClick={keepOriginal}>{copy.original}</Button>
      <Button type='button' variant='secondary' data-practice-choose-clearer aria-pressed={view === 'clearer'}
        disabled={stage === 'improving'} onClick={() => void showClearer()}>{copy.clearer}</Button>
    </div>}
  </div>;
}
