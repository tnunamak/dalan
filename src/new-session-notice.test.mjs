import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRequesterWorkRoute} from './mcp-stdio.mjs';
import {NEW_SESSION_NOTICE,newSessionNotice} from './work-recovery.mjs';

const handle='sg_'+'N'.repeat(26),id='fixture_new_session';
const recorded='resume:claude:aaaaaaaa-1111-2222-3333-444444444444';
const other='bbbbbbbb-1111-2222-3333-444444444444';
const recover=(delivery_mode,reader)=>createRequesterWorkRoute({credential:()=>'owner',readingSession:()=>reader,
  call:async()=>({request_id:id,subagent_id:handle,status:'queued',delivery_mode})})
  ('dalan_work_recover',{request_id:id,subagent_id:handle});

test('recover from the same session as the job records says nothing about a new session',async()=>{
  const out=await recover(recorded,'aaaaaaaa-1111-2222-3333-444444444444');
  assert.equal(out.structuredContent.session_notice,undefined);
  assert(!JSON.stringify(out).includes('new session'));
});

test('recover from a different session says exactly that it opened in a new session',async()=>{
  const out=await recover(recorded,other);
  assert.equal(NEW_SESSION_NOTICE,'Opened in a new session; original session did not resume.');
  assert.equal(out.structuredContent.session_notice,'Opened in a new session; original session did not resume.');
});

test('no recorded session, or no reading session, omits the sentence',async()=>{
  for(const [mode,reader] of [['none',other],[recorded,null],['mcp',other]]) {
    const out=await recover(mode,reader);
    assert.equal(out.structuredContent.session_notice,undefined,mode+' '+reader);
  }
  assert.equal(newSessionNotice('none',other),null);
  assert.equal(newSessionNotice(recorded,other),NEW_SESSION_NOTICE);
});
