import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL, URLSearchParams } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const typescript = requireApp('typescript');
const source = await readFile(path.join(app, 'src/features/authentication/continuation.ts'), 'utf8');
const compiled = typescript.transpileModule(source, { compilerOptions: {
  module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022,
} }).outputText;
const loaded = { exports: {} };
new Function('module', 'exports', compiled)(loaded, loaded.exports);
const { readAuthenticationContinuation, withAuthenticationContinuation, authenticationContinuationForPathname, hasSessionEndNotice } = loaded.exports;

test('one exact implemented account or staff destination is accepted', () => {
  for (const destination of ['/account', '/account/intake', '/account/support', '/staff', '/staff/account',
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
