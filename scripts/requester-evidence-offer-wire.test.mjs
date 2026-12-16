import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { harness } from './fault-cancel-finish-e2e.mjs';
import { decodeRequesterLocalContext } from '../src/requester-local-context.mjs';

test('offer CLI returns matching durable IDs and a typed refusal before creating a job', {timeout:55000}, async()=>{
  const h=await harness('requester-offer-cli',{legacyHome:true,isolatedServiceHome:true});
  const root=join(h.home,'context'),file=join(h.home,'assignment.json');
  const id='fixture_cli_evidence_offer';
  const assignment={schema_version:1,request_id:id,brief:'Review a selected local file.',inputs:[],execution_scope:'read-only',expected_output:'report'};
  const opening='Fixture text never returned by offer. ';
  const selected=opening+'x'.repeat(200000-Buffer.byteLength(opening));
  const env={PATH:process.env.PATH,HOME:h.home,DALAN_HOME:h.home,
    DOT_ACP_SECRET_FILE:join(h.home,'owner-fixture'),DALAN_REQUESTER_CONTEXT_ROOT:root};
  const offer=selection=>promisify(execFile)(process.execPath,
    ['bin/dalan.mjs','offer','--file',file,'--context-file',selection,'--worker','dot','--execution','none','--json'],
    {env,timeout:12000});
  try{
    await mkdir(root,{recursive:true});
    await writeFile(file,JSON.stringify(assignment));
    await writeFile(join(root,'Evidence.md'),selected);
    await writeFile(join(root,'Too large.md'),'x'.repeat(262145));
    await h.start();
    await assert.rejects(offer('Too large.md'),error=>{
      const reply=JSON.parse(error.stderr.trim().split('\n').at(-1));
      assert.equal(reply.code,'context_too_large');
      assert.equal(reply.request_certainty,'not_sent');
      assert.match(reply.error,/262,144 UTF-8 bytes/);
      return true;
    });
    assert.equal(h.inspect(s=>s.hasAssignment(id)),false);
    const {stdout}=await offer('Evidence.md');
    const reply=JSON.parse(stdout);
    assert.equal(reply.request_id,id);
    assert.match(reply.subagent_id,/^sg_/);
    assert.equal(reply.cli_receipt,'saved');
    assert.equal(h.inspect(s=>s.hasAssignment(id)),true);
    const stored=h.inspect(s=>s.get(id));
    assert.equal(decodeRequesterLocalContext(stored.assignment.brief).text,selected);
    assert.ok(!stdout.includes(opening));
    const repeat=JSON.parse((await offer('Evidence.md')).stdout);
    assert.equal(repeat.subagent_id,reply.subagent_id);
    assert.equal(repeat.duplicate,true);
    h.beginPassedTeardown();
  }finally{await h.close();}
});
