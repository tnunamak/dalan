// One timer for both registered held-wake destinations; the adapters retain
// their own admission checks, durability and independent cursors.
export function createHeldWakeRelease({store,destinations,canCheck,trackRestartEffect,runDrain,log}) {
  let running=false;
  return async function releaseHeldWakes() {
    if(running||!canCheck()||!store.heldDeliveries(1).length) return;
    running=true;
    try {
      await trackRestartEffect(async()=>{
        let released=false;
        for(const route of ['t3','resume']) {
          if(!canCheck()) break;
          try {
            const destination=await destinations.for(route);
            if(canCheck()&&(await destination.releaseHeld({canRelease:canCheck})).length) released=true;
          } catch(error) { log({kind:'held_release_error',destination:route,reason:String(error?.message??error).slice(0,300)}); }
        }
        if(released&&canCheck()) runDrain();
      });
    } catch(error) { log({kind:"held_release_error",reason:String(error?.message??error).slice(0,300)}); }
    finally { running=false; }
  };
}
