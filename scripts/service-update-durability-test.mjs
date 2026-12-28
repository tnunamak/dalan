import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = file => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');

test('the saved copy is synced before the switch is measured and noted', () => {
  const text = source('service-update.mjs');
  const from = text.indexOf('const snapshotStarted = now();');
  const to = text.indexOf("tx.phase = 'switched'", from);
  assert.ok(from >= 0 && to > from);
  const preparation = text.slice(from, to);
  const snapshot = preparation.indexOf('snapshot(home, txDir, backups, ahead);');
  const measured = preparation.indexOf('snapshotMs = aheadMs + now() - snapshotStarted;');
  assert.ok(snapshot >= 0 && snapshot < measured, 'the copy, which is on disk when it returns (src/saved-copy.test.mjs), comes before measuring and switching');
  const made = text.slice(text.indexOf('function snapshot(home, txn'), text.indexOf('const markerOf = '));
  assert.ok(made.indexOf('syncNamedDirectory(target, fs)') < made.indexOf('fs.renameSync(target, ready)') && made.indexOf('fs.renameSync(target, ready)') < made.indexOf('syncNamedDirectory(txn, fs)'),
    'the copy gets its final name only when it is on disk');
});

test('release installation calls the durable rename and re-syncs a reused release', () => {
  const text = source('service-update-runtime.mjs');
  const from = text.indexOf('export async function installRelease(');
  const to = text.indexOf('function validateProbe(', from);
  const install = text.slice(from, to);
  assert.match(install, /persistReleaseDirectory\(staging, path\.join\(versions, release\.version\)\);/);
  assert.match(install, /persistReleaseDirectory\(versionDir, versionDir\);\s*return destination;/);
});

import path from 'node:path';
import {persistReleaseDirectory} from '../src/service-update-durability.mjs';

// An inert in-memory directory tree. No real rename, update, or service runs.
function fixture() {
  const parent=path.resolve('fictional-versions'), stage=path.join(parent,'stage'), final=path.join(parent,'release');
  const nodes=new Map(), calls=[], opened=new Map();
  let next=1, failingPath=null;
  const add=(name,kind)=>nodes.set(name,{kind,dev:1n,ino:BigInt(next++),size:1n,mode:1n,mtimeNs:1n,ctimeNs:1n,
    isDirectory:()=>kind==='directory',isSymbolicLink:()=>kind==='symlink',isFile:()=>kind==='file'});
  add(parent,'directory');add(stage,'directory');add(path.join(stage,'content'),'file');add(path.join(stage,'link'),'symlink');
  const io={
    lstatSync(file){assert.ok(nodes.has(file),`fixture node ${file}`);return nodes.get(file);},
    readdirSync(file){return [...nodes.keys()].filter(name=>name!==file&&path.dirname(name)===file).map(name=>path.basename(name));},
    openSync(file){const fd=next++;opened.set(fd,file);return fd;},
    fstatSync(fd){return nodes.get(opened.get(fd));},
    fsyncSync(fd){const file=opened.get(fd);calls.push(['sync',file]);if(file===failingPath)throw new Error('fictional fsync failed');},
    closeSync(fd){opened.delete(fd);},
    renameSync(from,to){calls.push(['rename',from,to]);for(const [name,node] of [...nodes])if(name===from||name.startsWith(from+path.sep)){nodes.delete(name);nodes.set(to+name.slice(from.length),node);}},
  };
  return {parent,stage,final,calls,io,failAt:file=>{failingPath=file;}};
}

test('durable release ordering: file and staging directory sync, rename, parent sync',()=>{
  const f=fixture();
  persistReleaseDirectory(f.stage,f.final,f.io);
  assert.deepEqual(f.calls,[['sync',path.join(f.stage,'content')],['sync',f.stage],['rename',f.stage,f.final],['sync',f.parent]]);
});

test('a staging sync error propagates before any rename',()=>{
  const f=fixture();
  f.failAt(path.join(f.stage,'content'));
  assert.throws(()=>persistReleaseDirectory(f.stage,f.final,f.io),/fictional fsync failed/);
  assert.deepEqual(f.calls,[['sync',path.join(f.stage,'content')]]);
});

test('a failed parent sync is not treated as durable; the existing release re-syncs without renaming',()=>{
  const f=fixture();
  f.failAt(f.parent);
  assert.throws(()=>persistReleaseDirectory(f.stage,f.final,f.io),/fictional fsync failed/);
  assert.deepEqual(f.calls.at(-1),['sync',f.parent]);
  f.calls.length=0;f.failAt(null);
  persistReleaseDirectory(f.final,f.final,f.io);
  assert.deepEqual(f.calls,[['sync',path.join(f.final,'content')],['sync',f.final],['sync',f.parent]]);
});
