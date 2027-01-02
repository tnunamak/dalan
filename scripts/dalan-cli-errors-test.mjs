// A first-time user's errors: each names what failed, the specific cause and the exact next command, and exits non-zero.
// The bridge is absent or a small stand-in on the admin socket, so the test needs no running server.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { adminSocketPath, ensureAdminSocketDir } from '../src/admin-socket.mjs';
import { defaultPath } from '../src/paths.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-err-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const realHome = path.join(tmp, 'h');
const trial = path.join(realHome, '.local/share/dalan-trial');
fs.mkdirSync(trial, { recursive: true });
fs.writeFileSync(path.join(trial, '.dalan-trial'), '');
// `dalan` on PATH is this checkout's bin, as after an npm install, so the commands the CLI prints read `dalan …`.
const binDir = path.join(tmp, 'bin');
fs.mkdirSync(binDir);
fs.symlinkSync(path.resolve('bin/dalan.mjs'), path.join(binDir, 'dalan'));
const env = extra => { const e = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}`, HOME: realHome, NO_COLOR: '1', ...extra }; for (const k of ['DALAN_HOME', 'DALAN_CONSUMER', 'npm_command', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID']) if (!(k in extra)) delete e[k]; return e; };
const dalan = (args, extra = { DALAN_HOME: trial }, input) => spawnSync(process.execPath, ['bin/dalan.mjs', ...args], { env: env(extra), encoding: 'utf8', input });
const dataRoot = dalan(['paths', '--data-root']).stdout.trim();
const job = path.join(tmp, 'first-job.json');
fs.writeFileSync(job, JSON.stringify({ schema_version: 1, request_id: 'req_errors_test_0001', brief: 'Report the exact phrase: hi.', inputs: [], expected_output: 'hi', execution_scope: 'read-only' }));
const quote = value => `'${value}'`;

test('a failed service command with --json prints one JSON error',()=>{
  const run=dalan(['service','status','--json','--no-such-option']);
  assert.equal(run.status,1);
  assert.equal(run.stdout,'');
  const lines=run.stderr.trim().split('\n');
  assert.equal(lines.length,1,run.stderr);
  const error=JSON.parse(lines[0]);
  assert.equal(error.kind,'local');
  assert.match(error.error,/no-such-option/);
  assert.match(dalan(['service','status','--no-such-option']).stderr,/^dalan: service: /,'without --json it stays a sentence');
});

test('a blank operator key is reported before trying the bridge',()=>{
  // The CLI resolves the key through defaultPath, so the test writes where it reads, and removes the folder it made.
  const file=defaultPath(trial,'.config/dot-bridge/operator.key'), dir=path.dirname(file);
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  fs.writeFileSync(file,' \n',{mode:0o600,flag:'wx'});
  try {
    const run=dalan(['grants']);
    assert.equal(run.status,1,run.stderr);
    assert.match(run.stderr,/operator key file is empty:/);
    assert.ok(run.stderr.includes(file),run.stderr);
    assert.doesNotMatch(run.stderr,/cannot reach the bridge/);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('a command that needs an installation says that there is none and how to install, and writes nothing', () => {
  const empty=fs.mkdtempSync(path.join(tmp,'not-installed-')), config=path.join(empty,'.config/dalan');
  const commands=[['connect','start','--worker','muse'],['connect','pending'],['connect','approve','CODE','--worker','muse'],['worker','allow','muse','you/shop']];
  // What an install that stopped early leaves behind is not an installation.
  fs.mkdirSync(path.join(config,'route-installs'),{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(config,'route-installs/x.json.lock.sqlite'),'');
  const before=fs.readdirSync(empty,{recursive:true}).sort();
  for(const args of commands) {
    const run=dalan(args,{DALAN_HOME:empty});
    assert.equal(run.status,1,run.stderr);
    assert.ok(run.stderr.startsWith(`dalan: Dalan is not installed here: there is no bridge in ${empty}\ndalan: fix: install it: `),run.stderr);
    assert.match(run.stderr,/ service install --worker NAME\n/);
    assert.doesNotMatch(run.stderr,/ENOENT|operator\.key|repos-only/);
    const json=JSON.parse(dalan([...args,'--json'],{DALAN_HOME:empty}).stderr);
    assert.equal(json.kind,'local');
    assert.match(json.error,/^Dalan is not installed here/);
  }
  assert.deepEqual(fs.readdirSync(empty,{recursive:true}).sort(),before);
  // An installation with a lost or unsafe key file, or with no list of workers, is another problem and keeps its own message.
  fs.writeFileSync(path.join(config,'env'),'BRIDGE_PATH_SECRET=fixture\n',{mode:0o600});
  assert.match(dalan(['connect','pending'],{DALAN_HOME:empty}).stderr,/ENOENT.*operator\.key/);
  assert.match(dalan(['worker','allow','muse','you/shop'],{DALAN_HOME:empty}).stderr,/no seeded repos-only policy/);
  fs.writeFileSync(path.join(config,'operator.key'),'fixture\n',{mode:0o644});fs.chmodSync(path.join(config,'operator.key'),0o644);
  assert.match(dalan(['connect','pending'],{DALAN_HOME:empty}).stderr,/operator key must be mode 0600/);
});

test('a full disk is said in plain words, with the raw text beside it', () => {
  const home=fs.mkdtempSync(path.join(tmp,'disk-full-')), preload=path.join(home,'full.mjs');
  // Every file made below this home fails as it does on a full disk.
  fs.writeFileSync(preload,`import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
for (const name of ['openSync','writeFileSync','mkdirSync']) { const real=fs[name]; fs[name]=(file,...rest)=>{ if(name!=='openSync'||/[wa]/.test(String(rest[0]))) if(String(file).startsWith(${JSON.stringify(path.join(home,'new'))})) throw Object.assign(new Error('ENOSPC: no space left on device, write'),{code:'ENOSPC'}); return real(file,...rest); }; }
syncBuiltinESMExports();`);
  const env={DALAN_HOME:path.join(home,'new'),NODE_OPTIONS:`--import=${preload}`};
  const init=['init','--public-url','https://dalan.example','--worker','local'];
  const run=dalan(init,env);
  assert.equal(run.status,1,run.stderr);
  assert.match(run.stderr,/dalan: the disk is full, so Dalan could not finish\. Free some space on it, then run the command again\. \(ENOSPC: no space left on device, write\)/);
  assert.equal(JSON.parse(dalan([...init,'--json'],env).stderr).kind,'local');
});

test('a stopped trial bridge is reported as not running, with the command that starts it', () => {
  for (const args of [['status'], ['submit', '--file', job, '--consumer', 'owner-digest']]) {
    const run = dalan(args);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /^dalan: cannot reach the bridge: the trial bridge in .* is not running \(connect (ENOENT|ECONNREFUSED) /m, args[0]);
    assert.ok(run.stderr.includes(`dalan try --home ${quote(trial)}`), run.stderr);
  }
  const json = JSON.parse(dalan(['status', '--json']).stderr);
  assert.equal(json.kind, 'transport');
  assert.match(json.fix.join('\n'), /dalan try --home/);
});

test('a socket file with no listener is reported the same way', () => {
  fs.mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  const sock = adminSocketPath(dataRoot);
  ensureAdminSocketDir(sock);
  try {
    // A process that exits while listening leaves its socket file behind, as a stopped bridge does.
    const listener = spawnSync(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(sock)},()=>process.exit(0))`]);
    assert.equal(listener.status, 0, 'fixture listener could not bind the admin socket');
    assert(fs.statSync(sock).isSocket(), 'fixture listener left a socket file behind');
    const run = dalan(['status']);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /cannot reach the bridge: the trial bridge in .* is not running \(connect ECONNREFUSED /);
  } finally { fs.rmSync(sock, { force: true }); }
});

test('a home that is not a trial home names DALAN_HOME and the setup guide instead', () => {
  const other = path.join(tmp, 'manual');
  fs.mkdirSync(other);
  const run = dalan(['status'], { DALAN_HOME: other });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^dalan: cannot reach the bridge: no bridge is running for DALAN_HOME=/m);
  assert.match(run.stderr, /docs\/manual-setup\.md#owner-and-requester-setup/);
});

test('a recorded installed home gets service status advice, not manual setup advice', () => {
  const installed = path.join(tmp, 'recorded');
  const config = path.join(tmp, 'recorded-config');
  fs.mkdirSync(path.join(installed, '.config'), { recursive: true });
  fs.mkdirSync(path.join(config, 'dalan'), { recursive: true });
  fs.writeFileSync(path.join(config, 'dalan', 'home'), installed + '\n');
  for (const extra of [{ XDG_CONFIG_HOME: config }, { XDG_CONFIG_HOME: config, DALAN_HOME: installed }]) {
    const run = dalan(['status'], extra);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /the installed Dalan is not running/);
    assert.match(run.stderr, /dalan service status/);
    assert.doesNotMatch(run.stderr, /docs\/manual-setup/);
  }
});

test('wait rejects too many IDs, several with --for-checks, and drained with an ID', () => {
  const many = dalan(['wait', ...Array.from({ length: 21 }, (_, n) => `req_many_${n}`)]);
  assert.equal(many.status, 1);
  assert.match(many.stderr, /at most 20 request IDs/);
  const checks = dalan(['wait', '--for-checks', 'req_first_0001', 'req_second_0002']);
  assert.equal(checks.status, 1);
  assert.match(checks.stderr, /--for-checks takes one request ID/);
  const drained = dalan(['wait', '--drained', 'req_first_0001']);
  assert.equal(drained.status, 1);
  assert.match(drained.stderr, /wait --drained takes no request ID/);
});

test('an unknown request ID names the ID and the command that lists your jobs', () => {
  for (const command of ['get', 'wait']) {
    const run = dalan([command, 'nope-123']);
    assert.equal(run.status, 1, command);
    assert.match(run.stderr, /^dalan: no job "nope-123" in this bridge home: /m, command);
    assert.match(run.stderr, /list your jobs with: dalan inbox --all$/m, command);
    assert.doesNotMatch(run.stderr, /ENOENT|receipts\//, command);
    const json = JSON.parse(dalan([command, 'nope-123', '--json']).stderr);
    assert.equal(json.code, 'unknown_request');
  }
  const short = dalan(['get', 'nope']);
  assert.equal(short.status, 1);
  assert.match(short.stderr, /^dalan: invalid request ID "nope": /m);
});

test('submit names a missing job file, bad JSON and a missing field, with what to do next', () => {
  const none = dalan(['submit']);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /^dalan: submit needs a job: pass --file PATH, --stdin or --brief TEXT/m);
  assert.match(none.stderr, /dalan submit --worker local --execution none --consumer owner-digest --file first-job\.json/);

  const missing = dalan(['submit', '--file', path.join(tmp, 'nothing.json')]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^dalan: cannot read the job file ".*nothing\.json": no such file/m);
  assert.doesNotMatch(missing.stderr, /ENOENT: /);

  const bad = path.join(tmp, 'bad.json');
  fs.writeFileSync(bad, '{"request_id":');
  const malformed = dalan(['submit', '--file', bad]);
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /^dalan: the job file ".*bad\.json" is not valid JSON: /m);
  assert.match(malformed.stderr, /run the same dalan submit command again/);
  assert.match(dalan(['submit', '--stdin'], undefined, '{').stderr, /^dalan: the job on standard input is not valid JSON: /m);

  const noId = path.join(tmp, 'noid.json');
  fs.writeFileSync(noId, '{"brief":"hi","inputs":[]}');
  const field = dalan(['submit', '--file', noId]);
  assert.equal(field.status, 1);
  assert.match(field.stderr, /^dalan: the job has no valid request_id: /m);
  assert.match(field.stderr, /randomUUID/);

  const noInputs = path.join(tmp, 'noinputs.json');
  fs.writeFileSync(noInputs, '{"request_id":"req_errors_test_0002"}');
  assert.match(dalan(['submit', '--file', noInputs]).stderr, /^dalan: the job has no inputs array: [^\n]*\ndalan: fix: add "inputs": \[\]/m);
});

test('an unknown option names the option and the help command', () => {
  for (const args of [['status', '--bogus'], ['submit', '--file', job, '--bogus'], ['get', 'req_errors_test_0001', '--bogus'], ['wait', 'req_errors_test_0001', '--bogus']]) {
    const run = dalan(args);
    assert.equal(run.status, 1, args.join(' '));
    assert.equal(run.stderr.split('\n')[0], `dalan: ${args[0]}: unknown option "--bogus". See the options with: dalan ${args[0]} --help`);
  }
});

test('doctor runs with no bridge home selected and reports that as one finding with the fix', () => {
  for (const extra of [{}, { DALAN_HOME: '' }]) {
    const run = dalan(['doctor', '--all'], extra);
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /DALAN_HOME is not set, so/);
    // The layer's indented fix line (M-096) is that finding's remedy, not a second finding.
    const findings = run.stdout.split('\n').filter(line => /bridge home/.test(line) && !/^ +fix \(owner\): /.test(line));
    assert.equal(findings.length, 1, run.stdout);
    assert.match(run.stdout, /^ {4}fix \(owner\): export DALAN_HOME=DIR for a bridge home, or run: dalan try$/m);
    assert.match(findings[0], /^WARNING: no bridge home selected: DALAN_HOME is not set/);
    assert.ok(run.stdout.includes(`export DALAN_HOME=${quote(trial)}`), run.stdout);
    assert.match(run.stdout, /^host executor: /m);
    const json = JSON.parse(dalan(['doctor', '--json'], extra).stdout);
    assert.equal(json.bridge_home.selected, false);
    assert.match(json.bridge_home.fix, /export DALAN_HOME=/);
  }
});

test('doctor reports disabled host checks as optional, not as a failure', { skip: process.platform !== 'linux' }, () => {
  const run = dalan(['doctor', '--all'], { DALAN_HOME: '', DALAN_HOST_CHECKS: '' });
  assert.equal(run.status, 0, run.stderr);
  const line = run.stdout.split('\n').find(entry => /^host executor: /.test(entry));
  assert.match(line, /off \(optional: only jobs that run checks on this computer need it; a first job does not\)/);
  assert.doesNotMatch(run.stdout, /not ready \(resource_limits_unavailable: host checks are disabled/);
  const json = JSON.parse(dalan(['doctor', '--json'], { DALAN_HOME: '', DALAN_HOST_CHECKS: '' }).stdout);
  assert.match(json.host_executor.reason, /^resource_limits_unavailable: host checks are disabled/, '--json keeps the reason');
  assert.equal(json.host_executor.ready, false);
  assert.equal(json.host_executor.checks_disabled, true);
});

test('a wait that times out says the job is still open and how to keep waiting, and exits 124', async () => {
  // A stand-in bridge on the admin socket that answers every wait with a timeout, as the real bridge does.
  const home = path.join(tmp, 'waiting');
  fs.mkdirSync(home);
  const root = spawnSync(process.execPath, ['bin/dalan.mjs', 'paths', '--data-root'], { env: env({ DALAN_HOME: home }), encoding: 'utf8' }).stdout.trim();
  const id = 'req_errors_wait_0001';
  fs.mkdirSync(path.join(root, 'receipts'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(root, 'receipts', `${createHash('sha256').update(id).digest('hex')}.json`), JSON.stringify({ request_id: id, token: 't', body: '{}', delivery: 'none' }), { mode: 0o600 });
  const server = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ status: 'timeout', report_summary: null, blocker_text: null, artifact_ids: [] })); });
  await new Promise(resolve => server.listen(path.join(root, 'admin.sock'), resolve));
  try {
    const run = await new Promise(resolve => {
      const child = spawn(process.execPath, ['bin/dalan.mjs', 'wait', id, '--timeout', '2'], { env: env({ DALAN_HOME: home }) });
      let stdout = '', stderr = '';
      child.stdout.on('data', b => { stdout += b; });
      child.stderr.on('data', b => { stderr += b; });
      child.on('close', code => resolve({ code, stdout, stderr }));
    });
    assert.equal(run.code, 124);
    assert.equal(JSON.parse(run.stdout).status, 'timeout');
    assert.match(run.stderr, new RegExp(`^dalan: wait timed out after 2 s: job ${id} is not finished yet`, 'm'));
    assert.ok(run.stderr.includes(`dalan wait ${id} --timeout 3600`), run.stderr);
    assert.ok(run.stderr.includes(`dalan get ${id}`), run.stderr);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('a one-dash request ID reaches each command as data, not an option', async () => {
  const home=path.join(tmp,'dash');
  fs.mkdirSync(home);
  const opts={DALAN_HOME:home,DALAN_NO_FOLLOW:'1'};
  const root=path.join(home,'.local/share/dalan');
  const config=path.join(home,'.config/dalan');
  fs.mkdirSync(path.join(root,'receipts'),{recursive:true,mode:0o700});
  fs.mkdirSync(config,{recursive:true,mode:0o700});
  const id='-fixture-request', second='-fixture-second';
  for(const request of [id,second]) {
    fs.writeFileSync(path.join(root,'receipts',createHash('sha256').update(request).digest('hex')+'.json'),
      JSON.stringify({request_id:request,token:'fixture-owner'}),{mode:0o600});
  }
  fs.writeFileSync(path.join(config,'operator.key'),'fixture-operator',{mode:0o600});
  const seen=[];
  const server=http.createServer((req,res)=>{
    let text='';
    req.setEncoding('utf8');
    req.on('data',part=>{text+=part;});
    req.on('end',()=>{
      seen.push([req.method,req.url,text?JSON.parse(text):null,req.headers['x-owner-capability']??req.headers['x-operator-key']]);
      res.setHeader('content-type','application/json');
      const response=req.url==='/owner-mark-read'?{marked:2,results:[]}:
        {request_id:id,status:'finished',apply:{state:'applying'},owner_report_exact:true,report:{receipt_id:'fixture-receipt'},
          result_delivery:{event_id:'fixture-event',report_receipt_id:'fixture-receipt'},
          thread_id:'fixture-thread',environment_id:'fixture-environment',delivery_mode:'t3:fixture-thread'};
      res.end(JSON.stringify(response));
    });
  });
  const socket=adminSocketPath(root);
  ensureAdminSocketDir(socket);
  await new Promise(resolve=>server.listen(socket,resolve));
  try {
    const run=args=>new Promise(resolve=>{
      const child=spawn(process.execPath,['bin/dalan.mjs',...args],{env:env(opts)});
      let stdout='',stderr='';
      child.stdout.on('data',b=>{stdout+=b;});
      child.stderr.on('data',b=>{stderr+=b;});
      child.on('close',status=>resolve({status,stdout,stderr}));
    });
    for(const args of [
      ['get','--peek','--json',id],
      ['wait','--timeout','2',id,'--json'],
      ['note','--json',id,'fixture note'],
      ['abandon',id,'--reason','fixture reason','--json'],
      ['decide',id,'accepted','--note','fixture decision','--json'],
      ['integrate',id,'--revision','a'.repeat(40),'--receipt','example/repo@fixture','--reason','fixture integration','--json'],
      ['apply','--release',id,'--json'],
      ['acknowledge-result','--event','fixture-event',id,'--receipt','fixture-receipt','--json'],
      ['cancel-if-queued','--command-key','fixture-key',id,'--json'],
      ['status','--request',id,'--json'],
    ]) {
      const result=await run(args);
      assert.equal(result.status,0,result.stderr);
      assert.equal(JSON.parse(result.stdout).request_id,id);
    }
    const inbox=await run(['inbox','--mark-read',id,'--json',second]);
    assert.equal(inbox.status,0,inbox.stderr);
    assert.deepEqual(JSON.parse(inbox.stdout),{marked:2,requested:2});
    for(const [args,error] of [
      [['apply','--dir','--release',id,'--json'],/--dir requires a path/],
      [['apply','--dir','--json',id],/--dir requires a path/],
      [['apply','--dir','fixture','--dir','--release',id,'--json'],/--dir requires a path/],
      [['apply',id,'fixture-extra','--json'],/unexpected argument/],
      [['apply',id,second,'--json'],/unexpected argument/],
      [['inbox','--mark-read',id,'--unknown-option','--json'],/unknown option/],
      [['inbox','--mark-read',id,'--producer','--unknown-option','--json'],/invalid --producer/],
    ]) {
      const result=await run(args);
      assert.equal(result.status,1,args.join(' '));
      assert.match(JSON.parse(result.stderr).error,error);
    }
    for(const args of [
      ['apply','--release','--unknown-option','--json'],
      ['acknowledge-result','--unknown-option','--event','fixture-event','--receipt','fixture-receipt','--json'],
      ['cancel-if-queued','-x','--json'],
      ['status','--request','--unknown-option','--json'],
      ['inbox','--mark-read','--unknown-option','--json'],
      ['get','--peek','--unknown-option','--json'],
      ['wait','--timeout','2','--json'],
      ['note','--json','--unknown-option','text'],
    ]) {
      const result=await run(args);
      assert.equal(result.status,1,args.join(' '));
      assert.match(JSON.parse(result.stderr).error,/unknown option|needs a request ID|accepts only --json|usage:|--mark-read needs request IDs/);
    }
    // A program without a name only looks: nobody has read the result.
    assert.deepEqual(seen,[
      ['GET',`/get?id=${id}&peek=1`,null,'fixture-owner'],
      ['GET',`/wait?id=${id}&timeout=2&peek=1`,null,'fixture-owner'],
      // A finished wait reads the job once more for its verification evidence.
      ['GET',`/get?id=${id}&peek=1`,null,'fixture-owner'],
      ['POST','/note',{id,text:'fixture note'},'fixture-owner'],
      ['POST','/abandon',{id,reason:'fixture reason'},'fixture-operator'],
      ['POST','/decide',{id,decision:'accepted',note:'fixture decision'},'fixture-owner'],
      ['POST','/lifecycle',{id,type:'integrated',revision:'a'.repeat(40),receipt:'example/repo@fixture',reason:'fixture integration'},'fixture-operator'],
      ['GET',`/get?id=${id}`,null,'fixture-owner'],
      ['POST','/decide',{id,decision:'applied',phase:'release',force:true,reason:'released by the owner (dalan apply --release)',via:'apply'},'fixture-owner'],
      ['GET',`/get?id=${id}&peek=1`,null,'fixture-owner'],
      ['POST','/result-ack',{id,event_id:'fixture-event',report_receipt_id:'fixture-receipt',
        thread_id:'fixture-thread',environment_id:'fixture-environment'},'fixture-owner'],
      ['POST','/cancel-if-queued',{id,command_key:'fixture-key'},'fixture-owner'],
      ['GET',`/get?id=${id}&peek=1`,null,'fixture-owner'],
      ['POST','/owner-mark-read',{items:[{id,capability:'fixture-owner'},{id:second,capability:'fixture-owner'}]},undefined],
    ]);
  } finally { await new Promise(resolve=>server.close(resolve)); }
});

test('get takes one ID: a second ID or an extra word is refused before anything is read', async () => {
  const home=path.join(tmp,'get-one');
  fs.mkdirSync(home);
  const opts={DALAN_HOME:home,DALAN_NO_FOLLOW:'1'};
  const root=path.join(home,'.local/share/dalan');
  const config=path.join(home,'.config/dalan');
  fs.mkdirSync(path.join(root,'receipts'),{recursive:true,mode:0o700});
  fs.mkdirSync(config,{recursive:true,mode:0o700});
  // Invented jobs; the one-dash ID is a valid request ID that reads as data, not an option.
  const first='req_get_one_fixture_a', second='req_get_one_fixture_b', dash='-get-one-fixture';
  const message='amsg_00000000-0000-4000-8000-000000000001';
  for(const request of [first,second,dash]) {
    fs.writeFileSync(path.join(root,'receipts',createHash('sha256').update(request).digest('hex')+'.json'),
      JSON.stringify({request_id:request,token:'fixture-owner'}),{mode:0o600});
  }
  fs.writeFileSync(path.join(config,'operator.key'),'fixture-operator',{mode:0o600});
  // A stand-in bridge that records every call and answers with the job the call asked for.
  const seen=[];
  const server=http.createServer((req,res)=>{
    seen.push([req.method,req.url]);
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({request_id:new URL(req.url,'http://bridge.invalid').searchParams.get('id'),status:'running'}));
  });
  const socket=adminSocketPath(root);
  ensureAdminSocketDir(socket);
  await new Promise(resolve=>server.listen(socket,resolve));
  try {
    const run=args=>new Promise(resolve=>{
      const child=spawn(process.execPath,['bin/dalan.mjs',...args],{env:env(opts)});
      let stdout='',stderr='';
      child.stdout.on('data',b=>{stdout+=b;});
      child.stderr.on('data',b=>{stderr+=b;});
      child.on('close',status=>resolve({status,stdout,stderr}));
    });
    const says=(extra,{twice=false}={})=>`get takes one ID; ${JSON.stringify(extra)} is an extra argument${twice?' (the same ID twice)':''}. `+
      'To read more than one job, run get once for each ID. See the options with: dalan get --help';

    // Two distinct IDs on a terminal-style run: the sentence, one fix line per job, and nothing on stdout.
    const two=await run(['get',first,second]);
    assert.equal(two.status,1,two.stderr);
    assert.equal(two.stdout,'');
    assert.equal(two.stderr.split('\n')[0],`dalan: ${says(second)}`);
    assert.ok(two.stderr.includes(`\ndalan: fix: dalan get ${first}\ndalan: fix: dalan get ${second}\n`),two.stderr);
    // The same two with --json: one local error object with the same words and commands.
    const twoJson=await run(['get',first,second,'--json']);
    assert.equal(twoJson.status,1);
    assert.equal(twoJson.stdout,'');
    const lines=twoJson.stderr.trim().split('\n');
    assert.equal(lines.length,1,twoJson.stderr);
    const error=JSON.parse(lines[0]);
    assert.equal(error.kind,'local');
    assert.equal(error.error,says(second));
    assert.deepEqual(error.fix,[`dalan get ${first}`,`dalan get ${second}`]);

    for(const [args,extra,fix,twice] of [
      // The same ID pasted twice.
      [['get',first,first,'--json'],first,[first],true],
      // An extra word that is not an ID.
      [['get','--peek',first,'please','--json'],'please',[first],false],
      // A flag's value is not an ID, so the second ID after it is still the extra one.
      [['get','--consumer','fixture-reader',first,'--peek',second,'--json'],second,[first,second],false],
      // A one-dash ID first, a message ID first.
      [['get',dash,second,'--json'],second,[dash,second],false],
      [['get','--json',message,first],first,[message,first],false],
    ]) {
      const result=await run(args);
      assert.equal(result.status,1,args.join(' '));
      assert.equal(result.stdout,'',args.join(' '));
      const refused=JSON.parse(result.stderr.trim());
      assert.equal(refused.kind,'local');
      assert.equal(refused.error,says(extra,{twice}),args.join(' '));
      const at=args.indexOf('--consumer'), readAs=`${args.includes('--peek')?' --peek':''}${at>0?` --consumer ${args[at+1]}`:''}`;
      assert.deepEqual(refused.fix,fix.map(each=>`dalan get ${each}${readAs}`),`the offered command reads the same way: ${args.join(' ')}`);
    }
    // The special forms keep their own wording.
    const w2=await run(['get',first,second,'--w2-inbox','--json']);
    assert.equal(w2.status,1);
    assert.equal(JSON.parse(w2.stderr.trim()).error,`get: unexpected argument ${JSON.stringify(second)}. See the options with: dalan get --help`);
    assert.deepEqual(seen,[],'a refused get makes no request to the bridge');

    // One ID, with flags on either side, still reads that job, once.
    for(const [args,id] of [
      [['get','--json',first],first],
      [['get',first,'--peek','--json'],first],
      [['get','--consumer','steward','--json',second],second],
      [['get','--peek','--json',dash],dash],
    ]) {
      const before=seen.length;
      const result=await run(args);
      assert.equal(result.status,0,`${args.join(' ')}: ${result.stderr}`);
      assert.equal(JSON.parse(result.stdout).request_id,id);
      assert.equal(seen.length,before+1,args.join(' '));
      assert.equal(seen.at(-1)[0],'GET');
      assert.ok(seen.at(-1)[1].startsWith(`/get?id=${encodeURIComponent(id)}`),seen.at(-1)[1]);
    }
  } finally { await new Promise(resolve=>server.close(resolve)); }
});
