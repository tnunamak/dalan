// Copyright The Dalan Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {maskText} from '../src/redaction.mjs';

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
