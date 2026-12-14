// An alert is not delivered until the one approved transport returns a receipt.
import { createHash } from 'node:crypto';

const prefix='attention:receipt:';
const digest=text=>createHash('sha256').update(text).digest('hex');
const noReceipt=(message,notifyReason='not_accepted')=>Object.assign(new Error(message),{notifyOutcome:'not_accepted',notifyReason});
const retryable=new Set(['no_owner_thread','t3_unavailable','not_accepted']);


const routeBinding=threadId=>typeof threadId==='string'&&threadId.length>0
  ?digest('attention:t3-route:v1\0'+threadId):null;
const isAmbiguous=item=>item?.state==='logged'||item?.state==='unresolved'&&item.reason==='send_unconfirmed';

/** Owner-facing advice from local receipt evidence only. It never reconciles or retries a send. */
function attentionRecovery(threadId,available,items,stuck) {
  const readQueue=state=>({state,next_step:'read_queue'});
  if(!threadId) return readQueue('no_route');
  if(available===false) return readQueue('inactive_route');
  const binding=routeBinding(threadId);
  if(available!==true||!binding) return readQueue('unknown');
  const current=item=>item?.route_binding===binding;
  // A later accepted alert cannot settle a separate unresolved alert on the same destination.
  const pending=items.find(item=>current(item)&&isAmbiguous(item));
  if(pending) {
    // Only repeat a bounded local reference already visible in the displayed receipt.
    const ref=pending.condition;
    if(typeof ref==='string'&&ref.length<=128&&/^[a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)*$/.test(ref)&&!ref.includes(threadId))
      return {state:'ambiguous_send',next_step:'reconcile_send',reference:ref};
    return readQueue('ambiguous_send');
  }
  // Precisely matched unresolved evidence outside the displayed window has no public reference.
  if(current(stuck)&&isAmbiguous(stuck)) return readQueue('ambiguous_send');
  const latest=items[0];
  if(!current(latest)) return readQueue('unknown');
  if(latest.state==='accepted'||latest.state==='written') return readQueue('reader_unverified');
  if(latest.state==='unresolved'&&retryable.has(latest.reason)) return readQueue('definite_non_send');
  return readQueue('unknown');
}
const publicReceipt=item=>{
  if(!item||typeof item!=='object'||Array.isArray(item)) return item;
  const {route_binding,...legacy}=item;
  return legacy;
};
export function attentionStatus(db,threadId,available=true) {
  const items=db?.prepare(`SELECT value FROM bridge_state WHERE key GLOB 'attention:receipt:*'
    ORDER BY json_extract(value,'$.at') DESC,key LIMIT 20`).all().map(row=>JSON.parse(row.value))??[];
  // A reservation still 'logged' means the bridge stopped before it learned whether the send landed: unresolved, not retried.
  const unresolved=db?.prepare(`SELECT value FROM bridge_state WHERE key GLOB 'attention:receipt:*' AND json_extract(value,'$.state') IN ('unresolved','logged')
    ORDER BY json_extract(value,'$.at') DESC,key LIMIT 1`).get();
  const stuck=unresolved&&JSON.parse(unresolved.value);
  const statusItem=stuck?(stuck.state==='logged'?{...stuck,state:'unresolved',reason:'send_unconfirmed'}:stuck):items[0];
  return {channel:threadId?'t3':'none',state:!threadId||!available?'unresolved':statusItem?.state??'ready',
    reason:!threadId?'no_owner_thread':!available?'t3_unavailable':statusItem?.reason??null,
    items:items.map(publicReceipt),recovery:attentionRecovery(threadId,available,items,stuck)};
}

export function ownerAttention({db,threadId,send,available=()=>true,ledger,log,sanitize,stamp}) {
  const write=db.prepare('UPDATE bridge_state SET value=? WHERE key=?');
  const reserve=db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING');
  const saved=db.prepare('SELECT value FROM bridge_state WHERE key=?');
  const reclaim=db.prepare('UPDATE bridge_state SET value=? WHERE key=? AND value=?');
  const status=()=>attentionStatus(db,threadId,available());
  function destination() {
    if(!threadId) throw noReceipt('no owner thread configured','no_owner_thread');
    if(!available()) throw noReceipt('owner thread transport unavailable','t3_unavailable');
    return threadId;
  }
  async function sendToOwner(message) {
    const id=destination();
    const receipt=await send({threadId:id,message,mode:'queue'});
    if(!receipt||typeof receipt!=='object'||Array.isArray(receipt)) throw new Error('owner thread returned no acceptance receipt');
    const state=receipt.state??receipt.status;
    if(['not_accepted','refused','denied','rejected'].includes(state)||receipt.off===true)
      throw noReceipt('owner thread refused the send');
    if(receipt.ok===false||receipt.error||['failed','unresolved','uncertain'].includes(state))
      throw new Error('owner thread returned no acceptance receipt');
    if(receipt.written===true||state==='written') return 'written';
    if(receipt.accepted===true||state==='accepted'||state==='queued') return 'accepted';
    throw new Error('owner thread returned no acceptance receipt');
  }
  async function alert(title,text,idempotencyKey,{logged=false}={}) {
    const fields=sanitize(title,text), key=prefix+digest(idempotencyKey);
    let entry={condition:idempotencyKey,state:'logged',at:stamp(),reason:null};
    // Private attribution for status only. The idempotency key and send/retry behavior are unchanged.
    const binding=routeBinding(threadId);
    if(binding) entry.route_binding=binding;
    if(reserve.run(key,JSON.stringify(entry)).changes!==1) {
      const value=saved.get(key)?.value;
      const previous=value&&JSON.parse(value);
      if(previous?.state==='accepted'||previous?.state==='written') return true;
      // A reservation or an unconfirmed send may have reached the thread. Retry only a definite non-send.
      if(previous?.state!=='unresolved'||!retryable.has(previous.reason)||
        reclaim.run(JSON.stringify(entry),key,value).changes!==1) return false;
    }
    if(!logged)log({kind:'alert',...fields});
    try {
      entry.state=await sendToOwner(`${fields.title}\n${fields.message}`);
    } catch(error) {
      entry.state='unresolved';
      entry.reason=error?.notifyOutcome==='not_accepted'?(error.notifyReason??'not_accepted'):'send_unconfirmed';
    }
    entry.at=stamp();
    write.run(JSON.stringify(entry),key);
    return entry.state==='accepted'||entry.state==='written';
  }
  async function notify(worker,text,key) {
    const id=destination();
    const fields=sanitize('Dalan message',text);
    // Do not mistake a cached receipt for an old destination (including ntfy) for delivery here.
    return ledger.send(`owner-thread:${id}:${worker}`,fields.message,key,async()=>{
      await sendToOwner(`${fields.title}\n${fields.message}`);
      return true;
    });
  }
  return {status,alert,notify};
}
