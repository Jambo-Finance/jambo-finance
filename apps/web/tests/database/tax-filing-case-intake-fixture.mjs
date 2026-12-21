import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFile, fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, copyFile, lstat, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createFixture } from './fixture.mjs';
import { copyIntakeMigrationPrefix } from './migration-prefix.mjs';
import { createRuntime } from './runtime.mjs';
import { createClientCaseConversationRuntime } from './client-case-conversation-runtime.mjs';
import { captureReplacementNeededBrowserMail, captureReviewReadyBrowserMail, loadCaseNotificationEngine,
  prepareDocumentRequestBrowserMail, prepareReplacementNeededBrowserMail, prepareReviewReadyBrowserMail } from './case-notification-runtime.mjs';
import { buildPgBossQueueGrantStatements } from '../../scripts/general-support-mail-permissions.mjs';
import { buildFinanceRegistrarGrantStatements, buildNeonDocumentGrantStatements, buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const appRequire = createRequire(path.join(app, 'package.json'));
const ts = appRequire('typescript');
const { generateDrizzleJson, generateMigration } = appRequire('drizzle-kit/api');
const { drizzle } = appRequire('drizzle-orm/node-postgres');
const { migrate } = appRequire('drizzle-orm/node-postgres/migrator');
const { readMigrationFiles } = appRequire('drizzle-orm/migrator');
const { Pool } = appRequire('pg');
const { sql } = appRequire('drizzle-orm');
const migrationsFolder = path.join(app, 'migrations');
const file = name => path.join(app, 'src', `${name}.ts`);
const originalExportOperations = ['readOriginalExportOptions', 'exportOriginal'];
const originalExportAudiences = ['staff', 'adminWithoutGrant', 'founder'];
const originalExportPurpose = 'fictional-preparation';
const schemaNames = ['authentication', 'session-references', 'sign-in-policy', 'staff-access',
  'tax-filing-cases', 'tax-filing-case-messages', 'audit-events', 'staff-workspace', 'tax-filing-case-intake'];

// Keep BEGIN, row locks and every write on one connection, even with concurrent readers.
async function fixtureTransaction(pool, work) {
  const connection = await pool.connect();
  try {
    await connection.query('BEGIN');
    const result = await work(connection);
    await connection.query('COMMIT');
    return result;
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  } finally {
    connection.release();
  }
}

function withLockedCase(owner, caseId, work) {
  return fixtureTransaction(owner, async connection => {
    await connection.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [caseId]);
    return work(connection);
  });
}

function additionalDocumentGrants(role, options) {
  const existing = new Set(buildNeonDocumentGrantStatements(role, 'web'));
  return buildNeonDocumentGrantStatements(role, 'web', options).filter(statement => !existing.has(statement));
}

async function assertDisposableCaseOwner(owner) {
  assert.match(owner.options.host, /^\/(?:private\/)?tmp\/tax-filing-case-schema-[a-zA-Z0-9]+$/);
  assert.equal(owner.options.user, 'tax_filing_case_schema_fixture');
  assert.equal((await owner.query('SELECT inet_server_addr() AS address')).rows[0].address, null);
}

export async function installFixtureFeeTables(owner, webRole, office) {
  await assertDisposableCaseOwner(owner);
  const files = ['0043_tax_filing_case_preparation_fees.sql'];
  if (office) files.push('0046_tax_filing_case_preparation_fee_evidence.sql');
  for (const name of files) await owner.query(await readFile(path.join(migrationsFolder, name), 'utf8'));
  const options = { preparationFees: true, ...(office ? { preparationFeeEvidence: true } : {}) };
  for (const grant of additionalDocumentGrants(webRole, options)) await owner.query(grant);
}

export async function openFixtureFeeRegistrar(owner) {
  await assertDisposableCaseOwner(owner);
  const role = 'fixture_preparation_fee_registrar';
  await owner.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  for (const statement of buildFinanceRegistrarGrantStatements(role)) await owner.query(statement);
  return new Pool({ ...owner.options, user: role, max: 1, application_name: 'preparation_fee_registrar_fixture' });
}

export async function grantFixtureFeeAccess(tx, caseId, id, userId, scope, grantorId) {
  assert.notEqual(userId, grantorId);
  await tx.execute(sql`INSERT INTO tax_filing_case_preparation_fee_grant
    (id,case_id,user_id,membership_revision,scope,granted_by_user_id,granted_at,expires_at)
    VALUES(${id},${caseId},${userId},1,${scope},${grantorId},clock_timestamp(),clock_timestamp()+interval '1 hour')`);
}

export async function installPreparationQuoteFixture(owner, webRole, { routes }) {
  await assertDisposableCaseOwner(owner);
  if (routes) {
    for (const migration of ['0039_tax_filing_case_file_requests', '0040_tax_filing_case_file_request_instruction']) {
      await owner.query(await readFile(path.join(migrationsFolder, `${migration}.sql`), 'utf8'));
    }
    for (const statement of additionalDocumentGrants(webRole, { fileRequests: true })) await owner.query(statement);
  }
  const ddl = await readFile(path.join(migrationsFolder, '0049_tax_filing_preparation_quote_history.sql'), 'utf8');
  for (const statement of ddl.split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean)) {
    const existing = /^CREATE UNIQUE INDEX "(guided_intake_handoff_case_id_uq|preparation_action_receipt_uq)" /u.exec(statement);
    if (existing && (await owner.query('SELECT to_regclass($1) AS name', [existing[1]])).rows[0].name) continue;
    await owner.query(statement);
  }
  await owner.query(await readFile(path.join(migrationsFolder, '0052_tax_filing_founder_offer.sql'), 'utf8'));
  for (const statement of additionalDocumentGrants(webRole, { preparationQuotes: true })) {
    if (statement.includes('"tax_filing_preparation_quote_event"')) await owner.query(statement);
  }
}

export function preparationQuoteFixtureTerms() {
  const termsText = 'Fictional fee terms for the exact saved return preparation scope.';
  return { termsId: randomUUID(), termsText, termsSha256: createHash('sha256').update(termsText).digest('hex') };
}

export function releaseStorageFixture({ objects = new Map(), role = 'FictionalIntake', roleId = 'AROAFICTIONALINTAKE01' } = {}) {
  const account = '111122223333';
  const profile = { bucket: 'fictional-intake-release', expectedBucketOwner: account, region: 'us-east-2',
    kmsKeyArn: `arn:aws:kms:us-east-2:${account}:key/11111111-2222-4333-8444-555555555555`,
    keyPrefix: 'intake/quarantine/', workloadRoleArn: `arn:aws:iam::${account}:role/${role}`,
    workloadRoleId: roleId };
  const credentials = { accessKeyId: 'fixture-access-key', secretAccessKey: 'fixture-secret', sessionToken: 'fixture-session',
    expiration: new Date(Date.now() + 3_600_000) };
  const access = { credentials, identity: { Account: account, Arn: `arn:aws:sts::${account}:assumed-role/${role}/browser`,
    UserId: `${roleId}:browser` }, credentialsError: null, identityError: null, requestError: null, interruptBody: false };
  const calls = { identities: [], commands: [], openedStreams: 0, closedStreams: 0, destroyedStreams: 0 };
  const encryption = { ServerSideEncryption: 'aws:kms', SSEKMSKeyId: profile.kmsKeyArn, BucketKeyEnabled: true };
  const sdk = {
    async credentials() {
      if (access.credentialsError) throw access.credentialsError;
      return credentials;
    },
    async identify(region, selected, signal) {
      signal.throwIfAborted();
      assert.equal(region, profile.region);
      assert.deepEqual(selected, credentials);
      calls.identities.push(selected);
      if (access.identityError) throw access.identityError;
      return { ...access.identity };
    },
    createClient(region, checkedCredentials) {
      assert.equal(region, profile.region);
      return { async send(command, { abortSignal }) {
        abortSignal.throwIfAborted();
        assert.deepEqual(await checkedCredentials(), credentials);
        calls.commands.push(command);
        if (access.requestError) throw access.requestError;
        const input = command.input;
        assert.equal(input.Bucket, profile.bucket);
        assert.equal(input.ExpectedBucketOwner, account);
        const operation = command.constructor.name;
        const key = operation === 'ListObjectVersionsCommand' ? input.Prefix : input.Key;
        assert.match(key, /^intake\/quarantine\/(?:original\/[0-9a-f-]{36}|derivative\/[0-9a-f]{64})$/);
        const saved = objects.get(key);
        if (operation === 'ListObjectVersionsCommand') {
          assert.equal(input.MaxKeys, 2);
          return { IsTruncated: false, Versions: saved ? [{ Key: key, VersionId: saved.versionId, Size: saved.bytes.length }] : [] };
        }
        if (operation === 'PutObjectCommand') {
          assert.equal(input.IfNoneMatch, '*');
          assert.equal(input.ServerSideEncryption, encryption.ServerSideEncryption);
          assert.equal(input.SSEKMSKeyId, encryption.SSEKMSKeyId);
          assert.equal(input.BucketKeyEnabled, true);
          assert.equal(input.ChecksumSHA256, createHash('sha256').update(input.Body).digest('base64'));
          assert.ok(!saved, 'The fictional storage key must never be overwritten.');
          const versionId = randomUUID(), bytes = Buffer.from(input.Body);
          objects.set(key, { versionId, bytes, contentType: input.ContentType, metadata: input.Metadata });
          return { ...encryption, VersionId: versionId, ChecksumSHA256: input.ChecksumSHA256 };
        }
        assert.equal(operation, 'GetObjectCommand');
        assert.ok(saved);
        assert.equal(input.VersionId, saved.versionId);
        const body = (async function* () {
          calls.openedStreams++;
          try {
            if (access.interruptBody) {
              yield saved.bytes.subarray(0, Math.floor(saved.bytes.length / 2));
              throw Object.assign(new Error('Fictional interrupted read.'), { name: 'AbortError' });
            }
            yield saved.bytes;
          } finally { calls.closedStreams++; }
        })();
        body.destroy = () => { calls.destroyedStreams++; };
        return { ...encryption, VersionId: saved.versionId, ContentType: saved.contentType,
          ContentLength: saved.bytes.length, Metadata: saved.metadata, Body: body };
      } };
    },
  };
  return { profile, sdk, objects, access, calls,
    close() { for (const stored of objects.values()) stored.bytes.fill(0); objects.clear(); } };
}

export function fictionalFixturePdf(lines, { attachAntivirusTest = false, additionalPages = [] } = {}) {
  assert.ok(additionalPages.length < 20 && (!attachAntivirusTest || !additionalPages.length));
  return fixturePdfFromStream(fictionalPageStream(lines), attachAntivirusTest, '', additionalPages.map(fictionalPageStream));
}

function fictionalPageStream(lines) {
  assert.ok(Array.isArray(lines) && lines.length > 0 && lines.length <= 20);
  const escaped = lines.map(line => {
    assert.ok(typeof line === 'string' && /^[ -~]{1,78}$/.test(line));
    return line.replace(/[\\()]/g, '\\$&');
  });
  const stream = 'BT /F1 12 Tf 48 744 Td ' + escaped.map((line, index) => (index ? '0 -26 Td ' : '') + '(' + line + ') Tj').join('\n') + ' ET\n';
  return stream;
}

export function fixturePdfFromStream(stream, attachAntivirusTest = false, streamSuffix = '', extraStreams = []) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + streamSuffix + 'endstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  if (extraStreams.length) {
    const kids = ['3 0 R'];
    for (const extra of extraStreams) {
      const id = objects.length + 1;
      kids.push(id + ' 0 R');
      objects.push(objects[2].replace('/Contents 4 0 R', '/Contents ' + (id + 1) + ' 0 R'),
        '<< /Length ' + Buffer.byteLength(extra) + ' >>\nstream\n' + extra + 'endstream');
    }
    objects[1] = '<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + kids.length + ' >>';
  }
  if (attachAntivirusTest) {
    const eicar = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
    objects[0] = '<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles << /Names [(eicar.com) 6 0 R] >> >> >>';
    objects.push('<< /Type /Filespec /F (eicar.com) /EF << /F 7 0 R >> >>',
      `<< /Type /EmbeddedFile /Length ${Buffer.byteLength(eicar)} >>\nstream\n${eicar}\nendstream`);
  }
  let pdf = '%PDF-1.4\n'; const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(pdf)); pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n'; });
  const xref = Buffer.byteLength(pdf);
  pdf += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
  for (const offset of offsets.slice(1)) pdf += String(offset).padStart(10, '0') + ' 00000 n \n';
  return Buffer.from(pdf + 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');
}

function restoredStaffW2(source, expectedSha256) {
  const content = ['BT', '/F1 12 Tf', '50 740 Td', ...['SAMPLE RECORD - NOT FOR FILING', 'Fictional 2026 Form W-2',
    'SYNTHETIC ONLY', `Source ${source.id}`, 'No actual taxpayer data.'].flatMap(line => [`(${line}) Tj`, '0 -22 Td']), 'ET'].join('\n');
  const pdf = fixturePdfFromStream(content, false, '\n');
  assert.equal(pdf.length, 779);
  assert.equal(createHash('sha256').update(pdf).digest('hex'), expectedSha256);
  return pdf;
}

async function restoreJointW2Inventory(root, joint, storage) {
  const { validateDocumentSubmission } = await import('../../src/server/tax-filing-cases/intake-file-records.mjs');
  const { caseId, client, uploadRequestId, fileReceipt: file } = joint;
  const { receipt, source, kind, formNumber, part, contentType } = file;
  const pdf = restoredStaffW2(source, receipt.sha256);
  const { input } = validateDocumentSubmission({ requestId: uploadRequestId, caseId, userId: client.userId,
    sessionId: client.sessionId, fileData: pdf.toString('base64'), sizeBytes: pdf.length, sha256: receipt.sha256, contentType,
    section: null, boxOne: null, kind, subject: file.owner, caption: null, formNumber, part, source });
  const binding = { ...input };
  delete binding.fileData;
  const bindingChecksum = createHash('sha256').update(JSON.stringify({ binding, receipt })).digest('hex');
  await writeFile(path.join(root, 'primary', uploadRequestId + '.json'), JSON.stringify({ input, receipt, bindingChecksum }),
    { flag: 'wx', mode: 0o600 });
  const records = await storage.listCase({ taxFilingCaseId: caseId, userId: client.userId });
  assert.deepEqual(records.map(({ uploadRequestId, documentReceipt }) => ({ uploadRequestId, documentReceipt })),
    [{ uploadRequestId, documentReceipt: file }]);
}

async function renderRestoredStaffW2(pdf) {
  // The bundled macOS renderer may lack its font configuration. Prefer the
  // installed Poppler for this fictional page only, retaining the PATH fallback.
  const homebrew = '/opt/homebrew/bin/pdftoppm';
  const renderer = process.platform === 'darwin' && await access(homebrew).then(() => true, () => false)
    ? homebrew : 'pdftoppm';
  const png = await new Promise((resolve, reject) => {
    const child = execFile(renderer, ['-f', '1', '-l', '1', '-singlefile', '-scale-to', '1600', '-png', '-'], {
      encoding: 'buffer', timeout: 5000, maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) reject(error);
      else if (stderr.length) reject(new Error('Poppler reported a problem rendering the restored fictional W-2.'));
      else resolve(stdout);
    });
    child.stdin.on('error', reject);
    child.stdin.end(pdf);
  });
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.toString('ascii', 12, 16), 'IHDR');
  return png;
}

async function checkedFileResponse(response, projected, format, original = false) {
  const maximum = format === 'png' ? 4 * 1024 * 1024 : original ? 256 * 1024 : 16 * 1024 * 1024;
  const bytes = Buffer.from(await response.arrayBuffer());
  try {
    assert.equal(response.status, 200);
    assert.ok(bytes.length > 0 && bytes.length <= maximum);
    assert.equal(response.headers.get('content-length'), String(bytes.length));
    if (original) assert.equal(response.headers.get('x-jambo-finance-export-length'), String(bytes.length));
    return { ...projected, [format]: { base64: bytes.toString('base64'), sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex') } };
  } finally { if (original) bytes.fill(0); }
}

function californiaFilingResults(stage) {
  assert.ok(['initial', 'corrected'].includes(stage));
  return [{ jurisdiction: 'federal', outcome: 'refund', amountCents: 100000 },
    { jurisdiction: 'state', stateCode: 'CA', outcome: stage === 'initial' ? 'due' : 'even', amountCents: stage === 'initial' ? 100000 : 0 }];
}

function jointPracticeDocuments(packageId, example, multipageReview = false) {
  const expected = example.expected;
  const [federal] = example.recordValues.results;
  assert.equal(example.taxYear, 2026);
  assert.deepEqual(example.expectedServerRequiredStateCodes, []);
  assert.deepEqual([federal.jurisdiction, federal.outcome], ['federal', 'refund']);
  assert.equal(example.recordValues.results.length, 1);
  assert.equal(expected.federalIncomeTaxWithholdingCents - expected.federalIncomeAndTotalTaxCents, federal.amountCents);
  const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  const dollars = cents => currency.format(cents / 100);
  const common = ['FICTIONAL 2026 TEXAS JOINT PRACTICE - NOT FOR FILING',
    'Fictional primary and spouse: married filing jointly in Texas', ...(multipageReview ? [] : ['Package: ' + packageId])];
  const figures = [`Adjusted gross income: ${dollars(expected.wagesAndAdjustedGrossIncomeCents)}`,
    `Federal income and total tax: ${dollars(expected.federalIncomeAndTotalTaxCents)}`,
    `Federal withholding and payments: ${dollars(expected.federalIncomeTaxWithholdingCents)}`,
    `Practice refund: ${dollars(federal.amountCents)}; amount owed: $0.00`];
  const income = ['Complete fictional prepared federal return', 'No dependents or applicable additional schedules',
    `Primary W-2 wages: ${dollars(example.primaryW2.box1Cents)}; spouse wages: ${dollars(example.incomeScope.spouseIncomeCents)}`];
  const deductions = [`Joint standard deduction: ${dollars(expected.standardDeductionCents)}`,
    `Taxable income: ${dollars(expected.taxableIncomeCents)}`];
  // Only the payer sees the agreement. Neither shared document carries its price.
  const notes = [example.recordValues.agreedPreparationFeeCents === null
    ? 'No Texas state return; no preparation fee agreed.' : 'No Texas state return.', 'No actual agency filing or signature.'];
  return [
    multipageReview ? ['return-copy', [...common, ...income, figures[0]],
      [[...common, ...deductions, figures[1]], [...common, ...figures.slice(2), ...notes]]]
      : ['return-copy', [...common, ...income, ...deductions, ...figures, ...notes]],
    ['form-8879', [...common, 'Separate unsigned Form 8879 practice authorization', ...figures,
      'Both taxpayers unsigned; no PIN, signature or identity proof.', 'Practice confirmation is stored separately by Identity.']],
  ];
}

const practiceW2Sha256 = '74c85c0f78ba0c07b5e9a65a5d30621e1812c1516755f9fd451a6b4552a3322c';

function practicePdf([kind, lines, additionalPages]) {
  const bytes = fictionalFixturePdf(lines, { additionalPages });
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { kind, bytes, sha256, sizeBytes: bytes.length, contentType: 'application/pdf' };
}

async function registerPracticeArtifact(client, caseId, submissionId, preparedPackageId, kind,
  { artifactId, artifactVersionId, sha256, sizeBytes }) {
  await client.query(`INSERT INTO tax_filing_case_reviewed_return_artifact
    (case_id,source_submission_id,prepared_package_id,artifact_id,artifact_version_id,kind,sha256,size_bytes,content_type,storage_locator,checked_at,retention_active)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'application/pdf',$9::jsonb,clock_timestamp(),true)`,
  [caseId, submissionId, preparedPackageId, artifactId, artifactVersionId, kind, sha256, sizeBytes,
    JSON.stringify({ provider: 'local-reviewed-return', artifactVersionId })]);
}

async function prepareReviewedReturnTables(owner, role, { practiceFiling, practiceSigningInvitation, practiceVerification } = {}) {
  assert.equal(owner.options.user, 'tax_filing_case_schema_fixture');
  assert.match(owner.options.host, /^\/tmp\/tax-filing-case-schema-[a-zA-Z0-9]+$/);
  const { rows: [installed] } = await owner.query(`SELECT
    to_regclass('public.tax_filing_case_reviewed_return_artifact') AS reviewed_return,
    to_regclass('public.identity_practice_verification_event') AS verification,
    to_regclass('public.tax_filing_case_filing_practice_event') AS filing_history`);
  const missingMigrations = [];
  if (!installed.reviewed_return) missingMigrations.push('0029_tax_filing_case_reviewed_returns.sql',
    '0030_identity_review.sql', '0031_identity_practice_authorizations.sql');
  // A saved filing release still guards Client corrections when filing display is off.
  if (!installed.filing_history) missingMigrations.push('0033_tax_filing_case_practice_filing.sql');
  if (practiceSigningInvitation) missingMigrations.push('0045_identity_practice_signing_requests.sql');
  if (practiceVerification && !installed.verification) missingMigrations.push('0050_identity_practice_verification.sql');
  if (missingMigrations.length) {
    const connection = await owner.connect();
    try {
      await connection.query('BEGIN');
      for (const filename of missingMigrations) {
        const source = await readFile(path.join(migrationsFolder, filename), 'utf8');
        for (const statement of source.split('--> statement-breakpoint').filter(value => value.trim())) {
          await connection.query(statement);
        }
      }
      await connection.query('COMMIT');
    } catch (error) { await connection.query('ROLLBACK'); throw error; }
    finally { connection.release(); }
  }
  if (practiceVerification) {
    assert.match(role, /^fixture_[a-z_]+$/);
    await owner.query(`GRANT SELECT,INSERT ON identity_practice_verification_event TO ${role}`);
  }
  const baseline = new Set(buildNeonDocumentGrantStatements(role, 'web', {}));
  for (const statement of buildNeonDocumentGrantStatements(role, 'web', { reviewedReturn: true, practiceAuthorization: true,
    ...(practiceFiling ? { practiceFiling: true } : {}) })) {
    if (!baseline.has(statement)) await owner.query(statement);
  }
}

async function registerReviewedReturnPracticePair({ owner, documentRoot, caseId, selection, clientUserId, staff, filingStage,
  texasCorrection = false, jointPractice, californiaFilingReplacement = false, replacement, omitPracticeFee = false,
  manualFilingOfficeId }) {
  const host = owner.options.host;
  assert.ok(typeof host === 'string' && /^\/(?:private\/)?tmp\/tax-filing-case-schema-[a-zA-Z0-9]+$/.test(host));
  assert.equal(path.resolve(documentRoot), path.join(host, 'native-private-documents'));
  const probe = (await owner.query('SELECT current_database() AS db,current_user AS role,inet_server_addr() AS address')).rows[0];
  assert.deepEqual(probe, { db: 'postgres', role: 'tax_filing_case_schema_fixture', address: null });
  const directory = path.join(documentRoot, 'reviewed-return');
  const checkDirectory = async location => {
    const state = await lstat(location);
    assert.ok(state.isDirectory() && state.uid === process.getuid() && (state.mode & 0o077) === 0);
  };
  await checkDirectory(host); await checkDirectory(documentRoot);
  await mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  await checkDirectory(directory);
  const preparedPackageId = randomUUID();
  const common = ['FICTIONAL 2026 TEXAS PRACTICE ONLY - NOT FOR FILING',
    'Fictional taxpayer: Practice Client (Single, Texas)', 'Package: ' + preparedPackageId,
    ...(texasCorrection ? ['Corrected practice copy. Federal figures unchanged.'] : [])];
  const definitions = jointPractice ? jointPracticeDocuments(preparedPackageId, jointPractice.example, jointPractice.multipageReview) : filingStage ? [
    ['return-copy', ['FICTIONAL 2026 CALIFORNIA PRACTICE - NOT FOR FILING', 'Package: ' + preparedPackageId,
      californiaFilingReplacement ? 'Fictional taxpayer: Practice Client (Head of Household, California)'
        : 'Fictional taxpayer: Practice Client (Single, California)', 'Complete fictional federal and California practice return',
      'All results are synthetic. This is not a calculated tax return.', 'Federal practice refund: $1,000.00',
      filingStage === 'initial' ? 'California practice amount due: $1,000.00' : 'Corrected California balance: $0.00',
      omitPracticeFee ? 'No live transmission or signature.' : 'No fee agreed. No live transmission or signature.']],
    ['form-8879', ['FICTIONAL 2026 CALIFORNIA PRACTICE - NOT FOR FILING', 'Package: ' + preparedPackageId,
      'Separate unsigned federal practice authorization copy', 'Federal practice refund: $1,000.00',
      'No identity check, real signature or state filing authorization.']],
  ] : [
    ['return-copy', [...common, 'Complete fictional prepared federal return', 'No dependents or applicable additional schedules',
      'W-2 wages and adjusted gross income: $30,000.00', 'Standard deduction: $16,100.00', 'Taxable income: $13,900.00',
      'Income tax and total tax: $1,423.00', 'Federal withholding and total payments: $1,650.00',
      'Other income, adjustments, credits and taxes: $0.00', 'Expected refund: $227.00; amount owed: $0.00',
      'No Texas state return; fee not agreed.', 'Prepared practice copy; no actual agency filing or signature.']],
    ['form-8879', [...common, 'Separate unsigned Form 8879 practice authorization', 'NOT an official IRS form; no signature or identity proof.',
      'Adjusted gross income: $30,000.00', 'Total tax: $1,423.00', 'Federal withholding: $1,650.00', 'Refund: $227.00; amount owed: $0.00',
      'Taxpayer authorization: unsigned; no PIN collected.', 'Practice confirmation is stored separately by Identity.']],
  ];
  const ownedFiles = [], connection = await owner.connect();
  try {
    await connection.query('BEGIN');
    if (jointPractice) {
      assert.notEqual(jointPractice.spouseUserId, clientUserId);
      const { rows } = await connection.query(`SELECT id FROM "user" WHERE id=$1 AND email_verified
        AND two_factor_enabled FOR SHARE`, [jointPractice.spouseUserId]);
      assert.equal(rows.length, 1, 'The independent fictional spouse account is already enrolled.');
    }
    const selected = (await connection.query("SELECT id FROM tax_filing_case WHERE id=$1 AND created_by_user_id=$2 AND workflow_state='PREP_IN_PROGRESS' FOR UPDATE", [caseId, clientUserId])).rows;
    assert.equal(selected.length, 1);
    const latest = (await connection.query(`SELECT id,actor_user_id,snapshot FROM tax_filing_case_guided_intake_handoff
      WHERE tax_filing_case_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1`, [caseId])).rows[0];
    assert.equal(latest?.id, selection.submissionId);
    assert.equal(latest.actor_user_id, clientUserId);
    assert.deepEqual(latest.snapshot.files.map(file => file.versionId), selection.documentVersionIds);
    if (jointPractice) {
      const { answers, files } = latest.snapshot;
      assert.equal(answers.residenceState, 'TX');
      assert.equal(answers.filingStatus, jointPractice.example.household.filingStatus);
      assert.equal(answers.dependentCount, 0);
      assert.equal(answers.guided.joint.agreement, 'yes');
      assert.deepEqual(answers.guided.joint.spouseIncome, { wages: 'no', business: 'no', has1099Forms: 'no' });
      assert.equal(files.length, 1);
      assert.deepEqual([files[0].kind, files[0].owner, files[0].part], ['w2', 'primary', 'whole']);
    }
    if (texasCorrection) {
      assert.equal(latest.snapshot.answers.residenceState, 'TX');
      assert.equal(latest.snapshot.answers.filingStatus, 'single');
    }
    if (filingStage) {
      const { answers, files } = latest.snapshot;
      assert.equal(answers.residenceState, 'CA');
      assert.equal(answers.filingStatus, californiaFilingReplacement ? 'headOfHousehold' : 'single');
      assert.deepEqual(files.map(file => [file.kind, file.owner, file.part]), californiaFilingReplacement
        ? [['w2', 'primary', 'whole'], ['w2', 'primary', 'page-2']] : [['w2', 'primary', 'whole']]);
      if (californiaFilingReplacement) {
        assert.equal(selection.formNumber, 1);
        for (const file of files) {
          assert.equal(file.uploadedBy, 'primary');
          assert.equal(file.formNumber, selection.formNumber);
          assert.deepEqual(file.source, { type: 'employer', id: selection.sourceId, record: 'w2' });
          assert.ok(['image/jpeg', 'image/png'].includes(file.contentType));
        }
      }
    }
    if (filingStage === 'corrected') {
      const { rows: [state] } = manualFilingOfficeId
        ? await connection.query(`SELECT attempt_number,outcome AS status,
            CASE WHEN action='record-acknowledgment' THEN 'observe' ELSE action END AS action
          FROM tax_filing_case_manual_filing_event WHERE case_id=$1 AND office_id=$2 AND lane='rehearsal'
            AND jurisdiction='CA' AND attempt_id IS NOT NULL ORDER BY attempt_number DESC,revision DESC LIMIT 1`,
        [caseId, manualFilingOfficeId])
        : await connection.query(`SELECT attempt_number,status,action FROM tax_filing_case_filing_practice_event
          WHERE case_id=$1 AND jurisdiction='CA' ORDER BY attempt_number DESC,revision DESC LIMIT 1`, [caseId]);
      assert.deepEqual(state, { attempt_number: 1, status: 'REJECTED_RETRYABLE', action: 'observe' });
      if (californiaFilingReplacement) {
        assert.ok(replacement);
        const { requestId, original } = replacement;
        assert.equal(selection.sourceId, original.sourceId);
        assert.equal(selection.formNumber, original.formNumber);
        assert.notEqual(selection.submissionId, original.submissionId);
        assert.equal(selection.documentVersionIds[0], original.documentVersionIds[0]);
        assert.notEqual(selection.documentVersionIds[1], original.documentVersionIds[1]);
        const { rows } = await connection.query(`SELECT s.handoff_id,s.replacement_version_id
          FROM tax_filing_case_intake_page_request r
          JOIN tax_filing_case_intake_page_response s ON s.replacement_request_id=r.id AND s.tax_filing_case_id=r.tax_filing_case_id
          JOIN tax_filing_case_document_current c ON c.tax_filing_case_id=r.tax_filing_case_id
            AND c.document_id=r.document_id AND c.version_id=s.replacement_version_id
          WHERE r.id=$1 AND r.tax_filing_case_id=$2 AND r.submission_id=$3 AND r.predecessor_version_id=$4
            AND r.requesting_user_id=$5 AND r.assignment_id=$6 AND r.membership_revision=1 AND r.client_user_id=$7
            AND r.person='primary' AND r.source_id=$8 AND r.form_number=$9 AND r.part='page-2'
            AND s.kind='send' AND s.actor_user_id=$7`,
        [requestId, caseId, original.submissionId, original.documentVersionIds[1], staff.userId, staff.assignmentId,
          clientUserId, selection.sourceId, selection.formNumber]);
        assert.deepEqual(rows, [{ handoff_id: selection.submissionId, replacement_version_id: selection.documentVersionIds[1] }]);
      }
    }
    const access = (await connection.query(`SELECT p.id,m.role FROM tax_filing_preparation_pickup p
      JOIN staff_workspace_membership m ON m.user_id=p.worker_id
      WHERE p.id=$1 AND p.case_id=$2 AND p.worker_id=$3 AND p.state='assigned' AND p.ended_at IS NULL AND p.worker_revision=1
        AND m.state='active' AND m.revision=1`, [staff.assignmentId, caseId, staff.userId])).rows;
    assert.equal(access.length, 1);
    if (californiaFilingReplacement) assert.equal(access[0].role, 'staff');
    const artifacts = {};
    for (const definition of definitions) {
      const { kind, bytes, sha256, sizeBytes, contentType } = practicePdf(definition);
      const artifactId = randomUUID(), artifactVersionId = randomUUID();
      const filename = path.join(directory, artifactVersionId + '.pdf');
      await writeFile(filename, bytes, { mode: 0o600, flag: 'wx' }); ownedFiles.push(filename);
      artifacts[kind] = { artifactId, artifactVersionId, sha256, sizeBytes, contentType };
      await registerPracticeArtifact(connection, caseId, selection.submissionId, preparedPackageId, kind, artifacts[kind]);
    }
    const quotedDraft = jointPractice?.example.recordValues.agreedPreparationFeeCents != null;
    const grants = filingStage === 'corrected' || texasCorrection ? []
      : quotedDraft && !jointPractice.approve ? [['record', staff.userId, 1]]
      : [['record', staff.userId, 1], ['review', staff.userId, 1], ['client', clientUserId, null]];
    for (const [scope, userId, membershipRevision] of grants) {
      await connection.query(`INSERT INTO tax_filing_case_reviewed_return_grant
        (case_id,user_id,scope,membership_revision,granted_by_user_id,expires_at)
        VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '1 hour')`, [caseId, userId, scope, membershipRevision, staff.grantedByUserId]);
    }
    if (jointPractice && (!quotedDraft || jointPractice.approve)) {
      // Case participation is a separate prerequisite. The spouse gets no ordinary reviewed-return grant.
      await connection.query(`INSERT INTO tax_filing_case_client_access (tax_filing_case_id,user_id,granted_by_user_id)
        VALUES($1,$2,$3) ON CONFLICT (tax_filing_case_id,user_id) DO NOTHING`,
      [caseId, jointPractice.spouseUserId, staff.grantedByUserId]);
      const active = await connection.query(`SELECT 1 FROM tax_filing_case_client_access
        WHERE tax_filing_case_id=$1 AND user_id=$2 AND revoked_at IS NULL FOR SHARE`, [caseId, jointPractice.spouseUserId]);
      assert.equal(active.rowCount, 1);
    }
    await connection.query('COMMIT');
    return { preparedPackageId, returnCopy: artifacts['return-copy'], form8879: artifacts['form-8879'] };
  } catch (error) {
    await connection.query('ROLLBACK').catch(() => {});
    await Promise.allSettled(ownedFiles.map(filename => unlink(filename)));
    throw error;
  } finally { connection.release(); }
}

/** Set up the saved starting point for one California manual filing browser
 * check. The fixture owns the socket, role and verified fictional source.
 * `post` calls the native handler with the selected actor's own session and
 * returns the response data. The browser records only attempt two. */
export async function prepareCaliforniaManualFilingRehearsal({ owner, webRole, documentRoot, caseId, officeId,
  selection, clientUserId, staff, release, reconcile, post }) {
  const host = owner.options.host;
  assert.match(host, /^\/(?:private\/)?tmp\/tax-filing-case-schema-[a-zA-Z0-9]+$/);
  assert.equal(path.resolve(documentRoot), path.join(host, 'native-private-documents'));
  const { rows: [database] } = await owner.query('SELECT current_database() AS db,current_user AS role,inet_server_addr() AS address');
  assert.deepEqual(database, { db: 'postgres', role: 'tax_filing_case_schema_fixture', address: null });
  const { rows: [login] } = await owner.query(`SELECT rolcanlogin AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication
    OR rolbypassrls OR rolinherit) AS restricted FROM pg_roles WHERE rolname=$1`, [webRole]);
  assert.equal(login?.restricted, true);
  assert.equal(new Set([clientUserId, staff.userId, release.userId, reconcile.userId]).size, 4);
  const jurisdictions = ['federal', 'CA'];
  const operator = work => fixtureTransaction(owner, async tx => {
    const result = await tx.query(`SELECT id FROM tax_filing_case WHERE id=$1 AND created_by_user_id=$2
      AND tax_year=2026 AND workflow_state='PREP_IN_PROGRESS' FOR UPDATE`, [caseId, clientUserId]);
    assert.equal(result.rowCount, 1);
    return work(tx);
  });
  const grants = additionalDocumentGrants(webRole, { reviewedReturn: true, manualFiling: true });
  for (const statement of grants) await owner.query(statement);
  // The local policy can read the exact synthetic signer artifact. This does
  // not install the old practice filing event writer alongside manual filing.
  await owner.query(`GRANT SELECT (artifact_version_id,case_id,jurisdiction,return_version_id,review_revision,
    sha256,authorization_reference,checked_at,expires_at,revoked_at) ON public.tax_filing_case_filing_practice_artifact TO "${webRole}"`);
  const grantIds = await operator(async tx => {
    const { rows: [existing] } = await tx.query(`SELECT
      EXISTS (SELECT 1 FROM tax_filing_case_reviewed_return_event WHERE case_id=$1)
      OR EXISTS (SELECT 1 FROM tax_filing_case_manual_filing_evidence WHERE case_id=$1)
      OR EXISTS (SELECT 1 FROM tax_filing_case_filing_practice_event WHERE case_id=$1) AS seen`, [caseId]);
    assert.equal(existing.seen, false, 'The manual filing setup requires a fresh saved California case.');
    const ids = new Map();
    for (const [actor, role, scope] of [[staff, 'staff', 'check'], [release, 'admin', 'release'], [reconcile, 'staff', 'reconcile']]) {
      const { rows: [member] } = await tx.query(`SELECT m.revision FROM staff_workspace_membership m
        JOIN "user" u ON u.id=m.user_id WHERE m.user_id=$1 AND m.role=$2 AND m.state='active'
          AND u.email_verified AND u.two_factor_enabled AND u.authenticator_version IS NOT NULL
          AND u.recovery_codes_acknowledged_version=u.recovery_codes_version`, [actor.userId, role]);
      assert.ok(member, 'Each filing actor must already hold a separate current native membership.');
      for (const jurisdiction of jurisdictions) {
        const grantId = randomUUID();
        await tx.query(`INSERT INTO tax_filing_case_manual_filing_grant
          (id,case_id,office_id,lane,jurisdiction,user_id,membership_revision,scope,granted_by_user_id,expires_at)
          VALUES($1,$2,$3,'rehearsal',$4,$5,$6,$7,$8,clock_timestamp()+interval '1 hour')`,
        [grantId, caseId, officeId, jurisdiction, actor.userId, member.revision, scope, staff.grantedByUserId]);
        ids.set(`${actor.userId}:${jurisdiction}`, grantId);
      }
    }
    return ids;
  });
  const viewer = actor => ({ taxFilingCaseId: caseId, expectedViewerUserId: actor.userId, expectedViewerSessionId: actor.sessionId });
  async function approve(stage) {
    const pair = await registerReviewedReturnPracticePair({ owner, documentRoot, caseId, selection, clientUserId, staff,
      filingStage: stage, manualFilingOfficeId: officeId });
    async function step(action, fields = {}) {
      const current = await post(staff, 'staffRead', viewer(staff));
      return post(staff, 'staffWrite', { ...viewer(staff), action, requestId: randomUUID(),
        expectedCaseRevision: current.caseRevision, expectedReviewRevision: current.record?.reviewRevision ?? 0,
        expectedReturnVersionId: current.record?.version.returnVersionId ?? null, ...fields });
    }
    const select = ({ artifactId, artifactVersionId }) => ({ artifactId, artifactVersionId });
    await step('record', { sourceSubmissionId: selection.submissionId, results: californiaFilingResults(stage),
      returnCopy: select(pair.returnCopy), form8879: select(pair.form8879), agreedPreparationFeeCents: null });
    await step('submit-review');
    return (await step('approve')).receipt;
  }
  const register = (approval, jurisdiction, kind, { packetId = null, bindingId = null, outcome = null } = {}) =>
    registerCaliforniaManualFilingProof({ operator, caseId, officeId, approval, jurisdiction, kind, packetId,
      bindingId, outcome, staff, documentRoot });
  let revision = 0;
  async function save(actor, jurisdiction, action, evidenceId, attemptId = null) {
    const receipt = await post(actor, 'manualFilingStaffWrite', { ...viewer(actor), jurisdiction, action, evidenceId, attemptId,
      expectedRevision: revision, previousAttemptId: null, requestId: randomUUID(),
      expectedGrantId: grantIds.get(`${actor.userId}:${jurisdiction}`) });
    assert.equal(receipt.revision, ++revision);
    return receipt;
  }
  async function stage(approval, jurisdiction) {
    const packetId = await register(approval, jurisdiction, 'release-package');
    await save(staff, jurisdiction, 'confirm-check', packetId);
    await save(release, jurisdiction, 'confirm-check', packetId);
    const bindingId = randomUUID();
    const evidenceId = await register(approval, jurisdiction, 'transmission', { packetId, bindingId, outcome: 'SUBMITTED' });
    return { packetId, bindingId, evidenceId };
  }
  const original = await approve('initial');
  async function settle(jurisdiction, outcome) {
    const { packetId, bindingId, evidenceId } = await stage(original, jurisdiction);
    const sent = await save(release, jurisdiction, 'record-transmission', evidenceId);
    const acknowledgment = await register(original, jurisdiction, 'acknowledgment', { packetId, bindingId, outcome });
    return save(reconcile, jurisdiction, 'record-acknowledgment', acknowledgment, sent.attemptId);
  }
  const federalAccepted = await settle('federal', 'ACCEPTED');
  const stateRejected = await settle('CA', 'REJECTED_RETRYABLE');
  const corrected = await approve('corrected');
  const retry = await stage(corrected, 'CA');
  const stateAcknowledgmentId = await register(corrected, 'CA', 'acknowledgment', { ...retry, outcome: 'ACCEPTED' });
  return { caseId, officeId, submissionId: selection.submissionId, original, corrected, federalAccepted, stateRejected,
    stateTransmissionId: retry.evidenceId, stateAcknowledgmentId };
}

async function registerCaliforniaManualFilingProof({ operator, caseId, officeId, approval, jurisdiction, kind, packetId,
  bindingId, outcome, staff, documentRoot }) {
  const id = randomUUID(), custodyId = randomUUID(), packageRecord = kind === 'release-package';
  const artifactVersionId = packageRecord ? randomUUID() : null;
  const authorizationReference = packageRecord ? randomUUID() : null;
  const { returnVersionId, reviewRevision } = approval;
  const directory = path.join(documentRoot, 'manual-filing-rehearsal');
  await mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const metadata = await lstat(directory);
  assert.ok(metadata.isDirectory() && metadata.uid === process.getuid() && (metadata.mode & 0o077) === 0);
  const proof = Buffer.from(JSON.stringify({ source: 'fictional-0042-rehearsal', id, caseId, officeId,
    jurisdiction, kind, returnVersionId, reviewRevision, packetId, bindingId, outcome }));
  const sourcePath = path.join(directory, `${custodyId}.json`);
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
  const artifact = packageRecord ? fictionalFixturePdf(['FICTIONAL CALIFORNIA FILING REHEARSAL',
    `Jurisdiction ${jurisdiction}, approval ${reviewRevision}`, `Fictional artifact ${artifactVersionId}`]) : null;
  const artifactSha256 = artifact ? sha256(artifact) : null;
  const artifactPath = artifactVersionId ? path.join(directory, `${artifactVersionId}.pdf`) : null;
  const files = [];
  try {
    await writeFile(sourcePath, proof, { mode: 0o600, flag: 'wx' });
    files.push(sourcePath);
    if (artifact) { await writeFile(artifactPath, artifact, { mode: 0o600, flag: 'wx' }); files.push(artifactPath); }
    await operator(async tx => {
      if (packageRecord) await tx.query(`INSERT INTO tax_filing_case_filing_practice_artifact
        (artifact_version_id,case_id,jurisdiction,return_version_id,review_revision,sha256,authorization_reference,checked_at,expires_at,registered_by_user_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp(),clock_timestamp()+interval '1 hour',$8)`,
      [artifactVersionId, caseId, jurisdiction, returnVersionId, reviewRevision, artifactSha256, authorizationReference, staff.grantedByUserId]);
      await tx.query(`INSERT INTO tax_filing_case_manual_filing_evidence
        (id,case_id,office_id,lane,jurisdiction,return_version_id,review_revision,kind,package_evidence_id,outcome,
          artifact_version_id,artifact_sha256,authorization_reference,transmission_binding_id,source_sha256,custody_id,
          occurred_at,verified_at,verified_by_user_id,reason_code,follow_up_user_id,due_at)
        SELECT $1,$2,$3,'rehearsal',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,now,now,$16,
          CASE WHEN $9='REJECTED_RETRYABLE' THEN 'FICTIONAL-CORRECTION' END,
          CASE WHEN $9='REJECTED_RETRYABLE' THEN $17 END,
          CASE WHEN $9='REJECTED_RETRYABLE' THEN now+interval '1 day' END
        FROM (SELECT date_trunc('milliseconds',clock_timestamp()) AS now) AS observed`,
      [id, caseId, officeId, jurisdiction, returnVersionId, reviewRevision, kind, packetId, outcome,
        artifactVersionId, artifactSha256, authorizationReference, bindingId, sha256(proof), custodyId,
        staff.grantedByUserId, staff.userId]);
    });
    return id;
  } catch (error) {
    await Promise.allSettled(files.map(filename => unlink(filename)));
    throw error;
  }
}

// Only an explicit opt-in may pass the development provider settings into
// the owned child. Never forward ambient credentials, config or environment.
function explicitFixtureS3Environment(environment) {
  const keys = ['AWS_CONFIG_FILE', 'JAMBO_INTAKE_STORAGE_BACKEND',
    'JAMBO_INTAKE_S3_WRITER_PROFILE', 'JAMBO_INTAKE_S3_READER_PROFILE', 'JAMBO_INTAKE_S3_BUCKET',
    'JAMBO_INTAKE_S3_EXPECTED_OWNER', 'JAMBO_INTAKE_S3_KMS_KEY_ARN'];
  assert.ok(keys.every(key => typeof environment[key] === 'string' && environment[key].length > 0
    && !environment[key].includes('\0')), 'Explicit development S3 fixture settings are required.');
  const selected = Object.fromEntries(keys.map(key => [key, environment[key]]));
  assert.ok(path.isAbsolute(selected.AWS_CONFIG_FILE), 'Use an explicit AWS configuration file for the owned fixture.');
  assert.equal(selected.JAMBO_INTAKE_STORAGE_BACKEND, 's3-development');
  assert.ok([selected.JAMBO_INTAKE_S3_WRITER_PROFILE, selected.JAMBO_INTAKE_S3_READER_PROFILE]
    .every(profile => /^jambo-finance-tax-dev-[a-z0-9-]+$/.test(profile))
    && selected.JAMBO_INTAKE_S3_WRITER_PROFILE !== selected.JAMBO_INTAKE_S3_READER_PROFILE,
  'The owned fixture requires separate explicit development profiles.');
  assert.ok(/^jambo-finance-tax-dev-[a-z0-9-]+$/.test(selected.JAMBO_INTAKE_S3_BUCKET),
    'The fixture accepts only the private development bucket.');
  const keyArn = /^arn:aws:kms:us-east-2:(\d{12}):key\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.exec(selected.JAMBO_INTAKE_S3_KMS_KEY_ARN);
  assert.ok(/^\d{12}$/.test(selected.JAMBO_INTAKE_S3_EXPECTED_OWNER) && keyArn?.[1] === selected.JAMBO_INTAKE_S3_EXPECTED_OWNER,
    'The explicit development bucket owner and regional key must agree.');
  return Object.freeze({ ...selected, NODE_ENV: 'development',
    JAMBO_INTAKE_MOCK_ENABLED: 'true', JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED: 'true' });
}

async function installFixtureTables(owner, snapshot) {
  const statements = await generateMigration(generateDrizzleJson({}), snapshot);
  assert.ok(statements.every(statement => /^(?:CREATE TABLE|CREATE (?:UNIQUE )?INDEX|ALTER TABLE)/.test(statement)));
  // Foreign keys can reference these tables and unique indexes.
  const createFirst = value => /^(?:CREATE TABLE|CREATE UNIQUE INDEX)/.test(value);
  for (const statement of statements.filter(createFirst)) await owner.query(statement);
  for (const statement of statements.filter(value => !createFirst(value))) await owner.query(statement);
}

async function installPreparationTables(owner, schema) {
  const snapshot = generateDrizzleJson(schema);
  assert.equal(Object.keys(snapshot.tables).length, 8);
  await installFixtureTables(owner, snapshot);
}

function replacementTables(load) {
  const submissions = load('database/tax-filing-case-intake-submissions');
  return Object.fromEntries(['taxFilingCaseIntakePageRequest', 'taxFilingCaseIntakePageResponse']
    .map(name => [name, submissions[name]]));
}

/** Fictional approvals only. The mounted handlers still check saved evidence. */
export async function seedRouteAssurance(owner, person) {
  assert.equal(owner.options.user, 'tax_filing_case_schema_fixture');
  assert.match(owner.options.host, /^\/tmp\/tax-filing-case-schema-[a-zA-Z0-9]+$/);
  const authenticatorVersion = randomUUID(), recoveryVersion = randomUUID();
  await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,
    recovery_codes_version=$3,recovery_codes_acknowledged_version=$3 WHERE id=$1`,
  [person.userId, authenticatorVersion, recoveryVersion]);
  await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
    VALUES($1,$2,'synthetic-unused-secret','synthetic-unused-encrypted-codes',true)`, [randomUUID(), person.userId]);
  await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
    factor_authenticator_version=$2,factor_recovery_codes_version=NULL,factor_passkey_id=NULL WHERE id=$1`,
  [person.sessionId, authenticatorVersion]);
}

function savedQuoteSelection(approvedReceipt, staffControls = false) {
  if (staffControls) return process.env.JAMBO_CASE_STAFF_CONTROLS === '1' && approvedReceipt === true;
  return process.env.JAMBO_TEST_SECTION === 'preparation-quoted-return';
}

export async function withSavedPriceApproval(work, { assignedFounder = false } = {}) {
  assert.equal(typeof work, 'function');
  assert.ok(savedQuoteSelection(true) && process.env.JAMBO_JOINT_BROWSER === 'development-populated'
    && process.env.JAMBO_CASE_SAVED_W2_PRICE !== '1');
  return withApprovedReceipt(work, assignedFounder);
}

function checkStaffOrigin(publicOrigin) {
  const location = new URL(publicOrigin);
  assert.equal(location.origin, publicOrigin);
  assert.equal(location.protocol, 'http:');
  assert.equal(location.hostname, 'localhost');
  assert.ok(location.port && location.port !== '3000');
  return location;
}

// Only the Staff suite receives these functions. Never serialize the callback or expose it over HTTP.
export async function withStaffCaseControls({ publicOrigin }, work) {
  checkStaffOrigin(publicOrigin);
  assert.ok(savedQuoteSelection(typeof work === 'function', true));
  return withApprovedReceipt(work, true, publicOrigin);
}

async function withApprovedReceipt(work, assignedFounder, publicOrigin) {
  const staffControls = publicOrigin !== undefined;
  const report = JSON.parse(await readFile(new URL(
    '../../../../docs/output/.tmp/account-browser/run-Z5mhqZ/review.json', import.meta.url), 'utf8'));
  const fixture = await createSubmissionIntakeFixture({ documentSafety: true });
  const owner = fixture.pool;
  const resources = new globalThis.AsyncDisposableStack();
  resources.defer(async () => {
    await fixture.close();
    await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
  });
  try {
    const runtime = await createRuntime(fixture.runtimePool, { fixtureOwnerPool: owner, nativeBrowserOrigin: publicOrigin ?? 'http://localhost:43891' });
    resources.defer(() => runtime.close());
    const savedStaffPreviewDirectory = staffControls ? path.join(fixture.directory, 'staff-preview') : undefined;
    if (savedStaffPreviewDirectory) await mkdir(savedStaffPreviewDirectory, { mode: 0o700 });
    let quoteDeployment;
    const { ordinaryProof } = await createIntakeRuntime(fixture.runtimePool, {
      fixtureOwnerPool: owner, currentRuntime: runtime, questions: true,
      realDocumentConfiguration: { freshCustomer: true, ordinaryStaffHandoff: true, savedStaffReceipt: true, caseIds: [], assignedFounder,
        staffControls, savedStaffPreviewDirectory,
        readPreparationQuoteDeployment: () => quoteDeployment, configureQuoteDeployment(value) { quoteDeployment = value; } },
      approvedReceipt: true,
    });
    const saved = await ordinaryProof.restoreSavedStaffReceipt(report);
    const { taxFilingCaseId, submissionId, versionId, payer } = saved;
    await seedRouteAssurance(owner, payer);
    const input = { taxFilingCaseId, submissionId, selectedVersionIds: [versionId] };
    const pickup = await ordinaryProof.pickupOrdinarySubmission(input);
    await saved.verify(pickup);
    const { started, approvedContext } = await ordinaryProof.continueOrdinaryPreparationFromQuote(input, payer.headers);
    assert.equal(started.assignmentId, pickup.assignmentId);
    if (staffControls) return await work(await ordinaryProof.staffControls({ saved, pickup, approvedContext, resources }));
    return await work({ fixture, taxFilingCaseId, submissionId, primaryUserId: payer.userId,
      preparerUserId: pickup.viewer.userId, record: approvedContext.record, assertAcceptedPreparationFee: approvedContext.assertAcceptedPreparationFee });
  } finally { await resources.disposeAsync(); }
}

// The private test can publish independently checked evidence. Only the two
// browser actions can turn that evidence into an invoice and a payment record.
async function prepareStaffFeeControls({ owner, webRole, origin, load, resources, approvedContext }) {
  const { caseId, staff, primary, policy, operatorUserId, record, runtime } = approvedContext;
  const approval = { returnVersionId: record.version.returnVersionId, reviewRevision: record.reviewRevision };
  const amount = { amountCents: 15000, currency: 'USD' };
  const termsId = randomUUID(), providerAccountId = randomUUID(), providerInvoiceRef = randomUUID();
  const issue = randomUUID(), reconcile = randomUUID();
  await installFixtureFeeTables(owner, webRole, true);
  const pool = await openFixtureFeeRegistrar(owner);
  resources.defer(() => pool.end());
  const registrar = drizzle({ client: pool });
  await drizzle({ client: owner }).transaction(async tx => {
    await grantFixtureFeeAccess(tx, caseId, issue, staff.userId, 'issue', operatorUserId);
    await grantFixtureFeeAccess(tx, caseId, reconcile, staff.userId, 'reconcile', operatorUserId);
  });
  const { createPreparationFeeService, registerOfficePreparationFeeEvidenceInTransaction } =
    load('server/tax-filing-cases/preparation-fee');
  let cleared;
  const fee = { caseId, lane: 'office', reviewedReturn: policy, termsId, providerAccountId, officeEvidence: { caseId },
    checkoutOrigin: 'https://checkout.fixture.invalid',
    async isRoutineSettlement(_tx, selected) { return !!cleared && isDeepStrictEqual(selected, cleared); } };
  const { agreementId } = await createPreparationFeeService(fee).acceptOwnAgreement(primary.headers, {
    taxFilingCaseId: caseId, expectedViewerUserId: primary.userId, expectedViewerSessionId: primary.sessionId,
    ...approval, ...amount, termsId, requestId: randomUUID(), accepted: true,
  });
  const scope = { taxFilingCaseId: caseId, agreementId, providerInvoiceRef };
  const invoice = { ...scope, requestId: randomUUID(), grantId: issue, kind: 'invoice', action: 'verify',
    previousId: null, invoiceId: null, providerEvidenceRef: providerInvoiceRef };
  const payment = { ...invoice, requestId: randomUUID(), grantId: reconcile, kind: 'event', providerEvidenceRef: randomUUID() };
  async function register(command) {
    const binding = await runtime.resolveCurrentSession(staff.headers);
    const result = await registrar.transaction(tx => registerOfficePreparationFeeEvidenceInTransaction(tx, binding, command, {
      ...fee, async readVerifiedEvidence(transaction, selected) {
        const { kind, invoiceId, providerEvidenceRef } = command;
        assert.deepEqual(selected, { ...scope, ...approval, termsId, providerAccountId, kind, invoiceId, providerEvidenceRef });
        const [row] = (await transaction.execute(sql`SELECT clock_timestamp() AS instant`)).rows;
        const occurredAt = new Date(row.instant);
        if (kind === 'event') cleared = { ...scope, ...approval, ...amount, termsId, providerAccountId, invoiceId,
          providerEvidenceRef, occurredAt, payerUserId: primary.userId, issuerUserId: staff.userId };
        return { ...selected, ...amount, verifiedAt: occurredAt, occurredAt,
          status: kind === 'event' ? 'settled' : null, checkout: null };
      },
    }));
    assert.equal(result.evidenceId, command.requestId);
    return { evidenceId: result.evidenceId, expectedGrantId: command.grantId };
  }
  async function registerSettlement() {
    const { rows } = await owner.query(`SELECT id FROM tax_filing_case_preparation_fee_invoice
      WHERE agreement_id=$1 AND provider_account_id=$2 AND provider_invoice_ref=$3 AND grant_id=$4
        AND issued_by_user_id=$5 AND issued_by_session_id=$6`,
    [agreementId, providerAccountId, providerInvoiceRef, issue, staff.userId, staff.sessionId]);
    assert.equal(rows.length, 1, 'Record the verified invoice before registering settlement.');
    return register({ ...payment, invoiceId: rows[0].id });
  }
  const { createReviewedReturnRequestHandler } = load('server/tax-filing-cases/reviewed-return-handler');
  return { ...approval, registerInvoice: () => register(invoice), registerSettlement,
    handler: createReviewedReturnRequestHandler({ origin, policy, staffOperations: { preparationFee: fee } }),
    async verifyPayment() {
      assert.ok(cleared);
      const { rows } = await owner.query(`SELECT id, status FROM tax_filing_case_preparation_fee_event
        WHERE invoice_id=$1 AND provider_account_id=$2 AND provider_evidence_ref=$3 AND grant_id=$4
          AND actor_user_id=$5 AND actor_session_id=$6 AND amount_cents=15000 AND currency='USD'`,
      [cleared.invoiceId, providerAccountId, payment.providerEvidenceRef, reconcile, staff.userId, staff.sessionId]);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].status, 'settled');
      return { invoiceId: cleared.invoiceId, settlementId: rows[0].id };
    } };
}

async function createOrdinaryIntakeProof({ owner, webRole, runtime, load, documents, previewStorage, origin, approvalId, scopeKey,
  preassignedEligibility = false, jointBrowser = false, ordinaryFileRequest = false, jointW2Replacement = false, jointW2App = false,
  configureQuoteDeployment, approvedReceipt, requestFounder, assignedFounder = Boolean(requestFounder), staffControls = false }) {
  assert.ok(runtime.prepareBrowserSignIn);
  const quotedReceipt = !documents && !!configureQuoteDeployment && savedQuoteSelection(approvedReceipt, staffControls);
  if (staffControls) assert.ok(quotedReceipt && assignedFounder && previewStorage && !preassignedEligibility && !jointW2Replacement);
  assert.ok(!assignedFounder || (quotedReceipt && approvedReceipt === true && !preassignedEligibility)
    || (requestFounder && ordinaryFileRequest && preassignedEligibility && jointW2Replacement));
  const host = owner.options.host;
  assert.ok(typeof host === 'string' && /^\/(?:private\/)?tmp\/tax-filing-case-schema-[a-zA-Z0-9]+$/.test(host));
  assert.equal((await owner.query('SELECT inet_server_addr() AS address')).rows[0].address, null);
  const required = ['tax_filing_preparation_worker', 'tax_filing_case_intake_release_approval'];
  if (!(await owner.query('SELECT to_regclass($1) AS relation', [required[0]])).rows[0].relation) {
    await installPreparationTables(owner, load('database/tax-filing-case-preparation'));
  }
  if (!(await owner.query('SELECT to_regclass($1) AS relation', [required[1]])).rows[0].relation) {
    const journal = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
    assert.equal(journal.entries.filter(row => row.tag === '0047_tax_filing_case_ordinary_intake_authority').length, 1);
    const source = await readFile(path.join(migrationsFolder, '0047_tax_filing_case_ordinary_intake_authority.sql'), 'utf8');
    await fixtureTransaction(owner, async connection => {
      for (const statement of source.split('--> statement-breakpoint').filter(value => value.trim())) await connection.query(statement);
    });
  }
  if (jointW2Replacement || staffControls) {
    if (jointW2Replacement) assert.ok(preassignedEligibility && (ordinaryFileRequest || quotedReceipt) && !jointBrowser && !documents);
    await installFixtureTables(owner, generateDrizzleJson(replacementTables(load)));
  }
  const unusedProducerGrants = documents ? [] : buildPgBossQueueGrantStatements(webRole, 'producer');
  for (const statement of buildNeonDocumentGrantStatements(webRole, 'web', {
    ordinaryIntakeStaffHandoff: true, requestedPageReplacement: jointW2Replacement || staffControls,
  })) {
    if (!unusedProducerGrants.includes(statement)) await owner.query(statement);
  }
  const model = load('server/tax-filing-cases/document-model');
  const ordinary = load('server/tax-filing-cases/ordinary-intake-review');
  const reviewRuntime = load('server/tax-filing-cases/ordinary-intake-review-runtime');
  const actors = {};
  let seniorLogin;
  const retainFounder = actor => owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,revision,
    staff_status,can_handle_support,can_manage_support) VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`,
  [actor.userId, randomUUID()]);
  for (const [name, role] of [['staff', assignedFounder ? 'admin' : 'staff'], ['primary', 'admin'], ['backup', 'admin']]) {
    if (assignedFounder && name === 'backup') {
      actors.backup = actors.staff;
      continue;
    }
    const seeded = await runtime.seed();
    // Keep enrollment slots for the people who actually sign in. Only the
    // backup's roster ID is used for eligibility and the two quote setups.
    const rosterOnly = (preassignedEligibility || configureQuoteDeployment) && name === 'backup'
      || (jointBrowser || ordinaryFileRequest) && role === 'admin' && name !== 'staff';
    const enrollment = rosterOnly ? undefined : await runtime.prepareBrowserSignIn(seeded);
    const actor = enrollment?.person ?? seeded;
    if (jointW2App && name === 'staff') seniorLogin = enrollment;
    await owner.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,$2,'active')`, [actor.userId, role]);
    if (role === 'admin') {
      await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
        VALUES($1,'active',true,true)`, [actor.userId]);
      if (!assignedFounder || name !== 'staff' || requestFounder) await retainFounder(actor);
    }
    actors[name] = actor;
  }
  const spouse = await runtime.seed(), ruleId = randomUUID();
  const definition = load('server/tax-filing-cases/intake-versions').createLocalIntakeRuleDefinition(3);
  const rule = { id: ruleId, key: 'ordinary-browser-tx-joint', version: 1, taxYear: 2026, questionnaireVersion: 3,
    checklistVersion: 'guided-office-v3', states: ['TX'], filingStatuses: ['marriedFilingJointly'], definition,
    reviewStatus: 'approved', reviewReference: 'fictional-browser-only:ordinary-authority' };
  const profile = { approvalId, approvalRevision: 1, ruleSetVersionId: ruleId, ruleSha256: ordinary.ordinaryIntakeRuleDigest(rule),
    identityUsePolicyVersion: 'ordinary-identity-use-v1',
    engagement: { policyVersion: 'ordinary-engagement-v1', contentSha256: model.digest('Fictional engagement only'),
      requiredAssenters: ['primary', 'spouse'] },
    consent: { policyVersion: 'ordinary-consent-v1', contentSha256: model.digest('Fictional consent only'),
      requiredAssenters: ['primary', 'spouse'] } };
  await owner.query(`INSERT INTO tax_filing_case_intake_rule_version
    (id,key,version,tax_year,questionnaire_version,checklist_version,states,filing_statuses,definition,review_status,review_reference)
    VALUES($1,$2,1,2026,3,$3,$4::jsonb,$5::jsonb,$6::jsonb,'approved',$7)`,
  [rule.id, rule.key, rule.checklistVersion, JSON.stringify(rule.states), JSON.stringify(rule.filingStatuses), JSON.stringify(definition), rule.reviewReference]);
  if (!assignedFounder) {
    await owner.query(`INSERT INTO tax_filing_preparation_worker(user_id,membership_revision,scope_key,level)
      VALUES($1,1,$2,'senior')`, [actors.staff.userId, scopeKey]);
    await owner.query(`INSERT INTO tax_filing_preparation_access_review
      (id,user_id,membership_revision,scope_key,reference,worksite,expires_at,approved_at,
        approved_by_user_id,approved_by_session_id,approval_request_id)
      VALUES($1,$2,1,$3,'Fictional ordinary proof qualification','Owned disposable fixture',clock_timestamp()+interval '1 day',
        clock_timestamp(),$4,$5,$6)`, [randomUUID(), actors.staff.userId, scopeKey,
      actors.primary.userId, actors.primary.sessionId, randomUUID()]);
  }
  // The same independent operator issues the grants in either founder position.
  const [primaryId, backupId] = requestFounder === 'primary'
    ? [actors.staff.userId, actors.primary.userId] : [actors.primary.userId, actors.backup.userId];
  await owner.query(`INSERT INTO tax_filing_case_intake_release_approval
    (id,revision,scope_key,profile,profile_sha256,approved_by_user_id,approval_reference,
      primary_approver_id,backup_approver_id,operations_user_id,starts_at,expires_at)
    VALUES($1,1,$2,$3::jsonb,$4,$5,$6,$7,$8,$5,clock_timestamp(),clock_timestamp()+interval '1 day')`,
  [approvalId, scopeKey, JSON.stringify(profile), model.digest(profile), actors.primary.userId, randomUUID(), primaryId, backupId]);
  const selected = await reviewRuntime.getOrdinaryIntakeReviewRuntime(origin);
  assert.ok(selected?.forOwnReview, 'The real selected ordinary review runtime must compose.');
  const pickupPolicy = await reviewRuntime.getOrdinaryPreparationPickupPolicy(origin);
  assert.ok(pickupPolicy);
  const preparation = load('app/api/staff-workspace/preparation/route').POST;
  const workspace = load('server/staff-workspace/http-handler').createStaffWorkspaceRequestHandler({ origin });
  const session = load('server/staff-session/http-handler').createStaffSessionRequestHandler({ origin,
    assertStaff: load('server/staff-workspace/access').assertCurrentWorkspaceStaff,
    paths: { status: '/api/staff-workspace/session/status', activity: '/api/staff-workspace/session/activity', lock: '/api/staff-workspace/session/lock' } });
  const worksheet = load('app/api/staff/intake-submissions/route').POST;
  const admitted = new Map(), picked = new Map();
  async function json(response) {
    const projected = { status: response.status, headers: Object.fromEntries(response.headers) };
    if ((previewStorage || ordinaryFileRequest) && response.headers.get('content-type') === 'image/png') {
      return checkedFileResponse(response, projected, 'png');
    }
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
    return { ...projected, value: await response.json() };
  }
  function request(pathname, method, headers, body) {
    const native = new globalThis.Headers(headers); native.set('host', new URL(origin).host); native.set('origin', origin);
    native.set('sec-fetch-site', 'same-origin');
    if (method === 'POST') native.set('content-type', 'application/json');
    return new globalThis.Request(origin + pathname, { method, headers: native,
      ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) });
  }
  async function staffRequest({ pathname, method, headers, body }) {
    assert.ok(['/api/staff-workspace', '/api/staff-workspace/preparation', '/api/staff/intake-submissions',
      '/api/staff-workspace/session/status', '/api/staff-workspace/session/activity', '/api/staff-workspace/session/lock'].includes(pathname));
    const native = request(pathname, method, headers, body);
    return json(await (pathname === '/api/staff-workspace' ? workspace : pathname === '/api/staff-workspace/preparation' ? preparation
      : pathname === '/api/staff/intake-submissions' ? worksheet : session)(native));
  }
  function ordinaryEvidence(userId, scope) {
    assert.notEqual(userId, spouse.userId);
    const receipt = (role, userId) => ({ id: randomUUID(), revision: 1, role, userId });
    const acceptance = kind => ({ id: randomUUID(), revision: 1, kind, ...profile[kind],
      receipts: [receipt('primary', userId), receipt('spouse', spouse.userId)] });
    const engagement = acceptance('engagement'), consent = acceptance('consent');
    delete engagement.requiredAssenters; delete consent.requiredAssenters;
    const identity = (role, taxpayerUserId) => ({ role, taxpayerUserId, taxpayerSubjectId: randomUUID(), inputRevision: 1,
      decisionId: randomUUID(), evidenceVersionId: randomUUID(), useAuthorization: { id: randomUUID(), revision: 1 },
      usePolicyVersion: profile.identityUsePolicyVersion, representedPerson: role === 'primary' ? null
        : { id: scope.spousePersonId, bindingSha256: scope.spouseBindingSha256 } });
    return { engagement, consent, primary: identity('primary', userId), spouse: identity('spouse', spouse.userId) };
  }
  async function admitOrdinaryReviewEvidence(input, clientHeaders) {
    assert.ok(documents, 'Only the document fixture can admit a working Client draft.');
    assert.deepEqual(Object.keys(input).sort(), ['taxFilingCaseId', 'versionId']);
    const { taxFilingCaseId: caseId, versionId } = input;
    const own = await documents.forOwnDraft(clientHeaders, caseId);
    assert.ok(own, 'Only the current native owner can bind a checked draft.');
    const captured = await load('server/tax-filing-cases/intake').withOwnIntakeRead(clientHeaders, caseId,
      { guided: own.runtime.guided }, async ({ transaction, intake, userId }) => {
        assert.equal(userId, own.viewerUserId);
        assert.equal(intake.answers.filingStatus, 'marriedFilingJointly'); assert.equal(intake.answers.residenceState, 'TX');
        const files = intake.documentReceipts.filter(file => file.versionId === versionId);
        assert.equal(files.length, 1);
        const [safe] = await load('server/tax-filing-cases/document-safety').readDocumentSafety(transaction, caseId, files);
        assert.ok(safe?.current && safe.status === 'safe' && safe.preview);
        const access = (await transaction.execute(sql`SELECT revision FROM tax_filing_case_client_access
          WHERE tax_filing_case_id=${caseId} AND user_id=${userId} AND revoked_at IS NULL`)).rows;
        assert.equal(access.length, 1);
        return { intake, userId, scope: ordinary.buildOrdinaryIntakeEvidenceScope(intake, userId, access[0].revision,
          ruleId, profile.ruleSha256), file: files[0] };
      });
    const old = admitted.get(caseId);
    if (old) {
      assert.deepEqual(old.scope, captured.scope); assert.equal(old.file.versionId, versionId);
      return { approvalId, caseAuthorityId: old.id, versionId, scopeSha256: old.scope.scopeSha256,
        primaryUserId: old.userId, spouseUserId: old.evidence.spouse.taxpayerUserId };
    }
    const evidence = ordinaryEvidence(captured.userId, captured.scope);
    const id = randomUUID();
    await withLockedCase(owner, caseId, async connection => {
      const retained = (await connection.query(`SELECT i.revision,g.guided_answers FROM tax_filing_case_intake i
        JOIN tax_filing_case_guided_intake g ON g.tax_filing_case_id=i.tax_filing_case_id WHERE i.tax_filing_case_id=$1`, [caseId])).rows[0];
      assert.equal(retained.revision, captured.intake.revision);
      assert.deepEqual(retained.guided_answers, captured.intake.answers.guided);
      await connection.query(`INSERT INTO tax_filing_case_intake_case_authority
        (id,tax_filing_case_id,approval_id,approval_revision,scope_sha256,evidence,verified_by_user_id,evidence_reference,starts_at,expires_at)
        VALUES($1,$2,$3,1,$4,$5::jsonb,$6,$7,clock_timestamp(),clock_timestamp()+interval '1 day')`,
      [id, caseId, approvalId, captured.scope.scopeSha256, JSON.stringify(evidence), actors.primary.userId, randomUUID()]);
      await connection.query(`INSERT INTO tax_filing_case_intake_review_grant
        (id,tax_filing_case_id,reviewer_user_id,membership_revision,granted_by_user_id,grant_reason)
        VALUES($1,$2,$3,1,$4,'Fictional exact ordinary Staff review')`, [randomUUID(), caseId, actors.staff.userId, actors.primary.userId]);
    });
    admitted.set(caseId, { ...captured, id, evidence });
    return { approvalId, caseAuthorityId: id, versionId, scopeSha256: captured.scope.scopeSha256,
      primaryUserId: captured.userId, spouseUserId: evidence.spouse.taxpayerUserId };
  }
  async function allowFixtureW2Review(transaction, taxFilingCaseId, userId, sourceId, versionId, canReplace = false) {
    await transaction.execute(sql`INSERT INTO tax_filing_preparation_fact_review_grant
      (id,case_id,reviewer_user_id,membership_revision,person,source_id,form_number,can_record,can_correct,can_approve,
        can_request_replacement,granted_by_user_id,grant_reason,expires_at)
      VALUES (${randomUUID()},${taxFilingCaseId},${userId},1,'primary',${sourceId},1,true,false,false,
        ${canReplace},
        ${actors.primary.userId},'Fictional eligibility check',clock_timestamp()+interval '1 hour')`);
    await transaction.execute(sql`INSERT INTO tax_filing_case_document_preview_grant
      (id,tax_filing_case_id,version_id,user_id,membership_revision,purpose,granted_by_user_id,grant_reason,expires_at)
      VALUES (${randomUUID()},${taxFilingCaseId},${versionId},${userId},1,'preview',${actors.primary.userId},
        'Fictional eligibility check',clock_timestamp()+interval '1 hour')`);
  }
  async function restoreSavedStaffReceipt(report, jointApp) {
    if (jointApp) {
      assert.ok(process.env.JAMBO_TEST_SECTION === 'filing-details'
        || (process.env.JAMBO_TEST_SECTION === 'joint-practice' && process.env.JAMBO_JOINT_BROWSER === 'app'));
      assert.ok(!preassignedEligibility && previewStorage && !documents);
    }
    assert.equal(report.status, 'passed');
    assert.equal(report.flows.length, 1);
    const [flow] = report.flows;
    assert.equal(flow.case, 'joint-tx');
    const populated = quotedReceipt && approvedReceipt === true;
    const taxFilingCaseId = flow.registration.caseId;
    const { submissionId, selectedVersionIds } = flow.assignedStaffRead;
    assert.ok(flow.assignedStaffRead.sameReceipt);
    if (populated) {
      assert.equal(taxFilingCaseId, 'f3f113cb-f167-4c8f-a7d7-d241c78c862e');
      assert.equal(submissionId, 'd57a67d2-b3dd-4c72-ab91-e375e10edbae');
      assert.equal(flow.quoteAndStart.assignmentId, flow.assignedStaffRead.assignmentId);
      assert.equal(flow.quoteAndStart.submissionId, submissionId);
      assert.equal(flow.quoteAndStart.agreedPreparationFeeCents, 15000);
      assert.equal(flow.submission.reopenedOriginalReceipt, true);
    } else {
      assert.equal(flow.assignedStaffRead.taxFilingCaseId, taxFilingCaseId);
      assert.ok(flow.assignedStaffRead.queueConfirmedAssignment);
    }
    const { revision } = flow.submission;
    const [upload] = flow.uploads;
    const { source, versionId, uploadRequestId, sha256 } = upload;
    assert.equal(flow.uploads.length, 1);
    assert.equal(submissionId, flow.submission.id);
    assert.equal(revision, 9);
    assert.equal(flow.worker.outcome, 'safe');
    assert.equal(flow.worker.versionId, versionId);
    assert.deepEqual(selectedVersionIds, [versionId]);
    assert.deepEqual(flow.submission.selectedVersionIds, selectedVersionIds);
    assert.deepEqual(source, { type: 'employer', id: source.id, record: 'w2' });
    const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
    for (const id of [taxFilingCaseId, submissionId, versionId, uploadRequestId, flow.registration.startRequestId, source.id]) {
      assert.match(id, uuid);
    }
    let sizeBytes = 779, pdf;
    if (populated) {
      assert.equal(versionId, 'd52f5e75-109f-4d90-a71a-55c5eceef4e0');
      assert.equal(sha256, practiceW2Sha256);
      assert.equal(upload.preparedJointW2, true);
      pdf = await readFile(new URL('../../../../docs/output/.tmp/account-browser/texas-joint-w2-iXfJG4/fictional-2026-texas-joint-w2.pdf', import.meta.url));
      assert.equal(createHash('sha256').update(pdf).digest('hex'), sha256);
      sizeBytes = pdf.length;
    } else {
      assert.equal(sha256, '32cac6f922649c08b0f1e658c10d2afdb6467a41d6bacbeb7925afc8d8152bf9',
        'The retained PDF hash fixes the previously checked fictional 779-byte source.');
    }
    const sentAt = new Date(report.completedAt);
    assert.equal(sentAt.toISOString(), report.completedAt);
    const documentId = createHash('sha256').update(JSON.stringify([taxFilingCaseId, 'w2', 'primary',
      source.type, source.id, source.record])).digest('hex');
    const fileReceipt = { versionId, receipt: { documentId, versionId, sha256, sizeBytes, state: 'received' },
      kind: 'w2', owner: 'primary', uploadedBy: 'primary', formNumber: 1, part: 'whole', caption: null,
      contentType: 'application/pdf', source };
    const seededClient = await runtime.seed();
    const clientLogin = ordinaryFileRequest ? await runtime.prepareBrowserSignIn(seededClient) : undefined;
    const client = clientLogin?.person ?? seededClient;
    // Only retained identities are recovered from the report. The missing
    // fixture answers, session and authority references are regenerated.
    const answers = { filingStatus: 'marriedFilingJointly', residenceState: 'TX', dependentCount: 0,
      guided: { questionnaireVersion: 3, hasDependents: 'no', wages: 'yes', employers: [{ id: source.id, name: null }],
        business: 'no', has1099Forms: 'no', joint: { spouseId: randomUUID(), spouseName: 'Fictional Texas Spouse',
          agreement: 'yes', maritalChange: 'no', differentStates: 'no', uploadChoice: 'primary',
          spouseIncome: { wages: 'no', business: 'no', has1099Forms: 'no' } } } };
    const intake = { taxFilingCaseId, taxYear: 2026, revision, updatedAt: sentAt.toISOString(), answers, documentReceipts: [fileReceipt] };
    const { resolveGuidedIntakeReview } = load('features/client-account/intake-review-model');
    const facts = resolveGuidedIntakeReview({ intake, files: [fileReceipt], checks: { identityApproved: true,
      consentAccepted: true, currentVersionIds: [versionId], failedUpload: false, fileChecks: { [versionId]: 'safe' } } });
    assert.ok(facts.gates.every(gate => gate.status === 'ready') && facts.requirements.every(requirement => requirement.status === 'complete'));
    const versions = load('server/tax-filing-cases/intake-versions');
    const scope = ordinary.buildOrdinaryIntakeEvidenceScope(intake, client.userId, 1, rule.id, profile.ruleSha256);
    const evidence = ordinaryEvidence(client.userId, scope);
    const authorityId = randomUUID();
    const ordinaryAuthority = { sha256: model.digest({ scope, evidence }), clientAccessRevision: 1, staffHandoff: true };
    const attemptId = randomUUID(), leaseToken = randomUUID();
    const preview = previewStorage ? {
      previewId: attemptId, sourceSha256: sha256, sourceSizeBytes: fileReceipt.receipt.sizeBytes, reconstructed: true,
      page: await previewStorage.publishDerivative(attemptId, 1, await renderRestoredStaffW2(pdf ?? restoredStaffW2(source, sha256))),
    } : undefined;
    const checkedPage = preview?.page ?? (preassignedEligibility || quotedReceipt ? {
      id: model.digest([attemptId, 1]), sha256: model.digest('fictional eligibility metadata'),
      page: 1, sizeBytes: 32, contentType: 'image/png',
    } : undefined);
    // The priced case receives both permissions only after the founder picks it up.
    const previewGrantId = preview && !staffControls ? randomUUID() : undefined;
    const savedAssignmentId = preassignedEligibility || jointApp ? randomUUID() : undefined;
    let unassigned;
    if (preassignedEligibility) {
      unassigned = (await runtime.prepareBrowserSignIn(await runtime.seed())).person;
      await owner.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES ($1,'staff','active')`, [unassigned.userId]);
      await owner.query(`INSERT INTO tax_filing_preparation_worker(user_id,membership_revision,scope_key,level)
        VALUES ($1,1,$2,'senior')`, [unassigned.userId, scopeKey]);
      await owner.query(`INSERT INTO tax_filing_preparation_access_review
        (id,user_id,membership_revision,scope_key,reference,worksite,expires_at,approved_at,
          approved_by_user_id,approved_by_session_id,approval_request_id)
        VALUES ($1,$2,1,$3,'Fictional eligibility','Owned disposable fixture',clock_timestamp()+interval '1 day',
          clock_timestamp(),$4,$5,$6)`, [randomUUID(), unassigned.userId, scopeKey, actors.primary.userId, actors.primary.sessionId, randomUUID()]);
    }
    await drizzle({ client: owner }).transaction(async transaction => {
      await transaction.execute(sql`INSERT INTO tax_filing_case (id,tax_year,created_by_user_id,creation_request_id,workflow_state)
        VALUES (${taxFilingCaseId},2026,${client.userId},${flow.registration.startRequestId},${jointApp || jointW2Replacement ? 'PREP_IN_PROGRESS'
          : preassignedEligibility ? 'STAFF_REVIEW' : 'READY_FOR_STAFF'})`);
      await transaction.execute(sql`INSERT INTO tax_filing_case_client_access (tax_filing_case_id,user_id,granted_by_user_id)
        VALUES (${taxFilingCaseId},${client.userId},${client.userId})`);
      await transaction.execute(sql`INSERT INTO tax_filing_case_intake (tax_filing_case_id,filing_status,residence_state,dependent_count,revision)
        VALUES (${taxFilingCaseId},'marriedFilingJointly','TX',0,${revision})`);
      await transaction.execute(sql`INSERT INTO tax_filing_case_guided_intake (tax_filing_case_id,guided_answers,document_receipts)
        VALUES (${taxFilingCaseId},${JSON.stringify(answers.guided)}::jsonb,${JSON.stringify([fileReceipt])}::jsonb)`);
      await transaction.execute(sql`SELECT id FROM tax_filing_case WHERE id=${taxFilingCaseId} FOR UPDATE`);
      await load('server/tax-filing-cases/document-safety').registerDocumentVersion(transaction, {
        taxFilingCaseId, uploaderUserId: client.userId, uploadRequestId, documentReceipt: fileReceipt,
      });
      await transaction.execute(sql`INSERT INTO tax_filing_case_document_processing_attempt
        (id,version_id,source_sha256,source_binding_sha256,attempt_number,policy_sha256,processor_id,lease_token,deadline_at)
        SELECT ${attemptId},id,sha256,source_binding_sha256,1,policy_sha256,'saved-staff-fixture',${leaseToken},
          clock_timestamp()+interval '120 seconds' FROM tax_filing_case_document_version WHERE id=${versionId}`);
      // Retained screening status came from the earlier joined run. This
      // disposable fixture publishes a newly rendered copy, not its original bytes.
      const now = checkedPage ? new Date((await transaction.execute(sql`SELECT clock_timestamp() AS now`)).rows[0].now).toISOString() : undefined;
      const provenance = checkedPage ? { schema: 1, inputSha256: sha256, inputSizeBytes: fileReceipt.receipt.sizeBytes,
        sourceContentType: fileReceipt.contentType, content: { verdict: 'valid', encrypted: false },
        scanner: { engine: 'clamav', version: 'reconstructed-fixture-not-new-scanner-proof', executableSha256: '1'.repeat(64),
          signatureSha256: '2'.repeat(64), signatureReceiptSha256: '3'.repeat(64), verdict: 'clean',
          signatureVerifiedAt: now, signaturePublishedAt: now },
        renderer: { name: preview ? 'reconstructed-fixture-poppler-pdftoppm' : 'fictional-eligibility-metadata',
          version: 'fixture-only', executableSha256: '4'.repeat(64) },
        pages: [{ id: checkedPage.id, sha256: checkedPage.sha256, verdict: 'clean', parsed: true }] }
        : { fixture: 'restored checked metadata only' };
      const manifest = checkedPage ? [checkedPage] : [{ fixture: 'no preview bytes' }];
      await transaction.execute(sql`INSERT INTO tax_filing_case_document_processing_result
        (attempt_id,version_id,source_sha256,source_binding_sha256,policy_sha256,processor_id,lease_token,
          outcome,reason,valid_until,provenance,derivative_manifest)
        SELECT id,version_id,source_sha256,source_binding_sha256,policy_sha256,processor_id,lease_token,
          'safe','clean',clock_timestamp()+interval '1 hour',${JSON.stringify(provenance)}::jsonb,
          ${JSON.stringify(manifest)}::jsonb FROM tax_filing_case_document_processing_attempt WHERE id=${attemptId}`);
      if (previewGrantId) {
        await transaction.execute(sql`INSERT INTO tax_filing_case_document_preview_grant
          (id,tax_filing_case_id,version_id,user_id,membership_revision,purpose,granted_by_user_id,grant_reason,expires_at)
          VALUES (${previewGrantId},${taxFilingCaseId},${versionId},${actors.staff.userId},1,'preview',${actors.primary.userId},
            'Fictional restored W-2 version only',clock_timestamp()+interval '1 hour')`);
        const safety = await load('server/tax-filing-cases/document-safety').readDocumentSafety(transaction, taxFilingCaseId, [fileReceipt]);
        assert.deepEqual(safety.map(file => [file.versionId, file.status, file.preview?.id]), [[versionId, 'safe', attemptId]]);
      }
      const selection = { intake, rule, previous: undefined,
        actorUserId: client.userId, actorSessionId: client.sessionId, requestId: randomUUID() };
      // The local pilot needs a local rule and mapping. Reconstruct those in this
      // empty database without upgrading the retained example to office authority.
      const selected = jointApp ? await jointApp.selectLocal(transaction, versions, selection)
        : await versions.adoptApprovedIntakeRuleSelection(transaction, selection);
      const projected = jointApp ? versions.projectIntakeRuleSelection(selected) : versions.projectApprovedIntakeRuleSelection(selected);
      const snapshot = { taxFilingCaseId, taxYear: 2026, revision, answers, files: [fileReceipt], draftFilesHash: model.digest([fileReceipt]),
        ...facts, checklistVersion: jointApp ? 'guided-local-v3' : 'guided-office-v3',
        versionSelection: load('server/tax-filing-cases/intake-guided').projectIntakeReviewVersions(projected),
        ...(!jointApp && { ordinaryAuthority }) };
      const reviewToken = model.digest(jointApp
        ? { review: snapshot, ruleSetVersion: selected.snapshot.ruleSetVersion, taxSlayerMappingVersion: selected.snapshot.taxSlayerMappingVersion }
        : jointW2Replacement || quotedReceipt
          ? { review: { ...snapshot, ordinaryAuthority: undefined }, ordinaryAuthority, rules: selected.snapshot.ruleSetVersion, mapping: null }
          : { review: snapshot, rules: selected.snapshot.ruleSetVersion });
      await transaction.execute(sql`INSERT INTO tax_filing_case_guided_intake_handoff
        (id,actor_user_id,actor_session_id,request_id,tax_filing_case_id,revision,review_token,snapshot,created_at)
        VALUES (${submissionId},${client.userId},${client.sessionId},${randomUUID()},${taxFilingCaseId},${revision},${reviewToken},
          ${JSON.stringify({ ...snapshot, reviewToken })}::jsonb,${sentAt.toISOString()}::timestamptz)`);
      await transaction.execute(sql`INSERT INTO tax_filing_case_intake_submission_versions
        (handoff_id,tax_filing_case_id,rule_selection_id,rule_set_version_id,tax_slayer_mapping_version_id,version_snapshot)
        VALUES (${submissionId},${taxFilingCaseId},${selected.id},${selected.ruleSetVersionId},${selected.taxSlayerMappingVersionId},${JSON.stringify(selected.snapshot)}::jsonb)`);
      if (jointApp) {
        await transaction.execute(sql`INSERT INTO tax_filing_case_intake_review_grant
          (tax_filing_case_id,reviewer_user_id,membership_revision,granted_by_user_id,grant_reason)
          VALUES (${taxFilingCaseId},${actors.staff.userId},1,${actors.primary.userId},'Fictional joint practice return')`);
        await transaction.execute(sql`INSERT INTO tax_filing_preparation_case
          (case_id,scope_key,review_mode,consent_current,readiness_current,primary_approver_id,backup_approver_id,operations_user_id)
          VALUES (${taxFilingCaseId},${scopeKey},'delegated',true,true,${actors.primary.userId},${actors.backup.userId},${actors.primary.userId})`);
        await transaction.execute(sql`INSERT INTO tax_filing_preparation_pickup
          (id,case_id,worker_id,worker_revision,state,requested_at,decided_at)
          SELECT ${savedAssignmentId},${taxFilingCaseId},${actors.staff.userId},1,'assigned',instant,instant
          FROM (SELECT clock_timestamp() AS instant) saved`);
        return;
      }
      await transaction.execute(sql`INSERT INTO tax_filing_case_intake_case_authority
        (id,tax_filing_case_id,approval_id,approval_revision,scope_sha256,evidence,verified_by_user_id,evidence_reference,starts_at,expires_at)
        VALUES (${authorityId},${taxFilingCaseId},${approvalId},1,${scope.scopeSha256},${JSON.stringify(evidence)}::jsonb,
          ${actors.primary.userId},${randomUUID()},clock_timestamp(),clock_timestamp()+interval '1 day')`);
      await transaction.execute(sql`INSERT INTO tax_filing_case_intake_review_grant
        (tax_filing_case_id,reviewer_user_id,membership_revision,granted_by_user_id,grant_reason)
        VALUES (${taxFilingCaseId},${actors.staff.userId},1,${actors.primary.userId},'Fictional restored Staff receipt')`);
      await transaction.execute(sql`INSERT INTO tax_filing_case_intake_staff_handoff
        (tax_filing_case_id,submission_id,case_authority_id,authority_sha256)
        VALUES (${taxFilingCaseId},${submissionId},${authorityId},${ordinaryAuthority.sha256})`);
      await transaction.execute(sql`INSERT INTO tax_filing_preparation_case
        (case_id,scope_key,review_mode,consent_current,readiness_current,primary_approver_id,backup_approver_id,operations_user_id)
        VALUES (${taxFilingCaseId},${scopeKey},'delegated',true,true,${primaryId},${backupId},${actors.primary.userId})`);
      if (savedAssignmentId && unassigned) {
        await transaction.execute(sql`INSERT INTO tax_filing_preparation_pickup
          (id,case_id,worker_id,worker_revision,state,requested_at,decided_at)
          SELECT ${savedAssignmentId},${taxFilingCaseId},${actors.staff.userId},1,'assigned',instant,instant
          FROM (SELECT clock_timestamp() AS instant) saved`);
        await transaction.execute(sql`INSERT INTO tax_filing_case_intake_review_grant
          (tax_filing_case_id,reviewer_user_id,membership_revision,granted_by_user_id,grant_reason)
          VALUES (${taxFilingCaseId},${unassigned.userId},1,${actors.primary.userId},'Fictional eligibility check')`);
        for (const { userId } of [actors.staff, unassigned]) {
          await allowFixtureW2Review(transaction, taxFilingCaseId, userId, source.id, versionId,
            jointW2Replacement && userId === actors.staff.userId);
        }
      }
    });
    if (jointApp) {
      await prepareReviewedReturnTables(owner, webRole, { practiceVerification: true });
      await jointApp.enroll(client, spouse);
      const staff = { ...actors.staff, assignmentId: savedAssignmentId, grantedByUserId: actors.primary.userId };
      const { jointTexasExample2026: example } = await import('../tax-practice.test.mjs');
      const pair = await registerReviewedReturnPracticePair({ owner, caseId: taxFilingCaseId, clientUserId: client.userId,
        documentRoot: jointApp.root, selection: { submissionId, documentVersionIds: [versionId] }, staff,
        jointPractice: { spouseUserId: spouse.userId, example, multipageReview: jointApp.multipageReview === true } });
      return { pair, example, staff, taxFilingCaseId, submissionId, versionId,
        service: load('server/tax-filing-cases/reviewed-return') };
    }
    const retained = async () => (await owner.query(`SELECT h.id,h.revision,h.snapshot,v.version_snapshot,s.authority_sha256
      FROM tax_filing_case_guided_intake_handoff h JOIN tax_filing_case_intake_submission_versions v ON v.handoff_id=h.id
      JOIN tax_filing_case_intake_staff_handoff s ON s.submission_id=h.id WHERE h.tax_filing_case_id=$1`, [taxFilingCaseId])).rows;
    const before = await retained();
    assert.equal(before.length, 1);
    const { headers, userId, sessionId } = actors.staff;
    const input = { taxFilingCaseId, submissionId };
    if (savedAssignmentId && unassigned) {
      // Keep all four sessions independent. The first three consumed the native
      // two-factor enrollment allowance for this loopback address.
      let jointW2;
      if (jointW2Replacement && !quotedReceipt && !requestFounder) {
        await delay(10_100);
        const enrolledSpouse = (await runtime.prepareBrowserSignIn(spouse)).person;
        const actor = ({ userId, sessionId, headers }) => ({ userId, sessionId, headers });
        jointW2 = { owner, load, origin, profile, approvalId, authorityId, pickupPolicy, scope, evidence, intake, fileReceipt,
          caseId: taxFilingCaseId, clientUserId: client.userId, clientAccessRevision: ordinaryAuthority.clientAccessRevision,
          uploadRequestId, client: actor(client), spouse: actor(enrolledSpouse), staff: actor(actors.staff), unassigned: actor(unassigned) };
        if (jointW2App) {
          assert.ok(seniorLogin?.person === actors.staff && webRole !== owner.options.user);
          const { email, password, getTotpCode } = seniorLogin;
          const database = new URL('postgresql://localhost:' + owner.options.port + '/postgres');
          database.username = webRole;
          database.searchParams.set('host', host);
          database.searchParams.set('sslmode', 'disable');
          // Keep the app's private login out of request parameters, spreads and reports.
          const primary = { email: clientLogin.email, password: clientLogin.password, getTotpCode: clientLogin.getTotpCode };
          Object.defineProperty(jointW2, 'app', { value: Object.freeze({ email, password, getTotpCode, primary, databaseUrl: database.href }) });
        }
      }
      const savedState = async () => (await owner.query(`SELECT c.workflow_state,c.revision,p.id,p.worker_id,p.ended_at,
        (SELECT count(*)::int FROM tax_filing_preparation_action a WHERE a.pickup_id=p.id) AS actions,
        (SELECT count(*)::int FROM tax_filing_preparation_fact_review r WHERE r.case_id=c.id) AS facts
        FROM tax_filing_case c JOIN tax_filing_preparation_pickup p ON p.case_id=c.id WHERE c.id=$1`, [taxFilingCaseId])).rows;
      const state = await savedState();
      return { ...input, versionId, revision, sourceId: source.id, assignmentId: savedAssignmentId,
        ...(jointW2 ? { jointW2 } : {}),
        ...(requestFounder ? { requestProof: { owner, load, pickupPolicy, approvalId, staff: actors.staff, unassigned } } : {}),
        ...(jointW2Replacement && quotedReceipt ? { correction: { load, rule, intake, fileReceipt, client, scope, evidence,
          worker: actors.staff, administrator: actors.primary, other: unassigned } } : {}),
        viewer: { userId, sessionId }, browserCookie: headers.get('cookie'),
        unassigned: { viewer: { userId: unassigned.userId, sessionId: unassigned.sessionId }, browserCookie: unassigned.headers.get('cookie') },
        ...(ordinaryFileRequest ? { recipient: { userId: client.userId, browserCookie: client.headers.get('cookie') } } : {}),
        async withdrawAuthority() {
          await drizzle({ client: owner }).transaction(async transaction => {
            await transaction.execute(sql`SELECT id FROM tax_filing_case WHERE id=${taxFilingCaseId} FOR UPDATE`);
            const changed = await transaction.execute(sql`UPDATE tax_filing_case_intake_case_authority
              SET revoked_at=clock_timestamp()
              WHERE id=${authorityId} AND revoked_at IS NULL RETURNING id`);
            assert.deepEqual(changed.rows, [{ id: authorityId }]);
          });
        },
        async verify(completion) {
          assert.deepEqual(await retained(), before);
          assert.deepEqual(state.map(row => [row.workflow_state, row.id, row.actions, row.facts]),
            [[jointW2Replacement ? 'PREP_IN_PROGRESS' : 'STAFF_REVIEW', savedAssignmentId, 0, 0]]);
          if (!completion) {
            assert.deepEqual(await savedState(), state);
            return;
          }
          assert.deepEqual(await savedState(), [{ ...state[0], workflow_state: 'READY_FOR_MANUAL_PREP',
            revision: state[0].revision + 1, actions: 1 }]);
          const actions = (await owner.query(`SELECT actor_user_id,actor_session_id,request_id,operation,input_id,pickup_id,
            payload_hash,occurred_at FROM tax_filing_preparation_action WHERE pickup_id=$1`, [savedAssignmentId])).rows;
          assert.equal(actions.length, 1);
          const [{ payload_hash: payloadHash, occurred_at: occurredAt, ...action }] = actions;
          assert.match(payloadHash, /^[a-f0-9]{64}$/);
          assert.equal(occurredAt.toISOString(), completion.confirmedAt);
          assert.deepEqual(action, { actor_user_id: userId, actor_session_id: sessionId, request_id: completion.requestId,
            operation: 'confirmCompleteness', input_id: submissionId, pickup_id: savedAssignmentId });
        } };
    }
    if (quotedReceipt) admitted.set(taxFilingCaseId, { id: authorityId, userId: client.userId, file: fileReceipt, scope, evidence });
    if (assignedFounder) {
      // An Admin label and the exact Intake grant alone cannot qualify a preparer.
      const refused = await staffRequest({ pathname: '/api/staff-workspace/preparation', method: 'POST', headers,
        body: { operation: 'pickup', input: { caseId: taxFilingCaseId, requestId: randomUUID(),
          expectedViewerUserId: userId, expectedViewerSessionId: sessionId } } });
      assert.equal(refused.status, 403);
      await retainFounder(actors.staff);
    }
    const queue = await staffRequest({ pathname: '/api/staff-workspace/preparation', method: 'POST', headers, body: { operation: 'read' } });
    assert.equal(queue.status, 200);
    assert.ok(queue.value.data.available.some(row => row.caseId === taxFilingCaseId));
    const denied = await staffRequest({ pathname: '/api/staff/intake-submissions', method: 'POST', headers,
      body: { operation: 'read', input } });
    assert.equal(denied.status, 403);
    return { ...input, versionId, revision, viewer: { userId, sessionId }, browserCookie: headers.get('cookie'),
      ...(quotedReceipt ? { payer: client, spouseUserId: spouse.userId, sourceId: source.id } : {}),
      ...(preview ? { preview } : {}),
      ...(previewGrantId ? { async revokeCheckedPreview() {
        const changed = await owner.query(`UPDATE tax_filing_case_document_preview_grant
          SET revoked_at=clock_timestamp(),revoked_by_user_id=$2,revocation_reason='Synthetic exact preview withdrawal'
          WHERE id=$1 AND tax_filing_case_id=$3 AND version_id=$4 AND revoked_at IS NULL RETURNING id`,
        [previewGrantId, actors.primary.userId, taxFilingCaseId, versionId]);
        assert.deepEqual(changed.rows, [{ id: previewGrantId }]);
      } } : {}),
      async verify({ assignmentId }) {
        assert.match(assignmentId, uuid);
        assert.deepEqual(await retained(), before, 'Pickup must leave the saved receipt, file and companion snapshot unchanged.');
        const [row] = (await owner.query(`SELECT f.workflow_state,p.id,p.worker_id,p.state,p.ended_at,
          (SELECT count(*)::int FROM tax_filing_preparation_action a WHERE a.pickup_id=p.id AND a.operation='pickup') AS pickups
          FROM tax_filing_case f JOIN tax_filing_preparation_pickup p ON p.case_id=f.id WHERE f.id=$1`, [taxFilingCaseId])).rows;
        assert.deepEqual(row, { workflow_state: 'STAFF_REVIEW', id: assignmentId, worker_id: userId, state: 'assigned', ended_at: null, pickups: 1 });
        return { ...input, versionId, revision, assignmentId, unchanged: true };
      } };
  }
  async function readOrdinaryStaffPickup(input) {
    assert.deepEqual(Object.keys(input).sort(), ['selectedVersionIds', 'submissionId', 'taxFilingCaseId']);
    const { taxFilingCaseId: caseId, submissionId, selectedVersionIds } = input, current = admitted.get(caseId);
    assert.ok(current);
    const saved = (await owner.query(`SELECT h.snapshot, s.case_authority_id FROM tax_filing_case_guided_intake_handoff h
      JOIN tax_filing_case_intake_staff_handoff s ON s.tax_filing_case_id=h.tax_filing_case_id AND s.submission_id=h.id
      WHERE h.tax_filing_case_id=$1 AND h.id=$2`, [caseId, submissionId])).rows;
    assert.equal(saved.length, 1); assert.equal(saved[0].case_authority_id, current.id);
    assert.deepEqual(saved[0].snapshot.files.map(file => file.versionId), selectedVersionIds);
    assert.deepEqual(selectedVersionIds, [current.file.versionId]);
    assert.equal(saved[0].snapshot.ordinaryAuthority.clientAccessRevision, current.scope.clientAccessRevision);
    const headers = actors.staff.headers, viewer = { userId: actors.staff.userId, sessionId: actors.staff.sessionId };
    const queue = await staffRequest({ pathname: '/api/staff-workspace/preparation', method: 'POST', headers,
      body: { operation: 'read' } });
    assert.equal(queue.status, 200);
    return { saved: saved[0].snapshot, headers, viewer, queue: queue.value.data };
  }
  async function prepareOrdinaryStaffBrowser(input) {
    const { headers, viewer, queue } = await readOrdinaryStaffPickup(input);
    assert.ok(queue.available.some(row => row.caseId === input.taxFilingCaseId && row.level === 'senior'));
    assert.ok(!queue.mine.some(row => row.caseId === input.taxFilingCaseId));
    return { viewer, browserCookie: headers.get('cookie') };
  }
  async function recordQuotedDraft({ taxFilingCaseId: caseId, submissionId, selectedVersionIds }, started,
    primary, spouseLogin, agreedPreparationFeeCents) {
    const clientUserId = primary.userId, spouseUserId = spouseLogin.person.userId;
    const { jointTexasExample2026: sample } = await import('../tax-practice.test.mjs');
    const example = { ...sample, recordValues: { ...sample.recordValues, agreedPreparationFeeCents } };
    const { results } = example.recordValues;
    const documentRoot = path.join(host, 'native-private-documents');
    await mkdir(documentRoot, { mode: 0o700, recursive: true });
    await prepareReviewedReturnTables(owner, webRole, { practiceVerification: !!approvedReceipt });
    const staff = actors.staff;
    const pair = await registerReviewedReturnPracticePair({ owner, documentRoot, caseId, clientUserId,
      selection: { submissionId, documentVersionIds: selectedVersionIds },
      staff: { userId: staff.userId, assignmentId: started.assignmentId, grantedByUserId: actors.primary.userId },
      jointPractice: { spouseUserId, example, multipageReview: true, approve: !!approvedReceipt } });
    // The fixture's uncompressed PDFs and local custody stand in for a provider export.
    async function verifyCopy(artifact) {
      const bytes = await readFile(path.join(documentRoot, 'reviewed-return', artifact.artifactVersionId + '.pdf'));
      assert.equal(bytes.length, artifact.sizeBytes);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256);
      const source = bytes.toString('latin1');
      assert.match(source, /Practice refund: \$1,000\.00/);
      assert.doesNotMatch(source, /fee|\$150\.00/i);
      return source.match(/\/Type \/Page\b/g).length;
    }
    const returnPages = await verifyCopy(pair.returnCopy), formPages = await verifyCopy(pair.form8879);
    const policy = { practiceCases: [], deployment: {
      scopes: [{ scopeKey, taxYear: example.taxYear, requiredStateCodes: example.expectedServerRequiredStateCodes }],
      admitsArtifact(row) {
        const expected = { 'return-copy': pair.returnCopy, 'form-8879': pair.form8879 }[row.kind];
        return !!expected && row.caseId === caseId && row.sourceSubmissionId === submissionId
          && row.preparedPackageId === pair.preparedPackageId && row.artifactId === expected.artifactId
          && row.artifactVersionId === expected.artifactVersionId && row.sizeBytes === expected.sizeBytes
          && row.sha256 === expected.sha256 && row.contentType === expected.contentType
          && row.storageLocator.provider === 'local-reviewed-return' && row.storageLocator.artifactVersionId === row.artifactVersionId;
      },
    } };
    const service = load('server/tax-filing-cases/reviewed-return');
    const viewer = { taxFilingCaseId: caseId, expectedViewerUserId: staff.userId, expectedViewerSessionId: staff.sessionId };
    const first = await service.readStaffReviewedReturn(staff.headers, viewer, policy);
    assert.equal(first.record, null);
    assert.equal(first.caseRevision, started.caseRevision);
    const select = ({ artifactId, artifactVersionId }) => ({ artifactId, artifactVersionId });
    const save = { ...viewer, action: 'record', requestId: randomUUID(),
      expectedCaseRevision: first.caseRevision, expectedReviewRevision: 0, expectedReturnVersionId: null,
      sourceSubmissionId: submissionId, results, agreedPreparationFeeCents,
      returnCopy: select(pair.returnCopy), form8879: select(pair.form8879) };
    const write = command => service.recordStaffReviewedReturn(staff.headers, command, policy);
    const priceConflict = error => error.statusCode === 409 && error.body?.code === 'RETURN_CHANGED';
    if (quotedReceipt && (!approvedReceipt || testQuoteHistory)) {
      await assert.rejects(write({ ...save, agreedPreparationFeeCents: agreedPreparationFeeCents + 1 }), priceConflict);
    }
    const saved = await write(save);
    const { record, sourceMatchesCurrent } = await service.readStaffReviewedReturn(staff.headers, viewer, policy);
    assert.equal(sourceMatchesCurrent, true);
    assert.equal(record.phase, 'draft');
    assert.equal(record.approval, null);
    const { version } = record;
    assert.equal(version.source.sourceSubmissionId, submissionId);
    assert.deepEqual(version.source.sourceDocumentVersionIds, selectedVersionIds);
    assert.deepEqual(version.returnCopy, pair.returnCopy);
    assert.deepEqual(version.form8879, pair.form8879);
    assert.deepEqual(version.results, results);
    assert.equal(version.agreedPreparationFeeCents, agreedPreparationFeeCents);
    if (quotedReceipt && (!approvedReceipt || testQuoteHistory)) {
      assert.equal(record.reviewRevision, 1);
      const edit = { ...save, expectedReviewRevision: record.reviewRevision, expectedReturnVersionId: version.returnVersionId };
      for (const amount of [null, agreedPreparationFeeCents + 1]) {
        await assert.rejects(write({ ...edit, requestId: randomUUID(), agreedPreparationFeeCents: amount }), priceConflict);
      }
      assert.deepEqual(await write(save), saved);
      assert.deepEqual((await service.readStaffReviewedReturn(staff.headers, viewer, policy)).record, record);
    }
    const prepared = { sourceSubmissionId: submissionId, agreedPreparationFeeCents: version.agreedPreparationFeeCents,
      federalRefundCents: version.results[0].amountCents, returnPages, formPages };
    if (!approvedReceipt) return { prepared };
    let approved = record;
    for (const action of ['submit-review', 'approve']) {
      await write({ ...viewer, action, requestId: randomUUID(), expectedCaseRevision: first.caseRevision,
        expectedReviewRevision: approved.reviewRevision, expectedReturnVersionId: version.returnVersionId });
      const next = await service.readStaffReviewedReturn(staff.headers, viewer, policy);
      assert.equal(next.sourceMatchesCurrent, true);
      assert.deepEqual(next.record.version, version);
      assert.equal(next.record.phase, action === 'approve' ? 'approved' : 'in-review');
      approved = next.record;
    }
    assert.equal(approved.approval.actorUserId, staff.userId);
    const approvedContext = { runtime, policy, caseId, operatorUserId: actors.primary.userId,
      record: approved, primary, staff, assertAcceptedPreparationFee: service.assertAcceptedPreparationFee };
    return { prepared, approvedContext };
  }
  const testQuoteHistory = quotedReceipt && process.env.JAMBO_TEST_SECTION === 'preparation-quoted-return';
  async function continueOrdinaryPreparationFromQuote(input, clientHeaders) {
    assert.ok((documents || quotedReceipt) && configureQuoteDeployment, 'Use the active ordinary document fixture.');
    const { queue } = await readOrdinaryStaffPickup(input);
    const { taxFilingCaseId: caseId, submissionId } = input;
    const current = admitted.get(caseId);
    const payer = await runtime.resolveCurrentSession(clientHeaders);
    assert.equal(payer?.userId, current.userId);
    const assignments = queue.mine.filter(row => row.caseId === caseId && row.state === 'assigned');
    assert.equal(assignments.length, 1);
    const assignmentId = assignments[0].id;
    const staffPath = '/api/staff-workspace/preparation', clientPath = '/api/account/intake';
    const intake = load('app/api/account/intake/route').POST;
    const staff = actors.staff, founder = actors.primary;
    async function post(pathname, actor, operation, command = {}, expected = 200) {
      const response = await (pathname === staffPath ? preparation : intake)(request(pathname, 'POST', actor.headers, {
        operation, input: { taxFilingCaseId: caseId, submissionId, expectedViewerUserId: actor.userId,
          expectedViewerSessionId: actor.sessionId, ...command },
      }));
      const result = await json(response);
      assert.equal(result.status, expected, `${operation} returned ${result.status} ${result.value.code ?? ''}`);
      if (expected === 403) assert.deepEqual(Object.keys(result.value), ['code']);
      return result.value.data;
    }
    async function readReceipt() {
      const response = await json(await intake(request(clientPath, 'POST', clientHeaders, {
        operation: 'read-submission-receipt', input: { taxFilingCaseId: caseId, submissionId },
      })));
      assert.equal(response.status, 200);
      return response.value.data.confirmation;
    }
    const receipt = await readReceipt();
    assert.equal(receipt.id, submissionId);
    assert.equal(receipt.mode, 'ordinary');
    const selection = { sourceId: current.file.source.id, documentVersionId: current.file.versionId };
    // A real pickup does not itself grant access to the form or its checked page.
    await drizzle({ client: owner }).transaction(async transaction => {
      const assigned = await transaction.execute(sql`SELECT id FROM tax_filing_preparation_pickup
        WHERE id=${assignmentId} AND case_id=${caseId} AND worker_id=${staff.userId} AND worker_revision=1
          AND state='assigned' AND ended_at IS NULL FOR UPDATE`);
      assert.equal(assigned.rows.length, 1);
      await allowFixtureW2Review(transaction, caseId, staff.userId, selection.sourceId, selection.documentVersionId, staffControls);
    });
    let review = await post(staffPath, staff, 'readFactsAdmission', selection);
    assert.equal(review.assignmentId, assignmentId);
    const terms = preparationQuoteFixtureTerms();
    const settings = { approvalId, founderUserId: founder.userId, ...terms };
    await installPreparationQuoteFixture(owner, webRole, { routes: true });
    configureQuoteDeployment(JSON.stringify(settings));
    if (review.status === 'human-review-required') {
      await post(staffPath, staff, 'confirmCompleteness', { ...selection, assignmentId, requestId: randomUUID(),
        expectedCaseRevision: review.caseRevision, expectedReviewToken: review.reviewToken, confirmed: true });
      review = await post(staffPath, staff, 'readFactsAdmission', selection);
    }
    assert.equal(review.status, 'human-review-complete');
    const { latestQuoteId, currentTerms } = await post(staffPath, staff, 'readStaffPreparationQuote');
    assert.equal(latestQuoteId, null);
    assert.deepEqual(currentTerms, terms);
    const decision = quote => ({ requestId: randomUUID(), confirmed: true, quote });
    const payerActor = { ...payer, headers: clientHeaders };
    const start = quote => ({ ...selection, assignmentId, requestId: randomUUID(),
      expectedCaseRevision: review.caseRevision, expectedReviewToken: review.reviewToken, confirmed: true, quote });
    const price = { requestId: randomUUID(), expectedLatestQuoteId: latestQuoteId, amountCents: 15000,
      expectedTermsId: currentTerms.termsId, expectedTermsSha256: currentTerms.termsSha256 };
    let prior;
    if (assignedFounder && testQuoteHistory) {
      await post(staffPath, founder, 'proposePreparationQuote', price, 403);
      await post(staffPath, staff, 'proposePreparationQuote', { ...price, expectedTermsId: randomUUID() }, 409);
      assert.equal((await post(staffPath, staff, 'readStaffPreparationQuote')).latestQuoteId, null);
      const original = await post(staffPath, staff, 'proposePreparationQuote', { ...price, requestId: randomUUID(), amountCents: 15500 });
      const initial = await post(clientPath, payerActor, 'read-preparation-quote');
      assert.equal(initial.approvalId, original.eventId);
      prior = decision(initial.reference);
      await post(clientPath, payerActor, 'accept-preparation-quote', prior);
      price.expectedLatestQuoteId = original.eventId;
    }
    const proposed = await post(staffPath, staff, 'proposePreparationQuote', price);
    assert.equal(proposed.kind, assignedFounder ? 'founder-offer' : 'proposal');
    const { quote: draft } = assignedFounder ? await post(staffPath, staff, 'readStaffPreparationQuote')
      : await post(staffPath, founder, 'readFounderPreparationQuote');
    assert.equal(draft.reference.quoteId, proposed.eventId);
    if (testQuoteHistory) {
      assert.deepEqual(await post(staffPath, staff, 'proposePreparationQuote', price), proposed);
      await post(staffPath, staff, 'approvePreparationQuote', decision(draft.reference), 403);
    }
    if (assignedFounder) {
      assert.equal(draft.approvalId, proposed.eventId);
    } else {
      assert.equal(draft.state, 'proposed');
      assert.equal(await post(clientPath, payerActor, 'read-preparation-quote'), null);
      await post(staffPath, founder, 'approvePreparationQuote', decision(draft.reference));
    }
    const offer = await post(clientPath, payerActor, 'read-preparation-quote');
    assert.equal(offer.state, 'approved'); assert.deepEqual(offer.reference, draft.reference);
    assert.equal(offer.termsText, terms.termsText);
    if (prior) {
      await post(clientPath, payerActor, 'accept-preparation-quote', prior, 409);
      await post(staffPath, staff, 'startPreparing', start(prior.quote), 409);
      await post(staffPath, staff, 'startPreparing', start(offer.reference), 403);
      assert.deepEqual((await post(staffPath, staff, 'readFactsAdmission', selection)).startReadiness, { canStart: false });
    }
    const spouseLogin = await runtime.prepareBrowserSignIn(spouse);
    const other = spouseLogin.person;
    assert.equal(other.userId, current.evidence.spouse.taxpayerUserId);
    assert.notEqual(other.userId, payer.userId);
    await post(clientPath, other, 'read-preparation-quote', {}, 403);
    const accept = decision(offer.reference);
    if (testQuoteHistory) await post(clientPath, other, 'accept-preparation-quote', accept, 403);
    const acceptance = await post(clientPath, payerActor, 'accept-preparation-quote', accept);
    const accepted = await post(clientPath, payerActor, 'read-preparation-quote');
    assert.equal(accepted.state, 'accepted'); assert.deepEqual(accepted.reference, offer.reference);
    const command = start(accepted.reference);
    if (testQuoteHistory) {
      assert.deepEqual(await post(clientPath, payerActor, 'accept-preparation-quote', accept), acceptance);
      assert.deepEqual((await post(staffPath, staff, 'readFactsAdmission', selection)).startReadiness,
        { canStart: true, quote: accepted.reference });
      await post(staffPath, staff, 'startPreparing', { ...command, assignmentId: randomUUID() }, 409);
    }
    const started = await post(staffPath, staff, 'startPreparing', command);
    if (testQuoteHistory) {
      assert.deepEqual(await post(staffPath, staff, 'startPreparing', command), started);
      await post(staffPath, staff, 'startPreparing', start(accepted.reference), 409);
      if (assignedFounder) {
        const reopened = await post(staffPath, staff, 'readFactsAdmission', selection);
        assert.equal(reopened.status, 'preparation-started');
        assert.deepEqual(reopened.startReceipt, started);
        assert.deepEqual(reopened.startReadiness, { canStart: false });
        await post(staffPath, founder, 'readFactsAdmission', selection, 403);
      }
    }
    assert.equal(started.quoteId, accepted.reference.quoteId);
    assert.equal(started.taxFilingCaseId, caseId); assert.equal(started.submissionId, submissionId);
    assert.equal(started.assignmentId, assignmentId); assert.equal(started.workflowState, 'PREP_IN_PROGRESS');
    // Follow the saved Start to the accepted price, with a separate approval for Staff.
    const { rows } = await owner.query(`SELECT p.id AS "quoteId",p.revision,p.amount_cents::int AS "amountCents",
        p.currency,p.terms_id AS "termsId",p.terms_sha256 AS "termsSha256"
      FROM tax_filing_preparation_action a
      JOIN tax_filing_preparation_quote_event e ON e.id=a.input_id AND e.kind='acceptance'
      JOIN tax_filing_preparation_quote_event b ON b.id=e.previous_id AND b.kind=e.previous_kind
      JOIN tax_filing_preparation_quote_event p ON
        (b.kind='approval' AND p.id=b.previous_id AND p.kind='proposal') OR (b.kind='founder-offer' AND p.id=b.id)
      WHERE a.operation='admitFacts' AND a.pickup_id=$1 AND a.request_id=$2 AND e.id=$3
        AND p.case_id=$4 AND p.submission_id=$5 AND p.assignment_id=a.pickup_id AND p.payer_user_id=$6
        AND e.actor_user_id=$6 AND a.actor_user_id=$7 AND b.actor_user_id=$8`,
    [assignmentId, started.requestId, acceptance.eventId, caseId, submissionId, payer.userId, staff.userId,
      assignedFounder ? staff.userId : founder.userId]);
    assert.deepEqual(rows, [accepted.reference]);
    const agreedPreparationFeeCents = rows[0].amountCents;
    assert.deepEqual(await readReceipt(), receipt);
    const draftResult = await recordQuotedDraft(input, started, payerActor, spouseLogin, agreedPreparationFeeCents);
    if (!approvedReceipt) assert.deepEqual(await readReceipt(), receipt);
    return { started, acceptance, quote: accepted.reference, agreedPreparationFeeCents, ...draftResult,
      primaryUserId: payer.userId, spouseUserId: other.userId, spouseQuoteWithheld: true };
  }
  async function pickupOrdinarySubmission(input) {
    const { taxFilingCaseId: caseId, submissionId, selectedVersionIds } = input;
    const { saved, headers, viewer, queue } = await readOrdinaryStaffPickup(input);
    const previous = picked.get(caseId);
    if (!previous) assert.ok(queue.available.some(row => row.caseId === caseId));
    const command = previous?.command ?? { caseId, requestId: randomUUID(),
      expectedViewerUserId: viewer.userId, expectedViewerSessionId: viewer.sessionId };
    const pickup = await staffRequest({ pathname: '/api/staff-workspace/preparation', method: 'POST', headers,
      body: { operation: 'pickup', input: command } });
    assert.equal(pickup.status, 200); assert.deepEqual(pickup.value.data.viewer, viewer);
    const assignmentId = pickup.value.data.id;
    if (previous) assert.equal(assignmentId, previous.assignmentId);
    const replay = await staffRequest({ pathname: '/api/staff-workspace/preparation', method: 'POST', headers,
      body: { operation: 'pickup', input: command } });
    assert.deepEqual(replay, pickup);
    const listed = await staffRequest({ pathname: '/api/staff/intake-submissions', method: 'POST', headers,
      body: { operation: 'listPage', input: { limit: 25 } } });
    assert.equal(listed.status, 200); assert.ok(listed.value.data.submissions.some(row => row.id === submissionId && row.mode === 'ordinary'));
    const detail = await staffRequest({ pathname: '/api/staff/intake-submissions', method: 'POST', headers,
      body: { operation: 'read', input: { taxFilingCaseId: caseId, submissionId } } });
    assert.equal(detail.status, 200); assert.deepEqual(detail.value.data.viewer, viewer);
    assert.deepEqual(detail.value.data.submission.review.files.map(file => file.versionId), selectedVersionIds);
    assert.deepEqual((await owner.query('SELECT snapshot FROM tax_filing_case_guided_intake_handoff WHERE id=$1', [submissionId])).rows[0].snapshot,
      saved);
    picked.set(caseId, { command, assignmentId });
    return { submissionId, assignmentId, viewer, browserCookie: actors.staff.headers.get('cookie') };
  }
  async function forStaffBrowser({ saved, pickup, approvedContext, resources }) {
    const { taxFilingCaseId, submissionId, sourceId, versionId, revision, preview } = saved;
    const { viewer, assignmentId, browserCookie } = pickup;
    const { handler, verifyPayment, ...fees } = await prepareStaffFeeControls({ owner, webRole, origin, load, approvedContext, resources });
    const { ordinaryReplacementAuthority } = load('server/tax-filing-cases/ordinary-intake-authority');
    const scope = { taxFilingCaseId, submissionId, sourceId, documentVersionId: versionId };
    const { createPreparationRequestHandler } = load('server/tax-filing-cases/preparation-handler');
    const attachments = createPreparationRequestHandler({ origin, ordinaryPickup: pickupPolicy,
      jointReplacement: { approvalId, scope, authority: (phase, id) => ordinaryReplacementAuthority(approvalId, scope, phase, id) },
      getOrdinaryPreviewStorage: async () => ({ readDerivative: previewStorage.readDerivative }) });
    const readReceipt = async () => (await owner.query(`SELECT id,review_token,snapshot FROM tax_filing_case_guided_intake_handoff
      WHERE tax_filing_case_id=$1`, [taxFilingCaseId])).rows;
    const original = await readReceipt();
    assert.deepEqual(original.map(row => row.id), [submissionId]);
    return Object.freeze({ taxFilingCaseId, submissionId, versionId, revision, sourceId, preview,
      assignmentId, viewer, browserCookie, ...fees,
      async request(input) {
        const { pathname, method, headers, body } = input;
        const operation = (typeof body === 'string' && body ? JSON.parse(body) : body)?.operation;
        if (pathname === '/api/tax-filing-cases/reviewed-return') {
          assert.ok(method === 'POST' && ['staffRead', 'preparationFeeStaffRead', 'preparationFeeStaffOffers',
            'preparationFeeStaffWrite'].includes(operation));
          return json(await handler(request(pathname, method, headers, body)));
        }
        if (pathname === '/api/staff-workspace/preparation' && method === 'POST'
          && ['listAttachments', 'previewAttachment', 'requestReplacement'].includes(operation)) {
          return json(await attachments(request(pathname, method, headers, body)));
        }
        return staffRequest(input);
      },
      async verify() {
        const payment = await verifyPayment();
        const { rows } = await owner.query(`SELECT id, submission_id, predecessor_version_id, requesting_user_id,
          requesting_session_id, assignment_id, source_id FROM tax_filing_case_intake_page_request WHERE tax_filing_case_id=$1`,
        [taxFilingCaseId]);
        assert.equal(rows.length, 1);
        const [{ id: replacementRequestId, ...recorded }] = rows;
        assert.deepEqual(recorded, { submission_id: submissionId, predecessor_version_id: versionId,
          requesting_user_id: viewer.userId, requesting_session_id: viewer.sessionId, assignment_id: assignmentId, source_id: sourceId });
        assert.deepEqual(await readReceipt(), original);
        return { ...payment, replacementRequestId, unchanged: true };
      },
    });
  }
  return Object.freeze({ approvalId, scopeKey, forOwnReview: selected.forOwnReview,
    ...(staffControls ? { staffControls: forStaffBrowser } : {}),
    admitOrdinaryReviewEvidence, prepareOrdinaryStaffBrowser, pickupOrdinarySubmission, restoreSavedStaffReceipt,
    ...(configureQuoteDeployment ? { continueOrdinaryPreparationFromQuote } : {}),
    ordinaryStaffRequest: staffRequest });
}

// Only load approved modules. Reuse the isolated runtime's native cookie identity and restricted pool.
async function loader(names, replacements = new Map(), origin, questions = false, normalMock = false, features, configuredCaseIds = [], realDocumentConfiguration) {
  const compiled = new Map();
  // These are imported schema definitions, not permission to migrate the
  // frozen legacy prefix or to compile arbitrary repository modules.
  const schemaDependencies = names.includes('database/tax-filing-case-intake-submissions')
    ? ['database/tax-filing-case-document-safety', 'database/tax-filing-case-preparation'] : [];
  const serviceDependencies = names.includes('server/tax-filing-cases/intake')
    ? ['server/tax-filing-cases/document-model', 'features/client-account/intake-contracts'] : [];
  for (const name of new Set([...names, ...schemaDependencies, ...serviceDependencies])) {
    let source = await readFile(file(name), 'utf8');
    const pin = realDocumentConfiguration?.processorProfileSha256;
    if (pin !== undefined && name === 'server/tax-filing-cases/intake-document-runtime') {
      assert.match(pin, /^[0-9a-f]{64}$/);
      const profilePin = /const processorProfileSha256 = '[0-9a-f]{64}';/;
      assert.match(source, profilePin);
      // Only the isolated fixture compiles with this explicit verified profile.
      source = source.replace(profilePin, `const processorProfileSha256 = '${pin}';`);
    }
    compiled.set(file(name), ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
      fileName: file(name),
    }).outputText);
  }
  const modules = new Map();
  function load(filename) {
    if (replacements.has(filename)) return replacements.get(filename);
    if (modules.has(filename)) return modules.get(filename).exports;
    assert.ok(compiled.has(filename), `Unapproved intake fixture import: ${filename}`);
    const entry = { exports: {} }; modules.set(filename, entry);
    const require = name => {
      if (name === 'server-only') return {};
      if (realDocumentConfiguration?.ordinaryFileRequest && filename === file('app/api/account/intake/documents/route')
        && name === 'next/server') return { after: callback => realDocumentConfiguration.jointWorker?.after.push(callback) };
      if (name.startsWith('@/')) return load(file(name.slice(2)));
      if (name === './intake-file-records.mjs') return appRequire(path.join(app, 'src/server/tax-filing-cases/intake-file-records.mjs'));
      if (filename === file('configuration/customer-release') && name === '../../scripts/customer-release-target.mjs') {
        return appRequire(path.join(app, 'scripts/customer-release-target.mjs'));
      }
      if (!name.startsWith('.')) return appRequire(name);
      if (name.endsWith('.ts')) {
        const target = path.resolve(path.dirname(filename), name);
        assert.ok(compiled.has(target) || replacements.has(target), `Unapproved intake fixture import: ${name}`);
        return load(target);
      }
      if (name.endsWith('.js')) {
        const base = path.resolve(path.dirname(filename), name.slice(0, -3));
        const target = [`${base}.ts`, `${base}.tsx`].find(candidate => compiled.has(candidate) || replacements.has(candidate));
        assert.ok(target, `Unapproved intake fixture import: ${name}`);
        return load(target);
      }
      return load(path.resolve(path.dirname(filename), `${name}.ts`));
    };
    const reviewedReturnModules = realDocumentConfiguration?.reviewedReturn ? [file('server/tax-filing-cases/preparation-pilot'),
      file('server/tax-filing-cases/reviewed-return-handler'), file('server/authentication/own-dashboard')] : [];
    const jointWorker = realDocumentConfiguration?.jointWorker && [file('server/tax-filing-cases/preparation-pilot'),
      file('server/tax-filing-cases/staff-intake-submission-policy'), file('server/tax-filing-cases/intake-document-runtime'),
      file('app/api/account/intake/documents/route')].includes(filename) ? realDocumentConfiguration.jointWorker : undefined;
    const freshDashboard = realDocumentConfiguration?.freshCustomer && filename === file('server/authentication/own-dashboard');
    const readQuoteDeployment = realDocumentConfiguration?.readPreparationQuoteDeployment;
    const quoteModule = readQuoteDeployment && ['app/api/account/intake/route', 'app/api/staff-workspace/preparation/route',
      'server/tax-filing-cases/preparation-quote'].some(name => filename === file(name));
    if (jointWorker || quoteModule || [file('configuration/authentication-access'), file('app/api/account/intake/route'),
      file('server/tax-filing-cases/intake-document-runtime'),
      ...(realDocumentConfiguration?.ordinaryStaffHandoff ? [file('server/tax-filing-cases/ordinary-intake-review-runtime'),
        file('server/tax-filing-cases/staff-intake-submission-policy'), file('app/api/staff-workspace/preparation/route')] : []),
      ...(realDocumentConfiguration?.privateFileRequests || realDocumentConfiguration?.ordinaryFileRequest
        ? [file('server/tax-filing-cases/private-file-requests'), file('app/api/account/intake/documents/route')] : []),
      ...reviewedReturnModules, ...(freshDashboard ? [filename] : []),
      ...(realDocumentConfiguration ? [file('server/tax-filing-cases/intake-mock-runtime')] : [])].includes(filename)) {
      const reviewedReturnModule = reviewedReturnModules.includes(filename);
      const nativeBrowser = realDocumentConfiguration?.freshCustomer === true
        || realDocumentConfiguration?.reviewReadyMail === true || realDocumentConfiguration?.filingUpdateMail === true
        || realDocumentConfiguration?.jointPracticeReturn === true
        || realDocumentConfiguration?.originalDocumentExport === true || realDocumentConfiguration?.privateFileRequests === true;
      const separateNoticeQueues = realDocumentConfiguration?.documentRequestMail === true
        && filename === file('server/tax-filing-cases/intake-document-runtime');
      const environment = { NODE_ENV: reviewedReturnModule || nativeBrowser ? 'development' : 'production',
        BETTER_AUTH_URL: reviewedReturnModule ? realDocumentConfiguration.publicOrigin : origin,
        HOSTNAME: 'localhost', PORT: nativeBrowser ? new URL(origin).port : '3000',
        ...(nativeBrowser ? { JAMBO_LOCAL_AUTH_ENABLED: 'true' } : {}),
        ...(jointWorker ? { JAMBO_LOCAL_PREPARATION_ENABLED: 'true', DATABASE_URL: jointWorker.databaseUrl,
          JAMBO_DOCUMENT_WAKE_SOCKET_PATH: jointWorker.socketPath,
          JAMBO_LOCAL_JOINT_W2_REPLACEMENT: JSON.stringify({ ...jointWorker.selection, approvalId: realDocumentConfiguration.ordinaryApprovalId }) }
          : realDocumentConfiguration?.ordinaryStaffHandoff
          ? { JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID: realDocumentConfiguration.ordinaryApprovalId,
            JAMBO_INTAKE_DOCUMENT_DEPLOYMENT: 'isolated-fixture-owned-versioned-storage' } : {}),
        ...(realDocumentConfiguration?.ordinaryFileRequest && !realDocumentConfiguration.jointWorker ? { JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED: 'true' } : {}),
        ...(realDocumentConfiguration?.privateFileRequests ? { JAMBO_LOCAL_PRIVATE_FILE_REQUEST_CASE_ID: realDocumentConfiguration.caseIds[0] } : {}),
        GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED: separateNoticeQueues ? 'true' : 'false',
        CASE_SUPPORT_QUEUE_NOTICE_ENABLED: separateNoticeQueues ? 'true' : 'false',
        CASE_EMAIL_REFERENCE_CAPTURE_ENABLED: 'false',
        ...(reviewedReturnModule ? { JAMBO_LOCAL_AUTH_ENABLED: 'true', JAMBO_LOCAL_PREPARATION_ENABLED: 'true',
          DATABASE_URL: realDocumentConfiguration.databaseUrl,
          JAMBO_LOCAL_REVIEWED_RETURN_CASES: JSON.stringify([{ taxFilingCaseId: realDocumentConfiguration.caseIds[0],
            requiredStateCodes: realDocumentConfiguration.practiceFiling ? ['CA'] : [] }]),
          ...(realDocumentConfiguration.practiceFiling ? { JAMBO_LOCAL_PRACTICE_FILING_ENABLED: 'true' } : {}),
          ...(realDocumentConfiguration.privateFileRequestBrowser && filename === file('server/authentication/own-dashboard')
            ? { JAMBO_LOCAL_REVIEWED_RETURN_NEXT_STEPS: 'true' } : {}),
          ...(realDocumentConfiguration.reviewReadyMail ? { JAMBO_LOCAL_REVIEWED_RETURN_NOTICE_ENABLED: 'true' } : {}),
          ...(realDocumentConfiguration.filingUpdateMail ? { JAMBO_LOCAL_PRACTICE_FILING_NOTICE_ENABLED: 'true' } : {}),
          JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED: 'true', JAMBO_INTAKE_MOCK_ENABLED: 'true',
          JAMBO_INTAKE_MOCK_CASE_IDS: realDocumentConfiguration.caseIds.join(',') } : {}),
        ...(freshDashboard ? { JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED: 'true' } : {}),
        ...(realDocumentConfiguration && !realDocumentConfiguration.freshCustomer && [file('server/tax-filing-cases/intake-mock-runtime'),
          file('server/tax-filing-cases/intake-document-runtime'), file('app/api/account/intake/route')].includes(filename) ? {
          JAMBO_INTAKE_MOCK_ENABLED: 'true', JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED: 'true',
          JAMBO_INTAKE_MOCK_STORAGE_DIRECTORY: realDocumentConfiguration.root,
          JAMBO_INTAKE_MOCK_CASE_IDS: realDocumentConfiguration.caseIds.join(','),
          ...(realDocumentConfiguration.s3Documents ? {
            JAMBO_INTAKE_S3_CASE_ID: realDocumentConfiguration.caseIds[0],
          } : {}),
          ...(realDocumentConfiguration.replacementRequests ? { JAMBO_INTAKE_REPLACEMENT_REQUESTS_ENABLED: 'true' } : {}),
          JAMBO_INTAKE_MOCK_RULE_VERSION_ID: realDocumentConfiguration.ruleSetVersionId,
          JAMBO_INTAKE_MOCK_MAPPING_VERSION_ID: realDocumentConfiguration.taxSlayerMappingVersionId,
          JAMBO_DOCUMENT_PROCESSOR_PROFILE: realDocumentConfiguration.processorProfilePath,
        } : {}),
        ...(configuredCaseIds.length && filename === file('app/api/account/intake/route')
          ? { JAMBO_INTAKE_MOCK_CASE_IDS: configuredCaseIds.join(',') } : {}),
        ...((features?.guided ?? (questions || normalMock)) && filename === file('app/api/account/intake/route')
          ? { JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED: 'true' } : {}),
        ...((features?.mock ?? normalMock) && filename === file('app/api/account/intake/route')
          ? { JAMBO_INTAKE_MOCK_ENABLED: 'true' } : {}) };
      // Select terms only after the fixture has the exact receipt and assigned Staff.
      if (quoteModule) Object.defineProperty(environment, 'JAMBO_PREPARATION_QUOTE_DEPLOYMENT', { get: readQuoteDeployment });
      new Function('require', 'module', 'exports', 'process', compiled.get(filename))(
        require, entry, entry.exports, Object.freeze({ env: Object.freeze(environment),
          ...(reviewedReturnModule || jointWorker ? { getuid: () => process.getuid() } : {}) }));
    } else new Function('require', 'module', 'exports', compiled.get(filename))(require, entry, entry.exports);
    return entry.exports;
  }
  return name => load(file(name));
}

export async function intakeSchemaSnapshots() {
  const load = await loader(schemaNames.map(name => `database/${name}`));
  const exportsFor = names => Object.assign({}, ...names.map(name => load(`database/${name}`)));
  const core = generateDrizzleJson(exportsFor(schemaNames.slice(0, 7)));
  const baseline = generateDrizzleJson(exportsFor(schemaNames.slice(0, -1)));
  const current = generateDrizzleJson(exportsFor(schemaNames));
  assert.equal(Object.keys(core.tables).length, 15);
  assert.equal(Object.keys(baseline.tables).length, 19);
  assert.equal(Object.keys(current.tables).length, 21);
  for (const name of Object.keys(baseline.tables)) assert.deepEqual(current.tables[name], baseline.tables[name]);
  assert.deepEqual(Object.keys(current.tables).filter(name => !baseline.tables[name]).sort(),
    ['public.tax_filing_case_intake', 'public.tax_filing_case_intake_command']);
  return { core, baseline, current };
}

export async function intakeDraftStatements() {
  return (await readFile(path.join(app, 'migrations/drafts/tax-filing-case-intake.sql'), 'utf8'))
    .split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean);
}

async function readMigrationJournal(length, previousTag, currentTag) {
  const journal = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
  assert.ok(Array.isArray(journal.entries) && journal.entries.length >= length);
  journal.entries = journal.entries.slice(0, length);
  assert.equal(journal.entries.at(-2).tag, previousTag);
  assert.equal(journal.entries.at(-1).tag, currentTag);
  for (const [index, entry] of journal.entries.entries()) {
    assert.equal(entry.idx, index);
    assert.equal(entry.version, '7');
    assert.equal(entry.breakpoints, true);
    assert.ok(Number.isSafeInteger(entry.when));
    if (index) assert.ok(entry.when > journal.entries[index - 1].when);
  }
  return journal;
}

/** Compare the registered migration with the reviewed draft offline. */
export async function readRegisteredIntakeMigration({ compareCurrentSource = true } = {}) {
  const journal = await readMigrationJournal(11, '0009_staff_workspace', '0010_tax_filing_case_intake');
  const sql = await readFile(path.join(migrationsFolder, '0010_tax_filing_case_intake.sql'), 'utf8');
  assert.equal(sql, await readFile(path.join(migrationsFolder, 'drafts/tax-filing-case-intake.sql'), 'utf8'));
  const snapshot = await readFile(path.join(migrationsFolder, 'meta/0010_snapshot.json'), 'utf8');
  assert.equal(snapshot, await readFile(path.join(migrationsFolder, 'drafts/tax-filing-case-intake.snapshot.json'), 'utf8'));
  const previous = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0009_snapshot.json'), 'utf8'));
  const current = JSON.parse(snapshot);
  assert.equal(current.prevId, previous.id); assert.notEqual(current.id, previous.id);
  assert.equal(Object.keys(previous.tables).length, 19); assert.equal(Object.keys(current.tables).length, 21);
  for (const [name, table] of Object.entries(previous.tables)) {
    const expected = globalThis.structuredClone(table);
    if (name === 'public.audit_event') expected.checkConstraints.audit_action_ck = current.tables[name].checkConstraints.audit_action_ck;
    assert.deepEqual(current.tables[name], expected, name);
  }
  const beforeAudit = previous.tables['public.audit_event'].checkConstraints.audit_action_ck.value;
  const afterAudit = current.tables['public.audit_event'].checkConstraints.audit_action_ck.value;
  assert.doesNotMatch(beforeAudit, /intake\.(created|saved)/);
  assert.equal(afterAudit.replace(", 'intake.created', 'intake.saved'", ''), beforeAudit,
    'Existing audit actions must be retained exactly, with only the two intake actions added.');
  assert.deepEqual(Object.keys(current.tables).filter(name => !Object.hasOwn(previous.tables, name)).sort(),
    ['public.tax_filing_case_intake', 'public.tax_filing_case_intake_command']);
  const statements = sql.split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean);
  assert.deepEqual(statements, (await generateMigration(previous, current)).map(value => value.trim()));
  if (compareCurrentSource) assert.deepEqual(await generateMigration(current, (await intakeSchemaSnapshots()).current), [],
    'Registered migration 0010 must match the current schema.');
  return { journal, previous, current, statements };
}

export async function createIntakeFixture({ compareCurrentSource = true } = {}) {
  // Exercise the registered migration and journal on this owned empty fixture.
  // Populated upgrade/rollback and retained-target acceptance remain distinct.
  const { journal, statements } = await readRegisteredIntakeMigration({ compareCurrentSource });
  const fixture = await createFixture({ schema: 'empty' });
  try {
    const intakePrefix = await copyIntakeMigrationPrefix(fixture.directory);
    const prefix = path.join(fixture.directory, 'migration-prefix-10');
    await mkdir(path.join(prefix, 'meta'), { recursive: true });
    await writeFile(path.join(prefix, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 10) }));
    for (const { tag } of journal.entries.slice(0, 10)) {
      await copyFile(path.join(migrationsFolder, `${tag}.sql`), path.join(prefix, `${tag}.sql`));
    }
    const database = drizzle({ client: fixture.pool });
    const history = () => fixture.pool.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id').then(value => value.rows);
    await migrate(database, { migrationsFolder: prefix });
    const historical = await history();
    assert.equal(historical.length, 10);
    const before = (await fixture.pool.query(`SELECT pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE conrelid='audit_event'::regclass AND conname='audit_action_ck'`)).rows[0];
    assert.ok(before);
    assert.doesNotMatch(before.definition, /intake\.(created|saved)/);
    const count = async () => (await fixture.pool.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'")).rows[0].n;
    assert.equal(await count(), 19);
    for (const statement of statements) {
      assert.match(statement, /^(CREATE TABLE|CREATE (?:UNIQUE )?INDEX|ALTER TABLE)/);
      assert.doesNotMatch(statement, /^(?:DROP TABLE|TRUNCATE|DELETE|UPDATE|INSERT|GRANT|REVOKE|CREATE ROLE)\b/i);
    }
    await migrate(database, { migrationsFolder: intakePrefix });
    assert.equal(await count(), 21);
    const after = (await fixture.pool.query(`SELECT pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE conrelid='audit_event'::regclass AND conname='audit_action_ck'`)).rows[0];
    assert.match(after.definition, /intake\.created/); assert.match(after.definition, /intake\.saved/);
    const applied = await history();
    assert.equal(applied.length, 11); assert.deepEqual(applied.slice(0, 10), historical);
    assert.deepEqual(applied, readMigrationFiles({ migrationsFolder: intakePrefix })
      .map(entry => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
    for (const table of ['tax_filing_case_intake', 'tax_filing_case_intake_command']) {
      assert.equal((await fixture.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 0);
    }
    await migrate(database, { migrationsFolder: intakePrefix });
    assert.deepEqual(await history(), applied, 'Registered chain rerun must be a no-op.');
    return { ...fixture, historicalMigrationCount: historical.length, registeredMigrationCount: applied.length,
      intakeStatementCount: statements.length };
  } catch (error) {
    try { await fixture.close(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Intake fixture setup and cleanup failed', { cause: cleanupError });
    }
    throw error;
  }
}

async function createRuntimeRole(pool, runtimeRole, grants) {
  await pool.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  await pool.query(`CREATE ROLE ${runtimeRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  for (const statement of grants) await pool.query(statement);
}

// Each scenario keeps its own database. Always close the restricted pool first.
async function setupIntakeFixture(fixture, runtimeRole, applicationName, prepare) {
  let runtimePool, closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try { await runtimePool?.end(); } finally { await fixture.close(); }
  }
  try {
    const extras = await prepare();
    runtimePool = new Pool({ ...fixture.pool.options, user: runtimeRole, max: 3, application_name: applicationName });
    return { ...fixture, runtimePool, ...extras, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Use the historical prefix and additive draft. Keep all history checks. */
export async function createGuidedIntakeFixture({ runtimeRole = 'fixture_guided_intake_runtime' } = {}) {
  const grants = buildNeonRuntimeGrantStatements(runtimeRole, { intake: true });
  const fixture = await createIntakeFixture({ compareCurrentSource: false });
  return setupIntakeFixture(fixture, runtimeRole, 'guided_intake_persistence_fixture', async () => {
    await fixture.pool.query(await readFile(path.join(app, 'migrations/drafts/tax-filing-case-guided-intake.sql'), 'utf8'));
    await createRuntimeRole(fixture.pool, runtimeRole, grants);
    await fixture.pool.query(`GRANT SELECT,INSERT,UPDATE ON tax_filing_case_guided_intake TO ${runtimeRole}`);
    await fixture.pool.query(`GRANT SELECT,INSERT ON tax_filing_case_guided_intake_command,tax_filing_case_guided_intake_handoff TO ${runtimeRole}`);
  });
}

/** Additive local draft only; never reads connection settings or changes the registered chain. */
export async function readIntakeVersionsDraft() {
  const previousNames = [...schemaNames, 'tax-filing-case-guided-intake'];
  const load = await loader([...previousNames, 'tax-filing-case-intake-versions'].map(name => `database/${name}`));
  const previousExports = Object.assign({}, ...previousNames.map(name => load(`database/${name}`)));
  const previous = generateDrizzleJson(previousExports);
  const current = generateDrizzleJson({ ...previousExports, ...load('database/tax-filing-case-intake-versions') });
  for (const name of Object.keys(previous.tables)) assert.deepEqual(current.tables[name], previous.tables[name]);
  assert.deepEqual(Object.keys(current.tables).filter(name => !previous.tables[name]).sort(), [
    'public.tax_filing_case_intake_rule_selection', 'public.tax_filing_case_intake_rule_version',
    'public.tax_filing_case_taxslayer_mapping_version',
  ]);
  const statements = (await readFile(path.join(app, 'migrations/drafts/tax-filing-case-intake-versions.sql'), 'utf8'))
    .split('--> statement-breakpoint').map(value => value.replace(/^--[^\n]*(?:\n|$)/gm, '').trim()).filter(Boolean);
  const normalize = value => value.replace(/\s+/g, ' ').trim();
  assert.deepEqual(statements.map(normalize).sort(), (await generateMigration(previous, current)).map(normalize).sort(),
    'The additive local draft must match its current Drizzle schema.');
  assert.ok(statements.every(statement => /^(CREATE TABLE|CREATE (?:UNIQUE )?INDEX|ALTER TABLE)/.test(statement)));
  return { statements, tableNames: Object.keys(current.tables).filter(name => !previous.tables[name]) };
}

/** Source-owned byte store, loaded only through this existing repository allowlist. */
export async function createNativeIntakeMockStorage(root) {
  const load = await loader(['features/client-account/intake-contracts', 'server/tax-filing-cases/intake-mock-storage',
    'server/tax-filing-cases/intake-document-storage']);
  return load('server/tax-filing-cases/intake-mock-storage').createIntakeMockStorage(root);
}

/** Inspect registered 0021 without adopting unrelated current predecessor schemas. */
export async function readRegisteredIntakeSubmissionsMigration() {
  const tag = '0021_tax_filing_case_intake_submissions';
  const journal = await readMigrationJournal(22, '0020_tax_filing_case_staff_notices', tag);
  assert.deepEqual({ ...journal.entries.at(-1), when: undefined }, { idx: 21, version: '7', when: undefined, tag, breakpoints: true });
  const previous = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0020_snapshot.json'), 'utf8'));
  const current = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0021_snapshot.json'), 'utf8'));
  assert.equal(Object.keys(previous.tables).length, 38);
  assert.equal(Object.keys(current.tables).length, 44);
  assert.equal(current.prevId, previous.id); assert.notEqual(current.id, previous.id);
  const tableNames = ['public.tax_filing_case_guided_intake_handoff', 'public.tax_filing_case_intake_rule_version',
    'public.tax_filing_case_taxslayer_mapping_version', 'public.tax_filing_case_intake_rule_selection',
    'public.tax_filing_case_intake_submission_versions', 'public.tax_filing_case_intake_review_grant'].sort();
  assert.deepEqual(Object.keys(current.tables).filter(name => !Object.hasOwn(previous.tables, name)).sort(), tableNames);
  assert.deepEqual({ ...current, id: previous.id, prevId: previous.prevId, tables: previous.tables }, previous);
  for (const name of Object.keys(previous.tables)) assert.deepEqual(current.tables[name], previous.tables[name]);
  const load = await loader([...schemaNames, 'tax-filing-case-guided-intake', 'tax-filing-case-intake-versions',
    'tax-filing-case-intake-submissions'].map(name => `database/${name}`));
  const selected = generateDrizzleJson({
    taxFilingCaseGuidedIntakeHandoff: load('database/tax-filing-case-guided-intake').taxFilingCaseGuidedIntakeHandoff,
    ...load('database/tax-filing-case-intake-versions'),
    taxFilingCaseIntakeSubmissionVersions: load('database/tax-filing-case-intake-submissions').taxFilingCaseIntakeSubmissionVersions,
    taxFilingCaseIntakeReviewGrant: load('database/tax-filing-case-intake-submissions').taxFilingCaseIntakeReviewGrant,
  });
  assert.deepEqual(Object.keys(selected.tables).sort(), tableNames);
  // The quote history check owns the case-and-submission index added in 0049.
  delete selected.tables['public.tax_filing_case_guided_intake_handoff'].indexes.guided_intake_handoff_case_id_uq;
  for (const name of tableNames) assert.deepEqual(current.tables[name], JSON.parse(JSON.stringify(selected.tables[name])));
  const statements = (await readFile(path.join(migrationsFolder, `${tag}.sql`), 'utf8'))
    .split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean);
  assert.equal(statements.length, 30);
  assert.deepEqual(statements, (await generateMigration(previous, current)).map(value => value.trim()));
  const added = new Set(tableNames.map(name => name.slice(7)));
  for (const statement of statements) {
    const table = statement.match(/^(?:CREATE TABLE|ALTER TABLE) "([^"]+)"/)?.[1]
      ?? statement.match(/^CREATE (?:UNIQUE )?INDEX "[^"]+" ON "([^"]+)"/)?.[1];
    assert.ok(added.has(table), '0021 must only create or constrain its six new tables.');
    if (statement.startsWith('ALTER TABLE')) assert.match(statement, /^ALTER TABLE "[^"]+" ADD CONSTRAINT /);
  }
  return { journal, previous, current, statements, tableNames };
}

/** Validate the unregistered, mock-only permission increment against frozen 0021. */
export async function readDraftIntakeSpousePermissionMigration() {
  const previous = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0021_snapshot.json'), 'utf8'));
  const load = await loader([...schemaNames, 'tax-filing-case-intake-spouse-permissions'].map(name => `database/${name}`));
  const selected = JSON.parse(JSON.stringify(generateDrizzleJson(load('database/tax-filing-case-intake-spouse-permissions'), previous.id)));
  const tableName = 'public.tax_filing_case_intake_spouse_permission';
  assert.deepEqual(Object.keys(selected.tables), [tableName]);
  assert.equal(Object.keys(previous.tables).length, 44);
  const current = { ...previous, id: selected.id, prevId: previous.id, tables: { ...previous.tables, ...selected.tables } };
  const statements = (await readFile(path.join(migrationsFolder, 'drafts/0022_tax_filing_case_intake_spouse_permission.sql'), 'utf8'))
    .split('--> statement-breakpoint').map(value => value.replace(/^--[^\n]*(?:\n|$)/gm, '').trim()).filter(Boolean);
  assert.equal(statements.length, 5);
  assert.deepEqual(statements, (await generateMigration(previous, current)).map(value => value.trim()));
  for (const statement of statements) assert.match(statement,
    /^(?:CREATE TABLE "tax_filing_case_intake_spouse_permission"|ALTER TABLE "tax_filing_case_intake_spouse_permission" ADD CONSTRAINT )/);
  for (const [name, table] of Object.entries(previous.tables)) assert.deepEqual(current.tables[name], table);
  return { previous, current, statements, tableName };
}

/** Only the explicit disposable cloud fixture rehearses the new optional
 * custody check. The installed legacy expression must match before changing
 * it, and every other existing constraint and migration receipt is retained. */
async function installFixtureS3CustodyCheck(pool) {
  const tableName = 'public.tax_filing_case_document_version';
  const checkName = 'document_version_metadata_ck';
  const registered = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0023_snapshot.json'), 'utf8'));
  const load = await loader([...schemaNames, 'tax-filing-case-document-safety'].map(name => `database/${name}`));
  const current = generateDrizzleJson(load('database/tax-filing-case-document-safety'));
  const beforeChecks = registered.tables[tableName].checkConstraints, afterChecks = current.tables[tableName].checkConstraints;
  const otherChecks = checks => Object.fromEntries(Object.entries(checks).filter(([name]) => name !== checkName));
  assert.deepEqual(otherChecks(afterChecks), otherChecks(beforeChecks), 'Only the custody metadata check may change.');
  const before = beforeChecks[checkName].value, after = afterChecks[checkName].value;
  assert.ok(typeof before === 'string' && typeof after === 'string' && before !== after
    && !before.includes("'custody'") && after.includes("'custody'"), 'Expected the optional development custody CHECK adjustment.');
  const expression = value => value.replaceAll('"tax_filing_case_document_version".', '');
  await fixtureTransaction(pool, async connection => {
    const checks = async relation => (await connection.query(`SELECT conname AS name,
      pg_get_constraintdef(oid, false) AS definition, convalidated AS validated
      FROM pg_constraint WHERE conrelid=to_regclass($1) AND contype='c' ORDER BY conname`, [relation])).rows;
    const installedBefore = await checks(tableName);
    // Let PostgreSQL normalize both reviewed expressions using the exact
    // installed column types, rather than comparing formatted SQL text.
    const comparisonTable = 'pg_temp.fixture_document_version_custody_check';
    await connection.query(`CREATE TEMP TABLE fixture_document_version_custody_check (LIKE ${tableName}) ON COMMIT DROP`);
    await connection.query(`ALTER TABLE ${comparisonTable} ADD CONSTRAINT fixture_expected_before CHECK (${expression(before)})`);
    await connection.query(`ALTER TABLE ${comparisonTable} ADD CONSTRAINT fixture_expected_after CHECK (${expression(after)})`);
    const expected = await checks(comparisonTable);
    assert.equal(expected.length, 2);
    const previous = installedBefore.find(row => row.name === checkName);
    assert.deepEqual(previous, { ...expected.find(row => row.name === 'fixture_expected_before'), name: checkName },
      'The installed fixture check must match the exact registered preimage.');
    // Evaluating a CHECK against an actual custody row also detects a
    // malformed expression that an empty-table ALTER would otherwise accept.
    await connection.query(`ALTER TABLE ${comparisonTable} DROP CONSTRAINT fixture_expected_before`);
    const id = randomUUID(), caseId = randomUUID(), digest = 'a'.repeat(64), uploader = 'fictional-custody-check';
    const insert = (versionId) => connection.query(`INSERT INTO ${comparisonTable}
      (id,tax_filing_case_id,uploader_user_id,upload_request_id,document_id,sha256,size_bytes,content_type,
       source_binding_sha256,policy_sha256,source_metadata,receipt,storage_reference,created_at)
      VALUES ($1,$2,$3,$1,'fixture-document',$4,1,'image/png',$4,$4,$5::jsonb,'{}'::jsonb,$1,clock_timestamp())`,
    [id, caseId, uploader, digest, JSON.stringify({ taxFilingCaseId: caseId, uploaderUserId: uploader, document: {},
      spousePersonBindingHash: null, replacesVersionId: null, custody: { provider: 's3-development',
        storeId: 's3-development-' + digest, key: 'synthetic/quarantine/original/' + id,
        versionId, sha256: digest, sizeBytes: 1, contentType: 'image/png' } })]);
    await insert('fictional-provider-version');
    await insert('a'.repeat(1024));
    for (const rejected of ['', 'null', 'a'.repeat(1025), 'é', 'a b']) {
      await connection.query('SAVEPOINT fixture_invalid_custody');
      await assert.rejects(() => insert(rejected), error => error.code === '23514' && error.constraint === 'fixture_expected_after');
      await connection.query('ROLLBACK TO SAVEPOINT fixture_invalid_custody');
      await connection.query('RELEASE SAVEPOINT fixture_invalid_custody');
    }
    await connection.query(`ALTER TABLE ${tableName} DROP CONSTRAINT ${checkName}`);
    await connection.query(`ALTER TABLE ${tableName} ADD CONSTRAINT ${checkName} CHECK (${expression(after)})`);
    const installedAfter = await checks(tableName);
    assert.deepEqual(installedAfter.filter(row => row.name !== checkName), installedBefore.filter(row => row.name !== checkName));
    assert.deepEqual(installedAfter.find(row => row.name === checkName),
      { ...expected.find(row => row.name === 'fixture_expected_after'), name: checkName },
      'The fixture installs exactly the current validated custody expression.');
  });
}

async function installFixtureOriginalDocumentExport(owner, web) {
  const journal = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
  const migrations = ['0037_tax_filing_case_document_original_export', '0038_tax_filing_case_document_original_export_custody'];
  assert.deepEqual(journal.entries.slice(37, 39).map(entry => entry.tag), migrations);
  await fixtureTransaction(owner, async connection => {
    for (const migration of migrations) {
      const source = await readFile(path.join(migrationsFolder, migration + '.sql'), 'utf8');
      for (const statement of source.split('--> statement-breakpoint').filter(value => value.trim())) await connection.query(statement);
    }
    const role = web.options.user;
    const exportGrants = additionalDocumentGrants(role, { originalDocumentExport: true, originalDocumentExportCustody: true });
    assert.equal(exportGrants.length, 3);
    assert.ok(exportGrants.every(statement => statement.includes('tax_filing_case_document_original_export_')));
    for (const statement of exportGrants) await connection.query(statement);
  });
  for (const statement of ['INSERT INTO tax_filing_case_document_original_export_grant DEFAULT VALUES',
    'UPDATE tax_filing_case_document_original_export_grant SET revoked_at=NULL WHERE false',
    'INSERT INTO tax_filing_case_document_original_export_custody DEFAULT VALUES',
    'UPDATE tax_filing_case_document_original_export_custody SET retained=true WHERE false',
    'SELECT id FROM tax_filing_case_document_original_export_authorization',
    'UPDATE tax_filing_case_document_original_export_authorization SET reason=reason WHERE false',
  ]) await assert.rejects(web.query(statement), error => error.code === '42501');
}

// Copy once and leave the last migration inactive until the fixture seeds the previous version.
async function stageIntakeMigration(fixture, journal) {
  const version = journal.entries.at(-1).tag.slice(0, 4);
  const prefix = path.join(fixture.directory, 'registered-prefix-' + version);
  await mkdir(path.join(prefix, 'meta'), { recursive: true });
  for (const { tag } of journal.entries) {
    await copyFile(path.join(migrationsFolder, `${tag}.sql`), path.join(prefix, `${tag}.sql`));
  }
  const prefixJournal = path.join(prefix, 'meta/_journal.json');
  await writeFile(prefixJournal, JSON.stringify({ ...journal, entries: journal.entries.slice(0, -1) }));
  const database = drizzle({ client: fixture.pool });
  const apply = () => migrate(database, { migrationsFolder: prefix });
  await apply();
  return { prefix, apply, async upgrade() {
    await writeFile(prefixJournal, JSON.stringify(journal));
    await apply();
  } };
}

/** Check the registered 0020 to 0021 upgrade with populated predecessors. */
export async function createSubmissionIntakeFixture({
  runtimeRole = 'fixture_normal_intake_runtime', beforeMigration, spousePermissions = false, documentSafety = false, s3Documents = false,
  concurrentMailWorker = false,
} = {}) {
  assert.equal(typeof spousePermissions, 'boolean');
  assert.equal(typeof documentSafety, 'boolean');
  assert.equal(typeof s3Documents, 'boolean');
  assert.equal(typeof concurrentMailWorker, 'boolean');
  assert.ok(!s3Documents || documentSafety, 'S3 requires the existing isolated safety fixture.');
  const registered = await readRegisteredIntakeSubmissionsMigration();
  const fixture = await createFixture({ schema: 'empty', ...(concurrentMailWorker ? { maxConnections: 16 } : {}) });
  return setupIntakeFixture(fixture, runtimeRole, 'normal_intake_registered_0021_fixture', async () => {
    const { prefix, upgrade, apply } = await stageIntakeMigration(fixture, registered.journal);
    const previousProfile = { intake: true, guidedQuestions: true, staffWorkspace: true };
    await createRuntimeRole(fixture.pool, runtimeRole, buildNeonRuntimeGrantStatements(runtimeRole, previousProfile));
    if (beforeMigration) await beforeMigration(fixture.pool);
    const oldTables = Object.values(registered.previous.tables).map(table => table.name).sort();
    const state = async (tables = oldTables) => {
      const relations = (await fixture.pool.query(`SELECT c.oid::text AS oid,c.relname AS name,c.relowner::text AS owner,
        c.relacl::text AS acl,c.relrowsecurity AS rls,c.relforcerowsecurity AS force_rls
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind='r' AND c.relname=ANY($1::text[]) ORDER BY c.oid`, [tables])).rows;
      const columns = (await fixture.pool.query(`SELECT c.oid::text AS relation,a.attnum AS position,a.attname AS name,
        a.atttypid::text AS type,a.atttypmod AS type_modifier,a.attnotnull AS required,a.attacl::text AS acl,
        a.attidentity AS identity,a.attgenerated AS generated,pg_get_expr(d.adbin,d.adrelid) AS default_value
        FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
        WHERE n.nspname='public' AND c.relname=ANY($1::text[]) AND a.attnum>0 AND NOT a.attisdropped
        ORDER BY c.oid,a.attnum`, [tables])).rows;
      const constraints = (await fixture.pool.query(`SELECT k.oid::text AS oid,k.conrelid::text AS relation,
        k.conname AS name,k.convalidated AS validated,pg_get_constraintdef(k.oid) AS definition
        FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY k.oid`, [tables])).rows;
      const indexes = (await fixture.pool.query(`SELECT i.indexrelid::text AS oid,i.indrelid::text AS relation,
        i.indisunique AS is_unique,i.indisvalid AS valid,pg_get_indexdef(i.indexrelid) AS definition
        FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY i.indexrelid`, [tables])).rows;
      const defaults = (await fixture.pool.query(`SELECT oid::text AS oid,defaclrole::text AS role,
        defaclnamespace::text AS namespace,defaclobjtype AS type,defaclacl::text AS acl FROM pg_default_acl ORDER BY oid`)).rows;
      const schemas = (await fixture.pool.query(`SELECT oid::text AS oid,nspname AS name,nspowner::text AS owner,nspacl::text AS acl
        FROM pg_namespace WHERE nspname IN ('public','drizzle') ORDER BY nspname`)).rows;
      const rows = {};
      for (const table of tables) {
        assert.match(table, /^[a-z_]+$/);
        rows[table] = (await fixture.pool.query(`SELECT to_jsonb(t) AS value FROM public."${table}" t ORDER BY to_jsonb(t)::text`)).rows;
      }
      return { relations, columns, constraints, indexes, defaults, schemas, rows };
    };
    const history = async () => (await fixture.pool.query('SELECT id,hash,created_at::text AS time FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    const before = await state(), beforeHistory = await history();
    assert.equal(before.relations.length, 38); assert.equal(beforeHistory.length, 21);
    await upgrade();
    assert.deepEqual(await state(), before, '0021 preserves every old row, object, ACL and default.');
    const afterHistory = await history();
    assert.equal(afterHistory.length, 22); assert.deepEqual(afterHistory.slice(0, 21), beforeHistory);
    assert.deepEqual(afterHistory.map(({ hash, time }) => ({ hash, time })),
      readMigrationFiles({ migrationsFolder: prefix }).map(entry => ({ hash: entry.hash, time: String(entry.folderMillis) })));
    await apply();
    assert.deepEqual(await history(), afterHistory); assert.deepEqual(await state(), before);
    const profile = { ...previousProfile, intakeSubmissions: true };
    for (const statement of buildNeonRuntimeGrantStatements(runtimeRole, profile)) await fixture.pool.query(statement);
    assert.deepEqual(await state(), before, 'The extended profile leaves all earlier table capabilities unchanged.');
    for (const name of registered.tableNames) assert.equal((await fixture.pool.query(`SELECT count(*)::int AS count FROM "${name.slice(7)}"`)).rows[0].count, 0);
    if (spousePermissions) {
      const draft = await readDraftIntakeSpousePermissionMigration();
      const allPreviousTables = Object.values(registered.current.tables).map(table => table.name).sort();
      const preserved = await state(allPreviousTables);
      await fixtureTransaction(fixture.pool, async connection => {
        for (const statement of draft.statements) await connection.query(statement);
      });
      for (const statement of buildNeonRuntimeGrantStatements(runtimeRole, { ...profile, intakeSpousePermissions: true })) {
        await fixture.pool.query(statement);
      }
      assert.deepEqual(await state(allPreviousTables), preserved, 'The unregistered spouse-permission draft preserves all 44 tables.');
      assert.deepEqual(await history(), afterHistory, 'A draft rehearsal never records a registered 0022 migration.');
      assert.equal((await fixture.pool.query(`SELECT count(*)::int AS count FROM tax_filing_case_intake_spouse_permission`)).rows[0].count, 0);
    }
    if (documentSafety) {
      const unchangedHistory = await history();
      const draft = await readFile(path.join(app, 'migrations/drafts/tax-filing-case-document-safety.sql'), 'utf8');
      const connection = await fixture.pool.connect();
      try {
        await connection.query(draft); // This exact owned script includes BEGIN/COMMIT.
      } catch (error) { await connection.query('ROLLBACK'); throw error; }
      finally { connection.release(); }
      if (s3Documents) await installFixtureS3CustodyCheck(fixture.pool);
      await fixture.pool.query(`GRANT SELECT ON tax_filing_case_document_version,tax_filing_case_document_current,
        tax_filing_case_document_processing_attempt,tax_filing_case_document_processing_result,
        tax_filing_case_document_preview_grant TO ${runtimeRole}`);
      await fixture.pool.query(`GRANT INSERT ON tax_filing_case_document_version,tax_filing_case_document_current TO ${runtimeRole}`);
      await fixture.pool.query(`GRANT UPDATE(version_id,revision,updated_at) ON tax_filing_case_document_current TO ${runtimeRole}`);
      assert.deepEqual(await history(), unchangedHistory, 'The local safety draft must not register or rewrite migration history.');
    }
    return { migrationProof: { registered: '0021_tax_filing_case_intake_submissions',
      statements: 30, oldTablesPreserved: 38, newTables: 6, migrationsBefore: 21, migrationsAfter: 22,
      rowsMetadataAclsAndDefaultsPreserved: true, officialMigrator: true, noopReapply: true, reviewedRuntimeProfile: true,
      ...(spousePermissions ? { unregisteredSpousePermissionDraft: { statements: 5, oldTablesPreserved: 44, newTables: 1,
        runtimeGrant: 'SELECT, INSERT', retainedDatabaseChanged: false } } : {}) } };
  });
}

/** Check the prepared two-table increment without connecting to a database. */
export async function readRegisteredGuidedQuestionsMigration() {
  const journal = await readMigrationJournal(20, '0018_case_support_queue_notice', '0019_tax_filing_case_guided_questions');
  const previous = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0018_snapshot.json'), 'utf8'));
  const current = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0019_snapshot.json'), 'utf8'));
  assert.equal(current.prevId, previous.id);
  assert.notEqual(current.id, previous.id);
  const tableNames = ['public.tax_filing_case_guided_intake', 'public.tax_filing_case_guided_intake_command'];
  assert.deepEqual(Object.keys(current.tables).filter(name => !Object.hasOwn(previous.tables, name)).sort(), tableNames);
  assert.deepEqual({ ...current, id: previous.id, prevId: previous.prevId, tables: previous.tables }, previous);
  const load = await loader([...schemaNames.map(name => `database/${name}`),
    'database/tax-filing-case-guided-intake', 'database/tax-filing-case-guided-questions']);
  const source = JSON.parse(JSON.stringify(generateDrizzleJson(load('database/tax-filing-case-guided-questions'))));
  assert.deepEqual(Object.keys(source.tables).sort(), tableNames);
  for (const name of tableNames) assert.deepEqual(current.tables[name], source.tables[name]);
  assert.equal(Object.hasOwn(current.tables, 'public.tax_filing_case_guided_intake_handoff'), false);
  const sql = await readFile(path.join(migrationsFolder, '0019_tax_filing_case_guided_questions.sql'), 'utf8');
  const statements = sql.split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean);
  assert.deepEqual(statements, (await generateMigration(previous, current)).map(value => value.trim()));
  assert.equal(statements.length, 4);
  assert.equal(statements.filter(value => value.startsWith('CREATE TABLE')).length, 2);
  for (const statement of statements) {
    assert.match(statement, /^(CREATE TABLE|ALTER TABLE)/);
    assert.doesNotMatch(statement, /guided_intake_handoff/);
  }
  return { journal, previous, current, statements, tableNames };
}

/** Rehearse the registered 0019 prefix in this owned socket database. */
export async function createQuestionsIntakeFixture({
  runtimeRole = 'fixture_questions_intake_runtime', beforeMigration,
} = {}) {
  const { journal } = await readRegisteredGuidedQuestionsMigration();
  const grants = buildNeonRuntimeGrantStatements(runtimeRole, { intake: true, guidedQuestions: true });
  const fixture = await createFixture({ schema: 'empty' });
  return setupIntakeFixture(fixture, runtimeRole, 'questions_intake_persistence_fixture', async () => {
    const { upgrade, apply } = await stageIntakeMigration(fixture, journal);
    if (beforeMigration) await beforeMigration(fixture.pool);
    await upgrade();
    await createRuntimeRole(fixture.pool, runtimeRole, grants);
    return { reapplyMigration: apply };
  });
}

export async function createIntakeRuntime(pool, options) {
  const { guided: guidedOptions, questions = false, spouseBrowser = false, mockDocuments: mockDocumentOptions,
    versioning: versionOptions, normalMock, normalDocuments, features, realDocumentConfiguration, currentRuntime,
    householdConfirmationCaseId, approvedReceipt, ...runtimeOptions } = options ?? {};
  assert.ok(!mockDocumentOptions || questions === true && !guidedOptions,
    'Mock document completion belongs only to the explicit questions-only fixture.');
  assert.ok(!spouseBrowser || questions && runtimeOptions.nativeBrowserOrigin
    && !guidedOptions && !normalMock && !normalDocuments && !realDocumentConfiguration && !mockDocumentOptions,
  'The spouse browser uses only the private native Auth and questions fixture.');
  assert.ok(!realDocumentConfiguration || questions === true && !mockDocumentOptions && !normalMock && !normalDocuments,
    'Real document processing requires the separate actual-runtime capability.');
  const documentMode = Boolean(normalDocuments || realDocumentConfiguration);
  const freshCustomer = realDocumentConfiguration?.freshCustomer === true;
  const ordinaryStaffHandoff = realDocumentConfiguration?.ordinaryStaffHandoff === true;
  const savedStaffReceipt = realDocumentConfiguration?.savedStaffReceipt === true;
  const savedApp = savedStaffReceipt && !!runtimeOptions.isolatedAppSecret;
  const jointW2App = savedApp && realDocumentConfiguration.jointW2Replacement === true;
  assert.ok(!ordinaryStaffHandoff || freshCustomer, 'Ordinary handoff belongs only to the fresh native customer fixture.');
  assert.ok(!savedStaffReceipt || ordinaryStaffHandoff, 'Saved receipts use the ordinary Staff route.');
  assert.ok(!realDocumentConfiguration?.preassignedEligibility || savedStaffReceipt, 'Eligibility requires the saved receipt fixture.');
  const readQuoteDeployment = realDocumentConfiguration?.readPreparationQuoteDeployment;
  const configureQuoteDeployment = realDocumentConfiguration?.configureQuoteDeployment;
  assert.ok(readQuoteDeployment === undefined || typeof readQuoteDeployment === 'function' && ordinaryStaffHandoff
    && (realDocumentConfiguration.preassignedEligibility || typeof configureQuoteDeployment === 'function'
      && (!savedStaffReceipt || savedQuoteSelection(approvedReceipt, realDocumentConfiguration.staffControls))),
    'Quote routes require the ordinary receipt fixture.');
  const ordinaryApprovalId = ordinaryStaffHandoff ? randomUUID() : undefined;
  const ordinaryScopeKey = ordinaryStaffHandoff ? `ordinary-browser:${ordinaryApprovalId}` : undefined;
  const runtime = currentRuntime ?? await createRuntime(pool, runtimeOptions);
  try {
    let configuredGuided;
    const replacements = new Map([
      [file('server/staff-session/policy-selection'), { selectApplicationSessionPolicy: runtime.selectApplicationSessionPolicy }],
      [file('server/database'), { getDatabase: () => runtime.database }],
      [file('server/authentication/current-session'), {
        ...(realDocumentConfiguration?.staffFacts || ordinaryStaffHandoff ? runtime : {}),
        resolveCurrentSession: runtime.resolveCurrentSession, recheckCurrentSession: runtime.recheckCurrentSession,
      }],
      [file('server/authentication/session-access'), {
        ...(realDocumentConfiguration?.staffFacts || spouseBrowser || freshCustomer ? runtime : {}),
        lockDashboardSessionAccess: runtime.lockDashboardSessionAccess, recheckSessionAccess: runtime.recheckSessionAccess,
        readSessionPolicyStatus: runtime.readSessionPolicyStatus,
      }],
      ...((normalMock || realDocumentConfiguration) && !realDocumentConfiguration?.staffFacts && !ordinaryStaffHandoff ? [[file('server/staff-workspace/access'), {
        withWorkspaceActor: runtime.withWorkspaceActor,
        withWorkspaceSessionRead: runtime.withWorkspaceSessionRead,
        lockActiveMembershipForRead: runtime.lockActiveMembershipForRead,
      }]] : []),
      ...(normalDocuments ? [[file('server/tax-filing-cases/intake-mock-runtime'), {
        getConfiguredIntakeMockCaseIds: () => normalDocuments.configuration.caseIds,
        getIntakeMockRuntime: async () => features && (!features.guided || !features.mock) ? undefined
          : ({ configuration: normalDocuments.configuration, storage: normalDocuments.storage, guided: configuredGuided,
            ...(normalDocuments.documentSafety === true ? { documentSafety: load('server/tax-filing-cases/document-safety') } : {}) }),
        getIntakeMockConfiguration: () => features && (!features.guided || !features.mock) ? undefined : normalDocuments.configuration,
      }]] : []),
    ]);
    if (realDocumentConfiguration?.staffFacts || freshCustomer || normalMock) {
      replacements.set(file('server/staff-session/founder-evidence'), runtime);
    }
    if (realDocumentConfiguration?.staffFacts || ordinaryStaffHandoff) {
      replacements.set(file('server/tax-filing-cases/case-lists'), runtime);
      // The development S3 route loads tracing, but this fixture must never
      // attach to the running app's local capture file or database pool.
      if (!realDocumentConfiguration.protectedFileTiming) {
        replacements.set(file('server/authentication/database-trace'), { traceAuthRequest: (_operation, work) => work() });
      }
    }
    if (spouseBrowser || freshCustomer) replacements.set(file('server/authentication/database-trace'), { traceAuthRequest: (_operation, work) => work() });
    if (ordinaryStaffHandoff) {
      // Only the isolated mounted-handler fixture accepts this loopback host.
      // Approval, Case evidence, native sessions and all final SQL remain real.
      replacements.set(file('configuration/customer-release'), { readCustomerReleaseStatus: () => 'ready' });
    }
    const names = [...schemaNames.map(name => `database/${name}`), 'database/tax-filing-case-guided-intake',
      'database/tax-filing-case-document-safety', 'server/tax-filing-cases/document-safety',
      'server/tax-filing-cases/document-model', 'server/tax-filing-cases/document-processing',
      'database/tax-filing-case-intake-submissions',
      'database/tax-filing-case-intake-versions', 'server/tax-filing-cases/intake-versions',
      'features/client-account/intake-contracts', 'features/client-account/intake-review-model',
      'features/client-account/intake-flow-model', 'features/client-account/residence-states',
      'server/tax-filing-cases/intake-guided',
      'configuration/authentication-access', 'server/authentication/account-session-policy', 'server/authentication/own-account',
      'server/authentication/session-policy-handler', 'server/tax-filing-cases/request',
      'server/staff-session/policy-selection', 'server/tax-filing-cases/transactions',
      'server/tax-filing-cases/session-access', 'server/tax-filing-cases/intake',
      'server/tax-filing-cases/intake-admission', 'server/tax-filing-cases/intake-handler', 'app/api/account/intake/route'];
    if (spouseBrowser) names.push('database/tax-filing-case-intake-spouse-invitations',
      'server/tax-filing-cases/intake-spouse-invitations', 'server/staff-workspace/validation', 'server/authentication/account-handler');
    if (normalMock || realDocumentConfiguration) names.push('server/tax-filing-cases/intake-submissions',
      'server/tax-filing-cases/staff-intake-submission-policy', 'server/tax-filing-cases/preparation-pilot', 'configuration/customer-release',
      'configuration/reviewed-return-deployment', 'features/client-account/residence-states',
      'server/staff-workspace/validation', 'database/tax-filing-case-intake-spouse-permissions',
      'server/tax-filing-cases/intake-spouse-permissions', 'database/tax-filing-case-ordinary-intake-authority',
      'server/tax-filing-cases/ordinary-intake-review', 'server/tax-filing-cases/ordinary-intake-review-runtime',
      'server/tax-filing-cases/ordinary-intake-authority', 'server/tax-filing-cases/preparation-pickup',
      'database/tax-filing-case-preparation', 'server/general-support/capabilities', 'database/general-support');
    if (documentMode) names.push('server/tax-filing-cases/intake-documents-handler', 'server/tax-filing-cases/intake-document-runtime',
      'app/api/staff/intake-submissions/route',
      'lib/route-identifiers', 'server/tax-filing-cases/intake-spouse-permission-handler', 'app/api/staff/intake-spouse-permissions/route');
    if (realDocumentConfiguration) names.push('server/tax-filing-cases/intake-mock-runtime',
      'server/tax-filing-cases/intake-mock-storage', 'server/tax-filing-cases/intake-document-storage',
      'server/tax-filing-cases/document-processor', 'server/tax-filing-cases/document-processor-node');
    if (realDocumentConfiguration?.s3Documents) names.push('server/tax-filing-cases/intake-s3-custody');
    if (freshCustomer) names.push('server/tax-filing-cases/intake-s3-custody', 'configuration/intake-document-deployment',
      'server/authentication/account-handler', 'server/authentication/dashboard-handler', 'server/authentication/own-dashboard',
      'features/client-dashboard/case-view-contract',
      'features/tax-filing-cases/client-routes', 'features/client-identity/practice-authorization-contracts');
    if (realDocumentConfiguration?.staffFacts || ordinaryStaffHandoff) names.push('database/tax-filing-case-preparation', 'database/general-support',
      'server/tax-filing-cases/preparation-facts', 'server/tax-filing-cases/preparation-pickup',
      'server/tax-filing-cases/preparation-handler', 'server/staff-workspace/access', 'server/staff-workspace/services',
      'server/staff-workspace/http-handler', 'server/general-support/capabilities', 'server/staff-session/http-handler');
    if (ordinaryStaffHandoff) names.push('database/tax-filing-case-ordinary-intake-authority',
      'server/tax-filing-cases/ordinary-intake-review', 'server/tax-filing-cases/ordinary-intake-review-runtime',
      'server/tax-filing-cases/ordinary-intake-authority', 'app/api/staff-workspace/preparation/route',
      'server/staff-workspace/transport');
    if (readQuoteDeployment) names.push('database/tax-filing-case-file-requests', 'database/tax-filing-case-preparation-quote',
      'server/tax-filing-cases/preparation-quote-model', 'server/tax-filing-cases/preparation-quote',
      'features/tax-filing-cases/client-routes', 'server/tax-filing-cases/private-file-requests');
    if (realDocumentConfiguration?.staffControls) names.push('server/tax-filing-cases/reviewed-return-handler',
      'server/tax-filing-cases/preparation-fee', 'database/tax-filing-case-preparation-fee');
    if (realDocumentConfiguration?.ordinaryFileRequest) {
      names.push('database/tax-filing-case-file-requests', 'database/tax-filing-case-notifications',
        'server/tax-filing-cases/private-file-requests', 'server/tax-filing-cases/replacement-notices',
        'server/tax-filing-cases/protected-notice-read', 'server/mail-worker/protected-notice-listener',
        'app/api/account/intake/documents/route');
      replacements.set(file('server/tax-filing-cases/reviewed-return'), {
        readReviewReadyPublicationInTransaction: () => assert.fail('Review-ready is outside the request rehearsal.'),
      });
      replacements.set(file('server/tax-filing-cases/reviewed-return-handler'), { getReviewedReturnRuntime: async () => undefined });
    }
    if (savedApp && !jointW2App || configureQuoteDeployment) names.push('database/tax-filing-case-reviewed-return',
      'database/tax-filing-case-filing', 'database/tax-filing-case-notifications',
      'server/tax-filing-cases/reviewed-return', 'server/tax-filing-cases/reviewed-return-model');
    if (realDocumentConfiguration?.protectedFileTiming) names.push('server/authentication/database-trace');
    if (realDocumentConfiguration?.privateFileRequests) names.push('database/tax-filing-case-file-requests',
      'server/tax-filing-cases/private-file-requests', 'features/tax-filing-cases/client-routes');
    if (realDocumentConfiguration?.originalDocumentExport) names.push('database/tax-filing-case-document-original-export',
      'server/tax-filing-cases/document-original-export', 'server/tax-filing-cases/document-original-export-custody',
      'server/authentication/session-policy');
    if (realDocumentConfiguration?.reviewedReturn) names.push('database/tax-filing-case-reviewed-return', 'database/tax-filing-case-filing',
      'database/tax-filing-case-notifications', 'database/identity-review', 'database/identity-practice-authorizations',
      'database/identity-practice-verification', 'server/identity-review/form-8879-verification', 'server/identity-review/modlet-client',
      'server/tax-filing-cases/reviewed-return', 'server/tax-filing-cases/reviewed-return-model',
      'server/tax-filing-cases/reviewed-return-handler', 'server/tax-filing-cases/preparation-pilot',
      'server/authentication/own-dashboard', 'server/authentication/dashboard-handler', 'server/authentication/account-handler',
      'features/client-dashboard/case-view-contract',
      'features/tax-filing-cases/client-routes', 'features/client-identity/practice-authorization-contracts',
      'server/identity-review/custody', 'server/identity-review/errors', 'server/identity-review/policy',
      'server/identity-review/services', 'server/identity-review/handler', 'server/identity-review/practice-authorization',
      'server/identity-review/practice-reviewed-return');
    if (realDocumentConfiguration?.practiceFiling) names.push('server/tax-filing-cases/filing-attempts');
    if (realDocumentConfiguration?.replacementNeededMail || realDocumentConfiguration?.filingUpdateMail
      || realDocumentConfiguration?.documentRequestMail) names.push('database/tax-filing-case-notifications',
      'server/tax-filing-cases/replacement-notices', 'features/tax-filing-cases/client-routes');
    const load = await loader(names, replacements, runtime.caseRequestOrigin, questions, documentMode, features,
      normalDocuments?.configuration.caseIds ?? realDocumentConfiguration?.caseIds,
      ordinaryStaffHandoff ? { ...realDocumentConfiguration, ordinaryApprovalId } : realDocumentConfiguration);
    const trace = realDocumentConfiguration?.protectedFileTiming ? load('server/authentication/database-trace') : undefined;
    let realRuntime, ordinaryDocuments, ordinaryStorage, releaseFixture;
    if (realDocumentConfiguration && !savedStaffReceipt) {
      const documentRuntime = load('server/tax-filing-cases/intake-document-runtime');
      if (freshCustomer) {
        const { root, processorProfilePath, processorProfileSha256, wakeAfterOrdinaryUpload } = realDocumentConfiguration;
        assert.equal(typeof wakeAfterOrdinaryUpload === 'function', ordinaryStaffHandoff);
        releaseFixture = releaseStorageFixture();
        ordinaryStorage = await load('server/tax-filing-cases/intake-document-storage')
          .createReleaseIntakeDocumentStorage(root, releaseFixture.profile, releaseFixture.sdk);
        ordinaryDocuments = await documentRuntime.createOrdinaryDraftDocumentRuntime({
          processorProfilePath, root, storage: ordinaryStorage, reservedPracticeCaseIds: [],
          ...(ordinaryStaffHandoff ? { processorProfileSha256, wakeAfterCommit: true } : {}),
        });
        if (ordinaryStaffHandoff) replacements.set(file('server/tax-filing-cases/intake-document-runtime'), {
          ...documentRuntime, getOrdinaryIntakeDocumentRuntime: async admittedOrigin =>
            admittedOrigin === runtime.caseRequestOrigin ? ordinaryDocuments : undefined,
        });
      } else if (realDocumentConfiguration.documentRequestMail) {
        const { root, processorProfilePath, documentScope, ruleSetVersionId, taxSlayerMappingVersionId } = realDocumentConfiguration;
        await assert.rejects(documentRuntime.getIntakeDocumentRuntime(), error => error.statusCode === 503);
        const storage = await load('server/tax-filing-cases/intake-document-storage').createIntakeDocumentStorage(root);
        realRuntime = await documentRuntime.createCheckedCaseDocumentRuntime({
          processorProfilePath, root, storage, scope: documentScope, versions: { ruleSetVersionId, taxSlayerMappingVersionId },
          async readReadiness({ intake, userId }) {
            const admitted = intake.taxFilingCaseId === documentScope.caseId && userId === documentScope.clientUserId;
            return { identityApproved: admitted, consentAccepted: admitted };
          },
        });
      } else realRuntime = await documentRuntime.getIntakeDocumentRuntime();
    }
    assert.ok(!realDocumentConfiguration || savedStaffReceipt || realRuntime || ordinaryDocuments, 'Actual configured document runtime required.');
    const californiaPreparationCaseId = realDocumentConfiguration?.californiaFilingReplacement
      ? realDocumentConfiguration.caseIds[0] : undefined;
    if (californiaPreparationCaseId) assert.deepEqual(realRuntime.configuration.caseIds, [californiaPreparationCaseId]);
    const preparationRuntime = realDocumentConfiguration?.originalDocumentExport
      ? { ...realRuntime, storage: { ...realRuntime.storage, async readSealedOriginal(id, expected) {
        const afterRead = realDocumentConfiguration.beginOriginalRead(id, expected);
        const stored = await realRuntime.storage.readSealedOriginal(id, expected);
        try {
          await afterRead();
          return stored;
        } catch (error) { stored.bytes.fill(0); throw error; }
      } } } : californiaPreparationCaseId ? { ...realRuntime, configuration: { ...realRuntime.configuration,
        // Only the private Staff handler needs the California practice selector.
        // The real Client document runtime still owns its normal case and signed-in Client checks.
        secondPractice: { caseId: californiaPreparationCaseId, clientEmail: 'codex+user1@placeq.com' } } } : realRuntime;
    const reviewedRuntime = realDocumentConfiguration?.reviewedReturn
      ? await load('server/tax-filing-cases/reviewed-return-handler').getLocalReviewedReturnRuntime() : undefined;
    assert.ok(!realDocumentConfiguration?.reviewedReturn || reviewedRuntime, 'Actual socket-only reviewed-return runtime required.');
    assert.ok(!realDocumentConfiguration?.filingUpdateMail || reviewedRuntime?.policy.filingUpdateNotice?.origin === runtime.caseRequestOrigin,
      'Filing update capture requires the native fixture origin and its actual notice writer.');
    const practiceServices = reviewedRuntime && load('server/identity-review/practice-authorization').createPracticeAuthorizationService(
      load('server/identity-review/practice-reviewed-return').createPracticeReviewedReturnReader(reviewedRuntime.policy));
    const services = load('server/tax-filing-cases/intake');
    const adapters = load('server/tax-filing-cases/intake-guided');
    const guided = realRuntime?.guided ?? (normalMock ? adapters.createMockQuestionsOnlyGuidedIntakeAdapter(normalMock)
      : mockDocumentOptions ? adapters.createLocalQuestionsOnlyGuidedIntakeAdapter(mockDocumentOptions)
      : spouseBrowser || freshCustomer ? adapters.createQuestionsOnlyGuidedIntakeAdapter({ JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED: 'true' })
      : guidedOptions && adapters.createLocalGuidedIntakeAdapter(guidedOptions));
    configuredGuided = guided;
    const versionServices = load('server/tax-filing-cases/intake-versions');
    const intakeVersions = versionOptions && versionServices.createLocalIntakeVersionsAdapter(versionOptions);
    const savedRequestStorage = realDocumentConfiguration?.savedRequestStorage;
    let requestedFileStorage;
    const previewStorage = realDocumentConfiguration?.savedStaffPreviewDirectory
      ? await load('server/tax-filing-cases/intake-document-storage')
        .createIntakeDocumentStorage(realDocumentConfiguration.savedStaffPreviewDirectory) : undefined;
    if (previewStorage) {
      const documentRuntime = load('server/tax-filing-cases/intake-document-runtime');
      assert.equal(typeof documentRuntime.getOrdinaryIntakePreviewStorage, 'function');
      const reader = Object.freeze({ readDerivative: previewStorage.readDerivative });
      replacements.set(file('server/tax-filing-cases/intake-document-runtime'), {
        ...documentRuntime, getOrdinaryIntakePreviewStorage: async origin => origin === runtime.caseRequestOrigin ? reader : undefined,
      });
    }
    if (savedRequestStorage) {
      const documentRuntime = load('server/tax-filing-cases/intake-document-runtime');
      const documents = load('server/tax-filing-cases/intake-document-storage');
      if (jointW2App || realDocumentConfiguration.jointWorker) {
        requestedFileStorage = await documents.createIntakeDocumentStorage(savedRequestStorage);
      } else {
        const { profile, sdk } = releaseStorageFixture();
        requestedFileStorage = await documents.createReleaseIntakeDocumentStorage(savedRequestStorage, profile, sdk);
      }
      const storage = requestedFileStorage;
      const reader = Object.freeze({ readDerivative: storage.readDerivative });
      replacements.set(file('server/tax-filing-cases/intake-document-runtime'), {
        ...documentRuntime,
        getOrdinaryIntakePreviewStorage: async origin => origin === runtime.caseRequestOrigin ? reader : undefined,
        getOrdinaryIntakeRequestedFileStorage: async (origin, caseId) =>
          origin === runtime.caseRequestOrigin && storage.usesCloudCustody(caseId) ? storage : undefined,
      });
    }
    const ordinaryProof = ordinaryStaffHandoff ? await createOrdinaryIntakeProof({
      owner: runtimeOptions.fixtureOwnerPool, webRole: pool.options.user, runtime, load, documents: ordinaryDocuments,
      previewStorage, origin: runtime.caseRequestOrigin, approvalId: ordinaryApprovalId, scopeKey: ordinaryScopeKey,
      preassignedEligibility: realDocumentConfiguration.preassignedEligibility,
      configureQuoteDeployment, approvedReceipt, assignedFounder: realDocumentConfiguration.assignedFounder,
      staffControls: realDocumentConfiguration.staffControls,
      requestFounder: realDocumentConfiguration.requestFounder,
      ordinaryFileRequest: realDocumentConfiguration.ordinaryFileRequest,
      jointW2Replacement: realDocumentConfiguration.jointW2Replacement,
      jointBrowser: savedApp && !jointW2App, jointW2App,
    }) : undefined;
    const privateRequests = realDocumentConfiguration?.privateFileRequests
      ? load('server/tax-filing-cases/private-file-requests') : undefined;
    let documentRequestNotice, failDocumentRequestNotice = false;
    if (realDocumentConfiguration?.documentRequestMail) {
      const { mail } = await loadCaseNotificationEngine();
      const { enqueueDocumentRequestNotice, fromDrizzle } = mail.get('@jambo-finance/mail/queue');
      assert.equal(typeof enqueueDocumentRequestNotice, 'function', 'Build Document Request Mail before running the capture.');
      documentRequestNotice = { origin: runtime.caseRequestOrigin, async enqueue(transaction, publication) {
        const id = await enqueueDocumentRequestNotice(fromDrizzle(transaction, sql), publication, 'capture-only');
        if (failDocumentRequestNotice) {
          failDocumentRequestNotice = false;
          throw new Error('The disposable notice write is being rolled back.');
        }
        return id;
      } };
    }
    let replacementNotice;
    if (realDocumentConfiguration?.replacementNeededMail) {
      const { mail } = await loadCaseNotificationEngine();
      const { enqueueReplacementNeededNotice, fromDrizzle } = mail.get('@jambo-finance/mail/queue');
      assert.equal(typeof enqueueReplacementNeededNotice, 'function', 'Build the replacement notice Mail package before the fixture.');
      replacementNotice = { origin: realDocumentConfiguration.publicOrigin, enqueue: (transaction, publication) =>
        enqueueReplacementNeededNotice(fromDrizzle(transaction, sql), publication) };
    }
    const methods = guided ? Object.fromEntries(['listOwnIntakeDrafts', 'openOwnIntake', 'readOwnIntake',
      'createOrResumeOwnIntake', 'saveOwnIntake', 'recordOwnIntakeUpload', 'reviewOwnGuidedIntake', 'sendOwnGuidedIntake',
      'readOwnIntakeVersions', 'upgradeOwnIntakeVersions', 'upgradeOwnConfiguredIntakeVersions']
      .map(name => [name, (headers, input, policy = {}, ...args) => services[name](headers, input,
        { ...policy, guided, ...(intakeVersions ? { intakeVersions } : {}) }, ...args)])) : {};
    return { ...runtime, ...services, ...methods,
      ...(savedRequestStorage ? { async requestedFileRoute(request) {
        const handlers = load('app/api/account/intake/documents/route');
        return handlers[request.method](request);
      }, ordinaryNoticeReader: realDocumentConfiguration.jointWorker ? undefined
        : await load('server/mail-worker/protected-notice-listener').getConfiguredProtectedNoticeRead(true, false),
      requestedFileProcessing: {
        storage: requestedFileStorage,
        createProcessor: load('server/tax-filing-cases/document-processor').createDocumentProcessor,
        createPorts: load('server/tax-filing-cases/document-processing').createDocumentProcessingPorts,
      } } : {}),
      ...(ordinaryProof ? { ordinaryProof } : {}),
      ...(ordinaryDocuments ? {
        close() { releaseFixture.close(); runtime.close(); },
        ordinaryAccountHandler: load('server/authentication/account-handler').handleAccountRequest,
        ordinaryDashboardHandler: load('server/authentication/dashboard-handler').handleDashboardRequest,
      } : {}),
      ...(trace ? { async traceProtectedFile(work) {
        const traceId = randomUUID().replaceAll('-', '').slice(0, 16);
        const capture = await trace.captureAuthDatabaseTiming(pool, traceId, traceId, work);
        const { timing } = capture;
        return { result: capture.result, timing: { handlerMs: timing.durationMs, phases: timing.protectedFile ?? [],
          queries: timing.statements.length, omitted: timing.omitted,
          sqlMs: timing.statements.reduce((sum, statement) => sum + statement.durationMs, 0),
          checkoutMs: timing.checkouts.reduce((sum, checkout) => sum + checkout.durationMs, 0) } };
      } } : {}),
      ...(spouseBrowser ? {
        createSpouseBrowserIntakeHandler: caseId => load('server/tax-filing-cases/intake-handler')
          .createIntakeRequestHandler({ origin: runtime.caseRequestOrigin, guided, spouseInvitations: { caseIds: [caseId] } }),
        spouseBrowserAccount: request => load('server/authentication/account-handler').handleAccountRequest(request, { origin: runtime.caseRequestOrigin }),
      } : {}),
      ...(reviewedRuntime ? {
        reviewedReturnPolicy: reviewedRuntime.policy,
        validateReviewedResource: load('configuration/authentication-access').validateResourceRequest,
        readApprovedReturnInTransaction: load('server/tax-filing-cases/reviewed-return').readApprovedReturnInTransaction,
        readReviewReadyPublicationInTransaction: load('server/tax-filing-cases/reviewed-return').readReviewReadyPublicationInTransaction,
        ...(realDocumentConfiguration.practiceSigningInvitation ? {
          parsePracticeSigningExpected: load('server/identity-review/practice-authorization').parsePracticeAuthorizationExpected,
          withOwnPracticeSigningRequest: practiceServices.withOwnPracticeSigningRequest,
        } : {}),
        ...(realDocumentConfiguration.filingUpdateMail ? { readFilingUpdateLinkInTransaction:
          load('server/tax-filing-cases/filing-attempts').readFilingUpdateLinkInTransaction } : {}),
        nativeReviewedReturnHandler: load('server/tax-filing-cases/reviewed-return-handler').createReviewedReturnRequestHandler({
          origin: runtime.caseRequestOrigin, ...reviewedRuntime, measureProtectedFile: trace?.measureProtectedFile }),
        nativePracticeAuthorizationHandler: load('server/identity-review/handler').createIdentityRequestHandler({
          origin: runtime.caseRequestOrigin, audience: 'client', getPracticeServices: async () => practiceServices }),
        nativeReviewedDashboard: load('server/authentication/dashboard-handler').handleDashboardRequest,
        nativeReviewedProfile: load('server/authentication/account-handler').handleAccountRequest,
      } : {}),
      ...(realDocumentConfiguration?.staffFacts ? {
        nativePreparationSchema: load('database/tax-filing-case-preparation'),
        nativeReplacementSchema: replacementTables(load),
        nativePreparationHandler: load('server/tax-filing-cases/preparation-handler')
          .createPreparationRequestHandler({ origin: runtime.caseRequestOrigin, getIntakeRuntime: async () => preparationRuntime,
            measureProtectedFile: trace?.measureProtectedFile,
            ...(californiaPreparationCaseId ? { californiaPrimaryW2CaseId: californiaPreparationCaseId } : {}),
            ...(privateRequests ? { readRequestedAttachments: privateRequests.readRequestedAttachmentsInTransaction,
              requestFiles: (headers, input) => privateRequests.requestPrivateCaseFiles(headers, input, realDocumentConfiguration.caseIds[0],
                documentRequestNotice) } : {}),
            ...(replacementNotice ? { replacementNotice } : {}),
            ...(realDocumentConfiguration.originalDocumentExport ? { originalDocumentExportCaseId: realDocumentConfiguration.caseIds[0] } : {}) }),
        nativeWorkspaceHandler: load('server/staff-workspace/http-handler')
          .createStaffWorkspaceRequestHandler({ origin: runtime.caseRequestOrigin }),
        nativeStaffSessionHandler: load('server/staff-session/http-handler').createStaffSessionRequestHandler({
          origin: runtime.caseRequestOrigin, assertStaff: load('server/staff-workspace/access').assertCurrentWorkspaceStaff,
          paths: { status: '/api/staff-workspace/session/status', activity: '/api/staff-workspace/session/activity',
            lock: '/api/staff-workspace/session/lock' },
        }),
      } : {}),
      ...(documentRequestNotice ? {
        readDocumentRequestLinkInTransaction: privateRequests.readDocumentRequestLinkInTransaction,
        failNextDocumentRequestNotice() { failDocumentRequestNotice = true; },
      } : {}),
      ...(realDocumentConfiguration?.originalDocumentExport ? {
        originalExportCustody: load('server/tax-filing-cases/document-original-export-custody'),
      } : {}),
      ...(documentMode ? {
        intakeDocumentsHandler: realRuntime || ordinaryDocuments ? load('server/tax-filing-cases/intake-documents-handler')
          .createIntakeDocumentsHandler({ getRuntime: async () => realRuntime, forOwnDraft: ordinaryDocuments?.forOwnDraft,
            wakeAfterUpload: realDocumentConfiguration?.wakeAfterOrdinaryUpload })
          : load('server/tax-filing-cases/intake-documents-handler').handleIntakeDocuments,
        registerDocumentVersion: load('server/tax-filing-cases/document-safety').registerDocumentVersion,
        staffIntakeSubmissionsHandler: load('app/api/staff/intake-submissions/route').POST,
        staffIntakeSpousePermissionsHandler: load('app/api/staff/intake-spouse-permissions/route').POST,
      } : {}),
      ...(realRuntime || ordinaryStorage ? { nativeDocumentRuntime: realRuntime ?? { storage: ordinaryStorage },
        documentProcessingService: load('server/tax-filing-cases/document-safety'),
        createNativeDocumentProcessor: load('server/tax-filing-cases/document-processor').createDocumentProcessor } : {}),
      ...((normalMock || realDocumentConfiguration) ? { ...load('server/tax-filing-cases/intake-submissions'),
        ...load('server/tax-filing-cases/intake-spouse-permissions') } : {}),
      projectIntakeDocumentState: adapters.projectIntakeDocumentState,
      createLocalIntakeRuleDefinition: versionServices.createLocalIntakeRuleDefinition,
      ...(guided ? { guidedIntakeHandler: request => {
        const householdCaseId = householdConfirmationCaseId?.();
        return load('server/tax-filing-cases/intake-handler').createIntakeRequestHandler({ origin: runtime.caseRequestOrigin,
          guided, ...(intakeVersions ? { intakeVersions } : {}),
          ...(ordinaryProof ? { forOwnReview: ordinaryProof.forOwnReview } : {}),
          ...(ordinaryDocuments ? { readCheckedDocumentsViewer: async (headers, caseId, signal) =>
            (await ordinaryDocuments.forOwnDraft(headers, caseId, signal))?.viewerUserId } : {}),
          ...(householdCaseId ? { householdConfirmationCaseIds: [householdCaseId] } : {}),
          ...(realDocumentConfiguration?.replacementRequests ? { replacementReceipts: true } : {}) })(request);
      } } : {}),
      ...(guided || questions ? {
      guidedSessionHandler: load('server/authentication/session-policy-handler').createSessionPolicyRequestHandler({
        origin: runtime.caseRequestOrigin,
        paths: { status: '/api/account/session/status', activity: '/api/account/session/activity', lock: '/api/account/session/lock' },
        services: {
          status: headers => runtime.readSessionPolicyStatus(headers),
          activity: (headers, input) => runtime.recordAccountSessionActivity(headers, input),
          lock: (headers, input) => runtime.lockCurrentSignIn(headers, input),
        },
      }) } : {}),
      intakeRoute: load('app/api/account/intake/route') };
  } catch (error) { runtime.close(); throw error; }
}

const documentQueueRole = 'fixture_native_document_queue';

async function installDocumentQueueRole(pool) {
  await pool.query(`CREATE ROLE ${documentQueueRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  for (const grant of buildPgBossQueueGrantStatements(documentQueueRole)) await pool.query(grant);
}

async function startDocumentOnlyWorker(settings, ports, log = () => {}) {
  const queue = new Pool({ connectionString: settings.DATABASE_URL, max: 1, connectionTimeoutMillis: 5000 });
  try {
    const { rows } = await queue.query(`SELECT current_user AS role,session_user AS login,inet_server_addr() AS address,
      (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser`);
    const role = documentQueueRole;
    assert.deepEqual(rows, [{ role, login: role, address: null, superuser: false }]);
    await assert.rejects(queue.query('SELECT id FROM tax_filing_case'), error => error.code === '42501');
  } finally { await queue.end(); }

  const { startWorker } = await import(new URL('../../../worker/dist/main.js', import.meta.url).href);
  return startWorker(settings, log, {
    documentProcessingOnly: true,
    documentProcessing: { ports, policy: {
      queueName: ports.queueName, policy: 'singleton', expireInSeconds: 180, heartbeatSeconds: 60,
      touchIntervalSeconds: 20, processorBudgetMilliseconds: 120000, retryLimit: 2, retryDelay: 5,
      retryBackoff: true, retryDelayMax: 15, maxAgeMilliseconds: 300000,
    } },
  });
}

async function waitForDocumentWorkerIdle(worker, since = 0, timeout = 8000) {
  const deadline = globalThis.performance.now() + timeout;
  do {
    const { phase, queuedCount, observedAt } = worker.snapshot();
    if (phase === 'idle' && queuedCount === 0 && Date.parse(observedAt) > since) {
      return { phase, queuedCount, observedAt };
    }
    await delay(since ? 200 : 25);
  } while (globalThis.performance.now() < deadline);
  assert.fail('The isolated document worker did not observe an empty queue and park.');
}

async function readCreatedOrdinaryJob(database, caseId, versionId = null) {
  const { rows } = await database.execute(sql`SELECT v.id,clock_timestamp() AS "visibleAt"
    FROM tax_filing_case_document_version v JOIN application_jobs.job j
      ON j.name=CASE WHEN v.source_metadata->'custody'->>'provider'='s3-intake'
        THEN 'case-document-processing-hosted' ELSE 'case-document-processing' END AND j.id=v.id
    WHERE v.tax_filing_case_id=${caseId} AND (${versionId}::uuid IS NULL OR v.id=${versionId}::uuid)
      AND j.state='created' AND j.retry_count=0 AND j.started_on IS NULL
      AND j.data=jsonb_build_object('caseId',v.tax_filing_case_id::text,'versionId',v.id::text,'attemptId',v.id::text)
      AND NOT EXISTS (SELECT 1 FROM tax_filing_case_document_processing_attempt a WHERE a.version_id=v.id)
    LIMIT 2`);
  assert.equal(rows.length, 1, 'The exact producer job must already be committed and unclaimed.');
  return rows[0];
}

async function readCompletedDocumentTiming(owner, caseId, versionId, visibleAt, parkedAt, armed) {
  // Raw Drizzle execution returns the PostgreSQL timestamp as text.
  const wakeObservedAt = new Date(visibleAt);
  assert.ok(Number.isFinite(wakeObservedAt.getTime()), 'The committed job must have a valid observation time.');
  const deadline = globalThis.performance.now() + 5000;
  let read;
  do {
    read = await owner.query(`SELECT v.id AS "versionId",v.created_at AS "savedAt",j.start_after AS "queuedAt",
      j.started_on AS "claimedAt",a.started_at AS "attemptStartedAt",r.checked_at AS "checkedAt",
      j.completed_on AS "completedAt",r.outcome
      FROM tax_filing_case_document_version v JOIN tax_filing_case_document_current c
        ON c.tax_filing_case_id=v.tax_filing_case_id AND c.document_id=v.document_id AND c.version_id=v.id
      JOIN application_jobs.job j ON j.name=CASE WHEN v.source_metadata->'custody'->>'provider'='s3-intake'
        THEN 'case-document-processing-hosted' ELSE 'case-document-processing' END AND j.id=v.id
      JOIN tax_filing_case_document_processing_attempt a ON a.version_id=v.id AND a.attempt_number=1
        AND a.source_sha256=v.sha256 AND a.source_binding_sha256=v.source_binding_sha256 AND a.policy_sha256=v.policy_sha256
      JOIN tax_filing_case_document_processing_result r ON r.attempt_id=a.id AND r.version_id=a.version_id
        AND r.lease_token=a.lease_token
      WHERE v.tax_filing_case_id=$1 AND v.id=$2 AND j.state='completed' AND j.retry_count=0
        AND j.data=jsonb_build_object('caseId',v.tax_filing_case_id::text,'versionId',v.id::text,'attemptId',v.id::text)
        AND NOT EXISTS (SELECT 1 FROM tax_filing_case_document_processing_attempt later
          WHERE later.version_id=v.id AND later.attempt_number>1)`, [caseId, versionId]);
    if (read.rowCount !== 0) break;
    await delay(25);
  } while (globalThis.performance.now() < deadline);
  assert.equal(read.rowCount, 1, 'The exact current version must have a settled native job and one saved result.');
  const { outcome, savedAt, queuedAt, claimedAt, attemptStartedAt, checkedAt, completedAt } = read.rows[0];
  assert.equal(outcome, 'safe');
  // The queue's created_on uses the transaction clock. The producer sets
  // start_after with the database wall clock just before the job is saved.
  const times = [savedAt, queuedAt, wakeObservedAt, claimedAt, attemptStartedAt, checkedAt, completedAt].map(value => value?.getTime());
  assert.ok(times.every((value, index) => Number.isFinite(value) && (index === 0 || value >= times[index - 1])));
  // An empty dedicated worker schedules recovery after 120 s. Leave a
  // margin so an observation close to that fallback cannot count as a wake.
  assert.equal(claimedAt.getTime() < parkedAt + 115_000, armed, 'The claim must match the expected wake or idle sweep.');
  return { versionId, outcome, savedAt: savedAt.toISOString(), claimedAt: claimedAt.toISOString(), checkedAt: checkedAt.toISOString(),
    queuedAt: queuedAt.toISOString(), completedAt: completedAt.toISOString(), armed };
}

/** Rebuild one retained fictional package in a new socket-only database. Only
 * the ordinary native Staff handlers are exposed to the browser bridge. */
export async function startSavedOrdinaryStaffIntakeBackend({ publicOrigin, report, checkedPreview = false, preassignedEligibility = false,
  ordinaryFileRequest = false, jointW2Replacement = false, processorProfilePath, processorProfileSha256, isolatedAppSecret, jointWorkerMode,
  requestFounder }) {
  assert.ok(typeof checkedPreview === 'boolean' && typeof preassignedEligibility === 'boolean' && !(checkedPreview && preassignedEligibility));
  assert.ok(typeof ordinaryFileRequest === 'boolean' && (!ordinaryFileRequest || preassignedEligibility));
  assert.ok(requestFounder === undefined || ['primary', 'backup'].includes(requestFounder)
    && ordinaryFileRequest && !jointW2Replacement && !processorProfilePath && !processorProfileSha256);
  assert.ok(typeof jointW2Replacement === 'boolean' && (!jointW2Replacement || ordinaryFileRequest
    && path.isAbsolute(processorProfilePath) && /^[0-9a-f]{64}$/.test(processorProfileSha256)));
  assert.ok(jointWorkerMode === undefined || jointW2Replacement && !isolatedAppSecret
    && ['wake', 'missed'].includes(jointWorkerMode) && process.env.JAMBO_TEST_SECTION === 'joint-w2-worker');
  assert.ok(isolatedAppSecret === undefined || jointW2Replacement && typeof isolatedAppSecret === 'string'
    && /^[a-zA-Z0-9_-]{64}$/.test(isolatedAppSecret), 'Only the isolated joint W-2 app may share its sign-in setting.');
  const location = checkStaffOrigin(publicOrigin);
  const fixture = await createSubmissionIntakeFixture({ documentSafety: true });
  let runtime;
  async function close() {
    try { runtime?.close(); } finally { await fixture.close(); }
  }
  try {
    let savedRequestStorage, jointWorker;
    const localJoint = Boolean(isolatedAppSecret || jointWorkerMode);
    if (jointWorkerMode) {
      const { registration, submission, uploads: [file] } = report.flows[0];
      const db = new URL('postgresql://localhost:' + fixture.pool.options.port + '/postgres');
      db.username = fixture.runtimePool.options.user;
      db.searchParams.set('host', fixture.directory);
      db.searchParams.set('sslmode', 'disable');
      jointWorker = { databaseUrl: db.href, socketPath: path.join(fixture.directory, 'doc-wake.sock'), after: [],
        selection: { taxFilingCaseId: registration.caseId, submissionId: submission.id, sourceId: file.source.id,
          documentVersionId: file.versionId, processorProfilePath, processorProfileSha256 } };
    }
    if (ordinaryFileRequest) {
      assert.ok(!process.env.MAIL_WAKE_SOCKET_PATH && !process.env.MAIL_WAKE_RELAY_SECRET);
      await fixture.pool.query(await readFile(path.join(migrationsFolder, '0044_intake_release_s3_custody.sql'), 'utf8'));
      savedRequestStorage = path.join(fixture.directory, localJoint ? 'joint-w2-preview' : 'requested-attachments');
      await mkdir(savedRequestStorage, { mode: 0o700 });
    }
    runtime = await createIntakeRuntime(fixture.runtimePool, { fixtureOwnerPool: fixture.pool, nativeBrowserOrigin: publicOrigin,
      ...(isolatedAppSecret ? { isolatedAppSecret } : {}),
      questions: true, realDocumentConfiguration: { freshCustomer: true, ordinaryStaffHandoff: true,
        savedStaffReceipt: true, preassignedEligibility, caseIds: [], ordinaryFileRequest, savedRequestStorage, jointWorker,
        ...(requestFounder ? { requestFounder, jointW2Replacement: true } : {}),
        ...(jointW2Replacement ? { jointW2Replacement, processorProfileSha256 } : {}), ...(checkedPreview ? {
          savedStaffPreviewDirectory: path.join(fixture.directory, 'restored-staff-w2'),
        } : {}) } });
    const { verify: verifyReceipt, ...saved } = await runtime.ordinaryProof.restoreSavedStaffReceipt(report);
    if (ordinaryFileRequest) {
      for (const migration of ['0039_tax_filing_case_file_requests', '0040_tax_filing_case_file_request_instruction']) {
        await fixture.pool.query(await readFile(path.join(migrationsFolder, `${migration}.sql`), 'utf8'));
      }
      const webRole = fixture.runtimePool.options.user;
      for (const grant of additionalDocumentGrants(webRole, { fileRequests: true })) await fixture.pool.query(grant);
      if (jointWorker) {
        const { renderQueueConstruction } = await import('@jambo-finance/mail/migrations');
        if (!(await fixture.pool.query("SELECT to_regclass('application_jobs.job') AS installed")).rows[0].installed) {
          await fixture.pool.query(renderQueueConstruction());
        }
        for (const grant of buildPgBossQueueGrantStatements(webRole, 'producer')) await fixture.pool.query(grant);
        await installDocumentQueueRole(fixture.pool);
      } else await prepareDocumentRequestBrowserMail({ owner: fixture.pool, webRole });
      const queueName = localJoint ? 'case-document-processing' : 'case-document-processing-hosted';
      await fixture.pool.query('SELECT application_jobs.create_queue($1,$2::jsonb)', [queueName,
        JSON.stringify({ policy: 'singleton', partition: false, notify: false, expireInSeconds: 180, heartbeatSeconds: 60,
          retryLimit: 2, retryDelay: 5, retryBackoff: true, retryDelayMax: 15 })]);
      const { taxFilingCaseId, recipient } = saved;
      if (jointW2Replacement) {
        // Restore the archived receipt for the exact owner's inventory only.
        // All byte reads, new uploads and processing still use the private store.
        const { uploadRequestId, fileReceipt } = saved.jointW2;
        const storage = runtime.requestedFileProcessing.storage;
        if (localJoint) await restoreJointW2Inventory(savedRequestStorage, saved.jointW2, storage);
        Object.assign(saved.jointW2, { root: savedRequestStorage, processorProfilePath, processorProfileSha256,
          storage: localJoint ? storage : { ...storage, async listCase(context) {
            const files = await storage.listCase(context);
            if (context.taxFilingCaseId !== taxFilingCaseId || context.userId !== recipient.userId) return files;
            assert.ok(files.every(file => file.uploadRequestId !== uploadRequestId && file.documentReceipt.versionId !== saved.versionId));
            return [{ uploadRequestId, documentReceipt: globalThis.structuredClone(fileReceipt) }, ...files];
          } } });
      }
      const processorRole = 'fixture_requested_document_processor';
      const findJobs = async slotId => (await fixture.pool.query(`SELECT v.id,j.data FROM tax_filing_case_document_version v
        JOIN application_jobs.job j ON j.name=$3 AND j.id=v.id
        WHERE v.tax_filing_case_id=$1 AND v.upload_request_id=$2`, [taxFilingCaseId, slotId, queueName])).rows;
      async function jointReplacement(connection, versionId) {
        const { rows } = await connection.query(`SELECT u.command_id, s.handoff_id
          FROM tax_filing_case_intake_page_request q
          JOIN tax_filing_case_intake_page_response u ON u.tax_filing_case_id=q.tax_filing_case_id
            AND u.replacement_request_id=q.id AND u.kind='upload' AND u.actor_user_id=q.client_user_id
          JOIN tax_filing_case_document_version v ON v.tax_filing_case_id=q.tax_filing_case_id AND v.document_id=q.document_id
            AND v.id=u.replacement_version_id AND v.upload_request_id=u.command_id AND v.uploader_user_id=q.client_user_id
          JOIN tax_filing_case_document_current c ON c.tax_filing_case_id=v.tax_filing_case_id AND c.version_id=v.id
          JOIN tax_filing_preparation_pickup a ON a.case_id=q.tax_filing_case_id AND a.id=q.assignment_id
            AND a.worker_id=q.requesting_user_id AND a.state='assigned' AND a.ended_at IS NULL
          LEFT JOIN tax_filing_case_intake_page_response s ON s.tax_filing_case_id=q.tax_filing_case_id
            AND s.replacement_request_id=q.id AND s.kind='send' AND s.actor_user_id=q.client_user_id AND s.replacement_version_id=v.id
          WHERE q.tax_filing_case_id=$1 AND v.id=$2 AND q.submission_id=$3 AND q.predecessor_version_id=$4
            AND q.client_user_id=$5 AND q.assignment_id=$6 AND q.requesting_user_id=$7 AND q.source_id=$8
            AND q.person='primary' AND q.form_number=1 AND q.part='whole'`,
        [taxFilingCaseId, versionId, saved.submissionId, saved.versionId, recipient.userId, saved.assignmentId,
          saved.viewer.userId, saved.sourceId]);
        assert.equal(rows.length, 1, 'Expected the exact primary W-2 replacement on the saved assignment.');
        return rows[0];
      }
      if (processorProfilePath) {
        await fixture.pool.query(`CREATE ROLE ${processorRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
        for (const grant of buildNeonDocumentGrantStatements(processorRole, 'processor')) await fixture.pool.query(grant);
      }
      async function withProcessor(enqueue, work) {
        assert.ok(processorProfilePath && path.isAbsolute(processorProfilePath));
        const stat = await lstat(processorProfilePath);
        assert.ok(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o022) === 0 && stat.size <= 65_536);
        const bytes = await readFile(processorProfilePath);
        assert.equal(createHash('sha256').update(bytes).digest('hex'), processorProfileSha256);
        const profile = { ...JSON.parse(bytes.toString('utf8')), scratchRoot: path.join(savedRequestStorage, 'scratch') };
        const { storage, createProcessor, createPorts } = runtime.requestedFileProcessing;
        const processor = createProcessor(profile, storage);
        const worker = new Pool({ ...fixture.pool.options, user: processorRole, max: 1 });
        try {
          const { rows: [active] } = await worker.query('SELECT current_user AS role,inet_server_addr() AS address');
          assert.deepEqual(active, { role: processorRole, address: null });
          const ports = createPorts({ database: drizzle({ client: worker }), storage, processor,
            processorId: 'actual-native-clamav-poppler-libvips', enqueue });
          return await work(ports, worker, profile);
        } finally { await worker.end(); }
      }

      async function runJointDocumentWorker(slotId, upload) {
        const { load } = saved.jointW2;
        const { enqueueDocumentProcessing } = load('server/tax-filing-cases/document-processing');
        const enqueue = (tx, task) => enqueueDocumentProcessing(tx, task, { wakeMailWorker: false });
        return withProcessor(enqueue, async (ports, _processor, profile) => {
          await load('server/tax-filing-cases/document-processor-node').assertDocumentProcessorHost(profile);
          const queueUrl = new URL(jointWorker.databaseUrl);
          queueUrl.username = documentQueueRole;
          const events = [];
          const worker = await startDocumentOnlyWorker({ DATABASE_URL: queueUrl.href, PUBLIC_APP_ORIGIN: publicOrigin,
            MAIL_POLL_SECONDS: '1', JAMBO_DOCUMENT_WAKE_SOCKET_PATH: jointWorker.socketPath }, ports, event => events.push(event.event));
          try {
            const idle = await waitForDocumentWorkerIdle(worker);
            const parkedAt = Date.parse(idle.observedAt);
            const { receipt } = await upload();
            const { versionId } = receipt;
            assert.notEqual(versionId, saved.versionId);
            const pending = await readCreatedOrdinaryJob(drizzle({ client: fixture.pool }), taxFilingCaseId, versionId);
            assert.deepEqual(await jointReplacement(fixture.pool, versionId), { command_id: slotId, handoff_id: null });
            assert.equal(worker.snapshot().phase, 'idle');
            // The route registered one Next after() callback. Deliver it only in
            // the signaled case. No Client reads, retries or manual processing.
            assert.equal(jointWorker.after.length, 1, 'Expected a single post-commit document wake.');
            const wake = jointWorker.after.pop();
            const armed = jointWorkerMode === 'wake';
            if (armed) await wake();
            await waitForDocumentWorkerIdle(worker, parkedAt, armed ? 130_000 : 255_000);
            assert.deepEqual(events, ['document-processing.worker-started']);
            const timing = await readCompletedDocumentTiming(fixture.pool, taxFilingCaseId, versionId,
              pending.visibleAt, parkedAt, armed);
            const { rows } = await fixture.pool.query(`SELECT r.version_id, r.reason,
                r.provenance->'scanner'->>'signatureReceiptSha256' AS signature,
                r.source_sha256, r.valid_until > clock_timestamp() AS fresh,
                (SELECT count(*)::int FROM application_jobs.job) AS jobs,
                (SELECT count(*)::int FROM tax_filing_case_document_processing_attempt WHERE version_id=$1) AS attempts
              FROM tax_filing_case_document_processing_result r WHERE r.version_id=$1`, [versionId]);
            assert.deepEqual(rows, [{ version_id: versionId, reason: 'clean', signature: profile.signatures.receiptSha256,
              source_sha256: receipt.sha256, fresh: true, jobs: 1, attempts: 1 }]);
            assert.deepEqual(await jointReplacement(fixture.pool, versionId), { command_id: slotId, handoff_id: null });
            return { ...timing, parkedAt: idle.observedAt, committedBy: new Date(pending.visibleAt).toISOString() };
          } finally {
            await worker.stop();
            await assert.rejects(lstat(jointWorker.socketPath), { code: 'ENOENT' });
          }
        });
      }

      return { ...saved, request: runtime.ordinaryProof.ordinaryStaffRequest, verify: verifyReceipt, close, fixtureDirectory: fixture.directory,
        ...(jointWorker ? { runJointDocumentWorker, documentsRoute: runtime.requestedFileRoute } : {}),
        async clientRequest(requestId, { method = 'GET', input, cookie = recipient.browserCookie, caseId = taxFilingCaseId } = {}) {
          const url = new URL('/api/account/intake/documents', publicOrigin);
          url.search = new globalThis.URLSearchParams({ caseId, fileRequestId: requestId });
          const response = await runtime.requestedFileRoute(new globalThis.Request(url, { method,
            headers: { host: location.host, origin: publicOrigin, 'sec-fetch-site': 'same-origin',
              ...(cookie ? { cookie } : {}), ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
            ...(method === 'POST' ? { body: JSON.stringify(input) } : {}) }));
          const headers = Object.fromEntries(response.headers);
          const projected = { status: response.status, headers };
          if (headers['content-type'] === 'image/png') return checkedFileResponse(response, projected, 'png');
          assert.match(headers['content-type'] ?? '', /^application\/json/);
          return { ...projected, value: await response.json() };
        },
        async claimNotice(requestId) {
          const { rows } = await fixture.pool.query(`SELECT d.id,d.source_id,d.requester_user_id,j.data
            FROM mail_delivery d JOIN application_jobs.job j ON j.name='application-mail' AND j.id=d.id
            WHERE d.tax_filing_case_id=$1 AND d.kind='document-request'`, [taxFilingCaseId]);
          assert.equal(rows.length, 1);
          const [notice] = rows;
          assert.deepEqual([notice.source_id, notice.requester_user_id, notice.data], [requestId, recipient.userId, { deliveryId: notice.id }]);
          const { PostgresDeliveryRepository } = await loadCaseNotificationEngine();
          const mail = new Pool({ ...fixture.pool.options, user: 'fixture_document_request_mail', max: 1 });
          try {
            const { rows: [active] } = await mail.query(`SELECT current_user AS role,inet_server_addr() AS address,
              has_any_column_privilege(current_user,'public.tax_filing_case_file_request','SELECT') AS can_read_requests`);
            assert.deepEqual(active, { role: 'fixture_document_request_mail', address: null, can_read_requests: false });
            const claimed = await new PostgresDeliveryRepository(mail).claim(notice.id);
            assert.ok(claimed && typeof claimed.attemptToken === 'string');
            return { kind: 'document-request', deliveryId: notice.id, attemptToken: claimed.attemptToken };
          } finally { await mail.end(); }
        },
        readNotice: input => runtime.ordinaryNoticeReader(input, globalThis.AbortSignal.timeout(5000)),
        attachmentRows: findJobs,
        async checkAttachment(slotId, versionId) {
          assert.ok(!jointWorker, 'The worker check may never invoke the processor directly.');
          if (jointW2Replacement) {
            assert.deepEqual(await jointReplacement(fixture.pool, versionId), { command_id: slotId, handoff_id: null });
          }
          assert.notEqual(versionId, saved.versionId);
          const task = { caseId: taxFilingCaseId, versionId, attemptId: versionId };
          assert.deepEqual(await findJobs(slotId), [{ id: versionId, data: task }]);
          await withProcessor(() => assert.fail('Process only the saved request job.'), async (port, worker) => {
            await port.process(task, { jobId: versionId, retryCount: 0 }, 120_000, globalThis.AbortSignal.timeout(120_000));
            const { rows } = await worker.query(`SELECT outcome,reason FROM tax_filing_case_document_processing_result
              WHERE version_id=$1`, [versionId]);
            assert.deepEqual(rows, [{ outcome: 'safe', reason: 'clean' }]);
          });
        },
        async grantAttachmentPreview(versionId) {
          assert.notEqual(versionId, saved.versionId);
          if (jointW2Replacement) return withLockedCase(fixture.pool, taxFilingCaseId, async connection => {
            const { handoff_id: replacementId } = await jointReplacement(connection, versionId);
            assert.ok(replacementId && replacementId !== saved.submissionId, 'A separate replacement Send must precede preview.');
            const grant = await connection.query(`INSERT INTO tax_filing_case_document_preview_grant
              (id,tax_filing_case_id,version_id,user_id,membership_revision,purpose,granted_by_user_id,grant_reason,expires_at)
              SELECT $4,$1,r.version_id,$3,1,'preview',p.primary_approver_id,'Fictional joint W-2 replacement',clock_timestamp()+interval '1 hour'
              FROM tax_filing_case_guided_intake_handoff h JOIN tax_filing_preparation_case p ON p.case_id=h.tax_filing_case_id
              JOIN tax_filing_case_document_processing_result r ON r.version_id=$2 AND r.outcome='safe' AND r.valid_until>clock_timestamp()
              WHERE h.tax_filing_case_id=$1 AND h.id=$5 AND h.actor_user_id=$6
                AND h.snapshot->'files'->0->>'versionId'=r.version_id::text RETURNING version_id`,
            [taxFilingCaseId, versionId, saved.viewer.userId, randomUUID(), replacementId, recipient.userId]);
            assert.deepEqual(grant.rows, [{ version_id: versionId }]);
          });
          const grant = await fixture.pool.query(`INSERT INTO tax_filing_case_document_preview_grant
            (id,tax_filing_case_id,version_id,user_id,membership_revision,purpose,granted_by_user_id,grant_reason,expires_at)
            SELECT $4,$1,r.version_id,$3,1,'preview',p.primary_approver_id,'Fictional exact requested file',clock_timestamp()+interval '1 hour'
            FROM tax_filing_case_file_request_slot s
            JOIN tax_filing_case_document_processing_result r ON r.version_id=s.version_id AND r.outcome='safe'
            JOIN tax_filing_preparation_case p ON p.case_id=s.tax_filing_case_id
            WHERE s.tax_filing_case_id=$1 AND s.version_id=$2 RETURNING version_id`, [taxFilingCaseId, versionId, saved.viewer.userId, randomUUID()]);
          assert.deepEqual(grant.rows, [{ version_id: versionId }]);
        },
      };
    }
    if (preassignedEligibility) return { ...saved, request: runtime.ordinaryProof.ordinaryStaffRequest,
      verify: verifyReceipt, close, fixtureDirectory: fixture.directory };
    let picked, opened = false;
    async function request(input) {
      const result = await runtime.ordinaryProof.ordinaryStaffRequest(input);
      if (result.status !== 200) return result;
      const body = typeof input.body === 'string' ? JSON.parse(input.body) : input.body;
      if (input.pathname === '/api/staff-workspace/preparation' && body?.operation === 'pickup') {
        picked = result.value.data;
        assert.equal(picked.caseId, saved.taxFilingCaseId);
        assert.deepEqual(picked.viewer, saved.viewer);
      } else if (input.pathname === '/api/staff/intake-submissions' && body?.operation === 'read') {
        assert.ok(picked);
        const { viewer, submission } = result.value.data;
        assert.deepEqual(viewer, saved.viewer);
        assert.equal(submission.confirmation.id, saved.submissionId);
        assert.equal(submission.confirmation.taxFilingCaseId, saved.taxFilingCaseId);
        assert.deepEqual(submission.review.files.map(file => file.versionId), [saved.versionId]);
        opened = true;
      }
      return result;
    }
    async function verify({ assignmentId = picked?.id } = {}) {
      assert.ok(opened && assignmentId === picked.id, 'The real browser bridge must pick up and read the same saved submission.');
      return verifyReceipt({ assignmentId });
    }
    return { ...saved, request, verify, close };
  } catch (error) {
    await close();
    throw error;
  }
}

function poolConfiguration(pool) {
  const value = pool.options;
  return { host: value.host, port: value.port, user: value.user, database: value.database,
    password: '', ssl: false, max: 3, options: value.options, application_name: 'account_native_guided_bridge' };
}

/** Ephemeral fixture adapter. The parent retains PostgreSQL across actual child app exits. */
export async function startNativeGuidedIntakeBackend({
  publicOrigin = 'http://localhost:3000', resolveDocuments = async () => [],
  resolveReview = async () => { throw new Error('Review resolver must be supplied by the fixture'); },
  resolveCompletedUpload,
  mockDocuments = false,
  realDocuments = false,
  realDocumentCase = 'single-tx',
  staffFacts = false,
  originalDocumentExport = false,
  privateFileRequests = false,
  privateFileRequestBrowser = false,
  documentRequestMail = false,
  householdConfirmation = false,
  s3Documents = false,
  replacementRequests = false,
  reviewedReturn = false,
  jointPracticeReturn = false,
  practiceSigningInvitation = false,
  protectedFileTiming = false,
  practiceFiling = false,
  californiaFilingReplacement = false,
  reviewReadyMail = false,
  replacementNeededMail = false,
  filingUpdateMail = false,
  filingUpdateMailLocale = 'en',
  processorProfilePath,
  processorProfileSha256 = process.env.JAMBO_INTAKE_FIXTURE_PROCESSOR_SHA256,
  questionsOnly = false,
  startEmpty = false,
  freshCustomer = false,
  ordinaryStaffHandoff = false,
  versioning = false,
} = {}) {
  assert.equal(typeof startEmpty, 'boolean');
  assert.ok(!startEmpty || questionsOnly === true, 'An empty start belongs only to the questions-only fixture.');
  assert.equal(typeof mockDocuments, 'boolean');
  assert.equal(typeof realDocuments, 'boolean');
  assert.ok(typeof freshCustomer === 'boolean' && (!freshCustomer || realDocuments && questionsOnly && startEmpty
    && realDocumentCase === 'single-tx' && !staffFacts && !s3Documents && !mockDocuments && !reviewedReturn),
  'Fresh customer mode uses the independent, empty ordinary upload fixture.');
  assert.ok(typeof ordinaryStaffHandoff === 'boolean' && (!ordinaryStaffHandoff || freshCustomer),
    'Ordinary handoff requires the fresh native customer fixture.');
  assert.ok(['single-tx', 'california-household', 'california-filing'].includes(realDocumentCase));
  assert.ok(realDocumentCase === 'single-tx' || realDocuments, 'The California household profile requires the explicit real-document fixture.');
  assert.equal(typeof staffFacts, 'boolean');
  assert.equal(typeof originalDocumentExport, 'boolean');
  assert.ok(typeof privateFileRequests === 'boolean' && (!privateFileRequests || staffFacts && realDocuments && !s3Documents));
  assert.ok(typeof householdConfirmation === 'boolean' && (!householdConfirmation || questionsOnly && mockDocuments));
  assert.ok(!originalDocumentExport || staffFacts && realDocuments && questionsOnly && realDocumentCase === 'single-tx'
    && !s3Documents && !replacementRequests && !reviewedReturn, 'Original export uses one disposable local checked W-2.');
  assert.equal(typeof s3Documents, 'boolean');
  assert.ok(!s3Documents || realDocuments && questionsOnly, 'S3 requires the explicit real-document questions fixture.');
  assert.equal(typeof replacementRequests, 'boolean');
  assert.equal(typeof reviewedReturn, 'boolean');
  assert.ok(typeof jointPracticeReturn === 'boolean' && (!jointPracticeReturn || reviewedReturn && realDocumentCase === 'single-tx'
    && !s3Documents && !replacementRequests && !reviewReadyMail && !filingUpdateMail && !privateFileRequests),
  'The joint practice return uses a separate fictional Texas case and native spouse sign-in.');
  assert.ok(typeof practiceSigningInvitation === 'boolean' && (!practiceSigningInvitation || jointPracticeReturn));
  assert.ok(!protectedFileTiming || reviewedReturn && !s3Documents && !reviewReadyMail && !practiceFiling);
  assert.equal(typeof practiceFiling, 'boolean');
  assert.equal(typeof californiaFilingReplacement, 'boolean');
  assert.equal(typeof reviewReadyMail, 'boolean');
  assert.equal(typeof replacementNeededMail, 'boolean');
  assert.equal(typeof filingUpdateMail, 'boolean');
  assert.ok(['en', 'sw'].includes(filingUpdateMailLocale));
  assert.ok(filingUpdateMail || filingUpdateMailLocale === 'en');
  assert.ok(!reviewReadyMail || reviewedReturn && !practiceFiling && !replacementRequests && !s3Documents,
    'Review-ready mail uses one isolated reviewed-return and native sign-in fixture.');
  assert.ok(!replacementNeededMail || replacementRequests && staffFacts && realDocuments && !reviewedReturn && !s3Documents,
    'Replacement notice capture uses the isolated locally stored replacement case.');
  assert.equal(practiceFiling, realDocumentCase === 'california-filing');
  assert.ok(!practiceFiling || reviewedReturn && replacementRequests === californiaFilingReplacement && !s3Documents,
    'Practice filing uses the separate reviewed-return fixture and its local document custody.');
  assert.ok(!californiaFilingReplacement || practiceFiling && questionsOnly && startEmpty && !filingUpdateMail && !privateFileRequests,
    'California filing replacement needs one fresh, local practice case with mail and private file requests off.');
  assert.ok(!filingUpdateMail || practiceFiling && !reviewReadyMail && !replacementNeededMail,
    'Filing update capture uses the isolated California filing fixture and its own notice mode.');
  assert.ok(typeof privateFileRequestBrowser === 'boolean' && (!privateFileRequestBrowser
    || privateFileRequests && practiceFiling && !replacementRequests && !filingUpdateMail),
  'Private file request sign-in uses the initial disposable California return.');
  assert.ok(typeof documentRequestMail === 'boolean' && (!documentRequestMail || privateFileRequests
    && !replacementNeededMail && !reviewReadyMail && !filingUpdateMail && !replacementRequests),
  'Document request mail uses the isolated private request and its own captured delivery.');
  assert.ok(!reviewedReturn || staffFacts && (realDocumentCase === 'single-tx' || practiceFiling));
  assert.ok(!replacementRequests || staffFacts, 'Replacement requests require the explicit Staff facts fixture.');
  assert.ok(!staffFacts || realDocuments, 'Staff facts require the actual document pipeline.');
  assert.ok(!realDocuments || questionsOnly && !mockDocuments && !versioning,
    'Real documents require the isolated normal questions route.');
  assert.ok(!realDocuments || typeof processorProfilePath === 'string' && path.isAbsolute(processorProfilePath),
    'Real documents require an explicit server-owned processorProfilePath.');
  assert.ok(processorProfileSha256 === undefined || realDocuments && /^[0-9a-f]{64}$/.test(processorProfileSha256));
  assert.equal(typeof versioning, 'boolean');
  assert.ok(!versioning || !questionsOnly && !mockDocuments, 'Version migration checks use the owned rehearsal fixture.');
  assert.ok(!mockDocuments || questionsOnly === true && typeof resolveCompletedUpload === 'function',
    'Mock documents require questions-only mode and a verified completed-upload resolver.');
  const location = new URL(publicOrigin);
  assert.equal(location.origin, publicOrigin);
  assert.ok(['http:', 'https:'].includes(location.protocol)
    && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname), 'The private native bridge requires loopback.');
  const s3Environment = s3Documents ? explicitFixtureS3Environment(process.env) : {};
  const nativeBrowser = reviewReadyMail || filingUpdateMail || jointPracticeReturn || privateFileRequestBrowser;
  const fixture = await (realDocuments
    ? createSubmissionIntakeFixture({ spousePermissions: true, documentSafety: true, s3Documents,
      concurrentMailWorker: reviewReadyMail || filingUpdateMail || replacementNeededMail || documentRequestMail })
    : questionsOnly ? createQuestionsIntakeFixture() : createGuidedIntakeFixture());

  const pending = new Map();
  let child, privateState, boundCaseId = null, sequence = 0, closed = false, versioningInstalled = false;
  const generations = [];
  function call(message, milliseconds = 30_000) {
    const id = ++sequence;
    assert.ok(child?.connected, 'The local backend is not connected');
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Local native backend command timed out.'));
      }, milliseconds);
      pending.set(id, {
        resolve(value) { clearTimeout(timeout); resolve(value); },
        reject(error) { clearTimeout(timeout); reject(error); },
      });
      child.send({ ...message, id });
    });
  }
  async function boot() {
    child = fork(fileURLToPath(import.meta.url), ['--guided-backend'], {
      execPath: process.execPath, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C',
        GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED: 'false', CASE_SUPPORT_QUEUE_NOTICE_ENABLED: 'false', ...s3Environment },
    });
    const generation = { pid: child.pid, startedAt: new Date().toISOString() };
    generations.push(generation);
    child.on('message', message => {
      if (message.type === 'resolve') {
        const resolver = { documents: resolveDocuments, review: resolveReview, 'completed-upload': resolveCompletedUpload }[message.kind];
        void Promise.resolve().then(() => {
          assert.equal(typeof resolver, 'function', 'Unsupported private document resolver.');
          return resolver(message.context);
        })
          .then(value => child.connected && child.send({ type: 'resolved', id: message.id, value }),
            () => child.connected && child.send({ type: 'resolved', id: message.id, failed: true }));
      } else if (message.type === 'result') {
        const request = pending.get(message.id);
        if (!request) return;
        pending.delete(message.id);
        if (message.failed) request.reject(Object.assign(new Error(message.error?.message ?? 'Local backend failed'),
          { name: message.error?.name ?? 'Error', code: message.error?.code }));
        else request.resolve(message.value);
      }
    });
    child.on('exit', (code, signal) => {
      generation.exitedAt = new Date().toISOString();
      generation.exitCode = code;
      generation.signal = signal;
      for (const request of pending.values()) request.reject(new Error('Local native backend exited before replying.'));
      pending.clear();
    });
    child.stdout.resume();
    if (s3Documents) {
      let lineBuffer = '';
      child.stderr.on('data', bytes => {
        lineBuffer += bytes.toString('utf8');
        const lines = lineBuffer.split('\n');
        lineBuffer = lines.pop().slice(0, 4096);
        // Only the bounded test-owned endpoint/method category, not SDK
        // stderr, request URLs, credentials, headers or provider payloads.
        for (const line of lines) if (line.startsWith('S3_FIXTURE_DIAG ') && line.length < 1000) globalThis.console.log(line);
      });
    } else child.stderr.resume();
    privateState = await call({ type: 'init', configuration: {
      publicOrigin, questionsOnly, mockDocuments, realDocuments, realDocumentCase, staffFacts, originalDocumentExport, privateFileRequests,
      privateFileRequestBrowser, documentRequestMail, householdConfirmation,
      s3Documents, replacementRequests, reviewedReturn, jointPracticeReturn, protectedFileTiming, practiceFiling, californiaFilingReplacement,
      reviewReadyMail, replacementNeededMail, practiceSigningInvitation,
      filingUpdateMail, filingUpdateMailLocale,
      processorProfilePath, processorProfileSha256, startEmpty, freshCustomer, ordinaryStaffHandoff, versioning, versioningInstalled,
      ...(realDocuments ? { documentRoot: path.join(fixture.directory, 'native-private-documents'),
        worker: { ...poolConfiguration(fixture.pool), user: 'fixture_native_document_worker', max: 1 } } : {}),
      ...(ordinaryStaffHandoff ? { documentWakeSocketPath: path.join(fixture.directory, 'doc-wake.sock') } : {}),
      owner: poolConfiguration(fixture.pool), runtime: poolConfiguration(fixture.runtimePool),
      ...(privateState ? { privateState } : {}),
    } });
    boundCaseId = privateState.caseId ?? null;
  }
  async function stopChild() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const current = child;
    const exited = once(current, 'exit');
    let stopError;
    try { await call({ type: 'stop' }); } catch (error) { stopError = error; }
    const outcome = await Promise.race([exited.then(() => 'exited'), delay(4000).then(() => 'timeout')]);
    if (outcome === 'timeout') {
      current.kill('SIGKILL');
      await exited;
      throw new Error('Local native backend required forced shutdown.');
    }
    if (stopError) throw stopError;
  }
  async function close() {
    if (closed) return;
    closed = true;
    try { await stopChild(); }
    finally {
      await fixture.close();
      await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
      privateState = undefined;
    }
  }
  try {
    if (freshCustomer) {
      const journal = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
      const migration = journal.entries.find(entry => entry.idx === 44);
      assert.equal(migration?.tag, '0044_intake_release_s3_custody', 'The registered ordinary custody migration is required.');
      await fixture.pool.query(await readFile(path.join(migrationsFolder, `${migration.tag}.sql`), 'utf8'));
    }
    if (originalDocumentExport) await installFixtureOriginalDocumentExport(fixture.pool, fixture.runtimePool);
    if (realDocuments) {
      const role = 'fixture_native_document_worker';
      const engine = await loadCaseNotificationEngine();
      if ((await fixture.pool.query("SELECT to_regclass('application_jobs.job') AS relation")).rows[0].relation === null) {
        await fixture.pool.query(engine.mail.get('@jambo-finance/mail/migrations').renderQueueConstruction());
      }
      const queueName = freshCustomer ? 'case-document-processing-hosted' : 'case-document-processing';
      await fixture.pool.query('SELECT application_jobs.create_queue($1,$2::jsonb)', [queueName, JSON.stringify({
        policy: 'singleton', partition: false, notify: false, expireInSeconds: 180, heartbeatSeconds: 60,
        retryLimit: 2, retryDelay: 5, retryBackoff: true, retryDelayMax: 15,
      })]);
      await fixture.pool.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
      await fixture.pool.query(`GRANT SELECT ON tax_filing_case,tax_filing_case_document_version,tax_filing_case_document_current,
        tax_filing_case_document_processing_attempt,tax_filing_case_document_processing_result TO ${role}`);
      await fixture.pool.query(`GRANT INSERT ON tax_filing_case_document_processing_attempt,tax_filing_case_document_processing_result TO ${role}`);
      await fixture.pool.query(`GRANT UPDATE(updated_at) ON tax_filing_case TO ${role}`);
      const webRole = fixture.runtimePool.options.user;
      assert.match(webRole, /^fixture_[a-z_]+$/);
      for (const producerRole of [webRole, role]) {
        await fixture.pool.query(`GRANT USAGE ON SCHEMA application_jobs TO ${producerRole}`);
        await fixture.pool.query(`GRANT SELECT ON application_jobs.job TO ${producerRole}`);
        await fixture.pool.query(`GRANT INSERT(id,name,data,policy,retry_limit,retry_delay,retry_backoff,retry_delay_max,
          expire_seconds,heartbeat_seconds,deletion_seconds,keep_until,start_after)
          ON application_jobs.job TO ${producerRole}`);
      }
      if (ordinaryStaffHandoff) {
        await installDocumentQueueRole(fixture.pool);
      }
    }
    await boot();
    return {
      get caseId() { return boundCaseId; },
      get initialIntake() { return privateState.initialIntake === undefined ? undefined : globalThis.structuredClone(privateState.initialIntake); },
      get userId() { return privateState.userId; },
      get sessionId() { return privateState.sessionId; },
      databaseVersion: (await fixture.pool.query('SHOW server_version')).rows[0].server_version,
      async request(operation, input, browserCookie) {
        const result = await call({ type: 'request', operation, input, browserCookie });
        if (questionsOnly && operation === 'create-or-resume' && result.status === 200) {
          boundCaseId = result.value.data.intake.taxFilingCaseId;
          privateState.caseId = boundCaseId;
          if (realDocuments && privateState.initialIntake === undefined) privateState.initialIntake = result.value.data.intake;
        }
        return result;
      },
      session(action, input) { return call({ type: 'session', action, input }); },
      documents(method, input, browserCookie, caseId) {
        assert.ok(realDocuments && ['GET', 'POST'].includes(method), 'Explicit real-document fixture required.');
        return call({ type: 'documents', method, browserCookie, caseId, ...(input === undefined ? {} : { input }) },
          s3Documents && method === 'POST' ? 90_000 : 30_000);
      },
      ...(freshCustomer ? {
        freshCustomerCredentials: () => call({ type: 'fresh-customer-credentials' }),
        freshCustomerAuthRequest: request => call({ type: 'fresh-customer-auth', request }),
        freshCustomerCode: kind => call({ type: 'fresh-customer-code', kind }),
        async freshCustomerReady(browserCookie) {
          const result = await call({ type: 'fresh-customer-ready', browserCookie });
          privateState.userId = result.userId;
          privateState.sessionId = result.sessionId;
          return result;
        },
        freshCustomerAccount: (operation, browserCookie, input) => call({ type: 'fresh-customer-account', operation, browserCookie, input }),
      } : {}),
      ...(ordinaryStaffHandoff ? {
        parkOrdinaryDocumentWorker: () => call({ type: 'park-ordinary-document-worker' }),
        ordinaryDocumentTiming: versionId => call({ type: 'ordinary-document-timing', versionId }),
        admitOrdinaryReviewEvidence: input => call({ type: 'admit-ordinary-review-evidence', input }, 60_000),
        prepareOrdinaryStaffBrowser: input => call({ type: 'prepare-ordinary-staff-browser', input }),
        pickupOrdinarySubmission: input => call({ type: 'pickup-ordinary-submission', input }, 60_000),
        continueOrdinaryPreparationFromQuote: (input, browserCookie) =>
          call({ type: 'continue-ordinary-preparation-from-quote', input, browserCookie }, 60_000),
        ordinaryStaffRequest: request => call({ type: 'ordinary-staff-request', request }),
      } : {}),
      ...(privateFileRequests ? {
        get unrelatedCaseId() { return privateState.unrelatedCaseId; },
        requestedFiles(method, fileRequestId, input, caseId = boundCaseId, browserCookie) {
          assert.ok(['GET', 'POST'].includes(method));
          assert.ok(browserCookie === undefined || privateFileRequestBrowser && typeof browserCookie === 'string' && browserCookie.length <= 8192);
          return call({ type: 'documents', method, input, fileRequestId, caseId, browserCookie });
        },
        grantRequestedFilePreview(fileRequestId, versionId) {
          return call({ type: 'grant-staff-requested-file-preview', fileRequestId, versionId });
        },
      } : {}),
      ...(documentRequestMail ? {
        captureDocumentRequestMail(fileRequestId) { return call({ type: 'capture-document-request-mail', fileRequestId }); },
        readDocumentRequestMailLink(fileRequestId, change) { return call({ type: 'read-document-request-mail-link', fileRequestId, change }); },
        failNextDocumentRequestNotice() { return call({ type: 'fail-document-request-notice' }); },
        withdrawDocumentRequestClient(fileRequestId) { return call({ type: 'withdraw-document-request-client', fileRequestId }); },
      } : {}),
      processDocuments(versionId) {
        assert.ok(realDocuments && !ordinaryStaffHandoff, 'The ordinary handoff must use the automatic document worker.');
        return call({ type: 'process-documents', versionId }, 130_000);
      },
      prepareStaffFacts(selection) {
        assert.ok(staffFacts, 'Staff preparation is explicit parent-only fixture control.');
        return call({ type: 'prepare-staff-facts', ...(selection === undefined ? {} : { selection }) }, 180_000);
      },
      ...(originalDocumentExport ? {
        prepareOriginalDocumentExport() { return call({ type: 'prepare-original-document-export' }, 180_000); },
        originalExportBrowserCredentials() { return call({ type: 'original-export-browser-credentials' }); },
        originalExportBrowserTotp() { return call({ type: 'original-export-browser-totp' }); },
        originalExportBrowserAuthRequest(request) { return call({ type: 'original-export-browser-auth', request }); },
        ageOriginalExportBrowserProof(browserCookie) { return call({ type: 'age-original-export-browser-proof', browserCookie }); },
        withdrawOriginalExportGrant() { return call({ type: 'withdraw-original-export-grant' }); },
        restoreOriginalExportGrant() { return call({ type: 'restore-original-export-grant' }); },
        armOriginalDocumentExportRevocation() { return call({ type: 'arm-original-document-export-revocation' }); },
        originalDocumentExportEvidence() { return call({ type: 'original-document-export-evidence' }); },
      } : {}),
      prepareReviewedReturn(selection, { correction = false } = {}) {
        assert.ok(reviewedReturn && selection, 'Reviewed-return setup requires the exact saved submission.');
        return call({ type: 'prepare-reviewed-return', selection, correction }, 60_000);
      },
      reviewedReturnRequest(audience, method, input, browserCookie) {
        assert.ok(reviewedReturn && ['staff', 'client', ...(practiceFiling ? ['release', 'reconcile'] : [])].includes(audience)
          && ['GET', 'POST'].includes(method));
        assert.ok(method !== 'GET' || audience === 'client');
        return call({ type: 'reviewed-return-request', audience, method, input, browserCookie });
      },
      preparePracticeSigner(expected, audience) {
        assert.ok(reviewedReturn && expected, 'Only the fixture operator binds the exact approved return.');
        assert.ok(audience === undefined || jointPracticeReturn && audience === 'primary');
        return call({ type: 'prepare-practice-signer', expected, audience });
      },
      capturePracticeSigningInvitation(expected, signerGrantId) {
        assert.ok(practiceSigningInvitation);
        return call({ type: 'capture-practice-signing-invitation', expected, signerGrantId });
      },
      practiceAuthorization(operation, input, browserCookie) {
        assert.ok(reviewedReturn && ['read', 'confirm'].includes(operation));
        return call({ type: 'practice-authorization', operation, input, browserCookie });
      },
      reviewedReturnAdmission(audience, operation, input, browserCookie) {
        assert.ok(reviewedReturn && (audience === 'client' && ['dashboard', 'profile', ...(nativeBrowser ? ['status', 'activity'] : [])].includes(operation)
          || ['staff', ...(practiceFiling ? ['release', 'reconcile'] : [])].includes(audience)
          && ['list', 'listPage', 'read', 'listSpousePermissions', 'admission', 'entry', 'status', 'activity', 'lock'].includes(operation)));
        return call({ type: 'reviewed-return-admission', audience, operation, input, browserCookie });
      },
      reviewReadyBrowserCredentials(audience = 'client') {
        assert.ok(nativeBrowser);
        return call({ type: 'review-ready-browser-credentials', audience });
      },
      reviewReadyBrowserCode(audience = 'client') {
        assert.ok(nativeBrowser);
        return call({ type: 'review-ready-browser-code', audience });
      },
      reviewReadyAuthRequest(request, audience = 'client') {
        assert.ok(nativeBrowser);
        return call({ type: 'review-ready-auth-request', request, audience });
      },
      reviewReadyConversationRequest(request) {
        assert.ok(reviewReadyMail || filingUpdateMail);
        return call({ type: 'review-ready-conversation-request', request });
      },
      async captureReviewReadyLink(expected) {
        assert.ok(reviewReadyMail);
        try { return await call({ type: 'capture-review-ready-link', expected }); }
        catch (error) {
          const postgres = await fixture.readServerLog().catch(() => '');
          const categories = [...new Set(postgres.match(
            /(?:permission denied for (?:table|schema|sequence) [\w.]+|(?:relation|column) "[\w.]+" does not exist|too many clients already|remaining connection slots are reserved)/g) ?? [])];
          if (!categories.length) throw error;
          throw new Error(`${error.message} PostgreSQL: ${categories.join(', ')}`, { cause: error });
        }
      },
      captureReplacementNeededLink(expected) {
        assert.ok(replacementNeededMail);
        return call({ type: 'capture-replacement-needed-link', expected });
      },
      captureFilingUpdateMail(filingEventId) {
        assert.ok(filingUpdateMail);
        return call({ type: 'capture-filing-update-mail', filingEventId });
      },
      preparePracticeFilingCorrection(replacement) {
        assert.ok(practiceFiling);
        return call({ type: 'prepare-practice-filing-correction', replacement });
      },
      registerPracticeFilingArtifacts(expected) {
        assert.ok(practiceFiling);
        return call({ type: 'register-practice-filing-artifacts', expected });
      },
      grantStaffReplacementPreview(replacementRequestId) {
        assert.ok(staffFacts && replacementRequests, 'Only the replacement fixture operator grants an exact confirmed version.');
        return call({ type: 'grant-staff-replacement-preview', replacementRequestId });
      },
      revokeStaffFacts(kind, documentVersionId) {
        assert.ok(staffFacts && ['preview', 'form', 'assignment', 'session'].includes(kind));
        assert.ok(documentVersionId === undefined || kind === 'preview');
        return call({ type: 'revoke-staff-facts', kind, ...(documentVersionId === undefined ? {} : { documentVersionId }) });
      },
      staffPreparation(operation, input, audience = 'staff', browserCookie) {
        assert.ok(staffFacts && realDocuments && ['readFacts', 'recordFacts', 'previewDocument',
          ...(protectedFileTiming || californiaFilingReplacement ? ['readFactsAdmission'] : []),
          'readSubmitted1099', 'previewSubmitted1099', 'listAttachments', 'previewAttachment', ...(replacementRequests ? ['requestReplacement'] : []),
          ...(privateFileRequests ? ['requestFiles'] : []),
          ...(originalDocumentExport ? originalExportOperations : [])].includes(operation));
        assert.ok(audience === 'staff' || originalDocumentExport && originalExportOperations.includes(operation) && originalExportAudiences.includes(audience));
        assert.ok(browserCookie === undefined || originalDocumentExport && audience === 'founder' && originalExportOperations.includes(operation));
        return call({ type: 'staff-preparation', operation, input, audience, browserCookie });
      },
      staffIntakeSubmission(input) {
        assert.ok(staffFacts && realDocuments, 'The current assigned native Staff session is required.');
        return call({ type: 'staff-intake-submission', input });
      },
      staffWorkspace(operation, input, audience = 'staff', browserCookie) {
        assert.ok(staffFacts && ['admission', 'entry', 'status', 'activity', 'lock'].includes(operation));
        assert.ok(audience === 'staff' || originalDocumentExport && originalExportAudiences.includes(audience));
        assert.ok(browserCookie === undefined || originalDocumentExport && audience === 'founder');
        return call({ type: 'staff-workspace', operation, input, audience, browserCookie });
      },
      versions(operation, input) {
        assert.ok(versioning && ['read', 'upgrade', 'definition'].includes(operation), 'Unsupported version fixture operation.');
        return call({ type: 'versions', operation, input });
      },
      async documentProcessingRows() {
        assert.ok(realDocuments && staffFacts, 'Only the explicit native Staff fixture reads its processing metadata.');
        return (await fixture.pool.query(`SELECT v.id AS version_id,v.upload_request_id,v.document_id,v.sha256,
          v.size_bytes,v.source_metadata,v.receipt,j.id AS job_id,j.name AS queue_name,j.data AS task
          FROM tax_filing_case_document_version v LEFT JOIN application_jobs.job j
            ON j.id=v.id AND j.name='case-document-processing'
          WHERE v.tax_filing_case_id=$1 ORDER BY v.created_at,v.id`, [boundCaseId])).rows;
      },
      ...(s3Documents ? { async documentCustodyRows() {
        assert.ok(realDocuments && boundCaseId, 'Only the explicit S3 fixture reads its own custody metadata.');
        return (await fixture.pool.query(`SELECT v.id AS version_id, v.source_metadata->'custody' AS original_custody,
          latest.outcome, latest.derivative_manifest FROM tax_filing_case_document_version v
          LEFT JOIN LATERAL (
            SELECT r.outcome, r.derivative_manifest FROM tax_filing_case_document_processing_attempt a
            LEFT JOIN tax_filing_case_document_processing_result r ON r.attempt_id=a.id AND r.version_id=a.version_id
            WHERE a.version_id=v.id ORDER BY a.attempt_number DESC LIMIT 1
          ) latest ON true
          WHERE v.tax_filing_case_id=$1 ORDER BY v.created_at,v.id`, [boundCaseId])).rows;
      } } : {}),
      async retainedIntakeRows() {
        const retained = {};
        for (const table of ['tax_filing_case_intake', 'tax_filing_case_guided_intake',
          'tax_filing_case_intake_command', 'tax_filing_case_guided_intake_command', 'tax_filing_case_guided_intake_handoff',
          ...(replacementRequests ? ['tax_filing_preparation_fact_review'] : [])]) {
          retained[table] = (await fixture.pool.query(`SELECT row_to_json(t) AS value FROM ${table} t ORDER BY row_to_json(t)::text`)).rows;
        }
        return retained;
      },
      async installVersionsDraft() {
        assert.ok(versioning, 'Version draft installation requires the explicit owned fixture.');
        const draft = await readIntakeVersionsDraft();
        await fixtureTransaction(fixture.pool, async connection => {
          for (const statement of draft.statements) await connection.query(statement);
          const role = fixture.runtimePool.options.user;
          assert.match(role, /^[a-z_][a-z0-9_]*$/);
          await connection.query(`GRANT SELECT ON tax_filing_case_intake_rule_version,tax_filing_case_taxslayer_mapping_version TO ${role}`);
          await connection.query(`GRANT SELECT,INSERT ON tax_filing_case_intake_rule_selection TO ${role}`);
        });
        versioningInstalled = true;
        return { addedTables: draft.tableNames, statements: draft.statements.length };
      },
      async seedVersionCatalog({ rules = [], mappings = [] }) {
        assert.ok(versioning, 'Version catalog seeding requires the explicit owned fixture.');
        await fixtureTransaction(fixture.pool, async connection => {
          for (const row of rules) await connection.query(`INSERT INTO tax_filing_case_intake_rule_version
            (id,key,version,tax_year,questionnaire_version,checklist_version,states,filing_statuses,definition,review_status,review_reference)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [row.id,row.key,row.version,row.taxYear,row.questionnaireVersion,
            row.checklistVersion,JSON.stringify(row.states),JSON.stringify(row.filingStatuses),JSON.stringify(row.definition),row.reviewStatus,row.reviewReference]);
          for (const row of mappings) await connection.query(`INSERT INTO tax_filing_case_taxslayer_mapping_version
            (id,key,version,rule_set_version_id,provider_product,provider_version,office_profile,definition,review_status,review_reference)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [row.id,row.key,row.version,row.ruleSetVersionId,row.providerProduct,
            row.providerVersion,row.officeProfile,JSON.stringify(row.definition),row.reviewStatus,row.reviewReference]);
        });
      },
      async versionRows() {
        const rows = {};
        for (const table of ['tax_filing_case_intake_rule_version', 'tax_filing_case_taxslayer_mapping_version', 'tax_filing_case_intake_rule_selection']) {
          rows[table] = (await fixture.pool.query(`SELECT row_to_json(t) AS value FROM ${table} t ORDER BY id`)).rows.map(row => row.value);
        }
        return rows;
      },
      async assertVersionPermissions() {
        assert.ok(versioning, 'Version permissions require the explicit owned fixture.');
        for (const table of ['tax_filing_case_intake_rule_version', 'tax_filing_case_taxslayer_mapping_version', 'tax_filing_case_intake_rule_selection']) {
          await fixture.runtimePool.query(`SELECT id FROM ${table} LIMIT 1`);
          for (const statement of [`UPDATE ${table} SET id=id`, `DELETE FROM ${table}`,
            ...(!table.endsWith('_selection') ? [`INSERT INTO ${table} DEFAULT VALUES`] : [])]) {
            await assert.rejects(fixture.runtimePool.query(statement), error => error.code === '42501');
          }
        }
        return { catalogsReadOnly: true, selectionAppendOnly: true };
      },
      async restart() {
        assert.ok(!jointPracticeReturn && !freshCustomer, 'Fresh browser enrollment belongs to this one fixture process.');
        const expected = { caseId: privateState.caseId, userId: privateState.userId, sessionId: privateState.sessionId };
        await stopChild();
        await boot();
        assert.deepEqual({ caseId: privateState.caseId, userId: privateState.userId, sessionId: privateState.sessionId }, expected);
        return { processRestarted: true, caseId: expected.caseId };
      },
      async storedUploadCount() {
        assert.ok(realDocuments && boundCaseId, 'Only the explicit real-document fixture reads its own private originals.');
        try { return (await readdir(path.join(fixture.directory, 'native-private-documents', 'primary'))).length; }
        catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
      },
      async documentCounts() {
        assert.ok(realDocuments && boundCaseId, 'Only the explicit real-document fixture reads its own durable counts.');
        return (await fixture.pool.query(`SELECT count(*)::int AS versions,
          (count(*) FILTER (WHERE EXISTS (
            SELECT 1 FROM tax_filing_case_document_current p
            JOIN tax_filing_case_guided_intake g ON g.tax_filing_case_id=p.tax_filing_case_id
            JOIN tax_filing_case_intake_command c ON c.tax_filing_case_id=p.tax_filing_case_id
              AND c.actor_user_id=v.uploader_user_id AND c.request_id=v.upload_request_id AND c.operation='save'
            JOIN tax_filing_case_guided_intake_command a ON a.actor_user_id=c.actor_user_id AND a.request_id=c.request_id
            WHERE p.tax_filing_case_id=v.tax_filing_case_id AND p.document_id=v.document_id AND p.version_id=v.id
              AND EXISTS (SELECT 1 FROM jsonb_array_elements(g.document_receipts) AS item(value)
                WHERE item.value=v.source_metadata->'document')
              AND EXISTS (SELECT 1 FROM jsonb_array_elements(a.document_receipts) AS item(value)
                WHERE item.value=v.source_metadata->'document')
          )))::int AS "currentReceipts",
          (count(*) FILTER (WHERE EXISTS (
            SELECT 1 FROM application_jobs.job j WHERE j.name=$2 AND j.id=v.id
              AND j.data=jsonb_build_object('caseId',v.tax_filing_case_id::text,'versionId',v.id::text,'attemptId',v.id::text)
          )))::int AS "processingJobs"
          FROM tax_filing_case_document_version v WHERE v.tax_filing_case_id=$1`,
        [boundCaseId, freshCustomer ? 'case-document-processing-hosted' : 'case-document-processing'])).rows[0];
      },
      async counts() {
        if (boundCaseId === null) return { revision: 0, commands: 0, guided_commands: 0, handoffs: 0 };
        return (await fixture.pool.query(`SELECT
          (SELECT revision FROM tax_filing_case_intake WHERE tax_filing_case_id=$1) AS revision,
          (SELECT count(*)::int FROM tax_filing_case_intake_command WHERE tax_filing_case_id=$1) AS commands,
          (SELECT count(*)::int FROM tax_filing_case_guided_intake_command g JOIN tax_filing_case_intake_command c
            ON c.actor_user_id=g.actor_user_id AND c.request_id=g.request_id WHERE c.tax_filing_case_id=$1) AS guided_commands,
          ${questionsOnly && !realDocuments ? '0::int' : '(SELECT count(*)::int FROM tax_filing_case_guided_intake_handoff WHERE tax_filing_case_id=$1)'} AS handoffs`,
        [privateState.caseId])).rows[0];
      },
      generations, close,
    };
  } catch (error) { await close(); throw error; }
}

async function runGuidedIntakeBackendChild() {
  assert.equal(typeof process.send, 'function', 'The native Intake backend requires private IPC.');
  const requests = new Map();
  let sequence = 0;
  let runtime, owner, pool, workerPool, documentPorts, processingController, privateState,
    questionsOnly = false, realDocuments = false, staffFacts = false, s3Documents = false, replacementRequests = false,
    originalDocumentExport = false, privateFileRequests = false, privateFileRequestBrowser = false, documentRequestMail = false,
    reviewedReturn = false, jointPracticeReturn = false, practiceFiling = false, californiaFilingReplacement = false,
    reviewReadyMail = false, filingUpdateMail = false, practiceSigningInvitation = false,
    nativeBrowser = false, freshCustomer = false, replacementNoticeOrigin, documentRoot, browserSignIn, otherClientBrowserSignIn, originalExportBrowserSignIn;
  let stopping = false, backgroundScan, ordinaryClientCookie, realDocumentCase = 'single-tx';
  let ordinaryWorkerSettings, ordinaryDocumentWorker, ordinaryParkedAt, ordinarySavedWake, pendingWakeBeforeSave = false;
  let originalExportReads = 0, revokeDuringOriginalRead = false, originalRevocationObserved = false;
  const respond = message => { if (process.connected) process.send(message); };

  function resolveFromParent(kind, context) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      requests.set(id, { resolve, reject });
      respond({ type: 'resolve', id, kind, context });
    });
  }

  async function stop() {
    if (stopping) return;
    stopping = true;
    processingController?.abort();
    try {
      await backgroundScan;
      await ordinaryDocumentWorker?.stop();
    } finally {
      await ordinarySavedWake?.catch(() => {});
      runtime?.close();
      ordinaryClientCookie = undefined;
      await Promise.all([workerPool?.end(), pool?.end(), owner?.end()]);
      if (process.connected) process.disconnect();
    }
  }

  async function initialize(configuration) {
    questionsOnly = configuration.questionsOnly === true;
    realDocuments = configuration.realDocuments === true;
    realDocumentCase = configuration.realDocumentCase ?? 'single-tx';
    assert.ok(['single-tx', 'california-household', 'california-filing'].includes(realDocumentCase));
    assert.ok(realDocumentCase === 'single-tx' || realDocuments);
    staffFacts = configuration.staffFacts === true;
    originalDocumentExport = configuration.originalDocumentExport === true;
    privateFileRequests = configuration.privateFileRequests === true;
    assert.ok(!privateFileRequests || staffFacts && realDocuments && configuration.s3Documents !== true);
    s3Documents = configuration.s3Documents === true;
    replacementRequests = configuration.replacementRequests === true;
    reviewedReturn = configuration.reviewedReturn === true;
    jointPracticeReturn = configuration.jointPracticeReturn === true;
    practiceSigningInvitation = configuration.practiceSigningInvitation === true;
    assert.ok(!practiceSigningInvitation || jointPracticeReturn && !configuration.privateState);
    practiceFiling = configuration.practiceFiling === true;
    californiaFilingReplacement = configuration.californiaFilingReplacement === true;
    reviewReadyMail = configuration.reviewReadyMail === true;
    filingUpdateMail = configuration.filingUpdateMail === true;
    const filingUpdateMailLocale = configuration.filingUpdateMailLocale ?? 'en';
    assert.ok(['en', 'sw'].includes(filingUpdateMailLocale));
    assert.ok(filingUpdateMail || filingUpdateMailLocale === 'en');
    privateFileRequestBrowser = configuration.privateFileRequestBrowser === true;
    documentRequestMail = configuration.documentRequestMail === true;
    freshCustomer = configuration.freshCustomer === true;
    assert.ok(!freshCustomer || realDocuments && questionsOnly && configuration.startEmpty === true
      && !configuration.privateState && !staffFacts && !s3Documents && !reviewedReturn);
    nativeBrowser = freshCustomer || reviewReadyMail || filingUpdateMail || jointPracticeReturn || privateFileRequestBrowser;
    const replacementNeededMail = configuration.replacementNeededMail === true;
    replacementNoticeOrigin = replacementNeededMail ? configuration.publicOrigin : undefined;
    assert.ok(!replacementNeededMail || replacementRequests && staffFacts && realDocuments && !reviewedReturn && !s3Documents);
    assert.ok(!reviewReadyMail || reviewedReturn && !practiceFiling && !replacementRequests && !s3Documents && !configuration.privateState);
    assert.equal(practiceFiling, realDocumentCase === 'california-filing');
    assert.ok(!practiceFiling || reviewedReturn && replacementRequests === californiaFilingReplacement && !s3Documents);
    assert.ok(!californiaFilingReplacement || practiceFiling && questionsOnly && configuration.startEmpty === true && !filingUpdateMail && !privateFileRequests);
    assert.ok(!filingUpdateMail || practiceFiling && !reviewReadyMail && !replacementNeededMail && !configuration.privateState);
    assert.ok(!reviewedReturn || staffFacts && (realDocumentCase === 'single-tx' || practiceFiling));
    assert.ok(!jointPracticeReturn || reviewedReturn && realDocumentCase === 'single-tx' && !s3Documents && !replacementRequests
      && !reviewReadyMail && !filingUpdateMail && !privateFileRequests && !configuration.privateState);
    assert.ok(!privateFileRequestBrowser || privateFileRequests && practiceFiling && !replacementRequests
      && !filingUpdateMail && !configuration.privateState);
    assert.ok(!documentRequestMail || privateFileRequests && !replacementNeededMail && !reviewReadyMail && !filingUpdateMail
      && !replacementRequests && !configuration.privateState);
    documentRoot = configuration.documentRoot;
    assert.ok(!staffFacts || realDocuments);
    assert.ok(!originalDocumentExport || staffFacts && realDocuments && questionsOnly && realDocumentCase === 'single-tx'
      && !s3Documents && !replacementRequests && !reviewedReturn);
    assert.ok(!s3Documents || realDocuments && questionsOnly);
    if (s3Documents) explicitFixtureS3Environment(process.env);
    assert.ok(!replacementRequests || staffFacts);
    assert.equal(process.env.JAMBO_INTAKE_S3_CASE_ID, undefined, 'A fixture must never inherit a storage case selector.');
    owner = new Pool(configuration.owner);
    pool = new Pool(configuration.runtime);
    const db = new URL('postgresql://localhost:' + configuration.owner.port + '/postgres');
    db.searchParams.set('host', configuration.owner.host);
    db.searchParams.set('sslmode', 'disable');
    if (configuration.ordinaryStaffHandoff === true) {
      assert.ok(freshCustomer && typeof configuration.documentWakeSocketPath === 'string'
        && path.dirname(configuration.documentWakeSocketPath) === configuration.owner.host);
      const queue = new URL(db);
      queue.username = documentQueueRole;
      ordinaryWorkerSettings = { DATABASE_URL: queue.href, PUBLIC_APP_ORIGIN: configuration.publicOrigin,
        MAIL_POLL_SECONDS: '1', JAMBO_DOCUMENT_WAKE_SOCKET_PATH: configuration.documentWakeSocketPath };
    }
    assert.ok(!configuration.mockDocuments || questionsOnly, 'Mock completion cannot activate the rehearsal route.');
    const guidedOptions = {
      environment: {
        NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', JAMBO_LOCAL_GUIDED_INTAKE_ENABLED: 'true',
        BETTER_AUTH_URL: configuration.publicOrigin, DATABASE_URL: db.href,
        GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED: 'false', CASE_SUPPORT_QUEUE_NOTICE_ENABLED: 'false',
      },
      resolveDocuments: context => resolveFromParent('documents', context),
      resolveReview: context => resolveFromParent('review', context),
    };
    const createRealRuntime = reviewReadyMail || filingUpdateMail ? createClientCaseConversationRuntime : createRuntime;
    runtime = realDocuments ? await createRealRuntime(pool, { fixtureOwnerPool: owner,
      ...(nativeBrowser || originalDocumentExport || privateFileRequests ? { nativeBrowserOrigin: configuration.publicOrigin } : {}),
      ...(freshCustomer ? { nativeBrowserSignup: true } : {}),
      ...(s3Documents ? { approvedDevelopmentS3Bucket: process.env.JAMBO_INTAKE_S3_BUCKET } : {}) }) : await createIntakeRuntime(pool, {
      fixtureOwnerPool: owner,
      ...(configuration.versioning && configuration.versioningInstalled ? { versioning: guidedOptions } : {}),
      ...(configuration.householdConfirmation ? { householdConfirmationCaseId: () => privateState?.caseId } : {}),
      ...(questionsOnly ? { questions: true, ...(configuration.mockDocuments ? { mockDocuments: {
        ...guidedOptions, resolveCompletedUpload: context => resolveFromParent('completed-upload', context),
      } } : {}) } : { guided: guidedOptions }),
    });
    if (freshCustomer) {
      assert.ok(runtime.browserSignup, 'The native first-signup fixture must be installed.');
      privateState = { caseId: null, userId: null, sessionId: null, headers: [] };
    } else if (configuration.privateState) {
      privateState = configuration.privateState;
    } else {
      let person = await runtime.seed({ id: 'synthetic-client-a' });
      if (nativeBrowser) {
        await owner.query('UPDATE "user" SET email=$2 WHERE id=$1', [person.userId, 'codex+user1@placeq.com']);
        browserSignIn = await runtime.prepareBrowserSignIn(person);
        person = browserSignIn.person;
        if (jointPracticeReturn) {
          const spouse = await runtime.seed({ id: 'synthetic-joint-practice-spouse' });
          if (!practiceSigningInvitation) {
            await owner.query('UPDATE "user" SET email=$2 WHERE id=$1', [spouse.userId, 'codex+user2@placeq.com']);
          }
          browserSignIn = await runtime.prepareBrowserSignIn(spouse);
          assert.notEqual(browserSignIn.person.userId, person.userId);
          assert.notEqual(browserSignIn.person.sessionId, person.sessionId);
        }
      } else {
        const authenticator = randomUUID(), recovery = randomUUID();
        await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,
          recovery_codes_version=$3,recovery_codes_acknowledged_version=$3 WHERE id=$1`,
          [person.userId, authenticator, recovery]);
        await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
          VALUES($1,$2,'synthetic-unused-secret','synthetic-unused-encrypted-codes',true)`,
          [randomUUID(), person.userId]);
        await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
          factor_authenticator_version=$2,factor_recovery_codes_version=NULL,factor_passkey_id=NULL WHERE id=$1`,
          [person.sessionId, authenticator]);
      }
      privateState = {
        caseId: null, userId: person.userId, sessionId: person.sessionId, headers: Array.from(person.headers),
      };
      if (realDocuments) {
        if (!nativeBrowser) await owner.query('UPDATE "user" SET email=$2 WHERE id=$1', [person.userId, 'codex+user1@placeq.com']);
        const created = await runtime.createTaxFilingCase(person.headers, {
          taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
        }, { recheckResourceAccess: runtime.recheckTaxFilingCaseSessionAccess });
        privateState.caseId = created.taxFilingCase.id;
        if (privateFileRequests) {
          let differentClient = await runtime.seed({ id: 'synthetic-client-file-request-other' });
          if (privateFileRequestBrowser) {
            await owner.query('UPDATE "user" SET email=$2 WHERE id=$1', [differentClient.userId, 'codex+user2@placeq.com']);
            otherClientBrowserSignIn = await runtime.prepareBrowserSignIn(differentClient);
            differentClient = otherClientBrowserSignIn.person;
          }
          const unrelated = await runtime.createTaxFilingCase(differentClient.headers, {
            taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
          });
          privateState.unrelatedCaseId = unrelated.taxFilingCase.id;
        }
        privateState.documentRuleId = randomUUID(); privateState.documentMappingId = randomUUID();
      } else if (configuration.questionsOnly && !configuration.startEmpty) {
        const created = await handle('create-or-resume', { taxYear: 2026, requestId: randomUUID() });
        assert.equal(created.status, 200, 'The ordinary native route creates the questions draft.');
        privateState.caseId = created.value.data.intake.taxFilingCaseId;
      } else if (!configuration.questionsOnly) {
        const created = await runtime.createTaxFilingCase(person.headers, {
          taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
        }, { recheckResourceAccess: runtime.recheckTaxFilingCaseSessionAccess });
        privateState.caseId = created.taxFilingCase.id;
      }
    }
    if (freshCustomer) {
      let quoteDeployment;
      runtime = await createIntakeRuntime(pool, { currentRuntime: runtime, fixtureOwnerPool: owner, questions: true,
        realDocumentConfiguration: { freshCustomer, ordinaryStaffHandoff: configuration.ordinaryStaffHandoff === true,
          root: configuration.documentRoot, caseIds: [],
          ...(ordinaryWorkerSettings ? { wakeAfterOrdinaryUpload, readPreparationQuoteDeployment: () => quoteDeployment,
            configureQuoteDeployment(value) { quoteDeployment = value; } } : {}),
          processorProfilePath: configuration.processorProfilePath, processorProfileSha256: configuration.processorProfileSha256 },
      });
    }
    if (realDocuments && !freshCustomer) {
      assert.ok(privateState.caseId && privateState.documentRuleId && privateState.documentMappingId);
      // The storage selector is exclusively the synthetic Case owned by this
      // child. Do not inherit a selector from the parent or set one for local mode.
      if (s3Documents) {
        assert.match(privateState.caseId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        process.env.JAMBO_INTAKE_S3_CASE_ID = privateState.caseId;
        process.env.JAMBO_INTAKE_MOCK_CASE_IDS = privateState.caseId;
      }
      if (privateState.documentCaseProfile !== undefined) assert.equal(privateState.documentCaseProfile, realDocumentCase);
      privateState.documentCaseProfile = realDocumentCase;
      const californiaHousehold = realDocumentCase === 'california-household';
      const caseRule = californiaFilingReplacement ? '-ca-filing-replacement' : californiaHousehold ? '-ca-household' : practiceFiling ? '-ca-filing' : '';
      let documentScope;
      if (documentRequestMail) {
        const rows = (await owner.query(`SELECT revision FROM tax_filing_case_client_access
          WHERE tax_filing_case_id=$1 AND user_id=$2 AND revoked_at IS NULL`, [privateState.caseId, privateState.userId])).rows;
        assert.equal(rows.length, 1);
        documentScope = { caseId: privateState.caseId, clientUserId: privateState.userId, clientAccessRevision: rows[0].revision };
      }
      runtime = await createIntakeRuntime(pool, { currentRuntime: runtime, questions: true,
        realDocumentConfiguration: { root: configuration.documentRoot, staffFacts, s3Documents, replacementRequests, privateFileRequests,
          privateFileRequestBrowser, documentRequestMail, documentScope,
          reviewedReturn, jointPracticeReturn, practiceFiling, californiaFilingReplacement, reviewReadyMail, replacementNeededMail, filingUpdateMail,
          practiceSigningInvitation,
          protectedFileTiming: configuration.protectedFileTiming === true,
          ...(originalDocumentExport ? { originalDocumentExport: true, beginOriginalRead } : {}),
          databaseUrl: db.href, publicOrigin: configuration.publicOrigin, caseIds: [privateState.caseId],
          processorProfilePath: configuration.processorProfilePath, processorProfileSha256: configuration.processorProfileSha256,
          ruleSetVersionId: privateState.documentRuleId, taxSlayerMappingVersionId: privateState.documentMappingId } });
      await owner.query(`INSERT INTO tax_filing_case_intake_rule_version
        (id,key,version,tax_year,questionnaire_version,checklist_version,states,filing_statuses,definition,review_status,review_reference)
        VALUES($1,$2,1,2026,3,'guided-local-v3',$3,$4,$5,
          'local-rehearsal','mock:native-safe-review') ON CONFLICT(id) DO NOTHING`,
      [privateState.documentRuleId, 'mock:native-safe-documents' + caseRule,
        JSON.stringify(californiaHousehold || practiceFiling ? ['CA'] : ['TX']),
        JSON.stringify(californiaHousehold || californiaFilingReplacement ? ['headOfHousehold']
          : practiceFiling ? ['single'] : ['single', 'headOfHousehold', 'marriedFilingJointly']),
        JSON.stringify(runtime.createLocalIntakeRuleDefinition(3))]);
      await owner.query(`INSERT INTO tax_filing_case_taxslayer_mapping_version
        (id,key,version,rule_set_version_id,provider_product,provider_version,office_profile,definition,review_status,review_reference)
        VALUES($1,$2,1,$3,'proweb',NULL,'mock:native-safe-office',$4,'local-rehearsal','mock:native-safe-mapping')
        ON CONFLICT(id) DO NOTHING`, [privateState.documentMappingId,
        'mock:native-safe-proweb' + caseRule, privateState.documentRuleId,
        JSON.stringify({ schemaVersion: 1, fields: [{ questionId: 'filingStatus', targetFieldId: 'mock.filing_status' }] })]);
      if (staffFacts) {
        const exists = (await owner.query("SELECT to_regclass('public.tax_filing_preparation_worker') AS relation")).rows[0].relation;
        if (!exists) await installPreparationTables(owner, runtime.nativePreparationSchema);
        const role = configuration.runtime.user;
        assert.match(role, /^fixture_[a-z_]+$/);
        if (privateFileRequests) {
          const migration = await readFile(path.join(migrationsFolder, '0039_tax_filing_case_file_requests.sql'), 'utf8');
          if (!(await owner.query("SELECT to_regclass('public.tax_filing_case_file_request') AS relation")).rows[0].relation) {
            await owner.query(migration);
          }
          const hasInstruction = await owner.query(`SELECT 1 FROM pg_attribute
            WHERE attrelid='public.tax_filing_case_file_request'::regclass AND attname='instruction' AND NOT attisdropped`);
          if (hasInstruction.rowCount === 0) {
            await owner.query(await readFile(path.join(migrationsFolder, '0040_tax_filing_case_file_request_instruction.sql'), 'utf8'));
          }
          for (const grant of additionalDocumentGrants(role, { fileRequests: true })) await owner.query(grant);
          if (documentRequestMail) {
            const { prepareDocumentRequestBrowserMail } = await import('./case-notification-runtime.mjs');
            await prepareDocumentRequestBrowserMail({ owner, webRole: role });
          }
        }
        for (const table of ['tax_filing_preparation_worker', 'tax_filing_preparation_access_review',
          'tax_filing_preparation_case', 'tax_filing_preparation_pickup', 'tax_filing_preparation_contributor',
          'tax_filing_preparation_action', 'tax_filing_preparation_fact_review_grant']) {
          await owner.query(`GRANT SELECT ON ${table} TO ${role}`);
        }
        await owner.query(`GRANT SELECT,INSERT ON tax_filing_preparation_fact_review TO ${role}`);
        if (replacementRequests) {
          const existing = (await owner.query("SELECT to_regclass('public.tax_filing_case_intake_page_request') AS relation")).rows[0].relation;
          if (!existing) {
            const replacementSchema = generateDrizzleJson(runtime.nativeReplacementSchema);
            assert.deepEqual(Object.keys(replacementSchema.tables).sort(),
              ['public.tax_filing_case_intake_page_request', 'public.tax_filing_case_intake_page_response']);
            await installFixtureTables(owner, replacementSchema);
          }
          for (const grant of additionalDocumentGrants(role, { requestedPageReplacement: true })) await owner.query(grant);
          for (const statement of ['UPDATE tax_filing_case_intake_page_request SET instruction=instruction WHERE false',
            'DELETE FROM tax_filing_case_intake_page_request WHERE false',
            'UPDATE tax_filing_case_intake_page_response SET kind=kind WHERE false',
            'DELETE FROM tax_filing_case_intake_page_response WHERE false']) {
            await assert.rejects(pool.query(statement), error => error.code === '42501');
          }
          if (replacementNeededMail) await prepareReplacementNeededBrowserMail({ owner, webRole: role });
        }
        // Workspace admission locks this existing approval relation even when
        // the preparer has no support approval. Timestamp-only locking rights
        // do not allow changing or creating its authority fields.
        await owner.query(`GRANT SELECT,UPDATE(updated_at) ON general_support_staff_access TO ${role}`);
        for (const statement of ['INSERT INTO tax_filing_preparation_fact_review_grant DEFAULT VALUES',
          'UPDATE tax_filing_preparation_fact_review_grant SET can_approve=can_approve WHERE false',
          'UPDATE tax_filing_preparation_worker SET level=level WHERE false',
          'UPDATE tax_filing_preparation_fact_review SET revision=revision WHERE false',
          'DELETE FROM tax_filing_preparation_fact_review WHERE false',
          'UPDATE general_support_staff_access SET status=status WHERE false',
          'INSERT INTO general_support_staff_access DEFAULT VALUES']) {
          await assert.rejects(pool.query(statement), error => error.code === '42501');
        }
        if (reviewedReturn) {
          await prepareReviewedReturnTables(owner, role, { practiceFiling, practiceSigningInvitation,
            practiceVerification: jointPracticeReturn });
          for (const statement of ['INSERT INTO tax_filing_case_reviewed_return_artifact DEFAULT VALUES',
            'INSERT INTO tax_filing_case_reviewed_return_grant DEFAULT VALUES', 'UPDATE tax_filing_case_reviewed_return_event SET phase=phase WHERE false',
            'INSERT INTO identity_practice_signer_grant DEFAULT VALUES',
            'SELECT id FROM identity_review_evidence_version WHERE false',
            'INSERT INTO identity_review_subject DEFAULT VALUES', ...(practiceFiling ? [
              'INSERT INTO tax_filing_case_filing_practice_artifact DEFAULT VALUES',
              'INSERT INTO tax_filing_case_filing_practice_grant DEFAULT VALUES',
              'UPDATE tax_filing_case_filing_practice_event SET status=status WHERE false',
            ] : [])]) {
            await assert.rejects(pool.query(statement), error => error.code === '42501');
          }
          if (reviewReadyMail) await prepareReviewReadyBrowserMail({ owner, webRole: role });
          if (practiceSigningInvitation) {
            await owner.query(`GRANT SELECT ON public.identity_practice_signing_request TO ${role}`);
            await owner.query(`GRANT SELECT (tax_filing_case_id,user_id,membership_revision,locale)
              ON public.tax_filing_case_notification_preference TO ${role}`);
          }
          if (filingUpdateMail) {
            const { prepareFilingUpdateBrowserMail } = await import('./case-notification-runtime.mjs');
            await prepareFilingUpdateBrowserMail({ owner, webRole: role });
            const localeHeaders = requestHeaders(runtime.caseRequestOrigin);
            localeHeaders.set('x-jambo-finance-locale', filingUpdateMailLocale);
            const conversation = await runtime.readClientCaseConversation(localeHeaders, {
              taxFilingCaseId: privateState.caseId,
              expectedViewerUserId: privateState.userId, expectedViewerSessionId: privateState.sessionId,
            }, { recheckResourceAccess: runtime.recheckTaxFilingCaseSessionAccess });
            assert.equal(conversation.viewerUserId, privateState.userId);
            assert.equal(conversation.viewerSessionId, privateState.sessionId);
            assert.equal(conversation.workspace.taxFilingCase.id, privateState.caseId);
          }
        }
      }
    }
    if (realDocuments) {
      const fs = await import('node:fs/promises');
      assert.ok(typeof configuration.processorProfilePath === 'string' && path.isAbsolute(configuration.processorProfilePath));
      const profileState = await fs.lstat(configuration.processorProfilePath);
      assert.ok(profileState.isFile() && !profileState.isSymbolicLink() && profileState.uid === process.getuid()
        && (profileState.mode & 0o022) === 0 && profileState.size <= 65_536, 'Private server-owned processor profile required.');
      const profile = JSON.parse(await fs.readFile(configuration.processorProfilePath, 'utf8'));
      profile.scratchRoot = path.join(configuration.documentRoot, 'scratch');
      const storage = runtime.nativeDocumentRuntime.storage;
      const processor = runtime.createNativeDocumentProcessor(profile, storage);
      workerPool = new Pool(configuration.worker);
      const identity = (await workerPool.query(`SELECT current_user AS role,session_user AS login,
        (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser,inet_server_addr() AS address`)).rows[0];
      assert.deepEqual(identity, { role: 'fixture_native_document_worker', login: 'fixture_native_document_worker', superuser: false, address: null });
      for (const statement of ['UPDATE tax_filing_case SET workflow_state=workflow_state WHERE false',
        'UPDATE tax_filing_case_document_version SET receipt=receipt WHERE false',
        'UPDATE tax_filing_case_document_current SET version_id=version_id WHERE false',
        'UPDATE tax_filing_case_document_processing_result SET outcome=outcome WHERE false',
        'DELETE FROM tax_filing_case_document_processing_result WHERE false',
        'INSERT INTO tax_filing_case_document_preview_grant DEFAULT VALUES']) {
        await assert.rejects(workerPool.query(statement), error => error.code === '42501');
      }
      documentPorts = runtime.documentProcessingService.createDocumentProcessingPorts({
        database: drizzle({ client: workerPool }), storage, processor, processorId: 'actual-native-clamav-poppler-libvips',
        async enqueue(transaction, task) {
          assert.ok(ordinaryWorkerSettings, 'This native fixture uses explicit processor calls.');
          assert.equal(task.caseId, privateState.caseId);
          assert.equal(task.attemptId, task.versionId);
          // The actual worker reconciles before its first fetch. Observe the
          // committed producer job without inserting a fallback or retry.
          await readCreatedOrdinaryJob(transaction, privateState.caseId, task.versionId);
          return false;
        } });
      if (!configuration.startEmpty && !configuration.privateState) {
        const created = await handle('create-or-resume', { taxYear: 2026, requestId: randomUUID() });
        assert.equal(created.status, 200, 'Actual normal document route creates its configured draft.');
        privateState.initialIntake = created.value.data.intake;
      }
    }
    assert.equal(privateState.userId, freshCustomer ? null : 'synthetic-client-a');
    return privateState;
  }

  function requestHeaders(origin, nativeHeaders = privateState.headers) {
    const headers = new globalThis.Headers(nativeHeaders);
    headers.set('host', new URL(origin).host);
    headers.set('origin', origin);
    headers.set('sec-fetch-site', 'same-origin');
    if (questionsOnly && !nativeBrowser && !originalDocumentExport && !privateFileRequests) {
      // Match the existing production-shaped fixture ingress. The ordinary
      // route still validates these headers before its native resource checks.
      for (const [name, value] of Object.entries({
        'x-forwarded-host': new URL(origin).host, 'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
        'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8',
      })) headers.set(name, value);
    }
    return headers;
  }

  function freshCustomerHeaders(browserCookie) {
    assert.ok(freshCustomer && typeof browserCookie === 'string' && browserCookie.length <= 8192);
    return reviewReadyResourceHeaders(browserCookie);
  }

  async function freshCustomerAccount(operation, browserCookie, input) {
    const paths = { dashboard: '/api/account/dashboard', profile: '/api/account/profile',
      status: '/api/account/session/status', activity: '/api/account/session/activity', lock: '/api/account/session/lock' };
    assert.ok(Object.hasOwn(paths, operation));
    const headers = freshCustomerHeaders(browserCookie);
    const method = operation === 'activity' || operation === 'lock' ? 'POST' : 'GET';
    if (method === 'POST') headers.set('content-type', 'application/json');
    const origin = runtime.caseRequestOrigin;
    const request = new globalThis.Request(origin + paths[operation], { method, headers,
      ...(method === 'POST' ? { body: JSON.stringify(input) } : {}) });
    const handler = operation === 'dashboard' ? runtime.ordinaryDashboardHandler : runtime.ordinaryAccountHandler;
    return jsonResponse(await handler(request, { origin }));
  }

  async function handle(operation, input, browserCookie) {
    const origin = runtime.caseRequestOrigin;
    const headers = freshCustomer ? freshCustomerHeaders(browserCookie) : requestHeaders(origin);
    headers.set('content-type', 'application/json');
    const handler = runtime.ordinaryProof ? runtime.intakeRoute.POST : runtime.guidedIntakeHandler ?? runtime.intakeRoute.POST;
    const response = await handler(new globalThis.Request(origin + '/api/account/intake', {
      method: 'POST', headers, body: JSON.stringify({ operation, input }),
    }));
    const value = await response.json();
    if (questionsOnly && operation === 'create-or-resume' && response.status === 200) {
      if (freshCustomer) {
        assert.equal(value.data.viewerUserId, privateState.userId);
        const caseId = value.data.intake.taxFilingCaseId;
        if (!privateState.caseId) {
          const { rows } = await owner.query(`SELECT action,actor_session_id FROM audit_event
            WHERE tax_filing_case_id=$1 AND actor_user_id=$2 AND request_id=$3 ORDER BY action`,
          [caseId, privateState.userId, input.requestId]);
          assert.deepEqual(rows, ['client.granted', 'intake.created', 'tax_filing_case.created']
            .map(action => ({ action, actor_session_id: privateState.sessionId })));
        } else assert.equal(caseId, privateState.caseId);
      }
      privateState.caseId = value.data.intake.taxFilingCaseId;
    }
    return { status: response.status, value,
      headers: Array.from(response.headers, ([name, value]) => ({ name, value })) };
  }

  async function handleDocuments(method, input, fileRequestId, requestedCaseId, browserCookie) {
    assert.ok(realDocuments && ['GET', 'POST'].includes(method) && privateState.caseId);
    assert.ok(method !== 'GET' || input === undefined, 'GET document metadata has no body.');
    const origin = runtime.caseRequestOrigin;
    const headers = freshCustomer ? freshCustomerHeaders(browserCookie) : fileRequestId && privateFileRequestBrowser
      ? reviewReadyResourceHeaders(browserCookie) : requestHeaders(origin);
    if (method === 'POST') headers.set('content-type', 'application/json');
    const url = new URL('/api/account/intake/documents', origin);
    url.searchParams.set('caseId', freshCustomer || fileRequestId && privateFileRequests ? requestedCaseId : privateState.caseId);
    if (input?.replacementRequestId) url.searchParams.set('replacementRequestId', input.replacementRequestId);
    if (fileRequestId && privateFileRequests) url.searchParams.set('fileRequestId', fileRequestId);
    const response = await runtime.intakeDocumentsHandler(new globalThis.Request(url,
      { method, headers, ...(method === 'POST' ? { body: JSON.stringify(input) } : {}) }));
    return documentResponse(response);
  }

  async function parkOrdinaryDocumentWorker() {
    assert.ok(ordinaryWorkerSettings && privateState.caseId && documentPorts && !ordinaryDocumentWorker);
    ordinaryDocumentWorker = await startDocumentOnlyWorker(ordinaryWorkerSettings, documentPorts);
    const idle = await waitForDocumentWorkerIdle(ordinaryDocumentWorker);
    ordinaryParkedAt = Date.parse(idle.observedAt);
    return idle;
  }

  function wakeAfterOrdinaryUpload(reason) {
    if (reason === 'pending') {
      pendingWakeBeforeSave ||= ordinarySavedWake === undefined;
      return;
    }
    ordinarySavedWake ??= (async () => {
      assert.ok(ordinaryParkedAt && !pendingWakeBeforeSave && ordinaryDocumentWorker.snapshot().phase === 'idle',
        'The saved upload must wake the parked worker before recovery or a pending read.');
      const job = await readCreatedOrdinaryJob(drizzle({ client: owner }), privateState.caseId);
      const { sendMailWorkerArm } = await import('@jambo-finance/mail/wake');
      await sendMailWorkerArm(ordinaryWorkerSettings.JAMBO_DOCUMENT_WAKE_SOCKET_PATH);
      return job;
    })();
    // The route has already committed. The private timing command verifies the
    // wake acknowledgment and reports a failure without undoing the upload.
    void ordinarySavedWake.catch(() => {});
  }

  async function ordinaryDocumentTiming(versionId) {
    assert.match(versionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.ok(ordinarySavedWake, 'A saved upload must arm the dedicated worker.');
    const { id, visibleAt } = await ordinarySavedWake;
    assert.equal(id, versionId);
    return readCompletedDocumentTiming(owner, privateState.caseId, versionId, visibleAt, ordinaryParkedAt, true);
  }

  async function processDocuments(versionId) {
    assert.ok(realDocuments && documentPorts && workerPool && privateState.caseId);
    if (versionId !== undefined) assert.match(versionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const rows = (await workerPool.query(`SELECT v.id FROM tax_filing_case_document_version v
      JOIN tax_filing_case_document_current c ON c.tax_filing_case_id=v.tax_filing_case_id
        AND c.document_id=v.document_id AND c.version_id=v.id
      WHERE v.tax_filing_case_id=$1 AND ($2::uuid IS NULL OR v.id=$2::uuid)
      ORDER BY v.created_at,v.id LIMIT 25`, [privateState.caseId, versionId ?? null])).rows;
    if (versionId !== undefined) assert.equal(rows.length, 1, 'Process only that current version of the owned case.');
    assert.ok(!stopping, 'The fixture is closing.');
    const results = [], deadline = globalThis.performance.now() + 120_000;
    const controller = new globalThis.AbortController(), timer = setTimeout(() => controller.abort(), 120_000);
    processingController = controller;
    try {
      for (const row of rows) {
        const remaining = Math.floor(deadline - globalThis.performance.now());
        assert.ok(remaining > 0, 'Native processing batch deadline expired.');
        await documentPorts.process({ caseId: privateState.caseId, versionId: row.id, attemptId: row.id },
          { jobId: row.id, retryCount: 0 }, remaining, controller.signal);
        const saved = (await workerPool.query(`SELECT outcome,reason FROM tax_filing_case_document_processing_result
          WHERE version_id=$1 ORDER BY checked_at DESC LIMIT 1`, [row.id])).rows;
        assert.equal(saved.length, 1);
        results.push({ versionId: row.id, outcome: saved[0].outcome, reason: saved[0].reason });
      }
      return { processed: results.length, results };
    } finally { clearTimeout(timer); processingController = undefined; }
  }

  async function prepareStaffFacts(selection) {
    assert.ok(staffFacts && realDocuments && runtime.nativePreparationHandler);
    if (privateState.staffFacts) return { selection: privateState.staffFacts.selection,
      viewer: { userId: privateState.staffFacts.userId, sessionId: privateState.staffFacts.sessionId } };
    const caseId = privateState.caseId;
    let sourceId, file, selectedFiles, submissionId;
    const submitted1099 = selection?.kind === 'submitted1099';
    const californiaHousehold = realDocumentCase === 'california-household';
    const businessAttachments = selection?.businessAttachments === true;
    if (californiaHousehold) assert.ok(submitted1099, 'California Staff setup consumes the actual saved seven-file package.');
    if (practiceFiling) assert.ok(selection && !submitted1099, 'California filing uses the saved single W-2 practice package.');
    if (selection !== undefined) {
      assert.ok(selection && typeof selection === 'object');
      if (Object.hasOwn(selection, 'businessAttachments')) assert.ok(businessAttachments && submitted1099 && californiaHousehold);
      assert.deepEqual(Object.keys(selection).sort(), submitted1099
        ? [...(businessAttachments ? ['businessAttachments'] : []), 'documentVersionIds', 'kind', 'sources', 'submissionId']
        : ['documentVersionIds', 'formNumber', 'sourceId', 'submissionId']);
      if (!submitted1099) assert.ok(Number.isInteger(selection.formNumber) && selection.formNumber >= 1 && selection.formNumber <= 100);
      assert.ok(Array.isArray(selection.documentVersionIds) && selection.documentVersionIds.length > 0
        && selection.documentVersionIds.length <= 20 && new Set(selection.documentVersionIds).size === selection.documentVersionIds.length);
      const rows = (await owner.query(`SELECT actor_user_id,tax_filing_case_id,snapshot FROM tax_filing_case_guided_intake_handoff
        WHERE id=$1 AND tax_filing_case_id=$2`, [selection.submissionId, caseId])).rows;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].actor_user_id, privateState.userId);
      selectedFiles = rows[0].snapshot.files;
      assert.ok(Array.isArray(selectedFiles));
      assert.deepEqual(selectedFiles.map(item => item.versionId), selection.documentVersionIds);
      if (submitted1099) {
        assert.ok(Array.isArray(selection.sources) && selection.sources.length === 2);
        const answers = rows[0].snapshot.answers.guided, forms = answers?.forms1099, businesses = answers?.businesses;
        assert.equal(answers?.has1099Forms, 'yes'); assert.equal(answers?.business, 'yes');
        assert.ok(Array.isArray(forms) && Array.isArray(businesses));
        if (californiaHousehold) {
          assert.equal(rows[0].snapshot.answers.filingStatus, 'headOfHousehold');
          assert.equal(rows[0].snapshot.answers.residenceState, 'CA');
          assert.equal(answers.wages, 'yes'); assert.equal(answers.employers?.length, 1);
          assert.equal(forms.length, 2); assert.equal(businesses.length, 2); assert.equal(selectedFiles.length, 7);
          assert.ok(businesses.every(business => business.hasExpenses === 'yes'));
        }
        const selectedForms = selectedFiles.filter(document => document.source?.type === 'form1099');
        assert.deepEqual(selectedForms.map(document => ({ sourceId: document.source.id, documentVersionId: document.versionId })), selection.sources);
        assert.equal(new Set(selection.sources.map(source => source.sourceId)).size, 2);
        for (const source of selection.sources) assert.deepEqual(Object.keys(source).sort(), ['documentVersionId', 'sourceId']);
        const associations = [];
        for (const document of selectedFiles) {
          assert.equal(document.owner, 'primary'); assert.equal(document.uploadedBy, 'primary');
          assert.equal(document.formNumber, 1); assert.equal(document.part, 'whole');
          assert.ok(document.source && document.source.personId === undefined);
          if (document.kind === 'w2') {
            assert.ok(californiaHousehold); assert.equal(document.source.type, 'employer'); assert.equal(document.source.record, 'w2');
            assert.equal(document.source.id, answers.employers[0].id); continue;
          }
          assert.equal(document.kind, 'support');
          if (document.source.type === 'form1099') {
            assert.equal(document.source.record, '1099');
            const form = forms.find(form => form.id === document.source.id);
            assert.ok(form && typeof form.businessId === 'string');
            if (form.staffReadPrintedDetailsVersionId !== undefined) assert.equal(form.staffReadPrintedDetailsVersionId, document.versionId);
            assert.ok(form.type === '1099-nec'
              || form.type === undefined && form.staffReadPrintedDetailsVersionId === document.versionId && form.purpose === 'business',
            'Known NEC or the explicit same-version printed-details choice with retained business payment purpose.');
            assert.ok(businesses.some(business => business.id === form.businessId)); associations.push(form.businessId);
          } else {
            assert.equal(document.source.type, 'business');
            assert.ok(document.source.record === 'income' || californiaHousehold && document.source.record === 'expenses');
            assert.ok(businesses.some(business => business.id === document.source.id));
          }
        }
        assert.equal(new Set(associations).size, 2, 'Each selected 1099 retains its own saved business association.');
        for (const businessId of associations) {
          assert.equal(selectedFiles.filter(document => document.source?.type === 'business'
            && document.source.id === businessId && document.source.record === 'income').length, 1);
          if (californiaHousehold) assert.equal(selectedFiles.filter(document => document.source?.type === 'business'
            && document.source.id === businessId && document.source.record === 'expenses').length, 1);
        }
        if (californiaHousehold) assert.equal(selectedFiles.filter(document => document.kind === 'w2').length, 1);
        file = selectedForms[0]; sourceId = file.source.id;
      } else {
        for (const document of selectedFiles) {
          assert.equal(document.owner, 'primary'); assert.equal(document.uploadedBy, 'primary');
          assert.equal(document.kind, 'w2'); assert.equal(document.formNumber, selection.formNumber);
          assert.deepEqual(document.source, { type: 'employer', id: selection.sourceId, record: 'w2' });
        }
        file = selectedFiles[0]; sourceId = selection.sourceId;
      }
      submissionId = selection.submissionId;
    } else {
      sourceId = randomUUID();
    const opened = await handle('create-or-resume', { taxYear: 2026, requestId: randomUUID() });
    assert.equal(opened.status, 200);
    const profile = await handle('save', { taxFilingCaseId: caseId, expectedRevision: opened.value.data.intake.revision,
      requestId: randomUUID(), answers: { filingStatus: 'single', residenceState: 'TX', dependentCount: 0 } });
    assert.equal(profile.status, 200);
    const adopted = await handle('upgrade-configured-versions', { taxFilingCaseId: caseId,
      expectedRevision: profile.value.data.intake.revision, expectedSelectionId: null, requestId: randomUUID() });
    assert.equal(adopted.status, 200);
    const saved = await handle('save', { taxFilingCaseId: caseId, expectedRevision: adopted.value.data.intake.revision,
      requestId: randomUUID(), answers: { filingStatus: 'single', residenceState: 'TX', dependentCount: 0,
        guided: { questionnaireVersion: 3, hasDependents: 'no', wages: 'yes',
          employers: [{ id: sourceId, name: 'Fictional W-2 Employer' }], business: 'no', has1099Forms: 'no' } } });
    assert.equal(saved.status, 200);
    const stream = 'BT /F1 14 Tf 50 730 Td (FICTIONAL 2026 W-2 REVIEW SAMPLE) Tj\n'
      + '0 -30 Td (Box 1 wages: 30000.00) Tj 0 -30 Td (Box 2 withholding: 1650.00) Tj\n'
      + '0 -30 Td (Box 10: visibly blank) Tj ET\n';
    const bytes = fixturePdfFromStream(stream), uploadRequestId = randomUUID();
    const uploaded = await handleDocuments('POST', { operation: 'upload', requestId: uploadRequestId,
      kind: 'w2', owner: 'primary', formNumber: 1, part: 'whole', caption: null, contentType: 'application/pdf',
      source: { type: 'employer', id: sourceId, record: 'w2' }, sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), fileData: bytes.toString('base64') });
    assert.equal(uploaded.status, 200);
    file = uploaded.value.receiptAcknowledgement.documentReceipt;
    const processed = await processDocuments();
    assert.equal(processed.results.find(result => result.versionId === file.versionId)?.outcome, 'safe');
    const reviewed = await handle('review', { taxFilingCaseId: caseId });
    assert.equal(reviewed.status, 200);
    const sent = await handle('send-review', { taxFilingCaseId: caseId,
      expectedRevision: reviewed.value.data.revision, reviewToken: reviewed.value.data.reviewToken,
      requestId: randomUUID(), confirmed: true });
    assert.equal(sent.status, 200);
      selectedFiles = [file]; submissionId = sent.value.data.confirmation.id;
    }
    async function person(role, enrollForBrowser = false) {
      let actor = await runtime.seed();
      if (enrollForBrowser) {
        originalExportBrowserSignIn = await runtime.prepareBrowserSignIn(actor);
        actor = originalExportBrowserSignIn.person;
      } else {
        const authenticator = randomUUID(), recovery = randomUUID();
        await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,
          recovery_codes_version=$3,recovery_codes_acknowledged_version=$3 WHERE id=$1`, [actor.userId, authenticator, recovery]);
        await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
          VALUES($1,$2,'synthetic-unused-secret','synthetic-unused-encrypted-codes',true)`, [randomUUID(), actor.userId]);
        await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
          factor_authenticator_version=$2,factor_recovery_codes_version=NULL,factor_passkey_id=NULL WHERE id=$1`, [actor.sessionId, authenticator]);
      }
      await owner.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,$2,'active')`, [actor.userId, role]);
      if (role === 'admin') {
        await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support) VALUES($1,'active',true,true)`, [actor.userId]);
        await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,revision,
          staff_status,can_handle_support,can_manage_support) VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`,
        [actor.userId, randomUUID()]);
      }
      return actor;
    }
    const [staff, primary, backup, reconciler] = await Promise.all([person('staff'), person('admin', originalDocumentExport), person('admin'),
      ...(practiceFiling ? [person('staff')] : [])]);
    const scope = `${submitted1099 ? 'mock:submitted-1099' : 'mock:w2'}:${caseId}`, qualificationId = randomUUID(), assignmentId = randomUUID(),
      formGrantId = submitted1099 ? null : randomUUID(), previewGrantId = randomUUID(), previewGrantIds = {};
    await withLockedCase(owner, caseId, async connection => {
      await connection.query(`INSERT INTO tax_filing_preparation_worker(user_id,membership_revision,scope_key,level)
        VALUES($1,1,$2,'senior')`, [staff.userId, scope]);
      await connection.query(`INSERT INTO tax_filing_preparation_access_review(id,user_id,membership_revision,scope_key,
        reference,worksite,expires_at,approved_at,approved_by_user_id,approved_by_session_id,approval_request_id)
        VALUES($1,$2,1,$3,'mock:qualification','Fictional local worksite',clock_timestamp()+interval '1 day',
          clock_timestamp(),$4,$5,$6)`, [qualificationId, staff.userId, scope, primary.userId, primary.sessionId, randomUUID()]);
      await connection.query(`INSERT INTO tax_filing_preparation_case(case_id,scope_key,consent_current,readiness_current,
        primary_approver_id,backup_approver_id,operations_user_id) VALUES($1,$2,true,true,$3,$4,$3)`, [caseId, scope, primary.userId, backup.userId]);
      await connection.query(`INSERT INTO tax_filing_preparation_pickup(id,case_id,worker_id,worker_revision,state,requested_at,decided_at)
        SELECT $1,$2,$3,1,'assigned',instant,instant FROM (SELECT clock_timestamp() AS instant) moment`, [assignmentId, caseId, staff.userId]);
      await connection.query(`UPDATE tax_filing_case SET workflow_state='PREP_IN_PROGRESS' WHERE id=$1`, [caseId]);
      await connection.query(`INSERT INTO tax_filing_case_intake_review_grant(id,tax_filing_case_id,reviewer_user_id,
        membership_revision,granted_by_user_id,grant_reason) VALUES($1,$2,$3,1,$4,'Fictional package-read grant')`,
      [randomUUID(), caseId, staff.userId, primary.userId]);
      if (practiceFiling) for (const [actor, filingScope] of [[primary, 'release'], [reconciler, 'reconcile']]) {
        await connection.query(`INSERT INTO tax_filing_case_intake_review_grant
          (id,tax_filing_case_id,reviewer_user_id,membership_revision,granted_by_user_id,grant_reason)
          VALUES($1,$2,$3,1,$4,'Fictional filing package-read grant')`, [randomUUID(), caseId, actor.userId, backup.userId]);
        await connection.query(`INSERT INTO tax_filing_case_filing_practice_grant
          (case_id,user_id,scope,membership_revision,granted_by_user_id,expires_at)
          VALUES($1,$2,$3,1,$4,clock_timestamp()+interval '1 hour')`, [caseId, actor.userId, filingScope, backup.userId]);
      }
      if (!submitted1099) await connection.query(`INSERT INTO tax_filing_preparation_fact_review_grant(id,case_id,reviewer_user_id,
        membership_revision,person,source_id,form_number,can_record,can_correct,can_approve,can_request_replacement,granted_by_user_id,grant_reason,expires_at)
        VALUES($1,$2,$3,1,'primary',$4,$6,true,true,true,$7,$5,'Fictional scoped review grant',clock_timestamp()+interval '1 hour')`,
      [formGrantId, caseId, staff.userId, sourceId, primary.userId, selection?.formNumber ?? 1, replacementRequests]);
      const previewFiles = submitted1099 ? selectedFiles.filter(file => file.source.type === 'form1099'
        || businessAttachments && file.source.type === 'business') : selectedFiles;
      for (const selectedFile of previewFiles) {
        const id = selectedFile.versionId === file.versionId ? previewGrantId : randomUUID();
        previewGrantIds[selectedFile.versionId] = id;
        await connection.query(`INSERT INTO tax_filing_case_document_preview_grant
          (id,tax_filing_case_id,version_id,user_id,membership_revision,purpose,granted_by_user_id,grant_reason,expires_at)
          VALUES($1,$2,$3,$4,1,'preview',$5,'Fictional exact-version preview permission',clock_timestamp()+interval '1 hour')`,
        [id, caseId, selectedFile.versionId, staff.userId, primary.userId]);
      }
      if (submitted1099) {
        assert.equal((await connection.query(`SELECT count(*)::int AS total
          FROM tax_filing_preparation_fact_review_grant WHERE case_id=$1 AND reviewer_user_id=$2`, [caseId, staff.userId])).rows[0].total, 0);
        const grants = (await connection.query(`SELECT version_id FROM tax_filing_case_document_preview_grant
          WHERE tax_filing_case_id=$1 AND user_id=$2 AND purpose='preview' ORDER BY version_id`, [caseId, staff.userId])).rows;
        assert.deepEqual(grants.map(row => row.version_id), previewFiles.map(file => file.versionId).sort());
      }
    });
    privateState.staffFacts = { userId: staff.userId, sessionId: staff.sessionId, headers: Array.from(staff.headers),
      assignmentId, formGrantId, previewGrantId, previewGrantIds, submitted1099, grantedByUserId: primary.userId,
      selection: { taxFilingCaseId: caseId, submissionId,
        sourceId, documentVersionId: file.versionId, ...(selection?.formNumber > 1 ? { formNumber: selection.formNumber } : {}) } };
    if (originalDocumentExport) {
      privateState.originalExportActors = Object.fromEntries([['founder', primary], ['adminWithoutGrant', backup]].map(([name, actor]) => [
        name, { userId: actor.userId, sessionId: actor.sessionId, headers: Array.from(actor.headers) },
      ]));
    }
    if (practiceFiling) privateState.filingActors = Object.fromEntries([['release', primary], ['reconcile', reconciler]].map(([scope, actor]) => [scope,
      { userId: actor.userId, sessionId: actor.sessionId, headers: Array.from(actor.headers) }]));
    return { selection: privateState.staffFacts.selection, viewer: { userId: staff.userId, sessionId: staff.sessionId } };
  }

  function originalExportActor(audience) {
    if (audience === 'staff') return privateState.staffFacts;
    assert.ok(originalDocumentExport && originalExportAudiences.includes(audience));
    return privateState.originalExportActors?.[audience];
  }

  function staffResourceHeaders(actor, browserCookie) {
    const origin = runtime.caseRequestOrigin;
    if (browserCookie === undefined) return requestHeaders(origin, actor.headers);
    assert.ok(originalExportBrowserSignIn && actor.userId === originalExportBrowserSignIn.person.userId
      && typeof browserCookie === 'string' && browserCookie.length <= 8192);
    return requestHeaders(origin, browserCookie ? [['cookie', browserCookie]] : []);
  }

  async function ageOriginalExportBrowserProof(browserCookie) {
    const founder = originalExportActor('founder');
    assert.ok(founder && browserCookie);
    const binding = await runtime.resolveCurrentSession(staffResourceHeaders(founder, browserCookie));
    assert.equal(binding.userId, founder.userId);
    // Keep the retained group's activity current and make only this TOTP proof stale.
    const result = await owner.query(`WITH fixture_clock AS MATERIALIZED (SELECT clock_timestamp() AS checked_at),
      aged_group AS (
        UPDATE sign_in_policy AS policy SET
          signed_in_at = fixture_clock.checked_at - interval '17 minutes',
          absolute_expires_at = LEAST(policy.absolute_expires_at, fixture_clock.checked_at + interval '7 hours 43 minutes')
        FROM session_reference AS session_ref, session AS native_session, fixture_clock
        WHERE session_ref.native_session_id=$1 AND session_ref.user_id=$2
          AND native_session.id=session_ref.native_session_id AND native_session.user_id=session_ref.user_id
          AND native_session.factor_method='totp'
          AND policy.sign_in_id=session_ref.sign_in_id AND policy.user_id=session_ref.user_id AND policy.locked_at IS NULL
        RETURNING fixture_clock.checked_at
      )
      UPDATE session SET factor_verified_at=aged_group.checked_at - interval '16 minutes'
      FROM aged_group WHERE session.id=$1 AND session.user_id=$2`, [binding.sessionId, binding.userId]);
    assert.equal(result.rowCount, 1, 'Age only the current fictional founder verification.');
    return { aged: true };
  }

  async function prepareOriginalDocumentExport() {
    assert.ok(originalDocumentExport);
    const { selection, viewer } = await prepareStaffFacts();
    const { founder, adminWithoutGrant } = privateState.originalExportActors;
    if (!privateState.originalExport) {
      const { taxFilingCaseId: caseId, documentVersionId: versionId } = selection;
      const rows = (await owner.query(`SELECT v.sha256,v.size_bytes,v.content_type,v.storage_reference
        FROM tax_filing_case_document_version v JOIN tax_filing_case_document_current c
          ON c.tax_filing_case_id=v.tax_filing_case_id AND c.document_id=v.document_id AND c.version_id=v.id
        WHERE v.tax_filing_case_id=$1 AND v.id=$2 AND v.uploader_user_id=$3`, [caseId, versionId, privateState.userId])).rows;
      assert.equal(rows.length, 1, 'The fixture export uses the exact normal uploaded, checked original.');
      const source = rows[0], grantId = randomUUID(), actorUserId = adminWithoutGrant.userId;
      assert.equal(source.content_type, 'application/pdf');
      assert.match(source.sha256, /^[0-9a-f]{64}$/);
      const sizeBytes = Number(source.size_bytes);
      assert.ok(Number.isSafeInteger(sizeBytes) && sizeBytes > 0 && sizeBytes <= 256 * 1024);
      await drizzle({ client: owner }).transaction(async transaction => {
        const decision = await runtime.originalExportCustody.recordOriginalExportCustody(transaction, {
          taxFilingCaseId: caseId, versionId, actorUserId, expectedRevision: 0, retained: true, holdBlocksExport: false,
          reason: 'Permit the checked fictional W-2 in the private browser fixture.',
        });
        assert.equal(decision.revision, 1);
        await transaction.execute(sql`INSERT INTO tax_filing_case_document_original_export_grant
          (id,tax_filing_case_id,version_id,user_id,membership_revision,purpose,granted_by_user_id,expires_at)
          VALUES(${grantId},${caseId},${versionId},${founder.userId},1,${originalExportPurpose},${actorUserId},
            clock_timestamp()+interval '1 hour')`);
      });
      privateState.originalExport = {
        grantId, actorUserId, storageReference: source.storage_reference,
        original: { taxFilingCaseId: caseId, versionId, purpose: originalExportPurpose,
          sha256: source.sha256, sizeBytes, contentType: source.content_type },
      };
    }
    return { selection, original: privateState.originalExport.original, actors: {
      staff: viewer, adminWithoutGrant: { userId: adminWithoutGrant.userId, sessionId: adminWithoutGrant.sessionId },
      founder: { userId: founder.userId, sessionId: founder.sessionId },
    } };
  }

  function beginOriginalRead(id, expected) {
    const selected = privateState.originalExport;
    assert.ok(originalDocumentExport && selected);
    originalExportReads++;
    const { taxFilingCaseId, versionId, sha256 } = selected.original;
    assert.equal(id, selected.storageReference);
    assert.equal(expected.taxFilingCaseId, taxFilingCaseId);
    assert.equal(expected.userId, privateState.userId);
    assert.equal(expected.documentReceipt.versionId, versionId);
    assert.equal(expected.documentReceipt.receipt.sha256, sha256);
    return async () => {
      if (!revokeDuringOriginalRead) return;
      // The bytes are held inside the wrapper until the revocation commits.
      // The export service must re-admit before it can release them.
      revokeDuringOriginalRead = false;
      await withdrawOriginalExportGrant('Withdraw the exact fictional original export grant during storage.');
      originalRevocationObserved = true;
    };
  }

  async function withdrawOriginalExportGrant(reason) {
    const selected = privateState.originalExport;
    assert.ok(originalDocumentExport && selected);
    const { taxFilingCaseId, versionId } = selected.original;
    const receipt = await drizzle({ client: owner }).transaction(transaction =>
      runtime.originalExportCustody.revokeOriginalExportGrant(transaction, {
        taxFilingCaseId, versionId, grantId: selected.grantId, actorUserId: selected.actorUserId, reason,
      }));
    assert.equal(receipt.grantId, selected.grantId);
    assert.ok(receipt.revokedAt);
    return { revoked: true };
  }

  async function restoreOriginalExportGrant() {
    const selected = privateState.originalExport;
    assert.ok(originalDocumentExport && selected && !revokeDuringOriginalRead && !originalRevocationObserved);
    const { taxFilingCaseId, versionId, purpose } = selected.original;
    const founder = originalExportActor('founder'), grantId = randomUUID();
    await drizzle({ client: owner }).transaction(async transaction => {
      await transaction.execute(sql`SELECT id FROM tax_filing_case WHERE id=${taxFilingCaseId} FOR UPDATE`);
      // Use a new grant for the independent storage race. Preserve the first withdrawal and its history.
      const inserted = await transaction.execute(sql`INSERT INTO tax_filing_case_document_original_export_grant
        (id,tax_filing_case_id,version_id,user_id,membership_revision,purpose,granted_by_user_id,expires_at)
        SELECT ${grantId},tax_filing_case_id,version_id,user_id,membership_revision,purpose,granted_by_user_id,
          clock_timestamp()+interval '1 hour'
        FROM tax_filing_case_document_original_export_grant
        WHERE id=${selected.grantId} AND tax_filing_case_id=${taxFilingCaseId} AND version_id=${versionId}
          AND user_id=${founder.userId} AND purpose=${purpose} AND revoked_at IS NOT NULL RETURNING id`);
      assert.equal(inserted.rowCount, 1);
    });
    selected.grantId = grantId;
    return { restored: true };
  }

  async function originalDocumentExportEvidence() {
    const selected = privateState.originalExport;
    assert.ok(originalDocumentExport && selected);
    const { taxFilingCaseId, versionId } = selected.original;
    const { rows: [grant] } = await owner.query(`SELECT revoked_at IS NOT NULL AS revoked
      FROM tax_filing_case_document_original_export_grant WHERE id=$1 AND tax_filing_case_id=$2 AND version_id=$3`,
    [selected.grantId, taxFilingCaseId, versionId]);
    assert.ok(grant);
    const { rows: authorizations } = await owner.query(`SELECT id,grant_id AS "grantId",version_id AS "versionId",
      user_id AS "userId",purpose,reason,source_sha256 AS "sha256"
      FROM tax_filing_case_document_original_export_authorization
      WHERE tax_filing_case_id=$1 ORDER BY authorized_at,id`, [taxFilingCaseId]);
    return { storageReads: originalExportReads, grantRevoked: grant.revoked, revokedDuringRead: originalRevocationObserved, authorizations };
  }

  async function prepareReviewedReturn(selection, correction = false) {
    assert.ok(reviewedReturn && selection && runtime.nativeReviewedReturnHandler);
    assert.equal(typeof correction, 'boolean');
    assert.ok(!correction || realDocumentCase === 'single-tx' && !practiceFiling && !nativeBrowser,
      'The corrected return pair is only for the ordinary Texas rehearsal.');
    assert.equal(selection.formNumber, 1);
    assert.ok(Array.isArray(selection.documentVersionIds) && selection.documentVersionIds.length > 0);
    const prepared = await prepareStaffFacts(selection);
    assert.equal(prepared.selection.submissionId, selection.submissionId);
    assert.equal(prepared.selection.sourceId, selection.sourceId);
    const filingViewers = practiceFiling ? Object.fromEntries(Object.entries(privateState.filingActors)
      .map(([scope, { userId, sessionId }]) => [scope, { userId, sessionId }])) : undefined;
    const fixtureView = filingViewers ? { filingViewers, filingResults: californiaFilingResults('initial') } : {};
    if (privateState.reviewedReturn) {
      assert.deepEqual(privateState.reviewedReturn.selection, selection);
    } else {
      let jointPractice;
      if (jointPracticeReturn) {
        const { jointTexasExample2026 } = await import('../tax-practice.test.mjs');
        jointPractice = { spouseUserId: browserSignIn.person.userId, example: jointTexasExample2026 };
      }
      const pair = await registerReviewedReturnPracticePair({ owner, documentRoot, caseId: privateState.caseId,
        clientUserId: privateState.userId, staff: privateState.staffFacts, selection,
        filingStage: practiceFiling ? 'initial' : undefined, jointPractice, californiaFilingReplacement,
        omitPracticeFee: privateFileRequestBrowser });
      privateState.reviewedReturn = { selection, pair,
        ...(jointPractice ? { jointResults: jointPractice.example.recordValues.results } : {}) };
    }
    const reviewed = privateState.reviewedReturn;
    const result = { ...prepared, ...reviewed.pair, ...fixtureView };
    if (!correction) return result;
    reviewed.correctedPair ??= registerReviewedReturnPracticePair({ owner, documentRoot, caseId: privateState.caseId,
      clientUserId: privateState.userId, staff: privateState.staffFacts, selection, texasCorrection: true }).catch(error => {
      delete reviewed.correctedPair;
      throw error;
    });
    const { returnCopy, form8879 } = await reviewed.correctedPair;
    return { ...result, correctedPair: { returnCopy, form8879 } };
  }

  async function preparePracticeFilingCorrection(replacement) {
    assert.ok(practiceFiling && privateState.reviewedReturn && privateState.filingActors);
    const prepared = privateState.reviewedReturn;
    assert.equal(replacement !== undefined, californiaFilingReplacement);
    if (californiaFilingReplacement) {
      assert.deepEqual(Object.keys(replacement).sort(), ['replacementRequestId', 'selection']);
      assert.deepEqual(Object.keys(replacement.selection).sort(), ['documentVersionIds', 'formNumber', 'sourceId', 'submissionId']);
      if (prepared.correction) assert.deepEqual(prepared.correctionSource, replacement);
    }
    if (!prepared.correction) {
      const selection = replacement?.selection ?? prepared.selection;
      prepared.correction = await registerReviewedReturnPracticePair({ owner, documentRoot, caseId: privateState.caseId,
        clientUserId: privateState.userId, staff: privateState.staffFacts, selection, filingStage: 'corrected', californiaFilingReplacement,
        ...(replacement ? { replacement: { requestId: replacement.replacementRequestId, original: prepared.selection } } : {}) });
      if (replacement) prepared.correctionSource = replacement;
    }
    return { ...prepared.correction, filingResults: californiaFilingResults('corrected') };
  }

  async function registerPracticeFilingArtifacts(expected) {
    assert.ok(practiceFiling && privateState.reviewedReturn && privateState.filingActors);
    assert.deepEqual(Object.keys(expected).sort(), ['returnVersionId', 'reviewRevision', 'stage']);
    const { stage, returnVersionId, reviewRevision } = expected;
    assert.ok(['initial', 'corrected'].includes(stage) && Number.isInteger(reviewRevision) && reviewRevision > 0);
    const prepared = privateState.reviewedReturn, pair = stage === 'initial' ? prepared.pair : prepared.correction;
    assert.ok(pair, 'Prepare the exact corrected package before approving it.');
    const old = prepared.filingArtifacts?.[stage];
    const caseId = privateState.caseId, filesWritten = [];
    try {
      const artifacts = await drizzle({ client: owner }).transaction(async tx => {
        await tx.execute(sql`SELECT id FROM tax_filing_case WHERE id=${caseId} FOR UPDATE`);
        const approved = await runtime.readApprovedReturnInTransaction(tx, { taxFilingCaseId: caseId, returnVersionId, reviewRevision },
          runtime.reviewedReturnPolicy);
        assert.deepEqual(approved.record.version.returnCopy, pair.returnCopy);
        assert.deepEqual(approved.record.version.form8879, pair.form8879);
        assert.deepEqual(approved.record.version.results, californiaFilingResults(stage));
        if (californiaFilingReplacement) {
          const selection = stage === 'initial' ? prepared.selection : prepared.correctionSource.selection;
          assert.equal(approved.record.version.source.sourceSubmissionId, selection.submissionId);
          assert.deepEqual(approved.record.version.source.sourceDocumentVersionIds, selection.documentVersionIds);
        }
        if (old) {
          assert.deepEqual(old.expected, expected);
          return old.artifacts;
        }
        const registered = [];
        const directory = path.join(documentRoot, 'reviewed-return');
        const state = await lstat(directory);
        assert.ok(state.isDirectory() && state.uid === process.getuid() && (state.mode & 0o077) === 0);
        for (const scope of stage === 'initial' ? ['federal', 'CA'] : ['CA']) {
          const artifactVersionId = randomUUID();
          const bytes = fictionalFixturePdf(['FICTIONAL Jambo Finance practice filing - NOT FOR FILING',
            `Jurisdiction: ${scope === 'federal' ? 'Federal' : 'California'}`, `Case: ${caseId}`, `Approved return: ${returnVersionId}`,
            scope === 'federal' ? 'Practice refund: $1,000.00' : stage === 'initial' ? 'Practice amount due: $1,000.00' : 'Corrected balance: $0.00']);
          const artifactSha256 = createHash('sha256').update(bytes).digest('hex');
          const filename = path.join(directory, `${artifactVersionId}.pdf`);
          await writeFile(filename, bytes, { mode: 0o600, flag: 'wx' });
          filesWritten.push(filename);
          await tx.execute(sql`INSERT INTO tax_filing_case_filing_practice_artifact
            (artifact_version_id,case_id,jurisdiction,return_version_id,review_revision,sha256,authorization_reference,checked_at,expires_at,registered_by_user_id)
            VALUES(${artifactVersionId},${caseId},${scope},${returnVersionId},${reviewRevision},${artifactSha256},${randomUUID()},
              clock_timestamp(),clock_timestamp()+interval '1 hour',${privateState.staffFacts.grantedByUserId})`);
          registered.push({ jurisdiction: scope === 'federal' ? { kind: 'federal' } : { kind: 'state', stateCode: scope },
            returnVersionId, reviewRevision, artifactVersionId, artifactSha256 });
        }
        return registered;
      });
      prepared.filingArtifacts ??= {};
      prepared.filingArtifacts[stage] = { expected, artifacts };
      return artifacts;
    } catch (error) {
      await Promise.allSettled(filesWritten.map(filename => unlink(filename)));
      throw error;
    }
  }

  async function preparePracticeSigner(expected, audience) {
    assert.ok(reviewedReturn && privateState.reviewedReturn && runtime.readApprovedReturnInTransaction);
    assert.ok(audience === undefined || jointPracticeReturn && audience === 'primary');
    const { preparePracticeSignerForApprovedReturn } = await import('./identity-review-fixture.mjs');
    const spouse = jointPracticeReturn && audience !== 'primary';
    const person = spouse ? browserSignIn.person : privateState;
    const viewer = await runtime.resolveCurrentSession(requestHeaders(runtime.caseRequestOrigin, person.headers));
    assert.equal(viewer.userId, person.userId); assert.equal(viewer.sessionId, person.sessionId);
    const reviewed = privateState.reviewedReturn;
    const readApproved = jointPracticeReturn ? async (...args) => {
      const approved = await runtime.readApprovedReturnInTransaction(...args);
      const { version } = approved.record;
      assert.equal(version.source.sourceSubmissionId, reviewed.selection.submissionId);
      assert.deepEqual(version.source.sourceDocumentVersionIds, reviewed.selection.documentVersionIds);
      assert.deepEqual(version.results, reviewed.jointResults);
      assert.deepEqual(version.returnCopy, reviewed.pair.returnCopy);
      assert.deepEqual(version.form8879, reviewed.pair.form8879);
      return approved;
    } : runtime.readApprovedReturnInTransaction;
    const signer = await preparePracticeSignerForApprovedReturn({ ownerPool: owner,
      readApprovedReturnInTransaction: readApproved, policy: runtime.reviewedReturnPolicy,
      native: { lockResourceSessionAccess: runtime.lockResourceSessionAccess,
        selectApplicationSessionPolicy: runtime.selectApplicationSessionPolicy },
      taxFilingCaseId: privateState.caseId, viewer, expected,
      ...(spouse ? { spouse: { primaryUserId: privateState.userId } } : {}) });
    return jointPracticeReturn ? { ...signer, userId: viewer.userId } : signer;
  }

  async function capturePracticeSigningInvitation(expected, signerGrantId) {
    assert.ok(practiceSigningInvitation && privateState.reviewedReturn && browserSignIn);
    const { issuePracticeSigningRequestBeforeSignIn, loadPracticeSigningRequestModule } = await import('./identity-review-fixture.mjs');
    const { recordPracticeSigningRequest, readPracticeSigningRequest } = await loadPracticeSigningRequestModule();
    const { createPracticeSigningRequestCapture } = await import('./case-notification-runtime.mjs');
    const { userId: recipientUserId, headers } = browserSignIn.person;
    const selection = { taxFilingCaseId: privateState.caseId, ...expected };
    const { rows } = await owner.query(`INSERT INTO tax_filing_case_notification_preference
      (tax_filing_case_id,user_id,membership_revision,locale)
      SELECT tax_filing_case_id,user_id,revision,'sw' FROM tax_filing_case_client_access
      WHERE tax_filing_case_id=$1 AND user_id=$2 AND revoked_at IS NULL RETURNING locale`,
    [selection.taxFilingCaseId, recipientUserId]);
    assert.deepEqual(rows, [{ locale: 'sw' }]);
    const issue = () => issuePracticeSigningRequestBeforeSignIn({ ownerPool: owner, selection, signerGrantId, recipientUserId,
      readApprovedReturnInTransaction: runtime.readApprovedReturnInTransaction, policy: runtime.reviewedReturnPolicy,
      parseExpected: runtime.parsePracticeSigningExpected, recordPracticeSigningRequest });
    const saved = await issue();
    assert.ok(saved && saved.locale === 'sw');
    assert.deepEqual(await issue(), saved);
    const origin = runtime.caseRequestOrigin;
    const capture = createPracticeSigningRequestCapture({ saved, origin, sentAt: new Date(), readCurrent: () =>
      runtime.withOwnPracticeSigningRequest(requestHeaders(origin, headers), selection,
        (transaction, binding, userId) => readPracticeSigningRequest(transaction, saved.id, binding, userId)) });
    const [notice, retry] = await Promise.all([capture.capture(), capture.capture()]);
    assert.ok(notice && notice === retry && capture.count === 1);
    return { ...notice, count: capture.count, html: capture.html };
  }

  async function grantStaffReplacementPreview(replacementRequestId) {
    const selected = privateState.staffFacts;
    assert.ok(replacementRequests && staffFacts && selected);
    return withLockedCase(owner, selected.selection.taxFilingCaseId, async connection => {
      const rows = (await connection.query(`SELECT s.replacement_version_id AS version_id FROM tax_filing_case_intake_page_response s
        JOIN tax_filing_case_intake_page_request r ON r.id=s.replacement_request_id AND r.tax_filing_case_id=s.tax_filing_case_id
        JOIN tax_filing_preparation_pickup p ON p.id=r.assignment_id AND p.case_id=r.tax_filing_case_id
        JOIN tax_filing_case_document_version v ON v.id=s.replacement_version_id AND v.tax_filing_case_id=s.tax_filing_case_id
        JOIN tax_filing_case_document_current c ON c.tax_filing_case_id=v.tax_filing_case_id AND c.document_id=v.document_id AND c.version_id=v.id
        JOIN tax_filing_case_guided_intake_handoff h ON h.id=s.handoff_id AND h.tax_filing_case_id=s.tax_filing_case_id
        WHERE s.replacement_request_id=$1 AND s.kind='send' AND s.tax_filing_case_id=$2
          AND r.requesting_user_id=$3 AND r.assignment_id=$4 AND p.worker_id=$3 AND p.state='assigned' AND p.ended_at IS NULL
          AND h.snapshot->'files' @> jsonb_build_array(jsonb_build_object('versionId',v.id))`,
      [replacementRequestId, selected.selection.taxFilingCaseId, selected.userId, selected.assignmentId])).rows;
      assert.equal(rows.length, 1, 'Only the exact confirmed, current replacement gets the fixture operator preview grant.');
      const grantId = randomUUID();
      await connection.query(`INSERT INTO tax_filing_case_document_preview_grant
        (id,tax_filing_case_id,version_id,user_id,membership_revision,purpose,granted_by_user_id,grant_reason,expires_at)
        VALUES($1,$2,$3,$4,1,'preview',$5,'Fictional operator approval of confirmed replacement preview',clock_timestamp()+interval '1 hour')`,
      [grantId, selected.selection.taxFilingCaseId, rows[0].version_id, selected.userId, selected.grantedByUserId]);
      return { grantId, versionId: rows[0].version_id };
    });
  }

  async function grantStaffRequestedFilePreview(fileRequestId, versionId) {
    const selected = privateState.staffFacts;
    assert.ok(privateFileRequests && selected);
    return withLockedCase(owner, privateState.caseId, async connection => {
      const rows = (await connection.query(`INSERT INTO tax_filing_case_document_preview_grant
        (id,tax_filing_case_id,version_id,user_id,membership_revision,purpose,granted_by_user_id,grant_reason,expires_at)
        SELECT $6,r.tax_filing_case_id,s.version_id,r.staff_user_id,r.staff_membership_revision,'preview',$5,
          'Fictional operator approval of one private requested attachment',clock_timestamp()+interval '1 hour'
        FROM tax_filing_case_file_request r JOIN tax_filing_case_file_request_slot s
          ON s.request_id=r.id AND s.tax_filing_case_id=r.tax_filing_case_id
        JOIN tax_filing_case_document_version v ON v.id=s.version_id AND v.tax_filing_case_id=s.tax_filing_case_id AND v.upload_request_id=s.id
        JOIN tax_filing_case_document_current c ON c.tax_filing_case_id=v.tax_filing_case_id AND c.version_id=v.id
        JOIN tax_filing_preparation_pickup p ON p.id=r.assignment_id AND p.case_id=r.tax_filing_case_id
        WHERE r.tax_filing_case_id=$1 AND r.id=$2 AND s.version_id=$3 AND r.staff_user_id=$4
          AND p.worker_id=$4 AND p.state='assigned' AND p.ended_at IS NULL RETURNING id`,
      [privateState.caseId, fileRequestId, versionId, selected.userId, selected.grantedByUserId, randomUUID()])).rows;
      assert.equal(rows.length, 1);
      return { versionId };
    });
  }

  async function readDocumentRequestMailLink(fileRequestId, change) {
    assert.ok(documentRequestMail);
    const caseId = privateState.caseId, origin = runtime.caseRequestOrigin;
    const { rows } = await owner.query(`SELECT source_id AS "fileRequestId",tax_filing_case_id AS "taxFilingCaseId",
      requester_user_id AS "recipientUserId",membership_revision AS "membershipRevision",recipient_email AS "recipientEmail",locale,origin
      FROM mail_delivery WHERE kind='document-request' AND source_id=$1 AND tax_filing_case_id=$2`, [fileRequestId, caseId]);
    assert.equal(rows.length, 1);
    const publication = rows[0], policy = { caseId, origin };
    if (!change) return runtime.database.transaction(transaction => runtime.readDocumentRequestLinkInTransaction(transaction, publication, policy));
    assert.ok(['contact', 'language', 'client-access'].includes(change));
    const connection = await owner.connect();
    try {
      await connection.query('BEGIN');
      const userId = publication.recipientUserId;
      await connection.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [userId]);
      await connection.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [caseId]);
      if (change === 'contact') {
        const result = await connection.query('UPDATE "user" SET email=$2 WHERE id=$1 AND email=$3',
          [userId, 'changed-document-request-fixture@example.invalid', publication.recipientEmail]);
        assert.equal(result.rowCount, 1);
      } else if (change === 'language') {
        await connection.query(`INSERT INTO tax_filing_case_notification_preference(tax_filing_case_id,user_id,membership_revision,locale)
          VALUES($1,$2,$3,$4) ON CONFLICT(tax_filing_case_id,user_id)
          DO UPDATE SET membership_revision=EXCLUDED.membership_revision,locale=EXCLUDED.locale`,
        [caseId, userId, publication.membershipRevision, publication.locale === 'en' ? 'sw' : 'en']);
      } else {
        await revokeDocumentRequestClientAccess(connection, fileRequestId);
      }
      return await runtime.readDocumentRequestLinkInTransaction(drizzle({ client: connection }), publication, policy);
    } finally {
      try { await connection.query('ROLLBACK'); } finally { connection.release(); }
    }
  }

  async function revokeDocumentRequestClientAccess(connection, fileRequestId) {
    assert.ok(documentRequestMail && privateState.staffFacts);
    const { caseId, userId, staffFacts } = privateState;
    const revoked = await connection.query(`UPDATE tax_filing_case_client_access AS access
      SET revoked_at=clock_timestamp(),revoked_by_user_id=$4,revocation_reason='Fictional document request access withdrawal',
          revision=access.revision+1
      FROM tax_filing_case_file_request AS request
      WHERE request.id=$1 AND request.tax_filing_case_id=$2 AND request.client_user_id=$3
        AND access.tax_filing_case_id=request.tax_filing_case_id AND access.user_id=request.client_user_id
        AND access.revision=request.client_access_revision AND access.revoked_at IS NULL`,
    [fileRequestId, caseId, userId, staffFacts.grantedByUserId]);
    assert.equal(revoked.rowCount, 1);
  }

  async function withdrawDocumentRequestClient(fileRequestId) {
    assert.ok(documentRequestMail);
    await withLockedCase(owner, privateState.caseId, connection => revokeDocumentRequestClientAccess(connection, fileRequestId));
    return { revoked: true };
  }

  async function revokeStaffFacts(kind, documentVersionId) {
    const selected = privateState.staffFacts;
    assert.ok(staffFacts && selected && ['preview', 'form', 'assignment', 'session'].includes(kind));
    if (kind === 'session') {
      const status = await staffWorkspace('status');
      assert.equal(status.status, 200);
      const locked = await staffWorkspace('lock', { signInId: status.value.signInId });
      assert.equal(locked.status, 200);
      return { changed: kind, mechanism: 'native-sign-in-lock' };
    }
    return withLockedCase(owner, selected.selection.taxFilingCaseId, async connection => {
      if (kind === 'assignment') {
        await connection.query(`UPDATE tax_filing_preparation_pickup SET ended_at=clock_timestamp()
          WHERE id=$1 AND ended_at IS NULL`, [selected.assignmentId]);
      } else {
        const table = kind === 'preview' ? 'tax_filing_case_document_preview_grant' : 'tax_filing_preparation_fact_review_grant';
        assert.ok(documentVersionId === undefined || kind === 'preview' && selected.submitted1099);
        const id = kind === 'preview' ? documentVersionId === undefined ? selected.previewGrantId
          : selected.previewGrantIds[documentVersionId] : selected.formGrantId;
        assert.ok(typeof id === 'string', 'The operator can revoke only its exact existing grant.');
        await connection.query(`UPDATE ${table} SET revoked_at=clock_timestamp(),revoked_by_user_id=$2,
          revocation_reason='Synthetic browser revocation' WHERE id=$1 AND revoked_at IS NULL`, [id, selected.grantedByUserId]);
      }
      return { changed: kind };
    });
  }

  async function documentResponse(response, allowPdf = false) {
    const projected = { status: response.status, headers: Object.fromEntries(response.headers) };
    const contentType = response.headers.get('content-type');
    if (contentType === 'image/png') return checkedFileResponse(response, projected, 'png');
    if (allowPdf && contentType === 'application/pdf') return checkedFileResponse(response, projected, 'pdf', originalDocumentExport);
    assert.match(contentType ?? '', /^application\/json(?:;|$)/);
    return { ...projected, value: await response.json() };
  }

  function staffResponse(response) {
    return documentResponse(response, reviewedReturn || originalDocumentExport);
  }

  async function staffPreparation(operation, input, audience = 'staff', browserCookie) {
    assert.ok(staffFacts && realDocuments && privateState.staffFacts && ['readFacts', 'recordFacts', 'previewDocument',
      ...(runtime.traceProtectedFile || californiaFilingReplacement ? ['readFactsAdmission'] : []),
      'readSubmitted1099', 'previewSubmitted1099', 'listAttachments', 'previewAttachment', ...(replacementRequests ? ['requestReplacement'] : []),
      ...(privateFileRequests ? ['requestFiles'] : []),
      ...(originalDocumentExport ? originalExportOperations : [])].includes(operation));
    const exportRequest = originalDocumentExport && originalExportOperations.includes(operation);
    assert.ok(audience === 'staff' || exportRequest && originalExportAudiences.includes(audience));
    if (exportRequest) assert.ok(privateState.originalExport);
    if (operation === 'readSubmitted1099' || operation === 'previewSubmitted1099') assert.equal(privateState.staffFacts.submitted1099, true);
    const actor = originalExportActor(audience);
    assert.ok(actor);
    const origin = runtime.caseRequestOrigin, headers = staffResourceHeaders(actor, browserCookie);
    headers.set('content-type', 'application/json');
    const pathname = exportRequest ? '/api/staff-workspace/preparation' : '/api/staff/preparation';
    const request = new globalThis.Request(origin + pathname, {
      method: 'POST', headers, body: JSON.stringify({ operation, input }),
    });
    return protectedFileResponse(() => runtime.nativePreparationHandler(request), operation === 'previewDocument');
  }

  function reviewedStaffActor(audience) {
    if (audience === 'staff') return privateState.staffFacts;
    if (practiceFiling && ['release', 'reconcile'].includes(audience)) return privateState.filingActors?.[audience];
  }

  async function staffIntakeSubmission(input, operation = 'read', actor = privateState.staffFacts) {
    assert.ok(staffFacts && privateState.staffFacts && runtime.staffIntakeSubmissionsHandler);
    assert.ok(actor);
    assert.ok(operation === 'read' || reviewedReturn && ['list', 'listPage'].includes(operation));
    const origin = runtime.caseRequestOrigin, headers = requestHeaders(origin, actor.headers);
    headers.set('content-type', 'application/json');
    return staffResponse(await runtime.staffIntakeSubmissionsHandler(new globalThis.Request(origin + '/api/staff/intake-submissions', {
      method: 'POST', headers, body: JSON.stringify({ operation, input }),
    })));
  }

  function reviewReadyResourceHeaders(browserCookie) {
    assert.ok(nativeBrowser && (browserCookie === undefined || typeof browserCookie === 'string' && browserCookie.length <= 8192));
    return requestHeaders(runtime.caseRequestOrigin, browserCookie ? [['cookie', browserCookie]] : []);
  }

  function reviewedBrowserSignIn(audience) {
    assert.ok(nativeBrowser && browserSignIn && privateState.reviewedReturn);
    if (audience === 'client') return browserSignIn;
    assert.ok(audience === 'other-client' && privateFileRequestBrowser && otherClientBrowserSignIn);
    return otherClientBrowserSignIn;
  }

  async function reviewReadyAuthRequest(request, audience) {
    return browserAuthResponse(reviewedBrowserSignIn(audience).person, request);
  }

  async function browserAuthResponse(person, request) {
    return jsonResponse(await runtime.handleBrowserAuth(person, request));
  }

  async function jsonResponse(response) {
    const headers = Array.from(response.headers).filter(([name]) => name !== 'set-cookie')
      .map(([name, value]) => ({ name, value }));
    for (const cookie of response.headers.getSetCookie()) headers.push({ name: 'set-cookie', value: cookie });
    return { status: response.status, value: await response.json(), headers };
  }

  async function reviewReadyConversationRequest(request) {
    assert.ok((reviewReadyMail || filingUpdateMail) && privateState.reviewedReturn && request.method === 'POST');
    const input = typeof request.body === 'string' ? JSON.parse(request.body) : request.body;
    assert.ok(input?.operation === 'read' && input.input?.taxFilingCaseId === privateState.caseId);
    const incoming = new globalThis.Headers(request.headers);
    const cookie = incoming.get('cookie');
    const headers = reviewReadyResourceHeaders(cookie ?? undefined);
    const locale = incoming.get('x-jambo-finance-locale');
    assert.ok(locale === null || ['en', 'sw'].includes(locale));
    if (locale !== null) headers.set('x-jambo-finance-locale', locale);
    headers.set('content-type', 'application/json');
    return staffResponse(await runtime.clientConversationRoute.POST(new globalThis.Request(
      runtime.caseRequestOrigin + '/api/tax-filing-cases/conversation', { method: 'POST', headers, body: JSON.stringify(input) })));
  }

  async function reviewedReturnRequest(audience, method, input, browserCookie) {
    assert.ok(reviewedReturn && privateState.reviewedReturn);
    const actor = audience === 'client' ? privateState : reviewedStaffActor(audience);
    assert.ok(actor);
    assert.ok(['POST', 'GET'].includes(method) && (audience === 'client' || method === 'POST'));
    const origin = runtime.caseRequestOrigin;
    // An explicitly empty browser cookie is signed out. Only the parent-only omitted argument selects the primary probe.
    const browserClient = nativeBrowser && audience === 'client' && (!jointPracticeReturn || browserCookie !== undefined);
    const headers = browserClient ? reviewReadyResourceHeaders(browserCookie) : requestHeaders(origin, actor.headers);
    const target = new URL('/api/tax-filing-cases/reviewed-return', origin);
    if (method === 'GET') {
      const practice = jointPracticeReturn && input.practice === '1';
      assert.deepEqual(Object.keys(input).sort(),
        ['artifactVersionId', ...(practice ? ['practice'] : []), 'returnVersionId', 'reviewRevision', 'taxFilingCaseId']);
      for (const [key, value] of Object.entries(input)) target.searchParams.set(key, String(value));
    } else {
      const operations = audience === 'staff' ? ['staffRead', 'staffWrite'] : audience === 'client' ? ['clientRead', 'clientRespond']
        : ['staffRead', 'filingStaffRead', 'filingStaffWrite'];
      assert.ok(operations.includes(input?.operation));
      headers.set('content-type', 'application/json');
    }
    const request = runtime.validateReviewedResource(new globalThis.Request(target, {
      method, headers, ...(method === 'POST' ? { body: JSON.stringify(input) } : {}),
    }));
    assert.ok(request, 'The exact fixture origin must be admitted by the existing resource guard.');
    return protectedFileResponse(() => runtime.nativeReviewedReturnHandler(request), method === 'GET');
  }

  async function protectedFileResponse(work, measure) {
    if (!measure || !runtime.traceProtectedFile) return staffResponse(await work());
    const { result, timing } = await runtime.traceProtectedFile(work);
    return { ...await staffResponse(result), timing };
  }

  async function practiceAuthorization(operation, input, browserCookie) {
    assert.ok(reviewedReturn && privateState.reviewedReturn && ['read', 'confirm'].includes(operation));
    const origin = runtime.caseRequestOrigin;
    const headers = jointPracticeReturn && browserCookie !== undefined ? reviewReadyResourceHeaders(browserCookie) : requestHeaders(origin);
    headers.set('content-type', 'application/json');
    const request = runtime.validateReviewedResource(new globalThis.Request(
      origin + '/api/account/identity-review?practice=authorization', {
        method: 'POST', headers, body: JSON.stringify({ operation, input }),
      }));
    assert.ok(request);
    return staffResponse(await runtime.nativePracticeAuthorizationHandler(request));
  }

  async function reviewedReturnAdmission(audience, operation, input, browserCookie) {
    assert.ok(reviewedReturn);
    if (audience !== 'client') {
      assert.ok(privateState.reviewedReturn);
      const actor = reviewedStaffActor(audience);
      assert.ok(actor);
      if (['list', 'listPage', 'read'].includes(operation)) return staffIntakeSubmission(input, operation, actor);
      if (operation === 'listSpousePermissions') {
        assert.ok(input === undefined || input && Object.keys(input).length === 0);
        const origin = runtime.caseRequestOrigin, headers = requestHeaders(origin, actor.headers);
        headers.set('content-type', 'application/json');
        return staffResponse(await runtime.staffIntakeSpousePermissionsHandler(new globalThis.Request(origin + '/api/staff/intake-spouse-permissions', {
          method: 'POST', headers, body: JSON.stringify({ operation: 'listPage', input: {} }),
        })));
      }
      return staffWorkspace(operation, input, actor);
    }
    const browserClient = nativeBrowser && (!jointPracticeReturn || browserCookie !== undefined);
    const headers = browserClient ? reviewReadyResourceHeaders(browserCookie) : requestHeaders(runtime.caseRequestOrigin);
    if (nativeBrowser && ['status', 'activity'].includes(operation)) return handleSession(operation, input, headers);
    assert.ok(audience === 'client' && ['dashboard', 'profile'].includes(operation) && input === undefined);
    const origin = runtime.caseRequestOrigin;
    const request = runtime.validateReviewedResource(new globalThis.Request(origin + '/api/account/' + operation, { method: 'GET', headers }));
    assert.ok(request);
    const handler = operation === 'dashboard' ? runtime.nativeReviewedDashboard : runtime.nativeReviewedProfile;
    return staffResponse(await handler(request, { origin }));
  }

  async function staffWorkspace(operation, input, actor = privateState.staffFacts, browserCookie) {
    assert.ok(staffFacts && privateState.staffFacts && ['admission', 'entry', 'status', 'activity', 'lock'].includes(operation));
    assert.ok(actor);
    const origin = runtime.caseRequestOrigin, headers = staffResourceHeaders(actor, browserCookie);
    const session = ['status', 'activity', 'lock'].includes(operation);
    const method = session && operation === 'status' ? 'GET' : 'POST';
    if (method === 'POST') headers.set('content-type', 'application/json');
    const target = session ? '/api/staff-workspace/session/' + operation : '/api/staff-workspace';
    return staffResponse(await (session ? runtime.nativeStaffSessionHandler : runtime.nativeWorkspaceHandler)(
      new globalThis.Request(origin + target, { method, headers,
        ...(method === 'POST' ? { body: JSON.stringify(session ? input ?? {} : { operation, input: input ?? {} }) } : {}) })));
  }

  async function handleSession(action, input, browserHeaders) {
    assert.ok(['status', 'activity', 'lock'].includes(action), 'Unsupported native session action');
    const origin = runtime.caseRequestOrigin;
    const headers = browserHeaders ?? requestHeaders(origin);
    if (action !== 'status') headers.set('content-type', 'application/json');
    const response = await runtime.guidedSessionHandler(new globalThis.Request(origin + '/api/account/session/' + action, {
      method: action === 'status' ? 'GET' : 'POST', headers,
      ...(action === 'status' ? {} : { body: JSON.stringify(input) }),
    }));
    return { status: response.status, value: await response.json(),
      headers: Array.from(response.headers, ([name, value]) => ({ name, value })) };
  }

  async function handleVersions(operation, input) {
    assert.ok(['read', 'upgrade', 'definition'].includes(operation), 'Unsupported version operation.');
    if (operation === 'definition') return { status: 200, value: { data: runtime.createLocalIntakeRuleDefinition(input) } };
    try {
      const method = operation === 'read' ? runtime.readOwnIntakeVersions : runtime.upgradeOwnIntakeVersions;
      const data = await method(requestHeaders(runtime.caseRequestOrigin), input);
      return { status: 200, value: { data } };
    } catch (error) {
      const status = [400,401,403,409].includes(error.statusCode) ? error.statusCode : 503;
      const code = ['INVALID_REQUEST','UNAUTHORIZED','FORBIDDEN','INTAKE_CHANGED','REQUEST_KEY_REUSED'].includes(error.body?.code)
        ? error.body.code : 'INTAKE_UNAVAILABLE';
      return { status, value: { code } };
    }
  }

  let work = Promise.resolve();
  process.on('message', message => {
    if (message.type === 'resolved') {
      const pending = requests.get(message.id);
      if (!pending) return;
      requests.delete(message.id);
      if (message.failed) pending.reject(new Error('Trusted local document resolver failed.'));
      else pending.resolve(message.value);
      return;
    }
    work = work.then(async () => {
      try {
        if (message.type === 'init') {
          respond({ type: 'result', id: message.id, value: await initialize(message.configuration) });
        } else if (message.type === 'request') {
          respond({ type: 'result', id: message.id, value: await handle(message.operation, message.input, message.browserCookie) });
        } else if (message.type === 'fresh-customer-credentials') {
          assert.ok(freshCustomer && runtime.browserSignup);
          const { email, password } = runtime.browserSignup;
          respond({ type: 'result', id: message.id, value: { email, password } });
        } else if (message.type === 'fresh-customer-auth') {
          assert.ok(freshCustomer && runtime.browserSignup);
          respond({ type: 'result', id: message.id, value: await jsonResponse(await runtime.browserSignup.handleAuth(message.request)) });
        } else if (message.type === 'fresh-customer-code') {
          assert.ok(freshCustomer && ['email', 'totp'].includes(message.kind));
          const code = message.kind === 'email' ? runtime.browserSignup.takeVerificationCode() : await runtime.browserSignup.getTotpCode();
          respond({ type: 'result', id: message.id, value: { code } });
        } else if (message.type === 'fresh-customer-ready') {
          assert.ok(freshCustomer && privateState.userId === null && privateState.caseId === null);
          const value = await runtime.browserSignup.verifyNewAccount(message.browserCookie);
          Object.assign(privateState, { userId: value.userId, sessionId: value.sessionId });
          if (runtime.ordinaryProof) ordinaryClientCookie = message.browserCookie;
          respond({ type: 'result', id: message.id, value });
        } else if (message.type === 'fresh-customer-account') {
          respond({ type: 'result', id: message.id, value: await freshCustomerAccount(message.operation, message.browserCookie, message.input) });
        } else if (message.type === 'admit-ordinary-review-evidence') {
          assert.ok(runtime.ordinaryProof && privateState.userId && privateState.caseId);
          respond({ type: 'result', id: message.id, value: await runtime.ordinaryProof.admitOrdinaryReviewEvidence(
            message.input, freshCustomerHeaders(ordinaryClientCookie)) });
        } else if (message.type === 'prepare-ordinary-staff-browser') {
          assert.ok(runtime.ordinaryProof);
          respond({ type: 'result', id: message.id, value: await runtime.ordinaryProof.prepareOrdinaryStaffBrowser(message.input) });
        } else if (message.type === 'pickup-ordinary-submission') {
          assert.ok(runtime.ordinaryProof);
          respond({ type: 'result', id: message.id, value: await runtime.ordinaryProof.pickupOrdinarySubmission(message.input) });
        } else if (message.type === 'continue-ordinary-preparation-from-quote') {
          assert.ok(runtime.ordinaryProof?.continueOrdinaryPreparationFromQuote && privateState.caseId);
          assert.equal(message.input.taxFilingCaseId, privateState.caseId);
          respond({ type: 'result', id: message.id, value: await runtime.ordinaryProof.continueOrdinaryPreparationFromQuote(
            message.input, freshCustomerHeaders(message.browserCookie)) });
        } else if (message.type === 'ordinary-staff-request') {
          assert.ok(runtime.ordinaryProof);
          respond({ type: 'result', id: message.id, value: await runtime.ordinaryProof.ordinaryStaffRequest(message.request) });
        } else if (message.type === 'documents') {
          respond({ type: 'result', id: message.id, value: await handleDocuments(message.method, message.input,
            message.fileRequestId, message.caseId, message.browserCookie) });
        } else if (message.type === 'park-ordinary-document-worker') {
          respond({ type: 'result', id: message.id, value: await parkOrdinaryDocumentWorker() });
        } else if (message.type === 'ordinary-document-timing') {
          respond({ type: 'result', id: message.id, value: await ordinaryDocumentTiming(message.versionId) });
        } else if (message.type === 'process-documents') {
          assert.ok(!ordinaryWorkerSettings, 'The ordinary handoff must use the automatic document worker.');
          // The application serves Web reads on a different pool while the
          // restricted worker scans. A five-file batch must not enqueue the
          // browser's short-lived admission/status GETs behind the entire scan.
          assert.ok(!backgroundScan, 'Another native document scan is running.');
          backgroundScan = processDocuments(message.versionId)
            .then(value => respond({ type: 'result', id: message.id, value }),
              error => respond({ type: 'result', id: message.id, failed: true,
                error: { name: error.name, message: error.message, code: error.code } }))
            .finally(() => { backgroundScan = undefined; });
        } else if (message.type === 'grant-staff-requested-file-preview') {
          respond({ type: 'result', id: message.id, value: await grantStaffRequestedFilePreview(message.fileRequestId, message.versionId) });
        } else if (message.type === 'fail-document-request-notice') {
          assert.ok(documentRequestMail);
          runtime.failNextDocumentRequestNotice();
          respond({ type: 'result', id: message.id, value: { armed: true } });
        } else if (message.type === 'read-document-request-mail-link') {
          respond({ type: 'result', id: message.id, value: await readDocumentRequestMailLink(message.fileRequestId, message.change) });
        } else if (message.type === 'withdraw-document-request-client') {
          respond({ type: 'result', id: message.id, value: await withdrawDocumentRequestClient(message.fileRequestId) });
        } else if (message.type === 'capture-document-request-mail') {
          assert.ok(documentRequestMail);
          const { captureDocumentRequestBrowserMail } = await import('./case-notification-runtime.mjs');
          const caseId = privateState.caseId, origin = runtime.caseRequestOrigin;
          const value = await captureDocumentRequestBrowserMail({ owner, database: runtime.database, origin, caseId,
            fileRequestId: message.fileRequestId, policy: { caseId, origin },
            readDocumentRequestLinkInTransaction: runtime.readDocumentRequestLinkInTransaction });
          respond({ type: 'result', id: message.id, value });
        } else if (message.type === 'prepare-staff-facts') {
          assert.ok(!backgroundScan, 'Another native document scan is running.');
          respond({ type: 'result', id: message.id, value: await prepareStaffFacts(message.selection) });
        } else if (message.type === 'prepare-original-document-export') {
          assert.ok(!backgroundScan, 'Another native document scan is running.');
          respond({ type: 'result', id: message.id, value: await prepareOriginalDocumentExport() });
        } else if (message.type === 'original-export-browser-credentials') {
          assert.ok(originalExportBrowserSignIn && privateState.originalExport);
          const { email, password } = originalExportBrowserSignIn;
          respond({ type: 'result', id: message.id, value: { email, password } });
        } else if (message.type === 'original-export-browser-totp') {
          assert.ok(originalExportBrowserSignIn && privateState.originalExport);
          respond({ type: 'result', id: message.id, value: { code: await originalExportBrowserSignIn.getTotpCode() } });
        } else if (message.type === 'original-export-browser-auth') {
          assert.ok(originalExportBrowserSignIn && privateState.originalExport);
          respond({ type: 'result', id: message.id, value: await browserAuthResponse(originalExportBrowserSignIn.person, message.request) });
        } else if (message.type === 'age-original-export-browser-proof') {
          respond({ type: 'result', id: message.id, value: await ageOriginalExportBrowserProof(message.browserCookie) });
        } else if (message.type === 'withdraw-original-export-grant') {
          const value = await withdrawOriginalExportGrant('Withdraw the exact fictional original export grant while sign-in is pending.');
          respond({ type: 'result', id: message.id, value });
        } else if (message.type === 'restore-original-export-grant') {
          respond({ type: 'result', id: message.id, value: await restoreOriginalExportGrant() });
        } else if (message.type === 'arm-original-document-export-revocation') {
          assert.ok(originalDocumentExport && privateState.originalExport && !revokeDuringOriginalRead && !originalRevocationObserved);
          revokeDuringOriginalRead = true;
          respond({ type: 'result', id: message.id, value: { armed: true } });
        } else if (message.type === 'original-document-export-evidence') {
          respond({ type: 'result', id: message.id, value: await originalDocumentExportEvidence() });
        } else if (message.type === 'prepare-reviewed-return') {
          assert.ok(!backgroundScan, 'Another native document scan is running.');
          respond({ type: 'result', id: message.id, value: await prepareReviewedReturn(message.selection, message.correction) });
        } else if (message.type === 'reviewed-return-request') {
          respond({ type: 'result', id: message.id, value: await reviewedReturnRequest(message.audience, message.method, message.input, message.browserCookie) });
        } else if (message.type === 'prepare-practice-filing-correction') {
          respond({ type: 'result', id: message.id, value: await preparePracticeFilingCorrection(message.replacement) });
        } else if (message.type === 'register-practice-filing-artifacts') {
          respond({ type: 'result', id: message.id, value: await registerPracticeFilingArtifacts(message.expected) });
        } else if (message.type === 'prepare-practice-signer') {
          respond({ type: 'result', id: message.id, value: await preparePracticeSigner(message.expected, message.audience) });
        } else if (message.type === 'capture-practice-signing-invitation') {
          respond({ type: 'result', id: message.id, value: await capturePracticeSigningInvitation(message.expected, message.signerGrantId) });
        } else if (message.type === 'practice-authorization') {
          respond({ type: 'result', id: message.id, value: await practiceAuthorization(message.operation, message.input, message.browserCookie) });
        } else if (message.type === 'reviewed-return-admission') {
          respond({ type: 'result', id: message.id, value: await reviewedReturnAdmission(message.audience, message.operation, message.input, message.browserCookie) });
        } else if (message.type === 'review-ready-browser-credentials') {
          const { email, password } = reviewedBrowserSignIn(message.audience);
          respond({ type: 'result', id: message.id, value: { email, password } });
        } else if (message.type === 'review-ready-browser-code') {
          respond({ type: 'result', id: message.id, value: { code: await reviewedBrowserSignIn(message.audience).getTotpCode() } });
        } else if (message.type === 'review-ready-auth-request') {
          respond({ type: 'result', id: message.id, value: await reviewReadyAuthRequest(message.request, message.audience) });
        } else if (message.type === 'review-ready-conversation-request') {
          respond({ type: 'result', id: message.id, value: await reviewReadyConversationRequest(message.request) });
        } else if (message.type === 'capture-review-ready-link') {
          assert.ok(reviewReadyMail && privateState.reviewedReturn);
          const value = await captureReviewReadyBrowserMail({ owner, database: runtime.database,
            readPublication: runtime.readReviewReadyPublicationInTransaction, policy: runtime.reviewedReturnPolicy,
            origin: runtime.caseRequestOrigin, fixtureDirectory: owner.options.host,
            caseId: privateState.caseId, userId: privateState.userId, expected: message.expected });
          respond({ type: 'result', id: message.id, value });
        } else if (message.type === 'capture-replacement-needed-link') {
          assert.ok(replacementNoticeOrigin);
          const origin = replacementNoticeOrigin;
          const value = await captureReplacementNeededBrowserMail({ owner, database: runtime.database,
            readPublication: runtime.readReplacementNeededLinkInTransaction, origin, fixtureDirectory: owner.options.host,
            policy: { origin, caseIds: [privateState.caseId], guided: runtime.nativeDocumentRuntime.guided, replacementReceipts: true },
            caseId: privateState.caseId, userId: privateState.userId, expected: message.expected });
          respond({ type: 'result', id: message.id, value });
        } else if (message.type === 'capture-filing-update-mail') {
          assert.ok(filingUpdateMail && privateState.reviewedReturn);
          const { captureFilingUpdateBrowserMail } = await import('./case-notification-runtime.mjs');
          const value = await captureFilingUpdateBrowserMail({ owner, database: runtime.database,
            origin: runtime.caseRequestOrigin, caseId: privateState.caseId, eventId: message.filingEventId,
            policy: runtime.reviewedReturnPolicy, readFilingUpdateLinkInTransaction: runtime.readFilingUpdateLinkInTransaction });
          respond({ type: 'result', id: message.id, value });
        } else if (message.type === 'revoke-staff-facts') {
          respond({ type: 'result', id: message.id, value: await revokeStaffFacts(message.kind, message.documentVersionId) });
        } else if (message.type === 'grant-staff-replacement-preview') {
          respond({ type: 'result', id: message.id, value: await grantStaffReplacementPreview(message.replacementRequestId) });
        } else if (message.type === 'staff-preparation') {
          const value = await staffPreparation(message.operation, message.input, message.audience, message.browserCookie);
          respond({ type: 'result', id: message.id, value });
        } else if (message.type === 'staff-intake-submission') {
          respond({ type: 'result', id: message.id, value: await staffIntakeSubmission(message.input) });
        } else if (message.type === 'staff-workspace') {
          const actor = originalExportActor(message.audience ?? 'staff');
          assert.ok(actor);
          const value = await staffWorkspace(message.operation, message.input, actor, message.browserCookie);
          respond({ type: 'result', id: message.id, value });
        } else if (message.type === 'session') {
          respond({ type: 'result', id: message.id, value: await handleSession(message.action, message.input) });
        } else if (message.type === 'versions') {
          respond({ type: 'result', id: message.id, value: await handleVersions(message.operation, message.input) });
        } else if (message.type === 'stop') {
          respond({ type: 'result', id: message.id, value: { stopped: true } });
          await stop();
        } else assert.fail('Unsupported local bridge command');
      } catch (error) {
        respond({ type: 'result', id: message.id, failed: true,
          error: { name: error.name, message: error.message, code: error.code } });
      }
    });
  });
  process.once('SIGTERM', () => { void stop(); });
  process.once('disconnect', () => { void stop(); });
}

if (process.argv[2] === '--guided-backend'
  && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runGuidedIntakeBackendChild();
}
