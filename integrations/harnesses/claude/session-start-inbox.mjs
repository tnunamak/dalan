#!/usr/bin/env node
// Claude Code SessionStart hook: announce finished Dalan jobs from any session in this bridge home, once each, to the person
// (systemMessage) and to Claude (additionalContext). `dalan inbox --notice` decides what is new and records it before it
// answers. With no dalan on PATH, no bridge, or nothing new, this prints nothing and exits 0, so a session always starts.
import {execFile} from 'node:child_process';

execFile('dalan',['inbox','--notice','--json'],{timeout:10_000,maxBuffer:1<<20},(_error,stdout)=>{
  let notice=null;
  try { notice=JSON.parse(stdout).notice; } catch {}
  if(typeof notice!=='string'||!notice) return;
  process.stdout.write(JSON.stringify({systemMessage:notice,
    hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:`${notice} Tell the user, then read a result with dalan_result when they ask.`}})+'\n');
});
