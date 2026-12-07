import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// The adapter binds stdio on import. Run the exact relay and generation guard
// against an isolated session file, without starting the bridge or ACP transport.
function progressRelay(saveSession) {
  const source = readFileSync(new URL('../bin/dot-acp-agent.mjs', import.meta.url), 'utf8');
  const slice = (first, next) => {
    const start = source.indexOf(first);
    const end = source.indexOf(next, start);
    assert.ok(start >= 0 && end > start);
    return source.slice(start, end);
  };
  return new Function('saveSession',
    slice('function currentTurn(', '\nfunction storedRepositoryContext(') +
    slice('async function relayProgress(', '\nasync function handleQuestions(') +
    '\nreturn relayProgress;')(saveSession);
}

test('interrupting buffered progress persists only what was sent, and restores without replay', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dalan-progress-cursor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'session.json');
  const save = (s) => writeFileSync(file, JSON.stringify({ pending: s.pending }), { mode: 0o600 });
  const load = () => JSON.parse(readFileSync(file, 'utf8')).pending;
  const turn = (pending, generation) => {
    const ctl = { pending, generation, cancelled: false };
    return { ctl, s: { pending, generation, ctl } };
  };
  const relay = progressRelay(save);
  const row = { progress: ['previously visible', 'visible before cancel', 'remaining'].map(note => ({ note })) };
  const { s, ctl } = turn({ rid: 'fixture', progress_count: 1 }, 1);
  save(s);
  const sent = [];
  await relay(s, ctl, async (type, text) => {
    sent.push([type, text]);
    ctl.cancelled = true;
  }, row);
  assert.deepEqual(sent, [['agent_message_chunk', 'visible before cancel\n\n']]);
  assert.equal(load().progress_count, 2, 'the visible prefix is committed before giving up the wait');

  const restored = turn(load(), 2);
  const say = async (type, text) => { sent.push([type, text]); };
  await relay(restored.s, restored.ctl, say, row);
  await relay(restored.s, restored.ctl, say, row);
  assert.deepEqual(sent, [
    ['agent_message_chunk', 'visible before cancel\n\n'],
    ['agent_message_chunk', 'remaining\n\n'],
  ]);
  assert.equal(load().progress_count, 3);
});

test('a cancellation before the first update does not advance the cursor', async () => {
  const relay = progressRelay(() => assert.fail('nothing sent to persist'));
  const pending = { rid: 'fixture', progress_count: 1 };
  const ctl = { pending, cancelled: true, generation: 1 };
  await relay({ pending, ctl, generation: 1 }, ctl, async () => assert.fail('cancelled turn emits no progress'),
    { progress: [{ note: 'prior' }, { note: 'unseen' }] });
  assert.equal(pending.progress_count, 1);
});

test('an in-flight notification cannot restore work cleared by withdrawal', async () => {
  const relay = progressRelay(() => assert.fail('cleared work must not be written'));
  const pending = { rid: 'fixture', progress_count: 0 };
  const ctl = { pending, cancelled: false, generation: 1 };
  const s = { pending, ctl, generation: 1 };
  await relay(s, ctl, async () => {
    s.pending = ctl.pending = null;
    ctl.cancelled = true;
  }, { progress: [{ note: 'in flight' }] });
  assert.equal(s.pending, null);
});
