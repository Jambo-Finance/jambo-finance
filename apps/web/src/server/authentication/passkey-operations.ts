import 'server-only';

import { AsyncLocalStorage } from 'node:async_hooks';
import type { passkey as passkeyPlugin } from '@better-auth/passkey';
import type { Auth } from 'better-auth';
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { parseSessionOutput, parseUserOutput } from 'better-auth/db';
import { and, eq, getTableColumns, sql } from 'drizzle-orm';
import { passkey, session, user } from '../../database/authentication';
import { isWebAuthnCredentialId, type PasskeyRemovalSignal } from '../../features/authentication/passkey-management-contract';
import { addSignInAccountSetupStatus, requestsSignInAccountSetupStatus, savePasskeyVerificationEvidence } from './factor-evidence';
import { canBatchSignInVerification, consumeSignInVerification } from './sign-in-challenge';
import type { AuthenticationTransaction, RunAuthenticationTransaction, WithFreshSignInAccount } from './transaction-scope';

type Plugin = ReturnType<typeof passkeyPlugin>;
type AuthContext = Awaited<Auth['$context']>;
type ExecutionInput = {
  context?: unknown;
  headers?: HeadersInit;
  request?: Request;
  body?: unknown;
  asResponse?: boolean;
  returnHeaders?: boolean;
  returnStatus?: boolean;
};
type NativeResult = { headers: Headers; status: number; response: unknown };
type RemovalSignalCapture = { passkeyId: string; rpId: string; credentialSignal?: PasskeyRemovalSignal };
const removalSignalScope = new AsyncLocalStorage<RemovalSignalCapture>();

export async function capturePasskeyRemovalSignal(passkeyId: string, rpId: string, remove: () => Promise<Response>) {
  const capture: RemovalSignalCapture = { passkeyId, rpId };
  const response = await removalSignalScope.run(capture, remove);
  return { response, credentialSignal: capture.credentialSignal };
}

export type PreparePasskeyEnrollment = (headers: Headers) => Promise<{
  userId: string;
  recheck(transaction: AuthenticationTransaction): Promise<void>;
  prepareSavedPasskeyChecks(transaction: AuthenticationTransaction): Promise<{
    recheck(): Promise<void>;
    recheckAfterRemoval(removedId: string): Promise<void>;
  }>;
}>;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function requireContext(input: ExecutionInput | undefined): AuthContext {
  if (!input?.context || input.asResponse !== false
    || input.returnHeaders !== true || input.returnStatus !== true) {
    throw new APIError('INTERNAL_SERVER_ERROR', { code: 'PASSKEY_VERIFICATION_NOT_SAVED' });
  }
  return input.context as AuthContext;
}
function rejected(): APIError {
  return new APIError('UNAUTHORIZED', { code: 'PASSKEY_NOT_FOUND' });
}
function sanitize(error: unknown): APIError {
  return isAPIError(error) ? new APIError(error.status, error.body)
    : new APIError('INTERNAL_SERVER_ERROR', { code: 'PASSKEY_VERIFICATION_NOT_SAVED' });
}
const readSessionToken = createAuthMiddleware(request => request.getSignedCookie(
  request.context.authCookies.sessionToken.name, request.context.secret,
));

export function guardPasskeyOperations(
  plugin: Plugin,
  runTransaction: RunAuthenticationTransaction,
  prepareEnrollment: PreparePasskeyEnrollment,
  withFreshSignInAccount?: WithFreshSignInAccount,
): Plugin {
  const endpoints = plugin.endpoints;
  const readAuthenticationChallenge = createAuthMiddleware(request => request.getSignedCookie(
    request.context.createAuthCookie(plugin.options?.advanced?.webAuthnChallengeCookie ?? 'better-auth-passkey').name,
    request.context.secret,
  ));

  async function authenticate(input?: Parameters<typeof endpoints.verifyPasskeyAuthentication>[0]) {
    const context = requireContext(input);
    try {
      const response = record(input?.body) && record(input.body.response) ? input.body.response : null;
      if (typeof response?.id !== 'string' || !response.id || response.id.length > 4096) throw rejected();
      const credentialId = response.id;
      const challengeRequest = { context, headers: input?.headers, request: input?.request };
      const challengeIdentifier = await readAuthenticationChallenge(challengeRequest);
      return await runTransaction(async transaction => {
        // The joined lookup identifies and locks the account only. A second
        // statement gets a fresh credential snapshot after any account wait.
        const [account] = await transaction.select(getTableColumns(user)).from(user)
          .innerJoin(passkey, eq(passkey.userId, user.id)).where(eq(passkey.credentialID, credentialId))
          .for('no key update', { of: user });
        if (!account) throw rejected();
        const [lockedCredential] = await transaction.select({
          ...getTableColumns(passkey),
          checkedAt: sql<Date>`clock_timestamp()`.mapWith(session.expiresAt),
        }).from(passkey).where(and(
          eq(passkey.userId, account.id), eq(passkey.credentialID, credentialId),
        )).for('no key update');
        if (!lockedCredential) throw rejected();
        const { checkedAt, ...credential } = lockedCredential;
        // Native challenge consumption, signature/UV verification, counter,
        // session/reference/policy creation and proof share this transaction.
        const adapter = context.internalAdapter;
        const databaseAdapter = context.adapter;
        let result: NativeResult;
        try {
          // Dispatch gives each request its own context. Keep native WebAuthn
          // verification, replacing just the signed challenge's database consume.
          if (challengeIdentifier && canBatchSignInVerification(context.options)) {
            context.internalAdapter = {
              ...adapter,
              consumeVerificationValue: identifier => identifier === challengeIdentifier
                ? consumeSignInVerification(transaction, identifier) : adapter.consumeVerificationValue(identifier),
              findUserById: async id => id === account.id ? account : adapter.findUserById(id),
            };
            const findOne: typeof databaseAdapter.findOne = async <T>(request: Parameters<typeof databaseAdapter.findOne>[0]) => {
              const [filter] = request.where;
              if (request.model === 'passkey' && !request.select && !request.join && request.where.length === 1
                && filter.field === 'credentialID' && filter.value === credentialId
                && (!filter.operator || filter.operator === 'eq')) return credential as T;
              return databaseAdapter.findOne<T>(request);
            };
            context.adapter = { ...databaseAdapter, findOne };
          }
          const verify = () => endpoints.verifyPasskeyAuthentication({
            ...input!, asResponse: false, returnHeaders: true, returnStatus: true,
          });
          result = await (withFreshSignInAccount ? withFreshSignInAccount(transaction, account.id, checkedAt, verify) : verify());
        } finally {
          context.internalAdapter = adapter;
          context.adapter = databaseAdapter;
        }
        await savePasskeyVerificationEvidence(transaction, result.response, context, credential.id);
        if (!record(result.response) || !record(result.response.session) || !record(result.response.user) || !context.newSession) throw rejected();
        const responseBody = {
          ...result.response,
          session: parseSessionOutput(context.options, context.newSession.session),
          user: parseUserOutput(context.options, context.newSession.user),
        };
        return { ...result, response: await addSignInAccountSetupStatus(responseBody, context, transaction, input?.request, 'passkey') };
      }, { requireOutermostTransaction: requestsSignInAccountSetupStatus(input?.request) });
    } catch (error) {
      // A failed native transaction must not publish the cookie it staged.
      context.newSession = null;
      throw sanitize(error);
    }
  }

  async function withEnrollmentAuthorization(
    input: ExecutionInput | undefined,
    work: () => Promise<NativeResult>,
    targetCredential?: { id: string; operation: 'rename' | 'remove' },
  ): Promise<NativeResult> {
    const context = requireContext(input);
    try {
      const capture = removalSignalScope.getStore();
      const baseUrl = context.options.baseURL;
      const nativeRpId = capture && (plugin.options?.rpID || (typeof baseUrl === 'string' && URL.canParse(baseUrl)
        ? new URL(baseUrl).hostname : undefined));
      const removalSignal = capture && targetCredential?.operation === 'remove'
        && targetCredential.id === capture.passkeyId && capture.rpId === nativeRpId ? capture : undefined;
      let removedCredentialId: string | undefined;
      const headers = new Headers(input?.headers ?? input?.request?.headers);
      // The supported resolver runs before taking caller locks. Its cleanup
      // must never use a default connection under our held session row lock.
      const authorization = await prepareEnrollment(headers);
      const sessionRequest = { context, headers, request: input?.request };
      const token = await readSessionToken(sessionRequest);
      const mutation = await runTransaction(async transaction => {
        const [account] = await transaction.select({ id: user.id }).from(user)
          .where(eq(user.id, authorization.userId)).for('no key update');
        if (!account || typeof token !== 'string') throw rejected();
        const savedPasskeyChecks = targetCredential === undefined
          ? null : await authorization.prepareSavedPasskeyChecks(transaction);
        const recheck = savedPasskeyChecks?.recheck ?? (() => authorization.recheck(transaction));
        await recheck();
        // Give native middleware current facts from the already scoped adapter,
        // rather than its earlier cached context. The caller guard owns expiry.
        const current = await context.internalAdapter.findSession(token);
        if (current?.user.id !== authorization.userId) throw rejected();
        context.session = current;
        if (targetCredential !== undefined) {
          const [target] = await transaction.select({ id: passkey.id,
            ...(removalSignal ? { credentialId: passkey.credentialID } : {}),
          }).from(passkey).where(and(
            eq(passkey.id, targetCredential.id), eq(passkey.userId, authorization.userId),
          )).for('update');
          if (!target) throw rejected();
          removedCredentialId = target.credentialId;
          await recheck();
        }
        const result = await work();
        if (targetCredential?.operation === 'remove') {
          if (!savedPasskeyChecks || (result.status !== undefined && result.status !== 200)
            || !record(result.response) || result.response.status !== true) {
            throw new APIError('INTERNAL_SERVER_ERROR', { code: 'PASSKEY_VERIFICATION_NOT_SAVED' });
          }
          // Recheck every completion deadline. Only the exact intentional
          // current-key proof invalidation is permitted by this dedicated check.
          await savedPasskeyChecks.recheckAfterRemoval(targetCredential.id);
        } else await recheck();
        return result;
      }, removalSignal ? { requireOutermostTransaction: true } : undefined);
      // The private facade may read this value only once the native deletion
      // and its completion checks have committed on the locked connection.
      if (removalSignal && isWebAuthnCredentialId(removedCredentialId)) {
        removalSignal.credentialSignal = { rpId: removalSignal.rpId, credentialId: removedCredentialId };
      }
      return mutation;
    } catch (error) {
      throw sanitize(error);
    }
  }

  const generateOptions = (input?: Parameters<typeof endpoints.generatePasskeyRegistrationOptions>[0]) =>
    withEnrollmentAuthorization(input, () => endpoints.generatePasskeyRegistrationOptions({
      ...input!, asResponse: false, returnHeaders: true, returnStatus: true,
    }));
  const verifyRegistration = (input?: Parameters<typeof endpoints.verifyPasskeyRegistration>[0]) =>
    withEnrollmentAuthorization(input, () => endpoints.verifyPasskeyRegistration({
      ...input!, asResponse: false, returnHeaders: true, returnStatus: true,
    }));
  const deleteCredential = (input?: Parameters<typeof endpoints.deletePasskey>[0]) => {
    const id = record(input?.body) && typeof input.body.id === 'string' ? input.body.id : '';
    return withEnrollmentAuthorization(input, () => endpoints.deletePasskey({
      ...input!, asResponse: false, returnHeaders: true, returnStatus: true,
    }), { id, operation: 'remove' });
  };
  const renameCredential = (input?: Parameters<typeof endpoints.updatePasskey>[0]) => {
    const id = record(input?.body) && typeof input.body.id === 'string' ? input.body.id : '';
    return withEnrollmentAuthorization(input, () => endpoints.updatePasskey({
      ...input!, asResponse: false, returnHeaders: true, returnStatus: true,
    }), { id, operation: 'rename' });
  };

  return { ...plugin, endpoints: {
    ...endpoints,
    verifyPasskeyAuthentication: Object.assign(authenticate, {
      path: endpoints.verifyPasskeyAuthentication.path, options: endpoints.verifyPasskeyAuthentication.options,
    }) as typeof endpoints.verifyPasskeyAuthentication,
    generatePasskeyRegistrationOptions: Object.assign(generateOptions, {
      path: endpoints.generatePasskeyRegistrationOptions.path, options: endpoints.generatePasskeyRegistrationOptions.options,
    }) as typeof endpoints.generatePasskeyRegistrationOptions,
    verifyPasskeyRegistration: Object.assign(verifyRegistration, {
      path: endpoints.verifyPasskeyRegistration.path, options: endpoints.verifyPasskeyRegistration.options,
    }) as typeof endpoints.verifyPasskeyRegistration,
    deletePasskey: Object.assign(deleteCredential, {
      path: endpoints.deletePasskey.path, options: endpoints.deletePasskey.options,
    }) as typeof endpoints.deletePasskey,
    updatePasskey: Object.assign(renameCredential, {
      path: endpoints.updatePasskey.path, options: endpoints.updatePasskey.options,
    }) as typeof endpoints.updatePasskey,
  } };
}
