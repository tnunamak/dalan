import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../src/store.mjs';
import {defaultPath,ownerReceiptFile} from '../src/paths.mjs';

test('private CLI sees foreground EOF and cancel as observation loss, reconnecting to the original result',t=>{
  const home=mkdtempSync(join(tmpdir(),'foreground-fixture-'));
  const file=join(home,'fixture.db'), trace=join(home,'trace.jsonl'), stub=join(home,'no-socket.mjs');
  const store=new Store(file);
  t.after(()=>{store.db.close();rmSync(home,{recursive:true,force:true});});
  const id='req_foreground_fixture', owner='synthetic fixture owner';
  store.submit({request_id:id,schema_version:1,brief:'Foreground fixture',inputs:[],execution_scope:'read-only',expected_output:'Inert result'},
    {mode:'none'},null,owner);
  const claim=store.claim(id,'fixture-worker');
  const initial=store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
  const receipts=defaultPath(home,'.local/share/dot-bridge/receipts');
  mkdirSync(receipts,{recursive:true,mode:0o700});
  writeFileSync(ownerReceiptFile(receipts,id),JSON.stringify({request_id:id,token:owner}),{mode:0o600});
  // The real CLI talks to this in-process fake private endpoint, never to a socket or a child service.
  writeFileSync(stub,`
    import assert from 'node:assert/strict';
    import http from 'node:http';
    import fs from 'node:fs';
    import {EventEmitter} from 'node:events';
    import {DatabaseSync} from 'node:sqlite';
    http.request=(params,callback)=>{
      assert.ok(params.socketPath);assert.equal(params.method,'GET');
      assert.equal(params.headers['x-owner-capability'],'synthetic fixture owner');
      const u=new URL(params.path,'http://fixture.invalid');
      assert.ok(['/wait','/get'].includes(u.pathname));assert.equal(u.searchParams.get('id'),'req_foreground_fixture');
      if(u.pathname==='/get') assert.equal(u.searchParams.get('peek'),'1');
      fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(u.pathname)+'\\n');
      const req=new EventEmitter();
      req.setTimeout=()=>{};
      req.end=()=>queueMicrotask(()=>{
        if(process.env.FIXTURE_WAIT==='cancel'){req.emit('error',Object.assign(new Error('Foreground wait cancelled'),{code:'ECANCELED'}));return;}
        const res=new EventEmitter();res.statusCode=200;callback(res);
        if(process.env.FIXTURE_WAIT==='eof'){res.emit('aborted');return;}
        const db=new DatabaseSync(${JSON.stringify(file)},{readOnly:true});
        const row=db.prepare('SELECT receipt_id,result,summary FROM reports WHERE request_id=?').get('req_foreground_fixture');
        db.close();
        res.emit('data',JSON.stringify(u.pathname==='/wait'
          ?{status:'finished',receipt_id:row.receipt_id,report_result:row.result,report_summary:row.summary,artifact_ids:[]}
          :{status:'finished',report:row,assignment:{inputs:[]}}));
        res.emit('end');
      });
      return req;
    };
  `,{mode:0o600});
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(CLAUDE|CODEX|T3|DALAN|DOT_)/.test(k)));
  const run=mode=>spawnSync(process.execPath,['--import',stub,'bin/dot-worker.mjs','wait',id,'--timeout','1','--json'],
    {env:{...env,HOME:home,DALAN_HOME:home,FIXTURE_WAIT:mode},encoding:'utf8',timeout:5000});
  assert.notEqual(run('eof').status,0);
  assert.notEqual(run('cancel').status,0);
  assert.deepEqual(store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id),initial);
  assert.equal(store.get(id).status,'claimed');
  assert.equal(store.get(id).report,null);
  store.finish(id,claim.claim_id,'completed','Inert summary','Original result');
  const saved=store.get(id).report;
  const reconnect=run('reconnect');
  assert.equal(reconnect.status,0,reconnect.stderr);
  const read=JSON.parse(reconnect.stdout);
  assert.equal(read.receipt_id,saved.receipt_id);
  assert.equal(read.report_result,saved.result);
  assert.deepEqual(store.get(id).report,saved);
});
