import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';
import { sql } from 'drizzle-orm';
import type { IntakeAdmission, IntakeAdmissionDraft } from '../../features/client-account/intake-contracts';
import { resolveCurrentSession } from '../authentication/current-session';
import { readAccountSessionStatus, readOwnAccountProfileInTransaction } from '../authentication/own-account';
import { lockDashboardSessionAccess } from '../authentication/session-access';
import { getDatabase } from '../database';
import { lockIntakeAccount, openIntakeInTransaction, parseIntakeOpenInput } from './intake';

function invalid(): never {
  throw new APIError('BAD_REQUEST', { code: 'INVALID_REQUEST' });
}

function draftUnavailable(error: unknown): IntakeAdmissionDraft {
  if (isAPIError(error)) {
    // Native session and factor vetoes must reach the outer admission boundary.
    if (error.statusCode === 401 || (error.statusCode === 403 && error.body?.code !== 'FORBIDDEN')) throw error;
    if (error.statusCode === 403) return { kind: 'unavailable', code: 'FORBIDDEN' };
  }
  const failure = error as { cause?: { code?: string }; code?: string } | null | undefined;
  const code = failure?.cause?.code ?? failure?.code;
  return { kind: 'unavailable', code: code && ['40001', '40P01', '55P03'].includes(code)
    ? 'INTAKE_CHANGED' : 'INTAKE_UNAVAILABLE' };
}

/** Open Intake and project its account shell under one current native session. */
export async function admitOwnIntake(headers: Headers, value: unknown): Promise<IntakeAdmission> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'open')
    || Object.keys(value).some(key => key !== 'open' && key !== 'expectedViewerUserId')) invalid();
  const { open, expectedViewerUserId } = value as Record<string, unknown>;
  if (Object.hasOwn(value, 'expectedViewerUserId')
    && (typeof expectedViewerUserId !== 'string' || !expectedViewerUserId.trim() || expectedViewerUserId.length > 256)) invalid();
  const requested = parseIntakeOpenInput(open);

  try {
    // Better Auth may clean up expired rows, so native lookup precedes locks.
    const binding = await resolveCurrentSession(new Headers(headers));
    return await getDatabase().transaction(async transaction => {
      await lockIntakeAccount(transaction, binding, false);
      const { status, assertCurrent } = await lockDashboardSessionAccess(transaction, binding);
      if (!assertCurrent) return { session: status, profile: null, draft: null };

      // A changed viewer cannot carry the previous account's exact or preferred case into this read.
      const input = expectedViewerUserId === undefined || expectedViewerUserId === binding.userId ? requested : {};
      // The outer COMMIT releases the successful read's savepoint. A draft
      // fault rolls back only its work before the current profile is read.
      await transaction.execute(sql`SAVEPOINT intake_draft_admission`);
      let draft: IntakeAdmissionDraft;
      try {
        draft = await openIntakeInTransaction({
          transaction,
          actor: binding,
          assertCurrentDraftAccess: assertCurrent,
          async assertSessionAccess() { await assertCurrent(); },
        }, input);
      } catch (error) {
        await transaction.execute(sql`ROLLBACK TO SAVEPOINT intake_draft_admission`);
        draft = draftUnavailable(error);
      }
      // The profile projection performs the final wall-clock and session check after the draft waits.
      const profile = await readOwnAccountProfileInTransaction(transaction, binding, assertCurrent);
      return { session: profile.session, profile, draft };
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    if (isAPIError(error) && (error.statusCode === 401 || error.statusCode === 403)) {
      // Reclassify only after rollback has released locks. Native cleanup can run here.
      const session = await readAccountSessionStatus(headers);
      if (session.reason !== null) return { session, profile: null, draft: null };
    }
    throw error;
  }
}
