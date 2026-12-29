#!/usr/bin/env node
import { portFromListeningBanner } from '../src/test-support/port.mjs';
// Regression coverage for prompt parsing, size refusals, untracked files, and delayed submissions.
// Pure steps use a temporary git repository; deadline steps run the adapter against a local bridge
// through a proxy that delays /submit.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { runInNewContext } from 'node:vm';
import { gitEnv } from '../src/git-env.mjs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startAdapter } from './acp-client.mjs';
import { delegatePrompt, t3Instructions, t3TrailingBlocks } from './acp-t3-fixtures.mjs';
import { acquireLock } from '../integrations/t3/acp-kit/src/lock.mjs';
import { sessionPath } from '../integrations/t3/acp-kit/src/session-store.mjs';
import * as bridge from '../src/acp-bridge.mjs';
const { prepareAssignment, repoInputs, promptText, parsePrompt, withoutNote, sizeRefusal, NO_REPO_NOTE, UNTRACKED_NOTE, Refusal, adminRequest, ownerToken, readOrCreateSecret } = bridge;
const fixtureRequest = label => 'acp-' + bridge.sha256(label).slice(0, 24);
import { submissionLimits } from '../src/submission-policy.mjs';
import { terminalSafe } from '../src/terminal-safe.mjs';

const root = fs.mkdtempSync(join(tmpdir(), 'acp-fixture-')), originalHome = process.env.HOME;
process.env.HOME = join(root, 'home'); fs.mkdirSync(process.env.HOME);
const bytes = text => Buffer.byteLength(text), failures = [];
// Each step runs on its own so one failure does not hide the others; the exit code is non-zero if any step failed.
const step = async (label, fn) => {
  try { await fn(); console.log(`PASS fixture: ${label}`); }
  catch (e) { failures.push(label); console.log(`FAIL fixture: ${label}\n  ${String(e.message).split('\n').slice(0, 3).join('\n  ')}`); }
};
const bare = join(root, 'origin.git'), work = join(root, 'work');
const git = (...args) => { const r = spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', work, ...args], { encoding: 'utf8', env: gitEnv() }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const write = (file, text) => { fs.mkdirSync(join(work, file, '..'), { recursive: true }); fs.writeFileSync(join(work, file), text); };
const options = { repoOf: () => 'example-org/example-repo' };
const prep = brief => prepareAssignment({ cwd: work, requestId: 'fixture_test_1', brief, validUntil: '2099-01-01T00:00:00Z' }, options);
let service, adapter, proxy, serviceClosed;
const httpAdapters = new Set();
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(test, label, ms = 20000) { for (let t = 0; t < ms; t += 25) { if (await test()) return; await sleep(25); } throw new Error(`timed out waiting for ${label}`); }

try {
  assert.equal(spawnSync('git', ['init', '-q', '--bare', bare], { env: gitEnv() }).status, 0);
  assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', work], { env: gitEnv() }).status, 0);
  write('a.py', 'x = 1\n'); git('add', '.'); git('commit', '-qm', 'base'); git('remote', 'add', 'origin', bare); git('push', '-qu', 'origin', 'main');
  const head = git('rev-parse', 'HEAD');

  await step('pinned read-only work explains worker-run check evidence', async () => {
    const pinned = await prep('Look at a.py and run its requested check.');
    assert.equal(pinned.execution_scope,'read-only');
    assert.equal(pinned.inputs[0]?.base_sha,head);
    assert.match(pinned.expected_output,/authorized files at the pinned commit/);
    assert.match(pinned.expected_output,/command and exit code in finish\.runs/);
    assert.match(pinned.expected_output,/report that limit/);
    const textOnly = await prepareAssignment({cwd:root,requestId:'fixture_text_only',brief:'Return a marker.',
      validUntil:'2099-01-01T00:00:00Z'},options);
    assert.deepEqual(textOnly.inputs,[]);
    assert.equal(textOnly.expected_output,'A complete answer as plain text. Put the result in the finish call.');
  });

  // ---- F1: a T3 delegate_task prompt reduces to the request
  await step('T3 delegate_task envelope and trailing blocks are not in the brief', async () => {
    const task = '[dot-decision:fixture_envelope_1]\nReview the retry logic in the sync module and list the three riskiest paths.\n' + 'Detail line for the review. '.repeat(100);
    const prompt = delegatePrompt(task);
    const split = { t3Envelope: bytes(t3Instructions) + bytes(t3TrailingBlocks), requesterTask: bytes(task) };
    const text = promptText([{ type: 'text', text: prompt }]);
    const parsed = parsePrompt(text);
    assert.equal(parsed.brief, task.replace(/^\[.*\]\n/, '').trim(), 'brief is the request, nothing else');
    assert.equal(parsed.root, 'fixture_envelope_1');
    const sent = await prep(parsed.brief);
    assert.equal(sent.brief, parsed.brief, 'a clean pushed checkout adds nothing');
    console.log(`MEASURE synthetic prompt: ${bytes(prompt)} B total; ${split.t3Envelope} B envelope + ${split.requesterTask} B request`);
    assert.ok(bytes(sent.brief) < 4000);
    // the same prompt split in the two blocks T3 sends, and a plain-string prompt, give the same brief
    assert.equal(promptText([{ type: 'text', text: prompt.slice(0, prompt.indexOf('<runtime_info>')) }, { type: 'text', text: t3TrailingBlocks }]), text);
  });

  // ---- F2: size refusals say which part is over and by how much
  await step('oversize refusals name the request bytes, the added bytes, the limit and the bytes to cut', async () => {
    const big = 'é'.repeat(32880); // 65,760 bytes of request: over the brief limit on its own
    await assert.rejects(prep(big), e => e instanceof Refusal && e.message === `brief is 65,760 bytes: your request alone; the limit is 65,536; cut at least 224 bytes from your request`, 'request alone');
    // A synthetic request plus adapter context exceeds the brief limit.
    assert.equal(sizeRefusal('brief: 20000 UTF-8 bytes exceeds 16384; cut at least 3616 bytes', 4000), 'brief is 20,000 bytes: your request 4,000 + context added by the adapter and bridge 16,000; the limit is 16,384; cut at least 3,616 bytes from your request (pushing your local work drops the added context)');
    assert.match(sizeRefusal('task instructions: 25000 UTF-8 bytes exceeds 24576', 9000), /^task instructions \(brief, expected output and scope\) are 25,000 bytes: your request 9,000 \+ context added by the adapter and bridge 16,000; the limit is 24,576; cut at least 424 bytes/);
    assert.equal(sizeRefusal('invalid assignment', 5), null);
  });

  // ---- F3: untracked-only checkout pins HEAD
  await step('untracked-only checkout: repository input pinned to HEAD, brief notes that untracked files are not included', async () => {
    write('__pycache__/m.cpython-312.pyc', 'junk'); write('notes.txt', 'scratch\n');
    const untracked = await prep('Review the repository layout.');
    assert.deepEqual(untracked.inputs, [{ github_repo: 'example-org/example-repo', base_sha: head, head_sha: head }], 'repo input pinned to pushed HEAD');
    assert.equal(untracked.brief, `${UNTRACKED_NOTE}\n\nReview the repository layout.`);
    assert.equal(withoutNote(untracked.brief), 'Review the repository layout.', 'attach identity ignores the note');
    assert.ok(!untracked.brief.includes('dot-context') && !untracked.brief.includes('__pycache__'), 'untracked files are not packed');
    assert.equal(untracked.execution_scope, 'read-only');
  });

  await step('a tracked modification keeps the packed-diff behaviour', async () => {
    // ignored files do not matter either; a tracked change still packs a diff, with the untracked file included as before
    write('a.py', 'x = 2\n');
    const modified = await prep('Review the local change.');
    assert.match(modified.brief, /checkout is at pushed base/); assert.match(modified.brief, /\+x = 2/); assert.ok(!modified.brief.startsWith(UNTRACKED_NOTE));
    git('checkout', 'a.py');
  });

  await step('a build refuses untracked work before sending, builds on a clean checkout, and refuses tracked changes', async () => {
    // r091-v3-w2-portable-continuation: untracked files are unpublished work a worker cannot see, so a build stops with the typed reason
    // and never silently becomes a build on pushed HEAD. The marker stays the first line once the checkout is clean.
    const cfg = join(root, 'producer.json'); fs.writeFileSync(cfg, JSON.stringify({ repo_selection: { exclude: [] }, deny_path_terms: [] }));
    process.env.DOT_ACP_BUILD_OWNERS = 'example-org'; process.env.DOT_ACP_REPO_CONFIG = cfg;
    assert.ok(git('status', '--porcelain', '--untracked-files=all').includes('??'), 'the checkout has untracked work here');
    await assert.rejects(prep('[dot-build] a.py\nChange x to 3.'), error => error.code === 'build_input_unpublished' && /untracked work/.test(error.message), 'untracked work refuses a build');
    git('clean', '-fdq');
    const build = await prep('[dot-build] a.py\nChange x to 3.');
    assert.match(build.expected_output, /run the named check with run_check/);
    assert.match(build.expected_output, /cannot run the check, run the tests on your own computer if you have one and the brief allows it, hand in the patch anyway, and say what was not tested/);
    assert.equal(build.execution_scope, 'implementation'); assert.equal(build.inputs[0].base_sha, head); assert.ok(build.brief.startsWith('[dot-build] a.py'), 'no note before the build marker');
    write('a.py', 'x = 2\n');
    await assert.rejects(prep('[dot-build] a.py\nChange x to 3.'), /clean checkout/, 'tracked changes still refuse a build');
    git('checkout', 'a.py');
  });

  await step('a checkout with no commit still sends a text-only job', async () => {
    // text-only jobs are never refused for the state of the checkout
    const empty = join(root, 'empty'); fs.mkdirSync(empty); spawnSync('git', ['init', '-q', empty], { env: gitEnv() }); fs.writeFileSync(join(empty, 'u.txt'), 'x');
    const noCommit = await prepareAssignment({ cwd: empty, requestId: 'fixture_test_2', brief: 'Just answer.', validUntil: '2099-01-01T00:00:00Z' }, options);
    assert.deepEqual(noCommit.inputs, []); assert.ok(noCommit.brief.startsWith(NO_REPO_NOTE));
    assert.deepEqual((await repoInputs(join(root, 'does-not-exist'))).inputs, []);
  });
  git('clean', '-fdq');

  await step('resident cap reclaims idle discovery sessions but protects active prompts', async () => {
    const sock = join(root, 'capacity.sock');
    const capHome = join(root, 'capacity-home');
    fs.mkdirSync(capHome, { recursive: true });
    const active = new Set();
    const bridge = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://fixture');
      if (url.pathname === '/status') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({default_worker:'dot'})); return; }
      if (url.pathname === '/get') { active.add(url.searchParams.get('id')); return; }
      res.writeHead(500); res.end('unexpected fixture call');
    });
    await new Promise(resolve => bridge.listen(sock, resolve));
    const child = spawn(process.execPath, ['bin/dot-acp-agent.mjs'], {
      cwd: resolve(new URL('..', import.meta.url).pathname),
      // Own HOME: prompts write adapter state, which would switch later fixtures to the new folder layout.
      env: { ...process.env, HOME: capHome, DOT_ACP_SOCKET: sock, DOT_ACP_HTTP_TIMEOUT_MS: '20000', DOT_ACP_MODEL: 'dot' },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const lines = createInterface({ input: child.stdout });
    const replies = lines[Symbol.asyncIterator]();
    let id = 0;
    const call = async (method, params) => {
      const sentId = ++id;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: sentId, method, params }) + '\n');
      const timeout = AbortSignal.timeout(30000);
      const { value, done } = await Promise.race([replies.next(), new Promise((_, reject) => timeout.addEventListener('abort', () => reject(new Error('ACP fixture reply timed out')), { once: true }))]);
      assert.equal(done, false, 'agent closed stdout');
      const reply = JSON.parse(value);
      assert.equal(reply.id, sentId);
      return reply;
    };
    try {
      assert.ok((await call('initialize', { protocolVersion: 1, clientCapabilities: {} })).result);
      const ids = new Set();
      for (let i = 0; i < 300; i++) {
        const reply = await call('session/new', { cwd: work, mcpServers: [] });
        assert.ok(reply.result?.sessionId, JSON.stringify(reply));
        ids.add(reply.result.sessionId);
      }
      assert.equal(ids.size, 300);
      const first = ids.values().next().value;
      const evicted = await call('session/set_config_option', { sessionId: first, configId: 'model', value: 'default' });
      assert.match(evicted.error?.message ?? '', /unknown session/);
      const loaded = await call('session/load', { sessionId: first, cwd: work, mcpServers: [] });
      assert.ok(loaded.result, JSON.stringify(loaded));

      // 255 newest discovery sessions plus the reloaded oldest now fill the table.
      const busy = [...Array.from(ids).slice(-255), first];
      for (const [index, sessionId] of busy.entries()) {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'session/prompt',
          params: { sessionId, prompt: [{ type: 'text', text: '[dot-decision:fixture_busy_' + index + ']\nwait' }] },
        }) + '\n');
      }
      await waitFor(() => active.size === 256, 'all 256 prompts waiting at fixture bridge', 15_000);
      const overflow = await call('session/new', { cwd: work, mcpServers: [] });
      assert.match(overflow.error?.message ?? '', /session capacity reached/);
      const loadOverflow = await call('session/load', { sessionId: randomUUID(), cwd: work, mcpServers: [] });
      assert.match(loadOverflow.error?.message ?? '', /session capacity reached/);
    } finally {
      lines.close();
      child.stdin.end();
      child.kill();
      bridge.closeAllConnections();
      await new Promise(resolve => bridge.close(resolve));
    }
  });

  await step('duplicate admission joins exact work without publishing a stale queue forecast', async () => {
    const source=fs.readFileSync(new URL('../bin/dot-acp-agent.mjs',import.meta.url),'utf8');
    const begin=source.indexOf('async function acquire('), end=source.indexOf('\nasync function resultText(',begin);
    assert.ok(begin>=0 && end>begin);
    const stale={start:'queued',ahead:{count:99}};
    for(const current of [{status:'claimed',execution:'none',admission:stale},null]){
      let reads=0,previews=0,submits=0;
      const acquire=runInNewContext(source.slice(begin,end)+'\nacquire',{
        explicitReadIntent:()=>null,sha256:()=> 'fixture',MAX_ATTEMPTS:2,attemptId:x=>x,
        readRow:async()=>{if(++reads===1)return null;if(!current)throw Error('fixture refresh unavailable');return current;},
        WORKER:'dot',CONFIGURED_WORKER:'dot',IN_FLIGHT_CAP:5,bridgeRefusal:()=>null,VALID_MS:50_000,
        prepareAssignmentWithContext:async()=>({assignment:{inputs:[],execution_scope:'read-only'}}),
        tokenFor:()=> 'inert',SUBMIT_DEADLINE_MS:1_000,currentTurn:()=>true,publishPending(){},
        call:async(route)=>{
          if(route==='/status')return {default_worker:'dot'};
          if(route==='/submit-preview'){previews++;return {verdict:'admissible'};}
          if(route==='/submit'){submits++;return {duplicate:true,status:'claimed',execution:'none',admission:stale};}
          assert.fail(route);
        },
        withReadScope:x=>x,withExpectedWait:()=> 'stale queue estimate',
        attachedAdmission:r=>({status:r.status,execution:r.execution,...(r.status==='queued'?r.admission:{})}),
        Refusal:class extends Error{},transient:()=>false,sendThroughDownload:send=>send(),sentByHeader:()=>({}),AbortSignal,abortable:promise=>promise,
      });
      const result=await acquire({}, {root:true,requestRoot:'req_fixture',brief:'fixture',priority:'normal'},
        {abort:new AbortController(),promptRequestId:'local',observations:[]});
      assert.equal(result.admission.status,'claimed');
      assert.notEqual(result.admission.start,'queued');
      assert.equal(result.expectedWaitLine,'');
      assert.equal(reads,2);assert.equal(previews,1);assert.equal(submits,1);
    }
  });

  await step('a resident session load replays its completed turn without new work', async () => {
    const source = fs.readFileSync(new URL('../bin/dot-acp-agent.mjs', import.meta.url), 'utf8');
    const start = source.indexOf('  .onRequest(acp.methods.agent.session.load,');
    const end = source.indexOf('  // ACP cancel is a local interruption', start);
    assert.ok(start >= 0 && end > start);
    const finished = { rid: 'fixture-completed', work_id: 'fixture-completed', terminal: { text: 'saved answer' },
      later_host_task_ids: [], later_prompt_request_ids: [] };
    const state = { id: 'resident', cwd: work, model: 'fixture', ctl: null, loaded: false, completed: [finished] };
    const handlers = new Map(), messages = [];
    let newTurns = 0, saves = 0, taken = 0;
    const agent = { onRequest(name, fn) { handlers.set(name, fn); return this; } };
    const acp = { RequestError: class RequestError extends Error {}, methods: { agent: { session: {load:'load',setConfigOption:'config',prompt:'prompt'} },
      client: {session:{update:'update'}} } };
    const continuation = bridge.CONTINUE_PROMPT;
    assert.ok(continuation);
    const replayAt = source.indexOf('function completedReplay'), replayEnd = source.indexOf('\nasync function cancelYieldedSession', replayAt);
    // The prompt handler calls the module's own completedReplay when it exists; run the real one beside the extracted handlers.
    const replaySource = replayAt >= 0 && replayEnd > replayAt ? ';\n' + source.slice(replayAt, replayEnd) : '';
    // The module's own words for the chat, not a stand-in.
    const chatSafeSource = /^const chatSafe = .*?\)\);/m.exec(source)?.[0];
    assert.ok(chatSafeSource, 'the adapter defines chatSafe');
    runInNewContext(chatSafeSource + '\nagent' + source.slice(start,end) + replaySource, {
      agent, acp, terminalSafe, AbortController, WORKER:'dot', Refusal: class Refusal extends Error {}, refuse:(message,data)=>Object.assign(new Error(message),data), transient:()=>false, cancellationLocator:()=>({read:()=>null}), parsePrompt, CONTINUE_PROMPT: continuation, isContinuation:text=>text.trim().replace(/\s+/g,' ')===continuation, sessionFile:()=>{}, readJsonPrivate:()=>null, cancellationFile:()=>{}, withdrawSavedCancellation:async()=>null,
      touchSession:()=>state, configOptions:()=>[], lockSession:async()=>({release(){}}),
      currentTurn:(s,ctl)=>s.ctl===ctl, readSession:()=>({completed:[finished]}),
      promptText:value=>value, saveSession:()=>{saves++;},
      currentThread:()=>null, reportPresentPatches:async()=>{}, runTurn:async(s,ctl)=>{newTurns++;ctl.pending={notes:[], terminal:{text:'new'}};return {text:'new'};},
      publishPending:()=>{}, takeIn:async()=>{ taken++; }, log(){},
      restartNotice:{run:(_notice,fn)=>fn()}, createRestartNotice:()=>()=>{},
    });
    handlers.get('load')({params:{sessionId:state.id,cwd:join(work,'new-location')}});
    const reply = await handlers.get('prompt')({params:{sessionId:state.id,prompt:continuation},requestId:'second',
      client:{notify:async(_,{update})=>{messages.push(update.content.text);}}});
    assert.equal(reply.stopReason,'end_turn');
    assert.equal(newTurns,0,'continue must not create a new turn');
    assert.deepEqual(messages,['saved answer']);
    assert.equal(saves,1);
    assert.equal(state.cwd,join(work,'new-location'));
    assert.equal(taken,1);
    // A Continue replays only after a session/load (or by exact work id), as a relaunched host sends it.
    handlers.get('load')({params:{sessionId:state.id,cwd:join(work,'new-location')}});
    const lost = await handlers.get('prompt')({params:{sessionId:state.id,prompt:continuation},requestId:'third',
      client:{notify:async()=>{ throw new Error('fixture notification failure'); }}});
    assert.equal(lost._meta?.dalan?.result_delivery_confirmed,false);
    assert.equal(lost._meta?.dalan?.work_id,finished.rid);
    assert.equal(taken,1,'a failed notification does not consume the saved result');
  });

  // ---- F4: submit deadline
  const home = process.env.HOME, repo = resolve(new URL('..', import.meta.url).pathname);
  let port=null;
  const env = { ...process.env, HOME: home, DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_PORT: '0' };
  fs.mkdirSync(join(home, '.config', 'dot-bridge'), { recursive: true });
  let ready = false, output='';
  service = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  serviceClosed = once(service,'close');
  service.stdout.on('data', b => { output+=String(b);port=portFromListeningBanner(output);if(port)ready=true; }); service.stderr.on('data', b => process.stderr.write(b));
  await waitFor(() => ready, 'bridge');
  const adminSock = join(home, '.local/share/dot-bridge/admin.sock'), proxySock = join(root, 'proxy.sock');
  const secret = fs.readFileSync(join(home, '.config', 'dot-bridge', 'env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  const rpc = async (name, args) => { const r = await fetch(`http://127.0.0.1:${port}/${secret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }) }); return JSON.parse((await r.json()).result.content[0].text); };
  const rows = () => { const d = new DatabaseSync(join(home, '.local/share/dot-bridge/bridge.db'), { readOnly: true }); try { return d.prepare('SELECT request_id,status FROM assignments').all(); } finally { d.close(); } };
  // Forwards to the bridge. `holdRequest` delays the submit before the bridge sees it; `holdReply` delays the answer after the
  // bridge has stored the job (the client times out although the work happened).
  const delays = { holdRequest: 0, holdReply: 0 }; let submits = 0;
  let fixtureBreak = false;
  let fixtureQueued = false;
  let ownerStatesFailure = null;
  proxy = http.createServer((req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      if ((fixtureBreak || fixtureQueued) && req.url.startsWith('/wait?')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(fixtureBreak ? { status: 'worker_break', until: '2099-01-01T00:00:00Z' } : { status: 'timeout' }));
        return;
      }
      if (req.url === '/owner-states' && ownerStatesFailure === 'http') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'fixture status unavailable' }));
        return;
      }
      if (req.url === '/owner-states' && ownerStatesFailure === 'connection') {
        req.socket.destroy();
        return;
      }
      const submit = req.url === '/submit'; /* the adapter's dedicated preview is not a submit */ if (submit) submits++;
      const first = submit && submits === 1;
      if (first) await sleep(delays.holdRequest);
      const up = http.request({ socketPath: adminSock, path: req.url, method: req.method, headers: req.headers }, async r => {
        const out = []; r.on('data', c => out.push(c)); r.on('end', async () => { if (first) await sleep(delays.holdReply); res.writeHead(r.statusCode, r.headers); res.end(Buffer.concat(out)); });
      });
      up.on('error', () => res.destroy()); up.end(Buffer.concat(chunks));
    });
  });
  await new Promise(r => proxy.listen(proxySock, r));
  const startAgent = extra => {
    const client=startAdapter({ HOME: home, DOT_ACP_SOCKET: proxySock, DOT_ACP_HEARTBEAT_MS: '1000', ...extra }, work);
    httpAdapters.add(client);
    return client;
  };
  const finishJob = async rid => { await waitFor(() => rows().some(r => r.request_id === rid && r.status === 'queued'), `${rid} queued`); const c = (await rpc('claim', { request_id: rid, claimant: 'fake-worker' })).claim_id; await rpc('finish', { request_id: rid, claim_id: c, outcome: 'completed', summary: 'done', result: 'RESULT ' + rid }); };

  await step('a 6 s submit succeeds within the submit deadline', async () => {
    // a submit that takes 6 s (over the 5 s read deadline) succeeds under the submit deadline
    delays.holdRequest = 6000; submits = 0;
    adapter = startAgent({}); await adapter.init();
    const s1 = (await adapter.newSession(work)).sessionId;
    const rid = fixtureRequest('slow-submit');
    const t0 = Date.now(), p1 = adapter.prompt(s1, `[dot-decision:${rid}]\nslow submit`);
    await finishJob(rid);
    const r1 = await p1;
    assert.equal(r1.result?.stopReason, 'end_turn', JSON.stringify(r1)); assert.ok(Date.now() - t0 > 5500, 'the submit really took longer than 5 s');
    assert.equal(adapter.text('agent_message_chunk'), 'RESULT ' + rid); assert.equal(rows().length, 1);
    adapter.kill('SIGKILL');
  });

  await step('a plain uuid dot-decision id is submitted under exactly that request id', async () => {
    delays.holdRequest = 0; delays.holdReply = 0; submits = 0;
    adapter = startAgent({}); await adapter.init();
    const rid = randomUUID();
    const s = (await adapter.newSession(work)).sessionId;
    const p = adapter.prompt(s, `[dot-decision:${rid}]\nplain uuid decision`);
    await finishJob(rid);
    const r = await p;
    assert.equal(r.result?.stopReason, 'end_turn', JSON.stringify(r));
    assert.equal(adapter.text('agent_message_chunk'), 'RESULT ' + rid);
    assert.equal(rows().filter(row => row.request_id === rid).length, 1, 'one row whose request_id equals the uuid');
    adapter.kill('SIGKILL');
  });

  await step('a submit that timed out after storing the job is retried by request id without a second job', async () => {
    // a submit that times out after the bridge stored the job: the retry attaches to the same row (one job, one receipt)
    delays.holdRequest = 0; delays.holdReply = 6000; submits = 0;
    adapter = startAgent({ DOT_ACP_SUBMIT_DEADLINE_MS: '1000' }); await adapter.init();
    const rid = fixtureRequest('retry-submit');
    const s2 = (await adapter.newSession(work)).sessionId, p2 = adapter.prompt(s2, `[dot-decision:${rid}]\nretry me`);
    await finishJob(rid);
    const r2 = await p2;
    assert.equal(r2.result?.stopReason, 'end_turn', JSON.stringify(r2)); assert.equal(rows().filter(r => r.request_id.startsWith(rid)).length, 1, 'exactly one job after a timed-out submit and its retry');
    assert.equal(submits, 1, 'the retry attached to the stored row and did not submit again');
    adapter.kill('SIGKILL');
  });

  await step('the bridge answers a repeated submit with the same job', async () => {
    // the bridge itself: the same submit twice is one job
      const token = ownerToken(readOrCreateSecret(join(home, '.config/dot-bridge/acp-secret')), 'fixture_idem_1');
    const body = { consumer: 'owner-digest', delivery: 'none', owner_token: token, meta: { source: 'agent' }, assignment: { schema_version: 1, request_id: 'fixture_idem_1', brief: 'idempotent', inputs: [], expected_output: 'text', execution_scope: 'read-only', valid_until: new Date(Date.now() + 3600e3).toISOString() } };
    const a = await adminRequest(adminSock, '/submit', { method: 'POST', payload: body, token: undefined }), b = await adminRequest(adminSock, '/submit', { method: 'POST', payload: body, token: undefined });
    assert.equal(b.duplicate, true); assert.equal(b.request_id ?? 'fixture_idem_1', a.request_id ?? 'fixture_idem_1'); assert.equal(rows().filter(r => r.request_id === 'fixture_idem_1').length, 1);
    // v3 W1.1 (line 104): the worker is granted the oldest job of a kind first, so a job this check leaves queued would
    // refuse every later exact-ID claim in this file. Finish it, as a worker would.
    await finishJob('fixture_idem_1');
  });

  await step('a long worker break keeps the original child turn held', async () => {
    delays.holdRequest = delays.holdReply = 0;
    fixtureBreak = true;
    adapter = startAgent({ DOT_ACP_HEARTBEAT_MS: '50' });
    try {
      await adapter.init();
      const sid = (await adapter.newSession(work)).sessionId;
      const rid = fixtureRequest('worker-break');
      let result;
      const prompt = adapter.prompt(sid, `[dot-decision:${rid}]\nwait for the worker`);
      prompt.then(value => { result = value; }, error => { result = { error: String(error) }; });
      await waitFor(() => (adapter.rawText('agent_message_chunk').match(/child turn remains held/g) || []).length >= 2, 'break stays held past queue bound', 4000);
      assert.equal(result, undefined, JSON.stringify(result));
      const breakNotice = adapter.rawText('agent_message_chunk');
      assert.match(breakNotice, /worker usage break.*2099-01-01T00:00:00Z/);
      assert.equal(rows().find(row => row.request_id === rid)?.status, 'queued');
      fixtureBreak = false;
      await finishJob(rid);
      const final = await prompt;
      assert.equal(final.result?.stopReason, 'end_turn', JSON.stringify(final));
      // The held turn receives the result without another prompt or submission.
      assert.equal(adapter.text('agent_message_chunk'), 'RESULT ' + rid);
      assert.equal(rows().filter(row => row.request_id.startsWith(rid)).length, 1);
    } finally {
      fixtureBreak = false;
      adapter.kill('SIGKILL');
    }
  });
  await step('cancelling a paused turn with a busy session withdraws its queued work', async () => {
    delays.holdRequest = delays.holdReply = 0;
    fixtureQueued = true;
    adapter = startAgent();
    try {
      await adapter.init();
      const sid = (await adapter.newSession(work)).sessionId, rid = fixtureRequest('withdraw-paused');
      const waiting = adapter.prompt(sid, `[dot-decision:${rid}]\nwait for the worker`);
      await waitFor(() => adapter.rawText('agent_thought_chunk').includes('worker queued'), 'held queue wait');
      adapter.cancel(sid, {dalanControl:{intent:'interrupt_wait'}});
      const paused = await waiting;
      assert.equal(paused.result?.stopReason, 'cancelled', JSON.stringify(paused));
      assert.equal(rows().find(row => row.request_id === rid)?.status, 'queued');
      const lockFile = `${sessionPath(bridge.paths().stateDir, sid)}.lock`;
      const rival = await acquireLock(lockFile);
      try {
        adapter.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: sid, _meta:{dalanControl:{intent:'withdraw_work',scope:`job:${rid}`}} } }) + '\n');
        await sleep(350);
        assert.equal(rows().find(row => row.request_id === rid)?.status, 'queued');
      } finally { rival.release(); }
      await waitFor(() => rows().some(row => row.request_id === rid && row.status === 'cancelled'), 'paused request withdrawal', 5000);
      const continued = await adapter.prompt(sid, bridge.CONTINUE_PROMPT);
      assert.ok(continued.result || continued.error, JSON.stringify(continued));
      assert.equal(rows().find(row => row.request_id === rid)?.status, 'cancelled');
      assert.doesNotMatch(adapter.text('agent_message_chunk'), /RESULT/);
    } finally {
      fixtureQueued = false;
      adapter.kill('SIGKILL');
    }
  });
  await step('a cancellation blocked by the session lock survives a fresh adapter', async () => {
    delays.holdRequest = delays.holdReply = 0;
    fixtureQueued = true;
    const env = { DOT_ACP_CANCEL_BUDGET_MS: '500' };
    adapter = startAgent(env);
    const rid = fixtureRequest('restart-withdrawal');
    let rival;
    try {
      await adapter.init();
      const sid = (await adapter.newSession(work)).sessionId;
      const waiting = adapter.prompt(sid, `[dot-decision:${rid}]\nwait for the worker`);
      await waitFor(() => adapter.rawText('agent_thought_chunk').includes('worker queued'), 'held queue wait');
      adapter.cancel(sid, {dalanControl:{intent:'interrupt_wait'}});
      const paused = await waiting;
      assert.equal(paused.result?.stopReason, 'cancelled', JSON.stringify(paused));
      assert.equal(rows().find(row => row.request_id === rid)?.status, 'queued');
      const submitted = submits;
      rival = await acquireLock(`${sessionPath(bridge.paths().stateDir, sid)}.lock`);
      adapter.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: sid, _meta:{dalanControl:{intent:'withdraw_work',scope:`job:${rid}`}} } }) + '\n');
      await sleep(850);
      assert.equal(rows().find(row => row.request_id === rid)?.status, 'queued');
      const old = adapter.child;
      const exited = new Promise(resolve => old.once('exit', resolve));
      adapter.kill('SIGKILL');
      await exited;
      rival.release();
      rival = null;

      adapter = startAgent(env);
      await adapter.init();
      adapter.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 'fixture-load', method: 'session/load',
        params: { sessionId: sid, cwd: work, mcpServers: [] } }) + '\n');
      for (let i = 0; i < 2; i++) {
        const continued = await adapter.prompt(sid, bridge.CONTINUE_PROMPT);
        assert.equal(continued.result?.stopReason, 'cancelled', JSON.stringify(continued));
      }
      assert.equal(rows().find(row => row.request_id === rid)?.status, 'cancelled');
      assert.equal(submits, submitted, 'bare continue never submits another job');
      assert.match(adapter.text('agent_message_chunk'), /cancelled/);
      assert.doesNotMatch(adapter.text('agent_message_chunk'), /RESULT/);
    } finally {
      rival?.release();
      fixtureQueued = false;
      adapter.kill('SIGKILL');
    }
  });
  await step('a typed registry refusal reaches the ACP child verbatim', async () => {
    adapter = startAgent({ DOT_ACP_HEARTBEAT_MS: '50' });
    const rid = fixtureRequest('provider-refusal');
    try {
      await adapter.init();
      const sid = (await adapter.newSession(work)).sessionId;
      const turn = adapter.prompt(sid, `[dot-decision:${rid}]\nreport the provider response`);
      turn.catch(() => {});
      await waitFor(() => rows().some(row => row.request_id === rid && row.status === 'queued'), 'refusal job queued');
      const { claim_id } = await rpc('claim', { request_id: rid, claimant: 'fake-worker' });
      const { tools } = await rpc('list_tools', {});
      const refusal = tools.find(tool => tool.name === 'finish_provider_refusal');
      assert.ok(refusal);
      const result = '  Provider policy refuses this request.\r\nPlease revise it.  \n';
      await rpc('call_tool_write', { tool: refusal.name, schema_hash: refusal.schema_hash, idempotency_key: 'fixture-refusal', arguments: { request_id: rid, claim_id, result } });
      assert.equal((await turn).result?.stopReason, 'end_turn');
      const got=adapter.text('agent_message_chunk');
      // Verbatim but for the line ends, which are the chat's.
      const exact=`[worker outcome: refused_by_provider]\n${result.replaceAll('\r\n','\n')}`;
      assert.equal(got.slice(0,exact.length),exact);
      assert.match(got.slice(exact.length),/^\n\nThe service that runs the worker refused the work\. Next: [\s\S]+Do not send the same work to another worker to get around it\./);
    } finally { adapter.kill('SIGKILL'); }
  });
  for (const [mode, expected] of [['http', 'status unavailable (HTTP 503)'], ['connection', 'bridge unreachable']]) {
    await step(`a heartbeat distinguishes ${mode} failure`, async () => {
      delays.holdRequest = delays.holdReply = 0;
      ownerStatesFailure = mode;
      const rid = fixtureRequest(`owner-status-${mode}`);
      adapter = startAgent({ DOT_ACP_HEARTBEAT_MS: '50' });
      try {
        await adapter.init();
        const sid = (await adapter.newSession(work)).sessionId;
        const turn = adapter.prompt(sid, `[dot-decision:${rid}]\nwait for status`);
        turn.catch(() => {});
        await waitFor(() => adapter.text('agent_thought_chunk').includes(expected), expected, 5000);
        await finishJob(rid);
        assert.equal((await turn).result?.stopReason, 'end_turn');
      } finally {
        ownerStatesFailure = null;
        adapter.kill('SIGKILL');
      }
    });
  }
  if (failures.length) { console.log(`${failures.length} step(s) failed`); process.exitCode = 1; }
} finally {
  for (const client of httpAdapters) client.kill('SIGKILL');
  if (proxy) { proxy.close(); proxy.closeAllConnections(); }
  if (service) { service.kill('SIGTERM'); await serviceClosed; }
  if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  fs.rmSync(root, { recursive: true, force: true });
}
