// Owner HTTP already accepts up to 3600s. This local requester surface keeps
// shorter defaults and makes a 30-minute wait an explicit opt-in.
export const requesterWaitDefaultSec=120;
export const requesterWaitMaxSec=1800;
export const requesterWaitChildMarginSec=30;
export const requesterWaitHostMarginSec=31;
export const requesterWaitHostMaxSec=requesterWaitMaxSec+requesterWaitHostMarginSec;
export const requesterWaitSeconds=value=>Math.min(requesterWaitMaxSec,Math.max(1,value??requesterWaitDefaultSec));
// A client that kills a tool call after its own timeout would drop a longer wait, so the wait ends 10 s before it.
export const requesterWaitClientMarginSec=10;
export const requesterWaitMaxFor=profile=>Number.isInteger(profile?.toolTimeoutSec)&&profile.toolTimeoutSec-requesterWaitClientMarginSec<requesterWaitMaxSec
  ?Math.max(1,profile.toolTimeoutSec-requesterWaitClientMarginSec):requesterWaitMaxSec;
export const requesterWaitChildMs=seconds=>(seconds+requesterWaitChildMarginSec)*1000;

export const requesterWaitExitCodes=Object.freeze({finished:0,blocker:3,question:3,cancelled:4,worker_break:5,timeout:124});
