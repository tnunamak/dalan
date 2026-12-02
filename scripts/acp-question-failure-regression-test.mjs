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
