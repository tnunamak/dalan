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
  assert.deepEqual(JSON.parse(output['.mcp.json']).mcpServers.dalan,{command:'dalan',args:['mcp','--client','codex-cli'],env:{DALAN_TOOLS:'full',DALAN_CODEX_TOOL_TIMEOUT_SEC:'67'},env_vars:['DALAN_WORKER_RUN','T3CODE_THREAD_ID','CODEX_HOME'],tool_timeout_sec:67,enabled_tools:contract.tools});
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
    assert.match(a.developer_instructions,/give request_id and subagent_id to the parent.*parent to call dalan_wait with request_id and call_me_back true/);
    assert.match(output['skills/dalan/SKILL.md'],/Codex plugin.*dalan_work_recover.*dalan_work_questions.*request_id.*subagent_id/);
    assert.match(a.developer_instructions,/never infer cancellation/);
    assert.deepEqual(m.mcp_servers.dalan,JSON.parse(output['.mcp.json']).mcpServers.dalan);
  } finally{rmSync(root,{recursive:true,force:true});}
});
test('packaged Codex skill carries the same when-to-delegate text as the Claude Code skill',()=>{
  const skill=codexFiles({sharedDir:join(import.meta.dirname,'..','shared')})['skills/dalan/SKILL.md'];
  const claude=readFileSync(join(import.meta.dirname,'..','claude','skills','dalan','SKILL.md'),'utf8');
  assert.equal(skill,claude,'generated Codex plugin skill is byte-identical to the Claude Code skill');
  // The delegation guidance itself, not just equality of two copies that
  // could both lose it: when to delegate, and that one sentence suffices.
  assert.match(skill,/choose Dalan proactively even when the user does not name Dalan or ask for delegation/);
  assert.match(skill,/Keep tasks local if they need local services, devices, secrets, or interactive back-and-forth/);
  assert.match(skill,/One plain sentence is enough to delegate\./);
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
  for(const [endAt,want] of [[1830020,'qualified_queued_hold'],[1830021,'ambiguous']]){
    const receipt=codexHoldReceipt(exportRows(rows.map(r=>r.event==='mcp_wait_ended'?{...r,at_ms:endAt}:
      r.event==='native_terminal'?{...r,at_ms:endAt+1}:r)));
    assert.equal(receipt.disposition,want);assert.equal(receipt.qualified,want==='qualified_queued_hold');
  }
  assert.throws(()=>codexHoldReceipt(exportRows([...rows,rows[0]])),/one native_launch/);
  assert.throws(()=>codexHoldReceipt(exportRows(rows.map(r=>r.event==='mcp_wait_ended'?{...r,request_id:'foreign'}:r))),/original job/);
});
