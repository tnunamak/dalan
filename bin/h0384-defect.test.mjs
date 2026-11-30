import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// The ACP bin binds stdio on import. Exercise its exact question handler with
// inert request and journal seams, without booting a bridge or eliciting a person.
function questionHandler() {
  const source = readFileSync(new URL('./dot-acp-agent.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('async function handleQuestions(');
  const end = source.indexOf('\nasync function readRowOrThrow(', start);
  assert.ok(start >= 0 && end > start);
  const fixture = { question_id: 'q', text: 'Fixture question', purpose: 'clarification' };
  return new Function('path','P','call','readRowOrThrow','readJournal','journalPath','acp',
    source.slice(start, end) + '\nreturn handleQuestions;')(
    {join: () => 'fixture'}, {stateDir:'fixture'}, async () => ({questions:[fixture]}),
    async () => ({status:'claimed'}), () => null, () => 'fixture',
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
  await invoke();
  assert.equal(calls, 1, 'the failed request must not be marked as asked');
  assert.equal(ctl.askedQuestions?.has('q') ?? false, false);
  await invoke();
  assert.equal(calls, 2, 'the next round must retry the unconfirmed ask');
  assert.equal(ctl.askedQuestions?.has('q'), true);
  await invoke();
  assert.equal(calls, 2, 'a returned decline must not be asked again');
});
