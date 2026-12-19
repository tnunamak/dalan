import assert from 'node:assert/strict';
import {test} from 'node:test';
import {generateKeyPairSync} from 'node:crypto';
import {redactSinkText,redactLogEntry,maskText,redactOutput,registerSecret} from '../src/redaction.mjs';
import {prepareOwnerReportArtifact,ownerReportArtifactBytes,ownerReportFormat} from '../src/owner-report-artifact.mjs';

import {ownerReportProjection,encodeRequesterResult} from '../src/owner-report-return.mjs';

const SECRET='safeDemoCredential9';
registerSecret(SECRET);
// The JSON escape for "s" (backslash, u, 0, 0, 7, 3) written out so the literal secret never appears in the text.
const ESC_S='\\u0073';
const escaped=`${ESC_S}afeDemoCredential9`;
const sinks={
  redactSinkText,
  maskText,
  redactLogEntry,
  ordinaryReport:text=>JSON.parse(encodeRequesterResult(ownerReportProjection({report:{summary:'s',result:text}},false))).report.result,
};
for(const [name,sink] of Object.entries(sinks)) {
  test(`${name}: registered secret with one JSON-escaped character is masked`,() => {
    const text=`{"message":"${escaped}"}`;
    assert.equal(JSON.parse(text).message,SECRET,'fixture decodes to the registered secret');
    const out=sink(text);
    assert(!out.includes(SECRET)&&!out.includes(escaped),`${name} leaked: ${out}`);
  });
  test(`${name}: nested object and array values are inspected decoded`,() => {
    const text=`{"a":{"b":["x","${escaped}"],"c":1}}`;
    const out=sink(text);
    assert(!out.includes(SECRET)&&!out.includes(escaped),`${name} leaked: ${out}`);
  });
  test(`${name}: credential field name written with an escape is still a credential field`,() => {
    const text='{"\\u0070assword":"hunter2valueXYZ"}';
    assert.equal(Object.keys(JSON.parse(text))[0],'password');
    const out=sink(text);
    assert(!out.includes('hunter2valueXYZ'),`${name} leaked: ${out}`);
  });
  test(`${name}: a top-level JSON string document is inspected decoded`,() => {
    const text=`"${escaped}"`;
    assert.equal(JSON.parse(text),SECRET,'fixture decodes to the registered secret');
    const out=sink(text);
    assert(!out.includes(SECRET)&&!out.includes(escaped),`${name} leaked: ${out}`);
  });
  test(`${name}: strong-format token with an escaped character is masked`,() => {
    const token='ghp_'+'S'.repeat(36);
    const text=`{"note":"\\u0067hp_${'S'.repeat(36)}"}`;
    assert.equal(JSON.parse(text).note,token);
    const out=sink(text);
    assert(!out.includes(token)&&!out.includes('S'.repeat(36)),`${name} leaked: ${out}`);
  });
}

test('clean JSON text with escapes keeps its original formatting',() => {
  const text='{ "note" : "caf\\u00e9",  "n": [1, 2] }';
  assert.equal(redactSinkText(text),text);
});

test('prepared owner archive preserves JSON prose bytes including inert escapes; ordinary return does not',()=>{
  const text=`{"message":"${escaped}"}`;
  const document={format:ownerReportFormat,version:1,summary:'s',result:text,progress:[]};
  const prepared=prepareOwnerReportArtifact(document);
  assert.equal(JSON.parse(ownerReportArtifactBytes(prepared)).result,text);
  assert(!encodeRequesterResult({report:{summary:'s',result:text}},false).includes(escaped));
});

// Numeric and short credential values in JSON text (from PR 288, issue #518).
const masked='[redacted secret]';

test('JSON text masks a credential field holding an object as a whole',()=>{
  const value={note:'synthetic object',children:[1,2]};
  assert.equal(maskText(JSON.stringify({password:value})),JSON.stringify({password:masked}));
});

test('JSON text masks singular and plural credential fields holding arrays as a whole',()=>{
  const value=['synthetic item',{note:'synthetic child'}];
  const text=JSON.stringify({password:value,secrets:value});
  assert.equal(maskText(text),JSON.stringify({password:masked,secrets:masked}));
});

test('JSON text preserves ordinary fields and their original formatting',()=>{
  for(const text of ['{ "request_id" : {"x":1} }','{"token_count":3}','{"a":{"b":[1,2]}}','{"name":"plain", "list":[1,2,3]}']){
    assert.equal(maskText(text),text);
  }
});

test('JSON text masks numeric and short credential values but preserves usage and identifiers',()=>{
  const sampleNumber=314159;
  const sampleShort='42';
  const sampleOneCharacter='x';
  const input={otp:sampleNumber,access_token:sampleShort,session_token:sampleOneCharacter,password:null,
    request_id:'fixture-id',token_count:3,idempotency_key:'fixture-key'};
  assert.deepEqual(JSON.parse(maskText(JSON.stringify(input))),{
    ...input,otp:masked,access_token:masked,session_token:masked,
  });
});

test('a long single-line job brief keeps its hyphenated prose and still masks a separate armor block', () => {
  const left=['run','end'].join('-'), right=['idempotency','key'].join('-');
  const prose=`After the ${left} requeue, keep the original request. ${'The worker should continue with the existing job. '.repeat(268)} Then use the same ${right} to retry.`;
  const dashes='-'.repeat(5), label=['PRIVATE','KEY'].join(' ');
  const body=Buffer.from('Synthetic armor fixture with no key material or credential.').toString('base64');
  const marked=`${prose}\n${dashes}BEGIN ${label}${dashes}\n${body}\n${dashes}END ${label}${dashes}\n`;
  for (const sink of [redactOutput,maskText,redactLogEntry,redactSinkText]) {
    assert.ok(sink(prose)===prose, `${sink.name} must preserve the full brief`);
    const result=sink(marked);
    assert.ok(!result.includes(body), `${sink.name} must still mask the standalone armor body`);
  }
});

test('every output sink still protects synthetic key bodies behind recognized line forms', () => {
  const start=['BE','GIN'].join(''), stop=['E','ND'].join(''), label=['PRIVATE','KEY'].join(' ');
  const body=Buffer.from(['inert','fixture','bytes'].join(' ')).toString('base64');
  const ascii='-'.repeat(5), unicode=String.fromCodePoint(0x2014).repeat(5);
  for(const [left,right,newline,closing] of [
    [ascii,ascii,'\n',true],[unicode,unicode,'\n',true],[ascii,ascii,String.fromCharCode(92)+'n',true],
    ['','','\n',true],['','','\n',false],
  ]) {
    const input=[`${left}${start} ${label}${right}`,body,...(closing?[`${left}${stop} ${label}${right}`]:[])].join(newline);
    for(const sink of [redactOutput,maskText,redactLogEntry,redactSinkText])
      assert.ok(!sink(input).includes(body),`${sink.name} must mask the synthetic body`);
  }
});

test('all four sinks mask a locally generated disposable key in supported encodings',()=>{
  const key=generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'});
  const [banner,...remainder]=key.trim().split('\n');
  const body=remainder.slice(0,-1), footer=remainder.at(-1);
  assert.ok(body.length>0);
  for(const [name,input] of [
    ['canonical',key],
    ['Unicode line punctuation',key.replace(/-/g,'—')],
    ['JSON string',JSON.stringify(key)],
    ['dashless',key.replace(/-/g,'')],
    ['dashless without footer',[banner.replace(/-/g,''),...body].join('\n')],
    ['canonical mixed with prose',`A test report follows.\n${key}End of report.`],
  ]) {
    for(const sink of [redactOutput,maskText,redactLogEntry,redactSinkText]) {
      const out=sink(input);
      assert.ok(body.every(line=>!out.includes(line)),`${sink.name}: masks generated private key bytes in ${name}`);
      assert.ok(out.includes('[redacted secret]'),`${sink.name}: reports a mask in ${name}`);
    }
  }
  assert.ok(footer,'key export supplies its own footer');
});

test('ordinary English about testing and private certificate storage stays readable',()=>{
  const prose='Neither run proves end-to-end success. Track durable private certificate storage and material.';
  for(const sink of [redactOutput,maskText,redactLogEntry,redactSinkText])
    assert.equal(sink(prose),prose,`${sink.name}: prose is not a key banner`);
});
