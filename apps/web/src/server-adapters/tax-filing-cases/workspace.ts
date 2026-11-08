import 'server-only';

import type { WorkspacePort } from '../../features/tax-filing-cases/contracts';
import { resolveCurrentSession } from '../authentication/current-session';
import type { TaxFilingCaseOperationPolicy } from './context';
import { readTaxFilingCaseWorkspace, replyAsStaff } from './conversations';
import { assignSupport } from './support';
import { listAssignableSupportStaff, readTaxFilingCaseSupportTeam } from './team';

/** Request-scoped server bridge; never serialize this object to a browser. */
export function createTaxFilingCaseWorkspacePort(headers: Headers, policy: TaxFilingCaseOperationPolicy = {}): WorkspacePort {
  // Retain this request's credentials privately. Later caller mutation must not
  // switch the viewer or any delegated operation to a different cookie.
  const requestHeaders = new Headers(headers);
  const requestPolicy = Object.freeze({ recheckResourceAccess: policy.recheckResourceAccess });

  return {
    async read(input, signal) {
      signal.throwIfAborted();
      // Resolve before the service starts its transaction. Calling getSession
      // beneath a held session lock could wait on its own expired-row cleanup.
      const viewer = await resolveCurrentSession(requestHeaders);
      signal.throwIfAborted();
      const workspace = await readTaxFilingCaseWorkspace(requestHeaders, input, requestPolicy);
      return { viewerUserId: viewer.userId, workspace };
    },
    async team(input, signal) {
      signal.throwIfAborted();
      return readTaxFilingCaseSupportTeam(requestHeaders, input, requestPolicy);
    },
    async staff(input, signal) {
      signal.throwIfAborted();
      return listAssignableSupportStaff(requestHeaders, input, requestPolicy);
    },
    async reply(input, signal) {
      signal.throwIfAborted();
      return replyAsStaff(requestHeaders, input, requestPolicy);
    },
    async assign(input, signal) {
      signal.throwIfAborted();
      return assignSupport(requestHeaders, input, requestPolicy);
    },
  };
}

// Each service owns its current-session/permission transaction. This bridge adds
// no outer transaction, cached principal, mail sending, or public endpoint.
// Abort prevents starting work; it cannot undo an operation already committed.
