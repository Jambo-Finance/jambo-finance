import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {englishLiterals,lintEnglishCatalogs,lintEnglishText} from '../scripts/vale.mjs';
import {main} from '../scripts/review.mjs';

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
    const result=lintEnglishCatalogs(units,{root,binary});
    assert.equal(result.executed,true);
    assert.equal(result.status,'partial');
    assert.deepEqual(result.findings.map(item=>item.key),['/flow~1name/~0label','/markup']);
    assert.deepEqual(result.findings[0].branch,['plural:count=one']);
    assert.equal(result.findings[1].match,'seamless experience');
    assert(result.findings.every(item=>item.file===file&&item.severity==='warning'));
    const phrases=['unlock the power of','take it to the next level','seamless experience',
      'game-changing','state-of-the-art',"in today's fast-paced world",'ever-evolving landscape','delve into'];
    const complete=lintEnglishCatalogs(phrases.map((text,index)=>({file,key:`/phrase${index}`,text})),{root,binary});
    assert.equal(complete.findings.length,phrases.length);
    assert.equal(lintEnglishCatalogs([{file,key:'/technical',text:'Seamless language switching. Only assigned staff may access these records.'}],{root,binary}).findings.length,0);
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
