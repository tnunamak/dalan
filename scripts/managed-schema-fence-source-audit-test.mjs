import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { reopenRestartConnections } from '../src/managed-schema-fence.mjs';

test('all SQLite writable reopens are confined to the guarded restart helper',()=>{
  const root=path.resolve(import.meta.dirname,'../src');
  const findings=[];
  function scan(dir){
    for(const entry of fs.readdirSync(path.join(root,dir),{withFileTypes:true})){
      const file=path.join(dir,entry.name);
      if(entry.isDirectory())scan(file);
      if(!entry.isFile()||!file.endsWith('.mjs')||file.endsWith('.test.mjs'))continue;
      for(const [n,line] of fs.readFileSync(path.join(root,file),'utf8').split('\n').entries()){
        const tags=[];
        if(/query_only\s*=\s*(?:OFF|0|FALSE|NO)\b/i.test(line))tags.push('write-reopen');
        if(/restartPhase\s*=(?!=)|schemaHoldLatched\s*=(?!=)|schemaWriteConnections\.(?:clear|delete)\(/.test(line))tags.push('phase/latch');
        if((file==='server.mjs'||file==='as.mjs'||file==='as-store.mjs'||file==='db-backup.mjs'||file==='service-update.mjs')&&
          /new (?:Store|DatabaseSync)\(|\bas\s*=\s*createAs\(|\bcreateAsStore\(|\bopenExistingBridgeDatabase\(|\bwithBridgeDatabaseNamespace\(/.test(line))tags.push('connection/context');
        if(tags.length)findings.push({file,line:n+1,tags});
      }
    }
  }
  scan('');
  console.log(JSON.stringify(findings));
  const reopens=findings.filter(r=>r.tags.includes('write-reopen'));
  assert.deepEqual(reopens.map(r=>r.file),['managed-schema-fence.mjs']);
});

test('restart reopen helper never opens either connection while the schema hold is latched',()=>{
  const actions=[];
  const connection={exec:sql=>actions.push(sql)};
  assert.throws(()=>reopenRestartConnections([connection,connection],()=>true),{code:'update_in_progress'});
  assert.deepEqual(actions,[]);
});
test('a hold observed between the two writable connections stops the reopen and restores query-only',()=>{
  let published=false, latched=false;
  const dbs=Array.from({length:2},(_,i)=>({
    readOnly:true, off:0,
    exec(sql){
      if(sql.endsWith('OFF')){this.off++;this.readOnly=false;if(i===0)published=true;}
      else this.readOnly=true;
    },
  }));
  const held=()=>{
    if(!latched&&published){latched=true;for(const db of dbs)db.exec('PRAGMA query_only=ON');}
    return latched;
  };
  assert.throws(()=>reopenRestartConnections(dbs,held),{code:'update_in_progress'});
  assert.deepEqual(dbs.map(db=>[db.readOnly,db.off]),[[true,1],[true,0]]);
});
