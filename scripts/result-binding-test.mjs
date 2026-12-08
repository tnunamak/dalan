import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {migrateResultBindings,createResultBindings,terminalAuthority} from '../src/result-binding.mjs';
const dir=mkdtempSync(join(tmpdir(),'result-binding-'));let db;
try{
 const file=join(dir,'db');db=new DatabaseSync(file);
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const v=fn();db.exec('COMMIT');return v;}catch(e){db.exec('ROLLBACK');throw e;}};
 tx(()=>migrateResultBindings(db));db.exec("CREATE TABLE native_reports(job TEXT PRIMARY KEY,status TEXT)");
 let live=true;
 const ref={id:'A',size:3,sha256:'a'.repeat(64),origin_claim:'C0',origin_epoch:1};
 let artifact={...ref,job:'J',sealed:true};
 const open=()=>createResultBindings({db,authorize:a=>a.subject==='S'&&a.worker==='W'&&a.claim==='C'&&a.epoch===2&&(a.mode==='receipt'||live),
 readIntent:()=>({source:'git:BASE',policy:'P0'}),readArtifact:()=>artifact,
 readTerminal:job=>({status:db.prepare('SELECT status FROM native_reports WHERE job=?').get(job)?.status??'claimed'})});
 let api=open(),calls=0,published=null;
 const publish=arg=>{calls++;published=arg;db.prepare("INSERT INTO native_reports VALUES(?,'finished')").run(arg.job);return {receipt_id:'R:'+arg.job};};
 const base={job:'J',subject:'S',worker:'W',claim:'C',epoch:2,source:'git:BASE',policy:'P0',outcome:'completed',summary:'done',result:'ok',artifacts:[ref]};
 assert.throws(()=>tx(()=>api.bind({...base,source:'git:OTHER'},publish)),/binding_mismatch/);assert.equal(calls,0);
 artifact={...artifact,sealed:false};assert.throws(()=>tx(()=>api.bind(base,publish)),/artifact_binding_mismatch/);
 artifact={...artifact,sealed:true};
 assert.throws(()=>tx(()=>api.bind({...base,artifacts:[{...ref,sha256:'b'.repeat(64)}]},publish)),/artifact_binding_mismatch/);
 assert.throws(()=>tx(()=>api.bind({...base,evidence:[{trust:'bridge_verified',statement:'tests passed'}]},publish)),/worker_evidence_cannot_be_verified/);
 // Seeded failing observations: the correct sealed artifact paired with
 // wrong-epoch / wrong-claim provenance, a wrong current epoch, or
 // other-intent metadata must be refused and leave no binding row, even
 // when the worker-attested statement claims a check pass.
 const attested=[{trust:'worker_attested',statement:'check default passed'}];
 const bindings=()=>db.prepare('SELECT count(*) n FROM immutable_result_bindings').get().n;
 for(const bad of [{...base,artifacts:[{...ref,origin_epoch:2}],evidence:attested},
  {...base,artifacts:[{...ref,origin_claim:'C-other'}],evidence:attested},
  {...base,epoch:3,evidence:attested},
  {...base,source:'git:OTHER',evidence:attested},
  {...base,policy:'OTHER',evidence:attested}]){
  const before=calls;assert.throws(()=>tx(()=>api.bind(bad,publish)));
  assert.equal(calls,before,'refused pairing must not publish');assert.equal(bindings(),0,'refused pairing must not update the binding');
 }
 assert.throws(()=>tx(()=>{api.bind(base,publish);throw Error('rollback');}),/rollback/);
 assert.equal(db.prepare('SELECT count(*) n FROM native_reports').get().n,0);
 const first=tx(()=>api.bind(base,publish));assert.equal(first.authority.live_authority,false);assert.equal(first.authority.compute_stopped,null);
 live=false;assert.equal(tx(()=>api.bind(base,publish)).duplicate,true);
 assert.throws(()=>tx(()=>api.bind({...base,policy:'OTHER'},publish)),/result_conflict/);
 assert.throws(()=>tx(()=>api.bind({...base,subject:'X'},publish)),/unauthorized/);
 db.close();db=new DatabaseSync(file);api=open();assert.equal(tx(()=>api.bind(base,publish)).receipt_id,'R:J');
 assert.deepEqual(terminalAuthority({status:'cancelled'}),{status:'cancelled',live_authority:false,result_authority:false,compute_stopped:null});
 assert.equal(terminalAuthority({status:'finished',compute_stopped:false}).compute_stopped,false);
 live=true;
 for(const outcome of ['blocked','failed'])tx(()=>api.bind({...base,job:outcome,outcome,artifacts:[]},publish));
 assert.equal(ref.origin_epoch,1,'inherited artifact provenance remains unchanged');
 // Permitted exact path: current claim/epoch, exact artifact candidate and
 // the asserted issuer (subject/worker) are retained on publish, and the
 // check-pass statement stays worker-attested, never bridge-verified.
 artifact={...artifact,job:'J2'};
 const attestedBind=tx(()=>api.bind({...base,job:'J2',evidence:attested},publish));
 assert.equal(attestedBind.receipt_id,'R:J2');assert.equal(attestedBind.duplicate,false);
 assert.deepEqual({subject:published.subject,worker:published.worker,claim:published.claim,epoch:published.epoch,
  source:published.source,policy:published.policy,artifacts:published.artifacts,evidence:published.evidence},
  {subject:'S',worker:'W',claim:'C',epoch:2,source:'git:BASE',policy:'P0',artifacts:[ref],evidence:attested});
 assert.throws(()=>tx(()=>api.bind({...base,job:'J2',worker:'W-other',evidence:attested},publish)),/unauthorized/,
  'a different issuer cannot replay the attested result');
 console.log('result binding offline assertions passed');
}finally{db?.close();rmSync(dir,{recursive:true,force:true});}
