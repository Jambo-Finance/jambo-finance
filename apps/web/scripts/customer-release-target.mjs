import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { platform } from 'node:process';
import { URL } from 'node:url';

const targetFields = ['authOrigin', 'databaseHost', 'databasePort', 'databaseName', 'databaseRole'];

// The Mac's Unix socket path limit is shorter than the selected private PDF
// directory. Only the operator creates this user-owned private directory.
export function developmentDraftChannel(target) {
  const selection = createHash('sha256').update(JSON.stringify(target)).digest('hex');
  const directory = (platform === 'darwin' ? '/private/tmp' : '/tmp') + '/jf-practice-' + selection.slice(0, 32);
  return { selection, directory, socketPath: directory + '/app.sock' };
}

function selectedTarget(value, fields) {
  const target = JSON.parse(value);
  return target && typeof target === 'object' && !Array.isArray(target)
    && Object.keys(target).length === fields.length && fields.every(field => Object.hasOwn(target, field)) ? target : undefined;
}

function matchesDatabaseTarget(env, authOrigin, target) {
  const database = new URL(env.DATABASE_URL);
  const databaseRole = decodeURIComponent(database.username);
  const databaseName = database.pathname.slice(1);
  const databaseHost = database.hostname.toLowerCase();
  const databasePort = Number(database.port || '5432');
  const parameters = database.searchParams;
  const channelBinding = parameters.getAll('channel_binding');
  // Do not let DSN query settings override the matched target or TLS mode.
  if (!['postgresql:', 'postgres:'].includes(database.protocol) || !database.password || database.hash || databasePort < 1
    || (!database.port && env.PGPORT !== undefined)
    || isIP(databaseHost) || databaseHost.endsWith('.localhost') || databaseHost.length > 253
    || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(databaseHost)
    || !/^[a-z_][a-z0-9_]{0,62}$/.test(databaseName) || !/^[a-z_][a-z0-9_]{0,62}$/.test(databaseRole)
    || [...parameters.keys()].some(key => key !== 'sslmode' && key !== 'channel_binding')
    || parameters.getAll('sslmode').length !== 1 || parameters.get('sslmode') !== 'verify-full'
    || channelBinding.length > 1 || channelBinding.length === 1 && channelBinding[0] !== 'require') return false;
  return target.authOrigin === authOrigin && target.databaseHost === databaseHost
    && target.databasePort === databasePort && target.databaseName === databaseName && target.databaseRole === databaseRole;
}

/**
 * Match a credential-free target to the runtime settings without opening a connection.
 * @param {NodeJS.ProcessEnv} env
 * @param {string | undefined} authOrigin The origin admitted by the caller's transport checks.
 * @returns {'not-selected' | 'ready' | 'unavailable'}
 */
export function readCustomerReleaseTargetStatus(env, authOrigin) {
  const selected = env.JAMBO_CUSTOMER_RELEASE_TARGET;
  if (selected === undefined) return 'not-selected';
  const databaseUrl = env.DATABASE_URL;
  if (env.JAMBO_DEVELOPMENT_UPLOAD_TARGET !== undefined || env.JAMBO_DEVELOPMENT_DRAFT_TARGET !== undefined
    || env.NODE_ENV !== 'production' || !selected || selected.length > 2048 || !databaseUrl
    || !authOrigin || authOrigin !== env.BETTER_AUTH_URL
    || env.JAMBO_LOCAL_AUTH_ENABLED !== undefined
    || env.JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN !== undefined
    || env.NODE_TLS_REJECT_UNAUTHORIZED !== undefined) return 'unavailable';

  try {
    const origin = new URL(authOrigin);
    if (origin.protocol !== 'https:' || origin.origin !== authOrigin
      || origin.hostname.endsWith('.ngrok-free.dev')) return 'unavailable';

    const target = selectedTarget(selected, targetFields);
    return target && matchesDatabaseTarget(env, authOrigin, target) ? 'ready' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

/**
 * A private Web setting selects one existing draft on the development database.
 * Keep registration on the development policy. The caller still admits the owner.
 * @param {NodeJS.ProcessEnv} env
 * @param {string | undefined} authOrigin
 * @returns {Readonly<{taxFilingCaseId: string}> | undefined}
 */
export function readDevelopmentUploadTargetSettings(env, authOrigin) {
  const target = developmentDocumentTarget(env, authOrigin, false);
  if (target) return Object.freeze({ taxFilingCaseId: target.taxFilingCaseId });
}

// Only the runtime checker accepts a scanner without a selected draft.
// The website's reader above always requires the original case identifier.
export function isDevelopmentScannerOnly(env, authOrigin) {
  return developmentDocumentTarget(env, authOrigin, true)?.scannerOnly === true;
}

// A spouse invitation never selects the general upload or owner route.
export function readHostedSpouseTargetSettings(env, authOrigin) {
  const target = developmentDocumentTarget(env, authOrigin, false, true);
  if (!target) return;
  const { taxFilingCaseId, primaryUserId, spouseUserId, invitationId, hostedSpouseStoreId } = target;
  if (![primaryUserId, spouseUserId].every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id))
    || primaryUserId === spouseUserId || typeof invitationId !== 'string' || invitationId === taxFilingCaseId
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(invitationId)
    || !/^s3-intake-[a-f0-9]{64}$/.test(hostedSpouseStoreId) || typeof hostedSpouseStoreId !== 'string') return;
  return Object.freeze({ taxFilingCaseId, primaryUserId, spouseUserId, invitationId, hostedSpouseStoreId });
}

function developmentDocumentTarget(env, authOrigin, scannerOnly, spouse = false) {
  const selected = env.JAMBO_DEVELOPMENT_UPLOAD_TARGET;
  if (!selected || selected.length > 2048 || env.NODE_ENV !== 'production'
    || authOrigin !== 'https://jambofinance.com' || authOrigin !== env.BETTER_AUTH_URL
    || authOrigin !== env.PUBLIC_APP_ORIGIN || !env.DATABASE_URL
    || env.NODE_TLS_REJECT_UNAUTHORIZED !== undefined || env.JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED !== 'true'
    || !env.JAMBO_INTAKE_DOCUMENT_DEPLOYMENT || !env.JAMBO_DOCUMENT_WAKE_SOCKET_PATH
    || (env.JAMBO_CUSTOMER_REGISTRATION_ENABLED !== undefined && env.JAMBO_CUSTOMER_REGISTRATION_ENABLED !== 'false')) return;
  const incompatible = ['JAMBO_CUSTOMER_RELEASE_TARGET', 'JAMBO_DEVELOPMENT_PRACTICE_TARGET', 'JAMBO_DEVELOPMENT_DRAFT_TARGET',
    'JAMBO_DEVELOPMENT_PRACTICE_DIRECTORY', 'JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID',
    'JAMBO_PREPARATION_QUOTE_DEPLOYMENT', 'JAMBO_REVIEWED_RETURN_DEPLOYMENT',
    'JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT', 'JAMBO_INTAKE_STORAGE_BACKEND',
    'JAMBO_DOCUMENT_PROCESSOR_PROFILE', 'JAMBO_INTAKE_REHEARSAL_CASE_ID',
    'JAMBO_DEVELOPMENT_SPOUSE_STORE_ID', 'JAMBO_DEVELOPMENT_SPOUSE_PAGE_STORAGE'];
  if (incompatible.some(key => env[key] !== undefined)
    || Object.keys(env).some(key => /^JAMBO_(?:LOCAL_|INTAKE_(?:MOCK_|S3_|SECOND_PRACTICE_))/.test(key))) return;
  try {
    const fields = [...targetFields, scannerOnly ? 'scannerOnly' : 'taxFilingCaseId'];
    if (spouse) fields.push('primaryUserId', 'spouseUserId', 'invitationId', 'hostedSpouseStoreId');
    const target = selectedTarget(selected, fields);
    if (!target || selected.match(/"(?=\s*:)/g)?.length !== fields.length
      || target.databaseRole !== 'jambo_web' || target.databasePort !== 5432
      || typeof target.databaseHost !== 'string'
      || !/^ep-[a-z0-9-]+-pooler(?:\.c-[0-9]+)?\.[a-z0-9-]+\.(?:aws|azure)\.neon\.tech$/.test(target.databaseHost)
      || !matchesDatabaseTarget(env, authOrigin, target)) return;
    if (scannerOnly) return target.scannerOnly === true ? target : undefined;
    if (typeof target.taxFilingCaseId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(target.taxFilingCaseId)) return;
    return target;
  } catch { return undefined; }
}

/**
 * Select a single fictional case on the regular development transport. The
 * owning services must still admit current accounts, evidence and permissions.
 * @param {NodeJS.ProcessEnv} env
 * @param {string | undefined} authOrigin The exact origin admitted by Auth.
 * @returns {Readonly<{taxFilingCaseId: string; authOrigin: string}> | undefined}
 */
export function readDevelopmentPracticeTargetSettings(env, authOrigin) {
  const selected = env.JAMBO_DEVELOPMENT_PRACTICE_TARGET;
  if (!selected || selected.length > 2048 || env.NODE_ENV !== 'development' || !env.DATABASE_URL
    || env.JAMBO_LOCAL_AUTH_ENABLED !== 'true' || env.JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN !== 'http://localhost:3000'
    || env.NODE_TLS_REJECT_UNAUTHORIZED !== undefined || !authOrigin || authOrigin !== env.BETTER_AUTH_URL) return;
  const otherSelections = ['JAMBO_CUSTOMER_RELEASE_TARGET', 'JAMBO_DEVELOPMENT_UPLOAD_TARGET',
    'JAMBO_REVIEWED_RETURN_DEPLOYMENT', 'JAMBO_LOCAL_JOINED_RETURN',
    'JAMBO_LOCAL_PRACTICE_SIGNING', 'JAMBO_LOCAL_PRACTICE_ADULTS', 'JAMBO_LOCAL_MANUAL_FILING_SCOPE',
    'JAMBO_LOCAL_REVIEWED_RETURN_CAPTURE_CASE_ID', 'JAMBO_LOCAL_REPLACEMENT_NOTICE_CAPTURE_CASE_ID',
    'JAMBO_LOCAL_PREPARATION_NOTICE_CASE_ID'];
  if (otherSelections.some(setting => env[setting] !== undefined)) return;
  const held = ['JAMBO_CUSTOMER_REGISTRATION_ENABLED', 'GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED', 'CASE_SUPPORT_QUEUE_NOTICE_ENABLED',
    'CASE_EMAIL_REFERENCE_CAPTURE_ENABLED', 'JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED', 'JAMBO_REVIEW_READY_MAIL_ENABLED',
    'JAMBO_LOCAL_REVIEWED_RETURN_NOTICE_ENABLED', 'JAMBO_LOCAL_PREPARATION_ENABLED', 'JAMBO_LOCAL_PRACTICE_FILING_ENABLED',
    'JAMBO_LOCAL_PRACTICE_FILING_NOTICE_ENABLED', 'STAFF_NOTICE_DELIVERY_ENABLED'];
  if (held.some(flag => env[flag] !== undefined && env[flag] !== 'false')) return;
  try {
    const origin = new URL(authOrigin);
    if (origin.origin !== authOrigin || origin.protocol !== 'https:' || origin.port
      || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ngrok-free\.dev$/.test(origin.hostname)) return;
    const target = selectedTarget(selected, [...targetFields, 'taxFilingCaseId']);
    if (!target || typeof target.taxFilingCaseId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(target.taxFilingCaseId)
      || typeof target.databaseHost !== 'string' || !target.databaseHost.endsWith('.neon.tech')
      || !matchesDatabaseTarget(env, authOrigin, target)) return;
    return Object.freeze({ taxFilingCaseId: target.taxFilingCaseId, authOrigin });
  } catch { return undefined; }
}

/**
 * Select one existing guided rehearsal separately from the prepared sample.
 * No client input can supply roles, grant access, send a message or approve a return.
 * @param {NodeJS.ProcessEnv} env
 * @param {string | undefined} authOrigin
 * @returns {Readonly<{authOrigin:string,taxFilingCaseId:string,primaryUserId:string,spouseUserId:string,
 * officerUserId:string,officerMembershipRevision:number,operatorUserId:string,operatorMembershipRevision:number,
 * directory:string,hostedSpouseStoreId?:string}> | undefined}
 */
export function readDevelopmentDraftTargetSettings(env, authOrigin) {
  const selected = env.JAMBO_DEVELOPMENT_DRAFT_TARGET;
  if (!authOrigin || !selected || selected.length > 4096 || env.NODE_ENV !== 'development'
    || env.JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED !== 'true' || env.JAMBO_INTAKE_MOCK_ENABLED !== 'true'
    || env.JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID !== undefined
    || env.JAMBO_PREPARATION_QUOTE_DEPLOYMENT !== undefined || env.JAMBO_INTAKE_DOCUMENT_DEPLOYMENT !== undefined
    || env.JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT !== undefined) return;
  try {
    const fields = ['taxFilingCaseId', 'primaryUserId', 'spouseUserId', 'officerUserId',
      'officerMembershipRevision', 'operatorUserId', 'operatorMembershipRevision', 'directory'];
    const hostedSpouseStoreId = env.JAMBO_DEVELOPMENT_SPOUSE_STORE_ID;
    if (hostedSpouseStoreId !== undefined && !/^s3-intake-[a-f0-9]{64}$/.test(hostedSpouseStoreId)) return;
    const draft = selectedTarget(selected, [...targetFields, ...fields]);
    if (!draft) return;
    const { taxFilingCaseId, primaryUserId, spouseUserId, officerUserId, officerMembershipRevision,
      operatorUserId, operatorMembershipRevision, directory } = draft;
    const target = Object.fromEntries(targetFields.map(key => [key, draft[key]]));
    const exact = readDevelopmentPracticeTargetSettings({ ...env,
      JAMBO_DEVELOPMENT_PRACTICE_TARGET: JSON.stringify({ ...target, taxFilingCaseId }) }, authOrigin);
    const sample = readDevelopmentPracticeTargetSettings(env, authOrigin);
    const cases = env.JAMBO_INTAKE_MOCK_CASE_IDS?.split(',');
    const actors = [primaryUserId, spouseUserId, officerUserId, operatorUserId];
    if (!exact || (env.JAMBO_DEVELOPMENT_PRACTICE_TARGET !== undefined && !sample)
      || sample?.taxFilingCaseId === taxFilingCaseId || env.JAMBO_INTAKE_REHEARSAL_CASE_ID !== taxFilingCaseId
      || env.JAMBO_INTAKE_SECOND_PRACTICE_CASE_ID === taxFilingCaseId || !cases || cases[0] !== taxFilingCaseId
      || cases.length > 10 || new Set(cases).size !== cases.length
      || new Set(actors).size !== actors.length || !actors.every(actor =>
        typeof actor === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(actor))
      || !Number.isSafeInteger(officerMembershipRevision) || officerMembershipRevision < 1
      || !Number.isSafeInteger(operatorMembershipRevision) || operatorMembershipRevision < 1
      || typeof directory !== 'string' || !directory.startsWith('/') || directory.length > 1024
      || [...directory].some(character => character.charCodeAt(0) < 32 || character === '\\')
      || directory.split('/').slice(1).some(part => !part || part === '.' || part === '..')
      || [env.JAMBO_DEVELOPMENT_PRACTICE_DIRECTORY, env.JAMBO_INTAKE_MOCK_STORAGE_DIRECTORY].some(root =>
        root && (root === directory || root.startsWith(directory + '/') || directory.startsWith(root + '/')))) return;
    return Object.freeze({ authOrigin, taxFilingCaseId, primaryUserId, spouseUserId,
      ...(hostedSpouseStoreId ? { hostedSpouseStoreId } : {}),
      officerUserId, officerMembershipRevision, operatorUserId, operatorMembershipRevision, directory });
  } catch { return undefined; }
}
