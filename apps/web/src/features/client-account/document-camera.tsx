'use client';

import { Camera } from 'lucide-react';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Button } from '@/components/controls/button';

type CameraLabels = Record<'startCamera' | 'cameraStarting' | 'cameraFraming' | 'cameraHoldStill'
  | 'cameraCapture' | 'cameraCapturing' | 'cameraCaptureFailed' | 'cameraDenied' | 'cameraUnavailable'
  | 'cameraManual' | 'cameraTooLarge' | 'cameraChooseFile' | 'cameraRetry' | 'cameraRetakeEdges'
  | 'cameraRetakeCloser' | 'cameraRetakeBlur' | 'cameraRetakeGlare' | 'cameraCannotCheck', string>;
type CameraState = 'idle' | 'paused' | 'starting' | 'streaming' | 'capturing' | 'retake' | 'denied' | 'unavailable';
const qualityMessages = {
  edges: 'cameraRetakeEdges', closer: 'cameraRetakeCloser', blur: 'cameraRetakeBlur',
  glare: 'cameraRetakeGlare', unavailable: 'cameraCannotCheck',
} as const;
type QualityIssue = keyof typeof qualityMessages;

type Point = { x: number; y: number };
export type DocumentPageCorners = Record<'topLeft' | 'topRight' | 'bottomRight' | 'bottomLeft', Point>;
type Detection = {
  corners?: DocumentPageCorners | null;
  confidence?: number;
  issue?: QualityIssue | null;
  unavailable?: boolean;
};
type Outline = { width: number; height: number; points: Point[]; ready: boolean };

function frameSize(width: number, height: number, limit: number) {
  const scale = Math.min(1, limit / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function pageOutline(result: Detection, width: number, height: number): Outline | null {
  if (!result.corners || (result.confidence ?? 0) < 0.42) return null;
  const { topLeft, topRight, bottomRight, bottomLeft } = result.corners;
  const points = [topLeft, topRight, bottomRight, bottomLeft];
  if (!points.every(point => point && Number.isFinite(point.x) && Number.isFinite(point.y)
    && point.x >= 0 && point.x <= width && point.y >= 0 && point.y <= height)) return null;
  return { width, height, points, ready: result.issue === null };
}

function stableOutline(anchor: Outline, next: Outline) {
  return anchor.width === next.width && anchor.height === next.height
    && next.points.every((point, index) => Math.hypot(
      (point.x - anchor.points[index].x) / next.width,
      (point.y - anchor.points[index].y) / next.height,
    ) < 0.022);
}

function detectLivePage(video: HTMLVideoElement, signal: AbortSignal, show: (outline: Outline | null, issue?: QualityIssue | null) => void,
  manual: () => void, capture: () => void) {
  const sample = document.createElement('canvas');
  const context = sample.getContext('2d', { willReadFrequently: true });
  if (!context || typeof Worker === 'undefined') { manual(); return; }
  let worker: Worker;
  try { worker = new Worker('/document-capture/detect-worker.mjs', { type: 'module' }); }
  catch { manual(); return; }

  let timer: number;
  let stopped = false;
  let sampledTime = -1;
  let sampledAt = 0;
  let recent: { outline: Outline | null; at: number }[] = [];
  function stop() {
    stopped = true;
    window.clearTimeout(timer);
    worker.terminate();
    sample.width = sample.height = 0;
    signal.removeEventListener('abort', stop);
  }
  function fallback() {
    if (stopped) return;
    stop();
    if (!signal.aborted) manual();
  }
  function sampleFrame() {
    if (stopped || signal.aborted || document.hidden) return;
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || sampledTime === video.currentTime) {
      timer = window.setTimeout(sampleFrame, 160);
      return;
    }
    sampledTime = video.currentTime;
    const size = frameSize(video.videoWidth, video.videoHeight, 480);
    if (sample.width !== size.width || sample.height !== size.height) {
      sample.width = size.width;
      sample.height = size.height;
      recent = [];
    }
    try {
      context!.drawImage(video, 0, 0, sample.width, sample.height);
      const frame = context!.getImageData(0, 0, sample.width, sample.height);
      sampledAt = performance.now();
      worker.postMessage(frame, [frame.data.buffer]);
      timer = window.setTimeout(fallback, 4000);
    } catch { fallback(); }
  }
  signal.addEventListener('abort', stop, { once: true });
  worker.onerror = event => { event.preventDefault(); fallback(); };
  worker.onmessageerror = fallback;
  worker.onmessage = ({ data }: MessageEvent<Detection>) => {
    if (stopped || signal.aborted || document.hidden) return;
    window.clearTimeout(timer);
    if (data.unavailable) { fallback(); return; }
    const size = frameSize(video.videoWidth, video.videoHeight, 480);
    const timely = performance.now() - sampledAt < 700;
    const outline = timely && size.width === sample.width && size.height === sample.height
      ? pageOutline(data, sample.width, sample.height) : null;
    const previous = recent.at(-1);
    if (!timely || (previous && sampledAt - previous.at > 700)) recent = [];
    // One missed contour need not erase several observations of the same sheet.
    // Only a fresh, accepted outline can trip the shutter. The encoded photo
    // must still pass the independent framing and small-print checks.
    recent = recent.filter(sample => sampledAt - sample.at <= 1300).slice(-4);
    const matches = outline?.ready
      ? recent.filter(sample => sample.outline?.ready && stableOutline(sample.outline, outline)) : [];
    const holdGuide = timely && !outline?.ready && previous?.outline?.ready && sampledAt - previous.at < 350;
    show(holdGuide ? previous.outline : outline, data.issue);
    recent.push({ outline, at: sampledAt });
    if (matches.length >= 2 && sampledAt - matches[0].at >= 500) {
      stop();
      capture();
      return;
    }
    timer = window.setTimeout(sampleFrame, 200);
  };
  sampleFrame();
}

function captureDimensions(width: number, height: number) {
  // The document processor accepts at most four million decoded source pixels.
  const scale = Math.min(1, 2200 / Math.max(width, height), Math.sqrt(4_000_000 / (width * height)));
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
}

function drawCapture(source: HTMLVideoElement | ImageBitmap, width: number, height: number) {
  const frame = document.createElement('canvas');
  const size = captureDimensions(width, height);
  frame.width = size.width;
  frame.height = size.height;
  const context = frame.getContext('2d');
  if (!context) throw new Error('Camera frame unavailable');
  context.drawImage(source, 0, 0, frame.width, frame.height);
  return frame;
}

type StillOption = { camera: ImageCapture; track: MediaStreamTrack; imageWidth: number; pixels: number };

async function stillOption(track: MediaStreamTrack): Promise<StillOption | null> {
  if (typeof ImageCapture !== 'function' || typeof createImageBitmap !== 'function') return null;
  const camera = new ImageCapture(track);
  const capabilities = await camera.getPhotoCapabilities();
  const { min = 1, max = 0, step = 1 } = capabilities.imageWidth ?? {};
  const height = capabilities.imageHeight?.max ?? 0;
  if (!Number.isSafeInteger(min) || min < 0 || !Number.isSafeInteger(max) || max < Math.max(1, min)
    || !Number.isSafeInteger(height) || height < 1 || !Number.isSafeInteger(step) || step < 0) return null;
  const target = captureDimensions(max, height);
  const increment = Math.max(1, step);
  const imageWidth = Math.min(max, min + Math.max(0, Math.ceil((target.width - min) / increment)) * increment);
  // Request only the sensor width to keep its native still-photo aspect ratio.
  const output = captureDimensions(imageWidth, Math.round(height * imageWidth / max));
  return { camera, track, imageWidth, pixels: output.width * output.height };
}

async function cameraExposure(video: HTMLVideoElement, track: MediaStreamTrack, option: StillOption | null, signal: AbortSignal) {
  if (!video.videoWidth || !video.videoHeight || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    throw new Error('Camera frame unavailable');
  }
  // Save the frame under the shutter now. A camera without a working still-photo
  // API must not substitute whatever the phone is pointing at a second later.
  const fallback = drawCapture(video, video.videoWidth, video.videoHeight);
  const videoPixels = fallback.width * fallback.height;
  // Fixed-format cameras cannot add detail with a second exposure. Checking
  // capabilities while the viewfinder opens keeps this path immediate.
  if (!option || option.track !== track || option.pixels <= videoPixels) return fallback;
  const { camera, imageWidth } = option;
  let finished = false;
  async function nativeExposure() {
    const blob = await camera.takePhoto({ imageWidth });
    if (finished || signal.aborted || !blob.size || blob.size > 16 * 1024 * 1024) return;
    const image = await createImageBitmap(blob);
    try {
      const output = captureDimensions(image.width, image.height);
      if (finished || signal.aborted || output.width * output.height <= videoPixels) return;
      // Drawing oriented pixels into a new canvas also drops native photo metadata.
      return drawCapture(image, image.width, image.height);
    } finally { image.close(); }
  }
  let cancel!: () => void;
  const canceled = new Promise<undefined>(resolve => { cancel = () => resolve(undefined); });
  signal.addEventListener('abort', cancel, { once: true });
  const deadline = window.setTimeout(cancel, 1500);
  try {
    const exposure = nativeExposure().catch((error: unknown) => {
      if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError')) throw error;
      return undefined;
    });
    const still = await Promise.race([exposure, canceled]);
    if (signal.aborted || track.readyState === 'ended') {
      if (still) still.width = still.height = 0;
      throw new DOMException('Camera stopped', 'AbortError');
    }
    if (still) fallback.width = fallback.height = 0;
    return still ?? fallback;
  } catch (error) {
    fallback.width = fallback.height = 0;
    throw error;
  } finally {
    finished = true;
    window.clearTimeout(deadline);
    signal.removeEventListener('abort', cancel);
  }
}

async function preferContinuousFocus(track: MediaStreamTrack) {
  try {
    const capabilities = track.getCapabilities?.() as (MediaTrackCapabilities & { focusMode?: string[] }) | undefined;
    const settings = track.getSettings() as MediaTrackSettings & { focusMode?: string };
    if (!capabilities?.focusMode?.includes('continuous') || settings.focusMode === 'continuous') return;
    const current = track.getConstraints();
    const focus: MediaTrackConstraintSet & { focusMode: string } = { focusMode: 'continuous' };
    await track.applyConstraints({ ...current, advanced: [...(current.advanced ?? []), focus] });
  } catch { /* Some devices expose capabilities but leave control with the camera. */ }
}

async function encodeFrame(frame: HTMLCanvasElement, maximum: number, signal: AbortSignal) {
  const reduced = document.createElement('canvas');
  const clear = () => { reduced.width = reduced.height = frame.width = frame.height = 0; };
  signal.addEventListener('abort', clear, { once: true });
  try {
    // Preserve the same full exposure through each bounded encoding attempt.
    // Avoid ever silently shrinking a page to a thumbnail to fit the upload limit.
    const fullSize = Math.max(frame.width, frame.height);
    for (const limit of new Set([fullSize, Math.min(fullSize, 1600), Math.min(fullSize, 1280)])) {
      let image = frame;
      if (limit < fullSize) {
        const size = frameSize(frame.width, frame.height, limit);
        reduced.width = size.width;
        reduced.height = size.height;
        const context = reduced.getContext('2d');
        if (!context) throw new Error('Camera encoding unavailable');
        context.drawImage(frame, 0, 0, reduced.width, reduced.height);
        image = reduced;
      }
      for (const quality of [0.9, 0.76]) {
        signal.throwIfAborted();
        const blob = await new Promise<Blob | null>(resolve => image.toBlob(resolve, 'image/jpeg', quality));
        signal.throwIfAborted();
        if (!blob || blob.type !== 'image/jpeg' || !blob.size) throw new Error('Camera JPEG unavailable');
        if (blob.size <= maximum) {
          return new File([blob], 'document-photo.jpg', { type: 'image/jpeg' });
        }
      }
    }
    return null;
  } finally {
    signal.removeEventListener('abort', clear);
    clear();
  }
}

// Judge the exact encoded JPEG, including compression and any size reduction.
// The live guide and manual shutter both take this path before exposing a file.
type CaptureCheck = { issue: QualityIssue } | { issue: null; corners: DocumentPageCorners };
async function checkCapture(file: File, signal: AbortSignal): Promise<CaptureCheck> {
  signal.throwIfAborted();
  let worker: Worker;
  try { worker = new Worker('/document-capture/detect-worker.mjs', { type: 'module' }); }
  catch { return { issue: 'unavailable' }; }
  try {
    return await new Promise<CaptureCheck>(resolve => {
      const finish = (result: CaptureCheck) => {
        window.clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        resolve(result);
      };
      const abort = () => finish({ issue: 'unavailable' });
      const timer = window.setTimeout(abort, 6000);
      signal.addEventListener('abort', abort, { once: true });
      worker.onmessage = ({ data }: MessageEvent<Detection>) => {
        const issue = data?.issue, corners = data?.corners;
        if (issue === null && corners && [corners.topLeft, corners.topRight, corners.bottomRight, corners.bottomLeft]
          .every(point => point && point.x > 0 && point.x < 1 && point.y > 0 && point.y < 1)) finish({ issue, corners });
        else finish({ issue: issue === 'edges' || issue === 'closer' || issue === 'blur' || issue === 'glare' ? issue : 'unavailable' });
      };
      worker.onerror = event => { event.preventDefault(); abort(); };
      worker.onmessageerror = abort;
      try { worker.postMessage({ capture: file }); } catch { abort(); }
    });
  } finally { worker.terminate(); }
}

export function DocumentCamera({ labels, retakeLabel, autoStart = false, maxFileBytes, onCapture, onChooseFile,
  onPermissionInterrupted }: {
  labels: CameraLabels;
  retakeLabel: string;
  autoStart?: boolean;
  maxFileBytes: number;
  onCapture: (file: File, corners: DocumentPageCorners) => void;
  onChooseFile: () => void;
  onPermissionInterrupted?: (granted: Promise<boolean>) => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const still = useRef<StillOption | null>(null);
  const active = useRef<AbortController | null>(null);
  const shutter = useRef<AbortController | null>(null);
  const [state, setState] = useState<CameraState>('idle');
  const [message, setMessage] = useState<keyof CameraLabels>('cameraFraming');
  const [qualityIssue, setQualityIssue] = useState<QualityIssue | null>(null);
  const [outline, setOutline] = useState<Outline | null>(null);
  const [frame, setFrame] = useState({ width: 4, height: 3 });

  useEffect(() => {
    function close() {
      active.current?.abort();
      active.current = null;
      setState('paused');
      setOutline(null);
      setQualityIssue(null);
      setMessage('cameraFraming');
    }
    const conceal = () => { if (document.hidden) close(); };
    document.addEventListener('visibilitychange', conceal);
    window.addEventListener('pagehide', close);
    return () => {
      active.current?.abort();
      document.removeEventListener('visibilitychange', conceal);
      window.removeEventListener('pagehide', close);
    };
  }, []);

  async function takePhoto() {
    const live = active.current;
    const element = video.current;
    if (!live || shutter.current === live || live.signal.aborted || document.hidden || !element
      || !(element.srcObject instanceof MediaStream)) return;
    const track = element.srcObject.getVideoTracks()[0];
    if (!track) return;
    shutter.current = live;
    setOutline(null);
    setState('capturing');
    setMessage('cameraCapturing');
    let frame: HTMLCanvasElement;
    try { frame = await cameraExposure(element, track, still.current, live.signal); }
    catch (error) {
      if (live.signal.aborted) return;
      live.abort();
      active.current = null;
      const denied = error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError');
      setState(denied ? 'denied' : 'unavailable');
      setMessage(denied ? 'cameraDenied' : 'cameraCaptureFailed');
      setOutline(null);
      return;
    }
    if (live.signal.aborted || document.hidden) { frame.width = frame.height = 0; return; }
    live.abort();
    const encoding = new AbortController();
    active.current = encoding;
    try {
      const file = await encodeFrame(frame, maxFileBytes, encoding.signal);
      if (encoding.signal.aborted || document.hidden) return;
      if (!file) {
        active.current = null;
        setState('unavailable');
        setMessage('cameraTooLarge');
        return;
      }
      const check = await checkCapture(file, encoding.signal);
      if (encoding.signal.aborted || document.hidden) return;
      active.current = null;
      if (check.issue) {
        setQualityIssue(check.issue);
        setMessage(qualityMessages[check.issue]);
        setState('retake');
        return;
      }
      setState('idle');
      setMessage('cameraFraming');
      onCapture(file, check.corners);
    } catch {
      if (encoding.signal.aborted) return;
      active.current = null;
      setState('unavailable');
      setMessage('cameraCaptureFailed');
    }
  }

  async function start() {
    const element = video.current;
    if (!element || active.current || document.hidden) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      setState('unavailable');
      setMessage('cameraUnavailable');
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setState('starting');
    setMessage('cameraStarting');
    setQualityIssue(null);
    setOutline(null);
    function fail(denied = false) {
      if (signal.aborted) return;
      controller.abort();
      active.current = null;
      setState(denied ? 'denied' : 'unavailable');
      setMessage(denied ? 'cameraDenied' : 'cameraUnavailable');
      setOutline(null);
    }
    try {
      const focus: MediaTrackConstraintSet & { focusMode: string } = { focusMode: 'continuous' };
      // Prefer the rear camera first. Chromium handles optical settings in a
      // separate constraint set from the stream dimensions.
      const videoConstraints = { facingMode: { ideal: 'environment' }, width: { ideal: 1920 },
        height: { ideal: 1440 }, advanced: [{ facingMode: 'environment' }, focus] };
      // A phone's permission sheet can hide the page or take window focus.
      // Remember only a navigation intent and the permission decision. The
      // old camera still stops if the account boundary conceals this mount.
      const request = navigator.mediaDevices.getUserMedia({ audio: false, video: videoConstraints });
      const watching = new AbortController();
      const interrupted = () => {
        watching.abort();
        onPermissionInterrupted?.(request.then(() => true, () => false));
      };
      if (onPermissionInterrupted) {
        window.addEventListener('blur', interrupted, { signal: watching.signal });
        document.addEventListener('visibilitychange', () => { if (document.hidden) interrupted(); },
          { capture: true, signal: watching.signal });
        signal.addEventListener('abort', () => watching.abort(), { once: true, signal: watching.signal });
      }
      const stream = await request.finally(() => watching.abort());
      const tracks = stream.getTracks();
      if (signal.aborted || document.hidden) { tracks.forEach(track => track.stop()); return; }
      signal.addEventListener('abort', () => {
        still.current = null;
        tracks.forEach(track => track.stop());
        if (element.srcObject === stream) element.srcObject = null;
      }, { once: true });
      const track = stream.getVideoTracks()[0];
      if (!track) { fail(); return; }
      for (const track of tracks) track.addEventListener('ended', () => fail(), { once: true, signal });
      element.srcObject = stream;
      const deadline = window.setTimeout(() => fail(), 8000);
      signal.addEventListener('abort', () => window.clearTimeout(deadline), { once: true });
      await element.play();
      window.clearTimeout(deadline);
      if (signal.aborted || document.hidden) return;
      void preferContinuousFocus(track);
      void stillOption(track).then(option => {
        if (!signal.aborted && !document.hidden && active.current === controller) still.current = option;
      }).catch(error => {
        if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError')) fail(true);
      });
      setState('streaming');
      setMessage('cameraFraming');
      detectLivePage(element, signal, (next, issue) => {
        if (shutter.current === controller) return;
        setOutline(next);
        setMessage(next?.ready ? 'cameraHoldStill' : issue === 'closer' ? 'cameraRetakeCloser' : 'cameraFraming');
      }, () => {
        if (shutter.current === controller) return;
        setOutline(null);
        setMessage('cameraManual');
      }, () => void takePhoto());
    } catch (error) {
      fail(error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError'));
    }
  }

  const startOnOpen = useEffectEvent(() => { void start(); });
  useEffect(() => {
    if (!autoStart) return;
    let mounted = true;
    // Only the mount from the user's scan gesture may start the camera.
    queueMicrotask(() => { if (mounted) startOnOpen(); });
    return () => { mounted = false; };
  }, [autoStart]);

  const showVideo = state === 'starting' || state === 'streaming' || state === 'capturing';
  const edgeState = message === 'cameraManual' ? 'manual' : outline?.ready ? 'steady' : 'searching';
  const points = outline?.points.map(p => p.x + ',' + p.y).join(' ');
  return <div className='grid min-w-0 gap-2' data-document-camera={state} data-edge-state={edgeState}
    data-quality-issue={qualityIssue ?? undefined}>
    <div hidden={!showVideo} data-camera-viewport
      className='relative h-[min(44svh,24rem)] w-full overflow-hidden rounded-lg bg-black'>
      <video ref={video} muted playsInline autoPlay aria-hidden='true'
        onResize={({ currentTarget }) => {
          if (currentTarget.videoWidth && currentTarget.videoHeight) {
            setFrame({ width: currentTarget.videoWidth, height: currentTarget.videoHeight });
            setOutline(null);
          }
        }}
        className='absolute inset-0 h-full w-full object-contain object-center' />
      {state === 'streaming' && <svg aria-hidden='true' className='pointer-events-none absolute inset-0 h-full w-full'
        viewBox={'0 0 ' + (outline?.width ?? frame.width) + ' ' + (outline?.height ?? frame.height)}
        preserveAspectRatio='xMidYMid meet'>
        {outline ? <>
          <polygon data-camera-edges points={points} fill='none' stroke='white' strokeWidth='5' vectorEffect='non-scaling-stroke' />
          <polygon points={points} fill='none' stroke='#185e43' strokeWidth='2.5' vectorEffect='non-scaling-stroke' />
        </> : <rect data-camera-guide x={frame.width * 0.06} y={frame.height * 0.06}
          width={frame.width * 0.88} height={frame.height * 0.88} fill='none' stroke='white'
          strokeDasharray='6 6' strokeWidth='1.5' vectorEffect='non-scaling-stroke' />}
      </svg>}
    </div>
    {state !== 'idle' && state !== 'paused' && <p role='status' data-camera-status className='min-h-[2lh] text-sm'>{labels[message]}</p>}
    <div data-camera-actions className='account-action-row'>
      {((state === 'idle' && !autoStart) || state === 'paused' || state === 'denied' || state === 'unavailable' || state === 'retake') &&
        <Button type='button' data-camera-start data-joint-camera-launch data-joint-answer onClick={() => void start()}>
          <Camera aria-hidden='true' className='size-4 shrink-0' />
          {state === 'retake' ? retakeLabel : state === 'idle' || state === 'paused' ? labels.startCamera : labels.cameraRetry}
        </Button>}
      {state === 'streaming' && <Button type='button' data-camera-capture onClick={() => void takePhoto()}>
        <Camera aria-hidden='true' className='size-4 shrink-0' />{labels.cameraCapture}
      </Button>}
      {(!autoStart || state === 'denied' || state === 'unavailable' || state === 'retake') && <Button type='button' variant='secondary' data-camera-file data-joint-camera-choose-file
        onClick={() => { active.current?.abort(); onChooseFile(); }}>{labels.cameraChooseFile}</Button>}
    </div>
  </div>;
}
