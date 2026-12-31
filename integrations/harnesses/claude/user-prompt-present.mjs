#!/usr/bin/env node
// Claude Code UserPromptSubmit hook. A turn begins, so:
//  1. The bridge is told that the owner is present for the next five minutes (v3 W2 presence; it matters only when the owner set
//     `dalan wake policy --presence-required`). That call is detached and prints nothing.
//  2. The agent is told what of its work has a result or a question that nobody has read (docs/design/result-owner.md). It is said at each
//     turn until it is read, so nothing is lost to compaction, a crash or a second session. With nothing to say, no `dalan` or no bridge
//     this prints nothing, and the turn begins as always. It waits a second at most: a missed line is said at the next turn.
import {execFile,spawn} from 'node:child_process';
import fs from 'node:fs';
try { spawn('dalan',['wake','present','--json'],{detached:true,stdio:'ignore'}).on('error',()=>{}).unref(); } catch {}
let session=null;
try {
  const input=JSON.parse(fs.readFileSync(0,'utf8'));
  if(!input.agent_id) session=input.session_id;
} catch {}
if(typeof session==='string'&&/^[0-9a-f-]{36}$/i.test(session)) execFile('dalan',['inbox','--turn','--json'],{timeout:1000,maxBuffer:1<<20,env:{...process.env,CLAUDE_CODE_SESSION_ID:session,DALAN_TYPED_PROMPT:'1'}},(_error,stdout)=>{
  let notice=null;
  try { notice=JSON.parse(stdout).notice; } catch {}
  if(typeof notice==='string'&&notice) process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'UserPromptSubmit',additionalContext:notice}})+'\n');
});
