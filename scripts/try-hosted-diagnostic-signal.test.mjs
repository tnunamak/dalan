import assert from 'node:assert/strict';
import test from 'node:test';
import { createTrialChildDiagnostics } from '../src/try-hosted.mjs';

test('trial startup signals survive a failed diagnostic append', () => {
  let failures = 0;
  const diagnostics = createTrialChildDiagnostics(() => { throw new Error('fixture append failed'); }, () => { failures++; });
  const push = diagnostics.sink();
  push('MCP lis');
  assert.equal(diagnostics.listening,false);
  push('tening on loopback\n');
  assert.equal(diagnostics.listening,true);
  assert.equal(failures,1);
  const other = diagnostics.sink();
  other('Error: listen EADDR');
  other('INUSE: fixture\n');
  assert.equal(diagnostics.portInUse,true);
  assert.equal(failures,2);
});
