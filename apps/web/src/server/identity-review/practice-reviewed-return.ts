import 'server-only';

import { isAPIError } from 'better-auth/api';
import { sql } from 'drizzle-orm';
import { readApprovedReturnInTransaction, type ReviewedReturnPolicy } from '../tax-filing-cases/reviewed-return';
import type { PracticeReviewedReturnReader } from './practice-authorization';

/** The configured cases are fictional and server-owned. The shared reader
 * keeps approved-return, exact artifact and source admission with Journey. */
export function createPracticeReviewedReturnReader(policy: ReviewedReturnPolicy): PracticeReviewedReturnReader {
  return {
    async read(context, expected) {
      try {
        const approved = await readApprovedReturnInTransaction(context.transaction,
          { taxFilingCaseId: context.taxFilingCase.id, ...expected }, policy);
        return { practice: true, snapshot: approved.record, currentSource: approved.record.version.source,
          currentSourcePredicate: approved.currentSourcePredicate };
      } catch (error) {
        // An old receipt can still be read when its return is no longer ready.
        // This result cannot create a receipt. If readiness changes after a
        // write, the service compares both reads and rolls back that write.
        if (isAPIError(error) && error.statusCode === 409 && [
          'RETURN_CHANGED', 'RETURN_SOURCE_CHANGED', 'RETURN_SOURCE_UNAVAILABLE', 'RETURN_ARTIFACT_UNAVAILABLE',
        ].includes(String(error.body?.code))) {
          return { practice: true, snapshot: null, currentSource: null, currentSourcePredicate: sql<boolean>`true` };
        }
        throw error;
      }
    },
    async assertCurrent() {
      // The service calls read again on the same transaction, compares the
      // complete binding and applies its currentSourcePredicate at completion.
    },
  };
}
