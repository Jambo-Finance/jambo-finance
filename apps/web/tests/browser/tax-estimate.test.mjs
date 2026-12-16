import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { readFileSync, existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import process from 'node:process';
import console from 'node:console';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import {
  amountFields, profileFields, profileOptions, createEstimateInputs, reviewEstimateInputs,
  isDollarInput, canCollectEstimateAmounts, changeEstimateProfile, parseDollarInput,
} from '../../src/features/public-tax-estimate/input-state.ts';
import { calculatePrivateEstimate, requiredScopeFacts } from '../../src/features/public-tax-estimate/calculation.ts';
import { estimateExamples2026 } from '../tax-practice.test.mjs';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const app = fileURLToPath(new URL('../../', import.meta.url));
const sourceRoot = path.join(app, 'src');
const catalogs = Object.fromEntries(['en', 'sw'].map(locale => [
  locale, JSON.parse(readFileSync(path.join(app, 'message-catalogs/public-tax-estimate', locale + '.json'), 'utf8')),
]));
const complete = (overrides = {}) => ({
  ...createEstimateInputs(),
  filingStatus: 'single', residence: 'california', income: 'oneW2',
  standardDeduction: 'yes', dependents: 'no',
  wages: '60000', federalWithholding: '6023', californiaWithholding: '2573',
  ...overrides,
});

// Opt-in only: the ordinary suite does not launch a browser or a server.
async function runIntegratedMobileAudit() {
  const originUrl = new URL(process.env.JAMBO_ESTIMATE_AUDIT_ORIGIN);
  assert.ok(originUrl.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(originUrl.hostname)
    && originUrl.port && originUrl.pathname === '/' && !originUrl.search && !originUrl.hash
    && !originUrl.username && !originUrl.password, 'Supply an explicit loopback production origin.');
  const productionOrigin = originUrl.origin;
  const functionalUrl = new URL(process.env.JAMBO_ESTIMATE_AUDIT_FUNCTIONAL_ORIGIN ?? productionOrigin);
  assert.ok(functionalUrl.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(functionalUrl.hostname)
    && functionalUrl.port && functionalUrl.pathname === '/' && !functionalUrl.search && !functionalUrl.hash
    && !functionalUrl.username && !functionalUrl.password, 'Functional checks also require an explicit loopback origin.');
  const origin = functionalUrl.origin;
  const functionalMode = process.env.JAMBO_ESTIMATE_AUDIT_FUNCTIONAL_MODE ?? 'production';
  assert.ok(['development', 'production'].includes(functionalMode));
  const phase = process.env.JAMBO_ESTIMATE_AUDIT_PHASE ?? 'all';
  assert.ok(['all', 'functional', 'lighthouse', 'public-entry'].includes(phase));
  const repo = path.resolve(app, '../..');
  const output = path.resolve(process.env.JAMBO_ESTIMATE_AUDIT_OUTPUT ?? '');
  assert.ok(output.startsWith(path.join(repo, 'docs/output/.tmp') + path.sep), 'Keep raw audit output in docs/output/.tmp.');
  const toolRoot = process.env.JAMBO_ESTIMATE_LIGHTHOUSE_ROOT;
  assert.ok(toolRoot && existsSync(path.join(toolRoot, 'package.json')), 'Select the existing Lighthouse installation; do not install a package.');
  const buildDirectory = process.env.JAMBO_ESTIMATE_AUDIT_BUILD;
  assert.ok(buildDirectory && existsSync(path.join(buildDirectory, 'BUILD_ID')), 'Select the matching production build directory.');
  const sourcePaths = [
    ...['input-state.ts', 'input-panel.tsx', 'page.tsx', 'estimate.module.css', 'calculation.ts']
      .map(name => 'src/features/public-tax-estimate/' + name),
    ...['public-tax-estimate', 'general-support/guest'].flatMap(section => ['en', 'sw']
      .map(locale => `message-catalogs/${section}/${locale}.json`)),
  ];
  if (phase === 'public-entry') sourcePaths.push(
    'src/components/public/navigation-links.tsx', 'src/components/public/public.css', 'src/components/public/labels.ts',
    'message-catalogs/en.json', 'message-catalogs/sw.json',
    'src/features/public-tax-estimate/estimate-preview-callout.tsx',
    'src/features/public-tax-estimate/estimate-preview-callout.module.css',
    'src/features/about/page.tsx', 'src/features/help/page.tsx',
    'src/app/[locale]/(public)/_components/continuation/continuation.tsx', 'src/app/[locale]/(public)/_components/landing-page.tsx',
    'src/app/[locale]/(public)/blog/page.tsx', 'src/app/[locale]/(public)/blog/[slug]/page.tsx',
  );
  const sourceHashes = () => Object.fromEntries(sourcePaths.map(filename => [filename,
    createHash('sha256').update(readFileSync(path.join(app, filename))).digest('hex')]));
  const toolRequire = createRequire(path.join(toolRoot, 'package.json'));
  const { default: lighthouse } = await import(pathToFileURL(path.join(toolRoot, 'core/index.js')).href);
  const { throttling, userAgents } = await import(pathToFileURL(path.join(toolRoot, 'core/config/constants.js')).href);
  const { launch } = await import(pathToFileURL(toolRequire.resolve('chrome-launcher')).href);
  const { connect } = toolRequire('puppeteer-core');
  await mkdir(output, { recursive: true });
  const samples = 20;
  const profiles = ['sw', 'en'].flatMap(locale => ['light', 'dark'].map(theme => ({ locale, theme })));
  const report = {
    startedAt: new Date().toISOString(), phase, productionOrigin, functionalOrigin: origin, functionalMode,
    buildId: readFileSync(path.join(buildDirectory, 'BUILD_ID'), 'utf8').trim(), sourceHashes: sourceHashes(),
    conditions: { viewport: [390, 844], deviceScaleFactor: 1.75, touch: true,
      warm: 'Fresh signed-out Chrome profile per locale/theme; warmed browser cache, 4x CPU and browser-applied Slow4G. Known fictional answers; typing/setup excluded from action clocks.',
      lighthouse: 'Three fresh-profile samples per locale/theme; standard simulated mobile throttling on HTTP/1.1 loopback. Normal motion and actual saved theme. No Cloudflare, live-site or physical-device claim.',
      navigationOnly: 'Support and native sign-in entry only; no email, password, code, ticket or account submission.' },
    rows: [], coldEntries: [], warmupEntries: [], layoutChecks: [], functional: [], lighthouse: [], failures: [],
  };
  const summary = rows => {
    const groups = Map.groupBy(rows, row => `${row.locale}:${row.theme}:${row.flow}`);
    return [...groups.values()].map(group => {
      const times = group.filter(row => !row.error).map(row => row.ms).sort((a, b) => a - b);
      const percentile = fraction => times[Math.ceil(times.length * fraction) - 1] ?? null;
      return { locale: group[0].locale, theme: group[0].theme, flow: group[0].flow,
        attempts: group.length, failures: group.filter(row => row.error).length,
        medianMs: percentile(.5), p95Ms: percentile(.95), maxMs: times.at(-1) ?? null };
    });
  };
  const save = async () => {
    report.warmTimings = summary(report.rows);
    await writeFile(path.join(output, 'results.json'), JSON.stringify(report, null, 2) + '\n');
  };
  async function withChrome(profile, work, selectedOrigin = origin) {
    const userDataDir = await mkdtemp(path.join(output, 'chrome-'));
    let chrome, browser;
    try {
      chrome = await launch({ chromePath: process.env.CHROME_PATH,
        chromeFlags: ['--headless=new', '--disable-extensions', '--disable-background-networking'],
        userDataDir, logLevel: 'silent', handleSIGINT: false });
      browser = await connect({ browserURL: `http://127.0.0.1:${chrome.port}`, defaultViewport: null });
      const page = (await browser.pages())[0];
      await page.evaluateOnNewDocument((expectedOrigin, theme) => {
        if (globalThis.self === globalThis.top && globalThis.location.origin === expectedOrigin) {
          globalThis.localStorage.setItem('jambo-finance-theme', theme);
        }
      }, selectedOrigin, profile.theme);
      report.browser = await browser.version();
      try {
        return await work(page, chrome);
      } catch (error) {
        report.lastPage = await page.evaluate(() => ({ path: globalThis.location.pathname,
          heading: globalThis.document.querySelector('main h1')?.textContent,
          status: globalThis.document.querySelector('#estimate-status-heading')?.textContent,
          focused: globalThis.document.activeElement?.id,
          readyState: globalThis.document.readyState }));
        await page.screenshot({ path: path.join(output, `${profile.locale}-${profile.theme}-failure.png`), fullPage: true });
        throw error;
      }
    } finally {
      try {
        if (browser) await browser.disconnect();
      } finally {
        if (chrome) await chrome.kill();
        await rm(userDataDir, { recursive: true, force: true });
      }
    }
  }
  async function ready(page, selector, timeout = 15000) {
    await page.waitForFunction(selector => {
      const node = globalThis.document.querySelector(selector);
      return globalThis.document.visibilityState === 'visible' && node && !node.disabled
        && node.getClientRects().length && !node.closest('[hidden],[inert]');
    }, { polling: 'raf', timeout }, selector);
  }
  async function click(page, selector) {
    await ready(page, selector);
    await page.$eval(selector, node => node.scrollIntoView({ block: 'center' }));
    await page.tap(selector);
  }
  async function select(page, field, value) {
    const selector = '#estimate-' + field;
    await ready(page, selector);
    await page.select(selector, value);
    await page.waitForFunction(({ selector, value }) => globalThis.document.querySelector(selector)?.value === value,
      { polling: 'raf', timeout: 5000 }, { selector, value });
  }
  async function fill(page, inputs = complete()) {
    for (const [field, value] of Object.entries(inputs)) {
      if (profileFields.includes(field)) await select(page, field, value);
      else {
        const selector = '#estimate-' + field;
        await ready(page, selector); await page.focus(selector);
        await page.$eval(selector, node => node.select());
        await page.type(selector, value);
      }
    }
  }
  async function status(page, heading) {
    await page.waitForFunction(heading => globalThis.document.querySelector('#estimate-status-heading')?.textContent === heading
      && globalThis.document.activeElement?.id === 'estimate-status-heading', { polling: 'raf', timeout: 15000 }, heading);
  }
  async function measure(profile, flow, action, check) {
    const started = performance.now();
    try {
      await action(); await check();
      report.rows.push({ ...profile, flow, ms: performance.now() - started });
      const completed = report.rows.filter(row => row.locale === profile.locale && row.theme === profile.theme && row.flow === flow).length;
      if (completed === samples) { await save(); console.log(`Warm checks: ${profile.locale} ${profile.theme} ${flow} ${completed}`); }
    } catch (error) {
      report.rows.push({ ...profile, flow, ms: performance.now() - started, error: String(error) });
      throw error;
    }
  }
  async function checkPublicEntry(profile, page) {
    const { locale, theme } = profile;
    const base = `${productionOrigin}/${locale}`;
    const routes = { home: '', about: '/about', help: '/help', blog: '/blog', article: '/blog/tax-records' };
    const nav = `.public-page-links a[href="/${locale}/tax-estimate"]`;
    const menuTrigger = '.public-menu-toggle';
    const menuLink = `.public-menu-links a[href="/${locale}/tax-estimate"]`;
    const destination = `${base}/tax-estimate`;
    const cli = await page.createCDPSession();
    await cli.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    const go = async url => {
      const response = await page.goto(url, { waitUntil: 'load' });
      assert.ok([200, 304].includes(response?.status()), `Expected a rendered page at ${url}`);
      await page.evaluate(() => globalThis.document.fonts.ready.then(() => undefined));
    };
    const arrive = async () => {
      await page.waitForFunction(url => globalThis.location.href === url && globalThis.document.querySelector('#estimate-filingStatus'),
        { timeout: 10000 }, destination);
      assert.equal(await page.$eval(nav, link => link.getAttribute('aria-current')), 'page');
    };
    const fit = () => page.evaluate(() => {
      const root = globalThis.document.documentElement;
      const header = globalThis.document.querySelector('.public-header');
      const bounds = header.getBoundingClientRect();
      // The sticky header intentionally paints a full-width backdrop beyond its content box.
      const controls = [...header.querySelectorAll('.brand, .public-page-links > *, .public-navigation > *, .public-menu-toggle')]
        .filter(node => node.getClientRects().length).map(node => node.getBoundingClientRect());
      return { width: root.clientWidth, scrollWidth: root.scrollWidth,
        headerFits: controls.every(rect => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1),
        theme: root.dataset.theme, locale: root.lang };
    });
    async function repeat(flow, source, act, wait = arrive) {
      const attempts = samples + 1;
      await go(source);
      for (let i = 0; i < attempts; i++) {
        if (i === 0) { await act(); await wait(); }
        else await measure(profile, flow, act, wait);
        if (i + 1 < attempts) {
          await page.goBack({ waitUntil: 'domcontentloaded' });
          assert.equal(page.url(), source);
        }
      }
    }
    async function tapVisible(selector) {
      await page.waitForSelector(selector, { visible: true });
      await page.$eval(selector, node => node.scrollIntoView({ block: 'center' }));
      await page.tap(selector);
    }
    // Check the current desktop breakpoint, the end of its compact range, and a wide screen.
    for (const width of [1001, 1101, 1201, 1440]) {
      await page.setViewport({ width, height: 920 });
      for (const route of [routes.home, routes.about]) {
        await go(base + route);
        await page.waitForSelector(nav, { visible: true });
        const layout = await fit();
        report.layoutChecks.push({ ...profile, route, ...layout });
        assert.ok(layout.scrollWidth <= width + 1 && layout.headerFits,
          `Public desktop header fits ${locale} at ${width}px: ${JSON.stringify(layout)}`);
      }
    }
    await repeat('public-desktop-nav', base, async () => { await page.click(nav); });

    for (const width of [320, 390]) {
      await page.setViewport({ width, height: 844, deviceScaleFactor: 1.75, isMobile: true, hasTouch: true });
      for (const [placement, route] of Object.entries(routes)) {
        await go(base + route);
        const panel = `[data-estimate-preview="${placement}"]`;
        await page.waitForSelector(`${panel} a[href="/${locale}/tax-estimate"]`, { visible: true });
        const layout = await fit();
        report.layoutChecks.push({ ...profile, route, ...layout });
        assert.equal(layout.theme, theme);
        assert.ok(layout.locale.startsWith(locale));
        assert.ok(layout.scrollWidth <= width + 1 && layout.headerFits,
          `Public ${placement} fits ${locale} at ${width}px: ${JSON.stringify(layout)}`);
        if (width === 390) {
          const node = await page.$(panel);
          await node.screenshot({ path: path.join(output, `${locale}-${theme}-${placement}.png`) });
          await node.dispose();
        }
      }
    }
    await repeat('public-mobile-menu', base, async () => {
      await tapVisible(menuTrigger);
      await tapVisible(menuLink);
    });
    for (const [placement, route] of Object.entries(routes)) {
      await repeat(`${placement}-estimate-cta`, base + route, () =>
        tapVisible(`[data-estimate-preview="${placement}"] a[href="/${locale}/tax-estimate"]`));
    }
    await repeat('help-quote-cta', base + routes.help, () =>
      tapVisible(`[data-estimate-preview="help"] a[href="/${locale}/support"]`), () =>
      page.waitForFunction(url => globalThis.location.href === url && globalThis.document.querySelector('main h1'),
        { timeout: 10000 }, `${base}/support`));
    report.functional.push({ ...profile, desktopNavigation: true, mobileMenu: true, contextualLinks: Object.keys(routes),
      quoteDestination: '/support', visitorResults: 'disabled by existing outcome checks' });
    await save();
    console.log(`Public entry finished: ${locale} ${theme}`);
  }
  try {
    if (phase === 'public-entry') {
      report.conditions = { widths: [320, 390, 1001, 1101, 1201, 1440],
        warm: 'Production loopback, 4x CPU, no network throttling. One warmup per path; 20 timed navigations per locale/theme. The estimate clock ends when its first control is present.',
        navigationOnly: 'Support check ends at its page heading. Email verification, pricing and ticket submission are outside this check.' };
      for (const profile of profiles) await withChrome(profile, page => checkPublicEntry(profile, page), productionOrigin);
    }
    if (phase === 'all' || phase === 'functional') for (const profile of profiles) await withChrome(profile, async page => {
      const { locale, theme } = profile, labels = catalogs[locale];
      await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1.75, isMobile: true, hasTouch: true });
      await page.setUserAgent(userAgents.mobile);
      const cdp = await page.createCDPSession();
      await cdp.send('Network.enable');
      const slow4g = throttling.mobileSlow4G;
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: slow4g.cpuSlowdownMultiplier });
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: slow4g.requestLatencyMs,
        downloadThroughput: slow4g.downloadThroughputKbps * 1024 / 8, uploadThroughput: slow4g.uploadThroughputKbps * 1024 / 8 });
      const leaks = [], mutations = [], errors = [], readOnlyRequests = [], developmentRequests = [];
      page.on('pageerror', error => { errors.push(String(error)); report.browserErrors = [...errors]; });
      page.on('console', message => {
        if (message.type() === 'error') (report.consoleErrors ??= []).push({ text: message.text().slice(0, 1500),
          stack: message.stackTrace().slice(0, 10) });
      });
      const financial = new Set(['60000', '6023', '2573']);
      const containsAmount = value => {
        if (typeof value === 'number' || typeof value === 'string') {
          if (financial.has(String(value))) return true;
          if (typeof value === 'string') { try { return containsAmount(JSON.parse(value)); } catch { return false; } }
        }
        return value && typeof value === 'object' ? Object.entries(value).some(([key, entry]) =>
          amountFields.includes(key) && entry !== '' && entry != null || containsAmount(entry)) : false;
      };
      page.on('request', request => {
        const url = new URL(request.url());
        if ([...url.searchParams].some(([key, value]) => amountFields.includes(key) || containsAmount(value))
          || request.postData() && containsAmount(request.postData())) leaks.push(url.pathname);
        if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
          let body;
          try { body = JSON.parse(request.postData() ?? ''); } catch { /* Unknown bodies are not read-only. */ }
          const guestStatus = request.method() === 'POST' && url.origin === origin
            && url.pathname === '/api/general-support/guest' && body?.operation === 'status'
            && body.input && Object.keys(body.input).length === 0;
          const developmentFrames = functionalMode === 'development' && request.method() === 'POST'
            && url.origin === origin && url.pathname === '/__nextjs_original-stack-frames';
          (guestStatus ? readOnlyRequests : developmentFrames ? developmentRequests : mutations)
            .push({ method: request.method(), path: url.pathname });
        }
      });
      const estimateUrl = `${origin}/${locale}/tax-estimate`;
      const navigate = async () => {
        if (page.url() !== estimateUrl) {
          if (page.url().startsWith(origin + '/') && /\/(?:support|sign-in)(?:\?|$)/.test(page.url())) {
            await page.goBack({ waitUntil: 'load', timeout: 30000 });
          } else await page.goto(estimateUrl, { waitUntil: 'load', timeout: 60000 });
        }
        await ready(page, '#estimate-filingStatus');
        // The existing theme button appears after its mount effect. This is an
        // observable hydration condition, rather than an arbitrary sleep.
        await page.waitForSelector('header .public-theme-control button', { timeout: 15000 });
        await page.waitForFunction(theme => globalThis.document.documentElement.dataset.theme === theme
          && globalThis.document.fonts.status === 'loaded', { polling: 'raf', timeout: 15000 }, theme);
      };
      const actionSelector = text => page.evaluateHandle(text => [...globalThis.document.querySelectorAll('main button')]
        .find(node => node.textContent.trim() === text), text);
      async function action(text) {
        const handle = await actionSelector(text); const element = handle.asElement();
        assert.ok(element, 'The localized action exists.');
        await element.scrollIntoView(); await element.tap(); await handle.dispose();
      }
      const coldStarted = performance.now(); await navigate();
      report.coldEntries.push({ ...profile, ms: performance.now() - coldStarted, condition: 'Single fresh-profile development page entry, not a production or p95 claim' });
      await action(labels.actions.review); await status(page, labels.states.incomplete.heading);
      await page.keyboard.press('Tab'); await page.keyboard.press('Enter');
      assert.equal(await page.evaluate(() => globalThis.document.activeElement?.id), 'estimate-filingStatus');
      await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
      assert.equal(await page.$eval('#estimate-filingStatus', node => node.value), 'single');
      for (let attempt = 1; attempt <= samples; attempt++) {
        await action(labels.actions.clear);
        await measure(profile, 'review-incomplete', () => action(labels.actions.review),
          () => status(page, labels.states.incomplete.heading));
      }
      await fill(page);
      for (let attempt = 1; attempt <= samples; attempt++) {
        await page.focus('#estimate-wages');
        await measure(profile, 'review-inputs', () => action(labels.actions.review), () => status(page, labels.states.unavailable.heading));
      }
      const storageValues = () => page.evaluate(() => [globalThis.localStorage, globalThis.sessionStorage]
        .map(store => Object.fromEntries(Object.keys(store).map(key => [key, store.getItem(key)]))));
      assert.ok(!(await storageValues()).some(containsAmount), 'Estimate amounts stay out of browser storage.');
      const layout = await page.evaluate(() => {
        const root = globalThis.document.documentElement;
        const clipped = [...globalThis.document.querySelectorAll('main select')].flatMap(node => {
          const css = globalThis.getComputedStyle(node), canvas = globalThis.document.createElement('canvas');
          const context = canvas.getContext('2d'); context.font = css.font;
          const available = node.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
          return [...node.options].filter(option => context.measureText(option.textContent).width > available + 1)
            .map(option => ({ id: node.id, value: option.value, text: option.textContent, available }));
        });
        return { width: globalThis.innerWidth, scrollWidth: root.scrollWidth, theme: root.dataset.theme, language: root.lang, clipped };
      });
      await page.screenshot({ path: path.join(output, `${locale}-${theme}.png`), fullPage: true });
      report.layoutChecks.push({ ...profile, ...layout }); await save();
      assert.ok(layout.scrollWidth <= layout.width + 1, 'No horizontal overflow.');
      assert.deepEqual(layout.clipped, [], 'Selected options remain readable at phone width.');
      await select(page, 'income', 'unsure');
      await page.waitForFunction(() => !globalThis.document.querySelector('#estimate-wages'));
      await action(labels.actions.review); await status(page, labels.states.unsupported.heading);
      await select(page, 'income', 'oneW2');
      assert.deepEqual(await page.$$eval('main input', nodes => nodes.map(node => node.value)), ['', '', '']);
      await fill(page, complete({ wages: '60000.25' }));
      await action(labels.actions.review); await status(page, labels.states.invalid.heading);
      assert.equal(await page.$eval('#estimate-wages', node => node.getAttribute('aria-invalid')), 'true');
      await fill(page, complete({ federalWithholding: '0', californiaWithholding: '0' }));
      await action(labels.actions.review); await status(page, labels.states.unavailable.heading);
      assert.deepEqual(await page.$$eval('main input[aria-invalid="true"]', nodes => nodes.map(node => node.id)), []);
      const visibleHandle = async selector => {
        for (const handle of await page.$$(selector)) {
          if (await handle.isVisible()) return handle;
          await handle.dispose();
        }
        assert.fail('A visible public navigation control is required.');
      };
      const setTheme = async target => {
        await click(page, 'header .public-menu-toggle');
        await ready(page, '.public-menu-preferences .public-theme-control button');
        const handle = await visibleHandle('.public-menu-preferences .public-theme-control button');
        await handle.tap(); await handle.dispose();
        await page.waitForFunction(target => globalThis.document.documentElement.dataset.theme === target,
          { polling: 'raf', timeout: 15000 }, target);
        await page.keyboard.press('Escape');
        await page.waitForSelector('.public-menu-panel', { hidden: true, timeout: 15000 });
      };
      const setLocale = async target => {
        const trigger = await visibleHandle('header button[role="combobox"][data-placement="header"]');
        await trigger.tap(); await trigger.dispose();
        const option = `[role="option"][lang^="${target}"]`;
        await page.waitForSelector(option, { visible: true, timeout: 15000 });
        await page.tap(option);
        await page.waitForFunction(({ target, heading }) => globalThis.document.documentElement.lang.startsWith(target)
          && globalThis.location.pathname === `/${target}/tax-estimate`
          && globalThis.document.querySelector('main h1')?.textContent === heading,
        { polling: 'raf', timeout: 15000 }, { target, heading: catalogs[target].heading });
      };
      await page.evaluate(() => globalThis.scrollTo(0, 0));
      await setTheme(theme === 'light' ? 'dark' : 'light'); await setTheme(theme);
      for (let attempt = 1; attempt <= samples; attempt++) {
        await page.evaluate(() => globalThis.scrollTo(0, 0));
        const alternate = theme === 'light' ? 'dark' : 'light';
        await measure(profile, 'theme-switch', () => setTheme(alternate), async () => {
          assert.equal(await page.evaluate(() => globalThis.localStorage.getItem('jambo-finance-theme')), alternate);
        });
        await setTheme(theme);
      }
      await setLocale(locale === 'en' ? 'sw' : 'en'); await setLocale(locale);
      for (let attempt = 1; attempt <= samples; attempt++) {
        const alternate = locale === 'en' ? 'sw' : 'en';
        await measure(profile, 'language-switch', () => setLocale(alternate), async () => {
          assert.equal(await page.evaluate(() => globalThis.document.documentElement.dataset.theme), theme);
        });
        await setLocale(locale);
      }
      for (let attempt = 1; attempt <= samples; attempt++) {
        await fill(page);
        await measure(profile, 'clear-inputs', () => action(labels.actions.clear), async () => {
          await page.waitForFunction(() => !globalThis.document.querySelector('#estimate-status-heading')
            && globalThis.document.activeElement?.id === 'estimate-filingStatus'
            && [...globalThis.document.querySelectorAll('main select')].every(node => node.value === ''));
        });
      }
      for (const [flow, href, selector] of [
        ['quote-entry', `/${locale}/support`, 'form[name="general-support-guest-contact"] input[type="email"]'],
        ['sign-in-entry', `/${locale}/sign-in?next=%2Fdashboard`, 'main input[type="password"]'],
      ]) {
        await navigate(); await fill(page);
        assert.ok(!(await storageValues()).some(containsAmount));
        const warmupStarted = performance.now();
        await click(page, `main a[href="${href}"]`); await ready(page, selector, 60000);
        report.warmupEntries.push({ ...profile, flow, ms: performance.now() - warmupStarted }); await save();
        for (let attempt = 1; attempt <= samples; attempt++) {
          await navigate(); await fill(page);
          await measure(profile, flow, () => click(page, `main a[href="${href}"]`), async () => {
            await ready(page, selector);
            const arrived = new URL(page.url());
            assert.equal(arrived.origin, origin); assert.equal(arrived.pathname, href.split('?')[0]);
            if (flow === 'sign-in-entry') assert.equal(arrived.searchParams.get('next'), '/dashboard');
            const state = await page.evaluate(() => ({ theme: globalThis.document.documentElement.dataset.theme,
              locale: globalThis.document.documentElement.lang, width: globalThis.innerWidth,
              scrollWidth: globalThis.document.documentElement.scrollWidth }));
            assert.equal(state.theme, theme); assert.ok(state.locale.startsWith(locale));
            assert.ok(state.scrollWidth <= state.width + 1);
          });
          if (attempt === 1) await page.screenshot({ path: path.join(output, `${locale}-${theme}-${flow}.png`), fullPage: true });
        }
      }
      const storage = await storageValues();
      assert.ok(!storage.some(containsAmount)); assert.deepEqual(leaks, []); assert.deepEqual(mutations, []); assert.deepEqual(errors, []);
      report.functional.push({ ...profile, layout, financialValuesStayedPrivate: true, noMutations: true,
        readOnlyStatusRequests: readOnlyRequests.length,
        developmentDiagnosticRequests: developmentRequests.length,
        numericalVisitorResult: 'unavailable', enteredSupportOrSignInCredentials: false });
      await save(); console.log(`Mobile checks finished: ${locale} ${theme}`);
    });
    if (phase === 'all' || phase === 'lighthouse') for (let round = 1; round <= 3; round++) for (const profile of round === 2 ? [...profiles].reverse() : profiles) {
      await withChrome(profile, async (page, chrome) => {
        const result = await lighthouse(`${productionOrigin}/${profile.locale}/tax-estimate`, {
          port: chrome.port, logLevel: 'error', output: 'json',
          onlyCategories: ['performance', 'accessibility', 'best-practices', 'seo'],
          formFactor: 'mobile', throttlingMethod: 'simulate', disableStorageReset: true,
          screenEmulation: { mobile: true, width: 390, height: 844, deviceScaleFactor: 1.75, disabled: false },
        }, undefined, page);
        assert.ok(result && !result.lhr.runtimeError, 'A valid mobile Lighthouse report is required.');
        const { lhr } = result;
        const state = await page.evaluate(() => ({ theme: globalThis.document.documentElement.dataset.theme,
          locale: globalThis.document.documentElement.lang, width: globalThis.innerWidth }));
        assert.equal(state.theme, profile.theme); assert.ok(state.locale.startsWith(profile.locale));
        const raw = `${profile.locale}-${profile.theme}-${round}.lhr.json`;
        await writeFile(path.join(output, raw), JSON.stringify(lhr) + '\n');
        const row = { ...profile, round, raw, state, version: lhr.lighthouseVersion,
          scores: Object.fromEntries(Object.entries(lhr.categories).map(([name, value]) => [name, Math.round(value.score * 100)])),
          metrics: Object.fromEntries(['first-contentful-paint', 'largest-contentful-paint', 'total-blocking-time', 'cumulative-layout-shift']
            .map(id => [id, lhr.audits[id].numericValue])),
          failedAudits: Object.values(lhr.audits).filter(audit => audit.score !== null && audit.score < 1)
            .map(({ id, title }) => ({ id, title })) };
        report.lighthouse.push(row); await save();
        console.log(`Lighthouse: ${profile.locale} ${profile.theme} ${round} ${row.scores.performance}`);
      }, productionOrigin);
    }
    assert.deepEqual(sourceHashes(), report.sourceHashes, 'The estimate and quote wording stayed unchanged during the audit.');
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed'; report.failures.push(String(error)); throw error;
  } finally {
    report.finishedAt = new Date().toISOString(); await save();
  }
}

const fictionalExamples = estimateExamples2026.fixtures.map(example => ({
  id: example.id, wages: String(example.wages),
  residence: example.state === 'CA' ? 'california' : 'other',
  federalWithholding: String(example.federal.withholding),
  californiaWithholding: example.stateResult ? String(example.stateResult.withholding) : '',
}));
const agencyExpectation = value => ({
  kind: value.kind, amount: String(value.amount), tax: String(value.tax), withholding: String(value.withholding),
});
const checkedOutcomes = estimateExamples2026.fixtures.filter(example => example.state === 'CA').map(example => ({
  id: example.id, federal: agencyExpectation(example.federal), california: agencyExpectation(example.stateResult),
}));
const confirmedScope = Object.freeze(Object.fromEntries(requiredScopeFacts.map(fact => [fact, 'confirmed'])));
const privateInput = (overrides = {}) => ({
  taxYear: 2026, state: 'CA', scopeFacts: confirmedScope,
  amounts: { wages: '60000', federalWithholding: '6023', californiaWithholding: '2573' },
  ...overrides,
});

const calculateExample = input => calculatePrivateEstimate(input, estimateExamples2026);

// Use the existing public-suite transpilation pattern. The locale router and
// site chrome are stubbed; controls and the new page/input logic are real.
function createLoader({ seedInputs, reviewed = false } = {}) {
  const cache = new Map();
  function load(filename) {
    if (!path.extname(filename)) {
      filename = ['.tsx', '.ts', '.json'].map(ext => filename + ext).find(existsSync);
    }
    assert.ok(filename, 'A consumed module must exist');
    if (filename.endsWith('.css')) return { __esModule: true, default: new Proxy({}, { get: (_, key) => String(key) }) };
    if (filename.endsWith('.json')) return JSON.parse(readFileSync(filename, 'utf8'));
    if (cache.has(filename)) return cache.get(filename).exports;
    const loaded = { exports: {} }; cache.set(filename, loaded);
    const { outputText, diagnostics } = ts.transpileModule(readFileSync(filename, 'utf8'), {
      fileName: filename, reportDiagnostics: true,
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    });
    assert.equal(diagnostics?.length ?? 0, 0);
    const localRequire = name => {
      if (name === 'server-only') return {};
      if (name === 'react' && filename.endsWith('/public-tax-estimate/input-panel.tsx')) return {
        ...React,
        useState(initial) {
          let value = initial;
          if (seedInputs && typeof initial === 'function' && initial.name === 'createEstimateInputs') value = () => ({ ...seedInputs });
          else if (reviewed && initial === false) value = true;
          return React.useState(value);
        },
      };
      if (name === '@/localization/navigation') return { Link({ href, locale, prefetch: _prefetch, children, ...props }) {
        void _prefetch;
        return React.createElement('a', { ...props, href: '/' + locale + href }, children);
      } };
      if (name === '@/localization/routing') return { routing: { locales: ['en', 'sw'] } };
      if (name === 'next-intl') return { hasLocale: (locales, locale) => locales.includes(locale) };
      if (name === 'next/navigation') return { notFound() { throw new Error('NOT_FOUND'); } };
      if (filename.endsWith('/components/public/page-shell.tsx') && name === './header') return {
        PublicHeader: props => React.createElement('header', { 'data-page': props.currentPage }),
      };
      if (filename.endsWith('/components/public/page-shell.tsx') && name === './footer') return {
        PublicFooter: props => React.createElement('footer', { 'data-page': props.currentPage }),
      };
      if (filename.endsWith('/components/public/navigation-links.tsx') && name === './entry-context') return {
        DashboardNavigationLink: () => null,
      };
      if (name.startsWith('@/')) return load(path.join(sourceRoot, name.slice(2)));
      if (name.startsWith('.')) return load(path.resolve(path.dirname(filename), name));
      return require(name);
    };
    new Function('require', 'module', 'exports', outputText)(localRequire, loaded, loaded.exports);
    return loaded.exports;
  }
  return relative => load(path.join(sourceRoot, relative));
}

describe('Public tax estimate profile', () => {
  test('starts empty and never treats missing answers as zero', () => {
    const empty = createEstimateInputs();
    const result = reviewEstimateInputs(empty);
    assert.equal(result.kind, 'incomplete');
    assert.deepEqual(Object.keys(result.issues), [...profileFields]);
    assert.equal(canCollectEstimateAmounts(empty), false);
    assert.ok(Object.values(empty).every(value => value === ''));
  });

  test('offers a preparer for an outside or uncertain profile before asking for amounts', () => {
    for (const [field, value] of [
      ['filingStatus', 'joint'], ['filingStatus', 'other'], ['residence', 'other'],
      ['income', 'other'], ['standardDeduction', 'no'], ['dependents', 'yes'],
      ...profileFields.map(field => [field, 'unsure']),
    ]) {
      const inputs = { ...createEstimateInputs(), [field]: value };
      assert.deepEqual(reviewEstimateInputs(inputs), { kind: 'unsupported', issues: {} });
      assert.equal(canCollectEstimateAmounts(inputs), false);
    }
  });

  test('an unknown select value cannot pass the proposal check', () => {
    const inputs = complete({ filingStatus: 'invented-status' });
    assert.equal(reviewEstimateInputs(inputs).kind, 'incomplete');
    assert.equal(reviewEstimateInputs(inputs).issues.filingStatus, 'required');
    assert.equal(canCollectEstimateAmounts(inputs), false);
  });

  test('changing a profile clears all amounts without mutating the previous inputs', () => {
    const previous = complete();
    for (const field of profileFields) {
      const changed = changeEstimateProfile(previous, field, 'unsure');
      for (const amount of amountFields) assert.equal(changed[amount], '');
      assert.equal(previous.wages, '60000');
      assert.equal(previous.federalWithholding, '6023');
    }
  });
});

describe('Public tax estimate outcomes and privacy', () => {
  test('whole-dollar syntax accepts explicit zero and well-formed grouping', () => {
    for (const value of ['0', '0.0', '0.00', '60000', '60,000', '100,000.00', ' 60000 ']) assert.equal(isDollarInput(value), true, value);
    for (const value of ['', ' ', '-1', 'NaN', 'Infinity', '1e5', '$60,000', '60,00', '60000.25', '60000.000', '9'.repeat(25)]) assert.equal(isDollarInput(value), false, value);
  });

  test('missing withholding differs from a stated zero', () => {
    const missing = reviewEstimateInputs(complete({ federalWithholding: '' }));
    assert.equal(missing.kind, 'incomplete');
    assert.equal(missing.issues.federalWithholding, 'required');
    assert.deepEqual(reviewEstimateInputs(complete({ federalWithholding: '0', californiaWithholding: '0.00' })),
      { kind: 'unavailable', issues: {} });
  });

  test('a malformed or fractional amount stays invalid', () => {
    for (const field of amountFields) {
      const result = reviewEstimateInputs(complete({ [field]: '60000.25' }));
      assert.equal(result.kind, 'invalid');
      assert.equal(result.issues[field], 'amount');
    }
  });

  test('the proposed wage-band endpoints never enable a result', () => {
    for (const wages of ['60000', '60,000.00', '100000']) assert.equal(reviewEstimateInputs(complete({ wages })).kind, 'unavailable');
    for (const wages of ['0', '59999', '100001', '999999999999999999999999']) assert.equal(reviewEstimateInputs(complete({ wages })).kind, 'unsupported');
  });

  test('review status does not contain input amounts or tax results', () => {
    const result = reviewEstimateInputs(complete({ wages: '65000', federalWithholding: '1234', californiaWithholding: '567' }));
    assert.deepEqual(result, { kind: 'unavailable', issues: {} });
    for (const value of ['65000', '1234', '567']) assert.ok(!JSON.stringify(result).includes(value));
  });
});

describe('Public tax estimate Tax Practice examples', () => {
  test('fictional examples stay private and never turn into a public tax result', () => {
    // Input-only subset of Tax Practice's December 6 examples. No tax table,
    // expected tax result or ignored docs dependency is shipped with this test.
    for (const example of fictionalExamples) {
      const { id, ...values } = example;
      const result = reviewEstimateInputs(complete(values));
      assert.equal(result.kind, values.residence === 'california' ? 'unavailable' : 'unsupported', id);
      assert.deepEqual(result.issues, {}, id);
    }
  });
});

describe('Public tax estimate private calculation', () => {
  test('matches the six checked California outcomes without netting the agencies', () => {
    for (const expected of checkedOutcomes) {
      const example = fictionalExamples.find(value => value.id === expected.id);
      const result = calculateExample(privateInput({ amounts: {
        wages: example.wages, federalWithholding: example.federalWithholding,
        californiaWithholding: example.californiaWithholding,
      } }));
      assert.deepEqual(result, {
        kind: 'calculated', taxYear: 2026,
        basis: 'income-tax-balance-before-additions-and-fees',
        federal: expected.federal, california: expected.california,
      }, expected.id);
    }
  });

  test('requires each controlled eligibility fact rather than assuming an unanswered fact', () => {
    for (const fact of requiredScopeFacts) {
      for (const value of ['unknown', undefined, 'not-a-fact']) {
        const scopeFacts = { ...confirmedScope, [fact]: value };
        assert.deepEqual(calculateExample(privateInput({ scopeFacts })), { kind: 'incomplete' }, fact);
      }
      assert.deepEqual(calculateExample(privateInput({ scopeFacts: { ...confirmedScope, [fact]: 'outside' } })),
        { kind: 'unsupported' }, fact);
    }
  });

  test('does not widen year, state or wage scope for the Texas rehearsal', () => {
    for (const overrides of [{ taxYear: 2025 }, { taxYear: 2027 }, { state: 'TX' }, { state: 'NY' }]) {
      assert.deepEqual(calculateExample(privateInput(overrides)), { kind: 'unsupported' });
    }
    for (const wages of ['30000', '59999', '100001']) {
      assert.deepEqual(calculateExample(privateInput({ amounts: { ...privateInput().amounts, wages } })), { kind: 'unsupported' });
    }
  });

  test('distinguishes missing, invalid, fractional and explicit zero amounts', () => {
    for (const field of amountFields) {
      for (const value of ['', ' ']) assert.deepEqual(calculateExample(privateInput({
        amounts: { ...privateInput().amounts, [field]: value },
      })), { kind: 'incomplete' });
      for (const value of ['-1', 'NaN', 'Infinity', '1e3']) assert.deepEqual(calculateExample(privateInput({
        amounts: { ...privateInput().amounts, [field]: value },
      })), { kind: 'invalid' });
      assert.deepEqual(calculateExample(privateInput({ amounts: { ...privateInput().amounts, [field]: '6023.25' } })),
        { kind: 'unsupported' });
    }
    const result = calculateExample(privateInput({
      amounts: { wages: '60,000.00', federalWithholding: '0', californiaWithholding: '0.00' },
    }));
    assert.equal(result.kind, 'calculated');
    assert.deepEqual(result.federal, { kind: 'amount-due', amount: '5023', tax: '5023', withholding: '0' });
    assert.deepEqual(result.california, { kind: 'amount-due', amount: '1573', tax: '1573', withholding: '0' });
  });

  test('uses each agency table endpoint and the California personal credit', () => {
    for (const boundary of estimateExamples2026.federalTaxBoundaries) {
      if (boundary.wages < 60000 || boundary.wages > 100000) continue;
      const result = calculateExample(privateInput({ amounts: { ...privateInput().amounts, wages: String(boundary.wages) } }));
      assert.equal(result.kind, 'calculated', String(boundary.wages));
      assert.equal(result.federal.tax, String(boundary.tax), String(boundary.wages));
    }
    for (const boundary of estimateExamples2026.californiaTaxBoundaries) {
      const result = calculateExample(privateInput({ amounts: { ...privateInput().amounts, wages: String(boundary.wages) } }));
      assert.equal(result.kind, 'calculated', String(boundary.wages));
      assert.equal(result.california.tax, String(boundary.tax), String(boundary.wages));
    }
  });

  test('returns unavailable for missing checked rows instead of interpolating', () => {
    for (const wages of ['65000', '90000']) {
      assert.deepEqual(calculateExample(privateInput({ amounts: { ...privateInput().amounts, wages } })), { kind: 'unavailable' });
    }
    assert.deepEqual(calculatePrivateEstimate(privateInput(), { ...estimateExamples2026, ruleYear: 2025 }), { kind: 'unavailable' });
    for (const table of ['federalTableRows', 'californiaTableRows']) {
      assert.deepEqual(calculatePrivateEstimate(privateInput(), { ...estimateExamples2026, [table]: [] }), { kind: 'unavailable' });
      assert.deepEqual(calculatePrivateEstimate(privateInput(), {
        ...estimateExamples2026, [table]: [...estimateExamples2026[table], ...estimateExamples2026[table]],
      }), { kind: 'unavailable' });
    }
  });

  test('keeps large withholding exact above the JavaScript safe integer range', () => {
    const input = '9007199254740993';
    assert.deepEqual(parseDollarInput(input), { kind: 'whole', value: BigInt(input) });
    const result = calculateExample(privateInput({
      amounts: { wages: '60000', federalWithholding: input, californiaWithholding: input },
    }));
    assert.equal(result.kind, 'calculated');
    assert.equal(result.federal.amount, '9007199254735970');
    assert.equal(result.california.amount, '9007199254739420');
  });

});

describe('Public tax estimate quote and phone entry', () => {
  test('integrated mobile entry, private inputs and Lighthouse', {
    skip: !process.env.JAMBO_ESTIMATE_AUDIT_ORIGIN,
    timeout: 30 * 60 * 1000,
  }, runIntegratedMobileAudit);

  test('both languages cover every question, option, state and amount label', () => {
    function keys(value, prefix = '') {
      return Object.entries(value).flatMap(([key, child]) => typeof child === 'string' ? [prefix + '/' + key] : keys(child, prefix + '/' + key)).sort();
    }
    assert.deepEqual(keys(catalogs.en), keys(catalogs.sw));
    for (const messages of Object.values(catalogs)) {
      for (const field of profileFields) for (const option of profileOptions[field]) assert.ok(messages.profile[field].options[option]);
      for (const field of amountFields) { assert.ok(messages.amounts[field]); assert.ok(messages.amountHints[field]); }
      assert.ok(messages.incomeHint);
      for (const kind of ['incomplete', 'invalid', 'unsupported', 'unavailable']) assert.ok(messages.states[kind].description);
    }
  });

  test('rendered links carry only the fixed destination, never the seeded amounts', () => {
    for (const locale of ['en', 'sw']) {
      const load = createLoader({ seedInputs: complete({ wages: '65000', federalWithholding: '1234', californiaWithholding: '567' }), reviewed: true });
      const { PublicTaxEstimatePage } = load('features/public-tax-estimate/page.tsx');
      const html = renderToStaticMarkup(React.createElement(PublicTaxEstimatePage, { locale }));
      assert.match(html, /data-page="tax-estimate"/);
      assert.ok(!/<form(?:\s|>)/i.test(html), 'No default form submission before hydration');
      assert.ok(!/<(?:input|select)[^>]*\sname=/i.test(html), 'Inputs have no serializable form names');
      assert.match(html, /value="65000"/);
      assert.ok(html.includes(catalogs[locale].states.unavailable.heading));
      assert.match(html, /id="estimate-income"[^>]*aria-describedby="estimate-income-hint"/);
      for (const field of amountFields) assert.ok(html.includes(catalogs[locale].amountHints[field]));

      const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map(match => match[1].replaceAll('&amp;', '&'));
      assert.ok(hrefs.includes('/' + locale + '/support'));
      assert.ok(hrefs.includes('/' + locale + '/sign-in?next=%2Fdashboard'));
      for (const href of hrefs) for (const value of ['65000', '1234', '567']) assert.ok(!href.includes(value));
      assert.equal((html.match(/type="button"/g) ?? []).length, 2);
    }
  });

  test('public navigation and contextual actions separate the estimate from the quote', () => {
    const load = createLoader();
    const { PublicNavigationLinks } = load('components/public/navigation-links.tsx');
    const { getPublicLabels } = load('components/public/labels.ts');
    const { EstimatePreviewCallout } = load('features/public-tax-estimate/estimate-preview-callout.tsx');
    for (const locale of ['en', 'sw']) {
      const labels = getPublicLabels(locale).header;
      for (const icons of [false, true]) {
        const nav = renderToStaticMarkup(React.createElement(PublicNavigationLinks, {
          labels, currentLocale: locale, currentPage: 'tax-estimate', icons,
        }));
        assert.match(nav, new RegExp(`href="/${locale}/tax-estimate"[^>]*aria-current="page"|aria-current="page"[^>]*href="/${locale}/tax-estimate"`));
        assert.ok(nav.includes(labels.estimatePreview));
      }
      for (const placement of ['home', 'about', 'help', 'blog', 'article']) {
        const html = renderToStaticMarkup(React.createElement(EstimatePreviewCallout, { locale, placement }));
        const { entry, intro } = catalogs[locale];
        const descriptionId = `estimate-preview-${placement}-description`;
        const action = ['about', 'help'].includes(placement) ? entry.requirementsAction : entry.action;
        assert.ok(html.includes(`<p id="${descriptionId}">${intro}</p>`));
        assert.ok(html.includes(`aria-describedby="${descriptionId}"`));
        assert.ok(html.includes(`>${action}</a>`));
        const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map(match => match[1]);
        assert.deepEqual(hrefs, placement === 'help' ? [`/${locale}/tax-estimate`, `/${locale}/support`] : [`/${locale}/tax-estimate`]);
      }
    }
  });

  test('metadata is localized and the preview stays out of search indexing', async () => {
    const load = createLoader();
    const route = load('app/[locale]/(public)/tax-estimate/page.tsx');
    for (const locale of ['en', 'sw']) {
      const metadata = await route.generateMetadata({ params: Promise.resolve({ locale }) });
      assert.equal(metadata.title, catalogs[locale].Metadata.title);
      assert.equal(metadata.alternates.canonical, '/' + locale + '/tax-estimate');
      assert.deepEqual(metadata.alternates.languages, { en: '/en/tax-estimate', 'sw-TZ': '/sw/tax-estimate' });
      assert.equal(metadata.robots.index, false);
    }
    await assert.rejects(route.generateMetadata({ params: Promise.resolve({ locale: 'invalid' }) }), /NOT_FOUND/);
  });
});
