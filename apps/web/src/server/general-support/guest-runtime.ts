import 'server-only';

import { sql } from 'drizzle-orm';
import { armMailWorker, createDeliveryQueue, fromDrizzle } from '@jambo-finance/mail/queue';
import { readDeliveryKey } from '@jambo-finance/mail/crypto';
import { createGuestRequestServices } from './guest-requests';
import { generalSupportMailOrigin } from './mail-origin';
import type { SupportTransaction } from './contracts';

export function consumeGeneralSupportProofCode(transaction: SupportTransaction, challengeId: string) {
  return fromDrizzle(transaction, sql).executeSql(
    `UPDATE mail_delivery SET encrypted_payload=NULL,payload_purged_at=clock_timestamp(),
      payload_purge_reason='consumed',revision=revision+1,updated_at=clock_timestamp()
      WHERE kind='proof-code' AND source_id=$1 AND encrypted_payload IS NOT NULL`, [challengeId]);
}

/** Lazy runtime composition; builds and configured-ingress rejection read no
 * proof key, email credentials or database settings. */
export function createGuestRuntime(environment: NodeJS.ProcessEnv = process.env) {
  const proofKey = environment.GENERAL_SUPPORT_PROOF_KEY;
  // Independently generated purpose key; never use the Better Auth secret.
  readDeliveryKey(proofKey);
  const queue = createDeliveryQueue({ deliveryKey: readDeliveryKey(environment.MAIL_DELIVERY_KEY) });
  const origin = generalSupportMailOrigin(environment);
  return createGuestRequestServices({ proofKey: proofKey!,
    armProofDelivery: transaction => armMailWorker(fromDrizzle(transaction, sql), environment),
    enqueueProofCode: (transaction, input) => queue.enqueueProofCode(fromDrizzle(transaction, sql), { ...input, origin }),
    consumeProofCode: consumeGeneralSupportProofCode,
  });
}
