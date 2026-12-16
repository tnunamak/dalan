#!/usr/bin/env node
// Test stand-ins for Claude Code. No model, no network.
//  session mode (run with argv0 "claude"): plays a live Claude Code process. It may write a transcript, run `dalan wake record` as
//   its child (the hook), and run the route probe as its child (the MCP server). It prints one JSON line, then stays alive until
//   its stdin closes.
//  resume mode (installed as `claude` on PATH): `claude --resume ID -p PROMPT` appends the prompt to the transcript as a user record.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const repo=path.resolve(new URL('../..',import.meta.url).pathname);
if(process.argv[2]?.startsWith('--resume=')) {
  const id=process.argv[2].slice('--resume='.length), prompt=process.argv[4];
  // Like Claude Code: CLAUDE_CONFIG_DIR if set, else $HOME/.claude. The log keeps whether the variable was set at all.
  const config=process.env.CLAUDE_CONFIG_DIR||path.join(process.env.HOME,'.claude'), log=process.env.FAKE_CLAUDE_LOG;
  if(log) fs.appendFileSync(log,JSON.stringify({id,prompt,cwd:process.cwd(),config,config_env:process.env.CLAUDE_CONFIG_DIR??null,home:process.env.HOME,arg:process.argv[2]})+'\n');
  if(process.env.FAKE_CLAUDE_PIDFILE) fs.writeFileSync(process.env.FAKE_CLAUDE_PIDFILE,String(process.pid));
  if(process.env.FAKE_CLAUDE_MODE==='hang') await new Promise(()=>setInterval(()=>{},1000)); // a claude that never answers
  if(process.env.FAKE_CLAUDE_MODE==='silent') process.exit(0);
  for(const project of fs.readdirSync(path.join(config,'projects'))) {
    const file=path.join(config,'projects',project,`${id}.jsonl`);
    if(fs.existsSync(file)) fs.appendFileSync(file,JSON.stringify({type:'user',timestamp:new Date().toISOString(),message:{role:'user',content:prompt}})+'\n');
  }
  process.exit(0);
}
const steps=JSON.parse(process.env.WAKE_STEPS??'[]'), out={pid:process.pid};
for(const step of steps) {
  if(step.transcript) {
    const dir=path.join(process.env.CLAUDE_CONFIG_DIR,'projects','proj');
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,`${step.transcript}.jsonl`),JSON.stringify({type:'user',entrypoint:step.entrypoint??'cli',timestamp:step.at??'2026-01-01T00:00:00.000Z',message:{role:'user',content:'hi'}})+'\n');
  }
  if(step.hook) {
    const run=spawnSync(process.execPath,[path.join(repo,'bin/dalan.mjs'),'wake','record','--session',step.hook,'--cwd',process.cwd(),'--json'],{encoding:'utf8',env:process.env});
    out.hook=run.stdout.trim()||run.stderr.trim();
  }
  if(step.probe) {
    const run=spawnSync(process.execPath,['--input-type=module','-e',`import {returnRoute} from ${JSON.stringify(path.join(repo,'src/wake.mjs'))};
      process.stdout.write(returnRoute({returnTo:${JSON.stringify(step.returnTo)},configDir:process.env.WAKE_CONFIG,dataDir:process.env.WAKE_DATA,
        ...(process.env.WAKE_TEST_QUALIFIED==='1'?{qualified:()=>true}:{})}));`],{encoding:'utf8',env:process.env});
    out.route=run.stdout; out.error=run.stderr.slice(0,400);
  }
}
console.log(JSON.stringify(out));
process.stdin.resume(); process.stdin.on('end',()=>process.exit(0));
