import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { startAdapter } from '../scripts/acp-client.mjs';
import { measureRefusals } from '../scripts/admission-measure.mjs';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const preload = code => ({NODE_OPTIONS:'--import=data:text/javascript,' + encodeURIComponent(code)});

test('a request after the adapter exits settles without reusing the dead pipe', async t => {
  const adapter = startAdapter(preload('process.exit(0)'), cwd);
  t.after(() => adapter.kill());
  adapter.child.stdin.on('error', () => {});
  await adapter.exited;
  let timer;
  const guard = new Promise(resolve => {timer = setTimeout(() => resolve('still pending'), 500);});
  try {
    const reply = await Promise.race([adapter.send('initialize',{}),guard]);
    assert.equal(reply?.error?.code,'adapter_exited');
  } finally { clearTimeout(timer); }
});

test('adapter diagnostics retain a bounded stderr tail after a noisy start', async t => {
  const adapter = startAdapter(preload(
    'await new Promise(resolve => process.stderr.write("adapter startup note\\n".repeat(4000) + "diagnostic tail",resolve)); process.exit(0);',
  ), cwd);
  t.after(() => adapter.kill());
  await once(adapter.child,'close');
  assert.ok(adapter.stderr().endsWith('diagnostic tail'));
  assert.ok(adapter.stderr().length <= 16 * 1024, 'retain only a bounded diagnostic tail');
});

test('legacy keyword guesses do not count as typed refusal or observed expansion overflow', () => {
  const at='2026-12-01T08:30:00.000Z';
  const result = measureRefusals([
    {at,kind:'submit_rejected',request_id:'legacy',reason:'brief: 5400 UTF-8 bytes exceeds 5000'},
    {at,kind:'submit_rejected',request_id:'typed',reason_codes:['missing_scope']},
  ].map(value=>JSON.stringify(value)));
  assert.deepEqual(result.legacy_keyword_guesses, {brief_too_large:1});
  assert.deepEqual(result.by_code, {missing_scope:1});
  assert.equal(result.preventable_refusal_events, 1);
  assert.equal(result.post_expansion_overflow.reasons, 0);
  assert.equal(result.unknown_or_unmapped_events, 1);
});

test('the disabled host gate is isolated from policy reads without permitting a host check', t => {
  const home=fs.mkdtempSync(path.join(tmpdir(),'dalan-policy-order-'));
  t.after(()=>fs.rmSync(home,{force:true,recursive:true}));
  const config=path.join(home,'.config','dot-bridge');
  fs.mkdirSync(config,{recursive:true});
  const policy=path.join(config,'submission-policy.json');
  fs.writeFileSync(policy,'{bad', {mode:0o600});
  const env={...process.env,HOME:home,USERPROFILE:home,DALAN_HOME:home,XDG_CONFIG_HOME:path.join(home,'.config')};
  const program=`import {hostCheckRefusal} from './src/host-execution-policy.mjs'; console.log(hostCheckRefusal({}));`;
  const refusal = setting => spawnSync(process.execPath,['--input-type=module','-e',program],
    {cwd,encoding:'utf8',env:{...env,DALAN_HOST_CHECKS:setting}});
  const disabled=refusal('0'), enabled=refusal('1');
  assert.equal(disabled.status,0,disabled.stderr);
  assert.match(disabled.stdout,/^resource_limits_unavailable:/);
  assert.equal(enabled.status,0,enabled.stderr);
  assert.match(enabled.stdout,/^sensitive_policy_unavailable:/);
  const fixture=spawnSync(process.execPath,['scripts/require-host-checks.mjs'],
    {cwd,encoding:'utf8',env:{...env,DALAN_HOST_CHECKS:'1'}});
  assert.equal(fixture.status,77,fixture.stderr);
  assert.match(fixture.stdout,/sensitive_policy_unavailable/);
  fs.writeFileSync(policy,JSON.stringify({version:1,sensitive_paths:['plans/pricing.csv']}));
  fs.chmodSync(policy,0o644);
  const insecure=refusal('1');
  assert.equal(insecure.status,0,insecure.stderr);
  assert.match(insecure.stdout,/^sensitive_policy_unavailable:/);
});
