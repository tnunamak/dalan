import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess, { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { adviceFor, refusalText } from './requester-advice.mjs';
import { hostCheckRefusal } from './host-execution-policy.mjs';
import { callTool, handleFrame } from './mcp-stdio.mjs';
import { requesterClientProfile } from './requester-client-profile.mjs';
import { requesterWaitMaxFor, requesterWaitMaxSec } from './requester-wait-budget.mjs';
import { backupBeforeMigration, discardScratch } from './pre-migration-backup.mjs';
import { isSealed, openSealed, readSealedHeader } from './upgrade-snapshot.mjs';
import { Store, SUPPORTED_SCHEMA_VERSION } from './store.mjs';

const tmp = () => fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'refusals-'));

test('every refusal this change covers names its cause and the next step', () => {
  for (const code of ['capacity_full', 'relationship_not_found', 'relationship_ended', 'capability_not_enabled', 'sensitive_policy_unavailable', 'rate_limited', 'systemd_unavailable']) {
    const advice = adviceFor(code);
    assert.ok(advice?.cause && advice.fix, code);
    assert.match(refusalText(code), new RegExp(`^${code}: .+ .+`));
  }
  assert.match(adviceFor('capacity_full').fix, /max_claimed_outer_assignments/);
  assert.match(adviceFor('relationship_ended').fix, /dalan connect start --worker NAME.*approve the pairing/);
  assert.doesNotMatch(adviceFor('relationship_ended').fix, /worker allow/);
  assert.match(adviceFor('sensitive_policy_unavailable').fix, /chmod 600/);
  assert.match(adviceFor('owner_request_refused').fix, /dalan get ID/);
  assert.match(refusalText('capability_not_enabled', 'Tool x needs workspace tools.'), /^capability_not_enabled: Tool x needs workspace tools\. .*Ask your user to run `dalan service workspace on`/);
});

test('host checks on a platform other than Linux say so before asking for the opt-in', () => {
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  const savedEnv = process.env.DALAN_HOST_CHECKS;
  try {
    delete process.env.DALAN_HOST_CHECKS;
    for (const platform of ['darwin', 'win32']) {
      Object.defineProperty(process, 'platform', { value: platform });
      const refusal = hostCheckRefusal({});
      assert.match(refusal, /^resource_limits_unavailable: host checks need Linux/);
      assert.match(refusal, /not supported on this platform/);
      assert.doesNotMatch(refusal, /DALAN_HOST_CHECKS/);
    }
    Object.defineProperty(process, 'platform', { value: 'linux' });
    assert.match(hostCheckRefusal({}), /set DALAN_HOST_CHECKS=1/);
  } finally {
    Object.defineProperty(process, 'platform', real);
    if (savedEnv === undefined) delete process.env.DALAN_HOST_CHECKS; else process.env.DALAN_HOST_CHECKS = savedEnv;
  }
});

const modernMeta = tasks => ({ 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': tasks ? { extensions: { 'io.modelcontextprotocol/tasks': {} } } : {} });
const listed = async (meta, options) => (await handleFrame({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: meta } }, options)).result.tools;

test('dalan_delegate is listed only to a client that declared the Tasks capability', async () => {
  assert.ok((await listed(modernMeta(true))).some(tool => tool.name === 'dalan_delegate'));
  assert.ok(!(await listed(modernMeta(false))).some(tool => tool.name === 'dalan_delegate'));
  assert.ok(!(await listed(modernMeta(false), { clientProfile: requesterClientProfile('codex-cli') })).some(tool => tool.name === 'dalan_delegate'));
  assert.ok((await listed(modernMeta(true), { clientProfile: requesterClientProfile('codex-cli') })).some(tool => tool.name === 'dalan_delegate'));
  assert.ok(!(await listed(modernMeta(true), { clientProfile: requesterClientProfile('gemini-cli') })).some(tool => tool.name === 'dalan_delegate'));
});

test('dalan_wait stays under the tool timeout of a client that has one', async () => {
  assert.equal(requesterWaitMaxFor(requesterClientProfile('codex-cli')), 330);
  assert.equal(requesterWaitMaxFor(requesterClientProfile('opencode')), 295);
  assert.equal(requesterWaitMaxFor(requesterClientProfile('cursor')), requesterWaitMaxSec);
  assert.equal(requesterWaitMaxFor(undefined), requesterWaitMaxSec);
  const wait = tools => tools.find(tool => tool.name === 'dalan_wait');
  const codex = wait(await listed(modernMeta(true), { clientProfile: requesterClientProfile('codex-cli') }));
  assert.equal(codex.inputSchema.properties.timeout_seconds.maximum, 330);
  // Codex gets the limit without the reason: its short tool list has a size limit of its own.
  assert.match(codex.description, /\(maximum 330\)/);
  const opencode = wait(await listed(modernMeta(true), { clientProfile: requesterClientProfile('opencode') }));
  assert.equal(opencode.inputSchema.properties.timeout_seconds.maximum, 295);
  assert.match(opencode.description, /maximum 295 on this client, which stops a tool call after \d+ s/);
  assert.equal(wait(await listed(modernMeta(true))).inputSchema.properties.timeout_seconds.maximum, requesterWaitMaxSec);
});

const openOld = (file, version) => {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE t(x); INSERT INTO t VALUES (1); PRAGMA user_version=${version}`);
  return db;
};

const KEY = Buffer.alloc(32, 9);

test('an upgrade keeps a consistent, encrypted 0600 copy and prunes to the 3 newest', () => {
  const dir = tmp(), file = path.join(dir, 'bridge.db'), db = openOld(file, 40);
  const made = [];
  for (let i = 0; i < 5; i++) made.push(backupBeforeMigration(db, file, 40, { now: Date.UTC(2026, 11, 14, 10, 0, i), key: KEY }));
  const copies = fs.readdirSync(dir).filter(name => name.endsWith('.bak')).sort();
  assert.deepEqual(copies, made.slice(2).map(name => path.basename(name)));
  assert.match(copies[0], /^bridge\.db\.pre-v40-20261214T100002Z\.bak$/);
  for (const copy of copies) assert.equal(fs.statSync(path.join(dir, copy)).mode & 0o777, 0o600);
  assert.ok(isSealed(path.join(dir, copies[2])));
  assert.equal(readSealedHeader(path.join(dir, copies[2])).header.schema, 40);
  const plain = path.join(dir, 'opened.db');
  openSealed(path.join(dir, copies[2]), KEY, plain);
  const copy = new DatabaseSync(plain, { readOnly: true });
  assert.equal(copy.prepare('SELECT x FROM t').get().x, 1);
  assert.equal(copy.prepare('PRAGMA user_version').get().user_version, 40);
  copy.close(); db.close();
  fs.rmSync(dir, { recursive: true });
});

test('a copy that cannot be made stops the upgrade and names the path', () => {
  const dir = tmp(), file = path.join(dir, 'bridge.db'), db = openOld(file, 40);
  fs.mkdirSync(path.join(dir, 'blocked'));
  assert.throws(() => backupBeforeMigration(db, path.join(dir, 'blocked', 'missing', 'bridge.db'), 40, { key: KEY }), /pre_upgrade_backup_failed: .*blocked.*Free disk space/s);
  // With no owner key there is no copy and no plain fallback; the typed refusal tells the owner what to restore.
  assert.throws(() => backupBeforeMigration(db, file, 40), error => error.code === 'owner_key_required' && /will not fall back to a plain copy/.test(error.message));
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes('.bak') || name.includes('.sealing-')), []);
  db.close();
  fs.rmSync(dir, { recursive: true });
});

// M-055: the plain scratch copy is removed even when overwriting it fails (a full or copy-on-write disk, or no buffer of the database size).
test('a failed overwrite of the pre-upgrade scratch copy still removes it', () => {
  const dir = tmp(), file = path.join(dir, 'bridge.db'), db = openOld(file, 40);
  const enospc = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  const { writeFileSync, writeSync } = fs;
  // Only the zero overwrite fails: the copy, the seal and the witness are written as usual.
  fs.writeFileSync = (target, ...rest) => { if (String(target).includes('.sealing-')) throw enospc(); return writeFileSync(target, ...rest); };
  fs.writeSync = (fd, buffer, ...rest) => { if (Buffer.isBuffer(buffer) && buffer.length && buffer.every(byte => byte === 0)) throw enospc(); return writeSync(fd, buffer, ...rest); };
  let made;
  try { made = backupBeforeMigration(db, file, 40, { key: KEY }); }
  finally { fs.writeFileSync = writeFileSync; fs.writeSync = writeSync; }
  assert.ok(isSealed(made));
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes('.sealing-')), [], 'no plain copy is left beside the database');
  db.close();
  fs.rmSync(dir, { recursive: true });
});

// M-055: a scratch copy that a stopped process left behind is removed when the Store opens; one that a running process is still writing is kept.
test('opening the Store removes plain scratch copies that a stopped process left behind', () => {
  const dir = tmp(), file = path.join(dir, 'bridge.db');
  new Store(file, { allowDefaultHomeMigration: true }).db.close();
  const gone = spawnSync(process.execPath, ['-e', '0']).pid, running = process.ppid;
  // R-005: the stamp is the start time; a copy stamped over a day ago is stale even when its pid now belongs to a long-lived process.
  const recent = Date.now() - 60e3, old = Date.now() - 2 * 24 * 3600e3;
  const stale = [`.bridge.db.sealing-${gone}-${recent}`, `.bridge.db.backup-sealing-${gone}-${recent + 1}`, `.bridge.db.sealing-${running}-${old}`, `.bridge.db.backup-sealing-${running}-${old + 1}`];
  const kept = [`.bridge.db.sealing-${running}-${recent + 2}`, `.bridge.db.backup-sealing-${running}-${recent + 3}`, '.other.db.sealing-1-1', 'bridge.db.sealing-1-1'];
  for (const name of [...stale, ...kept]) fs.writeFileSync(path.join(dir, name), 'plain copy', { mode: 0o600 });
  new Store(file, { allowDefaultHomeMigration: true }).db.close();
  const left = new Set(fs.readdirSync(dir));
  for (const name of stale) assert.equal(left.has(name), false, `${name} is removed`);
  for (const name of kept) assert.equal(left.has(name), true, `${name} is kept`);
  fs.rmSync(dir, { recursive: true });
});

// R-008: the overwrite follows the bytes writeSync reports and re-reads the size; a removal that fails is retried, then surfaced.
test('discarding a scratch copy overwrites every byte even after short writes, and surfaces a removal that keeps failing', () => {
  const dir = tmp(), file = path.join(dir, 'scratch'), size = (1 << 20) + 5000;
  fs.writeFileSync(file, Buffer.alloc(size, 7), { mode: 0o600 });
  const { writeSync, unlinkSync } = fs, covered = new Uint8Array(size);
  fs.writeSync = (fd, buffer, offset, length, at) => { const done = writeSync(fd, buffer, offset, Math.min(length, 4096), at); covered.fill(1, at, at + done); return done; };
  try { discardScratch(file); } finally { fs.writeSync = writeSync; }
  assert.equal(covered.every(byte => byte === 1), true, 'every byte was overwritten');
  assert.equal(fs.existsSync(file), false);
  let failures = 0;
  fs.writeFileSync(file, 'plain copy', { mode: 0o600 });
  fs.unlinkSync = target => { if (target === file && failures++ < 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return unlinkSync(target); };
  try { discardScratch(file); } finally { fs.unlinkSync = unlinkSync; }
  assert.equal(fs.existsSync(file), false, 'a failed removal is retried');
  fs.writeFileSync(file, 'plain copy', { mode: 0o600 });
  fs.unlinkSync = target => { if (target === file) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return unlinkSync(target); };
  try { assert.throws(() => discardScratch(file), error => error.code === 'scratch_not_removed' && error.message.includes(file)); } finally { fs.unlinkSync = unlinkSync; }
  unlinkSync(file);
  fs.rmSync(dir, { recursive: true });
});

test('an upgrade whose owner key is missing is refused with owner_key_required, and the database is not upgraded', () => {
  const dir = tmp(), file = path.join(dir, 'bridge.db');
  new Store(file, { allowDefaultHomeMigration: true }).db.close();
  const db = new DatabaseSync(file); db.exec('PRAGMA user_version=70'); db.close();
  fs.rmSync(`${file}.secrets/storage.key`);
  assert.throws(() => new Store(file, { allowDefaultHomeMigration: true }), error => error.code === 'owner_key_required' && /storage key is missing.*the database was not upgraded/s.test(error.message));
  const check = new DatabaseSync(file, { readOnly: true });
  assert.equal(check.prepare('PRAGMA user_version').get().user_version, 70);
  check.close();
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes('.bak') || name.includes('.sealing-')), []);
  fs.rmSync(dir, { recursive: true });
});

test('opening an older database copies it first; a current or new one makes no copy', () => {
  const dir = tmp(), file = path.join(dir, 'bridge.db');
  new Store(file, { allowDefaultHomeMigration: true }).db.close();
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.bak')), []);
  const db = new DatabaseSync(file);
  db.exec('PRAGMA user_version=70');
  db.close();
  const upgraded = new Store(file, { allowDefaultHomeMigration: true });
  assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, SUPPORTED_SCHEMA_VERSION);
  upgraded.db.close();
  const copies = fs.readdirSync(dir).filter(name => name.endsWith('.bak'));
  assert.equal(copies.length, 1);
  assert.match(copies[0], /^bridge\.db\.pre-v70-\d{8}T\d{6}Z\.bak$/);
  fs.rmSync(dir, { recursive: true });
});

test('R-135: a database already at schema 88 is copied before this wave rebuilds its tables, and an older binary refuses it', () => {
  const dir = tmp(), file = path.join(dir, 'bridge.db');
  new Store(file, { allowDefaultHomeMigration: true }).db.close();
  const db = new DatabaseSync(file);
  db.exec('PRAGMA user_version=88');
  db.close();
  const upgraded = new Store(file, { allowDefaultHomeMigration: true });
  assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, SUPPORTED_SCHEMA_VERSION);
  upgraded.db.close();
  const copies = fs.readdirSync(dir).filter(name => name.endsWith('.bak'));
  assert.equal(copies.length, 1);
  assert.match(copies[0], /^bridge\.db\.pre-v88-\d{8}T\d{6}Z\.bak$/);
  fs.rmSync(dir, { recursive: true });
});

test('restore-check warns when the archive schema differs from this install', () => {
  const dir = tmp(), data = path.join(dir, 'data'), config = path.join(dir, 'config');
  fs.mkdirSync(data); fs.mkdirSync(config);
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), 'restore-check.mjs');
  const run = version => {
    const db = new DatabaseSync(path.join(data, 'bridge.db'));
    db.exec(`CREATE TABLE IF NOT EXISTS assignments(request_id TEXT); PRAGMA user_version=${version}`);
    db.close();
    return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, data, config], { encoding: 'utf8' });
  };
  const newer = run(SUPPORTED_SCHEMA_VERSION + 1);
  assert.match(newer.stderr, /archive is from a newer Dalan.*install that version to restore it/);
  const older = run(30);
  assert.match(older.stderr, /archive is from an older Dalan.*upgraded.*pre-upgrade copy/);
  fs.rmSync(dir, { recursive: true });
});

test('MCP publication classifies only an exact materialize exit-1 refusal receipt', async t => {
  const id='fixture_materialize', dir="/fixture/owner's checkout";
  const original=childProcess.spawn, calls=[];
  let next;
  t.after(()=>{childProcess.spawn=original;syncBuiltinESMExports();});
  childProcess.spawn=(_file,argv)=>{
    calls.push(argv.slice(1));
    const child=new EventEmitter();
    child.stdout=new EventEmitter();
    child.stderr=new EventEmitter();
    child.stdin=Object.assign(new EventEmitter(),{end(){queueMicrotask(()=>{
      if(next.stdout!==undefined)child.stdout.emit('data',JSON.stringify(next.stdout)+'\n');
      if(next.stderr!==undefined)child.stderr.emit('data',JSON.stringify(next.stderr)+'\n');
      child.emit('close',next.code,next.signal??null);
    });}});
    return child;
  };
  syncBuiltinESMExports();
  const publish=(result,dry_run=false)=>{
    next=result;
    return callTool('dalan_publish',{request_id:id,dir,dry_run});
  };
  const refusal={request_id:id,repo:'fixture/repo',files:[],outcome:'refused_before_write',
    refusal:'check_failed',patch_available:true,
    decision:{push:false,draft_pr:false,needs_approval:false,reason:'check_failed'}};
  const ruledOut=await publish({code:1,stdout:refusal});
  assert.equal(ruledOut.isError,true);
  assert.equal(ruledOut.structuredContent.code,'not_published');
  assert.equal(ruledOut.structuredContent.reason,'check_failed');
  assert.equal(ruledOut.structuredContent.outcome,'refused_before_write');
  assert.equal(ruledOut.structuredContent.refusal,'check_failed');
  assert.equal(ruledOut.structuredContent.patch_available,true);
  assert.match(ruledOut.structuredContent.fix[0],/owner host checks/);
  assert.match(ruledOut.structuredContent.fix[0],/--dir '\/fixture\/owner'\\''s checkout'/);

  for(const mutation of [
    {code:2}, {signal:'SIGTERM'}, {stdout:{...refusal,request_id:'different_work'}},
    {stdout:{...refusal,pr_url:'https://invalid.example/ignored'}},
    {stdout:{...refusal,outcome:'unconfirmed'}}, {stdout:{...refusal,refusal:'different_reason'}},
    {stdout:{...refusal,patch_available:false}},
  ]) {
    const reply=await publish({code:1,stdout:refusal,...mutation});
    assert.equal(reply.isError,true);
    assert.notEqual(reply.structuredContent.code,'not_published');
  }
  const realError={code:'fixture_cli_error',error:'fixture command failed'};
  const error=await publish({code:1,stdout:refusal,stderr:realError});
  assert.equal(error.isError,true);
  assert.equal(error.structuredContent.code,realError.code);

  const unknown=await publish({code:1,stdout:{...refusal,refusal:'constructor',decision:{...refusal.decision,reason:'constructor'}}});
  assert.equal(unknown.isError,true);
  assert.equal(unknown.structuredContent.code,'not_published');
  assert.match(unknown.structuredContent.fix[0],/dalan get fixture_materialize/);
  assert.doesNotMatch(unknown.structuredContent.error,/constructor/);

  const preview=await publish({code:0,stdout:refusal},true);
  assert.equal(preview.isError,undefined);
  assert.equal(preview.structuredContent.dry_run,true);
  const failedPreview=await publish({code:1,stdout:refusal},true);
  assert.equal(failedPreview.isError,true);
  assert.notEqual(failedPreview.structuredContent.code,'not_published');
  const good=await publish({code:0,stdout:{request_id:id,verified_head_sha:'a'.repeat(40),branch:'dalan/fixture',decision:{push:true}}});
  assert.equal(good.isError,undefined);
  assert.equal(good.structuredContent.branch,'dalan/fixture');
  assert.ok(calls.every(argv=>argv[0]==='materialize'&&!argv.includes('--approve')));
});

const jwksConfig={OAUTH_ISSUER:'https://issuer.example',OAUTH_AUDIENCE:'https://bridge.example',
  OAUTH_ALLOWED_SUBJECTS:'synthetic-subject',OAUTH_JWKS_URI:'https://issuer.example/jwks'};
const signedFixture=async()=>{
  const {generateKeyPairSync,sign}=await import('node:crypto');
  const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const now=Date.parse('2026-01-01T00:00:00Z');
  const jwk={...publicKey.export({format:'jwk'}),kid:'test-signing',use:'sig'};
  const encode=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
  const make=kid=>{
    const input=encode({alg:'RS256',kid})+'.'+encode({iss:jwksConfig.OAUTH_ISSUER,aud:jwksConfig.OAUTH_AUDIENCE,
      exp:Math.floor(now/1000)+3600,sub:'synthetic-subject',scope:'dalan.read'});
    return 'Bearer '+input+'.'+sign('RSA-SHA256',Buffer.from(input),privateKey).toString('base64url');
  };
  return {jwk,make,now};
};
test('JWKS decoded byte limit cancels a headerless synthetic response and does not replace good live keys',async()=>{
  const {createBearerVerifier}=await import('./auth.mjs');
  const {jwk,make,now}=await signedFixture();
  let requests=0,pulls=0,cancelled=false;
  const verify=createBearerVerifier({now:()=>now,fetch:async()=>{
    if(requests++===0)return new Response(JSON.stringify({keys:[jwk]}));
    const chunk=new Uint8Array(4096).fill(32);
    const stream=new ReadableStream({
      pull(controller){if(++pulls>100)controller.close();else controller.enqueue(chunk);},
      cancel(){cancelled=true;},
    });
    return new Response(stream);
  }});
  assert.equal((await verify(make(jwk.kid),jwksConfig)).subject,'synthetic-subject');
  const trace={};
  await assert.rejects(verify(make('unseen'),jwksConfig,trace),{code:'jwks_limit_exceeded'});
  assert.equal(trace.jwks_outcome,'limit_exceeded');
  assert.equal(cancelled,true);
  assert.ok(pulls<100,'decoder did not drain the rejected stream');
  assert.equal((await verify(make(jwk.kid),jwksConfig)).subject,'synthetic-subject');
  assert.equal(requests,2);
});
test('JWKS key-count and shape refusals are typed, retain current keys and do not extend expired keys',async()=>{
  const {createBearerVerifier}=await import('./auth.mjs');
  const {jwk,make,now}=await signedFixture();
  for(const [keys,code] of [
    [Array.from({length:65},()=>jwk),'jwks_limit_exceeded'],
    [[jwk,null],'jwks_invalid_response'],
    [[{...jwk,n:7}],'jwks_invalid_response'],
  ]){
    let requests=0,time=now;
    const verify=createBearerVerifier({now:()=>time,fetch:async()=>{
      return new Response(JSON.stringify({keys:requests++===0?[jwk]:keys}));
    }});
    await verify(make(jwk.kid),jwksConfig);
    await assert.rejects(verify(make('unseen'),jwksConfig),{code});
    await verify(make(jwk.kid),jwksConfig);
    assert.equal(requests,2);
    time+=300001;
    await assert.rejects(verify(make(jwk.kid),jwksConfig),{code});
    assert.equal(requests,3,'expired keys remain unavailable rather than extending a failed refresh');
  }
});
