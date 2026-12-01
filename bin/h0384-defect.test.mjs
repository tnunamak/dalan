import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// The executable owns stdio on import. Run its actual handler with inert I/O.
function handler() {
  const source = readFileSync(new URL('./dot-acp-agent.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('async function handleQuestions(');
  const end = source.indexOf('\nasync function readRowOrThrow(', start);
  assert.ok(start >= 0 && end > start);
  const question = {question_id:'q', text:'Fixture question', purpose:'clarification'};
  return new Function('path','P','call','readRowOrThrow','readJournal','journalPath','acp',
    source.slice(start, end) + '\nreturn handleQuestions;')(
    {join:() => 'fixture'}, {stateDir:'fixture'}, async () => ({questions:[question]}),
    async () => ({status:'claimed'}), () => null, () => 'fixture',
    {methods:{client:{elicitation:{create:'fixture'}}}},
  );
}

test('a transient ask failure retries, but a returned decline does not', async () => {
  const handle = handler();
  let calls = 0;
  const notices = [];
  const client = {request: async () => {
    if (++calls === 1) throw new Error('fixture interruption');
    return {action:'decline'};
  }};
  const ctl = {pending:{rid:'fixture'}};
  const invoke = () => handle({id:'fixture'}, ctl, async (_type, text) => notices.push(text), client, {});
  await invoke();
  assert.match(notices[0], /fixture interruption/);
  await invoke();
  assert.equal(calls, 2, 'the next round must retry the interrupted ask');
  await invoke();
  assert.equal(calls, 2, 'a returned decline must not be asked again');
});

test('an unsupported elicitation client keeps one manual-answer notice', async () => {
  const handle = handler();
  let calls = 0;
  const notices = [];
  const client = {request: async () => {
    calls++;
    throw Object.assign(new Error('fixture unsupported'), {code:-32601});
  }};
  const ctl = {pending:{rid:'fixture'}};
  const invoke = () => handle({id:'fixture'}, ctl, async (_type, text) => notices.push(text), client, {});
  await invoke();
  await invoke();
  assert.equal(calls, 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /cannot ask question/);
});
