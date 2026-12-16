import 'server-only';

import { isDeepStrictEqual } from 'node:util';
import { canonicalEmail, canonicalOrigin } from '@jambo-finance/mail/config';
import { mailDelivery as delivery } from '@jambo-finance/mail/delivery-schema';
import { replacementNeededSourceId, reviewReadySourceId } from '@jambo-finance/mail/queue';
import { and, eq, gt, sql } from 'drizzle-orm';
import { clientCaseConversationPath } from '../../features/tax-filing-cases/client-routes';
import { isUuid, isUuidV4 } from '../../lib/route-identifiers';
import { getDatabase } from '../database';
import type { JointReplacementRuntime } from './intake-document-runtime';
import { readDocumentRequestLinkInTransaction } from './private-file-requests';
import { readReviewReadyPublicationInTransaction, type ReviewedReturnPolicy } from './reviewed-return';

type ReadRequest = Readonly<{
  kind: 'document-request' | 'replacement-needed' | 'review-ready';
  deliveryId: string;
  attemptToken: string;
}>;

export type ProtectedNoticeReadPolicies = Readonly<{
  documentRequest?: Parameters<typeof readDocumentRequestLinkInTransaction>[2];
  replacementNeeded?: Readonly<{ origin: string; jointReplacement: JointReplacementRuntime }>;
  reviewReady?: Readonly<{ origin: string; policy: Pick<ReviewedReturnPolicy, 'practiceCases' | 'deployment'> }>;
}>;

const binding = {
  sourceId: delivery.sourceId, taxFilingCaseId: delivery.taxFilingCaseId, recipientUserId: delivery.requesterUserId,
  membershipRevision: delivery.membershipRevision, recipientEmail: delivery.recipientEmail,
  locale: delivery.locale, origin: delivery.origin,
};
const approvalBinding = {
  ...binding, eventId: delivery.caseReturnReviewEventId, returnVersionId: delivery.caseReturnVersionId,
  reviewRevision: delivery.caseReturnReviewRevision, clientGrantId: delivery.caseReturnClientGrantId,
};

function parseRequest(input: unknown): ReadRequest | null {
  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype
    || Object.keys(input).sort().join(',') !== 'attemptToken,deliveryId,kind') return null;
  const { kind, deliveryId, attemptToken } = input as Record<string, unknown>;
  if ((kind !== 'document-request' && kind !== 'replacement-needed' && kind !== 'review-ready')
    || typeof deliveryId !== 'string' || deliveryId !== deliveryId.toLowerCase() || !isUuid(deliveryId)
    || typeof attemptToken !== 'string' || attemptToken !== attemptToken.toLowerCase() || !isUuidV4(attemptToken)) return null;
  return { kind, deliveryId, attemptToken };
}

/** Web alone resolves the saved subject and current Case policy. Separate
 * lease reads avoid blocking Mail while Case admission waits on its own lock. */
export async function readProtectedNoticeLink(input: unknown, policies: ProtectedNoticeReadPolicies,
  signal?: AbortSignal): Promise<string | null> {
  const request = parseRequest(input);
  if (!request) return null;
  const scope = request.kind === 'document-request' ? policies.documentRequest
    : request.kind === 'replacement-needed' ? policies.replacementNeeded : policies.reviewReady;
  if (!scope) return null;
  let origin: string;
  try { origin = canonicalOrigin(scope.origin); }
  catch { return null; }

  signal?.throwIfAborted();
  return getDatabase().transaction(async transaction => {
    await transaction.execute(sql`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '5s', true)`);
    const active = and(eq(delivery.id, request.deliveryId), eq(delivery.kind, request.kind),
      eq(delivery.origin, origin), eq(delivery.attemptToken, request.attemptToken), eq(delivery.state, 'sending'),
      gt(delivery.leaseExpiresAt, sql`clock_timestamp()`));
    const readBinding = async () => {
      if (request.kind === 'review-ready') {
        const [saved] = await transaction.select(approvalBinding).from(delivery).where(active).limit(1);
        return saved && { kind: 'review-ready' as const, saved };
      }
      if (request.kind === 'replacement-needed') {
        const [saved] = await transaction.select({ ...binding, replacementRequestId: delivery.caseReplacementRequestId })
          .from(delivery).where(active).limit(1);
        return saved && { kind: 'replacement-needed' as const, saved };
      }
      const [saved] = await transaction.select(binding).from(delivery).where(active).limit(1);
      return saved && { kind: 'document-request' as const, saved };
    };

    const admitted = await readBinding();
    if (!admitted) return null;
    const { sourceId, taxFilingCaseId, recipientUserId, membershipRevision, recipientEmail, locale } = admitted.saved;
    if (!taxFilingCaseId || !isUuidV4(taxFilingCaseId) || !recipientUserId || recipientUserId.length > 256
      || recipientUserId !== recipientUserId.trim() || !membershipRevision || membershipRevision < 1
      || (locale !== 'en' && locale !== 'sw')) return null;
    try { if (canonicalEmail(recipientEmail) !== recipientEmail) return null; }
    catch { return null; }
    signal?.throwIfAborted();

    let href: string | null;
    const recipient = { taxFilingCaseId, recipientUserId, membershipRevision, recipientEmail, locale, origin };
    if (request.kind === 'document-request' && policies.documentRequest) {
      if (!isUuidV4(sourceId) || sourceId !== sourceId.toLowerCase()) return null;
      href = await readDocumentRequestLinkInTransaction(transaction, { ...recipient, fileRequestId: sourceId },
        policies.documentRequest);
    } else if (admitted.kind === 'replacement-needed' && policies.replacementNeeded) {
      const { replacementRequestId } = admitted.saved;
      if (!replacementRequestId || !isUuidV4(replacementRequestId)
        || replacementNeededSourceId(replacementRequestId, recipientUserId) !== sourceId) return null;
      const { readReplacementNeededLinkInTransaction } = await import('./intake');
      href = await readReplacementNeededLinkInTransaction(transaction, { ...recipient, replacementRequestId },
        policies.replacementNeeded);
    } else if (policies.reviewReady && admitted.kind === 'review-ready') {
      const { eventId, returnVersionId, reviewRevision, clientGrantId } = admitted.saved;
      if (!eventId || !isUuidV4(eventId) || !returnVersionId || !isUuidV4(returnVersionId)
        || !reviewRevision || reviewRevision < 1 || !clientGrantId || !isUuidV4(clientGrantId)
        || reviewReadySourceId(eventId, recipientUserId) !== sourceId) return null;
      const allowed = await readReviewReadyPublicationInTransaction(transaction, {
        ...recipient, eventId, returnVersionId, reviewRevision, clientGrantId,
      }, policies.reviewReady.policy);
      href = allowed ? new URL(`/${locale}${clientCaseConversationPath(taxFilingCaseId)}`, origin).href : null;
    } else return null;
    if (!href) return null;

    signal?.throwIfAborted();
    const current = await readBinding();
    signal?.throwIfAborted();
    return isDeepStrictEqual(admitted, current) ? href : null;
  }, { isolationLevel: 'read committed' });
}
