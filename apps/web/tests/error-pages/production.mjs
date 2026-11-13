/* global document, innerWidth, window */
import assert from 'node:assert/strict';
import console from 'node:console';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as wait } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request as requestHttp } from 'node:http';
import { createInterface } from 'node:readline/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';

const { fetch, AbortSignal, Buffer } = globalThis;

const applicationDirectory = fileURLToPath(new URL('../../', import.meta.url));
const resultsDirectory = path.join(applicationDirectory, 'test-results/error-pages');
const messages = Object.fromEntries(await Promise.all(['en', 'sw'].map(async locale => [locale,
  JSON.parse(await readFile(path.join(applicationDirectory, 'message-catalogs/error-pages', locale + '.json'), 'utf8')),
])));
const publicMessages = Object.fromEntries(await Promise.all(['en', 'sw'].map(async locale => [locale,
  JSON.parse(await readFile(path.join(applicationDirectory, 'message-catalogs', locale + '.json'), 'utf8')),
])));
const decode = value => value.replace(/&quot;/g, '"').replace(/&#x27;|&#39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
function attributes(source) {
  return Object.fromEntries([...source.matchAll(/([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
    .map(match => [match[1].toLowerCase(), decode(match[2] ?? match[3])]));
}
function readAnchors(markup) {
  return [...markup.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)]
    .map(match => ({ href: attributes(match[1]).href, text: decode(match[2].replace(/<[^>]*>/g, '')).trim() }));
}
function readNavigation(markup) {
  const nav = markup?.match(/<nav\b([^>]*)>([\s\S]*?)<\/nav>/i);
  return nav ? { label: attributes(nav[1])['aria-label'], links: readAnchors(nav[2]) } : null;
}
function parseRecoveryHtml(html) {
  // Flight state can include the requested URL. Inspect the rendered document
  // and head outside scripts for recovery content and diagnostic echo.
  const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  const metadata = [...markup.matchAll(/<meta\b([^>]*)>/gi)].map(match => attributes(match[1]));
  const main = markup.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] ?? '';
  return {
    main, anchors: readAnchors(main), metadata, lang: attributes(markup.match(/<html\b([^>]*)>/i)?.[1] ?? '').lang,
    headerNavigation: readNavigation(markup.match(/<header\b[^>]*>([\s\S]*?)<\/header>/i)?.[1]),
    footerNavigation: readNavigation(markup.match(/<footer\b[^>]*>([\s\S]*?)<\/footer>/i)?.[1]),
    heading: decode(main.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? ''),
    titles: [...markup.matchAll(/<title\b[^>]*>([\s\S]*?)<\/title>/gi)].map(match => decode(match[1])),
    descriptions: metadata.filter(meta => meta.name === 'description').map(meta => meta.content),
    robots: metadata.filter(meta => meta.name === 'robots').map(meta => meta.content),
    socialImages: metadata.filter(meta => meta.property === 'og:image' || meta.name === 'twitter:image'),
  };
}
function loopbackOrigin(value) {
  const url = new URL(value);
  assert(url.origin === value && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    && url.port && !url.username && !url.password, 'ERROR_PAGES_ORIGIN must be an exact HTTP loopback origin with a port.');
  return value;
}
async function availablePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, 'localhost', resolve); });
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}
async function request(origin, pathname, headers) {
  const hops = [];
  let url = new URL(pathname, origin);
  for (let count = 0; count < 5; count++) {
    assert.equal(url.origin, origin, 'The test must not leave its owned loopback server.');
    const response = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(10000) });
    const location = response.headers.get('location');
    hops.push({ path: url.pathname, status: response.status, location });
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel(); url = new URL(location, url); continue;
    }
    return { response, hops, finalPath: url.pathname };
  }
  assert.fail('Too many locale redirects: ' + pathname);
}

const pathsWithoutBootstrap = [
  ['/en/error-review-unmatched', 'en'],
  ['/sw/error-review-unmatched/deeper', 'sw'],
  ['/error-review-unmatched', 'en'],
  ['/fr/error-review-unmatched', 'en'],
  ['/error-review-unmatched.txt', 'en'],
  ['/sw/error-review-unmatched.txt', 'sw'],
];
const matched404Paths = [
  '/support/not-a-ticket',
  '/account/support/not-a-ticket',
  '/staff/work/general-support/not-a-ticket',
  '/account/tax-filing-cases/not-a-case/conversation',
  '/dashboard/tax-filing-cases/not-a-case/conversation',
  '/dashboard/tax-filing-cases/not-a-case/intake',
  '/staff/work/conversations/not-a-case',
  '/preview/slideshow',
];
const matched404Cases = ['en', 'sw'].flatMap(locale => matched404Paths.map(pathname => ['/' + locale + pathname, locale]));
const matched404Checks = [
  ...matched404Cases,
  ['/sw/support/aaaaaaaa-aaaa-1aaa-8aaa-aaaaaaaaaaaa', 'sw'],
  ['/en/account/tax-filing-cases/aaaaaaaa-aaaa-4aaa-7aaa-aaaaaaaaaaaa/conversation', 'en'],
  ['/sw/dashboard/tax-filing-cases/%61aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/intake', 'sw'],
  ['/sw/staff/work/conversations/not%20a%20case', 'sw'],
  ['/sw/support/not.a.ticket', 'sw'],
  ['/en/support/not-a-ticket?review_probe=ERROR_REVIEW_SYNTHETIC_QUERY_NOT_TAX_DATA', 'en'],
];
const matched404Urls = new Set(matched404Checks.map(([url]) => url));

const fixtureOrigin = 'https://web-fixture.example.invalid';
const exampleCaseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const legacyRedirects = Object.fromEntries(['en', 'sw'].flatMap(locale => [
  [`/${locale}/account/intake`, `/${locale}/dashboard/intake`],
  [`/${locale}/account/tax-filing-cases/${exampleCaseId}/conversation`,
    `/${locale}/dashboard/tax-filing-cases/${exampleCaseId}/conversation`],
]));
const protectedFixturePaths = new Set([...Object.keys(legacyRedirects), ...[...matched404Urls].map(url => url.split('?')[0])
  .filter(pathname => /^\/(?:en|sw)\/(?:account|dashboard|staff)\//.test(pathname))]);

async function openProductionFixture(base) {
  const canonicalHost = new URL(fixtureOrigin).host;
  const fixture = createServer((incoming, outgoing) => {
    if (incoming.method !== 'GET' || !incoming.url?.startsWith('/') || incoming.url.startsWith('//')) {
      outgoing.writeHead(405).end();
      return;
    }
    const target = new URL(incoming.url, base);
    if (target.origin !== base || /^\/api(?:\/|$)/.test(target.pathname)) {
      outgoing.writeHead(404).end();
      return;
    }
    const headers = {};
    for (const name of ['accept', 'accept-language', 'next-router-state-tree', 'next-url', 'rsc',
      'sec-fetch-dest', 'user-agent', 'x-jambo-finance-invalid-page']) {
      if (incoming.headers[name]) headers[name] = incoming.headers[name];
    }
    if (protectedFixturePaths.has(target.pathname)) {
      // The owned server accepts production ingress only through the fixed
      // synthetic profile. No browser cookies or caller forwarding are passed.
      Object.assign(headers, { host: canonicalHost, 'x-forwarded-host': canonicalHost,
        'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
        'x-forwarded-for': '192.0.2.10', 'x-real-ip': '192.0.2.10' });
    }
    const upstream = requestHttp(target, { headers }, response => {
      const responseHeaders = { ...response.headers };
      delete responseHeaders['set-cookie'];
      if (responseHeaders.location) {
        const location = new URL(responseHeaders.location, target);
        if (![base, fixtureOrigin].includes(location.origin)) {
          response.destroy();
          outgoing.writeHead(502).end();
          return;
        }
        responseHeaders.location = location.pathname + location.search + location.hash;
      }
      outgoing.writeHead(response.statusCode, responseHeaders);
      response.pipe(outgoing);
    });
    upstream.setTimeout(10_000, () => upstream.destroy());
    upstream.once('error', () => {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502).end();
    });
    outgoing.once('close', () => upstream.destroy());
    upstream.end();
  });
  await new Promise((resolve, reject) => {
    fixture.once('error', reject);
    fixture.listen(0, '127.0.0.1', resolve);
  });
  return { origin: 'http://127.0.0.1:' + fixture.address().port,
    close: () => new Promise(resolve => {
      fixture.close(resolve);
      fixture.closeAllConnections();
    }) };
}

async function clickBrowserPoint(page, x, y) {
  const cursor = { x, y, button: 'left', clickCount: 1 };
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...cursor });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...cursor });
}

async function clickPageControl(page, selector) {
  const center = await page.eval(selector => {
    const element = document.querySelector(selector);
    if (!element) return null;
    element.scrollIntoView({ block: 'nearest' });
    const { x, y, width, height } = element.getBoundingClientRect();
    return width && height ? [x + width / 2, y + height / 2] : null;
  }, selector);
  assert(center, selector + ': control must be visible.');
  await clickBrowserPoint(page, ...center);
}

async function recoveryBeforeBootstrap(browser, origin, pathname, locale, viewport, scriptsDisabled) {
  const { response, finalPath } = await request(origin, pathname);
  assert.equal(response.status, 404, pathname + ': pre-bootstrap document status.');
  await response.body?.cancel();
  const finalUrl = origin + finalPath;
  const page = await browser.newPage({ ...viewport, reducedMotion: true });
  const held = new Set();
  const stop = browser.on(page.sessionId, 'Fetch.requestPaused', event => held.add(event.requestId));
  let documentStatus;
  const stopResponse = browser.on(page.sessionId, 'Network.responseReceived', event => {
    if (event.type === 'Document' && event.response.url === finalUrl) documentStatus = event.response.status;
  });
  const geometry = () => page.eval(locale => {
    const main = document.querySelector('main');
    const heading = main?.querySelector('h1');
    const home = main?.querySelector('a[href="/' + locale + '"]');
    const header = document.querySelector('header.public-header');
    const footer = document.querySelector('footer.public-footer');
    const headerAbout = header?.querySelector('nav a[href="/' + locale + '/about"]');
    const footerAbout = footer?.querySelector('nav a[href="/' + locale + '/about"]');
    const menu = header?.querySelector('.public-menu-toggle');
    const rect = element => {
      if (!element || window.getComputedStyle(element).visibility !== 'visible') return null;
      const { x, y, width, height } = element.getBoundingClientRect();
      return width && height ? [x, y, width, height] : null;
    };
    return { heading: heading?.textContent, description: main?.querySelector('p')?.textContent,
      action: home?.textContent, headingBox: rect(heading), actionBox: rect(home),
      headerBox: rect(header), footerBox: rect(footer), headerAboutBox: rect(headerAbout),
      footerAboutBox: rect(footerAbout), menuBox: rect(menu),
      pathname: window.location.pathname, lang: document.documentElement.lang,
      overflow: document.documentElement.scrollWidth > innerWidth,
      robots: [...document.querySelectorAll('meta[name="robots"]')].map(meta => meta.content) };
  }, locale);
  try {
    await page.send('Network.enable');
    await page.send('Network.setCacheDisabled', { cacheDisabled: true });
    if (scriptsDisabled) await page.send('Emulation.setScriptExecutionDisabled', { value: true });
    else await page.send('Fetch.enable', { patterns: [{ urlPattern: origin + '/*', resourceType: 'Script' }] });
    await page.send('Page.navigate', { url: origin + pathname });
    await waitForPage(page, heading => document.querySelector('main h1')?.textContent === heading
      && !!document.querySelector('header.public-header') && !!document.querySelector('footer.public-footer'),
    messages[locale].NotFound.heading, pathname + ': recovery content and public navigation must appear before Next bootstrap.');
    // Wait for a held script or completed parsing before measuring the layout.
    const deadline = Date.now() + 5000;
    while (!held.size && !await page.eval(() => document.readyState !== 'loading')) {
      assert(Date.now() < deadline, pathname + ': the recovery document did not finish parsing.');
      await wait(25);
    }
    await page.eval(() => Promise.race([document.fonts.ready, new Promise(resolve => window.setTimeout(resolve, 1500))]));
    const pending = await geometry();
    assert.equal(documentStatus, 404, pathname + ': browser document status.');
    assert.equal(pending.pathname, matched404Urls.has(pathname) ? pathname : finalPath, pathname + ': browser recovery URL.');
    assert.equal(pending.lang, locale === 'sw' ? 'sw-TZ' : 'en', pathname + ': document locale.');
    assert(pending.robots.some(value => /\bnoindex\b/.test(value)), pathname + ': browser noindex.');
    assert.equal(pending.description, messages[locale].NotFound.description, pathname + ': recovery explanation.');
    assert.equal(pending.action, messages[locale].Actions.home, pathname + ': localized Home link.');
    assert(pending.headingBox && pending.actionBox && [pending.headingBox, pending.actionBox].every(
      ([x, y, width, height]) => x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= viewport.width + 1
        && y + height <= viewport.height + 1), pathname + ': recovery and Home must fit in the visible viewport.');
    assert(pending.headerBox && pending.footerBox && pending.footerAboutBox, pathname + ': public header and footer links must render before bootstrap.');
    assert(viewport.width > 850 ? pending.headerAboutBox : pending.menuBox,
      pathname + ': responsive public navigation must render before bootstrap.');
    assert.equal(pending.overflow, false, pathname + ': no horizontal overflow.');
    if (scriptsDisabled) {
      assert.equal(await page.eval(() => document.documentElement.dataset.theme), 'light', pathname + ': explicit no-script theme.');
      const useFooter = pathname === pathsWithoutBootstrap[0][0] || pathname === pathsWithoutBootstrap[1][0];
      const target = '/' + locale + (useFooter ? '/about' : '');
      await clickPageControl(page, (useFooter ? 'footer nav' : 'main') + ' a[href="' + target + '"]');
      await waitForPage(page, path => window.location.pathname === path, target, pathname + ': recovery link must work without scripts.');
    } else if (held.size) {
      // Native HTML may have no script requests. If this document hydrates,
      // release the held bootstrap and verify it keeps the first render fixed.
      await page.send('Fetch.disable');
      await waitForPage(page, () => document.readyState === 'complete', undefined, pathname + ': bootstrap scripts must settle.');
      await page.eval(() => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))));
      assert.deepEqual(await geometry(), pending, pathname + ': bootstrap must preserve recovery geometry.');
    }
    return { pathname, locale, width: viewport.width, scripts: scriptsDisabled ? 'disabled' : held.size ? 'held and released' : 'none requested' };
  } catch (error) {
    throw new Error(pathname + ' at ' + viewport.width + 'px with scripts ' + (scriptsDisabled ? 'disabled' : 'held'), { cause: error });
  } finally {
    stop();
    stopResponse();
    await page.close();
  }
}

async function checkSavedRecoveryTheme(browser, origin, viewport, locale, pathname, useRouter) {
  const homePath = '/' + locale;
  const page = await browser.newPage({ ...viewport, reducedMotion: true });
  const held = new Set();
  let documentStatus;
  let routerRequest = false;
  const stop = browser.on(page.sessionId, 'Fetch.requestPaused', event => held.add(event.requestId));
  const stopNetwork = browser.on(page.sessionId, 'Network.responseReceived', ({ response, type }) => {
    const url = new URL(response.url);
    if (url.origin !== origin || url.pathname !== pathname) return;
    if (url.searchParams.has('_rsc')) routerRequest = true;
    if (type === 'Document') documentStatus = response.status;
  });
  const themeControl = '.public-theme-control button';
  const appearance = () => page.eval(() => {
    const surface = document.querySelector('.public-error-page');
    const heading = document.querySelector('main h1');
    const paper = document.querySelector('.error-paper-sheet');
    const action = document.querySelector('.error-primary-action');
    const color = (element, property) => element && window.getComputedStyle(element)[property];
    return { theme: document.documentElement.dataset.theme, scheme: color(document.documentElement, 'colorScheme'),
      ground: color(surface, 'backgroundColor'), ink: color(heading, 'color'), paper: color(paper, 'backgroundColor'),
      action: color(action, 'backgroundColor') };
  });
  const waitForHome = theme => waitForPage(page, ({ path, theme, control }) => window.location.pathname === path
    && document.documentElement.dataset.theme === theme && !!document.querySelector(control),
  { path: homePath, theme, control: themeControl }, 'The Home document must show the saved ' + theme + ' theme.');
  try {
    await page.send('Network.enable');
    await page.send('Network.setCacheDisabled', { cacheDisabled: true });
    await page.send('Page.navigate', { url: origin + homePath });
    await waitForPage(page, selector => !!document.querySelector(selector), themeControl, 'The public theme control must hydrate.');
    const initialTheme = await page.eval(() => document.documentElement.dataset.theme);
    if (initialTheme === 'dark') {
      await clickPageControl(page, themeControl);
      await waitForHome('light');
    }
    const themes = {};
    for (const theme of ['dark', 'light']) {
      await clickPageControl(page, themeControl);
      await waitForHome(theme);
      assert.equal(await page.eval(() => window.localStorage.getItem('jambo-finance-theme')), theme, 'The theme control must persist the choice.');
      held.clear();
      documentStatus = undefined;
      await page.send('Fetch.enable', { patterns: [{ urlPattern: origin + '/*', resourceType: 'Script' }] });
      if (useRouter && theme === 'dark') {
        await page.eval(url => window.next.router.push(url), pathname);
      } else await page.send('Page.navigate', { url: origin + pathname });
      await waitForPage(page, ({ path, heading, theme }) => window.location.pathname === path
        && document.querySelector('.error-recovery-main h1')?.textContent === heading && document.documentElement.dataset.theme === theme,
      { path: pathname, heading: messages[locale].NotFound.heading, theme }, pathname + ': saved theme must appear before external bootstrap.');
      await wait(120);
      assert(held.size > 0, pathname + ': external bootstrap must still be held.');
      assert.equal(documentStatus, 404, pathname + ': real recovery document status.');
      themes[theme] = await appearance();
      assert.equal(themes[theme].theme, theme);
      assert.equal(themes[theme].scheme, theme);
      await page.send('Fetch.disable');
      await waitForPage(page, () => document.readyState === 'complete', undefined, pathname + ': recovery scripts must settle.');
      assert.deepEqual(await appearance(), themes[theme], pathname + ': hydration must preserve the saved palette.');
      if (theme === 'light') {
        await waitForPage(page, selector => !!document.querySelector(selector), themeControl, pathname + ': error theme control must hydrate.');
        for (const selection of ['dark', 'light']) {
          await clickPageControl(page, themeControl);
          await waitForPage(page, theme => document.documentElement.dataset.theme === theme, selection,
            pathname + ': error header must let the visitor change theme.');
          assert.equal(await page.eval(() => window.localStorage.getItem('jambo-finance-theme')), selection);
        }
        if (viewport.width <= 850) {
          await clickPageControl(page, 'header .public-menu-toggle');
          const menuAbout = '.public-menu-links a[href="/' + locale + '/about"]';
          await waitForPage(page, selector => !!document.querySelector(selector)?.getBoundingClientRect().width,
            menuAbout, pathname + ': mobile navigation must open with localized links.');
          await clickPageControl(page, 'header .public-menu-toggle[aria-expanded="true"]');
          await waitForPage(page, selector => !document.querySelector(selector), menuAbout, pathname + ': mobile navigation must close.');
        }
      }
      await page.eval(() => document.querySelector('.error-primary-action').click());
      await waitForHome(theme);
    }
    for (const property of ['ground', 'ink', 'paper', 'action']) {
      assert.notEqual(themes.dark[property], themes.light[property], pathname + ': both palettes must style the ' + property + '.');
    }
    if (useRouter) {
      assert(routerRequest, pathname + ': the in-app router must attempt a Flight navigation.');
      const otherLocale = locale === 'sw' ? 'en' : 'sw';
      const translatedPath = '/' + otherLocale + pathname.slice(homePath.length);
      await page.send('Page.navigate', { url: origin + pathname });
      await waitForPage(page, ({ path, selector }) => window.location.pathname === path && !!document.querySelector(selector),
        { path: pathname, selector: themeControl }, pathname + ': header controls must hydrate before switching locale.');
      await page.eval(locale => {
        const control = document.querySelector('header select.language-selector');
        control.value = locale;
        control.dispatchEvent(new window.Event('change', { bubbles: true }));
      }, otherLocale);
      await waitForPage(page, ({ path, heading }) => window.location.pathname === path
        && document.querySelector('.error-recovery-main h1')?.textContent === heading,
      { path: translatedPath, heading: messages[otherLocale].NotFound.heading }, pathname + ': language switch must keep the missing route.');
    }
    return { pathname, locale, width: viewport.width, savedThemes: Object.keys(themes), ...(useRouter ? { routerRequest } : {}) };
  } catch (error) {
    throw new Error(pathname + ' saved theme at ' + viewport.width + 'px', { cause: error });
  } finally {
    stop();
    stopNetwork();
    await page.close();
  }
}

async function runBootstrap(origin) {
  const { Browser } = await import('../../../../docs/skills/taste/skills/taste-skill/scripts/lib/cdp.mjs');
  const browser = await Browser.launch();
  try {
    const checks = [];
    const heldBootstrapPaths = [
      ...pathsWithoutBootstrap.slice(0, 2),
      ['/sw/support/not-a-ticket', 'sw'],
      ['/en/account/tax-filing-cases/not-a-case/conversation', 'en'],
      ['/sw/staff/work/general-support/not-a-ticket', 'sw'],
      ['/en/preview/slideshow', 'en'],
    ];
    for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
      for (const [pathname, locale] of [...pathsWithoutBootstrap, ...matched404Cases]) {
        checks.push(await recoveryBeforeBootstrap(browser, origin, pathname, locale, viewport, true));
      }
      for (const [pathname, locale] of heldBootstrapPaths) {
        checks.push(await recoveryBeforeBootstrap(browser, origin, pathname, locale, viewport, false));
      }
    }
    checks.push(await checkSavedRecoveryTheme(browser, origin, { width: 390, height: 844 }, 'sw', '/sw/support/not-a-ticket', true));
    checks.push(await checkSavedRecoveryTheme(browser, origin, { width: 1440, height: 900 }, 'en', '/en/error-review-unmatched', false));
    return checks;
  } finally {
    await browser.close();
  }
}

async function prepareLayoutFixture({ temporaryDirectory, appDirectory }) {
  const source = name => JSON.stringify(path.join(applicationDirectory, 'src', name));
  const localeRoot = path.join(appDirectory, '[locale]');
  const missing = path.join(localeRoot, 'missing');
  const segment = path.join(localeRoot, 'segment/[viewport]');
  await Promise.all([
    symlink(path.join(applicationDirectory, 'public'), path.join(temporaryDirectory, 'public'), 'dir'),
    rm(path.join(appDirectory, 'layout.tsx')),
    rm(path.join(appDirectory, 'page.tsx')),
    mkdir(missing, { recursive: true }),
    mkdir(segment, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(path.join(localeRoot, 'page.tsx'), "export default function Home() { return <main data-recovery-fixture='home'>Fixture home</main>; }"),
    writeFile(path.join(localeRoot, 'providers.tsx'), `'use client';
import type { ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { ThemeProvider } from ${source('components/theme/theme-provider')};
export function Providers({ children, locale }: { children: ReactNode; locale: string }) {
  return <ThemeProvider><NextIntlClientProvider locale={locale} messages={null}>{children}</NextIntlClientProvider></ThemeProvider>;
}`),
    writeFile(path.join(localeRoot, 'layout.tsx'), `import type { ReactNode } from 'react';
import localFont from 'next/font/local';
import { Providers } from './providers';
import '../review.css';
const outfit = localFont({ src: '../outfit.woff2', weight: '100 900', display: 'swap', variable: '--font-jambo-finance-sans' });
export default async function Layout({ children, params }: { children: ReactNode; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  return <html lang={locale === 'sw' ? 'sw-TZ' : 'en'} className={outfit.variable} suppressHydrationWarning>
    <body><Providers locale={locale}>{children}</Providers></body>
  </html>;
}`),
    writeFile(path.join(localeRoot, 'error.tsx'), `'use client'; export { default } from ${source('app/[locale]/error.tsx')};`),
    writeFile(path.join(localeRoot, 'not-found.tsx'), `'use client';
import { useLocale } from 'next-intl';
import { NotFoundContent } from ${source('components/error-pages/not-found-content')};
export default function NotFound() { return <NotFoundContent locale={useLocale() === 'sw' ? 'sw' : 'en'} />; }`),
    writeFile(path.join(missing, 'page.tsx'), `import { notFound } from 'next/navigation';
export function generateMetadata() { notFound(); }
export default function Page() { notFound(); }`),
    writeFile(path.join(segment, 'page.tsx'), `import { existsSync } from 'node:fs';
import path from 'node:path';
export const dynamic = 'force-dynamic';
export default async function Page({ params }: { params: Promise<{ locale: string; viewport: string }> }) {
  const { locale, viewport } = await params;
  const fixture = path.join(${JSON.stringify(temporaryDirectory)}, 'recovered-' + locale + '-' + viewport);
  if (!existsSync(fixture)) throw new Error('JAMBO_ERROR_FIXTURE_SENTINEL');
  return <p data-recovery-fixture="ready">Recovered</p>;
}`),
  ]);
}

async function waitForPage(page, condition, argument, description) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await page.eval(condition, argument)) return;
    await wait(50);
  }
  assert.fail(description);
}

async function findDeferredChrome(browser, origin, pathname) {
  const page = await browser.newPage();
  const scripts = new Map();
  const stop = browser.on(page.sessionId, 'Network.responseReceived', event => {
    const url = new URL(event.response.url);
    if (event.type === 'Script' && url.origin === origin) scripts.set(event.requestId, url.pathname);
  });
  try {
    await page.send('Network.enable');
    await page.send('Network.setCacheDisabled', { cacheDisabled: true });
    await page.send('Page.navigate', { url: origin + pathname });
    await waitForPage(page, () => !!document.querySelector('footer.public-footer'), undefined,
      pathname + ': identify the deferred public chrome.');
    const matches = [];
    for (const [requestId, script] of scripts) {
      const { body, base64Encoded } = await page.send('Network.getResponseBody', { requestId });
      const source = base64Encoded ? Buffer.from(body, 'base64').toString() : body;
      if (source.includes('function PublicErrorChrome(')) matches.push(script);
    }
    assert.equal(matches.length, 1, pathname + ': the chrome must have one identifiable script.');
    return matches[0];
  } finally {
    stop();
    await page.close();
  }
}

async function checkRecoveryLayout(browser, origin, temporaryDirectory, chromeScript, locale, viewport, kind, retryPending = false) {
  const page = await browser.newPage({ ...viewport, reducedMotion: true });
  const unexpected = kind === 'unexpected';
  const directBack = !unexpected && locale === 'sw' && viewport.width === 320;
  const historyBack = !unexpected && locale === 'en' && viewport.width === 1440;
  const scenario = viewport.width + (retryPending ? '-pending' : '');
  const pathname = '/' + locale + (unexpected ? '/segment/' + scenario : '/missing');
  const heading = messages[locale][unexpected ? 'Unexpected' : 'NotFound'].heading;
  const held = new Set();
  let status;
  const response = browser.on(page.sessionId, 'Network.responseReceived', event => {
    if (event.type === 'Document' && event.response.url === origin + pathname) status = event.response.status;
  });
  const pause = browser.on(page.sessionId, 'Fetch.requestPaused', event => held.add(event.requestId));
  const measure = () => page.eval(() => {
    const boxes = ['main h1', 'main p', '.error-recovery-actions', '.error-primary-action', '.error-header-wrap']
      .map(selector => {
        const node = document.querySelector(selector);
        if (!node) return null;
        const { x, y, width, height } = node.getBoundingClientRect();
        return [x, y, width, height];
      });
    return { boxes, scroll: window.scrollY, overflow: document.documentElement.scrollWidth > innerWidth };
  });
  const retry = async () => {
    await writeFile(path.join(temporaryDirectory, 'recovered-' + locale + '-' + scenario), '');
    await page.eval(() => document.querySelector('.error-primary-action').click());
    await waitForPage(page, () => !!document.querySelector('[data-recovery-fixture="ready"]'), undefined,
      pathname + ': Retry must rerender the native boundary.');
  };
  try {
    await page.send('Network.enable');
    await page.send('Network.setCacheDisabled', { cacheDisabled: true });
    if (historyBack) {
      await page.send('Page.navigate', { url: origin + '/' + locale });
      await waitForPage(page, () => !!document.querySelector('[data-recovery-fixture="home"]'), undefined,
        pathname + ': fixture Home should establish real history.');
    }
    await page.send('Fetch.enable', { patterns: [{ urlPattern: origin + chromeScript + '*', requestStage: 'Request' }] });
    await page.send('Page.navigate', { url: origin + pathname });
    await waitForPage(page, heading => document.querySelector('main h1')?.textContent === heading, heading,
      pathname + ': recovery copy should render before deferred chrome.');
    await wait(650);
    assert(held.size > 0, pathname + ': a deferred chrome request was held.');
    if (!unexpected) assert.equal(status, 404, pathname + ': native status.');
    await page.eval(() => document.fonts.ready.then(() => true));
    const pending = await measure();
    assert(pending.boxes.every(box => box && box[2] > 0 && box[3] > 0), pathname + ': copy and actions are visible while loading.');
    assert.equal(pending.overflow, false, pathname + ': pending viewport has no horizontal overflow.');
    const pendingControls = await page.eval(({ locale, unexpected }) => {
      const primary = document.querySelector('.error-primary-action');
      const home = document.querySelector('main a[href="/' + locale + '"]');
      if (!primary || !home || primary.disabled || document.querySelector('.error-header-wrap header')) return false;
      if (unexpected && document.activeElement !== document.querySelector('main h1')) return false;
      primary.focus({ preventScroll: true });
      const observer = new window.PerformanceObserver(list => window.recoveryShifts.push(...list.getEntries().map(entry => entry.value)));
      window.recoveryShifts = [];
      observer.observe({ type: 'layout-shift' });
      window.recoveryProbe = { primary, heading: document.querySelector('main h1'), observer };
      return true;
    }, { locale, unexpected });
    assert.equal(pendingControls, true, pathname + ': pending home, primary action and error focus.');
    if (retryPending) {
      await retry();
      return { locale, width: viewport.width, kind, status, retryWhileChromeHeld: true };
    }
    for (const requestId of held) await page.send('Fetch.continueRequest', { requestId });
    await page.send('Fetch.disable');
    await waitForPage(page, () => !!document.querySelector('.error-header-wrap header') && !!document.querySelector('footer.public-footer'),
      undefined, pathname + ': public chrome should load after release.');
    await page.eval(() => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))));
    const settled = await measure();
    assert.deepEqual(settled, pending, pathname + ': recovery geometry changed after loading.');
    assert.deepEqual(await page.eval(() => {
      const { primary, heading, observer } = window.recoveryProbe;
      return { primary: document.activeElement === primary, heading: document.querySelector('main h1') === heading,
        shifts: [...window.recoveryShifts, ...observer.takeRecords().map(entry => entry.value)] };
    }), { primary: true, heading: true, shifts: [] }, pathname + ': recovery focus, heading identity and layout shifts.');
    if (unexpected) await retry();
    if (directBack || historyBack) {
      if (directBack) {
        // Drop the blank tab's history so Chromium exercises a direct arrival.
        await page.send('Page.resetNavigationHistory');
        await waitForPage(page, () => window.history.length === 1, undefined,
          pathname + ': direct Back needs a single history entry.');
      }
      const history = await page.send('Page.getNavigationHistory');
      if (historyBack) assert(history.currentIndex > 0, pathname + ': Back needs an actual previous document.');
      await page.eval(() => document.querySelector('main button.error-secondary-action').click());
      await waitForPage(page, locale => window.location.pathname === '/' + locale
        && !!document.querySelector('[data-recovery-fixture="home"]'), locale,
      pathname + ': Back should land on the locale homepage.');
      const returned = await page.send('Page.getNavigationHistory');
      assert.equal(returned.currentIndex, history.currentIndex - Number(historyBack), pathname + ': Back history index.');
      assert.equal(returned.entries.length, history.entries.length, pathname + ': Back should preserve history length.');
    }
    return { locale, width: viewport.width, kind, status, headingY: settled.boxes[0][1],
      ...(directBack || historyBack ? { back: directBack ? 'locale homepage' : 'previous document' } : {}) };
  } finally {
    pause();
    response();
    await page.close();
  }
}

async function runLayout() {
  const [{ Browser }, { startWorkspaceHost }] = await Promise.all([
    import('../../../../docs/skills/taste/skills/taste-skill/scripts/lib/cdp.mjs'),
    import('../browser/workspace-host.mjs'),
  ]);
  const fixtureFile = path.join(applicationDirectory, 'src/app/[locale]/error.tsx');
  await startWorkspaceHost({ fixtureFile, prepare: prepareLayoutFixture,
    async onReady({ child, publicOrigin, temporaryDirectory }) {
      const browser = await Browser.launch();
      try {
        const checks = [];
        const chromeScripts = {
          'not-found': await findDeferredChrome(browser, publicOrigin, '/en/missing'),
          unexpected: await findDeferredChrome(browser, publicOrigin, '/en/segment/discovery'),
        };
        for (const viewport of [{ width: 320, height: 740 }, { width: 390, height: 844 }, { width: 1440, height: 900 }]) {
          for (const locale of ['en', 'sw']) {
            for (const kind of ['not-found', 'unexpected']) {
              checks.push(await checkRecoveryLayout(browser, publicOrigin, temporaryDirectory, chromeScripts[kind], locale, viewport, kind));
            }
          }
        }
        checks.push(await checkRecoveryLayout(browser, publicOrigin, temporaryDirectory, chromeScripts.unexpected,
          'sw', { width: 320, height: 740 }, 'unexpected', true));
        console.log(JSON.stringify({ status: 'PASS', checks }));
      } finally {
        await browser.close();
        child.kill('SIGTERM');
      }
    },
  });
}

async function runHttp(writeReport, checkBootstrap) {
  const report = { checkedAt: new Date().toISOString(), node: process.version, status: 'PENDING', scope: 'Native missing-route production integration; no crash fixture, Auth operation, database, account or email', buildId: null, serverOwned: false, serverStopped: false, checks: [] };
  let child;
  let childExit;
  let fixture;
  let exited = false;
  try {
    let origin;
    if (process.env.ERROR_PAGES_ORIGIN) origin = loopbackOrigin(process.env.ERROR_PAGES_ORIGIN);
    else {
      const standaloneDirectory = path.join(applicationDirectory, '.next/standalone/apps/web');
      report.buildId = (await readFile(path.join(applicationDirectory, '.next/BUILD_ID'), 'utf8')).trim();
      await cp(path.join(applicationDirectory, 'public'), path.join(standaloneDirectory, 'public'), { recursive: true, force: true });
      await cp(path.join(applicationDirectory, '.next/static'), path.join(standaloneDirectory, '.next/static'), { recursive: true, force: true });
      const port = await availablePort();
      origin = 'http://localhost:' + port;
      child = spawn(process.execPath, [path.join(standaloneDirectory, 'server.js')], {
        cwd: standaloneDirectory,
        env: { PATH: process.env.PATH, NODE_ENV: 'production', HOSTNAME: 'localhost', PORT: String(port),
          BETTER_AUTH_URL: fixtureOrigin },
        stdio: 'ignore',
      });
      report.serverOwned = true;
      childExit = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', () => { exited = true; resolve(); }); });
      let ready = false;
      for (let attempt = 0; attempt < 100 && !exited; attempt++) {
        try { ready = (await fetch(origin + '/healthz', { signal: AbortSignal.timeout(1000) })).status === 200; } catch { /* Bounded owned-server readiness. */ }
        if (ready) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert(ready, 'The credential-free production server did not become ready.');
    }
    fixture = await openProductionFixture(origin);
    origin = fixture.origin;
    report.origin = origin;
    const probe = 'ERROR_REVIEW_SYNTHETIC_QUERY_NOT_TAX_DATA';
    const cases = [
      ['/en/error-review-unmatched', 'en'], ['/sw/error-review-unmatched', 'sw'],
      ['/en/error-review-unmatched/deeper', 'en'], ['/sw/error-review-unmatched/deeper', 'sw'],
      ['/error-review-unmatched', 'en'], ['/fr/error-review-unmatched', 'en'],
      ['/error-review-unmatched.txt', 'en'], ['/sw/error-review-unmatched.txt', 'sw'],
      ['/en/error-review-unmatched?review_probe=' + probe, 'en'],
      ...['en','sw'].flatMap(locale=>['segment','client','nested','locale','root','missing','stream-missing'].map(scenario=>['/'+locale+'/error-fixture/'+scenario,locale])),
      ...matched404Checks,
    ];
    for (const [pathname, locale] of cases) {
      const { response, hops, finalPath } = await request(origin, pathname);
      const html = await response.text();
      const parsed = parseRecoveryHtml(html);
      const expected = messages[locale].NotFound;
      const check = { pathname, locale, finalPath, hops, status: response.status,
        title: parsed.titles, description: parsed.descriptions, robots: parsed.robots,
        socialImageCount: parsed.socialImages.length,
        cacheControl: response.headers.get('cache-control'), lang: parsed.lang };
      report.checks.push(check);
      assert.equal(response.status, 404, pathname + ': recovery response must return HTTP 404.');
      if (matched404Urls.has(pathname)) {
        assert.deepEqual(hops, [{ path: new URL(pathname, origin).pathname, status: 404, location: null }],
          pathname + ': 404 must preserve the requested URL.');
        assert.equal(response.url, origin + pathname, pathname + ': 404 must preserve the requested URL and query.');
      }
      assert.deepEqual(parsed.titles, [expected.Metadata.title], pathname + ': exactly one localized error title.');
      assert.deepEqual(parsed.descriptions, [expected.Metadata.description], pathname + ': exactly one localized error description.');
      assert(parsed.robots.length > 0 && parsed.robots.every(value => /\bnoindex\b/.test(value)), pathname + ': every robots declaration must prohibit indexing.');
      assert.equal(parsed.socialImages.length, 0, pathname + ': no inherited homepage OG/Twitter artwork.');
      assert.equal(parsed.heading, expected.heading, pathname + ': localized recovery heading must be present before JavaScript.');
      assert.equal(parsed.lang, locale === 'sw' ? 'sw-TZ' : 'en', pathname + ': document locale.');
      assert(decode(parsed.main).includes(expected.description), pathname + ': localized recovery explanation.');
      assert(parsed.anchors.some(anchor => anchor.href === '/' + locale && anchor.text === messages[locale].Actions.home),
        pathname + ': visible same-locale homepage action.');
      const { Landing, LocaleNavigation } = publicMessages[locale];
      const homeHref = '/' + locale;
      const { Footer, Accessibility } = Landing.Continuation;
      const publicLinks = [
        { href: homeHref + '/about', text: Footer.about },
        { href: homeHref + '/blog', text: Landing.Navigation.blog },
      ];
      for (const [area, navigation, label, links] of [
        ['header', parsed.headerNavigation, LocaleNavigation.navigation,
          [{ href: homeHref + '#welcome-begin', text: Landing.Hero.howItWorks }, ...publicLinks]],
        ['footer', parsed.footerNavigation, Accessibility.footerNavigation,
          [{ href: homeHref, text: Landing.Navigation.home }, ...publicLinks]],
      ]) {
        const requiredHrefs = new Set(links.map(link => link.href));
        assert.deepEqual(navigation && { label: navigation.label, links: navigation.links.filter(link => requiredHrefs.has(link.href)) },
          { label, links }, pathname + ': localized ' + area + ' links must be in the HTTP document.');
      }
      assert(!/<form\b|<input\b/i.test(parsed.main), pathname + ': error UI must not expose an Auth form.');
      assert(!parsed.main.includes(probe) && !JSON.stringify(parsed.metadata).includes(probe), pathname + ': no query echo in recovery content/head.');
      assert(!/JAMBO_ERROR_FIXTURE_SENTINEL|postgres(?:ql)?:\/\/|BETTER_AUTH_SECRET|DATABASE_URL|AWS_SECRET_ACCESS_KEY/i.test(parsed.main + JSON.stringify(parsed.metadata)), pathname + ': no sensitive diagnostics.');
    }
    for (const [pathname, location] of Object.entries(legacyRedirects)) {
      const response = await fetch(origin + pathname, { redirect: 'manual' });
      await response.body?.cancel();
      assert.equal(response.status, 307, pathname + ': HTTP redirect before streaming.');
      assert.equal(response.headers.get('location'), location, pathname + ': same locale and case.');
      assert.match(response.headers.get('cache-control') ?? '', /private.*no-store/);
      report.checks.push({ pathname, status: response.status, location, scenario: 'legacy client route' });
    }
    const { response: healthyHome, hops: homeHops } = await request(origin, '/en', { 'x-jambo-finance-invalid-page': '1' });
    await healthyHome.body?.cancel();
    assert.deepEqual(homeHops, [{ path: '/en', status: 200, location: null }], 'A caller-supplied rewrite marker must not change a healthy page.');
    report.checks.push({ pathname: '/en', status: healthyHome.status, hops: homeHops, scenario: 'caller-supplied rewrite marker' });
    if (checkBootstrap) report.bootstrap = await runBootstrap(origin);
    report.status = 'PASS';
  } catch (error) { report.status = 'FAIL'; report.error = error instanceof Error ? error.message : String(error); throw error; }
  finally {
    await fixture?.close();
    if (child && !exited) child.kill('SIGTERM');
    if (childExit) {
      let timeout;
      try {
        await Promise.race([childExit, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Owned production server shutdown unconfirmed.')), 5000); })]);
        report.serverStopped = true;
      } finally { clearTimeout(timeout); }
    }
    if (writeReport) {
      await mkdir(resultsDirectory, { recursive: true });
      await writeFile(path.join(resultsDirectory, 'production.json'), JSON.stringify(report, null, 2) + '\n');
    }
  }
  console.log(JSON.stringify({ status: report.status, buildId: report.buildId, checks: report.checks.length,
    ...(report.bootstrap ? { bootstrap: report.bootstrap } : {}),
    serverOwned: report.serverOwned, serverStopped: report.serverStopped }));
}

const [section = 'http', option, ...extra] = process.argv.slice(2);
const usage = 'node tests/error-pages/production.mjs [http [--no-report] | bootstrap | layout | --menu]';
assert(!extra.length && (option === undefined || (section === 'http' && option === '--no-report')), usage);
let selected = section;
if (section === '--menu') {
  const menu = createInterface({ input: process.stdin, output: process.stdout });
  try {
    selected = (await menu.question('1. Production HTTP\n2. Slow recovery layout\n3. Production before JavaScript\nChoose a check (Enter to cancel) ')).trim();
  } finally { menu.close(); }
  assert(['', '1', '2', '3'].includes(selected), usage);
  selected = ['', 'http', 'layout', 'bootstrap'][Number(selected)];
}
if (selected === 'http') await runHttp(option !== '--no-report', false);
else if (selected === 'bootstrap') await runHttp(false, true);
else if (selected === 'layout') await runLayout();
else if (selected) assert.fail(usage);
