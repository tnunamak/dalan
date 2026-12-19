import test from 'node:test';
import assert from 'node:assert/strict';
import { registerSecret } from '../src/redaction.mjs';
import { formatServiceResult } from '../src/service.mjs';

test('both service CLI formats redact nested diagnostics without changing receipt shape',()=>{
  const marker=['fixture','diagnostic','phrase','retained'].join(' ');
  registerSecret(marker);
  const result={changed:false,warnings:[marker],rollback:{detail:'context: '+marker,attempts:2}};
  for (const json of [true,false]) {
    const output=formatServiceResult(result,json);
    assert.equal(output.includes(marker),false);
    const value=JSON.parse(output);
    assert.equal(value.changed,false);
    assert.equal(value.rollback.attempts,2);
    assert.match(value.rollback.detail,/redacted/);
    assert.match(value.warnings[0],/redacted/);
  }
  assert.equal(result.warnings[0],marker);
});
