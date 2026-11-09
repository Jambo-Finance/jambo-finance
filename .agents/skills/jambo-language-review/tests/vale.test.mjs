import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {englishLiterals,lintEnglishCatalogs} from '../scripts/vale.mjs';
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
  assert.throws(()=>main(['vale','--root',root,'--scope','apps/web/message-catalogs/authentication/registration/sw.json']),/English/);
});

const binary=process.env.JAMBO_VALE_BIN??'vale';
const installed=spawnSync(binary,['--version'],{encoding:'utf8',timeout:5_000});
test('actual Vale flags literals without crossing arguments, branches or unrelated values',
  {skip:installed.error||installed.status!==0?'Standalone Vale is not installed':false},()=>{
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
