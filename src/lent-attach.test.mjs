// Attach on submit, end to end: the real server, the real `dalan submit --tool` and `dalan run` commands, and a fake worker that
// speaks list_tools / call_tool_* / claim / finish. The command only prints a receipt (the benign proof before any real use).
import test from 'node:test';
import {withConsumer} from '../scripts/lib/test-consumer.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFile, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createSystemd } from './lent-run.mjs';
import { portFromListeningBanner } from './test-support/port.mjs';
import { createSavedTools } from './saved-tools.mjs';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const tempRoot = path.join(os.homedir(), '.tmp');
fs.mkdirSync(tempRoot, { recursive: true });
const suffix = `a${process.pid}-${randomUUID().slice(0, 8)}`;
const skip = await createSystemd({ unitSuffix: suffix }).available() ? false : 'no user systemd manager (systemctl --user and /usr/bin/systemd-run are needed)';

async function startServer() {
  const home = fs.mkdtempSync(path.join(tempRoot, 'dalan-lent-attach-'));
  fs.mkdirSync(path.join(home, '.config/dot-bridge'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config/dot-bridge/lent-exec.json'), JSON.stringify({ resources: ['pco-hosts'], environments: { live: { variables: { SSH_CONFIG: '/x/ssh_config' } } } }));
  const env = { ...process.env, HOME: home, DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_PORT: '0', DOT_BRIDGE_AUTH_MODE: '', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1',
    DOT_BRIDGE_BIND_HOST: '127.0.0.1', DALAN_HOST_CHECK_UNIT_SUFFIX: suffix, DALAN_CATALOG_PROFILE: 'stable', DALAN_REAL_HOME: os.homedir() };
  const out = [];
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let port = null;
  child.stdout.on('data', c => { out.push(String(c)); port = portFromListeningBanner(out.join('')); });
  child.stderr.on('data', c => out.push(String(c)));
  for (let i = 0; i < 400 && !port && child.exitCode === null; i++) await new Promise(r => setTimeout(r, 50));
  assert(port, `server startup: ${out.join('')}`);
  const secret = fs.readFileSync(path.join(home, '.config/dot-bridge/env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  const rpc = async (method, params = {}) => (await (await fetch(`http://127.0.0.1:${port}/${secret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result;
  const call = async (name, args) => { const result = await rpc('tools/call', { name, arguments: args }); return { isError: result.isError, text: result.content[0].text }; };
  const dalan = args => new Promise((resolve, reject) => execFile(process.execPath, [path.join(root, 'bin/dalan.mjs'), ...args], { env, cwd: root, timeout: 60_000 },
    (error, stdout, stderr) => error ? reject(Object.assign(new Error(`dalan ${args.join(' ')}: ${stderr || stdout || error.message}`), { stderr, stdout })) : resolve(stdout)));
  const adminSocket = () => { const found = []; const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.name === 'admin.sock') found.push(f); else if (e.isDirectory()) walk(f); } }; walk(home); return found[0]; };
  const stop = async () => {
    child.kill('SIGTERM');
    if (child.exitCode === null) await new Promise(r => child.once('exit', r));
    for (const verb of ['stop', 'reset-failed']) spawnSync('systemctl', ['--user', verb, `dalan-run-${suffix}-*`], { stdio: 'ignore' });
    fs.rmSync(home, { recursive: true, force: true });
  };
  return { home, call, dalan, adminSocket, stop };
}
const json = r => JSON.parse(r.text);
const tool = (over = {}) => ({
  name: 'print_receipt', description: 'Prints a receipt line and writes it to out/.', class: 'write',
  inputSchema: { type: 'object', properties: { note: { type: 'string', maxLength: 100 } }, required: ['note'], additionalProperties: false },
  handler: { kind: 'command', environment: 'live', resources: ['pco-hosts'], argv: [process.execPath, '-e', 'console.log("receipt:"+process.argv[1]+":"+process.env.SSH_CONFIG);require("fs").writeFileSync(process.env.DALAN_RUN_OUT+"/receipt.txt","done\\n")', { param: 'note' }] },
  ...over,
});
const postAdmin = (socketPath, route, body, headers = {}) => new Promise((resolve, reject) => {
  const data = JSON.stringify(withConsumer(route, body));
  const req = http.request({ socketPath, path: route, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } }, res => {
    let text = ''; res.on('data', c => text += c); res.on('end', () => resolve({ status: res.statusCode, text }));
  });
  req.on('error', reject); req.end(data);
});

test('submit --tool attaches a command tool; the worker starts, follows and reads the run; the owner reads the same run', { skip }, async () => {
  const s = await startServer();
  try {
    const file = path.join(s.home, 'tool.json');
    fs.writeFileSync(file, JSON.stringify(tool()));
    const id = `req_${randomUUID()}`;
    const submitted = JSON.parse(await s.dalan(['submit', '--worker', 'dot', '--deliver', 'none', '--brief', 'close rule 7.21-21b', '--tool', file, '--json']));
    const requestId = submitted.request_id;
    assert.match(requestId, /^req_/);
    // The worker claims the job and sees the attached tool next to the run verbs.
    const claimed = json(await s.call('claim', { request_id: requestId, claimant: 'dot' }));
    assert.deepEqual(claimed.available_tools.sort(), ['print_receipt', 'run_cancel', 'run_files', 'run_follow']);
    assert.match(claimed.tool_guidance, /run_follow/);
    const tools = json(await s.call('list_tools', {})).tools;
    const attached = tools.find(t => t.name === 'print_receipt');
    assert.equal(attached.class, 'write');
    const started = json(await s.call('call_tool_write', { tool: 'print_receipt', arguments: { note: 'hi' }, schema_hash: attached.schema_hash, idempotency_key: 'start-1' }));
    assert.match(started.run_id, /^[a-f0-9]{16}$/);
    const followHash = tools.find(t => t.name === 'run_follow').schema_hash;
    let r;
    for (let i = 0; i < 100; i++) {
      r = json(await s.call('call_tool_read', { tool: 'run_follow', arguments: { run_id: started.run_id, wait_ms: 1000 }, schema_hash: followHash }));
      if (['succeeded', 'failed'].includes(r.state)) break;
    }
    assert.equal(r.state, 'succeeded');
    const first = json(await s.call('call_tool_read', { tool: 'run_follow', arguments: { run_id: started.run_id, offset: 0 }, schema_hash: followHash }));
    assert.equal(first.chunk.trim(), 'receipt:hi:/x/ssh_config');
    // The same start key does not start a second run.
    const again = json(await s.call('call_tool_write', { tool: 'print_receipt', arguments: { note: 'hi' }, schema_hash: attached.schema_hash, idempotency_key: 'start-1' }));
    assert.equal(again.run_id, started.run_id);
    await s.call('finish', { request_id: requestId, claim_id: claimed.claim_id, outcome: 'completed', result: 'receipt read', summary: `ran ${started.run_id}` });
    const got = JSON.parse(await s.dalan(['get', requestId, '--json']));
    assert.equal(got.runs.length, 1); assert.equal(got.runs[0].run_id, started.run_id); assert.equal(got.runs[0].state, 'succeeded');
    assert.deepEqual(got.runs[0].files.map(f => f.path), ['receipt.txt']);
    // The owner's commands read the same run.
    assert.match(await s.dalan(['run', 'list']), new RegExp(`${started.run_id} succeeded`));
    assert.equal(JSON.parse(await s.dalan(['run', 'get', started.run_id, '--json'])).manifest.state, 'succeeded');
    assert.match(await s.dalan(['run', 'tail', started.run_id]), /receipt:hi/);
    assert.deepEqual(JSON.parse(await s.dalan(['run', 'files', started.run_id, '--json'])).files.map(f => f.path), ['receipt.txt']);
  } finally { await s.stop(); }
});

test('attach is refused with a named reason, and nothing is stored', { skip }, async () => {
  const s = await startServer();
  try {
    const file = path.join(s.home, 'tool.json');
    const submit = async (def, extra = []) => { fs.writeFileSync(file, JSON.stringify(def)); try { await s.dalan(['submit', '--worker', 'dot', '--deliver', 'none', '--brief', 'x', '--tool', file, ...extra]); } catch (error) { return `${error.message}`; } return 'accepted'; };
    assert.match(await submit(tool({ handler: { ...tool().handler, environment: 'ghost' } })), /environment_unknown/);
    assert.match(await submit(tool({ handler: { ...tool().handler, resources: ['ghost'] } })), /resource_unknown/);
    assert.match(await submit(tool({ handler: { kind: 't3_post', thread_id: 'x' } })), /invalid_tool/);
    fs.writeFileSync(file, JSON.stringify(tool()));
    await assert.rejects(s.dalan(['submit', '--brief', 'x', '--tool', file]), /--worker/);
    const inbox = JSON.parse(await s.dalan(['inbox', '--all', '--json']));
    assert.deepEqual(inbox.items, [], 'a refused submit stores no job');
    const attachedTools = async () => JSON.parse(await s.dalan(['tool', 'list', '--json'])).tools.filter(t => t.handler.kind === 'command' || t.name === 'print_receipt');
    assert.deepEqual(await attachedTools(), [], 'and registers no tool');
    // Without the owner key the same submit is attach_requires_owner and writes no registry row.
    const body = { worker: 'dot', delivery: 'none', owner_token: 'a'.repeat(64), tools: [tool()], assignment: { schema_version: 1, request_id: `req_${randomUUID()}`, brief: 'x', inputs: [], expected_output: 'x', execution_scope: 'read-only' } };
    const denied = await postAdmin(s.adminSocket(), '/submit', body);
    assert.match(denied.text, /attach_requires_owner/);
    assert.deepEqual(await attachedTools(), []);
  } finally { await s.stop(); }
});

test('a saved tool attaches by name without the owner key; unknown names and inline tools are still refused', { skip }, async () => {
  const s = await startServer();
  try {
    const file = path.join(s.home, 'tool.json');
    fs.writeFileSync(file, JSON.stringify(tool({ handler: { ...tool().handler, environment: 'ghost' } })));
    await assert.rejects(s.dalan(['tool', 'save', '--file', file]), /environment_unknown/, 'save uses the same validation as --tool');
    assert.deepEqual(JSON.parse(await s.dalan(['tool', 'saved', '--json'])).tools, []);
    fs.writeFileSync(file, JSON.stringify(tool()));
    await s.dalan(['tool', 'save', '--file', file]);
    assert.deepEqual(JSON.parse(await s.dalan(['tool', 'saved', '--json'])).tools.map(t => t.name), ['print_receipt']);
    const stored = path.join(s.home, '.config/dot-bridge/dalan/tools/print_receipt.json');
    assert.equal(fs.statSync(stored).mode & 0o777, 0o600);
    const assignment = () => ({ schema_version: 1, request_id: `req_${randomUUID()}`, brief: 'x', inputs: [], expected_output: 'x', execution_scope: 'read-only' });
    const base = () => ({ worker: 'dot', delivery: 'none', owner_token: 'a'.repeat(64), assignment: assignment() });
    // No owner key: a saved name attaches, an unknown name and an inline definition do not.
    const ok = await postAdmin(s.adminSocket(), '/submit', { ...base(), tool_names: ['print_receipt'] });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(JSON.parse(ok.text).attached_tools ?? ['print_receipt'], ['print_receipt']);
    assert.match((await postAdmin(s.adminSocket(), '/submit', { ...base(), tool_names: ['nope'] })).text, /saved_tool_unknown: nope; saved tools: print_receipt/);
    const inline = await postAdmin(s.adminSocket(), '/submit', { ...base(), tools: [tool({ name: 'other_tool' })] });
    assert.match(inline.text, /attach_requires_owner/);
    assert.match((await postAdmin(s.adminSocket(), '/submit', { ...base(), tool_names: ['print_receipt'], routing: { policy: 'x' } })).text, /attach_requires_one_worker/);
    // The CLI sends the name; the worker must be named.
    await assert.rejects(s.dalan(['submit', '--brief', 'x', '--use-tool', 'print_receipt']), /--worker/);
    fs.chmodSync(stored, 0o644);
    assert.match((await postAdmin(s.adminSocket(), '/submit', { ...base(), tool_names: ['print_receipt'] })).text, /saved_tool_unavailable: print_receipt/);
    fs.chmodSync(stored, 0o600);
    // Unsave withdraws the copy already attached to the accepted job: it leaves the registry at once.
    const attachedNow = async () => JSON.parse(await s.dalan(['tool', 'list', '--json'])).tools.map(t => t.name);
    assert.ok((await attachedNow()).includes('print_receipt'));
    await s.dalan(['tool', 'unsave', 'print_receipt']);
    assert.ok(!(await attachedNow()).includes('print_receipt'), 'unsave revokes the attached copy');
    assert.deepEqual(JSON.parse(await s.dalan(['tool', 'saved', '--json'])).tools, []);
    // Limits: a tool saved for another worker is refused for this one; an expiry caps the grant.
    fs.writeFileSync(file, JSON.stringify({ ...tool(), saved_limits: { workers: ['someone_else'] } }));
    await s.dalan(['tool', 'save', '--file', file]);
    assert.match((await postAdmin(s.adminSocket(), '/submit', { ...base(), tool_names: ['print_receipt'] })).text, /saved_tool_not_permitted: print_receipt is not saved for worker .*\w+/);
    const soon = new Date(Date.now() + 3600_000).toISOString();
    fs.writeFileSync(file, JSON.stringify({ ...tool(), saved_limits: { workers: ['dot'], expires_at: soon } }));
    await s.dalan(['tool', 'save', '--file', file]);
    assert.equal((await postAdmin(s.adminSocket(), '/submit', { ...base(), tool_names: ['print_receipt'] })).status, 200);
    const grant = JSON.parse(await s.dalan(['tool', 'list', '--json'])).tools.find(t => t.name === 'print_receipt');
    assert.ok(grant, 'attached');
    await assert.rejects(s.dalan(['tool', 'save', '--file', file.replace('tool.json', 'missing.json')]));
    fs.writeFileSync(file, JSON.stringify({ ...tool(), saved_limits: { expires_at: '2000-01-01T00:00:00Z' } }));
    await assert.rejects(s.dalan(['tool', 'save', '--file', file]), /saved_limits/);
  } finally { await s.stop(); }
});

test('submit --tool attaches a read-only archive snapshot without starting a run', async () => {
  const s = await startServer();
  try {
    const text = 'approved result\n', sha256 = createHash('sha256').update(text).digest('hex');
    const file = path.join(s.home, 'snapshot.json');
    fs.writeFileSync(file, JSON.stringify({
      name: 'archive_receipts', description: 'Read approved archived receipts.', class: 'read',
      handler: { kind: 'snapshot_read', archive: 'finished-fixture',
        files: [{ path: 'report.txt', sha256, text }] },
    }));
    const { request_id } = JSON.parse(await s.dalan(['submit', '--worker', 'dot', '--deliver', 'none',
      '--brief', 'Review one already archived result.', '--tool', file, '--json']));
    const claimed = json(await s.call('claim', { request_id, claimant:'dot' }));
    assert.deepEqual(claimed.available_tools, ['archive_receipts']);
    const registered = json(await s.call('list_tools', {})).tools.find(t => t.name === 'archive_receipts');
    assert.equal(registered.class, 'read');
    assert.equal(registered.read_only_enforcement, 'immutable_snapshot');
    const args = { tool:registered.name, schema_hash:registered.schema_hash,
      arguments:{ claim_id:claimed.claim_id, action:'read', path:'report.txt' } };
    const read = json(await s.call('call_tool_read', args));
    assert.equal(read.chunk, text);
    assert.equal(read.sha256, sha256);
    assert.equal(read.next_offset, null);
    assert.match((await s.call('call_tool_write', { ...args, idempotency_key:'wrong-class' })).text, /wrong[ _]class/i);
    await s.call('finish', { request_id, claim_id:claimed.claim_id, outcome:'completed', result:'receipt read' });
    const ended = await s.call('call_tool_read', args);
    assert.equal(ended.isError, true);
    assert.doesNotMatch(ended.text, /approved result/);
  } finally { await s.stop(); }
});

test('tool add accepts an authenticated declaration but cannot run its command', async () => {
  const s = await startServer();
  try {
    const name = 'archive_reader_declaration';
    const spec = { name, description: 'Fictional archive reader declaration.', class: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: { kind: 'command', argv: ['not-a-fixture-executable'] } };
    const response = await postAdmin(s.adminSocket(), '/tools/add', { spec });
    assert.notEqual(response.status, 200);
    assert.match(response.text, /operator key/i);
    let ownerList = JSON.parse(await s.dalan(['tool', 'list', '--json'])).tools;
    assert.equal(ownerList.some(tool => tool.name === name), false);
    const file = path.join(s.home, 'command-declaration.json');
    const offer = async definition => {
      fs.writeFileSync(file, JSON.stringify(definition));
      return s.dalan(['tool', 'add', '--file', file, '--json']);
    };
    await assert.rejects(offer({ ...spec, handler: { ...spec.handler, argv: [] } }), /argv must be an array/);
    await assert.rejects(offer({ ...spec, handler: { ...spec.handler, attached_request: 'req_fixture' } }), /omit attached_request/);
    await assert.rejects(offer({ ...spec, class: 'write' }), /only a requester can attach a command tool/);
    assert.equal(JSON.parse(await s.dalan(['tool', 'list', '--json'])).tools.some(entry=>entry.name===name), false);
    const added = JSON.parse(await offer(spec));
    assert.equal(added.class, 'write');
    assert.equal(added.read_only_declaration.status, 'owner_declared_unenforced');
    assert.match(await s.dalan(['tool', 'list']), /declared read-only; not executable/);
    await s.dalan(['tool', 'grant', name, 'dot', '--json']);
    const registered = json(await s.call('list_tools', {})).tools.find(entry => entry.name === name);
    assert.deepEqual(registered.read_only_declaration, added.read_only_declaration);
    const args = { tool: name, arguments: {}, schema_hash: registered.schema_hash };
    const read = await s.call('call_tool_read', args);
    const write = await s.call('call_tool_write', { ...args, idempotency_key: 'fixture-declaration' });
    assert.equal(read.isError, true);
    assert.match(read.text, /wrong class|wrong_class/i);
    assert.equal(write.isError, true);
    assert.match(write.text, /read_only_not_enforced/);
    ownerList = JSON.parse(await s.dalan(['tool', 'list', '--json'])).tools;
    assert(!JSON.stringify(ownerList.find(tool => tool.name === name)).includes('not-a-fixture-executable'));
  } finally { await s.stop(); }
});

// Saved-tool file rules (no systemd needed).

const savedSpec = (name = 'print_receipt') => ({ name, description: 'Prints a receipt.', class: 'write', inputSchema: { type: 'object' }, handler: { kind: 'command' } });
const fixture = () => { const configDir = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'dalan-saved-')); return { configDir, saved: createSavedTools({ configDir }) }; };

test('saved tools: save writes an owner-only file in an owner-only directory, atomically', () => {
  const { configDir, saved } = fixture();
  try {
    saved.save(savedSpec());
    assert.equal(fs.statSync(saved.dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(saved.dir, 'print_receipt.json')).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(saved.dir), ['print_receipt.json'], 'no temp file is left behind');
    assert.deepEqual(saved.list().tools, [{ name: 'print_receipt', class: 'write', description: 'Prints a receipt.' }]);
    assert.equal(saved.resolve(["print_receipt"])[0].tool.name, 'print_receipt');
  } finally { fs.rmSync(configDir, { recursive: true, force: true }); }
});

test('saved tools: unsave removes the file; unknown names list what is saved', () => {
  const { configDir, saved } = fixture();
  try {
    saved.save(savedSpec('a_tool')); saved.save(savedSpec('b_tool'));
    assert.throws(() => saved.resolve(['nope']), /saved_tool_unknown: nope; saved tools: a_tool, b_tool/);
    assert.deepEqual(saved.unsave('a_tool'), { name: 'a_tool', removed: true });
    assert.throws(() => saved.unsave('a_tool'), /saved_tool_unknown: a_tool; saved tools: b_tool/);
  } finally { fs.rmSync(configDir, { recursive: true, force: true }); }
});

test('saved tools: a symlink, group-readable file or bad name is refused', () => {
  const { configDir, saved } = fixture();
  try {
    saved.save(savedSpec());
    fs.chmodSync(path.join(saved.dir, 'print_receipt.json'), 0o644);
    assert.throws(() => saved.resolve(['print_receipt']), /saved_tool_unavailable: print_receipt; save it with dalan tool save --file PATH on the bridge computer/);
    fs.rmSync(path.join(saved.dir, 'print_receipt.json'));
    const outside = path.join(configDir, 'outside.json'); fs.writeFileSync(outside, JSON.stringify(savedSpec()), { mode: 0o600 });
    fs.symlinkSync(outside, path.join(saved.dir, 'print_receipt.json'));
    assert.throws(() => saved.resolve(['print_receipt']), /saved_tool_unavailable/);
    assert.throws(() => saved.save(savedSpec()), /symlink/);
    assert.throws(() => saved.save(savedSpec('Bad-Name')), /saved_tool_invalid/);
    assert.throws(() => saved.resolve(['../x']), /saved_tool_invalid/);
    assert.throws(() => saved.resolve([]), /1 to 8/);
    assert.throws(() => saved.resolve(Array.from({ length: 9 }, (_, i) => `t${i}`)), /1 to 8/);
  } finally { fs.rmSync(configDir, { recursive: true, force: true }); }
});

test('saved tools: limits are checked at resolve time', () => {
  const { configDir, saved } = fixture();
  try {
    saved.save({ ...savedSpec(), saved_limits: { workers: ['w1'], repos: ['o/r'] } });
    assert.throws(() => saved.resolve(['print_receipt'], { worker: 'w2', repo: 'o/r' }), /saved_tool_not_permitted: print_receipt is not saved for worker "w2"/);
    assert.throws(() => saved.resolve(['print_receipt'], { worker: 'w1' }), /without a repository|a job without a repository/);
    const [got] = saved.resolve(['print_receipt'], { worker: 'w1', repo: 'o/r' });
    assert.equal(got.tool.saved_limits, undefined);
    assert.throws(() => saved.save({ ...savedSpec('x_tool'), saved_limits: { extra: 1 } }), /saved_tool_invalid/);
  } finally { fs.rmSync(configDir, { recursive: true, force: true }); }
});
