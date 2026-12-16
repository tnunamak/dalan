// `dalan setup --client opencode` writes the shape OpenCode v2.5 reads: mcp.servers.<name>.
// Evidence: https://opencode.ai/config.json defines `mcp.servers` (object of local/remote configs) and marks direct
// `mcp.<name>` additionalProperties as deprecated; https://opencode.ai/docs/mcp-servers/ says "V2 does not place server
// names directly under `mcp`"; a v2.5.0 caller loaded Dalan only from the hand-written `mcp.servers.dalan` shape.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { mergeClientConfig } from '../src/requester-client-setup.mjs';
import { requesterClientProfile, serverEntry, renderFragment } from '../src/requester-client-profile.mjs';

const profile = requesterClientProfile('opencode');
const entry = serverEntry(profile, { env: {} });
const example = JSON.parse(fs.readFileSync(new URL('../integrations/harnesses/opencode/mcp.example.json', import.meta.url), 'utf8'));

test('the printed OpenCode fragment nests dalan under mcp.servers, as the shipped example does', () => {
  const printed = JSON.parse(renderFragment(profile, entry));
  assert.deepEqual(Object.keys(printed.mcp), ['servers']);
  assert.deepEqual(Object.keys(printed.mcp.servers), ['dalan']);
  assert.equal(printed.mcp.dalan, undefined);
  assert.equal(printed.mcp.servers.dalan.type, example.mcp.servers.dalan.type);
});

test('merging keeps the user\'s other keys and servers, and drops a stale legacy mcp.dalan', () => {
  const existing = JSON.stringify({
    theme: 'dark',
    mcp: { other: { type: 'local', command: ['x'] }, dalan: { type: 'local', command: ['old'] }, servers: { keep: { type: 'remote', url: 'https://e.example' } } },
  });
  assert.equal(mergeClientConfig(existing, profile, entry, 'opencode.json').action, 'conflict',
    'a legacy mcp.dalan that differs from ours may hold user edits; it is not dropped silently');
  const merged = mergeClientConfig(existing, profile, entry, 'opencode.json', { replaceExisting: true });
  const doc = JSON.parse(merged.text);
  assert.equal(doc.theme, 'dark');
  assert.deepEqual(doc.mcp.other, { type: 'local', command: ['x'] }, 'another legacy-shaped server is not ours to touch');
  assert.deepEqual(doc.mcp.servers.keep, { type: 'remote', url: 'https://e.example' });
  assert.deepEqual(doc.mcp.servers.dalan, entry);
  assert.equal(Object.hasOwn(doc.mcp, 'dalan'), false, 'no stale mcp.dalan beside the new entry');
});

test('a second merge is unchanged, and a stale entry alone forces a rewrite', () => {
  const first = mergeClientConfig('', profile, entry, 'f');
  assert.equal(mergeClientConfig(first.text, profile, entry, 'f').action, 'unchanged');
  const stale = JSON.parse(first.text); stale.mcp.dalan = { type: 'local', command: ['old'] };
  assert.equal(mergeClientConfig(JSON.stringify(stale), profile, entry, 'f').action, 'conflict');
  const again = mergeClientConfig(JSON.stringify(stale), profile, entry, 'f', { replaceExisting: true });
  assert.notEqual(again.action, 'unchanged');
  assert.equal(Object.hasOwn(JSON.parse(again.text).mcp, 'dalan'), false);
});

test('a legacy mcp.dalan equal to ours moves to mcp.servers without a conflict', () => {
  const moved = mergeClientConfig(JSON.stringify({ mcp: { dalan: entry } }), profile, entry, 'f');
  assert.equal(moved.action, 'added');
  const doc = JSON.parse(moved.text);
  assert.deepEqual(doc.mcp.servers.dalan, entry);
  assert.equal(Object.hasOwn(doc.mcp, 'dalan'), false);
});

test('duplicate dalan keys on the edited path are refused without --replace-existing', () => {
  const entryJson = JSON.stringify(entry);
  const handEdited = JSON.stringify({ type: 'local', command: ['hand-edited'] });
  // JSON.parse keeps only the last duplicate, so each file below parses as if it already held exactly our entry;
  // a rewrite would silently drop the hand-edited first entry.
  const dupLegacy = `{"mcp":{"dalan":${handEdited},"dalan":${entryJson},"servers":{"dalan":${entryJson}}}}`;
  const dupServers = `{"mcp":{"servers":{"dalan":${handEdited},"dalan":${entryJson}}}}`;
  for (const text of [dupLegacy, dupServers]) {
    assert.equal(mergeClientConfig(text, profile, entry, 'opencode.json').action, 'conflict',
      'a duplicate dalan key must not be silently dropped');
    assert.notEqual(mergeClientConfig(text, profile, entry, 'opencode.json', { replaceExisting: true }).action, 'conflict',
      '--replace-existing is the explicit consent to drop the earlier entry');
  }
});

test('a normal file without duplicate keys is unchanged in behaviour', () => {
  const normal = JSON.stringify({ theme: 'dark', mcp: { servers: { dalan: entry, keep: { type: 'remote', url: 'https://e.example' } } } });
  assert.equal(mergeClientConfig(normal, profile, entry, 'opencode.json').action, 'unchanged');
  // A duplicate key away from the path setup edits is not setup's to refuse.
  const elsewhere = `{"theme":"dark","theme":"light","mcp":{"servers":{"dalan":${JSON.stringify(entry)}}}}`;
  assert.equal(mergeClientConfig(elsewhere, profile, entry, 'opencode.json').action, 'unchanged');
});

test('a 10,000-deep unrelated array is refused with the depth limit named, never a stack overflow', () => {
  const deep = '['.repeat(10000) + ']'.repeat(10000);
  const text = `{"unrelated":${deep},"mcp":{"servers":{"dalan":${JSON.stringify(entry)}}}}`;
  assert.throws(
    () => mergeClientConfig(text, profile, entry, 'opencode.json'),
    error => !(error instanceof RangeError) && /512/.test(error.message) && /deep|depth|nested/i.test(error.message),
    'too-deep config must get a clear refusal naming the limit, not crash',
  );
  // Also with --replace-existing: the rewrite itself must not overflow either.
  assert.throws(() => mergeClientConfig(text, profile, entry, 'opencode.json', { replaceExisting: true }), /512/);
});

test('duplicate detection still works beside a deep unrelated subtree the scanner only skips', () => {
  const deep = '['.repeat(200) + '"]}\\""' + ']'.repeat(200);
  const handEdited = JSON.stringify({ type: 'local', command: ['hand-edited'] });
  const text = `{"unrelated":${deep},"mcp":{"servers":{"dalan":${handEdited},"dalan":${JSON.stringify(entry)}}}}`;
  assert.equal(mergeClientConfig(text, profile, entry, 'opencode.json').action, 'conflict');
});
