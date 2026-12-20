import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { access, mkdtemp, readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import process from 'node:process';
import test, { describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL, URLSearchParams } from 'node:url';
import { parseEnv, stripVTControlCharacters } from 'node:util';
import {
  applyIdentityReviewFixtureDraft, applyPracticeAuthorizationFixtureDraft, applyPracticeSigningRequestFixture,
  applyPracticeVerificationFixture, applyPracticeSignatureFixture, loadPracticeVerificationModule,
  createIdentityReviewFixture, createIdentityReviewRuntime, createSyntheticIdentityCustody,
  identityReviewReceiptSecret, identityReviewRuntimeRole, identityReviewTables,
  installIdentityReviewFixtureRole, issuePracticeSigningRequestBeforeSignIn, loadAuthenticateClient,
  loadIdentityReviewClientModules, loadPracticeSigningRequestModule, practiceSigningRequestCandidateDdl,
} from './identity-review-fixture.mjs';

const { AbortController, Headers, Request, Response, structuredClone } = globalThis;
const require = createRequire(new URL('../../package.json', import.meta.url));
const { Pool } = require('pg');
const { sql } = require('drizzle-orm');
const expectedViewer = person => ({ userId: person.userId, sessionId: person.sessionId });
const code = (expected, status) => error => error?.body?.code === expected && error.statusCode === status;
const denied = (work, expected = 'FORBIDDEN', status = 403) => assert.rejects(work, code(expected, status));

const identityPolicySection = 'Identity review policy';
const developmentFile = new URL('../../.env.development.local', import.meta.url);
const authenticateSandboxKey = 'JAMBO_AUTHENTICATE_SANDBOX_API_KEY';
const baselineSandboxAddress = {
  houseNumber: '100', streetName: 'Example Avenue', city: 'Sacramento', state: 'CA', zipCode: '95814',
};
const sandboxAddressVariants = [
  ['Simulated current address', baselineSandboxAddress],
  ['Simulated former address', { ...baselineSandboxAddress, houseNumber: '240', streetName: 'Sample Street' }],
  ['Unrelated address input', {
    houseNumber: '900', streetName: 'Fictional Control Road', city: 'Boston', state: 'MA', zipCode: '02108',
  }],
];

async function readAuthenticateSandboxKey() {
  if (process.env.CI || process.env.NODE_ENV === 'production') {
    throw new Error('Run the Authenticate sandbox check in a local development shell.');
  }
  const contents = await readFile(developmentFile, 'utf8').catch(error => {
    if (error?.code === 'ENOENT') return '';
    throw new Error('Could not read local sandbox settings.', { cause: error });
  });
  const key = parseEnv(contents)[authenticateSandboxKey];
  if (key?.trim()) return key;
  throw new Error(`Set ${authenticateSandboxKey} in apps/web/.env.development.local to run the sandbox check.`);
}

async function createAuthenticateSandboxUser(client, address) {
  // Vendor's published successful sandbox user. The address and email are fictional test inputs.
  const { data: { userAccessCode } } = await client.createUser({
    firstName: 'John', middleName: 'Kelly', lastName: 'Jackson', dateOfBirth: '1970-01-01', ssn: '123456789',
    email: 'john.kelly.jackson@example.com', ...address,
  });
  await client.submitConsent(userAccessCode, {
    fullName: 'John Kelly Jackson', isBackgroundDisclosureAccepted: true,
    GLBPurposeAndDPPAPurpose: true, FCRAPurpose: true,
  });
  return userAccessCode;
}

async function readAuthenticateSandboxAddress(client, userAccessCode) {
  const { data } = await client.runRiskScore(userAccessCode);
  return { ...data, address: data.address ?? null };
}

async function compareAuthenticateSandboxAddresses(createClient, apiKey, check, request) {
  const client = createClient({ environment: 'sandbox', apiKey }, request);
  const userAccessCodes = new Set();
  for (const [label, address] of sandboxAddressVariants) {
    await check(label, async () => {
      const userAccessCode = await createAuthenticateSandboxUser(client, address);
      assert.ok(!userAccessCodes.has(userAccessCode), 'Expected a separate sandbox user record for each address.');
      userAccessCodes.add(userAccessCode);
      return readAuthenticateSandboxAddress(client, userAccessCode);
    });
  }
}

async function rehearseAuthenticateSandbox(createClient, apiKey, check, request) {
  const client = createClient({ environment: 'sandbox', apiKey }, request);
  const userAccessCode = await createAuthenticateSandboxUser(client, baselineSandboxAddress);

  await check('Address association', () => readAuthenticateSandboxAddress(client, userAccessCode));
  await check('SSN comparison', async () => {
    const { data } = await client.checkSsn(userAccessCode);
    assert.equal(data.isSSNValid, true, 'The vendor lists this fictional SSN as a match.');
    return data;
  });
  await check('Identity quiz', async () => {
    const { data: { data: quiz } } = await client.getQuiz(userAccessCode);
    const questions = quiz.IDMKBAResponse.KBAQuestion;
    assert.equal(questions.length, 5, 'The vendor documents five questions for this sandbox test.');
    const answers = questions.map(question => ({ questionId: question.QuestionId, answerId: question.Options[0].id }));
    const { data } = await client.submitQuiz(userAccessCode, { sessionId: quiz.IDMSessionId, answers });
    assert.equal(data.success, true, 'The vendor says the first displayed option passes each sandbox question.');
    assert.equal(data.correct_answers, questions.length);
    assert.equal(data.total_questions, questions.length);
    return data;
  });
}

const localJointBrowser = process.env.JAMBO_TEST_SECTION === 'joint-practice'
  && process.env.JAMBO_JOINT_BROWSER === 'local';
const filingDetailsApp = process.env.JAMBO_TEST_SECTION === 'filing-details';
const fullJointBrowser = filingDetailsApp || (process.env.JAMBO_TEST_SECTION === 'joint-practice'
  && process.env.JAMBO_JOINT_BROWSER === 'app');
const practiceNames = ['Alex Example', 'Sam Example'];

async function practicePdf({ record, copies }, member, query) {
  assert.equal(query.get('practice'), '1');
  const selection = { taxFilingCaseId: query.get('taxFilingCaseId'), returnVersionId: query.get('returnVersionId'),
    reviewRevision: Number(query.get('reviewRevision')) };
  return record.service.withOwnPracticeAuthorizationArtifact(member.actor.headers, selection, async (transaction, expected, viewer) => {
    const artifact = [expected.returnCopy, expected.form8879].find(item => item.artifactVersionId === query.get('artifactVersionId'));
    assert.ok(artifact);
    const bytes = copies.get(artifact.artifactVersionId);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256);
    await record.quiz.opened(transaction, viewer, expected, artifact.artifactVersionId);
    return bytes;
  }, true);
}

// The primary taxpayer owns the ordinary case summary. The other spouse
// receives only the practice invitation, never the owner's Dashboard data.
function dashboardInput(record, entry, index, locale) {
  const { taxFilingCaseId, returnVersionId, reviewRevision, expectedViewer: viewer } = entry;
  const path = '/' + locale + '/dashboard';
  const props = { viewer, locale };
  if (index) return { path: path + '?' + new URLSearchParams({ practiceReturn: taxFilingCaseId, returnVersionId, reviewRevision }), props };
  const { approval, version } = record.control.current.snapshot;
  const approvedAt = approval.recordedAt;
  props.reviewedCase = { review: { taxFilingCaseId, returnVersionId, reviewRevision, phase: 'approved',
    caseRevision: 1, taxYear: version.taxYear, allowedActions: [],
    published: { approvedAt, results: version.results, returnCopy: version.returnCopy, agreedPreparationFeeCents: null } },
    submission: { sentAt: new Date(Date.parse(approvedAt) - 86400000).toISOString() }, receivedFileCount: 2 };
  return { path, props };
}

// Local walkthrough only. No provider, externally reachable listener, auth
// cookie or selectable user. Each ephemeral listener owns one seeded session.
async function walkJointDashboard(t, { record, entries, endpoint, post, copies }, bundle, css) {
  assert.ok(!process.env.CI && process.env.NODE_ENV !== 'production');
  const { createServer } = await import('node:http');
  const { execFileSync } = await import('node:child_process');
  const { returnCopy, form8879 } = record.control.current.snapshot.version;
  const expectedCopies = [returnCopy, form8879].map(copy => copy.artifactVersionId);
  const servers = [], reopened = new Set();
  const { promise, resolve, reject } = Promise.withResolvers();
  const deadline = setTimeout(() => reject(new Error('The two local practice receipts were not reopened.')), 12 * 60_000);
  try {
    for (const [index, member] of record.members.entries()) {
      const { path, props } = dashboardInput(record, entries[index], index, 'en');
      const opened = new Set();
      let origin, passed = false, receiptId;
      const server = createServer(async (req, res) => {
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Referrer-Policy', 'same-origin');
        res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
        const refuse = () => res.writeHead(403).end();
        try {
          if ('http://' + req.headers.host !== origin || !req.url.startsWith('/') || req.url.startsWith('//')) return refuse();
          if (req.method === 'GET' && req.url === path) {
            await record.service.readOwnPracticeAuthorizationEntry(member.actor.headers, entries[index]);
            const name = practiceNames[index];
            return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
              <html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
              <title>${name} · Dashboard · Jambo Finance</title><style>${css}
              body{--font-jambo-finance-sans:Arial;padding:16px;max-width:52rem;margin:auto}</style>
              <header>${name} · Jambo Finance</header><main></main><script src="/dashboard.js"></script></html>`);
          }
          if (req.headers['sec-fetch-site'] !== 'same-origin' || req.headers.referer !== origin + path) return refuse();
          if (req.method === 'GET' && req.url === '/dashboard.js') {
            return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(
              'window.practice=' + JSON.stringify(props) + ';\n' + bundle);
          }
          if (req.method === 'GET' && req.url.startsWith('/api/tax-filing-cases/reviewed-return?')) {
            const query = new URL(req.url, origin).searchParams;
            const practice = query.has('practice');
            if (!practice) {
              const entry = entries[index];
              if (index || query.get('taxFilingCaseId') !== entry.taxFilingCaseId || query.get('returnVersionId') !== entry.returnVersionId
                || query.get('reviewRevision') !== String(entry.reviewRevision)
                || query.get('artifactVersionId') !== returnCopy.artifactVersionId) return refuse();
              await record.service.readOwnPracticeAuthorizationEntry(member.actor.headers, entry);
            }
            const bytes = practice ? await practicePdf({ record, copies }, member, query) : copies.get(returnCopy.artifactVersionId);
            // Avoid depending on a PDF plugin. Render only our own
            // one-page, hash-checked fixture bytes without touching disk.
            const preview = execFileSync('pdftoppm', ['-singlefile', '-scale-to', '1150', '-png', '-'],
              { input: bytes, timeout: 5000 });
            assert.equal(preview.toString('ascii', 1, 4), 'PNG');
            if (practice) opened.add(query.get('artifactVersionId'));
            return res.writeHead(200, { 'Content-Type': 'image/png' }).end(preview);
          }
          if (req.method !== 'POST' || req.url !== endpoint || req.headers.origin !== origin
            || req.headers['content-type'] !== 'application/json') return refuse();
          const chunks = [];
          let length = 0;
          for await (const chunk of req) {
            length += chunk.length;
            if (length > 8192) return refuse();
            chunks.push(chunk);
          }
          const envelope = JSON.parse(Buffer.concat(chunks).toString());
          const response = await post(member, envelope);
          const body = await response.text();
          assert.equal(response.status, 200);
          const { data } = JSON.parse(body);
          if (envelope.operation === 'review') {
            assert.ok(expectedCopies.every(id => opened.has(id)));
            assert.equal(data.verification.step, 'question');
          } else if (envelope.operation === 'verify') {
            passed = data.verification.step === 'passed';
          } else if (envelope.operation === 'confirm') {
            assert.ok(passed);
            assert.equal(data.receipt.expected.taxpayerSubjectId, member.subjectId);
            receiptId = data.receipt.id;
          } else if (receiptId && data.currentReceipt?.id === receiptId) {
            reopened.add(receiptId);
            if (reopened.size === 2) res.once('finish', resolve);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
        } catch (error) {
          res.writeHead(500).end();
          reject(error);
        }
      });
      servers.push(server);
      await new Promise((ready, fail) => server.once('error', fail).listen(0, '127.0.0.1', ready));
      origin = 'http://127.0.0.1:' + server.address().port;
      process.stdout.write(`Fictional spouse ${index + 1}  ${origin}${path}\n`);
    }
    await promise;
    t.diagnostic('Both Dashboard sessions opened both exact practice PDFs, passed and reopened separate saved receipts.');
  } finally {
    clearTimeout(deadline);
    await Promise.all(servers.map(server => new Promise(done => {
      server.close(done);
      server.closeAllConnections();
    })));
  }
}

// Both browser modes use the same native practice handler and guarded PDFs.
async function showJointVerification(t, { record, entries, endpoint, post, wrongCity, copies }) {
  const app = fileURLToPath(new URL('../../', import.meta.url));
  const kit = createRequire(await realpath(app + 'node_modules/drizzle-kit/bin.cjs'));
  const { outputFiles } = await kit('esbuild').build({
    absWorkingDir: app, bundle: true, write: false, platform: 'browser', jsx: 'automatic', outdir: 'preview',
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: app, loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { Suspense } from 'react';
      import { ClientDashboard } from './src/features/client-dashboard/dashboard';
      import { projectDashboardReviewedCase } from './src/features/client-dashboard/case-view-contract';
      const { viewer, locale, reviewedCase } = window.practice;
      const session = {signInId: null, serverNow: new Date().toISOString()};
      const record = reviewedCase && projectDashboardReviewedCase(reviewedCase, {practiceAuthorizationEnabled:true});
      const state = {phase:'active',profile:{viewer,session},caseView:record ? {viewer,session,record} : null};
      const summary = {viewerUserId:viewer.userId,phase:'summary',drafts:[],busy:false};
      const reload = () => location.reload();
      window.account = {locale,state,controller:{refresh:reload,refreshAccess:reload,getSnapshot:()=>state,
        takeDashboardIntakeReturn:()=>null,intake:{subscribe:()=>()=>{},getSnapshot:()=>summary,getServerSnapshot:()=>summary}}};
      createRoot(document.querySelector('main')).render(<Suspense><ClientDashboard /></Suspense>);
    ` },
    plugins: [{ name: 'practice-account-shell', setup(builder) {
      const shell = {
        '@/localization/navigation': 'export const Link="a", useRouter=()=>({});',
        'next/navigation': 'export const useSearchParams=()=>new URLSearchParams(location.search);',
        'next/dynamic': 'import {lazy} from "react"; export default load=>lazy(()=>load().then(component=>({default:component})));',
        'next/image': 'export const getImageProps=props=>({props});',
        '../client-account/context': 'export const useClientAccount=()=>window.account;',
      };
      builder.onResolve({ filter: /.*/ }, ({ path }) => Object.hasOwn(shell, path) ? { namespace: 'local', path } : undefined);
      builder.onLoad({ filter: /.*/, namespace: 'local' }, ({ path }) => ({ contents: shell[path], resolveDir: app }));
    } }],
  });
  const bundle = outputFiles.find(file => file.path.endsWith('.js')).text;
  const from = app + 'src/app/globals.css';
  const styles = await require('postcss')([require('@tailwindcss/postcss')({ base: app })])
    .process(await readFile(from, 'utf8'), { from });
  const css = styles.css + outputFiles.find(file => file.path.endsWith('.css')).text;
  if (localJointBrowser) return walkJointDashboard(t, { record, entries, endpoint, post, copies }, bundle, css);
  const { Browser } = await import('../../../../docs/skills/taste/skills/taste-skill/scripts/lib/cdp.mjs');
  const output = await mkdtemp(fileURLToPath(new URL('../../../../docs/output/.tmp/joint-8879-', import.meta.url)));
  const browser = await Browser.launch({ extraArgs: ['--disable-background-networking'] });
  t.after(() => browser.close());
  t.diagnostic('Fictional practice screens in ' + output);
  const origin = 'https://joint-practice.example.test';
  const samples = [];
  const pairs = [];
  for (const [index, member] of record.members.entries()) {
    const locale = index ? 'sw' : 'en';
    const { path, props } = dashboardInput(record, entries[index], index, locale);
    const html = `<!doctype html><html lang="${locale}"><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}
      body{--font-jambo-finance-sans:Arial;padding:16px}</style><header>${practiceNames[index]} · Jambo Finance</header><main></main>
      <script>window.practice=${JSON.stringify(props)}</script><script src="/panel.js"></script></html>`;
    const page = await browser.newPage({ width: 390, height: 844, mobile: true });
    let last, error;
    await page.send('Fetch.enable');
    const stop = browser.on(page.sessionId, 'Fetch.requestPaused', async ({ requestId, request: incoming }) => {
      try {
        let body, contentType;
        if (incoming.url === origin + path) {
          body = html;
          contentType = 'text/html';
        } else if (incoming.url === origin + '/panel.js') {
          body = bundle;
          contentType = 'text/javascript';
        } else if (incoming.url.startsWith(origin + '/api/tax-filing-cases/reviewed-return?') && incoming.method === 'GET') {
          const query = new URL(incoming.url).searchParams;
          body = await practicePdf({ record, copies }, member, query);
          contentType = 'application/pdf';
        } else if (incoming.url === origin + endpoint && incoming.method === 'POST') {
          const response = await post(member, JSON.parse(incoming.postData));
          assert.equal(response.status, 200);
          body = await response.text();
          const { data } = JSON.parse(body);
          last = data.status ?? data;
          contentType = 'application/json';
        } else {
          await page.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
          return;
        }
        await page.send('Fetch.fulfillRequest', { requestId, responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: contentType + '; charset=utf-8' }], body: Buffer.from(body).toString('base64') });
      } catch (cause) {
        error = cause;
        await page.send('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(() => {});
      }
    });
    async function waitForScreen(step, failures = 0) {
      for (let poll = 0; poll < 200; poll++) {
        if (error) throw error;
        assert.deepEqual(page.consoleErrors, []);
        const ready = await page.eval(selector => Boolean(globalThis.document.querySelector('[aria-busy="false"] ' + selector)), {
          review: 'a[href*="practice=1"]',
          question: '[role="group"] button:enabled', passed: 'input[type=checkbox]', recorded: 'time',
        }[step]);
        if (ready && (step === 'recorded' ? last?.currentReceipt : last?.verification?.step === step)
          && (step !== 'question' || last.verification.failures === failures)) return;
        await delay(25);
      }
      assert.fail('Expected the practice screen to reach ' + step);
    }
    async function capture(name) {
      assert.equal(await page.eval(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
      await page.eval(async () => {
        await new globalThis.Promise(resolve => globalThis.requestAnimationFrame(resolve));
        await globalThis.Promise.all(globalThis.document.getAnimations().map(animation => animation.finished));
      });
      await page.screenshot({ path: output + '/' + locale + '-' + name + '.png', format: 'png', fullPage: true });
    }
    await page.send('Page.navigate', { url: origin + path });
    if (!index) {
      for (let poll = 0; poll < 150; poll++) {
        if (await page.eval(() => !!globalThis.document.querySelector('.dashboard-practice-authorization summary'))) break;
        await delay(25);
      }
      assert.deepEqual(page.consoleErrors, []);
      await capture('dashboard');
      await page.eval(() => globalThis.document.querySelector('.dashboard-practice-authorization summary').click());
    }
    await waitForScreen('review');
    await capture('review');
    const hashes = [];
    for (const position of [0, 1]) {
      assert.equal(await page.eval(() => globalThis.document.querySelector('[data-practice-authorization] [role="group"], [data-practice-authorization] form') === null), true);
      hashes.push(await page.eval(async n => {
        const link = globalThis.document.querySelectorAll('a[href*="practice=1"]')[n];
        const response = await globalThis.fetch(link.href);
        const hash = await globalThis.crypto.subtle.digest('SHA-256', await response.arrayBuffer());
        return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
      }, position));
      last = undefined;
      await page.eval(() => globalThis.document.querySelector('[data-practice-authorization] > .identity-actions:last-child button').click());
      await waitForScreen('review');
      assert.equal(last.verification.returnOpened, true);
      assert.equal(last.verification.formOpened, position === 1);
    }
    assert.deepEqual(hashes, [last.expected.returnCopy.sha256, last.expected.form8879.sha256]);
    pairs.push(hashes);
    await capture('both-open');
    await page.eval(() => globalThis.document.querySelector('[data-practice-authorization] .identity-actions + .identity-actions button').click());
    await waitForScreen('question');
    await capture('question');
    const answer = city => page.eval(value =>
      Array.from(globalThis.document.querySelectorAll('[role="group"] button')).find(button => button.textContent === value).click(), city);
    if (index) {
      await answer(wrongCity(last.verification.city));
      await waitForScreen('question', 1);
      await capture('retry');
      last = undefined;
      await page.eval(() => globalThis.document.querySelector('section > .identity-actions:last-child button').click());
      await waitForScreen('question', 1);
    }
    const started = Date.now();
    await answer(last.verification.city);
    await waitForScreen('passed');
    samples.push({ locale, verificationMs: Date.now() - started });
    assert.equal(await page.eval(() => globalThis.document.querySelector('form button').disabled), true);
    await page.eval(() => globalThis.document.querySelector('input[type=checkbox]').click());
    assert.equal(await page.eval(() => globalThis.document.querySelector('form button').disabled), false);
    await capture('passed');
    const saving = Date.now();
    await page.eval(() => globalThis.document.querySelector('form button').click());
    await waitForScreen('recorded');
    samples.at(-1).saveMs = Date.now() - saving;
    await capture('saved');
    assert.equal(last.currentReceipt.signature, 'not-created');
    assert.equal(last.currentReceipt.expected.taxpayerSubjectId, member.subjectId);
    stop();
    await page.close();
  }
  assert.deepEqual(pairs[0], pairs[1]);
  t.diagnostic('Each screen fetched the same fictional return and unsigned form through its own signer permission.');
  t.diagnostic('Local panel timings, including screen polling ' + JSON.stringify(samples));
}

const practiceMarkers = ['A'.repeat(24), 'B'.repeat(24), 'C'.repeat(24), 'D'.repeat(36), 'E'.repeat(64)];
const practiceDigest = bytes => createHash('sha256').update(bytes).digest('hex');

async function preparePracticeTemplates(root, pair, example) {
  const { fixturePdfFromStream } = await import('./tax-filing-case-intake-fixture.mjs');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const folder = join(root, 'practice-signing');
  await mkdir(folder, { mode: 0o700 });
  const [primary, spouse, ero, copy, digest] = practiceMarkers;
  const { expected, recordValues } = example;
  const dollars = cents => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  const ink = '0.17 0.12 0.24', plum = '0.30 0.04 0.49', muted = '0.34 0.30 0.41';
  const text = (x, y, line, size = 12, color = ink, strong = false) => {
    assert.match(line, /^[ -~]+$/);
    const weight = strong ? `${color} RG ${(size * 0.029).toFixed(2)} w 2 Tr` : '0 Tr';
    return `q ${color} rg BT /F1 ${size} Tf ${weight} ${x} ${y} Td (${line.replace(/[\\()]/g, '\\$&')}) Tj ET Q`;
  };
  const rule = y => `0.84 0.82 0.88 RG 0.7 w 44 ${y} m 568 ${y} l S`;
  const heading = (y, part, label) => [text(44, y, part, 11, plum, true), text(112, y, label, 15, ink, true)];
  const money = (y, label, cents, highlight = false) => {
    const value = dollars(cents), size = highlight ? 17 : 12;
    // In the fixture's Helvetica font, commas and periods are half the width of a digit.
    const width = size * 0.556 * (value.length - (value.match(/[.,]/g)?.length ?? 0) / 2);
    const color = highlight ? plum : ink;
    return [text(60, y, label, highlight ? 14 : 12, color, highlight),
      text((552 - width).toFixed(2), y, value, size, color, highlight)];
  };
  const person = (y, role, name, date) => [text(44, y, role, 11, muted), text(183, y, name, 12, ink, true), text(378, y, date, 11)];
  async function template(audit) {
    const stream = [
      '0.30 0.04 0.49 rg 44 748 22 5 re f', text(74, 745, 'Jambo Finance', 14, plum, true),
      text(471, 745, 'PRACTICE ONLY', 11, plum, true),
      text(44, 692, audit ? 'Form 8879 practice history' : 'Form 8879 practice copy', 27, ink, true),
      text(44, 665, '2026    /    Texas    /    Married filing jointly', 12, muted),
      text(44, 638, 'These actions are simulated. No legal signature or filing.', 11, muted), rule(618),
      ...(audit ? [
        text(44, 586, 'Source documents', 15, ink, true),
        text(44, 561, 'Package    ' + pair.preparedPackageId, 10, muted),
        ...[['Approved return', pair.returnCopy.sha256], ['Unsigned Form 8879', pair.form8879.sha256],
          ['Completed practice copy', digest]].flatMap(([label, value], i) => [
          text(44, 523 - 57 * i, label + '    /    SHA-256', 11, plum, true), text(44, 504 - 57 * i, value, 10),
        ]),
      ] : [
        ...heading(583, 'Part I', 'Federal return figures'),
        ...money(547, 'Adjusted gross income', expected.wagesAndAdjustedGrossIncomeCents),
        ...money(514, 'Total tax', expected.federalIncomeAndTotalTaxCents),
        ...money(481, 'Federal income tax withheld', expected.federalIncomeTaxWithholdingCents),
        '0.95 0.93 0.99 rg 44 418 524 44 re f',
        ...money(435, 'Refund', recordValues.results[0].amountCents, true), ...money(394, 'Amount owed', 0),
      ]),
      rule(365), ...heading(332, 'Part II', 'Taxpayer actions'), text(378, 332, 'Date and time in UTC', 11, muted),
      ...person(294, 'Primary taxpayer', 'Alex Example', primary), ...person(261, 'Spouse', 'Sam Example', spouse),
      rule(229), ...heading(196, 'Part III', 'Electronic return originator'),
      ...person(158, 'Filing officer', 'Taylor Example', ero),
      rule(105), text(44, 78, 'Practice copy    ' + copy, 10, muted),
      text(44, 53, 'For demonstration only. This is not an IRS form.', 10, muted), text(520, 53, '1 of 1', 10, muted),
    ].join('\n') + '\n';
    const bytes = fixturePdfFromStream(stream);
    for (const marker of practiceMarkers.slice(0, audit ? 5 : 4)) {
      assert.equal(stream.split(marker).length, 2);
    }
    await writeFile(join(folder, audit ? 'audit-template.pdf' : 'form-template.pdf'), bytes, { flag: 'wx', mode: 0o600 });
    return practiceDigest(bytes);
  }
  return { formTemplateSha256: await template(false), auditTemplateSha256: await template(true) };
}

// The ordinary saved case and local preparation pilot use different rule
// formats. Reuse the same reviewed facts, IDs and checked file in a new private
// database. Never rewrite the source receipt or create an ordinary approval.
async function prepareJointApp(fixture, origin, isolatedAppSecret, root, inspectPackage, signing = null) {
  const { createIntakeRuntime, fictionalFixturePdf } = await import('./tax-filing-case-intake-fixture.mjs');
  const { preparePracticeSignerForApprovedReturn } = await import('./identity-review-fixture.mjs');
  const { join } = await import('node:path');
  const report = JSON.parse(await readFile(new URL('../../../../docs/output/.tmp/account-browser/run-4ivty0/review.json', import.meta.url), 'utf8'));
  const makeRuntime = inspectPackage ? createIdentityReviewRuntime : createIntakeRuntime;
  const runtimeOptions = { fixtureOwnerPool: fixture.pool, nativeBrowserOrigin: origin, isolatedAppSecret };
  const enrollments = new Map();
  if (signing) {
    assert.ok(filingDetailsApp && !inspectPackage);
    // The saved case already enrolls its assigned Staff member. Retain that
    // one native enrollment in memory rather than replacing their factor.
    const { createRuntime } = await import('./runtime.mjs');
    const native = await createRuntime(fixture.runtimePool, runtimeOptions);
    runtimeOptions.currentRuntime = { ...native, async prepareBrowserSignIn(person) {
      const login = await native.prepareBrowserSignIn(person);
      enrollments.set(person.userId, login);
      return login;
    } };
  }
  const runtime = await makeRuntime(fixture.runtimePool, {
    ...runtimeOptions, questions: true,
    realDocumentConfiguration: { freshCustomer: true, ordinaryStaffHandoff: true,
      savedStaffReceipt: true, caseIds: [], savedStaffPreviewDirectory: join(fixture.directory, 'restored-staff-w2') },
  });
  const ruleId = randomUUID(), mappingId = randomUUID(), people = [];
  const records = filingDetailsApp && !inspectPackage ? [] : null;
  try {
    const { service, staff, pair, example, taxFilingCaseId, submissionId, versionId } =
      await runtime.ordinaryProof.restoreSavedStaffReceipt(report, {
        root,
        ...(signing?.multipageReview && { multipageReview: true }),
        async enroll(primary, spouse) {
          for (const [index, person] of [primary, spouse].entries()) {
            const email = 'codex+user' + (index + 1) + '@placeq.com';
            await fixture.pool.query('UPDATE "user" SET name=$2,email=$3 WHERE id=$1', [person.userId, practiceNames[index], email]);
            people.push(await runtime.prepareBrowserSignIn(person));
          }
        },
        async selectLocal(tx, versions, selection) {
          await tx.execute(sql`INSERT INTO tax_filing_case_intake_rule_version
            (id,key,version,tax_year,questionnaire_version,checklist_version,states,filing_statuses,definition,review_status,review_reference)
            VALUES(${ruleId},'mock:joint-return',1,2026,3,'guided-local-v3','["TX"]','["marriedFilingJointly"]',
              ${JSON.stringify(selection.rule.definition)}::jsonb,'local-rehearsal','mock:joint-return')`);
          await tx.execute(sql`INSERT INTO tax_filing_case_taxslayer_mapping_version
            (id,key,version,rule_set_version_id,provider_product,provider_version,office_profile,definition,review_status,review_reference)
            VALUES(${mappingId},'mock:joint-proweb',1,${ruleId},'proweb',NULL,'mock:joint',
              '{"schemaVersion":1,"fields":[{"questionId":"filingStatus","targetFieldId":"mock.filing_status"}]}',
              'local-rehearsal','mock:joint-mapping')`);
          return versions.saveIntakeRuleSelection(tx, { ...selection, rule: await versions.readSelectedIntakeRule(tx, ruleId),
            mapping: await versions.readSelectedTaxSlayerMapping(tx, mappingId) });
        },
      });
    const policy = { practiceCases: [{ taxFilingCaseId, requiredStateCodes: [] }] };
    const viewer = { taxFilingCaseId, expectedViewerUserId: staff.userId, expectedViewerSessionId: staff.sessionId };
    const pick = ({ artifactId, artifactVersionId }) => ({ artifactId, artifactVersionId });
    for (const action of ['record', 'submit-review', 'approve']) {
      const current = await service.readStaffReviewedReturn(staff.headers, viewer, policy);
      await service.recordStaffReviewedReturn(staff.headers, { ...viewer, action, requestId: randomUUID(),
        expectedCaseRevision: current.caseRevision, expectedReviewRevision: current.record?.reviewRevision ?? 0,
        expectedReturnVersionId: current.record?.version.returnVersionId ?? null, ...(action === 'record' && {
          sourceSubmissionId: submissionId, results: example.recordValues.results, agreedPreparationFeeCents: null,
          returnCopy: pick(pair.returnCopy), form8879: pick(pair.form8879),
        }) }, policy);
    }
    const { record } = await service.readStaffReviewedReturn(staff.headers, viewer, policy);
    assert.equal(record.phase, 'approved');
    if (signing?.multipageReview) assert.equal(record.version.agreedPreparationFeeCents, null,
      'This signing sample has no agreed fee. Keep it separate from the accepted quote.');
    assert.equal(record.version.source.sourceSubmissionId, submissionId);
    assert.deepEqual(record.version.source.sourceDocumentVersionIds, [versionId]);
    assert.deepEqual(record.version.returnCopy, pair.returnCopy);
    assert.deepEqual(record.version.form8879, pair.form8879);
    const expected = { returnVersionId: record.version.returnVersionId, reviewRevision: record.reviewRevision };
    let signingSetup;
    if (signing) {
      await applyPracticeSignatureFixture(fixture.pool, fixture.runtimePool.options.user);
      const staffLogin = enrollments.get(staff.userId);
      assert.ok(staffLogin && staffLogin.person.sessionId === staff.sessionId && !people.includes(staffLogin));
      const email = 'codex+staff@placeq.com';
      const updated = await fixture.pool.query(`UPDATE "user" SET name='Taylor Example',email=$2
        WHERE id=$1 AND EXISTS (SELECT 1 FROM staff_workspace_membership
          WHERE user_id=$1 AND role='staff' AND state='active' AND revision=1)`, [staff.userId, email]);
      assert.equal(updated.rowCount, 1);
      const config = { taxFilingCaseId, ...expected, approvalEventId: record.approval.eventId,
        preparedPackageId: pair.preparedPackageId, primaryUserId: people[0].person.userId,
        spouseUserId: people[1].person.userId, eroUserId: staff.userId, eroMembershipRevision: 1,
        ...await preparePracticeTemplates(root, pair, example) };
      signingSetup = { config, ero: { ...staffLogin, email }, submissionId, pair };
    }
    for (const [index, member] of people.entries()) {
      const binding = await runtime.resolveCurrentSession(member.person.headers);
      assert.equal(binding.userId, member.person.userId);
      assert.equal(binding.sessionId, member.person.sessionId);
      if (records) {
        // The grant must bind the input revision from the start. The ordinary
        // saved receipt contains no adult ID or private filing details.
        await fixture.pool.query(`INSERT INTO identity_review_subject
          (tax_filing_case_id,taxpayer_user_id,created_by_user_id,current_input_revision)
          VALUES($1,$2,$2,1)`, [taxFilingCaseId, binding.userId]);
      }
      member.grant = await preparePracticeSignerForApprovedReturn({ ownerPool: fixture.pool,
        readApprovedReturnInTransaction: service.readApprovedReturnInTransaction, policy, native: runtime,
        viewer: binding, expected, taxFilingCaseId, ...(index && { spouse: { primaryUserId: people[0].person.userId } }) });
      if (records) {
        const { taxpayerSubjectId, signerGrantId } = member.grant;
        const idPdf = fictionalFixturePdf(['DEMO ONLY - FICTIONAL ID SAMPLE', 'Sample ID ' + randomUUID()]).toString('base64');
        assert.ok(idPdf.length <= 4096);
        records.push({ sample: index === 0 ? 'primary' : 'spouse', idPdf,
          source: practiceAdultSource({ taxFilingCaseId, taxYear: record.taxYear, taxpayerSubjectId }, binding.userId, signerGrantId),
          ...expected, approvalEventId: record.approval.eventId, formVersionId: pair.form8879.artifactVersionId });
      }
    }
    assert.notEqual(people[0].grant.taxpayerSubjectId, people[1].grant.taxpayerSubjectId);
    if (inspectPackage) {
      await inspectPackage({ runtime, service, policy, people, pair, record, selection: { taxFilingCaseId, ...expected } });
      return;
    }
    const selection = new URLSearchParams({ practiceReturn: taxFilingCaseId, ...expected });
    const before = new Set((await fixture.pool.query('SELECT id FROM session')).rows.map(row => row.id));
    // The verification events retain only a hash. Match it to the same
    // adult's retained sign-in reference even after the session is gone.
    const reviews = `FROM identity_practice_verification_event e JOIN session_reference r
      ON r.user_id=e.actor_user_id AND encode(sha256(convert_to(r.native_session_id,'UTF8')),'hex')=e.session_hash`;
    return { people, ruleId, mappingId, policy, taxFilingCaseId, selection, records, signingSetup,
      progressQuery: records
        ? `SELECT count(DISTINCT e.taxpayer_subject_id)::int AS completed, count(s.id)::int AS active
          ${reviews} JOIN session_reference related ON related.sign_in_id=r.sign_in_id AND related.user_id=r.user_id
          LEFT JOIN session s ON s.id=related.native_session_id WHERE e.kind='review-started'`
        : `SELECT count(*)::int AS completed, count(s.id)::int AS active
          FROM identity_practice_authorization a LEFT JOIN session s ON s.id=a.actor_session_id`,
      async verify() {
        const { rows } = await fixture.pool.query(records
          ? `SELECT e.*,r.native_session_id AS actor_session_id ${reviews} WHERE e.kind='review-started'
            ${signing ? 'AND EXISTS (SELECT 1 FROM identity_practice_signing_action a WHERE a.session_hash=e.session_hash)' : ''}`
          : 'SELECT * FROM identity_practice_authorization');
        assert.equal(rows.length, 2);
        assert.equal(new Set(rows.map(row => row.actor_session_id)).size, 2);
        for (const { person, grant } of people) {
          const row = rows.find(item => item.actor_user_id === person.userId);
          assert.ok(row && !before.has(row.actor_session_id), 'Each adult must use a fresh sign-in.');
          assert.equal(row.tax_filing_case_id, taxFilingCaseId);
          assert.equal(row.taxpayer_subject_id, grant.taxpayerSubjectId);
          assert.equal(row.signer_grant_id, grant.signerGrantId);
          if (records) {
            assert.equal(row.method, 'fictional-v1');
            assert.equal(row.identity_input_revision, 1);
            assert.equal(row.approval_event_id, record.approval.eventId);
            assert.equal(row.return_version_id, expected.returnVersionId);
            assert.equal(row.review_revision, expected.reviewRevision);
            assert.equal(row.return_copy_version_id, pair.returnCopy.artifactVersionId);
            assert.equal(row.form_version_id, pair.form8879.artifactVersionId);
            await access(join(root, 'filing-details', row.id));
            continue;
          }
          assert.equal(row.expected.approvalEventId, record.approval.eventId);
          assert.equal(row.expected.returnVersionId, expected.returnVersionId);
          assert.equal(row.expected.reviewRevision, expected.reviewRevision);
          assert.deepEqual(row.expected.returnCopy, pair.returnCopy);
          assert.deepEqual(row.expected.form8879, pair.form8879);
          assert.deepEqual([row.kind, row.identity_proofing, row.signature], ['practice-only', 'not-performed', 'not-created']);
        }
        if (records) {
          assert.equal((await fixture.pool.query('SELECT count(*) FROM identity_practice_authorization')).rows[0].count, '0');
          if (!signing) assert.equal((await fixture.pool.query('SELECT count(*) FROM identity_practice_verification_event WHERE attempt_id IS NOT NULL')).rows[0].count, '0');
        }
        const source = await fixture.pool.query('SELECT id,revision FROM tax_filing_case_guided_intake_handoff');
        assert.deepEqual(source.rows, [{ id: submissionId, revision: 9 }]);
        assert.equal((await fixture.pool.query('SELECT count(*) FROM tax_filing_case_filing_practice_event')).rows[0].count, '0');
      } };
  } finally { runtime.close(); }
}

// Reuse the saved joint filing fixture. Only this named check supplies a
// separate fictional packet. No signing, document writer or delivery route.
if (filingDetailsApp) test('Fictional completed Form 8879 requires the exact approval and separate signer evidence', async t => {
  const { createSubmissionIntakeFixture, fictionalFixturePdf } = await import('./tax-filing-case-intake-fixture.mjs');
  const { loadPracticeCopyReaders } = await import('./identity-review-fixture.mjs');
  const { mkdir } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { Readable } = await import('node:stream');
  const { isDeepStrictEqual } = await import('node:util');
  const fixture = await createSubmissionIntakeFixture({ documentSafety: true });
  t.after(async () => {
    await fixture.close();
    await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
    t.diagnostic('Temporary joint records, private files and socket database removed.');
  });
  const root = join(fixture.directory, 'native-private-documents');
  await mkdir(root, { mode: 0o700 });
  // Local Auth needs an origin, but this check opens no HTTP listener.
  await prepareJointApp(fixture, 'http://localhost:48879', randomBytes(48).toString('base64url'), root, async ({
    runtime, service, policy, people, pair, record, selection,
  }) => {
    const { createPracticeReviewedReturnReader, createReviewedReturnS3Custody, reviewedReturnStoreId } =
      await loadPracticeCopyReaders(service);
    const guard = runtime.createPracticeAuthorizationService(createPracticeReviewedReturnReader(policy));
    const admit = person => guard.withOwnPracticeAuthorizationArtifact(person.headers, selection,
      async (_tx, expected, viewer) => ({ expected, viewer }));
    const [primary, spouse] = people;
    const adults = [];
    for (const { person, grant } of people) {
      const { expected, viewer } = await admit(person);
      assert.ok(isDeepStrictEqual(viewer, expectedViewer(person)));
      assert.equal(expected.taxpayerSubjectId, grant.taxpayerSubjectId);
      assert.equal(expected.signerGrantId, grant.signerGrantId);
      assert.equal(expected.approvalEventId, record.approval.eventId);
      assert.deepEqual(expected.source, record.version.source);
      assert.deepEqual(expected.returnCopy, pair.returnCopy);
      assert.deepEqual(expected.form8879, pair.form8879);
      adults.push({ expected, viewer });
    }
    // A separate test issuer supplies two independent action references and a
    // final ERO event. The practice guard above supplies scope only.
    const hash = bytes => createHash('sha256').update(bytes).digest('hex');
    assert.ok(pair.preparedPackageId && adults[0].viewer.userId !== adults[1].viewer.userId);
    const audit = { preparedPackageId: pair.preparedPackageId, actions: adults.map(({ expected, viewer }) => ({
      kind: 'fictional-part-II', expected, userId: viewer.userId, proofId: randomUUID(), actionId: randomUUID(),
    })), final: { kind: 'fictional-part-III', actorId: randomUUID(), actionId: randomUUID() } };
    const auditHash = hash(JSON.stringify(audit));
    const bytes = fictionalFixturePdf(['FICTIONAL COMPLETED FORM 8879 - NO SIGNATURES - NOT FOR FILING',
      'Package ' + pair.preparedPackageId, 'Unsigned form ' + pair.form8879.sha256, 'Audit ' + auditHash]);
    const storage = { region: 'us-east-2', bucket: 'fictional-joint-reviewed-return', expectedBucketOwner: '123456789012',
      kmsKeyArn: 'arn:aws:kms:us-east-2:123456789012:key/' + randomUUID() };
    const artifactVersionId = randomUUID();
    const storageLocator = { provider: 's3-reviewed-return', storeId: reviewedReturnStoreId(storage),
      key: 'reviewed-return/' + artifactVersionId + '.pdf', versionId: randomUUID() };
    const completed = { artifactVersionId, storageLocator, contentType: 'application/pdf', sizeBytes: bytes.length,
      sha256: hash(bytes) };
    for (const original of [pair.returnCopy, pair.form8879]) {
      assert.notEqual(completed.artifactVersionId, original.artifactVersionId);
      assert.notEqual(completed.sha256, original.sha256);
    }
    // No cloud client, credentials or storage writes. Use the real version,
    // encryption metadata, length and content checks on the simulated response.
    let reads = 0, duringRead, stored = Buffer.from(bytes);
    const custody = createReviewedReturnS3Custody(storage, { async send({ input }) {
      reads++;
      assert.deepEqual(input, { Bucket: storage.bucket, ExpectedBucketOwner: storage.expectedBucketOwner,
        Key: storageLocator.key, VersionId: storageLocator.versionId });
      await duringRead?.();
      return { VersionId: storageLocator.versionId, ContentType: 'application/pdf', ContentLength: stored.length,
        Body: Readable.from([stored]), ServerSideEncryption: 'aws:kms', SSEKMSKeyId: storage.kmsKeyArn };
    } });
    // The trusted fixture pins the packet independently of the offered copy.
    // It is deliberately private to this check and never a product permission.
    const matches = (candidate, evidence) => isDeepStrictEqual(candidate, completed)
      && hash(JSON.stringify(evidence)) === auditHash;
    async function intake(candidate, evidence) {
      if (!matches(candidate, evidence)) return null;
      const inspected = await custody.readExact(candidate);
      inspected.fill(0);
      for (const [index, { person }] of people.entries()) {
        if (!isDeepStrictEqual(await admit(person), adults[index])) return null;
      }
      if (!matches(candidate, evidence)) return null;
      return structuredClone({ candidate, evidence });
    }
    const [one, two] = audit.actions;
    for (const actions of [[one], [one, one], [one, { ...two, proofId: one.proofId }],
      [one, { ...two, expected: { ...two.expected, approvalEventId: randomUUID() } }],
      [one, { kind: 'practice-only', signature: 'not-created', identityProofing: 'not-performed' }]]) {
      assert.equal(await intake(completed, { ...audit, actions }), null);
    }
    assert.equal(await intake(completed, { ...audit, final: null }), null);
    assert.equal(await intake(completed, { ...audit, preparedPackageId: randomUUID() }), null);
    assert.equal(await intake(pair.form8879, audit), null);
    assert.equal(reads, 0);
    const packet = await intake(completed, audit);
    assert.ok(packet);
    async function deliver(person, index) {
      const permitted = async () => isDeepStrictEqual(await admit(person), adults[index])
        && matches(packet.candidate, packet.evidence);
      if (!await permitted()) return null;
      const copy = await custody.readExact(packet.candidate);
      let released = false;
      try {
        released = await permitted();
        return released ? copy : null;
      } finally { if (!released) copy.fill(0); }
    }
    assert.equal(await deliver(primary.person, 1), null);
    assert.equal(reads, 1);
    for (const [index, { person }] of people.entries()) assert.ok((await deliver(person, index)).equals(bytes));
    stored[stored.length - 2] ^= 1;
    await assert.rejects(deliver(primary.person, 0), /Private return copy unavailable/);
    stored = bytes;
    duringRead = async () => {
      const result = await fixture.pool.query(`UPDATE identity_practice_signer_grant
        SET revoked_at=clock_timestamp(), revision=revision+1 WHERE id=$1 AND revoked_at IS NULL`, [spouse.grant.signerGrantId]);
      assert.equal(result.rowCount, 1);
    };
    await denied(() => deliver(spouse.person, 1), 'TAX_FILING_CASE_ACCESS_DENIED', 403);
    assert.equal(reads, 5);
    const { rows } = await fixture.pool.query(`SELECT
      (SELECT count(*)::int FROM tax_filing_case_reviewed_return_artifact) copies,
      (SELECT count(*)::int FROM identity_practice_authorization) receipts,
      (SELECT count(*)::int FROM tax_filing_case_filing_practice_event) filings`);
    assert.deepEqual(rows, [{ copies: 2, receipts: 0, filings: 0 }]);
    t.diagnostic('Both native accounts retrieved the same separate completed sample for the approved pair. Invalid evidence, crossed account, tampering and mid-read withdrawal refused.');
  });
});

// The operator uses the actual screens. Independent HTTP checks reuse only
// the enrolled fictional accounts, never a cookie from the operator's browser.
async function freshPracticeSession(origin, login) {
  const jar = new Map();
  const headers = new Headers({ origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' });
  async function request(path, body) {
    const response = await globalThis.fetch(origin + '/api/auth/' + path, { headers, redirect: 'error',
      ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    assert.equal(response.status, 200, 'A fresh native sign-in is required for the private retrieval check.');
    for (const value of response.headers.getSetCookie()) {
      const [pair] = value.split(';'), boundary = pair.indexOf('=');
      const name = pair.slice(0, boundary);
      if (boundary === pair.length - 1 || /max-age=0/i.test(value)) jar.delete(name);
      else jar.set(name, pair);
    }
    headers.set('cookie', [...jar.values()].join('; '));
    return response.json();
  }
  const challenge = await request('sign-in/email', { email: login.email, password: login.password });
  assert.ok(challenge.twoFactorRedirect === true);
  await request('two-factor/verify-totp', { code: await login.getTotpCode() });
  const { session } = await request('get-session');
  assert.ok(session?.id && session.userId === login.person.userId && session.id !== login.person.sessionId);
  return { headers, userId: session.userId, sessionId: session.id };
}

function practiceSigningChecks(setup, owner, origin) {
  const { config, ero } = setup.signingSetup;
  const { taxFilingCaseId, returnVersionId, reviewRevision } = config;
  const roles = { primary: setup.people[0], spouse: setup.people[1], ero };
  async function call(person, operation, extra = {}, status = 200, viewer = person, accept) {
    const headers = new Headers(person.headers);
    headers.set('origin', origin);
    headers.set('content-type', 'application/json');
    if (accept) headers.set('accept', accept);
    const entry = { taxFilingCaseId, returnVersionId, reviewRevision, expectedViewer: expectedViewer(viewer) };
    const response = await globalThis.fetch(origin + '/api/practice-signing', {
      method: 'POST', headers, redirect: 'error', body: JSON.stringify({ operation, entry, ...extra }),
    });
    assert.equal(response.status, status, 'Unexpected response to practice signing ' + operation);
    if (status !== 200) return response.body?.cancel();
    if (accept === 'application/json') {
      assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/);
      const cache = response.headers.get('cache-control') ?? '';
      assert.ok(cache.includes('private') && cache.includes('no-store'), 'Document pages must stay private and uncached.');
      return (await response.json()).data;
    }
    if (operation === 'read' || operation === 'sign') return (await response.json()).data;
    const preview = accept === 'image/png';
    assert.match(response.headers.get('content-type') ?? '', preview ? /^image\/png\b/ : /^application\/pdf\b/);
    const bytes = Buffer.from(await response.arrayBuffer());
    try {
      // Fetch decodes the response. A compressed or streamed transfer can
      // have a different Content-Length or no length header at all.
      if (preview) {
        assert.ok(bytes.length > 24 && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a');
        return;
      }
      assert.ok(bytes.length > 0 && bytes.subarray(0, 5).toString() === '%PDF-');
      return { size: bytes.length, hash: practiceDigest(bytes) };
    } finally { bytes.fill(0); }
  }
  async function beforeSigning() {
    const view = await call(ero.person, 'read');
    assert.ok(view.role === 'ero' && !view.canSign && !view.signed && !view.copyId && !view.actions.length);
    await call(ero.person, 'sign', { requestId: randomUUID(), bindingHash: view.bindingHash, accepted: true }, 409);
    await call(roles.primary.person, 'read', {}, 403, roles.spouse.person);
    assert.equal((await owner.query('SELECT count(*) FROM identity_practice_signing_action')).rows[0].count, '0');
  }
  async function afterRestart() {
    const { rows: [copy] } = await owner.query('SELECT * FROM identity_practice_completed_copy');
    const { rows } = await owner.query('SELECT role,request_id,binding_hash FROM identity_practice_signing_action');
    assert.ok(copy && rows.length === 3);
    for (const [role, login] of Object.entries(roles)) {
      const action = rows.find(item => item.role === role);
      // Preserve the normal 15/30-minute lock. If the enrollment is near
      // expiry, the independent reader signs in again with both factors.
      const { rows: [current] } = await owner.query(`SELECT p.locked_at IS NULL
        AND p.last_activity_at + $2 * interval '1 minute' > clock_timestamp() AS ready
        FROM session_reference r JOIN sign_in_policy p ON p.sign_in_id=r.sign_in_id
        JOIN session s ON s.id=r.native_session_id WHERE s.id=$1`, [login.person.sessionId, role === 'ero' ? 14 : 29]);
      const person = current?.ready ? login.person : await freshPracticeSession(origin, login);
      assert.ok(action && action.binding_hash === copy.binding_hash);
      const receipt = await call(person, 'sign', { accepted: true, requestId: action.request_id, bindingHash: action.binding_hash });
      assert.ok(receipt.signed && receipt.role === role && receipt.copyId === copy.id && receipt.actions.length === 3);
      await call(person, 'sign', { accepted: true, requestId: randomUUID(), bindingHash: action.binding_hash }, 409);
      for (const operation of ['pdf', 'audit']) {
        const { size, hash } = await call(person, operation, { copyId: copy.id });
        assert.equal(size, Number(copy[operation + '_size_bytes']));
        assert.ok(hash === copy[operation + '_sha256'], 'The protected file must match the original completed copy.');
      }
    }
  }
  async function prepareAction(person, role) {
    const view = await call(person, 'read');
    assert.ok(view.role === role && view.canSign && !view.signed);
    const saved = await call(person, 'sign', { requestId: randomUUID(), bindingHash: view.bindingHash, accepted: true });
    assert.ok(saved.signed && saved.role === role && Boolean(saved.copyId) === (role === 'ero'));
    if (role === 'ero') {
      for (const operation of ['pdf', 'audit']) {
        await call(roles.primary.person, operation, { copyId: saved.copyId }, 403, roles.spouse.person, 'image/png');
      }
    }
  }
  async function readPage(person, operation, request, count, marker) {
    const data = await call(person, operation, request, 200, person, 'application/json');
    assert.ok(data.page === request.page && data.count === count && typeof data.receipt === 'string'
      && /^[0-9a-f]{64}$/.test(data.receipt) && data.receipt !== request.previous, 'Expected the requested page and its own receipt.');
    if (marker) assert.ok(typeof data.text === 'string' && data.text.replace(/\s+/g, ' ').includes(marker),
      'Each page must contain its own text from the approved document.');
    const png = Buffer.from(data.png, 'base64');
    try {
      assert.ok(png.length > 24 && png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
        && png.subarray(-12).toString('hex') === '0000000049454e44ae426082');
    } finally { png.fill(0); }
    return data.receipt;
  }
  async function openOriginals(person, { returnCopy, form8879 }) {
    const { bindingHash } = await call(person, 'read');
    for (const [operation, { artifactVersionId }] of [['return', returnCopy], ['form', form8879]]) {
      const request = { artifactVersionId, bindingHash, page: 1 };
      const displayed = await readPage(person, operation, { ...request, previous: null }, 1);
      const saved = await call(person, operation, { ...request, count: 1, displayed }, 200, person, 'application/json');
      assert.equal(saved.delivered, true);
    }
  }
  async function checkMultipage(root) {
    const { rename } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { returnCopy, form8879 } = setup.signingSetup.pair;
    const primary = roles.primary.person, spouse = roles.spouse.person;
    const { bindingHash } = await call(primary, 'read');
    const source = { artifactVersionId: returnCopy.artifactVersionId, bindingHash };
    const first = { ...source, page: 1, previous: null };
    const refuse = (input, status, actor = primary, viewer = actor) =>
      call(actor, 'return', input, status, viewer, 'application/json');
    await refuse(first, 403, spouse, primary);
    await refuse(first, 403, primary, { ...primary, sessionId: spouse.sessionId });
    await refuse(first, 403, ero.person);
    await refuse({ ...first, bindingHash: practiceDigest(bindingHash) }, 409);
    await refuse({ ...first, artifactVersionId: form8879.artifactVersionId }, 409);
    await call(primary, 'return', source, 503, primary, 'image/png');
    const one = await readPage(primary, 'return', first, 3, 'Primary W-2 wages');
    const second = { ...source, page: 2, previous: one };
    await refuse({ ...second, page: 3 }, 409);
    await refuse({ ...source, page: 1, count: 3, displayed: one }, 409);
    await refuse({ ...source, page: 1, count: 1, displayed: one }, 409);
    await refuse(second, 409, spouse);
    // Temporarily withhold this disposable fixture's original. Restore it
    // even on a failed assertion before making browser sign-ins available.
    const original = join(root, 'reviewed-return', returnCopy.artifactVersionId + '.pdf');
    const held = original + '.held';
    await assert.rejects(access(held), { code: 'ENOENT' });
    await rename(original, held);
    try { await refuse(second, 503); }
    finally { await rename(held, original); }
    assert.ok(practiceDigest(await readFile(original)) === returnCopy.sha256);
    const two = await readPage(primary, 'return', second, 3, 'Taxable income');
    await readPage(primary, 'return', { ...source, page: 3, previous: two }, 3, 'Practice refund');
    await readPage(primary, 'form', { artifactVersionId: form8879.artifactVersionId, bindingHash,
      page: 1, previous: null }, 1, 'Separate unsigned Form 8879');
    // Rendering every page alone must not acknowledge either document.
    assert.equal((await owner.query('SELECT count(*) FROM identity_practice_verification_event')).rows[0].count, '0');
  }
  // Use the setup sessions for download and denial checks. The separate
  // browser sessions must still review and acknowledge both pages themselves.
  async function checkOriginalAccess() {
    const { returnCopy, form8879 } = setup.signingSetup.pair;
    const primary = roles.primary.person, spouse = roles.spouse.person;
    const { bindingHash } = await call(primary, 'read');
    const request = { artifactVersionId: returnCopy.artifactVersionId, bindingHash };
    await call(spouse, 'return', request, 403, primary, 'image/png');
    await call(ero.person, 'return', request, 403, ero.person, 'image/png');
    await call(primary, 'form', request, 409, primary, 'image/png');
    for (const person of [primary, spouse]) {
      for (const [operation, source] of [['return', returnCopy], ['form', form8879]]) {
        const file = await call(person, operation, { bindingHash, artifactVersionId: source.artifactVersionId },
          200, person, 'application/pdf');
        assert.ok(file.size === source.sizeBytes && file.hash === source.sha256);
      }
    }
    assert.equal((await owner.query('SELECT count(*) FROM identity_practice_verification_event')).rows[0].count, '0');
  }
  return { beforeSigning, afterRestart, prepareAction, openOriginals, checkOriginalAccess, checkMultipage };
}

async function verifyPracticeSigning(setup, owner, root, { reviewOnly, multipageReview }) {
  const { join } = await import('node:path');
  const { lstat, readdir } = await import('node:fs/promises');
  const { config, pair } = setup.signingSetup;
  const { rows: copies } = await owner.query('SELECT * FROM identity_practice_completed_copy');
  const { rows: actions } = await owner.query(`SELECT a.*, v.kind AS outcome, v.actor_user_id AS verified_user,
    v.session_hash AS verified_session, v.signer_grant_id AS verified_grant
    FROM identity_practice_signing_action a LEFT JOIN identity_practice_verification_event v ON v.id=a.verification_event_id
    ORDER BY a.created_at`);
  if (reviewOnly) {
    assert.equal(copies.length, 0);
    assert.equal(actions.length, 2);
    assert.deepEqual((await readdir(join(root, 'practice-signing'))).sort(), ['audit-template.pdf', 'form-template.pdf']);
  }
  if (reviewOnly || multipageReview) {
    const adults = actions.filter(action => action.role !== 'ero');
    assert.deepEqual(adults.map(a => a.role).sort(), ['primary', 'spouse']);
    assert.notEqual(adults[0].session_hash, adults[1].session_hash);
    assert.equal(adults[0].binding_hash, adults[1].binding_hash);
    for (const action of adults) {
      const { grant } = setup.people[action.role === 'primary' ? 0 : 1];
      assert.ok(action.kind === 'practice-only' && action.actor_user_id === config[action.role + 'UserId']
        && action.taxpayer_subject_id === grant.taxpayerSubjectId && action.signer_grant_id === grant.signerGrantId
        && action.tax_filing_case_id === config.taxFilingCaseId && action.return_version_id === config.returnVersionId
        && action.approval_event_id === config.approvalEventId && action.review_revision === config.reviewRevision
        && action.prepared_package_id === config.preparedPackageId
        && action.return_copy_version_id === pair.returnCopy.artifactVersionId && action.form_version_id === pair.form8879.artifactVersionId);
      // Either document may be opened first. Only the attempt that authorized
      // this Part II action counts, with the same login and exact document pair.
      const { rows } = await owner.query(`SELECT e.id,e.kind FROM identity_practice_signing_action a
        JOIN identity_practice_verification_event v ON v.id=a.verification_event_id
        JOIN identity_practice_verification_event e ON e.binding_hash=v.binding_hash
        WHERE a.id=$1 AND e.recorded_at<=a.created_at AND e.method='fictional-v1'
          AND e.actor_user_id=a.actor_user_id AND e.session_hash=a.session_hash
          AND e.signer_grant_id=a.signer_grant_id AND e.taxpayer_subject_id=a.taxpayer_subject_id
          AND e.tax_filing_case_id=a.tax_filing_case_id AND e.return_version_id=a.return_version_id
          AND e.approval_event_id=a.approval_event_id AND e.review_revision=a.review_revision
          AND e.return_copy_version_id=a.return_copy_version_id AND e.form_version_id=a.form_version_id
          AND e.return_copy_sha256=$2 AND e.form_sha256=$3 AND e.identity_input_revision=1
          AND (e.attempt_id IS NULL OR e.attempt_id=v.attempt_id) ORDER BY e.recorded_at`,
      [action.id, pair.returnCopy.sha256, pair.form8879.sha256]);
      const kinds = rows.map(row => row.kind);
      assert.deepEqual(kinds.slice(1, 3).sort(), ['form-delivered', 'return-delivered']);
      assert.deepEqual([kinds[0], ...kinds.slice(3)], ['review-started', 'reviewed', 'attempt-started', 'passed']);
      assert.ok(rows.at(-1).id === action.verification_event_id);
    }
    if (reviewOnly) return;
  }
  assert.ok(copies.length === 1 && actions.length === 3 && actions[2].role === 'ero');
  const [copy] = copies;
  assert.ok(copy.kind === 'practice-only' && copy.tax_filing_case_id === config.taxFilingCaseId
    && copy.return_version_id === config.returnVersionId && copy.review_revision === config.reviewRevision
    && copy.approval_event_id === config.approvalEventId && copy.prepared_package_id === config.preparedPackageId
    && copy.return_copy_version_id === pair.returnCopy.artifactVersionId && copy.form_version_id === pair.form8879.artifactVersionId
    && copy.pdf_sha256 !== copy.audit_sha256 && copy.pdf_sha256 !== pair.form8879.sha256);
  assert.equal(new Set(actions.map(row => row.session_hash)).size, 3);
  for (const action of actions) {
    assert.ok(action.kind === 'practice-only' && action.actor_user_id === config[action.role + 'UserId']
      && action.binding_hash === copy.binding_hash && action.id === copy[action.role + '_action_id']);
    if (action.role === 'ero') assert.ok(!action.verification_event_id && !action.signer_grant_id
      && action.session_hash !== practiceDigest(setup.signingSetup.ero.person.sessionId));
    else {
      const { grant } = setup.people[action.role === 'primary' ? 0 : 1];
      assert.ok(action.outcome === 'passed' && action.actor_user_id === action.verified_user
        && action.session_hash === action.verified_session && action.signer_grant_id === action.verified_grant
        && action.signer_grant_id === grant.signerGrantId && action.taxpayer_subject_id === grant.taxpayerSubjectId);
    }
  }
  const folder = join(root, 'practice-signing');
  assert.equal((await readdir(folder)).length, 4);
  for (const type of ['pdf', 'audit']) {
    const path = join(folder, copy.id + (type === 'pdf' ? '.pdf' : '.audit.pdf'));
    const stat = await lstat(path);
    assert.ok(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600
      && stat.size > 0 && stat.size === Number(copy[type + '_size_bytes']));
    const bytes = await readFile(path);
    try {
      assert.ok(practiceDigest(bytes) === copy[type + '_sha256'] && bytes.includes(copy.id)
        && bytes.subarray(0, 5).toString() === '%PDF-' && !practiceMarkers.some(marker => bytes.includes(marker)));
      if (type === 'audit') {
        for (const action of actions) assert.ok(bytes.includes(action.created_at.toISOString()));
        assert.ok([pair.returnCopy.sha256, pair.form8879.sha256, copy.pdf_sha256,
          pair.preparedPackageId].every(value => bytes.includes(value)));
      }
    } finally { bytes.fill(0); }
  }
}

// Resolve the sample once, before creating a case. Restart reopens the same
// approved pair and officer templates without consulting the environment again.
function practiceSigningPlan(mode) {
  if (mode && !['app', 'review-signing', 'multipage-review', 'multipage-signing', 'completed-preview'].includes(mode)) {
    throw new Error('Unknown practice signing selection.');
  }
  return Object.freeze({
    multipageReview: mode === 'multipage-review' || mode === 'multipage-signing',
    reviewOnly: mode === 'review-signing' || mode === 'multipage-review',
    previews: mode === 'completed-preview',
  });
}

const signingMode = process.env.JAMBO_JOINT_BROWSER;
if (filingDetailsApp && signingMode === 'page-question-policy') {
  test('Fictional three-person signing projects only the current viewer’s next step', async () => {
    const { practiceSigningStep, practicePageQuestionLimit } = await loadIdentityReviewClientModules();
    const binding = { taxFilingCaseId: randomUUID(), returnVersionId: randomUUID(), reviewRevision: 3 };
    const viewer = { ...binding, expectedViewer: { userId: randomUUID(), sessionId: randomUUID() } };
    for (const role of ['primary', 'spouse']) {
      const other = role === 'primary' ? 'spouse' : 'primary';
      const state = { role, signed: false, canSign: false, actions: [], copyId: null };
      const first = { ...state, signed: true, actions: [{ role, at: 'never forwarded' }] };
      const both = { ...first, actions: [...first.actions, { role: other }] };
      const complete = { ...both, actions: [...both.actions, { role: 'ero' }], copyId: randomUUID() };
      for (const [proof, status, step] of [
        ['review', state, 'review'], ['review', { ...state, actions: [{ role: other }] }, 'review'],
        ['question', state, 'verify'], ['passed', { ...state, canSign: true }, 'sign'],
        ['review', first, 'waiting-spouse'], ['passed', both, 'waiting-officer'], ['review', complete, 'complete'],
        ['locked', state, null], ['blocked', state, null], ['details', state, null], ['passed', state, null],
        ['review', null, null], ['passed', { ...state, role: 'ero', canSign: true }, null],
      ]) assert.deepEqual(practiceSigningStep(viewer, proof, status), step && { ...binding, step });
      assert.equal(practiceSigningStep({ ...viewer, reviewRevision: 0 }, 'review', first), null);
      assert.equal(practiceSigningStep({ ...viewer, expectedViewer: null }, 'review', first), null);
    }
    const read = async locale => JSON.parse(await readFile(new URL('../../message-catalogs/client-identity/'
      + locale + '.json', import.meta.url), 'utf8')).pageQuestion;
    const en = await read('en'), sw = await read('sw');
    assert.deepEqual(Object.keys(en).sort(), Object.keys(sw).sort());
    for (const wording of [en, sw]) {
      assert.deepEqual(wording.context.match(/\{\w+\}/g), ['{year}', '{form}', '{version}', '{page}']);
      assert.ok(Object.values(wording).every(text => typeof text === 'string' && text.trim()));
    }
    const packet = JSON.stringify({ operation: 'form', entry: viewer, bindingHash: 'a'.repeat(64),
      artifactVersionId: randomUUID(), page: 20, count: 20, receipt: 'b'.repeat(64),
      question: { locale: 'sw', clientRequestId: randomUUID(), body: '…'.repeat(practicePageQuestionLimit) } });
    assert.ok(Buffer.byteLength(packet) > 2048 && Buffer.byteLength(packet) <= 3072);
  });
} else if (filingDetailsApp && signingMode === 'page-question') {
  test('Fictional three-person signing asks about the displayed page without signing or filing',
    { timeout: 10 * 60_000 }, t => walkSignedOutJointApp(t, { ...practiceSigningPlan('multipage-review'), pageQuestion: true }));
} else if (filingDetailsApp && signingMode === 'signing-options') {
  test('Fictional three-person signing options without starting the app', () => {
    for (const [mode, multipageReview, reviewOnly, previews] of [
      [undefined, false, false, false], ['review-signing', false, true, false],
      ['multipage-review', true, true, false], ['completed-preview', false, false, true],
      ['multipage-signing', true, false, false],
    ]) {
      const plan = practiceSigningPlan(mode);
      assert.deepEqual(plan, { multipageReview, reviewOnly, previews });
      assert.ok(Object.isFrozen(plan));
    }
    assert.throws(() => practiceSigningPlan('multipage-sign'), /Unknown practice signing selection/);
  });
} else if (filingDetailsApp) {
  test(signingMode === 'completed-preview' ? 'Fictional three-person signing setup for completed form and history previews'
    : signingMode === 'multipage-review' ? 'Fictional three-person signing through both taxpayer reviews of a three-page return and Part II'
    : signingMode === 'multipage-signing' ? 'Fictional three-person signing with a three-page return, officer last and private copy recovery'
    : signingMode === 'review-signing' ? 'Fictional three-person signing through both taxpayer reviews and Part II only'
    : 'Fictional three-person signing and private copy recovery after restart',
    { timeout: 55 * 60_000 }, t => walkSignedOutJointApp(t, practiceSigningPlan(signingMode)));
}

// In this Next release the disabled collector still forks at exit. Local
// debug mode makes it synchronous so it cannot recreate HOME after cleanup.
// Discard its diagnostics along with all other unapproved child output.
const jointNextSettings = { NEXT_TELEMETRY_DISABLED: '1', NEXT_TELEMETRY_DEBUG: '1', NODE_ENV: 'development' };

// Run the application itself on loopback, with no .env files, aliases to
// fake handlers, cookie injection or provider services. The second listener
// is the operator's disposable test authenticator, outside the application.
async function walkSignedOutJointApp(t, signing = null) {
  assert.ok(!process.env.CI && process.env.NODE_ENV !== 'production');
  const { previews = false, reviewOnly = false, multipageReview = false } = signing ?? {};
  if (multipageReview) process.stdout.write('Signing practice only. This sample has no agreed preparation fee and does not test the accepted quote.\n');
  const pendingRestart = !signing && filingDetailsApp && process.env.JAMBO_JOINT_BROWSER === 'attempt-restart';
  const restart = pendingRestart || (!signing && filingDetailsApp && process.env.JAMBO_JOINT_BROWSER === 'restart');
  const { createSubmissionIntakeFixture } = await import('./tax-filing-case-intake-fixture.mjs');
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const { cp, mkdir, symlink } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { spawn } = await import('node:child_process');
  const source = fileURLToPath(new URL('../../', import.meta.url));
  const fixture = await createSubmissionIntakeFixture({ documentSafety: true });
  const root = join(fixture.directory, 'native-private-documents');
  const app = join(fixture.directory, 'apps/web');
  const listen = async server => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  };
  let child, exited, controls, finishInput, finished = false, recovered = false;
  async function stopApp() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
    try { await exited; } finally { clearTimeout(timer); }
  }
  try {
    const reservation = createServer();
    const port = await listen(reservation);
    await new Promise(resolve => reservation.close(resolve));
    assert.ok(port > 1024 && port !== 3000);
    const origin = 'http://localhost:' + port;
    const isolatedAppSecret = randomBytes(48).toString('base64url');
    await mkdir(root, { mode: 0o700 });
    const setup = await prepareJointApp(fixture, origin, isolatedAppSecret, root, undefined, signing);
    if (setup.records) await mkdir(join(root, 'filing-details'), { mode: 0o700 });
    const db = new URL('postgresql://localhost:' + fixture.runtimePool.options.port + '/postgres');
    db.username = fixture.runtimePool.options.user;
    db.searchParams.set('host', fixture.directory);
    db.searchParams.set('sslmode', 'disable');
    await mkdir(app, { recursive: true });
    for (const item of ['src', 'message-catalogs', 'public', 'package.json', 'tsconfig.json', 'next.config.ts',
      'postcss.config.mjs', 'scripts/customer-release-target.mjs']) {
      await cp(join(source, item), join(app, item), { recursive: true });
    }
    await symlink(join(source, 'node_modules'), join(app, 'node_modules'), 'dir');
    const env = { PATH: process.env.PATH, HOME: fixture.directory, TMPDIR: fixture.directory, LANG: 'en_US.UTF-8',
      ...jointNextSettings, BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: isolatedAppSecret,
      DATABASE_URL: db.href, JAMBO_LOCAL_AUTH_ENABLED: 'true', JAMBO_LOCAL_PREPARATION_ENABLED: 'true',
      JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED: 'true', JAMBO_INTAKE_MOCK_ENABLED: 'true',
      JAMBO_INTAKE_MOCK_CASE_IDS: setup.taxFilingCaseId, JAMBO_INTAKE_MOCK_STORAGE_DIRECTORY: root,
      JAMBO_INTAKE_MOCK_RULE_VERSION_ID: setup.ruleId, JAMBO_INTAKE_MOCK_MAPPING_VERSION_ID: setup.mappingId,
      JAMBO_LOCAL_REVIEWED_RETURN_CASES: JSON.stringify(setup.policy.practiceCases) };
    if (setup.records) env.JAMBO_LOCAL_PRACTICE_ADULTS = JSON.stringify({
      key: randomBytes(32).toString('base64url'), records: setup.records,
    });
    if (signing) {
      env.NEXT_PUBLIC_JAMBO_LOCAL_SIGNING = 'fictional';
      env.JAMBO_LOCAL_PRACTICE_SIGNING = JSON.stringify(setup.signingSetup.config);
    }
    // Report only route family and status. No request query, cookie, OTP or Next debug page is logged.
    function log(chunk) {
      for (const line of stripVTControlCharacters(chunk.toString()).split('\n')) {
        const status = /^\s*(GET|POST) (\/[a-zA-Z0-9/-]+)(?:\?\S*)? (\d{3}) in (\d+(?:\.\d+)?m?s)/.exec(line);
        if (status) process.stdout.write(status.slice(1).join(' ').replace(/[a-f0-9-]{36}/gi, '[record]') + '\n');
        else if (/Module not found: Can't resolve '[\w./@-]+'/.test(line))
          process.stdout.write(line.match(/Module not found: Can't resolve '[\w./@-]+'/)[0] + '\n');
        else if (/^\s*(?:Error: |⨯ |⚠ )/.test(line)) process.stdout.write('Next diagnostic ' +
          (line.match(/(?:[A-Za-z]+Error|[A-Z_]{5,}|[0-9]{5})\b/)?.[0] ?? 'unclassified') + '\n');
      }
    }
    async function startApp() {
      child = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'dev', '--webpack', '-H', '127.0.0.1', '-p', String(port)],
        { cwd: app, env, stdio: ['ignore', 'pipe', 'pipe'] });
      exited = once(child, 'exit');
      child.stdout.on('data', log);
      child.stderr.on('data', log);
      for (let i = 0; i < 120; i++) {
        assert.ok(child.exitCode === null && child.signalCode === null, 'The isolated server stopped before sign-in.');
        try {
          const response = await globalThis.fetch('http://127.0.0.1:' + port + '/en/sign-in', { redirect: 'manual' });
          await response.body?.cancel();
          assert.ok(response.status < 400, 'The sign-in route failed.');
          break;
        } catch (error) {
          if (i === 119 || error.cause?.code !== 'ECONNREFUSED') throw error;
          await delay(250);
        }
      }
    }
    await startApp();
    if (signing?.pageQuestion) {
      const { checkPracticePageQuestions } = await import('./identity-review-fixture.mjs');
      return await checkPracticePageQuestions(t, setup, fixture.pool, origin);
    }
    const checks = signing ? practiceSigningChecks(setup, fixture.pool, origin) : null;
    if (reviewOnly) {
      if (multipageReview) {
        await checks.checkMultipage(root);
        t.diagnostic('Three ordered return pages and one unsigned form rendered. Skips, early completion, changed details, crossed accounts and a missing file were refused. The original was restored. No review recorded.');
      } else {
        await checks.checkOriginalAccess();
        t.diagnostic('Both optional PDFs matched for each adult. Crossed viewer, officer and wrong document refused. No review recorded.');
      }
      process.stdout.write('Use both private taxpayer sign-ins for in-app review and Part II. Then open /finish.\n');
    } else if (checks && !previews) {
      await checks.beforeSigning();
      process.stdout.write('Premature Staff action and crossed taxpayer account refused. No action saved.\n');
    } else if (setup.records) {
      const { fictionalFilingExample } = await import('../../src/features/client-identity/practice-filing-details.ts');
      const request = async (person, operation, input, status) => {
        const headers = new Headers(person.headers);
        headers.set('origin', origin);
        headers.set('content-type', 'application/json');
        const response = await globalThis.fetch(origin + '/api/account/identity-review?practice=authorization',
          { method: 'POST', headers, redirect: 'error', body: JSON.stringify({ operation, input }) });
        assert.equal(response.status, status, 'Unexpected status on the protected local ' + operation + ' request.');
        return (await response.json()).data;
      };
      async function readBlank(index, person = setup.people[index].person) {
        const sample = setup.records[index];
        const entry = { taxFilingCaseId: setup.taxFilingCaseId, expectedViewer: expectedViewer(person),
          returnVersionId: sample.returnVersionId, reviewRevision: sample.reviewRevision };
        const { expected, verification } = await request(person, 'read', entry, 200);
        assert.equal(verification.step, 'details');
        assert.ok(verification.idPdf === sample.idPdf && verification.sample === sample.sample);
        return { entry, expected, details: { ...fictionalFilingExample(sample.sample), idPdf: sample.idPdf } };
      }
      async function openAndReview(person, entry, first) {
        if (checks) await checks.openOriginals(person, first.expected);
        else {
          const { taxFilingCaseId, returnVersionId, reviewRevision, returnCopy, form8879 } = first.expected;
          const headers = new Headers(person.headers);
          headers.set('origin', origin);
          for (const artifact of [returnCopy, form8879]) {
            const query = new URLSearchParams({ taxFilingCaseId, returnVersionId, reviewRevision,
              artifactVersionId: artifact.artifactVersionId, practice: '1' });
            const pdf = await globalThis.fetch(origin + '/api/tax-filing-cases/reviewed-return?' + query,
              { headers, redirect: 'error' });
            assert.equal(pdf.status, 200);
            const bytes = Buffer.from(await pdf.arrayBuffer());
            assert.equal(bytes.length, artifact.sizeBytes);
            assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256);
          }
        }
        const { verification } = await request(person, 'review',
          { entry, reviewId: first.verification.reviewId, reviewed: true }, 200);
        assert.equal(verification.step, 'question');
        return verification;
      }
      if (previews) {
        // Prepare a new file through the real local gates. The operator then
        // signs in independently and only exercises the completed-copy viewer.
        for (const [index, login] of setup.people.entries()) {
          const person = await freshPracticeSession(origin, login);
          const input = await readBlank(index, person);
          const saved = await request(person, 'save-filing-details', input, 200);
          const question = await openAndReview(person, input.entry, saved);
          const result = await request(person, 'verify', { entry: input.entry, attemptId: question.attemptId,
            answer: question.city }, 200);
          assert.equal(result.verification.step, 'passed');
          await checks.prepareAction(person, index === 0 ? 'primary' : 'spouse');
        }
        await checks.prepareAction(await freshPracticeSession(origin, setup.signingSetup.ero), 'ero');
        process.stdout.write('Completed sample ready. Inspect both views, then open /finish at the private inputs.\n');
      } else {
        const own = await readBlank(0);
        const save = (input, status) => request(setup.people[0].person, 'save-filing-details', input, status);
        if (restart) {
          const [primary, spouse] = setup.people;
          const first = await save(own, 200);
          assert.equal(first.verification.step, 'review');
          assert.ok(!first.verification.returnOpened && !first.verification.formOpened && !first.currentReceipt);
          let pending;
          if (pendingRestart) {
            const verification = await openAndReview(primary.person, own.entry, first);
            pending = await request(primary.person, 'verify', { entry: own.entry, attemptId: verification.attemptId,
              answer: verification.city === 'Austin' ? 'Dallas' : 'Austin' }, 200);
            assert.equal(pending.verification.step, 'question');
            assert.equal(pending.verification.failures, 1);
            assert.notEqual(pending.verification.attemptId, verification.attemptId);
          }
          const previous = child;
          await stopApp();
          assert.ok(previous.exitCode !== null || previous.signalCode !== null);
          await startApp();
          assert.notEqual(child.pid, previous.pid);
          await request(spouse.person, 'read', own.entry, 403);
          const restored = await request(primary.person, 'read', own.entry, 200);
          if (pendingRestart) {
            assert.ok(restored.verification.step === 'question' && restored.verification.failures === 1
              && restored.verification.attemptId === pending.verification.attemptId && !restored.currentReceipt);
            assert.deepEqual(restored.expected, first.expected);
            const { rows } = await fixture.pool.query(`SELECT kind FROM identity_practice_verification_event
              ORDER BY recorded_at`);
            assert.deepEqual(rows.map(row => row.kind), ['review-started', 'return-delivered', 'form-delivered',
              'reviewed', 'attempt-started', 'failed', 'attempt-started']);
            assert.equal((await fixture.pool.query('SELECT count(*) FROM identity_practice_authorization')).rows[0].count, '0');
            assert.equal((await fixture.pool.query('SELECT count(*) FROM tax_filing_case_filing_practice_event')).rows[0].count, '0');
            t.diagnostic('A different Next process recovered the same pending question and one miss. No extra attempt, confirmation or filing. Cross-account read refused.');
            return;
          }
          const other = await readBlank(1);
          await request(spouse.person, 'save-filing-details', { ...own, entry: other.entry }, 409);
          assert.deepEqual(restored, first);
          assert.deepEqual(await save(own, 200), first);
          const folder = join(root, 'filing-details');
          const { readdir } = await import('node:fs/promises');
          assert.deepEqual(await readdir(folder), [first.verification.reviewId]);
          const stored = await readFile(join(folder, first.verification.reviewId));
          for (const value of [own.details.ssn, own.details.birthDate, own.details.street, own.details.idPdf]) {
            assert.ok(!stored.includes(value) && !JSON.stringify(restored).includes(value), 'Private fields must stay protected.');
          }
          const { rows } = await fixture.pool.query('SELECT kind FROM identity_practice_verification_event');
          assert.deepEqual(rows, [{ kind: 'review-started' }]);
          assert.equal((await fixture.pool.query('SELECT count(*) FROM identity_practice_authorization')).rows[0].count, '0');
          assert.equal((await fixture.pool.query('SELECT count(*) FROM tax_filing_case_filing_practice_event')).rows[0].count, '0');
          t.diagnostic('Fresh Next process restored the same protected review for its enrolled account. Other account refused. Exact retry retained one sealed file and one review.');
          return;
        }
        const other = await readBlank(1);
        await save(other, 403);
        await save({ ...own, expected: other.expected }, 409);
        for (const invalid of [{ idPdf: other.details.idPdf }, { ssn: other.details.ssn }, { birthDate: '' }, { street: '' }]) {
          await save({ ...own, details: { ...own.details, ...invalid } }, 400);
        }
        assert.equal((await fixture.pool.query('SELECT count(*) FROM identity_practice_verification_event')).rows[0].count, '0');
        t.diagnostic('Crossed accounts, grants, sample IDs and numbers, missing street and birth date all refused before review.');
      }
    }
    const controlPath = '/' + randomUUID();
    const controlOrigin = 'http://127.0.0.1:';
    let operator;
    const logins = signing && !reviewOnly ? [...setup.people, setup.signingSetup.ero] : setup.people;
    const count = logins.map(() => 0);
    const destinations = signing ? [origin + '/en/dashboard', origin + '/en/dashboard?' + setup.selection,
      origin + '/en/staff/work/intake/' + setup.taxFilingCaseId + '?submissionId=' + setup.signingSetup.submissionId
      + '#staff-prepared-return'] : [];
    controls = createServer(async (request, response) => {
      const index = [controlPath + '/alex', controlPath + '/sam', controlPath + '/ero'].indexOf(request.url);
      const direct = request.method === 'GET' && request.headers['sec-fetch-site'] === 'none'
        && !request.headers.origin && !request.headers.referer;
      if (request.headers.host !== '127.0.0.1:' + operator || request.headers['sec-fetch-mode'] !== 'navigate') {
        response.writeHead(404).end();
        return;
      }
      // The test runner may isolate stdin. A direct visit and deliberate
      // same-origin submission can then finish only this private rehearsal.
      if ((recovered || previews || reviewOnly) && request.url === controlPath + '/finish') {
        if (direct) {
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store',
            'Referrer-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; form-action 'self'" });
          response.end('<form method="post"><button>Finish the ' + (reviewOnly ? 'two-spouse' : 'three-person')
            + ' rehearsal and remove the test data</button></form>');
          return;
        }
        if (request.method === 'POST' && request.headers.origin === controlOrigin + operator
          && request.headers['sec-fetch-site'] === 'same-origin') {
          response.writeHead(200, { 'Cache-Control': 'no-store' }).end('Finishing the rehearsal.');
          finished = true;
          return;
        }
      }
      if (!direct || index < 0 || index >= logins.length || ++count[index] > 10) {
        response.writeHead(404).end();
        return;
      }
      const { email, password, getTotpCode } = logins[index];
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store',
        'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
        'X-Content-Type-Options': 'nosniff' });
      response.end(JSON.stringify({ email, password, code: await getTotpCode(), ...(signing && { destination: destinations[index] }) }));
    });
    operator = await listen(controls);
    if (signing) {
      process.stdout.write('Private test inputs ' + controlOrigin + operator + controlPath
        + '\nAppend ' + (reviewOnly ? '/alex or /sam' : '/alex, /sam or /ero')
        + ' in a separate private tab. Each response includes that person’s destination.\n');
      const limit = Date.now() + 50 * 60_000;
      while (Date.now() < limit && !t.signal.aborted && !finished) {
        assert.ok(child.exitCode === null && child.signalCode === null, 'The isolated app stopped unexpectedly.');
        if (!recovered && !previews && !reviewOnly) {
          const { rows: [row] } = await fixture.pool.query(`SELECT
            (SELECT count(*)::int FROM identity_practice_signing_action) AS actions,
            (SELECT count(*)::int FROM identity_practice_completed_copy) AS copies`);
          if (row.actions === 3 && row.copies === 1) {
            process.stdout.write('Three practice actions and one copy saved. Restarting Next in 12 seconds.\n');
            await delay(12_000, undefined, { signal: t.signal });
            const previous = child;
            await stopApp();
            await startApp();
            assert.notEqual(child.pid, previous.pid);
            await checks.afterRestart();
            recovered = true;
            if (process.stdin.isTTY) {
              const { createInterface } = await import('node:readline');
              finishInput = createInterface({ input: process.stdin });
              finishInput.on('line', line => { if (line === 'finish') finished = true; });
            }
            process.stdout.write('Next restarted. All three accounts retrieved both matching files. Exact retries succeeded and new requests were refused.\n'
              + 'After the browser checks, open /finish at the private test inputs and confirm cleanup.'
              + (finishInput ? ' Or type finish here.' : '') + '\n');
          }
        }
        await delay(1000, undefined, { signal: t.signal });
      }
      assert.ok(finished && (recovered || previews || reviewOnly), 'Complete the private file checks and confirm cleanup.');
      await setup.verify();
      await verifyPracticeSigning(setup, fixture.pool, root, signing);
      t.diagnostic(reviewOnly ? 'Both spouses received the approved pair, confirmed review, passed the simulated check and completed practice Part II. No officer action, completed copy or filing.'
        : previews ? 'The preview used a completed fictional copy and history. No restart or live action.'
        : 'Two separately verified fictional adults and the assigned Staff account made three practice actions in order. One completed PDF and audit survived restart. No real signature, new Send or filing.');
      return;
    }
    process.stdout.write('Next Dashboard ' + origin + '/en/dashboard\nSpouse Dashboard ' + origin + '/en/dashboard?' + setup.selection
      + '\nPrivate test inputs ' + controlOrigin + operator + controlPath + '\n');
    if (setup.records) process.stdout.write('Open Private test inputs with /alex or /sam appended in a separate tab. Reload it for a fresh test code.\n'
      + 'Use only the sample details and ID. At return review, sign out from My account before switching. Both sign-outs end this check.\n');
    const limit = Date.now() + 20 * 60_000;
    while (Date.now() < limit && !t.signal.aborted) {
      assert.equal(child.exitCode, null);
      const { rows: [row] } = await fixture.pool.query(setup.progressQuery);
      if (row.completed === 2 && row.active === 0) { finished = true; break; }
      await delay(1000, undefined, { signal: t.signal });
    }
    assert.ok(finished, setup.records ? 'Both spouses must reach review and sign out of the isolated app.'
      : 'Both spouses must confirm and sign out of the isolated app.');
    await setup.verify();
    t.diagnostic(setup.records
      ? 'Both adults reached review for the same approved return and form in separate new sessions and signed out. No quiz, confirmation or filing.'
      : 'Both new browser sessions saved separate practice receipts for the exact approval and PDFs. Both signed out. No new Send or filing.');
  } finally {
    finishInput?.close();
    if (controls) { controls.close(); controls.closeAllConnections(); }
    try { await stopApp(); } finally { await fixture.close(); }
    await assert.rejects(access(fixture.directory), error => error.code === 'ENOENT');
    t.diagnostic('Isolated Next, operator controls and socket-only PostgreSQL closed. Temporary app and database removed.');
  }
}

test('C2 actual identity services use registered SQL, native sessions and narrowly restricted disposable rights', {
  timeout: fullJointBrowser ? 24 * 60_000 : localJointBrowser ? 15 * 60_000 : 240000,
}, async t => {
  if (fullJointBrowser) return walkSignedOutJointApp(t);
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
  t.diagnostic(`Owned socket-only PostgreSQL ${serverVersion}; pinned intake baseline and numbered Identity sources; no retained DB, external network or mail.`);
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
  async function anotherPracticeSession(actor) {
    // The fixture password helper cannot complete a TOTP challenge. Restore
    // the synthetic account's MFA flag before attaching the existing test facts.
    let secondSession;
    await owner.query('UPDATE "user" SET two_factor_enabled=false WHERE id=$1', [actor.userId]);
    try { secondSession = await runtime.signIn(actor); }
    finally { await owner.query('UPDATE "user" SET two_factor_enabled=true WHERE id=$1', [actor.userId]); }
    await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=(SELECT authenticator_version FROM "user" WHERE id=$2),
      factor_recovery_codes_version=NULL,factor_passkey_id=NULL WHERE id=$1`, [secondSession.sessionId, actor.userId]);
    return { ...actor, headers: secondSession.headers, sessionId: secondSession.sessionId };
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
  await applyPracticeAuthorizationFixtureDraft(owner);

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
    const secondSession = await anotherPracticeSession(actor);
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

  await t.test('saved practice authorizations use native sessions and preserve exact return history', async practice => {
    // Tax Practice's December 7 Texas Single/2026 example and California
    // correction sequence. These figures are fictional, not provider output.
    const texasResults = [{ jurisdiction: 'federal', outcome: 'refund', amountCents: 22700 }];
    const californiaResults = outcome => [
      { jurisdiction: 'federal', outcome: 'refund', amountCents: 100000 },
      { jurisdiction: 'state', stateCode: 'CA', outcome,
        amountCents: outcome === 'unknown' ? null : outcome === 'even' ? 0 : 100000 },
    ];

    // Reuse the existing Case suite's minimal PDF construction. These separate
    // in-memory PDFs test exact-byte metadata, not full tax-form contents,
    // file-safety admission, identity proofing or a signature artifact.
    const copies = new Map();
    function practiceArtifact(label, lines = []) {
      const stream = 'BT /F1 14 Tf 50 730 Td (FICTIONAL PRACTICE ONLY) Tj\n'
        + [label, ...lines].map(line => `0 -30 Td (${line}) Tj`).join('\n') + ' ET\n';
      const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
        `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
      let pdf = '%PDF-1.4\n';
      const offsets = [0];
      objects.forEach((object, index) => {
        offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
      });
      const xref = Buffer.byteLength(pdf);
      pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
      for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
      pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
      const bytes = Buffer.from(pdf);
      const artifactVersionId = randomUUID();
      copies.set(artifactVersionId, bytes);
      return { artifactId: randomUUID(), artifactVersionId,
        sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length, contentType: 'application/pdf' };
    }
    function practiceSource() {
      const sourceSubmissionId = randomUUID(), sourceDocumentVersionIds = [randomUUID(), randomUUID()];
      return { sourceSubmissionId, sourceDocumentVersionIds,
        sourceReviewToken: createHash('sha256').update(JSON.stringify([sourceSubmissionId, sourceDocumentVersionIds])).digest('hex') };
    }
    function practiceReturn(record, previous = null, options = {}) {
      const source = options.source ?? record.control.current.currentSource;
      const figures = options.results ?? texasResults;
      const joint = ['joint-practice', 'durable-verification', 'practice-intake'].includes(process.env.JAMBO_TEST_SECTION) && record.members.length === 2;
      const summary = joint ? ['Tax year 2026   /   Married filing jointly', practiceNames.join(' and '),
        `Sample federal refund: $${(figures[0].amountCents / 100).toFixed(2)}`, `Practice package: ${source.sourceSubmissionId}`] : [];
      const returnCopy = practiceArtifact(`Return copy ${randomUUID()}`, summary);
      const form8879 = practiceArtifact(`Unsigned Form 8879 ${randomUUID()}`, summary);
      const command = { action: 'record', taxFilingCaseId: record.caseId,
        expectedViewerUserId: record.primary.actor.userId, expectedViewerSessionId: record.primary.actor.sessionId,
        expectedCaseRevision: 1, expectedReviewRevision: previous?.reviewRevision ?? 0,
        expectedReturnVersionId: previous?.version.returnVersionId ?? null, requestId: randomUUID(),
        sourceSubmissionId: source.sourceSubmissionId, returnCopy, form8879,
        results: figures, agreedPreparationFeeCents: null };
      const trusted = { currentCaseRevision: 1, currentSource: source, actorKind: 'staff', actorUserId: record.primary.actor.userId,
        recordedAt: new Date().toISOString() };
      const version = runtime.buildPreparedReturnVersion(command, previous, { taxYear: 2026, source,
        requiredStateCodes: options.requiredStateCodes ?? [], returnCopy, form8879, returnVersionId: randomUUID() });
      let snapshot = runtime.advanceReturnReview(previous, command, { ...trusted, allowedActions: ['record'],
        eventId: randomUUID(), newVersion: version });
      if (options.approve === false) return snapshot;
      for (const action of ['submit-review', 'approve']) {
        snapshot = runtime.advanceReturnReview(snapshot, { ...command, action,
          expectedReviewRevision: snapshot.reviewRevision, expectedReturnVersionId: snapshot.version.returnVersionId },
        { ...trusted, allowedActions: [action], eventId: randomUUID() });
      }
      return snapshot;
    }
    function requestPracticeChanges(record, snapshot) {
      return runtime.advanceReturnReview(snapshot, { action: 'request-changes', taxFilingCaseId: record.caseId,
        expectedViewerUserId: record.primary.actor.userId, expectedViewerSessionId: record.primary.actor.sessionId,
        expectedCaseRevision: 1, expectedReviewRevision: snapshot.reviewRevision,
        expectedReturnVersionId: snapshot.version.returnVersionId, requestId: randomUUID(),
        reason: 'Fictional corrected withholding needs review.' },
      { currentCaseRevision: 1, currentSource: record.control.current.currentSource,
        allowedActions: ['request-changes'], eventId: randomUUID(), actorKind: 'client', actorUserId: record.primary.actor.userId,
        recordedAt: new Date().toISOString() });
    }
    async function issuePracticeGrant(record, member, snapshot, inputRevision = 0) {
      if (member.grantId) await owner.query(`UPDATE identity_practice_signer_grant
        SET revoked_at=clock_timestamp(),revision=revision+1 WHERE id=$1`, [member.grantId]);
      member.grantId = randomUUID();
      await owner.query(`INSERT INTO identity_practice_signer_grant
        (id,tax_filing_case_id,taxpayer_subject_id,actor_user_id,return_version_id,authorization_document_version_id,identity_input_revision)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [member.grantId, record.caseId, member.subjectId, member.actor.userId,
        snapshot.version.returnVersionId, snapshot.version.form8879.artifactVersionId, inputRevision]);
    }
    async function practiceCase({ actor, joint = false, results = texasResults, requiredStateCodes = [] } = {}) {
      const primary = { actor: actor ?? await person({ name: joint ? practiceNames[0] : undefined }), subjectId: randomUUID() };
      const members = joint ? [primary, { actor: await person({ name: practiceNames[1] }), subjectId: randomUUID() }] : [primary];
      const record = { primary, members, caseId: await caseFor(primary.actor),
        control: { current: { practice: true, snapshot: null, currentSource: practiceSource() }, sourceCondition: true, finalCheck: null } };
      record.control.current.snapshot = practiceReturn(record, null, { results, requiredStateCodes });
      for (const member of members) {
        if (member !== primary) await owner.query(`INSERT INTO tax_filing_case_client_access
          (tax_filing_case_id,user_id,granted_by_user_id) VALUES($1,$2,$3)`,
        [record.caseId, member.actor.userId, primary.actor.userId]);
        await owner.query(`INSERT INTO identity_review_subject
          (id,tax_filing_case_id,taxpayer_user_id,created_by_user_id) VALUES($1,$2,$3,$3)`,
        [member.subjectId, record.caseId, member.actor.userId]);
        await issuePracticeGrant(record, member, record.control.current.snapshot);
      }
      record.reader = {
        async read(context) {
          assert.equal(context.taxFilingCase.id, record.caseId);
          assert.equal(context.taxFilingCase.taxYear, 2026);
          return { ...structuredClone(record.control.current),
            currentSourcePredicate: record.control.sourceCondition ? sql`true` : sql`false` };
        },
        async assertCurrent(context) {
          const action = record.control.finalCheck;
          record.control.finalCheck = null;
          if (action) await action(context);
        },
      };
      record.service = runtime.createPracticeAuthorizationService(record.reader);
      return record;
    }
    function practiceScope(record, member = record.primary) {
      return { taxFilingCaseId: record.caseId, taxpayerSubjectId: member.subjectId,
        signerGrantId: member.grantId, expectedViewer: expectedViewer(member.actor) };
    }
    const readPractice = (record, member = record.primary) =>
      record.service.readOwnPracticeAuthorization(member.actor.headers, practiceScope(record, member));
    async function practiceCommand(record, member = record.primary) {
      const status = await readPractice(record, member);
      assert.ok(status.expected, 'The controlled fictional return must be ready for practice confirmation.');
      return { taxFilingCaseId: record.caseId, taxpayerSubjectId: member.subjectId,
        expectedViewer: expectedViewer(member.actor), requestId: randomUUID(), expected: status.expected, confirmed: true };
    }
    async function practiceRows(record) {
      const authorizations = (await owner.query(`SELECT * FROM identity_practice_authorization
        WHERE tax_filing_case_id=$1 ORDER BY confirmed_at,id`, [record.caseId])).rows;
      const commands = (await owner.query(`SELECT c.* FROM identity_practice_authorization_command c
        JOIN identity_practice_authorization a ON a.id=c.authorization_id
        WHERE a.tax_filing_case_id=$1 ORDER BY c.created_at,c.request_id`, [record.caseId])).rows;
      return { authorizations, commands };
    }

    await practice.test('a Texas practice confirmation survives a fresh service without ID evidence or a signature', async () => {
      const record = await practiceCase();
      assert.deepEqual(record.control.current.snapshot.version.results, texasResults);
      assert.equal(record.control.current.snapshot.version.agreedPreparationFeeCents, null);
      const command = await practiceCommand(record);
      const result = await record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers, command);
      assert.equal(result.requestId, command.requestId);
      assert.equal(result.receipt.requestId, command.requestId);
      assert.equal(result.receipt.kind, 'practice-only');
      assert.equal(result.receipt.identityProofing, 'not-performed');
      assert.equal(result.receipt.signature, 'not-created');
      assert.deepEqual(result.receipt.expected, command.expected);
      assert.equal(result.status.state, 'practice-recorded');
      assert.notEqual(result.receipt.expected.returnCopy.artifactVersionId, result.receipt.expected.form8879.artifactVersionId);
      assert.notEqual(result.receipt.expected.returnCopy.sha256, result.receipt.expected.form8879.sha256);
      const fresh = runtime.createPracticeAuthorizationService(record.reader);
      const reopened = await fresh.readOwnPracticeAuthorization(record.primary.actor.headers, practiceScope(record));
      assert.deepEqual(reopened.currentReceipt, result.receipt);
      const rows = await practiceRows(record);
      assert.equal(rows.authorizations.length, 1); assert.equal(rows.commands.length, 1);
      assert.equal(rows.authorizations[0].actor_user_id, record.primary.actor.userId);
      assert.equal(rows.authorizations[0].actor_session_id, record.primary.actor.sessionId);
      assert.ok(!JSON.stringify(rows).includes(record.primary.actor.token));
      const identity = await counts(record.caseId);
      assert.equal(identity.inputs + identity.evidence + identity.submissions + identity.decisions, 0);
    });

    await practice.test('each bound spouse saves only their own practice confirmation', async () => {
      // This checks subject isolation; it does not validate joint tax figures.
      const record = await practiceCase({ joint: true });
      const [primary, spouse] = record.members;
      const primaryCommand = await practiceCommand(record, primary);
      const spouseCommand = await practiceCommand(record, spouse);
      const first = await record.service.confirmOwnPracticeAuthorization(primary.actor.headers, primaryCommand);
      const spouseBefore = await readPractice(record, spouse);
      assert.equal(spouseBefore.currentReceipt, null);
      assert.equal(spouseBefore.state, 'ready');
      await denied(() => record.service.confirmOwnPracticeAuthorization(primary.actor.headers,
        { ...spouseCommand, expectedViewer: expectedViewer(primary.actor) }), 'TAX_FILING_CASE_ACCESS_DENIED', 403);
      const second = await record.service.confirmOwnPracticeAuthorization(spouse.actor.headers, spouseCommand);
      assert.notEqual(first.receipt.id, second.receipt.id);
      assert.equal(first.receipt.expected.taxpayerSubjectId, primary.subjectId);
      assert.equal(second.receipt.expected.taxpayerSubjectId, spouse.subjectId);
      assert.deepEqual((await readPractice(record, primary)).currentReceipt, first.receipt);
      assert.equal((await practiceRows(record)).authorizations.length, 2);
    });

    const practiceSelection = record => ({ taxFilingCaseId: record.caseId,
      returnVersionId: record.control.current.snapshot.version.returnVersionId,
      reviewRevision: record.control.current.snapshot.reviewRevision });
    const entryInput = (record, member = record.primary) => ({ ...practiceSelection(record), expectedViewer: expectedViewer(member.actor) });

    await applyPracticeVerificationFixture(owner);
    if (process.env.JAMBO_TEST_SECTION === 'practice-intake') {
      await practice.test('protected adult inputs stay separate through review, verification and confirmation', async proof => {
        const { localPracticeVerification, practiceAdultInputDecision, modlet } = await loadPracticeVerificationModule();
        const record = await practiceCase({ joint: true });
        const [primary, spouse] = record.members;
        const sources = new Map();
        const select = member => ({ taxFilingCaseId: record.caseId, taxYear: 2026, taxpayerSubjectId: member.subjectId,
          taxpayerUserId: member.actor.userId, identityInputRevision: 1, signerGrantId: member.grantId });
        // The real collection route remains creator-only. Model each adult's
        // separate private record and use permission without entering an SSN.
        await denied(() => bind(spouse.actor, record.caseId));
        for (const member of record.members) {
          const subject = { taxFilingCaseId: record.caseId, taxYear: 2026, taxpayerSubjectId: member.subjectId };
          const actor = member.actor.userId;
          await owner.query(`UPDATE identity_review_subject SET current_input_revision=1,revision=revision+1
            WHERE id=$1 AND taxpayer_user_id=$2`, [member.subjectId, actor]);
          await issuePracticeGrant(record, member, record.control.current.snapshot, 1);
          sources.set(member.subjectId, practiceAdultSource(subject, actor, member.grantId));
        }
        const first = sources.get(primary.subjectId), second = sources.get(spouse.subjectId);
        const expected = select(primary);
        for (const kind of ['submission', 'evidence', 'decision']) {
          const missing = structuredClone(first);
          missing.approval[kind].id = '';
          if (kind === 'submission') missing.approval.decision.submissionId = '';
          if (kind === 'evidence') missing.permit.evidenceVersionId = missing.approval.submission.evidenceVersionId = '';
          assert.deepEqual(practiceAdultInputDecision(expected, missing), { state: 'unavailable' });
        }
        for (const changed of [null, second, { ...first, filingDetails: second.filingDetails }, { ...first, permit: null },
          { ...first, permit: { ...first.permit, purpose: 'document_collection' } },
          { ...first, permit: { ...first.permit, signerGrantId: spouse.grantId } },
          { ...first, approval: { ...first.approval, hasIdentityHold: true } },
          { ...first, approval: { ...first.approval, evidence: { ...first.approval.evidence, safetyState: 'pending' } } },
          { ...first, approval: { ...first.approval, currentInputRevision: 2 } }]) {
          assert.deepEqual(practiceAdultInputDecision(expected, changed), { state: 'unavailable' });
        }
        const read = member => record.service.readOwnPracticeAuthorizationEntry(member.actor.headers, entryInput(record, member));
        const use = quiz => {
          record.quiz = quiz;
          record.service = runtime.createPracticeAuthorizationService(record.reader, quiz);
        };
        use(localPracticeVerification());
        assert.equal((await read(primary)).verification.step, 'blocked');
        use(localPracticeVerification(async (transaction, selection) => {
          assert.equal(typeof transaction.select, 'function');
          const member = record.members.find(item => item.subjectId === selection.taxpayerSubjectId);
          assert.deepEqual(selection, select(member));
          return sources.get(selection.taxpayerSubjectId);
        }));
        first.filingDetails.streetAddressPresent = first.filingDetails.fullSsnPresent = false;
        assert.deepEqual(practiceAdultInputDecision(expected, first), { state: 'incomplete', missing: ['streetAddress', 'ssn'] });
        assert.equal((await read(primary)).verification.step, 'blocked');
        first.filingDetails.streetAddressPresent = true;
        assert.deepEqual(practiceAdultInputDecision(expected, first), { state: 'incomplete', missing: ['ssn'] });
        first.filingDetails.fullSsnPresent = true;
        assert.equal(practiceAdultInputDecision(expected, first).state, 'practice-only');
        proof.diagnostic('The collection route still denied spouse binding. Each fictional record required its own use permission, valid ID review, address and full SSN availability.');
        const attempt = { attemptId: randomUUID(), organizationId: 'fictional', openedAt: new Date('2026-12-15T12:00:00Z'),
          expiresAt: new Date('2026-12-15T12:10:00Z') };
        const now = new Date('2026-12-15T12:01:00Z');
        const start = modlet.modletPracticeStart(attempt.attemptId);
        assert.deepEqual(start, { method: 'POST', path: '/v1/journeys', body: { flow: 'kba', target_age: 21, country: 'US',
          metadata: { user_id: attempt.attemptId }, prefill: { first_name: 'Practice', last_name: 'Example',
            email: `practice-${attempt.attemptId}@example.invalid` } } });
        assert.equal(modlet.modletPracticeStart('an email or raw identifier'), null);
        const ready = { id: 'jrn_practice', env: 'test', status: 'READY' };
        const journey = modlet.modletPracticeJourney(attempt, { status: 201, body: ready });
        for (const invalid of [{ ...ready, env: 'live' }, { ...ready, env: undefined },
          { ...ready, id: '../unexpected' }, { ...ready, status: 'PENDING_ACCESS' }]) {
          assert.equal(modlet.modletPracticeJourney(attempt, { status: 201, body: invalid }), null);
        }
        assert.deepEqual(modlet.modletPracticeRead(journey), { method: 'GET', path: '/v1/journeys/jrn_practice' });
        const reply = { ...ready, flow: 'kba', metadata: start.body.metadata, org_id: 'fictional',
          created_at: attempt.openedAt.toISOString(), status: 'COMPLETED', result: 'passed' };
        const result = (changes, time = now, status = 200) =>
          modlet.modletPracticeResult(journey, { status, body: { ...reply, ...changes } }, time);
        assert.equal(result({}), 'practice-ready');
        assert.equal(result({ status: 'FAILED', result: 'failed' }), 'failed');
        assert.equal(result({ status: 'IN_PROGRESS', result: null }), 'pending');
        for (const change of [{ id: 'jrn_otherspouse' }, { metadata: { user_id: randomUUID() } }, { env: 'live' },
          { flow: 'age_verification' }, { status: 'EXPIRED' }, { status: 'IN_PROGRESS' }, { result: undefined },
          { expires_at: now.toISOString() }, { org_id: 'another' }, { org_id: 'fictional ' }, { event: 'journey.verification.event' }]) {
          assert.equal(result(change), 'unavailable');
        }
        assert.equal(result({}, attempt.expiresAt), 'unavailable');
        assert.equal(result({}, now, 402), 'unavailable');
        assert.equal(modlet.simulateModletQuiz(attempt, false, now), 'failed');
        proof.diagnostic('Offline Modlet examples only. Test-mode completion advanced practice. Crossed IDs, live, expired, incomplete and notification-only replies could not pass.');
        async function reviewAndPass(member) {
          const { expected, verification } = await read(member);
          assert.equal(verification.step, 'review');
          for (const file of [expected.returnCopy, expected.form8879]) {
            await practicePdf({ record, copies }, member, new URLSearchParams({ ...practiceSelection(record),
              practice: '1', artifactVersionId: file.artifactVersionId }));
          }
          const entry = entryInput(record, member);
          const question = (await record.service.acknowledgePracticeReview(member.actor.headers,
            { entry, reviewId: verification.reviewId, reviewed: true })).verification;
          assert.equal(question.step, 'question');
          const result = await record.service.answerPracticeQuiz(member.actor.headers,
            { entry, attemptId: question.attemptId, answer: question.city });
          assert.equal(result.verification.step, 'passed');
          return question.attemptId;
        }
        const save = async member => record.service.confirmOwnPracticeAuthorization(member.actor.headers, await practiceCommand(record, member));
        assert.notEqual(await reviewAndPass(primary), await reviewAndPass(spouse));
        first.permit.current = false;
        await denied(() => save(primary), 'PRACTICE_VERIFICATION_UNAVAILABLE', 409);
        assert.equal((await read(primary)).verification.step, 'blocked');
        await save(spouse);
        first.permit.current = true;
        first.permit.revision++;
        assert.equal((await read(primary)).verification.step, 'review');
        await denied(() => save(primary), 'PRACTICE_VERIFICATION_UNAVAILABLE', 409);
        await reviewAndPass(primary);
        first.filingDetails.revision++;
        assert.equal((await read(primary)).verification.step, 'blocked');
        first.permit.filingDetailsRevision = first.filingDetails.revision;
        assert.equal((await read(primary)).verification.step, 'review');
        await denied(() => save(primary), 'PRACTICE_VERIFICATION_UNAVAILABLE', 409);
        await reviewAndPass(primary);
        await save(primary);
        const saved = (await practiceRows(record)).authorizations;
        assert.equal(saved.length, 2);
        assert.deepEqual(new Set(saved.map(row => row.actor_user_id)), new Set(record.members.map(item => item.actor.userId)));
        for (const row of saved) {
          assert.equal(row.identity_proofing, 'not-performed');
          assert.equal(row.signature, 'not-created');
          for (const source of sources.values()) {
            for (const id of [source.filingDetails.id, source.permit.id, source.approval.evidence.id]) {
              assert.ok(!JSON.stringify(row).includes(id));
            }
          }
        }
        proof.diagnostic('Withdrawing one permission stopped only that signer. Replacing details required a fresh review and check. Both separate receipts excluded private references and claimed no proofing or signature.');
      });
    }
    if (process.env.JAMBO_TEST_SECTION === 'durable-verification') {
      await practice.test('durable verification keeps failures per signer and expires progress on a changed approval', async proof => {
        const record = await practiceCase({ joint: true });
        const [primary, spouse] = record.members;
        async function reload() {
          // Recompile into a fresh module cache. No state from a previous verifier is supplied.
          record.quiz = (await loadPracticeVerificationModule()).localPracticeVerification();
          record.service = runtime.createPracticeAuthorizationService(record.reader, record.quiz);
        }
        const read = member => record.service.readOwnPracticeAuthorizationEntry(member.actor.headers, entryInput(record, member));
        const open = (member, artifact) => practicePdf({ record, copies }, member,
          new URLSearchParams({ ...practiceSelection(record), practice: '1', artifactVersionId: artifact.artifactVersionId }));
        const acknowledge = (member, reviewId) => record.service.acknowledgePracticeReview(member.actor.headers,
          { entry: entryInput(record, member), reviewId, reviewed: true });
        const answer = (member, question, correct = true) => record.service.answerPracticeQuiz(member.actor.headers,
          { entry: entryInput(record, member), attemptId: question.attemptId,
            answer: correct ? question.city : question.city === 'Austin' ? 'Dallas' : 'Austin' });
        const confirm = async member => record.service.confirmOwnPracticeAuthorization(member.actor.headers, await practiceCommand(record, member));
        const events = async member => (await pool.query(`SELECT * FROM identity_practice_verification_event
          WHERE tax_filing_case_id=$1 AND taxpayer_subject_id=$2 ORDER BY recorded_at`, [record.caseId, member.subjectId])).rows;
        async function review(member) {
          const { expected, verification } = await read(member);
          assert.equal(verification.step, 'review');
          await Promise.all([open(member, expected.returnCopy), open(member, expected.form8879)]);
          return (await acknowledge(member, verification.reviewId)).verification;
        }
        await reload();
        const [initial, duplicate] = await Promise.all([read(primary), read(primary)]);
        assert.equal(initial.verification.step, 'review');
        assert.deepEqual(initial.verification, duplicate.verification);
        let reachedFinalCheck = false;
        record.control.finalCheck = async ({ transaction }) => {
          const provisional = await transaction.execute(sql`SELECT kind FROM identity_practice_verification_event
            WHERE tax_filing_case_id=${record.caseId}::uuid AND kind='return-delivered'`);
          assert.equal(provisional.rows.length, 1);
          reachedFinalCheck = true;
          record.control.sourceCondition = false;
        };
        await denied(() => open(primary, initial.expected.returnCopy));
        assert.equal(reachedFinalCheck, true);
        record.control.sourceCondition = true;
        assert.deepEqual((await events(primary)).map(row => row.kind), ['review-started']);
        await Promise.all([open(primary, initial.expected.returnCopy), open(primary, initial.expected.returnCopy)]);
        await reload();
        const partial = (await read(primary)).verification;
        assert.deepEqual(partial, { ...initial.verification, returnOpened: true });
        await denied(() => acknowledge(primary, partial.reviewId), 'PRACTICE_VERIFICATION_UNAVAILABLE', 409);
        await open(primary, initial.expected.form8879);
        const [first, repeated] = await Promise.all([acknowledge(primary, partial.reviewId), acknowledge(primary, partial.reviewId)]);
        assert.equal(first.verification.step, 'question');
        assert.deepEqual(repeated.verification, first.verification);
        assert.deepEqual((await events(primary)).map(row => row.kind),
          ['review-started', 'return-delivered', 'form-delivered', 'reviewed', 'attempt-started']);
        const attempts = await Promise.allSettled([answer(primary, first.verification, false), answer(primary, first.verification, false)]);
        const refused = attempts.filter(item => item.status === 'rejected');
        assert.equal(refused.length, 1);
        assert.ok(code('PRACTICE_VERIFICATION_UNAVAILABLE', 409)(refused[0].reason));
        await reload();
        const next = (await read(primary)).verification;
        assert.equal(next.failures, 1);
        assert.deepEqual(next, attempts.find(item => item.status === 'fulfilled').value.verification);
        assert.notEqual(next.attemptId, first.verification.attemptId);
        proof.diagnostic('A lost approval rolled back the provisional PDF event. Repeated opens and reviews kept one question. Two concurrent wrong answers counted once.');

        // Only the private fixture owner can age a synthetic attempt without waiting ten minutes.
        await owner.query(`UPDATE identity_practice_verification_event SET recorded_at=recorded_at-interval '11 minutes',
          expires_at=expires_at-interval '11 minutes' WHERE attempt_id=$1 AND kind='attempt-started'`, [next.attemptId]);
        await denied(() => answer(primary, next), 'PRACTICE_VERIFICATION_UNAVAILABLE', 409);
        const resumed = (await read(primary)).verification;
        assert.equal(resumed.failures, 1);
        assert.notEqual(resumed.attemptId, next.attemptId);
        const third = (await answer(primary, resumed, false)).verification;
        assert.equal(third.failures, 2);
        const secondLogin = { ...primary, actor: await anotherPracticeSession(primary.actor) };
        assert.notEqual(secondLogin.actor.sessionId, primary.actor.sessionId);
        const last = await review(secondLogin);
        assert.equal(last.failures, 2);
        assert.notEqual(last.attemptId, third.attemptId);
        assert.equal((await answer(secondLogin, last, false)).verification.step, 'locked');
        await reload();
        assert.equal((await read(primary)).verification.step, 'locked');
        const heldHistory = await events(primary);
        assert.deepEqual((await answer(primary, third)).verification, { step: 'locked' });
        await denied(() => confirm(primary), 'PRACTICE_VERIFICATION_UNAVAILABLE', 409);
        assert.deepEqual(await events(primary), heldHistory);
        assert.deepEqual(await practiceRows(record), { authorizations: [], commands: [] });
        const own = await review(spouse);
        assert.equal(own.failures, 0);
        assert.equal((await answer(spouse, own)).verification.step, 'passed');
        await reload();
        assert.equal((await read(spouse)).verification.step, 'passed');
        const oldRows = await events(primary);
        assert.deepEqual(oldRows.filter(row => row.kind === 'failed').map(row => row.failure_number), [1, 2, 3]);
        const stored = JSON.stringify(oldRows);
        assert.doesNotMatch(stored, /Austin|Dallas|Alex Example|Sam Example/);
        for (const person of [primary, secondLogin]) assert.ok(!stored.includes(person.actor.sessionId));
        proof.diagnostic('Expiry rejected the old answer. A second native session retained two misses. The third miss stopped both sessions for that person while the spouse passed independently.');

        const changed = requestPracticeChanges(record, record.control.current.snapshot);
        record.control.current.currentSource = practiceSource();
        const replacement = practiceReturn(record, changed);
        record.control.current.snapshot = replacement;
        for (const member of record.members) await issuePracticeGrant(record, member, replacement);
        await reload();
        assert.equal((await read(primary)).verification.step, 'locked');
        const fresh = (await read(spouse)).verification;
        assert.equal(fresh.step, 'review');
        assert.equal(fresh.returnOpened || fresh.formOpened, false);
        await denied(() => confirm(spouse), 'PRACTICE_VERIFICATION_UNAVAILABLE', 409);
        const newQuestion = await review(spouse);
        assert.equal((await answer(spouse, newQuestion)).verification.step, 'passed');
        await reload();
        await confirm(spouse);
        assert.equal((await practiceRows(record)).authorizations.length, 1);
        assert.deepEqual(await events(primary), oldRows);
        for (const statement of ['UPDATE identity_practice_verification_event SET failure_number=NULL WHERE false',
          'DELETE FROM identity_practice_verification_event WHERE false', 'TRUNCATE identity_practice_verification_event']) {
          await assert.rejects(pool.query(statement), error => error.code === '42501');
        }
        proof.diagnostic('Replacement preserved the hold and cleared the other pass. Fresh review and verification allowed one practice receipt. The fixture role could not update, delete or truncate events.');
      });
    }
    await practice.test('joint verification requires each spouse to pass on the approved pair before saving', async journey => {
      const { createFictionalPracticeVerification } = await loadPracticeVerificationModule();
      const quiz = createFictionalPracticeVerification();
      const record = await practiceCase({ joint: true, results: [{ jurisdiction: 'federal', outcome: 'refund', amountCents: 125000 }] });
      record.quiz = quiz;
      record.service = runtime.createPracticeAuthorizationService(record.reader, quiz);
      const handler = runtime.createIdentityRequestHandler({ origin: runtime.caseRequestOrigin, audience: 'client',
        async getPracticeServices() { return record.service; } });
      const endpoint = '/api/account/identity-review?practice=authorization';
      const post = (member, envelope) => handler(request(member.actor, endpoint, envelope));
      const [primary, spouse] = record.members;
      const clients = await loadIdentityReviewClientModules();
      const entries = record.members.map(member => entryInput(record, member));
      const controls = record.members.map(member => clients.createPracticeAuthorizationController(
        clients.createPracticeAuthorizationClient({ fetch(path, options) {
          assert.equal(path, endpoint);
          return post(member, JSON.parse(options.body));
        } })));
      const [first, second] = controls;
      const status = control => control.getSnapshot().status;
      for (const [index, control] of controls.entries()) {
        await control.open(entries[index]);
        const review = status(control).verification;
        assert.deepEqual(review, { step: 'review', reviewId: review.reviewId, returnOpened: false, formOpened: false });
        await control.answerQuiz('Austin');
        assert.equal(status(control).verification.step, 'review');
        control.setConfirmed(true);
        assert.equal(control.getSnapshot().confirmed, false);
      }
      assert.deepEqual(status(first).expected.returnCopy, status(second).expected.returnCopy);
      assert.deepEqual(status(first).expected.form8879, status(second).expected.form8879);
      const reviewIds = controls.map(control => status(control).verification.reviewId);
      assert.notEqual(reviewIds[0], reviewIds[1]);
      const acknowledge = (member, reviewId, extra = {}) => post(member, { operation: 'review',
        input: { entry: entryInput(record, member), reviewId, reviewed: true, ...extra } });
      assert.equal((await acknowledge(primary, reviewIds[0])).status, 409);
      assert.equal((await acknowledge(primary, reviewIds[0], { returnOpened: true, formOpened: true })).status, 400);
      assert.equal((await post(spouse, { operation: 'verify', input: {
        entry: entries[1], attemptId: reviewIds[0], answer: 'Austin' } })).status, 409);
      async function reviewPair(index) {
        const member = record.members[index], control = controls[index];
        const { expected, verification } = status(control);
        const invalidCopy = new URLSearchParams({ ...practiceSelection(record), practice: '1',
          artifactVersionId: expected.form8879.artifactVersionId });
        let requestedCopy;
        const damaged = { get(id) { requestedCopy = id; return Buffer.from('damaged'); } };
        await denied(() => practicePdf({ record, copies: damaged }, member, invalidCopy), 'TAX_FILING_CASE_OPERATION_UNAVAILABLE', 500);
        assert.equal(requestedCopy, expected.form8879.artifactVersionId);
        const open = artifactVersionId => practicePdf({ record, copies }, member,
          new URLSearchParams({ ...practiceSelection(record), practice: '1', artifactVersionId }));
        await open(expected.returnCopy.artifactVersionId);
        await control.refresh();
        assert.equal(status(control).verification.returnOpened, true);
        assert.equal(status(control).verification.formOpened, false);
        assert.equal((await acknowledge(member, verification.reviewId)).status, 409);
        await open(expected.form8879.artifactVersionId);
        await control.refresh();
        assert.equal(status(control).verification.step, 'review');
        assert.equal(status(control).verification.formOpened, true);
        const fresh = runtime.createPracticeAuthorizationService(record.reader, createFictionalPracticeVerification());
        assert.deepEqual((await fresh.readOwnPracticeAuthorizationEntry(member.actor.headers, entryInput(record, member))).verification,
          status(control).verification);
        assert.equal((await acknowledge(member, status(controls[1 - index]).verification.reviewId ?? reviewIds[1 - index])).status, 409);
        await control.acknowledgeReview();
        assert.equal(status(control).verification.step, 'question');
      }
      const early = await practiceCommand(record, spouse);
      assert.equal((await post(spouse, { operation: 'confirm', input: early })).status, 409);
      assert.equal((await practiceRows(record)).authorizations.length, 0);
      journey.diagnostic('Both accounts started with no quiz. Forged opening flags, early verification and early save were refused.');

      const wrongCity = city => city === 'Austin' ? 'Dallas' : 'Austin';
      if (process.env.JAMBO_TEST_SECTION === 'joint-practice') {
        await showJointVerification(journey, { record, entries, endpoint, post, wrongCity, copies });
      } else {
        await reviewPair(0);
        await reviewPair(1);
        await second.answerQuiz(wrongCity(status(second).verification.city));
        await second.refresh();
        assert.equal(status(second).verification.failures, 1);
        for (const control of [second, first]) {
          await control.answerQuiz(status(control).verification.city);
          assert.equal(status(control).verification.step, 'passed');
          control.setConfirmed(true);
          await control.confirm();
        }
      }
      const original = await practiceRows(record);
      assert.equal(original.authorizations.length, 2);
      assert.equal(new Set(original.authorizations.map(row => row.actor_user_id)).size, 2);
      for (const [index, control] of controls.entries()) {
        await control.refresh();
        const receipt = status(control).currentReceipt;
        assert.equal(receipt.expected.taxpayerSubjectId, record.members[index].subjectId);
        assert.equal(receipt.kind, 'practice-only');
        assert.equal(receipt.signature, 'not-created');
        assert.equal(receipt.identityProofing, 'not-performed');
        const retry = await practiceCommand(record, record.members[index]);
        retry.requestId = receipt.requestId;
        const replay = await post(record.members[index], { operation: 'confirm', input: retry });
        assert.equal((await replay.json()).data.receipt.id, receipt.id);
      }
      assert.deepEqual(await practiceRows(record), original);
      journey.diagnostic('Both fictional quizzes passed separately. Reopening and retrying kept exactly two practice receipts.');
      const changed = requestPracticeChanges(record, record.control.current.snapshot);
      record.control.current.currentSource = practiceSource();
      const replacement = practiceReturn(record, changed);
      record.control.current.snapshot = replacement;
      for (const [index, member] of record.members.entries()) {
        await issuePracticeGrant(record, member, replacement);
        await controls[index].open(entryInput(record, member));
        const current = status(controls[index]);
        assert.equal(current.state, 'return-changed');
        assert.equal(current.currentReceipt, null);
        assert.ok(current.latestReceipt);
        assert.equal(current.verification.step, 'review');
        assert.equal(current.verification.returnOpened || current.verification.formOpened, false);
        assert.equal((await acknowledge(member, reviewIds[index])).status, 409);
        assert.notEqual(current.expected.form8879.artifactVersionId, current.latestReceipt.expected.form8879.artifactVersionId);
        assert.equal((await post(member, { operation: 'confirm', input: await practiceCommand(record, member) })).status, 409);
      }
      await reviewPair(0);
      await second.refresh();
      assert.equal(status(second).verification.returnOpened || status(second).verification.formOpened, false);
      await reviewPair(1);
      const primaryQuiz = status(first).verification;
      assert.notEqual(primaryQuiz.attemptId, status(second).verification.attemptId);
      const crossAnswer = { entry: entryInput(record, spouse), attemptId: primaryQuiz.attemptId, answer: primaryQuiz.city };
      assert.equal((await post(spouse, { operation: 'verify', input: crossAnswer })).status, 409);
      assert.equal((await post(spouse, { operation: 'verify', input: { ...crossAnswer, passed: true } })).status, 400);
      for (let attempt = 0; attempt < 3; attempt++) {
        const question = status(first).verification;
        const input = { entry: entryInput(record, primary), attemptId: question.attemptId, answer: wrongCity(question.city) };
        await first.answerQuiz(input.answer);
        if (!attempt) assert.equal((await post(primary, { operation: 'verify', input })).status, 409);
        await first.refresh();
        if (attempt < 2) assert.equal(status(first).verification.failures, attempt + 1);
      }
      assert.equal(status(first).verification.step, 'locked');
      assert.equal((await post(primary, { operation: 'confirm', input: await practiceCommand(record, primary) })).status, 409);
      await second.answerQuiz(status(second).verification.city);
      assert.equal(status(second).verification.step, 'passed');
      assert.deepEqual(await practiceRows(record), original);
      journey.diagnostic('A replacement required fresh checks for both. Three misses locked one spouse only. Earlier receipts survived.');
      for (const control of controls) control.dispose();
    });

    await practice.test('fictional evidence is rechecked before a fresh confirmation is retained', async () => {
      const record = await practiceCase({ joint: true });
      const command = await practiceCommand(record, record.members[1]);
      let checks = 0;
      let decisions = ['signer-proof-unavailable'];
      const service = runtime.createPracticeAuthorizationService(record.reader, async (context, expected) => {
        assert.equal(context.actor.userId, record.members[1].actor.userId);
        assert.deepEqual(expected, command.expected);
        checks++;
        return decisions.shift();
      });
      const confirm = () => service.confirmOwnPracticeAuthorization(record.members[1].actor.headers, command);
      await denied(confirm, 'PRACTICE_VERIFICATION_UNAVAILABLE', 409);
      assert.deepEqual(await practiceRows(record), { authorizations: [], commands: [] });
      decisions = ['practice-ready', 'signer-proof-unavailable'];
      await denied(confirm, 'PRACTICE_VERIFICATION_UNAVAILABLE', 409);
      assert.deepEqual(await practiceRows(record), { authorizations: [], commands: [] });
      decisions = ['practice-ready', 'practice-ready'];
      const saved = await confirm();
      assert.equal(saved.receipt.kind, 'practice-only');
      assert.equal(saved.receipt.identityProofing, 'not-performed');
      assert.equal(saved.receipt.signature, 'not-created');
      assert.deepEqual((await confirm()).receipt, saved.receipt);
      assert.equal(checks, 5);
    });

    await practice.test('only the current pending signer can supply the capture writer with an exact request', async () => {
      const record = await practiceCase({ joint: true });
      const [primary, spouse] = record.members;
      const selection = practiceSelection(record);
      let writes = 0;
      const writer = async (_transaction, expected, recipientUserId) => {
        writes++;
        assert.equal(expected.approvalEventId, record.control.current.snapshot.approval.eventId);
        assert.equal(expected.form8879.artifactVersionId, record.control.current.snapshot.version.form8879.artifactVersionId);
        return { taxpayerSubjectId: expected.taxpayerSubjectId, signerGrantId: expected.signerGrantId, recipientUserId };
      };
      const capture = (member, selected = selection) =>
        record.service.withOwnPracticeSigningRequest(member.actor.headers, selected, writer);
      for (const member of [primary, spouse]) {
        assert.deepEqual(await capture(member), { taxpayerSubjectId: member.subjectId,
          signerGrantId: member.grantId, recipientUserId: member.actor.userId });
      }
      const unrelated = await person();
      await denied(() => capture({ actor: unrelated }), 'TAX_FILING_CASE_ACCESS_DENIED', 403);
      await denied(() => capture(spouse, { ...selection, reviewRevision: selection.reviewRevision + 1 }),
        'PRACTICE_AUTHORIZATION_CHANGED', 409);
      await record.service.confirmOwnPracticeAuthorization(spouse.actor.headers, await practiceCommand(record, spouse));
      assert.equal(await capture(spouse), null);
      assert.equal(writes, 2);
    });

    await practice.test('practice entry discovers only the native account grant for the displayed return and review', async () => {
      const record = await practiceCase({ joint: true });
      for (const member of record.members) {
        const status = await record.service.readOwnPracticeAuthorizationEntry(member.actor.headers, entryInput(record, member));
        assert.equal(status.state, 'ready');
        assert.equal(status.taxpayerSubjectId, member.subjectId);
        assert.equal(status.expected.signerGrantId, member.grantId);
        assert.equal(status.expected.reviewRevision, record.control.current.snapshot.reviewRevision);
      }
      const stale = await record.service.readOwnPracticeAuthorizationEntry(record.primary.actor.headers,
        { ...entryInput(record), reviewRevision: entryInput(record).reviewRevision + 1 });
      assert.equal(stale.expected, null);
      const other = await person();
      await denied(() => record.service.readOwnPracticeAuthorizationEntry(other.headers,
        { ...entryInput(record), expectedViewer: expectedViewer(other) }), 'TAX_FILING_CASE_ACCESS_DENIED', 403);
      await denied(() => record.service.readOwnPracticeAuthorizationEntry(record.primary.actor.headers,
        { ...entryInput(record), expectedViewer: expectedViewer(other) }), 'TAX_FILING_CASE_ACCESS_DENIED', 403);
      assert.deepEqual(await practiceRows(record), { authorizations: [], commands: [] });
    });

    await practice.test('practice PDF admission limits each native signer to the current pair and rechecks before returning', async () => {
      const record = await practiceCase({ joint: true });
      const selection = practiceSelection(record);
      const captures = [];
      const read = (transaction, expected, viewer) => {
        assert.equal(typeof transaction.select, 'function');
        captures.push({ expected, viewer });
        return Promise.resolve(expected.returnCopy.artifactVersionId);
      };
      const readFor = (actor, input = selection, callback = read) =>
        record.service.withOwnPracticeAuthorizationArtifact(actor.headers, input, callback);
      for (const member of record.members) {
        assert.equal(await readFor(member.actor), record.control.current.snapshot.version.returnCopy.artifactVersionId);
        const { expected, viewer } = captures.at(-1);
        assert.deepEqual(viewer, expectedViewer(member.actor));
        assert.equal(expected.taxpayerSubjectId, member.subjectId);
        assert.equal(expected.signerGrantId, member.grantId);
        assert.equal(expected.form8879.artifactVersionId, record.control.current.snapshot.version.form8879.artifactVersionId);
      }
      assert.equal(captures.length, 2);
      await denied(() => readFor(record.primary.actor, { ...selection, reviewRevision: selection.reviewRevision + 1 }),
        'PRACTICE_AUTHORIZATION_CHANGED', 409);
      const other = await person();
      await denied(() => readFor(other), 'TAX_FILING_CASE_ACCESS_DENIED', 403);
      assert.equal(captures.length, 2);
      await denied(() => readFor(record.members[1].actor, selection, (transaction, expected, viewer) => {
        record.control.sourceCondition = false;
        return read(transaction, expected, viewer);
      }), 'FORBIDDEN', 403);
      assert.equal(captures.length, 3);
      assert.deepEqual(await practiceRows(record), { authorizations: [], commands: [] });
    });

    await practice.test('practice entry refuses missing or ambiguous explicit grants without issuing a grant', async () => {
      const record = await practiceCase(), input = entryInput(record);
      await owner.query(`UPDATE identity_practice_signer_grant SET revoked_at=clock_timestamp(),revision=revision+1 WHERE id=$1`,
        [record.primary.grantId]);
      await denied(() => record.service.readOwnPracticeAuthorizationEntry(record.primary.actor.headers, input),
        'TAX_FILING_CASE_ACCESS_DENIED', 403);
      await issuePracticeGrant(record, record.primary, record.control.current.snapshot);
      await owner.query(`INSERT INTO identity_practice_signer_grant
        (id,tax_filing_case_id,taxpayer_subject_id,actor_user_id,return_version_id,authorization_document_version_id,identity_input_revision)
        VALUES($1,$2,$3,$4,$5,$6,0)`, [randomUUID(), record.caseId, record.primary.subjectId,
        record.primary.actor.userId, input.returnVersionId, record.control.current.snapshot.version.form8879.artifactVersionId]);
      await denied(() => record.service.readOwnPracticeAuthorizationEntry(record.primary.actor.headers, input),
        'TAX_FILING_CASE_ACCESS_DENIED', 403);
      assert.deepEqual(await practiceRows(record), { authorizations: [], commands: [] });
    });

    await practice.test('disabled practice and ordinary collection reject bodies before reading either payload', async () => {
      const record = await practiceCase(); let lookups = 0;
      const handler = runtime.createIdentityRequestHandler({ origin: runtime.caseRequestOrigin, audience: 'client',
        async getPracticeServices() { lookups++; return undefined; } });
      const ordinary = request(record.primary.actor, '/api/account/identity-review',
        { operation: 'submit', input: { legalName: 'Fictional private value', dateOfBirth: '2000-01-01' } });
      assert.equal((await handler(ordinary)).status, 503); assert.equal(ordinary.bodyUsed, false); assert.equal(lookups, 0);
      const practiceRequest = request(record.primary.actor, '/api/account/identity-review?practice=authorization',
        { operation: 'read', input: entryInput(record) });
      const unavailable = await handler(practiceRequest);
      assert.equal(unavailable.status, 503);
      assert.deepEqual(await unavailable.json(), { code: 'PRACTICE_AUTHORIZATION_UNAVAILABLE' });
      assert.equal(practiceRequest.bodyUsed, false); assert.equal(lookups, 1);
      for (const query of ['practice=authorization&practice=authorization', 'practice=authorization&extra=value', 'practice=other']) {
        const invalid = request(record.primary.actor, `/api/account/identity-review?${query}`, { operation: 'read', input: entryInput(record) });
        assert.equal((await handler(invalid)).status, 400); assert.equal(invalid.bodyUsed, false);
      }
      assert.equal(lookups, 1);
    });

    await practice.test('the same Identity transport reads and confirms practice only under its explicit server adapter', async () => {
      const record = await practiceCase();
      const handler = runtime.createIdentityRequestHandler({ origin: runtime.caseRequestOrigin, audience: 'client',
        async getPracticeServices() { return record.service; } });
      const endpoint = '/api/account/identity-review?practice=authorization';
      const readResponse = await handler(request(record.primary.actor, endpoint, { operation: 'read', input: entryInput(record) }));
      assert.equal(readResponse.status, 200); assert.equal(readResponse.headers.get('cache-control'), 'private, no-store');
      const { data: shown } = await readResponse.json();
      const command = { taxFilingCaseId: record.caseId, taxpayerSubjectId: shown.taxpayerSubjectId,
        expectedViewer: expectedViewer(record.primary.actor), requestId: randomUUID(), expected: shown.expected, confirmed: true };
      const confirmed = await handler(request(record.primary.actor, endpoint, { operation: 'confirm', input: command }));
      assert.equal(confirmed.status, 200);
      const { data: saved } = await confirmed.json(); assert.equal(saved.receipt.kind, 'practice-only');
      assert.equal(saved.receipt.identityProofing, 'not-performed'); assert.equal(saved.receipt.signature, 'not-created');
      assert.equal(saved.status.state, 'practice-recorded');
      const replay = await handler(request(record.primary.actor, endpoint, { operation: 'confirm', input: command }));
      assert.equal(replay.status, 200); assert.equal((await replay.json()).data.receipt.id, saved.receipt.id);
      const crossOrigin = request(record.primary.actor, endpoint, { operation: 'read', input: entryInput(record) });
      crossOrigin.headers.set('origin', 'https://unrelated.example');
      assert.equal((await handler(crossOrigin)).status, 403); assert.equal(crossOrigin.bodyUsed, false);
      const identity = await counts(record.caseId);
      assert.equal(identity.inputs + identity.evidence + identity.submissions + identity.decisions, 0);
    });

    await practice.test('concurrent retries and a new retry ID keep one receipt and preserve request aliases', async () => {
      const record = await practiceCase(), command = await practiceCommand(record);
      const [first, concurrent] = await Promise.all([
        record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers, command),
        record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers, command),
      ]);
      assert.deepEqual(concurrent.receipt, first.receipt);
      assert.equal(concurrent.requestId, command.requestId);
      assert.equal((await practiceRows(record)).authorizations.length, 1);
      assert.equal((await practiceRows(record)).commands.length, 1);
      const alias = { ...command, requestId: randomUUID() };
      const retried = await record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers, alias);
      assert.equal(retried.requestId, alias.requestId);
      assert.equal(retried.receipt.requestId, command.requestId);
      assert.deepEqual(retried.receipt, first.receipt);
      for (const input of [command, alias]) await denied(() => record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers,
        { ...input, expected: { ...input.expected, returnRevision: input.expected.returnRevision + 1 } }), 'REQUEST_KEY_REUSED', 409);
      const rows = await practiceRows(record);
      assert.equal(rows.authorizations.length, 1); assert.equal(rows.commands.length, 2);
      assert.deepEqual(new Set(rows.commands.map(row => row.request_id)), new Set([command.requestId, alias.requestId]));
    });

    await practice.test('concurrent reuse of one account request ID across two cases leaves no orphan receipt', async () => {
      const actor = await person();
      const records = [await practiceCase({ actor }), await practiceCase({ actor })];
      const requestId = randomUUID();
      const commands = await Promise.all(records.map(async record => ({ ...await practiceCommand(record), requestId })));
      const results = await Promise.allSettled(records.map((record, index) =>
        record.service.confirmOwnPracticeAuthorization(actor.headers, commands[index])));
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(results.filter(result => result.status === 'rejected').length, 1);
      for (const [index, result] of results.entries()) {
        const rows = await practiceRows(records[index]);
        if (result.status === 'fulfilled') {
          assert.equal(result.value.requestId, requestId);
          assert.equal(rows.authorizations.length, 1); assert.equal(rows.commands.length, 1);
        } else {
          assert.equal(result.reason?.statusCode, 409);
          assert.equal(result.reason?.body?.code, 'REQUEST_KEY_REUSED');
          assert.deepEqual(rows, { authorizations: [], commands: [] });
        }
      }
    });

    await practice.test('case membership or Admin status cannot replace the taxpayer practice grant', async () => {
      const record = await practiceCase(), command = await practiceCommand(record);
      for (const actor of [await person(), await person({ admin: true })]) {
        await owner.query(`INSERT INTO tax_filing_case_client_access (tax_filing_case_id,user_id,granted_by_user_id)
          VALUES($1,$2,$3)`, [record.caseId, actor.userId, record.primary.actor.userId]);
        const scope = { ...practiceScope(record), expectedViewer: expectedViewer(actor) };
        await denied(() => record.service.readOwnPracticeAuthorization(actor.headers, scope), 'TAX_FILING_CASE_ACCESS_DENIED', 403);
        await denied(() => record.service.confirmOwnPracticeAuthorization(actor.headers,
          { ...command, expectedViewer: expectedViewer(actor) }), 'TAX_FILING_CASE_ACCESS_DENIED', 403);
      }
      assert.deepEqual(await practiceRows(record), { authorizations: [], commands: [] });
    });

    await practice.test('changed grant revisions block stale new requests while old receipts remain historical', async () => {
      const record = await practiceCase(), command = await practiceCommand(record);
      const first = await record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers, command);
      await owner.query('UPDATE identity_practice_signer_grant SET revision=revision+1 WHERE id=$1', [record.primary.grantId]);
      await denied(() => record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers,
        { ...command, requestId: randomUUID() }), 'PRACTICE_AUTHORIZATION_CHANGED', 409);
      const status = await readPractice(record);
      assert.equal(status.state, 'return-changed'); assert.equal(status.currentReceipt, null);
      assert.equal(status.expected.signerGrantRevision, 2);
      const retry = await record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers, command);
      assert.deepEqual(retry.receipt, first.receipt);
      assert.equal(retry.status.currentReceipt, null);
      assert.equal((await practiceRows(record)).authorizations.length, 1);
    });

    for (const condition of ['revoked-grant', 'future-grant', 'identity-input', 'client-access']) {
      await practice.test(`${condition} changes deny even an exact practice retry`, async () => {
        const record = await practiceCase(), command = await practiceCommand(record);
        await record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers, command);
        const before = await practiceRows(record);
        if (condition === 'revoked-grant') await owner.query(`UPDATE identity_practice_signer_grant
          SET revoked_at=clock_timestamp(),revision=revision+1 WHERE id=$1`, [record.primary.grantId]);
        else if (condition === 'future-grant') await owner.query(`UPDATE identity_practice_signer_grant
          SET granted_at=clock_timestamp()+interval '1 day' WHERE id=$1`, [record.primary.grantId]);
        else if (condition === 'identity-input') await owner.query(`UPDATE identity_review_subject
          SET current_input_revision=1,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`, [record.primary.subjectId]);
        else await owner.query(`UPDATE tax_filing_case_client_access SET revoked_at=clock_timestamp(),
          revoked_by_user_id=$2,revocation_reason='Fictional practice access removal',revision=revision+1
          WHERE tax_filing_case_id=$1 AND user_id=$2`, [record.caseId, record.primary.actor.userId]);
        await denied(() => readPractice(record), 'TAX_FILING_CASE_ACCESS_DENIED', 403);
        await denied(() => record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers, command), 'TAX_FILING_CASE_ACCESS_DENIED', 403);
        assert.deepEqual(await practiceRows(record), before);
      });
    }

    await practice.test('source order, source token, form and approval changes retain the earlier saved rows', async () => {
      const record = await practiceCase(), command = await practiceCommand(record);
      const first = await record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers, command);
      const original = structuredClone(record.control.current), before = await practiceRows(record);
      for (const condition of ['source-order', 'source-token', 'new-form', 'approval']) {
        record.control.current = structuredClone(original);
        if (condition === 'source-order') record.control.current.currentSource.sourceDocumentVersionIds.reverse();
        else if (condition === 'source-token') record.control.current.currentSource.sourceReviewToken = practiceSource().sourceReviewToken;
        else if (condition === 'new-form') record.control.current.snapshot.version.form8879 = practiceArtifact('Changed unsigned practice Form 8879');
        else record.control.current.snapshot = requestPracticeChanges(record, original.snapshot);
        const status = await readPractice(record);
        assert.equal(status.state, 'return-changed'); assert.equal(status.currentReceipt, null);
        assert.deepEqual(status.latestReceipt, first.receipt);
        await denied(() => record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers,
          { ...command, requestId: randomUUID() }), 'PRACTICE_AUTHORIZATION_CHANGED', 409);
        const retry = await record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers, command);
        assert.deepEqual(retry.receipt, first.receipt);
        assert.equal(retry.status.state, 'return-changed');
        assert.deepEqual(await practiceRows(record), before);
      }
    });

    await practice.test('an approved fictional copy with an unknown California result remains unavailable for confirmation', async () => {
      const record = await practiceCase({ results: californiaResults('unknown'), requiredStateCodes: ['CA'] });
      assert.equal(record.control.current.snapshot.phase, 'approved');
      assert.equal(record.control.current.snapshot.approval.action, 'approve');
      const status = await readPractice(record);
      assert.equal(status.state, 'return-not-ready');
      assert.equal(status.expected, null);
      assert.equal(status.currentReceipt, null);
      assert.deepEqual(await practiceRows(record), { authorizations: [], commands: [] });
    });

    await practice.test('California unknown results stay blocked and corrected known zero needs a fresh confirmation', async () => {
      const record = await practiceCase({ results: californiaResults('due'), requiredStateCodes: ['CA'] });
      const first = await record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers, await practiceCommand(record));
      const changed = requestPracticeChanges(record, record.control.current.snapshot);
      record.control.current.currentSource = practiceSource();
      const unknown = practiceReturn(record, changed, { results: californiaResults('unknown'), requiredStateCodes: ['CA'], approve: false });
      record.control.current.snapshot = unknown;
      await issuePracticeGrant(record, record.primary, unknown);
      const waiting = await readPractice(record);
      assert.equal(waiting.expected, null); assert.equal(waiting.currentReceipt, null);
      assert.deepEqual(waiting.latestReceipt, first.receipt);
      const corrected = practiceReturn(record, unknown, { results: californiaResults('even'), requiredStateCodes: ['CA'] });
      record.control.current.snapshot = corrected;
      await issuePracticeGrant(record, record.primary, corrected);
      assert.equal(corrected.version.returnRevision, 3); assert.equal(corrected.reviewRevision, 8);
      assert.deepEqual(corrected.version.results.find(row => row.jurisdiction === 'state'),
        { jurisdiction: 'state', stateCode: 'CA', outcome: 'even', amountCents: 0 });
      const command = await practiceCommand(record);
      const next = await record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers, command);
      assert.notEqual(next.receipt.id, first.receipt.id);
      assert.equal(next.status.state, 'practice-recorded');
      const rows = await practiceRows(record);
      assert.equal(rows.authorizations.length, 2);
      assert.deepEqual(rows.authorizations.find(row => row.id === first.receipt.id).expected, first.receipt.expected);
    });

    for (const condition of ['return', 'session', 'source-condition']) {
      await practice.test(`a final ${condition} change rolls back the practice receipt and command`, async () => {
        const record = await practiceCase(), command = await practiceCommand(record);
        let reachedFinalCheck = false;
        if (condition === 'session') await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '2 seconds' WHERE id=$1", [record.primary.actor.sessionId]);
        record.control.finalCheck = async context => {
          const pending = await context.transaction.execute(sql`SELECT
            (SELECT count(*)::int FROM identity_practice_authorization WHERE tax_filing_case_id=${record.caseId}::uuid) AS receipts,
            (SELECT count(*)::int FROM identity_practice_authorization_command WHERE actor_user_id=${record.primary.actor.userId}) AS commands`);
          assert.deepEqual(pending.rows[0], { receipts: 1, commands: 1 });
          reachedFinalCheck = true;
          if (condition === 'session') await expired(record.primary.actor);
          else if (condition === 'source-condition') record.control.sourceCondition = false;
          else record.control.current.snapshot = requestPracticeChanges(record, record.control.current.snapshot);
        };
        if (condition === 'session') await assert.rejects(
          record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers, command), error => error?.statusCode === 401);
        else if (condition === 'source-condition') await denied(() => record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers, command), 'FORBIDDEN', 403);
        else await denied(() => record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers, command), 'PRACTICE_AUTHORIZATION_CHANGED', 409);
        assert.equal(reachedFinalCheck, true);
        assert.deepEqual(await practiceRows(record), { authorizations: [], commands: [] });
      });
    }

    await practice.test('the runtime can read saved practice rows but cannot alter them or issue signer grants', async () => {
      const record = await practiceCase(), command = await practiceCommand(record);
      const result = await record.service.confirmOwnPracticeAuthorization(record.primary.actor.headers, command);
      const before = await practiceRows(record);
      for (const statement of [
        'UPDATE identity_practice_authorization SET signature=signature WHERE id=$1',
        'DELETE FROM identity_practice_authorization WHERE id=$1',
        'UPDATE identity_practice_authorization_command SET payload_hash=payload_hash WHERE authorization_id=$1',
        'DELETE FROM identity_practice_authorization_command WHERE authorization_id=$1',
      ]) await assert.rejects(pool.query(statement, [result.receipt.id]), { code: '42501' });
      await assert.rejects(pool.query(`INSERT INTO identity_practice_signer_grant
        (id,tax_filing_case_id,taxpayer_subject_id,actor_user_id,return_version_id,authorization_document_version_id,identity_input_revision)
        VALUES($1,$2,$3,$4,$5,$6,0)`, [randomUUID(), record.caseId, record.primary.subjectId,
        record.primary.actor.userId, command.expected.returnVersionId, command.expected.form8879.artifactVersionId]), { code: '42501' });
      assert.deepEqual(await practiceRows(record), before);
    });
  });
});

test('Persisted practice signing requests', { timeout: 120000 }, async t => {
  const captureInvitation = process.env.JAMBO_TEST_SECTION === 'practice-signing-invitation';
  const fixture = await createIdentityReviewFixture();
  const owner = fixture.pool;
  let pool, runtime;
  t.after(async () => {
    runtime?.close();
    try { if (pool) await pool.end(); }
    finally {
      await fixture.close();
      await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
    }
  });
  await installIdentityReviewFixtureRole(owner);
  await applyIdentityReviewFixtureDraft(owner);
  await applyPracticeAuthorizationFixtureDraft(owner);
  await applyPracticeSigningRequestFixture(owner);
  pool = new Pool({ ...owner.options, user: identityReviewRuntimeRole, max: 4,
    application_name: 'identity_signing_request_fixture' });
  runtime = await createIdentityReviewRuntime(pool, { fixtureOwnerPool: owner });
  const { recordPracticeSigningRequest, readPracticeSigningRequest } = await loadPracticeSigningRequestModule();
  const person = await runtime.seed();
  const recipientUserId = person.userId;
  const { rows: [{ email }] } = await owner.query('SELECT email FROM "user" WHERE id=$1', [recipientUserId]);
  await owner.query('DELETE FROM session WHERE user_id=$1', [recipientUserId]);
  assert.equal((await owner.query('SELECT 1 FROM session WHERE user_id=$1', [recipientUserId])).rowCount, 0);

  const taxFilingCaseId = randomUUID(), taxpayerSubjectId = randomUUID(), signerGrantId = randomUUID();
  await owner.query(`INSERT INTO tax_filing_case(id,tax_year,created_by_user_id,creation_request_id,workflow_state)
    VALUES($1,2026,$2,$3,'PREP_IN_PROGRESS')`, [taxFilingCaseId, recipientUserId, randomUUID()]);
  await owner.query(`INSERT INTO tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id)
    VALUES($1,$2,$2)`, [taxFilingCaseId, recipientUserId]);
  await owner.query(`INSERT INTO tax_filing_case_notification_preference(tax_filing_case_id,user_id,membership_revision,locale)
    VALUES($1,$2,1,'sw')`, [taxFilingCaseId, recipientUserId]);
  await owner.query(`INSERT INTO identity_review_subject(id,tax_filing_case_id,taxpayer_user_id,created_by_user_id)
    VALUES($1,$2,$3,$3)`, [taxpayerSubjectId, taxFilingCaseId, recipientUserId]);
  const returnVersionId = randomUUID(), reviewRevision = 3;
  const artifact = sha256 => ({ artifactId: randomUUID(), artifactVersionId: randomUUID(), sha256, sizeBytes: 300,
    contentType: 'application/pdf' });
  const returnCopy = artifact('a'.repeat(64)), form8879 = artifact('b'.repeat(64));
  const source = { sourceSubmissionId: randomUUID(), sourceReviewToken: 'c'.repeat(64), sourceDocumentVersionIds: [randomUUID()] };
  const approval = { eventId: randomUUID(), taxFilingCaseId, phase: 'approved', action: 'approve', actorKind: 'staff',
    returnVersionId, reviewRevision };
  const record = { taxFilingCaseId, taxYear: 2026, phase: 'approved', reviewRevision, approval,
    version: { taxFilingCaseId, taxYear: 2026, returnVersionId, returnRevision: 1, source, returnCopy, form8879,
      results: [{ jurisdiction: 'federal', outcome: 'refund', amountCents: 22700 }] } };
  await owner.query(`INSERT INTO identity_practice_signer_grant
    (id,tax_filing_case_id,taxpayer_subject_id,actor_user_id,return_version_id,authorization_document_version_id,identity_input_revision)
    VALUES($1,$2,$3,$4,$5,$6,0)`, [signerGrantId, taxFilingCaseId, taxpayerSubjectId, recipientUserId, returnVersionId, form8879.artifactVersionId]);

  // Model Journey's exact approval read. This check exercises the registered event storage,
  // actual account and native signing guard without repeating the reviewed-return rehearsal.
  const selection = { taxFilingCaseId, returnVersionId, reviewRevision };
  const sourcePredicate = sql`true`;
  let currentRecord = record;
  const issue = () => issuePracticeSigningRequestBeforeSignIn({ ownerPool: owner, selection, signerGrantId, recipientUserId,
    readApprovedReturnInTransaction: async (_transaction, value) => {
      assert.deepEqual(value, selection);
      return { record: currentRecord, currentSourcePredicate: sourcePredicate };
    }, policy: { practiceCases: [{ taxFilingCaseId }] }, parseExpected: runtime.parsePracticeAuthorizationExpected,
    recordPracticeSigningRequest });
  const saved = await issue();
  assert.ok(saved);
  if (!captureInvitation) {
    assert.equal(saved.recipientUserId, recipientUserId);
    assert.equal(saved.signerGrantId, signerGrantId);
    assert.equal(saved.approvalEventId, approval.eventId);
    assert.equal(saved.form8879ArtifactVersionId, form8879.artifactVersionId);
    assert.equal(saved.locale, 'sw');
    assert.equal(saved.protectedPath, `/dashboard?practiceReturn=${taxFilingCaseId}&returnVersionId=${returnVersionId}&reviewRevision=3`);
    assert.equal(Object.hasOwn(saved, 'recipientEmail') || Object.hasOwn(saved, 'taxYear'), false);
    assert.deepEqual(await issue(), saved);
  }

  const viewer = await runtime.signIn(person);
  const authenticator = randomUUID(), recovery = randomUUID();
  await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,
    recovery_codes_version=$3,recovery_codes_acknowledged_version=$3 WHERE id=$1`, [recipientUserId, authenticator, recovery]);
  await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
    VALUES($1,$2,'synthetic-identity-factor-secret','synthetic-identity-recovery-values',true)`, [randomUUID(), recipientUserId]);
  await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
    factor_authenticator_version=$2 WHERE id=$1`, [viewer.sessionId, authenticator]);
  const service = runtime.createPracticeAuthorizationService({
    async read() { return { practice: true, snapshot: currentRecord, currentSource: source, currentSourcePredicate: sourcePredicate }; },
    async assertCurrent() {},
  });
  const admit = callback => service.withOwnPracticeSigningRequest(viewer.headers, selection, callback);
  const read = () => admit((transaction, expected, userId) => readPracticeSigningRequest(transaction, saved.id, expected, userId));
  if (captureInvitation) {
    await t.test('captures one practice invitation and refuses it after the current signer grant changes', async () => {
      const { createPracticeSigningRequestCapture } = await import('./case-notification-runtime.mjs');
      const origin = runtime.caseRequestOrigin;
      let reads = 0;
      const invitation = createPracticeSigningRequestCapture({ saved, origin, sentAt: new Date(), async readCurrent() {
        if (++reads === 2) await owner.query('UPDATE "user" SET email=$2 WHERE id=$1',
          [recipientUserId, `replacement-${randomUUID()}@example.invalid`]);
        return read();
      } });
      assert.equal(await invitation.capture(), null, 'A contact change on the second read must prevent a capture.');
      assert.equal(invitation.count, 0);

      await owner.query('UPDATE "user" SET email=$2 WHERE id=$1', [recipientUserId, email]);
      assert.equal((await issue())?.id, saved.id);
      const [captured, retried] = await Promise.all([invitation.capture(), invitation.capture()]);
      const href = `${origin}/sw/dashboard?practiceReturn=${taxFilingCaseId}&returnVersionId=${returnVersionId}&reviewRevision=3`;
      assert.deepEqual(captured, { eventId: saved.id, href, liveMail: false });
      assert.equal(retried, captured);
      assert.equal(invitation.count, 1);
      assert.equal(reads, 5, 'The new attempt checks twice and its exact concurrent retry rechecks current authority.');

      const link = new URL(captured.href);
      const opened = await service.readOwnPracticeAuthorizationEntry(viewer.headers, {
        taxFilingCaseId: link.searchParams.get('practiceReturn'), returnVersionId: link.searchParams.get('returnVersionId'),
        reviewRevision: Number(link.searchParams.get('reviewRevision')), expectedViewer: expectedViewer(viewer),
      });
      assert.equal(opened.state, 'ready');
      assert.equal(opened.expected.signerGrantId, signerGrantId);
      assert.equal(opened.expected.form8879.artifactVersionId, form8879.artifactVersionId);
      await owner.query('UPDATE identity_practice_signer_grant SET revoked_at=clock_timestamp(),revision=revision+1 WHERE id=$1', [signerGrantId]);
      await denied(() => invitation.capture(), 'TAX_FILING_CASE_ACCESS_DENIED', 403);
      assert.equal(invitation.count, 1);
      const { rows: [mailTables] } = await owner.query(`SELECT to_regclass('public.mail_delivery') AS delivery,
        to_regclass('application_jobs.job') AS job`);
      assert.deepEqual(mailTables, { delivery: null, job: null });
    });
    return;
  }
  assert.deepEqual(await admit(recordPracticeSigningRequest), saved);
  assert.deepEqual(await read(), { ...saved, recipientEmail: email });
  await owner.query('UPDATE "user" SET email_verified=false WHERE id=$1', [recipientUserId]);
  assert.equal(await issue(), null);
  await owner.query('UPDATE "user" SET email_verified=true WHERE id=$1', [recipientUserId]);
  await owner.query('UPDATE "user" SET email=$2 WHERE id=$1', [recipientUserId, `replacement-${randomUUID()}@example.invalid`]);
  assert.equal(await issue(), null);
  assert.equal(await read(), null);
  await owner.query('UPDATE "user" SET email=$2 WHERE id=$1', [recipientUserId, email]);
  currentRecord = null;
  assert.equal(await issue(), null);
  await denied(read, 'PRACTICE_AUTHORIZATION_CHANGED', 409);
  currentRecord = record;
  await owner.query('UPDATE identity_practice_signer_grant SET revoked_at=clock_timestamp(),revision=revision+1 WHERE id=$1', [signerGrantId]);
  assert.equal(await issue(), null);
  await denied(read, 'TAX_FILING_CASE_ACCESS_DENIED', 403);
  const { rows } = await owner.query('SELECT id,recipient_email_hash FROM identity_practice_signing_request WHERE tax_filing_case_id=$1', [taxFilingCaseId]);
  assert.deepEqual(rows, [{ id: saved.id, recipient_email_hash: createHash('sha256').update(email).digest('hex') }]);
  await assert.rejects(pool.query('DELETE FROM identity_practice_signing_request WHERE id=$1', [saved.id]), { code: '42501' });
});

function practiceAdultSource(subject, taxpayerUserId, signerGrantId) {
  const { approval } = syntheticApproval({ ...subject, purpose: 'document_collection' }, taxpayerUserId);
  approval.evidence.id = approval.submission.evidenceVersionId = randomUUID();
  approval.decision.id = randomUUID();
  approval.decision.submissionId = approval.submission.id = randomUUID();
  const owner = { ...subject, taxpayerUserId, inputRevision: 1 };
  const filingDetails = { ...owner, id: randomUUID(), revision: 1, streetAddressPresent: true, fullSsnPresent: true };
  const permit = { ...owner, id: randomUUID(), revision: 1, purpose: 'form-8879-practice', current: true,
    signerGrantId, evidenceVersionId: approval.evidence.id,
    filingDetailsId: filingDetails.id, filingDetailsRevision: filingDetails.revision };
  return { filingDetails, permit, approval };
}

function syntheticApproval(scope, submittedByUserId) {
  const activePolicy = {
    policyVersion: 'manual-package-v1', custodyActive: true, retentionActive: true, fileSafetyActive: true,
  };
  const evidence = {
    ...scope, id: 'evidence-v1', inputRevision: 1, artifactId: 'opaque-artifact', artifactVersion: 'opaque-version',
    policyVersion: 'manual-package-v1', custodyState: 'active', retentionState: 'active', safetyState: 'safe', revision: 1,
  };
  const submission = {
    ...scope, id: 'submission-1', inputRevision: 1, submissionRevision: 1, evidenceVersionId: evidence.id,
    policyVersion: activePolicy.policyVersion, submittedByUserId, submittedAt: new Date('2026-11-09T12:00:00Z'),
  };
  const approved = {
    ...scope, id: 'decision-1', submissionId: submission.id, submissionRevision: 1, inputRevision: 1,
    claimId: 'claim-1', claimRevision: 1, reviewerUserId: 'native-admin',
    reviewerGrantId: 'grant-1', reviewerGrantRevision: 2, reviewerMembershipRevision: 3,
    outcome: 'approved', attestation: { governmentPhotoIdCurrent: true, nameAndDateOfBirthMatch: true },
  };
  const current = { scope, currentInputRevision: 1, currentSubmissionRevision: 1, submission };
  const approval = { ...current, hasIdentityHold: false, decision: approved, evidence, policy: activePolicy };
  return { activePolicy, evidence, approved, approval };
}

describe(identityPolicySection, async () => {
  const policy = await import('../../src/server/identity-review/policy.ts');
  const scope = {
    taxFilingCaseId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', taxYear: 2026,
    taxpayerSubjectId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', purpose: 'document_collection',
  };
  const { activePolicy, evidence, approved, approval } = syntheticApproval(scope, 'native-client');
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

  test('joint draft requires current separate identity decisions and Intake use for both adults', () => {
    // Case normally computes the fingerprint from the current locked draft.
    // These are separate fictional reads, without database authority or IDs from a browser.
    const draft = { taxFilingCaseId: randomUUID(), taxYear: 2026, actorUserId: 'fictional-primary',
      clientAccessRevision: 2, intakeRevision: 7, answersSha256: practiceDigest('answers'),
      spousePersonId: randomUUID(), spouseBindingSha256: practiceDigest('represented spouse'),
      ruleSetVersionId: randomUUID(), ruleSha256: practiceDigest('rule'), taxSlayerMappingVersionId: null,
      scopeSha256: practiceDigest('joint draft 7') };
    const link = { taxFilingCaseId: draft.taxFilingCaseId, issuedByUserId: draft.actorUserId,
      issuedClientAccessRevision: draft.clientAccessRevision, spousePersonId: draft.spousePersonId,
      personBindingHash: draft.spouseBindingSha256, acceptedByUserId: 'fictional-spouse', current: true, revokedAt: null };
    const version = 'ordinary-identity-use-v1';
    function adult(role, id) {
      const taxpayerSubjectId = randomUUID();
      const { approval } = syntheticApproval({ taxFilingCaseId: draft.taxFilingCaseId,
        taxYear: draft.taxYear, taxpayerSubjectId, purpose: 'document_collection' }, id);
      approval.decision.id = randomUUID();
      approval.decision.submissionId = approval.submission.id = randomUUID();
      approval.evidence.id = approval.submission.evidenceVersionId = randomUUID();
      const use = { role, taxpayerUserId: id, taxpayerSubjectId, inputRevision: 1,
        decisionId: approval.decision.id, evidenceVersionId: approval.evidence.id,
        useAuthorization: { id: randomUUID(), revision: 2 }, usePolicyVersion: version,
        representedPerson: role === 'primary' ? null : { id: draft.spousePersonId, bindingSha256: draft.spouseBindingSha256 },
        purpose: 'intake_review_send', scopeSha256: draft.scopeSha256, current: true, withdrawnAt: null };
      return { approval, use, account: { id, emailVerified: true }, subject: { id: taxpayerSubjectId, taxpayerUserId: id, currentInputRevision: 1 } };
    }
    const primary = adult('primary', draft.actorUserId), spouse = adult('spouse', link.acceptedByUserId);
    const read = (records, current = link, scope = draft) => policy.jointIntakeIdentityReferences(scope, version, current, records);
    const records = { primary, spouse };
    const references = read(records);
    assert.ok(references);
    assert.equal(read({ primary: spouse, spouse: primary }), null);
    assert.equal(read(records, null), null);
    for (const change of [{ acceptedByUserId: null }, { acceptedByUserId: draft.actorUserId },
      { acceptedByUserId: 'someone-else' }, { issuedByUserId: 'someone-else' }, { issuedClientAccessRevision: 1 },
      { current: false }, { revokedAt: new Date() }, { spousePersonId: randomUUID() }, { personBindingHash: practiceDigest('another') },
      { taxFilingCaseId: randomUUID() }]) assert.equal(read(records, { ...link, ...change }), null);
    assert.equal(read(records, link, { ...draft, intakeRevision: 8, scopeSha256: practiceDigest('joint draft 8') }), null);
    for (const role of ['primary', 'spouse']) {
      const { use, approval } = records[role];
      assert.deepEqual(references[role], { role, taxpayerUserId: use.taxpayerUserId, taxpayerSubjectId: use.taxpayerSubjectId,
        inputRevision: 1, decisionId: approval.decision.id, evidenceVersionId: approval.evidence.id,
        useAuthorization: use.useAuthorization, usePolicyVersion: version, representedPerson: use.representedPerson });
      assert.equal(read({ ...records, [role]: null }), null);
      const refuse = mutate => {
        const next = structuredClone(records);
        mutate(next[role]);
        assert.equal(read(next), null);
      };
      refuse(row => { row.use = null; });
      for (const change of [{ current: false }, { withdrawnAt: new Date() }, { decisionId: randomUUID() },
        { inputRevision: 2 }, { useAuthorization: { id: randomUUID(), revision: 0 } }, { evidenceVersionId: randomUUID() },
        { scopeSha256: practiceDigest('different draft') }, { usePolicyVersion: 'previous' },
        { representedPerson: role === 'primary' ? spouse.use.representedPerson : null },
        ...['document_collection', 'form-8879-practice', 'signing', 'bank'].map(purpose => ({ purpose }))]) {
        refuse(row => Object.assign(row.use, change));
      }
      refuse(row => { row.account.emailVerified = false; });
      refuse(row => { row.subject.taxpayerUserId = 'someone-else'; });
      refuse(row => { row.subject.currentInputRevision++; });
      refuse(row => { row.approval.hasIdentityHold = true; });
      refuse(row => { delete row.approval.hasIdentityHold; });
      refuse(row => { row.approval.submission.submittedByUserId = 'someone-else'; });
      refuse(row => { row.approval.scope.taxFilingCaseId = randomUUID(); });
      refuse(row => { row.approval.decision.outcome = 'changes-requested'; });
      refuse(row => { row.approval.evidence.safetyState = 'pending'; });
      refuse(row => { row.approval.evidence.retentionState = 'expired'; });
      // Even a matching signing grant and filing details cannot turn this permission into a signing permit.
      const subject = { taxFilingCaseId: draft.taxFilingCaseId, taxYear: draft.taxYear, taxpayerSubjectId: use.taxpayerSubjectId };
      const signerGrantId = randomUUID();
      const practice = practiceAdultSource(subject, use.taxpayerUserId, signerGrantId);
      const expected = { ...subject, taxpayerUserId: use.taxpayerUserId, signerGrantId, identityInputRevision: use.inputRevision };
      assert.equal(policy.practiceAdultInputDecision(expected, { approval, filingDetails: practice.filingDetails,
        permit: { ...practice.permit, ...use.useAuthorization, evidenceVersionId: use.evidenceVersionId, purpose: use.purpose } }).state,
      'unavailable');
    }
    const shared = structuredClone(records);
    shared.spouse.use.useAuthorization = shared.primary.use.useAuthorization;
    assert.equal(read(shared), null);
    const duplicate = structuredClone(records);
    duplicate.spouse.use.decisionId = duplicate.spouse.approval.decision.id = primary.use.decisionId;
    assert.equal(read(duplicate), null);
    const copied = structuredClone(records);
    copied.spouse.use.evidenceVersionId = copied.spouse.approval.submission.evidenceVersionId =
      copied.spouse.approval.evidence.id = primary.use.evidenceVersionId;
    assert.equal(read(copied), null);
    assert.deepEqual(read(records), references);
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

  describe('Authenticate verification transport', async () => {
    const { createAuthenticateClient, AuthenticateRequestError } = await loadAuthenticateClient();
    const reference = '00000000-0000-4000-8000-000000000201';
    const profile = { firstName: 'Fictional', lastName: 'Taxpayer', dateOfBirth: '1990-05-22',
      email: 'taxpayer@example.test', houseNumber: '22A', streetName: 'Example Street', city: 'Example City',
      state: 'CA', zipCode: '90001', ssn: '000001234' };
    const fixtures = {
      '/user/create': { userAccessCode: reference, ssn: profile.ssn },
      '/user/consent': { success: true },
      '/identity/fetch/risk/score': { address: 'unknown', risk: 0.4 },
      '/identity/risk/match': { address: 'self', postalCode: 'self', risk: 0.31, email: 'household' },
      '/user/v2/verify/ssn': { isSSNValid: false, userCounties: [{ name: 'Irrelevant' }] },
      '/identity/kba': { success: true, attemptNumber: 1, data: { IDMSessionId: 'fictional-quiz', IDMKBAResponse: {
        KBAQuestion: [{ QuestionId: 1, Question: 'Which option is the fictional answer?',
          Options: [{ id: 1, option: 'Example' }, { id: 2, option: 'Another example' }] }],
      } } },
      '/identity/kba-verification': { success: false, correct_answers: 0, total_questions: 1 },
    };
    const failure = (reason, operation, httpStatus) => error => error instanceof AuthenticateRequestError
      && error.reason === reason && error.operation === operation && error.httpStatus === httpStatus;

    const policySelected = process.execArgv.some((argument, index, args) =>
      argument === `--test-name-pattern=${identityPolicySection}`
      || (argument === '--test-name-pattern' && args[index + 1] === identityPolicySection));
    const sandboxMode = process.env.JAMBO_RUN_AUTHENTICATE_SANDBOX;
    if (policySelected && ['1', 'addresses'].includes(sandboxMode)) {
      const addressOnly = sandboxMode === 'addresses';
      const title = addressOnly ? 'Authenticate sandbox address comparison' : 'Authenticate sandbox with the vendor test user';
      const run = addressOnly ? compareAuthenticateSandboxAddresses : rehearseAuthenticateSandbox;
      test(title, async t => {
        const key = await readAuthenticateSandboxKey();
        await run(createAuthenticateClient, key, (label, check) =>
          t.test(label, async step => step.diagnostic(JSON.stringify(await check()))));
      });
    }

    test('both environments use the same operations and results with their explicitly supplied host and key', async () => {
      for (const [environment, origin] of [
        ['sandbox', 'https://sandbox-api.authenticate.com'], ['production', 'https://api-v3.authenticating.com'],
      ]) {
        const calls = [];
        const apiKey = `fictional-${environment}-key`;
        const client = createAuthenticateClient({ environment, apiKey }, async (url, options) => {
          const target = new URL(url);
          assert.equal(target.origin, origin);
          assert.equal(target.search, '');
          assert.equal(options.headers.Authorization, `Bearer ${apiKey}`);
          assert.equal(options.method, 'POST');
          assert.equal(options.redirect, 'error');
          assert.equal(options.cache, 'no-store');
          calls.push([target.pathname, JSON.parse(options.body)]);
          return Response.json(fixtures[target.pathname]);
        });
        const consent = { fullName: 'Fictional Taxpayer', isBackgroundDisclosureAccepted: true,
          GLBPurposeAndDPPAPurpose: true, FCRAPurpose: true };
        assert.deepEqual(await client.createUser(profile), { environment, data: { userAccessCode: reference } });
        assert.deepEqual(await client.submitConsent(reference, consent), { environment, data: { success: true } });
        assert.deepEqual(await client.fetchRiskScore(reference), { environment, data: { address: 'unknown', risk: 0.4 } });
        assert.deepEqual(await client.runRiskScore(reference), {
          environment, data: { address: 'self', postalCode: 'self', risk: 0.31 },
        });
        assert.deepEqual(await client.checkSsn(reference), { environment, data: { isSSNValid: false } });
        assert.deepEqual(await client.getQuiz(reference), { environment, data: fixtures['/identity/kba'] });
        assert.deepEqual(await client.submitQuiz(reference, { sessionId: 'fictional-quiz', answers: [{ questionId: 1, answerId: 2 }] }),
          { environment, data: { success: false, correct_answers: 0, total_questions: 1 } });

        const { dateOfBirth, ...details } = profile;
        assert.equal(dateOfBirth, '1990-05-22');
        assert.deepEqual(calls, [
          ['/user/create', { ...details, dob: '22-05-1990', country: 'USA' }],
          ['/user/consent', { userAccessCode: reference, ...consent }],
          ['/identity/fetch/risk/score', { userAccessCode: reference }],
          ['/identity/risk/match', { userAccessCode: reference }],
          ['/user/v2/verify/ssn', { userAccessCode: reference }],
          ['/identity/kba', { userAccessCode: reference }],
          ['/identity/kba-verification', { userAccessCode: reference, IDMSessionId: 'fictional-quiz',
            questionAnswers: [{ QuestionId: 1, AnswerId: 2 }] }],
        ]);
      }
    });

    test('the sandbox rehearsal uses only the vendor fixture, reports all three results, and sends the first displayed answers', async () => {
      const quiz = fixtures['/identity/kba'];
      const questions = Array.from({ length: 5 }, (_, index) => ({
        QuestionId: index + 11, Question: 'Fictional question',
        Options: [{ id: index + 21, option: 'First option' }, { id: index + 1, option: 'Second option' }],
      }));
      const replies = {
        ...fixtures,
        '/user/v2/verify/ssn': { isSSNValid: true },
        '/identity/kba': { ...quiz, data: { ...quiz.data, IDMKBAResponse: { KBAQuestion: questions } } },
        '/identity/kba-verification': { success: true, correct_answers: 5, total_questions: 5 },
      };
      const results = [];
      const calls = [];
      await rehearseAuthenticateSandbox(createAuthenticateClient, 'fictional-sandbox-key', async (label, check) => {
        results.push([label, await check()]);
      }, async (url, options) => {
        const { origin, pathname } = new URL(url);
        assert.equal(origin, 'https://sandbox-api.authenticate.com');
        assert.equal(options.headers.Authorization, 'Bearer fictional-sandbox-key');
        calls.push([pathname, JSON.parse(options.body)]);
        return Response.json(replies[pathname]);
      });
      assert.deepEqual(calls.map(([path]) => path), [
        '/user/create', '/user/consent', '/identity/risk/match', '/user/v2/verify/ssn', '/identity/kba', '/identity/kba-verification',
      ]);
      assert.deepEqual(calls[0][1], {
        firstName: 'John', middleName: 'Kelly', lastName: 'Jackson', dob: '01-01-1970', ssn: '123456789',
        email: 'john.kelly.jackson@example.com', houseNumber: '100', streetName: 'Example Avenue',
        city: 'Sacramento', state: 'CA', zipCode: '95814', country: 'USA',
      });
      assert.ok(calls.slice(1).every(([, body]) => body.userAccessCode === reference));
      assert.deepEqual(calls[5][1], {
        userAccessCode: reference, IDMSessionId: 'fictional-quiz', questionAnswers:
          questions.map(question => ({ QuestionId: question.QuestionId, AnswerId: question.Options[0].id })),
      });
      assert.deepEqual(results, [
        ['Address association', { address: 'self', postalCode: 'self', risk: 0.31 }],
        ['SSN comparison', { isSSNValid: true }],
        ['Identity quiz', { success: true, correct_answers: 5, total_questions: 5 }],
      ]);
    });

    test('the sandbox comparison holds identity facts constant and scores each new address record', async () => {
      const profiles = new Map();
      const results = [];
      const outcomes = ['self', 'household', 'unknown'];
      const calls = [];
      await compareAuthenticateSandboxAddresses(createAuthenticateClient, 'fictional-sandbox-key', async (label, check) => {
        results.push([label, await check()]);
      }, async (url, options) => {
        const { origin, pathname } = new URL(url);
        assert.equal(origin, 'https://sandbox-api.authenticate.com');
        const body = JSON.parse(options.body);
        calls.push(pathname);
        if (pathname === '/user/create') {
          const userAccessCode = randomUUID();
          profiles.set(userAccessCode, body);
          return Response.json({ userAccessCode });
        }
        assert.ok(profiles.has(body.userAccessCode));
        if (pathname === '/user/consent') return Response.json({ success: true });
        assert.equal(pathname, '/identity/risk/match');
        assert.equal(body.userAccessCode, [...profiles.keys()].at(-1));
        return Response.json({ address: outcomes[profiles.size - 1], risk: 0 });
      });
      assert.deepEqual(calls, Array.from({ length: 3 }, () => ['/user/create', '/user/consent', '/identity/risk/match']).flat());
      const inputs = [...profiles.values()].map(({ houseNumber, streetName, city, state, zipCode, ...identity }) => ({
        address: { houseNumber, streetName, city, state, zipCode }, identity,
      }));
      assert.deepEqual(inputs.map(input => input.address), sandboxAddressVariants.map(([, address]) => address));
      for (const input of inputs) assert.deepEqual(input.identity, inputs[0].identity);
      assert.deepEqual(results.map(([label, result]) => [label, result.address]),
        sandboxAddressVariants.map(([label], index) => [label, outcomes[index]]));
    });

    test('invalid configuration, personal details and references never start provider requests', async () => {
      let calls = 0;
      const request = async () => { calls++; return Response.json({}); };
      assert.throws(() => createAuthenticateClient({ environment: 'staging', apiKey: 'fictional' }, request),
        failure('invalid-configuration'));
      for (const apiKey of [undefined, null, '', 'Bearer fictional']) {
        assert.throws(() => createAuthenticateClient({ environment: 'sandbox', apiKey }, request),
          failure('invalid-configuration'));
      }
      const client = createAuthenticateClient({ environment: 'sandbox', apiKey: 'fictional' }, request);
      await assert.rejects(client.createUser({ ...profile, dateOfBirth: '1990-02-30' }), failure('invalid-input', 'createUser'));
      await assert.rejects(client.createUser({ ...profile, taxReturnPdf: 'fictional' }), failure('invalid-input', 'createUser'));
      await assert.rejects(client.runRiskScore('not-a-reference'), failure('invalid-input', 'runRiskScore'));
      await assert.rejects(client.submitConsent(reference, { fullName: 'Fictional Taxpayer' }), failure('invalid-input', 'submitConsent'));
      assert.equal(calls, 0);
    });

    test('the provider client rejects uncertain or malformed results and never retries or exposes sensitive data', async () => {
      const apiKey = 'fictional-key-do-not-log';
      let calls = 0;
      let reply = async () => { throw new Error(`${apiKey} ${profile.ssn}`); };
      const client = createAuthenticateClient({ environment: 'sandbox', apiKey }, async () => { calls++; return reply(); });
      async function rejects(operation, reason, status) {
        const before = calls;
        await assert.rejects(client[operation](operation === 'createUser' ? profile : reference), error => {
          assert.equal(failure(reason, operation, status)(error), true);
          assert.equal(error.cause, undefined);
          for (const marker of [apiKey, profile.ssn]) {
            assert.equal(`${error.stack} ${JSON.stringify(error)}`.includes(marker), false);
          }
          return true;
        });
        assert.equal(calls, before + 1);
      }
      await rejects('createUser', 'unconfirmed-request');
      reply = async () => new Response(`${apiKey} ${profile.ssn}`, { status: 401 });
      await rejects('runRiskScore', 'http-status', 401);
      reply = async () => Response.json({ isSSNValid: 'true,' });
      await rejects('checkSsn', 'invalid-response', 200);
      reply = async () => Response.json({ success: false, address: 'self', risk: 0.1 });
      await rejects('runRiskScore', 'invalid-response', 200);
      reply = async () => Response.json({ address: 'current', risk: 0.2 });
      await rejects('fetchRiskScore', 'invalid-response', 200);
      reply = async () => Response.json({ success: false, error: `${apiKey} ${profile.ssn}` });
      await rejects('getQuiz', 'invalid-response', 200);
      reply = async () => Response.json({ risk: 0.1, unexpected: 'x'.repeat(131_072) });
      await rejects('runRiskScore', 'invalid-response', 200);

      const before = calls;
      await assert.rejects(client.runRiskScore(reference, globalThis.AbortSignal.abort()), failure('unconfirmed-request', 'runRiskScore'));
      assert.equal(calls, before);
    });
  });

  describe('Form 8879 verification evidence', async () => {
    const { form8879VerificationDecision: decide } = await loadPracticeVerificationModule();
    const binding = {
      taxFilingCaseId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', taxYear: 2026,
      taxpayerSubjectId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', actorUserId: 'fictional-primary',
      signerGrantId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', signerGrantRevision: 1,
      identityInputRevision: 2, identitySubjectRevision: 3,
      approvalEventId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      returnVersionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', reviewRevision: 4,
      form8879ArtifactVersionId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    };
    const actorSessionId = 'fictional-primary-session';
    const practicePolicy = { mode: 'practice', version: 'fictional-method-v1',
      recordsSource: 'fictional-record-source', quizSource: 'fictional-quiz-source', signerProofSource: 'fictional-proof-source' };
    const attempt = { id: 'fictional-attempt', binding, actorSessionId, policyVersion: practicePolicy.version,
      openedAt: new Date('2026-12-10T20:00:00.000Z'), expiresAt: new Date('2026-12-10T20:05:00.000Z') };
    const evidence = { mode: 'practice', attemptId: attempt.id, binding, actorSessionId, policyVersion: practicePolicy.version,
      checkedAt: new Date('2026-12-10T20:01:00.000Z'),
      records: { source: practicePolicy.recordsSource, evidenceReference: 'fictional-record-reference',
        legalName: 'matched', ssn: 'matched', dateOfBirth: 'matched', address: 'matched' },
      quiz: { source: practicePolicy.quizSource, evidenceReference: 'fictional-quiz-reference', outcome: 'passed' },
      signerProof: { source: practicePolicy.signerProofSource, evidenceReference: 'fictional-proof-reference', outcome: 'verified' },
    };
    const input = { binding, actorSessionId, policy: practicePolicy, attempt, evidence, now: new Date('2026-12-10T20:02:00.000Z') };

    test('a complete fictional result is ready only for practice', () => {
      assert.equal(decide(input), 'practice-ready');
      assert.equal(decide({ ...input, policy: null }), 'method-unavailable');
      assert.equal(decide({ ...input, policy: { ...practicePolicy, mode: 'live' } }), 'evidence-changed');
    });

    test('matching four fields and passing the quiz cannot substitute for signer proof', () => {
      assert.equal(decide({ ...input, evidence: { ...evidence, signerProof: null } }), 'signer-proof-unavailable');
      assert.equal(decide({ ...input, evidence: { ...evidence, signerProof: { ...evidence.signerProof,
        outcome: 'failed' } } }), 'signer-proof-failed');
      assert.equal(decide({ ...input, evidence: { ...evidence, signerProof: { ...evidence.signerProof,
        source: practicePolicy.quizSource } } }), 'signer-proof-unavailable');
      assert.equal(decide({ ...input, evidence: { ...evidence, quiz: { ...evidence.quiz, outcome: 'failed' } } }), 'quiz-failed');
    });

    test('a partial match or ambiguous address blocks the attempt', () => {
      for (const field of ['legalName', 'ssn', 'dateOfBirth', 'address']) {
        assert.equal(decide({ ...input, evidence: { ...evidence, records: { ...evidence.records, [field]: 'mismatch' } } }),
          'records-mismatch', field);
        assert.equal(decide({ ...input, evidence: { ...evidence, records: { ...evidence.records, [field]: 'unavailable' } } }),
          'records-unavailable', field);
      }
      const noAddress = { ...evidence.records };
      delete noAddress.address;
      assert.equal(decide({ ...input, evidence: { ...evidence, records: noAddress } }), 'records-unavailable');
    });

    test('wrong spouse, stale approval and replaced ID inputs or form cannot use an old result', () => {
      for (const changes of [
        { taxpayerSubjectId: 'other-subject', actorUserId: 'fictional-spouse' },
        { signerGrantRevision: 2 }, { identityInputRevision: 3 }, { identitySubjectRevision: 4 },
        { approvalEventId: 'other-approval' }, { returnVersionId: 'other-return' }, { reviewRevision: 5 },
        { form8879ArtifactVersionId: 'other-form' },
      ]) {
        assert.equal(decide({ ...input, binding: { ...binding, ...changes } }), 'attempt-changed');
        assert.equal(decide({ ...input, evidence: { ...evidence, binding: { ...binding, ...changes } } }), 'evidence-changed');
      }
      assert.equal(decide({ ...input, actorSessionId: 'other-session' }), 'attempt-changed');
      assert.equal(decide({ ...input, evidence: { ...evidence, attemptId: 'unrelated-attempt' } }), 'evidence-changed');
      assert.equal(decide({ ...input, now: attempt.expiresAt }), 'attempt-expired');
      assert.equal(decide({ ...input, evidence: { ...evidence, checkedAt: attempt.expiresAt } }), 'evidence-changed');
    });
  });

  test('the capture-only signing request schema generates an additive table with a unique signer binding', async () => {
    const statements = await practiceSigningRequestCandidateDdl();
    assert.equal(statements.filter(statement => /^CREATE TABLE "identity_practice_signing_request"/u.test(statement)).length, 1);
    assert.ok(statements.every(statement => /^(CREATE TABLE|ALTER TABLE) "identity_practice_signing_request"/u.test(statement)));
    assert.match(statements.join('\n'), /UNIQUE\("binding_key"\)/u);
    assert.match(statements.join('\n'), /FOREIGN KEY \("signer_grant_id","tax_filing_case_id","taxpayer_subject_id","recipient_user_id"\)/u);
  });

  describe('Practice authorization client and controller', async () => {
    const practice = await loadIdentityReviewClientModules();
    const clientCode = (expected, status) => error => error instanceof practice.IdentityRequestError
      && error.code === expected && error.statusCode === status;
    function example() {
      const expected = {
        taxFilingCaseId: '00000000-0000-4000-8000-000000000101', taxYear: 2026,
        returnVersionId: '00000000-0000-4000-8000-000000000102', returnRevision: 2, reviewRevision: 3,
        approvalEventId: '00000000-0000-4000-8000-000000000103',
        source: { sourceSubmissionId: '00000000-0000-4000-8000-000000000104', sourceReviewToken: 'a'.repeat(64),
          sourceDocumentVersionIds: ['00000000-0000-4000-8000-000000000105', '00000000-0000-4000-8000-000000000106'] },
        returnCopy: { artifactId: '00000000-0000-4000-8000-000000000107',
          artifactVersionId: '00000000-0000-4000-8000-000000000108', sha256: 'b'.repeat(64), sizeBytes: 800, contentType: 'application/pdf' },
        form8879: { artifactId: '00000000-0000-4000-8000-000000000109',
          artifactVersionId: '00000000-0000-4000-8000-000000000110', sha256: 'c'.repeat(64), sizeBytes: 600, contentType: 'application/pdf' },
        taxpayerSubjectId: '00000000-0000-4000-8000-000000000111',
        signerGrantId: '00000000-0000-4000-8000-000000000112', signerGrantRevision: 1,
        identityInputRevision: 0, identitySubjectRevision: 1, jurisdiction: 'federal',
      };
      const expectedViewer = { userId: 'fictional-practice-client', sessionId: 'fictional-practice-session' };
      const binding = { taxFilingCaseId: expected.taxFilingCaseId, returnVersionId: expected.returnVersionId,
        reviewRevision: expected.reviewRevision, expectedViewer };
      const requestId = '00000000-0000-4000-8000-000000000113';
      const receipt = { id: '00000000-0000-4000-8000-000000000114', requestId,
        confirmedAt: '2026-12-07T12:00:00.000Z', kind: 'practice-only',
        identityProofing: 'not-performed', signature: 'not-created', expected };
      const ready = { viewerUserId: expectedViewer.userId, taxFilingCaseId: expected.taxFilingCaseId,
        taxpayerSubjectId: expected.taxpayerSubjectId, state: 'ready', expected, currentReceipt: null, latestReceipt: null };
      const recorded = { ...ready, state: 'practice-recorded', currentReceipt: receipt, latestReceipt: receipt };
      const confirmation = { taxFilingCaseId: expected.taxFilingCaseId, taxpayerSubjectId: expected.taxpayerSubjectId,
        expectedViewer, requestId, expected, confirmed: true };
      return { expected, binding, ready, receipt, recorded, confirmation, result: { requestId, receipt, status: recorded } };
    }
    function deferred() {
      let resolve, reject;
      const promise = new Promise((accept, fail) => { resolve = accept; reject = fail; });
      return { promise, resolve, reject };
    }
    const json = data => new Response(JSON.stringify({ data }), { headers: { 'content-type': 'application/json' } });

    test('practice contracts preserve the complete ordered source and refuse extra authority or proof claims', () => {
      const sample = example();
      const { expected, binding, ready, result, confirmation } = sample;
      const displayed = { taxFilingCaseId: binding.taxFilingCaseId, returnVersionId: binding.returnVersionId,
        reviewRevision: binding.reviewRevision };
      assert.equal(practice.validPracticeAuthorizationBinding(displayed), true);
      assert.equal(practice.validReadPracticeAuthorization(binding), true);
      assert.equal(practice.validPracticeAuthorizationExpected(expected), true);
      assert.equal(practice.validPracticeAuthorizationStatus(ready), true);
      assert.equal(practice.validPracticeAuthorizationResult(result), true);
      assert.equal(practice.validConfirmPracticeAuthorization(confirmation), true);
      assert.equal(practice.validPracticeAuthorizationBinding({ ...displayed, signerGrantId: expected.signerGrantId }), false);
      assert.equal(practice.validReadPracticeAuthorization({ ...binding, taxpayerSubjectId: expected.taxpayerSubjectId }), false);
      assert.equal(practice.validConfirmPracticeAuthorization({ ...confirmation, confirmed: false }), false);
      assert.equal(practice.validConfirmPracticeAuthorization({ ...confirmation, identityEvidence: 'not-a-provider-result' }), false);
      for (const changed of [
        { ...expected, extra: true },
        { ...expected, source: { ...expected.source, extra: true } },
        { ...expected, source: { ...expected.source, sourceDocumentVersionIds: [expected.source.sourceDocumentVersionIds[0], expected.source.sourceDocumentVersionIds[0]] } },
        { ...expected, form8879: { ...expected.form8879, sha256: 'invalid' } },
        { ...expected, form8879: { ...expected.form8879, artifactVersionId: expected.returnCopy.artifactVersionId } },
      ]) assert.equal(practice.validPracticeAuthorizationExpected(changed), false);
      const reversed = structuredClone(expected);
      reversed.source.sourceDocumentVersionIds.reverse();
      assert.equal(practice.validPracticeAuthorizationExpected(reversed), true);
      assert.notEqual(practice.practiceAuthorizationExpectedKey(expected), practice.practiceAuthorizationExpectedKey(reversed));
      assert.equal(practice.practiceAuthorizationExpectedKey(expected), practice.practiceAuthorizationExpectedKey(structuredClone(expected)));
      for (const claim of [{ identityProofing: 'verified' }, { signature: 'created' }]) {
        assert.equal(practice.validPracticeAuthorizationResult({ ...result, receipt: { ...sample.receipt, ...claim } }), false);
      }
      assert.equal(practice.validPracticeAuthorizationStatus({ ...ready,
        taxpayerSubjectId: '00000000-0000-4000-8000-000000000115' }), false);
      assert.equal(practice.validPracticeAuthorizationStatus({ ...ready, state: 'practice-recorded' }), false);
    });

    test('practice reads and confirmations use the explicit POST marker and bounded same-origin transport', async () => {
      const sample = example(), calls = [];
      const client = practice.createPracticeAuthorizationClient({ fetch: async (path, options) => {
        calls.push({ path, options });
        return json(calls.length === 1 ? sample.ready : sample.result);
      } });
      const signal = new AbortController().signal;
      assert.deepEqual(await client.read(sample.binding, signal), sample.ready);
      assert.deepEqual(await client.confirm(sample.confirmation, signal), sample.result);
      assert.equal(calls.length, 2);
      for (const [index, call] of calls.entries()) {
        assert.equal(call.path, '/api/account/identity-review?practice=authorization');
        assert.equal(call.options.method, 'POST');
        assert.equal(call.options.credentials, 'same-origin');
        assert.equal(call.options.cache, 'no-store');
        assert.equal(call.options.redirect, 'error');
        assert.deepEqual(call.options.headers, { accept: 'application/json', 'content-type': 'application/json' });
        assert.equal(call.options.signal.aborted, false);
        assert.deepEqual(JSON.parse(call.options.body), { operation: index === 0 ? 'read' : 'confirm',
          input: index === 0 ? sample.binding : sample.confirmation });
      }
    });

    test('the practice client rejects malformed input, redirected responses and invalid practice receipts', async () => {
      const sample = example(); let requests = 0;
      const signal = new AbortController().signal;
      const unused = practice.createPracticeAuthorizationClient({ fetch: async () => { requests++; return json(sample.ready); } });
      await assert.rejects(() => unused.read({ ...sample.binding, signerGrantId: sample.expected.signerGrantId }, signal), clientCode('INVALID_REQUEST', 400));
      await assert.rejects(() => unused.confirm({ ...sample.confirmation, confirmed: false }, signal), clientCode('INVALID_REQUEST', 400));
      assert.equal(requests, 0);
      const redirect = practice.createPracticeAuthorizationClient({ fetch: async () => {
        const response = json(sample.ready);
        Object.defineProperty(response, 'redirected', { value: true });
        return response;
      } });
      await assert.rejects(() => redirect.read(sample.binding, signal), clientCode('IDENTITY_UNAVAILABLE', 502));
      const invalid = practice.createPracticeAuthorizationClient({ fetch: async () => json({ ...sample.result,
        receipt: { ...sample.receipt, identityProofing: 'verified' } }) });
      await assert.rejects(() => invalid.confirm(sample.confirmation, signal), clientCode('PRACTICE_AUTHORIZATION_UNAVAILABLE', 502));
    });

    test('practice confirmation needs the explicit checkbox and refuses repeated saves while one request is pending', async () => {
      const sample = example(), saved = deferred(), calls = []; let reads = 0, ids = 0;
      const controller = practice.createPracticeAuthorizationController({
        async read() { reads++; return sample.ready; },
        async confirm(input) { calls.push(input); return saved.promise; },
      }, { requestId: () => { ids++; return sample.confirmation.requestId; } });
      assert.equal(controller.getServerSnapshot().phase, 'concealed');
      await controller.open(sample.binding);
      await controller.confirm();
      assert.equal(calls.length, 0);
      controller.setConfirmed(true);
      const first = controller.confirm();
      assert.equal(controller.getSnapshot().phase, 'saving');
      controller.setConfirmed(false);
      await controller.confirm(); await controller.retry(); await controller.refresh();
      assert.equal(calls.length, 1); assert.equal(reads, 1); assert.equal(ids, 1);
      assert.deepEqual(calls[0], sample.confirmation);
      saved.resolve(sample.result); await first;
      assert.equal(controller.getSnapshot().phase, 'ready');
      assert.equal(controller.getSnapshot().status.state, 'practice-recorded');
      assert.equal(controller.getSnapshot().confirmed, false);
      controller.setConfirmed(true); await controller.confirm();
      assert.equal(calls.length, 1);
      controller.dispose();
    });

    test('uncertain confirmation and a failed refresh keep the same exact request for retry', async () => {
      const sample = example(), calls = []; let reads = 0, ids = 0;
      const controller = practice.createPracticeAuthorizationController({
        async read() {
          if (++reads === 2) throw new practice.IdentityRequestError('PRACTICE_AUTHORIZATION_UNAVAILABLE', 503);
          return sample.ready;
        },
        async confirm(input) {
          calls.push(input);
          if (calls.length === 1) throw new practice.IdentityRequestError('IDENTITY_UNAVAILABLE', 502);
          return sample.result;
        },
      }, { requestId: () => { ids++; return sample.confirmation.requestId; } });
      await controller.open(sample.binding); controller.setConfirmed(true); await controller.confirm();
      assert.equal(controller.getSnapshot().phase, 'uncertain');
      await controller.refresh();
      assert.equal(controller.getSnapshot().phase, 'uncertain');
      assert.deepEqual(controller.getSnapshot().status, sample.ready);
      assert.equal(controller.getSnapshot().confirmed, true);
      await controller.refresh();
      assert.equal(controller.getSnapshot().phase, 'uncertain');
      await controller.retry();
      assert.equal(ids, 1); assert.equal(calls.length, 2);
      assert.deepEqual(calls[0], sample.confirmation); assert.deepEqual(calls[1], calls[0]);
      assert.equal(controller.getSnapshot().status.state, 'practice-recorded');
      controller.dispose();
    });

    test('a fresh read can resolve an uncertain saved confirmation without another write', async () => {
      const sample = example(); let reads = 0, writes = 0;
      const controller = practice.createPracticeAuthorizationController({
        async read() { return ++reads === 1 ? sample.ready : sample.recorded; },
        async confirm() { writes++; throw new practice.IdentityRequestError('IDENTITY_UNAVAILABLE', 503); },
      }, { requestId: () => sample.confirmation.requestId });
      await controller.open(sample.binding); controller.setConfirmed(true); await controller.confirm();
      assert.equal(controller.getSnapshot().phase, 'uncertain');
      await controller.refresh(); await controller.retry();
      assert.equal(writes, 1);
      assert.equal(controller.getSnapshot().phase, 'ready');
      assert.deepEqual(controller.getSnapshot().status, sample.recorded);
      assert.equal(controller.getSnapshot().confirmed, false);
      controller.dispose();
    });

    for (const statusCode of [401, 403]) {
      test(`${statusCode} ${statusCode === 401 ? 'returns control to Account recovery' : 'keeps practice unavailable without account recovery'}`, async () => {
        for (const stage of ['read', 'confirm']) {
          const sample = example(); let recoveries = 0;
          const error = new practice.IdentityRequestError(statusCode === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN', statusCode);
          const controller = practice.createPracticeAuthorizationController({
            async read() { if (stage === 'read') throw error; return sample.ready; },
            async confirm() { throw error; },
          }, { requestId: () => sample.confirmation.requestId, onAccessDenied: () => { recoveries++; } });
          await controller.open(sample.binding);
          if (stage === 'confirm') { controller.setConfirmed(true); await controller.confirm(); }
          const state = controller.getSnapshot();
          assert.equal(recoveries, statusCode === 401 ? 1 : 0);
          assert.equal(state.phase, statusCode === 401 ? 'concealed' : 'unavailable');
          assert.equal(state.status, null); assert.equal(state.confirmed, false);
          assert.deepEqual(state.binding, statusCode === 401 ? null : sample.binding);
          if (statusCode === 403) assert.equal(state.error, 'FORBIDDEN');
          controller.dispose();
        }
      });
    }

    test('a changed confirmation clears readiness and retry until a fresh read and explicit checkbox', async () => {
      const sample = example(); let writes = 0;
      const controller = practice.createPracticeAuthorizationController({
        async read() { return sample.ready; },
        async confirm() { writes++; throw new practice.IdentityRequestError('PRACTICE_AUTHORIZATION_CHANGED', 409); },
      }, { requestId: () => sample.confirmation.requestId });
      await controller.open(sample.binding); controller.setConfirmed(true); await controller.confirm();
      assert.equal(controller.getSnapshot().phase, 'unavailable');
      assert.equal(controller.getSnapshot().error, 'PRACTICE_AUTHORIZATION_CHANGED');
      assert.equal(controller.getSnapshot().status, null); assert.equal(controller.getSnapshot().confirmed, false);
      await controller.retry(); await controller.confirm();
      assert.equal(writes, 1);
      await controller.refresh();
      assert.equal(controller.getSnapshot().phase, 'ready');
      assert.equal(controller.getSnapshot().confirmed, false);
      await controller.confirm(); assert.equal(writes, 1);
      controller.dispose();
    });

    test('a changed source order in a confirmation result never becomes a current saved receipt', async () => {
      const sample = example(), changed = structuredClone(sample.result);
      changed.receipt.expected.source.sourceDocumentVersionIds.reverse();
      assert.equal(practice.validPracticeAuthorizationResult(changed), true);
      const controller = practice.createPracticeAuthorizationController({
        async read() { return sample.ready; }, async confirm() { return changed; },
      }, { requestId: () => sample.confirmation.requestId });
      await controller.open(sample.binding); controller.setConfirmed(true); await controller.confirm();
      assert.equal(controller.getSnapshot().phase, 'uncertain');
      assert.equal(controller.getSnapshot().status.currentReceipt, null);
      assert.deepEqual(controller.getSnapshot().status.expected.source.sourceDocumentVersionIds,
        sample.expected.source.sourceDocumentVersionIds);
      controller.dispose();
    });

    for (const stage of ['read', 'confirm']) {
      test(`late practice ${stage} results cannot restore concealed or replaced account, session or return content`, async () => {
        for (const change of ['conceal', 'account', 'session', 'return', 'review']) {
          const sample = example(), late = deferred(); let oldSignal, reads = 0, recoveries = 0;
          const controller = practice.createPracticeAuthorizationController({
            async read(input, signal) {
              if (++reads === 1 && stage === 'read') { oldSignal = signal; return late.promise; }
              return { ...sample.ready, viewerUserId: input.expectedViewer.userId,
                expected: { ...sample.expected, returnVersionId: input.returnVersionId, reviewRevision: input.reviewRevision } };
            },
            async confirm(_input, signal) { oldSignal = signal; return late.promise; },
          }, { requestId: () => sample.confirmation.requestId, onAccessDenied: () => { recoveries++; } });
          let pending;
          if (stage === 'read') pending = controller.open(sample.binding);
          else {
            await controller.open(sample.binding); controller.setConfirmed(true); pending = controller.confirm();
          }
          if (change === 'conceal') controller.conceal();
          else {
            const next = structuredClone(sample.binding);
            if (change === 'account') next.expectedViewer.userId = 'another-fictional-practice-client';
            else if (change === 'session') next.expectedViewer.sessionId = 'another-fictional-practice-session';
            else if (change === 'return') next.returnVersionId = '00000000-0000-4000-8000-000000000115';
            else next.reviewRevision++;
            await controller.open(next);
          }
          const current = structuredClone(controller.getSnapshot());
          assert.equal(oldSignal.aborted, true);
          late.resolve(stage === 'read' ? sample.ready : sample.result); await pending;
          assert.deepEqual(controller.getSnapshot(), current);
          assert.equal(controller.getSnapshot().phase, change === 'conceal' ? 'concealed' : 'ready');
          assert.equal(controller.getSnapshot().status?.currentReceipt ?? null, null);
          assert.equal(controller.getSnapshot().confirmed, false); assert.equal(recoveries, 0);
          controller.dispose();
        }
      });
    }
  });
});
