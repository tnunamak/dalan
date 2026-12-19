// Inert proof-scan stage, not publication authority or a production log reader.
// The reader must guarantee an immutable generation identity for all bytes it serves.
const RECOVERY = 'Keep the original audit unchanged and retry with a verified reader and sufficient scan budget.';
const fields=['at','request_id','repo','patch_sha256','branch','pr_url','head_sha','visibility'];
const limits={chunkBytes:64*1024,recordBytes:1024*1024,scanBytes:16*1024*1024,sliceMs:250,scanMs:2000};

export function scanPublicationAuditProof(source,select,{
  chunkBytes=32*1024,recordBytes=128*1024,scanBytes=8*1024*1024,
  sliceMs=50,scanMs=1000,now=()=>performance.now(),
}={}) {
  const incomplete=reason=>({state:'incomplete',reason,recovery:RECOVERY});
  const options={chunkBytes,recordBytes,scanBytes,sliceMs,scanMs};
  if(Object.entries(options).some(([name,value])=>!Number.isSafeInteger(value)||value<1||value>limits[name]))
    return incomplete('unsupported_budget');
  let previous=-Infinity;
  const sample=()=>{
    let current;
    try{current=now();}catch{return null;}
    if(!Number.isFinite(current)||current<previous)return null;
    previous=current;
    return current;
  };
  const started=sample();
  if(started===null)return incomplete('clock_unavailable');
  const elapsed=(current,slice)=>{
    if(current===null)return 'clock_unavailable';
    if(current-started>=scanMs)return 'scan_time_budget';
    return current-slice>=sliceMs?'slice_time_budget':null;
  };
  const timed=slice=>elapsed(sample(),slice);
  let pin;
  try { pin=source.snapshot(); }catch{return incomplete('source_unavailable');}
  const openingLate=timed(started);if(openingLate)return incomplete(openingLate);
  if(typeof pin?.identity!=='string'||!pin.identity||pin.identity.length>512||
      !Number.isSafeInteger(pin.end)||pin.end<0)return incomplete('invalid_source_boundary');
  const {identity,end}=pin;
  if(end>scanBytes)return incomplete('scan_byte_budget');
  const record=new Uint8Array(recordBytes),decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
  let used=0,offset=0,recordStart=0,latest=null;
  while(offset<end) {
    const slice=sample(), startLate=elapsed(slice,slice);
    if(startLate)return incomplete(startLate);
    const size=Math.min(chunkBytes,end-offset);
    let bytes;
    try{bytes=source.read(offset,size);}catch{return incomplete('source_read_failed');}
    if(!(bytes instanceof Uint8Array)||bytes.length===0||bytes.length>size)return incomplete('source_read_incomplete');
    const late=timed(slice);if(late)return incomplete(late);
    for(let i=0;i<bytes.length;i++){
      if(bytes[i]!==10){
        if(used===record.length)return incomplete('record_byte_budget');
        record[used++]=bytes[i];continue;
      }
      let line,row,parsed=true;
      try{line=decoder.decode(record.subarray(0,used));}catch{return incomplete('record_encoding_unverified');}
      // A terminated line that was fully read but isn't JSON is a known malformed
      // legacy record, not an unread suffix. JSON.parse retains last-key semantics.
      try{row=JSON.parse(line);}catch{parsed=false;}
      if(parsed){
        let selected;
        try{selected=select(row);}catch{return incomplete('selection_unsupported');}
        if(typeof selected!=='boolean')return incomplete('selection_unsupported');
        if(selected) {
          if(!row||typeof row!=='object'||Array.isArray(row))return incomplete('projection_unsupported');
          const proof={};
          for(const key of fields) if(Object.hasOwn(row,key)){
            if(typeof row[key]!=='string'||Buffer.byteLength(row[key])>512)return incomplete('projection_unsupported');
            proof[key]=row[key];
          }
          if(Object.hasOwn(row,'generation')){
            if(!Number.isSafeInteger(row.generation))return incomplete('projection_unsupported');
            proof.generation=row.generation;
          }
          if(Object.hasOwn(row,'stale')){
            if(typeof row.stale!=='boolean')return incomplete('projection_unsupported');
            proof.stale=row.stale;
          }
          latest={offset:recordStart,proof};
        }
      }
      used=0;recordStart=offset+i+1;
      const late=timed(slice);if(late)return incomplete(late);
    }
    offset+=bytes.length;
    const expired=timed(slice);if(expired)return incomplete(expired);
  }
  if(used!==0)return incomplete('unfinished_record');
  const checking=sample(), closingLate=elapsed(checking,checking);
  if(closingLate)return incomplete(closingLate);
  let after;
  try{after=source.snapshot();}catch{return incomplete('source_unavailable');}
  const late=timed(checking);if(late)return incomplete(late);
  if(after?.identity!==identity||after.end!==end)return incomplete('source_changed');
  const coverage={identity,end};
  return latest?{state:'found',coverage,...latest}:{state:'absent',coverage};
}
