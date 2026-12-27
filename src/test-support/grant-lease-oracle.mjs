import assert from 'node:assert/strict';

// An expired claim can be refused before the periodic sweep (structured
// deadline error), or after it has been abandoned (exact invalid claim).
// The second answer is evidence only with the same expired epoch on disk.
export function assertExpiredGrantRefused(reply,{id,claimId,epoch,deadline,row}) {
  const error=reply?.error;
  assert.equal(typeof error,'string','old grant was accepted or no refusal returned');
  if(error==='invalid claim') {
    assert.equal(row?.claim_id,claimId,'not the same expired claim');
    assert.equal(row?.epoch,epoch,'not the same expired epoch');
    assert.equal(row?.state,'abandoned','generic error without the expiry sweep');
    assert.match(row?.abandon_reason??'',/^lease_expired(?::|$)/,'not an expiry abandonment');
    return;
  }
  let body;
  try { body=JSON.parse(error); }catch { assert.fail('unexpected grant refusal: '+error); }
  assert.equal(body.error,'lease_expired','unrelated refusal');
  assert.equal(body.request_id,id,'wrong request');
  assert.equal(body.lease_expires_at,deadline,'wrong expiry deadline');
}
