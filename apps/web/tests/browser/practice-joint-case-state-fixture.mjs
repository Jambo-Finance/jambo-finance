import { randomUUID } from 'node:crypto';
import { isGuidedDocumentPart } from '../../src/features/client-account/intake-contracts.ts';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createPracticeW2Storage, validatePracticeDocumentSource, validatePracticeW2Submission } from './practice-w-2-storage-fixture.mjs';

export const practiceJointCasePath = '/api/account/practice-joint-case';
export const practiceJointWalkthroughPath = '/api/account/practice-joint-walkthrough';

const actors = new Set(['primary', 'spouse']);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const caseUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const invalidOpaqueIdCharacter = /[^!-~]/;
const jointWalkthroughMode = 'spouse-page-2';
const jointWalkthroughTarget = { kind: 'w2', owner: 'spouse', formNumber: 1, part: 'page-2' };
const primaryWholeW2 = 'w2:primary:1:whole';
const primaryW2Pages = ['w2:primary:1:page-1', 'w2:primary:1:page-2'];
const spousePageOne = 'w2:spouse:1:page-1';
const requiredW2Slots = new Set([primaryWholeW2, ...primaryW2Pages, spousePageOne, fileSlot(jointWalkthroughTarget)]);

function failure(status, message) {
  return { status, value: { error: message } };
}

function practiceSessions() {
  return { primary: randomUUID(), spouse: randomUUID() };
}

function isOpaqueId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !invalidOpaqueIdCharacter.test(value);
}

function readViewerBinding(binding) {
  const { actor, userId, sessionId } = binding ?? {};
  if (!actors.has(actor) || !isOpaqueId(userId) || !isOpaqueId(sessionId)) return null;
  return { actor, userId, sessionId };
}

function sameViewer(first, second) {
  return first?.actor === second?.actor && first?.userId === second?.userId && first?.sessionId === second?.sessionId;
}

function fileSlot({ kind, owner, formNumber, part, source }, requestId) {
  if (source) return `source:${source.type}:${source.id}:${source.record}:${part}`
    + (kind === 'support' ? `:${requestId}` : '');
  return kind === 'w2' ? `w2:${owner}:${formNumber}:${part}` : `support:${requestId}`;
}

function submissionItem({ kind, subject, formNumber, part, contentType, caption, source }) {
  return { kind, owner: subject, formNumber, part, contentType, caption,
    ...(source ? { source: { ...source } } : {}) };
}

function requireManifest(condition) {
  if (!condition) throw new Error('The durable practice case manifest is invalid.');
}

function isCounter(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isRequestId(value) {
  return typeof value === 'string' && value.length === 36 && uuid.test(value) && value === value.toLowerCase();
}

async function makePrivateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  requireManifest(info.isDirectory() && !(info.mode & 0o077));
}

/** Disposable joint case with private file records and optional route-supplied participants. */
export async function createPracticeJointCase(root, caseId, { walkthrough = false, identityApproved = true, durable = false } = {}) {
  const jointWalkthrough = walkthrough === jointWalkthroughMode;
  if (durable && ((walkthrough && !jointWalkthrough) || typeof caseId !== 'string' || caseId.length !== 36 || !caseUuid.test(caseId))) {
    throw new TypeError('Durable storage requires an exact practice case ID and a compatible mode.');
  }
  const walkthroughSlot = jointWalkthrough ? fileSlot(jointWalkthroughTarget) : primaryWholeW2;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = durable ? join(root, `joint-case-${caseId}`) : await mkdtemp(join(root, 'joint-case-'));
  const manifestPath = join(directory, 'case.json');
  const storePath = epoch => join(directory, `generation-${epoch}`);
  let primaryStore;
  let sessions = practiceSessions();
  let practiceActor = 'primary';
  let onBehalfAllowed = false;
  let permissionRevision = 0;
  let generation = 0;
  let pending = Promise.resolve();
  let failed = null;
  const items = new Map();
  const requests = new Map();
  const currentRequests = new Map();
  const retiredRequests = new Set();
  const versions = new Map();
  let published;
  let persistenceFailure;
  let correction = null;
  let approvedVersionId = null;
  let handoff = null;

  function runInOrder(operation) {
    const result = pending.then(operation);
    pending = result.then(() => undefined, () => undefined);
    return result;
  }

  function requireAvailable() {
    if (persistenceFailure) throw persistenceFailure;
  }

  function markUnavailable(cause) {
    persistenceFailure ??= new Error('Durable practice case storage is unavailable.', { cause });
    return persistenceFailure;
  }

  function captureView() {
    return { practiceActor, onBehalfAllowed, failed, items: Array.from(items.values()),
      ...(jointWalkthrough ? { walkthrough: walkthroughSnapshot() } : {}) };
  }

  async function saveManifest(committing = null) {
    const temporary = join(directory, `.case-${randomUUID()}.tmp`);
    try {
      const manifest = { schemaVersion: 1, caseId, generation, sessions, practiceActor, onBehalfAllowed, permissionRevision,
        requests: [...requests], current: [...currentRequests.values()], retired: [...retiredRequests],
        interrupted: failed?.submission ?? null, committing,
        ...(jointWalkthrough ? { review: { mode: jointWalkthroughMode, identityApproved, correction, approvedVersionId, handoff,
          versions: Array.from(versions, ([versionId, { requestId, safety, reviewerObservations }]) => (
            { versionId, requestId, safety, reviewerObservations })) } } : {}) };
      await writeFile(temporary, JSON.stringify(manifest), { flag: 'wx', mode: 0o600, flush: true });
      await rename(temporary, manifestPath);
    } catch (error) {
      throw markUnavailable(error);
    } finally {
      await rm(temporary, { force: true }).catch(error => { throw markUnavailable(error); });
    }
  }

  async function publishMutation() {
    if (!durable) return;
    await saveManifest();
    published = captureView();
  }

  function snapshot(viewer) {
    requireAvailable();
    const view = published ?? captureView();
    const actor = viewer?.actor ?? view.practiceActor;
    let failedUpload = null;
    if (view.failed && (!viewer || (sameViewer(view.failed.attempt.viewer, viewer)
      && canUpload(actor, view.failed.attempt.item.owner, view.failed.attempt.item.kind, view.onBehalfAllowed)))) {
      const { kind, owner, formNumber, part, contentType, source } = view.failed.attempt.item;
      failedUpload = { requestId: view.failed.submission.requestId, kind, owner, formNumber, part, contentType,
        ...(source ? { source: { ...source } } : {}) };
    }
    return { actor, onBehalfAllowed: view.onBehalfAllowed,
      items: view.items.map(item => ({ ...item, receipt: { ...item.receipt },
        ...(item.source ? { source: { ...item.source } } : {}) })),
      failedUpload, ...(walkthrough ? { walkthrough: jointWalkthrough ? globalThis.structuredClone(view.walkthrough) : walkthroughSnapshot() } : {}) };
  }

  function requiredDocuments() {
    const primarySlots = items.has(primaryWholeW2) ? [primaryWholeW2] : primaryW2Pages;
    const missingRequired = [];
    if (!primarySlots.every(slot => items.has(slot))) missingRequired.push('primary-w2');
    if (!items.has(spousePageOne)) missingRequired.push('spouse-page-1');
    return { slots: [...primarySlots, spousePageOne], missingRequired };
  }

  function walkthroughSnapshot(viewer) {
    const currentVersionId = items.get(walkthroughSlot)?.versionId ?? null;
    let status = 'collecting';
    if (handoff) status = 'handed-off';
    else if (approvedVersionId) status = 'approved';
    else if (correction) status = correction.versionId === currentVersionId ? 'correction-requested' : 'replacement-received';
    return { caseId, idApproved: identityApproved, status, currentVersionId,
      ...(jointWalkthrough ? { target: { ...jointWalkthroughTarget }, missingRequired: requiredDocuments().missingRequired } : {}),
      versions: Array.from(versions.values(), ({ receipt, contentType, safety, reviewerObservations }) => ({
        ...receipt, contentType, safety,
        ...(viewer === 'reviewer' && reviewerObservations ? { reviewerObservations: { ...reviewerObservations } } : {}),
      })),
      correction: correction && { ...correction }, approvedVersionId, handoff: handoff && { ...handoff } };
  }

  async function reset() {
    const previousStore = durable ? storePath(generation) : join(directory, 'primary');
    if (!durable) {
      await rm(previousStore, { recursive: true, force: true });
      primaryStore = await createPracticeW2Storage(directory);
    }
    generation++;
    sessions = practiceSessions();
    practiceActor = 'primary';
    onBehalfAllowed = false;
    permissionRevision = 0;
    failed = null;
    items.clear();
    versions.clear();
    correction = null;
    approvedVersionId = null;
    handoff = null;
    if (durable) {
      for (const id of requests.keys()) retiredRequests.add(id);
      requests.clear();
      currentRequests.clear();
      try {
        await publishMutation();
        primaryStore = await openDurableStore();
        await rm(previousStore, { recursive: true, force: true });
      } catch (error) {
        throw markUnavailable(error);
      }
    }
  }

  function canUpload(actor, owner, kind, delegated = onBehalfAllowed) {
    return owner === actor || (actor === 'primary' && kind === 'w2' && delegated);
  }

  function discardFailed() {
    failed.attempt.state = 'superseded';
    failed = null;
  }

  function requiredSlotLocked(slot) {
    return jointWalkthrough && Boolean(handoff) && requiredW2Slots.has(slot);
  }

  function interruption(viewer) {
    return { status: 503, value: { ...snapshot(viewer), error: 'This practice upload was interrupted.' } };
  }

  function received(receipt, viewer) {
    return { status: 200, value: { ...snapshot(viewer), receipt: { ...receipt } } };
  }

  async function complete(submission, attempt, viewer) {
    const committing = durable && attempt.state !== 'received';
    if (committing) await saveManifest({ submission, attempt });
    let receipt;
    try {
      receipt = await primaryStore.receive(submission);
    } catch (error) {
      if (durable && (committing || error.statusCode !== 409)) throw markUnavailable(error);
      throw error;
    }
    if (attempt.state !== 'received') {
      if (failed?.attempt.slot === attempt.slot) discardFailed();
      attempt.state = 'received';
      requests.set(submission.requestId, attempt);
      items.set(attempt.slot, { ...attempt.item, uploadedBy: attempt.actor, versionId: receipt.versionId, receipt });
      if (walkthrough && attempt.slot === walkthroughSlot) versions.set(receipt.versionId, { requestId: submission.requestId,
        receipt, contentType: submission.contentType, safety: 'pending' });
      if (durable || jointWalkthrough) currentRequests.set(attempt.slot, submission.requestId);
      if (durable) {
        attempt.versionId = receipt.versionId;
        await publishMutation();
      }
    } else if (durable && attempt.versionId !== receipt.versionId) {
      throw markUnavailable(new Error('The practice receipt changed.'));
    }
    return received(receipt, viewer);
  }

  async function upload(input, actor, viewer) {
    const { kind, owner, caption, requestId, contentType, sizeBytes, sha256, fileData, source,
      formNumber = 1, part = 'whole', failOnce = false } = input;
    if (!actors.has(owner)) return failure(400, 'Choose a filer for this practice document.');
    if (!canUpload(actor, owner, kind)) return failure(403, 'This practice filer cannot submit for the selected owner.');
    if (walkthrough && !identityApproved) return failure(403, 'This practice upload needs identity approval.');
    if (typeof failOnce !== 'boolean') return failure(400, 'Invalid practice upload interruption.');
    try {
      // The client chooses the subject, never the acting identity or case binding.
      const { input: submission } = validatePracticeW2Submission({ requestId, caseId, userId: viewer?.userId ?? `practice-${actor}`,
        sessionId: viewer?.sessionId ?? sessions[actor], subject: owner, kind, caption, contentType, sizeBytes, sha256,
        fileData, section: null, boxOne: null, formNumber, part, ...(source === undefined ? {} : { source }) });
      if (retiredRequests.has(submission.requestId)) return failure(409, 'This practice document request is no longer current.');
      const existing = requests.get(submission.requestId);
      if (existing && !sameViewer(existing.viewer, viewer)) {
        return failure(403, 'This practice filer cannot submit for the selected owner.');
      }
      if (existing && (existing.generation !== generation || existing.state === 'superseded'
        || (existing.permissionRevision !== null && existing.permissionRevision !== permissionRevision))) {
        return failure(409, 'This practice document request is no longer current.');
      }
      const item = submissionItem(submission);
      const slot = fileSlot(item, submission.requestId);
      if (walkthrough && !jointWalkthrough && slot !== walkthroughSlot) return failure(403, 'This walkthrough accepts one practice W-2.');
      if (requiredSlotLocked(slot) && existing?.state !== 'received') return failure(409, 'This practice W-2 has been handed off.');
      if (existing?.state === 'interrupted') {
        return JSON.stringify(submission) === JSON.stringify(failed.submission)
          ? interruption(viewer) : failure(409, 'This practice document request belongs to a different file.');
      }
      const current = items.get(slot);
      if (walkthrough && slot === walkthroughSlot && !existing && current && (correction?.versionId !== current.versionId
        || current.receipt.sha256 === submission.sha256)) {
        return failure(409, 'This practice upload needs a current correction request and a different file.');
      }
      const attempt = existing ?? { generation, actor, viewer, slot, state: 'new', permissionRevision: owner === actor ? null : permissionRevision, item };
      if (failOnce && !existing) {
        if (failed && failed.attempt.slot !== slot) return failure(409, 'Finish the current interrupted practice upload first.');
        if (failed) discardFailed();
        attempt.state = 'interrupted';
        requests.set(submission.requestId, attempt);
        failed = { attempt, submission };
        if (durable) await publishMutation();
        return interruption(viewer);
      }
      return await complete(submission, attempt, viewer);
    } catch (error) {
      if ([400, 409].includes(error.statusCode)) return failure(error.statusCode, error.message);
      throw error;
    }
  }

  async function retryUpload(requestId, actor, viewer) {
    if (walkthrough && !identityApproved) return failure(403, 'This practice upload needs identity approval.');
    if (typeof requestId !== 'string' || requestId.length !== 36 || !uuid.test(requestId)) {
      return failure(400, 'Invalid practice document request.');
    }
    const attempt = requests.get(requestId.toLowerCase());
    if (!attempt || attempt.generation !== generation) return failure(409, 'This practice document request is no longer current.');
    if (attempt.actor !== actor || !sameViewer(attempt.viewer, viewer) || !canUpload(actor, attempt.item.owner, attempt.item.kind)) {
      return failure(403, 'This practice filer cannot retry the selected upload.');
    }
    if (attempt.state === 'superseded' || (attempt.permissionRevision !== null && attempt.permissionRevision !== permissionRevision)) {
      return failure(409, 'This practice document request is no longer current.');
    }
    if (attempt.state === 'received') return received((await readReceived(requestId)).receipt, viewer);
    if (requiredSlotLocked(attempt.slot)) return failure(409, 'This practice W-2 has been handed off.');
    return complete(failed.submission, attempt, viewer);
  }

  async function apply(operationInput, viewer) {
    requireAvailable();
    const input = operationInput?.input ?? operationInput;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return failure(400, 'Invalid practice case request.');
    const actor = viewer?.actor ?? practiceActor;
    switch (operationInput.operation) {
      case 'switch-actor':
        if (walkthrough) return failure(403, 'The walkthrough fixes the practice filer.');
        if (viewer) return failure(403, 'This practice case is unavailable.');
        if (!actors.has(input.actor)) return failure(400, 'Choose a practice filer.');
        practiceActor = input.actor;
        if (durable) await publishMutation();
        break;
      case 'set-on-behalf':
        if (actor !== 'spouse') return failure(403, 'Only the practice spouse can change this permission.');
        if (typeof input.allowed !== 'boolean') return failure(400, 'Choose whether to allow uploads on your behalf.');
        if (onBehalfAllowed !== input.allowed) {
          onBehalfAllowed = input.allowed;
          permissionRevision++;
          if (failed && failed.attempt.permissionRevision !== null) discardFailed();
          if (durable) await publishMutation();
        }
        break;
      case 'reset':
        if (viewer || (jointWalkthrough && handoff)) return failure(403, 'This practice case is unavailable.');
        await reset();
        break;
      case 'upload':
        return upload(input, actor, viewer);
      case 'retry-upload':
        return retryUpload(input.requestId, actor, viewer);
      default:
        return failure(400, 'Invalid practice case operation.');
    }
    return { status: 200, value: snapshot(viewer) };
  }

  function validateAttempt(requestId, attempt, allowedStates) {
    const { actor, viewer, state, item, slot, versionId, permissionRevision: revision } = attempt ?? {};
    requireManifest(isRequestId(requestId) && !retiredRequests.has(requestId) && actors.has(actor)
      && (viewer === undefined || readViewerBinding(viewer)?.actor === actor)
      && attempt?.generation === generation && allowedStates.includes(state)
      && item && actors.has(item.owner) && ['w2', 'support'].includes(item.kind)
      && [1, 2].includes(item.formNumber) && isGuidedDocumentPart(item.part)
      && slot === fileSlot(item, requestId)
      && (actor === item.owner ? revision === null : actor === 'primary' && item.kind === 'w2'
        && isCounter(revision) && revision <= permissionRevision)
      && (state === 'received' ? isRequestId(versionId) : versionId === undefined));
    validatePracticeDocumentSource(item.source, item.kind, item.owner, item.formNumber);
  }

  function validateBinding(record, attempt, requestId) {
    const { actor, item, viewer } = attempt;
    requireManifest(record.caseId === caseId && record.requestId === requestId
      && record.userId === (viewer?.userId ?? `practice-${actor}`)
      && record.sessionId === (viewer?.sessionId ?? sessions[actor])
      && Object.entries(submissionItem(record)).every(([key, value]) => key === 'source'
        ? JSON.stringify(value) === JSON.stringify(item.source) : value === item[key]));
  }

  function validateStagedSubmission(submission, attempt) {
    const { input } = validatePracticeW2Submission(submission);
    validateBinding(input, attempt, input.requestId);
    requireManifest(canUpload(attempt.actor, attempt.item.owner, attempt.item.kind)
      && (attempt.permissionRevision === null || attempt.permissionRevision === permissionRevision));
    return input;
  }

  async function readReceived(requestId) {
    requireAvailable();
    if (!durable) return primaryStore.read(requestId);
    const attempt = requests.get(requestId?.toLowerCase());
    if (attempt?.state !== 'received') throw Object.assign(new Error('No received practice file.'), { code: 'ENOENT' });
    try {
      const record = await primaryStore.read(requestId);
      validateBinding(record, attempt, requestId.toLowerCase());
      requireManifest(record.receipt.versionId === attempt.versionId);
      return record;
    } catch (error) {
      throw markUnavailable(error);
    }
  }

  async function loadManifest() {
    await makePrivateDirectory(directory);
    const info = await lstat(manifestPath).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!info) {
      // A failed first publication can leave a private temporary manifest, never a file store.
      requireManifest((await readdir(directory)).every(name => /^\.case-[0-9a-f-]{36}\.tmp$/.test(name)));
      await publishMutation();
      return null;
    }
    requireManifest(info.isFile() && !(info.mode & 0o077));
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    requireManifest(manifest && typeof manifest === 'object' && !Array.isArray(manifest));
    return manifest;
  }

  async function openDurableStore() {
    const path = storePath(generation);
    await makePrivateDirectory(path);
    await makePrivateDirectory(join(path, 'primary'));
    return createPracticeW2Storage(path);
  }

  function restoreReview(review, receipts) {
    const targetRequests = [...requests.values()].filter(entry => entry.slot === walkthroughSlot && entry.state === 'received');
    requireManifest(review?.mode === jointWalkthroughMode && typeof review.identityApproved === 'boolean'
      && Array.isArray(review.versions) && review.versions.length === targetRequests.length && review.versions.length <= 2);
    for (const { versionId, requestId, safety, reviewerObservations } of review.versions) {
      const entry = requests.get(requestId);
      requireManifest(entry?.state === 'received' && entry.slot === walkthroughSlot && entry.versionId === versionId
        && !versions.has(versionId) && ['pending', 'simulated-safe'].includes(safety));
      versions.set(versionId, { requestId, receipt: receipts.get(requestId), contentType: entry.item.contentType,
        safety, reviewerObservations });
    }
    const currentVersionId = items.get(walkthroughSlot)?.versionId;
    const hasObservation = (versionId, expectedBoxOne) => {
      const version = versions.get(versionId);
      return version?.safety === 'simulated-safe' && version.reviewerObservations?.actor === 'reviewer'
        && version.reviewerObservations.boxOne === expectedBoxOne && version.reviewerObservations.boxTen === 'blank';
    };
    const { correction: original, approvedVersionId: approved, handoff: transfer } = review;
    requireManifest(original === null ? versions.size <= 1
      : isRequestId(original?.id) && original.reason === 'clearer-page' && hasObservation(original.versionId, 'unreadable'));
    requireManifest(approved === null || (original && approved === currentVersionId && approved !== original.versionId
      && hasObservation(approved, '0.00')));
    requireManifest(transfer === null || (approved && isRequestId(transfer?.id) && transfer.caseId === caseId && transfer.versionId === approved));
    for (const [versionId, version] of versions) {
      requireManifest(version.reviewerObservations === undefined || versionId === original?.versionId || versionId === approved);
    }
    ({ identityApproved, correction, approvedVersionId, handoff } = review);
  }

  async function restoreDurableCase() {
    const manifest = await loadManifest();
    if (manifest) {
      requireManifest(manifest.schemaVersion === 1 && manifest.caseId === caseId && isCounter(manifest.generation)
        && actors.has(manifest.practiceActor) && typeof manifest.onBehalfAllowed === 'boolean'
        && isCounter(manifest.permissionRevision) && isRequestId(manifest.sessions?.primary)
        && isRequestId(manifest.sessions?.spouse) && manifest.sessions.primary !== manifest.sessions.spouse
        && Array.isArray(manifest.requests) && Array.isArray(manifest.current) && Array.isArray(manifest.retired)
        && (jointWalkthrough ? manifest.review?.mode === jointWalkthroughMode : manifest.review === undefined));
      ({ generation, sessions, practiceActor, onBehalfAllowed, permissionRevision } = manifest);
      for (const id of manifest.retired) {
        requireManifest(isRequestId(id) && !retiredRequests.has(id));
        retiredRequests.add(id);
      }
      for (const [id, attempt] of manifest.requests) {
        validateAttempt(id, attempt, ['interrupted', 'received', 'superseded']);
        requireManifest(!requests.has(id));
        requests.set(id, attempt);
        if (attempt.state === 'interrupted') {
          requireManifest(!failed && id === manifest.interrupted?.requestId);
          failed = { attempt, submission: validateStagedSubmission(manifest.interrupted, attempt) };
        }
      }
      requireManifest(Boolean(failed) === (manifest.interrupted !== null));
    }
    primaryStore = await openDurableStore();
    if (manifest) {
      const receivedFiles = new Map();
      const receivedSlots = new Set();
      for (const [id, attempt] of requests) {
        if (attempt.state !== 'received') continue;
        receivedFiles.set(id, (await readReceived(id)).receipt);
        receivedSlots.add(attempt.slot);
      }
      for (const id of manifest.current) {
        const entry = requests.get(id);
        requireManifest(entry?.state === 'received' && !currentRequests.has(entry.slot));
        currentRequests.set(entry.slot, id);
        items.set(entry.slot, { ...entry.item, uploadedBy: entry.actor, versionId: entry.versionId, receipt: receivedFiles.get(id) });
      }
      requireManifest(currentRequests.size === receivedSlots.size);
      if (jointWalkthrough) restoreReview(manifest.review, receivedFiles);
      if (manifest.committing !== null) {
        const { submission, attempt } = manifest.committing;
        const id = submission?.requestId;
        validateAttempt(id, attempt, ['new', 'interrupted']);
        const existing = requests.get(id);
        requireManifest(attempt.state === 'new' ? !existing : existing === failed?.attempt
          && JSON.stringify(existing) === JSON.stringify(attempt));
        await complete(validateStagedSubmission(submission, attempt), existing ?? attempt, attempt.viewer);
      }
    }
    published = captureView();
    for (const name of await readdir(directory)) {
      if ((/^generation-[0-9]+$/.test(name) && name !== `generation-${generation}`) || /^\.case-[0-9a-f-]{36}\.tmp$/.test(name)) {
        await rm(join(directory, name), { recursive: true, force: true });
      }
    }
  }

  async function readWalkthroughVersion(version) {
    const stored = await readReceived(version.requestId);
    if (stored.receipt.versionId !== version.receipt.versionId || stored.receipt.sha256 !== version.receipt.sha256
      || stored.receipt.sizeBytes !== version.receipt.sizeBytes) throw new Error('The stored practice document version changed.');
    return stored;
  }

  async function checkRequiredFiles(slots) {
    for (const slot of slots) {
      const id = currentRequests.get(slot);
      if (!id) throw markUnavailable(new Error('The required practice document receipt is unavailable.'));
      const { receipt } = await readReceived(id);
      const expected = items.get(slot).receipt;
      if (receipt.versionId !== expected.versionId || receipt.documentId !== expected.documentId
        || receipt.sha256 !== expected.sha256 || receipt.sizeBytes !== expected.sizeBytes) {
        throw markUnavailable(new Error('The required practice document receipt has changed.'));
      }
    }
  }

  async function markWalkthroughVersionSafe(versionId) {
    const version = versions.get(versionId);
    if (!walkthrough || !version) return failure(409, 'The practice document has changed.');
    // Server-only simulated clearance. Recheck exact bytes without performing a malware scan.
    await readWalkthroughVersion(version);
    version.safety = 'simulated-safe';
    if (durable) await publishMutation();
    return { status: 200, value: walkthroughSnapshot() };
  }

  async function reviewWalkthrough(viewer, input) {
    const denied = () => failure(403, 'This practice case is unavailable.');
    requireAvailable();
    if (!walkthrough || input?.caseId !== caseId
      || (!['primary', 'reviewer', 'preparer'].includes(viewer) && !(jointWalkthrough && viewer === 'spouse'))) return denied();
    const { operation, versionId } = input;
    const status = () => ({ status: 200, value: walkthroughSnapshot(viewer) });
    if (operation === 'case') return viewer === 'preparer' ? denied() : status();
    if (operation === 'queue') {
      if (viewer !== 'preparer') return denied();
      return { status: 200, value: { cases: handoff ? [{ caseId, versionId: handoff.versionId, handoffId: handoff.id }] : [] } };
    }
    if (!['file', 'request-correction', 'approve-replacement', 'handoff'].includes(operation)) {
      return failure(400, 'Invalid practice walkthrough operation.');
    }
    const isCorrectionRequest = operation === 'request-correction';
    const isReviewerDecision = isCorrectionRequest || operation === 'approve-replacement';
    if ((operation === 'handoff' && viewer !== 'primary') || (isReviewerDecision && viewer !== 'reviewer')) return denied();
    if (typeof versionId !== 'string' || !uuid.test(versionId)) return failure(400, 'Choose an exact practice document version.');
    const version = versions.get(versionId);
    if (operation === 'file') {
      if (jointWalkthrough && !['reviewer', 'preparer'].includes(viewer)) return denied();
      if (version?.safety !== 'simulated-safe' || (viewer === 'preparer' && versionId !== handoff?.versionId)) return denied();
      const { receipt, contentType, bytes } = await readWalkthroughVersion(version);
      return { status: 200, value: { ...receipt, contentType, fileData: bytes.toString('base64') } };
    }
    const current = items.get(walkthroughSlot);
    const changed = () => failure(409, 'The practice document or its review has changed.');
    if (version?.safety !== 'simulated-safe') return changed();
    if (isReviewerDecision) {
      const { observations } = input;
      if (!observations || typeof observations !== 'object' || Array.isArray(observations)
        || Object.keys(observations).length !== 2 || !Object.hasOwn(observations, 'boxOne') || !Object.hasOwn(observations, 'boxTen')
        || !['unreadable', '0.00'].includes(observations.boxOne) || !['blank', 'unreadable'].includes(observations.boxTen)) {
        return failure(400, 'Select the practice observations for Box 1 and Box 10.');
      }
      const { boxOne, boxTen } = observations;
      const recordedVersionId = isCorrectionRequest ? correction?.versionId : approvedVersionId;
      if (recordedVersionId === versionId) {
        const recorded = version.reviewerObservations;
        return recorded?.boxOne === boxOne && recorded.boxTen === boxTen ? status() : changed();
      }
      if (versionId !== current?.versionId
        || (isCorrectionRequest ? correction : !correction || versionId === correction.versionId)) return changed();
      // These choices belong to the two authored sample images in this rehearsal.
      if (boxOne !== (isCorrectionRequest ? 'unreadable' : '0.00') || boxTen !== 'blank') return changed();
      await readWalkthroughVersion(version);
      version.reviewerObservations = { actor: viewer, boxOne, boxTen };
      if (isCorrectionRequest) correction = { id: randomUUID(), versionId, reason: 'clearer-page' };
      else approvedVersionId = versionId;
    } else {
      if (!identityApproved) return denied();
      if (handoff?.versionId === versionId) return status();
      if (versionId !== approvedVersionId || versionId !== current?.versionId) return changed();
      if (jointWalkthrough) {
        const { slots, missingRequired } = requiredDocuments();
        if (missingRequired.length) {
          return { status: 409, value: { code: 'JOINT_REQUIRED_DOCUMENTS_MISSING', ...walkthroughSnapshot(viewer) } };
        }
        await checkRequiredFiles(slots);
      }
      await readWalkthroughVersion(version);
      handoff = { id: randomUUID(), caseId, versionId };
      if (failed && requiredSlotLocked(failed.attempt.slot)) discardFailed();
    }
    if (durable) await publishMutation();
    return status();
  }

  if (durable) await restoreDurableCase();
  else primaryStore = await createPracticeW2Storage(directory);

  return {
    get caseId() { return caseId; },
    // The route has already admitted the exact case, participant and session.
    handle(operationInput, binding) {
      if (binding === undefined) return runInOrder(() => apply(operationInput));
      const viewer = readViewerBinding(binding);
      return viewer ? runInOrder(() => apply(operationInput, viewer))
        : Promise.resolve(failure(403, 'This practice case is unavailable.'));
    },
    snapshot(binding) {
      if (binding === undefined) return snapshot();
      const viewer = readViewerBinding(binding);
      if (!viewer) throw new TypeError('Expected a practice viewer binding.');
      return snapshot(viewer);
    },
    read: requestId => runInOrder(() => readReceived(requestId)),
    // Recovery uses the durable original request identities, never client file
    // metadata. Only this admitted viewer's currently permitted versions qualify.
    completedUploads(binding) {
      const viewer = readViewerBinding(binding);
      if (!durable || !viewer) throw new TypeError('Expected a durable practice viewer binding.');
      return runInOrder(async () => {
        requireAvailable();
        const completed = [];
        for (const requestId of currentRequests.values()) {
          const attempt = requests.get(requestId);
          if (attempt?.state !== 'received' || !sameViewer(attempt.viewer, viewer)
            || !canUpload(viewer.actor, attempt.item.owner, attempt.item.kind)
            || attempt.permissionRevision !== null && attempt.permissionRevision !== permissionRevision) continue;
          const stored = await readReceived(requestId);
          const item = items.get(attempt.slot);
          requireManifest(item?.versionId === stored.receipt.versionId);
          completed.push({ uploadRequestId: requestId, documentReceipt: {
            ...item, receipt: { ...item.receipt }, ...(item.source ? { source: { ...item.source } } : {}),
          } });
        }
        return completed;
      });
    },
    walkthrough: (viewer, input) => runInOrder(() => reviewWalkthrough(viewer, input)),
    markWalkthroughVersionSafe: versionId => runInOrder(() => markWalkthroughVersionSafe(versionId)),
    setWalkthroughIdentityApproved: approved => runInOrder(async () => {
      requireAvailable();
      if (!walkthrough || typeof approved !== 'boolean') throw new TypeError('Expected a practice walkthrough identity decision.');
      if (approved === identityApproved) return;
      identityApproved = approved;
      if (durable) await publishMutation();
    }),
  };
}
