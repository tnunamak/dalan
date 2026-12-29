import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { recoverService, snapshotMarker } from '../src/service-update.mjs';
import { checkUpdateFence } from '../src/update-fence.mjs';
import { updateWindowOpen } from '../src/service-update-gate.mjs';
import { acquireUpdateLock } from '../src/service-update-lock.mjs';
import { serviceMain } from '../src/service.mjs';

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-prestart-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test('a failed automatic pre-start recovery leaves a held journal and does not run again', async t => {
  const home = fixture(t), journal = path.join(home, 'update-transaction.json');
  const malformed = JSON.stringify({ phase: 'prepared', home });
  fs.writeFileSync(journal, malformed, { mode: 0o600 });
  const seen = [];
  assert.equal((await serviceMain(['recover', '--home', home, '--quiet'], { err: text => seen.push(text) })).outcome, 'held');
  assert.match(seen[0], /recovery is held/);
  const marker = path.join(home, 'update-backup', 'recovery-attempt');
  const observed = fs.readFileSync(marker, 'utf8'), mtime = fs.statSync(marker).mtimeMs;
  assert.equal(recoverService({ home, automatic: true }).outcome, 'held');
  assert.equal(fs.readFileSync(marker, 'utf8'), observed);
  assert.equal(fs.statSync(marker).mtimeMs, mtime);
  assert.equal(fs.readFileSync(journal, 'utf8'), malformed);
  assert.equal(updateWindowOpen(home, { onAbandoned: () => assert.fail('must not restart again') }), true);
  assert.throws(() => recoverService({ home }), /invalid interrupted update transaction/);
});

test('a verified cleanup can resume after the fallback is partly or entirely gone', t => {
  for (const phase of ['committed', 'switched']) {
    for (const residue of ['partial-snapshot', 'journal-only']) {
      const home=fixture(t), snapshot=path.join(home,'update-backup','snapshot');
      const journal=path.join(home,'update-transaction.json');
      const selected=path.join(home,phase==='committed'?'new':'old');
      fs.mkdirSync(selected);
      fs.symlinkSync(selected,path.join(home,'current'));
      if(residue==='partial-snapshot') {
        fs.mkdirSync(snapshot,{recursive:true,mode:0o700});
        fs.writeFileSync(path.join(snapshot,'partly-removed'),'fixture');
      }
      fs.writeFileSync(journal,JSON.stringify({home,phase,snapshot,cleanup_confirmed:true,backup_migration:null,
        oldReceipt:{home,schema_version:1,unit:'fixture',platform:'darwin'},unitFile:null,
        oldRepo:path.join(home,'old'),oldVersion:'fixture-old',oldCatalogs:{}}),{mode:0o600});
      assert.equal(recoverService({home,automatic:true}).outcome,'recovered');
      assert.equal(fs.existsSync(journal),false);
      assert.equal(fs.existsSync(snapshot),false);
      assert.equal(fs.realpathSync(path.join(home,'current')),selected);
    }
  }
  const unrelated=fixture(t), snapshot=path.join(unrelated,'update-backup','snapshot');
  fs.mkdirSync(snapshot,{recursive:true,mode:0o700});
  assert.equal(recoverService({home:unrelated,automatic:true}).outcome,'held');
  assert.equal(fs.existsSync(snapshot),true);
});

for (const phase of ['committed','switched']) for (const interruption of ['decision','fallback','journal']) {
  test(`pre-start resumes ${phase} cleanup interrupted after ${interruption}`,async t=>{
    const home=fixture(t), backup=path.join(home,'update-backup'), snapshot=path.join(backup,'snapshot');
    const journal=path.join(home,'update-transaction.json'), current=path.join(home,'current');
    const oldRepo=path.join(home,'old'), newRepo=path.join(home,'new'), witness=path.join(home,'witness');
    for(const dir of [oldRepo,newRepo,snapshot])fs.mkdirSync(dir,{recursive:true,mode:0o700});
    for(const [dir,version] of [[oldRepo,'1.0.0'],[newRepo,'1.0.1']])
      fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({version}),{mode:0o600});
    fs.symlinkSync(newRepo,current);
    fs.writeFileSync(path.join(snapshot,'.snapshot-complete.json'),JSON.stringify(snapshotMarker(snapshot,{'.local':false,'.config':false})));
    fs.writeFileSync(journal,JSON.stringify({home,phase,snapshot,oldRepo,oldVersion:'1.0.0',unitFile:null,
      fence_release:'1.0.1',
      oldReceipt:{home,schema_version:1,unit:'fixture',platform:'darwin'},oldCatalogs:{}}),{mode:0o600});
    let reached=false,unlinked=false;
    const rm=fs.rmSync, sync=fs.fsyncSync, saveWitness=process.env.DALAN_WITNESS_DIR;
    process.env.DALAN_WITNESS_DIR=witness;
    try {
      fs.rmSync=(target,options)=>{
        if(target===backup&&interruption==='decision') {
          reached=true;
          assert.equal(JSON.parse(fs.readFileSync(journal,'utf8')).cleanup_confirmed,true);
          throw new Error('fixture stop immediately after decision');
        }
        if(target===journal&&interruption==='fallback') {
          reached=true;
          assert.equal(fs.existsSync(backup),false);
          throw new Error('fixture stop immediately after fallback removal');
        }
        const result=rm(target,options);
        if(target===journal) unlinked=true;
        return result;
      };
      fs.fsyncSync=fd=>{
        if(unlinked&&interruption==='journal') {
          reached=true;
          throw new Error('fixture stop immediately after journal removal');
        }
        return sync(fd);
      };
      if (phase === 'committed' && interruption === 'decision') {
        const warnings=[];
        const first=await serviceMain(['recover','--home',home,'--quiet'],{err:message=>warnings.push(message)});
        assert.equal(first.outcome,'recovered');
        assert.match(first.cleanup_warning,/fallback cleanup.*later start/i);
        assert.deepEqual(warnings,[first.cleanup_warning]);
        assert.equal(fs.existsSync(backup),true);
        assert.equal(JSON.parse(fs.readFileSync(journal,'utf8')).cleanup_confirmed,true);
        checkUpdateFence({home,version:'1.0.1'});
        assert.throws(()=>checkUpdateFence({home,version:'1.0.0'}),/update_fence_mismatch/);
      } else {
        assert.throws(()=>recoverService({home}),/fixture stop immediately after/);
      }
    } finally {
      fs.rmSync=rm;
      fs.fsyncSync=sync;
      if(saveWitness===undefined) delete process.env.DALAN_WITNESS_DIR;
      else process.env.DALAN_WITNESS_DIR=saveWitness;
    }
    assert.equal(reached,true);
    const resumed=await serviceMain(['recover','--home',home,'--quiet'],{err:()=>{}});
    assert.equal(resumed.outcome,interruption==='journal'?'nothing_pending':'recovered');
    assert.equal(fs.existsSync(journal),false);
    assert.equal(fs.existsSync(backup),false);
    const version=JSON.parse(fs.readFileSync(path.join(current,'package.json'),'utf8')).version;
    assert.equal(version,phase==='committed'?'1.0.1':'1.0.0');
    checkUpdateFence({home,version});
  });
}

for (const phase of ['committed','switched','prepared']) test(`authoritative ${phase} cleanup is handed to managed pre-start`,t=>{
  const home=fixture(t),snapshot=path.join(home,'update-backup','snapshot'),journal=path.join(home,'update-transaction.json');
  fs.writeFileSync(journal,JSON.stringify({home,phase,snapshot,oldRepo:path.join(home,'old'),oldVersion:'1.0.0',
    oldReceipt:{home,schema_version:1,unit:'fixture',platform:'darwin'},oldCatalogs:{},unitFile:null,cleanup_confirmed:true}),{mode:0o600});
  const handoffs=[];
  updateWindowOpen(home,{now:()=>10000,onAbandoned:(dir,value)=>handoffs.push([dir,value])});
  updateWindowOpen(home,{now:()=>20000,onAbandoned:(dir,value)=>handoffs.push([dir,value])});
  assert.deepEqual(handoffs,[[home,phase]]);
  assert.equal(recoverService({home,automatic:true}).outcome,'recovered');
  assert.equal(fs.existsSync(journal),false);
});


for (const phase of ['committed','switched','prepared']) {
  test(`managed ${phase} recovery starts with its confirmed decision when fallback removal must retry`, async t=>{
    const home=fixture(t), backup=path.join(home,'update-backup'), snapshot=path.join(backup,'snapshot');
    const journal=path.join(home,'update-transaction.json'), current=path.join(home,'current');
    const oldRepo=path.join(home,'old'), newRepo=path.join(home,'new');
    const selected=phase==='committed'?newRepo:oldRepo, version=phase==='committed'?'1.0.1':'1.0.0';
    fs.mkdirSync(selected);
    fs.symlinkSync(selected,current);
    fs.mkdirSync(snapshot,{recursive:true,mode:0o700});
    fs.writeFileSync(path.join(snapshot,'leftover'),'fixture');
    const confirmed=JSON.stringify({home,phase,snapshot,oldRepo,oldVersion:'1.0.0',unitFile:null,
      fence_release:version,cleanup_confirmed:true,oldReceipt:{home,schema_version:1,unit:'fixture',platform:'darwin'},oldCatalogs:{}});
    fs.writeFileSync(journal,confirmed,{mode:0o600});
    const rm=fs.rmSync, warnings=[];
    let attempts=0;
    try {
      fs.rmSync=(target,options)=>{
        if(target===backup) { attempts++; throw new Error('fixture fallback failure'); }
        return rm(target,options);
      };
      const first=await serviceMain(['recover','--home',home,'--quiet'],{err:message=>warnings.push(message)});
      assert.equal(attempts,1);
      assert.equal(first.outcome,'recovered');
      assert.match(first.cleanup_warning,/fallback cleanup.*later start/i);
      assert.deepEqual(warnings,[first.cleanup_warning]);
      assert.equal(fs.readFileSync(journal,'utf8'),confirmed);
      assert.equal(fs.existsSync(path.join(snapshot,'leftover')),true);
      assert.equal(fs.realpathSync(current),selected);
      checkUpdateFence({home,version});
      assert.throws(()=>checkUpdateFence({home,version:version==='1.0.0'?'1.0.1':'1.0.0'}),/update_fence_mismatch/);
    } finally { fs.rmSync=rm; }
    const next=await serviceMain(['recover','--home',home,'--quiet'],{err:message=>warnings.push(message)});
    assert.equal(next.outcome,'recovered');
    assert.equal(next.cleanup_warning,undefined);
    assert.equal(warnings.length,1);
    assert.equal(fs.existsSync(journal),false);
    assert.equal(fs.existsSync(backup),false);
    assert.equal(fs.realpathSync(current),selected);
  });
}

test('managed recovery still holds an unconfirmed switched snapshot that cannot be verified', async t=>{
  const home=fixture(t), backup=path.join(home,'update-backup'), snapshot=path.join(backup,'snapshot');
  const journal=path.join(home,'update-transaction.json'), current=path.join(home,'current');
  const oldRepo=path.join(home,'old'), newRepo=path.join(home,'new');
  fs.mkdirSync(newRepo);
  fs.symlinkSync(newRepo,current);
  fs.mkdirSync(snapshot,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(snapshot,'leftover'),'fixture');
  const unconfirmed=JSON.stringify({home,phase:'switched',snapshot,oldRepo,oldVersion:'1.0.0',unitFile:null,
    fence_release:'1.0.1',oldReceipt:{home,schema_version:1,unit:'fixture',platform:'darwin'},oldCatalogs:{}});
  fs.writeFileSync(journal,unconfirmed,{mode:0o600});
  const warnings=[];
  const result=await serviceMain(['recover','--home',home,'--quiet'],{err:message=>warnings.push(message)});
  assert.equal(result.outcome,'held');
  assert.equal(result.cleanup_warning,undefined);
  assert.match(warnings[0],/recovery is held/i);
  assert.equal(fs.readFileSync(journal,'utf8'),unconfirmed);
  assert.equal(fs.existsSync(path.join(snapshot,'leftover')),true);
  assert.equal(fs.realpathSync(current),newRepo);
});

test('recovery cleans only recognizable private saved-read scratch under the update lock', t => {
  const home = fixture(t), backup = path.join(home, 'update-backup');
  fs.mkdirSync(backup, { mode: 0o700 });
  const scratch = fs.mkdtempSync(path.join(backup, 'saved-read-'));
  const kept = fs.mkdtempSync(path.join(backup, 'saved-read-'));
  fs.writeFileSync(path.join(kept, 'unrecognized'), 'leave this alone');
  for (const name of ['bridge.db', 'bridge.db-wal', 'bridge.db-shm']) fs.writeFileSync(path.join(scratch, name), 'fixture');
  assert.equal(recoverService({ home }).outcome, 'nothing_pending');
  assert.equal(fs.existsSync(scratch), false);
  assert.equal(fs.readFileSync(path.join(kept, 'unrecognized'), 'utf8'), 'leave this alone');
});

test('a managed start removes abandoned trial copies and keys only with the lock and never follows links', t => {
  const home = fixture(t), backup = path.join(home,'update-backup');
  const trial = path.join(backup,'rehearsal-0123456789ab'), other = path.join(home,'other');
  const key = path.join(trial,'bridge.db.secrets/storage.key');
  fs.mkdirSync(path.dirname(key),{recursive:true,mode:0o700});
  fs.writeFileSync(key,'private');
  fs.writeFileSync(path.join(trial,'bridge.db'),'copy');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other,'keep'),'original');
  fs.symlinkSync(other,path.join(trial,'linked-inside'));
  const link = path.join(backup,'rehearsal-abcdef012345');
  fs.symlinkSync(other,link);
  for (const name of ['rehearsal-a','rehearsal-abcdef0123456','notes']) fs.mkdirSync(path.join(backup,name));
  const start = () => recoverService({home,automatic:true});
  const release = acquireUpdateLock(home);
  try {
    assert.equal(start().outcome,'update_running');
    assert.ok(fs.existsSync(key));
  } finally { release(); }
  assert.equal(start().outcome,'nothing_pending');
  assert.equal(fs.existsSync(trial),false);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(other,'keep'),'utf8'),'original');
  assert.equal(fs.readdirSync(backup).length,4);
  fs.renameSync(backup,backup+'.kept');
  fs.mkdirSync(path.join(other,'rehearsal-000000000000'));
  fs.symlinkSync(other,backup);
  assert.equal(start().outcome,'held');
  assert.ok(fs.existsSync(path.join(other,'rehearsal-000000000000')));
});
