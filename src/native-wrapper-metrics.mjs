// Aggregate only explicitly observed host metadata. Never retain event payloads.
const nat=n=>Number.isSafeInteger(n)&&n>=0;
const actors=['parent','wrapper'];
const suites=['claude-code','codex'];
const semantic=['input_includes_cache_read','input_excludes_cache_read','unspecified'];
const validName=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(s);

export function aggregateNativeMetrics({host,clock_id,events}){
  if(!suites.includes(host)||!validName(clock_id)||!Array.isArray(events))throw Error('invalid capture envelope');
  const project=e=>{
    if(!e||typeof e!=='object')throw Error('invalid capture event');
    switch(e.kind){
      case 'wait_start':
      case 'wait_end':
        if(e.clock_id!==clock_id||!nat(e.at_ms)||!validName(e.wait_id))throw Error('invalid elapsed wait observation');
        return {kind:e.kind,at_ms:e.at_ms,wait_id:e.wait_id};
      case 'coverage':
        if(!actors.includes(e.actor)||!['turns','usage'].includes(e.metric)||typeof e.complete!=='boolean')throw Error('invalid capture coverage');
        return {kind:e.kind,actor:e.actor,metric:e.metric,complete:e.complete};
      case 'model_turn':
        if(!actors.includes(e.actor)||!validName(e.turn_id)||!validName(e.source))throw Error('invalid model observation');
        return {kind:e.kind,actor:e.actor,turn_id:e.turn_id,source:e.source};
      case 'usage_delta':
        if(!actors.includes(e.actor)||!validName(e.observation_id)||!validName(e.source)||!semantic.includes(e.cache_semantics))throw Error('invalid usage provenance');
        return {kind:e.kind,actor:e.actor,observation_id:e.observation_id,source:e.source,cache_semantics:e.cache_semantics,
          input:nat(e.input_tokens)?e.input_tokens:null,output:nat(e.output_tokens)?e.output_tokens:null,
          cache_read:nat(e.cache_read_tokens)?e.cache_read_tokens:null,cache_write:nat(e.cache_write_tokens)?e.cache_write_tokens:null};
      default: return null;
    }
  };
  const facts=events.map(project).filter(Boolean);
  const unique=(list,key)=>{
    const got=new Map();
    for(const entry of list){
      const k=key(entry),old=got.get(k);
      if(old&&JSON.stringify(old)!==JSON.stringify(entry))throw Error('conflicting replay evidence');
      got.set(k,entry);
    }
    return [...got.values()];
  };
  const waits=unique(facts.filter(e=>e.kind.startsWith('wait_')),e=>e.wait_id+':'+e.kind);
  const ids=[...new Set(waits.map(e=>e.wait_id))];
  const intervals=ids.map(wait_id=>{
    const start=waits.find(e=>e.wait_id===wait_id&&e.kind==='wait_start');
    const end=waits.find(e=>e.wait_id===wait_id&&e.kind==='wait_end');
    if(!start||!end||start.at_ms>end.at_ms)return null;
    return [start.at_ms,end.at_ms];
  }).sort((a,b)=>(a?.[0]??Infinity)-(b?.[0]??Infinity));
  const complete=intervals.every(Boolean);
  let elapsed_ms=null;
  if(complete&&intervals.length){
    let last=0;elapsed_ms=0;
    for(const [lo,hi] of intervals){elapsed_ms+=Math.max(0,hi-Math.max(last,lo));last=Math.max(last,hi);}
  }
  const usage=actor=>{
    const scoped=facts.filter(e=>e.actor===actor);
    const coverage=metric=>scoped.some(e=>e.kind==='coverage'&&e.metric===metric&&e.complete)&&
      !scoped.some(e=>e.kind==='coverage'&&e.metric===metric&&!e.complete);
    const turns=unique(scoped.filter(e=>e.kind==='model_turn'),e=>e.turn_id);
    const measurements=unique(scoped.filter(e=>e.kind==='usage_delta'),e=>e.observation_id);
    const cache=[...new Set(measurements.map(e=>e.cache_semantics))];
    const sum=k=>coverage('usage')&&measurements.length&&measurements.every(e=>e[k]!==null)
      ?measurements.reduce((acc,e)=>acc+e[k],0):null;
    return {turns:coverage('turns')?turns.length:null,turn_sources:[...new Set(turns.map(e=>e.source))].sort(),
      input_tokens:cache.length===1?sum('input'):null,output_tokens:sum('output'),
      cache_read_tokens:sum('cache_read'),cache_write_tokens:sum('cache_write'),
      reported_cache_semantics:cache.sort(),usage_sources:[...new Set(measurements.map(e=>e.source))].sort()};
  };
  return {host,waits:ids.length,timing_complete:complete&&ids.length>0,elapsed_ms,parent:usage('parent'),wrapper:usage('wrapper')};
}
