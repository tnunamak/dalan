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

// Synthetic SQLite facade counts rows consumed. The real test above checks
// append-only semantics; this fixture never writes a Store.
const pageReaderSource=readFileSync(new URL('../src/t3-audit.mjs',import.meta.url),'utf8');
const pageFence=pageReaderSource.indexOf('const MAX_T3_AUDIT_PAGE');
const readPage=pageFence>=0
  ? Function(pageReaderSource.slice(pageFence).replace(/^export /gm,'')+'\nreturn readT3AuditPage;')()
  : (db,{since})=>({entries:listT3Audit(db,since),next_cursor:null});
const history=Array.from({length:1150},(_,i)=>({id:i+1,
  at:i<40?'2026-06-01T00:00:00.000Z':'2026-01-01T00:00:00.000Z',
  args_summary:'{}',t3_ids:'{}'})).reverse();
let examined=0;
const shaped={
  prepare(sql){return {
    *iterate(idOrCap,cap){for(const row of history.filter(x=>!sql.includes('id <')||x.id<idOrCap).slice(0,cap??idOrCap)){examined++;yield row;}},
    all(cutoff){return history.filter(row=>{examined++;return row.at>=cutoff;});},
  };},
};
const first=readPage(shaped,{since:'2026-06-01T00:00:00.000Z',limit:7});
assert.equal(examined,513,'sparse filter has a physical scan cap even with empty output');
assert.equal(first.entries.length,0);
assert(first.next_cursor,'empty pages are not the end of the audit');
const found=[];let cursor=first.next_cursor;
let pages=0;
while(cursor) {
  assert(++pages<=20,'pagination must progress');
  examined=0;
  const page=readPage(shaped,{before:cursor,limit:7});
  assert(examined<=513);
  assert(page.entries.length<=7);
  found.push(...page.entries.map(row=>row.id));cursor=page.next_cursor;
}
assert.deepEqual(found,Array.from({length:40},(_,i)=>40-i),'exact ordered history with no omissions or duplicates');
assert.throws(()=>readPage(shaped,{limit:'201'}),/audit limit/);
assert.throws(()=>readPage(shaped,{before:first.next_cursor,since:'2026-01-01T00:00:00.000Z'}),/different since/);
