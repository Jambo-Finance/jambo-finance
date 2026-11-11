export type ToastInput = Readonly<{
  id?: string;
  title: string;
  description?: string;
  variant?: 'info' | 'success' | 'error';
  duration?: number;
  /** Optional actions must be safe to ignore; never require a timed response. */
  action?: Readonly<{ label: string; onClick: () => void }>;
}>;

export type ToastEntry = Readonly<ToastInput & {
  id: string;
  variant: 'info' | 'success' | 'error';
  duration: number;
}>;

const defaultDuration = 6_000;

/** Ephemeral, provider-owned queue. No global state or browser storage. */
export function enqueueToast(current: readonly ToastEntry[], input: ToastInput, id: string, focusedId?: string): readonly ToastEntry[] {
  if (!input.title.trim() || current.some(toast => toast.id === id)) return current;
  const duration = typeof input.duration === 'number' && Number.isFinite(input.duration) ? input.duration : defaultDuration;
  const entry = Object.freeze({ ...input, id, variant: input.variant ?? 'info', duration: Math.max(defaultDuration, Math.min(30_000, duration)) });
  // Preserve the toast containing keyboard focus when a burst replaces an old
  // notice. Expired/dismissed IDs are released so future independent events work.
  const retained = current.length < 3 ? current : current.filter((_, index) => index !== current.findIndex(toast => toast.id !== focusedId));
  return Object.freeze([...retained, entry]);
}

export function removeToast(current: readonly ToastEntry[], id: string): readonly ToastEntry[] {
  return current.some(toast => toast.id === id) ? Object.freeze(current.filter(toast => toast.id !== id)) : current;
}
