// A local, no-network telemetry sink: one JSON line per finished span in a size-bounded file. No SDK, no collector, no socket.
// Enabled only by DALAN_TELEMETRY_FILE (an absolute path). When the file passes MAX_FILE_BYTES it is renamed to <file>.1,
// replacing the previous .1, so the sink never holds more than about twice the bound. Lines carry only what the gate lets through.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {trace} from '@opentelemetry/api';
export const MAX_FILE_BYTES=1024*1024;
const hex=n=>crypto.randomBytes(n).toString('hex');
export function createFileTracer({file,maxBytes=MAX_FILE_BYTES,now=Date.now}){
  if(typeof file!=='string'||!path.isAbsolute(file)) throw new Error('DALAN_TELEMETRY_FILE must be an absolute path');
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  const write=line=>{
    try{
      if(fs.existsSync(file)&&fs.statSync(file).size>=maxBytes) fs.renameSync(file,file+'.1');
      fs.appendFileSync(file,line+'\n',{mode:0o600});
    }catch{ /* telemetry never changes a bridge outcome */ }
  };
  return {startSpan(name,options={},context){
    const parent=context?trace.getSpan(context)?.spanContext?.():undefined;
    const ids={trace_id:parent?.traceId??hex(16),span_id:hex(8),parent_span_id:parent?.spanId??null};
    const attributes={...options.attributes};
    let status=null,ended=false;
    const start=options.startTime??now();
    return {
      setAttribute(k,v){attributes[k]=v;return this;},setStatus(s){status=s?.code??null;return this;},
      spanContext:()=>({traceId:ids.trace_id,spanId:ids.span_id,traceFlags:1}),isRecording:()=>!ended,
      end(at){
        if(ended)return;ended=true;
        write(JSON.stringify({name,...ids,start_ms:start,end_ms:at??now(),status,attributes}));
      },
    };
  }};
}
