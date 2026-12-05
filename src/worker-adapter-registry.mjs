import {ADAPTER_QUALIFICATIONS} from './execution.mjs';

const unavailable=()=>Object.assign(Error('worker_adapter_unavailable'),{code:'worker_adapter_unavailable'});

// A configured route is a callable local binding, not permission to start
// a job. Keep the existing operator-driven boundary and adapter fences.
export function workerAdapterDispatcher({store,configuredAdapter,entries=[]}){
  const registered=new Map();
  for(const {worker,adapter,step} of entries){
    if(!Object.hasOwn(ADAPTER_QUALIFICATIONS,adapter)||typeof step!=='function'||registered.has(worker)||
      configuredAdapter(worker)!==adapter)throw unavailable();
    registered.set(worker,{adapter,step});
  }
  return {
    enabled:registered.size>0,
    async step(input){
      store.owner(input.requestId,input.ownerCapability);
      const worker=store.get(input.requestId).target_worker;
      const binding=registered.get(worker);
      if(!binding||configuredAdapter(worker)!==binding.adapter)throw unavailable();
      return binding.step(input);
    }
  };
}
