import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {startCommand,whatIsLeft} from './worker-command.mjs';

test.beforeEach(t=>t.mock.method(process,'kill',(_pid,signal)=>{assert.equal(signal,0);throw Object.assign(new Error(),{code:'ESRCH'});}));
const record={pid:123456,start:'1',marker:'00000000-0000-4000-8000-000000000001',cgroup:'0::/runner.service\n'};
const look={platform:'linux',inspect:()=>({state:'absent'})};
for(const own of [true,false])test('a hidden command in a sibling scope holds the job without becoming a signal target, own='+own,()=>{
  const row={pid:234567,group:234567,session:record.pid,mark:'hidden',cgroup:'0::/elsewhere.scope\n'};
  const left=whatIsLeft(record,{...look,own,list:()=>[row]});
  assert.equal(left.state,'unknown');
  assert.deepEqual(left.pids,[row.pid]);
  assert.equal(whatIsLeft(record,{...look,own,list:()=>[]}).state,'ended');
});
test('the private group must be empty even if the command started a new session and lost its mark',()=>{
  const start={...record,privateGroup:'00000000-0000-4000-8000-000000000002'};
  for(const [contents,state] of [['populated 1\nfrozen 0\n','unknown'],['frozen 0\n','unknown'],['populated 0\n','ended']]) {
    const left=whatIsLeft(start,{...look,list:()=>[],groupEvents:()=>contents});
    assert.equal(left.state,state);
    if(state==='unknown')assert.deepEqual(left.pids,[]);
  }
});

test('a same-user program that left the group and the session cannot prove the job ended',()=>{
  const row={pid:234567,group:234567,session:234567,mark:'hidden',cgroup:'0::/sibling.scope\n',uid:process.getuid(),start:2};
  for(const own of [true,false]) {
    const left=whatIsLeft(record,{...look,own,list:()=>[row]});
    assert.equal(left.state,'unknown');
    assert.deepEqual(left.pids,[row.pid]);
    for(const other of [{...row,start:0},{...row,uid:row.uid+1}])
      assert.equal(whatIsLeft(record,{...look,own,list:()=>[other]}).state,'ended');
  }
});

test('a delegated launch joins its own group before exec, with the arguments intact', {skip:process.platform!=='linux'},t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'worker-group-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const read=fs.readFileSync;
  let group;
  t.mock.method(fs,'readFileSync',(file,...args)=>file==='/proc/self/cgroup'?record.cgroup:read(file,...args));
  let allowed=true;
  t.mock.method(fs,'mkdirSync',dir=>{group=dir;if(!allowed)throw new Error('no delegation');});
  const argv=['/usr/bin/printf','%s','a word $1; "unchanged"'];
  for(allowed of [true,false]) {
    let saved;
    const launch=(program,args,options)=>{
      assert.equal(options.detached,true);
      if(!allowed)assert.deepEqual([program,...args],argv);
      else {
        assert.ok(saved.privateGroup);
        assert.ok(!group.includes(record.marker),'a public group name must not disclose the mark used to identify signal targets');
        assert.equal(group,'/sys/fs/cgroup/runner.service/dalan-worker-'+saved.privateGroup);
        assert.ok(args.includes(group));
        const run=spawnSync(program,args.map(arg=>arg===group?root:arg),{encoding:'utf8'});
        assert.equal(run.status,0,run.stderr);
        assert.equal(run.stdout,argv[2]);
        assert.equal(read(path.join(root,'cgroup.procs'),'utf8').trim(),String(run.pid));
      }
      return {};
    };
    startCommand(argv,{marker:record.marker,note:value=>{saved={...value};},launch});
    assert.equal(!!saved.privateGroup,allowed);
  }
});
