import { mergeTailwindClassNames } from '@/lib/tailwind-class-names';

export function Skeleton({ className }: { className?: string }) {
  return <span aria-hidden="true" className={mergeTailwindClassNames('block max-w-full rounded-md bg-border', className)} />;
}
