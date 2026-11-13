import 'server-only';

import { AsyncLocalStorage } from 'node:async_hooks';
import type { getDatabase } from '../database';

type Database = ReturnType<typeof getDatabase>;
export type AuthenticationTransaction = Parameters<
  Parameters<Database['transaction']>[0]
>[0];
export type RunAuthenticationTransaction = <Result>(
  work: (transaction: AuthenticationTransaction) => Promise<Result>,
  options?: { requireOutermostTransaction?: boolean },
) => Promise<Result>;
export type WithFreshSignInAccount = <Result>(
  transaction: AuthenticationTransaction,
  accountId: string,
  checkedAt: Date,
  work: () => Promise<Result>,
) => Promise<Result>;

export function createAuthenticationTransactionScope(database: Database) {
  const transactionScope = new AsyncLocalStorage<AuthenticationTransaction>();
  const freshSignInAccount = new AsyncLocalStorage<{
    transaction: AuthenticationTransaction;
    accountId: string;
    checkedAt: Date;
  }>();

  const runAuthenticationTransaction: RunAuthenticationTransaction = async (
    work,
    options,
  ) => {
    const parent = transactionScope.getStore();
    if (parent && options?.requireOutermostTransaction) {
      // A savepoint is not a final commit. Logout cannot release its success
      // or cookie clearing while a caller can still roll the operation back.
      throw new Error('This authentication operation must own its transaction.');
    }
    const execute = (transaction: AuthenticationTransaction) =>
      transactionScope.run(transaction, () => work(transaction));

    // A nested pair needs a savepoint: catching its error must never let an
    // outer transaction commit a session whose reference failed to save.
    return parent
      ? parent.transaction(execute)
      : database.transaction(execute, { isolationLevel: 'read committed' });
  };

  const databaseWithTransactionScope = new Proxy(database, {
    get(target, property) {
      // Native Better Auth transactions must also bind their real connection
      // into this scope. Returning its ordinary transaction method would let
      // reference writes escape onto another pooled connection.
      if (property === 'transaction') {
        return runAuthenticationTransaction;
      }
      const connection = transactionScope.getStore() ?? target;
      const member = Reflect.get(connection, property);
      return typeof member === 'function' ? member.bind(connection) : member;
    },
  });

  const withFreshSignInAccount: WithFreshSignInAccount = (transaction, accountId, checkedAt, work) => {
    if (transactionScope.getStore() !== transaction) throw new Error('Expected the active authentication transaction.');
    return freshSignInAccount.run({ transaction, accountId, checkedAt }, work);
  };

  function readFreshSignInAccountClock(accountId: string) {
    const lock = freshSignInAccount.getStore();
    return lock?.accountId === accountId && lock.transaction === transactionScope.getStore()
      ? lock.checkedAt : undefined;
  }

  return { databaseWithTransactionScope, runAuthenticationTransaction,
    withFreshSignInAccount, readFreshSignInAccountClock };
}
