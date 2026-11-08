import 'server-only';

import type { WorkspacePort } from '../../features/tax-filing-cases/contracts';
import { resolveCurrentSession } from '../authentication/current-session';
import { readTaxFilingCaseWorkspace, replyAsStaff } from './conversations';
import { assignSupport } from './support';
import { listAssignableSupportStaff, readTaxFilingCaseSupportTeam } from './team';

/** Request-scoped server bridge; never serialize this object to a browser. */
export function createTaxFilingCaseWorkspacePort(headers: Headers): WorkspacePort {
  // Retain this request's credentials privately. Later caller mutation must not
  // switch the viewer or any delegated operation to a different cookie.
  const requestHeaders = new Headers(headers);

  return {
    async read(input, signal) {
      signal.throwIfAborted();
      // Resolve before the service starts its transaction. Calling getSession
      // beneath a held session lock could wait on its own expired-row cleanup.
      const viewer = await resolveCurrentSession(requestHeaders);
      signal.throwIfAborted();
      const workspace = await readTaxFilingCaseWorkspace(requestHeaders, input);
      return { viewerUserId: viewer.userId, workspace };
    },
    async team(input, signal) {
      signal.throwIfAborted();
      return readTaxFilingCaseSupportTeam(requestHeaders, input);
    },
    async staff(input, signal) {
      signal.throwIfAborted();
      return listAssignableSupportStaff(requestHeaders, input);
    },
    async reply(input, signal) {
      signal.throwIfAborted();
      return replyAsStaff(requestHeaders, input);
    },
    async assign(input, signal) {
      signal.throwIfAborted();
      return assignSupport(requestHeaders, input);
    },
  };
}

// Each service owns its current-session/permission transaction. This bridge adds
// no outer transaction, cached principal, mail sending, or public endpoint.
// Abort prevents starting work; it cannot undo an operation already committed.
