// A job names its consumer when it is admitted; the consumer's read of the result is recorded as a consumption receipt,
// separate from delivery; and a read-only result its consumer took in is accepted by rule. Real Store and real bridge; the
// CLI part uses a stand-in bridge that keeps exactly what the CLI sends.
import { requesterErrorFields } from '../src/requester-advice.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { unreceiptedByReader, UNREAD_BY_READER_LIMIT } from '../src/consumption.mjs';
import { formatStatusSummary, unreadByReaderLine } from '../src/status-summary.mjs';
import { ACTION_MAX_CHARS, ACTION_REQUIRED, admissionConsumer, OFFER_ACTION, resultReaderQuery, UNNAMED_LEGACY } from '../src/consumer.mjs';
import { workOfferFingerprint } from '../src/owner-capability.mjs';
import { W1_LEGACY_ADMISSION_CUTOVER_RELEASE, w1LegacyAdmissionClosed } from '../src/w1-chooser.mjs';
import { DALAN_VERSION } from '../src/contract-versions.mjs';

test('reader query distinguishes anonymous pipes, terminals and named reads without transport',()=>{
  assert.equal(resultReaderQuery([]),'&peek=1');
  assert.equal(resultReaderQuery([],{terminal:true}),'&reader=owner-digest');
  assert.equal(resultReaderQuery(['owner-digest']),'&reader=owner-digest');
  assert.equal(resultReaderQuery(['steward']),'&reader=steward');
  assert.equal(resultReaderQuery(['session:claude:sess-reader']),'&reader=session%3Aclaude%3Asess-reader');
  assert.equal(resultReaderQuery(['owner-digest'],{peek:true}),'&peek=1&reader=owner-digest');
});

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'dalan-consumer-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const fresh = name => { const dir = path.join(tmp, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
const scrub = (home, extra = {}) => {
  const e = { ...process.env, HOME: home, NO_COLOR: '1', ...extra };
  for (const k of ['DALAN_HOME', 'DALAN_WORKERS_FILE', 'npm_command', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'DALAN_CONSUMER']) if (!(k in extra)) delete e[k];
  return e;
};
const run = (args, home, extra = {}, cwd = repo) => new Promise(resolve => {
  const child = spawn(process.execPath, [path.join(repo, 'bin/dalan.mjs'), ...args], { cwd, env: scrub(home, extra) });
  let stdout = '', stderr = '';
  child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
  child.on('close', code => resolve({ code, stdout, stderr })); child.stdin.end('');
});
const job = (id = `req_${randomUUID()}`, version = 1) => ({ schema_version: version, request_id: id, brief: 'consumer fixture', inputs: [], expected_output: 'one result', execution_scope: 'read-only' });

// A stand-in bridge on the admin socket: answers submits and records every body and read it sees.
async function standIn(home) {
  const init = spawnSync(process.execPath, ['bin/dalan.mjs', 'init', '--worker', 'local', '--public-url', 'http://127.0.0.1:8799'], { cwd: repo, env: scrub(fresh('init'), { DALAN_HOME: home, DALAN_LOOPBACK: '1' }), encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const root = spawnSync(process.execPath, ['bin/dalan.mjs', 'paths', '--data-root'], { cwd: repo, env: scrub(fresh('paths'), { DALAN_HOME: home }), encoding: 'utf8' }).stdout.trim();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const seen = [], reads = [];
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', b => { body += b; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/submit' || req.url === '/submit-preview') {
        const sent = JSON.parse(body); seen.push({ url: req.url, sent });
        if (sent.assignment.brief === 'lose the reply') return req.socket.destroy();
        if (sent.assignment.brief === 'decline me') { res.statusCode = 409; return res.end(JSON.stringify({ error: 'fixture declines', code: 'fixture_declined' })); }
        return res.end(JSON.stringify(req.url === '/submit' ? { request_id: sent.assignment.request_id, status: 'queued', duplicate: false, execution: 'none' } : { verdict: 'accept', reasons: [], warnings: [] }));
      }
      if (req.url.startsWith('/get') || req.url.startsWith('/wait') || req.url === '/owner-mark-read') {
        reads.push({ url: req.url, body });
        const id = new URL('http://x' + req.url).searchParams.get('id') || 'req_standin0';
        return res.end(JSON.stringify({ request_id: id, status: 'finished', results: [], marked: 0, artifacts: [], report: { summary: 'x', ...(id.startsWith('req_peek_patch_') ? { workspace_evidence: { patch_artifact: { artifact_id: 'fixture-patch' } } } : {}) } }));
      }
      const admitted = new URL('http://x' + req.url);
      if (admitted.pathname === '/admission') return res.end(JSON.stringify({ exists: seen.some(row => row.url === '/submit' && row.sent.assignment.request_id === admitted.searchParams.get('id')) }));
      res.statusCode = 404; res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  await new Promise(resolve => server.listen(path.join(root, 'admin.sock'), resolve));
  return { seen, reads, close: () => new Promise(resolve => server.close(resolve)) };
}
const submitArgs = (...more) => ['submit', '--brief', 'Say hi.', '--worker', 'local', '--execution', 'none', ...more];

test('an unnamed submit names the digest, but an unnamed nonterminal wait is a peek', async () => {
  const home = fresh('unnamed'), b = await standIn(home);
  try {
    for (const more of [[], ['--deliver', 'none'], ['--dry-run']]) {
      const out = await run(submitArgs(...more), fresh('real'), { DALAN_HOME: home });
      assert.equal(out.code, 0, out.stderr);
      assert.doesNotMatch(out.stderr, /names no consumer/);
      assert.equal(b.seen.at(-1).sent.consumer, 'owner-digest');
    }
    const file = path.join(fresh('unnamed-file'), 'job.json'), id = 'req_unnamed_read_1';
    fs.writeFileSync(file, JSON.stringify(job(id)));
    assert.equal((await run(['submit', '--file', file, '--worker', 'local', '--execution', 'none'], fresh('real'), { DALAN_HOME: home })).code, 0);
    await run(['wait', id, '--timeout', '1', '--json'], fresh('real'), { DALAN_HOME: home });
    assert.ok(b.reads.some(read => read.url.startsWith('/wait') && /[?&]peek=1(&|$)/.test(read.url)), JSON.stringify(b.reads.map(read => read.url)));
  } finally { await b.close(); }
});

test('nonterminal get and wait peek unless a real reader is named', async () => {
  const home = fresh('peek'), b = await standIn(home);
  try {
    for (const command of ['get', 'wait']) {
      for (const resultKind of ['answer', 'patch']) for (const suffix of [[], ['--consumer', 'owner-digest']]) {
        for (const extra of [{}, { DALAN_CONSUMER: 'steward' }, { CLAUDE_CODE_SESSION_ID: 'sess-reader' }]) {
          const id = `req_peek_${resultKind}_${randomUUID()}`, file = path.join(fresh('peek-job'), 'job.json');
          fs.writeFileSync(file, JSON.stringify(job(id)));
          assert.equal((await run(['submit', '--file', file, '--worker', 'local', '--execution', 'none', '--consumer', 'owner-digest'], fresh('real'), { DALAN_HOME: home })).code, 0);
          const out = await run([command, id, '--json', ...(command === 'wait' ? ['--timeout', '1'] : []), ...suffix], fresh('real'), { DALAN_HOME: home, ...extra });
          assert.equal(out.code, 0, out.stderr);
          assert.equal(JSON.parse(out.stdout).status, 'finished');
          const read = new URL('http://x' + b.reads.findLast(r => r.url.startsWith('/' + command)).url);
          const anonymous = suffix.length === 0 && Object.keys(extra).length === 0;
          assert.equal(read.searchParams.get('peek') === '1', anonymous);
          if (anonymous) assert.match(out.stderr, /did not count as read/);
          else assert.ok(read.searchParams.get('reader'));
        }
      }
    }
  } finally { await b.close(); }
});

test('the CLI names the consumer from the agent session, a thread, or an explicit choice', async () => {
  const home = fresh('names'), b = await standIn(home);
  try {
    const sentConsumer = async (more, extra) => {
      const before = b.seen.length;
      const out = await run(submitArgs(...more), fresh('real'), { DALAN_HOME: home, ...extra });
      assert.equal(out.code, 0, out.stderr);
      const { sent } = b.seen[before];
      return { consumer: sent.consumer, delivery: sent.delivery };
    };
    assert.deepEqual(await sentConsumer([], { CLAUDE_CODE_SESSION_ID: 'sess-abc-1' }), { consumer: 'session:claude:sess-abc-1', delivery: 'none' }, 'a Claude Code session');
    assert.equal((await sentConsumer([], { CODEX_THREAD_ID: 'thr-xyz-9' })).consumer, 'session:codex:thr-xyz-9', 'a Codex thread');
    assert.equal((await sentConsumer(['--consumer', 'owner-digest'], {})).consumer, 'owner-digest');
    assert.equal((await sentConsumer(['--consumer', 'steward'], {})).consumer, 'steward');
    assert.deepEqual(await sentConsumer(['--thread', 'thread-1234567890'], {}), { consumer: 't3:thread-1234567890', delivery: 't3:thread-1234567890' }, '--thread');
    assert.equal((await sentConsumer(['--deliver', 't3:thread-abcdefghij'], {})).consumer, 't3:thread-abcdefghij', '--deliver t3:');
    assert.equal((await sentConsumer(['--deliver', 'none', '--consumer', 'owner-digest'], { CLAUDE_CODE_SESSION_ID: 'sess-abc-1' })).consumer, 'owner-digest', 'an explicit choice beats the session; --deliver none names nothing');
    assert.equal((await sentConsumer([], { DALAN_CONSUMER: 'steward' })).consumer, 'steward', 'a script names its consumer once in the environment');
    const bad = await run(submitArgs('--consumer', 'nobody-i-know'), fresh('real'), { DALAN_HOME: home });
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, /invalid --consumer/);
  } finally { await b.close(); }
});

test('reads send the names they speak as', async () => {
  const home = fresh('reads'), b = await standIn(home);
  try {
    const id = `req_${randomUUID()}`, file = path.join(fresh('jobfile'), 'job.json');
    fs.writeFileSync(file, JSON.stringify(job(id)));
    assert.equal((await run(['submit', '--file', file, '--worker', 'local', '--execution', 'none', '--consumer', 'owner-digest'], fresh('real'), { DALAN_HOME: home })).code, 0);
    const got = await run(['get', id, '--json', '--consumer', 'owner-digest'], fresh('real'), { DALAN_HOME: home, CLAUDE_CODE_SESSION_ID: 'sess-r-1' });
    assert.equal(got.code, 0, got.stderr);
    const url = new URL('http://x' + b.reads.at(-1).url);
    assert.deepEqual(url.searchParams.get('reader').split(','), ['owner-digest', 'session:claude:sess-r-1']);
    await run(['wait', id, '--timeout', '1', '--json'], fresh('real'), { DALAN_HOME: home, CLAUDE_CODE_SESSION_ID: 'sess-r-1' });
    assert.equal(new URL('http://x' + b.reads.find(r => r.url.startsWith('/wait')).url).searchParams.get('reader'), 'session:claude:sess-r-1');
  } finally { await b.close(); }
});

test('a repeat keeps its reader: sent from a session, repeated by hand', async () => {
  const home = fresh('keeps'), b = await standIn(home);
  try {
    const id = `req_${randomUUID()}`, file = path.join(fresh('keeps-file'), 'job.json');
    fs.writeFileSync(file, JSON.stringify(job(id)));
    const send = extra => run(['submit', '--file', file, '--worker', 'local', '--execution', 'none'], fresh('real'), { DALAN_HOME: home, ...extra });
    assert.equal((await send({ CLAUDE_CODE_SESSION_ID: 'sess-keeps-1' })).code, 0);
    assert.equal((await send({})).code, 0);
    assert.deepEqual(b.seen.map(row => row.sent.consumer), ['session:claude:sess-keeps-1', undefined], 'the repeat names nobody, so the admitted reader stays');
  } finally { await b.close(); }
});

// A checkout of you/shop with an uncommitted change, and a `gh` that knows its default branch.
function dirtyCheckout(name) {
  const root = fresh(name), shop = path.join(root, 'shop'), tools = path.join(root, 'tools');
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: shop, encoding: 'utf8' }).status, 0, args.join(' '));
  fs.mkdirSync(shop); fs.mkdirSync(tools);
  git('init', '-q', '-b', 'main'); git('remote', 'add', 'origin', 'https://github.com/you/shop.git');
  fs.writeFileSync(path.join(shop, 'a.js'), 'one\n'); git('add', '-A'); git('commit', '-qm', 'one');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD'); git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  fs.writeFileSync(path.join(shop, 'a.js'), 'two\n');
  fs.writeFileSync(path.join(tools, 'gh'), `#!/bin/sh\necho ${'c'.repeat(40)}\n`, { mode: 0o755 });
  return { shop, env: { PATH: `${tools}${path.delimiter}${process.env.PATH}`, DALAN_TEST_NO_GITHUB: '' } };
}

test('a terminal send of a job file says what to set in the file, and a repeat of an admitted job is not stopped by the folder', async () => {
  const home = fresh('folder'), b = await standIn(home), { shop, env } = dirtyCheckout('folder-shop');
  await run(['worker', 'allow', 'local', 'you/shop'], fresh('real'), { DALAN_HOME: home });
  try {
    const id = `req_${randomUUID()}`, file = path.join(fresh('folder-file'), 'job.json');
    const withRepo = input => fs.writeFileSync(file, JSON.stringify({ ...job(id), inputs: [input] }));
    const send = () => run(['submit', '--file', file, '--worker', 'local', '--execution', 'none'], fresh('real'), { DALAN_HOME: home, ...env }, shop);
    withRepo({ github_repo: 'you/shop' });
    const stopped = await send();
    assert.notEqual(stopped.code, 0);
    assert.match(stopped.stderr, /"base_sha": "main"/);
    assert.match(stopped.stderr, /Set one of these in the job file/);
    assert.doesNotMatch(stopped.stderr, /Ask your user|base "main"/);
    assert.equal(b.seen.length, 0);
    withRepo({ github_repo: 'you/shop', base_sha: 'c'.repeat(40) });
    const clean = await send();
    assert.equal(clean.code, 0, clean.stderr);
    // The same job again, as it was first written: the bridge has it, so the folder is not asked.
    withRepo({ github_repo: 'you/shop' });
    const again = await send();
    assert.equal(again.code, 0, again.stderr);
    assert.equal(b.seen.length, 2);
  } finally { await b.close(); }
});

test('a tool send that names an admitted job is not stopped by the folder; one without an ID is told that an earlier send may exist', async () => {
  const home = fresh('folder-tool'), b = await standIn(home), { shop, env } = dirtyCheckout('folder-tool-shop');
  await run(['worker', 'allow', 'local', 'you/shop'], fresh('real'), { DALAN_HOME: home });
  const tool = args => new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(repo, 'bin/dalan.mjs'), 'mcp'], { cwd: shop, env: scrub(fresh('real'), { DALAN_HOME: home, ...env }), stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', chunk => {
      out += chunk;
      const reply = out.split('\n').slice(0, -1).map(line => JSON.parse(line)).find(frame => frame.id === 2);
      if (reply) { child.stdin.end(); resolve(reply.result.content[0].text); }
    });
    for (const frame of [{ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } },
      { method: 'notifications/initialized' }, { id: 2, method: 'tools/call', params: { name: 'dalan_submit', arguments: args } }]) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  });
  try {
    const request_id = `req_${randomUUID()}`, ask = { repo: 'you/shop', brief: 'Read a.js', worker: 'local', execution: 'none' };
    assert.match(await tool(ask), /Not sent\..*If you sent this job before, it may exist already: look with dalan_jobs\./s);
    const admitted = await tool({ ...ask, base: 'c'.repeat(40), assignment: { request_id } });
    assert.equal(b.seen.length, 1, admitted);
    const again = await tool({ ...ask, assignment: { request_id } });
    assert.doesNotMatch(again, /Not sent/);
    assert.equal(b.seen.length, 2);
  } finally { await b.close(); }
});

// A checkout with work of its own on a pushed branch, and each way to send from it.
async function sender(name) {
  const home = fresh(name), b = await standIn(home), { shop, env } = dirtyCheckout(`${name}-shop`);
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: shop, encoding: 'utf8' }).status, 0, args.join(' '));
  git('checkout', '-qb', 'fix'); git('commit', '-qm', 'two', '--allow-empty'); git('update-ref', 'refs/remotes/origin/fix', 'HEAD');
  await run(['worker', 'allow', 'local', 'you/shop'], fresh('real'), { DALAN_HOME: home });
  const own = { DALAN_HOME: home, ...env }, ends = ['--worker', 'local', '--execution', 'none'];
  const cli = async args => { const done = await run(['submit', ...args, ...ends], fresh('real'), own, shop); return { ok: done.code === 0, text: done.stderr }; };
  const jobFile = input => { const file = path.join(fresh('follow-file'), 'job.json'); fs.writeFileSync(file, JSON.stringify({ ...job(), inputs: [input] })); return cli(['--file', file]); };
  const mcp = (method, params) => new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(repo, 'bin/dalan.mjs'), 'mcp'], { cwd: shop, env: scrub(fresh('real'), own), stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', chunk => {
      out += chunk;
      const reply = out.split('\n').slice(0, -1).map(line => JSON.parse(line)).find(frame => frame.id === 2);
      if (reply) { child.stdin.end(); resolve(reply.result); }
    });
    for (const frame of [{ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } },
      { method: 'notifications/initialized' }, { id: 2, method, params }]) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  });
  const tool = async args => { const reply = await mcp('tools/call', { name: 'dalan_submit', arguments: { brief: 'Read a.js', worker: 'local', execution: 'none', ...args } }); return { ok: !reply.isError, text: reply.content[0].text }; };
  return { b, shop, cli, jobFile, mcp, tool };
}

// Each way a job can be sent: the refusal's own words are followed to the letter, and the next send has to be accepted.
test('every choice a refusal offers is accepted, however the job is sent', async () => {
  const { b, cli, jobFile, tool } = await sender('follow');
  const entry = (send, first) => ({ first, send, put: (input, key, value) => ({ ...input, [key]: value }) });
  const FORMS = {
    'tool with repo': { first: { repo: 'you/shop' }, send: tool, put: (args, key, value) => ({ ...args, [key]: value }) },
    'tool with assignment.inputs': { first: { github_repo: 'you/shop' }, send: input => tool({ assignment: { inputs: [input] } }), put: (input, key, value) => ({ ...input, [key]: value }) },
    'job file': entry(jobFile, { github_repo: 'you/shop' }),
    'job file, older form': entry(jobFile, { kind: 'repo', repo: 'you/shop' }),
    'terminal flags': { first: ['--brief', 'Read a.js', '--repo', 'you/shop'], send: cli, put: (args, key, value) => [...args, `--${key}`, value] },
  };
  const CHOSEN = /(?:^|\\n|\n)  (?:--(base) (\S+)|(base) \\?"([^"\\]+)\\?"|\\?"(base_sha|ref)\\?": \\?"([^"\\]+)\\?")/g;
  try {
    for (const [name, { first, send, put }] of Object.entries(FORMS)) {
      const refused = await send(first);
      assert.equal(refused.ok, false, `${name}: ${refused.text}`);
      const choices = [...refused.text.matchAll(CHOSEN)].map(([, ...m]) => m.filter(x => x !== undefined));
      assert.deepEqual(choices.map(([, value]) => value), ['main', 'fix', 'working-tree'], `${name}: ${refused.text}`);
      for (const [key, value] of choices) {
        const before = b.seen.length, next = await send(put(first, key, value));
        assert.ok(next.ok && b.seen.length === before + 1, `${name}, "${key}" "${value}": ${next.text}`);
      }
    }
  } finally { await b.close(); }
});

test('the working tree is said to be carried only by a job that was taken', async () => {
  const { b, cli } = await sender('carried'), send = brief => cli(['--brief', brief, '--repo', 'you/shop', '--base', 'working-tree']);
  try {
    assert.match((await send('Read a.js')).text, /carries your changes/);
    const declined = await send('decline me');
    assert.equal(declined.ok, false);
    assert.doesNotMatch(declined.text, /carries your changes/);
    // The reply is lost, but the bridge says that it has the job: the files went with it, and nothing says the opposite.
    const lost = await send('lose the reply');
    assert.equal(lost.ok, false);
    assert.match(lost.text, /the job carries your changes to a\.js/);
    assert.match(lost.text, /Dalan has it/);
    assert.doesNotMatch(lost.text, /nothing was queued/);
  } finally { await b.close(); }
});

test('the tool puts the advice to look for an earlier job on its own line, and says what a filter changes', async () => {
  const { b, mcp, tool } = await sender('earlier');
  try {
    assert.match((await tool({ repo: 'you/shop' })).text, /(?:\n|\\n)If you sent this job before/);
    const { tools } = await mcp('tools/list', {});
    assert.match(tools.find(t => t.name === 'dalan_submit').inputSchema.properties.base.description, /filter/);
  } finally { await b.close(); }
});

test('an offer that names no action and one that says the stored sentence are one offer, also at recovery', async () => {
  const bridge = await bridgeUp('offer-action');
  try {
    const HANDLE = `sg_${'a'.repeat(30)}`;
    const id = `req_${randomUUID()}`, offer = submitBody(job(id, 2), { consumer: `subagent:${HANDLE}`, subagent_id: HANDLE, continuing_worker_selection: true });
    offer.command_key = `offer-${id}`;
    const said = { ...offer, action: OFFER_ACTION };
    const headers = { 'x-owner-capability': offer.owner_token };
    const recover = wire => bridge.call(`/get?id=${id}&peek=1&subagent_id=${HANDLE}&offer_fingerprint=${workOfferFingerprint(wire, offer.owner_token)}`, 'GET', undefined, headers);
    // The first answer is lost; the offer is sent once more with the sentence said out loud, and that answer is lost too.
    const subagent = headers;
    const first = await bridge.call('/submit', 'POST', offer, subagent);
    assert.equal(first.status, 200, 'FIRST ' + JSON.stringify(first.body));
    assert.equal((await bridge.call('/submit', 'POST', said, subagent)).body.duplicate, true);
    for (const wire of [offer, said]) {
      const found = await recover(wire);
      assert.equal(found.status, 200, 'RECOVER ' + (wire === said ? 'said' : 'silent') + JSON.stringify(found.body));
    }
    assert.equal((await recover({ ...offer, action: 'Something else.' })).body.code, 'work_offer_conflict');
    const key = offer.owner_token;
    assert.notEqual(workOfferFingerprint(offer, key), workOfferFingerprint({ ...offer, action: 'Something else.' }, key));
    // An offer of an earlier version that names no action keeps its fingerprint.
    const { action: _none, ...plain } = offer;
    assert.equal(workOfferFingerprint(plain, 'key'), createHmac('sha256', 'key').update('dalan:work-offer:v1\0').update(JSON.stringify(plain, (_k, value) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest('hex'));
  } finally { await bridge.stop(); }
});

test('a change that names no worker offers only workers that may take its repository', async () => {
  const bridge = await bridgeUp('unnamed-change', () => {
    const dir = path.join(fresh('unnamed-change'), '.config/dalan');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'workers.json'), JSON.stringify({ workers: Object.fromEntries([['alpha', ['you/shop']], ['beta', []]].map(([name, repos]) => [name, { repos, connections: [{ issuer: 'https://issuer.example', subject: name, client_id: name }] }])), default_execution: 'none' }), { mode: 0o600 });
  });
  try {
    const HANDLE = `sg_${'b'.repeat(30)}`;
    const refused = async repoName => {
      const id = `req_${randomUUID()}`;
      const reply = await bridge.call('/submit', 'POST', submitBody({ ...job(id), execution_scope: 'implementation', inputs: [{ github_repo: repoName, base_sha: 'c'.repeat(40) }] },
        { subagent_id: HANDLE, consumer: `subagent:${HANDLE}`, continuing_worker_selection: true, command_key: id }), { 'x-owner-capability': 'owner-x' });
      assert.equal(reply.body.code, 'no_eligible_worker', JSON.stringify(reply.body));
      return reply.body.detail;
    };
    assert.equal(await refused('you/shop'), 'this change names no worker, and the owner lets Dalan choose none for changes; configured workers: alpha');
    assert.equal(await refused('you/elsewhere'), 'this change names no worker, and no worker is allowed for you/elsewhere; configured workers: alpha, beta');
  } finally { await bridge.stop(); }
});

test('a worker that may take the repository but whose relationship ended is named as ended, not as not allowed', async () => {
  const bridge = await bridgeUp('ended-change', store => {
    store.db.prepare(`INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at,ended_at) VALUES('rel_ended','["requester"]','alpha','outbound_only','unknown','none',?,?)`).run(store.stamp(), store.stamp());
    const dir = path.join(fresh('ended-change'), '.config/dalan');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'workers.json'), JSON.stringify({ workers: Object.fromEntries([['alpha', ['you/shop']], ['beta', []]].map(([name, repos]) => [name, { repos, connections: [{ issuer: 'https://issuer.example', subject: name, client_id: name }] }])), default_execution: 'none' }), { mode: 0o600 });
  });
  try {
    const id = `req_${randomUUID()}`, HANDLE = `sg_${'c'.repeat(30)}`;
    const reply = await bridge.call('/submit', 'POST', submitBody({ ...job(id), execution_scope: 'implementation', inputs: [{ github_repo: 'you/shop', base_sha: 'c'.repeat(40) }] },
      { subagent_id: HANDLE, consumer: `subagent:${HANDLE}`, continuing_worker_selection: true, command_key: id }), { 'x-owner-capability': 'owner-x' }), { body } = reply;
    assert.equal(body.detail, 'this change names no worker, and the relationship has ended for each worker that may take it: alpha', JSON.stringify(body));
    const said = JSON.stringify(requesterErrorFields(Object.assign(new Error(body.error), { kind: 'http', http_status: reply.status, ...body, request_certainty: 'declined' }), { mutationSent: true, action: 'submit' }));
    assert.match(said, /relationship .* has ended: alpha/);
    assert.match(said, /dalan connect start --worker NAME/);
    assert.doesNotMatch(said, /worker allow|No worker is allowed/);
  } finally { await bridge.stop(); }
});

test('a worker that is not allowed and whose relationship ended is told both, and a named one to pair again', async () => {
  const bridge = await bridgeUp('ended-named', store => {
    store.db.prepare(`INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at,ended_at) VALUES('rel_ended','["requester"]','alpha','outbound_only','unknown','none',?,?)`).run(store.stamp(), store.stamp());
    const dir = path.join(fresh('ended-named'), '.config/dalan');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'workers.json'), JSON.stringify({ workers: Object.fromEntries([['alpha', ['you/shop']], ['beta', []]].map(([name, repos]) => [name, { repos, connections: [{ issuer: 'https://issuer.example', subject: name, client_id: name }] }])), default_execution: 'none' }), { mode: 0o600 });
  });
  try {
    const said = async (repoName, scope, extra = {}) => {
      const id = `req_${randomUUID()}`, HANDLE = `sg_${'d'.repeat(30)}`;
      const reply = await bridge.call('/submit', 'POST', submitBody({ ...job(id), execution_scope: scope, inputs: [{ github_repo: repoName, base_sha: 'c'.repeat(40) }] },
        { subagent_id: HANDLE, consumer: `subagent:${HANDLE}`, continuing_worker_selection: true, command_key: id, ...extra }), { 'x-owner-capability': 'owner-x' });
      return requesterErrorFields(Object.assign(new Error(reply.body.error), { kind: 'http', http_status: reply.status, ...reply.body, request_certainty: 'declined' }), { mutationSent: true, action: 'submit' });
    };
    const unnamed = await said('you/elsewhere', 'implementation');
    assert.match(unnamed.error, /No worker is allowed for you\/elsewhere.*relationship has also ended for: alpha\./);
    const named = await said('you/shop', 'read-only', { worker: 'alpha' });
    assert.equal(named.error, 'The relationship with worker "alpha" has ended: pair it again.', JSON.stringify(named));
    assert.match(JSON.stringify(named), /dalan connect start --worker alpha/);
    const both = await said('you/elsewhere', 'read-only', { worker: 'alpha' });
    assert.match(both.error, /has ended, and it is not allowed for you\/elsewhere/, JSON.stringify(both));
  } finally { await bridge.stop(); }
});

test('every internal submit path names a consumer', () => {
  const read = file => fs.readFileSync(path.join(repo, file), 'utf8');
  const has = (file, pattern, why) => assert.match(read(file), pattern, `${file}: ${why}`);
  has('bin/dot-worker.mjs', /\.\.\.\(consumer\?\{consumer\}:\{\}\)/, 'the CLI submit body carries the consumer it derived');
  has('bin/dot-worker.mjs', /exists===true\)\)\) consumer='owner-digest';/, 'the CLI names you as the reader of a new job that names nobody');
  has('src/mcp-stdio.mjs', /consumer:workConsumer\(args,handle,delivery\)/, 'continuing work offers, follow-ups and corrections');
  has('src/mcp-stdio.mjs', /flags\.push\('--consumer'/, 'dalan_submit, dalan_forecast and dalan_correct pass an explicit consumer to the CLI');
  has('bin/dot-acp-agent.mjs', /body\.consumer=continuing\?`subagent:\$\{continuing\.id\}`:'owner-digest'/, 'the editor (ACP) agent');
  has('src/a2a-requester.mjs', /consumer:`subagent:\$\{existing\.context_id\}`/, 'the A2A requester');
  has('src/try.mjs', /'--consumer', 'owner-digest', '--file'/, 'dalan try');
  has('src/try-hosted.mjs', /'--consumer', 'owner-digest', '--file'/, 'the hosted trial');
  has('src/server.mjs', /admissionConsumer\(/, 'the bridge decides the consumer of every /submit');
  has('bin/dot-worker.mjs', /\.\.\.\(action\?\{action\}:\{\}\)/, 'the CLI submit body carries the action');
  has('src/mcp-stdio.mjs', /flags\.push\('--action'/, 'dalan_submit, dalan_forecast and dalan_correct pass an action to the CLI');
  has('src/mcp-stdio.mjs', /action:args\.action/, 'continuing work offers and follow-ups pass the action');
  has('src/server.mjs', /admissionAction\(/, 'the bridge decides the action of every /submit');
  has('src/pull-queue.mjs', /options\.consumer/, 'policy work admitted from the queue');
  // A silent --deliver none must not remain in anything a person copies from.
  const silent = [];
  for (const file of ['README.md', 'docs/usage.md', 'src/cli-help.mjs', ...fs.readdirSync(path.join(repo, 'docs/cookbook')).map(f => `docs/cookbook/${f}`)]) {
    for (const [n, line] of read(file).split('\n').entries()) if (/deliver none/.test(line) && !/--consumer|consumer/.test(line) && /submit/.test(line)) silent.push(`${file}:${n + 1}`);
  }
  assert.deepEqual(silent, [], 'examples that submit with --deliver none must name their consumer');
});

// ---- the Store ----

const sha = text => createHash('sha256').update(text).digest('hex');
function makeStore(name) {
  const file = path.join(fresh(name), 'bridge.db'); let clock = Date.parse('2026-12-14T00:00:00.000Z');
  const store = new Store(file, { now: () => clock });
  const submit = (id, consumer, extra = {}) => {
    // A row with no consumer was admitted before the 0.9.84 cutover: create it under that earlier release, not with a consumer.
    const admitting = consumer === UNNAMED_LEGACY ? new Store(file, { now: () => clock, release: '0.9.83' }) : store;
    try {
      admitting.submit({ ...job(id), ...extra }, 'none', null, 'owner-x', false, null, 'normal', null, undefined, null, 'dot', null, 'none', null, null, null, null, null, null, null, null, null, null, undefined, undefined, false, undefined, null, consumer);
    } finally { if (admitting !== store) admitting.db.close(); }
    return id;
  };
  const finish = (id, { patch = false, outcome = 'completed' } = {}) => {
    store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id);
    store.db.prepare('INSERT INTO claims(request_id,claimant,claim_id,claimed_at) VALUES(?,?,?,?)').run(id, 'dot', `claim_${id}`, new Date(clock).toISOString());
    store.db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,?,?,'s','r',?,?)").run(id, `claim_${id}`, outcome, `report_${id}`, new Date(clock).toISOString());
    if (patch) store.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES(?,?,?,'patch','/x',1,?,1,?)").run(`art_${id}`, id, `claim_${id}`, sha('p' + id), new Date(clock).toISOString());
  };
  return { store, submit, finish, file, tick: ms => { clock += ms; } };
}
const reportDigest = sha(JSON.stringify({ outcome: 'completed', result: 'r', summary: 's' }));
const dump = (store, table) => JSON.stringify(store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());

test('a job stores its consumer; a row stored with none (admitted before the cutover) reads as unnamed-legacy; get shows both', () => {
  const { store, submit } = makeStore('store-name');
  submit('req_name_00000001', 'session:claude:s1');
  submit('req_name_00000002', UNNAMED_LEGACY); // stored as before the cutover (the fixture default names null ones)
  assert.equal(store.get('req_name_00000001').consumer, 'session:claude:s1');
  assert.equal(store.get('req_name_00000002').consumer, 'unnamed-legacy');
  assert.deepEqual(store.get('req_name_00000001').consumption, []);
});

test('existing jobs migrate to unnamed-legacy and are neither decided nor moved', () => {
  const { store, submit, finish, file } = makeStore('store-migrate');
  const id = submit('req_mig_000000001', 'steward'); finish(id);
  const before = dump(store, 'assignments').replace(/"(?:consumer|action)":(?:"[^"]*"|null),?/g, '').replace(/,(?=[}\]])/g, '');
  const decisionsBefore = dump(store, 'decisions');
  store.db.exec('DROP TABLE consumption_receipts; DROP INDEX IF EXISTS assignments_stranded_legacy; DROP INDEX IF EXISTS assignments_status_consumer; ALTER TABLE assignments DROP COLUMN consumer;');
  store.db.close();
  const reopened = new Store(file);
  assert.ok(reopened.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='assignments_stranded_legacy'").get(), 'the upgrade recreates the stranded-legacy index after adding the consumer column');
  const row = reopened.db.prepare('SELECT consumer,status FROM assignments WHERE request_id=?').get(id);
  assert.deepEqual({ ...row }, { consumer: 'unnamed-legacy', status: 'finished' });
  assert.equal(dump(reopened, 'decisions'), decisionsBefore, 'the migration decides nothing');
  assert.equal(dump(reopened, 'assignments').replace(/"(?:consumer|action)":(?:"[^"]*"|null),?/g, '').replace(/,(?=[}\]])/g, ''), before, 'the migration moves nothing');
  assert.equal(reopened.receiveResult(id, ['unnamed-legacy'], 'get'), null, 'a legacy job has no named consumer to receive it');
  assert.ok(reopened.db.prepare("SELECT 1 FROM sqlite_master WHERE name='consumption_receipts'").get());
});

test('only the named consumer\'s read is a receipt; replays change nothing; delivery records are untouched', () => {
  const { store, submit, finish, tick } = makeStore('store-receipt');
  const id = submit('req_rcpt_00000001', 'session:claude:s1'); finish(id);
  const watched = ['notifications', 'legacy_result_acks', 'lifecycle_events'].filter(t => store.db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(t));
  const snapshot = () => Object.fromEntries(watched.map(t => [t, dump(store, t)]));
  // Not receipts: another caller, a listing, a notice, a peek, a read with no names.
  const before = snapshot();
  assert.equal(store.receiveResult(id, ['session:claude:other'], 'get'), null);
  assert.equal(store.receiveResult(id, [], 'get'), null);
  store.ownerInbox(id); store.get(id);
  assert.equal(store.recordConsumed(id, 'get', ['steward']), true, 'the owner read still records the existing consumed event');
  assert.deepEqual(store.consumptionFor(id), [], 'a different caller\'s read is not the consumer\'s');
  assert.equal(store.latestDecision(id), null, 'and decides nothing');
  const afterOther = snapshot();
  // The consumer reads.
  tick(1000);
  store.recordConsumed(id, 'get', ['session:claude:s1']);
  const [receipt] = store.consumptionFor(id);
  assert.deepEqual({ ...receipt }, { consumer: 'session:claude:s1', at: receipt.at, result_digest: reportDigest, path: 'get' });
  // Replays: one consumption per job and consumer, the first one stays.
  tick(1000);
  store.recordConsumed(id, 'wait', ['session:claude:s1']); store.receiveResult(id, ['session:claude:s1'], 'recover');
  assert.equal(store.consumptionFor(id).length, 1);
  assert.deepEqual({ ...store.consumptionFor(id)[0] }, { ...receipt });
  // Delivery evidence is not changed or reused: the consumed lifecycle event is the old owner read marker and was there already.
  const after = snapshot();
  assert.deepEqual(after.notifications ?? null, before.notifications ?? null);
  assert.deepEqual(after.legacy_result_acks ?? null, before.legacy_result_acks ?? null);
  assert.equal(afterOther.lifecycle_events, after.lifecycle_events, 'a receipt writes no lifecycle event');
  assert.equal(store.get(id).consumption.length, 1, 'dalan get --json shows it');
  // A job still running has nothing to receive.
  const open = submit('req_rcpt_00000002', 'session:claude:s1');
  assert.equal(store.receiveResult(open, ['session:claude:s1'], 'get'), null);
});

test('a read-only result its consumer took in is accepted by policy, bound to the digest; a patch is not; a person\'s decision stands', () => {
  const { store, submit, finish } = makeStore('store-accept');
  const readOnly = submit('req_acc_000000001', 'session:claude:s1'); finish(readOnly);
  store.receiveResult(readOnly, ['session:claude:s1'], 'get');
  const decision = store.latestDecision(readOnly);
  assert.deepEqual({ decision: decision.decision, actor: decision.actor, actor_kind: decision.actor_kind, via: decision.via, result_digest: decision.result_digest },
    { decision: 'accepted', actor: 'system', actor_kind: 'policy', via: 'consumed', result_digest: reportDigest });
  store.receiveResult(readOnly, ['session:claude:s1'], 'wait');
  assert.equal(store.db.prepare('SELECT count(*) n FROM decisions WHERE request_id=?').get(readOnly).n, 1, 'one decision per receipt');

  const patch = submit('req_acc_000000002', 'session:claude:s1'); finish(patch, { patch: true });
  store.receiveResult(patch, ['session:claude:s1'], 'get');
  assert.equal(store.consumptionFor(patch).length, 1, 'the receipt is still recorded');
  assert.equal(store.latestDecision(patch), null, 'a patch is decided by apply, merge or close, not by being read');
  const build = submit('req_acc_000000003', 'session:claude:s1', { execution_scope: 'implementation' }); finish(build);
  store.receiveResult(build, ['session:claude:s1'], 'get');
  assert.equal(store.latestDecision(build), null, 'an implementation job is not decided by receipt either');

  const decided = submit('req_acc_000000004', 'steward'); finish(decided);
  store.decide(decided, 'not_useful', { note: 'a person said no' });
  store.receiveResult(decided, ['steward'], 'steward-pass');
  assert.equal(store.latestDecision(decided).decision, 'not_useful', 'an existing decision is never overwritten');
  assert.equal(store.db.prepare('SELECT count(*) n FROM decisions WHERE request_id=?').get(decided).n, 1);
});

test('reading a blocked or failed result, or a replaced one, records the receipt but accepts nothing', () => {
  const { store, submit, finish } = makeStore('store-accept-not');
  for (const outcome of ['blocked', 'failed']) {
    const id = submit(`req_acc_${outcome}_0001`, 'session:claude:s1'); finish(id, { outcome });
    store.receiveResult(id, ['session:claude:s1'], 'get');
    assert.equal(store.consumptionFor(id).length, 1, `${outcome}: the receipt is recorded`);
    assert.equal(store.latestDecision(id), null, `${outcome}: read to learn why, not accepted`);
  }
  const old = submit('req_acc_revised_001', 'session:claude:s1'); finish(old);
  store.newerRevision = id => id === old ? 'req_acc_revised_002' : null;
  store.receiveResult(old, ['session:claude:s1'], 'get');
  assert.equal(store.consumptionFor(old).length, 1);
  assert.equal(store.latestDecision(old), null, 'a revised result is stale, so reading it accepts nothing');
});

test('marking a result read in the inbox is not a receipt and decides nothing', () => {
  const { store, submit, finish } = makeStore('store-mark-read');
  const id = submit('req_mark_00000001', 'session:claude:s1'); finish(id);
  store.markInboxRead(id, 'inbox-mark-read', ['session:claude:s1']);
  assert.deepEqual(store.consumptionFor(id), []);
  assert.equal(store.latestDecision(id), null);
});

test('a policy decision keeps the actor kind it was sent with', () => {
  const { store, submit, finish } = makeStore('store-steward');
  const id = submit('req_stew_000000001', 'steward'); finish(id);
  assert.equal(store.decide(id, 'applied', { via: 'cli', actor_kind: 'policy' }).actor_kind, 'policy');
});

// ---- the bridge ----

async function bridgeUp(name, prepare) {
  const home = fresh(name);
  const env = { ...scrub(home), DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_T3_DRY_RUN: '1', DALAN_HOST_CHECKS: '0' };
  const socket = path.join(home, '.local/share/dalan/admin.sock');
  if (prepare) {
    fs.mkdirSync(path.join(home, '.local/share/dalan'), { recursive: true, mode: 0o700 });
    const prepared = new Store(path.join(home, '.local/share/dalan/bridge.db'));
    prepare(prepared); prepared.db.close();
  }
  const service = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '';
  await new Promise((resolve, reject) => {
    service.stdout.on('data', b => { output += b; if (output.includes('admin socket')) resolve(); });
    service.stderr.on('data', b => { errors += b; });
    service.on('exit', () => reject(new Error(`server exited early: ${errors}`)));
  });
  const call = (route, method = 'GET', payload, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socket, path: route, method, headers: { 'content-type': 'application/json', ...headers } }, res => {
      let text = ''; res.on('data', b => { text += b; }); res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject); req.end(payload === undefined ? undefined : JSON.stringify(payload));
  });
  const stop = () => new Promise(resolve => { service.once('exit', resolve); service.kill('SIGTERM'); setTimeout(() => service.kill('SIGKILL'), 3000).unref(); });
  return { home, call, stop, db: () => new Store(path.join(home, '.local/share/dalan/bridge.db')) };
}
const submitBody = (assignment, extra = {}) => ({ assignment, owner_token: 'owner-x', delivery: 'none', execution: 'none', ...extra });

test('the bridge refuses a current-version submit with no consumer, and an older one from the cutover release; the fix says to update the plugin', async () => {
  const bridge = await bridgeUp('http-admit');
  try {
    const count = async () => { const s = bridge.db(); try { return s.db.prepare('SELECT count(*) n FROM assignments').get().n; } finally { s.db.close(); } };
    const refused = await bridge.call('/submit', 'POST', submitBody(job(undefined, 2)));
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'consumer_required');
    assert.match(refused.body.fix.join(' '), /owner-digest/);
    assert.match(refused.body.fix.join(' '), /update the Dalan plugin/);
    assert.equal(refused.body.request_certainty, 'declined');
    assert.equal(await count(), 0, 'a refusal creates no job');
    const preview = await bridge.call('/submit-preview', 'POST', submitBody(job(undefined, 2)));
    assert.equal(preview.body.code ?? preview.body.reasons?.[0]?.code ?? JSON.stringify(preview.body), 'consumer_required');
    const held = await bridge.call('/submit', 'POST', submitBody(job(undefined, 2), { after: { prior_id: 'req_unknown_prior', prior_token: 'x' } }));
    assert.equal(held.body.code, 'consumer_required', 'a held chain job is refused now, not when its predecessor ends');
    assert.equal(await count(), 0);

    const named = job(undefined, 2);
    const ok = await bridge.call('/submit', 'POST', submitBody(named, { consumer: 'session:claude:s1', caller_waiting: true, action: 'read and answer the owner\'s question' }));
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    // The running release decides the older contract: admitted as unnamed-legacy before the cutover, refused from it.
    const closed = w1LegacyAdmissionClosed(DALAN_VERSION);
    const legacy = job(undefined, 1);
    const old = await bridge.call('/submit', 'POST', submitBody(legacy));
    if (closed) {
      assert.equal(old.status, 400, 'an older client that names no consumer is refused from the cutover');
      assert.equal(old.body.code, 'consumer_required');
      assert.match(old.body.fix.join(' '), /update the Dalan plugin/);
    } else assert.equal(old.status, 200, `before the cutover (${DALAN_VERSION} < ${W1_LEGACY_ADMISSION_CUTOVER_RELEASE}) an older client is still admitted: ${JSON.stringify(old.body)}`);
    const legacyNamed = job(undefined, 1);
    const oldNamed = await bridge.call('/submit', 'POST', submitBody(legacyNamed, { consumer: 'owner-digest' }));
    assert.equal(oldNamed.status, 200, 'contract version 1 is still accepted when it names a consumer');
    const bad = await bridge.call('/submit', 'POST', submitBody(job(undefined, 2), { consumer: 'fix_pipeline' }));
    assert.equal(bad.status, 400);
    assert.equal(await count(), closed ? 2 : 3);
    const stored = bridge.db();
    try {
      assert.equal(stored.get(named.request_id).consumer, 'session:claude:s1');
      assert.equal(stored.get(legacyNamed.request_id).consumer, 'owner-digest');
      if (!closed) assert.equal(stored.get(legacy.request_id).consumer, UNNAMED_LEGACY);
      assert.equal(stored.db.prepare("SELECT count(*) n FROM assignments WHERE consumer='unnamed-legacy'").get().n, closed ? 0 : 1);
    } finally { stored.db.close(); }
  } finally { await bridge.stop(); }
});

test('an older client with no consumer is admitted before the W1 cutover release and refused at and after it', () => {
  assert.equal(W1_LEGACY_ADMISSION_CUTOVER_RELEASE, '0.9.84', 'the cutover follows the flip (v3 lines 59 and 62)');
  const at = release => (sent, version) => admissionConsumer(sent, version, !w1LegacyAdmissionClosed(release));
  const refused = fn => assert.throws(fn, error => error.code === 'consumer_required' && /update the Dalan plugin/.test(error.fix[0]));
  for (const release of ['0.9.80', '0.9.81', '0.9.82', '0.9.83']) {
    assert.equal(at(release)(undefined, 1), UNNAMED_LEGACY, `${release} keeps contract version 1 admitted`);
    refused(() => at(release)(undefined, 2));
  }
  for (const release of ['0.9.84', '0.9.85', '0.10.0', '1.0.0']) {
    refused(() => at(release)(undefined, 1));
    refused(() => at(release)(undefined, 2));
  }
  for (const release of ['0.9.83', '0.9.84'])
    for (const version of [1, 2]) assert.equal(at(release)('owner-digest', version), 'owner-digest', 'a named consumer is admitted on both sides');
  refused(() => admissionConsumer(undefined, 1));
});

test('a retry keeps its admitted consumer: an exact or consumer-less retry returns the receipt, a different consumer is refused', async () => {
  const bridge = await bridgeUp('http-consumer-retry');
  try {
    const sent = { consumer: 'session:claude:s1', caller_waiting: true, action: 'merge the fix' };
    const direct = job(undefined, 2);
    const first = await bridge.call('/submit', 'POST', submitBody(direct, sent));
    assert.equal(first.status, 200, 'FIRST ' + JSON.stringify(first.body));
    const exact = await bridge.call('/submit', 'POST', submitBody(direct, sent));
    assert.equal(exact.status, 200, JSON.stringify(exact.body));
    assert.equal(exact.body.duplicate, true, 'an exact retry returns the original receipt');
    const omitted = await bridge.call('/submit', 'POST', submitBody(direct, { action: sent.action, caller_waiting: true }));
    assert.equal(omitted.status, 200, JSON.stringify(omitted.body));
    assert.equal(omitted.body.duplicate, true, 'a retry that omits the consumer keeps the admitted one');
    const changed = await bridge.call('/submit', 'POST', submitBody(direct, { ...sent, consumer: 'owner-digest' }));
    assert.equal(changed.status, 400, JSON.stringify(changed.body));
    assert.equal(changed.body.code, 'consumer_changed', JSON.stringify(changed.body));
    const stored = bridge.db();
    try { assert.equal(stored.get(direct.request_id).consumer, 'session:claude:s1', 'no retry rewrites the admitted consumer'); }
    finally { stored.db.close(); }

    // Policy work follows the same retry rules.
    const policyJob = { ...job(undefined, 2), valid_until: new Date(Date.now() + 3_600_000).toISOString() };
    const routed = extra => bridge.call('/submit', 'POST', submitBody(policyJob, { execution: 'worker', routing: { version: 1, allowed_workers: ['dot'], fan_out: 1 }, ...extra }));
    const policySent = { consumer: 'owner-digest', action: sent.action };
    assert.equal((await routed(policySent)).status, 200);
    assert.equal((await routed(policySent)).status, 200, 'an exact policy retry is accepted');
    const policyOmitted = await routed({ action: sent.action });
    assert.equal(policyOmitted.status, 200, JSON.stringify(policyOmitted.body));
    const policyChanged = await routed({ ...policySent, consumer: 'steward' });
    assert.equal(policyChanged.status, 400, JSON.stringify(policyChanged.body));
    assert.equal(policyChanged.body.code, 'consumer_changed', JSON.stringify(policyChanged.body));
  } finally { await bridge.stop(); }
});

test('each read path records the receipt for the named consumer only, and a listing records none', async () => {
  const ids = {};
  const bridge = await bridgeUp('http-reads', store => {
    const t = new Date().toISOString();
    for (const name of ['get', 'wait', 'inbox', 'recover', 'steward', 'peek', 'other', 'listing']) {
      const id = ids[name] = `req_http_${name}_0001`;
      store.submit(job(id), 'none', null, 'owner-x', false, null, 'normal', null, undefined, null, 'dot', null, 'none', null, null, null, null, null, null, null, null, null, null, undefined, undefined, false, undefined, null, name === 'steward' ? 'steward' : 'session:claude:s1');
      store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id);
      store.db.prepare('INSERT INTO claims(request_id,claimant,claim_id,claimed_at) VALUES(?,?,?,?)').run(id, 'dot', `claim_${name}`, t);
      store.db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,?,'completed','s','r',?,?)").run(id, `claim_${name}`, `report_${name}`, t);
    }
  });
  const owner = { 'x-owner-capability': 'owner-x' };
  const receipts = () => { const s = bridge.db(); try { return s.db.prepare('SELECT request_id,consumer,path FROM consumption_receipts ORDER BY request_id').all().map(r => ({ ...r })); } finally { s.db.close(); } };
  try {
    const me = encodeURIComponent('session:claude:s1');
    // The session's own reads.
    assert.equal((await bridge.call(`/get?id=${ids.get}&reader=${me}`, 'GET', undefined, owner)).status, 200);
    const read = await bridge.call(`/get?id=${ids.get}&reader=${me}`, 'GET', undefined, owner);
    assert.equal(read.body.consumption.length, 1, 'dalan get --json shows the receipt');
    assert.equal(read.body.decision.actor_kind, 'policy');
    assert.equal((await bridge.call(`/wait?id=${ids.wait}&timeout=1&reader=${me}`, 'GET', undefined, owner)).status, 200);
    assert.equal((await bridge.call('/owner-mark-read', 'POST', { items: [{ id: ids.inbox, capability: 'owner-x' }], reader: 'session:claude:s1' })).status, 200);
    assert.equal((await bridge.call(`/get?id=${ids.recover}&peek=1&receive=recover&reader=${me}`, 'GET', undefined, owner)).status, 200);
    assert.equal((await bridge.call(`/get?id=${ids.steward}&peek=1&receive=steward-pass&reader=steward`, 'GET', undefined, owner)).status, 200);
    // Not receipts: marking read (it fetches no result), a peek that is only a status read, another caller, a listing.
    await bridge.call(`/get?id=${ids.peek}&peek=1&reader=${me}`, 'GET', undefined, owner);
    await bridge.call(`/get?id=${ids.other}&reader=${encodeURIComponent('session:claude:someone-else')}`, 'GET', undefined, owner);
    await bridge.call(`/get?id=${ids.other}&peek=1&receive=recover&reader=${encodeURIComponent('steward')}`, 'GET', undefined, owner);
    await bridge.call('/owner-states', 'POST', { items: [{ id: ids.listing, capability: 'owner-x' }], reader: 'session:claude:s1' });
    assert.deepEqual(receipts(), [
      { request_id: ids.get, consumer: 'session:claude:s1', path: 'get' },
      { request_id: ids.recover, consumer: 'session:claude:s1', path: 'recover' },
      { request_id: ids.steward, consumer: 'steward', path: 'steward-pass' },
      { request_id: ids.wait, consumer: 'session:claude:s1', path: 'wait' },
    ].sort((a, b) => a.request_id < b.request_id ? -1 : 1));
    const s = bridge.db();
    try { for (const name of ['peek', 'other', 'listing']) assert.equal(s.latestDecision(ids[name]), null, `${name}: nothing decided`); }
    finally { s.db.close(); }
  } finally { await bridge.stop(); }
});

// ---- naming without a route; the waiting notice; status ----

test('a consumer names itself from the environment ahead of the session, and naming one sets no delivery route', async () => {
  const home = fresh('env-order'), b = await standIn(home);
  try {
    const sent = async extra => {
      const before = b.seen.length;
      const out = await run(submitArgs(), fresh('real'), { DALAN_HOME: home, ...extra });
      assert.equal(out.code, 0, out.stderr);
      return b.seen[before].sent;
    };
    const both = await sent({ DALAN_CONSUMER: 't3:thread-1234567890', CLAUDE_CODE_SESSION_ID: 'sess-abc-1' });
    assert.equal(both.consumer, 't3:thread-1234567890', 'DALAN_CONSUMER comes before the session id');
    assert.equal(both.delivery, 'none', 'a t3 consumer with no --deliver keeps delivery none');
    assert.equal((await sent({ CLAUDE_CODE_SESSION_ID: 'sess-abc-1' })).consumer, 'session:claude:sess-abc-1');
    const explicit = await run(submitArgs('--consumer', 'owner-digest'), fresh('real'), { DALAN_HOME: home, DALAN_CONSUMER: 't3:thread-1234567890' });
    assert.equal(explicit.code, 0, explicit.stderr);
    assert.equal(b.seen.at(-1).sent.consumer, 'owner-digest', '--consumer comes before DALAN_CONSUMER');
  } finally { await b.close(); }
});

test('no receipt for a submit, a listing, a notice, a wake, another session, or a peek', () => {
  const { store, submit, finish } = makeStore('no-receipt');
  const me = 'session:claude:mine', id = submit('req_nor_000000001', me);
  finish(id);
  const none = (why) => assert.deepEqual(store.consumptionFor(id), [], why);
  none('a submit');
  store.ownerInbox(id); store.get(id); store.db.prepare('SELECT * FROM assignments').all();
  none('a listing or a peek (get without a receive path)');
  store.db.prepare("INSERT INTO notifications(id,kind,request_id,body,created_at) VALUES('n_session_start','t3',?,NULL,?)").run(id, new Date().toISOString());
  none('a notice');
  store.lifecycle(id, 'delivery_sent', 'bridge', 'resume:claude:mine');
  none('a wake');
  store.recordConsumed(id, 'get', ['session:claude:other']); store.receiveResult(id, ['session:claude:other'], 'get');
  none('a read from another session');
  store.receiveResult(id, [me], 'get');
  assert.equal(store.consumptionFor(id).length, 1, 'only the real read by the consumer records');
});

test('a consumed result settles its waiting notice; a one-time migration settles old ones; unread results keep theirs', () => {
  const { store, submit, finish, file } = makeStore('settle-notice');
  const waiting = (id, n) => store.db.prepare("INSERT INTO notifications(id,kind,request_id,body,created_at) VALUES(?,'wait',?,NULL,?)").run(n, id, new Date().toISOString());
  const state = n => ({ ...store.db.prepare('SELECT state,terminal_reason,last_error FROM notifications WHERE id=?').get(n) });
  const read = submit('req_set_000000001', 'owner-digest'), unread = submit('req_set_000000002', 'owner-digest'), old = submit('req_set_000000003', 'owner-digest');
  for (const [id, n] of [[read, 'n1'], [unread, 'n2'], [old, 'n3']]) { finish(id); waiting(id, n); }
  store.recordConsumed(read, 'get', ['owner-digest']);
  assert.deepEqual(state('n1'), { state: 'delivered', terminal_reason: 'result consumed', last_error: '' }, 'consumption settles it in the same step');
  assert.equal(state('n2').state, 'pending', 'an unread result still owes its notice');
  // A read by someone other than the named consumer writes the owner-read event but leaves the notice owed.
  store.recordConsumed(unread, 'get', ['session:claude:someone-else']);
  assert.equal(state('n2').state, 'pending', 'a read by another caller does not settle the consumer notice');
  // A notice left pending by an earlier version: the database predates consumers, the job was read once, the notice is still
  // pending. A fourth job was never read. The backfill runs on the open that adds the consumer column, and only then.
  const never = submit('req_set_000000004', 'owner-digest'); finish(never); waiting(never, 'n4');
  store.consumeOnce(old, 'get'); store.db.prepare("UPDATE notifications SET state='pending',terminal_reason=NULL WHERE id='n3'").run();
  store.db.exec('DROP TABLE consumption_receipts; DROP INDEX IF EXISTS assignments_stranded_legacy; DROP INDEX IF EXISTS assignments_status_consumer; ALTER TABLE assignments DROP COLUMN consumer;');
  store.db.close();
  const reopened = new Store(file);
  assert.ok(reopened.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='assignments_stranded_legacy'").get(), 'the upgrade recreates the stranded-legacy index after adding the consumer column');
  assert.deepEqual({ ...reopened.db.prepare('SELECT state,terminal_reason FROM notifications WHERE id=?').get('n3') }, { state: 'delivered', terminal_reason: 'result consumed' });
  assert.equal(reopened.db.prepare("SELECT state FROM notifications WHERE id='n4'").get().state, 'pending', 'the migration leaves unread results alone');
  // Later opens do not run the backfill again.
  reopened.consumeOnce(never, 'get'); reopened.db.prepare("UPDATE assignments SET consumer='owner-digest' WHERE request_id=?").run(never);
  reopened.db.prepare("UPDATE assignments SET consumer='unnamed-legacy' WHERE request_id=?").run(never);
  reopened.db.prepare("UPDATE notifications SET state='pending',terminal_reason=NULL,terminal_at=NULL WHERE id='n4'").run();
  reopened.db.close();
  const rerun = new Store(file);
  assert.equal(rerun.db.prepare("SELECT state FROM notifications WHERE id='n4'").get().state, 'pending', 'the backfill does not run on every open');
});

test('status counts finished results with no receipt, per consumer kind, with the oldest age', () => {
  const { store, submit, finish, tick } = makeStore('status-unreceipted');
  const a = submit('req_st_0000000001', 'session:claude:s1'); finish(a);
  tick(60_000);
  const b = submit('req_st_0000000002', 'session:codex:s2'); finish(b);
  const c = submit('req_st_0000000003', 't3:thread-1234567890'); finish(c);
  const d = submit('req_st_0000000004', 'steward'); finish(d);
  const e = submit('req_st_0000000005', UNNAMED_LEGACY); finish(e);
  const f = submit('req_st_0000000006', 'owner-digest'); finish(f);
  store.receiveResult(f, ['owner-digest'], 'get');
  submit('req_st_0000000007', 'steward');
  const now = Date.parse('2026-12-14T00:00:00.000Z') + 120_000;
  const got = store.unreceiptedResults(now);
  assert.deepEqual(got, { session: { count: 2, oldest_age_seconds: 120 }, t3: { count: 1, oldest_age_seconds: 60 }, steward: { count: 1, oldest_age_seconds: 60 }, 'unnamed-legacy': { count: 1, oldest_age_seconds: 60 } });
});

test('status also counts unread results per named reader, most first, and the rest past the limit as one total', () => {
  const { store, submit, finish, tick } = makeStore('status-by-reader');
  finish(submit('req_br_0000000001', 'owner-digest'));
  tick(60_000);
  for (const id of ['req_br_0000000002', 'req_br_0000000003', 'req_br_0000000004']) finish(submit(id, 'steward'));
  finish(submit('req_br_0000000005', 'owner-digest'));
  finish(submit('req_br_0000000006', 't3:thread-1234567890'));
  finish(submit('req_br_0000000007', 'session:claude:s1'));
  const read = submit('req_br_0000000008', 'session:claude:s1'); finish(read);
  store.receiveResult(read, ['session:claude:s1'], 'get');
  submit('req_br_0000000009', 'owner-digest');   // queued, not finished: not counted
  const now = Date.parse('2026-12-14T00:00:00.000Z') + 120_000;
  assert.deepEqual(unreceiptedByReader(store.db, now, 2), {
    readers: [{ consumer: 'steward', kind: 'steward', count: 3, oldest_age_seconds: 60 }, { consumer: 'owner-digest', kind: 'owner-digest', count: 2, oldest_age_seconds: 120 }],
    other: { readers: 2, count: 2 } });
  const all = store.unreceiptedByReader(now);
  assert.equal(UNREAD_BY_READER_LIMIT, 10);
  assert.deepEqual(all.readers.map(r => [r.consumer, r.count]), [['steward', 3], ['owner-digest', 2], ['session:claude:s1', 1], ['t3:thread-1234567890', 1]]);
  assert.deepEqual(all.other, { readers: 0, count: 0 });
  // The per-kind counts are unchanged by the per-reader view.
  assert.deepEqual(store.unreceiptedResults(now), { 'owner-digest': { count: 2, oldest_age_seconds: 120 }, steward: { count: 3, oldest_age_seconds: 60 }, t3: { count: 1, oldest_age_seconds: 60 }, session: { count: 1, oldest_age_seconds: 60 } });
  const text = formatStatusSummary({ unconsumed_by_reader: unreceiptedByReader(store.db, now, 2) }, { home: '/h' });
  assert.match(text, /^Unread results by reader: steward 3 \(oldest 1m\), owner-digest 2 \(oldest 2m\), 2 more readers 2$/m);
  assert.equal(unreadByReaderLine({ readers: [], other: { readers: 0, count: 0 } }), null);
  assert.doesNotMatch(formatStatusSummary({}, { home: '/h' }), /Unread results by reader/);
  // A cached count says when it was taken, so a read made within the minute is not mistaken for a stale number.
  const counted = formatStatusSummary({ unconsumed_by_reader: unreceiptedByReader(store.db, now, 2), unconsumed_results_computed_at: '2026-12-15T03:04:05.000Z',
    use_states: { window_days: 30, finished: 1, stale: 0, unread: 1, fetched: 0, verified: 0, landed: 0, used: 0, used_revision_unknown: 0, computed_at: '2026-12-15T03:04:06.000Z' } }, { home: '/h' });
  assert.match(counted, /^Unread results by reader: .*2 more readers 2 \(counted 03:04:05 UTC\)$/m);
  assert.match(counted, /^Finished jobs, last 30 days \(1\): .* 0 used \(counted 03:04:06 UTC\)$/m);
  // /status takes both views from one scan; they match the separate calls.
  assert.deepEqual(store.unreadStatus(now), { unconsumed_results: store.unreceiptedResults(now), unconsumed_by_reader: all });
  assert.throws(() => unreceiptedByReader(store.db, now, -1), TypeError);
});

test('readers with equal counts sort by the older result, then by name; past ten readers the rest are one total; none gives an empty view', () => {
  const { store, submit, finish, tick } = makeStore('status-by-reader-order');
  const now = Date.parse('2026-12-14T00:00:00.000Z') + 600_000;
  assert.deepEqual(store.unreceiptedByReader(now), { readers: [], other: { readers: 0, count: 0 } });
  finish(submit('req_bo_0000000001', 'steward'));               // oldest of the equal-count readers
  tick(60_000);
  finish(submit('req_bo_0000000002', 'owner-digest'));
  finish(submit('req_bo_0000000003', 'session:claude:b'));
  finish(submit('req_bo_0000000004', 'session:claude:a'));
  for (let i = 0; i < 9; i++) finish(submit(`req_bo_00000001${i}`, `subagent:h${i}`));
  const view = store.unreceiptedByReader(now);
  assert.deepEqual(view.readers.slice(0, 4).map(r => r.consumer), ['steward', 'owner-digest', 'session:claude:a', 'session:claude:b']);
  assert.equal(view.readers.length, UNREAD_BY_READER_LIMIT);
  assert.deepEqual(view.other, { readers: 3, count: 3 });
  assert.match(unreadByReaderLine(view), /, 3 more readers 3$/);
});

test('the bridge status carries the unread counts per reader', async () => {
  const bridge = await bridgeUp('http-status-by-reader');
  try {
    const status = await bridge.call('/status');
    assert.equal(status.status, 200);
    assert.deepEqual(status.body.unconsumed_by_reader, { readers: [], other: { readers: 0, count: 0 } });
    assert.deepEqual(status.body.unconsumed_results, {});
    // Served from the status cache, which says when it counted (the route uses statusUnreadStatus, not the exact read).
    assert.ok(!Number.isNaN(Date.parse(status.body.unconsumed_results_computed_at)));
    assert.ok(!Number.isNaN(Date.parse(status.body.use_states.computed_at)));
  } finally { await bridge.stop(); }
});

test('the bridge refuses a version 2 job with no action, stores a given one, and keeps version 1 without one', async () => {
  const bridge = await bridgeUp('http-action');
  try {
    const count = async () => { const s = bridge.db(); try { return s.db.prepare('SELECT count(*) n FROM assignments').get().n; } finally { s.db.close(); } };
    const named = { consumer: 'owner-digest' };
    const none = await bridge.call('/submit', 'POST', submitBody(job(undefined, 2), named));
    assert.equal(none.status, 400, JSON.stringify(none.body));
    assert.equal(none.body.code, ACTION_REQUIRED);
    assert.match(none.body.fix.join(' '), /--action TEXT/);
    assert.equal(none.body.request_certainty, 'declined');
    assert.equal(await count(), 0, 'a refusal stores nothing');
    const held = await bridge.call('/submit', 'POST', submitBody(job(undefined, 2), { ...named, after: { prior_id: 'req_unknown_prior', prior_token: 'x' } }));
    assert.equal(held.body.code, ACTION_REQUIRED, 'a held chain job is refused now');
    for (const bad of ['', '   ', 'x'.repeat(ACTION_MAX_CHARS + 1), 'merge\u0007it', 'two\nlines', 7]) {
      const refused = await bridge.call('/submit', 'POST', submitBody(job(undefined, 2), { ...named, action: bad }));
      assert.equal(refused.status, 400, JSON.stringify(bad));
      assert.equal(refused.body.code, 'invalid_action', JSON.stringify(bad));
    }
    assert.equal(await count(), 0);

    const withAction = job(undefined, 2);
    const ok = await bridge.call('/submit', 'POST', submitBody(withAction, { ...named, action: `  ${'y'.repeat(ACTION_MAX_CHARS)}  ` }));
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const v1 = job(undefined, 1);
    assert.equal((await bridge.call('/submit', 'POST', submitBody(v1, named))).status, 200);
    const stored = bridge.db();
    try {
      assert.equal(stored.get(withAction.request_id).action, 'y'.repeat(ACTION_MAX_CHARS), 'stored trimmed, 280 characters is allowed');
      assert.equal(stored.get(v1.request_id).action, null, 'version 1 stores no action');
      assert.equal(stored.get(v1.request_id).consumer, 'owner-digest');
    } finally { stored.db.close(); }

    // An exact retry returns the original receipt; a changed action under the same request ID is changed intent.
    const again = await bridge.call('/submit', 'POST', submitBody(withAction, { ...named, action: 'y'.repeat(ACTION_MAX_CHARS) }));
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.request_id, withAction.request_id);
    const omitted = await bridge.call('/submit', 'POST', submitBody(withAction, named));
    assert.equal(omitted.status, 200, JSON.stringify(omitted.body));
    assert.equal(omitted.body.duplicate, true, 'a retry that omits the action keeps the admitted one and returns the original receipt');
    const changed = await bridge.call('/submit', 'POST', submitBody(withAction, { ...named, action: 'something else' }));
    assert.equal(changed.status, 400, JSON.stringify(changed.body));
    assert.equal(changed.body.code, 'action_changed');
    assert.equal(await count(), 2);
    const got = await bridge.call(`/get?id=${withAction.request_id}&peek=1`, 'GET', undefined, { 'x-owner-capability': 'owner-x' });
    assert.equal(got.body.action, 'y'.repeat(ACTION_MAX_CHARS), JSON.stringify(got.body).slice(0, 300));
    assert.equal(got.body.consumer, 'owner-digest');

    // Policy work: the same retry rules (an omitted action keeps the admitted one; a different one is changed intent).
    const policyJob = { ...job(undefined, 2), valid_until: new Date(Date.now() + 3_600_000).toISOString() };
    const routed = extra => bridge.call('/submit', 'POST', submitBody(policyJob, { ...named, execution: 'worker', routing: { version: 1, allowed_workers: ['dot'], fan_out: 1 }, ...extra }));
    const first = await routed({ action: 'merge the fix' });
    assert.equal(first.status, 200, 'FIRST ' + JSON.stringify(first.body));
    assert.equal((await routed({ action: 'merge the fix' })).status, 200, 'an exact policy retry is accepted');
    const policyOmitted = await routed({});
    assert.equal(policyOmitted.status, 200, JSON.stringify(policyOmitted.body));
    const policyChanged = await routed({ action: 'something else' });
    assert.equal(policyChanged.status, 400, JSON.stringify(policyChanged.body));
    assert.equal(policyChanged.body.code, 'action_changed');
  } finally { await bridge.stop(); }
});

test('the CLI sends --action, and refuses a version 2 job with none before anything is sent', async () => {
  const home = fresh('cli-action'), b = await standIn(home);
  try {
    const sent = await run(submitArgs('--consumer', 'owner-digest', '--action', 'answer the owner\'s question', '--json'), home);
    assert.equal(sent.code, 0, sent.stderr);
    assert.equal(b.seen.at(-1).sent.action, 'answer the owner\'s question');
    const v1 = await run(submitArgs('--consumer', 'owner-digest', '--json'), home);
    assert.equal(v1.code, 0, v1.stderr);
    assert.equal('action' in b.seen.at(-1).sent, false, 'version 1 sends none');
    const file = path.join(home, 'v2.json'); fs.writeFileSync(file, JSON.stringify(job(undefined, 2)));
    const before = b.seen.length;
    const refused = await run(['submit', '--file', file, '--worker', 'local', '--execution', 'none', '--consumer', 'owner-digest'], home);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /action_required/);
    assert.match(refused.stderr, /--action TEXT/);
    assert.equal(b.seen.length, before, 'nothing was sent');
  } finally { await b.close(); }
});

test('owner cancel text uses the shared UTF-8 validation and preserves literal token data', async () => {
  const {requesterCancelReason,localCancelArguments,cancelJsonRequested}=await import('../src/protocol-owner-mutations.mjs');
  const data='--'+'json';
  assert.deepEqual(localCancelArguments(['fixture_job_1','--reason',data]),{id:'fixture_job_1',reason:data});
  assert.equal(cancelJsonRequested(['fixture_job_1','--reason',data]),false);
  assert.equal(cancelJsonRequested(['fixture_job_1','--reason',data,'--json']),true);
  assert.equal(requesterCancelReason(data),data);
  assert.equal(requesterCancelReason(undefined),null);
  for(const bad of [true,'','a'.repeat(513),'one'+String.fromCharCode(0)+'two']) {
    assert.throws(()=>requesterCancelReason(bad),{code:'invalid_cancel_reason'});
  }
  assert.throws(()=>localCancelArguments(['fixture_job_1','--reason']),{code:'invalid_cancel_reason'});
});

test('owner cancel surfaces use the same reason validator without reclassifying option data', async () => {
  const {readFileSync}=await import('node:fs');
  const {localCancelArguments,validateRequesterCancelReason}=await import('../src/protocol-owner-mutations.mjs');
  const cli=readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
  const mcp=readFileSync(new URL('../src/mcp-stdio.mjs',import.meta.url),'utf8');
  const server=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  assert.match(cli,/case 'cancel': \{ const \{id,reason\}=localCancelArguments\(args\)/);
  assert.match(mcp,/if\(tool\.name==='dalan_cancel'&&key==='reason'\) \{ validateRequesterCancelReason\(value\); continue; \}/);
  assert.match(server,/if\(e\.code==='invalid_cancel_reason'\) return json\(res,400,/);
  assert.throws(()=>localCancelArguments(['fixture_job_1','--reason','one','--reason','two']),{code:'invalid_cancel_reason'});
  assert.equal(validateRequesterCancelReason(' - ordinary note'),' - ordinary note');
});

test('submit admission control validation is closed and does not guess at route intent', async()=>{
  const {validateSubmitControls,validateMcpSubmitControls}=await import('../src/submit-controls.mjs');
  for(const submit of [{review:'false'},{background:false},{allow_main:null},{defer_queued:0},{execution:'remote'},
    {assignment:{execution_scope:'unknown'}},{assignment:{publication:false}},{consumer:123}]) {
    assert.throws(()=>validateSubmitControls(submit),{code:'invalid_submit_controls'});
  }
  assert.throws(()=>validateSubmitControls({queue_anyway:true},{preview:true}),{code:'invalid_submit_controls'});
  assert.throws(()=>validateSubmitControls({queue_anyway:true},{route:'policy'}),{code:'invalid_submit_controls'});
  assert.throws(()=>validateMcpSubmitControls({priority_class:'bursty'}),{code:'invalid_submit_controls'});
  assert.throws(()=>validateMcpSubmitControls({dry_run:true,queue_anyway:true}),{code:'invalid_submit_controls'});
  assert.doesNotThrow(()=>validateSubmitControls({review:false,queue_anyway:false,execution:'none'}));
  assert.doesNotThrow(()=>validateSubmitControls({}, {preview:true}));
});

test('submit CLI option-shaped data does not act as an admission flag',async()=>{
  const {submitCliOptions}=await import('../src/submit-controls.mjs');
  const p=submitCliOptions(['--objective-key','--background','--brief','fixture','--wait']);
  assert.equal(p.value('--objective-key'),'--background');
  assert.equal(p.has('--background'),false);
  assert.equal(p.has('--wait'),true);
  assert.deepEqual(p.values('--tool'),[]);
});

test('submit admission CLI and MCP entry validators use the same owned control refusal',async()=>{
  const controls=await import('../src/submit-controls.mjs');
  const source=file=>fs.readFileSync(path.join(repo,file),'utf8');
  const between=(code,first,last)=>code.slice(code.indexOf(first),code.indexOf(last,code.indexOf(first)+first.length));
  const cli=between(source('bin/dot-worker.mjs'),"      const preview=submitOptions.has('--dry-run');",'      // A dry run leaves this');
  const checkCli=new Function('submitOptions','option','body','callerWaiting','validateSubmitControls',cli);
  const runCli=(argv,body=job())=>{
    const options=controls.submitCliOptions(argv);
    return checkCli(options,options.value,body,options.has('--caller-waiting'),controls.validateSubmitControls);
  };
  assert.throws(()=>runCli(['--dry-run','--queue-anyway']),{code:controls.INVALID_SUBMIT_CONTROLS});
  assert.throws(()=>runCli(['--publication','unavailable']),{code:controls.INVALID_SUBMIT_CONTROLS});
  assert.doesNotThrow(()=>runCli(['--objective-key','--background','--caller-waiting']));
  const mcp=between(source('src/mcp-stdio.mjs'),'function validate(tool, args)','// Run `dalan <args>');
  const checkMcp=new Function('fail','validateMcpSubmitControls',mcp+'return validate;')(message=>new Error(message),controls.validateMcpSubmitControls);
  const tool={name:'dalan_submit',inputSchema:{properties:{assignment:{type:'object'},priority_class:{type:'string'},
    dry_run:{type:'boolean'},queue_anyway:{type:'boolean'},execution:{type:'string'}}}};
  assert.throws(()=>checkMcp(tool,{assignment:{publication:'unavailable'}}),{code:controls.INVALID_SUBMIT_CONTROLS});
  assert.throws(()=>checkMcp(tool,{assignment:{},dry_run:true,queue_anyway:true}),{code:controls.INVALID_SUBMIT_CONTROLS});
  const valid={assignment:{},dry_run:false,queue_anyway:true,execution:'none'};
  assert.deepEqual(checkMcp(tool,valid),valid);
});

test('submit admission HTTP ordinary, policy and preview branches enforce the shared controls',async()=>{
  const controls=await import('../src/submit-controls.mjs');
  const http=fs.readFileSync(path.join(repo,'src/server.mjs'),'utf8');
  const policy=/^  validateSubmitControls\(body,\{preview:dryRun,route:'policy',legacyPolicyReplay:!!old\}\);/m.exec(http)?.[0];
  const ordinary=/^      validateSubmitControls\(body,\{preview:dryRequested,checkWaiting:!retry\}\);/m.exec(http)?.[0];
  assert.ok(policy&&ordinary);
  const checkPolicy=new Function('body','dryRun','old','validateSubmitControls',policy);
  const checkOrdinary=new Function('body','dryRequested','retry','validateSubmitControls',ordinary);
  assert.throws(()=>checkPolicy({review:'true'},false,null,controls.validateSubmitControls),{code:controls.INVALID_SUBMIT_CONTROLS});
  assert.throws(()=>checkOrdinary({review:'true'},false,false,controls.validateSubmitControls),{code:controls.INVALID_SUBMIT_CONTROLS});
  assert.throws(()=>checkOrdinary({dry_run:true,queue_anyway:true},true,false,controls.validateSubmitControls),{code:controls.INVALID_SUBMIT_CONTROLS});
  assert.doesNotThrow(()=>checkPolicy({background:false},false,{status:'queued'},controls.validateSubmitControls));
  assert.match(http,/if\(old\)return policyReceipt\(store.pullQueue.submit/);
  assert.match(http,/validateSubmitWaiting\(body,\{exactReplay:commandKey!==null&&exactRetry\?\.duplicate===true\}\)/);
  const start=http.indexOf('    if(e.code===INVALID_SUBMIT_CONTROLS)');
  const end=http.indexOf("    if(e.code==='unknown_request')",start);
  const reply=new Function('e','INVALID_SUBMIT_CONTROLS','dryRequested','controlRequestId','json','res',http.slice(start,end));
  let error;
  try { controls.validateSubmitControls({background:'false'}); } catch(e) {error=e;}
  assert.deepEqual(reply(error,controls.INVALID_SUBMIT_CONTROLS,true,'fixture_job_1',(_,status,value)=>({status,value}),null),
    {status:200,value:{dry_run:true,stored:false,request_id:'fixture_job_1',code:error.code,verdict:'reject',reasons:error.reasons,warnings:[]}});
});

test('submit admission held routes reject fresh bad controls and only replay the exact retained legacy envelope',async t=>{
  const {submitAfter}=await import('../src/held-followups.mjs');
  const store=new Store(':memory:');t.after(()=>store.db.close());
  const prior=job('fixture_prior_admission');
  store.submit(prior,{mode:'none'},null,'owner');
  const body={assignment:job('fixture_held_admission'),owner_token:'owner',after:{prior_id:prior.request_id,prior_token:'owner'}};
  assert.throws(()=>submitAfter(store,{...body,review:'false'}),{code:'invalid_submit_controls'});
  assert.equal(store.db.prepare('SELECT count(*) n FROM held_followups').get().n,0);
  assert.equal(submitAfter(store,body).status,'held');
  const stored={...body,follows:{prior_id:prior.request_id,prior_token:'owner'},review:'false'};
  delete stored.after;
  store.db.prepare('UPDATE held_followups SET submit_body=? WHERE request_id=?')
    .run(store.subscriptionCodec.seal(JSON.stringify(stored),`held_followups:${body.assignment.request_id}:submit_body`),body.assignment.request_id);
  assert.equal(submitAfter(store,{...body,review:'false'}).duplicate,true);
  assert.throws(()=>submitAfter(store,{...body,review:'true'}),{code:'invalid_submit_controls'});
  assert.throws(()=>submitAfter(store,{...body,review:'false',owner_token:'other'}),/another owner/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM held_followups').get().n,1);
});

test('submit admission keyed waiting compatibility requires an exact authorized Store replay', async t=>{
  const {validateSubmitWaiting}=await import('../src/submit-controls.mjs');
  const store=new Store(':memory:'); t.after(()=>store.db.close());
  const payload=job('fixture_keyed_admission'),delivery={mode:'none'}, key='fixture-command';
  const wire=(owner='owner',command=key,assignment=payload)=>[
    assignment,delivery,null,owner,false,'background',null,assignment,undefined,null,null,command,
    null,null,null,null,true,
  ];
  store.submit(payload,delivery,null,'owner',false,null,'background',null,payload,null,undefined,null,'host',null,null,key,
    null,null,null,null,null,null,null,true);
  const exact=store.checkRetry(...wire());
  assert.equal(exact.duplicate,true);
  const legacy={background:true,caller_waiting:true};
  assert.doesNotThrow(()=>validateSubmitWaiting(legacy,{exactReplay:exact.duplicate===true}));
  assert.throws(()=>validateSubmitWaiting(legacy),{code:'invalid_submit_controls'});
  assert.throws(()=>store.checkRetry(...wire('owner','other-key')),/another command/);
  assert.throws(()=>store.checkRetry(...wire('owner',key,{...payload,brief:'Different retained job.'})),/KEY_CONFLICT/);
  assert.throws(()=>store.checkRetry(...wire('other')),/owner/);
});

test('submit admission reserves preview and rejects bad explicit timeout before reading a job',async()=>{
  const controls=await import('../src/submit-controls.mjs');
  const cli=fs.readFileSync(path.join(repo,'bin/dot-worker.mjs'),'utf8');
  const start=cli.indexOf("    case 'submit': {")+"    case 'submit': {".length;
  const early=cli.slice(start,cli.indexOf('      let activeW2=null;',start));
  const run=new Function('submitOptions','validateSubmitCliEarly',early);
  const enter=(options,validate)=>run({...options,positionals:[]},validate); // the CLI passes its whole parsed line
  const ambiguous=controls.submitCliOptions(['--objective-key','--dry-run','--json']);
  assert.equal(ambiguous.has('--dry-run'),true);
  const fields=field=>error=>error?.code===controls.INVALID_SUBMIT_CONTROLS&&error.reasons[0].field===field;
  assert.throws(()=>enter(ambiguous,controls.validateSubmitCliEarly),fields('--objective-key'));
  for(const args of [['--timeout'],['--timeout','0'],['--timeout','3601'],['--timeout','1.5'],['--timeout','nope'],['--timeout','7','--timeout','0']])
    assert.throws(()=>enter(controls.submitCliOptions(args),controls.validateSubmitCliEarly),fields('--timeout'));
  assert.doesNotThrow(()=>enter(controls.submitCliOptions(['--wait','--timeout','3600','--dry-run']),controls.validateSubmitCliEarly));
});

test('submit admission owner CLI projects only the named typed refusal on its 400 submit routes',async()=>{
  const controls=await import('../src/submit-controls.mjs');
  const cli=fs.readFileSync(path.join(repo,'bin/dot-worker.mjs'),'utf8');
  const start=cli.indexOf('        const successorRefusal=');
  const end=cli.indexOf('        else resolve(value);',start);
  const adapt=new Function('value','route','res','reject','resolve','SUCCESSOR_CAPACITY_FULL','safeRequesterAdvice','INVALID_SUBMIT_CONTROLS','method','ownerAccessConcealed','ownerActionProblem','patchEvidenceHttpFields','forgeObservationHttpErrorFields','safeSuccessorCapacityRefusal',cli.slice(start,end)+'else resolve(value);');
  const refusal={error:'fixture refusal',code:controls.INVALID_SUBMIT_CONTROLS,verdict:'reject',reasons:[],request_certainty:'declined'};
  const response=(route,value=refusal,statusCode=400)=>{
    let result;
    const done=item=>{result=item;};
    adapt(value,route,{statusCode},done,done,'capacity',()=>[],controls.INVALID_SUBMIT_CONTROLS,'POST',()=>true,()=>null,()=>({}),()=>({}),()=>null);
    return result;
  };
  assert.equal(response('/submit').local_code,controls.INVALID_SUBMIT_CONTROLS);
  assert.equal(response('/owner/v1/job/submit-w2').local_code,controls.INVALID_SUBMIT_CONTROLS);
  assert.equal(response('/get').local_code,undefined);
  assert.equal(response('/submit',{...refusal,code:'arbitrary_fixture'}).local_code,undefined);
  assert.equal(response('/submit',refusal,403).local_code,undefined);
});

test('submit admission typed held and routed controls precede semantic checks',async()=>{
  const controls=await import('../src/submit-controls.mjs');
  const http=fs.readFileSync(path.join(repo,'src/server.mjs'),'utf8');
  const start=http.indexOf('async function submitPolicy(body,req,dryRun,statedMinutes) {')+'async function submitPolicy(body,req,dryRun,statedMinutes) {'.length;
  const policy=new Function('body','req','dryRun','store','PULL_PAGE_PREFIX','validateSubmitControls',
    http.slice(start,http.indexOf('  const consumer=',start)));
  const opts={assignment:job(),consumer:false,max_queued:0};
  const typed={code:controls.INVALID_SUBMIT_CONTROLS};
  assert.throws(()=>policy(opts,{method:'POST',headers:{}},false,{pullQueue:{row:()=>null}},'pull_',controls.validateSubmitControls),typed);
  const first=http.indexOf("    if(url.pathname==='/submit-preview'&&body.after!==undefined)");
  const end=http.indexOf('      const reply=submitAfter',first);
  const held=new Function('body','url','store','hasHeldFollowup','validateSubmitControls','admissionConsumer',http.slice(first,end)+'}');
  const ownerRun=(body,pathname,hasHeld=false)=>held(body,{pathname},{hasAssignment:()=>false,db:{}},()=>hasHeld,controls.validateSubmitControls,()=>{throw new Error('semantic consumer sentinel');});
  const invalid={assignment:job(),consumer:42,after:{}};
  assert.throws(()=>ownerRun(invalid,'/submit'),typed);
  assert.throws(()=>ownerRun({assignment:job(),after:{}},'/submit-preview'),typed);
  assert.throws(()=>ownerRun(invalid,'/submit',true),/semantic consumer sentinel/); // exact existing envelope remains for held authorization
});
