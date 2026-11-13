import 'server-only';

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomUUID } from 'node:crypto';
import type { Auth } from 'better-auth';
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { emailOTP } from 'better-auth/plugins/email-otp';
import { eq, sql } from 'drizzle-orm';
import { rateLimit, user } from '../../database/authentication';
import { emailVerificationResendCooldownSeconds } from '../../features/authentication/contracts';
import { sendEmailVerificationOTP } from './email';
import { emailVerificationOTPOptions } from './options';
import type { RunAuthenticationTransaction } from './transaction-scope';

type OTPContext = Awaited<Auth['$context']> & {
  returned?: unknown;
  responseHeaders?: Headers;
};
type Delivery = () => Promise<void>;
type Outcome<Result> = { accepted: true; result: Result } | { accepted: false; error: APIError };

function unavailable(): APIError {
  return new APIError('SERVICE_UNAVAILABLE', {
    code: 'EMAIL_VERIFICATION_UNAVAILABLE',
    message: 'Email verification could not finish. Please try again.',
  });
}

function deliveryUnavailable(): APIError {
  return new APIError('SERVICE_UNAVAILABLE', {
    code: 'EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE',
    message: 'Email verification could not finish. Please try again.',
  });
}

function resendLimited(retryAfter: number): APIError {
  return new APIError('TOO_MANY_REQUESTS', {
    code: 'EMAIL_VERIFICATION_RESEND_LIMITED',
    message: 'Wait before requesting another email verification code.',
  }, { 'Retry-After': String(retryAfter) });
}

type Transaction = Parameters<Parameters<RunAuthenticationTransaction>[0]>[0];

async function reserveEmailVerificationSend(
  transaction: Transaction,
  email: string,
  secret: string,
  request: { sendsCode: boolean; initialSignup: boolean },
): Promise<void> {
  const key = `email-verification-send:${createHmac('sha256', secret).update(email).digest('hex')}`;
  const windowMilliseconds = emailVerificationResendCooldownSeconds * 1000;
  const clockMilliseconds = sql`floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint`;
  // The email advisory lock is already held. A neutral request is tracked too,
  // but cannot prevent the first real signup from issuing its code.
  const [reservation] = await transaction.insert(rateLimit).values({
    id: randomUUID(), key, count: request.sendsCode ? 1 : 0, lastRequest: clockMilliseconds,
  }).onConflictDoUpdate({
    target: rateLimit.key,
    set: { count: sql`excluded.count`, lastRequest: sql`excluded.last_request` },
    setWhere: sql`${rateLimit.lastRequest} <= excluded.last_request - ${windowMilliseconds}::bigint
      OR (${request.initialSignup} AND ${rateLimit.count} = 0)`,
  }).returning({ lastRequest: rateLimit.lastRequest });
  if (reservation) return;

  const [existing] = await transaction.select({
    seconds: sql<number>`greatest(1, ceil((${rateLimit.lastRequest} + ${windowMilliseconds}::bigint
      - ${clockMilliseconds}) / 1000.0))::int`,
  }).from(rateLimit).where(eq(rateLimit.key, key)).limit(1);
  throw resendLimited(Math.min(existing?.seconds ?? emailVerificationResendCooldownSeconds,
    emailVerificationResendCooldownSeconds));
}

function purposeNotAllowed(): APIError {
  return new APIError('FORBIDDEN', {
    code: 'EMAIL_OTP_PURPOSE_NOT_ALLOWED',
    message: 'Email codes are available only for email address verification.',
  });
}

/** This plugin verifies addresses; it never supplies an alternate sign-in/reset. */
export function requireEmailVerificationOTPPurpose(path: string, body: unknown): void {
  if (path === '/email-otp/send-verification-otp') {
    if (!body || typeof body !== 'object' || !('type' in body) || body.type !== 'email-verification') {
      throw purposeNotAllowed();
    }
  } else if ((path.startsWith('/email-otp/') && path !== '/email-otp/verify-email')
    || path === '/sign-in/email-otp' || path === '/forget-password/email-otp') {
    throw purposeNotAllowed();
  }
}

function clearResponse(context: OTPContext, headers?: Headers): void {
  headers?.delete('set-cookie');
  headers?.delete('location');
  context.responseHeaders?.delete('set-cookie');
  context.responseHeaders?.delete('location');
  context.newSession = null;
  context.returned = undefined;
}

function safeFailure(error: unknown): APIError {
  if (isAPIError(error) && error.statusCode === 429 && error.body?.code === 'EMAIL_VERIFICATION_RESEND_LIMITED') {
    const retryAfter = Number(new Headers(error.headers).get('Retry-After'));
    return resendLimited(Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= emailVerificationResendCooldownSeconds
      ? retryAfter : emailVerificationResendCooldownSeconds);
  }
  return isAPIError(error) && error.statusCode >= 400 && error.statusCode < 500
    ? new APIError(error.status, error.body) : unavailable();
}

function isRecordedRejection(error: unknown): error is APIError {
  // Native verification deletes expired/exhausted codes and, after a wrong
  // guess, reinserts the hash with its incremented attempt count. These exact
  // rejections must commit their defensive writes before returning an error.
  return isAPIError(error) && error.statusCode >= 400 && error.statusCode < 500
    && ['INVALID_OTP', 'OTP_EXPIRED', 'TOO_MANY_ATTEMPTS'].includes(error.body?.code ?? '');
}

/** Serialize native issue/consume/reinsert across processes without owning codes. */
export function createEmailVerificationOTP(runTransaction: RunAuthenticationTransaction) {
  const pendingDeliveries = new AsyncLocalStorage<Delivery[]>();
  const plugin = emailOTP({
    ...emailVerificationOTPOptions,
    async sendVerificationOTP(data, context) {
      if (data.type !== 'email-verification') throw purposeNotAllowed();
      const deliveries = pendingDeliveries.getStore();
      if (!deliveries) throw unavailable();
      // Native callbacks start immediately even when delivery is scheduled in
      // Next.after. Queue the intent here and send only after the outer
      // code-storage transaction commits.
      deliveries.push(() => sendEmailVerificationOTP(data, context?.request));
    },
  });

  async function serialized<Result>(
    email: string,
    context: OTPContext,
    work: (context: OTPContext, accountId: string | undefined, transaction: Transaction) => Promise<Result>,
    options: { verifyEmail?: true } = {},
  ): Promise<Result> {
    const deliveries: Delivery[] = [];
    let resultHeaders: Headers | undefined;
    let outcome: Outcome<Result>;
    try {
      outcome = await runTransaction(async (transaction) => {
        // Advisory transaction locks work even before an account/OTP row
        // exists and release automatically at commit/rollback. The adapter's
        // AsyncLocalStorage scope keeps all native work on this connection.
        await transaction.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`email-verification-otp:${email}`}, 0))`);
        // Native verification lookup also deletes globally expired verification
        // rows. Lock the account FIRST, like password/TOTP/recovery operations,
        // so that cleanup cannot lock rows before waiting for this same user.
        // Discovery is a pure SQL read, never the native cleanup-capable lookup.
        const [candidate] = await transaction.select({ id: user.id }).from(user)
          .where(eq(user.email, email)).limit(1);
        let accountId: string | undefined;
        if (candidate) {
          const [current] = await transaction.select({ id: user.id, email: user.email }).from(user)
            .where(eq(user.id, candidate.id)).for('no key update');
          if (!current || current.email.toLowerCase() !== email) throw unavailable();
          accountId = current.id;
        }
        const nativeContext = {
          ...context,
          logger: { ...context.logger, error: () => context.logger.error('Email verification could not finish.') },
          internalAdapter: {
            ...context.internalAdapter,
            async findUserByEmail(...args: Parameters<OTPContext['internalAdapter']['findUserByEmail']>) {
              const found = await context.internalAdapter.findUserByEmail(...args);
              // A concurrent delete/recreation or newly inserted account must
              // not be adopted without its user lock. Unknown ordinary send
              // requests still take the native neutral/no-mail branch.
              if ((found?.user.id ?? undefined) !== accountId) throw unavailable();
              return found;
            },
            ...(options.verifyEmail ? {
              async updateUser<AdditionalFields extends object>(...args: Parameters<OTPContext['internalAdapter']['updateUser']>) {
                const [id, changes] = args;
                // Native OTP verification writes {email,emailVerified:true},
                // even when the locked address is unchanged. Keep email changes
                // outside the runtime role's rights: omit only that redundant
                // assignment after checking the native target and recipient.
                if (!accountId || id !== accountId || typeof changes.email !== 'string'
                  || changes.email.toLowerCase() !== email || changes.emailVerified !== true) {
                  throw unavailable();
                }
                const { email: unchangedEmail, ...verificationChanges } = changes;
                void unchangedEmail;
                return context.internalAdapter.updateUser<AdditionalFields>(id, verificationChanges);
              },
            } : {}),
          },
        };
        return pendingDeliveries.run(deliveries, async (): Promise<Outcome<Result>> => {
          try {
            const result = await work(nativeContext, accountId, transaction);
            if (result && typeof result === 'object' && 'headers' in result && result.headers instanceof Headers) {
              resultHeaders = result.headers;
            }
            return { accepted: true, result };
          } catch (error) {
            if (isRecordedRejection(error)) return { accepted: false, error: new APIError(error.status, error.body) };
            throw error;
          }
        });
      }, { requireOutermostTransaction: true });
    } catch (error) {
      clearResponse(context, resultHeaders);
      throw safeFailure(error);
    }
    if (!outcome.accepted) {
      clearResponse(context, resultHeaders);
      throw outcome.error;
    }
    try {
      // All writes and locks are finished. A background scheduler may return
      // before the provider accepts the message, so await this released work
      // directly before reporting request success. Acceptance is not delivery.
      for (const delivery of deliveries) await delivery();
    } catch {
      clearResponse(context, resultHeaders);
      throw deliveryUnavailable();
    }
    return outcome.result;
  }

  const send = plugin.endpoints.sendVerificationOTP;
  const verify = plugin.endpoints.verifyEmailOTP;
  async function sendVerificationOTP(input?: Parameters<typeof send>[0]) {
    if (!input?.context || input.asResponse !== false || input.returnHeaders !== true || input.returnStatus !== true) throw unavailable();
    requireEmailVerificationOTPPurpose(send.path, input.body);
    const email = typeof input.body?.email === 'string' ? input.body.email.toLowerCase() : '';
    return serialized(email, input.context as OTPContext, async (context, accountId, transaction) => {
      await reserveEmailVerificationSend(transaction, email, context.secret, { sendsCode: Boolean(accountId), initialSignup: false });
      // Native rotate otherwise leaves several identifier rows. Remove old
      // rows only after acquiring the account lock; rollback restores them if
      // new storage fails, including same-millisecond resend.
      await context.internalAdapter.deleteVerificationByIdentifier(`email-verification-otp-${email}`);
      return send({ ...input, context, asResponse: false, returnHeaders: true, returnStatus: true });
    });
  }
  async function verifyEmailOTP(input?: Parameters<typeof verify>[0]) {
    if (!input?.context || input.asResponse !== false || input.returnHeaders !== true || input.returnStatus !== true) throw unavailable();
    const context = input.context as OTPContext;
    if (context.options.emailVerification?.autoSignInAfterVerification !== false) throw unavailable();
    const email = typeof input.body?.email === 'string' ? input.body.email.toLowerCase() : '';
    return serialized(
      email,
      context,
      (nativeContext) => verify({ ...input, context: nativeContext, asResponse: false, returnHeaders: true, returnStatus: true }),
      { verifyEmail: true },
    );
  }

  return {
    ...plugin,
    // Do not register the plugin's sign-in, password-reset, email-change or
    // auxiliary code-retrieval endpoints, even for internal direct dispatch.
    endpoints: {
      sendVerificationOTP: Object.assign(sendVerificationOTP, { path: send.path, options: send.options }) as typeof send,
      verifyEmailOTP: Object.assign(verifyEmailOTP, { path: verify.path, options: verify.options }) as typeof verify,
    },
    hooks: {
      after: plugin.hooks.after.map((hook) => ({
        ...hook,
        handler: createAuthMiddleware(async (input) => {
          // The maintained signup after-hook runs after the account transaction
          // returns; this is the same issue lock used by resend/verification.
          const returned: unknown = input.context.returned;
          if (!returned || typeof returned !== 'object') return;
          const account = 'user' in returned
            ? returned.user : undefined;
          const email = account && typeof account === 'object' && 'email' in account
            && typeof account.email === 'string' ? account.email.toLowerCase() : undefined;
          const accountId = account && typeof account === 'object' && 'id' in account
            && typeof account.id === 'string' ? account.id : undefined;
          // An unsuccessful signup has no returned account. It must neither
          // replace an existing code nor send a new one through this after-hook.
          if (!email || !accountId) return;
          try {
            await serialized(email, input.context as OTPContext, async (context, currentAccountId, transaction) => {
              // Duplicate signup intentionally returns a synthetic user id.
              // Both outcomes start the cooldown, so resend cannot distinguish
              // a duplicate from a signup. Only the real new account sends mail.
              const isNewAccount = accountId === currentAccountId;
              await reserveEmailVerificationSend(transaction, email, context.secret, {
                sendsCode: isNewAccount, initialSignup: isNewAccount,
              });
              if (!isNewAccount) return;
              await context.internalAdapter.deleteVerificationByIdentifier(`email-verification-otp-${email}`);
              // Unwrap the nested middleware result; otherwise its headers /
              // undefined response object would replace the signup response.
              const nativeHookInput = { ...input, context, returnHeaders: false };
              return hook.handler(nativeHookInput);
            });
            // A neutral duplicate has the same receipt: this confirms request
            // acceptance, never dispatch/delivery or account existence.
            return { ...returned, emailVerification: 'requested' as const };
          } catch (error) {
            clearResponse(input.context as OTPContext);
            if (isAPIError(error) && error.body?.code === 'EMAIL_VERIFICATION_RESEND_LIMITED') {
              return { ...returned, emailVerification: 'requested' as const };
            }
            // Account creation is already committed. The normal native signup
            // body stays truthful; the explicit receipt lets the UI offer
            // resend without pretending code issuance or email delivery worked.
            return { ...returned, emailVerification: isAPIError(error)
              && error.body?.code === 'EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE'
              ? 'delivery-unavailable' as const : 'unconfirmed' as const };
          }
        }),
      })),
    },
  };
}
