import 'server-only';

import { createHash, createHmac, generateKeySync, timingSafeEqual } from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { identityPracticeSigningAction as action, identityPracticeCompletedCopy as completed } from '../../database/identity-practice-signatures';
import { identityPracticeSignerGrant as grant } from '../../database/identity-practice-authorizations';
import { identityPracticeVerificationEvent as event } from '../../database/identity-practice-verification';
import { identityReviewSubject as subject } from '../../database/identity-review';
import { reviewedReturnArtifact as artifact } from '../../database/tax-filing-case-reviewed-return';
import { taxFilingCaseClientAccess as access } from '../../database/tax-filing-cases';
import { practiceAuthorizationExpectedKey, practicePageQuestionLimit,
  type PracticeAuthorizationExpected } from '../../features/client-identity/practice-authorization-contracts';
import { readApprovedReturnInTransaction, readPracticeReviewedReturnCopy, withPracticeOfficerReturn,
  type ReviewedReturnPolicy, type ReviewedReturnPracticeArtifactReader } from '../tax-filing-cases/reviewed-return';
import { getLocalReviewedReturnRuntime } from '../tax-filing-cases/reviewed-return-handler';
import { isLocalPreparationPilotEnabled } from '../tax-filing-cases/preparation-pilot';
import { accessDenied, changed, type TaxFilingCaseTransaction as Tx } from '../tax-filing-cases/transactions';
import { createPracticeReviewedReturnReader } from './practice-reviewed-return';
import { createPracticeAuthorizationService, parsePracticeAuthorizationExpected } from './practice-authorization';
import { localPracticeVerification } from './form-8879-verification';
import { createPracticeCopy, readPracticeCopy, renderPracticePage, renderPracticePreview } from './practice-signed-copy';
import { fail, fields, id, revision, text } from './errors';

type Role = typeof action.$inferSelect.role;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const invalid = (): never => fail('INVALID_REQUEST', 'BAD_REQUEST');
function digest(value: unknown) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) return invalid();
  return value;
}

// The fixture alone supplies the three people who may act and retrieve
// this exact package. No membership, link or practice receipt adds a person.
function localProfile() {
  if (!isLocalPreparationPilotEnabled() || process.env.NEXT_PUBLIC_JAMBO_LOCAL_SIGNING !== 'fictional'
    || !process.env.JAMBO_LOCAL_PRACTICE_ADULTS || process.env.JAMBO_LOCAL_PRACTICE_FILING_ENABLED === 'true') accessDenied();
  const data = fields(JSON.parse(process.env.JAMBO_LOCAL_PRACTICE_SIGNING ?? '{}'), [
    'taxFilingCaseId', 'returnVersionId', 'reviewRevision', 'approvalEventId', 'preparedPackageId',
    'primaryUserId', 'spouseUserId', 'eroUserId', 'eroMembershipRevision', 'formTemplateSha256', 'auditTemplateSha256',
  ]);
  const users = { primary: text(data.primaryUserId), spouse: text(data.spouseUserId), ero: text(data.eroUserId) };
  if (new Set(Object.values(users)).size !== 3) accessDenied();
  return { users, eroMembershipRevision: revision(data.eroMembershipRevision),
    taxFilingCaseId: id(data.taxFilingCaseId), returnVersionId: id(data.returnVersionId),
    reviewRevision: revision(data.reviewRevision), approvalEventId: id(data.approvalEventId),
    preparedPackageId: id(data.preparedPackageId), formTemplateSha256: digest(data.formTemplateSha256),
    auditTemplateSha256: digest(data.auditTemplateSha256) };
}
type Profile = ReturnType<typeof localProfile>;

// Receipts only connect consecutive page requests in this private process.
// A restart requires opening page one again. No receipt authorizes access.
const pageReceiptKey = generateKeySync('hmac', { length: 256 });
function receiptBytes(value: unknown) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) changed();
  return Buffer.from(value, 'hex');
}

function parsePage(request: Record<string, unknown>) {
  const { page, previous, count, displayed } = request;
  if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > 20) return invalid();
  if (Object.hasOwn(request, 'question')) {
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < page || count > 20) return invalid();
    const receipt = receiptBytes(request.receipt);
    // Returning without sending still checks the current page and access.
    if (request.question === null) return { kind: 'question', page, count, receipt, question: null } as const;
    const { locale, clientRequestId, body } = fields(request.question, ['locale', 'clientRequestId', 'body']);
    if ((locale !== 'en' && locale !== 'sw') || typeof body !== 'string' || body.length > practicePageQuestionLimit) return invalid();
    return { kind: 'question', page, count, receipt, question: {
      locale, clientRequestId: id(clientRequestId), body: text(body, practicePageQuestionLimit * 3),
    } } as const;
  }
  if (Object.hasOwn(request, 'displayed')) {
    if (count !== page) changed();
    return { kind: 'displayed', page, receipt: receiptBytes(displayed) } as const;
  }
  if (page === 1 && previous !== null) changed();
  return { kind: 'page', page, previous: page === 1 ? null : receiptBytes(previous) } as const;
}

function parseRequest(input: unknown, profile: Profile, accept: string | null) {
  const op = (input as { operation?: unknown } | null)?.operation;
  const original = op === 'return' || op === 'form';
  if (!original && op !== 'read' && op !== 'sign' && op !== 'pdf' && op !== 'audit') return invalid();
  const pages = original && accept === 'application/json';
  const pageFields = !pages ? [] : Object.hasOwn(input as object, 'question')
    ? ['page', 'count', 'receipt', 'question'] : Object.hasOwn(input as object, 'displayed')
    ? ['page', 'count', 'displayed'] : ['page', 'previous'];
  const request = fields(input, ['entry', 'operation', ...(op === 'sign' ? ['accepted', 'requestId', 'bindingHash']
    : original ? ['artifactVersionId', 'bindingHash', ...pageFields] : op === 'read' ? [] : ['copyId'])]);
  const entry = fields(request.entry, ['taxFilingCaseId', 'returnVersionId', 'reviewRevision', 'expectedViewer']);
  const account = fields(entry.expectedViewer, ['userId', 'sessionId']);
  const viewer = { userId: text(account.userId), sessionId: text(account.sessionId) };
  const role = (['primary', 'spouse', 'ero'] as const).find(key => profile.users[key] === viewer.userId);
  if (!role || profile.taxFilingCaseId !== entry.taxFilingCaseId) accessDenied();
  if (profile.returnVersionId !== entry.returnVersionId || profile.reviewRevision !== entry.reviewRevision) changed();
  if (op === 'sign' && request.accepted !== true) return invalid();
  return { operation: op, role, viewer, copyId: op === 'pdf' || op === 'audit' ? id(request.copyId) : null,
    original: original ? { artifactVersionId: id(request.artifactVersionId), bindingHash: digest(request.bindingHash),
      pageRequest: pages ? parsePage(request) : null } : null,
    sign: op === 'sign' ? { requestId: id(request.requestId), bindingHash: digest(request.bindingHash) } : null } as const;
}

// The enclosing native guard already holds the Case lock. Resolve both
// subjects again so no consent follows a revised grant or a changed return.
async function currentPackage(tx: Tx, profile: Profile, policy: ReviewedReturnPolicy) {
  const { taxFilingCaseId, returnVersionId, reviewRevision, approvalEventId, preparedPackageId, users } = profile;
  const { record, currentSourcePredicate } = await readApprovedReturnInTransaction(tx,
    { taxFilingCaseId, returnVersionId, reviewRevision }, policy);
  const { returnCopy, form8879, source, returnRevision } = record.version;
  if (!returnCopy || !form8879 || record.approval?.eventId !== approvalEventId || record.taxYear !== 2026) changed();
  const files = await tx.select({ kind: artifact.kind }).from(artifact).where(and(eq(artifact.caseId, taxFilingCaseId),
    eq(artifact.preparedPackageId, preparedPackageId), eq(artifact.sourceSubmissionId, source.sourceSubmissionId),
    inArray(artifact.artifactVersionId, [returnCopy.artifactVersionId, form8879.artifactVersionId])));
  if (files.length !== 2) changed();
  const members = await tx.select({ permission: grant, subjectRevision: subject.revision, accessRevision: access.revision })
    .from(grant).innerJoin(subject, and(eq(subject.id, grant.taxpayerSubjectId),
      eq(subject.taxFilingCaseId, grant.taxFilingCaseId), eq(subject.taxpayerUserId, grant.actorUserId),
      eq(subject.currentInputRevision, grant.identityInputRevision)))
    .innerJoin(access, and(eq(access.taxFilingCaseId, grant.taxFilingCaseId), eq(access.userId, grant.actorUserId),
      isNull(access.revokedAt))).where(and(eq(grant.taxFilingCaseId, taxFilingCaseId), eq(grant.returnVersionId, returnVersionId),
      eq(grant.authorizationDocumentVersionId, form8879.artifactVersionId), eq(grant.jurisdiction, 'federal'),
      eq(grant.identityInputRevision, 1), isNull(grant.revokedAt), sql`${grant.grantedAt} <= clock_timestamp()`,
      inArray(grant.actorUserId, [users.primary, users.spouse]))).limit(3);
  if (members.length !== 2) accessDenied();
  function adult(userId: string) {
    const member = members.find(row => row.permission.actorUserId === userId);
    if (!member) accessDenied();
    const { permission, subjectRevision, accessRevision } = member;
    const expected = parsePracticeAuthorizationExpected({ taxFilingCaseId, taxYear: record.taxYear, returnVersionId,
      reviewRevision, returnRevision, approvalEventId, source, returnCopy, form8879, taxpayerSubjectId: permission.taxpayerSubjectId,
      signerGrantId: permission.id, signerGrantRevision: permission.revision, identityInputRevision: permission.identityInputRevision,
      identitySubjectRevision: subjectRevision, jurisdiction: permission.jurisdiction });
    return { expected, accessRevision };
  }
  const adults = { primary: adult(users.primary), spouse: adult(users.spouse) };
  const bindingHash = sha(JSON.stringify(['fictional-joint-v1', profile, adults]));
  if ((await tx.execute(sql`SELECT ${currentSourcePredicate} AS admitted`)).rows[0]?.admitted !== true) accessDenied();
  return { adults, keys: { taxFilingCaseId, returnVersionId, reviewRevision, approvalEventId, preparedPackageId,
    returnCopyVersionId: returnCopy.artifactVersionId, formVersionId: form8879.artifactVersionId, bindingHash } };
}

type Packet = Awaited<ReturnType<typeof currentPackage>>;
function verificationScope(expected: PracticeAuthorizationExpected, userId: string, sessionHash: string) {
  return and(eq(event.method, 'fictional-v1'), eq(event.actorUserId, userId),
    eq(event.sessionHash, sessionHash), eq(event.signerGrantId, expected.signerGrantId),
    eq(event.signerGrantRevision, expected.signerGrantRevision), eq(event.identityInputRevision, expected.identityInputRevision),
    eq(event.taxpayerSubjectId, expected.taxpayerSubjectId), eq(event.taxFilingCaseId, expected.taxFilingCaseId),
    eq(event.returnVersionId, expected.returnVersionId), eq(event.approvalEventId, expected.approvalEventId),
    eq(event.reviewRevision, expected.reviewRevision), eq(event.formVersionId, expected.form8879.artifactVersionId),
    eq(event.returnCopyVersionId, expected.returnCopy.artifactVersionId), eq(event.returnCopySha256, expected.returnCopy.sha256),
    eq(event.formSha256, expected.form8879.sha256));
}

async function history(tx: Tx, profile: Profile, packet: Packet) {
  const { adults, keys } = packet;
  const rows = await tx.select().from(action).where(eq(action.bindingHash, keys.bindingHash)).orderBy(asc(action.createdAt));
  for (const row of rows) {
    if (row.actorUserId !== profile.users[row.role]) accessDenied();
    if (row.role === 'ero') continue;
    const { expected } = adults[row.role];
    if (row.signerGrantId !== expected.signerGrantId || row.taxpayerSubjectId !== expected.taxpayerSubjectId
      || !row.verificationEventId) accessDenied();
    const [proof] = await tx.select({ id: event.id }).from(event).where(and(eq(event.id, row.verificationEventId),
      eq(event.kind, 'passed'), verificationScope(expected, row.actorUserId, row.sessionHash)));
    if (!proof) accessDenied();
  }
  const find = (role: Role) => rows.find(row => row.role === role);
  const [copy] = await tx.select().from(completed).where(eq(completed.bindingHash, keys.bindingHash));
  const primary = find('primary'), spouse = find('spouse'), officer = find('ero');
  if (Boolean(copy) !== Boolean(officer) || (copy && (!primary || !spouse || rows.at(-1)?.role !== 'ero'
    || copy.primaryActionId !== primary.id || copy.spouseActionId !== spouse.id || copy.eroActionId !== officer?.id))) accessDenied();
  return { rows, primary, spouse, officer, copy, find };
}

export async function localPracticeSigning(headers: Headers, input: unknown, signal: AbortSignal) {
  const profile = localProfile();
  const accept = headers.get('accept');
  const { operation, role, viewer, copyId, sign, original } = parseRequest(input, profile, accept);
  const { taxFilingCaseId, returnVersionId, reviewRevision, approvalEventId } = profile;
  const runtime = await getLocalReviewedReturnRuntime();
  if (!runtime || runtime.policy.deployment || runtime.policy.filingPracticeEnabled) accessDenied();
  const { policy } = runtime;
  const selection = { taxFilingCaseId, returnVersionId, reviewRevision };
  const guard = createPracticeAuthorizationService(createPracticeReviewedReturnReader(policy));
  const quiz = localPracticeVerification();
  const preview = accept === 'image/png';

  if (operation === 'return' || operation === 'form') {
    if (!original || role === 'ero') accessDenied();
    const { artifactVersionId, pageRequest } = original;
    if (!pageRequest && !preview && accept !== 'application/pdf') return invalid();
    // The package hash includes both adults' exact grants and both file
    // hashes. Include the server-counted total so page one cannot be passed
    // off as the end of a longer document.
    const receipt = (page: number, count: number) => createHmac('sha256', pageReceiptKey).update(JSON.stringify([
      'fictional-page-v1', role, viewer.userId, viewer.sessionId, original.bindingHash, operation, artifactVersionId, page, count,
    ])).digest();
    if (pageRequest?.kind === 'question') {
      const { page, count, question } = pageRequest;
      if (!timingSafeEqual(pageRequest.receipt, receipt(page, count))) changed();
      // A question never marks a page read or authorizes a correction. Keep
      // the message, retry lookup and audit in the signer's locked transaction.
      const { appendReviewedPageQuestion } = await import('../tax-filing-cases/conversations');
      return guard.withOwnPracticeAuthorizationArtifact(headers, selection, async (tx, expected, native, context) => {
        if (native.userId !== viewer.userId || native.sessionId !== viewer.sessionId) accessDenied();
        const { keys, adults } = await currentPackage(tx, profile, policy);
        const adult = adults[role];
        if (practiceAuthorizationExpectedKey(expected) !== practiceAuthorizationExpectedKey(adult.expected)) accessDenied();
        if (keys.bindingHash !== original.bindingHash
          || artifactVersionId !== (operation === 'return' ? keys.returnCopyVersionId : keys.formVersionId)) changed();
        signal.throwIfAborted();
        if (question) {
          await appendReviewedPageQuestion(context, { ...selection, ...question, expected, membershipRevision: adult.accessRevision,
            taxYear: expected.taxYear, artifactVersionId, form: operation === 'return' ? 'return' : 'form-8879', page });
          if ((await currentPackage(tx, profile, policy)).keys.bindingHash !== original.bindingHash) changed();
          signal.throwIfAborted();
        }
        return { data: { questionSaved: question !== null } };
      }, question !== null);
    }
    // Run the same signer and packet checks on both sides of private storage
    // and rendering. Downloads and previews alone never record delivery.
    const readOriginal: ReviewedReturnPracticeArtifactReader = (request, binding, read, recordDelivery) =>
      guard.withOwnPracticeAuthorizationArtifact(request, binding, async (tx, expected, native) => {
        if (native.userId !== viewer.userId || native.sessionId !== viewer.sessionId) accessDenied();
        const { keys, adults } = await currentPackage(tx, profile, policy);
        if (practiceAuthorizationExpectedKey(expected) !== practiceAuthorizationExpectedKey(adults[role].expected)) accessDenied();
        if (keys.bindingHash !== original.bindingHash
          || artifactVersionId !== (operation === 'return' ? keys.returnCopyVersionId : keys.formVersionId)) changed();
        return read(tx, expected, native);
      }, recordDelivery);
    const file = { ...selection, artifactVersionId };
    if (pageRequest?.kind === 'displayed') {
      const { page } = pageRequest;
      const { bytes } = await readPracticeReviewedReturnCopy(headers, file, readOriginal, runtime.custody, signal, undefined,
        async (tx, native, expected) => {
          if (!timingSafeEqual(pageRequest.receipt, receipt(page, page))) changed();
          await quiz.opened(tx, native, expected, artifactVersionId);
          // Check that the delivery was recorded, including on an exact retry.
          const [saved] = await tx.select({ id: event.id }).from(event).where(and(
            verificationScope(expected, native.userId, sha(native.sessionId)),
            eq(event.kind, operation === 'return' ? 'return-delivered' : 'form-delivered'))).limit(1);
          if (!saved) changed();
        });
      bytes.fill(0);
      return { data: { delivered: true } };
    }
    if (pageRequest) {
      const { page, previous } = pageRequest;
      const details = { page, count: 0, text: '' };
      const { bytes } = await readPracticeReviewedReturnCopy(headers, file, readOriginal, runtime.custody, signal, undefined,
        undefined, async pdf => {
          const rendered = await renderPracticePage(pdf, signal, page, count => {
            if (page > count || (previous && !timingSafeEqual(previous, receipt(page - 1, count)))) changed();
          });
          details.count = rendered.count;
          details.text = rendered.text;
          return rendered.png;
        });
      try {
        return { data: { ...details, png: bytes.toString('base64'), receipt: receipt(page, details.count).toString('hex') } };
      } finally { bytes.fill(0); }
    }
    const { bytes } = await readPracticeReviewedReturnCopy(headers, file, readOriginal, runtime.custody, signal, undefined,
      undefined, preview ? pdf => renderPracticePreview(pdf, signal) : undefined);
    return { bytes, operation, preview };
  }

  async function inspect(tx: Tx, expected?: PracticeAuthorizationExpected) {
    signal.throwIfAborted();
    const packet = await currentPackage(tx, profile, policy);
    const { keys, adults } = packet;
    if (role !== 'ero' && (!expected
      || practiceAuthorizationExpectedKey(expected) !== practiceAuthorizationExpectedKey(adults[role].expected))) accessDenied();
    if (sign && sign.bindingHash !== keys.bindingHash) changed();
    let state = await history(tx, profile, packet);
    const previous = state.find(role);
    const proof = !previous && expected ? await quiz.currentPass(tx, viewer, expected) : undefined;
    const ready = role === 'ero' ? Boolean(state.primary && state.spouse) : Boolean(proof);
    if (sign && previous && previous.requestId !== sign.requestId) changed();
    if (sign && !previous) {
      if (!ready || state.copy) changed();
      const [reused] = await tx.select({ id: action.id }).from(action)
        .where(and(eq(action.actorUserId, viewer.userId), eq(action.requestId, sign.requestId))).limit(1);
      if (reused) fail('REQUEST_KEY_REUSED', 'CONFLICT');
      const [saved] = await tx.insert(action).values({ ...keys, role, requestId: sign.requestId,
        actorUserId: viewer.userId, sessionHash: sha(viewer.sessionId), verificationEventId: proof ?? null,
        signerGrantId: expected?.signerGrantId ?? null, taxpayerSubjectId: expected?.taxpayerSubjectId ?? null }).returning();
      if (role === 'ero') {
        if (!state.primary || !state.spouse) changed();
        const files = await createPracticeCopy(profile, state.primary, state.spouse, saved);
        await tx.insert(completed).values({ ...keys, ...files });
      } else if (!expected || !proof || proof !== await quiz.currentPass(tx, viewer, expected)) changed();
      if ((await currentPackage(tx, profile, policy)).keys.bindingHash !== keys.bindingHash) changed();
      state = await history(tx, profile, packet);
    }
    if (copyId && state.copy?.id !== copyId) accessDenied();
    signal.throwIfAborted();
    const signed = Boolean(state.find(role));
    return { copy: state.copy, status: { role, bindingHash: keys.bindingHash, canSign: ready && !signed, signed,
      copyId: state.copy?.id ?? null, actions: state.rows.map(row => ({ role: row.role, at: row.createdAt.toISOString() })) } };
  }

  function admitted() {
    if (role === 'ero') return withPracticeOfficerReturn(headers, { ...selection, approvalEventId,
      expectedViewerUserId: profile.users.ero, expectedViewerSessionId: viewer.sessionId,
      membershipRevision: profile.eroMembershipRevision }, policy, Boolean(sign), tx => inspect(tx));
    return guard.withOwnPracticeAuthorizationArtifact(headers, selection, (tx, expected, native) => {
      if (native.userId !== viewer.userId || native.sessionId !== viewer.sessionId) accessDenied();
      return inspect(tx, expected);
    }, Boolean(sign));
  }
  const first = await admitted();
  if (operation === 'sign' || operation === 'read') return { data: first.status };
  if (!first.copy || !first.status.signed) accessDenied();
  const bytes = await readPracticeCopy(first.copy, operation, preview, signal);
  try {
    const second = await admitted();
    if (JSON.stringify(second.copy) !== JSON.stringify(first.copy) || !second.status.signed) accessDenied();
    signal.throwIfAborted();
    return { bytes, operation, preview };
  } catch (error) { bytes.fill(0); throw error; }
}
