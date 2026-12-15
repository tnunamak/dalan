// W4-50: the five ordered offline gates of the W4 build plan run in CI, in the plan's order (v3 "Build sequence, not
// execution"). The plan lists each gate's CI commands; scripts/test-segments.json is the manifest that
// scripts/hosted-test-shards.mjs shards across runners. Hosted sharding balances by timing, so manifest order is not the
// execution order on a runner; the manifest file records the plan's order and this test enforces it, with presence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');

// Gates in plan order: [{gate, commands}] from each "## N." section's "**CI commands:**" line.
export function planGates(plan) {
  const gates = [];
  for (const section of plan.split(/^## (?=\d+\. )/m).slice(1)) {
    const gate = Number(section.match(/^(\d+)\./)[1]);
    const line = section.match(/^\*\*CI commands:\*\* (.+)$/m);
    if (!line) continue;
    gates.push({ gate, commands: [...line[1].matchAll(/`([^`]+)`/g)].map(m => m[1]) });
  }
  return gates;
}

// Problems: a gate with no commands, a command absent from the manifest, or a gate that starts before the previous gate ends.
export function gateProblems(gates, manifest) {
  const problems = [];
  if (gates.length !== 5 || gates.some((g, i) => g.gate !== i + 1)) problems.push(`the plan must name gates 1 to 5 in order, found ${gates.map(g => g.gate)}`);
  let previousEnd = -1, previousGate = null;
  for (const { gate, commands } of gates) {
    if (!commands.length) problems.push(`gate ${gate} names no command`);
    const at = commands.map(c => manifest.indexOf(c));
    commands.forEach((c, i) => { if (at[i] < 0) problems.push(`gate ${gate} command is missing from the manifest: ${c}`); });
    if (at.every(i => i >= 0) && commands.length) {
      if (Math.min(...at) < previousEnd) problems.push(`gate ${gate} is out of order: it runs before gate ${previousGate} ends`);
      previousEnd = Math.max(previousEnd, Math.max(...at)); previousGate = gate;
    }
  }
  return problems;
}

const gates = planGates(read('docs/design/build-plan-w4.md'));
const manifest = JSON.parse(read('scripts/test-segments.json'));

test('the plan names five gates with parseable commands', () => {
  assert.deepEqual(gates.map(g => g.gate), [1, 2, 3, 4, 5]);
  for (const g of gates) assert.ok(g.commands.length && g.commands.every(c => /^node --test scripts\/w4-[\w-]+\.test\.mjs$/.test(c)), `gate ${g.gate}: ${g.commands}`);
});

test('every W4 gate runs in the CI manifest, in the plan order', () => {
  assert.deepEqual(gateProblems(gates, manifest), []);
});

test('a gate command removed from the manifest is a problem', () => {
  for (const g of gates) for (const command of g.commands) {
    const broken = manifest.filter(c => c !== command);
    assert.deepEqual(gateProblems(gates, broken), [`gate ${g.gate} command is missing from the manifest: ${command}`]);
  }
});

test('two gates swapped in the manifest are a problem', () => {
  const swap = (a, b) => { const m = [...manifest], i = m.indexOf(a), j = m.indexOf(b); [m[i], m[j]] = [m[j], m[i]]; return m; };
  const firsts = gates.map(g => g.commands[0]);
  for (const [a, b] of [[0, 1], [1, 2], [2, 4], [0, 4]]) {
    const problems = gateProblems(gates, swap(firsts[a], firsts[b]));
    assert.ok(problems.some(p => /out of order/.test(p)), `gates ${a + 1} and ${b + 1} swapped: ${problems}`);
  }
});

test('a gate with no command is a problem', () => {
  assert.ok(gateProblems([{ gate: 1, commands: [] }], manifest).some(p => /names no command/.test(p)));
});
