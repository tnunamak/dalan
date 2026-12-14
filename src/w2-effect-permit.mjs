import {createHash} from 'node:crypto';

const NAT=value=>Number.isSafeInteger(value)&&value>=0;
const key=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const digest=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);

export function migrateW2EffectFence(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS w2_offline_effects(
      occurrence TEXT PRIMARY KEY, identity TEXT NOT NULL, accepted_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS w2_offline_effect_budget(
      owner_ref TEXT NOT NULL, root_ref TEXT NOT NULL, kind TEXT NOT NULL,
      cap INTEGER NOT NULL CHECK(cap>=0), used INTEGER NOT NULL CHECK(used>=0),
      PRIMARY KEY(owner_ref,root_ref,kind));
  `);
}

/** Standalone Store primitive. Qualification, current authority and any start are all supplied by the caller.
 * Mere receipt acceptance is not an installed turn. No work is launched and no reference is sent here.
 */
export function createW2EffectFence({db,clock,authorize,loadBytes}) {
  const effects=db.prepare('SELECT identity FROM w2_offline_effects WHERE occurrence=?');
  const budgets=db.prepare('SELECT cap,used FROM w2_offline_effect_budget WHERE owner_ref=? AND root_ref=? AND kind=?');
  const deny=(reason)=>({state:'withheld',reason});
  function shape(x) {
    if(!x||![x.occurrence,x.owner,x.root,x.binding,x.generation,x.session,x.reference].every(key)||
      !NAT(x.stopGeneration)||!NAT(x.expiry)||!NAT(x.cost)||!NAT(x.size)||x.size>8*1024*1024||!digest(x.sha256)||
      !['native','receiver','opaque-native'].includes(x.route)||!['continuation','attention'].includes(x.kind))return;
    return sha(JSON.stringify([x.occurrence,x.owner,x.root,x.binding,x.generation,x.session,x.stopGeneration,
      x.reference,x.route,x.expiry,x.cost,x.size,x.sha256,x.kind]));
  }
  function accept(x) {
    if(!db.isTransaction)throw new Error('w2_transaction_required');
    const identity=shape(x), now=clock();
    if(!identity||!NAT(now)||now>=x.expiry)return deny('ineligible_binding');
    const policy=authorize(x,'accept');
    if(policy?.qualified!==true||!NAT(policy.cap))return deny('ineligible_binding');
    const prior=effects.get(x.occurrence);
    const ref={reference:x.reference,sha256:x.sha256,size:x.size};
    if(prior) {
      if(prior.identity!==identity)return deny('occurrence_already_bound');
      return x.route==='opaque-native'?deny('opaque_native_follow_only'):{state:'accepted',replayed:true,...ref};
    }
    // This is an observed existing opaque following mode, not a new accept or paid effect. Fence its occurrence
    // without giving it a permit, even if a later requester or timeout offers a different route.
    if(x.route==='opaque-native') {
      db.prepare('INSERT INTO w2_offline_effects VALUES(?,?,?)').run(x.occurrence,identity,now);
      return deny('opaque_native_follow_only');
    }
    const row=budgets.get(x.owner,x.root,x.kind);
    const cap=row?Math.min(row.cap,policy.cap):policy.cap, used=row?.used??0;
    if(x.cost===0||used>cap||x.cost>cap-used)return deny('budget_unavailable');
    db.prepare(`INSERT INTO w2_offline_effect_budget VALUES(?,?,?,?,?) ON CONFLICT(owner_ref,root_ref,kind)
      DO UPDATE SET cap=excluded.cap,used=excluded.used`).run(x.owner,x.root,x.kind,cap,used+x.cost);
    db.prepare('INSERT INTO w2_offline_effects VALUES(?,?,?)').run(x.occurrence,identity,now);
    return {state:'accepted',replayed:false,...ref};
  }
  function startRead(x) {
    const identity=shape(x),now=clock();
    if(!identity||!NAT(now)||now>=x.expiry||x.route==='opaque-native'||effects.get(x.occurrence)?.identity!==identity||
      authorize(x,'start')?.qualified!==true)return deny('reference_unavailable');
    let bytes;
    try {bytes=loadBytes(x.reference);} catch {return deny('reference_unavailable');}
    if(!Buffer.isBuffer(bytes)||bytes.length!==x.size||sha(bytes)!==x.sha256)return deny('reference_unavailable');
    return {state:'ready',bytes:Buffer.from(bytes)};
  }
  return {accept,startRead};
}
