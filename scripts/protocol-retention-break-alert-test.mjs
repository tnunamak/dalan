import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import os from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {checkAlerts} from '../src/alerts.mjs';

const dir=mkdtempSync(join(os.homedir(),'.tmp','protocol-retention-break-'));
let now=1800000000000;
const store=new Store(join(dir,'store.sqlite'),{now:()=>now});
const oldAlerts=process.env.DALAN_ALERTS_FILE;
try {
  process.env.DALAN_ALERTS_FILE=join(dir,'no-alert-config');
  const id='expired_protocol_break_alert';
  const payload={schema_version:1,request_id:id,brief:'expired protocol work',inputs:[],scope_paths:[],execution_scope:'read-only',expected_output:'proof',
    protocol:{profile:'job-v0',source:'source',scope:'scope',policy:'policy',destination:'owner',retain_until_ms:now+100}};
  store.submit(payload,{mode:'none'},null,'owner',false,null,'normal',null,payload,null,'dot','worker');
  now+=100;
  const breakState=store.setBreak('long usage break',new Date(now-31*60_000).toISOString());
  store.observeBreakAlert(breakState.id,new Date(now-31*60_000).toISOString());
  // Local log events carry only the closed alert class.
  const isStart=event=>event.kind==='alert'&&event.alert_class==='worker_break';
  const expiredLogs=[];
  await checkAlerts(store,event=>expiredLogs.push(event));
  assert.equal(expiredLogs.filter(isStart).length,0,
    'an expired-only protocol queue does not trigger the break alert');
  assert.equal(store.status().counts.some(row=>row.status==='queued'),false,'expired work is absent from queue totals');

  // Observe a fresh eligible queue in its own logical time window. Use the
  // same matcher, so a broad negative cannot pass just because it is wrong.
  now+=60_000;
  const live={...payload,request_id:'live_protocol_break_alert',brief:'live protocol work',
    protocol:{...payload.protocol,source:'fresh_source',retain_until_ms:now+60_000}};
  store.submit(live,{mode:'none'},null,'owner',false,null,'normal',null,live,null,'dot','worker');
  store.observeBreakAlert(breakState.id,new Date(now-31*60_000).toISOString());
  assert.equal(store.hasQueuedFor(['dot']),true,'the positive fixture queues fresh Dot work');
  const liveLogs=[];
  await checkAlerts(store,event=>liveLogs.push(event));
  assert.equal(liveLogs.filter(event=>event.kind==='alert'&&event.alert_class==='dot_break').length,0,
    'red control: the previous matcher misses the real start alert');
  assert.equal(liveLogs.filter(isStart).length,1,'fresh queued work emits precisely one real start alert');
  await checkAlerts(store,event=>liveLogs.push(event));
  assert.equal(liveLogs.filter(isStart).length,1,'checking again does not emit another start alert');
} finally {
  if(oldAlerts===undefined)delete process.env.DALAN_ALERTS_FILE;else process.env.DALAN_ALERTS_FILE=oldAlerts;
  store.db.close();rmSync(dir,{recursive:true,force:true});
}
console.log('PASS expired protocol work is absent from totals and does not trigger a break alert');
