import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalJson } from '../protocol/canonical.mjs';

test('writes object keys in code-unit order even when they look like array indices', () => {
  assert.equal(canonicalJson({ a: 3, '10': 2, '2': 1 }), '{"10":2,"2":1,"a":3}');
  assert.equal(canonicalJson({ '2': 1, '01': 3, '0': 2 }), '{"0":2,"01":3,"2":1}');
});

test('applies ordering inside objects and arrays without reordering array entries', () => {
  assert.equal(
    canonicalJson({ z: [3, { '2': 'two', '10': 'ten' }, null], a: { z: true, a: false } }),
    '{"a":{"a":false,"z":true},"z":[3,{"10":"ten","2":"two"},null]}',
  );
});

test('keeps existing primitive quoting and validation rules', () => {
  const data = { z: [true, null, 'line\n"quoted"'], a: -0 };
  assert.equal(canonicalJson(data), JSON.stringify({ a: 0, z: data.z }));
  assert.throws(() => canonicalJson([, 0], 'not_canonical'), { code: 'not_canonical' });
  const recursive = {};
  recursive.self = recursive;
  assert.throws(() => canonicalJson(recursive), { code: 'invalid_json' });
});
