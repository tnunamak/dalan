import { liveClaimQuestions } from '../src/live-claim-questions.mjs';
import { quoted, REPORT_NOTICE_LINE, workerLines } from '../src/owner-report-return.mjs';
import { terminalSafe } from '../src/terminal-safe.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { answerThroughJournal, journalPath, readJournal } from '../src/answer-journal.mjs';
import test from 'node:test';
import { withAnswerReceipt, ownerQuestionReadback } from '../src/answer-owner-receipt.mjs';

// The ACP bin binds stdio on import. Exercise its exact question handler with
// inert request and journal seams, without booting a bridge or eliciting a person.
function questionHandler(deps = {}) {
  const source = readFileSync(new URL('../bin/dot-acp-agent.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('let elicitationUnsupported');
  const end = source.indexOf('\nasync function readRowOrThrow(', start);
  assert.ok(start >= 0 && end > start);
  const chatSafe = /^const chatSafe = .*?\)\);/m.exec(source)?.[0];
  assert.ok(chatSafe, 'the adapter defines chatSafe');
  const fixture = { epoch:1, claim_id:'fixture-claim', question_id: 'q', text: 'Fixture question', purpose: 'clarification' };
  return new Function('path','P','call','readRowOrThrow','readJournal','journalPath','acp','answerThroughJournal','liveClaimQuestions','ownerQuestionReadback','quoted','REPORT_NOTICE_LINE','workerLines','terminalSafe',
    chatSafe + '\n' + source.slice(start, end) + '\nreturn handleQuestions;')(
    deps.path ?? {join: () => 'fixture'}, {stateDir:deps.stateDir ?? 'fixture'}, deps.call ?? (async () => ({questions:[fixture]})),
    deps.readRow ?? (async () => ({status:'claimed',claim:{state:'active',epoch:1,claim_id:'fixture-claim',lease_expires_at:new Date(Date.now()+60000).toISOString()}})), deps.readJournal ?? (() => null), deps.journalPath ?? (() => 'fixture'),
    {methods:{client:{elicitation:{create:'fixture'}}}}, answerThroughJournal, liveClaimQuestions, ownerQuestionReadback, quoted, REPORT_NOTICE_LINE, workerLines, terminalSafe,
  );
}

test('a question whose first request failed remains askable, a returned decline does not reprompt', async () => {
  const handle = questionHandler();
  let calls = 0;
  const client = { request: async () => {
    if (++calls === 1) throw new Error('fixture transport interruption');
    return {action:'decline'};
  }};
  const ctl = {pending:{rid:'fixture'}}, session = {id:'fixture'};
  const invoke = () => handle(session, ctl, async () => {}, client, {});
  await assert.rejects(invoke, /fixture transport interruption/);
  await invoke();
  assert.equal(calls, 2, 'the next round must retry the unconfirmed ask');
  await invoke();
  assert.equal(calls, 2, 'a returned decline must not be asked again');
});

test('a prior unanswered question is ignored after regrant, and the fresh scalar is recorded before acknowledgment', async () => {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'dalan-question-regrant-'));
  try {
    const rid = 'fixture-regrant', receiptsDir = path.join(stateDir, 'answers');
    const old = {epoch:1, claim_id:'fixture-prior', question_id:'old-question', text:'Prior question', purpose:'clarification'};
    const fresh = {epoch:2, claim_id:'fixture-current', question_id:'new-question', text:'Current question', purpose:'clarification'};
    const row = {status:'claimed', protocol_revision:7, claim:{epoch:2,claim_id:'fixture-current',
      state:'active',lease_expires_at:'2099-01-01T00:00:00.000Z'}};
    const order = [];
    const handle = questionHandler({
      stateDir, path, journalPath, readJournal, readRow: async () => row,
      call: async (route, id, event) => {
        assert.equal(id, rid);
        if (route.startsWith('/questions?')) return {request_id:rid,questions:[old,fresh]};
        assert.equal(route, '/answer');
        assert.equal(event.method, 'POST');
        assert.equal(event.payload.question_id, fresh.question_id);
        assert.equal(event.payload.expected_revision, 7);
        assert.equal(event.payload.text, 'fixture scalar answer');
        assert.equal(readJournal(journalPath(receiptsDir,rid,fresh.question_id),rid,fresh.question_id).state, 'prepared');
        order.push('post');
        fresh.answer = event.payload.text;
        fresh.answered_at = '2026-01-01T00:00:00.000Z';
        return withAnswerReceipt({request_id:rid,question_id:event.payload.question_id,answered:true},event.payload);
      },
    });
    const client = {request: async (_method,request) => {
      assert.equal(request.requestedSchema.properties.answer.title, fresh.question_id);
      assert.equal(request.requestedSchema.properties.answer.type, 'string');
      order.push('ask');
      return {action:'accept',content:{answer:'fixture scalar answer'}};
    }};
    const say = async (_kind,message) => {
      assert.match(message, /Answer recorded .*new-question/);
      assert.equal(readJournal(journalPath(receiptsDir,rid,fresh.question_id),rid,fresh.question_id).state,'committed');
      order.push('ack');
    };
    const invoke = () => handle({id:'fixture-session'}, {pending:{rid}}, say, client, {});
    await invoke();
    await invoke(); // A new controller must not re-ask or re-send either item.
    assert.deepEqual(order, ['ask','post','ack']);
    assert.equal(old.answer, undefined);
    assert.equal(existsSync(journalPath(receiptsDir,rid,old.question_id)), false);
  } finally {
    rmSync(stateDir,{recursive:true,force:true});
  }
});

test('a human decision is announced against its durable work identity without asking the parent model', async () => {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'dalan-human-question-'));
  try {
    const rid = 'fixture-human-work', receiptsDir = path.join(stateDir, 'answers');
    const common = {epoch:2, claim_id:'fixture-current'};
    const human = {...common, question_id:'human-decision', purpose:'human_decision', text:'Confirm the fixture'};
    const scalar = {...common, question_id:'scalar-clarification', purpose:'clarification', text:'Choose the fixture label'};
    const row = {status:'claimed', protocol_revision:9, claim:{...common, state:'active',lease_expires_at:'2099-01-01T00:00:00.000Z'}};
    const calls = [], notices = [], asked = [];
    const handle = questionHandler({
      stateDir, path, journalPath, readJournal, readRow: async () => row,
      call: async (route, id, options) => {
        assert.equal(id,rid);
        if (route.startsWith('/questions?')) return {request_id:rid,questions:[human,scalar]};
        assert.equal(route,'/answer');
        assert.equal(options.payload.question_id,scalar.question_id);
        assert.equal(options.payload.expected_revision,9);
        calls.push(options.payload.text);
        scalar.answer = options.payload.text;
        scalar.answered_at = '2026-01-01T00:00:00.000Z';
        return withAnswerReceipt({request_id:rid,question_id:options.payload.question_id,answered:true},options.payload);
      },
    });
    const ctl = {pending:{rid}};
    const client = {request: async (_method,request) => {
      const question = request.requestedSchema.properties.answer.title;
      asked.push(question);
      assert.equal(question,scalar.question_id,'a human decision must never be relayed as model elicitation');
      return {action:'accept',content:{answer:'fixture-label'}};
    }};
    const say = async (_kind,text) => notices.push(text);
    await handle({id:'fixture-session'},ctl,say,client,{});
    await handle({id:'fixture-session'},ctl,say,client,{});
    assert.deepEqual(asked,[scalar.question_id]);
    assert.deepEqual(calls,['fixture-label']);
    const humanNotice = notices.filter(text => text.includes('requires the human owner'));
    assert.equal(humanNotice.length,1);
    assert.deepEqual(JSON.parse(humanNotice[0].slice(0,humanNotice[0].indexOf('}:')+1)), {
      work_id:rid, question_id:human.question_id, purpose:'human_decision', expected_respondent:'human_owner',
    });
    assert.equal(readJournal(journalPath(receiptsDir,rid,human.question_id),rid,human.question_id),null);
    assert.equal(readJournal(journalPath(receiptsDir,rid,scalar.question_id),rid,scalar.question_id).state,'committed');
  } finally {
    rmSync(stateDir,{recursive:true,force:true});
  }
});

test('a matching stale disposition redacts the saved answer and rejects legacy ACP confirmation',async()=>{
  const stateDir=mkdtempSync(path.join(tmpdir(),'dalan-stale-receipt-'));
  try {
    const rid='fixture-stale-answer', question={epoch:1,claim_id:'fixture-claim',question_id:'fixture-q',text:'Fixture question'};
    const row={status:'claimed',protocol_revision:5,claim:{state:'active',epoch:1,claim_id:'fixture-claim',lease_expires_at:'2099-01-01T00:00:00.000Z'}};
    let posts=0;
    const notices=[];
    const handle=questionHandler({stateDir,path,journalPath,readJournal,readRow:async()=>row,call:async(route,id,event)=>{
      assert.equal(id,rid);
      if(route.startsWith('/questions?'))return {request_id:rid,questions:[question]};
      assert.equal(route,'/answer');
      posts++;
      return withAnswerReceipt({request_id:rid,question_id:question.question_id,disposition:'stale'},event.payload);
    }});
    const controller={pending:{rid}}, client={request:async()=>({action:'accept',content:{answer:'Synthetic fixture only'}})};
    const run = () => handle({id:'fixture-session'},controller,async(_kind,text)=>notices.push(text),client,{});
    await assert.rejects(run, {code:'answer_stale'});
    await assert.rejects(run, {code:'answer_stale'});
    assert.equal(posts,1);
    assert.deepEqual(notices,[], 'legacy ACP must not announce a stale answer as recorded');
    const disk=readJournal(journalPath(path.join(stateDir,'answers'),rid,question.question_id),rid,question.question_id);
    assert.equal(disk.state,'stale');
    assert.equal(disk.text,undefined);
  } finally {rmSync(stateDir,{recursive:true,force:true});}
});
