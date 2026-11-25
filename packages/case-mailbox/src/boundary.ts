/** Bound a trusted external evidence callback without leaving listeners or an
 * unobserved rejection behind if its implementation ignores cancellation. */
export async function withCaseMailboxBoundary<T>(signal: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const lifetime = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    onAbort = () => {
      lifetime.abort();
      reject(new Error('The Case mailbox operation was stopped.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      lifetime.abort();
      reject(new Error('The Case mailbox evidence deadline elapsed.'));
    }, 10_000);
  });
  const pending = Promise.resolve().then(() => {
    lifetime.signal.throwIfAborted();
    return work(lifetime.signal);
  });
  try {
    const result = await Promise.race([pending, interrupted]);
    signal?.throwIfAborted();
    return result;
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}
