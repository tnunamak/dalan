// Bound an already redacted JSON document without changing the type of a retained
// field. A long text keeps its beginning and says where it is cut; a list keeps
// whole rows. The full document is read through the CLI.
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value,key)).map(key=>[key,value[key]]));
const STATUS_FIRST=['verdict','version','supported_assignment_versions','paused','worker_break','default_worker','by_worker'];
// What a worker wrote comes before the notes on the way there.
const WORDS_FIRST=['report','result','summary','text'];
/** The longest beginning of a text, a record or a list for which `fits` says yes, or undefined when next to nothing would be left. */
function beginning(item,fits) {
  if(typeof item==='string') {
    const cut=n=>`${item.slice(0,/[\uD800-\uDBFF]/.test(item[n-1]??'')?n-1:n)}\n[cut here: the whole text has ${Buffer.byteLength(item)} bytes]`;
    let low=0,high=item.length;
    while(low<high) { const n=Math.ceil((low+high)/2); if(fits(cut(n)))low=n;else high=n-1; }
    return low>=200?cut(low):undefined;
  }
  if(Array.isArray(item)) {
    const rows=[];
    for(const row of item) { if(!fits([...rows,row]))break; rows.push(row); }
    return rows.length?rows:undefined;
  }
  if(!record(item))return undefined;
  const parts=new Map(), whole=()=>Object.fromEntries(Object.keys(item).filter(key=>parts.has(key)).map(key=>[key,parts.get(key)]));
  const with_=(key,part)=>{const had=parts.has(key),old=parts.get(key);parts.set(key,part);const ok=fits(whole());if(!ok){if(had)parts.set(key,old);else parts.delete(key);}return ok;};
  const long=Object.keys(item).filter(key=>!with_(key,item[key]));
  for(const key of long) {
    const part=beginning(item[key],candidate=>{const ok=with_(key,candidate);parts.delete(key);return ok;});
    if(part!==undefined)parts.set(key,part);
  }
  return parts.size?whole():undefined;
}
const READ_FIRST=['status','request_id','receipt_id','verdict','code','error','worker_text_is','total'];

function workerSummary(worker) {
  if (!record(worker)) return worker;
  const kept=pick(worker,['last_call_at','queued_waiting','queued_live','active_claims']);
  if(record(worker.capacity)) kept.capacity=pick(worker.capacity,['free_lanes']);
  if(record(worker.worker_break)) kept.worker_break=pick(worker.worker_break,['active','source','since','holds_jobs']);
  return kept;
}

export function boundedReadResult(value,cap,next,{status=false}={}) {
  // The ordinary read tools return objects. If an unexpected scalar/array is
  // too big, don't pretend it was complete or silently change its meaning.
  if(!record(value)) return {output_truncated:{omitted_fields:[],omitted_field_count:1,next}};
  const keys=Object.keys(value), kept={}, shortened=new Set(), omittedRows={};
  // Keep the omission note with the values, even for unusually long field names.
  function answer(candidate=kept, short=shortened, rows=omittedRows) {
    const omitted=keys.filter(key=>!Object.hasOwn(candidate,key));
    const note={omitted_fields:omitted,omitted_field_count:omitted.length,shortened_fields:[...short],omitted_rows:rows,next};
    let out={...candidate,output_truncated:note};
    if(bytes(out)>cap && bytes(note)>Math.floor(cap/4)) {
      note.omitted_fields=[];
      note.omitted_field_names_left_out=omitted.length;
      out={...candidate,output_truncated:note};
    }
    return out;
  }
  const set=(key,item,{short=false,missingRows}={})=>{
    const candidate={...kept,[key]:item};
    const fields=new Set(shortened);if(short)fields.add(key);
    const rows={...omittedRows};if(missingRows!==undefined)rows[key]=missingRows;
    if(bytes(answer(candidate,fields,rows))>cap)return false;
    Object.defineProperty(kept,key,{value:item,enumerable:true,configurable:true,writable:true});
    if(short)shortened.add(key);if(missingRows!==undefined)omittedRows[key]=missingRows;
    return true;
  };
  const order=[...new Set([...(status?STATUS_FIRST:READ_FIRST),...keys])].filter(key=>Object.hasOwn(value,key));
  const long=[];
  for(const key of order) {
    const item=value[key];
    if(set(key,item))continue;
    if(!status){long.push(key);continue;}
    if(key==='by_worker'&&record(item)) {
      const rows=Object.entries(item);let included={};
      set(key,included,{short:true,missingRows:rows.length});
      for(const [name,worker] of rows) {
        const candidate={...included,[name]:workerSummary(worker)};
        if(!set(key,candidate,{short:true,missingRows:rows.length-Object.keys(candidate).length}))break;
        included=candidate;
      }
    }
  }
  // Everything short is in. The rest shares what is left, the worker's words first.
  for(const key of [...long].sort((a,b)=>Number(WORDS_FIRST.includes(b))-Number(WORDS_FIRST.includes(a)))) {
    const item=value[key];
    if(Array.isArray(item)) {
      let included=[];set(key,included,{short:true,missingRows:item.length});
      for(const row of item) {
        const candidate=[...included,row];
        if(!set(key,candidate,{short:true,missingRows:item.length-candidate.length}))break;
        included=candidate;
      }
    } else {
      const part=beginning(item,candidate=>{const ok=set(key,candidate,{short:true});if(ok){delete kept[key];shortened.delete(key);}return ok;});
      if(part!==undefined)set(key,part,{short:true});
    }
  }
  const result=answer();
  if(bytes(result)<=cap)return result;
  return {output_truncated:{omitted_fields:[],omitted_field_names_left_out:keys.length,omitted_field_count:keys.length,next}};
}
