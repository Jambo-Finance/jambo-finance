import 'server-only';

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { identityPracticeCompletedCopy, identityPracticeSigningAction } from '../../database/identity-practice-signatures';
import { localPracticeDirectory } from './local-filing-details';
import { fail, id } from './errors';

type Action = typeof identityPracticeSigningAction.$inferSelect;
type Copy = typeof identityPracticeCompletedCopy.$inferSelect;
type Templates = { formTemplateSha256: string; auditTemplateSha256: string };
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const unavailable = (): never => fail('IDENTITY_UNAVAILABLE', 'SERVICE_UNAVAILABLE');

async function readFileVersion(name: string, digest: string, size?: number) {
  const folder = await localPracticeDirectory('practice-signing');
  const file = await open(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.nlink !== 1
      || stat.size < 5 || stat.size > 128 * 1024 || (size !== undefined && stat.size !== size)) unavailable();
    const bytes = await file.readFile();
    if (bytes.length !== stat.size || bytes.subarray(0, 5).toString('ascii') !== '%PDF-' || hash(bytes) !== digest) {
      bytes.fill(0);
      unavailable();
    }
    return bytes;
  } finally { await file.close(); }
}

// Only the two pinned, uncompressed synthetic templates issued by the local
// joint fixture. Equal-width replacements preserve every PDF object offset.
function fillMarker(bytes: Buffer, letter: string, value: string) {
  const marker = Buffer.from(letter.repeat(value.length));
  const offset = bytes.indexOf(marker);
  if (offset < 0 || bytes.lastIndexOf(marker) !== offset || !/^[0-9a-zA-Z ,.:-]+$/.test(value)) unavailable();
  bytes.write(value, offset, value.length, 'ascii');
}

function displayTime(date: Date) {
  const day = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
  return `${day} at ${time}`.replace(/\s/g, ' ').padEnd(24);
}

async function createFile(name: string, bytes: Buffer) {
  const folder = await localPracticeDirectory('practice-signing');
  const file = await open(join(folder, name), 'wx', 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally { await file.close(); }
  const digest = hash(bytes);
  (await readFileVersion(name, digest, bytes.length)).fill(0);
  return digest;
}

// The transaction publishes both immutable references together. An interrupted
// insert cannot expose partial files. The isolated fixture owns orphan cleanup.
export async function createPracticeCopy(profile: Templates, primary: Action, spouse: Action, officer: Action) {
  const copyId = randomUUID();
  const form = await readFileVersion('form-template.pdf', profile.formTemplateSha256);
  const audit = await readFileVersion('audit-template.pdf', profile.auditTemplateSha256);
  try {
    for (const [letter, action] of [['A', primary], ['B', spouse], ['C', officer]] as const) {
      fillMarker(form, letter, displayTime(action.createdAt));
      fillMarker(audit, letter, action.createdAt.toISOString());
    }
    fillMarker(form, 'D', copyId);
    fillMarker(audit, 'D', copyId);
    const pdfSha256 = await createFile(copyId + '.pdf', form);
    fillMarker(audit, 'E', pdfSha256);
    const auditSha256 = await createFile(copyId + '.audit.pdf', audit);
    return { id: copyId, primaryActionId: primary.id, spouseActionId: spouse.id, eroActionId: officer.id,
      pdfSha256, pdfSizeBytes: form.length, auditSha256, auditSizeBytes: audit.length };
  } finally { form.fill(0); audit.fill(0); }
}

export async function readPracticeCopy(copy: Copy, kind: 'pdf' | 'audit', preview: boolean, signal: AbortSignal) {
  const key = id(copy.id);
  const bytes = await (kind === 'pdf' ? readFileVersion(key + '.pdf', copy.pdfSha256, copy.pdfSizeBytes)
    : readFileVersion(key + '.audit.pdf', copy.auditSha256, copy.auditSizeBytes));
  if (!preview) return bytes;
  try { return await renderPracticePreview(bytes, signal); } finally { bytes.fill(0); }
}

// The image-only viewer must never silently truncate a longer document.
export async function renderPracticePreview(bytes: Buffer, signal: AbortSignal) {
  const { png } = await renderPracticePage(bytes, signal, 1, count => {
    if (count !== 1) unavailable();
  });
  return png;
}

// The caller checks the original or completed copy digest and clears the
// input. Each tool reads the very same private buffer through a pipe.
export async function renderPracticePage(bytes: Buffer, request: AbortSignal, page: number,
  checkPage: (count: number) => void) {
  if (bytes.length > 128 * 1024 || !Number.isSafeInteger(page) || page < 1 || page > 20) unavailable();
  const signal = AbortSignal.any([request, AbortSignal.timeout(8_000)]);
  function run(tool: 'pdfinfo' | 'pdftotext' | 'pdftoppm', args: string[], maxBuffer: number) {
    signal.throwIfAborted();
    return new Promise<Buffer>((resolve, reject) => {
      const child = execFile(tool, args,
        { encoding: 'buffer', timeout: 5000, maxBuffer,
          env: { NODE_ENV: 'development', PATH: process.env.PATH }, signal },
        (error, output, stderr) => {
          if (error || stderr.length || signal.aborted) {
            if (Buffer.isBuffer(output)) output.fill(0);
            reject(new Error('Practice preview unavailable.'));
          } else resolve(output);
        });
      child.stdin?.on('error', reject).end(bytes);
    });
  }
  const info = await run('pdfinfo', ['-'], 16 * 1024);
  let count: number;
  try {
    const details = info.toString('ascii');
    count = Number(details.match(/^Pages:\s+(\d+)\s*$/m)?.[1]);
    if (!Number.isSafeInteger(count) || count < 1 || count > 20 || !/^Encrypted:\s+no\s*$/m.test(details)) unavailable();
  } finally { info.fill(0); }
  checkPage(count);
  if (page > count) unavailable();
  const range = ['-f', String(page), '-l', String(page)];
  const raw = await run('pdftotext', [...range, '-enc', 'UTF-8', '-layout', '-nopgbrk', '-', '-'], 64 * 1024);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw).replace(/\r\n?/g, '\n').trim();
    if (!/[\p{L}\p{N}]/u.test(text) || /[\uFFFD\p{Co}\p{Cc}]/u.test(text.replace(/[\t\n]/g, ''))) unavailable();
  } finally { raw.fill(0); }
  const png = await run('pdftoppm', [...range, '-singlefile', '-scale-to', '1584', '-png', '-'], 4 * 1024 * 1024);
  if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a'
    || png.subarray(-12).toString('hex') !== '0000000049454e44ae426082') {
    png.fill(0);
    unavailable();
  }
  return { count, text, png };
}
