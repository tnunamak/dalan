import assert from 'node:assert/strict';
import test from 'node:test';
import {releaseSummary,restoreReleaseFields} from '../src/db-backup.mjs';

// All staged objects are normalized diagnostic facts, not databases or keys.
const badWriter={schema_release:null,schema_release_unreadable:true};
test('legacy sealed maker is validated separately from a verified staged unreadable writer',()=>{
  for(const schema of [{},{schema_release:null},{schema_release:null,schema_release_unreadable:false}]){
    const restored=restoreReleaseFields({created_by_release:'0.9.92',...schema},badWriter);
    assert.deepEqual(restored,{created_by_release:'0.9.92',schema_release:null,schema_release_unreadable:true,
      schema_release_unreadable_source:'staged_database'});
    assert.match(releaseSummary(restored),/made by Dalan 0\.9\.92; schema writer unreadable in the staged database/);
  }
});

test('a present header writer is not replaced by staged diagnostics',()=>{
  assert.deepEqual(restoreReleaseFields({created_by_release:'0.9.92',schema_release:'0.9.83'},badWriter),
    {created_by_release:'0.9.92',schema_release:'0.9.83'});
  for(const header of [{schema_release:'invalid\nnon-version'},badWriter]){
    const restored=restoreReleaseFields({created_by_release:'0.9.92',...header},badWriter);
    assert.deepEqual(restored,{created_by_release:'0.9.92',schema_release:null,schema_release_unreadable:true});
    assert.match(releaseSummary(restored),/schema writer unreadable in the copy header/);
  }
});

test('missing staged writer evidence never invents a writer or marker',()=>{
  const legacy={created_by_release:'0.9.92',schema_release:null,schema_release_unreadable:'true'};
  assert.deepEqual(restoreReleaseFields(legacy,{}),{created_by_release:'0.9.92',schema_release:null});
  assert.deepEqual(restoreReleaseFields(legacy,{schema_release:'0.9.83'}),{created_by_release:'0.9.92',schema_release:null});
  assert.deepEqual(restoreReleaseFields(null,{schema_release:null}),
    {created_by_release:null,schema_release:null});
  assert.deepEqual(restoreReleaseFields(null,{schema_release:'0.9.83'}),
    {created_by_release:null,schema_release:'0.9.83'});
});

test('an unsealed copy reports the staged database, not a nonexistent copy header',()=>{
  const restored=restoreReleaseFields(null,badWriter);
  assert.equal(releaseSummary(restored),'maker not recorded; schema writer unreadable in the staged database');
  assert.deepEqual(restored,{created_by_release:null,schema_release:null,schema_release_unreadable:true,
    schema_release_unreadable_source:'staged_database'});
});

test('invalid maker text stays unreadable and does not displace staged proof',()=>{
  const restored=restoreReleaseFields({created_by_release:'made-up\nraw',schema_release:null},badWriter);
  assert.equal(restored.created_by_release,null);
  assert.equal(restored.created_by_release_unreadable,true);
  assert.equal(restored.schema_release_unreadable_source,'staged_database');
  assert.doesNotMatch(releaseSummary(restored),/raw|made-up/);
});
