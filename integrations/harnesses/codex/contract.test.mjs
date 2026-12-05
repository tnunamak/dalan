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

test('one real-length queued wait qualifies; short, ambiguous and interrupted observations do not',async()=>{
  const {codexHoldReceipt}=await import('./hold-receipt.mjs');
  const clock_id='fixture-clock',request_id='fixture-job',call_id='wait-1';
  const exportRows=rows=>rows.map(r=>JSON.stringify(r)).join('\n');
  const rows=[
    {event:'native_launch',tool:'spawn_agent',agent_type:'dalan',parent_id:'p',child_id:'c',clock_id},
    {event:'offer_receipt',actor_id:'c',at_ms:10,request_id,subagent_id:'fixture-handle',clock_id},
    {event:'mcp_wait_started',actor_id:'c',at_ms:20,tool:'dalan_wait',timeout_seconds:1800,child_budget_seconds:1830,
      host_budget_seconds:1831,request_id,call_id,clock_id},
    {event:'mcp_wait_ended',actor_id:'c',at_ms:1800020,observation:'bridge_timeout',job_state:'queued',request_id,call_id,clock_id},
    {event:'native_terminal',actor_id:'p',child_id:'c',at_ms:1800021,status:'returned_pending',request_id,clock_id},
    {event:'turn_coverage',actor_id:'c',complete:true,clock_id},
    {event:'usage_total',actor_id:'p',source:'host-meter',total_tokens:15}
  ];
  const success=codexHoldReceipt(exportRows(rows));
  assert.equal(success.qualified,true);assert.equal(success.elapsed_ms,1800000);assert.equal(success.wrapper_turns,0);
  assert.deepEqual(success.usage,{parent:{tokens:15,source:'host-meter'},child:null});
  for(const [timing,observation,status,want] of [[99,'bridge_timeout','returned_pending','short_hold'],
    [99,'host_deadline','deadline','host_deadline'],[44,'interrupted','interrupted','interrupted'],
    [1800020,'unknown','returned_pending','ambiguous']]){
    assert.equal(codexHoldReceipt(exportRows(rows.map(r=>r.event==='mcp_wait_ended'?{...r,at_ms:timing,observation}:
      r.event==='native_terminal'?{...r,status}:r))).disposition,want);
  }
  assert.throws(()=>codexHoldReceipt(exportRows([...rows,rows[0]])),/one native_launch/);
  assert.throws(()=>codexHoldReceipt(exportRows(rows.map(r=>r.event==='mcp_wait_ended'?{...r,request_id:'foreign'}:r))),/original job/);
});

test('Codex hold setup starts only the scratch bridge and rejects a wrong service directory before start',async()=>{
  const {prepareCodexHold}=await import('./hold-runner.mjs');
  const fs=await import('node:fs');
  const root=mkdtempSync(join(tmpdir(),'codex-hold-pkg-'));
  const clean=()=>rmSync(root,{recursive:true,force:true});
  writeFileSync(join(root,'package.json'),JSON.stringify({name:'@tnunamak/dalan',version:'fixture'}));
  const exercise=async wrong=>{
    let starts=0,stops=0,home;
    const runtime={
      run(argv,{env,input}){
        home=env.HOME;
        if(argv.includes('init')){fs.mkdirSync(home);return '{}';}
        if(argv.includes('paths'))return JSON.stringify({config_dir:wrong?root:join(home,'config'),
          data_dir:join(home,'data'),state_dir:join(home,'state'),workspace_root:join(home,'workspace')});
        if(argv.includes('status'))return '{}';
        if(argv.includes('mcp')){
          const id=JSON.parse(input).params.arguments.assignment.request_id;
          return JSON.stringify({result:{structuredContent:{request_id:id,subagent_id:'fixture-handle',status:'queued'}}});
        }
        const generated=argv[1];assert.equal(argv[2],'1831');
        fs.mkdirSync(join(generated,'.codex/agents'),{recursive:true});fs.mkdirSync(join(generated,'config'));
        writeFileSync(join(generated,'.codex/agents/dalan.toml'),'name = "dalan"\n');
        writeFileSync(join(generated,'config/dalan.mcp.toml'),'[mcp_servers.dalan]\ncommand = "dalan"\nargs = ["mcp"]\ntool_timeout_sec = 1831\n');
      },
      start(argv,env){starts++;assert.deepEqual(argv,[join(root,'src/server.mjs')]);assert.equal(env.DALAN_HOME,home);return {};},
      async ready(_child,check){check();},
      async stop(){stops++;}
    };
    if(wrong){
      await assert.rejects(prepareCodexHold({packageRoot:root,version:'fixture',port:18799,runtime}),/service directory/);
      assert.equal(starts,0);
    }else{
      const result=await prepareCodexHold({packageRoot:root,version:'fixture',port:18799,runtime});
      try{
        assert.equal(starts,1);assert.equal(result.metadata.host_budget_seconds,1831);
        assert.match(readFileSync(join(result.metadata.project,'.codex/config.toml'),'utf8'),/DALAN_HOME = /);
      }finally{await result.close();}
      assert.equal(stops,1);
    }
    assert.equal(fs.existsSync(home),false);
  };
  try{await exercise(false);await exercise(true);}finally{clean();}
});
