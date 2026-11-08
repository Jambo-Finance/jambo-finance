/** Deterministic catalog/message checks. A pass is not a linguistic approval. */
import {createRequire} from 'node:module';
import {existsSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export class CatalogParseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CatalogParseError';
  }
}

const pointerPart = (value) => value.replace(/~/g, '~0').replace(/\//g, '~1');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Arrays and non-string leaves are deliberately unsupported by this project's catalogs. */
export function flattenCatalog(catalog) {
  if (!isObject(catalog)) throw new CatalogParseError('A catalog must be a JSON object.');
  const result = new Map();
  function visit(object, path, depth) {
    if (depth > 128) throw new CatalogParseError('Catalog nesting exceeds 128 levels.');
    for (const [key, value] of Object.entries(object)) {
      const pointer = `${path}/${pointerPart(key)}`;
      if (typeof value === 'string') result.set(pointer, value);
      else if (isObject(value)) visit(value, pointer, depth + 1);
      else throw new CatalogParseError(`Expected a string or nested object at ${pointer}; arrays and other leaf types are unsupported.`);
    }
  }
  visit(catalog, '', 0);
  return result;
}

/** JSON.parse alone silently keeps the final duplicate key, so scan decoded keys as well. */
export function parseCatalog(text) {
  if (typeof text !== 'string') throw new CatalogParseError('Catalog input must be JSON text.');
  let catalog;
  try { catalog = JSON.parse(text); }
  catch (error) { throw new CatalogParseError(`Invalid catalog JSON: ${error.message}`); }
  let cursor = 0;
  const skip = () => { while (/\s/.test(text[cursor] ?? '') && cursor < text.length) cursor += 1; };
  function string() {
    const start = cursor++;
    while (cursor < text.length) {
      if (text[cursor] === '\\') { cursor += 2; continue; }
      if (text[cursor++] === '"') return JSON.parse(text.slice(start, cursor));
    }
    throw new CatalogParseError('Unterminated JSON string.');
  }
  function scan(path, depth) {
    if (depth > 128) throw new CatalogParseError('Catalog nesting exceeds 128 levels.');
    skip();
    if (text[cursor] === '"') { string(); return; }
    if (text[cursor] === '{') {
      cursor += 1; skip();
      const keys = new Set();
      if (text[cursor] === '}') { cursor += 1; return; }
      while (cursor < text.length) {
        skip();
        const key = string();
        const pointer = `${path}/${pointerPart(key)}`;
        if (keys.has(key)) throw new CatalogParseError(`Duplicate JSON key at ${pointer}.`);
        keys.add(key);
        skip(); cursor += 1; // JSON.parse has already validated the colon.
        scan(pointer, depth + 1); skip();
        if (text[cursor++] === '}') return;
      }
    } else if (text[cursor] === '[') {
      cursor += 1; skip();
      if (text[cursor] === ']') { cursor += 1; return; }
      let index = 0;
      while (cursor < text.length) {
        scan(`${path}/${index++}`, depth + 1); skip();
        if (text[cursor++] === ']') return;
      }
    } else {
      while (cursor < text.length && !/[\s,}\]]/.test(text[cursor])) cursor += 1;
    }
  }
  scan('', 0);
  flattenCatalog(catalog);
  return catalog;
}

const parserCache = new Map();
function findParser(root) {
  const explicit = root ?? process.env.JAMBO_ICU_PACKAGE_ROOT;
  const starts = explicit ? [resolve(explicit)] : [dirname(fileURLToPath(import.meta.url)), process.cwd()];
  const candidates = [];
  for (let start of starts) {
    for (;;) {
      for (const candidate of [join(start, 'apps/web/package.json'), join(start, 'package.json')]) {
        if (existsSync(candidate) && !candidates.includes(candidate)) candidates.push(candidate);
      }
      const parent = dirname(start);
      if (explicit || parent === start) break;
      start = parent;
    }
  }
  for (const candidate of candidates) {
    if (parserCache.has(candidate)) return parserCache.get(candidate);
    const require = createRequire(candidate);
    for (const load of [() => require('@formatjs/icu-messageformat-parser'), () => createRequire(require.resolve('next-intl'))('@formatjs/icu-messageformat-parser')]) {
      try {
        const parser = load();
        if (typeof parser.parse === 'function') { parserCache.set(candidate, parser); return parser; }
      } catch { /* Try another installed dependency owner; never install a package. */ }
    }
  }
  return null;
}

const issue = (code, message, severity = 'error') => ({code, severity, message});
const sorted = (items) => [...new Set(items)].sort();
const multiset = (items) => [...items].sort();
const canonical = (value) => Array.isArray(value) ? value.map(canonical) : isObject(value)
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]))
  : value;
const equal = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const stableStyle = (style) => typeof style === 'object' && style !== null
  ? JSON.stringify(style.tokens ?? style.pattern ?? style.parsedOptions ?? null)
  : JSON.stringify(style ?? null);

function signatureFromAST(ast) {
  const signature = {arguments: Object.create(null), tags: [], contexts: Object.create(null), literals: []};
  function context(path, required) {
    const key = JSON.stringify(path);
    return signature.contexts[key] ??= {required, arguments: Object.create(null), tags: [], controls: Object.create(null), pound: false, literals: []};
  }
  function addArgument(collection, name, type) {
    collection[name] = sorted([...(collection[name] ?? []), type]);
  }
  function walk(nodes, path = [], required = true) {
    const scope = context(path, required);
    for (const node of nodes) {
      if (node.type === 0) { signature.literals.push(node.value); scope.literals.push(node.value); continue; }
      if (node.type === 7) { scope.pound = true; continue; }
      if (node.type === 8) {
        signature.tags.push(node.value); scope.tags.push(node.value);
        walk(node.children, path, required); continue;
      }
      const type = ['literal', 'argument', 'number', 'date', 'time', 'select', 'plural'][node.type];
      if (!type) throw new Error(`Unsupported ICU AST node type ${node.type}.`);
      const typed = node.type >= 2 && node.type <= 4 ? `${type}:${stableStyle(node.style)}` : type === 'plural' ? `${type}:${node.pluralType}` : type;
      addArgument(signature.arguments, node.value, typed);
      addArgument(scope.arguments, node.value, typed);
      if (node.type === 5 || node.type === 6) {
        const controlKey = `${type}:${node.value}`;
        const selectors = Object.keys(node.options).sort();
        const control = {type, argument: node.value, selectors, offset: node.offset ?? 0, pluralType: node.pluralType ?? null};
        const existing = scope.controls[controlKey];
        if (existing && !equal(existing, control)) throw new Error(`Repeated ICU control ${node.value} has differing branch contracts in one context.`);
        scope.controls[controlKey] = control;
        for (const selector of selectors) {
          const branchRequired = required && (type === 'select' || selector === 'other' || selector.startsWith('='));
          walk(node.options[selector].value, [...path, `${controlKey}=${selector}`], branchRequired);
        }
      }
    }
    scope.tags = sorted(scope.tags);
  }
  walk(ast);
  signature.tags = sorted(signature.tags);
  return signature;
}

/** Syntax and structural data only. Locale-specific plural categories may differ. */
export function getICUSignature(text, {locale = 'sw-TZ', root} = {}) {
  if (typeof text !== 'string') return {status: 'fail', issues: [issue('MESSAGE_TYPE', 'Message must be a string.')], signature: null};
  const parser = findParser(root);
  if (!parser) {
    if (/[{}]|<\/?[A-Za-z]/.test(text)) return {status: 'unavailable', issues: [issue('ICU_PARSER_UNAVAILABLE', 'Installed ICU parser could not be resolved; ICU and rich-text syntax were not verified.', 'warning')], signature: null};
    return {status: 'pass', issues: [], signature: signatureFromAST([{type: 0, value: text}]), parser: 'not-required'};
  }
  try {
    const ast = parser.parse(text, {requiresOtherClause: true, captureLocation: false});
    return {status: 'pass', issues: [], signature: signatureFromAST(ast), parser: '@formatjs/icu-messageformat-parser', locale};
  } catch (error) {
    return {status: 'fail', issues: [issue('ICU_SYNTAX', `Invalid or unsupported ICU message: ${error.message}`)], signature: null};
  }
}

function compareSignatures(source, target, issues) {
  const checks = {arguments: 'pass', branches: 'pass', richText: 'pass'};
  function fail(check, code, message) { checks[check] = 'fail'; issues.push(issue(code, message)); }
  const names = sorted([...Object.keys(source.arguments), ...Object.keys(target.arguments)]);
  for (const name of names) {
    if (!equal(source.arguments[name], target.arguments[name])) fail('arguments', 'ICU_ARGUMENT_CHANGED', `ICU argument ${name} is missing, added, or has a changed type/format.`);
  }
  if (!equal(source.tags, target.tags)) fail('richText', 'RICH_TEXT_TAG_CHANGED', 'Required rich-text tag names changed.');
  for (const [path, before] of Object.entries(source.contexts)) {
    if (!before.required) continue;
    const after = target.contexts[path];
    if (!after) { fail('branches', 'ICU_BRANCH_CONTEXT_MISSING', `Required ICU branch context is missing: ${path}.`); continue; }
    if (!equal(before.arguments, after.arguments)) fail('branches', 'ICU_BRANCH_ARGUMENT_CHANGED', `Required ICU branch arguments changed at ${path}.`);
    if (!equal(before.tags, after.tags)) fail('richText', 'RICH_TEXT_BRANCH_CHANGED', `Required rich-text tags changed at ${path}.`);
    if (before.pound !== after.pound) fail('branches', 'ICU_POUND_CHANGED', `Plural # output changed at ${path}.`);
    for (const [key, control] of Object.entries(before.controls)) {
      const replacement = after.controls[key];
      if (!replacement) { fail('branches', 'ICU_CONTROL_MISSING', `Required ICU control ${key} is missing at ${path}.`); continue; }
      const selectors = (item) => item.type === 'select' ? item.selectors : item.selectors.filter((value) => value === 'other' || value.startsWith('='));
      if (!equal(selectors(control), selectors(replacement)) || control.offset !== replacement.offset || control.pluralType !== replacement.pluralType) {
        fail('branches', 'ICU_BRANCH_CONTRACT_CHANGED', `ICU select choices, exact-number branches, plural type, or offset changed for ${key} at ${path}.`);
      }
    }
  }
  return checks;
}

// Explicit policy: ASCII digits; comma, NBSP and narrow-NBSP grouping; dot decimal.
// Do not map currency symbols to ISO codes or convert currency/number values.
function numbers(text) {
  const matches = text.match(/(?<![\p{L}\p{N}_])[-+−]?(?:\d{1,3}(?:[,\u00a0\u202f]\d{3})+|\d+)(?:\.\d+)?(?![\p{L}\p{N}_])/gu) ?? [];
  return multiset(matches.map((value) => {
    let normalized = value.replace(/[,\u00a0\u202f]/g, '').replace('−', '-');
    const sign = /^[+-]/.test(normalized) ? normalized[0] : '';
    normalized = normalized.replace(/^[+-]/, '');
    let [integer, decimal = ''] = normalized.split('.');
    integer = integer.replace(/^0+(?=\d)/, ''); decimal = decimal.replace(/0+$/, '');
    return `${sign}${integer}${decimal ? `.${decimal}` : ''}`;
  }));
}
const currencyCodes = new Set(Intl.supportedValuesOf('currency'));
function currencies(text) {
  return multiset([...(text.match(/\p{Sc}/gu) ?? []), ...(text.match(/\b[A-Z]{3}\b/g) ?? []).filter((token) => currencyCodes.has(token))]);
}
function urls(text) {
  return multiset((text.match(/(?:https?:\/\/|mailto:)[^\s<>"{}]+/giu) ?? []).map((value) => value.replace(/[.,;!?]+$/, '')));
}

function termCount(text, term) {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const start = /^[\p{L}\p{N}_]/u.test(term) ? '(?<![\\p{L}\\p{N}_])' : '';
  const end = /[\p{L}\p{N}_]$/u.test(term) ? '(?![\\p{L}\\p{N}_])' : '';
  return [...text.matchAll(new RegExp(`${start}${escaped}${end}`, 'gu'))].length;
}

export function inspectPair(source, target, {protectedTerms = [], locale = 'sw-TZ', root} = {}) {
  const issues = [];
  const checks = {};
  if (typeof source !== 'string' || typeof target !== 'string') return {status: 'fail', issues: [issue('MESSAGE_TYPE', 'Both messages must be strings.')], checks: {input: 'fail'}};
  if (!Array.isArray(protectedTerms) || protectedTerms.some((term) => typeof term !== 'string' || !term)) return {status: 'fail', issues: [issue('PROTECTED_TERMS_INVALID', 'protectedTerms must contain nonempty strings.')], checks: {input: 'fail'}};
  const before = getICUSignature(source, {locale, root});
  const after = getICUSignature(target, {locale, root});
  issues.push(...before.issues.map((item) => ({...item, message: `Source: ${item.message}`})), ...after.issues.map((item) => ({...item, message: `Target: ${item.message}`})));
  checks.icu = before.status === 'fail' || after.status === 'fail' ? 'fail' : before.status === 'unavailable' || after.status === 'unavailable' ? 'unavailable' : 'pass';
  Object.assign(checks, checks.icu === 'pass' ? compareSignatures(before.signature, after.signature, issues) : {arguments: 'unavailable', branches: 'unavailable', richText: 'unavailable'});
  // Optional plural categories may disappear without inflating required counts.
  const literalPairs = before.signature && after.signature
    ? Object.entries(before.signature.contexts).filter(([, value]) => value.required).map(([path, value]) => ({
      path,
      source: value.literals.join(' '),
      target: (after.signature.contexts[path]?.literals ?? []).join(' ')
    }))
    : [{path: 'unparsed message', source, target}];
  for (const [name, extract, code] of [['numbers', numbers, 'NUMBER_VALUE_CHANGED'], ['currencies', currencies, 'CURRENCY_CHANGED'], ['urls', urls, 'URL_CHANGED']]) {
    checks[name] = 'pass';
    for (const pair of literalPairs) {
      if (!equal(extract(pair.source), extract(pair.target))) {
        checks[name] = 'fail';
        issues.push(issue(code, `Literal ${name} values or occurrence counts changed at ${pair.path}; normalization does not convert values or infer currencies.`));
      }
    }
  }
  checks.protectedTerms = 'pass';
  for (const term of protectedTerms) {
    for (const pair of literalPairs) {
      const count = termCount(pair.source, term);
      if (count > 0 && termCount(pair.target, term) !== count) {
        checks.protectedTerms = 'fail';
        issues.push(issue('PROTECTED_TERM_CHANGED', `Protected term ${JSON.stringify(term)} or its occurrence count changed at ${pair.path}.`));
      }
    }
  }
  if (!target.trim()) issues.push(issue('EMPTY_COPY', 'Target copy is empty.', 'warning'));
  const jargon = target.match(/\b(?:payload|endpoint|hydration|middleware|idempotency|serialization)\b/gi);
  if (jargon) issues.push(issue('COPY_JARGON_REVIEW', `Review possible engineering jargon in visitor copy: ${sorted(jargon.map((word) => word.toLowerCase())).join(', ')}.`, 'warning'));
  const statuses = Object.values(checks);
  return {status: statuses.includes('fail') ? 'fail' : statuses.includes('unavailable') ? 'unavailable' : 'pass', issues, checks};
}
