import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const practiceSelfEmploymentPath = '/api/account/practice-self-employment';

const statusByAnswer = new Map([
  ['no', 'w2-intake'],
  ['yes', 'tax-practice-review'],
  ['unsure', 'tax-practice-review'],
]);

function failure(status, message) {
  return { status, value: { error: message } };
}

/** Fixture-local answers are scoped to one admitted synthetic case. */
export async function createPracticeSelfEmployment(root, caseId) {
  if (typeof caseId !== 'string' || !caseId) throw new TypeError('Expected a practice case ID.');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'self-employment-'));
  const recordPath = join(directory, 'answer.json');
  let pending = Promise.resolve();

  async function commit(value) {
    const stagedPath = join(directory, `.${randomUUID()}.tmp`);
    try {
      await writeFile(stagedPath, JSON.stringify({ caseId, ...value }), { flag: 'wx', mode: 0o600, flush: true });
      await rename(stagedPath, recordPath);
    } finally {
      await rm(stagedPath, { force: true });
    }
  }

  await commit({ answer: null, reviewStatus: 'unanswered', revision: 0 });

  async function snapshot() {
    const record = JSON.parse(await readFile(recordPath, 'utf8'));
    const { caseId: savedCaseId, answer, reviewStatus, revision } = record;
    const validState = revision === 0
      ? answer === null && reviewStatus === 'unanswered'
      : statusByAnswer.has(answer) && reviewStatus === statusByAnswer.get(answer);
    if (savedCaseId !== caseId || !Number.isSafeInteger(revision) || revision < 0 || !validState) {
      throw new Error('Invalid stored practice self-employment answer.');
    }
    return { answer, reviewStatus, revision };
  }

  async function save(input) {
    if (input?.operation !== 'save') return failure(400, 'Invalid practice answer operation.');
    if (input.caseId !== caseId) return failure(403, 'This practice answer belongs to a different case.');
    const { answer, expectedRevision } = input;
    if (!statusByAnswer.has(answer) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      return failure(400, 'Invalid practice answer or revision.');
    }
    const current = await snapshot();
    if (current.revision !== expectedRevision) return failure(409, 'This practice answer has changed.');
    const value = { answer, reviewStatus: statusByAnswer.get(answer), revision: current.revision + 1 };
    await commit(value);
    return { status: 200, value };
  }

  return {
    handle(input) {
      const result = pending.then(() => save(input));
      pending = result.then(() => undefined, () => undefined);
      return result;
    },
    snapshot,
  };
}
