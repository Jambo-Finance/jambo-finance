import 'server-only';

import { canonicalOrigin } from '@jambo-finance/mail/config';

/** D-065 instances share one development queue. The reviewed outbound portal
 * origin is shared with its worker; request transport/cookies keep their own
 * configured instance origin. Request bodies cannot choose either origin. */
export function generalSupportMailOrigin(environment: NodeJS.ProcessEnv = process.env): string {
  return canonicalOrigin(environment.PUBLIC_APP_ORIGIN ?? '');
}
