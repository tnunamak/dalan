import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {unknownJobHelp} from './unknown-job-help.mjs';

const db=new DatabaseSync(':memory:');
db.exec('CREATE TABLE claims(request_id TEXT,worker TEXT,subject TEXT,state TEXT,claimed_at TEXT)');
const claim=(id,worker='moss',state='active',at='2026-01-01')=>db.prepare('INSERT INTO claims VALUES(?,?,?,?,?)').run(id,worker,'owner',state,at);
const help=(requestId,over={})=>unknownJobHelp(db,{message:'message not found',requestId,worker:'moss',subject:'owner',...over});

test('a made-up call number is answered with what the name means and the jobs this worker holds',()=>{
  assert.match(help('takeover-get-1'),/^message not found: no job or message with this ID .*not a number you make up.*You hold no job now\.$/);
  claim('job-real-1'); claim('job-ended','moss','abandoned'); claim('job-of-fern','fern');
  const said=help('takeover-get-1');
  assert.match(said,/Jobs you hold now: job-real-1\.$/);
  assert.doesNotMatch(said,/job-ended|job-of-fern/);
});
test('a job of another worker and one that does not exist get the same words',()=>{
  assert.equal(help('job-of-fern'),help('job-nowhere'));
});
test('other refusals, a held job and an odd ID keep their plain text',()=>{
  assert.equal(help('job-real-1'),null);
  assert.equal(help('takeover-get-1',{message:'invalid claim'}),null);
  assert.equal(help('a "quoted" id'),null); assert.equal(help(undefined),null);
});
test('a long list is cut and says so',()=>{
  for(let n=0;n<9;n++) claim(`job-many-${n}`,'reed');
  assert.match(help('nope-nope',{worker:'reed'}),/job-many-7 and 1 more\.$/);
});
