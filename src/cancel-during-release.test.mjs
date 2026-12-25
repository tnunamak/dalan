// server.mjs:5417 sends the stored submit after its "held" check; held-followups.mjs:46 and :208 never meet that submit.
// A person sees: cancel says "cancelled", but a worker still receives and runs the job.
// Order: submit A; submit B --after A with a repository input; A finishes; while B's release is reading the repository, owner cancels B.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { bridge, load, sleep, short } from './test-support/running-bridge.mjs';
const { seedPinnedFixtureMirror } = await load('src/test-support/pinned-fixture-mirror.mjs');
test('a follow-up whose cancel answered "cancelled" is never handed to a worker', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j-s1-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const origin = path.join(dir, 'origin'), marker = path.join(dir, 'slow'), bin = path.join(dir, 'bin');
  fs.mkdirSync(origin); fs.mkdirSync(bin);
  const git = (...a) => { const r = spawnSync('git', ['-C', origin, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('init', '-q', '-b', 'main'); fs.writeFileSync(path.join(origin, 'a.txt'), 'x\n'); git('add', '.');
  git('-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'one');
  const base = git('rev-parse', 'HEAD');
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n[ -f "${marker}" ] && sleep 0.4\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  const work = path.join(dir, 'work');
  seedPinnedFixtureMirror(origin, work, 'dot', 'example-owner/fixture');
  const b = await bridge(t, { worker: { repos: ['example-owner/fixture'], workspaceAllowed: true }, env: { DALAN_ENABLE_WORKSPACE: '1', DALAN_WORKSPACE_ROOT: work,
    DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE: origin, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` } });
  await b.submit('req_s1_prior');
  const held = await b.submit('req_s1_next', { inputs: [{ github_repo: 'example-owner/fixture', base_sha: base }] }, ['--after', 'req_s1_prior']);
  assert.equal(held.status, 'held');
  const c = await b.rpc('claim', { request_id: 'req_s1_prior', claimant: 'run-a', acquisition_id: 'a1' });
  fs.writeFileSync(marker, '');
  await b.rpc('finish', { request_id: 'req_s1_prior', claim_id: c.claim_id, outcome: 'completed', result: 'done', summary: 'done' });
  await sleep(900);
  const cancel = await b.ok(['cancel', 'req_s1_next']);
  console.log('# cancel reply ->', short(cancel));
  // A release that ignores the cancel says so in the log within a few seconds. One that is refused says nothing.
  await b.logged(/followup_(released|cancelled)/, 8000).catch(() => {});
  console.log('# log ->', b.log.split('\n').filter(l => /followup/.test(l)).join(' | ').slice(0, 300));
  fs.rmSync(marker, { force: true });
  const read = await b.ok(['get', 'req_s1_next']);
  console.log('# owner get ->', short({ status: read.status, cancelled_reason: read.cancelled_reason }));
  console.log('# second cancel ->', short((await b.cli(['cancel', 'req_s1_next'])).body));
  const late = await b.rpc('claim', { request_id: 'req_s1_next', claimant: 'run-b', acquisition_id: 'b1' });
  console.log('# claim after cancel ->', short(late.error ?? { granted: late.claim_id }));
  assert.ok(late.error, 'a job whose cancel answered "cancelled" was claimed by a worker');
});
