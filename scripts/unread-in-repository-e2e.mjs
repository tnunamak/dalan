#!/usr/bin/env node
// Results that other sessions left unread in a repository, through the real server, command and session-start hook:
//   1. The next session that starts there gets one line with the number and the command; a second session that day gets nothing.
//   2. Only what was missed counts: not background work, not read, not decided, not younger than a day or older than a week, not another repository.
//   3. The command lists them and marks nothing read. A folder without a GitHub origin, a T3 helper thread or no bridge: silence.
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';
import {repositoryOf,takeDailyTurn} from '../src/unread-in-repository.mjs';

const a=new DotBridgeAdapter({serverEnv:{DOT_BRIDGE_CATALOG_PROFILE:'stable'}}), repo=path.resolve(import.meta.dirname,'..'), DAY=86400000;
try {
  await a.init();await a.reset();
  const submit=async more=>{const request_id=`req_${randomUUID()}`;
    const sent=await a.admin('POST','/submit',{assignment:{schema_version:1,request_id,brief:'say one word',inputs:[],expected_output:'answer',execution_scope:'read-only'},
      execution:'none',delivery:'none',consumer:'owner-digest',action:'Read the fixture result.',owner_token:'a'.repeat(64),...more});assert(sent.value,JSON.stringify(sent));return request_id;};
  const answer=async id=>{const claimed=await a.mcp('W1','claim',{request_id:id,claimant:'fixture'});assert(claimed.value?.claim_id,JSON.stringify(claimed));
    const done=await a.mcp('W1','finish',{request_id:id,claim_id:claimed.value.claim_id,outcome:'completed',summary:'word',result:'word'});assert(done.value?.receipt_id,JSON.stringify(done));};
  const ids={};for(const [name,more] of Object.entries({one:{},two:{},background:{background:true},young:{},old:{},read:{},decided:{},elsewhere:{}})) ids[name]=await submit(more);
  await answer(ids.read);
  // The bridge's own clock is the fixture's; the jobs are given their age and their repository here.
  const db=new DatabaseSync(a.dbFile,{timeout:10000}),age=(name,days,repository='Fixture/Work')=>db.prepare("UPDATE assignments SET status='finished',created_at=?,payload=json_set(payload,'$.inputs',json(?)) WHERE request_id=?")
    .run(new Date(a.baseMs-days*DAY).toISOString(),JSON.stringify([{github_repo:repository}]),ids[name]);
  for(const [name,days,repository] of [['one',2],['two',6.5],['background',2],['young',0.5],['old',8],['read',2],['decided',2],['elsewhere',2,'fixture/other']]) age(name,days,repository);
  db.prepare("INSERT INTO decisions(request_id,decision,actor,via,at,actor_kind) VALUES(?,'accepted','owner','cli',?,'person')").run(ids.decided,new Date(a.baseMs).toISOString());
  const readBefore=db.prepare('SELECT count(*) n FROM assignments WHERE owner_read_at IS NOT NULL').get().n;

  const work=path.join(a.home,'folder-work'),bare=path.join(a.home,'folder-bare');for(const dir of [work,bare]){fs.mkdirSync(dir);assert.equal(spawnSync('git',['init','-q',dir]).status,0);}
  spawnSync('git',['-C',work,'remote','add','origin','git@github.com:fixture/work.git']);
  assert.equal(repositoryOf(work),'fixture/work');assert.equal(repositoryOf(bare),null);
  for(const [url,name] of [['https://github.com/fixture/work','fixture/work'],['https://user@github.com/fixture/work.git','fixture/work'],['ssh://git@github.com/fixture/work.git','fixture/work'],
    ['https://github.com.example.test/fixture/work',null],['https://example.test/github.com/fixture/work',null],['../fixture/work',null],['git@github.com:fixture/$(id)',null]])
    assert.equal(repositoryOf(work,{run:()=>({status:0,stdout:url+'\n'})}),name,url);

  const bin=path.join(a.home,'folder-bin');fs.mkdirSync(bin);fs.writeFileSync(path.join(bin,'dalan'),`#!/bin/sh\nexec "${process.execPath}" "${repo}/bin/dalan.mjs" "$@"\n`,{mode:0o700});
  const env=(more={})=>{const base={...process.env,HOME:a.home,DALAN_HOME:a.home,PATH:`${bin}:${process.env.PATH}`,...more};for(const name of ['CODEX_THREAD_ID','DALAN_CONSUMER',...(more.T3CODE_THREAD_ID?[]:['T3CODE_THREAD_ID'])])delete base[name];return base;};
  const run=(file,args,{cwd=work,as={},input=''}={})=>new Promise(done=>{const child=spawn(file,args,{cwd,env:env({CLAUDE_CODE_SESSION_ID:randomUUID(),...as}),stdio:['pipe','pipe','pipe']});
    let out='',err='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>err+=b);child.on('close',code=>done({code,out,err}));child.stdin.on('error',()=>{});child.stdin.end(input);});
  // Another session than the one that asked reads one of them, over the same call as `dalan get`.
  const got=await a.admin('GET',`/get?id=${ids.read}&consumer=another-session`,undefined,'a'.repeat(64));assert.equal(got.value?.report?.result,'word',JSON.stringify(got));
  assert.equal(db.prepare('SELECT owner_read_at FROM assignments WHERE request_id=?').get(ids.read).owner_read_at,null,'the old column says nothing about a finished job');
  const notice=async options=>JSON.parse((await run(path.join(bin,'dalan'),['inbox','--notice','--json'],options)).out).notice;

  assert.equal(await notice({cwd:bare}),null);
  assert.equal(await notice({as:{T3CODE_THREAD_ID:'thread:delegated-task:fixture'}}),null,'a helper thread does not use up the line');
  spawnSync('git',['-C',bare,'remote','add','origin','https://github.com/fixture/nothing']);
  assert.equal(await notice({cwd:bare}),null);assert.equal(fs.existsSync(path.dirname(a.dbFile)+'/repository-notices'),false,'nothing shown: the turn is still there');
  // The hook of the Claude Code plugin, as Claude Code runs it.
  const hook=await run(process.execPath,[path.join(repo,'integrations/harnesses/claude/session-start-inbox.mjs')],{input:JSON.stringify({session_id:randomUUID(),cwd:work,source:'startup'})});
  const said=JSON.parse(hook.out);
  assert.match(said.systemMessage,/^Dalan: 2 finished results for fixture\/work, sent in the last week, were never read\. List them: dalan inbox --repository fixture\/work\./);
  assert.match(said.hookSpecificOutput.additionalContext,/do not start work on them unasked/);
  assert.equal(await notice(),null,'once a day for a repository');
  const listed=await run(path.join(bin,'dalan'),['inbox','--repository','fixture/work','--json']);
  assert.deepEqual(JSON.parse(listed.out).items.map(item=>item.request_id),[ids.one,ids.two],listed.err);
  const text=await run(path.join(bin,'dalan'),['inbox','--repository','fixture/work']);assert.match(text.out,/^2 finished results for fixture\/work/);assert.match(text.out,new RegExp(ids.two));
  assert.notEqual((await run(path.join(bin,'dalan'),['inbox','--repository','not a name'])).code,0);
  assert.equal(db.prepare('SELECT count(*) n FROM assignments WHERE owner_read_at IS NOT NULL').get().n,readBefore,'nothing is marked read');

  // The next day; two sessions at the same moment: one line.
  const turns=path.join(a.home,'turns');assert.equal(takeDailyTurn(turns,'a/b',Date.now()),true);assert.equal(takeDailyTurn(turns,'A/B',Date.now()),false);assert.equal(takeDailyTurn(turns,'a/b',Date.now()+DAY),true);assert.equal(fs.readdirSync(turns).length,1,'yesterday\'s mark is gone');
  const marks=path.dirname(a.dbFile)+'/repository-notices';for(const name of fs.readdirSync(marks))fs.unlinkSync(path.join(marks,name));
  assert.equal((await Promise.all([notice(),notice(),notice()])).filter(Boolean).length,1);
  for(const name of fs.readdirSync(marks))fs.unlinkSync(path.join(marks,name));
  db.close();await a.killServer();
  assert.equal(await notice(),null,'no bridge: a session starts as always');
  console.log('PASS one line a day tells the next session in a repository about results nobody read');
} finally {await a.close();}
