import { sessionChangeChannel } from '@/features/staff-session/controller';

/** Best-effort hint only; recipients still read their own current server policy. */
export function connectSessionChanges(onChange?: () => void) {
  let channel: BroadcastChannel | undefined;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(sessionChangeChannel);
      if (onChange) channel.addEventListener('message', event => {
        if (event.data === 'changed') onChange();
      });
    }
  } catch {
    // Other tabs still recheck on focus.
  }
  return {
    // A channel delivers only to its peers. Use the listener's instance to
    // avoid rereading status in the page that just verified its own session.
    notify() {
      try { channel?.postMessage('changed'); } catch {
        // A missed hint must not interrupt sign-in or replacement.
      }
    },
    close() {
      try { channel?.close(); } catch {
        // The listener is already leaving the page.
      }
    },
  };
}

export function notifySessionChange(): void {
  const channel = connectSessionChanges();
  try {
    channel.notify();
  } finally {
    channel.close();
  }
}
