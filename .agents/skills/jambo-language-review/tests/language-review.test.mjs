import test, {describe} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {parseCatalog,flattenCatalog,getICUSignature,inspectPair} from '../scripts/mechanical.mjs';
import {prepare,assess,challenge,propose,approve,apply,verify,replaceLeaves,calibration,africomet,main,sha} from '../scripts/review.mjs';
import {englishLiterals,lintEnglishCatalogs,lintEnglishText} from '../scripts/vale.mjs';

describe('Catalog mechanics', {concurrency: false}, () => {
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
});

describe('Review workflow', {concurrency: false}, () => {
const reference=()=>JSON.parse(fs.readFileSync(new URL('../references/reference-pack.json',import.meta.url),'utf8')).references[0].id;
function fixture(t,{en={label:'Send reply',hint:'No messages yet.'},sw={label:'Tuma jibu',hint:'Hakuna ujumbe bado.'}}={}){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'jambo-language-test-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const base=path.join(root,'apps/web/message-catalogs/example');fs.mkdirSync(base,{recursive:true});
  for(const [lang,value]of Object.entries({en,sw}))fs.writeFileSync(path.join(base,lang+'.json'),JSON.stringify(value,null,2)+'\n');
  return {root,base,en:path.join(base,'en.json'),sw:path.join(base,'sw.json'),scope:'apps/web/message-catalogs/example'};
}
const load=run=>JSON.parse(fs.readFileSync(path.join(run,'review.json'),'utf8'));
function file(run,name,value){const p=path.join(run,name);fs.writeFileSync(p,JSON.stringify(value));return p;}
function judgment(run){return {reviewer:{kind:'codex',model:'synthetic-test-only'},units:load(run).units.map(u=>({id:u.id,ratings:{en:4,sw:4},meaning:'preserved',legal:'not_applicable',findings:[]}))};}
function assessed(f){const {run}=prepare(f);assess({run,assessment:file(run,'test-assessment.json',judgment(run))});return run;}
function proposed(f){const run=assessed(f),r=load(run),unit=r.units.find(u=>u.k==='/label');const changes={changes:[{id:'C1',unit:unit.id,locale:'en',after:'Send message',reason:'Synthetic test replacement',refs:[reference()],risk:'routine'},{id:'C2',unit:unit.id,locale:'sw',after:'Tuma ujumbe',reason:'Synthetic test replacement',refs:[reference()],risk:'routine'}]};propose({run,changes:file(run,'test-changes.json',changes)});return run;}
function approved(f){const run=proposed(f);approve({run,ids:'C1',statement:'Apply only C1 from this exact test proposal.'});return run;}

test('review is compact and report-only; missing keys are reported',t=>{
  const f=fixture(t,{en:{label:'Send reply',extra:'Help'},sw:{label:'Tuma jibu'}}),before=fs.readFileSync(f.en,'utf8');
  const result=prepare(f),r=load(result.run);
  assert.equal(r.units.length,2);assert.equal(r.assessment.status,'pending');assert.equal(r.validation.mechanical.status,'fail');
  assert.equal(r.validation.africomet.status,'not_run');assert.equal(fs.readFileSync(f.en,'utf8'),before);
  assert.deepEqual(fs.readdirSync(result.run).sort(),['report.md','review.json']);
  assert.ok(fs.statSync(path.join(result.run,'review.json')).size<9000);
});
test('prethink supports a new screen brief without creating application folders',t=>{
  const f=fixture(t),brief=file(f.root,'brief.json',{screen:'New consent screen',terms:['Tax'],audience:'clients'});
  const {run}=prepare({root:f.root,mode:'prethink',brief});
  assert.equal(load(run).units.length,0);assert.ok(fs.existsSync(path.join(run,'brief.json')));
  assert.equal(load(run).validation.mechanical.status,'not_applicable');
  assert.deepEqual(fs.readdirSync(f.base).sort(),['en.json','sw.json']);
});
test('stable units, pointer scope and changed-only follow-up',t=>{
  const f=fixture(t);const first=prepare(f);const second=prepare({...f,keys:'/label'});
  assert.equal(load(second.run).units[0].id,load(first.run).units.find(u=>u.k==='/label').id);
  assert.throws(()=>prepare({...f,changedSince:first.run}),/completed, adjudicated/);
  assess({run:first.run,assessment:file(first.run,'baseline-assessment.json',judgment(first.run))});
  assert.throws(()=>prepare({...f,changedSince:first.run}),/No selected or changed/);
  fs.writeFileSync(f.en,JSON.stringify({label:'Send message',hint:'No messages yet.'}));
  const third=prepare({...f,changedSince:first.run});assert.equal(third.units,1);
});
test('paths outside catalogs, traversal, report overwrite and symlinks fail',t=>{
  const f=fixture(t);
  assert.throws(()=>prepare({...f,scope:'../'}),/escapes/);
  assert.throws(()=>prepare({...f,scope:'docs'}),/Missing|inside/);
  assert.throws(()=>prepare({...f,out:path.join(f.root,'apps/overwritten')}),/Reports must stay/);
  const out=path.join(f.root,'docs/output/language-review/fixed');prepare({...f,out});assert.throws(()=>prepare({...f,out}),/EEXIST/);
  fs.symlinkSync(f.base,path.join(f.root,'apps/web/message-catalogs/link'));
  assert.throws(()=>prepare({...f,scope:'apps/web/message-catalogs/link'}),/Symlink/);
});
test('assessment needs explicit complete coverage, truthful type and reference IDs',t=>{
  const f=fixture(t),{run}=prepare(f),data=judgment(run);
  assert.throws(()=>assess({run,assessment:file(run,'bad.json',{...data,units:[]})}),/every selected/);
  data.units[0].ratings.sw=101;assert.throws(()=>assess({run,assessment:file(run,'bad.json',data)}),/1–5/);
  data.units[0].ratings.sw=3;data.units[0].meaning='changed';assert.throws(()=>assess({run,assessment:file(run,'bad.json',data)}),/explanation/);
  data.units[0].findings=[{code:'test',severity:'major',note:'Synthetic',refs:['invented']}];assert.throws(()=>assess({run,assessment:file(run,'bad.json',data)}),/reference/);
  data.units[0].findings[0].refs=[reference()];assert.equal(assess({run,assessment:file(run,'good.json',data)}).status,'complete');
  assert.throws(()=>assess({run,assessment:path.join(run,'good.json')}),/frozen/);
});
test('challenge must be adjudicated before proposals',t=>{
  const f=fixture(t),run=assessed(f),data=judgment(run),p=file(run,'challenge.json',data);
  challenge({run,assessment:p});
  assert.throws(()=>propose({run,changes:file(run,'test-changes.json',{changes:[]})}),/Adjudicate/);
  challenge({run,assessment:p,adjudicate:true});assert.ok(load(run).adjudication);
});
test('proposals require assessment, real references and invariant preservation',t=>{
  const f=fixture(t,{en:{label:'IRS requires {count} files'},sw:{label:'IRS inahitaji {count} faili'}}),{run}=prepare(f),u=load(run).units[0];
  const change={id:'C1',unit:u.id,locale:'en',after:'Send files',reason:'Synthetic bad replacement',refs:[reference()],risk:'routine'};
  let p=file(run,'changes.json',{changes:[change]});assert.throws(()=>propose({run,changes:p}),/assessment/);
  assess({run,assessment:file(run,'assessment.json',judgment(run))});
  assert.throws(()=>propose({run,changes:p}),/invariants/);
  change.after='IRS needs {count} files';change.refs=['invented'];p=file(run,'changes.json',{changes:[change]});assert.throws(()=>propose({run,changes:p}),/reference/);
});
test('approval applies only selected exact leaves and preserves formatting',t=>{
  const f=fixture(t);const originalSw=fs.readFileSync(f.sw,'utf8');const run=approved(f);
  const result=apply({run});assert.deepEqual(result.applied,['C1']);assert.equal(JSON.parse(fs.readFileSync(f.en)).label,'Send message');
  assert.equal(fs.readFileSync(f.sw,'utf8'),originalSw);assert.equal(verify({run}).status,'verified');
  assert.throws(()=>apply({run}),/Stale|already applied/);
  const receipt=JSON.parse(fs.readFileSync(path.join(run,'receipt.json')));assert.equal(receipt.legalApproval,'not_inferred');
  const reversal=JSON.parse(fs.readFileSync(path.join(run,'reversal.json')));assert.equal(JSON.parse(reversal.files[0].original).label,'Send reply');
});
test('apply cannot run without approval and approval cannot include an unknown ID',t=>{
  const f=fixture(t),run=proposed(f);assert.throws(()=>apply({run}),/ENOENT/);
  assert.throws(()=>approve({run,ids:'C9',statement:'Approve these changes.'}),/exact/);
  assert.throws(()=>approve({run,ids:'C1,C1',statement:'Approve these changes.'}),/unique/);
});
test('stale input is rejected even when the edited leaf is unchanged',t=>{
  const f=fixture(t),run=approved(f),obj=JSON.parse(fs.readFileSync(f.en));obj.hint='Another chat changed this';fs.writeFileSync(f.en,JSON.stringify(obj));
  assert.throws(()=>apply({run}),/Stale input/);assert.equal(JSON.parse(fs.readFileSync(f.en)).label,'Send reply');
});
test('tampered proposals and approvals are rejected',t=>{
  const f=fixture(t),run=approved(f),p=JSON.parse(fs.readFileSync(path.join(run,'proposals.json')));p.changes[0].after='Unreviewed edit';fs.writeFileSync(path.join(run,'proposals.json'),JSON.stringify(p));
  assert.throws(()=>apply({run}),/identity changed/);
  const f2=fixture(t),run2=approved(f2),a=JSON.parse(fs.readFileSync(path.join(run2,'approval.json')));a.ids.push('C2');fs.writeFileSync(path.join(run2,'approval.json'),JSON.stringify(a));assert.throws(()=>apply({run:run2}),/Approval identity/);
});
test('exact string-token edits preserve escapes, indentation, CRLF and untouched bytes',()=>{
  const original='{\r\n\t"a/b": {"~key": "Old \\"quote\\"", "keep": "Untouched"}\r\n}\r\n';
  const after=replaceLeaves(original,[{k:'/a~1b/~0key',before:'Old "quote"',after:'New "quote"'}]);
  assert.equal(after,original.replace('Old','New'));assert.throws(()=>replaceLeaves(original,[{k:'/a~1b/~0key',before:'wrong',after:'New'}]),/no longer matches/);
});
test('calibration computes recall, false positives and measured effort without inventing labels',t=>{
  const f=fixture(t),labels=file(f.root,'labels.json',{provenance:{kind:'human',reviewer:'synthetic fixture, not actual native review'},baselineMinutes:100,units:[{id:'a',issue:true},{id:'b',issue:true},{id:'c',issue:false}]}),predictions=file(f.root,'predictions.json',{reviewMinutes:20,units:[{id:'a',issue:true},{id:'b',issue:false},{id:'c',issue:true}]});
  const metrics=calibration({labels,predictions});assert.equal(metrics.recall,.5);assert.equal(metrics.precision,.5);assert.equal(metrics.effortReduction,.8);
  const invalid=file(f.root,'invalid.json',{provenance:{kind:'codex'},units:[]});assert.throws(()=>calibration({labels:invalid,predictions}),/human labels/);
});
test('unavailable AfriCOMET is recorded as unavailable, never an invented score',t=>{
  const f=fixture(t),{run}=prepare(f);const result=africomet({run,python:path.join(f.root,'not-installed')});
  assert.equal(result.status,'unavailable');assert.equal(result.executed,false);assert.equal(load(run).validation.africomet.executed,false);
});
test('unknown options and commands fail instead of quietly editing',()=>{
  assert.throws(()=>main(['apply','--scope','all']),/Unknown option/);assert.throws(()=>main(['publish']),/Commands:/);
  assert.throws(()=>main(['apply','--run']),/Options require/);
});
test('receipt omissions are rejected even if their digest is recomputed',t=>{
  const f=fixture(t),run=approved(f);apply({run});
  const p=path.join(run,'receipt.json'),receipt=JSON.parse(fs.readFileSync(p));delete receipt.digest;receipt.files=[];receipt.digest=sha(JSON.stringify(receipt)+'\n');fs.writeFileSync(p,JSON.stringify(receipt));
  assert.throws(()=>verify({run}),/file set/);
});
test('reference changes and source-context changes invalidate authorization',t=>{
  const f=fixture(t),run=approved(f);fs.writeFileSync(path.join(f.root,'AGENTS.md'),'new project instructions');assert.throws(()=>apply({run}),/References changed/);
  const f2=fixture(t),source=path.join(f2.root,'apps/web/src/page.tsx');fs.mkdirSync(path.dirname(source),{recursive:true});fs.writeFileSync(source,'original behavior');
  const brief=file(f2.root,'context.json',{files:['apps/web/src/page.tsx']});const run2=approved({...f2,brief});fs.writeFileSync(source,'changed behavior');assert.throws(()=>apply({run:run2}),/Stale input/);
});
test('multi-file commit failure reverses every committed file and preserves permissions',t=>{
  const f=fixture(t),run=proposed(f),originalEn=fs.readFileSync(f.en,'utf8'),originalSw=fs.readFileSync(f.sw,'utf8');
  fs.chmodSync(f.en,0o640);approve({run,ids:'C1,C2',statement:'Apply both exact synthetic test proposals.'});
  const originalRename=fs.renameSync;let thrown=false;
  fs.renameSync=(from,to)=>{if(to===f.sw&&!thrown){thrown=true;throw new Error('synthetic second-file failure');}return originalRename(from,to);};
  try{assert.throws(()=>apply({run}),/second-file failure/);}finally{fs.renameSync=originalRename;}
  assert.equal(fs.readFileSync(f.en,'utf8'),originalEn);assert.equal(fs.readFileSync(f.sw,'utf8'),originalSw);assert.equal(fs.statSync(f.en).mode&0o777,0o640);
  assert.ok(fs.existsSync(path.join(run,'failure.json')));assert.ok(!fs.existsSync(path.join(run,'receipt.json')));
});
test('file-mode failure occurs before source replacement',t=>{
  const f=fixture(t),run=approved(f),before=fs.readFileSync(f.en,'utf8'),original=fs.chmodSync;
  fs.chmodSync=(target,mode)=>{if(target.startsWith(f.en+'.'))throw new Error('synthetic mode failure');return original(target,mode);};
  try{assert.throws(()=>apply({run}),/mode failure/);}finally{fs.chmodSync=original;}
  assert.equal(fs.readFileSync(f.en,'utf8'),before);
});
test('a writer completing before lock acquisition cannot be overwritten by a stale assessment',t=>{
  const f=fixture(t),{run}=prepare(f),assessment=file(run,'assessment.json',judgment(run)),originalOpen=fs.openSync;
  let injected=false;
  fs.openSync=(target,...args)=>{
    if(target===path.join(run,'.lock')&&!injected){injected=true;const r=load(run);r.assessment={status:'complete',reviewer:{kind:'codex',model:'first-writer'},units:[]};fs.writeFileSync(path.join(run,'review.json'),JSON.stringify(r)+'\n');}
    return originalOpen(target,...args);
  };
  try{assert.throws(()=>assess({run,assessment}),/before lock acquisition/);}finally{fs.openSync=originalOpen;}
  assert.equal(load(run).assessment.reviewer.model,'first-writer');
});
test('independent validator batches all units and marks stub scores as synthetic test evidence',t=>{
  const en={},sw={};for(let i=0;i<130;i++){en['key'+i]='Send reply';sw['key'+i]='Tuma jibu';}
  const f=fixture(t,{en,sw}),{run}=prepare(f),stub=path.join(f.root,'synthetic-validator');
  fs.writeFileSync(stub,'#!/usr/bin/env node\nlet s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.stdout.write(JSON.stringify({status:"completed",executed:true,backend:"synthetic-test-stub",scores:JSON.parse(s).units.map(u=>({id:u.id,score:0.5}))})));\n',{mode:0o700});
  const result=africomet({run,python:stub});assert.equal(result.scores.length,130);assert.equal(result.batches,2);assert.equal(result.backend,'synthetic-test-stub');
});
});

describe('Vale', {concurrency: false}, () => {
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../..');
const file='apps/web/message-catalogs/synthetic/en.json';
const units=[
  {file,key:'/flow~1name/~0label',text:'{count, plural, one {Unlock the power of your account.} other {Only assigned staff may view these records.}}'},
  {file,key:'/markup',text:'A <strong>seamless experience</strong> for you.'},
  {file,key:'/argument',text:'Hello {stateOfTheArt}.'},
  {file,key:'/qualifier',text:'Only assigned staff may access records. Verification does not grant signing authority.'},
  {file,key:'/split',text:'Unlock the {value} power of your account.'},
  {file,key:'/separate-one',text:'Unlock the'},
  {file,key:'/separate-two',text:'power of your account.'},
  {file,key:'/bad',text:'{count, plural, one {unfinished}'},
];

test('English extraction keeps branch identity and excludes argument/tag syntax',()=>{
  const result=englishLiterals(units,root);
  assert.equal(result.skipped.length,1);
  assert.equal(result.skipped[0].key,'/bad');
  assert(!result.literals.some(item=>item.text.includes('stateOfTheArt')||item.text.includes('<strong>')));
  const branch=result.literals.find(item=>item.text.startsWith('Unlock the power'));
  assert.deepEqual(branch.branch,['plural:count=one']);
  assert.equal(branch.key,'/flow~1name/~0label');
});

test('missing Vale is unavailable and a Swahili file cannot select an English check',()=>{
  assert.equal(lintEnglishCatalogs(units,{root,binary:path.join(root,'not-installed-vale')}).status,'unavailable');
  const unavailable=lintEnglishText('Please confirm the documents.',{binary:path.join(root,'not-installed-vale')});
  assert.equal(unavailable.status,'unavailable');
  assert.equal(unavailable.executed,false);
  assert.throws(()=>main(['vale','--root',root,'--scope','apps/web/message-catalogs/authentication/registration/sw.json']),/English/);
});

const binary=process.env.JAMBO_VALE_BIN??'vale';
const installed=spawnSync(binary,['--version'],{encoding:'utf8',timeout:5_000});
const actualVale={skip:installed.error||installed.status!==0?'Standalone Vale is not installed':false};
test('actual Vale flags literals without crossing arguments, branches or unrelated values',
  actualVale,()=>{
    const phrases=['unlock the power of','take it to the next level','seamless experience',
      'game-changing','state-of-the-art',"in today's fast-paced world",'ever-evolving landscape','delve into'];
    const phraseUnits=phrases.map((text,index)=>({file,key:`/phrase${index}`,text}));
    const technical={file,key:'/technical',text:'Seamless language switching. Only assigned staff may access these records.'};
    const result=lintEnglishCatalogs([...units,...phraseUnits,technical],{root,binary});
    assert.equal(result.executed,true);
    assert.equal(result.status,'partial');
    assert.deepEqual(result.skipped.map(item=>item.key),['/bad']);
    assert.deepEqual(result.findings.map(item=>item.key),['/flow~1name/~0label','/markup',...phraseUnits.map(item=>item.key)]);
    assert.deepEqual(result.findings[0].branch,['plural:count=one']);
    assert.equal(result.findings[1].match,'seamless experience');
    assert(result.findings.every(item=>item.file===file&&item.severity==='warning'));
  });

test('catalog inputs isolate repetition and wordiness across values, ICU branches, arguments and tags',actualVale,()=>{
  const selected=[
    {file,key:'/first',text:'the'},
    {file,key:'/second',text:'the'},
    {file,key:'/branches',text:'{count, plural, one {the} other {the}}'},
    {file,key:'/argument',text:'the {name} the'},
    {file,key:'/tags',text:'the <strong>the</strong>'},
    {file,key:'/phrase-first',text:'in order'},
    {file,key:'/phrase-second',text:'to continue.'},
    {file,key:'/real-repeat',text:'the the'},
    {file,key:'/real-wordiness',text:'Please confirm in order to continue.'},
  ];
  const before=JSON.stringify(selected);
  const result=lintEnglishCatalogs(selected,{root,binary});
  assert.equal(result.status,'complete');
  assert.equal(result.executed,true);
  assert.deepEqual(result.findings.map(({key,rule,match,literalSpan})=>({key,rule,match,literalSpan})),[
    {key:'/real-repeat',rule:'JamboPlainEnglish.RepeatedWords',match:'the the',literalSpan:[1,7]},
    {key:'/real-wordiness',rule:'JamboPlainEnglish.Wordiness',match:'in order to',literalSpan:[16,26]},
  ]);
  assert.equal(result.configuration.grammar,'not_run_catalog_fragments');
  assert.equal(JSON.stringify(selected),before);
});

function fixture(t){
  const selectedRoot=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'jambo-vale-text-')));
  t.after(()=>fs.rmSync(selectedRoot,{recursive:true,force:true}));
  return selectedRoot;
}

test('full-text checks expose spelling, repetition, clarity and grammar suggestions at all severities',actualVale,()=>{
  const result=lintEnglishText('Please recieve the the documents in order to continue. That is besides the point.',{binary});
  assert.equal(result.status,'complete');
  assert.equal(result.executed,true);
  assert.equal(result.configuration.grammar,'Harper');
  const byRule=new Map(result.findings.map(finding=>[finding.rule,finding]));
  assert.equal(byRule.get('JamboPlainEnglish.Spelling').match,'recieve');
  assert.equal(byRule.get('JamboPlainEnglish.RepeatedWords').match,'the the');
  assert.deepEqual(byRule.get('JamboPlainEnglish.Wordiness').action,{name:'replace',params:['to']});
  assert.deepEqual(byRule.get('JamboPlainEnglish.Wordiness').suggestions,['to']);
  assert.equal(byRule.get('Harper.BesideThePoint').severity,'error');
  assert.deepEqual(new Set(result.findings.map(finding=>finding.severity)),new Set(['error','warning','suggestion']));
});

test('dictionary-dependent grammar canary distinguishes possessive use but retains known false positives and misses',actualVale,()=>{
  const bad=lintEnglishText("The partnership changed it's policy.",{binary});
  assert.equal(bad.executed,true);
  const finding=bad.findings.find(item=>item.rule==='Harper.ItsPossessive');
  assert.equal(finding.match,"it's");
  assert.deepEqual(finding.span,[25,28]);
  assert.deepEqual(finding.suggestions,['its']);
  assert.deepEqual(finding.action,{name:'replace',params:['its']});
  const good=lintEnglishText('The partnership changed its policy.',{binary});
  assert.equal(good.executed,true);
  assert.deepEqual(good.findings,[]);
  // Pinned-package behavior, explicitly not an English correctness oracle.
  const falsePositive=lintEnglishText("They doubt it's Tesla this year.",{binary});
  assert(falsePositive.findings.some(item=>item.rule==='Harper.ItsPossessive'));
  const missedError=lintEnglishText('We will filed the return.',{binary});
  assert.equal(missedError.executed,true);
  assert.deepEqual(missedError.findings,[]);
});

test('Unicode and CRLF findings remain locatable in normalized text and catalog literals',actualVale,()=>{
  const text="🙂 café recieve\r\nThe partnership changed it's policy.\rAnother line.";
  const result=lintEnglishText(text,{file:'unicode.txt',binary});
  assert.equal(result.status,'complete');
  const normalized=text.replace(/\r\n?/g,'\n').split('\n');
  assert.deepEqual(result.findings.map(({line,span,match})=>({line,span,match})),[
    {line:1,span:[8,14],match:'recieve'},
    {line:2,span:[25,28],match:"it's"},
  ]);
  for(const finding of result.findings){
    assert.equal(Array.from(normalized[finding.line-1]).slice(finding.span[0]-1,finding.span[1]).join(''),finding.match);
  }
  const selected=[{file,key:'/unicode',text:'🙂 café\r\nrecieve'}];
  const literals=englishLiterals(selected,root).literals;
  const catalog=lintEnglishCatalogs(selected,{root,binary});
  assert.equal(catalog.status,'complete');
  assert.equal(catalog.findings.length,1);
  const finding=catalog.findings[0];
  assert.equal(finding.key,'/unicode');
  assert.equal(Array.from(literals[0].text).slice(finding.literalSpan[0]-1,finding.literalSpan[1]).join(''),finding.match);
  assert.equal(finding.match,'recieve');
});

async function isolatedVale(t,change){
  const selectedRoot=fixture(t),skill=path.join(selectedRoot,'skill');
  fs.mkdirSync(path.join(skill,'scripts'),{recursive:true});
  fs.mkdirSync(path.join(skill,'references'),{recursive:true});
  const source=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
  for(const file of ['vale.mjs','mechanical.mjs'])fs.copyFileSync(path.join(source,'scripts',file),path.join(skill,'scripts',file));
  fs.cpSync(path.join(source,'references/vale'),path.join(skill,'references/vale'),{recursive:true});
  change(path.join(skill,'references/vale'));
  return import(pathToFileURL(path.join(skill,'scripts/vale.mjs')).href);
}

test('missing, corrupt or truncated pinned package fails closed for both profiles',async t=>{
  const mutations={
    'missing dictionary':directory=>fs.unlinkSync(path.join(directory,'styles/config/dictionaries/harper.dict')),
    'corrupt dictionary':directory=>fs.appendFileSync(path.join(directory,'styles/config/dictionaries/harper.dict'),'\ncorrupted'),
    'corrupt rule':directory=>fs.appendFileSync(path.join(directory,'styles/Harper/ItsPossessive.yml'),'\n# altered'),
    'missing notice':directory=>fs.unlinkSync(path.join(directory,'Harper.NOTICE')),
    'missing required dictionary manifest entry':directory=>{
      const file=path.join(directory,'harper-package.json'),manifest=JSON.parse(fs.readFileSync(file));
      delete manifest.files['styles/config/dictionaries/harper.dict'];fs.writeFileSync(file,JSON.stringify(manifest));
    },
    'unsupported pin':directory=>{
      const file=path.join(directory,'harper-package.json'),manifest=JSON.parse(fs.readFileSync(file));
      manifest.version='v0.0.0';fs.writeFileSync(file,JSON.stringify(manifest));
    },
    'omitted grammar rule':directory=>{
      const file=path.join(directory,'harper-package.json'),manifest=JSON.parse(fs.readFileSync(file));
      delete manifest.files['styles/Harper/ItsPossessive.yml'];fs.writeFileSync(file,JSON.stringify(manifest));
    },
    'invalid digest':directory=>{
      const file=path.join(directory,'harper-package.json'),manifest=JSON.parse(fs.readFileSync(file));
      manifest.files['styles/config/dictionaries/harper.dict']='not-a-sha256';fs.writeFileSync(file,JSON.stringify(manifest));
    },
    'manifest path escape':directory=>{
      const file=path.join(directory,'harper-package.json'),manifest=JSON.parse(fs.readFileSync(file));
      const expected=manifest.files['Harper.NOTICE'];delete manifest.files['Harper.NOTICE'];manifest.files['../outside']=expected;
      fs.writeFileSync(file,JSON.stringify(manifest));
    },
    'symlink resource':directory=>{
      const file=path.join(directory,'styles/config/dictionaries/harper.dict');fs.renameSync(file,file+'.target');fs.symlinkSync('harper.dict.target',file);
    },
  };
  for(const [name,change] of Object.entries(mutations))await t.test(name,async t=>{
    const checker=await isolatedVale(t,change);
    for(const result of [checker.lintEnglishText('Please confirm the documents.',{binary:'not-executed-vale'}),
      checker.lintEnglishCatalogs([{file,key:'/body',text:'Please confirm the documents.'}],{root,binary:'not-executed-vale'})]){
      assert.equal(result.status,'unavailable');assert.equal(result.executed,false);
      assert.equal(result.reason,'RULE_RESOURCES_UNAVAILABLE');assert.deepEqual(result.findings,[]);
    }
  });
});

function fakeVale(t,version,body='process.exit(99);'){
  const directory=fixture(t),binary=path.join(directory,'vale.mjs');
  fs.writeFileSync(binary,`#!/usr/bin/env node\nif(process.argv.includes('--version')){console.log(${JSON.stringify(version)});}else{${body}}\n`,{mode:0o700});
  return {directory,binary};
}

test('unsupported or malformed Vale versions are unavailable before a check runs',t=>{
  for(const [version,reason] of [['vale version 3.15.9','VALE_VERSION_UNSUPPORTED'],['unexpected version','VALE_VERSION_UNRECOGNIZED']]){
    const stub=fakeVale(t,version);
    const result=lintEnglishText('Please confirm the documents.',{binary:stub.binary});
    assert.equal(result.status,'unavailable');assert.equal(result.executed,false);assert.equal(result.reason,reason);
  }
});

test('catalog temporary inputs are removed even when output validation rejects a finding',t=>{
  const stub=fakeVale(t,'vale version 3.26.0');
  const log=path.join(stub.directory,'input-directory.json');
  fs.writeFileSync(stub.binary,`#!/usr/bin/env node
    if(process.argv.includes('--version')){console.log('vale version 3.26.0');}
    else{const fs=await import('node:fs');const directory=process.argv.at(-1);
      fs.writeFileSync(${JSON.stringify(log)},JSON.stringify({directory,files:fs.readdirSync(directory)}));
      console.log(JSON.stringify({[directory+'/00000000.txt']:[{Line:1,Span:[1,3],Check:'Unpinned.Rule',Severity:'warning',Match:'the',Message:'Unexpected'}]}));}
  `,{mode:0o700});
  assert.throws(()=>lintEnglishCatalogs([{file,key:'/one',text:'the'},{file,key:'/two',text:'the'}],{root,binary:stub.binary}),/Unexpected Vale finding/);
  const observed=JSON.parse(fs.readFileSync(log));assert.equal(observed.files.length,2);
  assert.equal(fs.existsSync(observed.directory),false);
});

test('actual Vale checks raw email text with braces, tags, CRLF and multiline phrases',actualVale,()=>{
  const text='Subject: Document question {unfinished\r\n\r\nHello <partner>,\r\nA seamless\r\nexperience.\r\nA game-changing claim for [Your name].\r\n';
  const result=lintEnglishText(text,{file:'email.txt',binary});
  assert.equal(result.executed,true);
  assert.equal(result.status,'complete');
  assert.equal(result.inputMode,'text');
  assert.deepEqual(result.skipped,[]);
  assert.deepEqual(result.findings.map(({line,span,match})=>({line,span,match})),[
    {line:4,span:[3,21],match:'seamless\nexperience'},
    {line:6,span:[3,15],match:'game-changing'},
  ]);
  assert(result.findings.every(item=>item.file==='email.txt'&&!Object.hasOwn(item,'key')));
});

const replyHook = fileURLToPath(new URL('../scripts/reply-hook.mjs', import.meta.url));
function runReplyHook(event, valeBinary = binary) {
  const result = spawnSync(process.execPath, [replyHook], {
    input: JSON.stringify(event), encoding: 'utf8', timeout: 6_000,
    env: {...process.env, JAMBO_VALE_BIN: valeBinary},
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

test('Codex and subagent reply hooks give bounded advice without disclosing the reply', actualVale, () => {
  const reply = [
    'We will will review the draft.',
    "The partnership changed it's policy.",
    'Check the the first result.',
    'Keep the the second result.',
  ].join('\n');
  for (const [event, author] of [['Stop', 'Codex'], ['SubagentStop', 'subagent']]) {
    const output = runReplyHook({hook_event_name: event, last_assistant_message: reply});
    assert.deepEqual(Object.keys(output), ['systemMessage']);
    assert.match(output.systemMessage, new RegExp('for the ' + author + ' reply'));
    assert.match(output.systemMessage, /On line 1, check for a repeated word/);
    assert.match(output.systemMessage, /check grammar and usage/);
    assert.equal(output.systemMessage.match(/On line /g).length, 3);
    assert.doesNotMatch(output.systemMessage, /will will|partnership|second result/);
  }
});

test('reply hook skips Markdown code, quotations, marked Swahili and linked paths', actualVale, () => {
  const reply = [
    'The draft passed the check.',
    'See /apps/synthetic/the-the.md and [the guide](/the-the/the-the).',
    '~~~sh',
    'the the',
    '~~~',
    '> the the',
    'The label reads “the the”.',
    'The draft says "the the".',
    '**Swahili:** Pole pole.',
    '- Kiswahili: Pole pole.',
  ].join('\n');
  assert.deepEqual(runReplyHook({hook_event_name: 'Stop', last_assistant_message: reply}), {});
});

test('reply hook completes quietly when the message or checker is unavailable', () => {
  for (const event of [
    null,
    {hook_event_name: 'Stop', last_assistant_message: null},
    {hook_event_name: 'SubagentStop', last_assistant_message: ' '},
    {hook_event_name: 'SessionStart', last_assistant_message: 'The check check passed.'},
    {hook_event_name: 'Stop', last_assistant_message: 'a'.repeat(24_001)},
  ]) assert.deepEqual(runReplyHook(event), {});
  assert.deepEqual(runReplyHook({hook_event_name: 'Stop', last_assistant_message: 'The check check passed.'},
    path.join(root, 'not-installed-vale')), {});
});

test('text-file CLI needs no catalogs, checks Markdown as text and leaves its input unchanged',actualVale,t=>{
  const selectedRoot=fixture(t),file=path.join(selectedRoot,'draft.md');
  const text='Subject: {Document question\r\n\r\n[Unlock the power of](/support)\r\nThank you, [Your name]\r\n';
  fs.writeFileSync(file,text);
  const before=fs.readdirSync(selectedRoot);
  const cli=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../scripts/review.mjs');
  const result=spawnSync(process.execPath,[cli,'vale','--root',selectedRoot,'--text-file','draft.md','--binary',binary],{encoding:'utf8',timeout:30_000});
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stderr,'');
  const output=JSON.parse(result.stdout);
  assert.equal(output.executed,true);
  assert.equal(output.status,'complete');
  assert.deepEqual(output.inputs,[{file:'draft.md',sha256:createHash('sha256').update(text).digest('hex')}]);
  assert.equal(output.findings.length,1);
  assert.equal(output.findings[0].match,'Unlock the power of');
  assert.equal(output.findings[0].line,3);
  assert.equal(fs.readFileSync(file,'utf8'),text);
  assert.deepEqual(fs.readdirSync(selectedRoot),before);
  const unavailable=spawnSync(process.execPath,[cli,'vale','--root',selectedRoot,'--text-file','draft.md','--binary',path.join(selectedRoot,'missing-vale')],{encoding:'utf8',timeout:5_000});
  assert.equal(unavailable.status,1);
  assert.equal(JSON.parse(unavailable.stdout).executed,false);
  assert.equal(JSON.parse(unavailable.stdout).status,'unavailable');
});

test('plain-text selection rejects mixed modes, root escapes, symlinks and invalid input files',t=>{
  const selectedRoot=fixture(t);
  fs.writeFileSync(path.join(selectedRoot,'draft.txt'),'Please confirm the documents.');
  fs.writeFileSync(path.join(selectedRoot,'blank.txt'),' \n');
  fs.writeFileSync(path.join(selectedRoot,'draft.json'),'{}');
  fs.mkdirSync(path.join(selectedRoot,'directory.txt'));
  fs.symlinkSync('draft.txt',path.join(selectedRoot,'linked.txt'));
  const check=(...options)=>main(['vale','--root',selectedRoot,...options]);
  assert.throws(()=>check('--text-file','draft.txt','--scope','anywhere'),/Choose either/);
  assert.throws(()=>check('--text-file','draft.txt','--keys','/heading'),/Choose either/);
  assert.throws(()=>check('--text-file','../escape.txt'),/escapes/);
  assert.throws(()=>check('--text-file','linked.txt'),/Symlink/);
  assert.throws(()=>check('--text-file','blank.txt'),/No English text/);
  assert.throws(()=>check('--text-file','draft.json'),/\.txt or \.md/);
  assert.throws(()=>check('--text-file','directory.txt'),/\.txt or \.md/);
});
});

// The adapter's unittest cases run in Python so mocks and temporary directories
// keep their original per-case lifetimes. Node exposes the named suite entry.
const adapterTests = String.raw`"""Dependency-free adapter tests. Model outputs here are MOCKED, not language evidence."""

import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

SCRIPT = Path(sys.argv.pop(1)).resolve()
spec = importlib.util.spec_from_file_location("jambo_africomet", SCRIPT)
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)


class AdapterTests(unittest.TestCase):
    def setUp(self):
        environment = patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.path = self.root / "africomet-manifest.json"
        self.args = argparse.Namespace(model=adapter.MODEL, manifest=str(self.path), offline=True)
        self.units = [{"id": "example", "source": "Save changes", "target": "Hifadhi mabadiliko"}]
        self.raw = json.dumps({"units": self.units}).encode()

    def write_manifest(self):
        self.checkpoint = self.root / "checkpoints" / "model.ckpt"
        self.checkpoint.parent.mkdir()
        self.checkpoint.write_bytes(b"MOCK CHECKPOINT: not a real model")
        self.expected_hash = adapter.sha256_file(self.checkpoint)
        self.manifest = {"schema_version": 1, "model": adapter.MODEL, "revision": adapter.REVISION,
                         "checkpoint_sha256": self.expected_hash, "encoder": adapter.ENCODER,
                         "encoder_revision": adapter.ENCODER_REVISION,
                         "checkpoint": "checkpoints/model.ckpt", "artifacts": {
                             "checkpoints/model.ckpt": {"bytes": self.checkpoint.stat().st_size,
                                                         "sha256": self.expected_hash}}}
        self.path.write_text(json.dumps(self.manifest))
        mocked_hash = patch.object(adapter, "CHECKPOINT_SHA256", self.expected_hash)
        mocked_hash.start()
        self.addCleanup(mocked_hash.stop)

    def fake_model(self, scores=None):
        model = Mock()
        model.requires_references.return_value = False
        model.encoder.tokenizer.encode.return_value = [1, 2, 3]
        model.encoder.max_positions = 512
        model.predict.return_value = types.SimpleNamespace(scores=scores if scores is not None else [0.7])
        return model

    def run_mocked(self, model):
        self.write_manifest()
        module = types.ModuleType("comet")
        module.load_from_checkpoint = Mock(return_value=model)
        with patch.dict(sys.modules, {"comet": module}), patch.object(adapter, "package_versions", return_value={"unbabel-comet": "2.2.4"}):
            result = adapter.run(self.args, self.raw)
        return result, module

    def test_unicode_payload_preserved(self):
        self.assertEqual(adapter.validate_payload({"units": self.units}), self.units)

    def test_duplicate_ids_rejected(self):
        with self.assertRaisesRegex(adapter.AdapterError, "duplicate"):
            adapter.validate_payload({"units": self.units * 2})

    def test_missing_or_empty_field_rejected(self):
        for bad in ({"id": "x", "source": "a"}, {"id": "x", "source": "a", "target": "  "}):
            with self.assertRaises(adapter.AdapterError):
                adapter.validate_payload({"units": [bad]})

    def test_bad_types_rejected(self):
        for bad in (None, [], {"units": "text"}, {"units": [None]}):
            with self.assertRaises(adapter.AdapterError):
                adapter.validate_payload(bad)

    def test_empty_batch_rejected(self):
        with self.assertRaises(adapter.AdapterError):
            adapter.validate_payload({"units": []})

    def test_oversized_text_rejected(self):
        self.units[0]["target"] = "a" * (adapter.MAX_TEXT_CHARS + 1)
        with self.assertRaises(adapter.AdapterError):
            adapter.validate_payload({"units": self.units})

    def test_invalid_json_has_no_execution(self):
        result = adapter.run(self.args, b"NOT JSON")
        self.assertEqual(result["reason"], "invalid_json")
        self.assertFalse(result["executed"])

    def test_oversized_input_rejected_before_json(self):
        result = adapter.run(self.args, b"x" * (adapter.MAX_INPUT_BYTES + 1))
        self.assertEqual(result["reason"], "input_too_large")

    def test_unpinned_model_rejected(self):
        self.args.model = "untrusted/model"
        self.assertEqual(adapter.run(self.args, self.raw)["reason"], "unsupported_unpinned_model")

    def test_missing_setup_is_unavailable(self):
        result = adapter.run(self.args, self.raw)
        self.assertEqual(result["status"], "unavailable")
        self.assertEqual(result["reason"], "explicit_setup_required")
        self.assertFalse(result["attempted"])

    def test_wrong_provenance_rejected(self):
        self.write_manifest()
        self.manifest["revision"] = "changed"
        self.path.write_text(json.dumps(self.manifest))
        self.assertEqual(adapter.run(self.args, self.raw)["reason"], "setup_provenance_mismatch")

    def test_artifact_cannot_escape_tool_directory(self):
        self.write_manifest()
        self.manifest["artifacts"] = {"../../etc/passwd": {"bytes": 1, "sha256": "x"}}
        self.path.write_text(json.dumps(self.manifest))
        self.assertEqual(adapter.run(self.args, self.raw)["reason"], "missing_local_artifact")

    def test_changed_artifact_rejected(self):
        self.write_manifest()
        self.checkpoint.write_bytes(b"modified")
        self.assertEqual(adapter.run(self.args, self.raw)["reason"], "artifact_integrity_mismatch")

    def test_snapshot_symlink_keeps_comet_hparams_directory(self):
        self.write_manifest()
        blob = self.root / "blobs" / self.expected_hash
        blob.parent.mkdir()
        self.checkpoint.replace(blob)
        self.checkpoint.symlink_to(blob)
        with patch.object(adapter, "package_versions", return_value={"unbabel-comet": "2.2.4"}), \
                patch.object(adapter, "evaluate", return_value=[0.7]) as evaluate:
            result = adapter.run(self.args, self.raw)
        self.assertEqual(result["status"], "completed")
        self.assertEqual(evaluate.call_args.args[1].name, "model.ckpt")
        self.assertEqual(evaluate.call_args.args[1].parent.name, "checkpoints")

    def test_mocked_completion_offline_cpu_and_no_text_echo(self):
        with patch.dict(os.environ, {}, clear=True):
            model = self.fake_model()
            result, module = self.run_mocked(model)
            self.assertEqual(os.environ["HF_HUB_OFFLINE"], "1")
            self.assertEqual(os.environ["TRANSFORMERS_OFFLINE"], "1")
        self.assertEqual(result["status"], "completed")
        self.assertTrue(result["executed"])
        self.assertEqual(result["scores"], [{"id": "example", "score": 0.7}])
        module.load_from_checkpoint.assert_called_once_with(str(self.checkpoint.resolve()), local_files_only=True, strict=True)
        self.assertEqual(model.predict.call_args.kwargs["gpus"], 0)
        self.assertEqual(model.predict.call_args.kwargs["num_workers"], 0)
        serialized = json.dumps(result)
        self.assertNotIn(self.units[0]["source"], serialized)
        self.assertNotIn(self.units[0]["target"], serialized)

    def test_nan_score_not_accepted(self):
        result, _ = self.run_mocked(self.fake_model([float("nan")]))
        self.assertEqual(result["reason"], "nonfinite_score")
        self.assertFalse(result["executed"])

    def test_raw_score_is_not_clipped_into_probability(self):
        result, _ = self.run_mocked(self.fake_model([1.02]))
        self.assertEqual(result["scores"][0]["score"], 1.02)
        self.assertTrue(result["advisory_only"])
        self.assertFalse(result["calibrated_for_project"])

    def test_wrong_score_count_not_accepted(self):
        result, _ = self.run_mocked(self.fake_model([0.1, 0.2]))
        self.assertEqual(result["reason"], "invalid_score_count")

    def test_long_tokens_rejected_instead_of_silently_truncated(self):
        model = self.fake_model()
        model.encoder.tokenizer.encode.return_value = [1] * 513
        result, _ = self.run_mocked(model)
        self.assertEqual(result["reason"], "model_token_limit_exceeded")
        model.predict.assert_not_called()

    def test_reference_model_rejected(self):
        model = self.fake_model()
        model.requires_references.return_value = True
        result, _ = self.run_mocked(model)
        self.assertEqual(result["reason"], "reference_free_model_required")

    def test_failure_does_not_echo_exception_or_unit_text(self):
        model = self.fake_model()
        model.predict.side_effect = RuntimeError("PRIVATE " + self.units[0]["target"])
        result, _ = self.run_mocked(model)
        self.assertEqual(result["failure_type"], "RuntimeError")
        self.assertNotIn("PRIVATE", json.dumps(result))
        self.assertFalse(result["executed"])

    def test_cli_unavailable_receipt_is_valid_json(self):
        process = subprocess.run([sys.executable, str(SCRIPT), "--offline", "--manifest", str(self.path)],
                                 input=self.raw, capture_output=True, check=False)
        self.assertEqual(process.returncode, 2)
        self.assertEqual(json.loads(process.stdout)["status"], "unavailable")
        self.assertEqual(process.stderr, b"")


if __name__ == "__main__":
    unittest.main(verbosity=2)`;

describe('AfriCOMET adapter', {concurrency: false}, () => {
  test('runs the Python adapter contract checks offline', t => {
    const python = process.env.JAMBO_AFRICOMET_TEST_PYTHON ?? process.env.JAMBO_AFRICOMET_PYTHON ?? 'python3';
    const adapter = fileURLToPath(new URL('../scripts/africomet.py', import.meta.url));
    const result = spawnSync(python, ['-B', '-c', adapterTests, adapter], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (result.error) throw result.error;
    const output = result.stdout + result.stderr;
    assert.equal(result.status, 0, output);
    const summary = output.match(/^Ran ([1-9]\d*) tests? in /m);
    assert.ok(summary, output);
    assert.doesNotMatch(output, /\(skipped=|\.\.\. skipped /);
    t.diagnostic(`Python unittest: ${summary[1]} cases passed`);
  });
});
