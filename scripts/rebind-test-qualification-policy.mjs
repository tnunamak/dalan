// Rebind the existing lane decisions to a changed manifest. This never
// qualifies a new or changed command: the existing reviewed commands must match exactly.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const [previousManifest, currentManifest, currentPolicy, ...extra] = process.argv.slice(2);
assert(previousManifest && currentManifest && currentPolicy && !extra.length,
  'usage: rebind-test-qualification-policy.mjs PREVIOUS_MANIFEST CURRENT_MANIFEST POLICY');
const previous = readFileSync(previousManifest, 'utf8');
const current = readFileSync(currentManifest, 'utf8');
const policy = JSON.parse(readFileSync(currentPolicy, 'utf8'));
const sha256 = text => createHash('sha256').update(text).digest('hex');
assert.equal(sha256(previous), policy.manifest_sha256, 'previous manifest does not match the reviewed policy');
const before = JSON.parse(previous);
const after = JSON.parse(current);
for (const commands of [before, after]) {
  assert(Array.isArray(commands) && commands.length && commands.every(command => typeof command === 'string' && command.trim()),
    'test manifest must contain commands');
}
const ordinals = new Map();
for (const [index, command] of after.entries()) {
  ordinals.set(command, ordinals.has(command) ? null : index + 1);
}

const seen = new Set();
const updated = new Set();
for (const lane of ['host', 'local', 'loopback']) {
  assert(Array.isArray(policy[lane]), `invalid qualification lane: ${lane}`);
  policy[lane] = policy[lane].map(ordinal => {
    assert(Number.isInteger(ordinal) && ordinal >= 1 && ordinal <= before.length && !seen.has(ordinal),
      `invalid or repeated previous ordinal ${ordinal}`);
    seen.add(ordinal);
    const next = ordinals.get(before[ordinal - 1]);
    assert(next && !updated.has(next), `review removed, changed, or ambiguous ${lane} command at ordinal ${ordinal}: ${before[ordinal - 1]}`);
    updated.add(next);
    return next;
  });
}
policy.manifest_sha256 = sha256(current);
process.stdout.write(JSON.stringify(policy, null, 2) + '\n');
