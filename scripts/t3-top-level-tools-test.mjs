#!/usr/bin/env node
import http from 'node:http';
// The four T3 worker tools t3_thread_create, t3_thread_send, t3_thread_wait and t3_thread_set are top-level MCP tools again.
// With DALAN_ENABLE_T3_TOOLS=1 they are advertised with the descriptions and input schemas frozen in the T3-on golden file,
// plus the catalog v2 annotations; with it off they are absent and refused. The test reads only the files in this tree, so it
// also runs from a package tarball or a clone with no remote refs. Run with --update only for a deliberate catalog release.
// A T3-enabled worker's direct t3_thread_send reaches a stub t3code.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createToolRegistry } from '../src/tool-registry.mjs';
import { Store } from '../src/store.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const goldenPath = path.join(root, 'scripts/fixtures/catalog.t3-on.tools.golden.json');
const FOUR = ['t3_thread_create', 't3_thread_send', 't3_thread_wait', 't3_thread_set'];

// The released definitions of the four tools, as frozen in the golden file.
const updating = process.argv.includes('--update');
const golden = fs.readFileSync(goldenPath, 'utf8');
const releasedTools = FOUR.map(name => JSON.parse(golden).find(tool => tool.name === name));
assert(releasedTools.every(tool => tool?.description && tool?.inputSchema), 'the T3-on golden file defines the four tools');

const start = async enabled => {
  const home = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'dalan-t3-top-'));
  fs.mkdirSync(path.join(home, 'bin'));
  fs.mkdirSync(path.join(home, '.config/dot-bridge'), { recursive: true });
  const record = path.join(home, 't3code.jsonl');
  fs.writeFileSync(path.join(home, 'bin', 't3code'), `#!${process.execPath}
let stdin = '';
process.stdin.on('data', chunk => stdin += chunk);
process.stdin.on('end', () => {
  require('node:fs').appendFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), stdin }) + '\\n');
  console.log(JSON.stringify({ ok: true, data: { runtime: {environmentId:'fixture-environment'}, thread: { id: 'thread_x' }, message: { messageId: 'message_1' } } }));
});
`, { mode: 0o755 });
  let port = null;
  const env = { ...process.env, HOME: home, PATH: `${path.join(home, 'bin')}:${process.env.PATH}`, DALAN_LEGACY_PROFILE: '1', DALAN_CATALOG_PROFILE: 'stable',
    DALAN_ENABLE_T3_TOOLS: enabled ? '1' : '0', DOT_BRIDGE_PORT: '0', DOT_BRIDGE_AUTH_MODE: '', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1',
    NODE_ENV: 'test', DALAN_T3CODE_BIN: path.join(home, 'bin', 't3code'), T3CODE_HOME: path.join(home, '.t3-unused') };
  const descriptor=http.createServer((req,res)=>{
    if(req.url!=='/.well-known/t3/environment') return res.writeHead(404).end();
    res.end(JSON.stringify({orchestrationProtocolVersion:2,serverVersion:'fixture-server',environmentId:'fixture-environment'}));
  });
  await new Promise(resolve=>descriptor.listen(0,'127.0.0.1',resolve));
  fs.mkdirSync(path.join(env.T3CODE_HOME,'userdata'),{recursive:true});
  fs.writeFileSync(path.join(env.T3CODE_HOME,'userdata','server-runtime.json'),JSON.stringify({version:1,origin:`http://127.0.0.1:${descriptor.address().port}`,serverVersion:'fixture-server'}));
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let ready = false, output='';
  child.stdout.on('data', c => { output+=String(c);port=portFromListeningBanner(output);if(port)ready=true; });
  let startupErrors = ''; child.stderr.on('data', chunk => { startupErrors += String(chunk); });
  for (const deadline=performance.now()+60_000; performance.now()<deadline && !ready && child.exitCode===null && child.signalCode===null;) await new Promise(r => setTimeout(r, 50));
  if(!ready) descriptor.close();
  assert(ready, `server startup: ${startupErrors}`);
  const secret = fs.readFileSync(path.join(home, '.config/dot-bridge/env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  const rpc = async (method, params = {}) => (await (await fetch(`http://127.0.0.1:${port}/${secret}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result;
  const invocations = () => fs.existsSync(record) ? fs.readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  const stop = async () => { descriptor.close(); child.kill('SIGTERM'); if (child.exitCode === null) await new Promise(r => child.once('exit', r)); fs.rmSync(home, { recursive: true, force: true }); };
  const grantThread=(thread,arguments_)=>{
    const store=new Store(path.join(home,'.local/share/dot-bridge/bridge.db'));
    const payload={schema_version:1,request_id:'req_local_scope',brief:'fixture',inputs:[],expected_output:'result',execution_scope:'read-only'};
    const environment_id='fixture-environment';
    store.submit(payload,thread,environment_id,'owner');store.claim(payload.request_id,'fixture','local-principal',6,null,'dot');
    createToolRegistry({store}).grant('t3_thread_send','dot',{version:1,request_id:payload.request_id,
      thread_id:thread,environment_id,arguments:arguments_},{for:'10m'});
    store.db.close();
  };
  return { rpc, invocations, stop, grantThread };
};

const on = await start(true);
try {
  const tools = (await on.rpc('tools/list')).tools;
  for (const expected of releasedTools) {
    const actual = tools.find(tool => tool.name === expected.name);
    assert(actual, `${expected.name} is advertised with T3 tools on`);
    if (!updating) assert.equal(actual.description, expected.description, `${expected.name} description matches the released definition`);
    if (!updating) assert.deepEqual(actual.inputSchema, expected.inputSchema, `${expected.name} inputSchema matches the released definition`);
    assert.equal(typeof actual.annotations?.readOnlyHint, 'boolean', `${expected.name} has annotations`);
  }
  assert.equal(tools.find(t => t.name === 't3_thread_wait').annotations.readOnlyHint, true);
  for (const name of ['t3_thread_create', 't3_thread_send', 't3_thread_set']) assert.equal(tools.find(t => t.name === name).annotations.readOnlyHint, false);
  const text = JSON.stringify(tools, null, 1) + '\n';
  if (updating) { fs.writeFileSync(goldenPath, text); console.log('t3-on tools golden updated'); }
  else assert.equal(text, golden, 'T3-on tools list changed: this needs a deliberate catalog release');

  // The unauthenticated legacy principal still resolves to a worker, never an owner bypass.
  for(const [name,args] of [['t3_thread_wait',{threadId:'thread_x'}],['t3_thread_read',{threadId:'thread_x'}],['t3_thread_send',{threadId:'thread_x',message:'unscoped'}],['t3_thread_set',{threadId:'thread_x',model:'unscoped'}],['t3_thread_create',{prompt:'unscoped'}]]) {
    assert.equal((await on.rpc('tools/call',{name,arguments:args})).isError,true,`${name}: legacy worker without a claimed destination must be refused`);
  }
  assert.equal(on.invocations().length,0,'unscoped calls must not reach CLI');
  const approvedSend={threadId:'thread_x',message:'hello from a worker',idempotency_key:'approved-send'};
  on.grantThread('thread_x',approvedSend);
  for(const [name,args] of [['t3_thread_read',{threadId:'thread_other'}],['t3_thread_send',{threadId:'thread_other',message:'foreign'}],['t3_thread_set',{threadId:'thread_other',model:'foreign'}]]) {
    assert.equal((await on.rpc('tools/call',{name,arguments:args})).isError,true,`${name}: foreign destination must be refused`);
  }
  assert.equal(on.invocations().length,0,'foreign calls must not reach CLI');

  // Both an omitted wait and the advertised maximum get the 90-second budget; the CLI's inner wait is 65 s because 25 s are
  // reserved for session setup and the partial read after a timeout (M-264).
  for (const args of [{threadId:'thread_x'}, {threadId:'thread_x',timeoutMs:90000}]) {
    const waited = await on.rpc('tools/call', {name:'t3_thread_wait',arguments:args});
    assert.equal(waited.isError,false,waited.content[0].text);
    const call = on.invocations().filter(item => item.args.includes('wait')).at(-1);
    assert.equal(call.args[call.args.indexOf('--timeout')+1],'65');
  }

  // A direct call reaches the stub transport.
  const sent = await on.rpc('tools/call', { name: 't3_thread_send', arguments: approvedSend });
  assert.equal(sent.isError, false, sent.content[0].text);
  const seen = on.invocations().find(i => i.args.includes('send'));
  assert.equal(seen?.stdin, 'hello from a worker');
} finally { await on.stop(); }

const off = await start(false);
try {
  const names = (await off.rpc('tools/list')).tools.map(t => t.name);
  for (const name of FOUR) {
    assert(!names.includes(name), `${name} absent with T3 tools off`);
    const refused = await off.rpc('tools/call', { name, arguments: { threadId: 'thread_x', message: 'm', prompt: 'p' } });
    assert.equal(refused.isError, true);
  }
  assert.equal(off.invocations().length, 0);
} finally { await off.stop(); }
console.log('PASS t3 top-level tools: released definitions, annotations, golden, direct send, absent when off');
