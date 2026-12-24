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
const beforeNames = new Set(before), afterNames = new Set(after);
assert.equal(beforeNames.size,before.length,'duplicate previous manifest command');
assert.equal(afterNames.size,after.length,'duplicate current manifest command');
const seen = new Set();
for (const lane of ['host','local','loopback']) {
  assert(Array.isArray(policy[lane]), `invalid qualification lane: ${lane}`);
  for (const command of policy[lane]) {
    assert(beforeNames.has(command) && !seen.has(command), `invalid or repeated reviewed command: ${command}`);
    assert(afterNames.has(command), `review removed or changed ${lane} command: ${command}`);
    seen.add(command);
  }
}
policy.manifest_sha256 = sha256(current);
process.stdout.write(JSON.stringify(policy,null,2) + '\n');
