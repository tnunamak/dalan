#!/usr/bin/env node
// T16 protocol-era cancellation, one revision at a time, against one isolated real bridge.
// For every revision the worker endpoint advertises: a client that disconnects before the claim commits leaves the
// job unclaimed and claimable; a client that disconnects after it commits leaves the commitment standing and
// recoverable by the same worker identity on retry; an explicit cancellation (the revision's own form) is told apart
// from a plain disconnect and leaves the same commitment. Combinations the endpoint cannot serve stay unqualified.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {defaultPath} from '../src/paths.mjs';
import {harness} from './fault-cancel-finish-e2e.mjs';
import {
  ADVERTISED_REVISIONS, INITIALIZE_REVISIONS, DISCOVER_REVISIONS, CANCELLATION_CASES, caseId, expectedCancellation, cancellationProblems,
} from '../qualification/cancellation-cases.mjs';
import {loadRouteRecords} from '../qualification/route-records.mjs';

const MODERN = '2026-07-28';
const meta = {'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientInfo': {name: 'cancel-fixture', version: '1'},
  'io.modelcontextprotocol/clientCapabilities': {}};
const ACCEPT = {json: 'application/json', sse: 'application/json, text/event-stream'};
const WORKER = 'cancel-worker';

// A frame from either response shape: a JSON body, or the last data line of an event stream.
function frameOf(text) {
  if (!text) return null;
  if (text.trimStart().startsWith('{')) return JSON.parse(text);
  const data = text.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).at(-1);
  return data ? JSON.parse(data) : null;
}

// The answer a call asserts on, or a clear failure if the connection dropped before it arrived. A close after the
// full frame arrived is fine: the chunks already hold the answer, so only a missing/unparseable frame fails here.
function answerOf(r, label) {
  let frame = null;
  try { frame = frameOf(r.text()); } catch { frame = null; }
  if (!frame) assert.fail(`connection dropped before the answer: ${label} (HTTP ${r.status}, ${r.text().length} bytes received)`);
  return frame;
}

async function main() {
  process.env.DALAN_TRIAL_SSE = '1'; // lets a client ask for the per-request response stream; plain JSON stays the default reply
  const h = await harness('protocol-cancel');
  const ran = new Set();
  let passed = false;
  let nextId = 1000;
  const requestLog = (kind = 'mcp_outcome') => {
    try {
      return fs.readFileSync(defaultPath(h.home, '.local/state/dot-bridge/requests.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.kind === kind);
    } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  };
  const messageFor = (revision, id, method, params = {}) => ({jsonrpc: '2.0', ...(id === null ? {} : {id}), method,
    params: revision === MODERN ? {...params, _meta: meta} : params});
  const headersFor = (revision, accept) => ({'content-type': 'application/json', accept: ACCEPT[accept], 'mcp-protocol-version': revision});
  const open = (revision, message, {accept = 'json', partial = false} = {}) => {
    const {port, secret} = h;
    const text = JSON.stringify(message), body = Buffer.from(text);
    const result = {chunks: [], status: null, contentType: null};
    const done = new Promise(resolveDone => {
      const req = http.request({host: '127.0.0.1', port, path: `/${secret}/mcp`, method: 'POST', agent: false,
        headers: {...headersFor(revision, accept), 'content-length': body.length}}, res => {
        result.status = res.statusCode; result.contentType = res.headers['content-type'] ?? null;
        res.on('data', b => { result.chunks.push(b); result.first?.(); });
        res.on('end', () => resolveDone(result)); res.on('error', () => resolveDone(result)); res.on('close', () => resolveDone(result));
      });
      req.on('error', () => resolveDone(result));
      result.req = req;
      if (partial) req.write(body.subarray(0, Math.floor(body.length / 2))); else req.end(body);
    });
    result.done = done;
    result.text = () => Buffer.concat(result.chunks).toString('utf8');
    result.firstByte = new Promise(r => { result.first = r; });
    return result;
  };
  const call = async (revision, message, opts) => { const r = open(revision, message, opts); await r.done; return r; };
  const tool = async (revision, name, args, opts) => {
    const r = await call(revision, messageFor(revision, ++nextId, 'tools/call', {name, arguments: args}), opts);
    if (r.status === null) assert.fail(`connection dropped before the answer: ${revision} ${name}`);
    assert.equal(r.status, 200, `${revision} ${name}: HTTP ${r.status}`);
    const result = answerOf(r, `${revision} ${name}`).result;
    return result.isError ? {error: result.content[0].text} : JSON.parse(result.content[0].text);
  };
  const claimRows = id => h.inspect(s => s.db.prepare('SELECT claim_id FROM claims WHERE request_id=?').all(id).map(r => r.claim_id));
  const statusOf = id => h.inspect(s => s.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status);
  const reportCount = id => h.inspect(s => s.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(id).n);
  const fresh = async () => { const f = h.fixture(); await h.submit(f); assert.equal(claimRows(f.id).length, 0); return f; };
  const finishArgs = (f, claimId) => ({request_id: f.id, claim_id: claimId, outcome: 'completed', summary: 'cancel', result: 'retained result'});

  // The commitment, whichever way the client left: one claim, the same identity on retry, a rival refused, and the
  // original holder can still finish it exactly once.
  async function assertRecoverable(revision, f, label) {
    const rows = claimRows(f.id);
    if (rows.length === 0) { // nothing committed: the job must still be claimable
      assert.equal(statusOf(f.id), 'queued', `${label}: an uncommitted job leaves the queue`);
      const claimed = await tool(revision, 'claim', {request_id: f.id, claimant: WORKER});
      assert.ok(claimed.claim_id, `${label}: ${JSON.stringify(claimed)}`);
      assert.deepEqual(claimRows(f.id), [claimed.claim_id]);
    }
    const [claimId] = claimRows(f.id);
    assert.equal(claimRows(f.id).length, 1, `${label}: one claim`);
    assert.equal(statusOf(f.id), 'claimed');
    const retry = await tool(revision, 'claim', {request_id: f.id, claimant: WORKER});
    assert.equal(retry.claim_id, claimId, `${label}: retry by the original identity returns the same claim`);
    const rival = await tool(revision, 'claim', {request_id: f.id, claimant: 'rival-worker'});
    assert.equal(JSON.parse(rival.error).error, 'claim_busy', `${label}: a rival is refused`);
    const finished = await tool(revision, 'finish', finishArgs(f, claimId));
    assert.ok(!finished.error && finished.receipt_id, `${label}: ${JSON.stringify(finished)}`);
    assert.equal(reportCount(f.id), 1, `${label}: one report`);
    assert.equal(claimRows(f.id).length, 1, `${label}: still one claim`);
    return claimId;
  }
  const record = (revision, combination) => { const id = caseId(revision, combination); assert.ok(!ran.has(id)); ran.add(id); console.log('PASS ' + id); };

  try {
    await h.start();

    // ---- which revisions are advertised --------------------------------------------------------------------
    // The brief's likeliest wrong assumption: settle it here rather than assume it.
    for (const revision of INITIALIZE_REVISIONS) {
      const r = await call(revision, messageFor(revision, ++nextId, 'initialize', {protocolVersion: revision, capabilities: {}, clientInfo: {name: 'cancel-fixture', version: '1'}}));
      assert.equal(answerOf(r, `initialize ${revision}`).result.protocolVersion, revision, `initialize must negotiate ${revision}`);
    }
    const unadvertised = await call('2025-11-25', messageFor('2025-11-25', ++nextId, 'initialize', {protocolVersion: '2024-06-01', capabilities: {}, clientInfo: {name: 'cancel-fixture', version: '1'}}));
    assert.equal(answerOf(unadvertised, 'initialize unlisted').result.protocolVersion, '2025-11-25', 'a revision the endpoint does not list is not echoed back');
    const discover = await call(MODERN, messageFor(MODERN, ++nextId, 'server/discover'));
    assert.deepEqual(answerOf(discover, 'server/discover').result.supportedVersions, DISCOVER_REVISIONS);
    assert.deepEqual([...INITIALIZE_REVISIONS, ...DISCOVER_REVISIONS], ADVERTISED_REVISIONS);
    // No server-held stream on any revision: nothing to lose and nothing to resume (so those combinations stay unqualified).
    for (const revision of ADVERTISED_REVISIONS) {
      let get;
      try {
        get = await fetch(`http://127.0.0.1:${h.port}/${h.secret}/mcp`, {headers: {accept: 'text/event-stream', 'mcp-protocol-version': revision, 'last-event-id': '1'}, signal: AbortSignal.timeout(5000)});
      } catch (e) {
        assert.fail(`connection dropped before the answer: ${revision} GET (${e.cause?.code ?? e.message})`);
      }
      assert.equal(get.status, 405, `${revision}: GET must not open a stream`);
      // The 405 status is the answer asserted; the body is not. A reset while draining it, after the answer
      // arrived, must not fail the test: it is a close after the answer, not a dropped answer.
      try { await get.arrayBuffer(); } catch { /* answer already received and asserted above */ }
    }
    console.log('PASS advertised revisions: ' + ADVERTISED_REVISIONS.join(', ') + '; an unlisted revision is not echoed; GET answers 405 so no shared stream exists');

    for (const revision of ADVERTISED_REVISIONS) {
      // ---- a. disconnect before the commit --------------------------------------------------------------------
      // The body is cut off: the call never reaches the tool, so nothing can have committed.
      {
        const f = await fresh();
        const before = requestLog().length, received = requestLog('mcp_received').length;
        const partial = open(revision, messageFor(revision, ++nextId, 'tools/call', {name: 'claim', arguments: {request_id: f.id, claimant: WORKER}}), {partial: true});
        await h.waitFor(() => requestLog('mcp_received').length > received, 'the server has the cut-off request');
        partial.req.destroy();
        await h.waitFor(() => requestLog().length > before, 'the cut-off request is logged');
        const closed = requestLog().at(-1);
        assert.equal(closed.completion, 'closed');assert.equal(closed.error_type, 'request_aborted');assert.equal(closed.http_status, null);
        assert.equal(claimRows(f.id).length, 0, `${revision}: a call cut off before its body ended committed a claim`);
        assert.equal(statusOf(f.id), 'queued');
        await assertRecoverable(revision, f, `${revision} before commit`);
        record(revision, 'disconnect_before_commit');
      }

      // ---- b. disconnect after the commit ---------------------------------------------------------------------
      // Both reply shapes: a plain JSON reply and the per-request event stream.
      for (const accept of ['json', 'sse']) {
        const f = await fresh();
        const call1 = open(revision, messageFor(revision, ++nextId, 'tools/call', {name: 'claim', arguments: {request_id: f.id, claimant: WORKER}}), {accept});
        await h.waitFor(() => claimRows(f.id).length === 1, 'the claim commits');
        call1.req.destroy(); // the client never uses the reply
        await call1.done;
        const [claimId] = claimRows(f.id);
        assert.equal(await assertRecoverable(revision, f, `${revision} after commit (${accept})`), claimId);
      }
      record(revision, 'disconnect_after_commit');

      // ---- c. explicit cancellation ---------------------------------------------------------------------------
      if (revision !== MODERN) {
        // notifications/cancelled: accepted without a body and not applied. It is not a disconnect, so the call that
        // follows or precedes it is untouched, whether it names a request not yet sent or one already committed.
        const f = await fresh();
        const id = ++nextId;
        const logged = requestLog().length;
        const early = await call(revision, messageFor(revision, null, 'notifications/cancelled', {requestId: id, reason: 'client cancelled'}));
        assert.equal(early.status, 202);assert.equal(early.text(), '');
        const claim = await call(revision, messageFor(revision, id, 'tools/call', {name: 'claim', arguments: {request_id: f.id, claimant: WORKER}}));
        assert.equal(claim.status, 200);
        const claimed = JSON.parse(answerOf(claim, `${revision} claim`).result.content[0].text);
        assert.equal(claimed.claim_id, claimRows(f.id)[0]);
        const late = await call(revision, messageFor(revision, null, 'notifications/cancelled', {requestId: id, reason: 'client cancelled'}));
        assert.equal(late.status, 202);assert.equal(late.text(), '');
        assert.equal(statusOf(f.id), 'claimed');assert.deepEqual(claimRows(f.id), [claimed.claim_id]);
        // Told apart from a disconnect: the log holds the notification as answered, and no request ended as closed.
        const rows = requestLog().slice(logged);
        assert.equal(rows.filter(r => r.rpc_method === 'notifications/cancelled').length, 2);
        assert.ok(rows.filter(r => r.rpc_method === 'notifications/cancelled').every(r => r.http_status === 202 && r.completion !== 'closed'), JSON.stringify(rows.map(r => [r.rpc_method, r.http_status, r.completion])));
        assert.ok(rows.every(r => r.completion !== 'closed' && r.error_type !== 'request_aborted'));
        assert.equal(await assertRecoverable(revision, f, `${revision} explicit cancel`), claimed.claim_id);
      } else {
        // 2026-07-28: closing the per-request response stream is the cancellation. Close it as soon as the stream
        // opens; whichever side of the commit that lands on, the job is recoverable and nothing doubles.
        const f = await fresh();
        const logged = requestLog().length;
        const stream = open(revision, messageFor(revision, ++nextId, 'tools/call', {name: 'claim', arguments: {request_id: f.id, claimant: WORKER}}), {accept: 'sse'});
        const gotFirstByte = await Promise.race([stream.firstByte.then(() => true), stream.done.then(() => false)]);
        if (!gotFirstByte) assert.fail(`connection dropped before the answer: ${revision} per-request stream (HTTP ${stream.status})`);
        assert.match(stream.contentType ?? '', /text\/event-stream/, 'the per-request response is a stream');
        stream.req.destroy();
        await stream.done;
        await h.waitFor(() => requestLog().length > logged, 'the closed stream is logged');
        assert.ok(claimRows(f.id).length <= 1);
        // A stray notifications/cancelled on this revision is accepted and not applied either.
        const stray = await call(revision, messageFor(revision, null, 'notifications/cancelled', {requestId: nextId}));
        assert.equal(stray.status, 202);
        await assertRecoverable(revision, f, `${revision} per-request stream close`);
      }
      record(revision, 'explicit_cancel');
    }

    // Every defined case ran, and every route record's map says exactly what ran.
    assert.deepEqual([...ran].sort(), [...CANCELLATION_CASES].sort());
    for (const route of loadRouteRecords()) {
      assert.deepEqual(cancellationProblems(route), [], route.route.route_id);
      assert.deepEqual(route.cancellation, expectedCancellation(), `${route.route.route_id}: cancellation map differs from what this run observed`);
    }
    passed = true;
    console.log(`PASS protocol cancellation: ${ran.size} cases over ${ADVERTISED_REVISIONS.length} advertised revisions; shared-stream loss and resumption stay unqualified`);
  } finally {
    // Only after every assertion passed: stopping the service resets its fixture socket, and that
    // close-after-the-answer reset is teardown noise, not a dropped answer. Before this point a
    // reset still throws, so a real drop during the cases cannot hide behind teardown.
    if (passed) h.beginPassedTeardown();
    await h.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(e => { console.error(e); process.exitCode = 1; });
}
