import { Buffer } from 'node:buffer';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import type { DocumentDerivative, DocumentProcessingEvidence } from './document-model.ts';
import type { CustodyLocator } from './intake-s3-custody.ts';

type PinnedFile = Readonly<{ path: string; sha256: string }>;
type Tool = PinnedFile & Readonly<{ version: string }>;
type MacExecutor = PinnedFile & Readonly<{ path: '/usr/bin/sandbox-exec'; profilePath: string;
  profileSha256: string; environmentSha256: string }>;
type LinuxExecutor = PinnedFile & Readonly<{ path: '/usr/local/libexec/jambo-document-sandbox';
  policy: 'landlock-seccomp-v1'; arch: 'x64'; loader: PinnedFile; runtimeFiles: readonly PinnedFile[] }>;
type Execution = Readonly<{ inputDirectory: string; databaseDirectory: string; workDirectory: string;
  certificateDirectory: string }> & (Readonly<{ path: MacExecutor['path']; profilePath: string; libraryPath: string }>
    | Readonly<{ path: LinuxExecutor['path']; loader: string; readPaths: readonly string[] }>);
type PreparedTool = Tool & Readonly<{ execution: Execution }>;
type JobDirectories = Readonly<{ root: string; input: string; database: string; work: string }>;
export type DocumentProcessorToolProfile = Readonly<{
  schema: 1;
  scratchRoot: string;
  clamscan: Tool;
  pdfinfo: Tool;
  pdftoppm: Tool;
  vips: Tool;
  vipsheader: Tool;
  runtimeLibraries: readonly Readonly<{ path: string; sha256: string }>[];
  libraryDirectories: readonly string[];
  executor: MacExecutor | LinuxExecutor;
  certificateDirectory: string;
  certificateFiles: readonly Readonly<{ name: string; sha256: string }>[];
  signatures: Readonly<{
    directory: string;
    sha256: string;
    receiptPath: string;
    receiptSha256: string;
    verifiedAt: string;
    publishedAt: string;
    files: readonly Readonly<{ name: string; sha256: string }>[];
  }>;
}>;
type Reason = 'clean' | 'unsupported' | 'encrypted' | 'malware' | 'timeout' | 'unavailable' | 'integrity';
export type DocumentProcessorResult = Readonly<{
  outcome: 'safe' | 'blocked' | 'failed';
  reason: Reason;
  provenance: unknown;
  derivativeManifest: readonly DocumentDerivative[];
  validUntil: Date;
}>;
type Source = Readonly<{ bytes: Buffer; sha256: string; sizeBytes: number;
  contentType: 'application/pdf' | 'image/png' | 'image/jpeg'; custody?: CustodyLocator }>;
type Storage = Readonly<{
  /** Publication is private and immutable/idempotent by attempt/page. A late,
   * unreferenced publication cannot grant preview authority. */
  publishDerivative(attemptId: string, page: number, bytes: Buffer, signal?: AbortSignal, useCustody?: boolean): Promise<DocumentDerivative>;
}>;
const maximumSourceBytes = 256 * 1024, maximumPageBytes = 4 * 1024 * 1024;
const maximumPages = 20, maximumPixels = 4_000_000, maximumLongSide = 1600;
const maximumAttemptMilliseconds = 120_000, maximumCommandOutput = 128 * 1024;
const maximumSignatureBytes = 512 * 1024 * 1024, maximumToolBytes = 256 * 1024 * 1024;
const maximumSignatureAge = 86_400_000;
const hashPattern = /^[0-9a-f]{64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
class ProcessorFailure extends Error {
  constructor(readonly reason: Exclude<Reason, 'clean'>) { super(reason); }
}
function fail(reason: Exclude<Reason, 'clean'>): never { throw new ProcessorFailure(reason); }
const safePath = (value: unknown): value is string => typeof value === 'string'
  && isAbsolute(value) && ![...value].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
const hash = (value: unknown): value is string => typeof value === 'string' && hashPattern.test(value);
const pinnedFile = (value: PinnedFile | undefined) => value && safePath(value.path) && hash(value.sha256);

function snapshotExecutor(executor: DocumentProcessorToolProfile['executor'] | undefined) {
  if (!executor || !hash(executor.sha256)) return null;
  if (executor.path === '/usr/bin/sandbox-exec') {
    return safePath(executor.profilePath) && hash(executor.profileSha256) && hash(executor.environmentSha256)
      ? Object.freeze({ ...executor }) : null;
  }
  if (executor.path !== '/usr/local/libexec/jambo-document-sandbox' || executor.policy !== 'landlock-seccomp-v1'
    || executor.arch !== 'x64' || !pinnedFile(executor.loader)
    || !Array.isArray(executor.runtimeFiles) || executor.runtimeFiles.length > 64
    || !executor.runtimeFiles.every(pinnedFile)
    || new Set(executor.runtimeFiles.map(file => file.path)).size !== executor.runtimeFiles.length) return null;
  return Object.freeze({ ...executor, loader: Object.freeze({ ...executor.loader }),
    runtimeFiles: Object.freeze(executor.runtimeFiles.map(file => Object.freeze({ ...file }))) });
}

type ProcessorEngine = Omit<DocumentProcessorToolProfile, 'signatures'>;
function snapshotEngine(value: ProcessorEngine | undefined): ProcessorEngine | null {
  if (!value || value.schema !== 1 || !safePath(value.scratchRoot)) return null;
  const executor = snapshotExecutor(value.executor);
  const tools = [value.clamscan, value.pdfinfo, value.pdftoppm, value.vips, value.vipsheader];
  if (!tools.every(tool => tool && safePath(tool.path) && hash(tool.sha256)
    && typeof tool.version === 'string' && /^\d+\.\d+\.\d+$/.test(tool.version))) return null;
  const parts = value.clamscan.version.split('.').slice(0, 3).map(Number);
  if (parts[0] < 1 || parts[0] === 1 && (parts[1] < 5 || parts[1] === 5 && parts[2] < 5)) return null;
  if (!Array.isArray(value.runtimeLibraries) || value.runtimeLibraries.length > 128
    || !value.runtimeLibraries.every(file => file && safePath(file.path) && hash(file.sha256))
    || new Set(value.runtimeLibraries.map(file => file.path)).size !== value.runtimeLibraries.length
    || !Array.isArray(value.libraryDirectories) || value.libraryDirectories.length > 128
    || !value.libraryDirectories.every(directory => safePath(directory) && !directory.includes(':'))
    || new Set(value.libraryDirectories).size !== value.libraryDirectories.length
    || !executor
    || !safePath(value.certificateDirectory) || !Array.isArray(value.certificateFiles)
    || value.certificateFiles.length < 1 || value.certificateFiles.length > 32
    || !value.certificateFiles.every(file => file && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(file.name) && hash(file.sha256))
    || new Set(value.certificateFiles.map(file => file.name)).size !== value.certificateFiles.length) return null;
  const copyTool = (tool: Tool) => Object.freeze({ path: tool.path, sha256: tool.sha256, version: tool.version });
  return Object.freeze({ schema: 1, scratchRoot: value.scratchRoot,
    clamscan: copyTool(value.clamscan), pdfinfo: copyTool(value.pdfinfo), pdftoppm: copyTool(value.pdftoppm),
    vips: copyTool(value.vips), vipsheader: copyTool(value.vipsheader),
    runtimeLibraries: Object.freeze(value.runtimeLibraries.map(file => Object.freeze({ path: file.path, sha256: file.sha256 }))),
    libraryDirectories: Object.freeze([...value.libraryDirectories]), executor,
    certificateDirectory: value.certificateDirectory,
    certificateFiles: Object.freeze(value.certificateFiles.map(file => Object.freeze({ name: file.name, sha256: file.sha256 }))) });
}

function snapshotProfile(value: DocumentProcessorToolProfile | undefined): DocumentProcessorToolProfile | null {
  const engine = snapshotEngine(value);
  if (!engine) return null;
  const signatures = value?.signatures;
  if (!signatures || !safePath(signatures.directory) || !safePath(signatures.receiptPath)
    || !hash(signatures.sha256) || !hash(signatures.receiptSha256)
    || typeof signatures.verifiedAt !== 'string' || typeof signatures.publishedAt !== 'string'
    || !Array.isArray(signatures.files) || !signatures.files.length || signatures.files.length > 16
    || !signatures.files.every(file => file && typeof file.name === 'string'
      && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\.(?:cvd|cld)(?:\.sign)?$/.test(file.name) && hash(file.sha256))
    || new Set(signatures.files.map(file => file.name)).size !== signatures.files.length
    || !['main', 'daily', 'bytecode'].every(name => signatures.files
      .filter(file => file.name === `${name}.cvd` || file.name === `${name}.cld`).length === 1)) return null;
  return Object.freeze({ ...engine,
    signatures: Object.freeze({ directory: signatures.directory, sha256: signatures.sha256,
      receiptPath: signatures.receiptPath, receiptSha256: signatures.receiptSha256,
      verifiedAt: signatures.verifiedAt, publishedAt: signatures.publishedAt,
      files: Object.freeze(signatures.files.map(file => Object.freeze({ name: file.name, sha256: file.sha256 }))
        .sort((first, second) => first.name < second.name ? -1 : first.name > second.name ? 1 : 0)) }) });
}

type CommandDiagnostic = Readonly<{ tool: string; code: number | null; signal: string | null; stderr: string }>;
function budget(signal: AbortSignal, milliseconds: number, diagnostic?: (value: CommandDiagnostic) => void) {
  if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0) fail('timeout');
  const deadline = performance.now() + Math.min(milliseconds, maximumAttemptMilliseconds);
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  const timer = setTimeout(stop, Math.min(milliseconds, maximumAttemptMilliseconds));
  const active = () => {
    if (controller.signal.aborted || performance.now() >= deadline) fail('timeout');
  };
  return { signal: controller.signal, active, diagnostic,
    remaining: () => { active(); return Math.max(1, Math.ceil(deadline - performance.now())); },
    close: () => { clearTimeout(timer); signal.removeEventListener('abort', stop); } };
}
type Budget = ReturnType<typeof budget>;

async function bounded<T>(work: Promise<T>, active: Budget): Promise<T> {
  active.active();
  return await new Promise<T>((resolveResult, rejectResult) => {
    const stop = () => { active.signal.removeEventListener('abort', stop); rejectResult(new ProcessorFailure('timeout')); };
    active.signal.addEventListener('abort', stop, { once: true });
    if (active.signal.aborted) { stop(); return; }
    work.then(value => {
      active.signal.removeEventListener('abort', stop);
      try { active.active(); resolveResult(value); } catch (error) { rejectResult(error); }
    }, error => { active.signal.removeEventListener('abort', stop); rejectResult(error); });
  });
}

function sandboxCommand(tool: PreparedTool, args: readonly string[]) {
  const execution = tool.execution;
  if (execution.path === '/usr/local/libexec/jambo-document-sandbox') {
    // Only the page renderer needs to find fallback fonts. Landlock permits
    // listing names here. Individual font reads still require their pinned hashes.
    const reads = tool.path === '/usr/bin/pdftoppm' && args.includes('-png')
      ? [...execution.readPaths.filter(path => path !== execution.databaseDirectory
        && !path.startsWith(execution.databaseDirectory + sep)), '/usr/share/fonts']
      : execution.readPaths;
    return ['--run', execution.workDirectory, tool.path, execution.loader,
      String(reads.length), ...reads, '--', ...args];
  }
  const directory = execution.workDirectory;
  const environment: Readonly<Record<string, string>> = { NODE_ENV: 'production', PATH: '/usr/bin:/bin',
    TMPDIR: directory, XDG_CACHE_HOME: directory, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', CVD_CERTS_DIR: execution.certificateDirectory,
    VIPS_CONCURRENCY: '1', VIPS_DISC_THRESHOLD: '16m', VIPS_BLOCK_UNTRUSTED: '1', VIPS_NOVECTOR: '1',
    VIPSHOME: join(execution.inputDirectory, 'vips-prefix') };
  const assignments = Object.entries(environment).map(([name, value]) => `${name}=${value}`);
  if (execution.libraryPath) assignments.push(`DYLD_LIBRARY_PATH=${execution.libraryPath}`);
  // macOS strips outer DYLD_* variables. Set them only inside the sandbox.
  return ['-f', execution.profilePath, `-DJOB_INPUT=${execution.inputDirectory}`,
    `-DJOB_DB=${execution.databaseDirectory}`, `-DJOB_WORK=${directory}`, `-DEXECUTABLE=${tool.path}`,
    '/usr/bin/env', '-i', ...assignments, tool.path, ...args];
}

/** A single child at a time, no shell/detached child and no renewed deadline.
 * The promise always waits for close after TERM/KILL before another command.
 * OS process-tree/RSS/network confinement is a separate executor requirement. */
async function command(tool: PreparedTool, args: readonly string[], directory: string, active: Budget) {
  active.active();
  if (directory !== tool.execution.workDirectory) fail('unavailable');
  const remaining = active.remaining();
  return await new Promise<Readonly<{ code: number | null; stdout: string; stderr: string }>>((resolveResult, rejectResult) => {
    let settled = false, stopped: ProcessorFailure | null = null, killTimer: ReturnType<typeof setTimeout> | undefined;
    let length = 0;
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    const execution = tool.execution;
    const child = spawn(execution.path, sandboxCommand(tool, args),
    { cwd: directory, shell: false, detached: false, env: { NODE_ENV: 'production', PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', TMPDIR: directory },
      stdio: ['ignore', 'pipe', 'pipe'] });
    const stop = (reason: 'timeout' | 'unavailable') => {
      if (settled || stopped) return;
      stopped = new ProcessorFailure(reason);
      child.kill('SIGTERM');
      killTimer = setTimeout(() => { if (!settled) child.kill('SIGKILL'); }, 2000);
    };
    const abort = () => stop('timeout');
    active.signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, remaining);
    const collect = (target: Buffer[]) => (chunk: Buffer) => {
      length += chunk.length;
      if (length > maximumCommandOutput) stop('unavailable');
      else target.push(Buffer.from(chunk));
    };
    child.stdout.on('data', collect(stdout)); child.stderr.on('data', collect(stderr));
    child.once('error', () => stop('unavailable'));
    child.once('close', (code, terminationSignal) => {
      try { active.diagnostic?.({ tool: tool.path.split('/').at(-1) ?? 'unknown', code, signal: terminationSignal, stderr: Buffer.concat(stderr).toString('utf8') }); }
      catch { stopped = new ProcessorFailure('unavailable'); }
      settled = true; clearTimeout(timer); if (killTimer) clearTimeout(killTimer);
      active.signal.removeEventListener('abort', abort);
      if (stopped) { rejectResult(stopped); return; }
      try {
        active.active();
        if (terminationSignal || execution.path === '/usr/local/libexec/jambo-document-sandbox' && code === 125) fail('unavailable');
        resolveResult({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
      } catch (error) { rejectResult(error); }
    });
    if (active.signal.aborted) abort();
  });
}

async function privateDirectory(directory: string) {
  const state = await lstat(directory);
  if (!state.isDirectory() || state.isSymbolicLink() || state.uid !== process.getuid?.() || (state.mode & 0o077) !== 0) fail('unavailable');
}
async function jobDirectories(scratch: string): Promise<JobDirectories> {
  await privateDirectory(scratch);
  const root = await realpath(scratch);
  const job = Object.freeze({ root, input: join(root, 'input'), database: join(root, 'signatures'), work: join(root, 'work') });
  for (const directory of [job.input, job.database, job.work]) {
    await mkdir(directory, { mode: 0o700 }); await privateDirectory(directory);
  }
  return job;
}
async function inspectFile(path: string, maximum: number, active: Budget, copyTo?: string) {
  active.active();
  const canonical = await realpath(path), handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW);
  let destination: Awaited<ReturnType<typeof open>> | null = null;
  try {
    if (copyTo) destination = await open(copyTo, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    const state = await handle.stat();
    if (!state.isFile() || ![0, process.getuid?.()].includes(state.uid) || (state.mode & 0o022) !== 0
      || state.size <= 0 || state.size > maximum) fail('unavailable');
    const digest = createHash('sha256'), chunk = Buffer.alloc(64 * 1024);
    let count = 0;
    for (;;) {
      active.active();
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      count += bytesRead; if (count > maximum) fail('unavailable');
      digest.update(chunk.subarray(0, bytesRead));
      if (destination) await destination.writeFile(chunk.subarray(0, bytesRead));
    }
    const final = await handle.stat();
    if (count !== state.size || final.size !== state.size || final.mtimeMs !== state.mtimeMs
      || final.ino !== state.ino || final.dev !== state.dev) fail('integrity');
    if (destination) await destination.sync();
    active.active();
    return { path: canonical, sha256: digest.digest('hex'), sizeBytes: count, mode: state.mode };
  } finally { await handle.close(); await destination?.close(); }
}
async function ownedBytes(path: string, active: Budget): Promise<Buffer> {
  active.active();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const state = await handle.stat();
    if (!state.isFile() || state.uid !== process.getuid?.() || state.nlink !== 1
      || (state.mode & 0o022) !== 0 || state.size <= 0 || state.size > maximumPageBytes) fail('unsupported');
    const bytes = await handle.readFile();
    if (bytes.length !== state.size || bytes.length > maximumPageBytes || !bytes.subarray(0, 8).equals(pngSignature)) fail('integrity');
    active.active(); return bytes;
  } finally { await handle.close(); }
}

type SignatureDates = Pick<DocumentProcessorToolProfile['signatures'], 'verifiedAt' | 'publishedAt'>;
function signatureExpiry({ signatures }: { signatures: SignatureDates }, now: Date): Date {
  const verified = Date.parse(signatures.verifiedAt), published = Date.parse(signatures.publishedAt);
  if (!Number.isFinite(now.getTime()) || !Number.isFinite(verified) || !Number.isFinite(published)
    || verified > now.getTime() || published > now.getTime()
    || now.getTime() - verified >= maximumSignatureAge || now.getTime() - published >= maximumSignatureAge) fail('unavailable');
  return new Date(Math.min(verified, published) + maximumSignatureAge);
}
async function runtimeLibraries(profile: ProcessorEngine, active: Budget) {
  const files: string[] = [];
  for (const expected of profile.runtimeLibraries) {
    const saved = await inspectFile(expected.path, maximumToolBytes, active);
    if (saved.sha256 !== expected.sha256) fail('unavailable');
    const directory = await lstat(dirname(saved.path));
    if (!directory.isDirectory() || directory.isSymbolicLink() || ![0, process.getuid?.()].includes(directory.uid)
      || (directory.mode & 0o022) !== 0) fail('unavailable');
    files.push(saved.path);
  }
  const directories: string[] = [];
  for (const expected of profile.libraryDirectories) {
    active.active();
    const directory = await realpath(expected), state = await lstat(directory);
    if (!state.isDirectory() || state.isSymbolicLink() || ![0, process.getuid?.()].includes(state.uid)
      || (state.mode & 0o022) !== 0 || directory.includes(':') || directories.includes(directory)) fail('unavailable');
    // The manifest is the exact transitive dependency closure, not every unused
    // neighboring installed library. The pinned deny-default SBPL determines
    // which images may actually load; an unlisted needed image must fail closed.
    directories.push(directory);
  }
  return { files, path: directories.join(':') };
}

async function assertPinnedExecutor(profile: ProcessorEngine, active: Budget) {
  const { executor } = profile;
  if (executor.path === '/usr/local/libexec/jambo-document-sandbox'
    ? process.platform !== 'linux' || process.arch !== executor.arch
    : process.platform !== 'darwin') fail('unavailable');
  const binary = await inspectFile(executor.path, maximumToolBytes, active);
  if (binary.path !== executor.path || binary.sha256 !== executor.sha256 || (binary.mode & 0o111) === 0
    || (binary.mode & 0o6000) !== 0) fail('unavailable');
}

/** Linux release startup proves the packaged executor before connecting to a
 * provider or claiming work. Every tool launch still installs the policy. */
export async function assertDocumentProcessorHost(profile: DocumentProcessorToolProfile) {
  const pinned = snapshotProfile(profile);
  if (!pinned) fail('unavailable');
  const controller = new AbortController();
  const active = budget(controller.signal, 5_000);
  try {
    signatureExpiry(pinned, new Date());
    await assertPinnedExecutor(pinned, active);
    if (pinned.executor.path !== '/usr/local/libexec/jambo-document-sandbox') return;
    await mkdir(pinned.scratchRoot, { recursive: true, mode: 0o700 });
    await privateDirectory(pinned.scratchRoot);
    await new Promise<void>((done, rejected) => {
      execFile(pinned.executor.path, ['--check'], { encoding: 'utf8', maxBuffer: 4096,
        timeout: active.remaining(), killSignal: 'SIGKILL', signal: active.signal,
        env: { NODE_ENV: 'production', PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', TMPDIR: pinned.scratchRoot } },
      (error, stdout, stderr) => {
        if (error || stderr || stdout !== 'document-sandbox-linux ready\n') rejected(new ProcessorFailure('unavailable'));
        else done();
      });
    });
  } finally { active.close(); }
}

const toolNames = ['clamscan', 'pdfinfo', 'pdftoppm', 'vips', 'vipsheader'] as const;
async function pinnedTools(profile: ProcessorEngine, job: JobDirectories, signatureNames: readonly string[],
  active: Budget, input?: string) {
  await assertPinnedExecutor(profile, active);
  const { executor } = profile;
  const libraries = await runtimeLibraries(profile, active);
  // Supported libvips prefix override excludes optional dynamic codecs. PNG and
  // JPEG still pass their actual builtin decoder/reconstruction checks.
  await mkdir(join(executor.path === '/usr/bin/sandbox-exec' ? job.input : job.work, 'vips-prefix', 'lib'),
    { recursive: true, mode: 0o700 });
  const certificateDirectory = join(job.input, 'certificates');
  await mkdir(certificateDirectory, { mode: 0o700 });
  let certificateBytes = 0;
  for (const expected of profile.certificateFiles) {
    const saved = await inspectFile(join(profile.certificateDirectory, expected.name), 2 * 1024 * 1024 - certificateBytes,
      active, join(certificateDirectory, expected.name));
    certificateBytes += saved.sizeBytes;
    if (saved.sha256 !== expected.sha256 || certificateBytes > 2 * 1024 * 1024) fail('unavailable');
  }
  const directories = { inputDirectory: job.input, databaseDirectory: job.database, workDirectory: job.work, certificateDirectory };
  let execution: Execution;
  if (executor.path === '/usr/bin/sandbox-exec') {
    const environment = await inspectFile('/usr/bin/env', maximumToolBytes, active);
    if (environment.path !== '/usr/bin/env' || environment.sha256 !== executor.environmentSha256 || (environment.mode & 0o111) === 0) fail('unavailable');
    const sandbox = await inspectFile(executor.profilePath, 64 * 1024, active);
    const sandboxState = await lstat(sandbox.path);
    if (sandbox.sha256 !== executor.profileSha256 || sandbox.path === job.root || sandbox.path.startsWith(`${job.root}${sep}`)
      || sandboxState.uid !== process.getuid?.() || (sandboxState.mode & 0o077) !== 0) fail('unavailable');
    execution = Object.freeze({ ...directories, path: executor.path, profilePath: sandbox.path, libraryPath: libraries.path });
  } else {
    const loader = await inspectFile(executor.loader.path, maximumToolBytes, active);
    if (loader.sha256 !== executor.loader.sha256 || (loader.mode & 0o111) === 0) fail('unavailable');
    const platformFiles: string[] = [];
    for (const expected of executor.runtimeFiles) {
      const saved = await inspectFile(expected.path, maximumToolBytes, active);
      if (saved.sha256 !== expected.sha256) fail('unavailable');
      platformFiles.push(saved.path);
    }
    const readPaths = [...new Set([...platformFiles, ...libraries.files,
      job.input, ...(input ? [input] : []), certificateDirectory, job.database,
      ...profile.certificateFiles.map(file => join(certificateDirectory, file.name)),
      ...signatureNames.map(name => join(job.database, name))])];
    execution = Object.freeze({ ...directories, path: executor.path, loader: loader.path,
      readPaths: Object.freeze(readPaths.filter(file => file !== loader.path)) });
  }
  const tools = {} as Record<typeof toolNames[number], PreparedTool>;
  for (const name of toolNames) {
    const expected = profile[name], saved = await inspectFile(expected.path, maximumToolBytes, active);
    if (saved.sha256 !== expected.sha256 || (saved.mode & 0o111) === 0) fail('unavailable');
    tools[name] = { ...expected, path: saved.path, execution };
  }
  return tools;
}

async function prepare(profile: DocumentProcessorToolProfile, job: JobDirectories, input: string, active: Budget, now: Date) {
  signatureExpiry(profile, now);
  const tools = await pinnedTools(profile, job, profile.signatures.files.map(file => file.name), active, input);
  const receipt = await inspectFile(profile.signatures.receiptPath, 1024 * 1024, active);
  if (receipt.sha256 !== profile.signatures.receiptSha256) fail('unavailable');
  const signatureDirectory = job.database;
  let size = 0;
  const manifest: { name: string; sha256: string }[] = [];
  for (const expected of profile.signatures.files) {
    const saved = await inspectFile(join(profile.signatures.directory, expected.name), maximumSignatureBytes - size, active,
      join(signatureDirectory, expected.name));
    size += saved.sizeBytes;
    if (saved.sha256 !== expected.sha256 || size > maximumSignatureBytes) fail('unavailable');
    manifest.push({ name: expected.name, sha256: saved.sha256 });
  }
  if (sha256(JSON.stringify(manifest)) !== profile.signatures.sha256) fail('unavailable');
  // Inputs, certificates, full DB snapshot, executables and libraries are pinned
  // BEFORE even a version command enters the deny-default executor.
  for (const name of toolNames) {
    const expected = tools[name];
    const output = await command(expected, name === 'pdfinfo' || name === 'pdftoppm' ? ['-v'] : ['--version'], job.work, active);
    const text = `${output.stdout}\n${output.stderr}`;
    const prefix = name === 'clamscan' ? 'ClamAV ' : name.startsWith('pdf') ? `${name} version ` : 'vips-';
    if (output.code !== 0 || !text.split(/\r?\n/).some(line => line.startsWith(`${prefix}${expected.version}`)
      && ['/', ' ', ''].includes(line.slice(prefix.length + expected.version.length, prefix.length + expected.version.length + 1)))) fail('unavailable');
  }
  return { tools, signatureDirectory };
}

const definitionNames = ['daily', 'main', 'bytecode'] as const;
type DefinitionVersions = Record<typeof definitionNames[number], number>;
type ScannerImage = Readonly<{ registryDigest: string; imageId: string }>;
type AcceptedDefinitions = SignatureDates & Readonly<{ versions: DefinitionVersions; manifestSha256: string; inventorySha256: string }>;

/** Run offline inside the selected image, with a fresh read-only input mount.
 * The installer supplies independent image and inventory pins and the last
 * accepted receipt. This step cannot install files or change the live pins. */
export async function prepareLinuxScannerRefresh(input: ScannerImage & Readonly<{
  inventory: Buffer; inventorySha256: string; previous: AcceptedDefinitions | null;
}>, signal: AbortSignal) {
  signal.throwIfAborted();
  const { registryDigest, imageId, inventory, inventorySha256, previous } = input;
  if (process.platform !== 'linux' || process.arch !== 'x64' || process.getuid?.() !== 1000
    || ![registryDigest, imageId].every(id => /^sha256:[a-f0-9]{64}$/.test(id))
    || inventory.length > 65_536 || sha256(inventory) !== inventorySha256) fail('integrity');
  const pins = JSON.parse(inventory.toString('utf8'));
  const engine = snapshotEngine(pins.profile);
  if (pins.registryDigest !== registryDigest || pins.imageId !== imageId || !hash(pins.sigtoolSha256)
    || !engine || engine.executor.path !== '/usr/local/libexec/jambo-document-sandbox'
    || !engine.runtimeLibraries.length || engine.certificateDirectory !== '/usr/local/etc/certs'
    || engine.certificateFiles.length !== 1 || engine.certificateFiles[0].name !== 'clamav.crt') fail('integrity');
  if (previous !== null && (!hash(previous?.manifestSha256) || !hash(previous.inventorySha256)
    || ![previous.publishedAt, previous.verifiedAt].every(date => Number.isFinite(Date.parse(date)) && Date.parse(date) <= Date.now())
    || !definitionNames.every(name => Number.isSafeInteger(previous.versions[name]) && previous.versions[name] > 0))) fail('integrity');

  const directory = '/run/jambo-scanner-check/signatures';
  const names = (await readdir(directory)).sort();
  const versions = {} as DefinitionVersions;
  if (names.length !== 6) fail('integrity');
  for (const name of definitionNames) {
    const detached = names.find(file => file.startsWith(name + '-') && file.endsWith('.cvd.sign'));
    const version = Number(detached?.slice(name.length + 1, -'.cvd.sign'.length));
    if (!names.includes(name + '.cvd') || !Number.isSafeInteger(version) || version < 1
      || detached !== name + '-' + version + '.cvd.sign' || previous && version < previous.versions[name]) fail('integrity');
    versions[name] = version;
  }
  const scratch = await mkdtemp('/tmp/jambo-scanner-refresh-');
  const active = budget(signal, maximumAttemptMilliseconds);
  try {
    const job = await jobDirectories(scratch);
    const files: { name: string; sha256: string }[] = [];
    let remaining = maximumSignatureBytes;
    for (const name of names) {
      const source = join(directory, name);
      const saved = await inspectFile(source, remaining, active, join(job.database, name));
      if (saved.path !== source) fail('integrity');
      remaining -= saved.sizeBytes;
      files.push({ name, sha256: saved.sha256 });
    }
    const manifestSha256 = sha256(JSON.stringify(files));
    const sameFiles = previous && manifestSha256 === previous.manifestSha256;
    if (sameFiles && inventorySha256 === previous.inventorySha256) {
      // A successful poll must never renew yesterday's verification.
      return { status: 'unchanged', expiresAt: signatureExpiry({ signatures: previous }, new Date()).toISOString() } as const;
    }
    const { clamscan } = await pinnedTools(engine, job, names, active);
    const path = '/usr/local/bin/sigtool';
    const verifier = await inspectFile(path, maximumToolBytes, active);
    if (verifier.path !== path || verifier.sha256 !== pins.sigtoolSha256 || !(verifier.mode & 0o111)) fail('integrity');
    const sigtool = { ...clamscan, path, sha256: verifier.sha256 };
    // Both archive inspection and signature verification need the sandbox's pinned certificate.
    const run = async (option: string) => {
      const result = await command(sigtool, ['--cvdcertsdir=' + sigtool.execution.certificateDirectory, option], job.work, active);
      if (result.code !== 0 || result.stderr.trim()) fail('integrity');
      return result.stdout.trim();
    };
    const published = {} as Record<typeof definitionNames[number], string>;
    for (const name of definitionNames) {
      const archive = join(job.database, name + '.cvd');
      const detached = join(job.database, name + '-' + versions[name] + '.cvd.sign');
      const info = await run('--info=' + archive);
      const build = /^Build time: (\d{1,2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2} [+-]\d{4})$/m.exec(info);
      if (!build || !Number.isFinite(Date.parse(build[1])) || Date.parse(build[1]) > Date.now()
        || !info.split('\n').includes('Verification OK.') || !info.split('\n').includes('Version: ' + versions[name])) fail('integrity');
      const proof = await run('--verify=' + archive);
      if (proof !== `verify: Successfully verified file '${archive}' with signature '${detached}', signed by 'ClamAV_datafiles_release'`) fail('integrity');
      published[name] = new Date(build[1]).toISOString();
    }
    const publishedAt = published.daily;
    if (previous && !sameFiles && (versions.daily <= previous.versions.daily
      || Date.parse(publishedAt) <= Date.parse(previous.publishedAt))) fail('integrity');
    if (sameFiles && publishedAt !== previous.publishedAt) fail('integrity');
    const verifiedAt = sameFiles ? previous.verifiedAt : new Date().toISOString();
    const accepted = { versions, publishedAt, verifiedAt, inventorySha256, manifestSha256 };
    const receiptJson = JSON.stringify({ schema: 1, registryDigest, imageId,
      ...accepted, published, files, signer: 'ClamAV_datafiles_release' });
    const profile = snapshotProfile({ ...engine, signatures: { directory, files, sha256: manifestSha256,
      receiptPath: '/run/jambo-scanner-check/signature-verification.json', receiptSha256: sha256(receiptJson), publishedAt, verifiedAt } });
    if (!profile) fail('integrity');
    const profileJson = JSON.stringify(profile);
    if (Buffer.byteLength(profileJson) > 65_536) fail('integrity');
    active.active();
    return { status: 'candidate', profileJson, profileSha256: sha256(profileJson), receiptJson, accepted,
      expiresAt: signatureExpiry(profile, new Date()).toISOString() } as const;
  } finally {
    active.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

async function scan(path: string, scanner: PreparedTool, database: string, scratch: string, active: Budget) {
  // Linux caps each temporary file at 32 MiB. ClamAV warns on a higher
  // scan budget. Keep the limit alert and reject any warning or partial result.
  const scanLimit = scanner.execution.path === '/usr/local/libexec/jambo-document-sandbox' ? '32M' : '64M';
  const output = await command(scanner, ['--stdout', `--database=${database}`, `--tempdir=${scratch}`,
    `--cvdcertsdir=${scanner.execution.certificateDirectory}`,
    '--alert-exceeds-max=yes', '--alert-encrypted=yes', '--heuristic-alerts=yes', '--bytecode=yes', '--bytecode-unsigned=no',
    '--scan-archive=yes', '--scan-pdf=yes', '--scan-image=yes', '--max-filesize=4M', '--max-scansize=' + scanLimit,
    '--max-recursion=8', '--max-dir-recursion=1', '--max-files=100', '--max-scantime=30000', path], scratch, active);
  const text = `${output.stdout}\n${output.stderr}`;
  if (/encrypted/i.test(text)) fail('encrypted');
  if (/Heuristics\.Limits|exceeds? (?:the )?max|scan(?:ning)? (?:size|time) limit/i.test(text)) fail('unsupported');
  if (output.code === 1 || /^.+ FOUND\s*$/m.test(text)) fail('malware');
  if (output.code !== 0 || output.stderr.trim() || /\b(?:ERROR|WARNING|FAILED|SKIPPED)\b|not scanned|unable to|can't |cannot /i.test(text)) fail('unavailable');
  const values = (label: string) => [...text.matchAll(new RegExp(`^${label}:\\s*(\\d+)\\s*$`, 'gm'))].map(match => Number(match[1]));
  const scanned = values('Scanned files'), infected = values('Infected files');
  if (scanned.length !== 1 || scanned[0] !== 1 || infected.length !== 1 || infected[0] !== 0
    || !text.split(/\r?\n/).some(line => line === `${path}: OK`)) fail('unavailable');
}
async function dimensions(path: string, expectedLoader: 'pngload' | 'jpegload', header: PreparedTool, scratch: string, active: Budget) {
  const output = await command(header, ['-a', path], scratch, active);
  if (output.code !== 0 || output.stderr.trim()) fail('unsupported');
  const field = (name: string) => output.stdout.match(new RegExp(`^${name}:\\s*(.+)$`, 'm'))?.[1].trim();
  const width = Number(field('width')), height = Number(field('height')), bands = Number(field('bands'));
  const pages = field('n-pages');
  if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1
    || width * height > maximumPixels || !Number.isSafeInteger(bands) || bands < 1 || bands > 4
    || !['uchar', 'ushort'].includes(field('format') ?? '') || pages !== undefined && pages !== '1'
    || field('vips-loader') !== expectedLoader) fail('unsupported');
  return { width, height };
}
async function checkedCommand(tool: PreparedTool, args: readonly string[], scratch: string, active: Budget) {
  const output = await command(tool, args, scratch, active);
  if (output.code !== 0 || output.stderr.trim()) fail('unsupported');
}
async function reconstruct(input: string, type: 'image/png' | 'image/jpeg', page: number,
  tools: Readonly<{ vips: PreparedTool; vipsheader: PreparedTool }>, scratch: string, active: Budget) {
  const loader = type === 'image/png' ? 'pngload' : 'jpegload';
  await dimensions(input, loader, tools.vipsheader, scratch, active);
  const decoded = join(scratch, 'decoded.png'), rotated = join(scratch, 'rotated.png'), resized = join(scratch, 'resized.png');
  const output = join(scratch, `page-${page}.png`);
  try {
    await checkedCommand(tools.vips, [loader, input, decoded, '--access=sequential', '--fail-on=warning'], scratch, active);
    await checkedCommand(tools.vips, ['autorot', decoded, rotated], scratch, active);
    await checkedCommand(tools.vips, ['thumbnail', rotated, resized, String(maximumLongSide), `--height=${maximumLongSide}`, '--size=down'], scratch, active);
    await checkedCommand(tools.vips, ['pngsave', resized, output, '--strip', '--compression=6'], scratch, active);
    const shape = await dimensions(output, 'pngload', tools.vipsheader, scratch, active);
    if (Math.max(shape.width, shape.height) > maximumLongSide) fail('unsupported');
    await ownedBytes(output, active);
    return output;
  } finally {
    for (const path of [decoded, rotated, resized]) await rm(path, { force: true });
  }
}

/** The caller must supply a separately accepted, server-pinned executor
 * profile and publisher-verified signature receipt. Missing or stale tools
 * fail closed. Container memory limits are separate from this adapter. */
export function createDocumentProcessor(profile: DocumentProcessorToolProfile | undefined, storage: Storage,
  options: Readonly<{ now?: () => Date; diagnostic?: (value: CommandDiagnostic) => void }> = {}) {
  const pinned = snapshotProfile(profile), publish = typeof storage?.publishDerivative === 'function'
    ? storage.publishDerivative.bind(storage) : null;
  const now = options.now ?? (() => new Date());
  return Object.freeze({ async process(incoming: Source, attemptId: string, signal: AbortSignal,
    budgetMilliseconds: number): Promise<DocumentProcessorResult> {
    let scratch: string | undefined, active: Budget | undefined;
    let response: DocumentProcessorResult = { outcome: 'failed', reason: 'unavailable', provenance: { schema: 1, reason: 'unavailable' },
      derivativeManifest: [], validUntil: new Date(Date.now() + 60_000) };
    try {
      active = budget(signal, budgetMilliseconds, options.diagnostic);
      if (!pinned || !publish) fail('unavailable');
      const { bytes: received, sha256: expectedHash, sizeBytes, contentType } = incoming ?? {};
      if (typeof attemptId !== 'string' || !uuidPattern.test(attemptId) || !Buffer.isBuffer(received)
        || !hash(expectedHash) || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1
        || sizeBytes > maximumSourceBytes || received.length !== sizeBytes) fail('integrity');
      const bytes = Buffer.from(received), source = Object.freeze({ sha256: expectedHash, sizeBytes, contentType, custody: incoming.custody });
      if (sha256(bytes) !== source.sha256) fail('integrity');
      if (!(source.contentType === 'application/pdf' && bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))
        || source.contentType === 'image/png' && bytes.subarray(0, 8).equals(pngSignature)
        || source.contentType === 'image/jpeg' && bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])))) fail('unsupported');
      const scratchRoot = resolve(pinned.scratchRoot);
      await mkdir(scratchRoot, { recursive: true, mode: 0o700 }); await privateDirectory(scratchRoot);
      scratch = await mkdtemp(join(scratchRoot, 'document-processor-'));
      const job = await jobDirectories(scratch);
      const work = job.work;
      const input = join(job.input, source.contentType === 'application/pdf' ? 'source.pdf' : source.contentType === 'image/png' ? 'source.png' : 'source.jpg');
      await writeFile(input, bytes, { flag: 'wx', mode: 0o600, flush: true });
      const prepared = await prepare(pinned, job, input, active, now());
      await scan(input, prepared.tools.clamscan, prepared.signatureDirectory, work, active);
      if ((await inspectFile(input, maximumSourceBytes, active)).sha256 !== source.sha256) fail('integrity');
      let count = 1;
      if (source.contentType === 'application/pdf') {
        // Fontconfig needs its own cache under this job's private XDG_CACHE_HOME.
        if (pinned.executor.path === '/usr/local/libexec/jambo-document-sandbox') {
          await mkdir(join(work, 'fontconfig'), { mode: 0o700 });
        }
        const info = await command(prepared.tools.pdfinfo, [input], work, active);
        const text = `${info.stdout}\n${info.stderr}`;
        if (/^Encrypted:\s+yes\b/m.test(text)) fail('encrypted');
        if (info.code !== 0 || info.stderr.trim() || !/^Encrypted:\s+no\s*$/m.test(info.stdout)) fail('unsupported');
        count = Number(info.stdout.match(/^Pages:\s+(\d+)\s*$/m)?.[1]);
        if (!Number.isSafeInteger(count) || count < 1 || count > maximumPages) fail('unsupported');
      }
      const rendered: { bytes: Buffer; sha256: string }[] = [];
      for (let page = 1; page <= count; page++) {
        active.active();
        let image = input;
        if (source.contentType === 'application/pdf') {
          const prefix = join(work, 'rendered');
          await checkedCommand(prepared.tools.pdftoppm, ['-f', String(page), '-l', String(page), '-singlefile',
            '-scale-to', String(maximumLongSide), '-png', input, prefix], work, active);
          image = `${prefix}.png`;
          await ownedBytes(image, active);
        }
        const output = await reconstruct(image, source.contentType === 'image/jpeg' ? 'image/jpeg' : 'image/png',
          page, prepared.tools, work, active);
        const before = await ownedBytes(output, active), expectedHash = sha256(before);
        await scan(output, prepared.tools.clamscan, prepared.signatureDirectory, work, active);
        const after = await ownedBytes(output, active);
        if (sha256(after) !== expectedHash) fail('integrity');
        rendered.push({ bytes: after, sha256: expectedHash });
        if (source.contentType === 'application/pdf') await rm(image, { force: true });
      }
      const pages: DocumentDerivative[] = [];
      // No derivative is published until ALL pages have parsed and rescanned.
      for (let index = 0; index < rendered.length; index++) {
        active.active();
        const image = rendered[index];
        const published = await bounded(publish(attemptId, index + 1, Buffer.from(image.bytes), active.signal, Boolean(source.custody)), active);
        if (!published || !hash(published.id) || published.page !== index + 1 || published.sha256 !== image.sha256
          || published.sizeBytes !== image.bytes.length || published.contentType !== 'image/png'
          || (source.custody === undefined ? published.custody !== undefined : published.custody?.storeId !== source.custody.storeId)
          || pages.some(page => page.id === published.id)) fail('integrity');
        pages.push(Object.freeze({ id: published.id, page: published.page, sha256: published.sha256,
          sizeBytes: published.sizeBytes, contentType: 'image/png', ...(published.custody ? { custody: published.custody } : {}) }));
      }
      active.active();
      const validUntil = signatureExpiry(pinned, now());
      const renderer = source.contentType === 'application/pdf' ? prepared.tools.pdftoppm : prepared.tools.vips;
      const provenance: DocumentProcessingEvidence & { tools: Readonly<Record<string, Tool>> } = {
        schema: 1, inputSha256: source.sha256, inputSizeBytes: bytes.length, sourceContentType: source.contentType,
        content: { verdict: 'valid', encrypted: false }, scanner: { engine: 'clamav', version: prepared.tools.clamscan.version,
          executableSha256: prepared.tools.clamscan.sha256, signatureSha256: pinned.signatures.sha256,
          signatureReceiptSha256: pinned.signatures.receiptSha256, signatureVerifiedAt: pinned.signatures.verifiedAt,
          signaturePublishedAt: pinned.signatures.publishedAt, verdict: 'clean' },
        renderer: { name: source.contentType === 'application/pdf' ? 'poppler-pdftoppm' : 'libvips',
          version: renderer.version, executableSha256: renderer.sha256 },
        pages: pages.map(page => ({ id: page.id, sha256: page.sha256, verdict: 'clean', parsed: true })),
        tools: Object.fromEntries(Object.entries(prepared.tools).map(([name, { path, sha256, version }]) =>
          [name, { path, sha256, version }])),
      };
      response = { outcome: 'safe', reason: 'clean', provenance, derivativeManifest: Object.freeze(pages), validUntil };
    } catch (error) {
      const reason = error instanceof ProcessorFailure ? error.reason : 'unavailable';
      response = { outcome: ['unsupported', 'encrypted', 'malware'].includes(reason) ? 'blocked' : 'failed',
        reason, provenance: { schema: 1, reason }, derivativeManifest: [], validUntil: new Date(Date.now() + 60_000) };
    } finally {
      try { if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }); }
      catch { response = { outcome: 'failed', reason: 'unavailable', provenance: { schema: 1, reason: 'cleanup' },
        derivativeManifest: [], validUntil: new Date(Date.now() + 60_000) }; }
      if (response.outcome === 'safe') {
        try {
          active?.active();
          if (response.validUntil.getTime() <= now().getTime()) fail('unavailable');
        } catch (error) {
          const reason = error instanceof ProcessorFailure ? error.reason : 'unavailable';
          response = { outcome: 'failed', reason, provenance: { schema: 1, reason },
            derivativeManifest: [], validUntil: new Date(Date.now() + 60_000) };
        }
      }
      active?.close();
    }
    return response;
  } });
}
