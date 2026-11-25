import 'server-only';

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Auth, BetterAuthOptions, BetterAuthPlugin } from 'better-auth';
import { APIError, requestPasswordReset } from 'better-auth/api';
import type { AuthenticationTransaction, RunAuthenticationTransaction } from './transaction-scope';

type SendResetPassword = NonNullable<NonNullable<BetterAuthOptions['emailAndPassword']>['sendResetPassword']>;
type NativeContext = Awaited<Auth['$context']>;
export type NativePasswordResetInput = {
  targetUserId: string; email: string; headers: Headers; origin: string; locale: 'en' | 'sw';
};
export type IssueNativePasswordReset = (input: NativePasswordResetInput) => Promise<void>;
export type PasswordResetWork<Result> = (
  transaction: AuthenticationTransaction, issue: IssueNativePasswordReset,
) => Promise<Result>;
type Delivery = { data: Parameters<SendResetPassword>[0]; request: Request | undefined };
type Scope = {
  open: boolean; issued: boolean; issuing: NativePasswordResetInput | null;
  delivery: Delivery | null; background: Promise<unknown>[]; invalid: boolean;
};

function unavailable(): APIError {
  return new APIError('SERVICE_UNAVAILABLE', { code: 'WORKSPACE_UNAVAILABLE' });
}
function rateLimited(): APIError {
  return new APIError('TOO_MANY_REQUESTS', { code: 'STAFF_PASSWORD_RESET_RATE_LIMITED' });
}

/** Native Auth owns every reset token and credential. This bridge only binds the
 * authorized request/audit to its transaction and releases mail after commit. */
export function createPasswordResetBridge(options: {
  runTransaction: RunAuthenticationTransaction;
  handler: (request: Request) => Promise<Response>;
  deliver: SendResetPassword;
  backgroundTask: (promise: Promise<unknown>) => void;
}) {
  const storage = new AsyncLocalStorage<Scope>();

  const sendResetPassword: SendResetPassword = async (data, request) => {
    const scope = storage.getStore();
    if (!scope) return options.deliver(data, request);
    const expected = scope.issuing;
    if (!scope.open || !expected || scope.delivery
      || data.user.id !== expected.targetUserId || data.user.email !== expected.email) throw unavailable();
    // Nothing in this request-local payload is persisted, logged or returned.
    scope.delivery = { data, request };
  };

  function backgroundTask(promise: Promise<unknown>): void {
    const scope = storage.getStore();
    if (!scope) { options.backgroundTask(promise); return; }
    if (!scope.open) { void promise.catch(() => {}); return; }
    if (!scope.issuing) scope.invalid = true;
    // The native HTTP limiter can prune expired rows in the background. Its
    // work must finish while the Auth-bound transaction is still open.
    scope.background.push(promise);
  }

  async function guardedNativeRequest(input?: Parameters<typeof requestPasswordReset>[0]) {
    const scope = storage.getStore();
    if (!scope) return requestPasswordReset(input);
    if (!scope.open || !scope.issuing || !input?.context
      || input.asResponse !== false || input.returnHeaders !== true || input.returnStatus !== true) throw unavailable();
    const context = input.context as NativeContext;
    try {
      return await requestPasswordReset({ ...input, context: {
        ...context,
        logger: { ...context.logger, error: () => context.logger.error('Staff password reset request could not finish.') },
        // Await our capture instead of registering mail with Next after().
        runInBackgroundOrAwait: async (promise: Parameters<NativeContext['runInBackgroundOrAwait']>[0]) => { await promise; },
      }, asResponse: false, returnHeaders: true, returnStatus: true });
    } catch { throw unavailable(); }
  }

  const plugin = {
    id: 'staff-password-reset-bridge',
    endpoints: {
      requestPasswordReset: Object.assign(guardedNativeRequest, {
        path: requestPasswordReset.path, options: requestPasswordReset.options,
      }) as typeof requestPasswordReset,
    },
  } satisfies BetterAuthPlugin;

  async function run<Result>(work: PasswordResetWork<Result>): Promise<{
    result: Result; deliveryState: 'submitted' | 'failed' | 'replayed';
  }> {
    if (storage.getStore()) throw unavailable();
    const scope: Scope = { open: true, issued: false, issuing: null, delivery: null, background: [], invalid: false };
    let result: Result;
    try {
      result = await storage.run(scope, () => options.runTransaction(async transaction => {
        let drained = 0;
        async function drainBackground() {
          // The queue can grow while earlier native cleanup tasks finish.
          while (drained < scope.background.length) {
            await scope.background[drained];
            drained++;
          }
        }
        const issue: IssueNativePasswordReset = async input => {
          if (!scope.open || scope.issued) throw unavailable();
          const origin = new URL(input.origin);
          if (origin.origin !== input.origin || !['http:', 'https:'].includes(origin.protocol)
            || !['en', 'sw'].includes(input.locale)) throw unavailable();
          scope.issued = true;
          scope.issuing = input;
          const headers = new Headers(input.headers);
          for (const key of ['content-length', 'content-encoding', 'transfer-encoding']) headers.delete(key);
          headers.set('host', origin.host);
          headers.set('origin', origin.origin);
          headers.set('sec-fetch-site', 'same-origin');
          headers.set('content-type', 'application/json');
          headers.set('x-jambo-finance-locale', input.locale);
          try {
            // Going through the maintained HTTP handler retains its native
            // per-IP/path3-per60s limiter and origin/plugin pipeline.
            const response = await options.handler(new Request(`${origin.origin}/api/auth/request-password-reset`, {
              method: 'POST', headers, body: JSON.stringify({
                email: input.email, redirectTo: `${origin.origin}/${input.locale}/reset-password`,
              }),
            }));
            if (response.status !== 200) {
              await response.body?.cancel();
              if (response.status === 429) throw rateLimited();
              throw unavailable();
            }
            const body: unknown = await response.json();
            if (!body || typeof body !== 'object' || !('status' in body)
              || body.status !== true || !scope.delivery) throw unavailable();
          } finally {
            try {
              // Complete every native cleanup wait BEFORE returning to the
              // Staff service's final authorization/time recheck.
              await drainBackground();
            } finally { scope.issuing = null; }
          }
        };
        try {
          const value = await work(transaction, issue);
          await drainBackground();
          if (scope.invalid || scope.issued !== Boolean(scope.delivery)) throw unavailable();
          return value;
        } finally {
          try { await drainBackground(); } finally { scope.open = false; }
        }
      }, { requireOutermostTransaction: true }));
    } catch (error) {
      scope.open = false;
      scope.delivery = null;
      // The Staff service sanitizes its own known authorization errors. Never
      // attach native response bodies or driver failures to a mail receipt.
      throw error;
    }
    const delivery = scope.delivery;
    scope.delivery = null;
    if (!delivery) return { result, deliveryState: 'replayed' };
    try {
      await options.deliver(delivery.data, delivery.request);
      return { result, deliveryState: 'submitted' };
    } catch { return { result, deliveryState: 'failed' }; }
  }

  return { run, sendResetPassword, backgroundTask, plugin };
}
