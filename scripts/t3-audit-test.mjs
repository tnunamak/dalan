import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { prepareT3Audit, initT3Audit, appendT3Audit, listT3Audit } from '../src/t3-audit.mjs';

const db = new DatabaseSync(':memory:');
initT3Audit(db);
const entry = prepareT3Audit('t3_thread_send', {
  threadId: 'thread-1', provider: 'claudeAgent', model: 'claude-haiku-4-5',
  wakeSettled: true, message: 'hello secret world',
});
appendT3Audit(db, entry, 'fixture-subject', 'started');
appendT3Audit(db, entry, 'fixture-subject', 'success', { threadId: 'thread-1', messageId: 'msg-1' });
const rows = listT3Audit(db);
assert.equal(rows.length, 2);
assert.deepEqual(rows.map(row => row.result_status), ['success', 'started']);
assert.equal(rows[0].args_summary.message, undefined);
assert.equal(rows[0].args_summary.wakeSettled, true);
assert.equal(rows[0].text_preview, null);
assert.equal(rows[0].text_sha256, createHash('sha256').update('hello secret world').digest('hex'));
assert.deepEqual(rows[0].t3_ids.messageIds, ['msg-1']);
const equivalentOffset = new Date(Date.parse(rows[0].at) + 2*60*60*1000).toISOString().replace('Z', '+02:00');
assert(listT3Audit(db, equivalentOffset).some(row => row.id === rows[0].id));
assert.throws(() => db.exec('DELETE FROM t3_audit'), /append-only/);
assert.throws(() => db.exec("UPDATE t3_audit SET subject='other'"), /append-only/);
console.log('PASS append-only T3 audit rows, text digest, argument summary and IDs');

// Only demonstrably closed fields retain their known values.
const visible = { workspaceMode:'local', status:'active', mode:'queue', turns:2, wakeSettled:true };
assert.deepEqual(JSON.parse(prepareT3Audit('fixture',visible).args_summary),visible);
const privateLabel='synthetic-label';
const privateFields=Object.fromEntries(['workspaceMode','status','mode','provider','thinkingEffort','permission',
  'interactionMode','speedMode','environmentMode','projectPolicy','cwd','model'].map(field=>[field,privateLabel]));
privateFields.provider='local'; // A real enum value for a different field must not make a provider ID public.
privateFields.workspaceMode='queue';
const projected=JSON.parse(prepareT3Audit('fixture',privateFields).args_summary);
for(const [field,value] of Object.entries(privateFields)) {
  const serialized=JSON.stringify(value);
  assert.deepEqual(projected[field],{sha256:createHash('sha256').update(serialized).digest('hex'),bytes:Buffer.byteLength(serialized)},field);
}
console.log('PASS T3 audit retains only field-specific enums and fingerprints all other fixture strings');

const readIds=result=>{
  appendT3Audit(db,entry,'fixture-subject','success',result);
  return listT3Audit(db)[0].t3_ids;
};
const list=Array.from({length:100},(_,index)=>'thread-'+index);
const expected=Object.fromEntries(Object.entries({
  threadIds:['thread-1'], projectIds:['project-1'], runIds:['run-1'], messageIds:['msg-1'],
}));
assert.deepEqual(readIds({_audit_ids:{...expected, extraId:['other-1'], annotations:{kind:'sample'}}}),expected);
assert.deepEqual(readIds({t3_ids:{threadIds:['thread-1',['thread-2'],{id:'thread-3'},false,null,''],
  projectIds:{first:'project-1'},runIds:'run-1',messageIds:['msg-1']}}),{threadIds:['thread-1'],messageIds:['msg-1']});
assert.deepEqual(readIds({_audit_ids:[{threadIds:['thread-1']}],threadId:'thread-2',runId:{id:'run-1'}}),{threadIds:['thread-2']});
assert.deepEqual(readIds({threadId:'thread-1',projectId:'project-1',runId:'run-1',messageId:'msg-1'}),expected);
assert.deepEqual(readIds({_audit_ids:{threadIds:list}}),{threadIds:list.slice(0,64)});
assert.deepEqual(readIds({_audit_ids:{threadIds:[...Array(64).fill({id:'not-an-id'}),'thread-1']}}),{});
const unusuallyLong='thread-'+'.'.repeat(1024);
assert.deepEqual(readIds({t3_ids:{threadIds:[unusuallyLong,'thread 1']}}),
  {threadIds:['sha256:'+createHash('sha256').update('thread 1').digest('hex')]});
console.log('PASS closed T3 result ID fields retain normal audit consumers without traversing nested values');

const addHistoricalIds=db.prepare(`INSERT INTO t3_audit
  (at,call_id,subject,tool,args_summary,result_status,t3_ids,worker,budget_version)
  VALUES('2040-01-01T00:00:00.000Z',?,'fixture-subject','t3_thread_list','{"status":"all"}','success',?,'dot',0)`);
const fingerprint='sha256:'+createHash('sha256').update('historical fixture input').digest('hex');
const historical=JSON.stringify({threadIds:list.slice(0,50),projectIds:['project-1'],
  runIds:[fingerprint,'old fixture run',{nested:'synthetic result'}],messageIds:[['not-a-flat-id']],
  notes:{fixture:['synthetic metadata']},arbitraryId:['unrecognized-1']});
addHistoricalIds.run('history',historical);
const legacyRow=()=>listT3Audit(db,'2039-01-01T00:00:00.000Z').find(row=>row.call_id==='history');
const historyView=legacyRow();
assert.deepEqual(historyView.t3_ids,{threadIds:list.slice(0,50),projectIds:['project-1'],
  runIds:[fingerprint,'sha256:'+createHash('sha256').update('old fixture run').digest('hex')]});
assert.deepEqual(historyView.args_summary,{status:'all'});
assert.equal(historyView.budget_version,0);
assert.equal(legacyRow().t3_ids.runIds[0],fingerprint,'reading again does not rehash the canonical fingerprint');
addHistoricalIds.run('malformed','{');
addHistoricalIds.run('oversized',JSON.stringify({threadIds:['thread-1'],padding:'.'.repeat(145*1024)}));
addHistoricalIds.run('array-limited',JSON.stringify({threadIds:list}));
const recent=new Map(listT3Audit(db,'2039-01-01T00:00:00.000Z').map(row=>[row.call_id,row.t3_ids]));
assert.deepEqual(recent.get('malformed'),{});
assert.deepEqual(recent.get('oversized'),{});
assert.deepEqual(recent.get('array-limited'),{threadIds:list.slice(0,64)});
assert.equal(db.prepare("SELECT t3_ids FROM t3_audit WHERE call_id='history'").get().t3_ids,historical);
console.log('PASS historical T3 result IDs are bounded and reprojected without changing the append-only row');
