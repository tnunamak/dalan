#!/usr/bin/env node
// Claude Code UserPromptSubmit hook: the owner just typed in a session, so tell the bridge they are present for the next five
// minutes (v3 W2 presence; it matters only when the owner set `dalan wake policy --presence-required`). Prints nothing and never
// blocks or delays the prompt: the call is detached and any failure is ignored.
import {spawn} from 'node:child_process';
try { spawn('dalan',['wake','present','--json'],{detached:true,stdio:'ignore'}).on('error',()=>{}).unref(); } catch {}
