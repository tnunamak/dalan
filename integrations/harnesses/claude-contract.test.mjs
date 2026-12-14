import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {claudeFiles} from './generate-claude.mjs';
const root=import.meta.dirname;
test('Claude consumes the shared type and exact generated package',()=>{
  const c=JSON.parse(readFileSync(join(root,'shared','contract.json')));
  const files=claudeFiles();
  assert.deepEqual(readdirSync(join(root,'claude','agents')),['dalan.md']);
  for(const [path,bytes] of Object.entries(files))assert.equal(readFileSync(join(root,'claude',path),'utf8'),bytes);
  assert.equal(JSON.parse(files['.claude-plugin/plugin.json']).name,c.type);
  assert.deepEqual(JSON.parse(files['.mcp.json']).mcpServers,{dalan:{type:'stdio',command:'dalan',args:['mcp']}});
  const agent=files['agents/dalan.md'];
  const yaml=agent.split('---')[1];
  assert.match(yaml,/model: haiku/);
  assert.match(yaml,/background: true/);
  const tools=yaml.match(/^tools: (.*)$/m)[1].split(', ');
  assert.deepEqual(tools,c.tools.map(x=>'mcp__plugin_dalan_dalan__'+x));
  assert.doesNotMatch(yaml,/mcpServers|hooks|permissionMode/);
  assert.match(agent,/never repeat locally/i);
  assert.match(agent,/exact decoded report.result/);
  assert.match(agent,/prior_request_id/);
});
test('installed descriptions invite proactive repository handoff without moving local-only or PR work',()=>{
  const files=claudeFiles();
  const agent=files['agents/dalan.md'];
  const skill=files['skills/dalan/SKILL.md'];
  for(const text of [agent,skill]){
    const description=text.split('---')[1].match(/^description: (.*)$/m)[1];
    assert.match(description,/Use Dalan proactively/);
    assert.match(description,/self-contained GitHub repository/);
    assert.match(description,/code changes, reviews, investigations, or test runs/);
    assert.match(text,/local services, devices, secrets, or interactive back-and-forth/);
  }
  assert.match(skill,/even when the user does not name Dalan or ask for delegation/);
  assert.match(skill,/parent handles the authorized pull request/);
  assert.match(agent,/parent handles the authorized pull request/);
});

test('session start announces unread results through the shipped hook script',()=>{
  const hooks=JSON.parse(claudeFiles()['hooks/hooks.json']).hooks;
  assert.deepEqual(Object.keys(hooks),['SessionStart','UserPromptSubmit']);
  const [{hooks:[hook]}]=hooks.SessionStart;
  assert.equal(hook.command,'node "${CLAUDE_PLUGIN_ROOT}/session-start-inbox.mjs"');
  assert.ok(hook.timeout>10,'the hook outlives the script\'s own 10 s limit');
  assert.match(readFileSync(join(root,'claude','session-start-inbox.mjs'),'utf8'),/'inbox','--notice','--json'/);
});
test('each typed prompt records owner presence without blocking the prompt',()=>{
  const [{hooks:[hook]}]=JSON.parse(claudeFiles()['hooks/hooks.json']).hooks.UserPromptSubmit;
  assert.equal(hook.command,'node "${CLAUDE_PLUGIN_ROOT}/user-prompt-present.mjs"');
  const script=readFileSync(join(root,'claude','user-prompt-present.mjs'),'utf8');
  assert.match(script,/'wake','present','--json'/); assert.match(script,/detached:true/); assert.doesNotMatch(script,/stdout\.write|console\.log/);
});
test('a bounded wait does not imply cancellation or fallback',()=>{
  const a=claudeFiles({waitSeconds:17})['agents/dalan.md'];
  assert.match(a,/no greater than 17 seconds/);
  assert.match(a,/timeout is not cancellation/);
  for(const n of [0,301,1.5,NaN])assert.throws(()=>claudeFiles({waitSeconds:n}),/1\.\.300/);
});

test('a tool wait does not count as a Claude model turn; an unobservable counter stays unknown',async()=>{
  const {observeClaudeHold}=await import('./claude/hold-observation.mjs');
  const rows=[
    {event:'native_launch',agent_type:'dalan:dalan',parent_id:'p',child_id:'c'},
    {event:'offer_receipt',actor_id:'c',request_id:'fixture-job',subagent_id:'fixture-handle'},
    {event:'coverage',actor_id:'c',family:'model_turn',complete:true},
    {event:'mcp_wait_started',actor_id:'c',at_ms:10,request_id:'fixture-job'},
    {event:'mcp_wait_finished',actor_id:'c',at_ms:25,request_id:'fixture-job'},
    {event:'tool_notification',actor_id:'c',at_ms:26},
    {event:'model_turn_started',actor_id:'c',at_ms:27},
    {event:'native_terminal',actor_id:'p',child_id:'c',at_ms:30,request_id:'fixture-job',status:'timeout'}
  ];
  assert.deepEqual(observeClaudeHold(rows),{request_id:'fixture-job',subagent_id:'fixture-handle',waits:1,
    elapsed_ms:20,status:'timeout',wrapper_turns:1,wrapper_tokens:null,parent_terminal_observed:true});
  assert.equal(observeClaudeHold(rows.filter(r=>r.event!=='coverage')).wrapper_turns,null);
  assert.throws(()=>observeClaudeHold(rows.map(r=>r.event==='mcp_wait_started'?{...r,request_id:'replacement'}:r)),/original job/);
});
