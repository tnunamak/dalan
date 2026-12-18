import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquirePrivateLock } from '../src/service-update-lock.mjs';

const cli=fileURLToPath(new URL('../bin/dalan.mjs',import.meta.url));
const server=fileURLToPath(new URL('../src/server.mjs',import.meta.url));
const guard=new URL('./lib/sqlite-open-guard.mjs',import.meta.url).href;
function fixture(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'r091-w6-live-home-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const config=path.join(home,'.config/dot-bridge'), data=path.join(home,'.local/share/dot-bridge');
  for (const dir of [config,data]) fs.mkdirSync(dir,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({workers:{fixture:{repos:[],connections:[{issuer:'https://issuer.invalid',subject:'fixture',client_id:'fixture'}]}}}),{mode:0o600});
  const db=path.join(data,'bridge.db'), opened=path.join(home,'store-open-attempt');
  const bytes=Buffer.from('inert Store sentinel\n');
  fs.writeFileSync(db,bytes,{mode:0o600});
  const env={HOME:home,DALAN_HOME:home,DALAN_CONSUMER:'owner-digest',DALAN_BIND_HOST:'127.0.0.1',
    DALAN_DEV_ALLOW_UNAUTHENTICATED:'1',DALAN_PORT:'0',DALAN_MIN_FREE_BYTES:'1',NODE_ENV:'test',
    FIXTURE_STORE:db,FIXTURE_OPENED:opened};
  const preload='data:text/javascript,'+encodeURIComponent(
    "import fs from 'node:fs'; import net from 'node:net';\n"+
    "import { guardSqliteOpens } from "+JSON.stringify(guard)+";\n"+
    "net.Server.prototype.listen=function(){throw Error('fixture forbids all listeners');};\n"+
    "guardSqliteOpens(file=>{if(String(file)===process.env.FIXTURE_STORE){"+
    "fs.writeFileSync(process.env.FIXTURE_OPENED,'attempted');throw Error('fixture forbids Store open');}});");
  const run=(file,...args)=>spawnSync(process.execPath,['--import',preload,file,...args],{env,encoding:'utf8',timeout:10000});
  return {run,data,db,bytes,opened};
}

test('DoctorWritesStore: production doctor leaves the disposable Store untouched and never opens it', t=>{
  const f=fixture(t);
  const result=f.run(cli,'doctor','--json');
  assert.ifError(result.error);
  assert.equal(fs.existsSync(f.opened),false,'even a failed open must be caught');
  assert.deepEqual(fs.readFileSync(f.db),f.bytes);
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).snapshot_schema_version,null);
});

test('ServeSharedHomeTwice: production serve guard refuses a second process before any Store access',t=>{
  const f=fixture(t);
  const release=acquirePrivateLock(path.join(f.data,'home-owner.sqlite'),'fixture lock contention');
  let result;
  try { result=f.run(server); } finally { release(); }
  assert.ifError(result.error);
  assert.equal(fs.existsSync(f.opened),false,'the second process does not reach the Store');
  assert.deepEqual(fs.readFileSync(f.db),f.bytes);
  assert.equal(result.status,1,result.stderr);
  assert.match(result.stderr,/another Dalan service already owns this home/);
  // Positive tripwire control: without a first owner only the fixture prevents Store access.
  // No listener is possible in either child.
  const single=f.run(server);
  assert.ifError(single.error);
  assert.match(single.stderr,/fixture forbids Store open/);
  assert.equal(fs.readFileSync(f.opened,'utf8'),'attempted',single.stderr);
  assert.deepEqual(fs.readFileSync(f.db),f.bytes);
});
