import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,writeFile} from 'node:fs/promises';
import {defaultPath} from '../src/paths.mjs';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {test} from 'node:test';
import {handleFrame,TOOLS} from '../src/mcp-stdio.mjs';
import {harness} from './fault-cancel-finish-e2e.mjs';

test('plain catalog advertises dalan_artifact with request_id and artifact_id',async()=>{
  const tool=TOOLS.find(t=>t.name==='dalan_artifact');
  assert.deepEqual(tool.inputSchema.required,['request_id','artifact_id']);
  assert.equal(tool.annotations.readOnlyHint,true);
  const list=(await handleFrame({jsonrpc:'2.0',id:2,method:'tools/list'})).result.tools;
  assert.ok(list.some(t=>t.name==='dalan_artifact'));
});

// The live failure this guards: a job submitted from this home with `dalan submit` (not through a continuing offer)
// has only its saved owner receipt as authority. The plain verb must read with it, as dalan_result and the CLI do.
test('owner reads an artifact of a CLI-submitted job through real stdio: exact bytes, refusals fetch nothing',{timeout:60_000},async()=>{
  const h=await harness('plain-artifact',{legacyHome:true,isolatedServiceHome:true});
  const env={PATH:process.env.PATH,HOME:h.home,DALAN_HOME:h.home,DALAN_NO_FOLLOW:'1'};
  const cli=async(args,input)=>{
    const run=promisify(execFile)(process.execPath,['bin/dalan.mjs',...args],{env,timeout:15_000});
    if(input!==undefined) run.child.stdin.end(input);
    return JSON.parse((await run).stdout);
  };
  async function rpc(name,args) {
    const cp=spawn(process.execPath,['bin/dalan.mjs','mcp'],{env,stdio:['pipe','pipe','pipe']});
    const timer=setTimeout(()=>cp.kill('SIGKILL'),15_000);
    try {
      let stdout='';cp.stdout.setEncoding('utf8').on('data',v=>stdout+=v);
      cp.stdin.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})+'\n');
      const [status]=await once(cp,'close');
      assert.equal(status,0);
      const reply=JSON.parse(stdout);assert.equal(reply.error,undefined);return reply.result;
    } finally { clearTimeout(timer); }
  }
  try {
    await h.start();
    const work='fixture_plain_cli_job';
    const submitted=await cli(['submit','--stdin','--json','--queue-anyway','--consumer','owner-digest'],JSON.stringify({
      schema_version:1,request_id:work,brief:'plain artifact fixture',inputs:[],expected_output:'one result',execution_scope:'read-only'}));
    assert.equal(submitted.request_id,work,JSON.stringify(submitted));
    const bytes=Buffer.from('V2-25-PLAIN-ARTIFACT\n'),sha256=createHash('sha256').update(bytes).digest('hex');
    const big=Buffer.alloc(512*1024+1,0x61),bigSha=createHash('sha256').update(big).digest('hex');
    // Sealed bytes are only served from the bridge's own artifact directory, under the artifact id.
    const artifactDir=join(defaultPath(h.home,'.tmp/dot-bridge'),'artifacts');await mkdir(artifactDir,{recursive:true,mode:0o700});
    await writeFile(join(artifactDir,'art_fixture_plain'),bytes,{mode:0o600});await writeFile(join(artifactDir,'art_fixture_large'),big,{mode:0o600});
    const patch=Buffer.from('diff --git a/a b/a\n'),patchSha=createHash('sha256').update(patch).digest('hex');
    await writeFile(join(artifactDir,'art_fixture_patch'),patch,{mode:0o600});
    const claim=await h.tool('claim',{request_id:work,claimant:'fixture runner'});
    assert.ok(claim.claim_id,claim.error);
    h.inspect(s=>{
      const add=s.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES(?,?,?,?,?,?,?,1,?)`);
      add.run('art_fixture_plain',work,claim.claim_id,'upload',join(artifactDir,'art_fixture_plain'),bytes.length,sha256,s.stamp());
      add.run('art_fixture_large',work,claim.claim_id,'upload',join(artifactDir,'art_fixture_large'),big.length,bigSha,s.stamp());
      const {origin_epoch:epoch}=s.db.prepare('SELECT epoch origin_epoch FROM claims WHERE claim_id=?').get(claim.claim_id);
      s.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,origin_claim_id,origin_epoch,kind,path,size,sha256,sealed,created_at) VALUES(?,?,?,?,?,'patch',?,?,?,1,?)`)
        .run('art_fixture_patch',work,claim.claim_id,claim.claim_id,epoch,join(artifactDir,'art_fixture_patch'),patch.length,patchSha,s.stamp());
      s.finish(work,claim.claim_id,'completed','Done','Fixture result.','local-principal',{artifacts:[{id:'art_fixture_plain'},{id:'art_fixture_large'}]});
    });
    const r=await rpc('dalan_artifact',{request_id:work,artifact_id:'art_fixture_plain'});
    assert.equal(r.isError,undefined,JSON.stringify(r));
    assert.deepEqual(r.structuredContent,{request_id:work,artifact_id:'art_fixture_plain',sha256,size:bytes.length});
    assert.deepEqual(Buffer.from(r.content[0].resource.blob,'base64'),bytes);
    // The returned change is named in the report, not in the list of files.
    const job=await rpc('dalan_result',{request_id:work});
    assert.ok(!(job.structuredContent.artifacts??[]).some(row=>(row.id??row.artifact_id)==='art_fixture_patch'),JSON.stringify(job.structuredContent.artifacts));
    const change=await rpc('dalan_artifact',{request_id:work,artifact_id:'art_fixture_patch'});
    assert.equal(change.isError,undefined,JSON.stringify(change));
    assert.deepEqual(Buffer.from(change.content[0].resource.blob,'base64'),patch);
    const other=await rpc('dalan_artifact',{request_id:work,artifact_id:'art_fixture_other'});
    assert.equal(other.isError,true);assert.equal(other.structuredContent.code,'work_artifact_unavailable');
    assert.match(other.structuredContent.next_step,/dalan apply fixture_plain_cli_job/);
    assert.ok(!other.content.some(x=>x.type==='resource'));
    const large=await rpc('dalan_artifact',{request_id:work,artifact_id:'art_fixture_large'});
    assert.equal(large.isError,true);assert.equal(large.structuredContent.code,'work_artifact_inline_limit');
    assert.equal(large.structuredContent.inline_limit_bytes,512*1024);
    assert.match(large.structuredContent.next_step,/dalan artifact ARTIFACT_ID --output NEW_FILE/);
    assert.ok(!large.content.some(x=>x.type==='resource'));
    const foreign=await rpc('dalan_artifact',{request_id:'fixture_not_this_home',artifact_id:'art_fixture_plain'});
    assert.equal(foreign.isError,true);assert.ok(!foreign.content.some(x=>x.type==='resource'));
    h.beginPassedTeardown();
  } finally { await h.close(); }
});
