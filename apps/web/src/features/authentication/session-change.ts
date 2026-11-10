import { sessionChangeChannel } from '@/features/staff-session/controller';

/** Best-effort hint only; recipients still read their own current server policy. */
export function notifySessionChange(): void {
  if (typeof BroadcastChannel === 'undefined') return;
  try {
    const channel = new BroadcastChannel(sessionChangeChannel);
    try { channel.postMessage('changed'); }
    finally { channel.close(); }
  } catch {
    // Other tabs still recheck on focus; an unavailable hint cannot block completion.
  }
}
