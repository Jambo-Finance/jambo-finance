import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { URL, URLSearchParams } from 'node:url';

const { Event, EventTarget } = globalThis;
const require = createRequire(import.meta.url);
const ts = require('typescript');
const jsxRuntime = require('react/jsx-runtime');
const labels = { registration: 'Get started', dashboard: 'Go to dashboard', setup: 'Finish account setup',
  signIn: 'Sign in again', returningSignIn: 'Sign in' };
const signInHistoryKey = 'jambo-finance-has-signed-in';

async function loadPublicComponent(path, imports, globals = {}) {
  const source = await readFile(new URL('../../src/' + path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    fileName: path,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const loaded = { exports: {} };
  new Function('module', 'exports', 'require', 'document', 'BroadcastChannel', 'window', outputText)(loaded, loaded.exports, name => {
    if (name === 'react/jsx-runtime') return jsxRuntime;
    assert.ok(Object.hasOwn(imports, name), name);
    return imports[name];
  }, globals.document, globals.BroadcastChannel, globals.window);
  return loaded.exports;
}

async function fixture({ hasHistory = false, storageBlocked = false } = {}) {
  let entry;
  let effect;
  let hydrated = false;
  let unsubscribeFromHistory;
  let historyNotifications = 0;
  const requests = [];
  const document = new EventTarget();
  document.hidden = false;
  const window = new EventTarget();
  const storedValues = new Map(hasHistory ? [[signInHistoryKey, '1']] : []);
  const localStorage = {
    getItem: key => storedValues.get(key) ?? null,
    setItem: (key, value) => storedValues.set(key, value),
  };
  Object.defineProperty(window, 'localStorage', { get() {
    if (storageBlocked) throw new Error('Storage access blocked');
    return localStorage;
  } });
  const signInHistory = await loadPublicComponent('features/authentication/returning-browser.ts', {}, { window });
  const react = {
    createContext: value => ({ value }),
    useState(initial) { entry ??= initial; return [entry, value => { entry = value; }]; },
    useEffect(callback) { effect = callback; },
    useContext: context => context.value,
    useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot) {
      if (!hydrated) return getServerSnapshot();
      unsubscribeFromHistory ??= subscribe(() => { historyNotifications++; });
      return getSnapshot();
    },
  };
  const Link = () => null;
  const continuation = {
    defaultAuthenticationContinuation: '/dashboard',
    withAuthenticationContinuation: (href, next) => href + (href.includes('?') ? '&' : '?') + new URLSearchParams({ next }),
  };
  const publicEntry = await loadPublicComponent('components/public/entry-context.tsx', {
    react,
    '@/features/authentication/continuation': continuation,
    '@/features/authentication/returning-browser': signInHistory,
    '@/features/staff-session/controller': { sessionChangeChannel: 'test-session-change' },
    '@/features/staff-session/http-client': {
      createAccountSessionHttpPort: () => ({ status(signal) {
        return new Promise((resolve, reject) => requests.push({ resolve, reject, signal }));
      } }),
    },
    '@/localization/navigation': { Link },
  }, { document });
  const landingEntry = await loadPublicComponent(
    'app/[locale]/(public)/_components/landing-entry.tsx', {
      react,
      '@/components/public/entry-context': publicEntry,
      '@/features/authentication/continuation': continuation,
      '@/localization/navigation': { Link },
    },
  );
  const { GetStartedButton } = await loadPublicComponent(
    'app/[locale]/(public)/_components/get-started-button.tsx', {
      '@/components/controls/button': { Button: () => null },
      './landing-entry': landingEntry,
    },
  );
  const landing = landingEntry.LandingEntryProvider({ labels });
  const entryLabels = landing.props.children;
  entryLabels.type.value = entryLabels.props.value;
  const reader = landing.type(landing.props);
  function renderEntry() {
    const state = reader.type(reader.props);
    state.type.value = state.props.value;
  }
  function dashboard(reserveSpace) {
    renderEntry();
    return publicEntry.DashboardNavigationLink({ locale: 'sw', children: 'Muhtasari', reserveSpace });
  }
  function buttons() {
    renderEntry();
    return ['Hero signup helper', 'Closing signup helper'].map(registrationHelper => {
      const [control, helperElement] = GetStartedButton({ registrationHelper }).props.children;
      const linkElement = control.props.children.props.children;
      const link = linkElement.type(linkElement.props);
      const helper = helperElement.type(helperElement.props);
      assert.equal(link.props.prefetch, false);
      const labelOptions = link.props.children[0].props.children;
      assert.deepEqual(labelOptions.map(option => option.props.children), Object.values(labels));
      const visibleLabels = labelOptions.filter(option => !option.props['aria-hidden']);
      assert.equal(visibleLabels.length, 1);
      return { href: link.props.href, label: visibleLabels[0].props.children, signupHidden: Boolean(helper.props['aria-hidden']) };
    });
  }
  const initialButtons = buttons();
  hydrated = true;
  const stopStatus = effect();
  return { initialButtons, buttons, dashboard, document, requests, signInHistory, storedValues,
    get historyNotifications() { return historyNotifications; },
    clearStorage() {
      storedValues.clear();
      window.dispatchEvent(Object.assign(new Event('storage'), { key: null, storageArea: localStorage }));
    },
    unmount() { stopStatus(); unsubscribeFromHistory?.(); },
  };
}

describe('Homepage entry', () => {
  test('both actions share one read and use confirmed access to choose the destination', async t => {
    for (const [state, href, label, signupHidden] of [
      ['active', '/dashboard', labels.dashboard, true],
      ['warning', '/dashboard', labels.dashboard, true],
      ['setup-required', '/sign-in?next=%2Fdashboard', labels.setup, true],
      ['signed-out', '/register', labels.registration, false],
      ['locked', '/sign-in?notice=session-ended&next=%2Fdashboard', labels.signIn, true],
      ['reauthentication-required', '/sign-in?notice=session-ended&next=%2Fdashboard', labels.signIn, true],
      ['recovery-restricted', '/sign-in?notice=session-ended&next=%2Fdashboard', labels.signIn, true],
      ['unavailable', '/register', labels.registration, false],
    ]) {
      const f = await fixture();
      t.after(f.unmount);
      assert.deepEqual(f.buttons(), Array(2).fill({ href: '/register', label: labels.registration, signupHidden: false }));
      assert.equal(f.dashboard(false), null);
      assert.equal(f.dashboard(true).props['aria-hidden'], 'true');
      assert.equal(f.requests.length, 1);
      f.requests[0].resolve({ state });
      await setImmediate();
      assert.deepEqual(f.buttons(), Array(2).fill({ href, label, signupHidden }));
      if (state === 'active' || state === 'warning') {
        for (const reserveSpace of [true, false]) {
          const link = f.dashboard(reserveSpace);
          assert.equal(link.props.href, '/dashboard');
          assert.equal(link.props.locale, 'sw');
          assert.equal(link.props.prefetch, false);
        }
      } else {
        assert.equal(f.dashboard(false), null);
        assert.equal(f.dashboard(true).props.href, undefined);
      }
      assert.equal(f.requests.length, 1);
    }
  });

  test('foreground refresh ignores a stale admitted response and falls back when access cannot be checked', async t => {
    const f = await fixture();
    t.after(f.unmount);
    f.document.hidden = true;
    f.document.dispatchEvent(new Event('visibilitychange'));
    assert.equal(f.requests[0].signal.aborted, true);
    f.document.hidden = false;
    f.document.dispatchEvent(new Event('visibilitychange'));
    f.requests[1].reject(new Error('Unavailable'));
    f.requests[0].resolve({ state: 'active' });
    await setImmediate();
    assert.equal(f.buttons()[0].href, '/register');
  });

  test('a remembered browser offers plain sign-in after hydration without an extra status read', async t => {
    for (const [state, href, label] of [
      ['signed-out', '/sign-in', labels.returningSignIn],
      ['unavailable', '/sign-in', labels.returningSignIn],
      ['active', '/dashboard', labels.dashboard],
      ['setup-required', '/sign-in?next=%2Fdashboard', labels.setup],
      ['reauthentication-required', '/sign-in?notice=session-ended&next=%2Fdashboard', labels.signIn],
    ]) {
      const f = await fixture({ hasHistory: true });
      t.after(f.unmount);
      assert.deepEqual(f.initialButtons, Array(2).fill({ href: '/register', label: labels.registration, signupHidden: false }));
      assert.deepEqual(f.buttons(), Array(2).fill({ href: '/sign-in', label: labels.returningSignIn, signupHidden: true }));
      assert.equal(f.dashboard(false), null);
      assert.equal(f.requests.length, 1);
      f.requests[0].resolve({ state });
      await setImmediate();
      assert.deepEqual(f.buttons(), Array(2).fill({ href, label, signupHidden: true }));
      assert.equal(f.dashboard(false)?.props.href, state === 'active' ? '/dashboard' : undefined);
      assert.equal(f.requests.length, 1);
    }
  });

  test('the homepage reacts to the single sign-in marker being written or cleared and tolerates blocked storage', async t => {
    const f = await fixture();
    t.after(f.unmount);
    assert.equal(f.buttons()[0].href, '/register');
    f.requests[0].resolve({ state: 'signed-out' });
    await setImmediate();
    f.signInHistory.rememberSuccessfulSignIn();
    f.signInHistory.rememberSuccessfulSignIn();
    assert.deepEqual([...f.storedValues], [[signInHistoryKey, '1']]);
    assert.equal(f.historyNotifications, 1);
    assert.equal(f.buttons()[0].href, '/sign-in');
    f.clearStorage();
    assert.equal(f.historyNotifications, 2);
    assert.equal(f.buttons()[0].href, '/register');
    assert.equal(f.requests.length, 1);

    const blocked = await fixture({ hasHistory: true, storageBlocked: true });
    t.after(blocked.unmount);
    blocked.signInHistory.rememberSuccessfulSignIn();
    assert.equal(blocked.buttons()[0].href, '/register');
    blocked.requests[0].reject(new Error('Unavailable'));
    await setImmediate();
    assert.equal(blocked.buttons()[0].href, '/register');
    assert.equal(blocked.requests.length, 1);
  });

  test('applies the wallpaper only to the FAQ and keeps its localized answers and Help link visible', async () => {
    const Link = () => null;
    const { LandingContinuation } = await loadPublicComponent(
      'app/[locale]/(public)/_components/continuation/continuation.tsx',
      {
        '../get-started-button': { GetStartedButton: () => null },
        '../journey/journey': { Journey: () => null },
        '@/components/imagery/client-at-home': { ClientAtHomeImage: () => null },
        '@/features/public-tax-estimate/estimate-preview-callout': { EstimatePreviewCallout: () => null },
        '@/localization/navigation': { Link },
      },
    );

    for (const locale of ['en', 'sw']) {
      const catalog = JSON.parse(await readFile(new URL(`../../message-catalogs/${locale}.json`, import.meta.url), 'utf8'));
      const labels = catalog.Landing.Continuation;
      const continuation = LandingContinuation({ locale, labels });
      const sections = continuation.props.children;
      assert.doesNotMatch(continuation.props.className, /\bpublic-wallpaper-scope\b/);
      const patternedSections = sections.filter(section => /\bpublic-wallpaper-scope\b/.test(section.props.className));
      assert.deepEqual(patternedSections.map(section => section.props.id), ['welcome-faq']);
      const [faq] = patternedSections;
      const [heading, grid, help] = faq.props.children.props.children;
      assert.equal(faq.props['aria-labelledby'], heading.props.id);
      assert.equal(heading.props.children, labels.FAQ.heading);
      assert.equal(grid.props.children.length, 5);
      for (const [index, card] of grid.props.children.entries()) {
        const [question, answer] = card.props.children;
        const expected = Object.values(labels.FAQ.Questions)[index];
        assert.equal(card.type, 'article');
        assert.match(card.props.className, /\bpublic-glass-surface\b/);
        assert.deepEqual([question.type, question.props.children], ['h3', expected.question]);
        assert.deepEqual([answer.type, answer.props.children], ['p', expected.answer]);
      }
      assert.equal(help.type, Link);
      assert.equal(help.props.href, '/help');
      assert.equal(help.props.locale, locale);
      assert.equal(help.props.children, labels.FAQ.moreHelp);
    }
  });

  test('enhances a still that finished before hydration and falls back when it failed', async () => {
    const { JourneyArtwork } = await loadPublicComponent(
      'app/[locale]/(public)/_components/journey/artwork.tsx',
      {
        react: {
          useCallback: callback => callback,
          useEffect: () => {},
          useId: () => 'scene',
          useRef: current => ({ current }),
          useState: initial => {
            const index = stateIndex++;
            if (index === state.length) state.push(initial);
            return [state[index], update => {
              state[index] = typeof update === 'function' ? update(state[index]) : update;
            }];
          },
        },
        './artwork-data': { journeyArtwork: { register: {
          size: [480, 480], patch: [0, 0, 480, 480], details: [],
        } } },
      },
    );
    const state = [];
    let stateIndex = 0;
    function render() {
      stateIndex = 0;
      return JourneyArtwork({ scene: 'register', sizes: '240px', sources: {
        avif: '/still.avif 480w', webp: '/still.webp 480w',
      } });
    }

    let tree = render();
    const image = tree.props.children[0].props.children[2];
    assert.equal(image.type, 'img');
    assert.equal(tree.props.children[1], false);
    image.props.ref({ complete: true, currentSrc: '/still.avif', naturalWidth: 480,
      isConnected: true, decode: async () => {} });
    await setImmediate();
    tree = render();
    assert.equal(tree.props.children[1].type, 'svg');
    assert.equal(tree.props['data-journey-assets'], 'loading');

    state.length = 0;
    tree = render();
    tree.props.children[0].props.children[2].props.ref({
      complete: true, currentSrc: '/still.avif', naturalWidth: 0,
    });
    tree = render();
    assert.equal(tree.props.children[0].props.children[0], false);
    assert.equal(tree.props.children[0].props.children[1].props.srcSet, '/still.webp 480w');
    assert.equal(tree.props.children[1], false);
    assert.equal(tree.props['data-journey-assets'], 'unavailable');
  });
});

describe('Shared public page shell', () => {
  test('lists only approved localized public pages in the sitemap', async () => {
    const alternates = await loadPublicComponent('components/public/page-alternates.ts', {});
    const { default: sitemap } = await loadPublicComponent('app/sitemap.ts', {
      '@/components/public/page-alternates': alternates,
      '@/localization/routing': { routing: { locales: ['en', 'sw'] } },
    });

    assert.deepEqual(sitemap().map(({ url }) => url), [
      'https://jambofinance.com/en',
      'https://jambofinance.com/en/about',
      'https://jambofinance.com/en/help',
      'https://jambofinance.com/sw',
      'https://jambofinance.com/sw/about',
      'https://jambofinance.com/sw/help',
    ]);
  });

  test('uses the reviewed flags and locale names in both public language placements', async () => {
    const react = {
      useEffect: () => {},
      useRef: current => ({ current }),
      useState: initial => [initial, () => {}],
    };
    const navigation = {
      publicLanguageNames: { en: { name: 'English', lang: 'en' }, sw: { name: 'Kiswahili', lang: 'sw-TZ' } },
      useLocaleChange: () => changeLocale,
    };
    const localeChanges = [];
    const changeLocale = locale => localeChanges.push(locale);
    const routing = { routing: { locales: ['en', 'sw'] } };
    const publicLanguage = await loadPublicComponent('components/public/language-selector.tsx', {
      react,
      'lucide-react': { ChevronDownIcon: () => null },
      '@/components/navigation/language-selector': navigation,
      '@/localization/routing': routing,
    });
    const Select = () => null;
    const SelectTrigger = () => null;
    const SelectContent = () => null;
    const options = await loadPublicComponent('components/public/language-options.tsx', {
      './language-selector': publicLanguage,
      '@/components/navigation/language-selector': navigation,
      '@/components/ui/select': { Select, SelectTrigger, SelectContent, SelectItem: () => null, SelectValue: () => null },
      '@/localization/routing': routing,
    });
    for (const [currentLocale, flag, name] of [['en', '🇺🇸', 'English'], ['sw', '🇹🇿', 'Kiswahili']]) {
      for (const placement of ['header', 'menu']) {
        const props = { currentLocale, label: 'Page language', placement };
        const closed = publicLanguage.PublicLanguageSelector(props);
        assert.equal(closed.props.role, 'combobox');
        assert.equal(closed.props['aria-expanded'], false);
        assert.equal(closed.props['aria-label'], 'Page language, ' + name);
        assert.equal(closed.props['data-placement'], placement);
        const value = publicLanguage.PublicLanguageValue({ locale: currentLocale });
        assert.equal(value.props.children[1].props.children, name);
        assert.equal(publicLanguage.PublicLanguageFlag(value.props.children[0].props).props.children, flag);
        closed.props.onKeyDown({ key: currentLocale === 'en' ? 'k' : 'e' });

        const control = options.default({ ...props, onChange: changeLocale });
        assert.equal(control.type, Select);
        assert.equal(control.props.value, currentLocale);
        assert.equal(control.props.onValueChange, changeLocale);
        assert.equal(control.props.defaultOpen, true);
        const [trigger, content] = control.props.children;
        assert.equal(trigger.type, SelectTrigger);
        assert.equal(trigger.props['data-placement'], placement);
        assert.equal(trigger.props['aria-label'], 'Page language, ' + name);
        assert.equal(content.type, SelectContent);
        assert.equal(content.props.position, 'popper');
        assert.deepEqual(content.props.children.map(item => item.props.value), ['en', 'sw']);
      }
    }
    assert.deepEqual(localeChanges, ['sw', 'sw', 'en', 'en']);
  });

  test('keeps the featured Blog article at the same path in both locales', async () => {
    const { featuredArticle, featuredArticleHref } = await loadPublicComponent(
      'app/[locale]/(public)/blog/articles.ts', {},
    );
    const { getPublicPageAlternates } = await loadPublicComponent(
      'components/public/page-alternates.ts', {},
    );
    for (const locale of ['en', 'sw']) {
      const catalog = JSON.parse(await readFile(new URL(
        '../../message-catalogs/blog/' + locale + '.json', import.meta.url,
      ), 'utf8'));
      const article = catalog[featuredArticle.messageKey];
      assert.ok(article.title && article.summary && article.imageAlt);
      assert.match(article.markdown, /^## /m);
      assert.deepEqual(getPublicPageAlternates(locale, featuredArticleHref.slice(1)), {
        canonical: '/' + locale + featuredArticleHref,
        languages: { en: '/en' + featuredArticleHref, 'sw-TZ': '/sw' + featuredArticleHref },
      });
    }
  });

  test('keeps the localized chrome, main landmark and skip link wired to each page', async () => {
    const PublicHeader = () => null;
    const PublicFooter = () => null;
    const { PublicPageShell } = await loadPublicComponent('components/public/page-shell.tsx', {
      'server-only': {},
      './header': { PublicHeader },
      './footer': { PublicFooter },
      './page-shell.css': {},
    });

    for (const locale of ['en', 'sw']) {
      const publicLabels = {
        header: { home: 'Home label' },
        navigation: { home: 'Home', blog: 'Blog', help: 'Help' },
        footer: { Accessibility: { skipToContent: 'Skip to content' } },
      };
      for (const currentPage of ['about', 'help', 'blog']) {
        const headingId = currentPage + '-heading';
        const heading = jsxRuntime.jsx('h1', { id: headingId, tabIndex: -1 });
        const shell = PublicPageShell({
          locale, currentPage, headingId, labels: publicLabels, className: 'page',
          mainClassName: 'content', footerClassName: 'footer-tone', children: heading,
        });
        const [skip, header, main, footer] = shell.props.children;
        assert.equal(shell.props.className, 'public-page public-page-shell public-wallpaper-scope page');
        assert.equal(skip.props.href, '#' + headingId);
        assert.equal(skip.props.children, publicLabels.footer.Accessibility.skipToContent);
        assert.equal(header.type, PublicHeader);
        assert.equal(header.props.howItWorksHref, '/' + locale + '#welcome-begin');
        assert.equal(header.props.appearance, 'surface');
        assert.equal(main.type, 'main');
        assert.equal(main.props['aria-labelledby'], headingId);
        assert.equal(main.props.className, 'content');
        assert.equal(main.props.children, heading);
        assert.equal(footer.type, PublicFooter);
        assert.equal(footer.props.homeHref, '/' + locale);
        assert.equal(footer.props.className, 'footer-tone');
        for (const component of [header, footer]) {
          assert.equal(component.props.currentLocale, locale);
          assert.equal(component.props.currentPage, currentPage);
        }
      }
    }
  });
});
