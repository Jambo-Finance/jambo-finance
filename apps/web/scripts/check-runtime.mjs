// One-shot deployment preflight. It never imports the app, migrates or sends mail.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { isDevelopmentScannerOnly, readHostedSpouseTargetSettings, readCustomerReleaseTargetStatus, readDevelopmentUploadTargetSettings } from './customer-release-target.mjs';

const canonicalOrigin = 'https://jambofinance.com';
const caseNoticeReaderPath = '/run/jambo-finance-case-notice/reader.sock';
const mailEndpoint = 'https://cpaas.zoho.com/v1.1/email';
const feedbackWriterRole = 'jambo_mail_feedback_writer';
const feedbackKeys = ['ZEPTOMAIL_FEEDBACK_AGENT_KEY', 'ZEPTOMAIL_FEEDBACK_SIGNING_KEY', 'ZEPTOMAIL_FEEDBACK_DATABASE_URL'];
const forbiddenKeys = [
  'JAMBO_LOCAL_AUTH_ENABLED', 'JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN',
  'MIGRATION_DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'FOUNDER_PROVISION_PASSWORD',
  'PGPASSWORD', 'PGSERVICE', 'PGSERVICEFILE', 'PGPASSFILE',
  'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED',
];
const limits = [
  'Configuration checks do not prove the selected Neon branch or shared Auth-key compatibility.',
  'Purpose-key checks do not prove independent generation or compatibility with existing proofs and queued ciphertext.',
  'Readiness checks do not prove complete schema/grants, ZeptoMail token authorization, Agent limits or delivery.',
];

function scalar(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
    && [...value].every(character => character.codePointAt(0) >= 32 && character.codePointAt(0) !== 127);
}

function email(value) {
  return scalar(value) && value.length <= 320
    && /^[^@\s<>,;]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(value);
}

// Match the maintained mail library's canonical base64 32-byte key contract.
// Keep this checker dependency-free: CI runs it before installing packages.
function purposeKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value)) return false;
  const decoded = Buffer.from(value, 'base64');
  try { return decoded.length === 32 && decoded.toString('base64') === value; }
  finally { decoded.fill(0); }
}

function database(value) {
  if (!scalar(value)) return undefined;
  try {
    const url = new URL(value);
    const keys = [...url.searchParams.keys()];
    if (!['postgres:', 'postgresql:'].includes(url.protocol)
      || (url.port && url.port !== '5432') || url.hash
      || !/^ep-[a-z0-9-]+-pooler(?:\.c-[0-9]+)?\.[a-z0-9-]+\.(?:aws|azure)\.neon\.tech$/.test(url.hostname)
      || new Set(keys).size !== keys.length
      || !keys.every(key => ['sslmode', 'channel_binding'].includes(key))
      || !['require', 'verify-full'].includes(url.searchParams.get('sslmode'))
      || (url.searchParams.has('channel_binding') && url.searchParams.get('channel_binding') !== 'require')) return undefined;
    const name = decodeURIComponent(url.pathname.slice(1));
    const user = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    if (!scalar(name) || name.includes('/') || !scalar(user) || !scalar(password)) return undefined;
    return { host: url.hostname, port: 5432, database: name, user, password };
  } catch {
    return undefined;
  }
}

function feedbackDatabase(env) {
  const writer = database(env.ZEPTOMAIL_FEEDBACK_DATABASE_URL);
  const web = database(env.DATABASE_URL);
  if (!writer || !web || writer.user !== feedbackWriterRole || writer.host !== web.host || writer.database !== web.database) return;
  const url = new URL(env.ZEPTOMAIL_FEEDBACK_DATABASE_URL);
  if (url.protocol === 'postgresql:' && url.searchParams.get('sslmode') === 'verify-full') return writer;
}

function readRuntimeConfiguration(name, read, raw, approvalId) {
  try {
    const sourcePrefix = import.meta.url.endsWith('/scripts/check-runtime.mjs') ? '../src' : './src';
    const source = name === 'preparation-quote-model' ? 'server/tax-filing-cases' : 'configuration';
    const modulePath = new URL(`${sourcePrefix}/${source}/${name}.ts`, import.meta.url);
    const configuration = createRequire(import.meta.url)(fileURLToPath(modulePath));
    return configuration[read](raw, approvalId);
  } catch {
    return undefined;
  }
}

// compose.web.yaml shares this state directory and mounts the tested profile
// read-only. Two equal paths elsewhere can resolve to private container files.
function usesDocumentReleaseMounts(profile) {
  return Boolean(profile?.processorProfileSha256)
    && profile.root === '/var/lib/jambo-finance-intake'
    && profile.processorProfilePath === '/run/jambo-scanner-check/profile.json';
}

/** Compare only the credential-free settings of the two selected images. */
export function intakeDocumentDeploymentsMatch(webSetting, workerSetting, previousWebSetting) {
  const web = readRuntimeConfiguration('intake-document-deployment', 'readIntakeDocumentDeployment', webSetting);
  const worker = readRuntimeConfiguration(
    'intake-document-deployment', 'readIntakeDocumentWorkerDeployment', workerSetting);
  if (!usesDocumentReleaseMounts(web) || !usesDocumentReleaseMounts(worker)
    || web.processorProfileSha256 !== worker.processorProfileSha256) return false;
  const { webWorkloadRoleArn, webWorkloadRoleId } = JSON.parse(workerSetting);
  const previous = previousWebSetting
    ? readRuntimeConfiguration('intake-document-deployment', 'readIntakeDocumentDeployment', previousWebSetting) : web;
  return webWorkloadRoleArn === web.storage.workloadRoleArn && webWorkloadRoleId === web.storage.workloadRoleId
    && usesDocumentReleaseMounts(previous) && ['region', 'bucket', 'expectedBucketOwner', 'kmsKeyArn', 'keyPrefix']
      .every(key => web.storage[key] === worker.storage[key] && web.storage[key] === previous.storage[key]);
}

/** Returns fixed labels only: never include an input value or provider exception. */
export function validateRuntime(env) {
  const errors = [];
  const check = (code, passed) => { if (!passed) errors.push(code); return passed; };
  const checks = {
    canonicalOrigin: check('BETTER_AUTH_URL_INVALID', env.BETTER_AUTH_URL === canonicalOrigin),
    authSecret: check('BETTER_AUTH_SECRET_INVALID', scalar(env.BETTER_AUTH_SECRET) && env.BETTER_AUTH_SECRET.length >= 32),
    // Outbound mail links are independent of per-instance Auth transport. This
    // deployed website has one selected public origin; local/ngrok keep theirs.
    mailOrigin: check('PUBLIC_APP_ORIGIN_INVALID', env.PUBLIC_APP_ORIGIN === canonicalOrigin),
    mailDeliveryKey: check('MAIL_DELIVERY_KEY_INVALID', purposeKey(env.MAIL_DELIVERY_KEY)),
    supportProofKey: check('GENERAL_SUPPORT_PROOF_KEY_INVALID', purposeKey(env.GENERAL_SUPPORT_PROOF_KEY)),
    databaseUrl: check('DATABASE_URL_INVALID', Boolean(database(env.DATABASE_URL))),
    mailEndpoint: check('ZEPTOMAIL_API_URL_INVALID', env.ZEPTOMAIL_API_URL === mailEndpoint),
    mailFrom: check('ZEPTOMAIL_FROM_ADDRESS_INVALID', env.ZEPTOMAIL_FROM_ADDRESS === 'accounts@jambofinance.com'),
    mailToken: check('ZEPTOMAIL_SEND_TOKEN_INVALID', scalar(env.ZEPTOMAIL_SEND_TOKEN)
      && /^[\x21-\x7e]+$/.test(env.ZEPTOMAIL_SEND_TOKEN)),
    mailReplyTo: check('ZEPTOMAIL_REPLY_TO_ADDRESS_INVALID', env.ZEPTOMAIL_REPLY_TO_ADDRESS === undefined
      || env.ZEPTOMAIL_REPLY_TO_ADDRESS === '' || email(env.ZEPTOMAIL_REPLY_TO_ADDRESS)),
    productionRuntime: check('RUNTIME_CONSTANTS_INVALID', env.NODE_ENV === 'production'
      && env.HOSTNAME === '0.0.0.0' && env.PORT === '3000'),
    noOperatorOverrides: check('FORBIDDEN_RUNTIME_OVERRIDE', forbiddenKeys.every(key => env[key] === undefined)),
    // This revision ships the Admin-only Claim assignment boundary. Older
    // standalone images omit this release capability from their fixed checks.
    staffClaimGate: true,
  };
  if (env.JAMBO_CUSTOMER_RELEASE_TARGET !== undefined) {
    checks.customerReleaseTarget = check('CUSTOMER_RELEASE_TARGET_INVALID',
      readCustomerReleaseTargetStatus(env, checks.canonicalOrigin ? canonicalOrigin : undefined) === 'ready');
  }
  // The release helper checks this independently of the database target.
  // Older images admitted new registrations as soon as the target matched.
  const registration = env.JAMBO_CUSTOMER_REGISTRATION_ENABLED;
  if (checks.customerReleaseTarget !== undefined || registration !== undefined) {
    const valid = registration === undefined || registration === 'false'
      || (registration === 'true' && checks.customerReleaseTarget === true);
    checks.customerRegistrationConfig = check('CUSTOMER_REGISTRATION_INVALID', valid);
    if (valid && checks.customerReleaseTarget === true) {
      if (registration === 'true') checks.customerRegistrationOpen = true;
      else checks.customerRegistrationHeld = true;
    }
  }
  if (env.JAMBO_REVIEWED_RETURN_DEPLOYMENT !== undefined) {
    const profile = checks.customerReleaseTarget === true && readRuntimeConfiguration(
      'reviewed-return-deployment', 'readReviewedReturnDeploymentProfile', env.JAMBO_REVIEWED_RETURN_DEPLOYMENT);
    checks.reviewedReturnDeployment = check('REVIEWED_RETURN_DEPLOYMENT_INVALID',
      Boolean(profile));
    if (profile?.officeFilingRelease) checks.officeFilingRelease = true;
    if (profile?.officePreparationFee) {
      checks.officePreparationFee = true;
      checks.providerCheckoutOnly = true;
    }
  }
  if (env.JAMBO_DEVELOPMENT_UPLOAD_TARGET !== undefined) {
    const scannerOnly = isDevelopmentScannerOnly(env, canonicalOrigin);
    const spouse = readHostedSpouseTargetSettings(env, canonicalOrigin);
    if (spouse) checks.developmentSpouseOnly = true;
    checks.developmentUploadTarget = check('DEVELOPMENT_UPLOAD_TARGET_INVALID',
      scannerOnly || Boolean(spouse) || Boolean(readDevelopmentUploadTargetSettings(env, canonicalOrigin)));
    if (scannerOnly) checks.developmentScannerOnly = true;
    checks.developmentRegistrationRestricted = check('DEVELOPMENT_REGISTRATION_REQUIRED',
      env.JAMBO_CUSTOMER_RELEASE_TARGET === undefined && (registration === undefined || registration === 'false'));
  }
  if (env.JAMBO_INTAKE_DOCUMENT_DEPLOYMENT !== undefined) {
    const profile = (checks.customerReleaseTarget === true || checks.developmentUploadTarget === true) && readRuntimeConfiguration(
      'intake-document-deployment', 'readIntakeDocumentDeployment', env.JAMBO_INTAKE_DOCUMENT_DEPLOYMENT);
    checks.intakeDocumentConfig = check('INTAKE_DOCUMENT_CONFIG_INVALID', usesDocumentReleaseMounts(profile));
  }
  if (env.JAMBO_INTAKE_DOCUMENT_DEPLOYMENT !== undefined || env.JAMBO_DOCUMENT_WAKE_SOCKET_PATH !== undefined) {
    checks.documentWakeConfig = check('INTAKE_DOCUMENT_WAKE_CONFIG_INVALID',
      checks.intakeDocumentConfig === true && env.JAMBO_DOCUMENT_WAKE_SOCKET_PATH !== env.MAIL_WAKE_SOCKET_PATH
      && readRuntimeConfiguration('intake-document-deployment', 'isDocumentWakeSocketPath',
        env.JAMBO_DOCUMENT_WAKE_SOCKET_PATH) === true);
  }
  const approvalId = env.JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID;
  if (approvalId !== undefined) {
    checks.ordinaryIntakeConfig = check('ORDINARY_INTAKE_CONFIG_INVALID',
      checks.customerReleaseTarget === true && checks.documentWakeConfig === true
      && env.JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED === 'true' && typeof approvalId === 'string'
      && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(approvalId));
  }
  const requestMail = env.JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED;
  if (env.JAMBO_PREPARATION_QUOTE_DEPLOYMENT !== undefined) {
    checks.preparationQuoteConfig = check('PREPARATION_QUOTE_CONFIG_INVALID', checks.ordinaryIntakeConfig === true
      && Boolean(readRuntimeConfiguration('preparation-quote-model', 'readPreparationQuoteDeployment',
        env.JAMBO_PREPARATION_QUOTE_DEPLOYMENT, approvalId)));
  }
  if (env.CASE_NOTICE_READER_SOCKET_PATH !== undefined) {
    checks.caseNoticeReaderConfig = check('CASE_NOTICE_READER_CONFIG_INVALID',
      (checks.reviewedReturnDeployment === true || requestMail === 'true' && checks.ordinaryIntakeConfig === true)
      && env.CASE_NOTICE_READER_SOCKET_PATH === caseNoticeReaderPath);
  }
  if (requestMail !== undefined) {
    checks.documentRequestMailConfig = check('DOCUMENT_REQUEST_MAIL_CONFIG_INVALID', requestMail === 'false'
      || requestMail === 'true' && checks.ordinaryIntakeConfig === true && checks.caseNoticeReaderConfig === true);
  }
  if (env.JAMBO_REVIEW_READY_MAIL_ENABLED !== undefined) {
    checks.reviewReadyMailConfig = check('REVIEW_READY_MAIL_CONFIG_INVALID',
      env.JAMBO_REVIEW_READY_MAIL_ENABLED === 'false'
      || env.JAMBO_REVIEW_READY_MAIL_ENABLED === 'true' && checks.caseNoticeReaderConfig === true
        && checks.reviewedReturnDeployment === true);
  }
  const encodedAuthSecret = typeof env.BETTER_AUTH_SECRET === 'string'
    ? Buffer.from(env.BETTER_AUTH_SECRET, 'utf8').toString('base64') : undefined;
  checks.distinctPurposeKeys = checks.mailDeliveryKey && checks.supportProofKey
    && env.MAIL_DELIVERY_KEY !== env.GENERAL_SUPPORT_PROOF_KEY
    && [env.MAIL_DELIVERY_KEY, env.GENERAL_SUPPORT_PROOF_KEY]
      .every(value => value !== env.BETTER_AUTH_SECRET && value !== encodedAuthSecret);
  if (checks.mailDeliveryKey && checks.supportProofKey) {
    check('PURPOSE_KEYS_REUSED', checks.distinctPurposeKeys);
  }
  const feedbackEnabled = env.ZEPTOMAIL_FEEDBACK_ENABLED;
  const hasFeedbackSettings = feedbackKeys.some(key => env[key] !== undefined);
  if (feedbackEnabled !== undefined || hasFeedbackSettings) {
    checks.zeptomailFeedbackConfig = check('ZEPTOMAIL_FEEDBACK_CONFIG_INVALID',
      [undefined, 'false', 'true'].includes(feedbackEnabled)
      && (feedbackEnabled !== 'true' && !hasFeedbackSettings || (
        scalar(env.ZEPTOMAIL_FEEDBACK_AGENT_KEY) && /^[A-Za-z0-9._:-]{1,512}$/.test(env.ZEPTOMAIL_FEEDBACK_AGENT_KEY)
        && scalar(env.ZEPTOMAIL_FEEDBACK_SIGNING_KEY) && /^[\x21-\x7e]+$/.test(env.ZEPTOMAIL_FEEDBACK_SIGNING_KEY)
        && Boolean(feedbackDatabase(env)))));
  }
  return {
    ok: errors.length === 0,
    mode: 'config',
    checks,
    errors,
    limits,
  };
}

function defaultDatabaseClient(options) {
  // The runtime copy sits beside the standalone app's server.js/node_modules.
  const require = createRequire(new URL('./server.js', import.meta.url));
  const { Client } = require('pg');
  return new Client(options);
}

function verifiedDatabaseTls(client) {
  const stream = client.connection?.stream;
  return client.ssl?.rejectUnauthorized === true && stream?.encrypted && stream.authorized === true && !stream.authorizationError;
}

async function checkFeedbackReadiness(env, createDatabaseClient, result) {
  let client;
  let databaseError = false;
  try {
    const expected = feedbackDatabase(env);
    client = createDatabaseClient({ ...expected, enableChannelBinding: true,
      connectionTimeoutMillis: 5_000, query_timeout: 5_000, statement_timeout: 5_000,
      ssl: { rejectUnauthorized: true, servername: expected.host } });
    client.on('error', () => { databaseError = true; });
    await client.connect();
    if (!verifiedDatabaseTls(client)) throw new Error();
    // A catalog-only statement under the actual receiver login. Readiness never
    // exercises an INSERT, reads receipt contents, or invokes the provider.
    const { rows } = await client.query(`WITH feedback AS (
      SELECT to_regclass('public.mail_feedback_receipt') AS receipts, to_regclass('public.mail_feedback_review') AS review
    ) SELECT
      COALESCE(receipts.relkind = 'r' AND NOT receipts.relrowsecurity AND receipts.relpersistence = 'p'
        AND review.relkind = 'v'
        AND (SELECT count(*) = 5 AND bool_and(a.attnotnull
          AND (a.attname IN ('agent_key','webhook_request_id','payload_sha256') AND a.atttypid = 'text'::regtype
            OR a.attname = 'events' AND a.atttypid = 'jsonb'::regtype
            OR a.attname = 'received_at' AND a.atttypid = 'timestamptz'::regtype
              AND COALESCE(pg_catalog.pg_get_expr(def.adbin, def.adrelid) = 'now()', false)))
          FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef def ON def.adrelid = a.attrelid AND def.adnum = a.attnum
          WHERE a.attrelid = receipts.oid AND a.attnum > 0 AND NOT a.attisdropped)
        AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conrelid = receipts.oid
          AND c.convalidated AND c.contype = 'p' AND NOT c.condeferrable
          AND pg_catalog.pg_get_constraintdef(c.oid) = 'PRIMARY KEY (agent_key, webhook_request_id, payload_sha256)')
        AND (SELECT count(*) = 4 FROM pg_catalog.pg_constraint c WHERE c.conrelid = receipts.oid
          AND c.contype = 'c' AND c.convalidated AND COALESCE((pg_catalog.to_jsonb(c)->>'conenforced')::boolean, true)
          AND c.conname IN ('mail_feedback_agent_ck','mail_feedback_webhook_ck','mail_feedback_hash_ck','mail_feedback_events_ck')), false) AS schema,
      COALESCE(current_database() = $1 AND current_user = $2 AND session_user = current_user
        AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolinherit OR r.rolbypassrls OR r.rolreplication)
        AND r.oid NOT IN (d.datdba, receipts.relowner, review.relowner)
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid)
        AND pg_catalog.has_schema_privilege('public', 'USAGE')
        AND NOT pg_catalog.has_schema_privilege('public', 'CREATE,USAGE WITH GRANT OPTION')
        AND (SELECT count(*) = 4 FROM pg_catalog.pg_attribute a WHERE a.attrelid = receipts.oid AND NOT a.attisdropped
          AND a.attname IN ('agent_key','webhook_request_id','payload_sha256','events')
          AND pg_catalog.has_column_privilege(receipts.oid, a.attnum, 'INSERT'))
        AND NOT pg_catalog.has_column_privilege(receipts.oid, 'received_at', 'INSERT')
        AND NOT pg_catalog.has_any_column_privilege(receipts.oid, 'SELECT,UPDATE,REFERENCES,INSERT WITH GRANT OPTION')
        AND NOT pg_catalog.has_table_privilege(receipts.oid, 'INSERT,DELETE,TRUNCATE,TRIGGER')
        AND NOT pg_catalog.has_any_column_privilege(review.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
        AND NOT pg_catalog.has_table_privilege(review.oid, 'DELETE,TRUNCATE,TRIGGER')
        AND NOT CASE WHEN current_setting('server_version_num')::int >= 170000
          THEN pg_catalog.has_table_privilege(receipts.oid, 'MAINTAIN') OR pg_catalog.has_table_privilege(review.oid, 'MAINTAIN')
          ELSE false END, false) AS writer
      FROM feedback f JOIN pg_catalog.pg_roles r ON r.rolname = current_user
      JOIN pg_catalog.pg_database d ON d.datname = current_database()
      LEFT JOIN pg_catalog.pg_class receipts ON receipts.oid = f.receipts
      LEFT JOIN pg_catalog.pg_class review ON review.oid = f.review`, [expected.database, expected.user]);
    const row = rows?.length === 1 ? rows[0] : undefined;
    result.checks.zeptomailFeedbackSchema = row?.schema === true;
    result.checks.zeptomailFeedbackWriter = result.checks.zeptomailFeedbackSchema && row?.writer === true;
    if (!result.checks.zeptomailFeedbackSchema) result.errors.push('ZEPTOMAIL_FEEDBACK_SCHEMA_REQUIRED');
    else if (!result.checks.zeptomailFeedbackWriter) result.errors.push('ZEPTOMAIL_FEEDBACK_WRITER_REQUIRED');
  } catch {
    databaseError = true;
  } finally {
    if (client) {
      try { await client.end(); }
      catch { databaseError = true; }
    }
  }
  if (databaseError) {
    result.checks.zeptomailFeedbackWriter = false;
    result.errors.push('ZEPTOMAIL_FEEDBACK_READINESS_FAILED');
  }
}

export function checkReviewReadyMail(client) {
  return checkCaseNotice(client, 'review-ready');
}

async function checkCaseNotice(client, kind) {
  const review = kind === 'review-ready';
  const constraints = ['mail_delivery_kind_ck', 'mail_delivery_domain_ck'];
  const columns = ['id', 'kind', 'source_id', 'tax_filing_case_id', 'requester_user_id',
    'membership_revision', 'recipient_email', 'locale', 'origin'];
  if (review) {
    constraints.push('mail_delivery_return_review_ck');
    columns.push('case_return_review_event_id', 'case_return_version_id', 'case_return_review_revision', 'case_return_client_grant_id');
  }
  // The Web login may inspect the catalog. It does not read or claim queue jobs here.
  const { rows } = await client.query(`WITH target AS (
      SELECT to_regclass('public.mail_delivery') AS delivery, to_regclass('application_jobs.job') AS job
    ), needed AS (
      SELECT delivery AS relation, unnest($1::text[]) AS column_name, 'INSERT' AS privilege FROM target UNION ALL
      SELECT delivery, unnest($1::text[] || ARRAY['state','attempt_token','lease_expires_at']), 'SELECT' FROM target UNION ALL
      SELECT job, unnest(ARRAY['id','name','data','policy','retry_limit','retry_delay','retry_backoff',
        'retry_delay_max','expire_seconds','deletion_seconds','keep_until','start_after']), 'INSERT' FROM target UNION ALL
      SELECT job, unnest(ARRAY['id','name','data','policy','retry_limit','retry_delay','retry_backoff',
        'retry_delay_max','expire_seconds','deletion_seconds','start_after']), 'SELECT' FROM target
    )
    SELECT COALESCE(
      (SELECT count(*) = cardinality($2::text[]) FROM pg_catalog.pg_constraint
        WHERE conrelid = target.delivery AND contype = 'c' AND convalidated
        AND COALESCE((pg_catalog.to_jsonb(pg_constraint)->>'conenforced')::boolean, true)
        AND conname = ANY($2::text[]) AND strpos(pg_get_constraintdef(oid), quote_literal($3::text)) > 0)
      AND target.job IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM needed
        LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = needed.relation AND a.attname = needed.column_name
          AND a.attnum > 0 AND NOT a.attisdropped WHERE a.attnum IS NULL), false) AS schema,
      COALESCE(pg_catalog.has_schema_privilege(to_regnamespace('application_jobs'), 'USAGE')
        AND (SELECT bool_and(COALESCE(pg_catalog.has_column_privilege(needed.relation, a.attnum, needed.privilege), false))
          FROM needed LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = needed.relation AND a.attname = needed.column_name
            AND a.attnum > 0 AND NOT a.attisdropped), false) AS privileges
    FROM target`, [columns, constraints, kind]);
  const row = rows?.length === 1 ? rows[0] : undefined;
  return { schema: row?.schema === true, privileges: row?.schema === true && row.privileges === true };
}

function checkFileRequests(client) {
  return checkWebColumns(client, { fileRequests: true },
    name => name === 'tax_filing_case_file_request' || name === 'tax_filing_case_file_request_slot');
}

// 0052 changes no columns or grants. Check the two new price paths and the
// one-price-per-revision index without reading the journal or customer data.
export async function checkFounderOfferSchema(client) {
  const { rows } = await client.query(`SELECT
    (SELECT pg_catalog.jsonb_object_agg(k.conname, pg_catalog.pg_get_expr(k.conbin, k.conrelid, true))
      FROM pg_catalog.pg_constraint k WHERE k.conrelid = i.indrelid
        AND k.conname IN ('preparation_quote_chain_ck', 'preparation_quote_terms_ck')
        AND k.contype = 'c' AND k.convalidated
        AND COALESCE((pg_catalog.to_jsonb(k)->>'conenforced')::boolean, true)) AS rules,
    pg_catalog.pg_get_expr(i.indpred, i.indrelid, true) AS predicate
    FROM pg_catalog.pg_index i
    WHERE i.indrelid = pg_catalog.to_regclass('public.tax_filing_preparation_quote_event')
      AND i.indexrelid = pg_catalog.to_regclass('public.preparation_quote_price_uq')
      AND i.indisunique AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
      AND i.indnkeyatts = 2 AND i.indexprs IS NULL
      AND pg_catalog.pg_get_indexdef(i.indexrelid, 1, true) = 'case_id'
      AND pg_catalog.pg_get_indexdef(i.indexrelid, 2, true) = 'revision'`);
  const row = rows?.length === 1 ? rows[0] : undefined;
  const price = "kind = ANY (ARRAY['proposal'::text, 'founder-offer'::text])";
  const chain = row?.rules?.preparation_quote_chain_ck;
  return (row?.predicate === price || row?.predicate === `(${price})`)
    && row.rules?.preparation_quote_terms_ck?.includes(price) === true
    && chain?.includes("WHEN 'founder-offer'::text THEN") === true
    && chain.includes("previous_kind = ANY (ARRAY['approval'::text, 'founder-offer'::text])");
}

// Match assertAcceptedPreparationFee. A saved Start still binds the return
// to the accepted price after new offers are disabled. Check only its reads.
async function checkReviewedReturnPrice(client) {
  const reads = [
    { relation: 'tax_filing_preparation_action', columns: ['operation', 'input_id', 'pickup_id', 'actor_user_id'] },
    { relation: 'tax_filing_preparation_quote_event', columns: ['id', 'case_id', 'submission_id', 'assignment_id',
      'proposer_user_id', 'payer_user_id', 'revision', 'kind', 'previous_id', 'previous_kind', 'amount_cents'] },
    { relation: 'tax_filing_case', columns: ['id', 'created_by_user_id'] },
  ];
  const { rows } = await client.query(`WITH price_reads AS (
    SELECT c.oid, a.attnum
    FROM jsonb_to_recordset($1::jsonb) AS needed(relation text, columns text[])
    CROSS JOIN unnest(needed.columns) AS col(name)
    LEFT JOIN pg_catalog.pg_class c ON c.relnamespace = pg_catalog.to_regnamespace('public')
      AND c.relname = needed.relation AND c.relkind = 'r' AND c.relpersistence = 'p' AND NOT c.relrowsecurity
    LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = col.name
      AND a.attnum > 0 AND NOT a.attisdropped
  )
  SELECT bool_and(attnum IS NOT NULL) AS schema,
    pg_catalog.has_schema_privilege('public', 'USAGE') AND
    bool_and(COALESCE(pg_catalog.has_column_privilege(oid, attnum, 'SELECT'), false)) AS privileges
  FROM price_reads`, [JSON.stringify(reads)]);
  const row = rows?.length === 1 ? rows[0] : undefined;
  return { schema: row?.schema === true, privileges: row?.schema === true && row.privileges === true };
}

export async function checkDocumentRequestMail(client) {
  const rights = await checkFileRequests(client);
  return rights.privileges ? checkCaseNotice(client, 'document-request') : rights;
}

async function checkWebColumns(client, options, include) {
  const { getNeonDocumentProfile } = await import('./neon-runtime-profile.mjs');
  const expected = getNeonDocumentProfile('web', options).tables.filter(table => include(table.table))
    .map(table => ({ table_name: table.table, readable: table.select, appendable: table.insert || [], editable: table.update }));
  const { rows } = await client.query(`WITH web_relations AS (
    SELECT needed.*, c.oid, c.relkind, c.relpersistence, c.relrowsecurity
    FROM jsonb_to_recordset($1::jsonb) AS needed(table_name text, readable text[], appendable text[], editable text[])
    LEFT JOIN pg_catalog.pg_class c ON c.oid = pg_catalog.to_regclass(pg_catalog.format('public.%I', needed.table_name))
  )
  SELECT COALESCE(bool_and(oid IS NOT NULL AND relkind = 'r' AND relpersistence = 'p' AND NOT relrowsecurity
    AND ARRAY(SELECT a.attname::text FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped) @> (readable || appendable || editable)), false) AS schema,
    COALESCE(bool_and(oid IS NOT NULL
      AND NOT pg_catalog.has_table_privilege(oid, 'DELETE,TRUNCATE,TRIGGER')
      AND NOT CASE WHEN current_setting('server_version_num')::int >= 170000
        THEN pg_catalog.has_table_privilege(oid, 'MAINTAIN') ELSE false END
      AND NOT pg_catalog.has_any_column_privilege(oid, 'REFERENCES, UPDATE WITH GRANT OPTION, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION')
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped
        AND (pg_catalog.has_column_privilege(r.oid, a.attnum, 'SELECT') <> (a.attname = ANY(r.readable))
          OR pg_catalog.has_column_privilege(r.oid, a.attnum, 'UPDATE') <> (a.attname = ANY(r.editable))
          OR pg_catalog.has_column_privilege(r.oid, a.attnum, 'INSERT') <> (a.attname = ANY(r.appendable))))), false) AS privileges
    FROM web_relations r`, [JSON.stringify(expected)]);
  const row = rows?.length === 1 ? rows[0] : undefined;
  return { schema: row?.schema === true, privileges: row?.schema === true && row.privileges === true };
}

export function checkOfficePreparationFee(client) {
  return checkWebColumns(client, { preparationFees: true, preparationFeeEvidence: true },
    name => name.startsWith('tax_filing_case_preparation_fee_'));
}

export async function checkOrdinaryIntake(client, approvalId, founderUserId) {
  const rights = await checkWebColumns(client, { ordinaryIntakeStaffHandoff: true }, name =>
    ['tax_filing_case_intake_release_approval', 'tax_filing_case_intake_case_authority',
      'tax_filing_case_intake_staff_handoff'].includes(name));
  if (!rights.privileges) return { ...rights, current: false };
  const { rows } = await client.query(`SELECT revision, profile, profile_sha256
    FROM public.tax_filing_case_intake_release_approval
    WHERE id = $1 AND revoked_at IS NULL AND starts_at <= clock_timestamp() AND expires_at > clock_timestamp()
      AND ($2::text IS NULL OR $2 IN (primary_approver_id, backup_approver_id))`, [approvalId, founderUserId ?? null]);
  const row = rows.length === 1 && rows[0];
  // The Case runtime still parses the policy and checks each person's permissions
  // in the request transaction. Only a pass/fail leaves this one-shot check.
  const profile = row?.profile;
  const current = profile?.approvalId === approvalId && profile.approvalRevision === row.revision
    && createHash('sha256').update(JSON.stringify(profile, (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest('hex') === row.profile_sha256;
  return { ...rights, current };
}

const guidedIntakeAnswersCheck = "CHECK (guided_answers IS NULL OR jsonb_typeof(guided_answers) = 'object'::text AND octet_length(guided_answers::text) <= 524288)";
const guidedIntakeReceiptsCheck = "CHECK (jsonb_typeof(document_receipts) = 'array'::text AND octet_length(document_receipts::text) <= 524288)";
const guidedIntakeColumns = { guided_answers: ['jsonb', false, null], document_receipts: ['jsonb', true, "'[]'::jsonb"] };
// Match the stable 0019 tables. The restricted runtime cannot read the migration journal.
const guidedIntakeCatalog = {
  tax_filing_case_guided_intake: {
    columns: { tax_filing_case_id: ['uuid', true, null], ...guidedIntakeColumns },
    constraints: {
      tax_filing_case_guided_intake_pkey: 'PRIMARY KEY (tax_filing_case_id)',
      guided_intake_core_fk: 'FOREIGN KEY (tax_filing_case_id) REFERENCES tax_filing_case_intake(tax_filing_case_id) ON DELETE RESTRICT',
      guided_intake_answers_ck: guidedIntakeAnswersCheck,
      guided_intake_receipts_ck: guidedIntakeReceiptsCheck,
    },
  },
  tax_filing_case_guided_intake_command: {
    columns: { actor_user_id: ['text', true, null], request_id: ['uuid', true, null], ...guidedIntakeColumns },
    constraints: {
      guided_intake_command_pk: 'PRIMARY KEY (actor_user_id, request_id)',
      guided_intake_command_core_fk: 'FOREIGN KEY (actor_user_id, request_id) REFERENCES tax_filing_case_intake_command(actor_user_id, request_id) ON DELETE RESTRICT',
      guided_intake_command_answers_ck: guidedIntakeAnswersCheck,
      guided_intake_command_receipts_ck: guidedIntakeReceiptsCheck,
    },
  },
};

function matchesCatalogEntries(actual, expected) {
  return actual && Object.keys(actual).length === Object.keys(expected).length
    && Object.entries(expected).every(([name, value]) => JSON.stringify(actual[name]) === JSON.stringify(value));
}

async function checkGuidedIntake(client) {
  const { rows } = await client.query(`SELECT c.relname AS name,
      c.relkind = 'r' AND c.relpersistence = 'p' AND NOT c.relrowsecurity AND NOT c.relispartition AS regular,
      (SELECT pg_catalog.jsonb_object_agg(a.attname, pg_catalog.jsonb_build_array(
        pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_catalog.pg_get_expr(d.adbin, d.adrelid, true)))
       FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
      (SELECT pg_catalog.jsonb_object_agg(k.conname, pg_catalog.replace(
        pg_catalog.pg_get_constraintdef(k.oid, true), ' REFERENCES public.', ' REFERENCES '))
       FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid AND k.contype IN ('p', 'f', 'c')
         AND k.convalidated AND NOT k.condeferrable
         AND COALESCE((pg_catalog.to_jsonb(k)->>'conenforced')::boolean, true)
         AND (k.contype <> 'f' OR k.confrelid IN (pg_catalog.to_regclass('public.tax_filing_case_intake'),
           pg_catalog.to_regclass('public.tax_filing_case_intake_command')))) AS constraints,
      pg_catalog.has_schema_privilege(n.oid, 'USAGE')
        AND NOT pg_catalog.has_schema_privilege(n.oid, 'CREATE, USAGE WITH GRANT OPTION')
        AND pg_catalog.has_table_privilege(c.oid, 'SELECT')
        AND pg_catalog.has_table_privilege(c.oid, 'INSERT')
        AND NOT pg_catalog.has_table_privilege(c.oid, 'UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
        AND NOT CASE WHEN current_setting('server_version_num')::int >= 170000
          THEN pg_catalog.has_table_privilege(c.oid, 'MAINTAIN') ELSE false END
        AND (SELECT pg_catalog.bool_and(
          pg_catalog.has_column_privilege(c.oid, a.attnum, 'UPDATE') =
            (c.relname = 'tax_filing_case_guided_intake' AND a.attname IN ('guided_answers', 'document_receipts'))
          AND NOT pg_catalog.has_column_privilege(c.oid, a.attnum,
            'REFERENCES, SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION, UPDATE WITH GRANT OPTION'))
          FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped)
        AS privileges
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname IN ('tax_filing_case_guided_intake', 'tax_filing_case_guided_intake_command')`);
  const schema = rows?.length === Object.keys(guidedIntakeCatalog).length
    && Object.entries(guidedIntakeCatalog).every(([name, expected]) => {
      const table = rows.find(row => row.name === name);
      return table?.regular === true && matchesCatalogEntries(table.columns, expected.columns)
        && matchesCatalogEntries(table.constraints, expected.constraints);
    });
  return { schema, privileges: schema && rows.every(row => row.privileges === true) };
}

export async function checkReadiness(env, { createDatabaseClient = defaultDatabaseClient } = {}) {
  const result = { ...validateRuntime(env), mode: 'readiness' };
  result.checks = { ...result.checks, databaseConnection: false, databaseIdentity: false,
    restrictedDatabaseRole: false };
  const caseAlertEnabled = env.CASE_SUPPORT_QUEUE_NOTICE_ENABLED === 'true';
  const guidedIntakeEnabled = env.JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED === 'true';
  const feedbackEnabled = env.ZEPTOMAIL_FEEDBACK_ENABLED === 'true';
  const reviewReadyMailEnabled = env.JAMBO_REVIEW_READY_MAIL_ENABLED === 'true';
  const requestMailEnabled = env.JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED === 'true';
  if (result.checks.reviewedReturnDeployment) {
    result.checks.reviewedReturnPriceSchema = false;
    result.checks.reviewedReturnPricePrivileges = false;
  }
  if (result.checks.officeFilingRelease) result.checks.officeFilingGuard = false;
  if (result.checks.officePreparationFee) {
    result.checks.officePreparationFeeSchema = false;
    result.checks.officePreparationFeePrivileges = false;
  }
  if (caseAlertEnabled) result.checks.caseAlertSchema = false;
  if (result.checks.ordinaryIntakeConfig) {
    result.checks.ordinaryIntakeSchema = false;
    result.checks.ordinaryIntakePrivileges = false;
    result.checks.ordinaryIntakeApproval = false;
  }
  if (requestMailEnabled) {
    result.checks.documentRequestMailSchema = false;
    result.checks.documentRequestMailPrivileges = false;
  }
  if (result.checks.preparationQuoteConfig) {
    result.checks.preparationQuoteSchema = false;
    result.checks.preparationQuotePrivileges = false;
  }
  if (reviewReadyMailEnabled) {
    result.checks.reviewReadyMailSchema = false;
    result.checks.reviewReadyMailPrivileges = false;
  }
  if (guidedIntakeEnabled) {
    result.checks.guidedIntakeSchema = false;
    result.checks.guidedIntakePrivileges = false;
  }
  if (feedbackEnabled) {
    result.checks.zeptomailFeedbackSchema = false;
    result.checks.zeptomailFeedbackWriter = false;
  }
  if (!result.ok) return result;

  const expected = database(env.DATABASE_URL);
  let client;
  let transaction = false;
  let databaseError = false;
  try {
    client = createDatabaseClient({ ...expected, enableChannelBinding: true,
      connectionTimeoutMillis: 5_000, query_timeout: 5_000, statement_timeout: 5_000,
      ssl: { rejectUnauthorized: true, servername: expected.host } });
    // pg can emit an idle connection error between awaited queries. Handle it
    // without allowing Node's unhandled-event stack to expose provider details.
    client.on('error', () => { databaseError = true; });
    await client.connect();
    if (!verifiedDatabaseTls(client)) throw new Error();
    result.checks.databaseConnection = true;
    await client.query('BEGIN READ ONLY');
    transaction = true;
    const ping = await client.query('SELECT 1 AS ready');
    if (ping.rows?.length !== 1 || ping.rows[0].ready !== 1) throw new Error();
    const identity = await client.query(`SELECT current_database() AS database_name,
      current_user AS role_name, r.rolsuper, r.rolcreaterole, r.rolcreatedb,
      r.rolbypassrls, r.rolreplication, (r.oid = d.datdba) AS owns_database
      FROM pg_catalog.pg_roles r CROSS JOIN pg_catalog.pg_database d
      WHERE r.rolname = current_user AND d.datname = current_database()`);
    const row = identity.rows?.length === 1 ? identity.rows[0] : undefined;
    result.checks.databaseIdentity = Boolean(row && row.database_name === expected.database && row.role_name === expected.user);
    result.checks.restrictedDatabaseRole = Boolean(row && ['rolsuper', 'rolcreaterole', 'rolcreatedb',
      'rolbypassrls', 'rolreplication', 'owns_database'].every(key => row[key] === false));
    if (databaseError || !result.checks.databaseIdentity || !result.checks.restrictedDatabaseRole) throw new Error();
    if (caseAlertEnabled) {
      const schema = await client.query(`SELECT count(*)::int = 3 AS ready
        FROM pg_catalog.pg_constraint WHERE conrelid=to_regclass('public.mail_delivery')
          AND contype='c' AND convalidated
          AND conname IN ('mail_delivery_kind_ck','mail_delivery_domain_ck','mail_delivery_recipient_ck')
          AND strpos(pg_get_constraintdef(oid), '''case-support-queue''') > 0`);
      result.checks.caseAlertSchema = schema.rows?.length === 1 && schema.rows[0].ready === true;
      if (!result.checks.caseAlertSchema) result.errors.push('CASE_ALERT_SCHEMA_REQUIRED');
    }
    if (result.checks.ordinaryIntakeConfig) {
      const approvalId = env.JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID;
      const terms = result.checks.preparationQuoteConfig && readRuntimeConfiguration('preparation-quote-model',
        'readPreparationQuoteDeployment', env.JAMBO_PREPARATION_QUOTE_DEPLOYMENT, approvalId);
      const { schema, privileges, current } = await checkOrdinaryIntake(client, approvalId, terms?.founderUserId);
      result.checks.ordinaryIntakeSchema = schema;
      result.checks.ordinaryIntakePrivileges = privileges;
      result.checks.ordinaryIntakeApproval = current;
      if (!schema) result.errors.push('ORDINARY_INTAKE_SCHEMA_REQUIRED');
      else if (!privileges) result.errors.push('ORDINARY_INTAKE_PRIVILEGES_REQUIRED');
      else if (!current) result.errors.push('ORDINARY_INTAKE_APPROVAL_REQUIRED');
      if (result.checks.preparationQuoteConfig) {
        // Start still checks pending requests when new requests have been turned off.
        const rights = await checkWebColumns(client, { preparationQuotes: true, fileRequests: !requestMailEnabled },
          name => name === 'tax_filing_preparation_quote_event' || name.startsWith('tax_filing_case_file_request'));
        result.checks.preparationQuoteSchema = rights.schema && await checkFounderOfferSchema(client);
        result.checks.preparationQuotePrivileges = result.checks.preparationQuoteSchema && rights.privileges;
        if (!result.checks.preparationQuoteSchema) result.errors.push('PREPARATION_QUOTE_SCHEMA_REQUIRED');
        else if (!rights.privileges) result.errors.push('PREPARATION_QUOTE_PRIVILEGES_REQUIRED');
      }
    }
    for (const [enabled, key, code, read] of [
      [result.checks.reviewedReturnDeployment, 'reviewedReturnPrice', 'REVIEWED_RETURN_PRICE', checkReviewedReturnPrice],
      [reviewReadyMailEnabled, 'reviewReadyMail', 'REVIEW_READY_MAIL', checkReviewReadyMail],
      [requestMailEnabled, 'documentRequestMail', 'DOCUMENT_REQUEST_MAIL', checkDocumentRequestMail],
    ]) {
      if (!enabled) continue;
      const { schema, privileges } = await read(client);
      result.checks[key + 'Schema'] = schema;
      result.checks[key + 'Privileges'] = privileges;
      if (!schema) result.errors.push(code + '_SCHEMA_REQUIRED');
      else if (!privileges) result.errors.push(code + '_PRIVILEGES_REQUIRED');
    }
    if (guidedIntakeEnabled) {
      const { schema, privileges } = await checkGuidedIntake(client);
      result.checks.guidedIntakeSchema = schema;
      result.checks.guidedIntakePrivileges = privileges;
      if (!schema) result.errors.push('GUIDED_INTAKE_SCHEMA_REQUIRED');
      else if (!privileges) result.errors.push('GUIDED_INTAKE_PRIVILEGES_REQUIRED');
    }
    if (result.checks.officeFilingRelease) {
      const guard = await client.query(`SELECT count(*) = 5 AND COALESCE(bool_and(
        pg_catalog.has_column_privilege(c.oid, a.attnum, 'SELECT')), false) AS ready
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
        WHERE n.nspname = 'public' AND c.relname = 'tax_filing_case_manual_filing_event'
          AND c.relkind = 'r' AND c.relpersistence = 'p' AND NOT c.relrowsecurity
          AND a.attnum > 0 AND NOT a.attisdropped
          AND a.attname IN ('case_id', 'office_id', 'lane', 'action', 'outcome')`);
      result.checks.officeFilingGuard = guard.rows?.length === 1 && guard.rows[0].ready === true;
      if (!result.checks.officeFilingGuard) result.errors.push('OFFICE_FILING_GUARD_REQUIRED');
    }
    if (result.checks.officePreparationFee) {
      const { schema, privileges } = await checkOfficePreparationFee(client);
      result.checks.officePreparationFeeSchema = schema;
      result.checks.officePreparationFeePrivileges = privileges;
      if (!schema) result.errors.push('OFFICE_PREPARATION_FEE_SCHEMA_REQUIRED');
      else if (!privileges) result.errors.push('OFFICE_PREPARATION_FEE_PRIVILEGES_REQUIRED');
    }
  } catch {
    result.errors.push('DATABASE_READINESS_FAILED');
  } finally {
    if (transaction) {
      try { await client.query('ROLLBACK'); }
      catch { result.errors.push('DATABASE_ROLLBACK_FAILED'); }
    }
    if (client) {
      try { await client.end(); }
      catch { result.errors.push('DATABASE_CLOSE_FAILED'); }
    }
  }
  if (databaseError && !result.errors.includes('DATABASE_READINESS_FAILED')) result.errors.push('DATABASE_READINESS_FAILED');
  if (feedbackEnabled && result.errors.length === 0) await checkFeedbackReadiness(env, createDatabaseClient, result);
  result.ok = result.errors.length === 0;
  return result;
}

async function main() {
  const mode = process.argv[2] ?? 'config';
  if (process.argv.length > 3 || !['config', 'readiness', 'intake-document-pair'].includes(mode)) {
    process.stderr.write('Runtime check refused: expected config, readiness or intake-document-pair.\n');
    process.exitCode = 2;
    return;
  }
  try {
    let result;
    if (mode === 'intake-document-pair') {
      const pair = intakeDocumentDeploymentsMatch(
        process.env.JAMBO_INTAKE_DOCUMENT_DEPLOYMENT, process.env.JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT,
        process.env.JAMBO_PRIOR_DOCUMENT_DEPLOYMENT);
      const checks = { intakeDocumentPair: pair };
      // The release helper selects a separate immutable profile for each saved release.
      if (process.env.DOCUMENT_PROFILE_VOLUME !== undefined) {
        checks.intakeDocumentProfileVolume = pair && process.env.DOCUMENT_PROFILE_VOLUME
          === 'jambo-finance-scanner-' + JSON.parse(process.env.JAMBO_INTAKE_DOCUMENT_DEPLOYMENT).processorProfileSha256;
      }
      const ok = pair && checks.intakeDocumentProfileVolume !== false;
      result = { ok, mode, checks, errors: ok ? [] : ['INTAKE_DOCUMENT_PAIR_INVALID'] };
    } else {
      result = mode === 'readiness' ? await checkReadiness(process.env) : validateRuntime(process.env);
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } catch {
    process.stderr.write('Runtime check failed without exposing configuration details.\n');
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
