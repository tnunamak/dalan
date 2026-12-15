// The telemetry gate. Everything the bridge hands to a tracer passes through here, so what can leave is fixed by this file,
// not by what each call site remembers to leave out. A span name or attribute that is not listed is dropped; so is a value that
// is not a short plain string, a finite number or a boolean. Prompts, file contents, report prose, tokens and secrets are
// unbounded or free text, so none can fit through. Events, links, exception records and status messages are not passed at all.
import {trace} from '@opentelemetry/api';
export const TELEMETRY_SCHEMA='dalan.telemetry/1'; // bump when the allow-list changes shape
export const MAX_ATTRIBUTE_VALUE_LENGTH=64; // the longest string value that may be exported
export const ALLOWED_SPAN_NAMES=Object.freeze(['dalan job','dalan attempt','dalan run','dalan delivery','dalan refusal','dalan cleanup','invoke_agent dalan worker']);
export const ALLOWED_ATTRIBUTES=Object.freeze([
  'dalan.telemetry.schema','dalan.job.correlation','dalan.attempt.correlation','dalan.run.correlation','dalan.delivery.correlation',
  'dalan.phase.kind','dalan.phase.outcome','dalan.evidence.source','gen_ai.operation.name','error.type',
]);
const allowedAttributes=new Set(ALLOWED_ATTRIBUTES),allowedNames=new Set(ALLOWED_SPAN_NAMES);
const allowedValue=v=>typeof v==='string'?v.length<=MAX_ATTRIBUTE_VALUE_LENGTH:typeof v==='number'?Number.isFinite(v):typeof v==='boolean';
export const attributeAllowed=(name,value)=>allowedAttributes.has(name)&&allowedValue(value);
export function gateAttributes(attributes){
  const kept={};
  for(const [k,v] of Object.entries(attributes??{})) if(attributeAllowed(k,v)) kept[k]=v;
  return kept;
}
const ignoreError=fn=>{try{return fn();}catch{return undefined;}};
// Wraps a tracer: the returned tracer can only start allow-listed spans and set allow-listed attributes.
export function gateTracer(tracer){
  return {startSpan(name,options={},context){
    if(!allowedNames.has(name)) return null;
    const raw=tracer.startSpan(name,{...options,attributes:{...gateAttributes(options.attributes),'dalan.telemetry.schema':TELEMETRY_SCHEMA}},context);
    if(!raw) return null;
    // Inherits anything else the raw span exposes read-only; every call that could carry content is replaced.
    const span=Object.create(raw);
    return Object.assign(span,{
      setAttribute(k,v){if(attributeAllowed(k,v))raw.setAttribute(k,v);return span;},
      setAttributes(a){for(const [k,v] of Object.entries(a??{}))if(attributeAllowed(k,v))raw.setAttribute(k,v);return span;},
      setStatus(s){raw.setStatus({code:s?.code});return span;}, // never the message
      addEvent(){return span;},addLink(){return span;},addLinks(){return span;},recordException(){},updateName(){return span;},
      end(t){return raw.end(t);},isRecording(){return ignoreError(()=>raw.isRecording())??false;},spanContext(){return raw.spanContext?.();},
    });
  }};
}
export const defaultTracer=()=>trace.getTracer('dalan.bridge');
