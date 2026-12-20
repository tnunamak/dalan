import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLentTools, readChunk } from './lent-tools.mjs';

const observedAt = Date.parse('2026-12-14T00:00:00.000Z');
function fixture(t, { state = 'succeeded', sensitiveValues = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-output-cursor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const row = { id: '1111111111111111', dir, tool: 'inert_fixture', state,
    exit_code: null, signal: null, started_at: null, ended_at: null, env_name: 'fixture', env_version: 'one' };
  const log = path.join(dir, 'out.log');
  const tools = createLentTools({
    store: { db: {} },
    lent: { row: id => id === row.id ? row : null, reconcile: async () => row,
      // The run log is opened through the owner's descriptor-anchored seam; a missing log reads as no log.
      openRunLog: r => { try { return fs.openSync(path.join(r.dir, 'out.log'), 'r'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } } },
    environments: { environment: () => ({ version: 'one', secretValues: sensitiveValues }) },
    now: () => observedAt,
  });
  return { row, log, tools };
}

test('run output preserves its cursor after confirmed shrink and requires reconciliation', async t => {
  const { row, log, tools } = fixture(t);
  fs.writeFileSync(log, 'hello\n');
  const first = await tools.follow(row);
  assert.equal(first.next_offset, 6);
  assert.equal(first.chunk, 'hello\n');
  const eof = await tools.follow(row, { offset: 6 });
  assert.equal(eof.next_offset, 6);
  assert.equal(eof.cursor_reconciliation, undefined);
  fs.truncateSync(log, 2);
  const after = await tools.follow(row, { offset: 6 });
  assert.equal(after.run_id, row.id);
  assert.equal(after.next_offset, 6);
  assert.equal(after.chunk, '');
  assert.deepEqual(after.cursor_reconciliation, {
    state: 'output_shorter_than_cursor', requested_offset: 6, observed_end_offset: 2,
  });
  assert.deepEqual(await tools.owner.tail(row.id, { offset: 6 }), after);
  const byFile = readChunk(log, 6, [], text => ({ text }));
  assert.deepEqual(byFile, { text: '', next: 2, size: 2 }, 'artifact byte reads stay unchanged');
  const tail = await tools.follow(row, { offset: 6, tail_lines: 1 });
  assert.equal(tail.cursor_reconciliation, undefined, 'explicit tail is not a cursor-based read');
});

test('no log or a purged log is not evidence of truncation', async t => {
  const { row, tools } = fixture(t);
  for (const purged of [false, true]) {
    if (purged) row.purged_at = new Date(observedAt).toISOString();
    const result = await tools.follow(row, { offset: 16 });
    assert.equal(result.next_offset, 16);
    assert.equal(result.chunk, '');
    assert.equal(result.cursor_reconciliation, undefined);
    assert.equal(result.bytes, purged ? 'purged' : undefined);
  }
});

test('live redaction lookahead is not evidence that the log shrank', async t => {
  const { row, log, tools } = fixture(t, { state: 'working', sensitiveValues: [Buffer.from('inert-demo-value')] });
  fs.writeFileSync(log, 'first line\nsecond line\n');
  const result = await tools.follow(row, { offset: 15 });
  assert.equal(result.next_offset, 15);
  assert.equal(result.chunk, '');
  assert.equal(result.cursor_reconciliation, undefined);
  assert.equal(result.in_flight, true);
});
