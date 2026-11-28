import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('an acknowledgement failure warns without retrying the publisher', () => {
  const root = mkdtempSync(join(tmpdir(), 'dalan-alert-uncertain-'));
  try {
    const bin = join(root, 'bin');
    const src = join(root, 'src');
    mkdirSync(bin);
    mkdirSync(src);
    const cli = join(bin, 'dot-alert.mjs');
    copyFileSync(new URL('../bin/dot-alert.mjs', import.meta.url), cli);
    writeFileSync(join(src, 'alerts.mjs'), [
      "import { appendFileSync } from 'node:fs';",
      'export async function publishAlert() {',
      "  appendFileSync(new URL('../published.txt', import.meta.url), 'published\\n');",
      "  throw new Error('synthetic acknowledgement lost');",
      '}',
    ].join('\n'));
    const result = spawnSync(process.execPath, [cli, 'fixture title', 'fixture message'], {
      cwd: root, encoding: 'utf8', timeout: 5_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(readFileSync(join(root, 'published.txt'), 'utf8'), 'published\n');
    assert.match(result.stderr, /Delivery unconfirmed; do not assume repeating this alert is deduplicated\./);
    assert.match(result.stderr, /synthetic acknowledgement lost/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
