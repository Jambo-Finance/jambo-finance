import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import process from 'node:process';
import test, { describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { clearTimeout, setTimeout } from 'node:timers';
import { URL } from 'node:url';
import {
  applyIdentityReviewFixtureDraft, createIdentityReviewFixture, createIdentityReviewRuntime, createSyntheticIdentityCustody,
  identityReviewReceiptSecret, identityReviewRuntimeRole, identityReviewTables,
  installIdentityReviewFixtureRole,
} from './identity-review-fixture.mjs';

const { Headers, Request, structuredClone } = globalThis;
const require = createRequire(new URL('../../package.json', import.meta.url));
const { Pool } = require('pg');
const { sql } = require('drizzle-orm');
const expectedViewer = person => ({ userId: person.userId, sessionId: person.sessionId });
const code = (expected, status) => error => error?.body?.code === expected && error.statusCode === status;
const denied = (work, expected = 'FORBIDDEN', status = 403) => assert.rejects(work, code(expected, status));

test('C2 actual identity services use draft SQL, native sessions and narrowly restricted disposable rights', { timeout: 240000 }, async t => {
  const environmentKeys = ['NODE_ENV', 'DATABASE_URL', 'BETTER_AUTH_URL', 'BETTER_AUTH_SECRET', 'HOSTNAME', 'PORT'];
  const beforeEnvironment = Object.fromEntries(environmentKeys.map(key => [key, process.env[key]]));
  const fixture = await createIdentityReviewFixture();
  const owner = fixture.pool;
  let pool, runtime;
  t.after(async () => {
    runtime?.close();
    try { if (pool) await pool.end(); }
    finally {
      await fixture.close();
      await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
      assert.deepEqual(Object.fromEntries(environmentKeys.map(key => [key, process.env[key]])), beforeEnvironment);
      t.diagnostic('Confirmed owned PostgreSQL shutdown, fixture removal and unchanged application environment.');
    }
  });
  const serverVersion = (await owner.query('SHOW server_version')).rows[0].server_version;
  t.diagnostic(`Owned socket-only PostgreSQL ${serverVersion}; actual registered intake baseline and hand-authored C2 draft; no retained DB, external network or mail.`);
  await installIdentityReviewFixtureRole(owner);
  pool = new Pool({ ...owner.options, user: identityReviewRuntimeRole, max: 5,
    application_name: 'identity_review_services_fixture' });
  runtime = await createIdentityReviewRuntime(pool, { fixtureOwnerPool: owner });
  const custody = createSyntheticIdentityCustody();
  const service = runtime.createIdentityReviewService({ custody, receiptSecret: () => identityReviewReceiptSecret });

  // Owner-written synthetic factor facts exercise the actual resource guard.
  // This is not native authenticator-enrollment or physical-document evidence.
  async function person({ admin = false, staff = false, grant = false, name = 'Synthetic Identity Taxpayer' } = {}) {
    const value = await runtime.seed();
    const authenticator = randomUUID(), recovery = randomUUID();
    await owner.query(`UPDATE "user" SET name=$2,two_factor_enabled=true,authenticator_version=$3,
      recovery_codes_version=$4,recovery_codes_acknowledged_version=$4 WHERE id=$1`,
    [value.userId, name, authenticator, recovery]);
    await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'synthetic-identity-factor-secret','synthetic-identity-recovery-values',true)`, [randomUUID(), value.userId]);
    await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$2,factor_recovery_codes_version=NULL,factor_passkey_id=NULL WHERE id=$1`,
    [value.sessionId, authenticator]);
    if (admin || staff) {
      await owner.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,$2,'active')`,
        [value.userId, admin ? 'admin' : 'staff']);
      await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
        VALUES($1,'active',true,$2)`, [value.userId, admin]);
    }
    if (admin) await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
      revision,staff_status,can_handle_support,can_manage_support)
      VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
    if (grant) {
      const result = await owner.query(`INSERT INTO identity_review_reviewer_grant(user_id,membership_revision,granted_by_user_id)
        VALUES($1,1,$1) RETURNING id`, [value.userId]);
      value.grantId = result.rows[0].id;
    }
    return value;
  }
  function request(actor, pathname, body) {
    const origin = runtime.caseRequestOrigin;
    const host = new URL(origin).host;
    const headers = new Headers(actor.headers);
    for (const [key, value] of Object.entries({ host, origin, 'sec-fetch-site': 'same-origin',
      'x-forwarded-host': host, 'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
      'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8' })) headers.set(key, value);
    if (body === undefined) return new Request(origin + pathname, { headers });
    headers.set('content-type', 'application/json');
    return new Request(origin + pathname, { method: 'POST', headers, body: JSON.stringify(body) });
  }

  await t.test('mounted Intake creates, saves and resumes a draft while the identity schema is absent', async () => {
    const missingTables = (await owner.query(`SELECT tablename FROM pg_tables
      WHERE schemaname='public' AND tablename LIKE 'identity_review_%'`)).rows;
    assert.deepEqual(missingTables, []);
    const actor = await person();
    async function intake(operation, input) {
      const response = await runtime.intakeRoute.POST(request(actor, '/api/account/intake', { operation, input }));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      const { data } = await response.json();
      assert.equal(data.viewerUserId, actor.userId);
      if (operation === 'open') assert.equal(data.kind, 'selected');
      return data.intake;
    }
    const draft = await intake('create-or-resume', { taxYear: 2026, requestId: randomUUID() });
    const taxFilingCaseId = draft.taxFilingCaseId;

    const sqlErrors = [];
    const status = request(actor, '/api/account/identity-review?taxFilingCaseId=' + taxFilingCaseId);
    const observed = runtime.observe(() => runtime.clientIdentityRoute.GET(status), async (_query, run) => {
      try { return await run(); } catch (error) {
        sqlErrors.push(error.code ?? error.cause?.code);
        throw error;
      }
    });
    const result = await observed.done;
    assert.equal(result.ok, true, result.error?.message);
    assert.deepEqual(sqlErrors, ['42P01'], 'The mounted identity read must encounter the absent table.');
    assert.equal(result.value.status, 503);
    assert.equal(result.value.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await result.value.json(), { code: 'IDENTITY_UNAVAILABLE' });

    const answers = { filingStatus: 'single', residenceState: 'CA', dependentCount: 0 };
    const saved = await intake('save', { taxFilingCaseId, expectedRevision: draft.revision,
      requestId: randomUUID(), answers });
    assert.equal(saved.revision, draft.revision + 1);
    assert.deepEqual(saved.answers, answers);
    assert.deepEqual(await intake('read', { taxFilingCaseId }), saved);
    assert.deepEqual(await intake('open', { preferredTaxFilingCaseId: taxFilingCaseId }), saved);
    assert.deepEqual(await intake('create-or-resume', { taxYear: 2026, requestId: randomUUID() }), saved);
  });
  await applyIdentityReviewFixtureDraft(owner);

  const reviewer = await person({ admin: true, grant: true });
  const secondReviewer = await person({ admin: true, grant: true });

  async function caseFor(actor) {
    return (await runtime.createTaxFilingCase(actor.headers, {
      taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
    })).taxFilingCase.id;
  }
  async function bind(actor, caseId, changes = {}) {
    return service.bindOwnTaxpayer(actor.headers, { taxFilingCaseId: caseId, requestId: randomUUID(),
      expectedViewer: expectedViewer(actor), bindSelf: true, ...changes });
  }
  const artifactBinding = (actor, caseId, subjectId, inputRevision) => ({
    taxFilingCaseId: caseId, taxpayerSubjectId: subjectId, inputRevision,
    uploaderUserId: actor.userId, purpose: 'document_collection',
  });
  function submissionInput(actor, caseId, subjectId, reference, expectedRevision = 0, changes = {}) {
    return { taxFilingCaseId: caseId, taxpayerSubjectId: subjectId, requestId: randomUUID(),
      expectedViewer: expectedViewer(actor), expectedRevision, dateOfBirth: '1988-04-12',
      ...reference, bindSelf: true, ...changes };
  }
  async function prepare(actor, { caseId, submit = true } = {}) {
    actor ??= await person();
    caseId ??= await caseFor(actor);
    const bound = await bind(actor, caseId);
    const subjectId = bound.acknowledgement.subjectId;
    const reference = custody.put(artifactBinding(actor, caseId, subjectId, 1));
    const input = submissionInput(actor, caseId, subjectId, reference);
    const submitted = submit ? await service.submitOwnIdentity(actor.headers, input) : null;
    return { actor, caseId, subjectId, reference, input, submitted };
  }
  const target = record => ({ taxFilingCaseId: record.caseId, taxpayerSubjectId: record.subjectId,
    submissionId: record.submitted.submission.id, expectedRevision: record.submitted.submission.revision });
  const review = (record, actor = reviewer, changes = {}) => service.readIdentityReview(actor.headers,
    { ...target(record), expectedViewer: expectedViewer(actor), ...changes });
  async function claim(record, actor = reviewer, changes = {}) {
    return service.claimIdentityReview(actor.headers, { ...target(record), requestId: randomUUID(),
      expectedViewer: expectedViewer(actor), ...changes });
  }
  function decisionInput(record, claimed, actor = reviewer, changes = {}) {
    return { ...target(record), claimId: claimed.acknowledgement.claimId,
      claimRevision: claimed.acknowledgement.revision, requestId: randomUUID(), expectedViewer: expectedViewer(actor),
      outcome: 'approved', clientMessage: null, governmentPhotoIdCurrent: true, nameAndDateOfBirthMatch: true, ...changes };
  }
  async function approve(record, actor = reviewer) {
    const claimed = await claim(record, actor);
    const input = decisionInput(record, claimed, actor);
    return { claimed, input, result: await service.decideIdentityReview(actor.headers, input) };
  }
  const read = record => service.readOwnIdentityAccess(record.actor.headers, { taxFilingCaseId: record.caseId });
  const documentInput = (record, changes = {}) => ({ taxFilingCaseId: record.caseId,
    taxpayerSubjectId: record.subjectId, expectedViewer: expectedViewer(record.actor), stage: 'issue', ...changes });
  async function counts(caseId) {
    return (await owner.query(`SELECT
      (SELECT count(*)::int FROM identity_review_subject WHERE tax_filing_case_id=$1) AS subjects,
      (SELECT count(*)::int FROM identity_review_input WHERE tax_filing_case_id=$1) AS inputs,
      (SELECT count(*)::int FROM identity_review_evidence_version WHERE tax_filing_case_id=$1) AS evidence,
      (SELECT count(*)::int FROM identity_review_submission WHERE tax_filing_case_id=$1) AS submissions,
      (SELECT count(*)::int FROM identity_review_claim c JOIN identity_review_submission s ON s.id=c.submission_id WHERE s.tax_filing_case_id=$1) AS claims,
      (SELECT count(*)::int FROM identity_review_decision WHERE tax_filing_case_id=$1) AS decisions,
      (SELECT count(*)::int FROM identity_review_event WHERE tax_filing_case_id=$1) AS events`, [caseId])).rows[0];
  }
  async function gate(table, id) {
    assert.ok(['user', 'session', 'tax_filing_case'].includes(table));
    const connection = await owner.connect();
    await connection.query('BEGIN');
    await connection.query(`SELECT id FROM "${table}" WHERE id=$1 FOR UPDATE`, [id]);
    let closed = false;
    return { connection, pid: connection.processID, async close() {
      if (closed) return; closed = true;
      try { await connection.query('COMMIT'); } finally { connection.release(); }
    } };
  }
  async function blocked(operation, blockerPid) {
    const blockerPids = Array.isArray(blockerPid) ? blockerPid : [blockerPid];
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      for (const pid of operation.pids) {
        if ((await owner.query('SELECT $1::int[] && pg_blocking_pids($2::int) AS blocked', [blockerPids, pid])).rows[0].blocked) return pid;
      }
      await delay(5);
    }
    assert.fail('Expected an observed PostgreSQL identity-review lock wait');
  }
  async function value(operation) {
    const result = await operation.done;
    assert.equal(result.ok, true, result.error?.body?.code ?? result.error?.message);
    return result.value;
  }
  async function failure(operation, expected, status) {
    const result = await operation.done;
    assert.equal(result.ok, false);
    assert.equal(result.error?.body?.code, expected);
    assert.equal(result.error?.statusCode, status);
  }
  function pauseAfterCaseLock(work) {
    const acquired = Promise.withResolvers(), released = Promise.withResolvers();
    let paused = false;
    const operation = runtime.observe(work, async (query, run) => {
      const result = await run();
      if (!paused && /\bfrom "tax_filing_case"\s[\s\S]*\bfor update\b/i.test(query.sql)) {
        paused = true; acquired.resolve(query.processId); await released.promise;
      }
      return result;
    });
    operation.done.then(result => { if (!paused) acquired.reject(result.error ?? new Error('The operation never acquired its case lock')); });
    let deadline;
    const acquiredBeforeDeadline = Promise.race([acquired.promise, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error('Expected the actual case-lock acquisition')), 4000);
    })]).finally(() => clearTimeout(deadline));
    return { ...operation, acquired: acquiredBeforeDeadline, release: () => released.resolve() };
  }
  async function expired(actor) {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const session = (await owner.query('SELECT expires_at<=clock_timestamp() AS expired FROM session WHERE id=$1', [actor.sessionId])).rows[0];
      assert.ok(session, 'The pending protected transaction retains the native session row');
      if (session.expired) return;
      await delay(5);
    }
    assert.fail('Expected database-observed native session expiry');
  }
  function noPrivateValues(valueToInspect, ...people) {
    const json = JSON.stringify(valueToInspect);
    for (const secret of [...people.map(actor => actor.token), 'synthetic-identity-factor-secret',
      'synthetic-identity-recovery-values', identityReviewReceiptSecret]) assert.ok(!json.includes(secret));
    for (const field of ['dateOfBirth', 'legalName', 'artifactId', 'artifactVersion', 'sha256', 'payloadHash']) {
      assert.ok(!Object.hasOwn(valueToInspect, field), `Public status must omit ${field}`);
    }
  }

  await t.test('default closed collection refuses personal-input inspection while account and basic intake remain available', async () => {
    const actor = await person(), caseId = await caseFor(actor);
    let inspected = 0;
    const personal = new Proxy({}, { ownKeys() { inspected++; throw new Error('Personal input was consumed'); },
      get() { inspected++; throw new Error('Personal input was consumed'); } });
    const closed = runtime.createIdentityReviewService({ receiptSecret: () => identityReviewReceiptSecret });
    for (const action of ['bindOwnTaxpayer', 'submitOwnIdentity']) {
      const operation = runtime.observe(() => closed[action](actor.headers, personal));
      await failure(operation, 'IDENTITY_COLLECTION_UNAVAILABLE', 503);
      assert.deepEqual(operation.queries, []);
    }
    assert.equal(inspected, 0);
    const status = await closed.readOwnIdentityAccess(actor.headers, { taxFilingCaseId: caseId });
    assert.equal(status.state, 'not-submitted'); assert.equal(status.subjectId, null);
    assert.equal(status.collectionEnabled, false); assert.equal(status.taxDocumentUploadEnabled, false);
    const account = await runtime.readOwnAccountProfile(actor.headers);
    assert.equal(account.viewer.userId, actor.userId);
    const intake = await runtime.createOrResumeOwnIntake(actor.headers, { taxYear: 2026, requestId: randomUUID() });
    assert.equal(intake.viewerUserId, actor.userId);
    noPrivateValues(status, actor); assert.equal((await counts(caseId)).subjects, 0);
  });

  await t.test('self binding is explicit, scoped and bound to the exact displayed native account/session', async () => {
    const actor = await person(), other = await person(), caseId = await caseFor(actor), otherCase = await caseFor(other);
    await denied(() => bind(actor, caseId, { bindSelf: false }), 'INVALID_REQUEST', 400);
    await denied(() => bind(actor, otherCase));
    await denied(() => bind(actor, caseId, { expectedViewer: expectedViewer(other) }));
    // The native fixture password helper deliberately does not complete a TOTP
    // challenge. Temporarily disable only this synthetic fixture's MFA flag to
    // obtain a real second native cookie, then restore it and install the same
    // synthetic proof facts used by person(). No enrollment/ceremony is claimed.
    let secondSession;
    await owner.query('UPDATE "user" SET two_factor_enabled=false WHERE id=$1', [actor.userId]);
    try { secondSession = await runtime.signIn(actor); }
    finally { await owner.query('UPDATE "user" SET two_factor_enabled=true WHERE id=$1', [actor.userId]); }
    await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=(SELECT authenticator_version FROM "user" WHERE id=$2),
      factor_recovery_codes_version=NULL,factor_passkey_id=NULL WHERE id=$1`, [secondSession.sessionId, actor.userId]);
    const actual = await runtime.readOwnAccountProfile(secondSession.headers);
    assert.equal(actual.viewer.userId, actor.userId); assert.equal(actual.viewer.sessionId, secondSession.sessionId);
    assert.notEqual(actual.viewer.sessionId, actor.sessionId);
    await denied(() => service.bindOwnTaxpayer(secondSession.headers, { taxFilingCaseId: caseId,
      requestId: randomUUID(), bindSelf: true, expectedViewer: expectedViewer(actor) }));
    assert.equal((await counts(caseId)).subjects, 0);
    const requestId = randomUUID(), first = await bind(actor, caseId, { requestId });
    const again = await bind(actor, caseId, { requestId });
    assert.deepEqual(again.acknowledgement, first.acknowledgement);
    assert.equal((await counts(caseId)).subjects, 1);
    assert.equal(first.inputRevision, 0); assert.equal(first.state, 'not-submitted');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM identity_review_input WHERE taxpayer_subject_id=$1',
      [first.subjectId])).rows[0].n, 0);
  });

  await t.test('trusted artifact binding rejects another case, subject, uploader, revision or exact version without writing personal inputs', async () => {
    const record = await prepare(undefined, { submit: false });
    const original = artifactBinding(record.actor, record.caseId, record.subjectId, 1);
    const before = await counts(record.caseId);
    for (const change of [{ taxFilingCaseId: randomUUID() }, { taxpayerSubjectId: randomUUID() },
      { uploaderUserId: reviewer.userId }, { inputRevision: 2 }, { purpose: 'tax_document' }]) {
      const reference = custody.put({ ...original, ...change });
      await denied(() => service.submitOwnIdentity(record.actor.headers,
        submissionInput(record.actor, record.caseId, record.subjectId, reference)), 'IDENTITY_COLLECTION_UNAVAILABLE', 503);
    }
    await denied(() => service.submitOwnIdentity(record.actor.headers, { ...record.input, artifactVersion: 'another-version' }),
      'IDENTITY_COLLECTION_UNAVAILABLE', 503);
    await denied(() => service.submitOwnIdentity(record.actor.headers, { ...record.input, taxpayerSubjectId: randomUUID() }));
    assert.deepEqual(await counts(record.caseId), before);
  });

  await t.test('submission snapshots the read-only account name and exact DOB without exposing evidence or granting tax-document upload', async () => {
    const actor = await person({ name: 'Synthetic Snapshot Name' }), record = await prepare(actor);
    const input = (await owner.query(`SELECT legal_name,date_of_birth::text AS date_of_birth
      FROM identity_review_input WHERE taxpayer_subject_id=$1 AND input_revision=1`, [record.subjectId])).rows[0];
    assert.deepEqual(input, { legal_name: 'Synthetic Snapshot Name', date_of_birth: '1988-04-12' });
    assert.equal(record.submitted.state, 'pending'); assert.equal(record.submitted.inputRevision, 1);
    assert.equal(record.submitted.taxDocumentUploadEnabled, false);
    noPrivateValues(record.submitted, actor);
    const detail = await review(record);
    assert.equal(detail.legalName, 'Synthetic Snapshot Name'); assert.equal(detail.dateOfBirth, '1988-04-12');
    assert.equal(detail.viewerUserId, reviewer.userId);
    await denied(() => review(record, reviewer, { expectedViewer: expectedViewer(actor) }));
    await denied(() => service.submitOwnIdentity(actor.headers, { ...record.input, legalName: 'Browser replacement' }), 'INVALID_REQUEST', 400);
    let called = false;
    await denied(() => service.withApprovedIdentityCollection(actor.headers, documentInput(record), async () => { called = true; }));
    assert.equal(called, false);
  });

  await t.test('Admin membership, conversation authority and an outdated membership generation never replace an explicit current reviewer grant', async () => {
    const record = await prepare(), admin = await person({ admin: true }), staff = await person({ staff: true, grant: true });
    await denied(() => service.listIdentityReviews(admin.headers));
    await denied(() => review(record, admin));
    await denied(() => claim(record, admin));
    await denied(() => claim(record, staff));
    for (const ineligible of [admin, staff]) {
      const response = await runtime.staffIdentityRoute.GET(request(ineligible, '/api/staff/identity-review'));
      assert.equal(response.status, 403);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(await response.json(), { code: 'FORBIDDEN' });
    }
    const admitted = await runtime.staffIdentityRoute.GET(request(reviewer, '/api/staff/identity-review'));
    assert.equal(admitted.status, 200);
    const { data } = await admitted.json();
    assert.equal(data.viewerUserId, reviewer.userId);
    assert.ok(data.items.some(item => item.taxFilingCaseId === record.caseId));
    const outdated = await person({ admin: true, grant: true });
    await owner.query('UPDATE staff_workspace_membership SET revision=2 WHERE user_id=$1', [outdated.userId]);
    await denied(() => claim(record, outdated));
    assert.equal((await counts(record.caseId)).claims, 0);
  });

  await t.test('own-case conflicts cover every subject and survive revoked native client access and retained associations', async () => {
    const own = await prepare(reviewer);
    await denied(() => review(own));
    await denied(() => claim(own));
    const requestOwnClaim = request(reviewer, '/api/staff/identity-review', { operation: 'claim',
      input: { ...target(own), requestId: randomUUID(), expectedViewer: expectedViewer(reviewer) } });
    const deniedOwnClaim = await runtime.staffIdentityRoute.POST(requestOwnClaim);
    assert.equal(deniedOwnClaim.status, 403);
    assert.deepEqual(await deniedOwnClaim.json(), { code: 'FORBIDDEN' });
    const nativeConflict = await prepare();
    await owner.query(`INSERT INTO tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id,granted_at,
      revoked_at,revoked_by_user_id,revocation_reason) VALUES($1,$2,$2,clock_timestamp()-interval '1 minute',clock_timestamp(),$2,'Synthetic retained conflict')`,
    [nativeConflict.caseId, reviewer.userId]);
    await denied(() => claim(nativeConflict));
    const retainedConflict = await prepare();
    await owner.query(`INSERT INTO identity_review_case_association(tax_filing_case_id,user_id,kind,recorded_by_user_id)
      VALUES($1,$2,'taxpayer',$2)`, [retainedConflict.caseId, reviewer.userId]);
    await denied(() => claim(retainedConflict));
    const visible = await service.listIdentityReviews(reviewer.headers);
    assert.ok(!visible.items.some(item => [own.caseId, nativeConflict.caseId, retainedConflict.caseId].includes(item.taxFilingCaseId)));
    // Another unlinked taxpayer subject in a conflicted case cannot bypass the
    // case-wide prohibition, even though this reviewer is not that subject.
    await owner.query(`INSERT INTO identity_review_subject(tax_filing_case_id,created_by_user_id)
      VALUES($1,$2)`, [retainedConflict.caseId, retainedConflict.actor.userId]);
    await denied(() => review(retainedConflict));
  });

  await t.test('two eligible reviewers actually wait in PostgreSQL and exactly one obtains the active claim', async () => {
    const record = await prepare(), held = await gate('tax_filing_case', record.caseId);
    let first, second;
    try {
      first = runtime.observe(() => claim(record, reviewer));
      const firstWaiterPid = await blocked(first, held.pid);
      second = runtime.observe(() => claim(record, secondReviewer));
      // PostgreSQL can report the preceding conflicting waiter as a soft
      // blocker. Either direct gate or queue-predecessor evidence proves this
      // second request is waiting; no sleep selects the eventual winner.
      await blocked(second, [held.pid, firstWaiterPid]);
      await held.close();
      const outcomes = await Promise.all([first.done, second.done]);
      assert.equal(outcomes.filter(outcome => outcome.ok).length, 1);
      const loser = outcomes.find(outcome => !outcome.ok);
      assert.equal(loser.error.body.code, 'IDENTITY_CHANGED'); assert.equal(loser.error.statusCode, 409);
      assert.equal((await owner.query(`SELECT count(*)::int AS n FROM identity_review_claim
        WHERE submission_id=$1 AND ended_at IS NULL`, [record.submitted.submission.id])).rows[0].n, 1);
    } finally { await held.close(); await Promise.allSettled([first?.done, second?.done]); }
  });

  await t.test('claim release is exact and retains history before another reviewer can claim', async () => {
    const record = await prepare(), first = await claim(record);
    const input = { ...target(record), claimId: first.acknowledgement.claimId, claimRevision: first.acknowledgement.revision,
      requestId: randomUUID(), expectedViewer: expectedViewer(reviewer) };
    await denied(() => service.releaseIdentityReview(secondReviewer.headers,
      { ...input, expectedViewer: expectedViewer(secondReviewer) }), 'IDENTITY_CHANGED', 409);
    await denied(() => service.releaseIdentityReview(reviewer.headers, { ...input, claimRevision: 2 }), 'IDENTITY_CHANGED', 409);
    const released = await service.releaseIdentityReview(reviewer.headers, input);
    assert.equal(released.acknowledgement.revision, first.acknowledgement.revision + 1);
    assert.deepEqual((await service.releaseIdentityReview(reviewer.headers, input)).acknowledgement, released.acknowledgement);
    const next = await claim(record, secondReviewer);
    assert.notEqual(next.acknowledgement.claimId, first.acknowledgement.claimId);
    const old = (await owner.query('SELECT end_reason,ended_at IS NOT NULL AS ended FROM identity_review_claim WHERE id=$1',
      [first.acknowledgement.claimId])).rows[0];
    assert.deepEqual(old, { end_reason: 'released', ended: true });
    await denied(() => service.decideIdentityReview(reviewer.headers, decisionInput(record, first)), 'IDENTITY_CHANGED', 409);
  });

  await t.test('approval requires manual attestations and appends one exact decision without rewriting review history', async () => {
    const record = await prepare(), claimed = await claim(record), input = decisionInput(record, claimed);
    await denied(() => service.decideIdentityReview(reviewer.headers, { ...input, governmentPhotoIdCurrent: false }), 'INVALID_REQUEST', 400);
    await denied(() => service.decideIdentityReview(reviewer.headers, { ...input, nameAndDateOfBirthMatch: false }), 'INVALID_REQUEST', 400);
    const first = await service.decideIdentityReview(reviewer.headers, input);
    const again = await service.decideIdentityReview(reviewer.headers, input);
    assert.deepEqual(again, first);
    assert.equal((await counts(record.caseId)).decisions, 1);
    const approved = await read(record);
    assert.equal(approved.state, 'approved'); assert.equal(approved.taxDocumentUploadEnabled, false);
    noPrivateValues(approved, record.actor);
    const account = await runtime.readOwnAccountProfile(record.actor.headers);
    const intake = await runtime.readOwnIntake(record.actor.headers, { taxFilingCaseId: record.caseId });
    assert.equal(account.viewer.userId, record.actor.userId);
    assert.equal(intake.intake.taxFilingCaseId, record.caseId);
    assert.equal((await owner.query('SELECT workflow_state FROM tax_filing_case WHERE id=$1', [record.caseId])).rows[0].workflow_state, 'DRAFT');
    const frozen = (await owner.query(`SELECT submission_id,input_revision,submission_revision,
      government_photo_id_current,name_and_date_of_birth_match FROM identity_review_decision WHERE id=$1`,
    [first.acknowledgement.decisionId])).rows[0];
    assert.equal(frozen.submission_id, record.submitted.submission.id);
    assert.equal(frozen.input_revision, 1); assert.equal(frozen.submission_revision, 1);
    assert.equal(frozen.government_photo_id_current, true); assert.equal(frozen.name_and_date_of_birth_match, true);
    const reference = custody.put(artifactBinding(record.actor, record.caseId, record.subjectId, 2));
    await denied(() => service.submitOwnIdentity(record.actor.headers,
      submissionInput(record.actor, record.caseId, record.subjectId, reference, 1)), 'IDENTITY_CHANGED', 409);
    assert.equal((await read(record)).inputRevision, 1, 'Approved history needs a separately authorized correction writer.');
  });

  await t.test('a pending correction commits while late approval is visibly blocked, then the obsolete claim cannot approve it', async () => {
    const record = await prepare(), claimed = await claim(record), before = await counts(record.caseId);
    const reference = custody.put(artifactBinding(record.actor, record.caseId, record.subjectId, 2));
    const correction = pauseAfterCaseLock(() => service.submitOwnIdentity(record.actor.headers,
      submissionInput(record.actor, record.caseId, record.subjectId, reference, 1, { dateOfBirth: '1988-04-13' })));
    let late;
    try {
      const winner = await correction.acquired;
      late = runtime.observe(() => service.decideIdentityReview(reviewer.headers, decisionInput(record, claimed)));
      await blocked(late, winner);
      correction.release();
      const updated = await value(correction);
      assert.equal(updated.inputRevision, 2); assert.equal(updated.state, 'pending');
      await failure(late, 'IDENTITY_CHANGED', 409);
    } finally { correction.release(); await Promise.allSettled([correction.done, late?.done]); }
    const after = await counts(record.caseId);
    assert.equal(after.inputs, before.inputs + 1); assert.equal(after.submissions, before.submissions + 1);
    assert.equal(after.decisions, 0);
    assert.deepEqual((await owner.query(`SELECT end_reason,ended_at IS NOT NULL AS ended
      FROM identity_review_claim WHERE id=$1`, [claimed.acknowledgement.claimId])).rows[0], { end_reason: 'superseded', ended: true });
  });

  await t.test('idempotency uses a keyed personal-input digest and old acknowledgements return current status without creating another revision', async () => {
    const record = await prepare();
    const payload = ['submit', record.caseId, record.subjectId, expectedViewer(record.actor), 0,
      record.input.dateOfBirth, record.reference.artifactId, record.reference.artifactVersion, true];
    const saved = (await owner.query(`SELECT payload_hash FROM identity_review_command
      WHERE actor_user_id=$1 AND request_id=$2`, [record.actor.userId, record.input.requestId])).rows[0];
    const digest = createHmac('sha256', identityReviewReceiptSecret).update('identity-review.v1\0').update(JSON.stringify(payload)).digest('hex');
    assert.equal(saved.payload_hash, digest);
    assert.notEqual(saved.payload_hash, createHash('sha256').update(JSON.stringify(payload)).digest('hex'));
    const inspected = custody.inspections.length, before = await counts(record.caseId);
    const again = await service.submitOwnIdentity(record.actor.headers, record.input);
    assert.deepEqual(again.acknowledgement, record.submitted.acknowledgement);
    assert.deepEqual(await counts(record.caseId), before); assert.equal(custody.inspections.length, inspected);
    await denied(() => service.submitOwnIdentity(record.actor.headers, { ...record.input, dateOfBirth: '1988-04-14' }), 'REQUEST_KEY_REUSED', 409);
    const reference = custody.put(artifactBinding(record.actor, record.caseId, record.subjectId, 2));
    const current = await service.submitOwnIdentity(record.actor.headers,
      submissionInput(record.actor, record.caseId, record.subjectId, reference, 1));
    const retriedOld = await service.submitOwnIdentity(record.actor.headers, record.input);
    assert.deepEqual(retriedOld.acknowledgement, record.submitted.acknowledgement);
    assert.equal(retriedOld.inputRevision, current.inputRevision);
    assert.equal(retriedOld.submission.id, current.submission.id);
  });

  for (const operation of ['claim', 'release-claim', 'changes-requested']) {
    await t.test(`historical ${operation} exact retry survives a newer pending submission without reviving a claim or decision`, async () => {
      const record = await prepare();
      const claimInput = { ...target(record), requestId: randomUUID(), expectedViewer: expectedViewer(reviewer) };
      const claimed = await service.claimIdentityReview(reviewer.headers, claimInput);
      let first = claimed, retry = () => service.claimIdentityReview(reviewer.headers, claimInput);
      if (operation === 'release-claim') {
        const input = { ...target(record), claimId: claimed.acknowledgement.claimId,
          claimRevision: claimed.acknowledgement.revision, requestId: randomUUID(), expectedViewer: expectedViewer(reviewer) };
        first = await service.releaseIdentityReview(reviewer.headers, input);
        retry = () => service.releaseIdentityReview(reviewer.headers, input);
      } else if (operation === 'changes-requested') {
        const input = decisionInput(record, claimed, reviewer, { outcome: 'changes-requested',
          clientMessage: 'Synthetic correction requested.', governmentPhotoIdCurrent: null, nameAndDateOfBirthMatch: null });
        first = await service.decideIdentityReview(reviewer.headers, input);
        retry = () => service.decideIdentityReview(reviewer.headers, input);
      }
      const reference = custody.put(artifactBinding(record.actor, record.caseId, record.subjectId, 2));
      const next = await service.submitOwnIdentity(record.actor.headers,
        submissionInput(record.actor, record.caseId, record.subjectId, reference, 1));
      const before = await counts(record.caseId);
      assert.deepEqual(await retry(), first);
      assert.deepEqual(await counts(record.caseId), before);
      const current = await read(record);
      assert.equal(current.state, 'pending'); assert.equal(current.submission.id, next.submission.id);
      assert.equal((await owner.query(`SELECT count(*)::int AS n FROM identity_review_claim
        WHERE submission_id=$1 AND ended_at IS NULL`, [record.submitted.submission.id])).rows[0].n, 0);
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM identity_review_decision WHERE submission_id=$1',
        [next.submission.id])).rows[0].n, 0);
    });
  }

  await t.test('unknown or changed custody metadata and unsafe evidence prevent review completion without a decision', async () => {
    const record = await prepare(), claimed = await claim(record), before = await counts(record.caseId);
    custody.replace(record.reference, { sha256: 'b'.repeat(64) });
    await denied(() => review(record), 'IDENTITY_CHANGED', 409);
    await denied(() => service.decideIdentityReview(reviewer.headers, decisionInput(record, claimed)), 'IDENTITY_CHANGED', 409);
    custody.replace(record.reference, { sha256: 'a'.repeat(64) });
    await owner.query("UPDATE identity_review_evidence_version SET safety_state='rejected',revision=revision+1 WHERE taxpayer_subject_id=$1", [record.subjectId]);
    await denied(() => service.decideIdentityReview(reviewer.headers, decisionInput(record, claimed)), 'IDENTITY_COLLECTION_UNAVAILABLE', 503);
    assert.deepEqual(await counts(record.caseId), before);
  });

  await t.test('document issue and completion recheck exact stored scope, approval, custody and policy without advertising an unfinished upload', async () => {
    const record = await prepare(), historicalReviewer = await person({ admin: true, grant: true });
    await approve(record, historicalReviewer);
    await owner.query(`UPDATE identity_review_reviewer_grant SET revoked_at=clock_timestamp(),revoked_by_user_id=$1,
      revocation_reason='Synthetic reviewer offboarding',revision=revision+1 WHERE id=$2`, [historicalReviewer.userId, historicalReviewer.grantId]);
    await denied(() => service.listIdentityReviews(historicalReviewer.headers));
    let called = 0;
    const issueMarker = randomUUID(), completeMarker = randomUUID();
    const intent = await service.withApprovedIdentityCollection(record.actor.headers, documentInput(record), async context => {
      called++; await context.transaction.execute(sql`INSERT INTO fixture_identity_document_marker(id,stage) VALUES(${issueMarker},'issue')`);
      return context.intent;
    });
    assert.equal(called, 1); assert.equal(intent.taxpayerSubjectId, record.subjectId);
    assert.equal(intent.uploaderUserId, record.actor.userId); assert.equal(intent.purposeOfUpload, 'tax_document');
    const complete = storedIntent => service.withApprovedIdentityCollection(record.actor.headers,
      documentInput(record, { stage: 'complete', storedIntent }), async context => {
        called++; await context.transaction.execute(sql`INSERT INTO fixture_identity_document_marker(id,stage) VALUES(${completeMarker},'complete')`);
        return 'stored';
      });
    assert.equal(await complete(intent), 'stored');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM fixture_identity_document_marker WHERE id=ANY($1::uuid[])',
      [[issueMarker, completeMarker]])).rows[0].n, 2);
    for (const change of [{ taxFilingCaseId: randomUUID() }, { taxpayerSubjectId: randomUUID() },
      { inputRevision: 2 }, { submissionRevision: 2 }, { uploaderUserId: reviewer.userId },
      { purposeOfUpload: 'identity_evidence' }, { policyVersion: 'different-policy' }]) await denied(() => complete({ ...intent, ...change }));
    assert.equal(called, 2);
    custody.setReady(false);
    try { await denied(() => complete(intent), 'IDENTITY_COLLECTION_UNAVAILABLE', 503); }
    finally { custody.setReady(true); }
    // A retained approval cannot authorize a changed current input pointer. This
    // owner fixture models the separately owned correction/hold transaction;
    // no production correction endpoint is invented by this test.
    await owner.query('UPDATE identity_review_subject SET current_input_revision=2,revision=revision+1 WHERE id=$1', [record.subjectId]);
    await denied(() => complete(intent)); assert.equal(called, 2);
    assert.equal((await counts(record.caseId)).decisions, 1);
  });

  await t.test('late custody failure rolls back a document callback marker on the caller transaction', async () => {
    const record = await prepare(); await approve(record);
    const marker = randomUUID();
    try {
      await denied(() => service.withApprovedIdentityCollection(record.actor.headers, documentInput(record), async context => {
        await context.transaction.execute(sql`INSERT INTO fixture_identity_document_marker(id,stage) VALUES(${marker},'issue')`);
        custody.setReady(false);
      }), 'IDENTITY_COLLECTION_UNAVAILABLE', 503);
    } finally { custody.setReady(true); }
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM fixture_identity_document_marker WHERE id=$1', [marker])).rows[0].n, 0);
  });

  await t.test('native expiry across an observed case-lock wait prevents a claim before any review intent is saved', async () => {
    const actor = await person({ admin: true, grant: true }), record = await prepare();
    const before = await counts(record.caseId);
    await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [actor.sessionId]);
    const held = await gate('tax_filing_case', record.caseId);
    let operation;
    try {
      operation = runtime.observe(() => claim(record, actor));
      await blocked(operation, held.pid); await expired(actor); await held.close();
      await failure(operation, 'UNAUTHORIZED', 401);
    } finally { await held.close(); await operation?.done; }
    assert.deepEqual(await counts(record.caseId), before);
  });

  for (const permission of ['grant', 'membership']) {
    await t.test(`current ${permission} revocation commits during an observed user-lock wait and blocks claiming`, async () => {
      const actor = await person({ admin: true, grant: true }), record = await prepare();
      const held = await gate('user', actor.userId), before = await counts(record.caseId);
      let operation;
      try {
        operation = runtime.observe(() => claim(record, actor)); await blocked(operation, held.pid);
        if (permission === 'grant') await held.connection.query(`UPDATE identity_review_reviewer_grant SET revoked_at=clock_timestamp(),
          revoked_by_user_id=$1,revocation_reason='Synthetic capability revoked',revision=revision+1 WHERE id=$2`, [actor.userId, actor.grantId]);
        else await held.connection.query("UPDATE staff_workspace_membership SET state='revoked',revision=revision+1 WHERE user_id=$1", [actor.userId]);
        await held.close(); await failure(operation, 'FORBIDDEN', 403);
      } finally { await held.close(); await operation?.done; }
      assert.deepEqual(await counts(record.caseId), before);
    });
  }

  for (const first of ['revoke', 'claim']) {
    await t.test(`native session race: ${first} wins the observed user/session/case lock order`, async () => {
      const actor = await person({ admin: true, grant: true }), record = await prepare();
      const before = await counts(record.caseId), held = first === 'revoke'
        ? await gate('session', actor.sessionId) : await gate('tax_filing_case', record.caseId);
      let operation, revocation;
      try {
        if (first === 'revoke') {
          revocation = runtime.observe(() => runtime.native('revoke-session', actor));
          const winner = await blocked(revocation, held.pid);
          operation = runtime.observe(() => claim(record, actor)); await blocked(operation, winner);
        } else {
          operation = runtime.observe(() => claim(record, actor));
          const winner = await blocked(operation, held.pid);
          revocation = runtime.observe(() => runtime.native('revoke-session', actor)); await blocked(revocation, winner);
        }
        await held.close();
        if (first === 'revoke') await failure(operation, 'UNAUTHORIZED', 401);
        else await value(operation);
        assert.equal((await value(revocation)).status, 200);
      } finally { await held.close(); await Promise.allSettled([operation?.done, revocation?.done]); }
      await denied(() => service.listIdentityReviews(actor.headers), 'UNAUTHORIZED', 401);
      const after = await counts(record.caseId);
      assert.equal(after.claims, before.claims + (first === 'claim' ? 1 : 0));
      assert.equal(after.decisions, before.decisions);
    });
  }

  await t.test('event failure rolls back the personal snapshot, evidence, submission, pointer and command receipt', async () => {
    const record = await prepare(undefined, { submit: false }), before = await counts(record.caseId);
    await owner.query(`REVOKE INSERT ON identity_review_event FROM ${identityReviewRuntimeRole}`);
    try { await denied(() => service.submitOwnIdentity(record.actor.headers, record.input), 'IDENTITY_UNAVAILABLE', 503); }
    finally { await owner.query(`GRANT INSERT ON identity_review_event TO ${identityReviewRuntimeRole}`); }
    assert.deepEqual(await counts(record.caseId), before);
    assert.equal((await owner.query('SELECT current_input_revision FROM identity_review_subject WHERE id=$1', [record.subjectId])).rows[0].current_input_revision, 0);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM identity_review_command WHERE actor_user_id=$1 AND request_id=$2',
      [record.actor.userId, record.input.requestId])).rows[0].n, 0);
  });

  for (const change of ['readiness', 'policy']) {
    await t.test(`a ${change} change after submission writes rolls back every personal record and exact receipt`, async () => {
      const record = await prepare(undefined, { submit: false }), before = await counts(record.caseId);
      let flipped = false;
      const operation = runtime.observe(() => service.submitOwnIdentity(record.actor.headers, record.input), async (query, run) => {
        const result = await run();
        if (/^insert into "identity_review_command"/i.test(query.sql)) {
          flipped = true;
          if (change === 'readiness') custody.setReady(false);
          else custody.setPolicyVersion('synthetic-manual-package-v2');
        }
        return result;
      });
      try { await failure(operation, 'IDENTITY_COLLECTION_UNAVAILABLE', 503); }
      finally { custody.setReady(true); custody.setPolicyVersion('synthetic-manual-package-v1'); }
      assert.equal(flipped, true, 'The failure must occur after the real command INSERT, not before collection.');
      assert.deepEqual(await counts(record.caseId), before);
      assert.equal((await owner.query('SELECT current_input_revision FROM identity_review_subject WHERE id=$1', [record.subjectId])).rows[0].current_input_revision, 0);
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM identity_review_command WHERE actor_user_id=$1 AND request_id=$2',
        [record.actor.userId, record.input.requestId])).rows[0].n, 0);
    });
  }

  for (const change of ['readiness', 'policy']) {
    await t.test(`a ${change} change after the decision receipt rolls back the decision, claim ending, event and receipt`, async () => {
      const record = await prepare(), claimed = await claim(record), input = decisionInput(record, claimed);
      const before = await counts(record.caseId);
      const claimBefore = (await owner.query('SELECT * FROM identity_review_claim WHERE id=$1',
        [claimed.acknowledgement.claimId])).rows[0];
      let flipped = false;
      const operation = runtime.observe(() => service.decideIdentityReview(reviewer.headers, input), async (query, run) => {
        const result = await run();
        if (/^insert into "identity_review_command"/i.test(query.sql)) {
          flipped = true;
          if (change === 'readiness') custody.setReady(false);
          else custody.setPolicyVersion('synthetic-manual-package-v2');
        }
        return result;
      });
      try { await failure(operation, 'IDENTITY_COLLECTION_UNAVAILABLE', 503); }
      finally { custody.setReady(true); custody.setPolicyVersion('synthetic-manual-package-v1'); }
      assert.equal(flipped, true, 'The gate must change after the decision command INSERT completed.');
      assert.deepEqual(await counts(record.caseId), before);
      assert.deepEqual((await owner.query('SELECT * FROM identity_review_claim WHERE id=$1',
        [claimed.acknowledgement.claimId])).rows[0], claimBefore);
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM identity_review_command WHERE actor_user_id=$1 AND request_id=$2',
        [reviewer.userId, input.requestId])).rows[0].n, 0);
    });

    await t.test(`a ${change} change after the sensitive input SELECT denies the review DTO without changing retained records`, async () => {
      const record = await prepare(), claimed = await claim(record), before = await counts(record.caseId);
      const claimBefore = (await owner.query('SELECT * FROM identity_review_claim WHERE id=$1',
        [claimed.acknowledgement.claimId])).rows[0];
      const commandsBefore = (await owner.query('SELECT count(*)::int AS n FROM identity_review_command')).rows[0].n;
      let flipped = false;
      const operation = runtime.observe(() => review(record), async (query, run) => {
        const result = await run();
        if (/^select\b[\s\S]*\bfrom\s+"identity_review_input"(?:\s|$)/i.test(query.sql)) {
          flipped = true;
          if (change === 'readiness') custody.setReady(false);
          else custody.setPolicyVersion('synthetic-manual-package-v2');
        }
        return result;
      });
      try {
        await failure(operation, 'IDENTITY_COLLECTION_UNAVAILABLE', 503);
        const result = await operation.done;
        assert.equal(Object.hasOwn(result, 'value'), false, 'No sensitive review DTO may be returned after the final gate fails.');
        assert.deepEqual(result.error.body, { code: 'IDENTITY_COLLECTION_UNAVAILABLE' });
      } finally { custody.setReady(true); custody.setPolicyVersion('synthetic-manual-package-v1'); }
      assert.equal(flipped, true, 'The gate must change after the actual name/DOB snapshot SELECT completed.');
      assert.deepEqual(await counts(record.caseId), before);
      assert.deepEqual((await owner.query('SELECT * FROM identity_review_claim WHERE id=$1',
        [claimed.acknowledgement.claimId])).rows[0], claimBefore);
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM identity_review_command')).rows[0].n, commandsBefore);
    });
  }

  await t.test('actual SQL enforces exact scope, required approval attestations and append-only/reviewer-grant privilege boundaries', async () => {
    const record = await prepare(), other = await prepare(), claimed = await claim(record);
    const version = (await owner.query('SELECT * FROM identity_review_evidence_version WHERE taxpayer_subject_id=$1', [record.subjectId])).rows[0];
    await assert.rejects(() => owner.query(`INSERT INTO identity_review_submission(tax_filing_case_id,taxpayer_subject_id,input_revision,
      submission_revision,evidence_version_id,policy_version,submitted_by_user_id) VALUES($1,$2,1,2,$3,$4,$5)`,
    [other.caseId, other.subjectId, version.id, version.policy_version, other.actor.userId]), error => error.code === '23503');
    await assert.rejects(() => owner.query(`INSERT INTO identity_review_decision(submission_id,submission_revision,input_revision,
      tax_filing_case_id,taxpayer_subject_id,claim_id,claim_revision,reviewer_user_id,reviewer_grant_id,
      reviewer_grant_revision,reviewer_membership_revision,outcome,request_id)
      VALUES($1,1,1,$2,$3,$4,1,$5,$6,1,1,'approved',$7)`,
    [record.submitted.submission.id, record.caseId, record.subjectId, claimed.acknowledgement.claimId,
      reviewer.userId, reviewer.grantId, randomUUID()]), error => error.code === '23514');
    const flags = (await pool.query(`SELECT rolsuper,rolcreatedb,rolcreaterole,rolinherit,rolreplication,rolbypassrls
      FROM pg_roles WHERE rolname=current_user`)).rows[0];
    assert.ok(Object.values(flags).every(value => value === false));
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=current_user)')).rows[0].n, 0);
    for (const table of identityReviewTables) await assert.rejects(() => pool.query(`DELETE FROM "${table}" WHERE false`), error => error.code === '42501');
    for (const statement of [
      'CREATE TABLE forbidden_identity_table(id integer)', 'CREATE ROLE forbidden_identity_role',
      'UPDATE identity_review_input SET legal_name=legal_name WHERE false',
      'UPDATE identity_review_case_association SET kind=kind WHERE false',
      'UPDATE identity_review_submission SET input_revision=input_revision WHERE false',
      'UPDATE identity_review_decision SET outcome=outcome WHERE false',
      'UPDATE identity_review_command SET result_revision=result_revision WHERE false',
      'UPDATE identity_review_event SET action=action WHERE false',
      'UPDATE identity_review_reviewer_grant SET revoked_at=clock_timestamp() WHERE false',
      "INSERT INTO identity_review_reviewer_grant(user_id,membership_revision,granted_by_user_id) VALUES('forged',1,'forged')",
      "UPDATE identity_review_evidence_version SET safety_state='safe' WHERE false",
      "UPDATE staff_workspace_membership SET role='admin' WHERE false",
      'UPDATE "user" SET name=name WHERE false',
      'TRUNCATE identity_review_submission',
    ]) await assert.rejects(() => pool.query(statement), error => error.code === '42501');
  });

  await t.test('reviewer queue rechecks whole-case conflicts and native expiry after an observed case-lock wait', async () => {
    const record = await prepare();
    for (const condition of ['conflict', 'expiry']) {
      const viewer = await person({ admin: true, grant: true });
      if (condition === 'expiry') await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [viewer.sessionId]);
      const held = await gate('tax_filing_case', record.caseId);
      let operation;
      try {
        operation = runtime.observe(() => runtime.staffIdentityRoute.GET(request(viewer, '/api/staff/identity-review')));
        await blocked(operation, held.pid);
        if (condition === 'conflict') {
          await held.connection.query(`INSERT INTO identity_review_case_association(tax_filing_case_id,user_id,kind,recorded_by_user_id)
            VALUES($1,$2,'taxpayer',$2)`, [record.caseId, viewer.userId]);
        } else await expired(viewer);
        await held.close();
        const response = await value(operation);
        assert.equal(response.status, condition === 'conflict' ? 403 : 401);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.deepEqual(await response.json(), { code: condition === 'conflict' ? 'FORBIDDEN' : 'UNAUTHORIZED' });
      } finally { await held.close(); await operation?.done; }
    }
  });

  await t.test('reviewer queue suppresses the projected page when the native session has expired', async () => {
    const viewer = await person({ admin: true, grant: true });
    await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [viewer.sessionId]);
    let projected = false;
    const operation = runtime.observe(() => runtime.staffIdentityRoute.GET(request(viewer, '/api/staff/identity-review')),
      async (query, run) => {
        const result = await run();
        if (/left join "identity_review_claim"/i.test(query.sql)) {
          projected = true;
          await expired(viewer);
        }
        return result;
      });
    const response = await value(operation);
    assert.equal(projected, true);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { code: 'UNAUTHORIZED' });
  });

  await t.test('reviewer queue selects current pending rows and holds query count flat through 50 cases', async () => {
    const viewer = await person({ admin: true, grant: true });
    // Hide every pre-existing synthetic case from this one reviewer so the
    // queue sizes and eligibility sentinel come from this cohort alone.
    await owner.query(`INSERT INTO identity_review_case_association(tax_filing_case_id,user_id,kind,recorded_by_user_id)
      SELECT id,$1,'taxpayer',$1 FROM tax_filing_case`, [viewer.userId]);
    const records = [];
    let fullQueueStatementCount;
    for (const size of [0, 1, 25, 50]) {
      while (records.length < size) records.push(await prepare());
      const query = runtime.observe(() => runtime.staffIdentityRoute.GET(request(viewer, '/api/staff/identity-review')));
      const response = await value(query);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      const { data } = await response.json();
      assert.deepEqual(data, { viewerUserId: viewer.userId, hasMore: false,
        items: records.map(record => ({
          taxFilingCaseId: record.caseId, taxYear: 2026, taxpayerSubjectId: record.subjectId,
          submissionId: record.submitted.submission.id, inputRevision: 1, submissionRevision: 1,
          submittedAt: record.submitted.submission.submittedAt, claim: null,
        })).sort((left, right) => left.taxFilingCaseId.localeCompare(right.taxFilingCaseId)),
      });
      const caseLocks = query.queries.filter(event => /\bfor share of "tax_filing_case"/i.test(event.sql));
      // The bounded statement runs once even for an empty queue.
      assert.equal(caseLocks.length, 1);
      if (size) {
        fullQueueStatementCount ??= query.queries.length;
        assert.equal(query.queries.length, fullQueueStatementCount);
      }
    }
    const extra = await prepare();
    const allCases = [...records, extra].sort((left, right) => left.caseId.localeCompare(right.caseId));
    const last = allCases.at(-1);
    const held = await gate('tax_filing_case', last.caseId);
    try {
      const queue = await service.listIdentityReviews(viewer.headers);
      assert.equal(queue.hasMore, true);
      assert.deepEqual(queue.items.map(item => item.taxFilingCaseId), allCases.slice(0, 50).map(record => record.caseId));
    } finally { await held.close(); }
    const [mine, other, decided] = allCases;
    const mineClaim = (await claim(mine, viewer)).acknowledgement;
    const otherClaim = (await claim(other, secondReviewer)).acknowledgement;
    await approve(decided, viewer);
    const queue = await service.listIdentityReviews(viewer.headers);
    assert.equal(queue.hasMore, false);
    assert.deepEqual(queue.items[0].claim, { id: mineClaim.claimId, revision: mineClaim.revision, mine: true });
    assert.deepEqual(queue.items[1].claim, { id: otherClaim.claimId, revision: otherClaim.revision, mine: false });
    assert.ok(!queue.items.some(item => item.taxFilingCaseId === decided.caseId));
  });
});

describe('Identity review policy', async () => {
  const policy = await import('../../src/server/identity-review/policy.ts');
  const scope = {
    taxFilingCaseId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', taxYear: 2026,
    taxpayerSubjectId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', purpose: 'document_collection',
  };
  const activePolicy = {
    policyVersion: 'manual-package-v1', custodyActive: true, retentionActive: true, fileSafetyActive: true,
  };
  const evidence = {
    ...scope, id: 'evidence-v1', inputRevision: 1, artifactId: 'opaque-artifact', artifactVersion: 'opaque-version',
    policyVersion: 'manual-package-v1', custodyState: 'active', retentionState: 'active', safetyState: 'safe', revision: 1,
  };
  const submission = {
    ...scope, id: 'submission-1', inputRevision: 1, submissionRevision: 1, evidenceVersionId: evidence.id,
    policyVersion: activePolicy.policyVersion, submittedByUserId: 'native-client', submittedAt: new Date('2026-11-09T12:00:00Z'),
  };
  const approved = {
    ...scope, id: 'decision-1', submissionId: submission.id, submissionRevision: 1, inputRevision: 1,
    claimId: 'claim-1', claimRevision: 1, reviewerUserId: 'native-admin',
    reviewerGrantId: 'grant-1', reviewerGrantRevision: 2, reviewerMembershipRevision: 3,
    outcome: 'approved', attestation: { governmentPhotoIdCurrent: true, nameAndDateOfBirthMatch: true },
  };
  const current = { scope, currentInputRevision: 1, currentSubmissionRevision: 1, submission };
  const approval = { ...current, hasIdentityHold: false, decision: approved, evidence, policy: activePolicy };
  const upload = {
    scope, actorUserId: 'native-client', currentSession: true, canUpload: true,
    currentInputRevision: 1, currentSubmissionRevision: 1, policy: activePolicy, approval,
  };
  const intent = {
    ...scope, uploaderUserId: upload.actorUserId, purposeOfUpload: 'tax_document', inputRevision: 1,
    submissionRevision: 1, policyVersion: 'manual-package-v1',
  };
  function denied(value, reason) {
    assert.deepEqual(value, { allowed: false, reason });
  }

  test('all real collection is closed unless custody, retention and safety policies are active', () => {
    assert.deepEqual(policy.collectionDecision(activePolicy), { allowed: true });
    for (const field of ['custodyActive', 'retentionActive', 'fileSafetyActive']) {
      const inactive = { ...activePolicy, [field]: false };
      denied(policy.collectionDecision(inactive), 'COLLECTION_UNAVAILABLE');
      denied(policy.inputRevisionDecision({ policy: inactive, currentSession: true, canManageSubject: true,
        currentInputRevision: 0, nextInputRevision: 1, hasApprovedHistory: false, correctionRequested: false }), 'COLLECTION_UNAVAILABLE');
      denied(policy.uploadStartDecision({ ...upload, policy: inactive }, 'identity_evidence'), 'COLLECTION_UNAVAILABLE');
      denied(policy.uploadCompletionDecision({ ...upload, policy: inactive }, { ...intent, purposeOfUpload: 'identity_evidence' }), 'COLLECTION_UNAVAILABLE');
    }
    for (const version of [null, '', ' ']) denied(policy.collectionDecision({ ...activePolicy, policyVersion: version }), 'COLLECTION_UNAVAILABLE');
  });

  test('scope includes case, subject, year and purpose; no global verified account', () => {
    assert.equal(policy.sameIdentityScope(scope, { ...scope }), true);
    for (const changed of [{ taxFilingCaseId: 'another-case' }, { taxpayerSubjectId: 'spouse' }, { taxYear: 2025 },
      { taxYear: 1800 }, { taxpayerSubjectId: '' }, { purpose: 'signing' }]) {
      assert.equal(policy.sameIdentityScope(scope, { ...scope, ...changed }), false);
      denied(policy.documentCollectionDecision({ ...approval, scope: { ...scope, ...changed } }), 'SCOPE_CHANGED');
    }
  });

  test('self edits advance exactly one revision before approval; later edits need an authorized correction', () => {
    const edit = { policy: activePolicy, currentSession: true, canManageSubject: true,
      currentInputRevision: 1, nextInputRevision: 2, hasApprovedHistory: false, correctionRequested: false };
    assert.equal(policy.inputRevisionDecision(edit).allowed, true);
    denied(policy.inputRevisionDecision({ ...edit, hasApprovedHistory: true }), 'CORRECTION_REQUEST_REQUIRED');
    assert.equal(policy.inputRevisionDecision({ ...edit, hasApprovedHistory: true, correctionRequested: true }).allowed, true);
    for (const revision of [0, -1, 1, 3, 1.5, 2147483647]) denied(policy.inputRevisionDecision({ ...edit, nextInputRevision: revision }), 'INVALID_REVISION');
    denied(policy.inputRevisionDecision({ ...edit, currentSession: false }), 'ACCESS_DENIED');
    denied(policy.inputRevisionDecision({ ...edit, canManageSubject: false }), 'ACCESS_DENIED');
  });

  test('document collection consumes the exact retained approval and never upgrades pending or mismatched decisions', () => {
    assert.equal(policy.documentCollectionDecision(approval).allowed, true);
    for (const decision of [null, { ...approved, outcome: 'changes-requested' },
      { ...approved, taxpayerSubjectId: 'spouse' }, { ...approved, taxYear: 2025 },
      { ...approved, submissionId: 'older-submission' }, { ...approved, inputRevision: 2 },
      { ...approved, submissionRevision: 2 }, { ...approved, attestation: null }]) {
      denied(policy.documentCollectionDecision({ ...approval, decision }), 'IDENTITY_APPROVAL_REQUIRED');
    }
    denied(policy.documentCollectionDecision({ ...approval, evidence: { ...evidence, artifactVersion: '' } }), 'EVIDENCE_UNAVAILABLE');
  });

  test('retained approval requires both manual attestations; safe bytes cannot replace them', () => {
    for (const attestation of [null, { governmentPhotoIdCurrent: false, nameAndDateOfBirthMatch: true },
      { governmentPhotoIdCurrent: true, nameAndDateOfBirthMatch: false }]) {
      denied(policy.documentCollectionDecision({ ...approval, decision: { ...approved, attestation } }), 'IDENTITY_APPROVAL_REQUIRED');
    }
  });

  test('artifact scope, safety, retention and policy remain current even after approval', () => {
    for (const version of [null, { ...evidence, id: 'replacement-evidence' },
      { ...evidence, inputRevision: 2 }, { ...evidence, taxpayerSubjectId: 'spouse' },
      { ...evidence, taxFilingCaseId: 'another-case' }, { ...evidence, taxYear: 2025 },
      { ...evidence, safetyState: 'pending' }, { ...evidence, safetyState: 'rejected' },
      { ...evidence, retentionState: 'expired' }, { ...evidence, custodyState: 'unavailable' }]) {
      denied(policy.documentCollectionDecision({ ...approval, evidence: version }), 'EVIDENCE_UNAVAILABLE');
    }
    denied(policy.documentCollectionDecision({ ...approval, evidence: { ...evidence, policyVersion: 'old-policy' } }), 'POLICY_CHANGED');
    denied(policy.documentCollectionDecision({ ...approval, policy: { ...activePolicy, policyVersion: 'new-policy' } }), 'POLICY_CHANGED');
  });

  test('holds and superseding revisions block new collection without rewriting historical approval', () => {
    const retained = structuredClone(approved);
    denied(policy.documentCollectionDecision({ ...approval, hasIdentityHold: true }), 'IDENTITY_HOLD');
    denied(policy.documentCollectionDecision({ ...approval, currentInputRevision: 2 }), 'INPUT_CHANGED');
    denied(policy.documentCollectionDecision({ ...approval, currentSubmissionRevision: 2 }), 'SUBMISSION_CHANGED');
    assert.deepEqual(approved, retained);
  });

  test('consuming a retained accepted decision does not reauthorize its original reviewer', () => {
    // Original review authorization is checked and recorded by the locked writer.
    // This consumer checks the accepted scope/version, not the former Admin's
    // current membership or a grant that may have been revoked since that decision.
    const historical = { ...approved, reviewerUserId: 'former-admin', reviewerGrantId: 'retired-grant',
      reviewerGrantRevision: 1, reviewerMembershipRevision: 1 };
    assert.equal(policy.documentCollectionDecision({ ...approval, decision: historical }).allowed, true);
    denied(policy.documentCollectionDecision({ ...approval, decision: { ...historical, inputRevision: 2 } }), 'IDENTITY_APPROVAL_REQUIRED');
  });

  test('identity evidence is purpose-limited before approval; tax documents require current approval', () => {
    assert.equal(policy.uploadStartDecision({ ...upload, approval: null, currentSubmissionRevision: 0 }, 'identity_evidence').allowed, true);
    denied(policy.uploadStartDecision({ ...upload, approval: null }, 'tax_document'), 'IDENTITY_APPROVAL_REQUIRED');
    assert.equal(policy.uploadStartDecision(upload, 'tax_document').allowed, true);
    denied(policy.uploadStartDecision({ ...upload, approval: { ...approval, hasIdentityHold: true } }, 'tax_document'), 'IDENTITY_HOLD');
    denied(policy.uploadStartDecision({ ...upload, currentInputRevision: 2 }, 'tax_document'), 'UPLOAD_BINDING_CHANGED');
    denied(policy.uploadStartDecision({ ...upload, canUpload: false }, 'identity_evidence'), 'ACCESS_DENIED');
    denied(policy.uploadStartDecision(upload, 'signing'), 'IDENTITY_APPROVAL_REQUIRED');
  });

  test('completion rechecks the stored intent against account, scope, input, submission, policy and current session', () => {
    assert.equal(policy.uploadCompletionDecision(upload, intent).allowed, true);
    for (const changed of [{ uploaderUserId: 'another-client' }, { taxFilingCaseId: 'other-case' },
      { taxpayerSubjectId: 'spouse' }, { taxYear: 2025 }, { inputRevision: 2 }, { submissionRevision: 2 }]) {
      denied(policy.uploadCompletionDecision(upload, { ...intent, ...changed }), 'UPLOAD_BINDING_CHANGED');
    }
    denied(policy.uploadCompletionDecision({ ...upload, currentSession: false }, intent), 'ACCESS_DENIED');
    denied(policy.uploadCompletionDecision({ ...upload, canUpload: false }, intent), 'ACCESS_DENIED');
    denied(policy.uploadCompletionDecision({ ...upload, currentInputRevision: 2 }, intent), 'UPLOAD_BINDING_CHANGED');
    denied(policy.uploadCompletionDecision({ ...upload, approval: { ...approval, hasIdentityHold: true } }, intent), 'IDENTITY_HOLD');
    denied(policy.uploadCompletionDecision(upload, { ...intent, policyVersion: 'old-policy' }), 'POLICY_CHANGED');
    denied(policy.uploadCompletionDecision({ ...upload, approval: null }, intent), 'IDENTITY_APPROVAL_REQUIRED');
    assert.equal(policy.uploadCompletionDecision({ ...upload, approval: null }, { ...intent, purposeOfUpload: 'identity_evidence' }).allowed, true);
  });
});
