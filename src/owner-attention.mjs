// An alert is not delivered until the one approved transport returns a receipt.
import { createHash } from 'node:crypto';

const prefix='attention:receipt:';
const digest=text=>createHash('sha256').update(text).digest('hex');
const noReceipt=message=>Object.assign(new Error(message),{notifyOutcome:'not_accepted'});

export function attentionStatus(db,threadId,available=true) {
  const items=db?.prepare(`SELECT value FROM bridge_state WHERE key GLOB 'attention:receipt:*'
    ORDER BY json_extract(value,'$.at') DESC,key LIMIT 20`).all().map(row=>JSON.parse(row.value))??[];
  return {channel:threadId?'t3':'none',state:!threadId||!available?'unresolved':items[0]?.state??'ready',
    reason:!threadId?'no_owner_thread':!available?'t3_unavailable':items[0]?.reason??null,items};
}

export function ownerAttention({db,threadId,send,available=()=>true,ledger,log,sanitize,stamp}) {
  const write=db.prepare('UPDATE bridge_state SET value=? WHERE key=?');
  const reserve=db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING');
  const saved=db.prepare('SELECT value FROM bridge_state WHERE key=?');
  const status=()=>attentionStatus(db,threadId,available());
  function destination() {
    if(!threadId) throw noReceipt('no owner thread configured');
    if(!available()) throw noReceipt('owner thread transport unavailable');
    return threadId;
  }
  async function sendToOwner(message) {
    const id=destination();
    const receipt=await send({threadId:id,message,mode:'queue'});
    if(!receipt||typeof receipt!=='object'||Array.isArray(receipt)||receipt.ok===false||receipt.error||
      ['refused','denied','rejected','failed','unresolved'].includes(receipt.state??receipt.status))
      throw new Error('owner thread returned no acceptance receipt');
    return receipt.written===true||receipt.state==='written'||receipt.status==='written'?'written':'accepted';
  }
  async function alert(title,text,idempotencyKey,{logged=false}={}) {
    const fields=sanitize(title,text), key=prefix+digest(idempotencyKey);
    let entry={condition:idempotencyKey,state:'logged',at:stamp(),reason:null};
    if(reserve.run(key,JSON.stringify(entry)).changes!==1) {
      const previous=JSON.parse(saved.get(key).value);
      // After a crash a local log cannot tell whether the send reached the thread. Never retry blindly.
      return previous.state==='accepted'||previous.state==='written';
    }
    if(!logged)log({kind:'alert',...fields});
    try {
      entry.state=await sendToOwner(`${fields.title}\n${fields.message}`);
    } catch(error) {
      entry.state='unresolved';
      entry.reason=!threadId?'no_owner_thread':!available()?'t3_unavailable':
        error.notifyOutcome==='not_accepted'?'not_accepted':'send_unconfirmed';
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
