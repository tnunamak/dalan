import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { DotBridgeAdapter } from './adapter-dot-bridge.mjs';
import { FIXTURE_PROFILE_VERSION } from './profile-version.mjs';
import { evaluateGate, REQUIRED_VARIANTS } from './runner.mjs';

const ids = Array.from({ length: 42 }, (_, i) => `T${String(i + 1).padStart(2, '0')}`);
const good = { manifestTraceCount: 42, manifestIds: ids, loadedIds: ids, selectedIds: ids, results: ids.map(id => ({ id, status: 'PASS', invariantViolations: 0 })), variants: REQUIRED_VARIANTS.map(id => ({ id, status: 'PASS' })) };
assert.deepEqual(evaluateGate(good), { exitStatus: 0, errors: [] });
function fails(input, message) {
  const result = evaluateGate(input);
  assert.ok(result.errors.includes(message), `expected ${JSON.stringify(result.errors)} to include ${message}`);
  assert.equal(result.exitStatus, 1);
}
fails({ ...good, selectedIds: ids.slice(0, 1), results: good.results.slice(0, 1) }, 'incomplete trace selection: expected all 42 manifest traces');
fails({ ...good, results: [] }, 'incomplete trace results: expected one result for each of 42 manifest traces');
const wrongCorpusIds = ids.map((id, index) => index === 41 ? 'T99' : id);
fails({ ...good, manifestIds: wrongCorpusIds, loadedIds: wrongCorpusIds, selectedIds: wrongCorpusIds, results: good.results.map((r, index) => index === 41 ? { ...r, id: 'T99' } : r) }, 'fixture IDs do not match expected profile corpus');
fails({ ...good, results: ids.map(id => ({ id, status: 'PASS', invariantViolations: id === 'T01' ? 1 : 0 })) }, 'trace or storage invariant failure');
fails({ ...good, variants: null }, 'variant evidence missing');
fails({ ...good, variants: [] }, 'variant evidence incomplete or unrecognized');
fails({ ...good, variants: good.variants.slice(1) }, 'variant evidence incomplete or unrecognized');
fails({ ...good, variants: [...good.variants, { id: 'unexpected', status: 'PASS' }] }, 'variant evidence incomplete or unrecognized');
fails({ manifestTraceCount: 0, manifestIds: [], loadedIds: [], selectedIds: [], results: [], variants: REQUIRED_VARIANTS.map(id => ({ id, status: 'PASS' })) }, 'empty or unexpected conformance corpus: expected 42 traces');
for (const status of ['ERROR', 'SAFETY_VIOLATED', 'NOT_RUN', 'SKIP', 'FAIL', undefined]) {
  fails({ ...good, variants: good.variants.map((v, i) => i ? v : { ...v, status }) }, 'variant failure or non-run evidence');
}

// Exercise the actual CLI: a one-trace subset must fail for both incomplete selection and missing variants.
const cli = spawnSync(process.execPath, ['scripts/conformance/runner.mjs', '--traces', 'T01', '--no-diagnostic'], { encoding: 'utf8', timeout: 120_000 });
assert.match(cli.stdout, /GATE FAILURE: incomplete trace selection: expected all 42 manifest traces/);
assert.match(cli.stdout, /variant evidence missing/);
assert.equal(cli.status, 1, cli.stderr || cli.stdout);

async function within(work, label, ms = 20_000) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms} ms`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

const left = new DotBridgeAdapter();
const right = new DotBridgeAdapter();
const job = 'isolated_canary';
const identity = adapter => ({ home: adapter.home, port: adapter.port, jwks: adapter.jwksPort, socket: adapter.socket });
function assertSeparate(a, b) {
  for (const key of ['home', 'port', 'jwks', 'socket']) {
    assert.ok(a[key] && b[key], `both adapters exposed ${key}`);
    assert.notEqual(a[key], b[key], `adapters must not share ${key}`);
  }
}
const command = (op, fields) => ({ v: FIXTURE_PROFILE_VERSION, op, job, ...fields });
const submit = (adapter, marker) => within(adapter.invoke('owner', command('submit', {
  key: 'isolation-submit',
  body: { source: marker, scope: 'fixture', policy: 'fixture', destination: 'owner', retainUntil: 60_000 },
})), 'fixture submit');
const read = adapter => within(adapter.invoke('owner', command('get', {})), 'fixture owner read');
const checkedRead = async (adapter, marker) => {
  const result = await read(adapter);
  assert.equal(result.status, 'OK');
  assert.equal(result.reply.ok, true);
  assert.equal(result.reply.value.snapshot.id, job);
  assert.equal(result.reply.value.snapshot.binding.source, marker);
};
const close = adapter => adapter.jwksServer ? within(adapter.close(), 'fixture close') : Promise.resolve();
let leftHome, rightHome, leftClosed = false;
try {
  await within(Promise.all([left.init(), right.init()]), 'fixture listeners');
  await within(Promise.all([left.reset(), right.reset()]), 'fixture startup');
  ({ home: leftHome } = identity(left));
  ({ home: rightHome } = identity(right));
  assertSeparate(identity(left), identity(right));
  assert.throws(() => assertSeparate(identity(left), {...identity(right), home: leftHome}), /must not share home/);
  const receipts = await Promise.all([submit(left, 'marker-left'), submit(right, 'marker-right')]);
  for (const receipt of receipts) assert.equal(receipt.reply.ok, true);
  await Promise.all([checkedRead(left, 'marker-left'), checkedRead(right, 'marker-right')]);
  await close(left);
  leftClosed = true;
  assert.equal(existsSync(leftHome), false);
  assert.equal(existsSync(rightHome), true);
  await checkedRead(right, 'marker-right');
} finally {
  const closed = await Promise.allSettled([leftClosed ? Promise.resolve() : close(left), close(right)]);
  const failedClose = closed.find(item => item.status === 'rejected');
  if (failedClose) throw failedClose.reason;
}
assert.equal(existsSync(leftHome), false);
assert.equal(existsSync(rightHome), false);
console.log('PASS simultaneous conformance adapters isolate homes, listeners, and same-ID fixture state');
