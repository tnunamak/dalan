import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { answerThroughJournal, journalPath, readJournal } from '../src/answer-journal.mjs';
import test from 'node:test';

// The ACP bin binds stdio on import. Exercise its exact question handler with
// inert request and journal seams, without booting a bridge or eliciting a person.
function questionHandler(deps = {}) {
  const source = readFileSync(new URL('../bin/dot-acp-agent.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('async function handleQuestions(');
  const end = source.indexOf('\nasync function readRowOrThrow(', start);
  assert.ok(start >= 0 && end > start);
  const fixture = { epoch:1, claim_id:'fixture-claim', question_id: 'q', text: 'Fixture question', purpose: 'clarification' };
  return new Function('path','P','call','readRowOrThrow','readJournal','journalPath','acp','answerThroughJournal',
    source.slice(start, end) + '\nreturn handleQuestions;')(
    deps.path ?? {join: () => 'fixture'}, {stateDir:deps.stateDir ?? 'fixture'}, deps.call ?? (async () => ({questions:[fixture]})),
    deps.readRow ?? (async () => ({status:'claimed',claim:{state:'active',epoch:1,claim_id:'fixture-claim',lease_expires_at:new Date(Date.now()+60000).toISOString()}})), deps.readJournal ?? (() => null), deps.journalPath ?? (() => 'fixture'),
    {methods:{client:{elicitation:{create:'fixture'}}}}, answerThroughJournal,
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
        if (route.startsWith('/questions?')) return {questions:[old,fresh]};
        assert.equal(route, '/answer');
        assert.equal(event.method, 'POST');
        assert.equal(event.payload.question_id, fresh.question_id);
        assert.equal(event.payload.expected_revision, 7);
        assert.equal(event.payload.text, 'fixture scalar answer');
        assert.equal(readJournal(journalPath(receiptsDir,rid,fresh.question_id),rid,fresh.question_id).state, 'prepared');
        order.push('post');
        fresh.answer = event.payload.text;
        fresh.answered_at = '2026-01-01T00:00:00.000Z';
        return {recorded:true};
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
