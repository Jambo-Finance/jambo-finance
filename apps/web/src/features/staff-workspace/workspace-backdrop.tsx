'use client';

import { ChevronLeft, ChevronRight, Pause, Play } from 'lucide-react';
import { getImageProps } from 'next/image';
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Button } from '@/components/controls/button';
import type { WorkspaceLabels } from './labels';
import './workspace-backdrop.css';

const scenes = [
  { id: 'morning', file: 'case-desk' },
  { id: 'team', file: 'case-desk-team' },
  { id: 'review', file: 'case-desk-review' },
  { id: 'planning', file: 'case-desk-planning' },
  { id: 'evening', file: 'case-desk-evening' },
] as const;
const sceneDuration = 9_000;
const motionQuery = '(prefers-reduced-motion: reduce)';
const solidBackdropQuery = '(prefers-reduced-transparency: reduce), (forced-colors: active)';

type Slide = { current: number; previous: number | null; requested: number; failed: readonly number[] };

function subscribeToMotion(listener: () => void) {
  const motion = window.matchMedia(motionQuery);
  const solidBackdrop = window.matchMedia(solidBackdropQuery);
  motion.addEventListener('change', listener);
  solidBackdrop.addEventListener('change', listener);
  return () => {
    motion.removeEventListener('change', listener);
    solidBackdrop.removeEventListener('change', listener);
  };
}

function subscribeToVisibility(listener: () => void) {
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
}

function changeSlide(slide: Slide, direction: number): Slide {
  let requested = slide.requested;
  for (let step = 0; step < scenes.length; step++) {
    requested = (requested + direction + scenes.length) % scenes.length;
    if (!slide.failed.includes(requested)) break;
  }
  return requested === slide.previous
    ? { ...slide, current: requested, previous: slide.current, requested }
    : { ...slide, requested };
}

function BackdropPhoto({ index, current, previous, onLoad, onError }: {
  index: number; current: boolean; previous: boolean; onLoad: () => void; onError: () => void;
}) {
  const scene = scenes[index];
  const source = `/images/staff-workspace/${scene.file}`;
  const { props } = getImageProps({ src: `${source}-480.webp`, alt: '', width: 480, height: 320, unoptimized: true });
  return <picture className='workspace-backdrop-photo' data-photo={scene.id}
    data-current={current || undefined} data-previous={previous || undefined}>
    <source media={solidBackdropQuery}
      srcSet='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' />
    <source media='(min-width: 48rem)' srcSet={`${source}-960.webp`} width={960} height={640} />
    <img {...props} onLoad={onLoad} onError={onError} />
  </picture>;
}

export function WorkspaceBackdrop({ labels, active, showPhotos = true, children }: {
  labels: WorkspaceLabels['slideshow']; active: boolean; showPhotos?: boolean; children: (controls: ReactNode) => ReactNode;
}) {
  const [slide, setSlide] = useState<Slide>({ current: 0, previous: null, requested: 0, failed: [] });
  const [autoplay, setAutoplay] = useState(true);
  const reduceMotion = useSyncExternalStore(subscribeToMotion,
    () => window.matchMedia(motionQuery).matches || window.matchMedia(solidBackdropQuery).matches, () => true);
  const visible = useSyncExternalStore(subscribeToVisibility, () => document.visibilityState === 'visible', () => false);
  const rotating = showPhotos && active && autoplay && visible && !reduceMotion;

  useEffect(() => {
    if (!rotating || slide.current !== slide.requested) return;
    const timeout = window.setTimeout(() => setSlide(value => changeSlide(value, 1)), sceneDuration);
    return () => window.clearTimeout(timeout);
  }, [rotating, slide]);

  function move(direction: number) {
    setAutoplay(false);
    setSlide(value => changeSlide(value, direction));
  }

  function showLoadedPhoto(index: number) {
    setSlide(value => index === value.requested && index !== value.current
      ? { ...value, current: index, previous: value.current }
      : value);
  }

  function keepCurrentPhoto(index: number) {
    setSlide(value => index === value.requested && index !== value.current
      ? { ...value, requested: value.current, failed: [...value.failed, index] }
      : value);
  }

  function pauseOnKeyboardFocus(event: React.FocusEvent<HTMLButtonElement>) {
    if (event.currentTarget.matches(':focus-visible')) setAutoplay(false);
  }

  if (!showPhotos) return children(null);
  const displayed = new Set([slide.current, slide.previous, slide.requested]);
  const controls = active && <div className='workspace-slideshow-controls' role='group' aria-label={labels.title}>
    {!reduceMotion && <Button variant='secondary' size='icon' aria-label={autoplay ? labels.pause : labels.play}
      title={autoplay ? labels.pause : labels.play} onClick={() => setAutoplay(playing => !playing)}>
      {autoplay ? <Pause aria-hidden='true' /> : <Play aria-hidden='true' />}
    </Button>}
    <Button variant='secondary' size='icon' aria-label={labels.previous} title={labels.previous}
      onFocus={pauseOnKeyboardFocus} onClick={() => move(-1)}>
      <ChevronLeft aria-hidden='true' />
    </Button>
    <span className='workspace-slideshow-count' aria-live={autoplay && !reduceMotion ? 'off' : 'polite'} aria-atomic='true'>
      {slide.current + 1} / {scenes.length}
    </span>
    <Button variant='secondary' size='icon' aria-label={labels.next} title={labels.next}
      onFocus={pauseOnKeyboardFocus} onClick={() => move(1)}>
      <ChevronRight aria-hidden='true' />
    </Button>
  </div>;

  return <>
    <div className='workspace-backdrop' data-scene={scenes[slide.current].id} aria-hidden='true'>
      {scenes.map((scene, index) => displayed.has(index) && <BackdropPhoto key={scene.id} index={index}
        current={slide.current === index} previous={slide.previous === index}
        onLoad={() => showLoadedPhoto(index)} onError={() => keepCurrentPhoto(index)} />)}
    </div>
    {children(controls)}
  </>;
}
