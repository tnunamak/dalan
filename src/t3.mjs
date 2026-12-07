import { readEnv } from './env.mjs';
import { parseJsonBody, safeDiagnostic } from './diagnostic.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dispatchT3Result, T3PreDispatchAuthError } from './t3-transport.mjs';

export const sendArgs = (threadId,kind) => ['threads','send','--thread',threadId,'--stdin','--if-busy','steer'];
export const marker = id => `[dot-bridge event ${id}]`;
// A typed pre-dispatch HTTP401 or the legacy CLI's definite auth refusal is safe to retry.
export const preAcceptAuthRejection = error => error instanceof T3PreDispatchAuthError || /invalid session credential/i.test(error?.message ?? '');
export const authRetryMax = () => { const n=Number(readEnv('DALAN_T3_AUTH_RETRY_MAX')); return Number.isInteger(n)&&n>=1?n:8; };
export const t3Origin = 'http://127.0.0.1:3773';

export function textSummary(text) {
  if (typeof text !== 'string') return { sha256: null, first200: null };
  return { sha256: createHash('sha256').update(text).digest('hex'), first200: text.slice(0, 200) };
}

// Explicit settings belong to the service operator, never to an assignment.
export const t3Bin = () => readEnv('DALAN_T3CODE_BIN')??'t3code';
function executable(file) {
  try { fs.accessSync(file,fs.constants.X_OK); return fs.statSync(file).isFile(); }
  catch { return false; }
}
function resolveT3Client(bin,pathVar,explicit) {
  if(explicit||bin.includes('/')) return path.isAbsolute(bin)&&executable(bin)?bin:null;
  return pathVar.split(path.delimiter).filter(Boolean).map(dir=>path.resolve(dir,bin)).find(executable)??null;
}
export function t3Available(bin=t3Bin(),pathVar=process.env.PATH??'') {
  return !!resolveT3Client(bin,pathVar,bin===t3Bin()&&readEnv('DALAN_T3CODE_BIN')!==undefined);
}
const fixtureMode=()=>process.env.NODE_ENV==='test'||readEnv('DALAN_T3_DRY_RUN')==='1';
function resolveConfiguredT3() {
  const configured=readEnv('DALAN_T3CODE_BIN'), resolved=resolveT3Client(t3Bin(),process.env.PATH??'',configured!==undefined);
  return {path:resolved,missing:configured===undefined?'not_found':'invalid_config',configured:configured??null};
}
function t3ClientError(state,file) {
  const detail=state==='not_cli'?'t3 client is not the command-line client (found the desktop launcher or other program)':
    state==='invalid_config'?'configured t3 client must be an absolute executable file':'t3 command-line client not found';
  return Object.assign(new Error(`${detail}; path=${JSON.stringify(file)}; set DALAN_T3CODE_BIN to the absolute CLI path`),{code:`t3_client_${state}`});
}
async function inspectT3Client(file,run=runT3Process) {
  const opts={timeoutMs:2000,maxOutputBytes:8192,raw:true};
  try {
    const version=(await run(file,['--version'],'',opts)).trim();
    if(!/^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) throw new Error('unrecognized version');
    const output=await run(file,['--json','config','path'],'',opts);
    const parsed=JSON.parse(output);
    if(parsed?.ok!==true||typeof parsed.data?.path!=='string'||!path.isAbsolute(parsed.data.path))throw new Error('unrecognized JSON');
    return version;
  } catch { throw t3ClientError('not_cli',file); }
}
export async function verifyT3Client(file,run) {
  await inspectT3Client(file,run);
  return file;
}
export function createT3ClientMonitor({resolve=resolveConfiguredT3,inspect=inspectT3Client,clock=()=>new Date().toISOString(),isFixture=fixtureMode}={}) {
  let last=null, pending=null;
  function status() {
    const target=resolve();
    const same=last?.path===target.path&&last?.configured===target.configured;
    return {path:target.path,probe:target.path?(same?last.probe:'not_probed'):target.missing,
      version:same?last.version:null,probed_at:same?last.probed_at:null};
  }
  async function ensure({refresh=false}={}) {
    const target=resolve();
    if(!target.path) {
      if(!isFixture())last={...target,probe:target.missing,version:null,probed_at:clock()};
      throw t3ClientError(target.missing,target.configured);
    }
    if(isFixture())return target.path;
    if(pending) {
      if(pending.path===target.path&&pending.configured===target.configured)return pending.promise;
      // Do not run a second executable concurrently when the configured path changes.
      await pending.promise.catch(()=>{});
      return ensure({refresh});
    }
    if(!refresh&&last?.path===target.path&&last.configured===target.configured) {
      if(last.probe==='verified')return target.path;
      throw t3ClientError(last.probe,target.path);
    }
    const probe={...target};
    probe.promise=Promise.resolve().then(()=>inspect(target.path)).then(version=>{
      last={...target,probe:'verified',version,probed_at:clock()};
      return target.path;
    },error=>{
      last={...target,probe:'not_cli',version:null,probed_at:clock()};
      throw error;
    }).finally(()=>{if(pending===probe)pending=null;});
    pending=probe;
    return probe.promise;
  }
  async function refresh() {
    if(isFixture())return null;
    try { await ensure({refresh:true}); } catch {/* report typed last probe below */}
    const observed=status();
    return observed.probed_at===null?null:observed;
  }
  return {status,ensure,refresh};
}
const clientMonitor=createT3ClientMonitor();
export const t3ClientStatus=clientMonitor.status;
export const ensureT3Client=clientMonitor.ensure;
export const refreshT3ClientHealth=clientMonitor.refresh;

export async function callT3(args,input='',options={}) {
  if (options.resultDelivery) {
    const { threadId, environmentId, jobId, effectId } = options.resultDelivery;
    return dispatchT3Result(threadId,environmentId,jobId,effectId,input,options.resultDelivery.transportOptions);
  }
  const file=await ensureT3Client();
  return runT3Process(file,['--json','--origin',t3Origin,...args],input,options);
}

function runT3Process(bin,args,input,options={}) {
  const timeoutMs = options.timeoutMs ?? 15000;
  const maxOutputBytes = options.maxOutputBytes ?? 5 * 1024 * 1024;
  return new Promise((resolve,reject)=>{
    const child=spawn(bin,args,{stdio:['pipe','pipe','pipe'],detached:process.platform!=='win32'});
    const processGroupId=process.platform!=='win32'?child.pid:null;
    let output='',error='',spawnError=null,limitError=null;
    let outputBytes=0;
    let timedOut=false;
    const killTree=()=>{
      try { if(processGroupId) process.kill(-processGroupId,'SIGKILL'); else child.kill('SIGKILL'); }
      catch(error) { if(error.code!=='ESRCH') try{child.kill('SIGKILL');}catch{} }
    };
    const timer=setTimeout(()=>{timedOut=true;killTree();},timeoutMs);
    const capture=(which,b)=>{
      if(outputBytes+b.length>maxOutputBytes) { limitError=new Error(`t3code output exceeded ${maxOutputBytes} bytes`); killTree(); return; }
      outputBytes+=b.length;
      if(which==='stdout') output+=b; else error+=b;
    };
    child.stdout.on('data',b=>capture('stdout',b));
    child.stderr.on('data',b=>capture('stderr',b));
    child.on('error',error=>{spawnError=error;});
    child.stdin.on('error',()=>{});
    child.on('close',async (code,signal)=>{
      clearTimeout(timer);
      if(processGroupId) {
        try { process.kill(-processGroupId,'SIGKILL'); } catch(error) { if(error.code!=='ESRCH') return reject(error); }
        try { await settleProcessGroup(processGroupId); } catch(error) { return reject(error); }
      }
      if(timedOut)return reject(new Error(`t3code timeout after ${timeoutMs}ms`));
      if(limitError)return reject(limitError);
      if(spawnError)return reject(spawnError);
      if(code!==0) {
        let parsed;
        try { parsed=JSON.parse(output||error); } catch {}
        const outcome=signal?`signal ${signal}`:`exit ${code}`;
        const err=new Error(`t3code ${outcome}: ${safeDiagnostic(error||output,2000)}`);
        err.exitCode=code;
        if(signal) err.signal=signal;
        if(parsed?.error?.code) err.t3ErrorCode=parsed.error.code;
        return reject(err);
      }
      if(options.raw)return resolve(output);
      try {const parsed=parseJsonBody(output,'t3code output');if(!parsed.ok){const err=new Error(safeDiagnostic(parsed.error?.message||'t3code error',2000));if(parsed.error?.code)err.t3ErrorCode=parsed.error.code;throw err;}resolve(parsed.data);}
      catch(e){reject(e);}
    });
    child.stdin.end(input);
  });
}

async function settleProcessGroup(groupId) {
  // Linux /proc distinguishes non-running zombies from executing group members;
  // other POSIX systems conservatively wait for the group ID to disappear.
  const groupHasExecutingProcess=()=>{
    if(process.platform==='linux') {
      for(const entry of fs.readdirSync('/proc')) {
        if(!/^\d+$/.test(entry)) continue;
        try {
          const stat=fs.readFileSync(`/proc/${entry}/stat`,'utf8');
          const fields=stat.slice(stat.lastIndexOf(')')+2).split(' ');
          if(Number(fields[2])===groupId&&!['Z','X'].includes(fields[0])) return true;
        } catch(error) { if(error.code!=='ENOENT'&&error.code!=='ESRCH') throw error; }
      }
      return false;
    }
    try { process.kill(-groupId,0); return true; }
    catch(error) { if(error.code==='ESRCH') return false; throw error; }
  };
  while(groupHasExecutingProcess()) await new Promise(resolve=>setTimeout(resolve,10));
}

function add(args, flag, value) { if (value !== undefined && value !== null && value !== '') args.push(flag, String(value)); }
function addCount(args, flag, value) {
  if (value === undefined || value === null) return;
  if (!Number.isSafeInteger(value) || value < (flag === '--timeout' ? 1 : 0))
    throw new TypeError(`${flag} requires ${flag === '--timeout' ? 'a positive' : 'a non-negative'} integer`);
  add(args, flag, value);
}
function addBool(args, flag, value) { if (value === true) args.push(flag); }

export function listArgs({ cwd, project, status, workspace_mode } = {}) {
  const args = ['threads','list'];
  add(args,'--cwd',cwd);
  add(args,'--project',project);
  add(args,'--status',status);
  add(args,'--workspace-mode',workspace_mode);
  return args;
}

export function readArgs({ thread, detail, turns, max_chars, last_turn, first_turn } = {}) {
  const args = ['threads','read','--thread',thread];
  add(args,'--detail',detail);
  addCount(args,'--turns',turns);
  addCount(args,'--max-chars',max_chars);
  addBool(args,'--last-turn',last_turn);
  addBool(args,'--first-turn',first_turn);
  return args;
}

export function createArgs({ cwd, workspace_mode, project_policy, open, provider, model, speed_mode, thinking_effort, env_mode, permission, interaction_mode, options, wait, timeout, detail, max_chars } = {}) {
  const args = ['threads','create','--stdin','--open',open ?? 'none'];
  add(args,'--cwd',cwd);
  add(args,'--workspace-mode',workspace_mode);
  add(args,'--project-policy',project_policy);
  add(args,'--provider',provider);
  add(args,'--model',model);
  add(args,'--speed-mode',speed_mode);
  add(args,'--thinking-effort',thinking_effort);
  add(args,'--env-mode',env_mode);
  add(args,'--permission',permission);
  add(args,'--interaction-mode',interaction_mode);
  for (const option of options ?? []) add(args,'--option',option);
  addBool(args,'--wait',wait);
  addCount(args,'--timeout',timeout);
  add(args,'--detail',detail);
  addCount(args,'--max-chars',max_chars);
  return args;
}

export function threadSendArgs({ thread, if_busy, provider, model, speed_mode, thinking_effort, permission, interaction_mode, options, wake_settled, wait, timeout, detail, max_chars } = {}) {
  const args = ['threads','send','--thread',thread,'--stdin'];
  add(args,'--if-busy',if_busy);
  add(args,'--provider',provider);
  add(args,'--model',model);
  add(args,'--speed-mode',speed_mode);
  add(args,'--thinking-effort',thinking_effort);
  add(args,'--permission',permission);
  add(args,'--interaction-mode',interaction_mode);
  for (const option of options ?? []) add(args,'--option',option);
  addBool(args,'--wake-settled',wake_settled);
  addBool(args,'--wait',wait);
  addCount(args,'--timeout',timeout);
  add(args,'--detail',detail);
  addCount(args,'--max-chars',max_chars);
  return args;
}

export function waitArgs({ thread, timeout, detail, max_chars } = {}) {
  const args = ['threads','wait','--thread',thread];
  addCount(args,'--timeout',timeout);
  add(args,'--detail',detail);
  addCount(args,'--max-chars',max_chars);
  return args;
}

// Metadata requires a CLI supporting threads inspect. Never fall back to a
// transcript read: its truncation happens after fetching the whole history.
export async function inspectMetadata(threadId, invoke=callT3) {
  try { return await invoke(['threads','inspect','--thread',threadId]); }
  catch(error) {
    const reason=safeDiagnostic(error.message,2000);
    const wrapped=new Error('T3 metadata lookup requires supported threads inspect: '+reason,{cause:error});
    // List summaries do not prove the latest-run ordinal and terminal status.
    // A transport failure therefore cannot be replaced by a positive list result.
    if(/^t3code timeout after \d+ms$/.test(error.message)||
       (typeof error.message==='string'&&error.message.includes(`T3 request failed: GET /api/orchestration/threads/${threadId}`)))
      wrapped.code='t3_thread_metadata_unverified';
    throw wrapped;
  }
}
export async function inspectThread(threadId, environmentId) {
  const data=await inspectMetadata(threadId);
  if (!data?.thread || data.thread.id!==threadId || data.thread.deletedAt ||
      !environmentId || !data.runtime?.environmentId || data.runtime.environmentId!==environmentId) return {state:'unavailable'};
  return {...classifyThread(data.thread),generation:threadGeneration(data.thread,data.runtime.environmentId)};
}
// T3 has no 'stopped' run status. thread.stop and run.interrupt both leave the latest run 'interrupted', and inspect shows
// nothing else that tells them apart (measured on T3 4643: docs/t3-wake-fence-r4.md). A wake after either starts a new run.
// So a latest run in one of these states holds the wake. A held wake over-fences a plain interrupt: it costs a held wake, never a wrong one.
// A 'failed' run errored on its own, and a wake that restarts it is how a crashed or usage-limited parent resumes, so it is runnable.
export const runnableRunStatuses=['completed','running','failed'];
export const heldRunStatuses=['interrupted','cancelled','canceled'];
// The parent generation: the thread, its environment and the latest run seen in one inspect.
export const threadGeneration=(thread,environmentId)=>({threadId:thread.id,environmentId,runId:thread.latestRun?.runId??null,ordinal:Number.isInteger(thread.latestRun?.ordinal)?thread.latestRun.ordinal:null});
// Best-effort check of the generation recorded at submit against the one seen now. It catches a different thread or
// environment and a thread whose runs went backwards. It cannot see stop-then-resume: that needs a stopSeq from T3.
export function generationDrift(recorded,current) {
  if(!recorded||!current) return null;
  if(recorded.threadId!==current.threadId||recorded.environmentId!==current.environmentId) return 'parent thread or environment changed since submit';
  if(Number.isInteger(recorded.ordinal)&&(!Number.isInteger(current.ordinal)||current.ordinal<recorded.ordinal)) return `parent runs went back since submit (run ${recorded.ordinal} to ${current.ordinal??'none'})`;
  return null;
}
export function classifyThread(thread) {
  if(thread.deletedAt) return {state:'deleted'};
  if(thread.archivedAt) return {state:'archived'};
  const runStatus=thread.latestRun?.status;
  if(heldRunStatuses.includes(runStatus)) return {state:'held',reason:`latest run ${runStatus}`};
  // Fail closed: only a status Dalan knows to be runnable lets a wake through. A thread with no run yet has none to check.
  if(thread.latestRun&&!runnableRunStatuses.includes(runStatus)) return {state:'held',reason:`latest run status ${JSON.stringify(runStatus??null)} is not recognized`};
  if(['stopped','settled','archived','deleted','cancelled','canceled'].includes(thread.status)) return {state:thread.status};
  if(thread.status==='active') return {state:'active'};
  return {state:'uncertain_lifecycle'};
}

// Only a positive marker confirms delivery; an absent marker always leaves the outcome unproved.
export async function reconcileMarker(threadId, environmentId, eventId) {
  if(!threadId||!environmentId||!eventId) return {state:'ambiguous',reason:'thread, environment or event binding unavailable'};
  const data=await callT3(['threads','read','--thread',threadId,'--detail','messages']);
  if (!data.thread || data.thread.id!==threadId || data.thread.deletedAt || !environmentId || data.runtime?.environmentId!==environmentId) return {state:'ambiguous',reason:'thread or environment changed'};
  const messages=data.thread.messages;
  if (!Array.isArray(messages)) return {state:'ambiguous',reason:'transcript messages unavailable'};
  if (messages.some(message=>message.role==='user' && !message.textTruncated && typeof message.text==='string' && message.text.includes(marker(eventId)))) return {state:'confirmed'};
  return {state:'ambiguous',reason:data.thread.view?.omittedTurns||messages.some(m=>m.textTruncated)?'transcript incomplete':'marker absent; send outcome unproved'};
}

export async function deliverT3(threadId, environmentId, eventId, message) {
  const target=await inspectThread(threadId,environmentId);
  if (target.state!=='active') return {state:'definite_failure',reason:`thread ${target.state}`};
  try { await callT3(sendArgs(threadId),message); return {state:'confirmed'}; }
  catch (error) { return {state:'ambiguous',reason:safeDiagnostic(error.message,2000)}; }
}
