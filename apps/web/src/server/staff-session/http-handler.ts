import 'server-only';

import { lockCurrentSignIn, readSessionPolicyStatus, recordSessionActivity } from '../authentication/session-access';
import { createSessionPolicyRequestHandler } from '../authentication/session-policy-handler';

/** Staff-only compatibility facade: authorization remains required and the
 * trusted services select the current server timing profile under the user lock. */
export function createStaffSessionRequestHandler(options: {
  origin: string;
  assertStaff: (headers: Headers) => Promise<void>;
  paths?: { status: string; activity: string; lock: string };
}) {
  if (typeof options.assertStaff !== 'function') throw new Error('An exact origin and staff authorizer are required.');
  return createSessionPolicyRequestHandler({
    origin: options.origin,
    authorize: options.assertStaff,
    paths: options.paths ?? { status: '/api/session-policy/status',
      activity: '/api/session-policy/activity', lock: '/api/session-policy/lock' },
    services: { status: readSessionPolicyStatus, activity: recordSessionActivity, lock: lockCurrentSignIn },
  });
}
