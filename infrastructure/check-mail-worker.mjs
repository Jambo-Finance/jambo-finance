try {
  const [mode, ...extra] = process.argv.slice(2);
  if (extra.length || (mode !== undefined && !['staff-config', 'staff-ready', 'case-alert-config', 'case-mailbox-config',
    'case-reference-config', 'case-reference-readiness', 'case-notice-reader-config', 'document-ready',
    'document-queue-empty'].includes(mode))) throw new Error();
  if (mode === 'document-queue-empty') {
    const { documentQueueForRecovery } = await import('./dist/document-worker/scripts/document-worker.mjs');
    const { requireEmptyDocumentQueue } = await import('@jambo-finance/worker');
    await requireEmptyDocumentQueue(documentQueueForRecovery(process.env));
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
