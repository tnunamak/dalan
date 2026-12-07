import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../store.mjs';
import {fullSnapshot} from './full-snapshot.mjs';

test('worker rewake observations do not belong to any work snapshot',()=>{
  const store=new Store(':memory:',{now:()=>1000});
  try {
    const id='fixture_snapshot_job';
    store.submit({schema_version:1,request_id:id,brief:'inert',inputs:[],expected_output:'one report',execution_scope:'read-only'},
      {mode:'none'},null,'fixture-owner');
    const before=fullSnapshot(store.db,id);
    store.recordOrdinaryRewakeCapacity({worker:'dot',subject:'inert',connectionId:'fixture',freeLanes:2,accepting:true});
    assert.equal(store.db.prepare('SELECT count(*) n FROM ordinary_rewake_capacity').get().n,1);
    assert.deepEqual(fullSnapshot(store.db,id),before);
    store.db.exec('CREATE TABLE unknown_fixture_scope(id INTEGER PRIMARY KEY)');
    assert.throws(()=>fullSnapshot(store.db,id),/cannot scope table unknown_fixture_scope/);
  } finally { store.db.close(); }
});
