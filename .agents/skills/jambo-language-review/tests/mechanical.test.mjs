import test from 'node:test';
import assert from 'node:assert/strict';
import {parseCatalog, flattenCatalog, getICUSignature, inspectPair} from '../scripts/mechanical.mjs';

test('parses nested string catalogs and escapes JSON Pointer segments', () => {
  const catalog = parseCatalog('{"a/b":{"~name":"Hello"},"quote":"A \\\"quote\\\""}');
  assert.deepEqual([...flattenCatalog(catalog)], [['/a~1b/~0name', 'Hello'], ['/quote', 'A "quote"']]);
});

test('rejects decoded duplicate keys including escaped spelling and nested duplicates', () => {
  for (const json of ['{"a":"first","a":"second"}', '{"a":"first","\\u0061":"second"}', '{"x":{"a":"1","a":"2"}}']) {
    assert.throws(() => parseCatalog(json), /Duplicate JSON key/);
  }
  assert.doesNotThrow(() => parseCatalog('{"x":{"a":"1"},"y":{"a":"2"}}'));
});

test('rejects invalid JSON, nonobject roots, arrays and non-string leaves', () => {
  for (const json of ['{"a":}', '[]', '"x"', '{"x":["a"]}', '{"x":1}', '{"x":null}', '{"x":true}']) assert.throws(() => parseCatalog(json));
  assert.throws(() => flattenCatalog({x: ["a"]}), /arrays/);
  const deep = `${'{"a":'.repeat(130)}'leaf'${'}'.repeat(130)}`;
  assert.throws(() => parseCatalog(deep.replace("'leaf'", JSON.stringify('leaf'))), /nesting exceeds/);
});

test('interpolation may move but its identity and formatting type are preserved', () => {
  assert.equal(inspectPair('Hello {name}', '{name}, habari').status, 'pass');
  assert.equal(inspectPair('{name}: {count, number}', '{count, number}: {name}').status, 'pass');
  assert.equal(inspectPair('{constructor} {__proto__}', '{__proto__} {constructor}').status, 'pass');
  for (const target of ['Habari', 'Habari {other}', 'Habari {name, number}']) assert.equal(inspectPair('Hello {name}', target).status, 'fail');
  assert.equal(inspectPair('{sum, number, ::currency/USD}', '{sum, number, ::currency/TZS}').status, 'fail');
  assert.equal(inspectPair('{date, date, long}', '{date, time, short}').status, 'fail');
});

test('actual ICU parser handles apostrophe escaping, quoted braces and rich text', () => {
  assert.equal(getICUSignature("It's '{notAnArgument}' and '' {name}").status, 'pass');
  assert.deepEqual(Object.keys(getICUSignature("'{notAnArgument}' {name}").signature.arguments), ['name']);
  assert.equal(inspectPair('<strong>Hello {name}</strong>', '<strong>Habari {name}</strong>').status, 'pass');
  assert.equal(inspectPair('<strong>Hello</strong>', '<em>Habari</em>').status, 'fail');
  for (const message of ['Hello {name', '{n, plural, one {one}}', '<strong>Hello</em>', '{x, select, a {A}}']) assert.equal(getICUSignature(message).status, 'fail');
});

test('plural categories may change; exact branches, other and offsets must survive', () => {
  const source = '{n, plural, =0 {None} one {# item} few {# items} other {# items}}';
  assert.equal(inspectPair(source, '{n, plural, =0 {Hakuna} one {# kitu} other {# vitu}}').status, 'pass');
  for (const target of ['{n, plural, one {# kitu} other {# vitu}}', '{n, plural, =0 {Hakuna} one {# kitu}}', '{n, plural, offset:1 =0 {Hakuna} one {# kitu} other {# vitu}}', '{n, selectordinal, =0 {Hakuna} one {# kitu} other {# vitu}}']) assert.equal(inspectPair(source, target).status, 'fail');
});

test('semantic select choices and required per-branch arguments cannot disappear', () => {
  const source = '{role, select, founder {Ask {name}} staff {Ask the team} other {Ask support}}';
  assert.equal(inspectPair(source, '{role, select, founder {Muulize {name}} staff {Uliza timu} other {Uliza usaidizi}}').status, 'pass');
  assert.equal(inspectPair(source, '{role, select, founder {Uliza timu} staff {Muulize {name}} other {Uliza usaidizi}}').status, 'fail');
  assert.equal(inspectPair(source, '{role, select, founder {Muulize {name}} other {Uliza usaidizi}}').status, 'fail');
  assert.equal(inspectPair('{n, plural, other {# files}}', '{n, plural, other {files}}').status, 'fail');
});

test('nested plural/select branch contracts are compared without enforcing sentence order', () => {
  const source = '{role, select, staff {{n, plural, one {Ask {name} for # file} other {Ask {name} for # files}}} other {Contact us}}';
  const target = '{role, select, other {Wasiliana nasi} staff {{n, plural, other {# faili kutoka kwa {name}} one {# faili kutoka kwa {name}}}}}';
  assert.equal(inspectPair(source, target).status, 'pass');
  assert.equal(inspectPair(source, target.replace('other {# faili kutoka kwa {name}}', 'other {# faili}')).status, 'fail');
});

test('numbers use explicit grouping normalization and do not parse digits inside names', () => {
  assert.equal(inspectPair('Pay 1,250.00 for Form 8879; use 2FA', 'Lipa 1\u202f250 kwa Form 8879; use MFA').status, 'pass');
  assert.equal(inspectPair('Pay 1,250.00', 'Lipa 1,350.00').status, 'fail');
  assert.equal(inspectPair('Balance -10', 'Salio 10').status, 'fail');
  assert.equal(inspectPair('5 files in 5 days', '5 files').checks.numbers, 'fail');
  assert.equal(inspectPair('{n, plural, =0 {None} other {# forms}}', '{n, plural, =0 {Hakuna} other {# fomu}}').checks.numbers, 'pass');
  assert.equal(inspectPair('{n, plural, one {1 item} other {# items}}', '{n, plural, other {# vitu}}').status, 'pass');
});

test('currency codes and symbols are not silently mapped or converted', () => {
  assert.equal(inspectPair('USD 100', '100 USD').status, 'pass');
  assert.equal(inspectPair('USD 100', 'TZS 100').status, 'fail');
  assert.equal(inspectPair('$100', 'USD 100').status, 'fail');
  assert.equal(inspectPair('Pay $5 and $5', 'Lipa $5').checks.currencies, 'fail');
});

test('URLs are preserved and only explicit protected terms are enforced', () => {
  assert.equal(inspectPair('Use https://jambofinance.com/help.', 'Tumia https://jambofinance.com/help').status, 'pass');
  assert.equal(inspectPair('Use https://jambofinance.com/help', 'Tumia https://example.com/help').status, 'fail');
  assert.equal(inspectPair('IRS help', 'Usaidizi', {protectedTerms: ['IRS']}).status, 'fail');
  assert.equal(inspectPair('FIRST help', 'Usaidizi', {protectedTerms: ['IRS']}).status, 'pass');
  assert.equal(inspectPair('Ask IRS; IRS can help', 'Ask IRS', {protectedTerms: ['IRS']}).checks.protectedTerms, 'fail');
  assert.equal(inspectPair('Visit https://example.com and https://example.com', 'Visit https://example.com').checks.urls, 'fail');
  assert.equal(inspectPair('Ask us', 'Uliza', {protectedTerms: ['IRS']}).status, 'pass');
  assert.equal(inspectPair('tax return', 'tamko la kodi').status, 'pass');
});

test('missing ICU dependency is unavailable for structured messages; plain copy remains checkable', () => {
  const root = '/private/tmp/jambo-language-no-installed-parser';
  assert.equal(inspectPair('Hello {name}', 'Habari {name}', {root}).status, 'unavailable');
  assert.equal(inspectPair('Hello {name}', 'Habari {name}', {root}).checks.icu, 'unavailable');
  assert.equal(inspectPair('Hello', 'Habari', {root}).status, 'pass');
});

test('copy heuristics are warnings and never masquerade as linguistic approval', () => {
  const result = inspectPair('Contact us', 'Contact the endpoint');
  assert.equal(result.status, 'pass');
  assert.ok(result.issues.some((item) => item.code === 'COPY_JARGON_REVIEW' && item.severity === 'warning'));
  assert.equal(inspectPair('Hello', 'Hello', {protectedTerms: [null]}).status, 'fail');
});
