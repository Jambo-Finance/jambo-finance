'use client';

import { Images, Pause, Play, SkipBack, SkipForward } from 'lucide-react';
import { getImageProps } from 'next/image';
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '@/components/controls/button';
import { useClientAccount } from './context';

export type IntakeChapterSection = 'filing' | 'household' | 'income' | 'documents' | 'review';
type Photo = 'family' | 'work' | 'records';
type Connection = EventTarget & { saveData?: boolean };
type PhotoState = { section: IntakeChapterSection; index: number; previous: Photo | null; ready: boolean };

const photoOrder: Record<IntakeChapterSection, readonly Photo[]> = {
  filing: ['family', 'work', 'records'],
  household: ['family', 'records', 'work'],
  income: ['work', 'records', 'family'],
  documents: ['records', 'work', 'family'],
  review: ['records', 'family', 'work'],
};
const motionQuery = '(prefers-reduced-motion: reduce)';
const slideDuration = 10_000;
const fadeDuration = 650;

function connection() {
  return (navigator as Navigator & { connection?: Connection }).connection;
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

function ChapterPhoto({ photo, current, onLoad, onError }: {
  photo: Photo; current: boolean; onLoad?: () => void; onError?: () => void;
}) {
  const source = `/images/intake-chapters/${photo}`;
  const { props } = getImageProps({
    src: `${source}-desktop.webp`, alt: '', width: 640, height: photo === 'family' ? 855 : 854,
    unoptimized: true, loading: 'eager', fetchPriority: 'low', decoding: 'async',
  });
  return <picture className='intake-chapter-photo-layer' data-current={current}
    data-photo-current={current} data-photo-id={photo} aria-hidden='true'>
    <source media='(max-width: 42rem)' srcSet={`${source}-phone.webp`} width={480}
      height={photo === 'family' ? 759 : photo === 'work' ? 761 : 760} />
    <img {...props} onLoad={onLoad} onError={onError} />
  </picture>;
}

function IntakeChapterPhotos({ section }: { section: IntakeChapterSection }) {
  const { intakeLabels: labels } = useClientAccount();
  const copy = labels.Chapters;
  const figure = useRef<HTMLElement>(null);
  const noteId = useId();
  const controlsId = useId();
  const [controlsOpen, setControlsOpen] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [photo, setPhoto] = useState<PhotoState>({ section, index: 0, previous: null, ready: false });
  const photos = photoOrder[section];
  const currentPhoto = photoOrder[photo.section][photo.index];
  if (photo.section !== section) {
    // Reset this chapter's controls without discarding the last loaded picture.
    const displayed = photo.ready ? currentPhoto : photo.previous;
    const first = photos[0];
    setPhoto({ section, index: 0, previous: displayed === first ? null : displayed, ready: displayed === first });
    if (playing) setPlaying(false);
    if (controlsOpen) setControlsOpen(false);
  }
  const subscribePreferences = useCallback((listener: () => void) => subscribeToPreferences(() => {
    setPlaying(false);
    listener();
  }), []);
  const subscribeVisibility = useCallback((listener: () => void) => subscribeToVisibility(() => {
    if (document.hidden) setPlaying(false);
    listener();
  }), []);
  const restricted = useSyncExternalStore(subscribePreferences,
    () => window.matchMedia(motionQuery).matches || Boolean(connection()?.saveData), () => true);
  const visible = useSyncExternalStore(subscribeVisibility, () => document.visibilityState === 'visible', () => false);
  const rotating = playing && visible && !restricted;

  const advance = useCallback((direction: number) => setPhoto(value => {
    if (value.section !== section) return value;
    const next = (value.index + direction + photos.length) % photos.length;
    const displayed = value.ready ? photos[value.index] : value.previous;
    return { section, index: next, previous: displayed === photos[next] ? null : displayed, ready: displayed === photos[next] };
  }), [photos, section]);

  useEffect(() => {
    if (!rotating || !photo.ready) return;
    const timer = window.setTimeout(() => advance(1), slideDuration);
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
    const intake = element?.closest('.guided-intake');
    if (!element || !intake) return;
    const stopForForm = (event: Event) => {
      if (event.target instanceof Node && !element.contains(event.target)) {
        setPlaying(false);
        setControlsOpen(false);
      }
    };
    intake.addEventListener('focusin', stopForForm);
    intake.addEventListener('input', stopForForm);
    const observer = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
      if (!entries[0]?.isIntersecting) setPlaying(false);
    }) : null;
    observer?.observe(element);
    return () => {
      intake.removeEventListener('focusin', stopForForm);
      intake.removeEventListener('input', stopForForm);
      observer?.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!rotating) return;
    // Observe only while the owner has chosen Play; dialogs may use a body portal.
    const observer = new MutationObserver(() => {
      if (document.querySelector('dialog[open], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) {
        setPlaying(false);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'data-state'] });
    return () => observer.disconnect();
  }, [rotating]);

  function move(direction: number) {
    setPlaying(false);
    advance(direction);
  }

  function showPhoto(loaded: Photo) {
    setPhoto(value => value.section === section && photos[value.index] === loaded && !value.ready ? { ...value, ready: true } : value);
  }

  function keepPhoto(failed: Photo) {
    setPlaying(false);
    setPhoto(value => value.section === section && photos[value.index] === failed && value.previous
      ? { section, index: photos.indexOf(value.previous), previous: null, ready: true } : value);
  }

  return <figure ref={figure} className='intake-chapter-artwork' data-intake-chapter-artwork
    data-photo-section={section} data-photo-playing={rotating} aria-label={copy.title}
    onPointerEnter={event => { if (event.pointerType === 'mouse') setPlaying(false); }}
    onFocusCapture={() => setPlaying(false)}>
    {photo.previous && <ChapterPhoto key={photo.previous} photo={photo.previous} current={!photo.ready} />}
    <ChapterPhoto key={currentPhoto} photo={currentPhoto} current={photo.ready || !photo.previous}
      onLoad={() => showPhoto(currentPhoto)} onError={() => keepPhoto(currentPhoto)} />
    <figcaption className='intake-chapter-photo-foot'>
      <div className='intake-chapter-photo-caption'>
        <p className='intake-chapter-photo-kicker'>{labels.guided.sections[section]}</p>
        <p className='intake-chapter-photo-title'>{copy.titles[section]}</p>
        <p className='intake-chapter-photo-copy'>{copy.descriptions[section]}</p>
      </div>
      <div className='intake-chapter-photo-controls'>
        <Button variant='secondary' data-photo-options aria-expanded={controlsOpen} aria-controls={controlsId}
          onClick={() => { setPlaying(false); setControlsOpen(!controlsOpen); }}>
          <Images aria-hidden='true' size={16} />{copy.controls}
        </Button>
        <div id={controlsId} role='group' aria-label={copy.controls} hidden={!controlsOpen}>
          <Button variant='secondary' size='icon' data-photo-previous aria-label={copy.previous}
            title={copy.previous} onClick={() => move(-1)}><SkipBack aria-hidden='true' size={16} /></Button>
          <Button variant='secondary' size='icon' data-photo-toggle disabled={restricted} aria-pressed={rotating}
            aria-label={rotating ? copy.pause : copy.play} title={rotating ? copy.pause : copy.play}
            aria-describedby={noteId} onClick={() => setPlaying(value => !value)}>
            {rotating ? <Pause aria-hidden='true' size={16} /> : <Play aria-hidden='true' size={16} />}
          </Button>
          <Button variant='secondary' size='icon' data-photo-next aria-label={copy.next}
            title={copy.next} onClick={() => move(1)}><SkipForward aria-hidden='true' size={16} /></Button>
        </div>
      </div>
      <p className='intake-chapter-photo-note' id={noteId}>{restricted ? copy.reduced : copy.still}</p>
    </figcaption>
  </figure>;
}

export function IntakeChapterArtwork({ section }: { section: IntakeChapterSection }) {
  return <IntakeChapterPhotos section={section} />;
}
