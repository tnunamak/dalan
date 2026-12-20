import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { activeFixturePids, disposeFixtureGroup, parseActiveFixturePids } from './lib/release-rehearsal-process.mjs';

test('cleanup does not mistake dead unreaped entries or other groups for active fixture members',()=>{
  assert.deepEqual(parseActiveFixturePids(' 18 17 Z\n 19 17 S+\n 20 21 R\n',17),[19]);
  assert.deepEqual(parseActiveFixturePids(' 18 17 Z+\n 20 21 S\n',17),[]);
  assert.throws(()=>parseActiveFixturePids('unreadable process state',17),/could not be verified/);
  assert.throws(()=>parseActiveFixturePids(' 18 17 Z',0),/invalid fixture process group/);
});

test('wrapper can stop an active private POSIX process group before scratch cleanup',async()=>{
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1_000)'],{stdio:'ignore',detached:true});
  const exit=once(child,'exit');
  exit.catch(()=>{}); // Old-platform spawn failure is reported via the spawn event below.
  try{
    await once(child,'spawn');
    assert.ok(activeFixturePids(child.pid).includes(child.pid));
    await disposeFixtureGroup(child.pid);
    const [code,signal]=await exit;
    assert.equal(code,null);
    assert.equal(signal,'SIGKILL');
    assert.deepEqual(activeFixturePids(child.pid),[]);
  } finally {
    await disposeFixtureGroup(child.pid);
  }
});
