#!/usr/bin/env node
// The publisher's credential never reaches a worker (v3:467). Three facts, checked without a network:
// 1. Nothing the bridge serves to workers imports the publisher (the push and draft code), directly or through another module.
// 2. No worker tool publishes, pushes or opens a pull request.
// 3. A lent run unsets the owner's GitHub token and ssh agent from what the user service manager passes it, and refuses to start
//    if one got through.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PUBLISHER_CREDENTIAL_ENV, maskedCredentials, credentialMaskProperties } from '../src/lent-run.mjs';
import { isolationFailure } from '../src/lent-wrapper.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const at = rel => path.join(repo, rel);
const PUBLISHER = ['src/patch-apply.mjs', 'src/acp-bridge.mjs', 'src/steward-cli.mjs', 'src/steward.mjs'].map(at);
const WORKER_FACING = ['src/server.mjs', 'src/tool-registry.mjs'].map(at);
const importsOf = file => [...fs.readFileSync(file, 'utf8').matchAll(/(?:^|[\s;])(?:import|export)\s[^'"`;]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)|^import\s+['"](\.{1,2}\/[^'"]+)['"]/gm)]
  .map(m => path.resolve(path.dirname(file), m[1] ?? m[2] ?? m[3]));
const parent = new Map(), seen = new Set();
const walk = file => { if (seen.has(file) || !fs.existsSync(file)) return; seen.add(file); for (const next of importsOf(file)) { if (!parent.has(next)) parent.set(next, file); walk(next); } };
WORKER_FACING.forEach(walk);
assert.ok(seen.size > 50, 'the import walk reached the bridge modules (' + seen.size + ')');
for (const file of PUBLISHER) {
  const chain = []; for (let f = file; f; f = parent.get(f)) chain.push(path.relative(repo, f));
  assert.ok(!seen.has(file), 'a worker-facing module reaches the publisher: ' + chain.join(' <- '));
}
// The walk itself must see a dynamic import, or a lazy import(...) of the publisher would slip past it.
assert.deepEqual(importsOf(at('src/steward-cli.mjs')).some(f => f === at('src/steward.mjs') || f === at('src/patch-apply.mjs')), true);

const workerTools = [...fs.readFileSync(at('src/server.mjs'), 'utf8').matchAll(/\{\s*name:'([a-z_]+)'/g)].map(m => m[1]);
assert.ok(workerTools.includes('claim') && workerTools.includes('finish'), 'the worker tool list was read');
assert.deepEqual(workerTools.filter(name => /publish|materiali[sz]e|push|pull_request|draft|merge/.test(name)), [], 'no worker tool publishes');

for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK']) assert.ok(PUBLISHER_CREDENTIAL_ENV.includes(key), key + ' is masked');
assert.deepEqual(credentialMaskProperties({}), ['UnsetEnvironment=' + PUBLISHER_CREDENTIAL_ENV.join(' ')]);
assert.deepEqual(maskedCredentials({ GH_TOKEN: 'lent-on-purpose' }).includes('GH_TOKEN'), false, 'an owner who lends a token keeps it');
const expect = { unset: maskedCredentials({}) };
assert.equal(isolationFailure(expect, { env: { PATH: '/usr/bin' } }), null);
assert.match(isolationFailure(expect, { env: { PATH: '/usr/bin', SSH_AUTH_SOCK: '/run/agent' } }), /publisher credential is still in the environment \(SSH_AUTH_SOCK\)/);
// M-049: publisher.json must carry every Amendment 4 field, bind the reserved namespace, and never carry a secret.
{
  const { readPublisherCredential, publisherAttestationFile, publisherAttestationProblem } = await import('../src/publisher-credential.mjs');
  const { installFixturePublisher } = await import('./lib/publisher-fixture.mjs');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-attestation-')));
  try {
    const grantFile = path.join(root, 'materialize.json');
    installFixturePublisher(grantFile);
    const file = publisherAttestationFile(grantFile);
    const good = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(readPublisherCredential(grantFile), 'a complete attestation is accepted');
    const rejects = (label, mutate) => {
      const value = structuredClone(good); mutate(value);
      fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
      assert.equal(readPublisherCredential(grantFile), null, label);
      return publisherAttestationProblem(grantFile);
    };
    // R-126: an attestation that fails names the field (never its value), so an owner with an older publisher.json knows what to add.
    assert.equal(publisherAttestationProblem(grantFile), null, 'a valid attestation has no failing field');
    for (const field of ['service', 'custody', 'principal', 'credential_kind', 'credential_id', 'generation', 'repositories', 'permissions', 'reserved_namespace'])
      assert.equal(rejects('missing ' + field + ' is refused', v => { delete v[field]; }), field);
    assert.equal(rejects('wrong reserved_namespace is refused', v => { v.reserved_namespace = 'refs/heads/dalan/'; }), 'reserved_namespace');
    const named = rejects('a secret field is refused', v => { v.token = 'fixture-secret'; });
    assert.match(named, /unknown field "token"/); assert.doesNotMatch(named, /fixture-secret/, 'the value is never named');
    rejects('an unknown field is refused', v => { v.extra = true; });
    rejects('permissions of the wrong type is refused', v => { v.permissions = 'write'; });
    rejects('empty permissions is refused', v => { v.permissions = []; });
    fs.writeFileSync(file, JSON.stringify({ ...good, commit_email: 'fixture@example.invalid' }), { mode: 0o600 });
    assert.ok(readPublisherCredential(grantFile), 'the documented optional commit_email stays accepted');
    // lb91-094: a key that does not read as a short field name (a token pasted as a key) is never echoed.
    const tokenKey = 'ghp_' + 'Ab1Cd2Ef3Gh4'.repeat(3);
    assert.equal(rejects('a token used as a key is refused', v => { v[tokenKey] = 1; }), 'unknown field');
    assert.equal(rejects('a long key is refused', v => { v['x'.repeat(33)] = 1; }), 'unknown field');
    // lb91-093: a publisher.json that is there but unusable is named as such, never reported as missing.
    fs.writeFileSync(file, '{not json', { mode: 0o600 });
    assert.equal(publisherAttestationProblem(grantFile), 'publisher.json (not valid JSON)');
    fs.writeFileSync(file, ' '.repeat(16 * 1024 + 1), { mode: 0o600 });
    assert.equal(publisherAttestationProblem(grantFile), 'publisher.json (larger than 16 KiB)');
    fs.writeFileSync(file, JSON.stringify(good), { mode: 0o600 });
    assert.equal(publisherAttestationProblem(grantFile), null, 'the valid file is accepted again');
    if (typeof process.getuid === 'function') {
      fs.chmodSync(file, 0o644);
      assert.equal(readPublisherCredential(grantFile), null, 'a group-readable attestation is refused');
      assert.equal(publisherAttestationProblem(grantFile), 'publisher.json (not owner-only, mode 0600)');
      fs.chmodSync(file, 0o600);
    }
    fs.rmSync(file); fs.mkdirSync(file);
    assert.equal(publisherAttestationProblem(grantFile), 'publisher.json (not a regular file)');
    fs.rmSync(file, { recursive: true });
    assert.equal(publisherAttestationProblem(grantFile), null, 'an absent publisher.json is not installed, not a problem');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
console.log('publisher custody: ok');
