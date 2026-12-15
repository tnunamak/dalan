#!/usr/bin/env node
import './require-host-checks.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-bridge-npm-question-'));
process.env.DOT_BRIDGE_WORKSPACE_ROOT=path.join(home,'work');
const { Store }=await import('../src/store.mjs');
const { Workspace }=await import('../src/workspace.mjs');
const store=new Store(path.join(home,'db.sqlite'));
try {
  const requestId='req_npm_question_fixture',ownerThread='fake-owner-thread';
  store.submit({schema_version:1,request_id:requestId,brief:'fixture',inputs:[],expected_output:'tests',execution_scope:'implementation'},ownerThread,'fake-environment','fake-owner');
  const claimId=store.claim(requestId,'fake-worker','fake-subject').claim_id;
  const forwarded=[
    'QUESTION: first line',
    'Progress recorded.\nQUESTION: later line',
    'Progress recorded.\n  blocked: later indented line',
    'Progress recorded.\r\nQuestion: CRLF line'
  ];
  for(const note of forwarded) {
    assert.equal(store.progress(requestId,claimId,note,'fake-subject').blocker_forwarded,true);
    store.progress(requestId,claimId,note,'fake-subject');
  }
  for(const note of ['Normal progress','The prose mentions QUESTION: inline','Progress\nThe prose mentions BLOCKED: inline']) {
    assert.equal(store.progress(requestId,claimId,note,'fake-subject').blocker_forwarded,false);
  }
  assert.equal(store.progress(requestId,claimId,'Explicit flag','fake-subject',true).blocker_forwarded,true);
  const notifications=store.db.prepare("SELECT request_id,body FROM notifications WHERE kind='blocker' ORDER BY rowid").all();
  assert.equal(notifications.length,forwarded.length+1,'one queued notification per distinct blocker');
  assert.deepEqual(notifications.map(row=>JSON.parse(row.body).note),[...forwarded,'Explicit flag']);
  assert.ok(notifications.every(row=>row.request_id===requestId));
  assert.equal(store.get(requestId).thread_id,ownerThread);
  console.log('PASS anchored multiline blocker/question forwarding and deduplication (fake owner; no provider turn)');

  // The sandbox writes its own npm and npx shims into /budget/bin (src/host-budget-storage.py) and runs the bridge's Node.js at
  // /runtime. Run both through the real host-budget sandbox, without and with network, and check they start.
  const ws=new Workspace(store),dir=path.join(home,'fixture');
  fs.mkdirSync(dir);
  const budget={cpu_ms:60000,wall_ms:60000,memory_bytes:1024**3,processes:64,disk_write_bytes:64*1024**2,output_bytes:65536};
  for(const network of [false,true]) for(const tool of ['npm','npx']) {
    const result=await ws.runConfined(requestId,dir,[tool,'--version'],{network,timeout_ms:60000,output_bytes:65536,host_budget:budget});
    const out=Buffer.from(result.bytes??'').toString();
    assert.equal(result.exit?.code,0,`${tool} --version (network ${network}) did not exit 0: ${JSON.stringify(result.exit)} ${out.slice(-400)}`);
    assert.match(out,/\b\d+\.\d+\.\d+\b/,`${tool} --version printed no version`);
  }
  console.log('PASS npm and npx start through the sandbox shims in both network modes (real host-budget sandbox)');
} finally {
  store.db.close();
  fs.rmSync(home,{recursive:true,force:true});
}
