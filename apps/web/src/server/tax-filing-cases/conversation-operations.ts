import 'server-only';

import type { ConversationOperations } from '../../features/tax-filing-cases/conversation-contracts';
import type { TaxFilingCaseOperationPolicy, TaxFilingCaseResourceAccess, TaxFilingCaseStaffReadAccess } from './transactions';
import { readStaffCaseMessages, readTaxFilingCaseConversation, replyAsStaff } from './conversations';
import { assignSupport, revokeSupport } from './support-assignments';
import { listAssignableSupportStaff, readTaxFilingCaseSupportTeam } from './support-team';

/** Request-scoped server bridge; never serialize this object to a browser. */
export function createCaseConversationOperations(headers: Headers, policy: TaxFilingCaseOperationPolicy = {}) {
  // Retain this request's credentials privately. Later caller mutation must not
  // switch the viewer or any delegated operation to a different cookie.
  const requestHeaders = new Headers(headers);
  const { recheckResourceAccess, lockStaffReadAccess } = policy;

  async function viewed<Result extends object>(work: (requestPolicy: TaxFilingCaseOperationPolicy) => Promise<Result>,
    lockRead?: TaxFilingCaseStaffReadAccess) {
    let viewerUserId: string | undefined;
    const captureViewer: TaxFilingCaseResourceAccess = async (transaction, binding) => {
      await recheckResourceAccess?.(transaction, binding);
      // This is the service's native identity on its caller transaction, not a
      // second request lookup. Every operation has its own capture, including
      // concurrent calls and hosts that supply no additional resource policy.
      viewerUserId = binding.userId;
    };
    const captureReadViewer: TaxFilingCaseStaffReadAccess | undefined = lockRead && (async (transaction, binding, onInitialStatus) => {
      // No wait follows acquisition, so its immediate proof can reach lockActor.
      const assertCurrent = await lockRead(transaction, binding, onInitialStatus);
      viewerUserId = binding.userId;
      return assertCurrent;
    });
    const requestPolicy: TaxFilingCaseOperationPolicy = Object.freeze(captureReadViewer
      ? { lockStaffReadAccess: captureReadViewer } : { recheckResourceAccess: captureViewer });
    const result = await work(requestPolicy);
    if (!viewerUserId) throw new Error('The case operation did not establish its viewer.');
    return { ...result, viewerUserId };
  }

  return {
    async read(input, signal) {
      signal.throwIfAborted();
      return viewed(async requestPolicy => ({
        workspace: await readTaxFilingCaseConversation(requestHeaders, input, requestPolicy),
      }), lockStaffReadAccess);
    },
    async readNewMessages(input, signal) {
      signal.throwIfAborted();
      return viewed(requestPolicy => readStaffCaseMessages(requestHeaders, input, requestPolicy), lockStaffReadAccess);
    },
    async team(input, signal) {
      signal.throwIfAborted();
      return viewed(requestPolicy => readTaxFilingCaseSupportTeam(requestHeaders, input, requestPolicy));
    },
    async staff(input, signal) {
      signal.throwIfAborted();
      return viewed(requestPolicy => listAssignableSupportStaff(requestHeaders, input, requestPolicy));
    },
    async reply(input, signal) {
      signal.throwIfAborted();
      return viewed(requestPolicy => replyAsStaff(requestHeaders, input, requestPolicy));
    },
    async revoke(input, signal) {
      signal.throwIfAborted();
      return viewed(requestPolicy => revokeSupport(requestHeaders, input, requestPolicy));
    },
    async assign(input, signal) {
      signal.throwIfAborted();
      return viewed(requestPolicy => assignSupport(requestHeaders, input, requestPolicy));
    },
  } satisfies ConversationOperations;
}

// Each service owns its current-session/permission transaction. This bridge adds
// no outer transaction, cached principal, mail sending, or public endpoint.
// Abort prevents starting work; it cannot undo an operation already committed.
