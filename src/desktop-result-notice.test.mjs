import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {execFile} from 'node:child_process';
import {createDesktopResultNotice,desktopCommand,setDesktopNotice} from './desktop-result-notice.mjs';
const SECOND=1000;
function fixture(t) {
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-desktop-notice-')), file=path.join(folder,'db.sqlite');
  let db=new DatabaseSync(file), now=Date.UTC(2026,0,1), calls=[];
  db.exec(`CREATE TABLE reports(request_id TEXT,receipt_id TEXT,created_at TEXT);
    CREATE TABLE assignments(request_id TEXT,status TEXT,consumer TEXT,target_worker TEXT);
    CREATE TABLE job_deletions(request_id TEXT);
    CREATE TABLE decisions(request_id TEXT,decision TEXT,via TEXT);
    CREATE TABLE consumption_receipts(request_id TEXT,consumer TEXT);
    CREATE TABLE job_revisions(request_id TEXT,prior_id TEXT);
    CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE attention_daily(count INTEGER);
    INSERT INTO attention_daily(count) VALUES (17);`);
  const advance=secs=>now+=secs*SECOND;
  const finish=id=>{db.prepare("INSERT INTO assignments(request_id,status,consumer,target_worker) VALUES (?,'finished','owner-digest','dot')").run(id);db.prepare('INSERT INTO reports(request_id,receipt_id,created_at) VALUES (?,?,?)').run(id,'receipt-'+id,new Date(now).toISOString());};
  const consume=id=>db.prepare("INSERT INTO consumption_receipts(request_id,consumer) VALUES (?,'owner-digest')").run(id);
  const controller=({platform='linux',discover,run,schedule,held}={})=>createDesktopResultNotice({db,configDir:folder,held,now:()=>now,transact:fn=>{db.exec('BEGIN');try {const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}},
    discover:discover??(()=>desktopCommand({platform,env:{DISPLAY:':1'},uid:123,consoleUid:()=>123,executable:()=>true})),
    run:run??((command,args,opts,done)=>{calls.push({command,args,opts});done(null);}),schedule});
  const reopen=()=>{db.close();db=new DatabaseSync(file);};
  t.after(()=>{db.close();fs.rmSync(folder,{recursive:true,force:true});});
  return {folder,advance,finish,consume,controller,reopen,calls,enable:()=>setDesktopNotice(folder,true,()=>now),marks:()=>db.prepare('SELECT count(*) n FROM bridge_state').get().n,disable:()=>setDesktopNotice(folder,false),count:()=>db.prepare('SELECT count FROM attention_daily').get().count,reports:()=>db.prepare('SELECT count(*) n FROM reports').get().n};
}
test('opt-in, exact notice text; flags do not affect alert budget',t=>{
  const f=fixture(t), c=f.controller(); f.finish('before-it-was-on');
  f.advance(100); c.poll(); assert.equal(f.calls.length,0); assert.equal(c.status().reason,'disabled');
  f.enable(); f.advance(5); f.finish('worker-private-text'); f.advance(61); c.poll(); assert.deepEqual(f.calls[0].args,['Dalan','Dalan: 1 result ready. Run `dalan inbox`.']);
  assert.equal(f.calls[0].command,'notify-send'); assert.equal(f.calls[0].opts.timeout,5000);
  assert.equal(f.count(),17); assert.equal(f.reports(),2); f.disable(); assert.equal(c.status().enabled,false);
});
test('batch coalesces three, excludes consumed, no zero notice',t=>{
  const f=fixture(t),c=f.controller();f.enable();
  f.finish('first');f.advance(15);f.finish('second');f.advance(15);f.finish('third');f.finish('already-read');f.consume('already-read');
  f.advance(20);c.poll();assert.equal(f.calls.length,0);f.advance(10);c.poll();assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].args[1],'Dalan: 3 results ready. Run `dalan inbox`.');f.finish('new-read');f.consume('new-read');f.advance(80);c.poll();assert.equal(f.calls.length,1);
});
test('results from before the notices were turned on are never told, and turning them on twice drops nothing',t=>{
  const f=fixture(t),c=f.controller();for(const id of ['old-1','old-2'])f.finish(id);f.advance(3600);
  f.enable();f.advance(120);c.poll();assert.equal(f.calls.length,0);
  f.finish('new');f.advance(30);f.enable();f.advance(31);c.poll();assert.equal(f.calls[0].args[1],'Dalan: 1 result ready. Run `dalan inbox`.');
});
test('nothing is told or written while Dalan stops or an update is not confirmed',t=>{
  const f=fixture(t);let held=true;const c=f.controller({held:()=>held});f.enable();f.finish('one');f.advance(61);
  c.poll();assert.equal(f.calls.length,0);assert.equal(f.marks(),0);
  held=false;c.poll();assert.equal(f.calls.length,1);
});
test('restart before attempt and before callback does not lose inbox or repeat',t=>{
  const f=fixture(t);f.enable();f.finish('one');f.advance(61);f.reopen();
  const c=f.controller({run:(command,args,opts,done)=>{f.calls.push({command,args}); /* simulated crash before completion record */}});
  c.poll();assert.equal(c.status().last_attempt,'outcome_unknown');f.reopen();const after=f.controller();after.poll();assert.equal(f.calls.length,1);assert.equal(f.reports(),1);
  f.finish('two');f.advance(61);after.poll();assert.equal(f.calls.length,2);
});
test('nudge schedules only; failed and throwing notifier leave durable unknown and inbox',t=>{
  const f=fixture(t);f.enable();f.finish('one');f.advance(61);let work;
  const c=f.controller({schedule:fn=>{work=fn;return {};},run:()=>{throw Error('notifier failed');}});
  c.nudge();assert.equal(c.status().last_attempt,null);work();assert.equal(c.status().last_attempt,'failed_or_unknown');assert.equal(f.reports(),1);f.reopen();f.controller().poll();assert.equal(f.calls.length,0);
});
test('desktop availability is conservative for no session, root or missing executable',()=>{
  assert.equal(desktopCommand({platform:'linux',env:{},uid:1000}).reason,'no_desktop_session');
  assert.equal(desktopCommand({platform:'linux',env:{DISPLAY:':1'},uid:0}).reason,'not_desktop_user');
  assert.equal(desktopCommand({platform:'linux',env:{DISPLAY:':1'},uid:1000,executable:()=>false}).reason,'notifier_missing');
  assert.equal(desktopCommand({platform:'darwin',uid:500,consoleUid:()=>501}).reason,'no_desktop_session');
});
test('mac notifier uses fixed script and only fixed message argument',t=>{
  const f=fixture(t),c=f.controller({platform:'darwin'});f.enable();f.finish('worker-text');f.advance(61);c.poll();
  assert.equal(f.calls[0].command,'osascript');assert.equal(f.calls[0].args.at(-1),'Dalan: 1 result ready. Run `dalan inbox`.');
  assert.ok(!f.calls[0].args.join(' ').includes('worker-text'));
});

// The end of the notifier program: resolved after the controller has written down how it ended.
const ending=()=>{let end;const ended=new Promise(resolve=>{end=resolve;});return {ended,tell:done=>(...args)=>{done(...args);end();}};};
for(const platform of ['linux','darwin'])test(`actual fake notifier binary (${platform}) receives only fixed arguments`,async t=>{
  const f=fixture(t); const name=platform==='linux'?'notify-send':'osascript';
  const executable=path.join(f.folder,name),capture=path.join(f.folder,'captured');
  fs.writeFileSync(executable,'#!/bin/sh\nprintf "%s\\n" "$@" > "$NOTICE_CAPTURE"\n',{mode:0o700});
  const {ended,tell}=ending();
  const c=f.controller({platform,run:(command,args,options,done)=>{
    assert.equal(command,name);
    execFile(executable,args,{...options,env:{NOTICE_CAPTURE:capture}},tell(done));
  }});
  f.enable();f.finish('private-job-title');f.advance(61);c.poll();await ended;assert.equal(c.status().last_attempt,'program_succeeded');
  const argv=fs.readFileSync(capture,'utf8');assert.ok(argv.includes('Dalan: 1 result ready. Run `dalan inbox`.'));assert.ok(!argv.includes('private-job-title'));
});
test('hung fake never blocks nudge/finish path, timed out and not retried',async t=>{
  const f=fixture(t), executable=path.join(f.folder,'notify-send');
  fs.writeFileSync(executable,'#!/bin/sh\nexec tail -f /dev/null\n',{mode:0o700});
  let triggers=0; const {ended,tell}=ending();
  // The real limit is five seconds; the test proves the kill with a short one.
  const c=f.controller({run:(command,args,options,done)=>{triggers++;assert.equal(options.timeout,5000);execFile(executable,args,{...options,timeout:200},tell(done));}});
  f.enable();f.finish('one');f.advance(61);const start=performance.now();c.poll();assert.ok(performance.now()-start<1000);
  assert.equal(c.status().last_attempt,'outcome_unknown');await ended;assert.equal(c.status().last_attempt,'failed_or_unknown');
  c.poll();assert.equal(triggers,1);assert.equal(f.reports(),1);
});
