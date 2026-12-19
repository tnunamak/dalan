import { callT3, listArgs, readArgs, createArgs, threadSendArgs, waitArgs } from './t3.mjs';

const waitBudgetMs = ms => Math.max(1, Math.min(115000, Math.floor(ms ?? 115000)));

function setArgs(a) {
  const args=['threads','set','--thread',a.threadId];
  for (const [flag,value] of [
    ['--provider',a.provider],
    ['--model',a.model],
    ['--thinking-effort',a.thinkingEffort],
    ['--permission',a.permission],
    ['--interaction-mode',a.interactionMode],
    ['--speed-mode',a.speedMode]
  ]) if(value) args.push(flag,String(value));
  for (const option of a.options ?? []) args.push('--option', String(option));
  return args;
}

function idsFrom(value) {
  const thread=value?.thread, project=value?.project, message=value?.message;
  const addUnique=(array,item)=>{ if(item&&!array.includes(item)) array.push(item); };
  const ids={threadIds:[],projectIds:[],runIds:[],messageIds:[]};
  addUnique(ids.threadIds,thread?.id);
  addUnique(ids.projectIds,project?.id ?? thread?.projectId);
  addUnique(ids.messageIds,message?.messageId);
  addUnique(ids.runIds,thread?.activeRun?.runId ?? thread?.latestRun?.runId);
  for (const item of value?.threads ?? []) {
    addUnique(ids.threadIds,item.id);
    addUnique(ids.projectIds,item.projectId);
    addUnique(ids.runIds,item.activeRun?.runId ?? item.latestRun?.runId);
  }
  for (const item of value?.projects ?? []) addUnique(ids.projectIds,item.id);
  // The CLI returns thread.messages ({messageId, runId}), never thread.turns;
  // a wait's partial read nests the same shape under partial.thread.
  for (const t of [thread, value?.partial?.thread]) {
    if (!t) continue;
    addUnique(ids.threadIds,t.id);
    addUnique(ids.projectIds,t.projectId);
    addUnique(ids.runIds,t.activeRun?.runId ?? t.latestRun?.runId);
    for (const item of t.queue ?? []) addUnique(ids.runIds,item.runId);
    for (const item of t.messages ?? []) {
      addUnique(ids.runIds,item.runId);
      addUnique(ids.messageIds,item.messageId);
    }
  }
  return Object.fromEntries(Object.entries(ids).filter(([,items])=>items.length));
}

function withIds(data) { return {...data, _audit_ids: idsFrom(data)}; }

// `threads list` can return large records. The worker polls it, so the list returns the newest threads (updatedAt desc)
// in a compact shape: at most `limit` entries and at most `budget` bytes of serialized thread entries, plus total and
// per-project counts.
export const THREAD_LIST_LIMIT=50, THREAD_LIST_BUDGET=16000;
const PROJECT_LIMIT=20, TITLE_MAX=120, SHORT_MAX=80;
const clip=(text,max)=>typeof text==='string'&&text.length>max?text.slice(0,max-1)+'\u2026':text??null;
const short=text=>typeof text==='string'&&text&&text.length<=SHORT_MAX?text:undefined;
const compactThread=t=>({id:t.id,title:clip(t.title,TITLE_MAX),projectId:t.projectId??null,status:t.status??null,runStatus:t.runStatus??null,
  ...(t.activityRunStatus!=null?{activityRunStatus:t.activityRunStatus}:{}),updatedAt:t.updatedAt??null,latestUserMessageAt:t.latestUserMessageAt??null,
  pendingRuntimeRequest:t.pendingRuntimeRequest!=null&&t.pendingRuntimeRequest!==false,branch:short(t.branch),worktreePath:short(t.worktreePath)});
export function compactThreadList(data,{limit=THREAD_LIST_LIMIT,budget=THREAD_LIST_BUDGET}={}) {
  const threads=(Array.isArray(data?.threads)?data.threads:[]).toSorted((a,b)=>String(b.updatedAt??'').localeCompare(String(a.updatedAt??''))||String(a.id).localeCompare(String(b.id)));
  const shown=[];
  for(let i=0,used=0;i<threads.length&&shown.length<limit;i++) {
    const entry=compactThread(threads[i]), bytes=Buffer.byteLength(JSON.stringify(entry))+1;
    if(used+bytes>budget) break;
    shown.push(entry); used+=bytes;
  }
  const titles=new Map((Array.isArray(data?.projects)?data.projects:[]).map(p=>[p.id,p.title]));
  const counts=new Map();
  for(const t of threads) counts.set(t.projectId??null,(counts.get(t.projectId??null)??0)+1);
  const projects=[...counts].sort((a,b)=>b[1]-a[1]||String(a[0]).localeCompare(String(b[0]))).slice(0,PROJECT_LIMIT).map(([id,count])=>({id,title:clip(titles.get(id),TITLE_MAX),count}));
  return {threads:shown,total:threads.length,shown:shown.length,truncated:data?.truncated===true||threads.length>shown.length,projects,...(counts.size>projects.length?{projects_total:counts.size}:{}),
    hint:'narrow with projectId or cwd; full paging after a catalog update'};
}

async function cwdForProject(a,call) {
  if (!a.projectId) return a.cwd;
  const data = await call(['projects','list']);
  const project = data.projects?.find(item => item.id === a.projectId);
  if (!project) throw new Error('project not found');
  if (a.cwd && a.cwd !== project.workspaceRoot) throw new Error('projectId and cwd disagree');
  return project.workspaceRoot;
}

export function destinationDeniedEvent(tool, worker, callId) {
  return {kind:'t3_destination_denied',tool,worker,call_id:callId,reason:'no_live_destination_grant'};
}

// Scope a caller's idempotency key to the calling worker/subject (and claim when a caller supplies one) so
// two workers using the same key cannot collide; the CLI then derives command/message ids from the scoped key.
export function scopedIdempotencyKey(key, context = {}) {
  if (key === undefined || key === null || key === '') return undefined;
  return JSON.stringify(['t3_thread_send', context.worker ?? '', context.subject ?? '', context.claimId ?? context.claim_id ?? '', String(key)]);
}

// A wait's partial read needs at least this much of the budget left to be worth starting.
const PARTIAL_READ_MIN_MS=1000, PARTIAL_READ_MAX_MS=20000;

// Resolve the bridge's runtime before any protected command, and repeat the live grant at readback.
export async function runT3ReadGranted(name,args,grants,{environment,callT3:call,monotonicMs=()=>performance.now(),deny=()=>{throw new Error('tool unavailable');}}) {
  const listing=name==='t3_thread_list', empty=()=>compactThreadList({});
  if(!grants().size) return listing?empty():deny();
  const startedMs=monotonicMs(), budgetMs=name==='t3_thread_wait'?waitBudgetMs(args.timeoutMs):15000;
  const remaining=()=>Math.floor(budgetMs-(monotonicMs()-startedMs));
  const expired=()=>Object.assign(new Error('T3 read deadline expired'),{t3ErrorCode:'T3_READ_DEADLINE'});
  const timeout=new AbortController();
  const timer=setTimeout(()=>timeout.abort(expired()),budgetMs);
  let env;
  try { env=await environment({signal:timeout.signal}); }
  catch { if(timeout.signal.aborted||remaining()<=0)throw expired(); return listing?empty():deny(); }
  finally { clearTimeout(timer); }
  if(remaining()<=0)throw expired();
  if(typeof env!=='string'||!env) return listing?empty():deny();
  const allowed=()=>grants().get(env);
  const invoke=async(argv,input,options={})=>{
    const left=remaining();
    if(left<=0)throw expired();
    const value=await call([...argv,'--expected-environment',env],input,{...options,timeoutMs:Math.min(left,options.timeoutMs??left)});
    if(remaining()<=0)throw expired();
    return value;
  };
  if(listing) {
    const chosen=new Set(allowed());
    if(!chosen.size)return empty();
    let data;
    try {
      data=await invoke([...listArgs({status:args.status,workspace_mode:args.workspaceMode}),'--scoped-list'],
        JSON.stringify({threads:[...chosen],projectId:args.projectId,cwd:args.cwd}));
    } catch(error) { if(error?.t3ErrorCode==='T3_AUDIENCE_CHANGED')return empty();throw error; }
    const threads=allowed();
    if(data?.runtime?.environmentId!==env||!threads?.size||[...chosen].some(id=>!threads.has(id))) return empty();
    const projects=new Map((data.projects??[]).map(p=>[p.id,p]));
    return compactThreadList({projects:data.projects,truncated:data.truncated,threads:(data.threads??[]).filter(t=>chosen.has(t.id)
      &&(!args.projectId||t.projectId===args.projectId)&&(!args.cwd||projects.get(t.projectId)?.workspaceRoot===args.cwd))});
  }
  const denyRead=()=>{try { return deny(); } catch(error) { error.t3ReadDenied=true; throw error; }};
  const authorize=()=>{if(!allowed()?.has(args.threadId)) denyRead();};
  const checkedCall=async(argv,input,options)=>{
    authorize();
    let data;
    try { data=await invoke(argv,input,options); }
    catch(error) { if(['T3_AUDIENCE_CHANGED','THREAD_NOT_FOUND'].includes(error?.t3ErrorCode)) denyRead(); throw error; }
    authorize();
    if(data?.runtime?.environmentId!==env||data?.thread?.id!==args.threadId) denyRead();
    return data;
  };
  authorize();
  const result=await runT3Tool(name,args,{},{callT3:checkedCall,monotonicMs,startedMs});
  authorize();
  return result;
}

// `deps` lets a test stand in for the T3 call and the monotonic clock.
export async function runT3Tool(name, a, context = {}, {callT3:call=callT3,monotonicMs=()=>performance.now(),startedMs:overallStartedMs}={}) {
  switch(name) {
    case 't3_thread_list':
      return withIds(compactThreadList(await call(listArgs({cwd:a.cwd,project:a.projectId,status:a.status,workspace_mode:a.workspaceMode}))));
    case 't3_thread_read':
      return withIds(await call(readArgs({thread:a.threadId,detail:a.detail??'messages',turns:a.turns??20,first_turn:a.firstTurn,max_chars:a.maxChars??12000})));
    case 't3_thread_create':
      return withIds(await call(createArgs({cwd:await cwdForProject(a,call),workspace_mode:a.workspaceMode,project_policy:a.projectPolicy,open:a.open,provider:a.provider,model:a.model,speed_mode:a.speedMode,thinking_effort:a.thinkingEffort,env_mode:a.environmentMode,permission:a.permission,interaction_mode:a.interactionMode,options:a.options,wait:false,detail:'answers',max_chars:4000}),a.prompt));
    case 't3_thread_send': {
      const argv=threadSendArgs({thread:a.threadId,if_busy:a.mode??'queue',provider:a.provider,model:a.model,speed_mode:a.speedMode,thinking_effort:a.thinkingEffort,permission:a.permission,interaction_mode:a.interactionMode,options:a.options,wake_settled:a.wakeSettled,wait:false,detail:'answers',max_chars:4000,idempotency_key:scopedIdempotencyKey(a.idempotency_key,context)});
      if(context.expectedEnvironment) argv.push('--expected-environment',context.expectedEnvironment);
      return withIds(await call(argv,a.message));
    }
    case 't3_thread_wait': {
      const budgetMs=waitBudgetMs(a.timeoutMs);
      // One end-to-end deadline from here (R-082): session setup, the wait, its cleanup and the partial read all draw on it, and the
      // partial read gets only what is left, never a fresh budget.
      const startedMs=overallStartedMs??monotonicMs(), remainingMs=()=>Math.max(0,budgetMs-(monotonicMs()-startedMs));
      // Reserve part of the caller's budget for CLI session setup before the
      // inner wait starts and for the partial read after it times out, so the
      // outer kill cannot fire before THREAD_WAIT_TIMEOUT and the fallback
      // read gets a realistic budget (a plain read defaults to 15 s in callT3,
      // and session setup alone can exceed the old 5 s).
      // Derive the inner wait from the raw (clamped) millisecond budget, flooring
      // to whole seconds for the CLI, so rounding never extends it past the
      // caller's limit or eats the reserve (e.g. 2500ms -> 1s, 30500ms -> 5s).
      const innerMs=budgetMs>30000?budgetMs-25000:Math.floor(budgetMs/2);
      const inner=Math.max(1,Math.floor(innerMs/1000));
      try {
        return withIds(await call(waitArgs({thread:a.threadId,timeout:inner,detail:a.detail??'answers',max_chars:a.maxChars??12000}),'',{timeoutMs:budgetMs}));
      } catch(error) {
        if(error.t3ErrorCode!=='THREAD_WAIT_TIMEOUT' && !(error.message??'').startsWith('T3 command timeout after ')) throw error;
        let partial=null, partialError=null;
        const left=remainingMs();
        if(left<PARTIAL_READ_MIN_MS) partialError='no time was left in the wait budget for a partial read';
        else try {
          partial=await call(readArgs({thread:a.threadId,detail:a.detail??'answers',turns:1,max_chars:a.maxChars??12000}),'',{timeoutMs:Math.floor(Math.min(PARTIAL_READ_MAX_MS,left))});
        } catch(readError) { if(readError.t3ReadDenied) throw readError; partialError=readError.message??String(readError); }
        return withIds({still_running:true,timeout_seconds:budgetMs/1000,partial,...(partialError?{partial_error:partialError}:{}),error:error.message});
      }
    }
    case 't3_thread_set':
      return withIds(await call(setArgs(a)));
    default:
      throw new Error('unknown t3 tool');
  }
}
