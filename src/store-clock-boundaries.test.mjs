import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

// Exercise exact source at the writer boundaries without importing the service,
// starting a check, contacting a callback, or retiring/unlinking an artifact.
const source=name=>readFileSync(new URL(name,import.meta.url),'utf8');
const workspace=source('./workspace.mjs'),server=source('./server.mjs'),storeSource=source('./store.mjs');
function between(text,before,after) {
  const start=text.indexOf(before),end=text.indexOf(after,start+before.length);
  assert.ok(start>=0&&end>start,'missing source boundary: '+before);
  return text.slice(start,end);
}
const fixed=Date.parse('2026-12-19T10:00:00.000Z');
const iso=ms=>new Date(ms).toISOString();
function clock(skew) {
  let logical=fixed;
  return {
    Date:class extends Date {
      constructor(...args){super(...(args.length?args:[fixed+skew]));}
      static now(){return fixed+skew;}
    },
    store:{nowMs:()=>logical,stamp:()=>iso(logical)}, advance:ms=>{logical+=ms;},
  };
}

for(const skew of [-120_000,120_000]) {
  test('subscription TTL uses Store time across wall skew '+skew,()=>{
    const c=clock(skew);
    const ttl=between(server,'const ttl=Math.min(Number.isFinite(p.ttlMs)','\n  const connection=');
    const expires=runInNewContext(ttl+'\nexpires',{...c,p:{ttlMs:60_000}});
    assert.equal(expires,iso(fixed+60_000));
  });

  test('retirement cutoff honors live holds and eligible rows across wall skew '+skew,()=>{
    const c=clock(skew),db=new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE artifacts(id TEXT,path TEXT,request_id TEXT,kind TEXT,sealed INTEGER,size INTEGER,claim_id TEXT,retention_until TEXT);
        CREATE TABLE workspace_upload_stage_owners(artifact_id TEXT,principal TEXT);
        CREATE TABLE claims(request_id TEXT,claim_id TEXT,subject TEXT,state TEXT);
        CREATE TABLE assignments(request_id TEXT,status TEXT);
        CREATE TABLE w2_return_terminal(artifact_id TEXT,expires_ms INTEGER);
        CREATE TABLE job_input_bindings(input_id TEXT,hold_until_ms INTEGER);`);
      for(const id of ['free','input','return','active','future'])
        db.prepare("INSERT INTO artifacts VALUES(?,'inert',?,'upload',1,0,'fixture',?)").run(id,id,iso(fixed+(id==='future'?60_000:-60_000)));
      db.prepare("INSERT INTO w2_return_terminal VALUES('return',?)").run(fixed+60_000);
      db.prepare("INSERT INTO job_input_bindings VALUES('input',?)").run(fixed+60_000);
      db.exec("INSERT INTO assignments VALUES('active','claimed');INSERT INTO claims VALUES('active','fixture','none','active')");
      const projection=between(workspace,'const expiredArtifact=db.prepare(', '    const indexed=');
      const get=between(workspace,'this.store.transaction(()=>{\n          const ', '\n          // A historical').replace('this.store.transaction(()=>{','');
      const onset=between(workspace,'  async sweepExpired(log) {','    const failed=').replace('  async sweepExpired(log) {','');
      const select=new Function('Date','id',onset+projection+get+'\nreturn {row,artifactIds};');
      for(const id of ['free','input','return','active','future']){
        const {row,artifactIds}=select.call({store:{...c.store,db}},c.Date,id);
        assert.equal(Boolean(row),id==='free',id);
        assert.ok(artifactIds.includes('free')&&!artifactIds.includes('future'),'index candidates must use the same Store time');
      }
    } finally {db.close();}
  });

  for(const queuedCheckRunId of [null,'fixture'])test('supervised window uses a stored Store-clock start, preserving host start '+skew+' '+queuedCheckRunId,()=>{
    const c=clock(skew),bound={request_id:'job',claim_id:'claim',state:'active'};
    let values;
    c.store.db={prepare:()=>({run:(...args)=>{values=args;return {changes:1};}})};
    const chunk=between(workspace,'      if(queuedCheckRunId) {\n        const started=', '      this.store.lifecycle(requestId,\'check_started\'');
    const writer=new Function('Date','queuedCheckRunId','checkRunId','requestId','claimId','checkId','diffSha','spec',chunk);
    writer.call({store:c.store},c.Date,queuedCheckRunId,'fixture','job','claim','check','digest',{timeout_ms:60_000});
    const started_at=values[queuedCheckRunId?1:6];
    assert.equal(started_at,iso(fixed+skew),'filesystem-side wall timestamp is deliberately untouched');
    const evidence=JSON.parse(values[queuedCheckRunId?2:7]);
    const run=between(storeSource,'  hasSupervisedCheck(claim) {','  hasWorkingLentClaim(claim) {');
    const reader=runInNewContext('({'+run+'}).hasSupervisedCheck');
    const fake={...c.store,db:{prepare:()=>({all:()=>[{started_at,stop_evidence:JSON.stringify(evidence)}]})},
      handoffAwaitingStart:()=>false,isProtocolJob:()=>false,stopUnprovedHold:()=>null};
    assert.equal(reader.call(fake,bound),false,'pending host admission never supervises');
    evidence.admitted_at=iso(fixed+100); evidence.host.reason='admitted';
    c.advance(59_999); assert.equal(reader.call(fake,bound),true,'admitted check inside exact window');
    c.advance(2); assert.equal(reader.call(fake,bound),false,'admitted check cannot supervise beyond original window');
  });
}
