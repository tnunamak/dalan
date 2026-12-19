import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

// Source-only guard: no fixture file, terminal, handoff or approval action is exercised.
test('installed confirmation defaults to terminal or authenticated parent only',()=>{
  const source=fs.readFileSync(new URL('../src/human-confirmation.mjs',import.meta.url),'utf8');
  const defaults=source.slice(source.indexOf('export const humanSeam'),source.indexOf('export const shortOf'));
  assert.match(defaults,/Boolean\(process.stdin.isTTY && process.stdout.isTTY\) \|\| parentHandoff\(env\)/);
  assert.match(defaults,/if \(parentHandoff\(env\)\) return expected;/);
  assert.doesNotMatch(defaults,/readFile|existsSync|process\.env\./);
  const pkg=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8'));
  assert.ok(pkg.files.includes('!src/test-support/'));
});
