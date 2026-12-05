import {createServer,request} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {writeOwnerCloudEventsPage,ownerCloudEventsMediaType} from './owner-feed-cloud-events.mjs';

test('native isolated socket serves explicit owner projection without changing legacy JSON',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'dce-')),socketPath=join(dir,'owner.sock');
  const legacy={events:[{seq:1,job_id:'fixture_job',kind:'accepted',at:'2026-12-05T10:20:30.000Z'}],next_cursor:1,has_more:false};
  const owner='synthetic-owner-not-live';
  const store={continuingEvents(_id,token){if(token!==owner)throw Error('denied');return legacy},db:{prepare(sql){
    return {get(){return sql.includes('bridge_state')?{value:'test_source'}:{kind:'claimed'}}};
  }}};
  const server=createServer((req,res)=>{
    try{
      if(req.headers.accept===ownerCloudEventsMediaType)return writeOwnerCloudEventsPage({
        store,res,requestId:'fixture_job',owner:req.headers['x-owner-capability'],options:{},
      });
      res.setHeader('content-type','application/json');res.end(JSON.stringify(store.continuingEvents('fixture_job',req.headers['x-owner-capability'])));
    }catch{res.writeHead(403).end();}
  });
  const read=(token,accept)=>new Promise((resolve,reject)=>{
    const req=request({socketPath,path:'/continuing/events',headers:{'x-owner-capability':token,accept}},res=>{
      let body='';res.setEncoding('utf8');res.on('data',c=>body+=c);res.on('end',()=>resolve({code:res.statusCode,headers:res.headers,body}));
    });
    req.on('error',reject);req.end();
  });
  try{
    await new Promise((ok,no)=>{server.once('error',no);server.listen(socketPath,ok)});
    assert.equal((await read(owner,'application/json')).body,JSON.stringify(legacy));
    const value=await read(owner,ownerCloudEventsMediaType);
    assert.equal(value.headers['content-type'],ownerCloudEventsMediaType);
    assert.equal(value.headers['dalan-next-cursor'],'1');
    assert.equal((await read('other',ownerCloudEventsMediaType)).code,403);
  }finally{
    if(server.listening)await new Promise(resolve=>server.close(resolve));
    rmSync(dir,{recursive:true,force:true});
  }
});
