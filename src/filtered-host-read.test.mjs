import {test} from 'node:test';
import assert from 'node:assert/strict';
import {isFilteredHostRead,hostCheckRefusal} from './host-execution-policy.mjs';
const input={github_repo:'example/fixture',base_sha:'a'.repeat(40)};
const grant={filtered_host_read:true,execution_scope:'read-only',scope_paths:['.'],scope_excluded:[{path:'.env'}],inputs:[input]};
test('filtered host read is exact, read-only, root-only and fails closed without absence',()=>{
  assert.equal(isFilteredHostRead(grant),true);
  assert.match(hostCheckRefusal(grant),/scope_paths_read_isolation_unavailable/);
  for(const invalid of [{scope_paths:['test']},{scope_paths:['.','test']},{output_paths:['new']},
    {paged_read_scope:true},{checks:[{}]},{scope_excluded:[]},{inputs:[{...input,head_sha:'b'.repeat(40)}]},
    {inputs:[{...input,input_patch:'not permitted'}]}]){
    const a={...grant,...invalid};
    assert.equal(isFilteredHostRead(a),false);
    assert.match(hostCheckRefusal(a,null,null,null,true),/scope_paths_read_isolation_unavailable/);
  }
});
test('proven absence still does not bypass the host execution switch',()=>{
  const prior=process.env.DALAN_HOST_CHECKS;
  process.env.DALAN_HOST_CHECKS='0';
  try {assert.match(hostCheckRefusal(grant,null,null,null,true),/resource_limits_unavailable/);}
  finally {if(prior===undefined)delete process.env.DALAN_HOST_CHECKS;else process.env.DALAN_HOST_CHECKS=prior;}
});
