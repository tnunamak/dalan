#!/usr/bin/env node
// A finished, tested patch with one held file: the asker gets the other files as a patch that calls itself incomplete, and nothing that
// acts on its own uses it. Real bridge, tools, command line and owner's check; stand-in GitHub (scripts/lib/draft-bridge-fixture.mjs).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { draftBridge, draftBridgeMissing } from './lib/draft-bridge-fixture.mjs';

if (draftBridgeMissing) { console.log('SKIP held patch: this computer cannot run host checks'); process.exit(0); }
const { root, home, work, git, config, json, dalan, agentTool, branches, drafts, db, deliver, checked, offer, publish, close } = await draftBridge();
const secret = `ghp_${'a1B2'.repeat(9)}`, digest = bytes => createHash('sha256').update(bytes).digest('hex');
const added = (name, text) => `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1,2 @@\n+one\n+${text}\n`;
const change = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-before\n+after\n';
const LINE = 'Line 2 of login\\.txt \\(a line that the change adds\\) holds what looks like a token in the format of a known service';
const HELD = new RegExp(`^INCOMPLETE patch\\. Dalan holds a file of it back\\. ${LINE}\\.`), INCOMPLETE = new RegExp(`^INCOMPLETE patch\\. Dalan holds back 1 of its 2 files\\. ${LINE}; the change adds it as a new file\\.`);
try {
  const made = await offer({ output_paths: ['login.txt'] });
  assert.ok(made.request_id && !made.isError, JSON.stringify(made));
  const id = made.request_id;
  await deliver(id, null, { patch: change + added('login.txt', secret) });
  assert.equal(await checked(id), 'passed', 'the owner\'s check passed on the whole patch');
  const row = () => { const d = db(); try { return d.prepare("SELECT id,sha256,size,path FROM artifacts WHERE request_id=? AND kind='patch' AND sealed=1").get(id); } finally { d.close(); } };
  const stored = row(), whole = fs.readFileSync(stored.path);
  assert.equal(digest(whole), stored.sha256);

  // 1. Every reading says first that the patch is incomplete, and nothing offers to apply it.
  const got = JSON.parse(dalan('get', id, '--peek').out), plain = spawnSync(process.execPath, ['bin/dalan.mjs', 'get', id, '--peek'], { env: { ...process.env, HOME: home, DALAN_HOME: home }, encoding: 'utf8' });
  assert.match(got.patch_incomplete, HELD); assert.match(got.test_summary, HELD); assert.match(got.test_summary, /These checks ran on the whole patch/);
  assert.match(plain.stderr, /INCOMPLETE patch\./); assert.doesNotMatch(plain.stderr, /dalan apply|decide:/);
  const result = await agentTool('dalan_result', { request_id: id }), waited = await agentTool('dalan_wait', { request_id: id });
  for (const answer of [result, waited]) {
    assert.match(answer.patch_incomplete, HELD); assert.equal(answer.apply_command, undefined);
    assert.match(answer.patch_next, new RegExp(`artifact ${stored.id} --output NEW_FILE gives the other files.* correct ${id}: put a made-up value in that place`));
  }
  assert.match(spawnSync(process.execPath, ['bin/dalan.mjs', 'inbox', '--all'], { env: { ...process.env, HOME: home, DALAN_HOME: home }, encoding: 'utf8' }).stdout, /\[INCOMPLETE patch: a file of it is held back\] \[Dalan's checks of the whole patch: passed\]/);

  // The smaller patch: the other file only, it applies, it has its own hash and names the whole one, and no check covers it.
  const tool = await agentTool('dalan_artifact', { request_id: id, artifact_id: stored.id });
  assert.equal(tool.isError, false, JSON.stringify(tool));
  assert.match(tool.note, INCOMPLETE); assert.equal(Object.keys(tool)[0], 'note'); assert.equal(tool.incomplete, true); assert.equal(tool.checks_cover_this_patch, false);
  assert.match(tool.note, /No check of this job covers the smaller patch/);
  assert.deepEqual([tool.from_artifact_id, tool.from_sha256], [stored.id, stored.sha256]); assert.notEqual(tool.sha256, stored.sha256);
  const file = path.join(root, 'out.patch'), typed = dalan('artifact', stored.id, '--output', file), said = JSON.parse(typed.err.trim().split('\n').at(-1));
  assert.equal(typed.code, 1); assert.match(said.error, INCOMPLETE); assert.ok(said.error.includes('artifact_secret_content')); assert.ok(said.error.includes(stored.sha256)); assert.ok(!fs.existsSync(file));
  const smaller = fs.readFileSync(file + '.INCOMPLETE.patch');
  assert.equal(digest(smaller), tool.sha256); assert.match(smaller.toString(), /\+after/); assert.doesNotMatch(smaller.toString(), /login/);
  assert.equal(spawnSync('git', ['-C', work, 'apply', '--check', '-'], { input: smaller }).status, 0);

  // 2. Nothing publishes or applies it, also not in part, although every other fact for a draft holds.
  const refused = await publish(id);
  assert.ok(!refused.pr_url, JSON.stringify(refused)); assert.match(JSON.stringify(refused), /artifact_secret_content/);
  json('steward.json', { schema_version: 1, publish_since: '2026-01-01T00:00:00Z', repos: { 'example-owner/example-repo': { clone: work, publish: true, auto_draft: { branches: ['main'] } } } });
  const tick = dalan('steward', 'tick'); assert.ok((tick.out + tick.err).includes(id), `the steward looked at this job: ${tick.out} ${tick.err}`);
  assert.match(tick.out + tick.err, new RegExp(`INCOMPLETE patch.*${LINE}.*artifact_secret_content`), 'and stopped at the held file, not at another fact');
  assert.deepEqual(branches(), []); assert.deepEqual(drafts(), []);
  const applied = dalan('apply', id, '--dir', work);
  assert.notEqual(applied.code, 0); assert.match(applied.err, new RegExp(`INCOMPLETE patch.*${LINE}`)); assert.ok(applied.err.includes(`correct ${id}: put a made-up value`), applied.err); assert.equal(git(work, 'status', '--porcelain'), '');
  // 3. The stored patch is untouched, and there is still one.
  assert.deepEqual(row(), stored); assert.deepEqual(fs.readFileSync(stored.path), whole);
  for (const text of [JSON.stringify(got.patch_held), JSON.stringify(tool), typed.err, JSON.stringify(refused), applied.err]) assert.ok(!text.includes(secret));

  // 4. The patch does not apply to the base, so git has no trees of it: the refusal alone. And a held file that may have moved: the list.
  const second = await offer({ request_id: `req_second_${process.pid}_job`, output_paths: ['login.txt'] });
  assert.ok(second.request_id && !second.isError, JSON.stringify(second));
  await deliver(second.request_id, 'after'); await checked(second.request_id);
  { // A patch whose rest needs another state of the base, stored in the place of the job's own.
    const d = db();
    try {
      const own = d.prepare("SELECT id,path FROM artifacts WHERE request_id=? AND kind='patch' AND sealed=1").get(second.request_id);
      const put = text => {
        const bytes = Buffer.from(text); fs.chmodSync(own.path, 0o600); fs.writeFileSync(own.path, bytes);
        d.prepare('UPDATE artifacts SET sha256=?, size=? WHERE id=?').run(digest(bytes), bytes.length, own.id);
        const asked = dalan('artifact', own.id, '--output', path.join(root, 'second.patch'));
        assert.equal(asked.code, 1); assert.ok(!fs.existsSync(path.join(root, 'second.patch.INCOMPLETE.patch'))); assert.ok(!fs.existsSync(path.join(root, 'second.patch')));
        return JSON.parse(asked.err.trim().split('\n').at(-1));
      };
      const alone = put(change.replace('-before', '-something else') + added('login.txt', secret));
      assert.match(alone.error, /gives no part of it/); assert.match(alone.error, new RegExp(LINE)); assert.equal(alone.smaller, undefined);
      const listed = put('diff --git a/a.txt b/a.txt\ndeleted file mode 100644\n--- a/a.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-before\n' + added('login.txt', secret));
      assert.match(listed.error, INCOMPLETE); assert.match(listed.error, /may have moved.* They are: a\.txt\./); assert.equal(listed.smaller.not_given, 'moved_or_deleted'); assert.equal(listed.smaller.sha256, undefined);
    } finally { d.close(); }
  }
  console.log('PASS a patch with a held file: said first, given in part, used by nothing on its own');
} finally { await close(); }
