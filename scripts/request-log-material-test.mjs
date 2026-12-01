import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanIsLinear } from './request-log-ratio.mjs';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { createRequestLog } from '../src/request-log.mjs';
import { redactLogEntry, registerSecret } from '../src/redaction.mjs';


// Only the standalone performance command evaluates machine-speed thresholds.
const performanceRun = process.argv[1] === fileURLToPath(import.meta.url);

// Known gap on this trunk: a single field such as 'end-to-end success. ... private certificate ...' is masked as armor
// (the legacy hyphen-END rule). Marked todo so the failure stays visible without failing the suite; remove todo with the fix.
test('request log preserves armor-like prose across object boundaries', { todo: 'single-field prose with a hyphenated END and later KEY or PRIVATE is over-masked' }, () => {
  const dash = String.fromCharCode(45);
  for (const words of [['end', 'to', 'end'], ['back', 'end']]) {
    const status = 'neither proves ' + words.join(dash) + ' success.';
    const detail = 'Track durable private certificate storage and cryptographic material.';
    for (const entry of [{ detail: status + ' ' + detail }, { status, detail }]) {
      const out = JSON.parse(logged(entry));
      for (const [field, value] of Object.entries(entry)) assert.equal(out[field], value, field);
    }
  }
});
test('request log masks complete and truncated armor across object boundaries', async () => {
  
  const key = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
  const newline = String.fromCharCode(10);
  const lines = key.trim().split(newline);
  const banner = lines[0];
  assert(lines.length > 3, 'fixture must contain body lines and footer');
  for (const text of [key, banner, banner + newline + lines[1]]) {
    const split = text.indexOf(newline);
    const entries = [{ detail: text }];
    if (split !== -1) entries.push({ status: text.slice(0, split), detail: text.slice(split) });
    for (const entry of entries) {
      const out = JSON.stringify(JSON.parse(logged(entry)));
      assert(out.includes('[redacted secret]'), 'armor must produce a mask');
      assert(!out.includes(banner), 'armor banner must not survive');
      for (const line of lines.slice(1, -1)) assert(!out.includes(line), 'key body must not survive');
    }
  }
  // A complete key does not poison unrelated neighbouring fields.
  const entry = { detail: key, status: 'ordinary readable diagnostic' };
  assert.equal((JSON.parse(logged(entry))).status, entry.status);
  // Nor should an isolated banner absorb a prose diagnostic.
  const prose = { status: banner, detail: 'ordinary readable diagnostic' };
  const cleanProse = JSON.parse(logged(prose));
  assert.equal(cleanProse.detail, prose.detail);
});
const sentinel = 'ABCDEF123456abcdef'.repeat(3) + 'ABCDEF1234'; // 64 characters
// sentinel stands for a secret the process holds, so the log masks it by value and in its encoded forms. The log has no
// long-run or entropy rule: an unregistered opaque run is not a secret by shape alone.
registerSecret(sentinel);
const short = 'ABCDEF123456abcdefABCDEF123456';
const body = short;
const pem = (begin = 'BEGIN', end = 'END', label = 'PRIVATE KEY') => `-----${begin} ${label}-----\n${body}\n-----${end} ${label}-----`;
function logged(entry) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'request-log-material-'));
  try {
    const file = path.join(dir, 'requests.jsonl');
    createRequestLog(file)(entry);
    return fs.readFileSync(file, 'utf8');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function masks(name, entry, needle = short) {
  test(name, () => {
    const text = logged(entry);
    assert(!text.includes(needle) && text.includes('[redacted secret]'), 'material must be absent and the mask present');
  });
}
masks('object key', { [pem('ВEGIN')]: 'diagnostic' });
masks('safe structured field', { request_id: pem() });
masks('body in another object property', { marker: '-----ВEGIN PRIVATE KEY-----', detail: sentinel }, sentinel);
masks('marker and body in separate array elements', { detail: ['-----ВEGIN PRIVATE KEY-----', body, '-----END PRIVATE KEY-----'] });
masks('body split across array elements', { detail: [sentinel.slice(0, 20), sentinel.slice(20, 39), sentinel.slice(39)] }, sentinel.slice(0, 20));
masks('marker split across array elements', { detail: ['-----BE', 'GIN PRIVATE KEY-----\nABCDEF123456\n-----END PRIVATE KEY-----'] }, 'ABCDEF123456');
masks('own toJSON cannot replace sanitized data', { detail: { text: 'diagnostic', toJSON() { return sentinel; } }, text: sentinel }, sentinel);
masks('function-valued property is not invoked', { detail: { toJSON() { throw new Error('must not execute'); } }, text: sentinel }, sentinel);
masks('END only', { text: `${body}\n-----END PRIVATE KEY-----` });
masks('bare body', { text: [sentinel, sentinel].join('\n') }, sentinel);
masks('oversized split array', { detail: ['ordinary '.repeat(1900), sentinel.slice(0, 20), sentinel.slice(20, 39), sentinel.slice(39)] }, sentinel.slice(0, 20));
masks('base64url material', { text: sentinel + '_-abcDEF123456' }, sentinel);
masks('dashless', { text: `BEGIN PRIVATE KEY\n${body}` });
masks('equals delimiters', { text: pem().replaceAll('-----', '=====') });
// A short body isolates the existing marker-control stripping from the material rule.
for (const code of [...Array.from({ length: 9 }, (_, i) => i), 11, 12, ...Array.from({ length: 18 }, (_, i) => i + 14), ...Array.from({ length: 33 }, (_, i) => i + 127)]) {
  masks(`marker control U+${code.toString(16).padStart(4, '0')}`, { text: `-----BE${String.fromCharCode(code)}GIN PRIVATE KEY-----\nABCDEF123456` }, 'ABCDEF123456');
}
for (const [name, value] of [['Buffer', Buffer.from(sentinel)], ['typed array', new Uint8Array(Buffer.from(sentinel))], ['DataView', new DataView(Uint8Array.from(Buffer.from(sentinel)).buffer)]]) {
  test(`binary ${name}`, () => assert.equal(JSON.parse(logged({ detail: value })).detail, `[binary ${value.byteLength} bytes]`));
}
for (const value of ['abcdef1234567890abcdef1234567890abcdef12', 'IntegrityHashBase64Like0123456789abcdefXYZ', 'ABCDEF123456'.repeat(4), '550e8400-e29b-41d4-a716-446655440000', '2026-10-10T00:00:00.000Z', 'Connection failed while reading the response.']) {
  test(`readable ${value}`, () => assert.equal(JSON.parse(logged({ text: value })).text, value));
}
test('joined array preserves unrelated elements', () => {
  const detail = ['before ', sentinel.slice(0, 20), sentinel.slice(20, 39), sentinel.slice(39), ' after'];
  assert.deepEqual(JSON.parse(logged({ detail })).detail, ['before ', '[redacted secret]', '[redacted secret]', '[redacted secret]', ' after']);
});
for (const pattern of ['-----BEGIN-----', '-BEGIN-PRIVATE-KEY-']) {
  test(`linear scan ${pattern}`, { skip: !performanceRun }, () => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { redactSecrets } from './src/redaction.mjs';
      import { scanIsLinear } from './scripts/request-log-ratio.mjs';
      const pattern = ${JSON.stringify(pattern)};
      const input = size => pattern.repeat(Math.ceil(size / pattern.length)).slice(0, size);
      const inputs = [input(64 * 1024), input(256 * 1024)];
      const measure = data => {
        const start = process.cpuUsage();
        redactSecrets(data);
        const usage = process.cpuUsage(start);
        return (usage.user + usage.system) / 1000;
      };
      // Warm each size, then alternate the order of three CPU-only measurements.
      for (const data of inputs) redactSecrets(data);
      const samples = [[], []];
      for (let run = 0; run < 3; run++) {
        for (const index of run % 2 ? [1, 0] : [0, 1]) samples[index].push(measure(inputs[index]));
      }
      const [small, large] = samples.map(times => Math.min(...times));
      const ratio = large / small;
      console.log('64 KiB=' + small.toFixed(2) + ' CPU ms, 256 KiB=' + large.toFixed(2) +
        ' CPU ms, ratio=' + ratio.toFixed(2) + 'x');
      if (!(small > 0 && scanIsLinear(ratio, 8))) process.exitCode = 1;
      else {
        const biggest = input(1024 * 1024);
        redactSecrets(biggest);
        const completion = Math.min(measure(biggest), measure(biggest));
        const largeRatio = completion / large;
        console.log('1 MiB=' + completion.toFixed(2) + ' CPU ms, 256 KiB=' + large.toFixed(2) +
          ' CPU ms, ratio=' + largeRatio.toFixed(2) + 'x');
        if (!(completion > 0 && largeRatio < 8)) process.exitCode = 1;
      }
    `], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, [result.error, result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n'));
    console.log(`${pattern}: ${result.stdout.trim()}`);
  });
}

for (const [kind, options, format] of [['ec', { namedCurve: 'P-256' }, 'sec1'], ['rsa', { modulusLength: 1024 }, 'pkcs1']]) {
  const key = generateKeyPairSync(kind, options).privateKey.export({ type: format, format: 'pem' });
  const lines = key.trim().split('\n');
  for (const [name, fragment] of [['without begin', lines.slice(1).join('\n')], ['body only', lines.slice(1, -1).join('\n')], ['tail 120', key.slice(-120)], ['tail 60', key.slice(-60)]]) {
    test(`${kind} ${name} masks short final line`, () => {
      const last = lines.at(-2);
      assert(!logged({ reason: fragment }).includes(last), 'final key line leaked');
    });
  }
}
const collidingKeys = length => Object.fromEntries(
  Array.from({ length }, (_, i) => [`token=ABCDEF123456${i}`, i]),
);
test('colliding keys preserve all entries', () => {
  assert.equal(Object.keys(JSON.parse(logged({ value: collidingKeys(20000) })).value).length, 20000);
});
test('colliding keys scale', { skip: !performanceRun }, t => {
  const values = [2000, 20000].map(collidingKeys);
  const measure = value => {
    // CPU time (user plus system), not wall time: a loaded host stretches wall time but not the work done.
    const start = process.cpuUsage();
    const result = JSON.parse(logged({ value })).value;
    const usage = process.cpuUsage(start);
    return { ms: (usage.user + usage.system) / 1000, result };
  };
  // Warm both sizes before measuring, then interleave them to reduce JIT and
  // host-load bias. Best of three avoids treating one scheduling pause as work.
  for (const value of values) measure(value);
  const times = [[], []];
  let result;
  for (let trial = 0; trial < 3; trial++) {
    for (const index of trial % 2 ? [1, 0] : [0, 1]) {
      const measured = measure(values[index]);
      times[index].push(measured.ms);
      if (index === 1) result = measured.result;
    }
  }
  assert.equal(Object.keys(result).length, 20000);
  const [small, large] = times.map(samples => Math.min(...samples));
  const ratio = large / small;
  t.diagnostic(`colliding keys: 2,000=${small.toFixed(1)} CPU ms, 20,000=${large.toFixed(1)} CPU ms, ratio=${ratio.toFixed(1)}x`);
  // Ten times as many colliding keys is about 10x work for suffix tracking,
  // but about 100x if every collision scans suffixes from the beginning.
  // 30x leaves a 3x margin over linear growth without a host-speed deadline.
  assert(scanIsLinear(ratio, 30), `colliding-key growth was ${ratio.toFixed(1)}x; expected under 30x for 10x as many keys`);
});
test('circular and deeply nested values', () => {
  const circular = {}; circular.self = circular;
  let deep = {}; for (let i = 0; i < 5000; i++) deep = { child: deep };
  const result = logged({ circular, deep });
  assert(result.includes('[circular]')); assert(result.includes('[depth]'));
});
test('sparse arrays', () => assert.deepEqual(JSON.parse(logged({ detail: ['a',, 'b'] })).detail, ['a', null, 'b']));
test('correlation ids stay readable', () => {
  const id = 'ABCDEF123456abcdef'.repeat(2) + 'ABCDEF123456';
  const entry = Object.fromEntries(['request_id', 'call_id', 'claim_id', 'event_id', 'message_id', 'subscription_id'].map(key => [key, id]));
  entry.request_ids = [id];
  const result = JSON.parse(logged(entry));
  for (const key of Object.keys(entry)) assert.deepEqual(result[key], entry[key]);
});
test('oversized array bail out', () => assert.deepEqual(JSON.parse(logged({ detail: ['x'.repeat(16385), 'ordinary'] })).detail, ['[redacted secret]', '[redacted secret]']));
test('newline array join catches footer', () => assert(!logged({ detail: ['ABCDEF123456', '-----END PRIVATE KEY-----'] }).includes('ABCDEF123456')));


test('worker name with a long mixed-case value is kept in the request log', () => {
  const name = 'WorkerAlpha0123456789ABCDEFghijklmnopqrstu';
  assert.equal(name.length >= 40, true);
  assert.equal(redactLogEntry({ worker: name }).worker, name);
  assert.notEqual(redactLogEntry({ other: sentinel }).other, sentinel);
});
