'use client';

import { Pause, Play } from 'lucide-react';
import { getImageProps } from 'next/image';
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/controls/button';
import { useClientAccount } from './context';

export type IntakeChapterSection = 'filing' | 'household' | 'income' | 'documents' | 'review';
type Photo = 'family' | 'work' | 'records';
type PhotoProps = { current: boolean; onLoad?: () => void; onError?: () => void };
type Connection = EventTarget & { saveData?: boolean };
type PhotoState = { section: IntakeChapterSection; index: number; previous: Photo | null; ready: boolean };
type PhotoPlayback = 'opening' | 'manual' | 'stopped';

const photoOrder: Record<IntakeChapterSection, readonly Photo[]> = {
  filing: ['family', 'work', 'records'],
  household: ['family', 'records', 'work'],
  income: ['work', 'records', 'family'],
  documents: ['records', 'work', 'family'],
  review: ['records', 'family', 'work'],
};
// Open the compact case panel on people. Intake Review still opens on records.
const dashboardPhotoOrder = { ...photoOrder, review: photoOrder.filing };
const motionQuery = '(prefers-reduced-motion: reduce)';
const slideDuration = 10_000;
const fadeDuration = 650;
const openingMotionKey = 'jambo-finance-intake-opening-motion';
let openingMotionStopped = false;

function openingMotionAlreadyStopped() {
  if (typeof window === 'undefined' || openingMotionStopped) return true;
  try { return window.sessionStorage.getItem(openingMotionKey) === '1'; }
  catch { return false; }
}

function rememberOpeningPause() {
  openingMotionStopped = true;
  try { window.sessionStorage.setItem(openingMotionKey, '1'); } catch { /* The mounted page still remembers. */ }
}

function connection() {
  return (navigator as Navigator & { connection?: Connection }).connection;
}

function motionRestricted() {
  return window.matchMedia(motionQuery).matches || Boolean(connection()?.saveData);
}

function subscribeToPreferences(listener: () => void) {
  const motion = window.matchMedia(motionQuery);
  const network = connection();
  motion.addEventListener('change', listener);
  network?.addEventListener('change', listener);
  return () => {
    motion.removeEventListener('change', listener);
    network?.removeEventListener('change', listener);
  };
}

function subscribeToVisibility(listener: () => void) {
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
}

// Remove only the sides outside the portrait frame, in the same 28:72
// proportion as object-position. Every source retains all 992 rows.
const portraitCrops = [
  { width: 886, media: '(max-aspect-ratio: 3/5) and (min-height: 35rem)' },
  { width: 1186, media: '(max-aspect-ratio: 4/5) and (min-height: 35rem)' },
];

// Dashboard uses a landscape strip even on a portrait phone.
const dashboardCrops = [
  { width: 1186, media: '(max-width: 51.5rem) and (min-height: 46rem)' },
];

function ChapterPhoto({ photo, current, onLoad, onError, compact }: PhotoProps & { photo: Photo; compact: boolean }) {
  const source = `/images/intake-chapters/${photo}`;
  const { props } = getImageProps({
    src: `${source}-window-1586.webp`, width: 1586, height: 992,
    alt: '', unoptimized: true, loading: 'eager', fetchPriority: current ? 'high' : 'low', decoding: 'async',
  });
  const crops = compact ? dashboardCrops : portraitCrops;
  const imageReady = useCallback((element: HTMLImageElement | null) => {
    if (element?.complete && element.naturalWidth > 0) onLoad?.();
  }, [onLoad]);
  return <picture className='intake-chapter-photo-layer' data-current={current}
    data-photo-current={current} data-photo-id={photo} aria-hidden='true'>
    {crops.flatMap(({ media, width }) => ['avif', 'webp'].map(format =>
      <source key={`${width}-${format}`} media={media} type={`image/${format}`}
        srcSet={`${source}-window-${width}.${format}`} width={width} height={992} />))}
    <source type='image/avif' srcSet={`${source}-window-1586.avif`} width={1586} height={992} />
    <img {...props} ref={imageReady} onLoad={onLoad} onError={onError} />
  </picture>;
}

export function WindowArtwork({ section, compact = false, openingAutoPlay = false }: {
  section: IntakeChapterSection; compact?: boolean; openingAutoPlay?: boolean;
}) {
  const { intakeLabels: labels } = useClientAccount();
  const copy = labels.Chapters;
  const figure = useRef<HTMLElement>(null);
  const [controlSlot, setControlSlot] = useState<HTMLElement | null>(null);
  const attachFigure = useCallback((node: HTMLElement | null) => {
    figure.current = node;
    if (node) setControlSlot(node.closest('.client-account')?.querySelector<HTMLElement>('[data-dashboard-photo-control]') ?? null);
  }, []);
  const noteId = useId();
  const [playback, setPlayback] = useState<PhotoPlayback>(() => openingAutoPlay && !openingMotionAlreadyStopped()
    && !motionRestricted() ? 'opening' : 'stopped');
  const [intersecting, setIntersecting] = useState(() => typeof IntersectionObserver === 'undefined');
  const [photo, setPhoto] = useState<PhotoState>({ section, index: 0, previous: null, ready: false });
  const order = compact ? dashboardPhotoOrder : photoOrder;
  const photos = order[section];
  const currentPhoto = order[photo.section][photo.index];
  const chapterChanged = photo.section !== section;
  if (chapterChanged) {
    // Stop playback for the new chapter while keeping the last loaded picture.
    const displayed = photo.ready ? currentPhoto : photo.previous;
    const ready = displayed === photos[0];
    setPhoto({ section, index: 0, previous: ready ? null : displayed, ready });
  }
  if (playback !== 'stopped' && (chapterChanged || playback === 'opening' && !openingAutoPlay)) setPlayback('stopped');
  const stopPlayback = useCallback(() => {
    // A generic tab preference survives same-tab reloads and contains no case or account details.
    if (openingAutoPlay) rememberOpeningPause();
    setPlayback('stopped');
  }, [openingAutoPlay]);
  useEffect(() => {
    if (openingAutoPlay && motionRestricted()) rememberOpeningPause();
  }, [openingAutoPlay]);
  const subscribePreferences = useCallback((listener: () => void) => subscribeToPreferences(() => {
    if (motionRestricted()) stopPlayback();
    listener();
  }), [stopPlayback]);
  const subscribeVisibility = useCallback((listener: () => void) => subscribeToVisibility(() => {
    if (document.hidden) stopPlayback();
    listener();
  }), [stopPlayback]);
  const restricted = useSyncExternalStore(subscribePreferences, motionRestricted, () => true);
  const visible = useSyncExternalStore(subscribeVisibility, () => document.visibilityState === 'visible', () => false);
  const rotating = (playback === 'manual' || playback === 'opening' && openingAutoPlay) && visible && intersecting && !restricted;

  const advance = useCallback(() => setPhoto(value => {
    if (value.section !== section) return value;
    const next = (value.index + 1) % photos.length;
    const displayed = value.ready ? photos[value.index] : value.previous;
    return { section, index: next, previous: displayed === photos[next] ? null : displayed, ready: displayed === photos[next] };
  }), [photos, section]);

  useEffect(() => {
    if (!rotating || !photo.ready) return;
    const timer = window.setTimeout(advance, slideDuration);
    return () => window.clearTimeout(timer);
  }, [advance, photo, rotating]);

  useEffect(() => {
    if (!photo.ready || !photo.previous || !visible) return;
    const timer = window.setTimeout(() => setPhoto(value => value === photo
      ? { ...value, previous: null } : value), restricted ? 0 : fadeDuration);
    return () => window.clearTimeout(timer);
  }, [photo, restricted, visible]);

  useEffect(() => {
    const element = figure.current;
    const windowSurface = element?.closest('.guided-intake, .dashboard-window');
    if (!element || !windowSurface) return;
    const stopForInteraction = (event: Event) => {
      if (event.target instanceof Node && !element.contains(event.target)) {
        // The question heading receives programmatic focus on admission; answering or moving focus to controls still pauses.
        if (event.type === 'focusin' && event.target instanceof HTMLElement && event.target.id === 'guided-intake-question') return;
        stopPlayback();
      }
    };
    windowSurface.addEventListener('focusin', stopForInteraction);
    windowSurface.addEventListener('input', stopForInteraction);
    windowSurface.addEventListener('pointerdown', stopForInteraction);
    let seen = false;
    const observer = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
      const inView = entries[0]?.isIntersecting === true;
      setIntersecting(inView);
      if (inView) seen = true;
      else if (seen) stopPlayback();
    }) : null;
    observer?.observe(element);
    return () => {
      windowSurface.removeEventListener('focusin', stopForInteraction);
      windowSurface.removeEventListener('input', stopForInteraction);
      windowSurface.removeEventListener('pointerdown', stopForInteraction);
      observer?.disconnect();
    };
  }, [stopPlayback]);

  useEffect(() => {
    if (!rotating) return;
    // Dialogs may use a body portal. Never advance while one is open.
    const observer = new MutationObserver(() => {
      if (document.querySelector('dialog[open], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) {
        stopPlayback();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'data-state'] });
    return () => observer.disconnect();
  }, [rotating, stopPlayback]);

  function showPhoto(loaded: Photo) {
    setPhoto(value => value.section === section && photos[value.index] === loaded && !value.ready
      ? { ...value, ready: true } : value);
  }

  function keepPhoto(failed: Photo) {
    stopPlayback();
    setPhoto(value => {
      if (value.section !== section || photos[value.index] !== failed || !value.previous) return value;
      const index = photos.indexOf(value.previous);
      return index >= 0 ? { section, index, previous: null, ready: true } : value;
    });
  }

  const toggle = <Button type='button' variant='secondary' size='icon' data-photo-toggle disabled={restricted}
    aria-pressed={rotating} aria-label={rotating ? copy.pause : copy.play}
    title={rotating ? copy.pause : copy.play} aria-describedby={restricted || !compact ? noteId : undefined}
    onClick={() => { if (rotating) stopPlayback(); else setPlayback('manual'); }}>
    {rotating ? <Pause aria-hidden='true' size={16} /> : <Play aria-hidden='true' size={16} />}
  </Button>;

  return <figure ref={attachFigure} className='intake-chapter-artwork' data-intake-chapter-artwork
    data-photo-section={section} data-photo-playing={rotating} aria-label={copy.title}>
    {photo.previous && <ChapterPhoto key={photo.previous} compact={compact} photo={photo.previous} current={!photo.ready} />}
    <ChapterPhoto key={currentPhoto} compact={compact} photo={currentPhoto} current={photo.ready || !photo.previous}
      onLoad={() => showPhoto(currentPhoto)} onError={() => keepPhoto(currentPhoto)} />
    {controlSlot && createPortal(<>
      {toggle}
      {(restricted || !compact) && <span id={noteId} className='sr-only'>{restricted ? copy.reduced : copy.still}</span>}
    </>, controlSlot)}
    {!compact && <figcaption className='intake-chapter-photo-foot'>
      <div className='intake-chapter-photo-caption'>
        <p className='intake-chapter-photo-kicker'>{labels.guided.sections[section]}</p>
        <p className='intake-chapter-photo-title'>{copy.titles[section]}</p>
        <p className='intake-chapter-photo-copy'>{copy.descriptions[section]}</p>
      </div>
    </figcaption>}
  </figure>;
}

export function IntakeChapterArtwork({ section, openingAutoPlay }: { section: IntakeChapterSection; openingAutoPlay?: boolean }) {
  return <WindowArtwork section={section} openingAutoPlay={openingAutoPlay} />;
}
