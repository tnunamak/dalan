import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {claudeFiles} from './generate-claude.mjs';
import {portableFiles} from './generate-portable.mjs';
import {codexFiles} from './codex/generate.mjs';
const root=import.meta.dirname;
test('Claude consumes the shared type and exact generated package',()=>{
  const c=JSON.parse(readFileSync(join(root,'shared','contract.json')));
  const files=claudeFiles();
  assert.deepEqual(readdirSync(join(root,'claude','agents')),['dalan.md']);
  for(const [path,bytes] of Object.entries(files))assert.equal(readFileSync(join(root,'claude',path),'utf8'),bytes);
  assert.equal(JSON.parse(files['.claude-plugin/plugin.json']).name,c.type);
  assert.deepEqual(JSON.parse(files['.mcp.json']).mcpServers,{dalan:{type:'stdio',command:'dalan',args:['mcp'],env:{DALAN_TOOLS:'full'}}});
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
    assert.match(description,/an independent part of a bigger task/);
    assert.ok(description.length<400,'description stays under 400 characters');
    assert.match(text,/local services, devices, secrets, or interactive back-and-forth/);
  }
  assert.match(skill,/even when the user does not name Dalan or ask for delegation/);
  assert.match(skill,/the parent opens the draft with `dalan_publish` after the owner.s check has passed/);
  assert.match(agent,/parent alone handles an authorized pull request/);
  // The texts say what a remote worker is and what handing on a part costs. They order no split: a plan is the agent's own judgment.
  assert.match(skill,/## A big task: plan who does what/);
  assert.match(skill,/knows only what the pushed commit and your brief say/);
  assert.match(skill,/What you keep runs one after the other; what you hand on runs beside it/);
  assert.match(skill,/One hand is better when the whole task is a matter of minutes/);
  assert.match(skill,/send only work that was asked for/);
  assert.doesNotMatch(skill,/into every part|all at once|before you start on it/);
  assert.match(agent,/You carry one job, as the parent gave it; do not split it/);
});
test('Claude Code sees a new plugin version with each Dalan version, or an installed plugin would never be updated',()=>{
  const {version}=JSON.parse(readFileSync(join(root,'..','..','package.json'),'utf8'));
  assert.equal(JSON.parse(claudeFiles()['.claude-plugin/plugin.json']).version,version);
  assert.equal(JSON.parse(readFileSync(join(root,'claude','.claude-plugin','plugin.json'),'utf8')).version,version,'run node integrations/harnesses/generate-claude.mjs after a version change');
});

test('session start announces unread results through the shipped hook script',()=>{
  const hooks=JSON.parse(claudeFiles()['hooks/hooks.json']).hooks;
  assert.deepEqual(Object.keys(hooks),['SessionStart','Stop','UserPromptSubmit']);
  const [{hooks:[hook,listener]}]=hooks.SessionStart;
  assert.equal(listener.asyncRewake,true);
  assert.equal(listener.command,'sh "${CLAUDE_PLUGIN_ROOT}/listen.sh"');
  assert.deepEqual(hooks.Stop,[{hooks:[listener]}]);
  assert.equal(hook.command,'node "${CLAUDE_PLUGIN_ROOT}/session-start-inbox.mjs"');
  assert.ok(hook.timeout>10,'the hook outlives the script\'s own 10 s limit');
  assert.match(readFileSync(join(root,'claude','session-start-inbox.mjs'),'utf8'),/'inbox','--notice','--json'/);
});
test('each typed prompt records owner presence, and prints nothing but what waits for the agent',()=>{
  const [{hooks:[hook]}]=JSON.parse(claudeFiles()['hooks/hooks.json']).hooks.UserPromptSubmit;
  assert.equal(hook.command,'node "${CLAUDE_PLUGIN_ROOT}/user-prompt-present.mjs"');
  const script=readFileSync(join(root,'claude','user-prompt-present.mjs'),'utf8');
  assert.match(script,/'wake','present','--json'/); assert.match(script,/detached:true/);
  assert.match(script,/'inbox','--turn','--json'/); assert.match(script,/timeout:1000/);
  const [printed,...more]=script.match(/.*(?:stdout\.write|console\.log).*/g); assert.deepEqual(more,[]); assert.match(printed,/typeof notice==='string'&&notice\).*hookEventName:'UserPromptSubmit',additionalContext:notice/);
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

// Check the actual generated packages, not merely their shared source.
test('finished changes have the same requester handoff in Claude and Codex packages',()=>{
  const claude=claudeFiles();
  const codex=codexFiles();
  for(const [name,text] of Object.entries({
    'Claude skill':claude['skills/dalan/SKILL.md'],
    'Claude agent':claude['agents/dalan.md'],
    'Codex skill':codex['skills/dalan/SKILL.md'],
    'Codex agent':codex['.codex/agents/dalan.toml'],
  })){
    assert.match(text,/report the result briefly/i,name);
    assert.match(text,/owner's landing process takes over only when verified enabled/,name);
    assert.match(text,/Do not ask the user to publish/,name);
    assert.match(text,/Offer .*dalan_publish.* only if the user explicitly asked for a pull request in their own words or the result says automatic landing is unavailable/,name);
    assert.doesNotMatch(text,/When a change finishes, the parent publishes it|The parent opens a draft pull request with dalan_publish/,name);
  }
  const agent=claude['agents/dalan.md'];
  assert.ok(!agent.match(/^tools: (.*)$/m)[1].split(', ').some(tool=>/publish/.test(tool)));
  assert.ok(!JSON.parse(codex['.mcp.json']).mcpServers.dalan.enabled_tools.includes('dalan_publish'));
  assert.match(agent,/return the request_id, the checks_summary[^.]*and the exact report\.result/);
  assert.match(agent,/Send action \(one line on what the consumer will do with the result\) at the top level, beside assignment, never inside it/);
  assert.match(agent,/This agent does not have dalan_publish/);
  // Snapshot this paragraph in place: separate phrase matches also accept
  // reversed instructions, negations, and wording moved out of the flow.
  const publicationParagraph=[
    'An offer is not authorization to publish.',
    'When the requester is authorized to open a pull request and the host provides `dalan_publish`, use the original `request_id` and `dir` of the local repository clone with the GitHub push remote.',
    'Preview first (`dry_run` defaults to true); only proceed with `dry_run: false` when the preview permits it and applicable approvals are satisfied.',
    'Report `owner_approval_required` or `not_published` as a blocker without asking the user to publish, and do not bypass the refusal or use another route.',
    'If the tool is unavailable, report the result and request ID without claiming a pull request was opened.',
  ].join(' ');
  for(const [name,skill] of Object.entries({
    'Claude skill':claude['skills/dalan/SKILL.md'],
    'Codex skill':codex['skills/dalan/SKILL.md'],
  })){
    const paragraphs=skill.split(/\r?\n[ \t]*\r?\n/);
    const handoff=paragraphs.findIndex(p=>p.startsWith('After a finished change,'));
    assert.notEqual(handoff,-1,`${name}: finished change handoff paragraph`);
    const publication=paragraphs[handoff+1]?.trim().replace(/\s+/g,' ');
    assert.equal(publication,publicationParagraph,`${name}: requester publication paragraph`);
  }
});

test('no generated text names a person as the one who merges or lands the change',()=>{
  const all={...Object.fromEntries(Object.entries(claudeFiles()).map(([k,v])=>['claude/'+k,v])),
    ...portableFiles(),...Object.fromEntries(Object.entries(codexFiles()).map(([k,v])=>['codex/'+k,v]))};
  for(const [file,text] of Object.entries(all)){
    assert.doesNotMatch(text,/\bTim\b/,file);
    assert.doesNotMatch(text,/\b(?:the owner|the user|a person|a human|someone)\b[^.\n]{0,30}\b(?:merges?|lands?|decides whether to merge)\b/i,file);
    assert.doesNotMatch(text,/for the owner to land/,file);
    assert.doesNotMatch(text,/returns? [^.\n]* to (?:Tim|the owner|the user)[^.\n]*(?:merge|decides)/i,file);
  }
});

test('acceptance checks give repairable refusal and exact requester guidance on both harnesses',async()=>{
  const {evaluateFrozenAdmission}=await import('../../src/delegated-frozen-requirements.mjs');
  const repo='fixture/project';
  const assignment={execution_scope:'implementation',inputs:[{github_repo:repo,base_sha:'a'.repeat(40)}]};
  const bad='run all tests and echo this';
  const owner={
    [repo]:{verification_plan:{id:'plan',version:1,checks:['unit'],acceptance_checks:['unit']},
      checks:{unit:{argv:['node','--version']},other:{argv:['node','--version']}}},
    'other/private':{verification_plan:{id:'other',version:1,checks:[],acceptance_checks:['foreign']},
      checks:{foreign:{argv:['node','--version']}}},
  };
  const evaluate=(fields,readConfig=()=>owner)=>evaluateFrozenAdmission({...assignment,...fields},{execution:'host',readConfig});
  assert.throws(()=>evaluate({required_acceptance_checks:[bad]}),error=>{
    assert.equal(error.code,'invalid_acceptance_checks');
    assert.match(error.message,/required_acceptance_checks\[0\]/);
    assert.match(error.message,/Authorized check IDs: unit\./);
    assert.match(error.message,/omit this field/i);
    assert.doesNotMatch(error.message,/run all tests|foreign|other/);
    return true;
  });
  assert.throws(()=>evaluate({required_acceptance_checks:[bad]},()=>{throw Error('unavailable');}),
    error=>error.code==='invalid_acceptance_checks'&&/ask the repository owner/i.test(error.message));
  assert.deepEqual(evaluate({}).acceptance,[]);
  assert.deepEqual(evaluate({required_acceptance_checks:['unit']}).acceptance,['unit']);
  const toolSource=readFileSync(join(root,'../../src/mcp-stdio.mjs'),'utf8');
  assert.match(toolSource,/required_acceptance_checks:.*?examples: \[\['unit'\]\]/s);
  assert.match(toolSource,/verification_plan\.acceptance_checks/);
  assert.match(toolSource,/\.\.\.submitProperties\.assignment\.properties/);
  for(const files of [claudeFiles(),codexFiles()]){
    const skill=files['skills/dalan/SKILL.md'];
    assert.match(skill,/verification_plan\.acceptance_checks/);
    assert.match(skill,/"required_acceptance_checks": \["unit"\]/);
    assert.match(skill,/omit the field/i);
  }
});

test('continuing requester keeps a closed malformed acceptance check verdict',async()=>{
  const {freezeRequirements}=await import('../../src/delegated-frozen-requirements.mjs');
  const {reasonsFromError}=await import('../../src/work-order.mjs');
  const {requesterErrorFields}=await import('../../src/requester-advice.mjs');
  const repo='fixture/project';
  let admission;
  try {
    freezeRequirements({execution_scope:'implementation',inputs:[{github_repo:repo,base_sha:'a'.repeat(40)}],
      required_acceptance_checks:['unit','untrusted prose']},{
      [repo]:{verification_plan:{id:'owner-plan',version:1,checks:['unit'],acceptance_checks:['unit']},checks:{unit:{argv:['node','--version']}}}
    });
  } catch(e){ admission=e; }
  assert.equal(admission?.code,'invalid_acceptance_checks');
  const [reason]=reasonsFromError(admission);
  const error={kind:'http',http_status:400,request_certainty:'declined',reasons:[{...reason,message:'backend sentinel'}]};
  for(const action of ['offer','follow','correct','submit']){
    const out=requesterErrorFields(error,{mutationSent:true,action});
    assert.equal(out.code,'invalid_acceptance_checks');
    assert.equal(out.request_certainty,'declined');
    assert.deepEqual(out.acceptance_check,{index:1,allowed_ids:['unit']});
    assert.match(out.requester_advice[0].fix,/omit/i);
    assert.doesNotMatch(JSON.stringify(out),/backend sentinel|untrusted prose|dalan get/);
  }
  const unsafe=requesterErrorFields({...error,reasons:[{...reason,acceptance_check:{index:-1,allowed_ids:['bad id']}}]},{mutationSent:true});
  assert.deepEqual(unsafe.acceptance_check,{index:null,allowed_ids:null});
  const unknown=requesterErrorFields({...error,http_status:503,request_certainty:'unconfirmed'},{mutationSent:true});
  assert.equal(unknown.request_certainty,'unconfirmed');
  assert.equal(unknown.acceptance_check,undefined);
});

test('the start of a session names the remote subagents that are there for this repository, and nothing else',{skip:process.platform==='win32'},()=>{
  const dir=mkdtempSync(join(tmpdir(),'dalan-session-start-')), bin=join(dir,'bin'), script=join(root,'claude','session-start-inbox.mjs');
  try {
    mkdirSync(bin); spawnSync('git',['init','-q',dir]); spawnSync('git',['-C',dir,'remote','add','origin','git@github.com:Fixture/Shop.git']);
    // A stand-in for the command: FIXTURE holds its answers; a missing answer never comes.
    writeFileSync(join(bin,'dalan'),`#!${process.execPath}
const f=JSON.parse(process.env.FIXTURE),[a]=process.argv.slice(2);
if(a==='wake') process.exit(0);
if(f[a]===undefined) setTimeout(()=>{},60_000); else if(f[a]===null) process.exit(1); else console.log(JSON.stringify(f[a]));
`,{mode:0o755});
    const ago=ms=>new Date(Date.now()-ms).toISOString(), called=ms=>({last_call_at:ago(ms)});
    const start=(seen,{repos=['fixture/shop'],answers={},env={}}={})=>{
      const from=Date.now(), fixture={inbox:{notice:null,items:[]},worker:{workers:Object.keys(seen).map(worker=>({worker,repos}))},status:{by_worker:seen},...answers};
      const run=spawnSync(process.execPath,[script],{cwd:dir,encoding:'utf8',input:JSON.stringify({session_id:'11111111-1111-4111-8111-111111111111'}),
        env:{PATH:bin+':'+process.env.PATH,HOME:dir,DBUS_SESSION_BUS_ADDRESS:'unix:path='+dir+'/bus',FIXTURE:JSON.stringify(fixture),...env}});
      assert.equal(run.status,0,run.stderr); assert.equal(run.stderr,'');
      return {ms:Date.now()-from,said:run.stdout?JSON.parse(run.stdout).hookSpecificOutput.additionalContext:''};
    };
    const DAY=86_400_000, names=text=>/\((?:worker|workers): (.*?)\)\. The person/.exec(text)?.[1];
    assert.equal(names(start({near:called(60_000),away:called(4*DAY),never:{}}).said),'near','one is there, the others are away');
    assert.equal(names(start({a:called(60_000),b:{...called(4*DAY),event_subscription:{verified_live_subscriptions:1}},c:{...called(4*DAY),wake_mode:{runner:'running'}}}).said),'a, b, c (one job at a time)','a runner takes one job after the other, and the plan needs to know');
    assert.equal(start({away:called(4*DAY),closed:{...called(60_000),wake_mode:{runner:'stopped'}}}).said,'','nobody is there');
    assert.equal(start({near:called(60_000)},{repos:['fixture/other']}).said,'','another repository');
    assert.equal(start({near:called(60_000)},{env:{DALAN_WORKER_RUN:'1'}}).said,'','inside a job');
    const plain=start({near:called(60_000)}).said, inT3=start({near:called(60_000)},{env:{T3CODE_THREAD_ID:'thread-1'}}).said;
    for(const text of [plain,inT3]) { assert.match(text,/knows only the pushed commit and your brief\. Plan who does what\..*Each part also costs that brief.*Keep in one hand what is small, tangled or still open.*Send only work that was asked for/); assert.doesNotMatch(text,/every part|all at once/); }
    assert.match(plain,/start one dalan:dalan agent for it in the background/); assert.match(inT3,/dalan_submit once for each,.*dalan wait ID ID/); assert.doesNotMatch(inT3,/dalan:dalan agent/);
    const from=url=>{ spawnSync('git',['-C',dir,'remote','set-url','origin',url]); return names(start({near:called(60_000)}).said); };
    for(const url of ['https://github.com/fixture/shop.git','https://token@github.com/fixture/shop/','ssh://git@github.com/fixture/shop','ssh://git@ssh.github.com:443/fixture/shop.git','github.com:fixture/shop.git'])
      assert.equal(from(url),'near',url);
    for(const url of ['https://notgithub.com/fixture/shop.git','https://mirror.example/github.com/fixture/shop.git','/srv/git/github.com/fixture/shop','git@notgithub.com:fixture/shop.git','https://github.com@mirror.example/fixture/shop.git','https://mirror.example/a@github.com/fixture/shop.git','https://mirror.example?@github.com/fixture/shop.git','https://mirror.example#@github.com/fixture/shop.git'])
      assert.equal(from(url),undefined,url);
    from('git@github.com:Fixture/Shop.git');
    const unread=start({near:called(60_000)},{answers:{inbox:{notice:'Dalan: 1 finished job.',items:[]}}}).said;
    assert.match(unread,/^Dalan: 1 finished job\. Tell the user/); assert.equal(names(unread),'near');
    const late=start({near:called(60_000)},{answers:{status:undefined}});
    assert.equal(late.said,'','no answer in time'); assert.ok(late.ms<9000,`waited ${late.ms} ms`);
    const down=start({near:called(60_000)},{answers:{inbox:null,status:undefined,worker:undefined}});
    assert.equal(down.said,'','Dalan does not answer'); assert.ok(down.ms<950,`waited ${down.ms} ms although Dalan had refused at once`);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('session start allows three concurrent slow discovery replies and keeps a notice on timeout',{skip:process.platform==='win32'},()=>{
  const dir=mkdtempSync(join(tmpdir(),'dalan-slow-start-')), bin=join(dir,'bin'), script=join(root,'claude','session-start-inbox.mjs');
  try {
    mkdirSync(bin);
    writeFileSync(join(bin,'git'),`#!${process.execPath}
setTimeout(()=>console.log('https://github.com/fixture/shop.git'),2000);
`,{mode:0o755});
    writeFileSync(join(bin,'dalan'),`#!${process.execPath}
const [a]=process.argv.slice(2), late=process.env.LATE==='1';
if(a==='wake') process.exit(0);
if(a==='inbox') console.log(JSON.stringify({notice:'Dalan: 1 finished job.'}));
if(a==='worker') setTimeout(()=>console.log(JSON.stringify({workers:[{worker:'near',repos:['fixture/shop']}]})),2000);
if(a==='status') setTimeout(()=>console.log(JSON.stringify({by_worker:{near:{last_call_at:new Date().toISOString()}}})),late?7000:2000);
`,{mode:0o755});
    const start=late=>{
      const from=Date.now();
      const run=spawnSync(process.execPath,[script],{cwd:dir,encoding:'utf8',timeout:12000,
        input:JSON.stringify({session_id:'11111111-1111-4111-8111-111111111111'}),
        env:{...process.env,PATH:bin+':'+process.env.PATH,HOME:dir,DBUS_SESSION_BUS_ADDRESS:'unix:path='+dir+'/bus',LATE:late?'1':'0'}});
      assert.equal(run.status,0,run.stderr);
      return {ms:Date.now()-from,said:JSON.parse(run.stdout).hookSpecificOutput.additionalContext};
    };
    const slow=start(false);
    assert.match(slow.said,/workers?: near/,'all three two-second replies make the hint available');
    assert.ok(slow.ms<6000,`parallel calls took ${slow.ms} ms`);
    const late=start(true);
    assert.match(late.said,/^Dalan: 1 finished job\./);
    assert.doesNotMatch(late.said,/remote subagents may work/);
    assert.ok(late.ms<10000,`timeout took ${late.ms} ms`);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('the marketplace of this repository offers the plugin from its folder',()=>{
  const repo=join(root,'..','..'), market=JSON.parse(readFileSync(join(repo,'.claude-plugin','marketplace.json'),'utf8'));
  assert.equal(market.name,'dalan'); assert.deepEqual(market.plugins.map(p=>p.name),['dalan']);
  assert.equal(JSON.parse(readFileSync(join(repo,market.plugins[0].source,'.claude-plugin','plugin.json'),'utf8')).name,'dalan');
});
