import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';

export type SendPacer = <T>(prepareAndSend: (markStarted: () => void) => Promise<T>, signal?: AbortSignal) => Promise<T>;

async function waitForTurn(previous: Promise<void>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!signal) return previous;
  await new Promise<void>((resolve, reject) => {
    const abort = () => { reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    void previous.then(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    });
  });
}

/** One process-wide gate. Final eligibility runs in the turn immediately before
 * a real transport start. Once started, a send may overlap the next turn. */
export function createSendPacer(startsPerSecond: number): SendPacer {
  const interval = 1000 / startsPerSecond;
  let nextStart = 0;
  let tail = Promise.resolve();
  return async (prepareAndSend, signal) => {
    const previous = tail;
    let release!: () => void;
    const turn = new Promise<void>(resolve => { release = resolve; });
    tail = previous.then(() => turn);
    try {
      await waitForTurn(previous, signal);
      let remaining = nextStart - performance.now();
      while (remaining > 0) {
        await setTimeout(Math.ceil(remaining), undefined, { signal });
        remaining = nextStart - performance.now();
      }
      signal?.throwIfAborted();
      let started = false;
      return await prepareAndSend(() => {
        if (started) return;
        started = true;
        nextStart = performance.now() + interval;
        release();
      });
    } finally { release(); }
  };
}
