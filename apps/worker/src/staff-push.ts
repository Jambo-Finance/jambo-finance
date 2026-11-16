import webPush from 'web-push';
import { staffPushEndpoint, staffPushKey } from '@jambo-finance/mail/config';
import type { MailLocale } from '@jambo-finance/mail/contracts';

export type StaffPushSubscription = Readonly<{ id: string; sessionId: string; endpoint: string; p256dh: string; auth: string }>;
export type StaffPushSender = (subscription: StaffPushSubscription, payload: Readonly<{ id: string; locale: MailLocale; test?: true }>,
  signal: AbortSignal) => Promise<'accepted' | 'endpoint-expired' | 'retry' | 'rejected'>;

export function createStaffPushSender(vapidDetails: Readonly<{ publicKey: string; privateKey: string; subject: string }>,
  request = globalThis.fetch): StaffPushSender {
  return async (subscription, payload, signal) => {
    const endpoint = staffPushEndpoint(subscription.endpoint);
    const p256dh = staffPushKey(subscription.p256dh, 65), auth = staffPushKey(subscription.auth, 16);
    if (!endpoint || !p256dh || !auth) return 'rejected';
    let details;
    try {
      details = webPush.generateRequestDetails({ endpoint, keys: { p256dh, auth } }, JSON.stringify(payload), {
        vapidDetails, contentEncoding: 'aes128gcm', TTL: 60, urgency: 'normal',
      });
    } catch { return 'rejected'; }
    const response = await request(endpoint, { method: 'POST', headers: details.headers,
      body: details.body && Uint8Array.from(details.body), cache: 'no-store', redirect: 'error', signal });
    void response.body?.cancel().catch(() => {});
    if (response.ok) return 'accepted';
    if (response.status === 404 || response.status === 410) return 'endpoint-expired';
    if (response.status === 429 || response.status === 503) return 'retry';
    return 'rejected';
  };
}
