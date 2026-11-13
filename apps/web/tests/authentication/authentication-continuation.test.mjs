import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath, URL, URLSearchParams } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const ts = requireApp('typescript');
async function compile(file) {
  const result = ts.transpileModule(await readFile(path.join(app, file), 'utf8'), {
    fileName: file, reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  assert.equal(result.diagnostics.filter(item => item.category === ts.DiagnosticCategory.Error).length, 0);
  return result.outputText;
}
function evaluate(source, dependencies) {
  const loaded = { exports: {} };
  new Function('module', 'exports', 'require', source)(loaded, loaded.exports, name => {
    assert(Object.hasOwn(dependencies, name), `Unexpected redirect dependency: ${name}`);
    return dependencies[name];
  });
  return loaded.exports;
}
const identifiers = evaluate(await compile('src/lib/route-identifiers.ts'), {});
const clientRoutes = evaluate(await compile('src/features/tax-filing-cases/client-routes.ts'), {
  '../../lib/route-identifiers': identifiers,
});
const continuation = evaluate(await compile('src/features/authentication/continuation.ts'), {
  '../tax-filing-cases/client-routes': clientRoutes,
});

describe('Continuation', () => {
  const { readAuthenticationContinuation, withAuthenticationContinuation, authenticationContinuationForPathname, hasSessionEndNotice } = continuation;

  test('same-tab recovery accepts a single flag and never adds a work target to the sign-in URL', () => {
    const { hasClientRecovery, withClientRecovery } = continuation;
    assert.equal(withClientRecovery('/sign-in'), '/sign-in?resume=1');
    assert.equal(withClientRecovery('/sign-in?notice=session-ended'), '/sign-in?notice=session-ended&resume=1');
    assert.equal(hasClientRecovery(new URLSearchParams('resume=1')), true);
    for (const query of ['', 'resume=', 'resume=0', 'resume=2', 'resume=1&resume=1', 'resume=1&resume=0']) {
      assert.equal(hasClientRecovery(new URLSearchParams(query)), false, query);
    }
  });

  test('one exact implemented client or staff destination is accepted', () => {
    for (const destination of ['/dashboard', '/dashboard/intake', '/account', '/account/support', '/staff', '/staff/account',
      '/staff/administration/members', '/staff/administration/invitations',
      '/staff/administration/removal-requests', '/staff/work/conversations', '/staff/work/general-support',
      '/staff/work/conversations/11111111-1111-4111-8111-111111111111',
      '/staff/work/general-support/11111111-1111-4111-8111-111111111111',
      '/account/support/11111111-1111-4111-8111-111111111111']) {
      const parameters = new URLSearchParams({ next: destination });
      assert.equal(readAuthenticationContinuation(parameters), destination);
      assert.equal(readAuthenticationContinuation(new URLSearchParams(parameters.toString())), destination);
      assert.equal(authenticationContinuationForPathname(destination), destination);
    }
  });

  test('missing, empty and duplicated next values provide no continuation', () => {
    for (const query of ['', 'next=', 'next=/staff&next=/staff', 'next=/account&next=/staff',
      'next=&next=/account', 'next=/account&n%65xt=/staff']) {
      assert.equal(readAuthenticationContinuation(new URLSearchParams(query)), null, query);
    }
  });

  test('client case conversation continuation preserves one exact version-four destination', () => {
    for (const id of ['11111111-1111-4111-8111-111111111111', 'ABCDEFAB-1234-4ABC-A123-ABCDEFABCDEF']) {
      const destination = `/dashboard/tax-filing-cases/${id.toLowerCase()}/conversation`;
      const legacy = `/account/tax-filing-cases/${id}/conversation`;
      const intake = `/dashboard/tax-filing-cases/${id}/intake`;
      assert.equal(authenticationContinuationForPathname(legacy), destination);
      assert.equal(readAuthenticationContinuation(new URLSearchParams({ next: legacy })), destination);
      assert.equal(readAuthenticationContinuation(new URLSearchParams({ next: intake })), intake.toLowerCase());
      assert.equal(authenticationContinuationForPathname('/account/intake'), '/dashboard/intake');
      for (const locale of ['en', 'sw']) {
        const link = withAuthenticationContinuation(`/${locale}/sign-in`, destination);
        assert.equal(new URL(link, 'https://example.invalid').searchParams.get('next'), destination);
      }
      for (const suffix of ['/', '/extra', '?role=admin', '#private', '\n', '\r', '\u2028', '\u2029']) {
        for (const pathname of [destination, legacy, intake]) {
          assert.equal(authenticationContinuationForPathname(pathname + suffix), null, JSON.stringify(suffix));
        }
      }
      assert.equal(readAuthenticationContinuation(new URLSearchParams(`next=${encodeURIComponent(destination)}&next=${encodeURIComponent(destination)}`)), null);
      for (const prefix of ['/en', '/sw', 'https://example.invalid', '/..']) {
        assert.equal(authenticationContinuationForPathname(prefix + destination), null);
      }
    }
  });

  test('client case continuation rejects invalid identifiers and encoded or partial paths', () => {
    for (const id of ['', 'not-a-case', '11111111-1111-3111-8111-111111111111',
      '11111111-1111-4111-7111-111111111111', '%31%31%31%31%31%31%31%31-1111-4111-8111-111111111111']) {
      assert.equal(authenticationContinuationForPathname(`/account/tax-filing-cases/${id}/conversation`), null);
      assert.equal(authenticationContinuationForPathname(`/dashboard/tax-filing-cases/${id}/conversation`), null);
      assert.equal(authenticationContinuationForPathname(`/dashboard/tax-filing-cases/${id}/intake`), null);
    }
    for (const value of ['/account/tax-filing-cases', '/account/tax-filing-cases/11111111-1111-4111-8111-111111111111',
      '/ACCOUNT/tax-filing-cases/11111111-1111-4111-8111-111111111111/conversation',
      '/account/tax-filing-cases/../conversation', '//foreign.invalid/account/tax-filing-cases/11111111-1111-4111-8111-111111111111/conversation',
      '%2Faccount%2Ftax-filing-cases%2F11111111-1111-4111-8111-111111111111%2Fconversation']) {
      assert.equal(readAuthenticationContinuation(new URLSearchParams({ next: value })), null, value);
    }
  });

  test('absolute, protocol-relative, prefixed and partial routes cannot become navigation', () => {
    for (const next of ['https://foreign.invalid/account', 'https://jambofinance.com/account',
      '//foreign.invalid/account', '///staff', 'javascript:alert(1)', 'data:text/html,private',
      'account', '/account/', '/ACCOUNT', '/en/account', '/sw/staff', '/account/intake/extra',
      '/staff/account/extra', '/staff-account', '/staff?role=admin', '/account#details',
      '/staff/../account', '/account;private', '/\\foreign.invalid', '\\staff',
      ' /account', '/account ', '/account\n', '/staff\t', '/account\u0000']) {
      assert.equal(readAuthenticationContinuation(new URLSearchParams({ next })), null, JSON.stringify(next));
    }
  });

  test('unknown staff pages, invalid case IDs and encoded nested destinations remain rejected', () => {
    for (const destination of ['/staff/administration', '/staff/private',
      '/staff/work/conversations/not-a-case', '/staff/work/conversations/11111111-1111-4111-8111-111111111111/extra',
      '/staff/work/conversations/11111111-1111-4111-8111-111111111111?email=private',
      '/staff/work/conversations/%31%31%31%31%31%31%31%31-1111-4111-8111-111111111111']) {
      assert.equal(authenticationContinuationForPathname(destination), null, destination);
    }
  });

  test('only one exact session-end notice is consumed', () => {
    assert.equal(hasSessionEndNotice(new URLSearchParams('notice=session-ended')), true);
    for (const query of ['', 'notice=', 'notice=expired', 'notice=session-ended&notice=session-ended',
      'notice=session-ended&notice=other', 'notice=%2573ession-ended']) {
      assert.equal(hasSessionEndNotice(new URLSearchParams(query)), false, query);
    }
  });

  test('support continuations accept only exact implemented ticket destinations', () => {
    for (const prefix of ['/staff/work/general-support', '/account/support']) {
      for (const suffix of ['/', '/new', '/not-a-ticket', '/11111111-1111-4111-8111-111111111111/extra',
        '/11111111-1111-4111-8111-111111111111?email=private',
        '/%31%31%31%31%31%31%31%31-1111-4111-8111-111111111111', '/..', '#private']) {
        assert.equal(authenticationContinuationForPathname(prefix + suffix), null);
      }
    }
  });

  test('legacy dynamic destinations retain their existing UUID rules and reject trailing controls', () => {
    for (const prefix of ['/staff/work/conversations', '/staff/work/general-support', '/account/support']) {
      for (const id of ['11111111-1111-4111-8111-111111111111',
        '11111111-1111-3111-7111-111111111111', 'ABCDEFAB-1234-4ABC-A123-ABCDEFABCDEF']) {
        const destination = `${prefix}/${id}`;
        assert.equal(authenticationContinuationForPathname(destination), destination);
        assert.equal(readAuthenticationContinuation(new URLSearchParams({ next: destination })), destination);
        for (const suffix of ['\n', '\r', '\r\n', '\u2028', '\u2029', '\u0000']) {
          const malformed = destination + suffix;
          const parameters = new URLSearchParams({ next: malformed });
          const description = JSON.stringify(malformed);
          assert.equal(authenticationContinuationForPathname(malformed), null, description);
          assert.equal(readAuthenticationContinuation(parameters), null, description);
          assert.equal(readAuthenticationContinuation(new URLSearchParams(parameters.toString())), null, description);
        }
      }
    }
  });

  test('legacy dynamic next values reject encoded and nested-encoded line endings', () => {
    for (const prefix of ['/staff/work/conversations', '/staff/work/general-support', '/account/support']) {
      const destination = `${prefix}/11111111-1111-4111-8111-111111111111`;
      const encodedDestination = encodeURIComponent(destination);
      assert.equal(readAuthenticationContinuation(new URLSearchParams(`next=${encodedDestination}`)), destination);
      for (const encodedEnding of ['%0A', '%0D', '%0D%0A', '%E2%80%A8', '%E2%80%A9', '%00']) {
        const doubleEncodedEnding = encodedEnding.replaceAll('%', '%25');
        for (const query of [`next=${encodedDestination}${encodedEnding}`, `next=${encodedDestination}${doubleEncodedEnding}`]) {
          assert.equal(readAuthenticationContinuation(new URLSearchParams(query)), null, query);
        }
      }
    }
  });

  test('encoded slashes, controls and nested encoding cannot escape exact destination matching', () => {
    for (const query of ['next=%2F%2Fforeign.invalid', 'next=%5C%5Cforeign.invalid',
      'next=%252Fstaff', 'next=%252F%252Fforeign.invalid', 'next=%2Fstaff%3Frole%3Dadmin',
      'next=%2Faccount%23details', 'next=%2Fstaff%0A', 'next=%2Faccount%00',
      'next=%2Fstaff%2F..%2Faccount', 'next=%2Fstaff%252Faccount']) {
      assert.equal(readAuthenticationContinuation(new URLSearchParams(query)), null, query);
    }
  });

  test('only the validated continuation is copied into normal Auth navigation', () => {
    const incoming = new URLSearchParams('next=%2Fstaff%2Faccount&token=reset-secret&invitation=invite-secret&email=private');
    const continuation = readAuthenticationContinuation(incoming);
    assert.equal(withAuthenticationContinuation('/sign-in', continuation), '/sign-in?next=%2Fstaff%2Faccount');
    assert.equal(withAuthenticationContinuation('/setup-authenticator', continuation),
      '/setup-authenticator?next=%2Fstaff%2Faccount');
    assert.equal(withAuthenticationContinuation('/sign-in', null), '/sign-in');
  });

  test('legacy verification callbacks retain the fixed return instruction and safe next only', () => {
    const continuation = readAuthenticationContinuation(new URLSearchParams({ next: '/staff' }));
    for (const locale of ['en', 'sw']) {
      const destination = withAuthenticationContinuation(`/${locale}/verify-email?onboarding=sign-in`, continuation);
      const parsed = new URL(destination, 'https://fixture.example.test');
      assert.equal(parsed.pathname, `/${locale}/verify-email`);
      assert.deepEqual([...parsed.searchParams], [['onboarding', 'sign-in'], ['next', '/staff']]);
    }
  });
});

describe('Legacy setup redirect', async () => {
  const page = evaluate(await compile('src/app/[locale]/(authentication)/setup-complete/page.tsx'), {
    'next-intl': { hasLocale: requireApp('next-intl').hasLocale },
    'next/navigation': {
      redirect(destination) { throw Object.assign(new Error('redirect'), { destination }); },
      notFound() { throw new Error('not-found'); },
    },
    '@/features/authentication/continuation': continuation,
    '@/localization/routing': { routing: { locales: ['en', 'sw'] } },
  }).default;

  test('old completion bookmarks redirect to the localized Dashboard without rendering a summary', async () => {
    for (const locale of ['en', 'sw']) {
      await assert.rejects(page({ params: Promise.resolve({ locale }), searchParams: Promise.resolve({}) }),
        error => error.destination === `/${locale}/dashboard`);
    }
  });

  test('legacy completion entry preserves only one supported continuation', async () => {
    for (const locale of ['en', 'sw']) {
      for (const [next, destination] of [
        ['/account/intake', '/dashboard/intake'],
        ['/staff/account', '/staff/account'],
        ['/account/tax-filing-cases/11111111-1111-4111-8111-111111111111/conversation',
          '/dashboard/tax-filing-cases/11111111-1111-4111-8111-111111111111/conversation'],
      ]) {
        await assert.rejects(page({ params: Promise.resolve({ locale }),
          searchParams: Promise.resolve({ next, token: 'synthetic-private', email: 'synthetic@example.invalid' }) }),
        error => error.destination === `/${locale}${destination}`);
      }
      for (const next of [['/account', '/staff'], 'https://foreign.invalid', '//foreign.invalid',
        '/staff?role=admin', '%2Fstaff', '/staff\n']) {
        await assert.rejects(page({ params: Promise.resolve({ locale }), searchParams: Promise.resolve({ next }) }),
          error => error.destination === `/${locale}/dashboard`);
      }
    }
  });

  test('unsupported locale cannot become part of a completion redirect', async () => {
    await assert.rejects(page({ params: Promise.resolve({ locale: 'invalid' }), searchParams: Promise.resolve({}) }),
      { message: 'not-found' });
  });
});

describe('Legacy client work routes', async () => {
  const dependencies = {
    'next-intl': { hasLocale: requireApp('next-intl').hasLocale },
    'next/navigation': {
      redirect(destination) { throw Object.assign(new Error('redirect'), { destination }); },
      notFound() { throw new Error('not-found'); },
    },
    '@/features/tax-filing-cases/client-routes': clientRoutes,
    '@/localization/routing': { routing: { locales: ['en', 'sw'] } },
    '@/lib/route-identifiers': identifiers,
  };
  const intake = evaluate(await compile('src/app/[locale]/(client)/account/intake/page.tsx'), dependencies).default;
  const conversation = evaluate(await compile(
    'src/app/[locale]/(client)/account/tax-filing-cases/[caseId]/conversation/page.tsx'), dependencies).default;

  test('old localized Intake and conversation bookmarks lead to the corresponding Dashboard routes', async () => {
    const caseId = 'ABCDEFAB-1234-4ABC-A123-ABCDEFABCDEF';
    for (const locale of ['en', 'sw']) {
      await assert.rejects(intake({ params: Promise.resolve({ locale }) }),
        error => error.destination === `/${locale}${clientRoutes.clientIntakePath}`);
      await assert.rejects(conversation({ params: Promise.resolve({ locale, caseId }) }),
        error => error.destination === `/${locale}${clientRoutes.clientCaseConversationPath(caseId)}`);
      await assert.rejects(conversation({ params: Promise.resolve({ locale, caseId: caseId + '\n' }) }),
        { message: 'not-found' });
    }
    await assert.rejects(intake({ params: Promise.resolve({ locale: '../sign-in' }) }), { message: 'not-found' });
  });
});
