#!/usr/bin/env node
// The Windsurf capability profile and `dalan client-config` setup output, offline: the profile says exactly what Cascade
// supports (no native tasks, no elicitation, no push, a 100-tool ceiling), the print mode shows the entry and its file,
// and --write merges the dalan key into mcp_config.json while keeping every other server. Real CLI, no bridge.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CLIENT_PROFILES, profileFor, toolFit } from '../src/client-profiles.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const tempRoot = process.env.DOT_BRIDGE_TEST_TMP ?? path.join(os.homedir(), '.tmp');
fs.mkdirSync(tempRoot, { recursive: true });
const failures = [];
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`); } catch (error) { failures.push(name); console.log(`FAIL ${name}: ${String(error.message).split('\n')[0]}`); }
}

const homes = [];
const home = () => { const h = fs.mkdtempSync(path.join(tempRoot, 'ws-')); homes.push(h); return h; };
const run = (h, ...args) => spawnSync(process.execPath, ['bin/dalan.mjs', ...args],
  { cwd: repo, env: { ...process.env, HOME: h, DALAN_HOME: '', DALAN_NO_FOLLOW: '1' }, encoding: 'utf8' });

try {
  await check('the windsurf profile declares exactly what Cascade supports', () => {
    const profile = profileFor('windsurf');
    assert.ok(profile, 'windsurf profile exists');
    assert.equal(profile.name, 'Windsurf (Cascade)');
    assert.deepEqual({ ...profile.features }, { nativeTasks: false, elicitation: false, push: false });
    assert.equal(profile.toolLimit, 100, "Cascade's documented total tool ceiling");
    assert.equal(profile.serverKey, 'dalan');
    assert.match(profile.evidence.sourceUrl, /^https:\/\/docs\.windsurf\.com\//);
    assert.equal(profileFor('WINDSURF'), profile, 'the name is matched case-insensitively');
    assert.equal(profileFor('nope'), null);
    assert.equal(CLIENT_PROFILES.length, 1, 'the table holds one profile per client');
  });

  await check('the profile degrades cleanly: no push and no tasks means the wait tool carries the result', async () => {
    const profile = profileFor('windsurf');
    const { capabilityFacts } = await import('../src/client-profiles.mjs');
    const facts = Object.fromEntries(capabilityFacts(profile));
    assert.match(facts.Delegation, /dalan_submit, then dalan_wait/);
    assert.match(facts.Completion, /no push notifications: dalan_wait/);
    assert.match(facts.Questions, /dalan_questions and dalan_answer/);
    assert.match(facts['Tool limit'], /100 tools/);
    // The tools it degrades to are exactly the tools `dalan mcp` advertises.
    const advertised = JSON.parse(spawnSync(process.execPath, ['--input-type=module', '-e',
      "const { advertisedTools } = await import('./src/mcp-stdio.mjs'); console.log(JSON.stringify(advertisedTools));"],
      { cwd: repo, encoding: 'utf8' }).stdout);
    for (const tool of ['dalan_submit', 'dalan_wait', 'dalan_result', 'dalan_questions', 'dalan_answer'])
      assert.ok(advertised.includes(tool), `the degraded route needs ${tool}`);
    assert.ok(toolFit(profile, { toolCount: advertised.length }).ok, `the ${advertised.length} Dalan tools fit the 100-tool ceiling`);
    const crowded = toolFit(profile, { toolCount: 21, otherTools: 85 });
    assert.ok(!crowded.ok && crowded.overflow > 0, 'a crowded client reports the overflow instead of failing silently');
  });

  await check('the print mode shows the entry, the file location and the capability notes', () => {
    const h = home();
    const r = run(h, 'client-config', 'windsurf');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /~\/\.codeium\/windsurf\/mcp_config\.json|\.codeium\/windsurf\/mcp_config\.json/);
    const json = r.stdout.match(/\{[\s\S]*?\n\}/)[0];
    assert.deepEqual(JSON.parse(json), { mcpServers: { dalan: { command: 'dalan', args: ['mcp'] } } });
    assert.match(r.stdout, /no native MCP Tasks/);
    assert.match(r.stdout, /--write/);
    assert.equal(fs.existsSync(path.join(h, '.codeium/windsurf/mcp_config.json')), false, 'printing writes nothing');
  });

  await check('the JSON mode reports the entry, the tool count and the fit', () => {
    const h = home();
    const r = run(h, 'client-config', 'windsurf', '--json');
    assert.equal(r.status, 0, r.stderr);
    const view = JSON.parse(r.stdout);
    assert.equal(view.client, 'windsurf');
    assert.deepEqual(view.entry, { dalan: { command: 'dalan', args: ['mcp'] } });
    assert.ok(view.toolCount > 0 && view.toolCount <= view.toolLimit);
    assert.equal(view.toolFit.ok, true);
    assert.deepEqual(view.features, { nativeTasks: false, elicitation: false, push: false });
  });

  await check('--write merges the dalan key and keeps the other servers, then stays idempotent', () => {
    const h = home();
    const file = path.join(h, '.codeium/windsurf/mcp_config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['server-github'] } } }, null, 2)}\n`, { mode: 0o600 });
    const added = run(h, 'client-config', 'windsurf', '--write', '--json');
    assert.equal(added.status, 0, added.stderr);
    const view = JSON.parse(added.stdout);
    assert.equal(view.action, 'added');
    assert.equal(view.path, file);
    const document = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(document.mcpServers.github, { command: 'npx', args: ['server-github'] }, 'the other server is untouched');
    assert.deepEqual(document.mcpServers.dalan, { command: 'dalan', args: ['mcp'] });
    const again = JSON.parse(run(h, 'client-config', 'windsurf', '--write', '--json').stdout);
    assert.equal(again.action, 'unchanged');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), document, 'the second write changes nothing');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  await check('--write to a fresh home creates the file, and a malformed file is refused, not overwritten', () => {
    const h = home();
    const created = run(h, 'client-config', 'windsurf', '--write');
    assert.equal(created.status, 0, created.stderr);
    assert.match(created.stderr, /added the "dalan" server/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h, '.codeium/windsurf/mcp_config.json'), 'utf8')).mcpServers.dalan,
      { command: 'dalan', args: ['mcp'] });
    const broken = home();
    const badFile = path.join(broken, 'mcp.json');
    fs.writeFileSync(badFile, '{ not json');
    const r = run(broken, 'client-config', 'windsurf', '--write', '--path', badFile);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /not valid JSON/);
    assert.equal(fs.readFileSync(badFile, 'utf8'), '{ not json');
  });

  await check('an unknown client and a bad option are refused with usage', () => {
    const h = home();
    const unknown = run(h, 'client-config', 'vswheres');
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown client "vswheres"/);
    assert.match(unknown.stderr, /usage: dalan client-config/);
    const bad = run(h, 'client-config', 'windsurf', '--forcce');
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /unknown option "--forcce"/);
  });
} finally {
  for (const h of homes) fs.rmSync(h, { recursive: true, force: true });
}
if (failures.length) { console.log(`\n${failures.length} FAILED: ${failures.join('; ')}`); process.exit(1); }
console.log('\nwindsurf profile and client-config: all checks passed');