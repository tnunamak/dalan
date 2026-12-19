import assert from 'node:assert/strict';
import test from 'node:test';
import * as execution from './execution.mjs';
const {parseRequiredCapabilities, requireQualifiedSandboxCapabilities, admitAdapterCapabilities, admitHostExecution}=execution;
const names=['sandbox_unix_listen','sandbox_loopback_tcp','sandbox_forge_access','sandbox_registry_access'];
test('sandbox requirements freeze as exact canonical names',()=>{
 assert.deepEqual(parseRequiredCapabilities([...names,names[0]]),[...names].sort());
 assert.throws(()=>parseRequiredCapabilities(['sandbox_internet']),/invalid required_capabilities/);
});
test('worker declaration and legacy host metadata never enable new sandbox capabilities',()=>{
 for(const name of names){
  const isTyped=e=>e.code==='capability_not_available'&&e.message.includes(name);
  assert.throws(()=>requireQualifiedSandboxCapabilities([name]),isTyped);
  assert.throws(()=>admitAdapterCapabilities('protocol-v0',[name],'protocol-v0'),isTyped);
  assert.throws(()=>admitHostExecution([name],{readiness:{ready:true},backend:{capabilities:{[name]:'verified'}}}),isTyped);
 }
 assert.doesNotThrow(()=>requireQualifiedSandboxCapabilities(['identified_questions']));
});
