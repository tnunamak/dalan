import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// The ACP bin binds stdio on import. Exercise its exact question handler with
// inert request and journal seams, without booting a bridge or eliciting a person.
function questionHandler() {
  const source = readFileSync(new URL('../bin/dot-acp-agent.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('async function handleQuestions(');
  const end = source.indexOf('\nasync function readRowOrThrow(', start);
  assert.ok(start >= 0 && end > start);
  const fixture = { epoch:1, claim_id:'fixture-claim', question_id: 'q', text: 'Fixture question', purpose: 'clarification' };
  return new Function('path','P','call','readRowOrThrow','readJournal','journalPath','acp',
    source.slice(start, end) + '\nreturn handleQuestions;')(
    {join: () => 'fixture'}, {stateDir:'fixture'}, async () => ({questions:[fixture]}),
    async () => ({status:'claimed',claim:{state:'active',epoch:1,claim_id:'fixture-claim',lease_expires_at:new Date(Date.now()+60000).toISOString()}}), () => null, () => 'fixture',
    {methods:{client:{elicitation:{create:'fixture'}}}},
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

test('a human decision is announced against its durable work identity without asking the parent model', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { default: path } = await import('node:path');
  const { answerThroughJournal, journalPath, readJournal } = await import('../src/answer-journal.mjs');
  const stateDir = mkdtempSync(path.join(tmpdir(), 'dalan-human-question-'));
  try {
    const rid = 'fixture-human-work', receiptsDir = path.join(stateDir, 'answers');
    const common = {epoch:2, claim_id:'fixture-current'};
    const human = {...common, question_id:'human-decision', purpose:'human_decision', text:'Confirm the fixture'};
    const scalar = {...common, question_id:'scalar-clarification', purpose:'clarification', text:'Choose the fixture label'};
    const row = {status:'claimed', protocol_revision:9, claim:{...common, state:'active',lease_expires_at:'2099-01-01T00:00:00.000Z'}};
    const calls = [], notices = [], asked = [];
    const source = readFileSync(new URL('../bin/dot-acp-agent.mjs', import.meta.url), 'utf8');
    const start = source.indexOf('async function handleQuestions(');
    const end = source.indexOf('\nasync function readRowOrThrow(', start);
    assert.ok(start >= 0 && end > start);
    const handle = new Function('path','P','call','readRowOrThrow','readJournal','journalPath','acp','answerThroughJournal',
      source.slice(start,end) + '\nreturn handleQuestions;')(
      path, {stateDir}, async (route,id,options) => {
        assert.equal(id,rid);
        if (route.startsWith('/questions?')) return {questions:[human,scalar]};
        assert.equal(route,'/answer');
        assert.equal(options.payload.question_id,scalar.question_id);
        assert.equal(options.payload.expected_revision,9);
        calls.push(options.payload.text);
        scalar.answer = options.payload.text;
        scalar.answered_at = '2026-01-01T00:00:00.000Z';
        return {recorded:true};
      }, async () => row, readJournal, journalPath,
      {methods:{client:{elicitation:{create:'fixture-elicitation'}}}}, answerThroughJournal,
    );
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
