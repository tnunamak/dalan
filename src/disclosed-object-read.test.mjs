import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyDisclosedObjects,publicationFailureText} from './patch-apply.mjs';

const head='a'.repeat(40), parent='b'.repeat(40);
const inspect=responses=>verifyDisclosedObjects('fixture',{head,parent,expectedBlobs:[],env:{},
  budget:{git:()=>responses.shift(),remaining:()=>1000}});
test('a failed Git read is a retryable read error, never qualified content',()=>{
  const list={status:0,stdout:head+'\n'};
  for (const results of [[{status:1,stdout:'',stderr:'busy'}],
    [list,{status:null,error:new Error('read failed')}],
    [list,{status:0,stdout:Buffer.from(head+' tree 0\n')},{status:1,stdout:Buffer.alloc(0)}]]) {
    assert.throws(()=>inspect(results),error=>error.publicationCode==='object_read_failed'&&/try again/.test(publicationFailureText(error)));
  }
});
test('a clear absent or malformed object still refuses disclosure',()=>{
  const list={status:0,stdout:head+'\n'};
  for (const row of [head+' missing\n',head+' invalid\n'])
    assert.throws(()=>inspect([list,{status:0,stdout:Buffer.from(row)}]),error=>error.publicationCode==='content_unqualified');
});
