import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as rehearsal from '../src/service-update-rehearsal.mjs';
import { serviceMain } from '../src/service.mjs';

function fixture(t, body) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-rehearsal-timeout-'));
  t.after(() => fs.rmSync(home,{force:true,recursive:true}));
  const candidate = path.join(home,'candidate'), live = path.join(home,'.local/share/dot-bridge/bridge.db');
  fs.mkdirSync(path.dirname(live),{recursive:true});
  const db = new DatabaseSync(live);
  db.exec('CREATE TABLE fixture(n INTEGER); INSERT INTO fixture VALUES(7);');
  db.close();
  fs.mkdirSync(path.join(candidate,'src'),{recursive:true});
  fs.writeFileSync(path.join(candidate,'src/store.mjs'),'// node stub deliberately does not load a Store\n');
  const node = path.join(home,'fixture-node');
  fs.writeFileSync(node,'#!/bin/sh\n'+body+'\n',{mode:0o700});
  return {home,candidate,node};
}

test('a large copy gets a longer rehearsal and an explicit limit overrides the default',()=>{
  const GiB = 1024 ** 3;
  assert.equal(rehearsal.rehearsalTimeoutMs(0),120_000);
  assert.equal(rehearsal.rehearsalTimeoutMs(2*GiB),360_000);
  assert.equal(rehearsal.rehearsalTimeoutMs(50*GiB),1_800_000);
  assert.equal(rehearsal.rehearsalTimeoutMs(2*GiB,600),600_000);
  assert.equal(rehearsal.rehearsalTimeoutMs(2*GiB,200),200_000);
  assert.throws(()=>rehearsal.rehearsalTimeoutMs(0,Infinity),/whole number/);
});

test('a killed child names the elapsed limit, copy size and retry command, not child source',async t=>{
  const f = fixture(t,'while :; do :; done');
  await assert.rejects(rehearsal.rehearseMigration({...f,timeout:50}),error=>{
    assert.match(error.message,/0\.05 second time limit/);
    assert.match(error.message,/database copy/);
    assert.match(error.message,/\([1-9][0-9]* bytes\)/);
    assert.match(error.message,/dalan service update --retry --rehearsal-timeout-seconds [1-9]/);
    assert.doesNotMatch(error.message,/pathToFileURL|process\.argv|Command failed|integrity_check/);
    return true;
  });
  assert.deepEqual(fs.readdirSync(path.join(f.home,'update-backup')),[]);
});

test('a failing child keeps the first stderr error and an empty stderr never dumps source',async t=>{
  const failed = fixture(t,"printf '%s\\n' 'Error: fixture migration cannot add column' '    at irrelevant frame' 'Error: later detail' >&2; exit 8");
  await assert.rejects(rehearsal.rehearseMigration(failed),error=>{
    assert.match(error.message,/Error: fixture migration cannot add column$/);
    assert.doesNotMatch(error.message,/irrelevant frame|later detail|pathToFileURL/);
    return true;
  });
  const silent = fixture(t,'exit 8');
  await assert.rejects(rehearsal.rehearseMigration(silent),error=>{
    assert.match(error.message,/code 8 without reporting an error/);
    assert.doesNotMatch(error.message,/pathToFileURL|process\.argv|Command failed|integrity_check/);
    return true;
  });
});

test('the updater option is documented and rejects misuse without touching a service',async()=>{
  const out=[];
  await serviceMain(['help'],{out:text=>out.push(text)});
  assert.match(out.join(''),/--rehearsal-timeout-seconds N/);
  await assert.rejects(serviceMain(['status','--rehearsal-timeout-seconds','900']),/only applies/);
  await assert.rejects(serviceMain(['update','--check','--rehearsal-timeout-seconds','900']),/only applies/);
  await assert.rejects(serviceMain(['update','--rehearsal-timeout-seconds','--retry']),/whole number|requires/);
  await assert.rejects(serviceMain(['update','--rehearsal-timeout-seconds','999999']),/from 1 to 3600/);
});

test('the actual updater deadline caps a raised child budget and tells the operator why',async t=>{
  const f=fixture(t,'while :; do :; done');
  await assert.rejects(rehearsal.rehearseMigration({...f,timeoutSeconds:600,remainingMs:()=>40}),
    /0\.04 second time limit.*overall update deadline/);
});

test('the private child script receives the scratch copy and returns the schema verdict',async t=>{
  const f=fixture(t,'exit 99');
  fs.writeFileSync(path.join(f.candidate,'src/store.mjs'),"export class Store { constructor(copy, {upgradeSnapshot}) { if (!copy.includes('rehearsal-') || !upgradeSnapshot.witnessDir.endsWith('/witness')) throw new Error('not a scratch copy'); this.db={prepare:sql=>({get:()=>sql.includes('integrity_check')?{integrity_check:'ok'}:{user_version:3}}),close(){}}; } }\n");
  const result=await rehearsal.rehearseMigration({...f,node:process.execPath});
  assert.equal(result.schema_from,0);
  assert.equal(result.schema_to,3);
  assert.equal(result.ok,true);
});

// Exercise the real kill timer in CI. Stall the first SQLite operation in each
// phase in the child alone, so moving a scan back to the parent breaks the test.
for (const [phase, expected] of [['copy', /copying/], ['before', /before opening/], ['open', /opening the copy/], ['after', /after opening/]]) {
  test(`the same timer stops SQLite work during ${phase}`, async t => {
    const f = fixture(t, 'exec "' + process.execPath + '" --import "$(dirname "$0")/stall.mjs" "$@"');
    fs.writeFileSync(path.join(f.candidate,'src/store.mjs'), "import { DatabaseSync } from 'node:sqlite'; export class Store { constructor(file) { this.db = new DatabaseSync(file); } }");
    fs.writeFileSync(path.join(f.home,'stall.mjs'), `
      import fs from 'node:fs';
      import { DatabaseSync } from 'node:sqlite';
      const write = fs.writeSync, prepare = DatabaseSync.prototype.prepare;
      let stage;
      fs.writeSync = function(fd,data,...args) {
        if (fd === 2 && String(data).startsWith('trial-step ')) stage = data.trim().split(' ')[1];
        return write(fd,data,...args);
      };
      DatabaseSync.prototype.prepare = function(sql,...args) {
        if (stage === '${phase}') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10000);
        return prepare.call(this,sql,...args);
      };
    `);
    await assert.rejects(rehearsal.rehearseMigration({...f,timeout:1500}), error => {
      assert.equal(error.updateOutcome,'update_deadline_reached');
      assert.match(error.message,expected);
      return true;
    });
    assert.deepEqual(fs.readdirSync(path.join(f.home,'update-backup')),[]);
  });
}
