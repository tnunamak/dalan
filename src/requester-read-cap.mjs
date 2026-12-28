// Bound an already redacted JSON document without cutting a value or changing
// the type of a retained field. The full document is read through the CLI.
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value,key)).map(key=>[key,value[key]]));
const STATUS_FIRST=['verdict','version','supported_assignment_versions','paused','worker_break','default_worker','by_worker'];
const READ_FIRST=['status','request_id','receipt_id','verdict','code','error','worker_text_is','total'];

function workerSummary(worker) {
  if (!record(worker)) return worker;
  const kept=pick(worker,['last_call_at','queued_waiting','queued_live','active_claims']);
  if(record(worker.capacity)) kept.capacity=pick(worker.capacity,['free_lanes']);
  if(record(worker.worker_break)) kept.worker_break=pick(worker.worker_break,['active']);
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
  for(const key of order) {
    const item=value[key];
    if(set(key,item))continue;
    if(status&&key==='by_worker'&&record(item)) {
      const rows=Object.entries(item);let included={};
      set(key,included,{short:true,missingRows:rows.length});
      for(const [name,worker] of rows) {
        const candidate={...included,[name]:workerSummary(worker)};
        if(!set(key,candidate,{short:true,missingRows:rows.length-Object.keys(candidate).length}))break;
        included=candidate;
      }
    } else if(!status&&Array.isArray(item)) {
      let included=[];set(key,included,{short:true,missingRows:item.length});
      for(const row of item) {
        const candidate=[...included,row];
        if(!set(key,candidate,{short:true,missingRows:item.length-candidate.length}))break;
        included=candidate;
      }
    }
  }
  const result=answer();
  if(bytes(result)<=cap)return result;
  return {output_truncated:{omitted_fields:[],omitted_field_names_left_out:keys.length,omitted_field_count:keys.length,next}};
}
