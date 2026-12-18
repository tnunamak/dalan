// Disabled, isolated SQLite reference for W4 slice 1: the Gate 1 test oracle. The bridge's own Store adapter is
// src/w4-settlement.mjs; this file is not imported by Store or dispatch.
// Every identity, clock tick, and effect here is a disposable fixture witness.
const bounded=(value,lo,hi)=>Number.isSafeInteger(value)&&value>=lo&&value<=hi;
const name=(value)=>typeof value==='string'&&/^[a-z0-9][a-z0-9-]{0,47}$/u.test(value);
const refuses=(reason)=>({status:'refused',...(reason===undefined?{}:{reason})});
const closed=(reason)=>({status:'unqualified',reason});
const kinds=new Set(['current','unreadable-business','notice-collision','unsupported']);
const pauses=new Set(['before-savepoint','after-savepoint','after-fault-intent','before-commit',
  'after-commit','unreadable-envelope','storage-fault']);
const maxTick=Number.MAX_SAFE_INTEGER-2;

export function qualifyW4Schedule(cfg) {
  if(!cfg||!bounded(cfg.maxEnrollment,1,32)||!bounded(cfg.capacity,1,4096)||
    !bounded(cfg.frameUnits,1,8192)||!Array.isArray(cfg.profiles)||
    !bounded(cfg.profiles.length,1,cfg.maxEnrollment)||!Array.isArray(cfg.schedule)||
    !bounded(cfg.schedule.length,1,64)||!cfg.overhead) return closed('shape');
  const cost=['heartbeat','dirty','abort'].map(k=>cfg.overhead[k]);
  if(!cost.every(n=>bounded(n,1,cfg.frameUnits))) return closed('overhead');
  const profiles=new Map();
  for(const p of cfg.profiles) {
    if(!p||!name(p.tenant)||profiles.has(p.tenant)||!bounded(p.cap,1,cfg.capacity)||
      !bounded(p.budget,1,64)||!bounded(p.maxGap,1,64)||!bounded(p.skewLimit,1,p.cap)||
      !Array.isArray(p.relationships)||!bounded(p.relationships.length,1,32)) return closed('profile');
    const relationships=new Set();
    for(const r of p.relationships) {
      if(!r||!name(r.name)||!bounded(r.cap,1,4096)||relationships.has(r.name)) return closed('relationship');
      relationships.add(r.name);
    }
    profiles.set(p.tenant,p);
  }
  if([...profiles.values()].reduce((n,p)=>n+p.cap,0)>cfg.capacity) return closed('row-capacity');
  if(cfg.schedule.some(tenant=>!profiles.has(tenant))) return closed('unclaimed-turn');
  for(const p of profiles.values()) {
    const turns=cfg.schedule.flatMap((tenant,i)=>tenant===p.tenant?[i]:[]);
    const period=cfg.schedule.length;
    if(!turns.length||turns.some((slot,i)=>(turns[i+1]??turns[0]+period)-slot>p.maxGap)) return closed('cadence');
  }
  // Units are illustrative, not elapsed-time or a service guarantee. Each admitted turn has all its
  // dispositions plus a separate frame budget for each maintenance class, even under contention.
  const work=cfg.schedule.reduce((n,tenant)=>n+profiles.get(tenant).budget,0);
  if(work+cost.reduce((total,units)=>total+units,0)>cfg.frameUnits) return closed('service-capacity');
  return {status:'qualified'};
}

const schema=`
CREATE TABLE IF NOT EXISTS w4r_meta (
  id INTEGER PRIMARY KEY CHECK(id=1), plan TEXT NOT NULL, step INTEGER NOT NULL, cutoff INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS w4r_profile (
  tenant TEXT PRIMARY KEY, skew INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0,
  last_step INTEGER, last_cutoff INTEGER, last_result TEXT
);
CREATE TABLE IF NOT EXISTS w4r_envelope (
  seq INTEGER PRIMARY KEY, tenant TEXT NOT NULL, relationship TEXT NOT NULL, principal TEXT NOT NULL,
  id TEXT NOT NULL, due INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('open','settled','isolated')),
  charge INTEGER NOT NULL CHECK(charge=1), fence TEXT NOT NULL CHECK(fence='held'), UNIQUE(tenant,id)
);
CREATE INDEX IF NOT EXISTS w4r_due ON w4r_envelope(tenant,state,due,seq);
CREATE INDEX IF NOT EXISTS w4r_relationship ON w4r_envelope(tenant,relationship);
CREATE TABLE IF NOT EXISTS w4r_business (
  tenant TEXT NOT NULL, id TEXT NOT NULL, fixture_kind TEXT NOT NULL, PRIMARY KEY(tenant,id)
);
CREATE TABLE IF NOT EXISTS w4r_faultslot (
  tenant TEXT NOT NULL, id TEXT NOT NULL, notice_key TEXT NOT NULL, PRIMARY KEY(tenant,id)
);
CREATE TABLE IF NOT EXISTS w4r_fault (
  tenant TEXT NOT NULL, id TEXT NOT NULL, disposition TEXT NOT NULL CHECK(disposition='unknown'),
  PRIMARY KEY(tenant,id)
);
CREATE TABLE IF NOT EXISTS w4r_notice (
  tenant TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('ordinary','fault')),
  PRIMARY KEY(tenant,kind,id)
);
`;

function atomic(db,action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result=action();
    db.exec('COMMIT');
    return result;
  } catch(error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const memoryAborted=new Error('disposable transaction cut point');
function cut(condition) {if(condition) throw memoryAborted;}
function allowed(scope,tenant) {
  return scope?.verified===true&&scope.tenant===tenant&&name(tenant)&&
    name(scope.relationship)&&name(scope.principal);
}

export function createW4SettlementReference(db,{enabled=false}={}) {
  if(!enabled) {
    const disabled=()=>({status:'disabled'});
    return {configure:disabled,admit:disabled,drain:disabled,inspect:disabled};
  }
  db.exec(schema);
  const meta=()=>db.prepare('SELECT plan,step,cutoff FROM w4r_meta WHERE id=1').get();
  const read=(tenant,id)=>db.prepare('SELECT * FROM w4r_envelope WHERE tenant=? AND id=?').get(tenant,id);
  const profile=(tenant)=>db.prepare('SELECT * FROM w4r_profile WHERE tenant=?').get(tenant);
  const fixture=(tenant,id)=>db.prepare('SELECT fixture_kind FROM w4r_business WHERE tenant=? AND id=?').get(tenant,id);
  const faultslot=(tenant,id)=>db.prepare('SELECT notice_key FROM w4r_faultslot WHERE tenant=? AND id=?').get(tenant,id);
  const due=()=>db.prepare("SELECT * FROM w4r_envelope WHERE tenant=? AND state='open' AND due<=? ORDER BY due,seq LIMIT ?");
  const notice=(tenant,id,kind)=>db.prepare('INSERT INTO w4r_notice VALUES(?,?,?)').run(tenant,id,kind);
  const settle=(tenant,id,state)=>db.prepare("UPDATE w4r_envelope SET state=? WHERE tenant=? AND id=? AND state='open'").run(state,tenant,id);
  const trusted=(item)=>name(item.tenant)&&name(item.relationship)&&name(item.principal)&&name(item.id)&&
    bounded(item.due,1,maxTick)&&item.charge===1&&item.fence==='held'&&faultslot(item.tenant,item.id)?.notice_key===item.id;

  return {
    configure(cfg) {
      const verdict=qualifyW4Schedule(cfg);
      if(verdict.status!=='qualified') return verdict;
      const plan=JSON.stringify({
        maxEnrollment:cfg.maxEnrollment,capacity:cfg.capacity,frameUnits:cfg.frameUnits,
        overhead:{heartbeat:cfg.overhead.heartbeat,dirty:cfg.overhead.dirty,abort:cfg.overhead.abort},
        schedule:[...cfg.schedule],profiles:cfg.profiles.map(p=>({
          tenant:p.tenant,cap:p.cap,budget:p.budget,maxGap:p.maxGap,skewLimit:p.skewLimit,
          relationships:p.relationships.map(r=>({name:r.name,cap:r.cap})),
        })),
      });
      return atomic(db,()=>{
        const current=meta();
        if(current) return current.plan===plan?verdict:closed('already-configured');
        db.prepare('INSERT INTO w4r_meta VALUES(1,?,-1,0)').run(plan);
        for(const p of cfg.profiles) db.prepare('INSERT INTO w4r_profile(tenant) VALUES(?)').run(p.tenant);
        return verdict;
      });
    },
    admit(scope,{tenant,rows}={}) {
      if(!allowed(scope,tenant)) return refuses();
      return atomic(db,()=>{
        const current=meta();
        const plan=current?JSON.parse(current.plan):undefined;
        const p=plan?.profiles.find(item=>item.tenant===tenant);
        if(!p) return refuses('unenrolled');
        const relation=p.relationships.find(r=>r.name===scope.relationship);
        if(!relation) return refuses();
        if(!Array.isArray(rows)||!bounded(rows.length,1,p.cap)||
          rows.some(r=>!r||!name(r.id)||!bounded(r.due,1,maxTick)||!kinds.has(r.fixtureKind))||
          new Set(rows.map(r=>r.id)).size!==rows.length) return refuses('batch-shape');
        const additions=[];
        for(const r of rows) {
          const old=read(tenant,r.id);
          if(old) {
            if(old.principal!==scope.principal||old.relationship!==scope.relationship||old.due!==r.due||
              fixture(tenant,r.id)?.fixture_kind!==r.fixtureKind) return refuses();
            continue;
          }
          if(r.due<=current.cutoff) return refuses('before-cutoff');
          additions.push(r);
        }
        if(!additions.length) return {status:'existing'};
        if(profile(tenant).paused) return refuses('profile-paused');
        // Occupancy is reserved entries only (v3 W4.1): open and repair-held isolated rows. A settled row releases its charge.
        const ownCount=db.prepare("SELECT count(*) AS n FROM w4r_envelope WHERE tenant=? AND state IN ('open','isolated')").get(tenant).n;
        const relationCount=db.prepare("SELECT count(*) AS n FROM w4r_envelope WHERE tenant=? AND relationship=? AND state IN ('open','isolated')")
          .get(tenant,scope.relationship).n;
        if(ownCount+additions.length>p.cap) return refuses('tenant-full');
        if(relationCount+additions.length>relation.cap) return refuses('relationship-full');
        for(const r of additions) {
          db.prepare("INSERT INTO w4r_envelope(tenant,relationship,principal,id,due,state,charge,fence) VALUES(?,?,?,?,?,'open',1,'held')")
            .run(tenant,scope.relationship,scope.principal,r.id,r.due);
          db.prepare('INSERT INTO w4r_faultslot VALUES(?,?,?)').run(tenant,r.id,r.id);
          db.prepare('INSERT INTO w4r_business VALUES(?,?,?)').run(tenant,r.id,r.fixtureKind);
        }
        return {status:'reserved',count:additions.length};
      });
    },
    inspect(scope,tenant,id) {
      if(!allowed(scope,tenant)||!name(id)) return refuses();
      const row=read(tenant,id);
      if(!row||row.relationship!==scope.relationship||row.principal!==scope.principal) return refuses();
      if(!trusted(row)) return {status:'unverified'};
      return {status:row.state==='isolated'?'unknown':row.state,charged:true};
    },
    drain({tenant,step,cutoff}={},pause) {
      if(!name(tenant)||!bounded(step,0,maxTick)||!bounded(cutoff,0,maxTick)||
         (pause!==undefined&&!pauses.has(pause))) return {status:'stale'};
      let commit;
      try {
        commit=atomic(db,()=>{
          const current=meta();
          if(!current) return {status:'stale'};
          const plan=JSON.parse(current.plan);
          if(plan.schedule[step%plan.schedule.length]!==tenant) return {status:'stale'};
          const p=plan.profiles.find(x=>x.tenant===tenant);
          const lane=profile(tenant);
          if(!p||!lane) return {status:'stale'};
          if(lane.last_step===step) return cutoff===lane.last_cutoff?JSON.parse(lane.last_result):{status:'stale'};
          if(step!==current.step+1||cutoff<current.cutoff) return {status:'stale'};
          if(lane.paused) {
            const evidence={status:'paused',tenant,step,cutoff,removed:[],
              empty:due().get(tenant,cutoff,1)===undefined,paused:true};
            db.prepare('UPDATE w4r_meta SET step=?,cutoff=? WHERE id=1').run(step,cutoff);
            db.prepare('UPDATE w4r_profile SET last_step=?,last_cutoff=?,last_result=? WHERE tenant=?')
              .run(step,cutoff,JSON.stringify(evidence),tenant);
            cut(pause==='before-commit');
            return evidence;
          }
          cut(pause==='unreadable-envelope'||pause==='storage-fault');
          const pending=due().all(tenant,cutoff,p.budget);
          const removed=[];
          for(const envelope of pending) {
            if(profile(tenant).paused) break;
            cut(!trusted(envelope)||pause==='before-savepoint');
            const {id}=envelope;
            const kind=fixture(tenant,id)?.fixture_kind;
            // Only known business defects are isolatable. A SQLite/environment failure escapes
            // the savepoint handler; the outer rollback leaves no false acknowledgement.
            const defect=kind==='notice-collision'||kind==='unsupported'||kind==='unreadable-business'||kind===undefined;
            db.exec('SAVEPOINT w4_business');
            if(!defect||kind==='notice-collision') {
              notice(tenant,id,'ordinary');
              cut(settle(tenant,id,'settled').changes!==1);
              if(kind==='notice-collision') {
                const collision=db.prepare("INSERT INTO w4r_notice VALUES(?,?,'ordinary') ON CONFLICT(tenant,kind,id) DO NOTHING")
                  .run(tenant,id);
                cut(collision.changes!==0);
              }
            }
            if(defect) db.exec('ROLLBACK TO w4_business');
            db.exec('RELEASE w4_business');
            cut(pause==='after-savepoint');
            if(defect) {
              cut(settle(tenant,id,'isolated').changes!==1);
              db.prepare("INSERT INTO w4r_fault VALUES(?,?,'unknown')").run(tenant,id);
              notice(tenant,id,'fault');
              if(kind==='unsupported') db.prepare('UPDATE w4r_profile SET skew=skew+1,paused=CASE WHEN skew+1>=? THEN 1 ELSE paused END WHERE tenant=?')
                .run(p.skewLimit,tenant);
              cut(pause==='after-fault-intent');
            }
            removed.push(id);
          }
          const empty=due().get(tenant,cutoff,1)===undefined;
          const pausedNow=profile(tenant).paused===1;
          cut(removed.length<p.budget&&!empty&&!pausedNow);
          const evidence={status:'committed',tenant,step,cutoff,removed,empty,...(pausedNow?{paused:true}:{})};
          db.prepare('UPDATE w4r_meta SET step=?,cutoff=? WHERE id=1').run(step,cutoff);
          db.prepare('UPDATE w4r_profile SET last_step=?,last_cutoff=?,last_result=? WHERE tenant=?')
            .run(step,cutoff,JSON.stringify(evidence),tenant);
          cut(pause==='before-commit');
          return evidence;
        });
      } catch {
        return {status:'unverified'};
      }
      return commit.status==='committed'&&pause==='after-commit'?{status:'reply-lost'}:commit;
    },
  };
}
