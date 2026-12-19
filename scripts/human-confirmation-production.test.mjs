import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

// Source-only guard: no fixture file, terminal, handoff or approval action is exercised.
test('installed confirmation defaults to terminal or authenticated parent only',()=>{
  const source=fs.readFileSync(new URL('../src/human-confirmation.mjs',import.meta.url),'utf8');
  const defaults=source.slice(source.indexOf('export const humanSeam'),source.indexOf('export const shortOf'));
  assert.match(defaults,/Boolean\(process.stdin.isTTY && process.stdout.isTTY\) \|\| parentHandoff\(env\)/);
  assert.match(defaults,/if \(parentHandoff\(env\)\) return expected;/);
  assert.doesNotMatch(defaults,/readFile|existsSync|process\.env\./);
  const pkg=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8'));
  assert.ok(pkg.files.includes('!src/test-support/'));
});

test('successor fixtures are refused before startup can write to a recognized managed home',()=>{
  const source=fs.readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const begin=source.indexOf('const managedLaunch=');
  const end=source.indexOf('const bridgeDb=',begin);
  assert.ok(begin>=0&&end>begin,'the read-only startup decision is before Store initialization');
  const policy=new Function('path','process','home','configDir','selectedDataDir','inspectManagedServiceStartup','successorFixture',
    source.slice(begin,end));
  const home='/fixture-home',configDir=home+'/config',data=home+'/data';
  const canonical=home+'/current/src/server.mjs',other='/fixture-entry';
  const exercise=(entry,receipt,fixture)=>{
    const observations=[];
    try {
      policy(path,{argv:['node',entry]},home,configDir,data,(seenHome,seenConfig,seenData,flags)=>{
        assert.deepEqual([seenHome,seenConfig,seenData],[home,configDir,data]);
        observations.push(flags.managedLaunch);
        return {receipt,data};
      },fixture);
      return {observations,rejected:false};
    } catch(error) {
      assert.match(error.message,/fixtures are not supported by a managed service/);
      return {observations,rejected:true};
    }
  };
  assert.deepEqual(exercise(other,{},true),{observations:[false],rejected:true});
  assert.deepEqual(exercise(canonical,null,true),{observations:[true],rejected:true});
  assert.deepEqual(exercise(other,{},undefined),{observations:[false],rejected:false});
  assert.deepEqual(exercise(other,null,true),{observations:[false],rejected:false});
});
