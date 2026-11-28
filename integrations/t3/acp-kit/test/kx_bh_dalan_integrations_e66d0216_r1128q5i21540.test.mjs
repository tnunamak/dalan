import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIdentity } from '../src/t3-envelope.mjs';

test('reusing a caller-provided stateful matcher does not change task identity', () => {
  for (const flag of ['g', 'y']) {
    const idPattern = new RegExp('^id_[a-z0-9]{8}$', flag);
    const options = { prefix: 'fixture-request', idPattern };
    const text = '[fixture-request:id_12345678]\nReview the fixture.';
    assert.equal(parseIdentity(text, options).id, 'id_12345678');
    assert.equal(parseIdentity(text, options).id, 'id_12345678');
    assert.equal(idPattern.lastIndex, 0);
    assert.equal(parseIdentity('[fixture-request:wrong]\nReview.', options).id, null);
  }
});
