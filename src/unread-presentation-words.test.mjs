import test from 'node:test';
import assert from 'node:assert/strict';
import {formatInbox,formatNotice,inboxGroups} from './inbox.mjs';
import {formatStatusSummary,noAgentTookLine} from './status-summary.mjs';

test('session notice separates finished and ended jobs without changing their list',()=>{
  const items=[
    {request_id:'fixture-result',status:'finished',group:'finished_unread',title:'Invented result'},
    {request_id:'fixture-ended',status:'cancelled',group:'cancelled_unread',title:'Invented ended job'},
  ];
  const mixed=formatNotice(items);
  assert.match(mixed,/Dalan: 1 finished job and 1 ended job you have not read:/);
  assert.match(mixed,/fixture-result/);
  assert.match(mixed,/fixture-ended/);
  assert.match(formatNotice(items.slice(1)),/Dalan: 1 ended job you have not read:/);
  assert.doesNotMatch(formatNotice(items.slice(1)),/Read (one|a finished result) with/);
  assert.match(formatNotice(items.slice(0,1)),/Dalan: 1 finished job you have not read:/);
});

test('question-only status and truncated unknown kinds do not advertise known results',()=>{
  const items=Array.from({length:6},(_,i)=>({request_id:`fixture-${i}`,question_id:`q-${i}`}));
  const known=noAgentTookLine({count:6,items,unread_results:{count:0}});
  assert.match(known,/No agent took 6 questions/);
  assert.doesNotMatch(known,/Read a result:|Done with one:/);
  const hidden=noAgentTookLine({count:8,items});
  assert.match(hidden,/No agent took 8 items/);
  assert.match(hidden,/All of them:/);
  assert.doesNotMatch(hidden,/Read a result:|Done with one:/);
});

test('inbox distinguishes the counting window from the awaiting-person number',()=>{
  const counts=Object.fromEntries(inboxGroups.map(group=>[group,group==='finished_unread'?1:0]));
  const item={request_id:'fixture-result',group:'finished_unread',status:'finished',title:'Invented',next:[]};
  const output=formatInbox({total:1,items:[item],counts,not_read:{count:2}});
  assert.match(output,/On this computer: 2 finished results not read \(waiting for the person\)/);
  assert.match(output,/This inbox window: 1 item: 1 finished_unread/);
});

test('undecided patch status includes the required decision word placeholder',()=>{
  assert.match(formatStatusSummary({waiting_for_person:{undecided:1}},{home:'/fixture'}),/dalan decide ID WORD/);
});
