import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = file => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const registry = read('./test-segments.json');
const timing = 'node --test scripts/request-log-material-test.mjs';
const deterministic = 'node --test scripts/request-log-ratio-test.mjs';

test('default excludes the timed command and keeps the deterministic command', () => {
  assert.ok(registry.includes(deterministic), 'register the deterministic request-log selector');
  assert.ok(!registry.some(command => command.includes('scripts/request-log-material-test.mjs')));
  assert.equal(read('../package.json').scripts['test:perf'], timing);
});

for (const [ratio, expected] of [[8.34, false], [4.9, true], [16, false], [8, false]]) {
  test(`request-log ratio ${ratio} under exclusive limit 8`, async () => {
    let helper;
    await assert.doesNotReject(async () => { helper = await import('./request-log-ratio.mjs'); });
    assert.equal(helper.scanIsLinear(ratio, 8), expected);
  });
}

// Keep deterministic material/redaction coverage in the default selector.
// On the old registry the explicit registry assertion fails without running timing.
if (registry.includes(deterministic)) {
  await import('./request-log-material-test.mjs');
}
