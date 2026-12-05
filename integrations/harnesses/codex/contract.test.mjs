import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {codexFiles} from './generate.mjs';
const sharedDir=process.env.DALAN_HARNESS_SHARED_FIXTURE??join(import.meta.dirname,'..','shared');
test('one Codex native agent and canonical skill, with usable local MCP manifest',()=>{
  const output=codexFiles({toolTimeoutSec:67,sharedDir});
  const contract=JSON.parse(readFileSync(join(sharedDir,'contract.json'),'utf8'));
  assert.deepEqual(Object.keys(output).filter(k=>k.startsWith('.codex/agents/')),['.codex/agents/dalan.toml']);
  assert.equal(output['skills/dalan/SKILL.md'],readFileSync(join(sharedDir,'SKILL.md'),'utf8'));
  const plugin=JSON.parse(output['.codex-plugin/plugin.json']);
  assert.equal(plugin.name,contract.type);
  assert.equal(plugin.mcpServers,'./.mcp.json');
  assert.equal(plugin.skills,'./skills/');
  assert.deepEqual(JSON.parse(output['.mcp.json']).mcpServers.dalan,{command:'dalan',args:['mcp'],tool_timeout_sec:67,enabled_tools:contract.tools});
  const root=mkdtempSync(join(tmpdir(),'dalan-codex-contract-'));
  try {
    const agent=join(root,'agent.toml'),mcp=join(root,'mcp.toml');
    writeFileSync(agent,output['.codex/agents/dalan.toml']);writeFileSync(mcp,output['config/dalan.mcp.toml']);
    const run=spawnSync('python3',['-c','import sys,json,tomllib;print(json.dumps([tomllib.load(open(p,"rb")) for p in sys.argv[1:]]))',agent,mcp],{encoding:'utf8'});
    assert.equal(run.status,0,run.stderr||String(run.error));
    const [a,m]=JSON.parse(run.stdout);
    assert.equal(a.name,'dalan');assert.equal(a.sandbox_mode,'read-only');
    assert.match(a.developer_instructions,/spawn_agent.*followup_task/);
    assert.match(a.developer_instructions,/at most 36 seconds/);
    assert.match(a.developer_instructions,/never infer cancellation/);
    assert.deepEqual(m.mcp_servers.dalan,JSON.parse(output['.mcp.json']).mcpServers.dalan);
  } finally{rmSync(root,{recursive:true,force:true});}
});
test('bad timeout fails closed',()=>{for(const n of [0,31,1832,7.5,NaN])assert.throws(()=>codexFiles({toolTimeoutSec:n,sharedDir}),/32\.\.1831/);});

test('explicit native template leaves one second between the child and parent maximum',()=>{
  const files=codexFiles({toolTimeoutSec:1831,sharedDir});
  assert.equal(JSON.parse(files['.mcp.json']).mcpServers.dalan.tool_timeout_sec,1831);
  assert.match(files['.codex/agents/dalan.toml'],/at most 1800 seconds/);
  assert.match(codexFiles({sharedDir})['.codex/agents/dalan.toml'],/at most 300 seconds/);
});

test('explicit local child model retains the installed Dalan authority contract',()=>{
  const original=codexFiles({sharedDir}), tailored=codexFiles({sharedDir,model:'gpt-6-luna'});
  const path='.codex/agents/dalan.toml';
  assert.match(tailored[path],/^model = "gpt-6-luna"$/m);
  assert.match(tailored[path],/^model_reasoning_effort = "medium"$/m);
  assert.match(tailored[path],/followup_task/);
  for(const key of Object.keys(original))if(key!==path)assert.equal(tailored[key],original[key]);
  assert.doesNotMatch(original[path],/^model(?:_reasoning_effort)? = /m);
  for(const model of ['', 'x"\nprovider = "foreign"', 'a/b', 1])
    assert.throws(()=>codexFiles({sharedDir,model}),/model must be/);
  const dir=mkdtempSync(join(tmpdir(),'dalan-model-'));
  try{
    const p=spawnSync(process.execPath,[join(import.meta.dirname,'generate.mjs'),dir,'335','gpt-6-luna'],{encoding:'utf8'});
    assert.equal(p.status,0,p.stderr);
    assert.equal(readFileSync(join(dir,path),'utf8'),tailored[path]);
    const parsed=spawnSync('python3',['-c','import pathlib,sys,tomllib; p=pathlib.Path(sys.argv[1]); a=tomllib.loads((p/".codex/agents/dalan.toml").read_text()); assert a["model"]=="gpt-6-luna" and a["model_reasoning_effort"]=="medium" and a["sandbox_mode"]=="read-only"',dir],{encoding:'utf8'});
    assert.equal(parsed.status,0,parsed.stderr);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
