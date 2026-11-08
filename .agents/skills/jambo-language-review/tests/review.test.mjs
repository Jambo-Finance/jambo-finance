import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {prepare,assess,challenge,propose,approve,apply,verify,replaceLeaves,calibration,africomet,main,sha} from '../scripts/review.mjs';

const project=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../..');
const reference=()=>JSON.parse(fs.readFileSync(path.join(project,'docs/skills/jambo-language-review/references/reference-pack.json'),'utf8')).references[0].id;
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
