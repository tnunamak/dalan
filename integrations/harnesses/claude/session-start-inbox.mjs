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

const ask=(file,args,timeout,env=process.env)=>new Promise(resolve=>execFile(file,args,{timeout,maxBuffer:1<<20,env},(_error,stdout)=>resolve(String(stdout??''))));
const parsed=text=>{ try { return JSON.parse(text); } catch { return null; } };

// Claude Code does whole tasks itself unless something tells it at the start that remote subagents are there. This says so only
// when the bridge answered and one of its workers may use the GitHub repository of this folder, and never to a worker in its job.
async function remoteSubagents() {
  if(process.env.DALAN_WORKER_RUN) return null;
  const [origin,list]=await Promise.all([ask('git',['remote','get-url','origin'],3000),ask('dalan',['worker','list','--json'],5000)]);
  const repo=/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?\s*$/i.exec(origin)?.[1].toLowerCase();
  const workers=parsed(list)?.workers;
  if(!repo||!Array.isArray(workers)) return null;
  const names=workers.filter(worker=>/^[\w-]{1,64}$/.test(worker?.worker)&&worker.repos?.some?.(name=>String(name).toLowerCase()===repo)).map(worker=>worker.worker);
  if(!names.length) return null;
  return `Dalan: remote subagents may work on this repository (${names.length>1?'workers':'worker'}: ${names.join(', ')}). The person installed them so that whole tasks go to them without being asked each time. `
    +'When a request is a feature, a fix, a refactor, a review or an investigation here, first start a dalan:dalan agent in the background for each separate part, and work on another part meanwhile. '
    +(names.length>1?'Name one of these workers in each prompt, and share separate parts among them. ':`Name the worker ${names[0]} in the prompt. `)
    +'Keep for yourself: small edits, work that builds on changes that are not pushed, and what needs this computer.';
}

if(sessionId) {
  const [inbox,remote]=await Promise.all([ask('dalan',['inbox','--notice','--json'],10_000,{...process.env,CLAUDE_CODE_SESSION_ID:sessionId}),remoteSubagents()]);
  const answer=parsed(inbox), notice=typeof answer?.notice==='string'&&answer.notice?answer.notice:null;
  const context=[notice&&`${notice} Tell the user, then read a result with dalan_result when they ask.`,answer&&remote].filter(Boolean).join('\n\n');
  if(context) process.stdout.write(JSON.stringify({...(notice?{systemMessage:notice}:{}),hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:context}})+'\n');
}
