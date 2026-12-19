import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveHelp } from '../src/cli-help.mjs';

function help(argv) {
  const result=resolveHelp(argv,{freeTextCommandHelp:true});
  assert.equal(result?.code,0);
  assert.equal(result?.stream,'stdout');
  return result.text;
}
test('delete help distinguishes a deletion receipt from files removed from disk',()=>{
  const text=help(['delete','--help']);
  assert.equal(text,help(['help','delete']));
  assert.match(text,/makes the stored result and its artifacts unavailable/);
  assert.match(text,/Removing files from disk is separate and may still be pending/);
  assert.match(text,/typed refusal "deleted"/);
  assert.doesNotMatch(text,/removed at once/);
});
test('service help explains recovery holds, non-guaranteed rollback and what uninstall keeps',()=>{
  const text=help(['service','--help']);
  assert.match(text,/Rollback is not guaranteed/);
  assert.match(text,/Recover: dalan service recover \[--home DIR\] \[--quiet\]/);
  assert.match(text,/Keep the journal and saved copy/);
  assert.match(text,/Uninstall: dalan service uninstall .*--revoke workers\|requesters/);
  assert.match(text,/moves the home aside with its data and secrets/);
  assert.match(text,/grants remain unless you name the roles to revoke/);
  for(const argv of [['service'],['service','help'],['service','recover','--help'],['service','uninstall','--help']])
    assert.equal(help(argv),text);
  assert.equal(resolveHelp(['service','recover','--home','fixture']),null);
  assert.equal(resolveHelp(['service','uninstall','--home','fixture']),null);
});
