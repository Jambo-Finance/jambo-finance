import 'server-only';

import { canonicalOrigin } from '@jambo-finance/mail/config';

/** D-065 instances share one development queue. The reviewed outbound portal
 * origin is shared with its worker; request transport/cookies keep their own
 * configured instance origin. Request bodies cannot choose either origin. */
export function generalSupportMailOrigin(environment: NodeJS.ProcessEnv = process.env): string {
  return canonicalOrigin(environment.PUBLIC_APP_ORIGIN ?? '');
}

/** The selected development site uses the shared portal's authenticated
 * relay. Never treat the local draft listener as the shared mail worker.
 * Only the server's configured public origin can receive this wake-up. */
export function guestSupportWakeEnvironment(environment: NodeJS.ProcessEnv) {
  if (environment.NODE_ENV !== 'development' || environment.JAMBO_LOCAL_AUTH_ENABLED !== 'true'
    || !environment.JAMBO_DEVELOPMENT_DRAFT_TARGET || !environment.MAIL_WAKE_RELAY_SECRET
    || !environment.MAIL_WAKE_SOCKET_PATH || !/^https:\/\/[a-z0-9-]+\.ngrok-free\.dev$/.test(environment.BETTER_AUTH_URL ?? '')
    || generalSupportMailOrigin(environment) !== 'https://jambofinance.com') return environment;
  return { NODE_ENV: environment.NODE_ENV, PUBLIC_APP_ORIGIN: environment.PUBLIC_APP_ORIGIN,
    MAIL_WAKE_RELAY_SECRET: environment.MAIL_WAKE_RELAY_SECRET };
}
