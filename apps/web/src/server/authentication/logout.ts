import 'server-only';

import type { Auth, BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware, isAPIError, signOut } from 'better-auth/api';
import { and, asc, eq } from 'drizzle-orm';
import { session, user } from '../../database/authentication';
import { sessionReference } from '../../database/session-references';
import type { getDatabase } from '../database';
import { fingerprintSessionToken } from './session-references';
import type {
  AuthenticationTransaction,
  RunAuthenticationTransaction,
} from './transaction-scope';

type LogoutContext = Awaited<Auth['$context']> & {
  returned?: unknown;
  responseHeaders?: Headers;
};

const readSessionToken = createAuthMiddleware((request) =>
  request.getSignedCookie(
    request.context.authCookies.sessionToken.name,
    request.context.secret,
  ),
);

function logoutNotConfirmed(): APIError {
  return new APIError('SERVICE_UNAVAILABLE', {
    code: 'LOGOUT_NOT_CONFIRMED',
    message: 'Sign-out could not be confirmed. Please retry.',
  });
}

type ReferenceReader = Pick<ReturnType<typeof getDatabase>, 'select'>;
type Reference = typeof sessionReference.$inferSelect;

async function readReference(database: ReferenceReader, fingerprint: string) {
  const [reference] = await database
    .select({
      tokenFingerprint: sessionReference.tokenFingerprint,
      nativeSessionId: sessionReference.nativeSessionId,
      userId: sessionReference.userId,
      signInId: sessionReference.signInId,
      retainUntil: sessionReference.retainUntil,
    })
    .from(sessionReference)
    .where(eq(sessionReference.tokenFingerprint, fingerprint))
    .limit(1);

  if (
    !reference ||
    reference.tokenFingerprint !== fingerprint ||
    !reference.nativeSessionId?.trim() ||
    !reference.userId?.trim() ||
    !reference.signInId?.trim() ||
    !(reference.retainUntil instanceof Date) ||
    !Number.isFinite(reference.retainUntil.getTime())
  ) {
    throw logoutNotConfirmed();
  }

  // retainUntil is cleanup eligibility, never an authentication requirement.
  // An alias still stored after that deadline remains useful for logout retry.
  return reference;
}

function sameReference(first: Reference, second: Reference): boolean {
  return (
    first.tokenFingerprint === second.tokenFingerprint &&
    first.nativeSessionId === second.nativeSessionId &&
    first.userId === second.userId &&
    first.signInId === second.signInId &&
    first.retainUntil.getTime() === second.retainUntil.getTime()
  );
}

async function readGroupMembers(
  transaction: AuthenticationTransaction,
  reference: Reference,
) {
  const members = await transaction
    .select({
      id: session.id,
      userId: session.userId,
      token: session.token,
      tokenFingerprint: sessionReference.tokenFingerprint,
    })
    .from(sessionReference)
    // Retired references have no native row and need no deletion. Join on ID
    // alone so an inconsistent native owner is detected instead of hidden.
    .innerJoin(session, eq(session.id, sessionReference.nativeSessionId))
    .where(
      and(
        eq(sessionReference.userId, reference.userId),
        eq(sessionReference.signInId, reference.signInId),
      ),
    )
    .orderBy(asc(session.id))
    .for('update', { of: session });

  for (const member of members) {
    if (
      member.userId !== reference.userId ||
      !member.token ||
      fingerprintSessionToken(member.token) !== member.tokenFingerprint
    ) {
      throw logoutNotConfirmed();
    }
  }
  return members;
}

export function confirmLogout(
  database: ReturnType<typeof getDatabase>,
  runAuthenticationTransaction: RunAuthenticationTransaction,
) {
  async function confirmedSignOut(input?: Parameters<typeof signOut>[0]) {
    // Match the canonical dispatcher used by both HTTP and direct API calls.
    if (
      !input?.context ||
      input.asResponse !== false ||
      input.returnHeaders !== true ||
      input.returnStatus !== true
    ) {
      throw logoutNotConfirmed();
    }

    const context = input.context as LogoutContext;
    const logoutInput = input;
    let stagedHeaders: Headers | undefined;

    try {
      // Logout must also work for expired sessions; do not require a live
      // current-session binding or invoke getSession's expiry cleanup first.
      const sessionRequest = {
        context,
        headers: input.headers,
        request: input.request,
      };
      const token = await readSessionToken(sessionRequest);
      async function nativeSignOut() {
        const result = await signOut({
          ...logoutInput,
          context: {
            ...context,
            logger: {
              ...context.logger,
              // Native logout catches/logs driver errors. Never forward SQL
              // parameters that can contain the session bearer credential.
              error: () => {
                context.logger.error('Authentication sign-out operation failed.');
              },
            },
          },
          asResponse: false,
          returnHeaders: true,
          returnStatus: true,
        });
        stagedHeaders = result.headers;

        // Better Call leaves an ordinary 200 response's status unset here.
        if (
          (result.status !== undefined && result.status !== 200) ||
          result.response.success !== true
        ) {
          throw logoutNotConfirmed();
        }
        return result;
      }

      if (!token) {
        // Missing/invalid signed cookies permit native browser-only cleanup.
        // There is no credential with which to target or claim a group.
        return await nativeSignOut();
      }

      const fingerprint = fingerprintSessionToken(token);
      // Discovery only. Do not lock a reference before its account, and do
      // not infer successful group revocation from an absent native token.
      const candidate = await readReference(database, fingerprint);

      return await runAuthenticationTransaction(async (transaction) => {
        const [account] = await transaction
          .select({ id: user.id })
          .from(user)
          .where(eq(user.id, candidate.userId))
          .for('no key update');
        if (!account) {
          throw logoutNotConfirmed();
        }

        const reference = await readReference(transaction, fingerprint);
        if (!sameReference(candidate, reference)) {
          throw logoutNotConfirmed();
        }

        const [presented] = await transaction
          .select({ id: session.id, userId: session.userId })
          .from(session)
          .where(eq(session.token, token))
          .for('update');
        if (
          presented &&
          (presented.id !== reference.nativeSessionId ||
            presented.userId !== reference.userId)
        ) {
          throw logoutNotConfirmed();
        }

        // Validate and lock every mapped native member before deletion. Include
        // expired rows; active-only listing cannot prove complete absence.
        const members = await readGroupMembers(transaction, reference);
        const result = await nativeSignOut();
        const additionalTokens = members
          .map((member) => member.token)
          .filter((memberToken) => memberToken !== token);
        if (additionalTokens.length > 0) {
          await context.internalAdapter.deleteSessions(additionalTokens);
        }

        const [remainingPresented] = await transaction
          .select({ id: session.id })
          .from(session)
          .where(eq(session.token, token))
          .limit(1);
        const remainingGroup = await readGroupMembers(transaction, reference);
        if (remainingPresented || remainingGroup.length > 0) {
          throw logoutNotConfirmed();
        }

        // The retained aliases make both lost-response and uncertain-commit
        // retries resolvable. Neither logout nor retry rewrites their deadline.
        return result;
      }, { requireOutermostTransaction: true });
    } catch (error) {
      // Preserve the browser's original cookie for retry. Never release native
      // success/redirect/cookie clearing when revocation remains uncertain.
      stagedHeaders?.delete('set-cookie');
      stagedHeaders?.delete('location');
      context.responseHeaders?.delete('set-cookie');
      context.responseHeaders?.delete('location');
      context.returned = undefined;
      // Preserve native input-validation errors; retrying malformed input is
      // different from retrying an uncertain server-side revocation.
      if (
        isAPIError(error) &&
        error.statusCode === 400 &&
        error.body?.code === 'VALIDATION_ERROR'
      ) {
        throw new APIError(error.status, error.body);
      }
      throw logoutNotConfirmed();
    }
  }

  return {
    id: 'logout-confirmation',
    endpoints: {
      signOut: Object.assign(confirmedSignOut, {
        path: signOut.path,
        options: signOut.options,
      }) as typeof signOut,
    },
  } satisfies BetterAuthPlugin;
}
