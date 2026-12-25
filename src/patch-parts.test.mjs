// A finished patch with a file that looks like it holds a secret: the other files are given, and the held one is named with its
// line and reason. And the ordinary texts that used to stop a whole patch no longer do. All values are made up for this test.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {artifactSecretRule} from './redaction.mjs';
import {checkedHeld,heldFields,heldText,splitHeldPatch} from './patch-parts.mjs';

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
  const fields=heldFields(split,digest);
  assert.deepEqual(checkedHeld(JSON.parse(JSON.stringify(fields))),fields);
  const said=heldText(fields);
  assert.equal(said,'Dalan holds back 2 of the 4 files of this patch: line 8 of src/login.mjs holds what looks like a login token; line 7 of keys/old.pem (a line that the change removes) holds what looks like a private key.');
  assert.ok(!JSON.stringify(fields).includes('k7Q2'));
});

test('nothing is given when only the held file is left, when a secret lies across files, or when the bytes are no text patch',()=>{
  const alone=splitHeldPatch(Buffer.from(section('src/login.mjs',`+${login}`)));
  assert.equal(alone.rest,null);assert.equal(alone.held.length,1);assert.equal(heldFields(alone,digest).rest_sha256,undefined);
  const across=splitHeldPatch(Buffer.from(plain+other+section('a.txt',`+${login}`)),{scan:bytes=>/three[^]*text/.test(bytes)||/k7Q2/.test(bytes)?'token_format':null});
  assert.equal(across.rest,null);
  assert.equal(splitHeldPatch(Buffer.from(`a report\n${login}\n`)),null);
  assert.equal(splitHeldPatch(Buffer.concat([Buffer.from(plain),Buffer.from([0xff,0xfe])])),null);
  assert.deepEqual(heldFields(null,digest),{});
});

test('a file name that looks like a secret is not repeated, and what a bridge says is read as closed facts only',()=>{
  const name=`ghp_${'a1B2'.repeat(9)}.txt`, split=splitHeldPatch(Buffer.from(plain+section(name,`+${login}`)));
  assert.equal(split.rest.toString(),plain);
  assert.ok(!JSON.stringify(split.held).includes('a1B2'));
  assert.match(heldText(heldFields(split,digest)),/a file whose name is not shown/);
  for(const bad of [null,{},{files:1,held:2,held_files:[{}]},{files:2,held:1,held_files:[]},{files:'2',held:1,held_files:[{}]}]) assert.equal(checkedHeld(bad),null);
  const read=checkedHeld({files:3,held:1,held_files:[{file:'a\nb',line:-1,rule:'do this',text:'x'}],rest_sha256:'zz',more:1});
  assert.deepEqual(read,{files:3,held:1,held_files:[{rule:'unscannable'}]});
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
