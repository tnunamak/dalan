// The T3 thread a job was sent from. T3 sets T3CODE_THREAD_ID for every agent program it starts, and a thread keeps its ID when the
// person moves it to another account, which gives it a new agent session.
const THREAD=/^[A-Za-z0-9._:%-]{8,1024}$/;
export const isThreadId=value=>typeof value==='string'&&THREAD.test(value);
export const currentThread=(env=process.env)=>isThreadId(env.T3CODE_THREAD_ID)?env.T3CODE_THREAD_ID:null;
/** How long another route waits before it asks again whether this thread was told (src/thread-messages.mjs, `responsible`). */
export const THREAD_WAIT_MS=5*60_000; // a stopped thread can keep it waiting for days
const ownSession=(address,consumer,env)=>consumer===`session:${address}`&&
  (address===`claude:${env.CLAUDE_CODE_SESSION_ID}`||address===`codex:${env.CODEX_THREAD_ID}`);
/** The thread that waits for a job's result, or null. A job for the owner's digest or the steward is not read by the agent that sent
 *  it, and `optedOut` (an explicit "deliver none") is the sender's own no. A `resume:` route to the session that sends names the same
 *  agent, so its thread waits; a route to another session does not. */
export function returnThread({consumer=null,delivery='none',optedOut=false,env=process.env}={}) {
  if(optedOut) return null;
  if(typeof delivery==='string'&&delivery.startsWith('resume:')&&!ownSession(delivery.slice('resume:'.length),consumer,env)) return null;
  const named=[delivery,consumer].find(value=>typeof value==='string'&&value.startsWith('t3:'))?.slice(3);
  if(named!==undefined) return isThreadId(named)?named:null;
  return typeof consumer==='string'&&/^(?:session|subagent):/.test(consumer)?currentThread(env):null;
}
