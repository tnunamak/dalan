#!/usr/bin/env node
// Diagnostics choke point: child stderr and HTTP/MCP response bodies must never reach an Error message, a log, a
// printed line or an alert unredacted. Every secret below is synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(process.env.HOME ?? os.tmpdir(), '.tmp-diagnostics-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const failures = [];
const row = async (n, fn) => { try { await fn(); } catch (error) { failures.push(`row ${n}: ${String(error.message).split('\n')[0].slice(0, 160)}`); } };
// Each case runs on its own, so one failing sink never hides another.
const rows = async (n, cases) => { for (const [name, fn] of Object.entries(cases)) await row(`${n} ${name}`, fn); };
const GH = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const OPAQUE = 'opaquevalue' + 'Zq9Xw8Vu7Ts6';
const HEX = 'c0ffee'.repeat(10) + 'abcd';
assert.equal(HEX.length, 64);
// HEX stands for the bridge path secret. A process that holds it registers it, and every sink masks it by value;
// there is no generic hex rule.
(await import('../src/redaction.mjs')).registerSecret(HEX);
// Secrets first, then padding, then a token that starts `at` characters in, so a clip at that column cuts it in half.
const body = at => `Bearer ${OPAQUE} ${HEX} ` + 'x'.repeat(at - `Bearer ${OPAQUE} ${HEX} `.length - 1) + ' ' + GH + ' tail';
// Prefixes count as leaks: a parser or a clip can cut a secret short.
const leaks = text => [OPAQUE.slice(0, 8), HEX.slice(0, 8), GH.slice(0, 8)].filter(s => text.includes(s));
const assertClean = (label, text) => assert.deepEqual(leaks(String(text)), [], `${label} leaked ${JSON.stringify(leaks(String(text)))}: ${String(text).slice(0, 400)}`);

const fake = (name, source) => { const f = path.join(tmp, name); fs.writeFileSync(f, `#!/usr/bin/env node\n${source}\n`, { mode: 0o755 }); return f; };
const server = handler => new Promise(resolve => {
  const s = http.createServer(handler);
  s.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${s.address().port}`, close: () => new Promise(d => s.close(d)) }));
});
const field = `password=${OPAQUE} {"access_token":"${OPAQUE}"} cookie: sid=${OPAQUE} authorization: ${OPAQUE}`;

// Row 1: the shared helpers.
await rows(1, {
  async clip() {
    const { redactLogEntry } = await import('../src/redaction.mjs');
    assertClean('redactLogEntry', redactLogEntry('y'.repeat(16384 - 13) + ' ' + GH + ' tail'));
    const { safeDiagnostic } = await import('../src/diagnostic.mjs');
    assertClean('safeDiagnostic', safeDiagnostic(body(290), 300));
    // A key that a parser cut short is still a leak; a name that only begins the same way is not.
    for (const cut of ['SG' + '.' + 'aB3dE6gH9jK2mN5pQ8sT1v' + '.aB3dE6gH9j', 'hf' + '_' + 'aBcDeFgHiJkLmNoPqRsTuVwX']) assert.ok(!safeDiagnostic(`bad key ${cut}`).includes(cut.slice(-10)), cut);
    assert.equal(safeDiagnostic('hf_hub_download failed in msg.SG.rules'), 'hf_hub_download failed in msg.SG.rules');
    assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(safeDiagnostic('a\u0000b\u001b[31mc')));
  },
  async opaqueFields() {
    const { safeDiagnostic } = await import('../src/diagnostic.mjs');
    assertClean('safeDiagnostic opaque fields', safeDiagnostic(field, 2000));
    assertClean('safeDiagnostic JSON body', safeDiagnostic(JSON.stringify({ password: OPAQUE, access_token: OPAQUE, nested: { cookie: OPAQUE } }), 2000));
  },
  async quotedValueAtClipBoundary() {
    const { redactLogEntry } = await import('../src/redaction.mjs');
    // The quoted value spans the 16,384 clip; the closing quote is cut off, so masking after the clip would miss it.
    for (const pad of [0, 1, 2]) assertClean(`quoted boundary ${pad}`, redactLogEntry('y'.repeat(16384 - 11 - 10 + pad) + ` password="${OPAQUE} more words"`));
  },
  async parseJsonBodyNeverQuotesTheBody() {
    const { parseJsonBody } = await import('../src/diagnostic.mjs');
    for (const text of [GH + ' x', `glpat-${'a1b2c3d4e5'.repeat(2)} x`, `npm_${'a1b2c3d4e5'.repeat(3)} x`, `${HEX} x`, `${OPAQUE} x`]) {
      let message = '';
      try { parseJsonBody(text, 'body'); } catch (error) { message = error.message; }
      assert.match(message, /body is not valid JSON/);
      assert.ok(!message.includes(text.slice(0, 6)), `parse error quoted the body: ${message}`);
    }
  },
});

// Row 2: t3code stderr, ok:false and malformed output become the Error message and the delivery reason.
process.env.NODE_ENV = 'test';
const t3 = await import('../src/t3.mjs');
const withBin = (name, src) => { process.env.DALAN_T3CODE_BIN = fake(name, src); };
await rows(2, {
  async stderr() {
    withBin('t3-stderr', `process.stderr.write(${JSON.stringify(body(200))});process.exit(1);`);
    await assert.rejects(t3.callT3(['threads', 'list']), e => (assertClean('t3 stderr error', e.message), true));
  },
  async okFalse() {
    withBin('t3-okfalse', `process.stdout.write(JSON.stringify({ok:false,error:{code:'X',message:${JSON.stringify(body(200))}}}));`);
    await assert.rejects(t3.callT3(['threads', 'list']), e => (assertClean('t3 ok:false error', e.message), true));
  },
  async malformedSuccess() {
    withBin('t3-malformed', `process.stdout.write(${JSON.stringify(`${HEX} ${OPAQUE}`)});`);
    await assert.rejects(t3.callT3(['threads', 'list']), e => (assertClean('t3 malformed output', e.message), true));
  },
  async metadataLookup() {
    await assert.rejects(t3.inspectMetadata('thread-1', async () => { throw new Error(body(200)); }), e => (assertClean('inspectMetadata', e.message), /metadata lookup/.test(e.message)));
  },
  async deliveryReason() {
    withBin('t3-deliver', `const a=process.argv.slice(2).join(' ');if(a.includes('inspect')){process.stdout.write(JSON.stringify({ok:true,data:{thread:{id:'thread-1',status:'active'},runtime:{environmentId:'env-1'}}}));}else{process.stderr.write(${JSON.stringify(body(200))});process.exit(1);}`);
    const meta = await t3.deliverT3('thread-1', 'env-1', 'evt-1', 'hello');
    assert.equal(meta.state, 'ambiguous', JSON.stringify(meta).slice(0, 200));
    assertClean('deliverT3 reason', meta.reason);
  },
});

// Row 4: an MCP response becomes a thrown error that `dalan try` prints.
const { openSession } = await import('../src/demo-worker.mjs');
const { describeTryError } = await import('../src/try.mjs');
const mcp = (respond) => server(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const message = JSON.parse(raw);
  const [status, text, headers] = respond(message) ?? [200, JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-11-25' } }), {}];
  res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(text);
});
const failsWith = async (respond, check) => {
  const s = await mcp(respond);
  try { const call = await openSession(s.url + '/mcp', 'token'); await call('tool', {}); assert.fail('openSession should fail'); }
  catch (error) { if (error.code === 'ERR_ASSERTION') throw error; check(error); }
  finally { await s.close(); }
};
await rows(4, {
  async httpStatus() { await failsWith(() => [500, body(185)], e => { assertClean('http 500', e.message); assert.match(e.message, /HTTP 500/); }); },
  async opaqueFieldsInStatusBody() { await failsWith(() => [500, field], e => assertClean('http 500 fields', e.message)); },
  async initializeWithoutProtocolVersion() {
    await failsWith(m => m.method === 'initialize' ? [200, JSON.stringify({ jsonrpc: '2.0', id: 1, result: { note: body(100) } })] : null,
      e => { assertClean('initialize', e.message); assert.match(e.message, /initialize returned no protocol version/); });
  },
  async initializeMalformedJson() { await failsWith(m => m.method === 'initialize' ? [200, `${HEX} ${OPAQUE}`] : null, e => assertClean('initialize json', e.message)); },
  async toolErrorResult() {
    await failsWith(m => m.method === 'tools/call' ? [200, JSON.stringify({ jsonrpc: '2.0', id: 2, result: { isError: true, content: [{ type: 'text', text: `${field} ${body(100)}` }] } })]
      : m.method === 'notifications/initialized' ? [202, ''] : null, e => { assertClean('tool error', e.message); assert.match(e.message, /^tool failed/); });
  },
  async toolMalformedResult() {
    await failsWith(m => m.method === 'tools/call' ? [200, JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: `${HEX} ${OPAQUE}` }] } })]
      : m.method === 'notifications/initialized' ? [202, ''] : null, e => assertClean('tool result json', e.message));
  },
  async printedTryError() {
    assertClean('dalan try output (child stderr)', await describeTryError(new Error(`dalan serve failed: ${body(400)} ${field}`), { started: false, shellCli: 'dalan' }));
  },
});

// Row 4b: `dalan try` child stderr at Error construction, and the saved server.log.
const { runTry } = await import('../src/try.mjs');
const { listenFixtureLoopback } = await import('../src/test-support/port.mjs');
const preload = mode => { const f = path.join(tmp, `preload-${mode}.cjs`); fs.writeFileSync(f, `if (process.argv[1].endsWith(${JSON.stringify(mode)})) { const a = ${JSON.stringify(`password=${OPAQUE} Bearer ${OPAQUE} ${HEX} `)}; process.stderr.write(a + ${JSON.stringify(GH.slice(0, 12))}); setTimeout(() => { process.stderr.write(${JSON.stringify(GH.slice(12))} + '\\n'); if (${JSON.stringify(mode)} === 'dalan.mjs') process.exit(1); }, 60); }\n`); return f; };
await rows('4b', {
  async dalanChildStderrInError() {
    const home = path.join(tmp, 'try-a');
    await assert.rejects(runTry({ argv: ['--home', home], env: { PATH: process.env.PATH, NODE_OPTIONS: `--require ${preload('dalan.mjs')}` }, out: { write() {} }, input: new PassThrough(), pickPort: async () => 23456, errorContext: {} }),
      e => (assertClean('runTry error', e.message), assert.match(e.message, /dalan init .* failed/), true));
  },
  async serverLogIsSanitized() {
    const home=path.join(tmp,'try-b'), blocker=net.createServer();
    const port=await listenFixtureLoopback(blocker);
    try {
      await assert.rejects(runTry({ argv: ['--home', home, '--port', String(port)], env: { PATH: process.env.PATH, NODE_OPTIONS: `--require ${preload('server.mjs')}` }, out: { write() {} }, input: new PassThrough(), pickPort: async () => port, errorContext: {} }));
    } finally { blocker.close(); }
    const log = fs.readFileSync(path.join(home, 'server.log'), 'utf8');
    assert.ok(log.includes('[redacted secret]'), `the server output should be in the log: ${log.slice(0, 200)}`);
    assertClean('server.log', log);
  },
});

await rows('5 support status', {
  async actualCliUsesOnlyItsExistingLocalStatusRead() {
    const { spawnSync } = await import('node:child_process');
    const preload = path.join(tmp,'support-fixture.cjs');
    // The CLI starts for real, but the admin socket, response and failure are
    // all in memory. Record startup file calls and prohibit any extra I/O.
    fs.writeFileSync(preload, `
      const {EventEmitter}=require('node:events');
      const fs=require('node:fs'), http=require('node:http'), net=require('node:net'), https=require('node:https');
      const {syncBuiltinESMExports}=require('node:module');
      const body=process.env.FIXTURE_STATUS, scenario=process.env.FIXTURE_SCENARIO;
      const support=process.argv.includes('--support');
      let statusReads=0, extra=0;
      const startup=[];
      const deny=()=>{extra++;throw Error('fixture attempted extra I/O');};
      for(const method of ['accessSync','existsSync','lstatSync','statSync','readdirSync','readFileSync','openSync','readlinkSync','realpathSync']) {
        const original=fs[method];
        const wrap=(name,fn)=>function(...args) {
          if(statusReads&&support)return deny();
          if(!statusReads)startup.push([name,String(args[0])]);
          return Reflect.apply(fn,this,args);
        };
        const replacement=wrap(method,original);
        if(original.native)replacement.native=wrap(method+'.native',original.native);
        fs[method]=replacement;
      }
      net.connect=net.createConnection=http.get=https.get=https.request=globalThis.fetch=deny;
      http.request=(options,respond)=>{
        if(++statusReads!==1||options.path!=='/status'||options.method!=='GET'||typeof options.socketPath!=='string'||
          options.hostname!==undefined||options.host!==undefined||options.port!==undefined)return deny();
        const req=new EventEmitter();
        req.setTimeout=()=>req;
        req.end=data=>{
          if(data!=='')return deny();
          queueMicrotask(()=>{
            if(scenario==='socket_failed') {
              req.emit('error',Object.assign(Error('private fixture socket path'),{syscall:'connect',code:'ENOENT'}));
              return;
            }
            const res=new EventEmitter();
            res.statusCode=scenario==='http_failed'?503:200;
            respond(res);
            res.emit('data',scenario==='bad_json'?'private fixture invalid response':body);
            res.emit('end');
          });
        };
        return req;
      };
      syncBuiltinESMExports();
      process.on('exit',()=>fs.writeSync(3, JSON.stringify({statusReads,extra,startup})));
    `);
    // The CLI child buckets these against its own Date.now(); base them on the filesystem clock both
    // processes share, not this process's Date.now() (a shifted-clock probe moves only the latter).
    const ago = minutes => { const probe=path.join(tmp,'clock-probe'); fs.writeFileSync(probe,''); return new Date(fs.statSync(probe).mtimeMs-minutes*60_000).toISOString(); };
    const payload={version:'2.3.4',paused:false,default_worker:null,dispatch:{scope:'none',state:'full',free_lanes:0},
      owner_alert_channel:'t3',owner_attention:{state:'written',items:[{path:'/private/fixture'}]},subscription:{state:'active',principal:'fixture-private-principal'},
      priority_counts_scope:'global',priority_counts:{normal:{queued:7},background:{queued:2}},claimed_outer_count:2,max_claimed_outer_assignments:8,
      last_claim_at:ago(1), last_start_at:ago(1), pause_reason:'fixture-private-pause',
      by_worker:{'fixture-private-worker':{report:'fixture-private-text'}}, url:'https://fixture.invalid/not-for-support'};
    const expected={
      schema_version:1,read_state:'available',server_version:'2.3.4',profile_kind:'named_worker',
      route:{status_transport:'local_admin_socket',owner_alert:'t3',public_kind:'unknown'},
      capacity:{queued_global:9,claimed_default_scope:2,free_lanes_default_scope:0,max_claims_per_lane:8},
      timing:{last_verified_pickup:'under_5m',last_verified_start:'unknown'},
      health:{bridge:'running',dispatch:'full',subscription:'active',owner_attention:'written'},
    };
    const unavailable={
      schema_version:1,read_state:'unavailable',server_version:'unknown',profile_kind:'unknown',
      route:{status_transport:'local_admin_socket',owner_alert:'unknown',public_kind:'unknown'},
      capacity:{queued_global:null,claimed_default_scope:null,free_lanes_default_scope:null,max_claims_per_lane:null},
      timing:{last_verified_pickup:'unknown',last_verified_start:'unknown'},
      health:{bridge:'unknown',dispatch:'unknown',subscription:'unknown',owner_attention:'unknown'},
    };
    const run=(args,scenario='ok',fixture=payload)=>{
      const raw=spawnSync(process.execPath,['--require',preload,path.join(repo,'bin/dalan.mjs'),'status',...args],{
        env:{HOME:tmp,DALAN_HOME:tmp,XDG_CONFIG_HOME:path.join(tmp,'config'),XDG_DATA_HOME:path.join(tmp,'data'),
          PATH:process.env.PATH,FIXTURE_STATUS:JSON.stringify(fixture),FIXTURE_SCENARIO:scenario},
        encoding:'utf8',stdio:['ignore','pipe','pipe','pipe'],timeout:10_000,
      });
      if(raw.error)throw raw.error;
      return {...raw,observed:JSON.parse(raw.output[3])};
    };
    const ordinary=run(['--json']);
    assert.equal(ordinary.status,0,ordinary.stderr);
    // Ordinary status appends only its local read-outs (shipped caller routes, wake, trust); the bridge's own fields stay unchanged.
    const {caller_routes,wake,trust,...bridgeFields}=JSON.parse(ordinary.stdout);
    assert.ok(Array.isArray(caller_routes)&&wake&&trust,'ordinary status keeps its local read-outs');
    assert.deepEqual(bridgeFields,payload,'ordinary status is unchanged');
    const safe=run(['--support','--json']);
    assert.equal(safe.status,0,safe.stderr);
    assert.equal(safe.stderr,'');
    assert.deepEqual(JSON.parse(safe.stdout),expected);
    assert.deepEqual(safe.observed,{statusReads:1,extra:0,startup:ordinary.observed.startup});
    assert.doesNotMatch(safe.stdout,/fixture-private|fixture\.invalid|last_claim_at/);
    for(const scenario of ['socket_failed','http_failed','bad_json']) {
      const refused=run(['--json','--support'],scenario);
      assert.equal(refused.status,1,scenario);
      assert.equal(refused.stderr,'',scenario);
      assert.deepEqual(JSON.parse(refused.stdout),unavailable,scenario);
      assert.deepEqual(refused.observed,{statusReads:1,extra:0,startup:ordinary.observed.startup},scenario);
    }
    for(const [minutes,bucket] of [[8,'5m_to_1h'],[90,'1h_to_24h'],[1550,'24h_or_more']]) {
      const sample=run(['--support','--json'],'ok',{...payload,last_claim_at:ago(minutes)});
      assert.equal(sample.status,0,sample.stderr);
      assert.equal(JSON.parse(sample.stdout).timing.last_verified_pickup,bucket);
    }
    const broken={version:'2.3.4+fixture-private',paused:'false',default_worker:'fixture-private-worker',
      dispatch:{scope:'dot',state:'/private/home',free_lanes:-1}, subscription:{state:['active']},
      owner_alert_channel:'/private/socket',owner_attention:{state:'https://fixture.invalid/private'},
      claimed_outer_count:10001,max_claimed_outer_assignments:1.5,
      priority_counts_scope:'global',priority_counts:{normal:{queued:'0'},background:{queued:3}},
      last_claim_at:ago(-60),last_worker_call_at:ago(1)};
    const malformed=run(['--support','--json'],'ok',broken);
    assert.equal(malformed.status,0,malformed.stderr);
    assert.deepEqual(JSON.parse(malformed.stdout),{...unavailable,read_state:'available'});
    const newline=run(['--support','--json'],'ok',{version:'2.3.4\\n',
      priority_counts_scope:'global',priority_counts:{normal:{queued:0},background:{queued:0}}});
    assert.equal(newline.status,0,newline.stderr);
    const checked=JSON.parse(newline.stdout);
    assert.equal(checked.server_version,'unknown');
    assert.equal(checked.capacity.queued_global,0);
    const bad=run(['--support','--json','--request','fixture-private-id']);
    assert.equal(bad.status,1);
    assert.equal(bad.stdout,'');
    assert.match(bad.stderr,/usage: dalan status --support --json/);
    assert.doesNotMatch(bad.stderr,/fixture-private-id/);
    assert.equal(bad.observed.statusReads,0);
  },
});

// Row 5: a malformed health response reaches stderr, ntfy and the saved failure state.
if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
console.log('PASS diagnostics redaction');
