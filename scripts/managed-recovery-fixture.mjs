import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Store, SUPPORTED_SCHEMA_VERSION } from '../src/store.mjs';
import { AsStore } from '../src/as-store.mjs';
import { acquireUpdateLock } from '../src/service-update-lock.mjs';
import { writeManagedSchemaHoldUnderLock } from '../src/managed-schema-fence.mjs';
export const identifier='a'.repeat(32),oldGeneration='b'.repeat(64),candidate='c'.repeat(64);
export const rid='d'.repeat(32);
export const privateDir=p=>fs.mkdirSync(p,{mode:0o700});
export const privateFile=(p,bytes)=>fs.writeFileSync(p,bytes,{mode:0o600,flag:'wx'});
const sql=(file,cmd)=>{
  privateFile(file,'');
  const db=new DatabaseSync(file);
  db.exec(cmd);
  return db;
};
export const hash=b=>createHash('sha256').update(b).digest('hex');

export function fixture(t,{body=Buffer.from('retained fixture body'),fenced=true,candidateDigest=candidate}={}){
  const base=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'dalan-recovery-set-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  // Dalan's check workspace is private tmpfs. Substitute only the filesystem
  // type observation for this fixture; keep actual byte/inode counters and I/O.
  const statfs=fs.statfsSync;
  t.mock.method(fs,'statfsSync',(file,options)=>{
    const v=statfs(file,options);
    if(!options?.bigint&&(file===base||file.startsWith(base+path.sep)))return {...v,type:0xef53};
    return v;
  });
  const dirs=Object.fromEntries(['home','source','custody','restoreParent','independent','inspectionParent'].map(n=>[n,path.join(base,n)]));
  for(const d of Object.values(dirs))privateDir(d);
  const {home,source,independent}=dirs;
  for(const d of ['data','config','state','artifacts','data/receipts','data/artifact-index','data/bridge.db.secrets'])privateDir(path.join(source,d));
  const ownerKeyFile=path.join(independent,'key');
  privateFile(ownerKeyFile,randomBytes(32));
  privateFile(path.join(source,'data/bridge.db.secrets/storage.key'),randomBytes(32));
  const configs={
    'operator.key':randomBytes(32).toString('hex'), 'as.json':'{"version":1,"public_url":"http://127.0.0.1:8787","callbacks":[]}',
    'as-jwks.json':JSON.stringify({signing_kid:'fixture-v1',retired:{},keys:[{...generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey.export({format:'jwk'}),kid:'fixture-v1',use:'sig',alg:'ES256'}]}),
    'as-cookie-keys.json':JSON.stringify({keys:[{key:randomBytes(32).toString('base64url')}]}),
    'as-storage.key':randomBytes(32),env:'LANG=C.UTF-8\nTZ=UTC\n',
  };
  for(const [name,data] of Object.entries(configs))privateFile(path.join(source,'config',name),data);
  privateFile(path.join(source,'data/receipts','receipt.json'),'{"result":"owned fixture"}');
  privateFile(path.join(source,'data/artifact-index','artifact.json'),'{"association":"art_fixtureone"}');
  const artifact=path.join(source,'artifacts','art_fixtureone');
  privateFile(artifact,body);
  const storeFile=path.join(source,'data','bridge.db');
  privateFile(storeFile,''); // fixture provisioning, not opening an absent canonical Store
  const store=new Store(storeFile,{now:()=>1734000000000});
  const db=store.db;
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,SUPPORTED_SCHEMA_VERSION);
  db.exec('PRAGMA wal_autocheckpoint=0');
  store.submit({schema_version:1,request_id:'historical-wal',brief:'inert recovery fixture',inputs:[],expected_output:'result',execution_scope:'read-only'},
    {mode:'none'},null,'owner');
  db.prepare('UPDATE assignments SET payload=? WHERE request_id=?').run('x'.repeat(2*1024*1024),'historical-wal');
  db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES('art_fixtureone','historical-wal','fixture-claim','text',?,?,?,1,?)")
    .run(artifact,body.length,hash(body),'2026-01-01T00:00:00Z');
  db.exec("DROP TRIGGER status_assignment_count_insert; DROP TRIGGER status_assignment_count_delete; DROP TRIGGER status_assignment_count_update; DROP TABLE status_assignment_counts; PRAGMA user_version=90");
  t.after(()=>db.close());
  const as=new AsStore(path.join(source,'config','as.sqlite'),{now:()=>1734000000000});
  as.upsert('Grant','fixture-grant',{fixture:'issuer-v1'},3600);
  as.db.close();
  sql(path.join(source,'data','delivery-acks.db'),"CREATE TABLE acknowledgments(event_id TEXT,binding_sha256 TEXT,body_sha256 TEXT,acknowledged_at TEXT); INSERT INTO acknowledgments VALUES('fixture-positive-ack','binding','body','time');").close();
  sql(path.join(source,'data','notify-sent.db'),"CREATE TABLE sent(key_sha256 TEXT,result_json TEXT,state TEXT,sent_at INTEGER); INSERT INTO sent VALUES('notice','{}','delivered',1);").close();
  const journal=Buffer.from('{"fixture":"worker audit"}\n');
  privateFile(path.join(source,'config','workers-audit.jsonl'),journal);
  const checkpoint=sql(path.join(source,'config','workers-audit-checkpoint.sqlite'),"CREATE TABLE checkpoint(id INTEGER,size INTEGER,sha256 TEXT,last_event_id TEXT);");
  checkpoint.prepare('INSERT INTO checkpoint VALUES(1,?,?,?)').run(journal.length,hash(journal),'fixture-audit');checkpoint.close();
  privateFile(path.join(source,'state','requests.jsonl'),'{"fixture":"request"}\n');
  const lock=fenced?acquireUpdateLock(home):null;if(lock)t.after(lock);
  let sequence=0;
  const advance=phase=>writeManagedSchemaHoldUnderLock(home,{V:1,id:identifier,oldGeneration,candidate:candidateDigest,sequence:++sequence,phase},lock);
  if(fenced)for(const phase of ['freeze-requested','draining','frozen','capture'])advance(phase);
  return {opts:{...dirs,ownerKeyFile,lock},advance,db,artifact,base};
}
