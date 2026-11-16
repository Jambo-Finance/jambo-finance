/** English style suggestions for catalogs or plain text; no source/report writes. */
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {getICUSignature} from './mechanical.mjs';

const resources = fileURLToPath(new URL('../references/vale/', import.meta.url));
const localRules=['StockPhrases','Spelling','RepeatedWords','Wordiness'].map(name=>'JamboPlainEnglish.'+name);
const sha=value=>crypto.createHash('sha256').update(value).digest('hex');
const harperPin={version:'v0.1.0',commit:'00bb6b38f95f751901a84dfddc89a38d76bc0699',rules:547,
  minimumVale:'3.16.0',license:'Apache-2.0',archiveSha256:'bfab282e7abd8906f8656c240ccd4d873679878ed8e0c42d683ad7e2798c436c'};

function ruleState(profile){
  const inventory=directory=>fs.readdirSync(directory,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name)).flatMap(entry=>{
    const file=path.join(directory,entry.name);
    if(entry.isSymbolicLink())throw new Error('SYMLINK_RULE_RESOURCE');
    return entry.isDirectory()?inventory(file):[[path.relative(resources,file),sha(fs.readFileSync(file))]];
  });
  const fingerprint=inventory(resources);
  const manifest=JSON.parse(fs.readFileSync(path.join(resources,'harper-package.json'),'utf8'));
  if(manifest?.package!=='Harper'||Object.entries(harperPin).some(([key,value])=>manifest[key]!==value)
    ||!manifest.files||typeof manifest.files!=='object'||Array.isArray(manifest.files))throw new Error('INVALID_RULE_MANIFEST');
  const grammarRules=Object.keys(manifest.files).filter(file=>/^styles\/Harper\/[^/]+\.yml$/.test(file))
    .map(file=>'Harper.'+path.basename(file,'.yml'));
  if(grammarRules.length!==manifest.rules||Object.keys(manifest.files).length!==manifest.rules+3
    ||!['styles/config/dictionaries/harper.dict','Harper.LICENSE','Harper.NOTICE'].every(file=>Object.hasOwn(manifest.files,file)))throw new Error('INVALID_RULE_MANIFEST');
  // Both profiles require an intact bundled installation. Catalog checks do not
  // execute Harper grammar, but must not silently accept a damaged package.
  for(const [file,expected] of Object.entries(manifest.files)){
    const selected=path.resolve(resources,file);
    const relative=path.relative(resources,selected);
    if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative)
      ||!/^(?:styles\/(?:Harper\/[^/]+\.yml|config\/dictionaries\/harper\.dict)|Harper\.(?:LICENSE|NOTICE))$/.test(file)
      ||typeof expected!=='string'||!/^[a-f0-9]{64}$/.test(expected))throw new Error('INVALID_RULE_MANIFEST');
    if(fs.lstatSync(selected).isSymbolicLink()||sha(fs.readFileSync(selected))!==expected)throw new Error('RULE_PACKAGE_INTEGRITY_FAILED');
  }
  return {config:path.join(resources,profile==='text'?'.vale.ini':'catalog.ini'),
    allowed:new Set([...localRules,...(profile==='text'?grammarRules:[])]),
    receipt:{profile,sha256:sha(JSON.stringify(fingerprint)),harperVersion:manifest.version,minimumVale:manifest.minimumVale,
      grammar:profile==='text'?'Harper':'not_run_catalog_fragments',
      checks:['American English spelling','repeated words','stock phrases','wordiness',...(profile==='text'?['Harper grammar and usage']:[])]}};
}

function findingDetails(alert){
  const details={rule:alert.Check,severity:alert.Severity,match:alert.Match,message:alert.Message};
  if(alert.Suggestions!=null){
    if(!Array.isArray(alert.Suggestions)||!alert.Suggestions.every(value=>typeof value==='string'))throw new Error('Unexpected Vale suggestions.');
    details.suggestions=alert.Suggestions;
  }
  if(alert.Action!=null){
    if(typeof alert.Action!=='object'||typeof alert.Action.Name!=='string'
      ||alert.Action.Params!=null&&(!Array.isArray(alert.Action.Params)||!alert.Action.Params.every(value=>typeof value==='string')))throw new Error('Unexpected Vale action.');
    if(alert.Action.Name)details.action={name:alert.Action.Name,params:alert.Action.Params??[]};
  }
  if(alert.Link){
    if(typeof alert.Link!=='string'||!/^https?:\/\//.test(alert.Link))throw new Error('Unexpected Vale link.');
    details.link=alert.Link;
  }
  return details;
}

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
      'Harper grammar is not run on catalog fragments; check a complete English message with --text-file when sentence context is available.',
      'Suggestions do not verify facts, permissions, legal meaning, translation quality or approval.',
    ]};
  if (!literals.length) return {...base,status:skipped.length?'partial':'complete',executed:false};
  // Vale's repetition engine can match across punctuation/markers/newlines. One
  // file per literal provides a real input boundary without suppressing alerts;
  // one directory argument keeps a large catalog in a single CLI invocation.
  const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'jambo-vale-catalog-')));
  try{
    const byFile=new Map(literals.map((item,index)=>{
      const file=path.join(directory,String(index).padStart(8,'0')+'.txt');
      fs.writeFileSync(file,item.text+'\n',{flag:'wx',mode:0o600});
      return [file,item];
    }));
    return runVale({directory},base,binary,(alert,file)=>{
      const item=byFile.get(path.resolve(file));
      if (!item || alert.Line!==1) throw new Error('Unexpected Vale finding.');
      return {file:item.file,key:item.key,branch:item.branch,literal:item.literal,
        ...findingDetails(alert),literalSpan:alert.Span};
    },'catalog');
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
}

export function lintEnglishText(text, {file='<text>',binary='vale',markdown=false} = {}) {
  // Do not interpret email placeholders, braces or tags as ICU/markup syntax.
  const input=text.replace(/\r\n?/g,'\n');
  const lines=input.split('\n').length;
  const base={tool:'vale',locale:'en',inputMode:'text',file,lines,skipped:[],findings:[],limitations:[
    'American English spelling, repeated words, clarity suggestions and pinned Harper grammar/usage rules; finite checks can miss errors and produce false positives.',
    'Line and span are reported by Vale against the text with CRLF/CR normalized to LF; spans are not catalog JSON offsets.',
    'Suggestions do not verify facts, permissions, legal meaning, translation quality or approval.',
  ]};
  if (!input.trim()) return {...base,status:'complete',executed:false};
  return runVale(input,base,binary,alert=>{
    if (alert.Line>lines) throw new Error('Unexpected Vale finding.');
    return {file,line:alert.Line,span:alert.Span,...findingDetails(alert)};
  },'text',markdown);
}

function runVale(input,base,binary,mapFinding,profile,markdown=false) {
  let state;
  try{state=ruleState(profile);}
  catch(error){return {...base,status:'unavailable',executed:false,reason:'RULE_RESOURCES_UNAVAILABLE',detail:error.code??error.message};}
  base={...base,configuration:state.receipt};
  const config=markdown?fileURLToPath(new URL('./reply-vale.ini',import.meta.url)):state.config;
  // Ignore user/global Vale settings and environment overrides. No styles are
  // downloaded and no application config, network service or shell is involved.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('VALE_')));
  const version = spawnSync(binary,['--version'],{encoding:'utf8',env,timeout:markdown?1_500:5_000,maxBuffer:16_384});
  if (version.error || version.status !== 0) return {...base,status:'unavailable',executed:false,
    reason:version.error?.code ?? 'VALE_VERSION_FAILED'};
  const match=/^vale version (\d+)\.(\d+)\.(\d+)$/.exec(version.stdout.trim());
  if(!match)return {...base,status:'unavailable',executed:false,version:version.stdout.trim(),reason:'VALE_VERSION_UNRECOGNIZED'};
  const [major,minor]=match.slice(1).map(Number);
  if(major<3||major===3&&minor<16)return {...base,status:'unavailable',executed:false,version:version.stdout.trim(),reason:'VALE_VERSION_UNSUPPORTED'};
  const result = spawnSync(binary,['--no-global',`--config=${config}`,'--output=JSON','--no-exit',
    ...(typeof input==='string'?[markdown?'--ext=.md':'--ext=.txt']:[input.directory])],{
    ...(typeof input==='string'?{input}:{}),encoding:'utf8',env,cwd:path.dirname(config),
    timeout:markdown?3_000:30_000,maxBuffer:4*1024*1024,
  });
  if (result.error || result.status !== 0) return {...base,status:'unavailable',executed:false,
    version:version.stdout.trim(),reason:result.error?.code ?? 'VALE_CHECK_FAILED'};
  let output;
  try { output=JSON.parse(result.stdout); }
  catch { return {...base,status:'unavailable',executed:false,version:version.stdout.trim(),reason:'INVALID_VALE_JSON'}; }
  const findings=[];
  if (!output || typeof output !== 'object' || Array.isArray(output)) throw new Error('Unexpected Vale output.');
  for (const [file,alerts] of Object.entries(output).sort(([a],[b])=>a.localeCompare(b))) {
    if (!Array.isArray(alerts)) throw new Error('Unexpected Vale alerts.');
    for (const alert of alerts) {
      if (!Number.isInteger(alert.Line) || alert.Line<1 || !state.allowed.has(alert.Check)
        || !['error','warning','suggestion'].includes(alert.Severity) || typeof alert.Match !== 'string' || typeof alert.Message !== 'string'
        || !Array.isArray(alert.Span) || alert.Span.length !== 2 || !alert.Span.every(value=>Number.isInteger(value)&&value>0)) {
        throw new Error('Unexpected Vale finding.');
      }
      findings.push(mapFinding(alert,file));
    }
  }
  return {...base,status:base.skipped.length?'partial':'complete',executed:true,version:version.stdout.trim(),findings};
}
