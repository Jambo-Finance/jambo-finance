import { staffPushKey } from '@jambo-finance/mail/config';

export function readStaffPushPublicKey(environment = process.env): string | null {
  if (environment.GENERAL_SUPPORT_STAFF_NOTICES_ENABLED !== 'true'
    || environment.STAFF_NOTICE_DELIVERY_ENABLED !== 'true'
    || environment.STAFF_WEB_PUSH_ENABLED !== 'true') return null;
  return staffPushKey(environment.STAFF_WEB_PUSH_PUBLIC_KEY, 65);
}
