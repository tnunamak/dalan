// dalan inbox in a narrow terminal: each item's state and ID first, then what to do on lines of its own, then the rest
// wrapped at words. Commands are never wrapped, so a paste has the whole ID and every argument. Without a width the
// inbox keeps its one line per item, as piped text and a wide terminal always had.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as inbox from './inbox.mjs';

const at='2030-01-02T03:04:05Z';
const finished={request_id:'req_narrow_finished_01',status:'finished',inbox:{target_worker:'fern',brief:'Invented report on the garden shed inventory',finished_at:at}};
const question={request_id:'req_narrow_question_01',status:'claimed',inbox:{target_worker:'fern',brief:'Invented brief about a fence',
  unanswered_blocker:{text:'QUESTION: Should the invented fence follow the old line along the creek or the newer survey line that the neighbour mentioned last spring?',at}}};
// Wide characters take two columns each.
const mixed={request_id:'req_narrow_mixed_01',status:'finished',inbox:{target_worker:'fern',brief:'Invented 請求書 check of 発送状況 for the 確認 team, with café notes',finished_at:at}};
const longId='req_'+'narrow_long_identifier_'.repeat(3)+'01';
const long={request_id:longId,status:'finished',inbox:{target_worker:'fern',brief:'Invented job with a long ID',finished_at:at}};
const message=inbox.withAgentWords({message_id:'amsg_00000000-0000-4000-8000-000000000001',worker:'fern',state:'delivered',written_at:at,
  text:'Invented note from an agent: the shed inventory is done and the fence question is waiting for you in the inbox.'});
const box=()=>({...inbox.buildInbox([finished,question,mixed,long],'owner'),agent_messages:{total:1,items:[message]}});
const command=/^ +(?:-> |read: |answer: )?dalan /;
// The words of several lines, read as one text.
const words=list=>list.map(line=>line.trim()).join(' ');
// A command never wraps; any other line fits, unless it is one word that cannot break.
function fits(text,width) {
  for(const line of text.split('\n')) {
    if(command.test(line)) continue;
    assert.ok(inbox.displayWidth(line)<=width||!/\s/.test(line.trim()),`${width}: ${JSON.stringify(line)} is ${inbox.displayWidth(line)} columns`);
  }
}

test('the display width counts terminal columns: wide characters two, combining marks none', () => {
  assert.equal(inbox.displayWidth('shed'),4);
  assert.equal(inbox.displayWidth('請求書'),6);
  assert.equal(inbox.displayWidth('cafe\u0301'),4);
  assert.deepEqual(inbox.wrapWords('one two three',9),['one two','three']);
  assert.deepEqual(inbox.wrapWords('a '+'x'.repeat(20)+' b',8,'  '),['  a',`  ${'x'.repeat(20)}`,'  b'],'a long word has its own line');
});

for(const width of [48,72]) {
  test(`at ${width} columns each item leads with its state and ID, then its action on the next line`, () => {
    const text=inbox.formatInbox(box(),undefined,{width}), lines=text.split('\n');
    fits(text,width);
    // An ordinary finished job.
    const done=lines.indexOf(`finished_unread  ${finished.request_id}`);
    assert.ok(done>=0,text);
    assert.equal(lines[done+1],`  -> dalan get ${finished.request_id}`);
    // A long question: its lookup first, every action whole, and the question's words after them.
    const asked=lines.indexOf(`question  ${question.request_id}`);
    assert.ok(asked>=0,text);
    assert.equal(lines[asked+1],`  -> dalan questions ${question.request_id} --json`);
    assert.ok(lines.includes(`     dalan answer ${question.request_id} QUESTION_ID "..." --json`),text);
    assert.ok(lines.includes(`     dalan note ${question.request_id} "..." --json`),text);
    const asking=words(lines.slice(asked));
    assert.match(asking,/Should the invented fence follow the old line/);
    assert.ok(lines.findIndex((line,index)=>index>asked&&/QUESTION: Should/.test(line))>asked+1,'the question follows the actions');
    // Mixed widths wrap at words by columns, and the title is all there.
    const wide=lines.indexOf(`finished_unread  ${mixed.request_id}`);
    assert.equal(lines[wide+1],`  -> dalan get ${mixed.request_id}`);
    assert.match(words(lines.slice(wide+2,wide+6)),/請求書 check of 発送状況 for the 確認 team, with café notes/);
    // A long ID gets a line to itself, and the command still holds all of it.
    const head=lines.indexOf('finished_unread');
    assert.ok(head>=0,text);
    assert.equal(lines[head+1],`  ${longId}`);
    assert.equal(lines[head+2],`  -> dalan get ${longId}`);
    // A message: its two commands on lines of their own, before its preview.
    const note=lines.findIndex(line=>line===`message  ${message.message_id}`||line==='message');
    assert.ok(note>=0,text);
    const after=lines[note]==='message'?note+2:note+1;
    assert.equal(lines[after],`  read: dalan get ${message.message_id}`);
    assert.equal(lines[after+1],`  answer: dalan tell --reply ${message.message_id} "..."`);
    assert.match(words(lines.slice(after+2)),/Invented note from an agent/);
    // The order of items is the one the inbox already had.
    const ids=[finished.request_id,mixed.request_id,longId,question.request_id];
    const plain=inbox.formatInbox(box()).split('\n');
    const by=(list,find)=>[...ids].sort((a,b)=>list.findIndex(line=>find(line,a))-list.findIndex(line=>find(line,b)));
    assert.deepEqual(by(lines,(line,id)=>line.endsWith(id)),by(plain,(line,id)=>line.includes(`  ${id}  `)));
    assert.deepEqual(by(lines,(line,id)=>line.endsWith(id)),ids);
    // The counts name every group that holds something.
    const counts=words(lines.slice(lines.findIndex(line=>line.startsWith('This inbox window:'))));
    assert.match(counts,/This inbox window: 4 items: 3 finished_unread, 1 question/);
    if(width===48) assert.doesNotMatch(counts,/0 undecided/,'empty groups are left out when the line is too wide');
  });
}

test('without a width, or in a wide terminal, each item keeps its one line', () => {
  const plain=inbox.formatInbox(box());
  assert.ok(plain.split('\n').some(line=>line.startsWith(`finished_unread  ${finished.request_id}  fern  finished  ${at}  `)&&line.endsWith(`  -> dalan get ${finished.request_id}`)),plain);
  assert.match(plain,new RegExp(`^message  ${message.message_id}  fern  delivered .*  read: dalan get ${message.message_id}  answer: dalan tell --reply ${message.message_id} "\\.\\.\\."$`,'m'));
  assert.match(plain,/^This inbox window: 4 items: 3 finished_unread, 1 question, 0 undecided, /m);
  assert.equal(inbox.formatInbox(box(),undefined,{width:1000}),plain,'a wide terminal is the same as piped text');
  assert.equal(inbox.formatInbox(box(),undefined,{width:undefined}),plain);
});

test('the reader\'s own command spelling reaches every command in the narrow form', () => {
  const own=line=>line.replaceAll('dalan ','npx @tnunamak/dalan ');
  const text=inbox.formatInbox(box(),own,{width:48});
  assert.ok(text.includes(`  -> npx @tnunamak/dalan get ${finished.request_id}`),text);
  assert.ok(text.includes(`  read: npx @tnunamak/dalan get ${message.message_id}`),text);
  assert.doesNotMatch(text,/(?<!@tnunamak\/)dalan (?:get|questions|answer|note|tell) /);
});
