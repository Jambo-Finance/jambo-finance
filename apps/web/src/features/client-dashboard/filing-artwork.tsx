import { getImageProps } from 'next/image';
import './filing-artwork.css';

const widths = [288, 384, 576, 756];

export function FilingArtwork({ stage, sizes: requestedSizes }: { stage: 'tax-questions' | 'documents'; sizes?: string }) {
  const questions = stage === 'tax-questions';
  const source = `/images/client-dashboard/neighborhood-moments/${stage}`;
  // The welcome art stacks at a 555px content width and the dashboard shell
  // caps at 72rem. Match the painted image width, including the mobile cap.
  const sizes = requestedSizes ?? (questions
    ? '(max-width: 595px) 288px, (max-width: 672px) calc((100vw - 40px) * 0.513), min(512px, calc((100vw - 56px) * 0.513))'
    : '224px');
  const srcSet = (format: 'avif' | 'webp') =>
    widths.map(width => `${source}-${width}.${format} ${width}w`).join(', ');
  const { props } = getImageProps({
    src: `${source}-288.webp`,
    width: 288,
    height: 192,
    alt: '',
    unoptimized: true,
    loading: questions ? 'eager' : 'lazy',
    fetchPriority: 'low',
    decoding: 'async',
  });

  return <picture className='filing-artwork' aria-hidden='true'>
    <source type='image/avif' srcSet={srcSet('avif')} sizes={sizes} />
    <source type='image/webp' srcSet={srcSet('webp')} sizes={sizes} />
    <img {...props} />
  </picture>;
}
