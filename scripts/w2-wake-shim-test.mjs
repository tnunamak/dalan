import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {wakeShimPreflight} from '../src/w2-wake-shim-preflight.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const SHIM=path.join(ROOT,'src/w2-wake-runner-shim.mjs');
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  fs.mkdirSync(path.join(os.homedir(),'.tmp'),{recursive:true});
  const root=fs.mkdtempSync(path.join(os.homedir(),'.tmp','w2-shim-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const logic=path.join(root,'logic.mjs'), marker=path.join(root,'ran');
  fs.writeFileSync(logic,`import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(marker)},process.argv.slice(2).join(' '));console.log(JSON.stringify({op:'done',stage:'logic_ran'}));`);
  const allowlist=path.join(root,'allowlist.json');
  const writeAllowlist=hashes=>fs.writeFileSync(allowlist,
    JSON.stringify({interface:1,logic,sha256:hashes}),{mode:0o644});
  const runShim=()=>spawnSync(process.execPath,[SHIM,'status','--state-dir',path.join(root,'state')],
    {encoding:'utf8',env:{...process.env,DALAN_WAKE_SHIM_ALLOWLIST:allowlist,
      DALAN_WAKE_SHIM_ALLOWLIST_OWNER_UID:String(process.getuid())}});
  return {root,logic,marker,allowlist,writeAllowlist,runShim};
}

test('shim refuses logic whose hash is not on the allowlist',t=>{
  const f=fixture(t);
  f.writeAllowlist(['0'.repeat(64)]);
  const r=f.runShim();
  assert.equal(r.status,3,r.stdout+r.stderr);
  assert.match(r.stdout,/logic_hash_not_allowlisted/);
  assert.equal(fs.existsSync(f.marker),false,'refused logic must not run');
});

test('shim runs allowlisted logic with the runner argv unchanged',t=>{
  const f=fixture(t);
  f.writeAllowlist([sha256(fs.readFileSync(f.logic))]);
  const r=f.runShim();
  assert.equal(r.status,0,r.stdout+r.stderr);
  assert.match(r.stdout,/logic_ran/);
  assert.equal(fs.readFileSync(f.marker,'utf8'),`status --state-dir ${path.join(f.root,'state')}`);
});

test('preflight prints the exact sudo step and pages once when the shim differs',t=>{
  const f=fixture(t);
  const home=path.join(f.root,'home'), installedDir=path.join(f.root,'opt-dalan-wake');
  fs.mkdirSync(installedDir,{recursive:true});
  const installed=path.join(installedDir,'w2-wake-runner.mjs');
  fs.writeFileSync(installed,'// old shim\n');
  const pages=[],prints=[];
  const args={home,releaseShim:SHIM,releaseLogic:f.logic,installedShim:installed,
    allowlistPath:path.join(installedDir,'allowlist.json'),
    print:line=>prints.push(line),page:note=>pages.push(note)};
  const first=wakeShimPreflight(args);
  assert.equal(first.status,'differs');
  assert.equal(first.paged,true);
  assert.match(first.sudo_command,/^sudo install -o root -g root -m 0644 .*w2-wake-runner-shim\.mjs.* && sudo install -o root -g root -m 0644 .*wake-runner-allowlist\.json.*allowlist\.json'$/);
  assert.ok(prints.join('\n').includes(first.sudo_command));
  assert.equal(pages.length,1);
  assert.equal(pages[0].sudo_command,first.sudo_command);
  const staged=JSON.parse(fs.readFileSync(first.staged_allowlist,'utf8'));
  assert.deepEqual(staged.sha256,[sha256(fs.readFileSync(f.logic))]);
  const second=wakeShimPreflight(args);
  assert.equal(second.status,'differs');
  assert.equal(second.paged,false,'owner is paged once per release shim');
  assert.equal(pages.length,1);
  fs.copyFileSync(SHIM,installed);
  assert.equal(wakeShimPreflight(args).status,'match');
  assert.equal(pages.length,1);
});
