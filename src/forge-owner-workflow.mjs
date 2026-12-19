import { followForgeChecks } from './forge-follow.mjs';
import { forgeVerdict, jobPatchSha256, jobRepo, observationFromVerdict, prNumber, verificationEvidence } from './forge-verification.mjs';

const head=/^[a-f0-9]{40}$/;
const same=(a,b)=>a&&b&&['request_id','patch_sha256','repo','head_sha','pr_url','branch','generation'].every(k=>a[k]===b[k]);
const refused=code=>Object.assign(new Error(code),{code});
const bindingFor=(job,b)=>job?.status==='finished'&&b?.job_status==='finished'&&
  b.request_id===job.request_id&&jobPatchSha256(job)!==null&&b.patch_sha256===jobPatchSha256(job)&&
  jobRepo(job)!==null&&b.repo===jobRepo(job)&&head.test(b.head_sha??'')&&prNumber(b.pr_url,b.repo)!==null&&
  typeof b.branch==='string'&&Number.isSafeInteger(b.generation)&&b.generation>0&&Number.isFinite(Date.parse(b.published_at))?b:null;

// Adapters are panel/CLI owner operations, never worker tools. The server
// remains the authority for the sealed report, W3 head, and current binding.
export function ownerForgeWorkflow({job,get,post,readChecks,now=Date.now,poll=followForgeChecks}) {
  const read=async({signal}={})=>{
    let evidence;
    try {evidence=await get(job.request_id,{signal});}
    catch(error) {
      signal?.throwIfAborted();
      if(error?.http_status===404 || error?.code==='forge_observation_route_unavailable')
        throw refused('forge_observation_route_unavailable');
      throw error;
    }
    if(!evidence||!Object.hasOwn(evidence,'generation_fence'))throw refused('forge_observation_route_unavailable');
    if(evidence.generation_fence!==1)throw refused('forge_observation_version_unsupported');
    return {binding:bindingFor(job,evidence?.binding),current:evidence?.current??null};
  };
  const observe=async(b,{signal}={})=>{
    let verdict;
    const clock=()=>Math.max(now(),Date.parse(b.published_at));
    try {
      const raw=await readChecks({repo:b.repo,headSha:b.head_sha,signal});
      verdict=forgeVerdict(raw,{publication:{...b,at:b.published_at},now:clock()});
    } catch(error) {
      signal?.throwIfAborted();
      verdict={reason:'forge_ci_unreadable',head_sha:b.head_sha,pr_url:b.pr_url,observed_at:new Date(clock()).toISOString()};
    }
    const observation=observationFromVerdict(b,verdict,clock());
    return {state:observation?.state??'unreadable',reason:observation?.reason??(observation?null:'forge_ci_unreadable'),verdict,observation};
  };
  const append=async(b,seen,{signal,reason}={})=>{
    signal?.throwIfAborted();
    if(!seen.observation) throw refused('forge_observation_not_recorded');
    return post(job.request_id,{...seen.observation,...(reason?{reason}:{})},
      {signal,expectedBinding:{generation:b.generation,branch:b.branch}});
  };
  return {
    // Old/disabled bridge is a soft fallback for legacy reads and a truthful
    // unavailability for explicit recording; never post against local audit.
    read,
    async record({rerun=false,signal}={}) {
      const start=await read({signal});
      const b=start.binding;
      if(!b)return {state:'not_run',reason:'not_published'};
      const seen=await observe(b,{signal});
      if(rerun&&(!['passed','failed'].includes(seen.state)||!['passed','failed'].includes(start.current?.state)||
         seen.state===start.current.state))throw refused('forge_observation_conflict');
      try {
        const receipt=await append(b,seen,{signal,reason:rerun?'forge_rerun':null});
        // Do not present a superseded head as current, even if its write won.
        const current=await read({signal});
        if(!same(b,current.binding))return {state:'not_run',reason:'forge_observation_binding_mismatch',receipt};
        return {...verificationEvidence(job,{recordedForge:current.current}),receipt};
      } catch(error) {
        signal?.throwIfAborted();
        if(rerun)throw error;
        // A transient write may race with publication replacement. Only
        // show a stored projection after an exact binding reread.
        let current;
        try {current=await read({signal});} catch {signal?.throwIfAborted();}
        if(!same(b,current?.binding))return {state:'not_run',reason:'forge_observation_not_recorded'};
        return {...verificationEvidence(job,{recordedForge:current.current,forge:current.current?null:seen.verdict}),
          observation_not_recorded:true};
      }
    },
    async recordDraft(draft,{signal}={}) {
      if(!draft?.published||!draft.pr_url||!head.test(draft.verified_head_sha??''))return null;
      try {
        const {binding:b}=await read({signal});
        if(!b||b.pr_url!==draft.pr_url||b.head_sha!==draft.verified_head_sha||
           b.branch!==draft.branch||b.generation!==draft.generation)return {observation_not_recorded:true};
        const observed_at=new Date(Math.max(now(),Date.parse(b.published_at))).toISOString();
        // Pending means only that this draft has not yet been observed running CI.
        const verdict={entry:{head_sha:b.head_sha,pr_url:b.pr_url,observed_at,state:'pending',checks:[]}};
        return {receipt:await append(b,{observation:observationFromVerdict(b,verdict)},{signal})};
      } catch {signal?.throwIfAborted();return {observation_not_recorded:true};}
    },
    async follow(options={}) {
      // The first owner lookup is inside the deadline, like every poll.
      return poll({...options,readPublication:async opts=>(await read(opts)).binding,
        observe,record:append});
    }
  };
}
