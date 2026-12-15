// v3:474 and v3:488: a queued wake prompt carries a typed authorized work reference and the exact recover call, never result,
// question, report or artifact bytes; and the wake carries no worker claim ID, prompt, token, secret, path or raw result,
// within 8 KiB. The woken turn then reads the question and the result with dalan_work_recover alone.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {legacyPromptFor,promptFor,RESUME_RESULT_KIND} from '../src/destinations/resume.mjs';

const MAX_WAKE_BYTES=8*1024;
const request_id='req_prompt_reference_01', id='evt_prompt_reference_01';
const SECRET_TEXT='SECRET-RESULT-TEXT-7f3a', SECRET_QUESTION='SECRET-QUESTION-TEXT-91bc';
const claim_id='claim_must_not_appear_55', token='ghp_'+'Q'.repeat(36), file='/home/someone/private/path.txt', brief='WORKER-PROMPT-BRIEF-text';
const finished={request_id,status:'finished',consumer:'session:claude:woken-1',claim:{claim_id},assignment:{brief},
  report:{outcome:'completed',summary:`${SECRET_TEXT} ${token} ${file}`,result:`${SECRET_TEXT} raw ${file}`,claim_id}};
const running={request_id,status:'claimed',consumer:'session:claude:woken-1',claim:{claim_id},assignment:{brief}};
const result={id,request_id,kind:RESUME_RESULT_KIND};
const question={id,request_id,kind:'blocker',body:JSON.stringify({note:`${SECRET_QUESTION} ${token} ${file}`.padEnd(4096,'q'),purpose:'clarification'})};
const cases=[['result',promptFor(result,finished)],['question',promptFor(question,running)],
  ['human question',promptFor({...question,body:JSON.stringify({note:SECRET_QUESTION,purpose:'approval'})},running)]];

test('the wake prompt is a work reference and the exact recover call, with none of the result or question text',()=>{
  for(const [name,prompt] of cases) {
    assert.equal(typeof prompt,'string',name);
    assert.ok(prompt.includes(request_id),name);
    assert.match(prompt,/dalan_work_recover/,name);
    assert.ok(prompt.endsWith(JSON.stringify({request_id,consumer:'session:claude:woken-1'})+'.'),`${name}: exact arguments last`);
    for(const secret of [SECRET_TEXT,SECRET_QUESTION,'raw','qqqq']) assert.ok(!prompt.includes(secret),`${name} carries no ${secret}`);
  }
  assert.match(cases[0][1],/result/i);
  assert.match(cases[1][1],/question/i);
});

test('the wake carries no worker claim ID, worker prompt, token, secret, path or raw result, and stays within 8 KiB',()=>{
  const huge={...finished,report:{...finished.report,summary:'x'.repeat(2*1024*1024),result:'y'.repeat(2*1024*1024)}};
  for(const [name,prompt] of [...cases,['huge result',promptFor(result,huge)]]) {
    assert.ok(Buffer.byteLength(prompt)<=MAX_WAKE_BYTES,`${name} is ${Buffer.byteLength(prompt)} bytes`);
    for(const forbidden of [claim_id,token,file,brief,'ghp_']) assert.ok(!prompt.includes(forbidden),`${name} carries no ${forbidden}`);
  }
});

test('a held question with a human purpose still tells the model to show it to the human, without the text',()=>{
  assert.match(cases[2][1],/human/i);
});

test('the earlier prompt form stays available only to match old acknowledgements, and it was never sent by the new one',()=>{
  const legacy=legacyPromptFor(result,finished);
  assert.ok(legacy.includes(SECRET_TEXT),'the legacy form is the exact old text');
  assert.notEqual(legacy,cases[0][1]);
});
