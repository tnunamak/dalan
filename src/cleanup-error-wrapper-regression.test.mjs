import assert from 'node:assert/strict';
import test from 'node:test';
import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {inspectMetadata,preAcceptAuthRejection} from './t3.mjs';

const note=/cleanup could not be confirmed/;
const marker='fixture-private-cleanup-detail';
test('inspect metadata preserves the primary cause and prevents replay after cleanup failure',async()=>{
  const primary=Object.assign(new Error('invalid session credential'),{cleanupError:new Error(marker)});
  await assert.rejects(inspectMetadata('fixture-thread',async()=>{throw primary;}),error=>{
    assert.equal(error.cause,primary);
    assert.equal(error.cleanupError,primary.cleanupError);
    assert.match(error.message,/invalid session credential/);
    assert.match(error.message,note);
    assert.ok(!error.message.includes(marker));
    assert.equal(preAcceptAuthRejection(error),false);
    return true;
  });
  await assert.rejects(inspectMetadata('fixture-thread',async()=>{throw new Error('invalid session credential');}),
    error=>preAcceptAuthRejection(error)===true);
});

function callWithFailedCleanup(code,signal,stderr) {
  const src=readFileSync(new URL('./t3.mjs',import.meta.url),'utf8');
  const begin=src.indexOf('export function callT3('),end=src.indexOf('async function settleProcessGroup(',begin);
  const helper=src.indexOf('const cleanupFailureNote ='),classifier=src.indexOf('export const preAcceptAuthRejection');
  assert.ok(begin>=0&&end>begin);
  // Inject fake process I/O into the actual CLI handler. No executable, real pid or credential.
  const body=(helper<0?'':src.slice(helper,classifier))+src.slice(begin,end).replace('export function','function')+'\ncallT3';
  const spawn=()=>{
    const child=new EventEmitter();
    child.pid=123;child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.stdin=new EventEmitter();
    child.stdin.end=()=>queueMicrotask(()=>{
      if(stderr)child.stderr.emit('data',Buffer.from(stderr));
      child.emit('close',code,signal);
    });
    return child;
  };
  return runInNewContext(body,{t3Bin:()=> 'fixture',t3Origin:'https://example.invalid',spawn,
    process:{platform:'linux',kill(){throw Object.assign(new Error(marker),{code:'EPERM'});}},
    setTimeout,clearTimeout,safeDiagnostic:s=>s})(['threads','inspect']);
}

test('a successful CLI exit never reports success when cleanup is unconfirmed',async()=>{
  await assert.rejects(callWithFailedCleanup(0,null,''),error=>{
    assert.match(error.message,note);
    assert.ok(!error.message.includes(marker));
    assert.equal(error.cleanupError.message,marker);
    return true;
  });
});
test('a terminated CLI keeps its signal and adds only a safe cleanup diagnostic',async()=>{
  await assert.rejects(callWithFailedCleanup(null,'SIGTERM','invalid session credential'),error=>{
    assert.equal(error.signal,'SIGTERM');
    assert.match(error.message,/signal SIGTERM/);
    assert.match(error.message,note);
    assert.ok(!error.message.includes(marker));
    assert.equal(preAcceptAuthRejection(error),false);
    return true;
  });
});
