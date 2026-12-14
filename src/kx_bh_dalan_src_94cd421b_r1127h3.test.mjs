import assert from 'node:assert/strict';
import test from 'node:test';
import { cliError } from './mcp-stdio.mjs';

test('MCP read failures without a reply carry recovery advice', () => {
  const signalled=cliError({ code: null, signal: 'SIGTERM', stdout: '', stderr: '' }, 'status');
  const empty=cliError({ code: 7, signal: null, stdout: '', stderr: '' }, 'status');
  assert.deepEqual(signalled,empty);
  assert.equal(signalled.isError,true);
  assert.equal(signalled.value.code,'owner_response_unavailable');
  assert.equal(signalled.value.action,'status');
  assert.equal(signalled.value.request_certainty,'not_sent');
  assert.equal(signalled.value.requester_advice[0].code,'owner_response_unavailable');
  // An unknown outcome offers no retry (d470e53f, v3 P3): the advice is to read the original request first.
  assert.match(signalled.value.fix[0],/read the original request to learn whether anything was sent/);
  assert.doesNotMatch(signalled.value.fix[0],/retry/);

  const typed={code:'fixture_status_error',error:'Synthetic status failure'};
  assert.deepEqual(cliError({code:7,signal:null,stdout:'',stderr:JSON.stringify(typed)},'status'),
    {isError:true,value:typed});
});
