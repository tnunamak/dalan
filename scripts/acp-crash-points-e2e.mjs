#!/usr/bin/env node
// P1b: kill the real facade at externally gated boundaries; resume its durable identity.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fixture, waitFor, sleep } from './acp-probe-fixture.mjs';
import { CONTINUE_PROMPT } from '../src/acp-bridge.mjs';
for (const point of ['after-submit', 'claimed-hold', 'result-before-delivery', 'recorded-before-delivery', 'session-load-mid-hold', 'completed-while-absent']) {
  await fixture(async f => {
    const rid = `probe_${point.replaceAll('-', '_')}`, result = `RESULT ${rid}`;
    let gateReached = false;
    f.hook(async ({ url, body }) => {
      if (point === 'after-submit' && url.pathname === '/submit') {
        f.rows.set(rid, { request_id: rid, assignment: body.assignment, status: 'queued', target_worker: body.worker });
        gateReached = true; return true; // Commit submit, withhold acknowledgement and work-id message.
      }
      return false;
    });
    // Stop synchronously after the real atomic terminal receipt write, before
    // the event loop can send the result. Production source stays unmodified.
    const preload = join(f.home, 'crash-after-receipt.mjs');
    await writeFile(preload, `import fs from 'node:fs';
const rename = fs.renameSync;
fs.renameSync = function(from, to) {
  const result = rename.call(this, from, to);
  if (String(to).startsWith(process.env.DOT_ACP_STATE_DIR) && String(to).endsWith('.json')) {
    const saved = JSON.parse(fs.readFileSync(to, 'utf8'));
    const at = process.env.PROBE_CRASH_AT;
    if (at === 'terminal' && saved.pending?.terminal) process.kill(process.pid, 'SIGKILL');
    if (at === 'recorded' && saved.pending === null && saved.completed?.length) process.kill(process.pid, 'SIGKILL');
  }
  return result;
};
`);
    const crashAt = { 'result-before-delivery': 'terminal', 'recorded-before-delivery': 'recorded' }[point];
    const a = await f.adapter(crashAt ? { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, PROBE_CRASH_AT: crashAt } : {}), sid = (await a.newSession(f.cwd)).sessionId;
    let oldSettled = false;
    const old = a.prompt(sid, `[dot-decision:${rid}]\nCrash probe ${point}`).then(r => { oldSettled = true; return r; });
    await waitFor(() => f.rows.has(rid), 'one submitted job');
    if (point === 'after-submit') {
      await waitFor(() => gateReached, 'submit acknowledgement withheld');
      assert.equal(a.rawText('agent_message_chunk'), '', 'crash precedes work-id message');
    } else {
      f.rows.get(rid).status = 'claimed';
      await waitFor(() => a.rawText('agent_thought_chunk').includes('worker claimed'), 'claimed held turn');
      if (crashAt) {
        f.finish(rid, result);
        await waitFor(() => a.child.signalCode === 'SIGKILL', 'crash after the result is recorded');
        await a.exited;
        // 'exit' can come before the last stdout bytes are parsed: drain them so a send before the crash is seen.
        await new Promise(r => a.child.stdout.readableEnded ? r() : a.child.stdout.once('end', r)); await sleep(50);
        const saved = await f.state(sid);
        if (crashAt === 'terminal') assert.equal(saved.pending.terminal.text.includes(result), true, 'result durably recorded before crash');
        else assert.equal(saved.pending === null && saved.completed.at(-1).terminal.text.includes(result), true, 'completion recorded before the send');
      }
      if (!crashAt) assert.equal(oldSettled, false, 'claimed turn remains held');
    }
    assert.ok(!a.rawText('agent_message_chunk').includes(result), 'no delivery before crash');
    a.kill('SIGKILL'); await a.exited; await old;
    const absentCompletion = point === 'completed-while-absent';
    let committedReport;
    if (absentCompletion) {
      assert.equal(f.rows.get(rid).report, undefined, 'no report before the originating facade exited');
      f.finish(rid, result);
      const row = f.rows.get(rid);
      row.report.receipt_id = `receipt-${rid}`;
      committedReport = structuredClone(row.report);
    }
    if (crashAt) {
      // The resumed facade must deliver from its saved receipt: the backend no longer offers the result,
      // and every wait for it fails. A facade that re-fetched the result instead would never deliver.
      const row = f.rows.get(rid); row.status = 'claimed'; delete row.report;
      f.hook(async ({ url, res, json }) => (url.pathname === '/wait' || (crashAt === 'recorded' && url.pathname === '/get')) ? (json(res, { error: 'probe: terminal fetch refused' }, 500), true) : false);
    } else f.hook(async () => false);
    const b = await f.adapter();
    let resumeSid = sid;
    if (point === 'claimed-hold') resumeSid = (await b.newSession(f.cwd)).sessionId;
    else assert.ok(!(await b.loadSession(sid, f.cwd)).error);
    let settled = false;
    const resumed = b.prompt(resumeSid, point === 'claimed-hold' ? `[dot-decision:${rid}]\nCrash probe ${point}` : CONTINUE_PROMPT).then(r => { settled = true; return r; });
    // After a recorded completion the resumed turn replays the saved result; otherwise it re-attaches the same work.
    await waitFor(() => b.rawText('agent_message_chunk').includes(crashAt === 'recorded' || absentCompletion ? result : `Work ${rid}`), 'same work re-attached');
    if (point === 'session-load-mid-hold') {
      await waitFor(() => b.rawText('agent_thought_chunk').includes('worker claimed'), 'loaded session still held');
      assert.equal(settled, false);
    }
    if (!crashAt && !absentCompletion) f.finish(rid, result);
    await waitFor(() => settled, 'one final delivery');
    assert.equal((await resumed).result?.stopReason, 'end_turn');
    if (crashAt) assert.ok(b.rawText('agent_message_chunk').includes(result), 'delivered from the saved receipt');
    assert.equal(f.calls.filter(c => c.route === '/submit').length, 1, 'exactly one submit call');
    assert.equal(f.rows.size, 1, 'exactly one assignment');
    const deliveries = [a, b].flatMap(x => x.updates).filter(u => u.sessionUpdate === 'agent_message_chunk' && u.content.text.includes(result));
    assert.equal(deliveries.length, 1, 'exactly one result delivery across processes');
    assert.equal((await f.state(resumeSid)).pending, null);
    assert.equal((await f.state(resumeSid)).completed.length, 1);
    if (absentCompletion) {
      const snapshot = await f.state(resumeSid);
      assert.equal(snapshot.completed.at(-1).terminal.text.includes(result), true);
      assert.deepEqual(f.rows.get(rid).report, committedReport, 'reopen preserved the original report and receipt');
      assert.deepEqual(await f.state(resumeSid), snapshot, 'a repeated saved-state read is not another consumption');
      assert.equal([a, b].flatMap(x => x.updates).filter(u => u.sessionUpdate === 'agent_message_chunk' && u.content.text.includes(result)).length, 1);
    }
    assert.deepEqual([...a.errors, ...b.errors], []);
    console.log(`PASS P1b ${point}: submits=1 deliveries=1`);
  });
}

// T10 siblings in one session: an acknowledged result, a committed-but-unread
// result killed between the durable rename and delivery, and a claimed but
// unfinished sibling that must stay unresolved. Identity is bound by session,
// request and finish receipt, never by worker-reported timestamps.
await fixture(async f => {
  const ackRid = 'probe_t10_ack', committedRid = 'probe_t10_committed', heldRid = 'probe_t10_held';
  const ackResult = `RESULT ${ackRid}`, committedResult = `RESULT ${committedRid}`;
  const receiptOf = rid => `receipt-${rid}`;
  const preload = join(f.home, 'crash-after-committed.mjs');
  await writeFile(preload, `import fs from 'node:fs';
const rename = fs.renameSync;
fs.renameSync = function(from, to) {
  const result = rename.call(this, from, to);
  if (String(to).startsWith(process.env.DOT_ACP_STATE_DIR) && String(to).endsWith('.json')) {
    const saved = JSON.parse(fs.readFileSync(to, 'utf8'));
    if (saved.pending === null && saved.completed?.some(item => item.rid === process.env.PROBE_CRASH_RID)) {
      process.kill(process.pid, 'SIGKILL');
    }
  }
  return result;
};
`);
  const a = await f.adapter({ NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, PROBE_CRASH_RID: committedRid });
  const sid = (await a.newSession(f.cwd)).sessionId;
  const drive = async (adapter, rid, result) => {
    const turn = adapter.prompt(sid, `[dot-decision:${rid}]\nCrash probe ${rid}`);
    await waitFor(() => f.rows.has(rid), `submitted ${rid}`);
    f.rows.get(rid).status = 'claimed';
    await waitFor(() => adapter.rawText('agent_thought_chunk').includes('worker claimed'), `claimed ${rid}`);
    if (result !== null) {
      f.finish(rid, result);
      f.rows.get(rid).report.receipt_id = receiptOf(rid);
    }
    return turn;
  };
  // Acknowledged sibling: delivered in the original session before the crash.
  const ackTurn = await drive(a, ackRid, ackResult);
  assert.equal((await ackTurn).result?.stopReason, 'end_turn');
  assert.equal(a.updates.filter(u => u.sessionUpdate === 'agent_message_chunk' && u.content.text.includes(ackResult)).length, 1,
    'acknowledged sibling delivered once');
  // Committed-unread sibling: killed after the terminal rename, before delivery.
  const committedTurn = await drive(a, committedRid, committedResult);
  await waitFor(() => a.child.signalCode === 'SIGKILL', 'crash after committed rename');
  await a.exited; await committedTurn;
  await new Promise(r => a.child.stdout.readableEnded ? r() : a.child.stdout.once('end', r)); await sleep(50);
  assert.ok(!a.rawText('agent_message_chunk').includes(committedResult), 'committed sibling unread before crash');
  const crashed = await f.state(sid);
  assert.equal(crashed.id, sid, 'durable state is bound to the original session');
  assert.equal(crashed.pending, null);
  assert.deepEqual(crashed.completed.map(item => item.rid), [ackRid, committedRid],
    'acknowledged and committed siblings are retained in order');
  for (const item of crashed.completed) {
    assert.equal(item.work_id, item.rid, 'each sibling keeps its own work identity');
    assert.equal(item.terminal.report_receipt_id, receiptOf(item.rid),
      'each sibling is bound to its original finish receipt');
  }
  // Resume the original session; the backend no longer offers the result.
  const committedRow = f.rows.get(committedRid); committedRow.status = 'claimed'; delete committedRow.report;
  f.hook(async ({ url, res, json }) => (url.pathname === '/wait' || url.pathname === '/get')
    ? (json(res, { error: 'probe: terminal fetch refused' }, 500), true) : false);
  const b = await f.adapter();
  assert.ok(!(await b.loadSession(sid, f.cwd)).error, 'original session resumes');
  const resumed = await b.prompt(sid, CONTINUE_PROMPT);
  assert.equal(resumed.result?.stopReason, 'end_turn');
  const committedDeliveries = [a, b].flatMap(x => x.updates)
    .filter(u => u.sessionUpdate === 'agent_message_chunk' && u.content.text.includes(committedResult));
  assert.equal(committedDeliveries.length, 1, 'one delivery for the committed sibling after reopen');
  f.hook(async () => false);
  // Claimed-unfinished sibling: held in the same session, left unresolved.
  let heldSettled = false;
  const heldTurn = (await drive(b, heldRid, null)).then(r => { heldSettled = true; return r; });
  void heldTurn;
  await waitFor(async () => (await f.state(sid))?.pending?.rid === heldRid, 'held sibling recorded pending');
  await sleep(150);
  assert.equal(heldSettled, false, 'claimed sibling remains held');
  const heldState = await f.state(sid);
  assert.equal(heldState.id, sid);
  assert.equal(heldState.pending?.rid, heldRid, 'held sibling is the pending work');
  assert.equal(heldState.pending?.terminal, undefined, 'held sibling has no terminal result');
  assert.deepEqual(heldState.completed.map(item => item.rid), [ackRid, committedRid],
    'held sibling is not recorded as completed');
  assert.ok(!b.rawText('agent_message_chunk').includes(`RESULT ${heldRid}`), 'held sibling is not delivered');
  // Impossible-state mutation: grafting the committed sibling's terminal onto
  // the held sibling must fail the receipt binding, not become a result.
  const mutated = structuredClone(heldState);
  mutated.pending.terminal = structuredClone(
    heldState.completed.find(item => item.rid === committedRid).terminal);
  const bindsReceipt = item => item.terminal?.report_receipt_id === receiptOf(item.rid);
  assert.ok(heldState.completed.every(bindsReceipt), 'genuine siblings bind to their receipts');
  assert.equal(bindsReceipt(mutated.pending), false,
    'a grafted terminal does not bind to the held sibling receipt');
  assert.notEqual(mutated.pending.terminal.report_receipt_id, receiptOf(heldRid));
  assert.deepEqual([...a.errors, ...b.errors], []);
  console.log('PASS P1b t10-siblings: ack=1 committed=1 held=unresolved');
});
