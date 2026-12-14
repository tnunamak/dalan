import test from 'node:test';
import assert from 'node:assert/strict';
import { artifactSecretRule } from '../src/redaction.mjs';

const key = Buffer.from('-----BEGIN PRIVATE KEY-----\n' + 'A'.repeat(40) + '\n-----END PRIVATE KEY-----');

test('artifact scanner accepts a plain Uint8Array', () => {
  assert.equal(artifactSecretRule(new Uint8Array(key)), 'private_key_armor');
});

test('artifact scanner detects a fresh token encoded as base64', () => {
  const token = Buffer.from('ghp_' + 'x'.repeat(36)).toString('base64');
  assert.equal(artifactSecretRule(Buffer.from(token)), 'token_format');
});
