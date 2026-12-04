#!/usr/bin/env node
// The server repairs a missing or long finish summary and a long progress note (finish-keeps-result-test.mjs), but an MCP
// client that validates arguments against the advertised tools/list schema never reaches that repair. The advertised
// schemas must therefore accept those calls. legacy-v46 is a frozen catalog and is covered by catalog-legacy-v46-test.mjs.
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import Ajv from 'ajv';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';

const repo = resolve(import.meta.dirname, '..');
const children = new Set(), homes = [];
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(r => child.once('exit', r));
  const kill = setTimeout(() => child.kill('SIGKILL'), 2000);
  child.kill('SIGTERM');
  try { await exited; } finally { clearTimeout(kill); }
}
async function advertised(profile) {
  const home = await mkdtemp(join(tmpdir(), `dalan-schema-${profile}-`));
  homes.push(home);
  await mkdir(join(home, '.config', 'dot-bridge'), { recursive: true });
  const env = { ...fixtureEnv(home), HOME: home, DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_PORT: '0', DOT_BRIDGE_CATALOG_PROFILE: profile };
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  let port, output = '';
  child.stdout.setEncoding('utf8').on('data', c => { output += c; const m = output.match(/MCP listening on 127\.0\.0\.1:(\d+)/); if (m) port = Number(m[1]); });
  child.stderr.resume();
  for (let i = 0; i < 280 && !port; i++) await new Promise(r => setTimeout(r, 25));
  assert(port, `${profile}: service did not start`);
  const secret = (await readFile(join(home, '.config', 'dot-bridge', 'env'), 'utf8')).match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  const reply = await (await fetch(`http://127.0.0.1:${port}/${secret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) })).json();
  await stop(child);
  return Object.fromEntries(reply.result.tools.filter(t => ['finish', 'progress'].includes(t.name)).map(t => [t.name, t]));
}
function assertStructuredFinishShape(schema, profile) {
  for (const key of ['runs', 'session', 'run_limit']) {
    assert(Object.hasOwn(schema.properties ?? {}, key), `${profile}: structured finish schema missing ${key}`);
  }
}
async function main() {
  const ajv = new Ajv({ strict: false });
  const base = { request_id: 'req_00000000', claim_id: 'claim_00000000' };
  for (const profile of ['stable', 'questions-v1', 'protocol-v0', 'batch-claim-v1']) {
    const tools = await advertised(profile);
    const finish = ajv.compile(tools.finish.inputSchema), progress = ajv.compile(tools.progress.inputSchema);
    const accepts = (validate, args, label) => assert(validate(args), `${profile}: ${label} rejected by the advertised schema: ${JSON.stringify(validate.errors)}`);
    accepts(finish, { ...base, outcome: 'completed', result: 'done' }, 'finish without summary');
    accepts(finish, { ...base, outcome: 'completed', summary: 'x'.repeat(5000), result: 'done' }, 'finish with a 5000-character summary');
    if (profile === 'batch-claim-v1') {
      const schema = tools.finish.inputSchema;
      assertStructuredFinishShape(schema, profile);
      const { runs: _removed, ...properties } = schema.properties;
      assert.throws(() => assertStructuredFinishShape({ ...schema, properties }, profile),
        /batch-claim-v1: structured finish schema missing runs/);
      // Use the same inert receipt shapes as D9 (runs) and D14 (measured sessions)
      // in ideal-c-test.mjs. This checks advertisement, not storage or provenance.
      const startedAt = Date.now() - 120 * 60_000;
      accepts(finish, { ...base, outcome: 'completed', result: 'done',
        runs: [
          { command: 'npm ci', exit_code: 0, output_tail: 'added 3 packages' },
          { command: 'node --test t.mjs', exit_code: 1, output_tail: 'not ok 1 - sample' },
        ],
        session: {
          started_at: new Date(startedAt).toISOString(),
          ended_at: new Date(startedAt + 7 * 60_000).toISOString(),
        },
        run_limit: 'public clone worked; no registry mirror',
      }, 'finish with a worker-reported run and measured session');
    }
    accepts(progress, { ...base, note: 'n'.repeat(5000) }, 'progress with a 5000-character note');
    if (profile === 'batch-claim-v1') {
      const completed={...base,outcome:'completed',result:'fixture complete'};
      accepts(finish, {...completed,runs:[{kind:'check',command:'node --test fixture.test.mjs',exit_code:0}],
        session:{fixture:'session metadata'},run_limit:'fixture time budget'},'finish with worker run, session and limit evidence');
      assert(!finish({...completed,runs:[0]}),'batch run evidence must be structured');
      assert(!finish({...completed,session:'fixture'}),'batch session evidence must be structured');
      assert(!finish({...completed,run_limit:5}),'batch limit evidence must be text');
    }
    // Everything else stays required: a call without a result or an outcome is still invalid.
    assert(!finish({ ...base, outcome: 'completed' }), `${profile}: finish without result must stay invalid`);
    assert(!finish({ ...base, result: 'done' }), `${profile}: finish without outcome must stay invalid`);
    assert(!progress({ ...base }), `${profile}: progress without note must stay invalid`);
    console.log(`PASS ${profile}: advertised finish and progress schemas accept what the server repairs`);
  }
}
async function checkBatchCapacityFeedback() {
  const { finish } = await advertised('batch-claim-v1');
  const validate = new Ajv({ strict: false }).compile(finish.inputSchema);
  const required = { request_id:'req_00000000',claim_id:'claim_00000000',outcome:'blocked',result:'fixture result' };
  assert.equal(validate({...required,capacity_feedback:'capacity_rate_limited',retry_after_ms:0}),true);
  assert.equal(validate({...required,capacity_feedback:'capacity_unavailable',retry_after_ms:900000}),true);
  assert.equal(validate({...required,capacity_feedback:'unknown'}),false);
  for(const retry_after_ms of [-1,0.5,900001,'1000']) assert.equal(validate({...required,retry_after_ms}),false);
  assert.equal(validate({...required,result:undefined,capacity_feedback:'capacity_unavailable'}),false);
  console.log('PASS batch-claim-v1: advertised capacity feedback is bounded and never replaces the required result');
}
try { await main(); await checkBatchCapacityFeedback(); }
catch (error) { console.error(`FAIL ${error.message}`); process.exitCode = 1; }
finally { await Promise.all([...children].map(stop)); await Promise.all(homes.map(h => rm(h, { recursive: true, force: true }))); }
