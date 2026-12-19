// Readiness for a scoped startup stage, never a process- or listener-health verdict.
export function createStartupStage({canStart,run,onFailure=()=>{}}) {
  let state='pending',active=null;
  return {
    status:()=>state,
    ready:()=>state==='ready',
    attempt() {
      if(active)return active;
      if(state==='ready'||!canStart())return Promise.resolve(false);
      active=Promise.resolve().then(()=>{
        if(!canStart())return false;
        return Promise.resolve(run()).then(()=>{state='ready';return true;});
      }).catch(error=>{onFailure(error);return false;}).finally(()=>{active=null;});
      return active;
    },
  };
}
