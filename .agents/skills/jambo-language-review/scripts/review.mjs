#!/usr/bin/env node
// Local review artifacts and guarded catalog edits. Language judgments come from
// the named reviewer; this executable never invents linguistic scores.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseCatalog, flattenCatalog, inspectPair } from './mechanical.mjs';
import {lintEnglishCatalogs,lintEnglishText} from './vale.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.dirname(HERE);
export const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const read = p => fs.readFileSync(p, 'utf8');
const json = p => JSON.parse(read(p));
const fail = message => { throw new Error(message); };
const inside = (base, candidate) => candidate === base || candidate.startsWith(base + path.sep);
const rel = (root, p) => path.relative(root, p).split(path.sep).join('/');
const serialize = value => JSON.stringify(value) + '\n';

function safePath(base, input, { existing = true } = {}) {
  const candidate = path.resolve(base, input);
  if (!inside(base, candidate)) fail('Path escapes the selected root');
  let p = base;
  if (fs.lstatSync(base).isSymbolicLink()) fail('Symlink roots are not allowed');
  for (const part of path.relative(base, candidate).split(path.sep).filter(Boolean)) {
    p = path.join(p, part);
    if (!fs.existsSync(p)) { if (existing) fail(`Missing path: ${p}`); break; }
    if (fs.lstatSync(p).isSymbolicLink()) fail(`Symlink paths are not allowed: ${p}`);
  }
  return candidate;
}

function writeNew(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data, { flag: 'wx', mode: 0o600 });
}
function atomic(p, data, mode = 0o600) {
  const temporary = `${p}.${crypto.randomUUID()}.tmp`;
  try { fs.writeFileSync(temporary, data, { flag: 'wx', mode }); fs.chmodSync(temporary,mode); fs.renameSync(temporary, p); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}
function withLock(dir, action) {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, '.lock');
  const fd = fs.openSync(p, 'wx', 0o600);
  try { return action(); } finally { fs.closeSync(fd); fs.unlinkSync(p); }
}
function withRunLock(run,r,action) {
  return withLock(run,()=>{
    if(reviewHash(json(path.join(run,'review.json')))!==reviewHash(r))fail('Review changed before lock acquisition; reload the run');
    return action();
  });
}
function filesUnder(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const p = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) fail(`Unexpected symlink: ${p}`);
    return entry.isDirectory() ? filesUnder(p) : [p];
  });
}
function referenceState(root) {
  const pack = json(path.join(SKILL, 'references/reference-pack.json'));
  const glossary = json(path.join(SKILL, 'references/glossary.json'));
  const files = filesUnder(path.join(SKILL, 'references'));
  const local = [];
  for (const ref of pack.references ?? []) {
    if (!ref.path) continue;
    const p = safePath(ref.kind === 'skill' ? SKILL : root, ref.path, { existing: false });
    local.push({ id: ref.id, p: ref.path, h: fs.existsSync(p) ? sha(read(p)) : null });
  }
  const fingerprint = files.map(p => [rel(SKILL,p), sha(fs.readFileSync(p))]);
  return { pack, glossary, digest: sha(serialize({fingerprint,local})), local };
}
function toolDigest() {
  return sha(serialize(filesUnder(path.join(SKILL, 'scripts')).filter(p=>/\.(mjs|py|sh|txt)$/.test(p)).map(p => [rel(SKILL,p),sha(fs.readFileSync(p))])));
}
function protectedTerms(glossary) {
  const names = ['Jambo Finance','IRS','Form 1040','Form 8879','W-2'];
  return [...new Set([...names, ...(glossary.protectedTerms ?? [])].map(x => typeof x === 'string' ? x : x.term).filter(Boolean))];
}
function catalogPairs(root, scope) {
  const catalogRoot = safePath(root, 'apps/web/message-catalogs');
  const selected = safePath(root, scope ?? rel(root,catalogRoot));
  if (!inside(catalogRoot,selected)) fail('Scope must be inside apps/web/message-catalogs');
  const directories = fs.statSync(selected).isDirectory()
    ? new Set(filesUnder(selected).filter(p => /\/(en|sw)\.json$/.test(p)).map(path.dirname))
    : new Set([path.dirname(selected)]);
  if (!directories.size) fail('No English/Swahili catalogs found');
  return [...directories].sort().map(base => {
    for (const locale of ['en','sw']) safePath(root,path.join(base,`${locale}.json`));
    return {base, en:path.join(base,'en.json'),sw:path.join(base,'sw.json')};
  });
}
function createRun(root, out) {
  const id = new Date().toISOString().replace(/[-:.]/g,'') + '-' + crypto.randomBytes(3).toString('hex');
  const parent = path.join(root,'docs/output/language-review');
  const run = safePath(root,out ?? path.join(parent,id),{existing:false});
  if (!inside(parent,run)) fail('Reports must stay under docs/output/language-review');
  fs.mkdirSync(path.dirname(run),{recursive:true});
  fs.mkdirSync(run,{mode:0o700});
  return {id,run};
}
function loadRun(input) {
  const run = fs.realpathSync(path.resolve(input));
  const r = json(path.join(run,'review.json'));
  if (r.v !== 1 || typeof r.root !== 'string' || !Array.isArray(r.units)) fail('Unsupported review packet');
  const root = fs.realpathSync(r.root);
  safePath(root,run);
  if (!inside(path.join(root,'docs/output/language-review'),run)) fail('Run is outside the approved report directory');
  safePath(root,path.join(run,'review.json'));
  return {run,r,root};
}
function inputFresh(r) {
  for (const file of r.inputs) {
    const p = safePath(r.root,file.p);
    if (sha(fs.readFileSync(p)) !== file.h) fail(`Stale input: ${file.p}; prepare a fresh review`);
  }
  const refs = referenceState(r.root);
  if (refs.digest !== r.refs.digest) fail('References changed; prepare a fresh review');
  if (toolDigest() !== r.tool) fail('Review tooling changed; prepare a fresh review');
  return refs;
}
function report(r, proposals, receipt) {
  const lines = [`# Language review ${r.id}`, '', `${r.mode}; ${r.units.length} units. This report is machine-assisted, not native or legal approval.`, '',
    `Mechanical: ${r.validation.mechanical.status}. AfriCOMET: ${r.validation.africomet.status}. UI runtime: ${r.validation.runtime.status}.`,
    `Language review: ${r.assessment.status}.`, ''];
  if(r.assessment.status==='complete'){
    for(const lang of ['en','sw']){
      const counts=new Map();for(const u of r.assessment.units)counts.set(u.ratings[lang],(counts.get(u.ratings[lang])??0)+1);
      lines.push(`${lang} ratings (1–5, uncalibrated): ${[...counts].sort(([a],[b])=>a-b).map(([score,count])=>`${score}: ${count}`).join(', ')}.`);
    }
    lines.push('');
  }
  for (const unit of r.units) {
    const a = r.assessment.units.find(x => x.id === unit.id);
    const issues = [...(unit.m?.issues ?? []),...(a?.findings ?? [])];
    if (!issues.length) continue;
    lines.push(`- ${unit.id} ${unit.base}${unit.k}: ${a ? 'reviewed' : 'pending'}`);
    for (const issue of issues) lines.push(`  - ${issue.severity ?? 'info'} ${issue.code}: ${issue.note ?? issue.message}`);
  }
  if (proposals) {
    lines.push('', '## Proposed changes', '');
    for (const c of proposals.changes) lines.push(`- ${c.id} (${c.locale}, ${c.risk}): ${c.reason}`);
    lines.push('', 'Approve exact change IDs after inspecting proposal.diff. Approval is not native/legal certification.');
  }
  if (receipt) lines.push('', `Applied ${receipt.changes.length} approved changes; ${receipt.files.length} files verified.`, '');
  return lines.join('\n')+'\n';
}
function saveRun(run,r) {
  atomic(path.join(run,'review.json'),serialize(r));
  atomic(path.join(run,'report.md'),report(r));
}

export function prepare({root: inputRoot,scope,out,keys,brief,mode='review',changedSince}) {
  const root = fs.realpathSync(inputRoot ?? process.cwd());
  const refs = referenceState(root);
  const context = brief ? json(path.resolve(brief)) : {};
  if (typeof context !== 'object' || !context || Array.isArray(context)) fail('Brief must be a JSON object');
  const prior = changedSince ? loadRun(changedSince).r : null;
  if (prior && prior.root !== root) fail('Previous run belongs to another root');
  if(prior&&(prior.assessment.status!=='complete'||(prior.challenge&&!prior.adjudication)))fail('Changed-only baseline needs a completed, adjudicated review');
  const selectedKeys = keys?.split(',').filter(Boolean);
  const inputs = [], units = [];
  if(context.files!==undefined){
    if(!Array.isArray(context.files)||context.files.some(p=>typeof p!=='string'))fail('Brief files must be repository-relative paths');
    for(const item of [...new Set(context.files)]){
      const p=safePath(root,item);
      if(!/^(apps\/web\/src\/|docs\/|AGENTS\.md$)/.test(rel(root,p))||!fs.statSync(p).isFile())fail('Context files must be app source or project documentation');
      inputs.push({p:rel(root,p),h:sha(fs.readFileSync(p)),role:'context'});
    }
  }
  const contextUnchanged=prior&&prior.refs.digest===refs.digest&&prior.tool===toolDigest()&&serialize(prior.context)===serialize(context)
    &&serialize(prior.inputs.filter(f=>f.role==='context'))===serialize(inputs.filter(f=>f.role==='context'));
  const terms = protectedTerms(refs.glossary);
  for (const pair of (mode === 'prethink' && brief && !scope ? [] : catalogPairs(root,scope))) {
    const enText = read(pair.en), swText = read(pair.sw);
    const en = flattenCatalog(parseCatalog(enText)), sw = flattenCatalog(parseCatalog(swText));
    inputs.push({p:rel(root,pair.en),h:sha(enText)},{p:rel(root,pair.sw),h:sha(swText)});
    const base = rel(root,pair.base);
    for (const k of [...new Set([...en.keys(),...sw.keys()])].sort()) {
      if (selectedKeys && !selectedKeys.some(prefix => k === prefix || k.startsWith(prefix+'/'))) continue;
      const source = en.get(k), target = sw.get(k);
      if (contextUnchanged&&prior.units.some(u => u.base === base && u.k === k && u.en === source && u.sw === target)) continue;
      const m = source === undefined || target === undefined
        ? {status:'fail',issues:[{code:'catalog-key',severity:'major',message:'Missing matching language key'}],checks:{keys:'fail'}}
        : inspectPair(source,target,{protectedTerms:terms,locale:'sw-TZ',root});
      units.push({id:'U-'+sha(base+'\0'+k).slice(0,12),base,k,en:source ?? null,sw:target ?? null,m:m.status==='pass'?{status:'pass',...(m.issues.length?{issues:m.issues}:{})}:m});
    }
  }
  if (!units.length && mode !== 'prethink') fail('No selected or changed units; no report created');
  const {id,run} = createRun(root,out);
  const statuses = units.map(u => u.m.status);
  const r = {v:1,id,mode,at:new Date().toISOString(),root,scope:scope ?? 'apps/web/message-catalogs',tool:toolDigest(),
    refs:{digest:refs.digest},inputs,context,units,...(prior?{baseline:prior.id}:{}),
    validation:{mechanical:{status:!units.length?'not_applicable':statuses.includes('fail')?'fail':statuses.includes('unavailable')?'unavailable':'pass'},africomet:{status:'not_run'},runtime:{status:'not_run'}},
    assessment:{status:'pending',units:[]}};
  writeNew(path.join(run,'review.json'),serialize(r));
  writeNew(path.join(run,'report.md'),report(r));
  if (mode === 'prethink') {
    const searchText = serialize(context) + serialize(units.map(({en,sw})=>({en,sw})));
    const matched = (refs.glossary.approved ?? []).filter(term => [term.source,term.target,term.concept].filter(Boolean).some(t => searchText.toLowerCase().includes(t.toLowerCase())));
    writeNew(path.join(run,'brief.json'),serialize({v:1,review:id,context,approved:matched,draft:refs.glossary.draft ?? [],
      concepts:refs.glossary.protectedConcepts??[],references:(refs.pack.references??[]).map(x=>x.id),
      instructions:'Follow the caller’s requested languages and authoring scope. Use approved terms only within their evidence scope; when both English and Tanzanian Swahili are requested, draft them together. New wording remains machine-generated. Preserve US tax meaning, permissions and uncertainty. Run review before committing UI copy.',
      input:'review.json',units:units.map(({id})=>id)}));
  }
  return {id,run,units:units.length,mechanical:r.validation.mechanical.status};
}

const enumValue = (value,allowed,label) => { if (!allowed.includes(value)) fail(`Invalid ${label}: ${value}`); };
function checkedAssessment(input,r,refs) {
  if (!input.reviewer || input.reviewer.kind !== 'codex' || typeof input.reviewer.model !== 'string' || !input.reviewer.model.trim()) fail('Record actual Codex reviewer identity; use unknown rather than inventing a model');
  if (!Array.isArray(input.units) || input.units.length !== r.units.length) fail('Assessment must explicitly cover every selected unit');
  const ids = new Set(), refIds = new Set((refs.pack.references ?? []).map(x => x.id));
  for (const unit of input.units) {
    if (!r.units.some(u=>u.id===unit.id) || ids.has(unit.id)) fail('Unknown or duplicate assessment unit');
    ids.add(unit.id);
    for (const lang of ['en','sw']) if (!Number.isInteger(unit.ratings?.[lang]) || unit.ratings[lang] < 1 || unit.ratings[lang] > 5) fail('Language ratings must be integers 1–5');
    enumValue(unit.meaning,['preserved','concern','changed','unresolved'],'meaning result');
    enumValue(unit.legal,['no_issue_detected','concern','qualified_review_required','not_applicable'],'legal result');
    if (!Array.isArray(unit.findings)) fail('Findings must be an array');
    for (const f of unit.findings) {
      if (typeof f.code !== 'string' || !f.code || typeof f.note !== 'string' || !f.note.trim()) fail('Findings need code and explanation');
      enumValue(f.severity,['minor','major','critical'],'severity');
      if (!Array.isArray(f.refs) || f.refs.some(id=>!refIds.has(id))) fail('Use existing reference IDs in findings');
    }
    if ((unit.meaning !== 'preserved' || ['concern','qualified_review_required'].includes(unit.legal) || unit.ratings.en<=3 || unit.ratings.sw<=3) && !unit.findings.length) fail('Low ratings or meaning/legal concerns require an explanation');
  }
  return {status:'complete',reviewer:{kind:'codex',model:input.reviewer.model,...(typeof input.reviewer.name==='string'?{name:input.reviewer.name}:{})},
    units:input.units.map(u=>({id:u.id,ratings:{en:u.ratings.en,sw:u.ratings.sw},meaning:u.meaning,legal:u.legal,
      findings:u.findings.map(f=>({code:f.code,severity:f.severity,note:f.note,refs:f.refs}))}))};
}
export function assess({run: inputRun,assessment}) {
  const {run,r} = loadRun(inputRun);
  return withRunLock(run,r,()=>{
    const refs = inputFresh(r);
    if (fs.existsSync(path.join(run,'proposals.json')) || r.assessment.status !== 'pending') fail('Assessment is frozen; prepare a fresh review');
    r.assessment = checkedAssessment(json(path.resolve(assessment)),r,refs);
    saveRun(run,r);
    return {run,status:r.assessment.status,units:r.assessment.units.length};
  });
}

export function challenge({run: inputRun,assessment,adjudicate=false}) {
  const {run,r}=loadRun(inputRun);
  return withRunLock(run,r,()=>{
    const refs=inputFresh(r);
    if(r.assessment.status!=='complete'||fs.existsSync(path.join(run,'proposals.json')))fail('Challenge requires a completed unfrozen assessment');
    const key=adjudicate?'adjudication':'challenge';
    if(r[key])fail(`${key} is already recorded`);
    if(adjudicate&&!r.challenge)fail('No challenge to adjudicate');
    r[key]=checkedAssessment(json(path.resolve(assessment)),r,refs);
    saveRun(run,r);
    return {run,status:key,units:r[key].units.length};
  });
}

function reviewHash(r) { return sha(serialize(r)); }
function proposalCheck(changes,r,refs) {
  if (!Array.isArray(changes) || !changes.length) fail('Supply at least one change');
  const ids = new Set(), targets = new Set();
  const refIds = new Set((refs.pack.references ?? []).map(x=>x.id));
  return changes.map(c=>{
    const unit = r.units.find(u=>u.id===c.unit);
    if (!unit || typeof c.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(c.id) || ids.has(c.id)) fail('Unknown unit or duplicate/invalid change ID');
    enumValue(c.locale,['en','sw'],'change locale');
    const target = `${c.unit}:${c.locale}`;
    if (targets.has(target)) fail('Duplicate replacement target');
    ids.add(c.id); targets.add(target);
    if (typeof c.after !== 'string' || !c.after.trim() || c.after === unit[c.locale]) fail('Replacement must be nonempty changed text');
    if (typeof unit[c.locale] !== 'string') fail('Adding missing catalog keys needs a separately scoped implementation');
    if (typeof c.reason !== 'string' || !c.reason.trim()) fail('Replacement needs a reason');
    enumValue(c.risk,['routine','legal'],'change risk');
    const judgment=(r.adjudication??r.assessment).units.find(a=>a.id===c.unit);
    if(judgment && judgment.legal!=='not_applicable' && c.risk!=='legal')fail('A legal assessment cannot be relabeled as a routine change');
    if (!Array.isArray(c.refs) || !c.refs.length || c.refs.some(id=>!refIds.has(id))) fail('Replacement needs valid supporting reference IDs');
    const m = inspectPair(unit[c.locale],c.after,{protectedTerms:protectedTerms(refs.glossary),locale:c.locale==='sw'?'sw-TZ':'en-US',root:r.root});
    if (m.status !== 'pass') fail(`Replacement ${c.id} violates mechanical invariants: ${m.issues.map(x=>x.code).join(', ') || m.status}`);
    return {id:c.id,unit:c.unit,locale:c.locale,before:unit[c.locale],after:c.after,reason:c.reason,refs:c.refs,risk:c.risk};
  });
}
export function propose({run: inputRun,changes}) {
  const {run,r}=loadRun(inputRun);
  return withRunLock(run,r,()=>{
    const refs=inputFresh(r);
    if (r.assessment.status !== 'complete') fail('Complete explicit language assessment before proposing edits');
    if (r.challenge && !r.adjudication) fail('Adjudicate challenge findings before proposing edits');
    if (fs.existsSync(path.join(run,'proposals.json'))) fail('Proposals are immutable; use a fresh review for revisions');
    const checked=proposalCheck(json(path.resolve(changes)).changes,r,refs);
    const p={v:1,review:reviewHash(r),changes:checked};
    p.digest=sha(serialize(p));
    writeNew(path.join(run,'proposals.json'),serialize(p));
    const diff=checked.map(c=>{
      const u=r.units.find(u=>u.id===c.unit);
      return `--- ${u.base}/${c.locale}.json ${u.k} [${c.id}]\n+++ proposed\n-${JSON.stringify(c.before)}\n+${JSON.stringify(c.after)}\n`;
    }).join('\n');
    writeNew(path.join(run,'proposal.diff'),diff);
    atomic(path.join(run,'report.md'),report(r,p));
    return {run,changes:checked.length,digest:p.digest};
  });
}
function checkedProposals(run,r) {
  const p=json(path.join(run,'proposals.json'));
  const {digest,...body}=p;
  if (digest!==sha(serialize(body)) || p.review!==reviewHash(r)) fail('Review/proposal identity changed');
  return p;
}
export function approve({run: inputRun,ids,statement,by='owner'}) {
  const {run,r}=loadRun(inputRun);
  return withRunLock(run,r,()=>{
    inputFresh(r); const p=checkedProposals(run,r);
    const selected=ids?.split(',').filter(Boolean);
    if (!selected?.length || new Set(selected).size!==selected.length || selected.some(id=>!p.changes.some(c=>c.id===id))) fail('Approve unique exact proposal IDs');
    if (typeof statement!=='string' || statement.trim().length<8 || by!=='owner') fail('Record the owner’s actual authorization statement');
    const a={v:1,proposal:p.digest,ids:selected,by,statement,at:new Date().toISOString(),languageApproval:'not_inferred',legalApproval:'not_inferred'};
    a.digest=sha(serialize(a));
    writeNew(path.join(run,'approval.json'),serialize(a));
    return {run,approved:selected};
  });
}

function checkApproval(a,p) {
  const {digest,...body}=a;
  if(digest!==sha(serialize(body)) || a.proposal!==p.digest || a.by!=='owner' || typeof a.statement!=='string' || a.statement.trim().length<8 || !Array.isArray(a.ids) || !a.ids.length || new Set(a.ids).size!==a.ids.length || a.ids.some(id=>!p.changes.some(c=>c.id===id)))fail('Approval identity does not match proposals');
}

// Find exact JSON string-token spans so unrelated formatting and values survive.
function stringSpans(text) {
  let i=0; const spans=new Map();
  const ws=()=>{while(/\s/.test(text[i]??'') && i<text.length)i++;};
  const token=()=>{ const start=i++; while(i<text.length){if(text[i]==='\\'){i+=2;continue;}if(text[i++]==='"')return {start,end:i,value:JSON.parse(text.slice(start,i))};}fail('Unterminated JSON string');};
  const escape=s=>s.replace(/~/g,'~0').replace(/\//g,'~1');
  const value=pointer=>{
    ws();
    if(text[i]==='"'){const t=token();spans.set(pointer,t);return;}
    if(text[i]==='{'){i++;ws();if(text[i]==='}'){i++;return;}while(true){ws();const key=token().value;ws();if(text[i++]!==':')fail('Malformed JSON');value(pointer+'/'+escape(key));ws();const next=text[i++];if(next==='}')return;if(next!==',')fail('Malformed JSON');}}
    fail('Only nested objects and string values are supported');
  };
  value('');ws();if(i!==text.length)fail('Trailing JSON');return spans;
}
export function replaceLeaves(text,replacements) {
  parseCatalog(text); const spans=stringSpans(text);
  const edits=replacements.map(c=>{
    const span=spans.get(c.k);if(!span || span.value!==c.before)fail('Replacement no longer matches original leaf');
    return {...span,after:JSON.stringify(c.after)};
  }).sort((a,b)=>b.start-a.start);
  let updated=text;
  for(const edit of edits)updated=updated.slice(0,edit.start)+edit.after+updated.slice(edit.end);
  const before=flattenCatalog(parseCatalog(text)),after=flattenCatalog(parseCatalog(updated));
  if(before.size!==after.size)fail('Catalog shape changed');
  for(const [k,v]of before){const intended=replacements.find(c=>c.k===k);if(after.get(k)!==(intended?intended.after:v))fail('Unexpected catalog mutation');}
  return updated;
}
export function apply({run: inputRun}) {
  const {run,r,root}=loadRun(inputRun);
  return withRunLock(run,r,()=>withLock(path.join(root,'.local/language-review/edit-lock'),()=>{
    const refs=inputFresh(r);const p=checkedProposals(run,r),a=json(path.join(run,'approval.json'));
    if(fs.existsSync(path.join(run,'receipt.json')))fail('This approval was already applied');
    checkApproval(a,p);
    const selected=p.changes.filter(c=>a.ids.includes(c.id));
    proposalCheck(selected,r,refs);
    const grouped=new Map();
    for(const c of selected){const u=r.units.find(u=>u.id===c.unit);const target=`${u.base}/${c.locale}.json`;if(!grouped.has(target))grouped.set(target,[]);grouped.get(target).push({...c,k:u.k});}
    const staged=[...grouped].map(([file,changes])=>{
      const absolute=safePath(root,file);const original=read(absolute);const updated=replaceLeaves(original,changes);
      return {p:file,absolute,original,updated,before:sha(original),after:sha(updated),mode:fs.statSync(absolute).mode&0o777};
    });
    // Record exact reversals before touching source; recovery never relies on Git.
    writeNew(path.join(run,'reversal.json'),serialize({v:1,files:staged.map(({p,original,after})=>({p,original,after}))}));
    const committed=[];
    try{
      inputFresh(r);
      for(const file of staged){
        if(sha(read(file.absolute))!==file.before)fail(`Concurrent edit: ${file.p}`);
        atomic(file.absolute,file.updated,file.mode);committed.push(file);
      }
      for(const file of staged)if(sha(read(file.absolute))!==file.after)fail('Post-write verification failed');
    }catch(error){
      const conflicts=[];
      for(const file of committed.reverse()){
        try{
          if(sha(read(file.absolute))===file.after)atomic(file.absolute,file.original,file.mode);
          else conflicts.push(file.p);
        }catch{conflicts.push(file.p);}
      }
      writeNew(path.join(run,'failure.json'),serialize({v:1,error:error.message,conflicts}));
      throw error;
    }
    const receipt={v:1,proposal:p.digest,approval:sha(serialize(a)),at:new Date().toISOString(),changes:selected.map(c=>c.id),
      files:staged.map(({p,before,after})=>({p,before,after})),languageApproval:'not_inferred',legalApproval:'not_inferred'};
    receipt.digest=sha(serialize(receipt));
    writeNew(path.join(run,'receipt.json'),serialize(receipt));
    atomic(path.join(run,'report.md'),report(r,p,receipt));
    return {run,applied:receipt.changes,verifiedFiles:receipt.files.length};
  }));
}
export function verify({run: inputRun}) {
  const {run,r,root}=loadRun(inputRun);
  const receipt=json(path.join(run,'receipt.json'));
  const a=json(path.join(run,'approval.json'));const p=checkedProposals(run,r);
  checkApproval(a,p);
  const {digest,...body}=receipt;
  if(digest!==sha(serialize(body)))fail('Receipt integrity mismatch');
  if(receipt.proposal!==p.digest || receipt.approval!==sha(serialize(a)))fail('Receipt approval identity mismatch');
  const selected=p.changes.filter(c=>a.ids.includes(c.id));
  if(serialize(receipt.changes)!==serialize(selected.map(c=>c.id)))fail('Receipt change set mismatch');
  const expected=new Map();
  for(const c of selected){const u=r.units.find(u=>u.id===c.unit),file=`${u.base}/${c.locale}.json`;if(!expected.has(file))expected.set(file,[]);expected.get(file).push({...c,k:u.k});}
  const reversal=json(path.join(run,'reversal.json'));
  if(!Array.isArray(receipt.files)||receipt.files.length!==expected.size||!Array.isArray(reversal.files)||reversal.files.length!==expected.size)fail('Receipt file set mismatch');
  const observed=new Set();
  for(const f of receipt.files){
    if(!expected.has(f.p)||observed.has(f.p))fail('Unexpected or duplicate receipt file');observed.add(f.p);
    const original=reversal.files.find(x=>x.p===f.p),input=r.inputs.find(x=>x.p===f.p);
    if(!original||!input||sha(original.original)!==input.h||f.before!==input.h||sha(replaceLeaves(original.original,expected.get(f.p)))!==f.after||original.after!==f.after)fail('Receipt cannot be reconstructed from approved values');
  }
  for(const f of receipt.files)if(sha(fs.readFileSync(safePath(root,f.p)))!==f.after)fail(`Applied text has changed: ${f.p}`);
  return {run,status:'verified',files:receipt.files.length,languageApproval:'not_inferred',legalApproval:'not_inferred'};
}
export function africomet({run: inputRun,python,model,timeout='300000'}) {
  const {run,r}=loadRun(inputRun);
  return withRunLock(run,r,()=>{
    inputFresh(r);
    if(fs.existsSync(path.join(run,'proposals.json')))fail('Run validators before freezing proposals');
    if(r.validation.africomet.status!=='not_run')fail('AfriCOMET result is immutable; prepare a fresh review');
    const executable=python ?? process.env.JAMBO_AFRICOMET_PYTHON ?? path.join(r.root,'.local/language-review/africomet/.venv/bin/python');
    const args=[path.join(HERE,'africomet.py'),'--offline'];
    if(model)args.push('--model',model);
    const payload={units:r.units.filter(u=>typeof u.en==='string'&&typeof u.sw==='string').map(u=>({id:u.id,source:u.en,target:u.sw}))};
    const milliseconds=Number(timeout);
    if(!Number.isInteger(milliseconds)||milliseconds<1000||milliseconds>600000)fail('Validator timeout must be 1000–600000 milliseconds per batch');
    let outcome={status:'unavailable',executed:false,reason:'no_paired_units',scores:[]};
    const batchReceipts=[];
    for(let start=0;start<payload.units.length;start+=128){
      const units=payload.units.slice(start,start+128);
      const result=spawnSync(executable,args,{input:serialize({units}),encoding:'utf8',timeout:milliseconds,maxBuffer:2*1024*1024,env:{...process.env,JAMBO_REVIEW_ROOT:r.root}});
      let batch;
      try{batch=JSON.parse(result.stdout);}catch{batch={status:'unavailable',executed:false,reason:result.error?.code ?? `Validator returned no valid JSON (exit ${result.status})`};}
      if(!['completed','unavailable','failed','invalid_input'].includes(batch.status))fail('Invalid validator status');
      if(batch.status==='completed'){
        const scores=batch.scores;
        if(result.error||result.status!==0||batch.executed!==true||!Array.isArray(scores)||scores.length!==units.length||new Set(scores.map(x=>x.id)).size!==scores.length||scores.some(x=>!units.some(u=>u.id===x.id)||typeof x.score!=='number'||!Number.isFinite(x.score)))fail('Invalid independent scores');
        if(batchReceipts.length&&['model','revision','setup_manifest_sha256','backend','adapter_version'].some(k=>batch[k]!==batchReceipts[0][k])){
          outcome={status:'failed',executed:false,reason:'validator_identity_changed_between_batches',completedBatches:batchReceipts.length};break;
        }
        batchReceipts.push(batch);
      }else{
        outcome={...batch,executed:false,completedBatches:batchReceipts.length};break;
      }
      outcome={...batchReceipts[0],scores:batchReceipts.flatMap(b=>b.scores),batches:batchReceipts.length,
        input_sha256:sha(JSON.stringify(payload.units)),
        batchInputs:batchReceipts.map(b=>({h:b.input_sha256,units:b.scores.length,seconds:b.elapsed_seconds})),
        coverage:{selected:r.units.length,scored:batchReceipts.reduce((sum,b)=>sum+b.scores.length,0)},
        elapsed_seconds:batchReceipts.reduce((sum,b)=>sum+(b.elapsed_seconds??0),0)};
    }
    r.validation.africomet=outcome;saveRun(run,r);
    return {run,...outcome};
  });
}
export function calibration({labels,predictions}) {
  const truth=json(path.resolve(labels)),pred=json(path.resolve(predictions));
  if(truth.provenance?.kind!=='human' || !truth.provenance.reviewer || !Array.isArray(truth.units) || !Array.isArray(pred.units))fail('Calibration needs separately supplied human labels and predictions');
  const ids=new Set(truth.units.map(x=>x.id));
  if(ids.size!==truth.units.length || pred.units.length!==ids.size || new Set(pred.units.map(x=>x.id)).size!==ids.size || pred.units.some(x=>!ids.has(x.id)))fail('Calibration units must match exactly');
  let tp=0,fp=0,fn=0,tn=0;
  for(const t of truth.units){const p=pred.units.find(x=>x.id===t.id);if(typeof t.issue!=='boolean'||typeof p.issue!=='boolean')fail('Issue labels must be booleans');if(t.issue&&p.issue)tp++;else if(!t.issue&&p.issue)fp++;else if(t.issue)fn++;else tn++;}
  const result={units:ids.size,tp,fp,fn,tn,recall:tp+fn?tp/(tp+fn):null,precision:tp+fp?tp/(tp+fp):null,falsePositiveRate:fp+tn?fp/(fp+tn):null};
  if(truth.baselineMinutes!==undefined || pred.reviewMinutes!==undefined){
    if(!(truth.baselineMinutes>0)||!(pred.reviewMinutes>=0))fail('Supply positive baselineMinutes and nonnegative reviewMinutes including checking suggestions');
    result.effortReduction=1-pred.reviewMinutes/truth.baselineMinutes;
  }
  return result;
}

function args(argv) {
  const [command,...rest]=argv,opts={};
  for(let i=0;i<rest.length;i++){
    if(!rest[i].startsWith('--')||!rest[i+1]||rest[i+1].startsWith('--'))fail('Options require --name value');
    const key=rest[i].slice(2).replace(/-([a-z])/g,(_,c)=>c.toUpperCase());if(Object.hasOwn(opts,key))fail('Duplicate option');opts[key]=rest[++i];
  }
  return {command,opts};
}
export function vale({root:inputRoot,scope,keys,binary,textFile}) {
  const root=fs.realpathSync(inputRoot??process.cwd());
  if(textFile!==undefined){
    if(scope!==undefined||keys!==undefined)fail('Choose either --text-file or catalog --scope/--keys');
    const selected=safePath(root,textFile);
    if(!fs.statSync(selected).isFile()||!['.txt','.md'].includes(path.extname(selected)))fail('Plain English input must be a .txt or .md file');
    const text=read(selected),file=rel(root,selected);
    if(!text.trim())fail('No English text selected');
    return {...lintEnglishText(text,{file,binary}),inputs:[{file,sha256:sha(text)}]};
  }
  if(scope){
    const selected=safePath(root,scope);
    if(fs.statSync(selected).isFile()&&path.basename(selected)!=='en.json')fail('Vale checks English en.json catalogs only');
  }
  const prefixes=keys?.split(',').filter(Boolean),units=[],inputs=[];
  for(const pair of catalogPairs(root,scope)){
    const text=read(pair.en),file=rel(root,pair.en);
    inputs.push({file,sha256:sha(text)});
    for(const [key,value] of flattenCatalog(parseCatalog(text))){
      if(!prefixes||prefixes.some(prefix=>key===prefix||key.startsWith(prefix+'/')))units.push({file,key,text:value});
    }
  }
  if(!units.length)fail('No English catalog values selected');
  return {...lintEnglishCatalogs(units,{root,binary}),inputs};
}
export function main(argv=process.argv.slice(2)) {
  const {command,opts}=args(argv);
  const options={prepare:['root','scope','out','keys','brief','changedSince'],prethink:['root','scope','out','keys','brief','changedSince'],assess:['run','assessment'],challenge:['run','assessment'],adjudicate:['run','assessment'],propose:['run','changes'],approve:['run','ids','statement','by'],apply:['run'],verify:['run'],africomet:['run','python','model','timeout'],vale:['root','scope','keys','binary','textFile'],calibration:['labels','predictions'],references:['root']};
  if(options[command]&&Object.keys(opts).some(k=>!options[command].includes(k)))fail('Unknown option for this command');
  const commands={prepare:()=>prepare(opts),prethink:()=>prepare({...opts,mode:'prethink'}),assess:()=>assess(opts),challenge:()=>challenge(opts),adjudicate:()=>challenge({...opts,adjudicate:true}),propose:()=>propose(opts),approve:()=>approve(opts),apply:()=>apply(opts),verify:()=>verify(opts),africomet:()=>africomet(opts),vale:()=>vale(opts),calibration:()=>calibration(opts),references:()=>{
    const root=fs.realpathSync(opts.root??process.cwd()),state=referenceState(root);return {digest:state.digest,references:state.pack.references,approved:state.glossary.approved,draft:state.glossary.draft,local:state.local};
  }};
  if(!commands[command])fail('Commands: prethink, prepare, assess, challenge, adjudicate, africomet, vale, propose, approve, apply, verify, references, calibration');
  return commands[command]();
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{const result=main();process.stdout.write(serialize(result));if(result.tool==='vale'&&result.status==='unavailable')process.exitCode=1;}catch(error){process.stderr.write(error.message+'\n');process.exitCode=1;}
}
