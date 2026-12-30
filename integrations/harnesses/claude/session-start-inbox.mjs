#!/usr/bin/env node
// Claude Code SessionStart hook: announce finished Dalan jobs for this session, once each, to the person
// (systemMessage) and to Claude (additionalContext). `dalan inbox --notice` decides what is new and records it before it
// answers. It also tells Claude that remote subagents may work on this repository. With no dalan on PATH, no bridge, or nothing
// to say, this prints nothing and exits 0, so a session always starts.
import {execFile} from 'node:child_process';
import fs from 'node:fs';

// Tell the bridge which session this Claude Code process runs now (it changes on resume, clear and compact), so a finished job
// can wake it after the process exits. Only the fallback for CLAUDE_CODE_SESSION_ID. Silent on any failure.
let sessionId=null;
try {
  const input=JSON.parse(fs.readFileSync(0,'utf8'));
  if(typeof input.session_id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.session_id)) sessionId=input.session_id;
  if(sessionId) execFile('dalan',['wake','record','--session',sessionId,
    ...(typeof input.transcript_path==='string'?['--transcript',input.transcript_path]:[]),
    ...(typeof input.cwd==='string'?['--cwd',input.cwd]:[]),'--json'],{timeout:5000},()=>{});
} catch {}

const ask=(file,args,{requireSuccess=false,...options})=>new Promise(resolve=>execFile(file,args,{maxBuffer:4<<20,...options},(error,stdout)=>resolve(requireSuccess&&error?'':String(stdout??''))));
const parsed=text=>{ try { return JSON.parse(text); } catch { return null; } };
const HOUR=3_600_000;
// Only github.com itself, as an address of the web, of ssh (also through port 443) or the short ssh form. Another host or a folder may have it in its name.
const GITHUB_REMOTE=/^(?:(?:https?|git):\/\/(?:[^/@\s?#]*@)?(?:www\.)?github\.com(?::\d+)?\/|ssh:\/\/(?:[^/@\s?#]*@)?(?:ssh\.)?github\.com(?::\d+)?\/|(?:[\w.-]+@)?github\.com:\/?)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?\s*$/i;
// Would a job sent now be taken? A runner that stopped is away at once. Others count with a live connection that wakes them, or when
// they called within the last hour. A worker that is configured and allowed may have been away for days.
const present=(worker,now)=>{
  if(!worker||worker.wake_mode?.runner==='stopped') return false;
  if(worker.wake_mode?.runner==='running'||worker.event_subscription?.verified_live_subscriptions>0) return true;
  return [worker.last_call_at,worker.event_subscription?.last_poll_at].some(at=>typeof at==='string'&&now-Date.parse(at)<HOUR);
};

// Claude Code does whole tasks itself unless something tells it at the start that remote subagents are there. This says so only
// when a worker that may use the GitHub repository of this folder is present, and never to a worker in its job.
async function remoteSubagents(signal) {
  if(process.env.DALAN_WORKER_RUN) return null;
  const limits={timeout:6000,killSignal:'SIGKILL',signal,requireSuccess:true};
  const [origin,list,status]=await Promise.all([ask('git',['remote','get-url','origin'],limits),ask('dalan',['worker','list','--json'],limits),ask('dalan',['status','--json'],limits)]);
  const repo=GITHUB_REMOTE.exec(origin)?.[1].toLowerCase();
  const workers=parsed(list)?.workers, seen=parsed(status)?.by_worker;
  if(!repo||!Array.isArray(workers)||!seen) return null;
  const found=workers.filter(row=>/^[\w-]{1,64}$/.test(row?.worker)&&row.repos?.some?.(name=>String(name).toLowerCase()===repo)&&Object.hasOwn(seen,row.worker)&&present(seen[row.worker],Date.now())).map(row=>row.worker);
  if(!found.length) return null;
  // `dalan worker run` takes one job after the other, so a plan that gives it two parts gains nothing.
  const names=found.map(name=>seen[name].wake_mode?.runner==='running'?`${name} (one job at a time)`:name), many=found.length>1, t3=process.env.T3CODE_THREAD_ID;
  return `Dalan: remote subagents may work on this repository (${many?'workers':'worker'}: ${names.join(', ')}). The person installed them so that you use them on your own judgment, without being asked each time. `
    +'Each is another capable agent with its own computer; it knows only the pushed commit and your brief. Plan who does what. What you keep runs one after the other; what you hand on runs beside it. So a part that is bigger than its brief, can be described completely now and waits for nothing else is often sooner done there. '
    +'Each part also costs that brief, what you already know, and the joining. Keep in one hand what is small, tangled or still open, and what needs this computer, a secret or unpushed changes. Send only work that was asked for. '
    // T3 lets no agent run in the background, so there one command waits for all parts.
    +(t3?'To hand on parts, call dalan_submit once for each, then run one background command that waits for all of them: dalan wait ID ID. '
      :'To hand on a part, start one dalan:dalan agent for it in the background. ')
    +`Name ${many?'one of these workers':`the worker ${found[0]}`} ${t3?'for each part':'in its prompt'}. Join and test what comes back yourself.`;
}

if(sessionId) {
  // Beside the inbox, never after it: at most six seconds, and not at all when the inbox shows that Dalan does not answer.
  const stop=new AbortController(), remote=remoteSubagents(stop.signal);
  const answer=parsed(await ask('dalan',['inbox','--notice','--json'],{timeout:10_000,env:{...process.env,CLAUDE_CODE_SESSION_ID:sessionId}}));
  if(!answer) stop.abort();
  const notice=typeof answer?.notice==='string'&&answer.notice?answer.notice:null;
  const context=[notice&&`${notice} Tell the user, then read a result with dalan_result when they ask.`,answer&&await remote].filter(Boolean).join('\n\n');
  if(context) process.stdout.write(JSON.stringify({...(notice?{systemMessage:notice}:{}),hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:context}})+'\n');
}
