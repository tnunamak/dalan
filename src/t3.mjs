import { fixtureRuntimeEnabled, readEnv } from './env.mjs';
import { parseJsonBody, safeDiagnostic } from './diagnostic.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dispatchT3Result, T3PreDispatchError, T3PreDispatchAuthError } from './t3-transport.mjs';

export const sendArgs = (threadId,kind) => ['threads','send','--thread',threadId,'--stdin','--if-busy','steer'];
export const marker = id => `[dot-bridge event ${id}]`;
// Result dispatch runs in this process. Only its own structured pre-dispatch
// failures prove no message was sent; diagnostics and child exit codes do not.
export const preDispatchFailure = error => error instanceof T3PreDispatchError && !error.cleanupUnconfirmed;
export const preAcceptAuthRejection = error => error instanceof T3PreDispatchAuthError && preDispatchFailure(error);
export const authRetryMax = () => { const n=Number(readEnv('DALAN_T3_AUTH_RETRY_MAX')); return Number.isInteger(n)&&n>=1?n:8; };
export const t3Origin = 'http://127.0.0.1:3773';

export function textSummary(text) {
  if (typeof text !== 'string') return { sha256: null, first200: null };
  return { sha256: createHash('sha256').update(text).digest('hex'), first200: text.slice(0, 200) };
}

const executable=file=>{ try { fs.accessSync(file,fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; } };
// Dalan's own T3 command (src/t3-cli.mjs). It reaches T3 only through the server API and the matching `t3` command. Never
// `t3code`: since T3's desktop install that name is the desktop app, which ignores CLI arguments and opens a window.
export const t3CliPath=fileURLToPath(new URL('./t3-cli.mjs',import.meta.url));
// The one place that decides which program answers the adapter's T3 commands. A fixture override in test or dry-run mode must
// name one executable file.
export function t3Bin(env=process.env) {
  const configured=readEnv('DALAN_T3CODE_BIN',env);
  if(!fixtureRuntimeEnabled(env)) {
    if(configured||readEnv('DALAN_T3_DRY_RUN',env)==='1') {
      throw Object.assign(new Error('T3 fixture overrides require the test preload.'),{code:'DALAN_T3_FIXTURE_ONLY'});
    }
    return t3CliPath;
  }
  if(!configured) return t3CliPath;
  if(!path.isAbsolute(configured)||!executable(configured))
    throw Object.assign(new Error('The configured T3 CLI must be an absolute path to an executable file.'),{code:'DALAN_T3_INVALID_BINARY'});
  return configured;
}
// The command Dalan's T3 command needs on this host: DALAN_T3_COMMAND, else `t3` on PATH.
export const t3AuthCommand=()=>readEnv('DALAN_T3_COMMAND')||'t3';
const resolvable=(bin,pathVar)=>bin.includes('/')?executable(bin):pathVar.split(path.delimiter).some(dir=>dir&&executable(path.join(dir,bin)));
// Is T3 usable on this host? No spawn and no T3 call. With the default command, that is the `t3` command resolving.
export function t3Available(bin,pathVar=process.env.PATH??'') {
  try { bin??=t3Bin(); } catch(error) { if(error.code==='DALAN_T3_INVALID_BINARY')return false; throw error; }
  return bin===t3CliPath?resolvable(t3AuthCommand(),pathVar):resolvable(bin,pathVar);
}

export function cliFailureWithUnconfirmedStop(failure) {
  const note = 'T3 process cleanup could not be confirmed.';
  const result = new Error(failure ? `${failure.message}; ${note}` : note);
  for (const key of ['code', 'exitCode', 'signal', 't3ErrorCode']) {
    if (failure?.[key] !== undefined) result[key] = failure[key];
  }
  result.cleanupUnconfirmed = true;
  return result;
}

export function callT3(args,input='',options={}) {
  if (options.resultDelivery) {
    const { threadId, environmentId, jobId, effectId } = options.resultDelivery;
    return dispatchT3Result(threadId,environmentId,jobId,effectId,input,options.resultDelivery.transportOptions);
  }
  const timeoutMs = options.timeoutMs ?? 15000;
  const maxOutputBytes = options.maxOutputBytes ?? 5 * 1024 * 1024;
  return new Promise((resolve,reject)=>{
    const bin=t3Bin();
    // Dalan's own command runs under this Node; a fixture override is an executable of its own.
    const [command,prefix]=bin===t3CliPath?[process.execPath,[bin]]:[bin,[]];
    const child=spawn(command,[...prefix,'--json','--origin',t3Origin,...args],{stdio:['pipe','pipe','pipe'],detached:process.platform!=='win32'});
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
      if(outputBytes+b.length>maxOutputBytes) { limitError=new Error(`T3 command output exceeded ${maxOutputBytes} bytes`); killTree(); return; }
      outputBytes+=b.length;
      if(which==='stdout') output+=b; else error+=b;
    };
    child.stdout.on('data',b=>capture('stdout',b));
    child.stderr.on('data',b=>capture('stderr',b));
    child.on('error',error=>{spawnError=error;});
    child.stdin.on('error',()=>{});
    child.on('close',async (code,signal)=>{
      clearTimeout(timer);
      let cleanupUnconfirmed=false;
      if(processGroupId) {
        try {
          try { process.kill(-processGroupId,'SIGKILL'); } catch(error) { if(error.code!=='ESRCH') throw error; }
          await settleProcessGroup(processGroupId);
        } catch { cleanupUnconfirmed=true; }
      }
      const refuse = error => reject(cleanupUnconfirmed ? cliFailureWithUnconfirmedStop(error) : error);
      if(timedOut)return refuse(Object.assign(new Error(`T3 command timeout after ${timeoutMs}ms`),{code:'DALAN_T3_TIMEOUT'}));
      if(limitError)return refuse(limitError);
      if(spawnError)return refuse(spawnError);
      if(code!==0) {
        let parsed;
        try { parsed=JSON.parse(output||error); } catch {}
        const outcome=signal?`signal ${signal}`:`exit ${code}`;
        const err=new Error(`T3 command ${outcome}: ${safeDiagnostic(error||output,2000)}`);
        err.exitCode=code;
        if(signal) err.signal=signal;
        if(parsed?.error?.code) err.t3ErrorCode=parsed.error.code;
        if(typeof parsed?.error?.message==='string') err.t3Message=parsed.error.message;
        // The command's own word that it stopped before the hand-over. A command that was killed has no say.
        if(parsed?.error?.not_sent===true&&!signal) err.notSent=true;
        return refuse(err);
      }
      try {
        const parsed=parseJsonBody(output,'T3 command output');
        if(!parsed.ok){const err=new Error(safeDiagnostic(parsed.error?.message||'T3 command error',2000));if(parsed.error?.code)err.t3ErrorCode=parsed.error.code;throw err;}
        if(cleanupUnconfirmed) return reject(cliFailureWithUnconfirmedStop());
        resolve(parsed.data);
      } catch(e){refuse(e);}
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
  const deadline = performance.now() + 2500;
  while(groupHasExecutingProcess()) {
    const remaining = deadline - performance.now();
    if(remaining <= 0) throw new Error('T3 process group stop was not confirmed');
    await new Promise(resolve=>setTimeout(resolve,Math.min(10,remaining)));
  }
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

export function threadSendArgs({ thread, if_busy, provider, model, speed_mode, thinking_effort, permission, interaction_mode, options, wake_settled, wait, timeout, detail, max_chars, idempotency_key } = {}) {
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
  add(args,'--idempotency-key',idempotency_key);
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
export async function inspectMetadata(threadId, invoke=callT3, options) {
  try { return await invoke(['threads','inspect','--thread',threadId],'',options); }
  catch(error) {
    if(error?.t3ErrorCode==='THREAD_NOT_FOUND') throw new Error('thread unavailable',{cause:error});
    // Too slow, killed, not running, or its sign-in is being renewed: all of it passes, so the caller tries again: a job that waits for its start must not be cancelled for this.
    const notAsked=['T3_PRE_DISPATCH','T3_PRE_DISPATCH_AUTH'].includes(error?.t3ErrorCode);
    if(notAsked||error?.code==='DALAN_T3_TIMEOUT'||error?.signal||error?.t3ErrorCode==='ETIMEDOUT')
      throw Object.assign(new Error('T3 did not answer; the destination was not verified.'+(notAsked?` Reason: ${safeDiagnostic(error.t3Message??error.message,2000).replace(/\.?$/,'.')}`:''),{cause:error}),{code:'t3_metadata_timeout',destinationMetadataTimeout:true});
    throw new Error('T3 metadata lookup requires supported threads inspect: '+safeDiagnostic(error.message,2000),{cause:error});
  }
}
export async function inspectThread(threadId, environmentId) {
  const data=await inspectMetadata(threadId);
  if (!environmentId) return {state:'unavailable'};
  // Another T3 answered (the dev runtime while the main one is down) or none named its environment. That says nothing about
  // the bound thread, so it is not 'unavailable', which ends the delivery.
  if (!data?.runtime?.environmentId || data.runtime.environmentId!==environmentId) return {state:'environment_unavailable'};
  if (!data.thread || data.thread.id!==threadId) return {state:'unavailable'};
  return {...classifyThread(data.thread),generation:threadGeneration(data.thread,data.runtime.environmentId)};
}
// T3 has no 'stopped' run status. thread.stop and run.interrupt both leave the latest run 'interrupted', and inspect shows
// nothing else that tells them apart (measured on T3 4643: docs/t3-wake-fence-r4.md). A wake after either starts a new run.
// So a latest run in one of these states holds the wake. A held wake over-fences a plain interrupt: it costs a held wake, never a wrong one.
// A 'failed' run errored on its own, and a wake that restarts it is how a crashed or usage-limited parent resumes, so it is runnable.
// Queued, starting, preparing and waiting runs keep the thread active: the wake waits behind or steers the active run, as
// the transport's dispatch mode does for these statuses.
export const runnableRunStatuses=['completed','running','queued','starting','preparing','waiting','failed'];
export const heldRunStatuses=['interrupted','cancelled','canceled'];
// The parent generation: the thread, its environment and the latest run seen in one inspect.
export const threadGeneration=(thread,environmentId)=>({threadId:thread.id,environmentId,runId:thread.latestRun?.runId??null,ordinal:Number.isInteger(thread.latestRun?.ordinal)?thread.latestRun.ordinal:null});
// Best-effort check of the generation recorded at submit against the one seen now. It catches a different thread or
// environment and a thread whose runs went backwards. It cannot see stop-then-resume: that needs a stopSeq from T3.
export function generationDrift(recorded,current) {
  if(!recorded||!current) return null;
  if(recorded.threadId!==current.threadId||recorded.environmentId!==current.environmentId) return 'parent thread or environment changed since submit';
  if(Number.isInteger(recorded.ordinal)&&(!Number.isInteger(current.ordinal)||current.ordinal<recorded.ordinal)) return `parent runs went back since submit (run ${recorded.ordinal} to ${current.ordinal??'none'})`;
  // The same run count under another run id means the thread was rewound and then run again: not the generation submit saw.
  if(Number.isInteger(recorded.ordinal)&&recorded.ordinal===current.ordinal&&typeof recorded.runId==='string'&&typeof current.runId==='string'&&recorded.runId!==current.runId) return 'parent run changed since submit';
  return null;
}
export function classifyThread(thread) {
  if(thread.deletedAt) return {state:'deleted'};
  if(thread.archivedAt) return {state:'archived'};
  if(['stopped','settled','archived','deleted','cancelled','canceled'].includes(thread.status)) return {state:thread.status};
  const runStatus=thread.latestRun?.status;
  if(heldRunStatuses.includes(runStatus)) return {state:'held',reason:`latest run ${runStatus}`};
  // Fail closed: only a status Dalan knows to be runnable lets a wake through. A thread with no run yet has none to check.
  if(thread.latestRun&&!runnableRunStatuses.includes(runStatus)) return {state:'held',reason:`latest run status ${JSON.stringify(runStatus??null)} is not recognized`};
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
