'use client';

import Image from 'next/image';
import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { Button } from '@/components/controls/button';
import type { DashboardLabels } from './labels';

const pictures = [
  { key: 'prepare', file: 'prepare-together.webp' },
  { key: 'options', file: 'work-through-questions.webp' },
  { key: 'help', file: 'ask-for-help.webp' },
] as const;
const slideDuration = 9_000;
const motionQuery = '(prefers-reduced-motion: reduce)';

function subscribeToMotion(callback: () => void) {
  const query = window.matchMedia(motionQuery);
  query.addEventListener('change', callback);
  return () => query.removeEventListener('change', callback);
}

function subscribeToVisibility(callback: () => void) {
  document.addEventListener('visibilitychange', callback);
  return () => document.removeEventListener('visibilitychange', callback);
}

function advance(current: number, direction: number) {
  return (current + direction + pictures.length) % pictures.length;
}

export function DashboardLockSlideshow({ labels, headingId }: {
  labels: DashboardLabels['lock']['slideshow'];
  headingId: string;
}) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [autoplay, setAutoplay] = useState(true);
  const [hovered, setHovered] = useState(false);
  const reduceMotion = useSyncExternalStore(subscribeToMotion, () => window.matchMedia(motionQuery).matches, () => true);
  const visible = useSyncExternalStore(subscribeToVisibility, () => document.visibilityState === 'visible', () => false);
  const rotating = autoplay && visible && !hovered && !reduceMotion;
  const slideTitleId = useId();
  const { key, file } = pictures[activeIndex];
  const slide = labels.slides[key];

  useEffect(() => {
    if (!rotating) return;
    const timer = window.setTimeout(() => setActiveIndex(index => advance(index, 1)), slideDuration);
    return () => window.clearTimeout(timer);
  }, [activeIndex, rotating]);

  function move(direction: number) {
    setAutoplay(false);
    setActiveIndex(index => advance(index, direction));
  }

  return <div className='dashboard-lock-slideshow' role='group' aria-roledescription={labels.carouselRole}
    aria-labelledby={headingId} onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
    onFocusCapture={event => { if (event.target.matches(':focus-visible')) setAutoplay(false); }}>
    <div className='dashboard-lock-slide-controls'>
      {!reduceMotion && <Button variant='secondary' type='button'
        onClick={() => setAutoplay(playing => !playing)} aria-label={autoplay ? labels.pauseLabel : labels.playLabel}>
        {autoplay ? labels.pause : labels.play}
      </Button>}
      <div className='dashboard-lock-slide-steps'>
        <Button variant='secondary' type='button' onClick={() => move(-1)} aria-label={labels.previous}>
          <span aria-hidden='true'>←</span>
        </Button>
        <span aria-hidden='true' className='dashboard-lock-slide-count'>{activeIndex + 1} / {pictures.length}</span>
        <Button variant='secondary' type='button' onClick={() => move(1)} aria-label={labels.next}>
          <span aria-hidden='true'>→</span>
        </Button>
      </div>
    </div>
    <div aria-live={rotating ? 'off' : 'polite'} aria-atomic='true'>
      <figure className='dashboard-lock-slide' key={key} role='group' aria-roledescription={labels.slideRole}
        aria-labelledby={slideTitleId}>
        <div className='dashboard-lock-slide-picture' data-scene={key}>
          <Image src={'/images/client-dashboard/session-lock/' + file} alt={slide.alt} fill
            sizes='(max-width: 44rem) 92vw, (max-width: 75rem) 46vw, 560px' loading='eager' unoptimized />
        </div>
        <figcaption id={slideTitleId}>{slide.title}</figcaption>
      </figure>
    </div>
  </div>;
}
