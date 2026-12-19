import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { currentSession, readRecords, recordSession, inspectClaudeSession } from '../src/wake.mjs';

const SESSION='24df6751-8f16-4971-8fc1-f79bfc12c607', OUTER='ec8065c8-c329-49e4-94e9-387c6a1831ee';
const CALLER=1784101001, HOST=1784101002;
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'wake-session-writers-')), dataDir=path.join(root,'data');
  const old=path.join(root,'old'), fresh=path.join(root,'fresh');
  for(const base of [old,fresh]) fs.mkdirSync(path.join(base,'projects','fixture'),{recursive:true});
  const transcript=base=>path.join(base,'projects','fixture',SESSION+'.jsonl');
  const file=path.join(dataDir,'wake','sessions',HOST+'.json');
  const env=base=>({HOME:base,CLAUDE_CONFIG_DIR:base,CLAUDE_CODE_SESSION_ID:SESSION});
  const read=fs.readFileSync, rename=fs.renameSync;
  // Synthetic process table. No ps, process signal, real hook command or harness.
  let generation='100', command='claude';
  fs.readFileSync=(name,...args)=>{
    if(name===`/proc/${HOST}/cmdline`) return command+'\0';
    const pid=name===`/proc/${CALLER}/stat`?CALLER:name===`/proc/${HOST}/stat`?HOST:null;
    if(pid===null) return read(name,...args);
    const fields=Array(20).fill('0'); fields[0]='S'; fields[1]=pid===CALLER?String(HOST):'1'; fields[19]=generation;
    return `${pid} (fixture) ${fields.join(' ')}`;
  };
  t.after(()=>{fs.readFileSync=read;fs.renameSync=rename;fs.rmSync(root,{recursive:true,force:true});});
  const hook=(base,now)=>recordSession(dataDir,{pid:HOST,sessionId:SESSION,cwd:base,configDir:base,transcriptPath:transcript(base),env:env(base),now});
  const refresh=(base,now,override={})=>currentSession({dataDir,start:CALLER,cwd:base,env:{...env(base),...override},now});
  return {root,dataDir,old,fresh,file,hook,refresh,env,transcript,proc:(start,name='claude')=>{generation=start;command=name;},
    beforeRefreshRename:callback=>{
      fs.renameSync=(from,to)=>{
        fs.renameSync=rename;
        callback();
        return rename(from,to);
      };
    }};
}

test('a derived refresh cannot overwrite a newer hook for the same session and process start', t=>{
  const f=fixture(t);
  const old=f.hook(f.old,1000);
  fs.writeFileSync(f.transcript(f.fresh),'{}\n');
  let authoritative;
  f.beforeRefreshRename(()=>{authoritative=f.hook(f.fresh,2000);});
  const result=f.refresh(f.old,3000);
  assert.equal(old.proc_start,authoritative.proc_start);
  assert.equal(result.session_id,SESSION);
  assert.equal(result.config_dir,f.fresh);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file,'utf8')),authoritative);
  assert.deepEqual(readRecords(f.dataDir),[authoritative]);
  // A later check-in may still inherit the old config and HOME.
  const reread=f.refresh(f.old,4000);
  for(const field of ['cwd','config_dir','config_explicit','home','transcript_path','transcript_seen'])
    assert.equal(reread[field],authoritative[field],field);
  assert.equal(readRecords(f.dataDir)[0].config_dir,f.fresh);
});

test('a matched refresh still supplies transcript evidence after late creation and known removal', t=>{
  const f=fixture(t);
  f.hook(f.old,1000);
  fs.writeFileSync(f.transcript(f.old),'{}\n');
  assert.equal(f.refresh(f.old,1500).transcript_seen,true);
  assert.equal(readRecords(f.dataDir)[0].transcript_seen,true);
  fs.unlinkSync(f.transcript(f.old));
  assert.equal(inspectClaudeSession({dataDir:f.dataDir,sessionId:SESSION,observe:()=> 'stopped'}).state,'deleted');
});

test('nested inherited session and reused PID retain their existing fences', t=>{
  const f=fixture(t);
  f.hook(f.old,1000);
  assert.equal(f.refresh(f.old,1500,{CLAUDE_CODE_SESSION_ID:OUTER}).session_id,SESSION);
  f.proc('101');
  const reused=f.refresh(f.fresh,2000,{CLAUDE_CODE_SESSION_ID:OUTER});
  assert.equal(reused.session_id,OUTER);
  assert.equal(reused.cwd,f.fresh);
  assert.equal(reused.transcript_path,null);
  assert.equal(readRecords(f.dataDir)[0].session_id,OUTER);
  f.proc('101','codex');
  assert.equal(f.refresh(f.fresh,2500),null);
});

test('an environment-only refresh remains visible without creating a hook record', t=>{
  const f=fixture(t);
  assert.equal(f.refresh(f.old,1000).session_id,SESSION);
  assert.equal(readRecords(f.dataDir)[0].session_id,SESSION);
  assert.equal(f.refresh(f.old,1500,{CLAUDE_CODE_SESSION_ID:''}).session_id,SESSION);
});

test('unknown process start does not attach old hook metadata', t=>{
  const f=fixture(t);
  f.hook(f.old,1000);
  f.proc('');
  const unknown=f.refresh(f.fresh,2000,{CLAUDE_CODE_SESSION_ID:OUTER});
  assert.equal(unknown.session_id,OUTER);
  assert.equal(unknown.home,f.fresh);
  assert.equal(unknown.transcript_path,null);
});

test('a stale refresh cannot erase already-published evidence for the newest hook', t=>{
  const f=fixture(t);
  f.hook(f.old,1000);
  f.beforeRefreshRename(()=>{
    const latest=f.hook(f.fresh,2000);
    assert.equal(latest.transcript_seen,false);
    fs.writeFileSync(f.transcript(f.fresh),'{}\n');
    assert.equal(f.refresh(f.fresh,3000).transcript_seen,true);
    assert.equal(readRecords(f.dataDir)[0].transcript_seen,true);
    fs.unlinkSync(f.transcript(f.fresh));
  });
  f.refresh(f.old,4000);
  assert.equal(inspectClaudeSession({dataDir:f.dataDir,sessionId:SESSION,observe:()=> 'stopped'}).state,'deleted');
});

test('two refreshes of the same hook preserve monotonically observed transcript evidence', t=>{
  const f=fixture(t);
  f.hook(f.old,1000);
  f.beforeRefreshRename(()=>{
    fs.writeFileSync(f.transcript(f.old),'{}\n');
    assert.equal(f.refresh(f.old,3000).transcript_seen,true);
    assert.equal(readRecords(f.dataDir)[0].transcript_seen,true);
    fs.unlinkSync(f.transcript(f.old));
  });
  f.refresh(f.old,4000);
  assert.equal(inspectClaudeSession({dataDir:f.dataDir,sessionId:SESSION,observe:()=> 'stopped'}).state,'deleted');
});

test('positive evidence does not transfer to a replacement hook with the same session and config', t=>{
  const f=fixture(t);
  f.hook(f.old,1000);
  fs.writeFileSync(f.transcript(f.old),'{}\n');
  assert.equal(f.refresh(f.old,1500).transcript_seen,true);
  fs.unlinkSync(f.transcript(f.old));
  f.hook(f.old,2000);
  assert.equal(readRecords(f.dataDir)[0].transcript_seen,false);
  assert.equal(f.refresh(f.old,2500).transcript_seen,false);
});

test('environment-only positive evidence does not transfer to a reused PID', t=>{
  const f=fixture(t);
  fs.writeFileSync(f.transcript(f.old),'{}\n');
  assert.equal(f.refresh(f.old,1000).transcript_seen,true);
  fs.unlinkSync(f.transcript(f.old));
  f.proc('101');
  assert.equal(f.refresh(f.old,2000).transcript_seen,false);
  assert.equal(readRecords(f.dataDir)[0].proc_start,'101');
  assert.equal(readRecords(f.dataDir)[0].transcript_seen,false);
});

test('separate hook events in the same clock tick cannot inherit each other’s transcript evidence',t=>{
  const f=fixture(t);
  const first=f.hook(f.old,1000);
  fs.writeFileSync(f.transcript(f.old),'{}\n');
  assert.equal(f.refresh(f.old,1500).transcript_seen,true);
  fs.unlinkSync(f.transcript(f.old));
  const second=f.hook(f.old,1000);
  assert.equal(second.written_at,first.written_at);
  assert.equal(second.transcript_seen,false);
  assert.equal(readRecords(f.dataDir)[0].transcript_seen,false);
  assert.equal(inspectClaudeSession({dataDir:f.dataDir,sessionId:SESSION,observe:()=> 'stopped'}).state,'unknown');
});

test('legacy explicit and current transcript facts remain usable without inherited historical promotion',t=>{
  const f=fixture(t);
  const original=f.hook(f.old,1000);
  delete original.hook_generation;
  fs.writeFileSync(f.file,JSON.stringify(original)+'\n');
  fs.writeFileSync(f.transcript(f.old),'{}\n');
  assert.equal(f.refresh(f.old,1500).transcript_seen,true,'live evidence still works for legacy records');
  fs.unlinkSync(f.transcript(f.old));
  assert.equal(inspectClaudeSession({dataDir:f.dataDir,sessionId:SESSION,observe:()=> 'stopped'}).state,'unknown');
  fs.writeFileSync(f.file,JSON.stringify({...original,transcript_seen:true})+'\n');
  assert.equal(inspectClaudeSession({dataDir:f.dataDir,sessionId:SESSION,observe:()=> 'stopped'}).state,'deleted','explicit hook proof survives');
});

test('a witness write fault returns typed uncertainty and does not publish a transcript promotion',t=>{
  const f=fixture(t);
  const hook=f.hook(f.old,1000);
  fs.writeFileSync(f.transcript(f.old),'{}\n');
  const write=fs.writeFileSync;
  fs.writeFileSync=(filename,...args)=>{
    if(String(filename).includes('/transcript-evidence/'))throw Object.assign(new Error('fixture write failure'),{code:'EIO'});
    return write(filename,...args);
  };
  try {
    const result=f.refresh(f.old,1500);
    assert.equal(result.transcript_evidence,'unknown');
    assert.equal(result.transcript_seen,false);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.file,'utf8')),hook);
  } finally { fs.writeFileSync=write; }
  fs.unlinkSync(f.transcript(f.old));
  assert.equal(inspectClaudeSession({dataDir:f.dataDir,sessionId:SESSION,observe:()=> 'stopped'}).state,'unknown');
});

test('a retained witness read fault holds deletion and preserves the witness for recovery',t=>{
  const f=fixture(t);
  f.hook(f.old,1000);
  fs.writeFileSync(f.transcript(f.old),'{}\n');
  assert.equal(f.refresh(f.old,1500).transcript_seen,true);
  fs.unlinkSync(f.transcript(f.old));
  const stat=fs.lstatSync;
  const inspect=()=>inspectClaudeSession({dataDir:f.dataDir,sessionId:SESSION,observe:()=> 'stopped'});
  fs.lstatSync=(filename,...args)=>{
    if(String(filename).includes('/transcript-evidence/'))throw Object.assign(new Error('fixture read failure'),{code:'EIO'});
    return stat(filename,...args);
  };
  try {
    assert.equal(readRecords(f.dataDir)[0].transcript_evidence,'unknown');
    assert.equal(f.refresh(f.old,1800).transcript_evidence,'unknown');
    assert.equal(inspect().state,'unknown');
    fs.writeFileSync(f.transcript(f.old),'{"timestamp":"2026-01-01T00:00:00Z"}\n');
    assert.equal(inspect().state,'unknown','a witness fault cannot promote a stopped session');
    assert.equal(inspectClaudeSession({dataDir:f.dataDir,sessionId:SESSION,observe:()=> 'running'}).state,'running');
    fs.unlinkSync(f.transcript(f.old));
  } finally { fs.lstatSync=stat; }
  assert.equal(inspect().state,'deleted');
});
