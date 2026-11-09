/** English catalog style suggestions only; no catalog or review-packet writes. */
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {getICUSignature} from './mechanical.mjs';

const config = fileURLToPath(new URL('../references/vale/.vale.ini', import.meta.url));

export function englishLiterals(units, root) {
  const literals = [], skipped = [];
  for (const unit of units) {
    const parsed = getICUSignature(unit.text, {locale:'en',root});
    if (parsed.status !== 'pass') {
      skipped.push({file:unit.file,key:unit.key,status:parsed.status,issues:parsed.issues});
      continue;
    }
    for (const [branch, context] of Object.entries(parsed.signature.contexts)) {
      context.literals.forEach((text, literal) => {
        // Spans below describe this normalized literal, not JSON columns.
        const value = text.replace(/[\r\n\u2028\u2029]/g,' ');
        if (value.trim()) literals.push({file:unit.file,key:unit.key,branch:JSON.parse(branch),literal,text:value});
      });
    }
  }
  return {literals,skipped};
}

export function lintEnglishCatalogs(units, {root,binary='vale'} = {}) {
  const {literals,skipped} = englishLiterals(units,root);
  const base = {tool:'vale',locale:'en',units:units.length,literalSegments:literals.length,
    skipped,findings:[],limitations:[
      'English catalog literal segments only; Swahili and source-only UI/metadata/artwork are not checked.',
      'Literal segments are checked separately; a phrase split by an ICU argument or rich-text tag can be missed.',
      'Suggestions do not verify facts, permissions, legal meaning, translation quality or approval.',
    ]};
  if (!literals.length) return {...base,status:skipped.length?'partial':'complete',executed:false};
  // Ignore user/global Vale settings and environment overrides. No styles are
  // downloaded and no application config, network service or shell is involved.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('VALE_')));
  const version = spawnSync(binary,['--version'],{encoding:'utf8',env,timeout:5_000,maxBuffer:16_384});
  if (version.error || version.status !== 0) return {...base,status:'unavailable',executed:false,
    reason:version.error?.code ?? 'VALE_VERSION_FAILED'};
  const result = spawnSync(binary,['--no-global',`--config=${config}`,'--output=JSON','--no-exit','--ext=.txt'],{
    // Vale treats newlines as whitespace. A non-whitespace boundary prevents
    // a phrase from matching across different strings, branches or arguments.
    input:literals.map(item=>item.text+' \uFFFC').join('\n')+'\n',encoding:'utf8',env,cwd:path.dirname(config),
    timeout:30_000,maxBuffer:4*1024*1024,
  });
  if (result.error || result.status !== 0) return {...base,status:'unavailable',executed:false,
    version:version.stdout.trim(),reason:result.error?.code ?? 'VALE_CHECK_FAILED'};
  let output;
  try { output=JSON.parse(result.stdout); }
  catch { return {...base,status:'unavailable',executed:false,version:version.stdout.trim(),reason:'INVALID_VALE_JSON'}; }
  const findings=[];
  if (!output || typeof output !== 'object' || Array.isArray(output)) throw new Error('Unexpected Vale output.');
  for (const alerts of Object.values(output)) {
    if (!Array.isArray(alerts)) throw new Error('Unexpected Vale alerts.');
    for (const alert of alerts) {
      const item = literals[alert.Line-1];
      if (!Number.isInteger(alert.Line) || !item || alert.Check !== 'JamboPlainEnglish.StockPhrases'
        || alert.Severity !== 'warning' || typeof alert.Match !== 'string' || /[\n\uFFFC]/.test(alert.Match) || typeof alert.Message !== 'string'
        || !Array.isArray(alert.Span) || alert.Span.length !== 2 || !alert.Span.every(Number.isInteger)) {
        throw new Error('Unexpected Vale finding.');
      }
      findings.push({file:item.file,key:item.key,branch:item.branch,literal:item.literal,
        rule:alert.Check,severity:alert.Severity,match:alert.Match,message:alert.Message,literalSpan:alert.Span});
    }
  }
  return {...base,status:skipped.length?'partial':'complete',executed:true,version:version.stdout.trim(),findings};
}
