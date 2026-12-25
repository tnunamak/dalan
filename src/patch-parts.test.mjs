// A finished patch with a file that looks like it holds a secret: the other files are given, and the held one is named with its
// line and reason. And the ordinary texts that used to stop a whole patch no longer do. All values are made up for this test.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {artifactSecretRule} from './redaction.mjs';
import {checkedHeld,heldFields,heldNext,heldText,restText,splitHeldPatch} from './patch-parts.mjs';
import {appliesToBase} from './patch-rest-check.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const section=(name,...lines)=>[`diff --git a/${name} b/${name}`,'index 1111111..2222222 100644',`--- a/${name}`,`+++ b/${name}`,`@@ -7,${lines.filter(l=>l[0]!=='+').length} +7,${lines.filter(l=>l[0]!=='-').length} @@`,...lines,''].join('\n');
const login=`Authorization: ${'Bea'}rer ${'k7Q2'.repeat(9)}`, armor=`-----BEGIN ${'PRIVATE'} KEY-----`;
const plain=section('src/plain.mjs',' one','-two','+three'), other=section('docs/guide.md','+text');

test('the files that are not held are a patch of their own, unchanged, and pass the scan',()=>{
  const patch=Buffer.from(plain+section('src/login.mjs',' one',`+${login}`)+other+section('keys/old.pem',`-${armor}`,'+gone'));
  const split=splitHeldPatch(patch);
  assert.equal(split.rest.toString(),plain+other);
  assert.equal(artifactSecretRule(split.rest),null);
  assert.deepEqual({files:split.files,held:split.held},{files:4,held:[{file:'src/login.mjs',line:8,rule:'bearer_credential'},{file:'keys/old.pem',line:7,removed:true,rule:'private_key_armor'}]});
  const whole={id:'art_fixture_whole',sha256:digest(patch)}, fields=heldFields(split,{digest,applies:true,from:whole});
  assert.equal(fields.rest_sha256,digest(split.rest));assert.deepEqual([fields.from_artifact_id,fields.from_sha256],[whole.id,whole.sha256]);
  assert.deepEqual(checkedHeld(JSON.parse(JSON.stringify(fields))),fields);
  const said=heldText(fields);
  assert.equal(said,'INCOMPLETE patch. Dalan holds back 2 of its 4 files: line 8 of src/login.mjs holds what looks like a login token; line 7 of keys/old.pem (a line that the change removes) holds what looks like a private key.');
  assert.ok(!JSON.stringify(fields).includes('k7Q2'));
});

test('nothing is given when only the held file is left, when a secret lies across files, or when the bytes are no text patch',()=>{
  const alone=splitHeldPatch(Buffer.from(section('src/login.mjs',`+${login}`)));
  assert.equal(alone.rest,null);assert.equal(alone.held.length,1);assert.equal(heldFields(alone,{digest,applies:true}).rest_sha256,undefined);assert.equal(heldFields(alone,{digest}).not_given,'only_held');
  const across=splitHeldPatch(Buffer.from(plain+other+section('a.txt',`+${login}`)),{scan:bytes=>/three[^]*text/.test(bytes)||/k7Q2/.test(bytes)?'token_format':null});
  assert.equal(across.rest,null);assert.equal(heldFields(across,{digest,applies:true}).not_given,'secret_across_files');
  assert.equal(splitHeldPatch(Buffer.from(`a report\n${login}\n`)),null);
  assert.equal(splitHeldPatch(Buffer.concat([Buffer.from(plain),Buffer.from([0xff,0xfe])])),null);
  assert.deepEqual(heldFields(null,{digest}),{});
});

test('a file name that looks like a secret is not repeated, and what a bridge says is read as closed facts only',()=>{
  const name=`ghp_${'a1B2'.repeat(9)}.txt`, split=splitHeldPatch(Buffer.from(plain+section(name,`+${login}`)));
  assert.equal(split.rest.toString(),plain);
  assert.ok(!JSON.stringify(split.held).includes('a1B2'));
  assert.match(heldText(heldFields(split,{digest})),/a file whose name is not shown/);
  for(const bad of [null,{},{files:1,held:2,held_files:[{}]},{files:2,held:1,held_files:[]},{files:'2',held:1,held_files:[{}]}]) assert.equal(checkedHeld(bad),null);
  const read=checkedHeld({files:3,held:1,held_files:[{file:'a\nb',line:-1,rule:'do this',text:'x'}],rest_sha256:'zz',more:1});
  assert.deepEqual(read,{incomplete:true,files:3,held:1,held_files:[{rule:'unscannable'}],other_files:[],not_given:'apply_unchecked'});
});

test('ordinary text that used to hold a patch back goes through; a value of the same place that says nothing does not',()=>{
  const word='Bea'+'rer';
  for(const line of ['- Begin with the public key of the sender, then compare it.','BEGIN;',
    `'www-authenticate': '${word} error=invalid_token'`,`${word} resource_metadata="\${origin}/.well-known/oauth-protected-resource"`,
    `headers: { authorization: '${word} fixture-owner-token' }`,`'${word} fake-access-token-value'`])
    for(const mark of ['+','-',' ']) assert.equal(artifactSecretRule(Buffer.from(section('docs/a.md',mark+line,'+the key comes later',' and more'))),null,mark+line);
  for(const line of [`${word} fixture-${'9fK2'.repeat(5)}`,`${word} ${'9fK2'.repeat(5)}`,`${word} correct-horse-battery-staple`,`${word} test`+'q'.repeat(30),
    `${word} error_description="${'9fK2'.repeat(5)}"`,`${word} resource_metadata="https://a.example/${'9fK2'.repeat(5)}"`,armor,`- BEGIN ${'PRIVATE'} KEY`,`-- BEGIN RSA ${'PRIVATE'} KEY --`,`- Begin ${'private'} key`])
    for(const mark of ['+','-',' ']) assert.notEqual(artifactSecretRule(Buffer.from(section('docs/a.md',mark+line))),null,mark+line);
});

test('a held file that is renamed, copied, added or deleted says so, and a file that touches the same path goes with it',()=>{
  const moved=['diff --git a/old.mjs b/new.mjs','similarity index 90%','rename from old.mjs','rename to new.mjs','--- a/old.mjs','+++ b/new.mjs','@@ -1 +1 @@','-a',`+${login}`,''].join('\n');
  const kin=['diff --git a/old.mjs b/third.mjs','similarity index 100%','copy from old.mjs','copy to third.mjs',''].join('\n');
  const chain=['diff --git a/third.mjs b/fourth.mjs','similarity index 100%','rename from third.mjs','rename to fourth.mjs',''].join('\n');
  const split=splitHeldPatch(Buffer.from(moved+kin+chain+plain));
  assert.deepEqual(split.held,[{file:'new.mjs',line:1,rule:'bearer_credential',change:'renamed',from:'old.mjs'}]);
  assert.deepEqual([split.left_out,split.other_files],[['third.mjs','fourth.mjs'],['src/plain.mjs']]);assert.equal(split.rest.toString(),plain);
  const facts=heldFields(split,{digest,applies:true});
  assert.match(heldText(facts),/the change renames it from old\.mjs\. 2 more files are left out, because they touch the same path as a held file: third\.mjs, fourth\.mjs\./);
  assert.match(restText(facts),/^The other file is given as a smaller patch/);
  // A file that becomes a link: git writes its removal and its new form as two entries of one name.
  const gone=['diff --git a/key b/key','deleted file mode 100644','--- a/key','+++ /dev/null','@@ -1 +0,0 @@',`-${login}`,''].join('\n'), link=['diff --git a/key b/key','new file mode 120000','--- /dev/null','+++ b/key','@@ -0,0 +1 @@','+x','\\ No newline at end of file',''].join('\n');
  const typed=splitHeldPatch(Buffer.from(gone+link+plain));
  assert.equal(typed.rest.toString(),plain);assert.equal(typed.held[0].change,'deleted');assert.deepEqual(typed.left_out,['key']);
  assert.match(heldNext(heldFields(typed,{digest}),'job_fixture'),/The change removes the value in key, line 1, so it is in the repository already: make that part of the change by hand\./);
  assert.match(heldNext(facts,'job_fixture'),/correction of job job_fixture .* puts a made-up value in the place of the value in new\.mjs, line 1\./);
  // Names as git quotes them, and a file whose name cannot be read.
  const quoted=['diff --git "a/k\\303\\244.txt" "b/k\\303\\244.txt"','--- "a/k\\303\\244.txt"','+++ "b/k\\303\\244.txt"','@@ -1 +1 @@','-a',`+${login}`,''].join('\n');
  assert.equal(splitHeldPatch(Buffer.from(quoted+quoted.replace(login,'b')+plain)).rest.toString(),plain);
  assert.equal(splitHeldPatch(Buffer.from(moved+'diff --git a/x b/y z\nold mode 100644\nnew mode 100755\n'+plain)).rest.toString(),plain);
});

test('the smaller patch is given only when it applies to the base commit, and the scan reads exactly its bytes',async t=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'parts-'));t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  const git=(...args)=>{const r=spawnSync('git',['-C',folder,'-c','user.name=f','-c','user.email=f@example.invalid',...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
  git('init','-q');fs.writeFileSync(path.join(folder,'a.txt'),'one\n');git('add','.');git('commit','-qm','base');
  const base=git('rev-parse','HEAD'),repository=path.join(folder,'.git'),before=git('count-objects','-v');
  const small=from=>`diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-${from}\n+two\n`;
  assert.equal(await appliesToBase({repository,base,patch:Buffer.from(small('one'))}),true);
  assert.equal(await appliesToBase({repository,base,patch:Buffer.from(small('other'))}),false);
  for(const place of [{repository,base:'0'.repeat(40)},{repository:path.join(folder,'none'),base},{repository,base:null},{repository:undefined,base}]) assert.equal(await appliesToBase({...place,patch:Buffer.from(small('one'))}),null);
  assert.equal(git('count-objects','-v'),before,'nothing is written into the repository');
  const read=[],split=splitHeldPatch(Buffer.from(small('one')+section('b.txt',`+${login}`)+plain),{scan:bytes=>{read.push(Buffer.from(bytes));return artifactSecretRule(bytes);}});
  assert.ok(read.at(-1).equals(split.rest));
  for(const [applies,reason] of [[false,'does_not_apply'],[null,'apply_unchecked']]) {
    const facts=heldFields(split,{digest,applies});
    assert.equal(facts.rest_sha256,undefined);assert.equal(facts.not_given,reason);assert.match(restText(facts),/They are: a\.txt, src\/plain\.mjs\.$/);
  }
});

test('only the two readers for a person or the asking agent ask for a smaller patch',()=>{
  const root=path.resolve(import.meta.dirname,'..'),asks=[];
  for(const folder of ['src','bin']) for(const name of fs.readdirSync(path.join(root,folder))) if(name.endsWith('.mjs')&&!name.endsWith('.test.mjs'))
    if(/part=(?:rest|\$)|,'rest'\)/.test(fs.readFileSync(path.join(root,folder,name),'utf8'))) asks.push(`${folder}/${name}`);
  assert.deepEqual(asks,['src/mcp-stdio.mjs','bin/dot-worker.mjs']);
  const cli=fs.readFileSync(path.join(root,'bin/dot-worker.mjs'),'utf8');
  assert.equal(cli.split("'rest')").length-1,1);assert.equal(cli.split('downloadOrRest(').length-1,2,'its definition and `dalan artifact`');
});
