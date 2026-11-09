import assert from 'node:assert/strict';

// The owning runtime verifies its private disposable cluster before invoking
// this module. Trigger DDL uses that fixture-owner connection, never app URLs.
export async function checkLogoutFailures({ check, client, context, raceRequest, request, seed, enable, CookieJar, password, createOTP, symmetricDecrypt, verifyEnrollment }) {
  const insertsSession = (sql) => /^insert\s+into\s+"session"(?:\s|\()/i.test(sql);
  const insertsReference = (sql) => /^insert\s+into\s+"session_reference"(?:\s|\()/i.test(sql);
  const deletesSession = (sql) => /^delete\s+from\s+"session"(?:\s|$)/i.test(sql);
  const confirmsAbsence = (sql) => /^select\s+(?:"session"\.)?"id"\s+from\s+"session"(?:\s|$)/i.test(sql) && /\blimit\b/i.test(sql);
  const locksAccount = (sql) => /^select\b/i.test(sql) && /\bfrom\s+"user"/i.test(sql) && /\bfor\s+no\s+key\s+update\b/i.test(sql);

  function copyJar(jar) {
    const copied = new CookieJar();
    copied.values = new Map(jar.values);
    return copied;
  }

  function observe(work) {
    const queries = [];
    const attempt = raceRequest.run({ async query(details, run) {
      const observed = { sql: details.sql, processId: details.processId, values: details.values };
      queries.push(observed);
      try {
        const result = await run();
        observed.rowCount = result?.rowCount;
        return result;
      } catch (error) {
        observed.errorCode = error.code;
        throw error;
      }
    } }, work);
    return { attempt, queries };
  }

  async function stateFor(userId) {
    const results = await Promise.all([
      client.query('SELECT * FROM public."user" WHERE id=$1', [userId]),
      client.query('SELECT * FROM public.two_factor WHERE user_id=$1 ORDER BY id', [userId]),
      client.query('SELECT * FROM public.session WHERE user_id=$1 ORDER BY id', [userId]),
      client.query('SELECT * FROM public.session_reference WHERE user_id=$1 ORDER BY native_session_id', [userId]),
    ]);
    return {
      accounts: results[0].rows,
      factors: results[1].rows,
      sessions: results[2].rows,
      references: results[3].rows,
    };
  }

  function assertTransaction(queries, statement, ending) {
    const statementIndex = queries.findIndex(statement);
    assert(statementIndex >= 0, 'The intended native SQL statement must actually reach PostgreSQL');
    const processId = queries[statementIndex].processId;
    assert(Number.isInteger(processId));
    const begin = queries.findIndex(({ sql, processId: pid }, index) => index < statementIndex && pid === processId && /^begin\b/i.test(sql));
    const terminal = queries.findIndex(({ sql, processId: pid }, index) => index > statementIndex && pid === processId && ending.test(sql));
    assert(begin >= 0 && terminal > statementIndex, 'The native statement must be enclosed by the actual transaction boundary');
    const scoped = queries.slice(begin, terminal + 1);
    assert(scoped.every(({ processId: pid }) => pid === processId), 'All Auth reads, native helpers and transaction completion must share one physical connection');
    assert(scoped.some(({ sql }) => locksAccount(sql)), 'The physical transaction must acquire the account lock');
    if (/rollback/i.test(queries[terminal].sql)) {
      assert(!scoped.some(({ sql }) => /^commit\b/i.test(sql)), 'Failed native work must not commit before rollback');
    }
    return { statementIndex, processId, begin, terminal };
  }

  function assertFailure(result, jar, cookiesBefore, status, code) {
    assert.equal(result.status, status, JSON.stringify(result.data));
    assert.equal(result.data.code, code);
    assert.notEqual(result.data.success, true);
    assert.equal(result.headers.getSetCookie().length, 0, 'Failed work must not publish a new or clearing cookie');
    assert.equal(result.headers.get('location'), null);
    assert.equal(jar.header(), cookiesBefore, 'Failure must preserve the original browser credential');
    const publicBody = JSON.stringify(result.data);
    for (const privateValue of [password, 'auth_fixture_failure', 'P0001', '25P02']) {
      assert(!publicBody.includes(privateValue), 'The response must not expose SQL failures or credentials');
    }
    if (cookiesBefore) assert(!publicBody.includes(cookiesBefore));
  }

  function assertLoggedOut(result, jar) {
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.data.success, true);
    assert(result.headers.getSetCookie().some((cookie) => cookie.startsWith(context.authCookies.sessionToken.name + '=') && /max-age=0/i.test(cookie)));
    assert.equal(jar.values.has(context.authCookies.sessionToken.name), false);
  }

  async function withSqlFailure(kind, target, work) {
    assert(['reference-insert', 'session-delete'].includes(kind));
    assert.equal(typeof target, 'string');
    assert(target.length > 0);
    const reference = kind === 'reference-insert';
    // All identifiers are fixed fixture constants. Only the synthetic target is
    // quoted as a SQL literal; it never supplies SQL or an object identifier.
    const table = reference ? 'session_reference' : 'session';
    const event = reference ? 'INSERT' : 'DELETE';
    const record = reference ? 'NEW' : 'OLD';
    const column = reference ? 'user_id' : 'id';
    const name = reference ? 'auth_fixture_failure_reference' : 'auth_fixture_failure_delete';
    const argument = "'" + target.replaceAll("'", "''") + "'";
    await client.query(`CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF ${record}.${column}=TG_ARGV[0] THEN
          RAISE EXCEPTION 'auth_fixture_failure' USING ERRCODE='P0001';
        END IF;
        RETURN ${record};
      END;
    $$`);
    let triggerCreated = false;
    try {
      await client.query(`CREATE TRIGGER ${name} BEFORE ${event} ON public.${table}
        FOR EACH ROW EXECUTE FUNCTION public.${name}(${argument})`);
      triggerCreated = true;
      return await work();
    } finally {
      try {
        if (triggerCreated) await client.query(`DROP TRIGGER ${name} ON public.${table}`);
      } finally {
        await client.query(`DROP FUNCTION public.${name}()`);
      }
    }
  }

  async function enrollmentCode(person) {
    const saved = await stateFor(person.user.id);
    assert.equal(saved.factors.length, 1);
    const secret = await symmetricDecrypt({ key: context.secretConfig, data: saved.factors[0].secret });
    return createOTP(secret).totp();
  }

  for (const method of ['fresh sign-in', 'enrollment verification', 'pending cancellation']) {
    await check('PostgreSQL atomicity: reference INSERT failure after native INSERT rolls back ' + method, async () => {
      const person = await seed();
      if (method !== 'fresh sign-in') await enable(person);
      const before = await stateFor(person.user.id);
      const jar = method === 'fresh sign-in' ? new CookieJar() : copyJar(person.jar);
      const cookiesBefore = jar.header();
      async function perform() {
        if (method === 'fresh sign-in') return request('/sign-in/email', { email: person.user.email, password }, jar);
        if (method === 'pending cancellation') return request('/two-factor/disable', { password }, jar);
        const code = await enrollmentCode(person);
        return request('/two-factor/verify-totp', { code }, jar);
      }

      let operation;
      const failed = await withSqlFailure('reference-insert', person.user.id, async () => {
        operation = observe(perform);
        return operation.attempt;
      });
      // Password sign-in's outer guard maps server failures to its fixed public
      // response; the authenticator operations retain the reference error.
      assertFailure(failed, jar, cookiesBefore,
        method === 'fresh sign-in' ? 503 : 500,
        method === 'fresh sign-in' ? 'PASSWORD_OPERATION_UNAVAILABLE' : 'SESSION_REFERENCE_NOT_SAVED');
      const transaction = assertTransaction(operation.queries, ({ sql, errorCode }) => insertsReference(sql) && errorCode === 'P0001', /^rollback\s*;?\s*$/i);
      const inserted = operation.queries.findIndex(({ sql, rowCount }, index) => index > transaction.begin && index < transaction.statementIndex && insertsSession(sql) && rowCount === 1);
      assert(inserted >= 0, 'The native session INSERT must succeed before the real reference-trigger failure');
      assert.deepEqual(await stateFor(person.user.id), before, 'No child, reference, factor activation/removal or proof may survive the failed transaction');
      const retry = observe(perform);
      assert.equal((await retry.attempt).status, 200, 'Removing the fixture trigger must allow a real native retry');
      assertTransaction(retry.queries, ({ sql, rowCount }) => insertsReference(sql) && rowCount === 1, /^commit\s*;?\s*$/i);
      return { actualPostgresqlStatementFailure: true, nativeInsertBeforeReferenceFailure: true, physicalTransactionRollbackConfirmed: true };
    });
  }

  await check('PostgreSQL atomicity: swallowed original-session DELETE error poisons the same connection and rolls logout back', async () => {
    const person = await seed();
    const before = await stateFor(person.user.id);
    assert.equal(before.sessions.length, 1);
    const jar = copyJar(person.jar);
    const cookiesBefore = jar.header();
    let operation;
    const failed = await withSqlFailure('session-delete', before.sessions[0].id, async () => {
      operation = observe(() => request('/sign-out', {}, jar));
      return operation.attempt;
    });
    assertFailure(failed, jar, cookiesBefore, 503, 'LOGOUT_NOT_CONFIRMED');
    const transaction = assertTransaction(operation.queries, ({ sql, errorCode }) => deletesSession(sql) && errorCode === 'P0001', /^rollback\s*;?\s*$/i);
    const poisoned = operation.queries.find(({ sql, processId, errorCode }, index) => index > transaction.statementIndex && index < transaction.terminal && confirmsAbsence(sql) && processId === transaction.processId && errorCode === '25P02');
    assert(poisoned, 'Native signOut swallowing P0001 must be followed by PostgreSQL rejecting confirmation on that same aborted transaction');
    assert.deepEqual(await stateFor(person.user.id), before);
    const retry = observe(() => request('/sign-out', {}, jar));
    assertLoggedOut(await retry.attempt, jar);
    assertTransaction(retry.queries, ({ sql, rowCount }) => deletesSession(sql) && rowCount === 1, /^commit\s*;?\s*$/i);
    const after = await stateFor(person.user.id);
    assert.equal(after.sessions.length, 0);
    assert.deepEqual(after.references, before.references);
    return { actualPostgresqlStatementFailure: true, actualAbortedTransactionSqlstate25P02: true, physicalTransactionRollbackConfirmed: true };
  });

  await check('PostgreSQL atomicity: retired-cookie descendant bulk DELETE failure preserves the replacement and retry alias', async () => {
    const person = await seed();
    const retiredJar = copyJar(person.jar);
    const original = await stateFor(person.user.id);
    assert.equal(original.sessions.length, 1);
    await enable(person);
    await verifyEnrollment(person);
    const before = await stateFor(person.user.id);
    assert.equal(before.sessions.length, 1);
    assert.notEqual(before.sessions[0].id, original.sessions[0].id);
    assert.equal(before.references.length, 2);
    assert.equal(new Set(before.references.map((row) => row.sign_in_id)).size, 1);
    const cookiesBefore = retiredJar.header();
    let operation;
    const failed = await withSqlFailure('session-delete', before.sessions[0].id, async () => {
      operation = observe(() => request('/sign-out', {}, retiredJar));
      return operation.attempt;
    });
    assertFailure(failed, retiredJar, cookiesBefore, 503, 'LOGOUT_NOT_CONFIRMED');
    const transaction = assertTransaction(operation.queries, ({ sql, errorCode }) => deletesSession(sql) && /\bin\s*\(/i.test(sql) && errorCode === 'P0001', /^rollback\s*;?\s*$/i);
    const nativeCleanup = operation.queries.find(({ sql, values }, index) => index > transaction.begin && index < transaction.statementIndex && /^select\b/i.test(sql) && /\bfrom\s+"session"/i.test(sql) && values?.includes(original.sessions[0].token));
    assert(nativeCleanup, 'Native logout must look up the retired credential before deleting its mapped descendant');
    assert(!operation.queries.some(({ sql, values }) => deletesSession(sql) && values?.includes(original.sessions[0].token)), 'The pinned native helper skips DELETE when its retired row is already absent');
    assert.deepEqual(await stateFor(person.user.id), before, 'The real failed bulk DELETE must preserve the replacement, its proof and both retained references');
    const retry = observe(() => request('/sign-out', {}, retiredJar));
    assertLoggedOut(await retry.attempt, retiredJar);
    assertTransaction(retry.queries, ({ sql, rowCount }) => deletesSession(sql) && /\bin\s*\(/i.test(sql) && rowCount === 1, /^commit\s*;?\s*$/i);
    const after = await stateFor(person.user.id);
    assert.equal(after.sessions.length, 0);
    assert.deepEqual(after.references, before.references);
    return { actualPostgresqlStatementFailure: true, realNativeBulkDeletion: true, physicalTransactionRollbackConfirmed: true, retainedAliasRetryConfirmed: true };
  });
}
