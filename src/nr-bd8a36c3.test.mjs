import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { summarizeRejections, formatRejections } from './rejections.mjs';
import { runRouteSetup } from './route-setup.mjs';

test('recorded reason codes keep different refusal rules apart despite similar human wording', () => {
  const base = { kind: 'submit_rejected', at: '2026-12-01T10:00:00Z' };
  const lines = [
    { ...base, request_id: 'first', reason: 'Settings unavailable: missing', reason_codes: ['settings_missing'] },
    { ...base, request_id: 'second', reason: 'Settings unavailable: disabled', reason_codes: ['settings_disabled'] },
    { ...base, request_id: 'third', reason: 'Cannot load settings (missing)', reason_codes: ['settings_missing'] },
  ].map(row => JSON.stringify(row));
  const report = summarizeRejections(lines);
  assert.equal(report.refused, 3);
  assert.deepEqual(report.classes.map(row => [row.reason_codes, row.count]), [
    [['settings_missing'], 2], [['settings_disabled'], 1],
  ]);
});

test('ordinary rejection text shows stable codes for identical prose and keeps legacy prose', () => {
  const base = { kind: 'submit_rejected', at: '2026-12-01T10:00:00Z', reason: 'Settings unavailable' };
  const lines = [
    { ...base, request_id: 'first', reason_codes: ['settings_missing'] },
    { ...base, request_id: 'second', reason_codes: ['settings_disabled'] },
    { ...base, request_id: 'third' },
  ].map(row => JSON.stringify(row));
  const text = formatRejections(summarizeRejections(lines), { since: base.at, accepted: 1 });
  assert.equal(text.split('\n')[0], `submits since ${base.at}: 1 accepted, 3 refused (75%)`);
  assert.match(text, /Settings unavailable \[settings_missing\] \(1 requests\)/);
  assert.match(text, /Settings unavailable \[settings_disabled\] \(1 requests\)/);
  assert.match(text, /Settings unavailable \(1 requests\) e\.g\. Settings unavailable/);
});

test('rejection text rounds the refusal fraction before converting to percent', () => {
  const since = '2026-12-01T10:00:00Z';
  const lines = Array.from({ length: 5 }, (_, i) => JSON.stringify({
    kind: 'submit_rejected', at: since, request_id: `rounding-fixture-${i}`, reason: 'Settings unavailable',
  }));
  const text = formatRejections(summarizeRejections(lines), { since, accepted: 6 });
  assert.equal(text.split('\n')[0], `submits since ${since}: 6 accepted, 5 refused (46%)`);
});

test('rejection text keeps zero totals, count padding and multiple reason codes', () => {
  const since = '2026-12-01T10:00:00Z';
  assert.equal(formatRejections(summarizeRejections([]), { since, accepted: 0 }),
    `submits since ${since}: 0 accepted, 0 refused (n/a)`);
  const lines = Array.from({ length: 12 }, (_, i) => JSON.stringify({
    kind: 'submit_rejected', at: since, request_id: `fixture-${i}`,
    reason: 'Settings unavailable', reason_codes: ['settings_missing', 'settings_disabled'],
  }));
  const text = formatRejections(summarizeRejections(lines), { since, accepted: 4 });
  assert.equal(text.split('\n')[0], `submits since ${since}: 4 accepted, 12 refused (75%)`);
  assert.equal(text.split('\n')[1], '    12  Settings unavailable [settings_disabled, settings_missing] (12 requests) e.g. Settings unavailable');
});

test('setup without an available first action is not reported as an owner decline', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dalan-route-fixture-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const candidate = { providerId: 'fixture', setup: { state: 'pending', actions: [] }, configuration: { revision: 1 } };
  const gozar = {
    async readSetupOperation() { throw Object.assign(new Error('no saved operation'), { code: 'route_not_found' }); },
    async runSetupAction() { assert.fail('no setup effect should run'); },
  };
  await assert.rejects(runRouteSetup({ gozar, candidate, home, env: { XDG_CONFIG_HOME: home }, say: () => {} }),
    { code: 'setup_initial_action_unavailable' });
});
