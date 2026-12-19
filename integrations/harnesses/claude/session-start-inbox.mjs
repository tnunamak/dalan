#!/usr/bin/env node
// Claude Code SessionStart hook: announce finished Dalan jobs for this session, once each, to the person
// (systemMessage) and to Claude (additionalContext). `dalan inbox --notice` decides what is new and records it before it
// answers. With no dalan on PATH, no bridge, or nothing new, this prints nothing and exits 0, so a session always starts.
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

if(sessionId) execFile('dalan',['inbox','--notice','--json'],{timeout:10_000,maxBuffer:1<<20,env:{...process.env,CLAUDE_CODE_SESSION_ID:sessionId}},(_error,stdout)=>{
  let notice=null;
  try { notice=JSON.parse(stdout).notice; } catch {}
  if(typeof notice!=='string'||!notice) return;
  process.stdout.write(JSON.stringify({systemMessage:notice,
    hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:`${notice} Tell the user, then read a result with dalan_result when they ask.`}})+'\n');
});
