try {
  const [mode, ...extra] = process.argv.slice(2);
  if (extra.length || (mode !== undefined && !['staff-config', 'staff-ready', 'case-alert-config', 'case-mailbox-config',
    'case-reference-config', 'case-reference-readiness', 'case-notice-reader-config', 'document-ready',
    'document-queue-empty', 'document-package', 'document-host', 'document-inventory', 'document-refresh', 'document-smoke'].includes(mode))) throw new Error();
  if (mode === 'document-inventory' || mode === 'document-refresh' || mode === 'document-smoke') {
    await scannerUpdate(mode);
  } else if (mode === 'document-package' || mode === 'document-host') {
    // Only run in an isolated disposable container. No worker login, stored
    // document or production signature directory is used for this engine check.
    const { spawnSync } = await import('node:child_process');
    const { createHash, randomBytes } = await import('node:crypto');
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const worker = await import('./dist/document-worker/scripts/document-worker.mjs');
    if (process.getuid() !== 1000 || process.platform !== 'linux' || process.arch !== 'x64'
      || process.env.DATABASE_URL || typeof worker.startDocumentWorker !== 'function'
      || typeof worker.documentQueueForRecovery !== 'function') throw new Error();
    if (mode === 'document-host') {
      const isolation = spawnSync('/usr/local/libexec/jambo-document-sandbox', ['--check'], { encoding: 'utf8', timeout: 15000 });
      if (isolation.status !== 0 || isolation.stdout !== 'document-sandbox-linux ready\n') {
        console.error('JAMBO_SCANNER_ISOLATION_FAILED');
        throw new Error();
      }
    }
    const dir = await mkdtemp('/tmp/jambo-engine-');
    try {
      const marked = randomBytes(2048);
      await writeFile(dir + '/probe.hsb', createHash('sha256').update(marked).digest('hex') + ':' + marked.length + ':JamboProbe\n');
      for (const [name, bytes, status] of [['clean', randomBytes(2048), 0], ['marked', marked, 1]]) {
        await writeFile(dir + '/' + name, bytes);
        const result = spawnSync('/usr/local/bin/clamscan', ['--no-summary', '--cvdcertsdir=/usr/local/etc/certs', '-d', 'probe.hsb', name],
          { cwd: dir, encoding: 'utf8', timeout: 10000 });
        if (result.status !== status || (status ? !/JamboProbe.* FOUND/.test(result.stdout) : !/ OK/.test(result.stdout))) throw new Error();
      }
      console.log('Scanner engine passed clean and marked samples offline.');
    } finally { await rm(dir, { recursive: true, force: true }); }
  } else if (mode === 'document-queue-empty') {
    const { documentQueueForRecovery } = await import('./dist/document-worker/scripts/document-worker.mjs');
    const { requireEmptyDocumentQueue } = await import('@jambo-finance/worker');
    await requireEmptyDocumentQueue(documentQueueForRecovery(process.env), 'case-document-processing-hosted');
  } else if (mode === 'document-ready') {
    const socket = process.env.JAMBO_DOCUMENT_WAKE_SOCKET_PATH;
    const worker = process.env.JAMBO_INTAKE_DOCUMENT_WORKER_DEPLOYMENT;
    const web = process.env.JAMBO_INTAKE_DOCUMENT_DEPLOYMENT;
    if (socket !== '/run/jambo-finance-document/worker.sock'
      || (web === undefined) === (worker === undefined) || !(web ?? worker)?.trim()) throw new Error();
    // Web ships the standalone wake reader. The scanner has the full package.
    const { readMailWorkerSnapshot } = worker === undefined
      ? await import('./mail-wake/wake.js') : await import('@jambo-finance/mail/wake');
    const { phase, observedAt, queuedCount } = await readMailWorkerSnapshot(socket);
    // A parked, healthy document worker observes the queue at least every two minutes.
    const age = Date.now() - Date.parse(observedAt);
    if ((phase !== 'idle' && phase !== 'draining') || !Number.isSafeInteger(queuedCount) || queuedCount < 0
      || !(age >= -5000 && age < 180_000)) process.exitCode = 1;
  } else if (mode === 'case-notice-reader-config') {
    const { readWorkerSettings } = await import('./dist/settings.js');
    const settings = readWorkerSettings(process.env);
    settings.deliveryKey.fill(0);
    const { createCaseNoticeReader } = await import('./dist/case-notice-reader.js');
    if (settings.caseNoticeReaderSocketPath !== '/run/jambo-finance-case-notice/reader.sock'
      || settings.invalidPushConfiguration || typeof createCaseNoticeReader !== 'function') throw new Error();
  } else if (mode === 'case-mailbox-config' || mode === 'case-reference-config' || mode === 'case-reference-readiness') {
    // Validate the ordinary worker settings without starting its service.
    // Only Staff enablement and socket observation are irrelevant to this mode.
    const { readWorkerSettings } = await import('./dist/settings.js');
    const settings = readWorkerSettings(process.env);
    settings.deliveryKey.fill(0);
    if (settings.invalidPushConfiguration) throw new Error();
    if (mode === 'case-mailbox-config') {
      // Requiring the reviewed export rejects an older image that ignores the key.
      const { readCaseLarkImapPassword } = await import('@jambo-finance/case-mailbox/lark');
      if (typeof readCaseLarkImapPassword !== 'function' || readCaseLarkImapPassword(process.env) === undefined) throw new Error();
    } else {
      const configured = Object.keys(process.env).some(key => /^(ZEPTOMAIL_REFERENCE_(CLIENT_ID|CLIENT_SECRET|REFRESH_TOKEN|MAIL_AGENT_KEY)|CASE_EMAIL_REFERENCE_(CAPTURE_ENABLED|DATABASE_URL|CAPTURE_SINCE))$/.test(key));
      const { readZeptoMailReferenceSettings } = await import('./dist/zeptomail-reference.js');
      if (!configured || !Object.hasOwn(settings, 'referenceCapture') || typeof readZeptoMailReferenceSettings !== 'function') throw new Error();
      readZeptoMailReferenceSettings(process.env);
      if (mode === 'case-reference-readiness') {
        if (!settings.referenceCapture) throw new Error();
        const { checkCaseProviderReferenceReadiness } = await import('./dist/case-outbound-reference.js');
        if (typeof checkCaseProviderReferenceReadiness !== 'function') throw new Error();
        if (await checkCaseProviderReferenceReadiness(settings, AbortSignal.timeout(10_000)) !== undefined) throw new Error();
      }
    }
  } else {
    // Preserve the existing modes' dependency and health checks. Only the new
    // credential capability is independent of wake/socket support.
    const { readMailWorkerSnapshot } = await import('./mail-wake/wake.js');
    if (mode) {
      // The socket records an observation only after the enabled drain verifies
      // both queues. Configuration-only modes never read that socket.
      const { readWorkerSettings } = await import('./dist/settings.js');
      const settings = readWorkerSettings(process.env);
      settings.deliveryKey.fill(0);
      if (!settings.staffNotices || settings.invalidPushConfiguration) throw new Error();
    }
    if (mode === 'case-alert-config') {
      const { renderCaseSupportQueueNotice } = await import('@jambo-finance/mail/render');
      if (typeof renderCaseSupportQueueNotice !== 'function') throw new Error();
    }
    if (mode !== 'staff-config' && mode !== 'case-alert-config') {
      const { phase, observedAt } = await readMailWorkerSnapshot(process.env.MAIL_WAKE_SOCKET_PATH ?? '');
      if (!observedAt || (phase !== 'idle' && phase !== 'draining')) process.exitCode = 1;
    }
  }
} catch {
  process.exitCode = 1;
}

// These commands run in a fresh copy of the exact image. No service settings,
// data or installation permissions are required. Only the owner installs a result.
async function scannerUpdate(mode) {
  const { readFile, readdir } = await import('node:fs/promises');
  const refresh = mode === 'document-refresh';
  if (process.platform !== 'linux' || process.arch !== 'x64' || process.getuid() !== 1000
    || Object.keys(process.env).some(key => !/^(?:PATH|PWD|HOME|HOSTNAME|NODE_VERSION|YARN_VERSION|NODE_ENV|LANG|LC_ALL|TERM|SHLVL|_)$/.test(key))
    || (await readdir('/sys/class/net')).join() !== 'lo') throw new Error();
  const status = await readFile('/proc/self/status', 'utf8');
  if (!/^NoNewPrivs:\s+1$/m.test(status) || !/^CapEff:\s+0+$/m.test(status)) throw new Error();
  const source = refresh ? '/run/jambo-scanner-check/signatures'
    : mode === 'document-smoke' ? '/run/jambo-scanner-check' : null;
  const mounts = new Map();
  for (const row of (await readFile('/proc/self/mountinfo', 'utf8')).trim().split('\n')) {
    const [, , , , path, options] = row.split(' ');
    if (path !== '/' && path !== '/tmp' && path !== source
      && !/^\/(?:dev|proc|sys)(?:\/|$)|^\/etc\/(?:hosts|hostname|resolv\.conf)$/.test(path)) throw new Error();
    mounts.set(path, options.split(','));
  }
  if (!mounts.get('/')?.includes('ro') || !mounts.get('/tmp')?.includes('noexec')
    || source && !mounts.get(source)?.includes('ro')) throw new Error();

  let size = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 96 * 1024) throw new Error();
    chunks.push(chunk);
  }
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (mode === 'document-smoke') {
    const { profileSha256, cleanFictionalPdf, blockedFictionalPdf } = request;
    if (Object.keys(request).length !== 3 || typeof profileSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(profileSha256)
      || ![cleanFictionalPdf, blockedFictionalPdf].every(value => typeof value === 'string'
        && value.startsWith('JVBERi0') && Buffer.from(value, 'base64').toString('base64') === value)) throw new Error();
    await runPackagedDocumentScannerSmoke(profileSha256, cleanFictionalPdf, blockedFictionalPdf);
    return;
  }
  const { registryDigest, imageId, inventorySha256, inventoryBase64, previous } = request;
  if (Object.keys(request).length !== (refresh ? 5 : 2) || imageId === registryDigest
    || ![registryDigest, imageId].every(id => typeof id === 'string' && /^sha256:[0-9a-f]{64}$/.test(id))) throw new Error();
  if (!refresh) {
    const inventory = JSON.stringify(await scannerInventory(registryDigest, imageId));
    if (Buffer.byteLength(inventory) > 65_536) throw new Error();
    process.stdout.write(inventory);
    return;
  }
  if (typeof inventoryBase64 !== 'string' || typeof inventorySha256 !== 'string'
    || !/^[0-9a-f]{64}$/.test(inventorySha256) || previous === undefined) throw new Error();
  const inventory = Buffer.from(inventoryBase64, 'base64');
  if (inventory.toString('base64') !== inventoryBase64) throw new Error();
  const { prepareLinuxScannerRefresh } = await import('./dist/document-worker/src/server/tax-filing-cases/document-processor-node.js');
  const result = await prepareLinuxScannerRefresh({ registryDigest, imageId, inventory, inventorySha256, previous },
    AbortSignal.timeout(120_000));
  process.stdout.write(JSON.stringify(result));
}

async function scannerInventory(registryDigest, imageId) {
  const { execFileSync } = await import('node:child_process');
  const { createHash } = await import('node:crypto');
  const { constants, open, readdir, realpath } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  async function pin(path, executable = false) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const state = await handle.stat();
      if (!state.isFile() || state.uid !== 0 || (state.mode & 0o6022) !== 0 || executable && !(state.mode & 0o111)
        || state.size < 1 || state.size > 256 * 1024 * 1024 || await realpath(path) !== path) throw new Error();
      const hash = createHash('sha256');
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      return { path, sha256: hash.digest('hex') };
    } finally { await handle.close(); }
  }
  // Docker pins the package versions. The native document check runs all
  // five --version/-v commands inside the sandbox before accepting a profile.
  const tools = {};
  for (const [name, version] of Object.entries({ clamscan: '1.5.5', pdfinfo: '22.12.0',
    pdftoppm: '22.12.0', vips: '8.14.1', vipsheader: '8.14.1' })) {
    const path = (name === 'clamscan' ? '/usr/local/bin/' : '/usr/bin/') + name;
    tools[name] = { ...await pin(path, true), version };
  }
  const verifier = await pin('/usr/local/bin/sigtool', true);
  const launcher = await pin('/usr/local/libexec/jambo-document-sandbox', true);
  const loader = await pin(await realpath('/lib64/ld-linux-x86-64.so.2'), true);
  const certificateDirectory = '/usr/local/etc/certs';
  const certificate = await pin(certificateDirectory + '/clamav.crt');
  // Ask glibc for the actual transitive list, including ClamAV's dynamically
  // opened archive readers. No shell, caller paths or neighboring libraries.
  const libraries = new Set();
  const readers = ['/usr/local/lib/libclamunrar_iface.so.12', '/usr/local/lib/libclamunrar.so.12'];
  for (const file of readers) libraries.add(await realpath(file));
  for (const file of [...Object.values(tools).map(tool => tool.path), verifier.path, ...readers]) {
    const list = execFileSync(loader.path, ['--list', file], {
      env: { LANG: 'C', LC_ALL: 'C' }, encoding: 'utf8', timeout: 5000, maxBuffer: 128 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const line of list.trim().split('\n')) {
      if (/^\s*linux-vdso\.so\.1\s+\(0x[0-9a-f]+\)$/.test(line)) continue;
      const match = /^\s*(?:\S+\s+=>\s+)?(\/\S+)\s+\(0x[0-9a-f]+\)$/.exec(line);
      if (!match) throw new Error();
      const path = await realpath(match[1]);
      if (!/^\/usr\/(?:local\/lib|lib\/x86_64-linux-gnu)\//.test(path)) throw new Error();
      if (path !== loader.path) libraries.add(path);
    }
  }
  // The sandbox grants individual files, including font data used to
  // render a PDF with no embedded font. Never grant a directory tree.
  const files = ['/etc/ld.so.cache', '/etc/fonts/fonts.conf', '/etc/ssl/openssl.cnf'];
  for (const [directory, pattern] of [
    ['/usr/share/fonts/truetype/dejavu', /^DejaVu[A-Za-z-]+\.ttf$/],
    ['/var/cache/fontconfig', /^[0-9a-f]{32}-le64\.cache-8$/],
  ]) {
    for (const name of await readdir(directory)) if (pattern.test(name)) files.push(directory + '/' + name);
  }
  // Keep space in the native sandbox's 192 paths for the job, certificate,
  // six signed inputs and current document.
  if (!libraries.size || libraries.size > 128 || files.length > 64 || libraries.size + files.length + 11 > 192) throw new Error();
  const runtimeLibraries = [], runtimeFiles = [];
  for (const file of [...libraries].sort()) runtimeLibraries.push(await pin(file));
  for (const file of files.sort()) runtimeFiles.push(await pin(file));
  const profile = { schema: 1, scratchRoot: '/var/lib/jambo-finance-intake/processor-scratch', ...tools,
    runtimeLibraries, libraryDirectories: [...new Set(runtimeLibraries.map(file => dirname(file.path)))],
    executor: { ...launcher, policy: 'landlock-seccomp-v1', arch: 'x64', loader, runtimeFiles },
    certificateDirectory, certificateFiles: [{ name: 'clamav.crt', sha256: certificate.sha256 }] };
  return { registryDigest, imageId, profile, sigtoolSha256: verifier.sha256 };
}

async function runPackagedDocumentScannerSmoke(profileSha256, cleanFictionalPdf, blockedFictionalPdf) {
  const { default: assert } = await import('node:assert/strict');
  const { createHash, randomUUID } = await import('node:crypto');
  const { lstat, readFile, readdir } = await import('node:fs/promises');
  const { assertDocumentProcessorHost, createDocumentProcessor } = await import(
    '/app/dist/document-worker/src/server/tax-filing-cases/document-processor-node.js');
  assert.equal(process.platform, 'linux');
  assert.equal(process.arch, 'x64');
  assert.equal(process.getuid(), 1000);
  const hash = value => createHash('sha256').update(value).digest('hex');
  const profilePath = '/run/jambo-scanner-check/profile.json';
  const state = await lstat(profilePath);
  assert.ok(state.isFile() && state.nlink === 1 && [0, 1000].includes(state.uid)
    && (state.mode & 0o022) === 0 && state.size > 0 && state.size <= 65_536);
  const bytes = await readFile(profilePath);
  assert.equal(hash(bytes) === profileSha256, true, 'The pinned tool profile does not match.');
  const profile = { ...JSON.parse(bytes), scratchRoot: '/tmp/jambo-document-smoke' };
  assert.equal(profile.executor?.path, '/usr/local/libexec/jambo-document-sandbox');
  assert.equal(profile.executor?.policy, 'landlock-seccomp-v1');
  assert.equal(profile.executor?.arch, 'x64');
  await assertDocumentProcessorHost(profile);
  let published = [];
  const processor = createDocumentProcessor(profile, { async publishDerivative(attemptId, page, data) {
    published.push(data);
    return { id: hash(`${attemptId}:${page}`), page, sha256: hash(data), sizeBytes: data.length, contentType: 'image/png' };
  } });
  function scan(data, contentType) {
    return processor.process({ bytes: data, sha256: hash(data), sizeBytes: data.length, contentType },
      randomUUID(), new AbortController().signal, 120_000);
  }
  const clean = await scan(Buffer.from(cleanFictionalPdf, 'base64'), 'application/pdf');
  assert.ok(clean.outcome === 'safe' && published.length === 1, `Clean PDF check failed: ${clean.reason}`);
  assert.equal(clean.provenance.renderer.name, 'poppler-pdftoppm');
  assert.equal(clean.provenance.scanner.signatureReceiptSha256, profile.signatures.receiptSha256);
  const [preview] = published;
  published = [];
  const image = await scan(preview, 'image/png');
  assert.ok(image.outcome === 'safe' && published.length === 1, `Clean image check failed: ${image.reason}`);
  assert.equal(image.provenance.renderer.name, 'libvips');
  const blocked = await scan(Buffer.from(blockedFictionalPdf, 'base64'), 'application/pdf');
  assert.ok(blocked.outcome === 'blocked' && blocked.reason === 'malware', `Antivirus test file was not blocked: ${blocked.reason}`);
  assert.deepEqual(blocked.derivativeManifest, []);
  assert.equal(published.length, 1);
  assert.deepEqual(await readdir(profile.scratchRoot), []);
  console.log(JSON.stringify({ host: 'linux/x64', sandbox: 'ready', cleanPdf: true, cleanPng: true, antivirusTestBlocked: true }));
}
