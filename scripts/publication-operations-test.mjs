#!/usr/bin/env node
import {fixtureMaterialize,fixturePublicationLedger} from './lib/w4-publication-fixture.mjs';
// The W3 publication ledger (v3 W3.3/W3.4): one durable record per publication, called from the one publication path.
// Real bridge Store in a private TMPDIR, real local git with a bare remote standing in for GitHub, and a stub gh that records its calls.
// One named test per row: W3-15, W3-31, W3-32, W3-36, W3-40, W3-43, W3-44, W3-45, W3-48.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { ghLoginCount, listPatchFiles, materialize, newOperationNote, publicationFailureText as publicationFailure, publicationReasonHelp } from '../src/patch-apply.mjs';
import { bindingMismatch } from '../src/publication-binding.mjs';
import { Store } from '../src/store.mjs';
import { installFixturePublisher, ghTargetStub } from './lib/publisher-fixture.mjs';
import { continuingPage } from '../src/continuing-events.mjs';
import { encodePublicationRef } from '../src/publication-ref.mjs';
import { PUBLICATION_ISSUE_MS, PUBLICATION_RECONCILE_MS, PUBLICATION_CLAIM_MS } from '../src/publication-operations.mjs';
import { bindCheckReceipts } from './lib/check-receipt-fixture.mjs';

const REPO = 'example-owner/example-repo', REMOTE = 'https://github.com/' + REPO + '.git';
const executable = (file, body) => fs.writeFileSync(file, '#!' + process.execPath + '\n' + body, { mode: 0o700 });
const lines = n => Array.from({ length: n }, (_, i) => 'line ' + (i + 1)).join('\n') + '\n';
const gitIn = (dir, ...args) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };

// A child process of this very file publishes once and kills itself between the push and the settle (W3-48).
const childRoot = process.env.W3_LEDGER_CHILD;

function fixture(root) {
  process.env.HOME = path.join(root, 'home'); fs.mkdirSync(process.env.HOME, { recursive: true });
  const bare = path.join(root, 'remote.git'), work = path.join(root, 'work'), trace = path.join(root, 'trace.log');
  gitIn(root, 'init', '--bare', '-b', 'main', bare); gitIn(root, 'init', '-b', 'main', work);
  gitIn(work, 'config', 'user.name', 'Fixture'); gitIn(work, 'config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(work, 'a.txt'), lines(10)); gitIn(work, 'add', '.'); gitIn(work, 'commit', '-m', 'base');
  gitIn(work, 'remote', 'add', 'origin', bare); gitIn(work, 'push', 'origin', 'main');
  const base = gitIn(work, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(work, 'a.txt'), lines(10).replace('line 5\n', 'line five\n'));
  const patch = Buffer.from(gitIn(work, 'diff') + '\n');
  gitIn(work,'add','a.txt');const candidateTree=gitIn(work,'write-tree');
  gitIn(work,'reset','HEAD','--','a.txt');gitIn(work,'checkout','--','a.txt');
  gitIn(work, 'remote', 'set-url', 'origin', REMOTE);
  process.env.DALAN_GIT = path.join(root, 'git-stub'); process.env.DALAN_GH = path.join(root, 'gh-stub');
  executable(process.env.DALAN_GIT, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const args=process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['git',...args])+'\\n');
    // W3-36: another writer takes the ref after the ls-remote check and before the push (a race file holds the commit it writes).
    if(args.includes('push')&&fs.existsSync(${JSON.stringify(path.join(root, 'race'))})) {
      const ref=args.at(-1).split(':').at(-1);
      spawnSync('git',['--git-dir',${JSON.stringify(bare)},'update-ref',ref,fs.readFileSync(${JSON.stringify(path.join(root, 'race'))},'utf8').trim()]);
    }
    const headObservation=${JSON.stringify(path.join(root,'draft-head-observation'))};
    if(args.includes('ls-remote')&&args.includes(${JSON.stringify(REMOTE)})&&args.at(-1).startsWith('refs/heads/dalan/v1/')&&fs.existsSync(headObservation)) {
      const result=fs.readFileSync(headObservation,'utf8');
      if(result==='late') fs.writeFileSync(headObservation+'.observed','1');
      if(result==='unknown') { console.log('unreadable fixture observation'); process.exit(0); }
      if(result==='changed') { console.log('9'.repeat(40)+' '+args.at(-1)); process.exit(0); }
    }
    const r=spawnSync('git',args.map(a=>a===${JSON.stringify(REMOTE)}?${JSON.stringify(bare)}:a),{stdio:'inherit',env:{...process.env,...(args.includes(${JSON.stringify(REMOTE)})?{GIT_ALLOW_PROTOCOL:'file'}:{})}});process.exit(r.status??1);`);
  executable(process.env.DALAN_GH, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const a=process.argv.slice(2);${ghTargetStub()}
    fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify(['gh',...a])+'\\n');
    if(a[0]==='auth') { console.log('Logged in to github.com account fixture'); process.exit(0); }
    if(a[0]==='repo') console.log('main');
    else if(a[0]==='pr'&&a[1]==='list') {
      // Honest lookup: one line for every pull request this fake created for the asked head, none otherwise.
      const head=a[a.indexOf('--head')+1];
      const made=fs.readFileSync(${JSON.stringify(trace)},'utf8').trim().split('\\n').map(x=>JSON.parse(x)).filter(x=>x[0]==='gh'&&x[1]==='pr'&&x[2]==='create'&&x[x.indexOf('--head')+1]===head);
      made.forEach((_,i)=>console.log('https://github.com/${REPO}/pull/'+(i+1)));
    }
    else if(a[1]==='create') console.log('https://github.com/${REPO}/pull/'+(1+fs.readFileSync(${JSON.stringify(trace)},'utf8').split('\\n').filter(l=>l.startsWith('["gh","pr","create"')).length));
    else if(a[0]==='api') {
      const created=fs.readFileSync(${JSON.stringify(trace)},'utf8').trim().split('\\n').map(x=>JSON.parse(x)).filter(x=>x[0]==='gh'&&x[2]==='create').at(-1);
      const name=created[created.indexOf('--head')+1];
      const sha=spawnSync('git',['--git-dir',${JSON.stringify(bare)},'rev-parse','refs/heads/'+name],{encoding:'utf8'}).stdout.trim();
      console.log(['${REPO}',sha,name,'${REPO}','main','open','true'].join(' '));
    } else process.exit(1);`);
  const grantFile = path.join(process.env.HOME, 'materialize.json');
  fs.writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', audience: 'public', mode: 'standing', draft: true, grant: ['org:example-owner'] }), { mode: 0o600 });
  installFixturePublisher(grantFile);
  const authority = { relationship_id: 'rel_fixture', ended: false, publish_grant: ['org:example-owner'] };
  // The job names its base branch at submit (frozen as pr_base, M-048); `prBase: null` makes a job that names none.
  const makeRow = (id, { prBase = 'main' } = {}) => bindCheckReceipts({ request_id: id, status: 'finished', publication_authority: authority,
    assignment: { execution_scope: 'implementation', scope_paths: ['a.txt'], title: 'Change line five', inputs: [{ github_repo: REPO, base_sha: base }] },
    report: { outcome: 'completed', summary: 'Changed a.txt', created_at: '2026-12-14T10:00:00.000Z', receipt_id: 'receipt_' + id,
      delegated_result: { requirements: { publication: 'draft', ...(prBase ? { pr_base: prBase } : {}) }, verification: { state: 'passed', checks: [{ check_id: 'unit', state: 'passed' }] } },
      workspace_evidence: { patch_artifact: { artifact_id: 'artifact-test', size: patch.length, sha256: createHash('sha256').update(patch).digest('hex') } } } },{tree:candidateTree});
  const calls = pattern => fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').split('\n').filter(l => l && pattern.test(l)).map(l => JSON.parse(l)) : [];
  const pushes = () => calls(/^\["git".*"push"/).length, creates = () => calls(/^\["gh","pr","create"/).length;
  const publish = (row, extra = {}) => fixtureMaterialize({ id: row.request_id, got: row, dir: work, grantFile, download: async () => patch, recheck: async () => row, routeQualified: () => true, ...extra }, patch);
  return { root, bare, work, trace, base, patch, makeRow, calls, pushes, creates, publish, grantFile,
    remoteBranches: () => gitIn(bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/dalan').split('\n').filter(Boolean) };
}

// The bridge's own Store, reached the way the owner routes reach it: one JSON round trip per call, no shared object between caller and Store.
function ledgerOver(store, { trace, hooks = {}, before = {} } = {}) {
  const call = (name, fn) => async payload => {
    await before[name]?.(payload);
    if (trace) fs.appendFileSync(trace, JSON.stringify(['ledger', name, payload.stage ?? payload.outcome ?? payload.kind ?? null]) + '\n');
    const reply = JSON.parse(JSON.stringify(fn(payload)));
    await hooks[name]?.(payload, reply);
    return reply;
  };
  return { reserve: call('reserve', p => store.publication.reserve(p)), settle: call('settle', p => store.publication.settle(p)),
    observe: call('observe', p => store.publication.observe(p)), complete: call('complete', p => store.publication.complete(p)),
    check: call('check', p => store.publication.check(p)), peek: call('peek', p => store.publication.peek(p)) };
}
const openStore = (dir, clock) => fixturePublicationLedger(new Store(path.join(dir, 'bridge.db'), { now: () => clock.t }),REPO);
const tmp = name => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
const payload = id => ({ schema_version: 1, request_id: id, brief: 'Synthetic case', inputs: [], execution_scope: 'read-only', expected_output: 'text' });
const sha = n => String(n).repeat(40).slice(0, 40);
const intent = (id, { head = sha(2), generation = 1, base = sha(1) } = {}) =>
  ({ request_id: id, repo: REPO, fields: ['example-owner', 'github.com', 'example-owner', 'example-repo', 'example-owner', 'example-repo', 'refs/heads/main', base, id, generation, head] });
const reserveBranch = (store, id, extra) => store.publication.reserve({ stage: 'branch', ...intent(id, extra) });

if (childRoot) {
  // Child: publish through the shared Store file and die between the push and its settle (the reply to the push is never recorded).
  const spec = JSON.parse(fs.readFileSync(path.join(childRoot, 'child.json'), 'utf8'));
  const store = fixturePublicationLedger(new Store(path.join(childRoot, 'bridge.db')),REPO);
  const ledger = ledgerOver(store, { trace: spec.trace, before: { settle: () => process.kill(process.pid, 'SIGKILL') } });
  await fixtureMaterialize({ id: spec.row.request_id, got: spec.row, dir: spec.work, grantFile: spec.grantFile, download: async () => Buffer.from(spec.patch, 'base64'),
    recheck: async () => spec.row, routeQualified: () => true, ledger }, Buffer.from(spec.patch,'base64'));
  process.exit(0);
}

test('W3-15 one durable intent per publication and one dispatch per stage', async () => {
  const root = tmp('w3-15-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const f = fixture(root), store = openStore(root, clock);
    const row = f.makeRow('ledger_one_1');
    const result = await f.publish(row, { ledger: ledgerOver(store, { trace: f.trace }) });
    assert.equal(result.published, true); assert.ok(result.pr_url);
    const ops = store.publication.forRequest('ledger_one_1');
    assert.equal(ops.length, 1, 'one row for the publication');
    const [op] = ops;
    assert.equal(op.op_id, result.operation);
    // The immutable intent: all eleven fields and the full digest, from which the branch name follows.
    assert.equal(op.intent_fields.length, 11);
    const encoded = encodePublicationRef(op.intent_fields);
    assert.equal(op.intent_sha256, encoded.sha256); assert.equal(op.intent_sha256.length, 64);
    assert.equal(op.branch_ref, encoded.ref); assert.equal('refs/heads/' + result.branch, op.branch_ref);
    assert.equal(op.commit_oid, result.verified_head_sha); assert.equal(op.terminal, 'published'); assert.equal(op.stage, 'observed_draft');
    assert.equal(f.pushes(), 1); assert.equal(f.creates(), 1);
    // One dispatch per stage: no second claim for either stage, on this run's record or any later one.
    assert.equal(reserveBranch(store, 'ledger_one_1', { head: op.commit_oid, generation: 1, base: f.base }).ok, false);
    assert.equal(store.publication.reserve({ stage: 'draft', ...{ request_id: 'ledger_one_1', repo: REPO, fields: op.intent_fields } }).ok, false);
    // A different intent for the same job and generation is refused, never given a second row.
    const other = intent('ledger_one_1', { head: sha(5), generation: 1, base: f.base });
    assert.equal(store.publication.reserve({ stage: 'branch', ...other }).code, 'generation_conflict');
    assert.equal(store.publication.forRequest('ledger_one_1').length, 1);
    // Two reserves in a row for a fresh intent: only the first gets a claim.
    const first = reserveBranch(store, 'ledger_two_1'), second = reserveBranch(store, 'ledger_two_1');
    assert.equal(first.ok, true); assert.equal(second.ok, false); assert.equal(second.code, 'claim_active');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-35 the published branch is dalan/v1/<40 hex> from the stored intent fields, and no other name reaches the remote', async () => {
  const root = tmp('w3-35-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const f = fixture(root), store = openStore(root, clock);
    const result = await f.publish(f.makeRow('ledger_ref_1'), { ledger: ledgerOver(store, { trace: f.trace }) });
    const [op] = store.publication.forRequest('ledger_ref_1');
    const encoded = encodePublicationRef(op.intent_fields);
    assert.match(encoded.ref, /^refs\/heads\/dalan\/v1\/[a-f0-9]{40}$/);
    assert.equal(result.branch, encoded.ref.slice('refs/heads/'.length), 'the result names the derived branch');
    assert.deepEqual(f.remoteBranches(), [encoded.ref], 'the only ref on the remote is the derived one, never dalan/<request id>');
    assert.deepEqual(op.intent_fields.slice(0, 2), ['example-owner', 'github.com']);
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const steps = f => f.calls(/./).map(c => c[0] === 'ledger' ? 'ledger:' + c[1] + ':' + c[2] : c[0] === 'git' ? (c.includes('push') ? 'git:push' : null) : (c[1] === 'pr' && c[2] === 'create' ? 'gh:create' : null)).filter(Boolean);
const refused = async promise => { try { await promise; } catch (error) { return error; } assert.fail('expected the publication to be refused'); };
const ledgerLines = f => f.calls(/^\["ledger"/);

test('W3-31 a missing ledger refuses before any write, and the claim is rechecked immediately before each send (W3-15, W3-42, W3-48)', async () => {
  const root = tmp('w3-31m-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    // No ledger at all: nothing is pushed and no pull request is opened, and the refusal says so.
    const f = fixture(root), store = openStore(root, clock);
    for (const missing of [null, undefined]) {
      const none = await f.publish(f.makeRow('ledger_none_1'), { ledger: missing });
      assert.equal(none.published, false); assert.equal(none.outcome, 'refused_before_write'); assert.equal(none.refusal, 'ledger_missing'); assert.equal(none.patch_available, true);
    }
    assert.equal(f.pushes(), 0); assert.equal(f.creates(), 0); assert.deepEqual(f.remoteBranches(), []);
    // The order, with the ledger: reserve, recheck, send; then reserve, recheck, send for the draft.
    const ok = await f.publish(f.makeRow('ledger_epoch_1'), { ledger: ledgerOver(store, { trace: f.trace }) });
    assert.equal(ok.published, true);
    const seq = steps(f), at = name => seq.indexOf(name), lastAt = name => seq.lastIndexOf(name);
    assert.ok(at('ledger:reserve:branch') < at('ledger:check:null') && at('ledger:check:null') < at('git:push'), 'branch: reserve, recheck, push: ' + seq);
    assert.ok(at('ledger:reserve:draft') < lastAt('ledger:check:null') && lastAt('ledger:check:null') < at('gh:create'), 'draft: reserve, recheck, create: ' + seq);
    // The epoch is stored and rises with each new claim of the same intent: branch claim 1, draft claim 2.
    const [op] = store.publication.forRequest('ledger_epoch_1');
    assert.equal(op.epoch, 2);
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-48 a holder whose claim is no longer the current one sends nothing (stale epoch, lapsed lease), for the branch and for the draft', async () => {
  const clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  const newerClaim = store => payload => {   // another holder took a newer claim between this holder's reserve and its send
    store.db.prepare("UPDATE publication_operations SET claim_id='newer-holder',epoch=epoch+1 WHERE op_id=?").run(payload.id ? payload.id + '~1' : payload.request_id + '~1');
  };
  const cases = [
    { id: 'ledger_stale_1', stage: 'branch', how: 'newer', pushes: 0, creates: 0 },
    { id: 'ledger_stale_2', stage: 'draft', how: 'newer', pushes: 1, creates: 0 },
    { id: 'ledger_stale_3', stage: 'branch', how: 'lapsed', pushes: 0, creates: 0 },
    { id: 'ledger_stale_4', stage: 'draft', how: 'lapsed', pushes: 1, creates: 0 },
  ];
  for (const c of cases) {
    const root = tmp('w3-48s-');
    try {
      const f = fixture(root), store = openStore(root, clock);
      const act = c.how === 'newer' ? newerClaim(store) : () => { clock.t += PUBLICATION_CLAIM_MS + 1000; };
      const ledger = ledgerOver(store, { trace: f.trace, hooks: { reserve: p => { if (p.stage === c.stage) act(p); } } });
      const error = await refused(f.publish(f.makeRow(c.id), { ledger }));
      assert.equal(error.publicationCode, 'ledger_refused', c.id + ': refused by the recheck'); assert.match(error.message, /newer claim/);
      assert.equal(f.pushes(), c.pushes, c.id + ': pushes'); assert.equal(f.creates(), c.creates, c.id + ': pull requests');
      if (c.stage === 'branch') { assert.deepEqual(f.remoteBranches(), []); assert.equal(error.outcome, 'refused_before_write'); }
      const [op] = store.publication.forRequest(c.id);
      if (c.how === 'newer') {
        assert.equal(store.db.prepare('SELECT claim_id FROM publication_operations WHERE op_id=?').get(op.op_id).claim_id, 'newer-holder', 'the stale holder did not touch the newer claim');
        assert.ok(op.epoch >= 2, 'the epoch never goes down'); assert.equal(op.terminal, null);
      }
      // The refused holder wrote nothing to the record either: no settle for a send that never happened.
      assert.equal(ledgerLines(f).filter(l => l[1] === 'settle').length, c.stage === 'draft' ? 1 : 0, c.id + ': settles');
      store.db.close();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});


test('W3-31 reserve before write: the push and the draft are sent only after a positive reply', async () => {
  const root = tmp('w3-31-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const f = fixture(root), store = openStore(root, clock);
    const result = await f.publish(f.makeRow('ledger_order_1'), { ledger: ledgerOver(store, { trace: f.trace }) });
    assert.equal(result.published, true);
    const seq = steps(f);
    const at = name => seq.indexOf(name);
    assert.ok(at('ledger:reserve:branch') >= 0 && at('ledger:reserve:branch') < at('git:push'), 'the branch is reserved before the push: ' + seq);
    assert.ok(at('git:push') < at('ledger:settle:sent'), 'settle follows the send');
    assert.ok(at('ledger:reserve:draft') >= 0 && at('ledger:reserve:draft') < at('gh:create'), 'the draft is reserved before the pull request is created: ' + seq);
    // A reply that is not positive sends nothing: for the branch, and for the draft after the branch.
    const second = tmp('w3-31b-');
    try {
      const g = fixture(second), s2 = openStore(second, clock);
      const denying = ledgerOver(s2, { trace: g.trace });
      const refusing = { ...denying, reserve: async () => ({ ok: false, code: 'claim_unavailable' }) };
      const error = await refused(g.publish(g.makeRow('ledger_order_2'), { ledger: refusing }));
      assert.equal(error.publicationCode, 'ledger_refused'); assert.equal(error.outcome, 'refused_before_write'); assert.equal(error.refusal, 'claim_unavailable');
      assert.equal(g.pushes(), 0); assert.equal(g.creates(), 0); assert.deepEqual(g.remoteBranches(), []);
      const h = fixture(tmp('w3-31c-'));
      const s3 = openStore(h.root, clock);
      const again = ledgerOver(s3, { trace: h.trace });
      const refuseDraft = { ...again, reserve: async p => p.stage === 'draft' ? { ok: false, code: 'issue_deadline_passed' } : again.reserve(p) };
      const e2 = await refused(h.publish(h.makeRow('ledger_order_3'), { ledger: refuseDraft }));
      assert.equal(e2.publicationCode, 'ledger_refused');
      assert.equal(h.pushes(), 1, 'the branch had a positive reply'); assert.equal(h.creates(), 0, 'the draft had none');
      s3.db.close(); fs.rmSync(h.root, { recursive: true, force: true });
      s2.db.close();
    } finally { fs.rmSync(second, { recursive: true, force: true }); }
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-32 a lost reserve acknowledgement sends nothing, now or on any later run', async () => {
  const root = tmp('w3-32-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const f = fixture(root), store = openStore(root, clock);
    // The Store commits the reservation, then the reply is lost on its way back.
    const lossy = ledgerOver(store, { trace: f.trace, hooks: { reserve: () => { throw new Error('socket closed before the reply'); } } });
    const error = await refused(f.publish(f.makeRow('ledger_lost_1'), { ledger: lossy }));
    assert.equal(error.publicationCode, 'ledger_unconfirmed');
    assert.deepEqual([error.outcome, error.refusal, error.patch_available], ['refused_before_write', 'ledger_unconfirmed', true], 'the typed refusal: nothing written, the patch is still there');
    assert.equal(f.pushes(), 0); assert.equal(f.creates(), 0); assert.deepEqual(f.remoteBranches(), []);
    const [held] = store.publication.forRequest('ledger_lost_1');
    assert.equal(held.stage, 'reserved_branch', 'the row exists with its claim');
    // Rerun while the claim lives: refused, nothing sent.
    const live = await refused(f.publish(f.makeRow('ledger_lost_1'), { ledger: ledgerOver(store, { trace: f.trace }) }));
    assert.equal(live.publicationCode, 'uncertain');
    assert.equal(f.pushes(), 0);
    // Rerun after the claim lapsed: the unsettled claim is an uncertain dispatch, still nothing sent.
    clock.t += PUBLICATION_CLAIM_MS + 1000;
    const later = await refused(f.publish(f.makeRow('ledger_lost_1'), { ledger: ledgerOver(store, { trace: f.trace }) }));
    assert.equal(later.publicationCode, 'uncertain');
    assert.equal(f.pushes(), 0); assert.equal(f.creates(), 0); assert.deepEqual(f.remoteBranches(), []);
    assert.equal(store.publication.show(held.op_id).stage, 'dispatch_uncertain');
    // A reserve that never answers positively at all (the call itself fails) also sends nothing.
    const g = fixture(tmp('w3-32b-')); const s2 = openStore(g.root, clock);
    const down = { reserve: async () => { throw new Error('bridge unreachable'); }, settle: async () => ({}), observe: async () => ({}), complete: async () => ({}) };
    const e2 = await refused(g.publish(g.makeRow('ledger_lost_2'), { ledger: down }));
    assert.equal(e2.publicationCode, 'ledger_unconfirmed'); assert.equal(g.pushes(), 0); assert.equal(g.creates(), 0);
    s2.db.close(); fs.rmSync(g.root, { recursive: true, force: true });
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-36 a branch the ledger saw published and that is gone is reported as drifted, not pushed again', async () => {
  const root = tmp('w3-36-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const f = fixture(root), store = openStore(root, clock);
    const row = f.makeRow('ledger_drift_1');
    const first = await f.publish(row, { ledger: ledgerOver(store, { trace: f.trace }) });
    assert.equal(first.published, true); assert.equal(f.pushes(), 1); assert.equal(f.creates(), 1);
    gitIn(f.bare, 'update-ref', '-d', 'refs/heads/' + first.branch);   // someone deletes the branch on GitHub
    assert.deepEqual(f.remoteBranches(), []);
    const error = await refused(f.publish(row, { ledger: ledgerOver(store, { trace: f.trace }) }));
    assert.equal(error.publicationCode, 'drifted');
    assert.match(publicationFailure(error), /gone from GitHub; not recreated/);
    assert.equal(f.pushes(), 1, 'no second push'); assert.equal(f.creates(), 1, 'no second pull request'); assert.deepEqual(f.remoteBranches(), []);
    const [op] = store.publication.forRequest('ledger_drift_1');
    assert.equal(op.terminal, 'published', 'what was published stays recorded');
    assert.ok(op.observations.some(o => o.kind === 'branch_head' && o.data.drifted === true && o.data.head === null), 'the drift is an observation');
    // And again: the same report, still no write.
    await refused(f.publish(row, { ledger: ledgerOver(store, { trace: f.trace }) }));
    assert.equal(f.pushes(), 1); assert.equal(f.creates(), 1);
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const MINUTE = 60_000;
const admitJob = (store, id) => {   // a job admitted the ordinary way, so it carries the default W2 return binding
  const a = { schema_version: 1, request_id: id, brief: 'Inbox default', inputs: [], scope_paths: [], execution_scope: 'read-only', expected_output: 'one answer' };
  store.submit(a, { mode: 'none' }, null, 'ledger-owner', false, null, 'normal', null, a, null, 'dot', 'worker', 'worker', null, null, null, null, null, null, null, null, null, null,
    undefined, undefined, false, undefined, null, null, null, null);
};
const uncertain = (store, id, extra) => { const r = reserveBranch(store, id, extra); assert.equal(r.ok, true); assert.equal(store.publication.settle({ op_id: r.op.op_id, claim: r.claim, outcome: 'unknown' }).ok, true); return r.op.op_id; };

test('W3-40 the deadlines are persisted at reservation, never reset, and at most fifteen minutes', async () => {
  const root = tmp('w3-40-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    assert.ok(PUBLICATION_RECONCILE_MS <= 15 * MINUTE && PUBLICATION_ISSUE_MS <= PUBLICATION_RECONCILE_MS);
    let store = openStore(root, clock);
    const r = reserveBranch(store, 'ledger_dead_1');
    const born = clock.t, op = r.op;
    assert.equal(op.created_ms, born); assert.ok(op.reconcile_deadline_ms - born <= 15 * MINUTE); assert.ok(op.issue_deadline_ms <= op.reconcile_deadline_ms);
    // Every later touch and a reopened Store (a restart) show the same two instants.
    clock.t += 3 * MINUTE; reserveBranch(store, 'ledger_dead_1'); store.publication.settle({ op_id: op.op_id, claim: r.claim, outcome: 'sent' });
    store.db.close(); store = openStore(root, clock);
    const again = store.publication.show(op.op_id);
    assert.equal(again.issue_deadline_ms, op.issue_deadline_ms); assert.equal(again.reconcile_deadline_ms, op.reconcile_deadline_ms);
    // The Store itself refuses to move them, or to lengthen the bound past fifteen minutes.
    for (const sql of ['UPDATE publication_operations SET reconcile_deadline_ms=reconcile_deadline_ms+1000 WHERE op_id=?', 'UPDATE publication_operations SET issue_deadline_ms=0 WHERE op_id=?',
      'UPDATE publication_operations SET created_ms=created_ms+1000 WHERE op_id=?', 'DELETE FROM publication_operations WHERE op_id=?']) {
      assert.throws(() => store.db.prepare(sql).run(op.op_id), /./, sql);
    }
    assert.equal(store.publication.show(op.op_id).reconcile_deadline_ms, op.reconcile_deadline_ms);
    // After the issue deadline no new dispatch is granted: the branch is sent and seen, the draft is late.
    store.publication.observe({ op_id: op.op_id, kind: 'branch_head', head: sha(2) });
    clock.t = born + PUBLICATION_ISSUE_MS + 1;
    const late = store.publication.reserve({ stage: 'draft', ...intent('ledger_dead_1') });
    assert.equal(late.ok, false); assert.equal(late.code, 'issue_deadline_passed');
    // At the reconcile deadline an uncertain stage ends as one terminal, and a later touch cannot extend or change it.
    const id2 = uncertain(store, 'ledger_dead_2');
    clock.t += PUBLICATION_RECONCILE_MS - 1;
    assert.equal(store.publication.show(id2).terminal, null);
    clock.t += 2;
    const ended = store.publication.show(id2);
    assert.equal(ended.terminal, 'publication_indeterminate');
    const at = ended.terminal_detail;
    clock.t += 60 * MINUTE;
    assert.deepEqual(store.publication.show(id2).terminal_detail, at); assert.equal(store.publication.show(id2).reconcile_deadline_ms, ended.reconcile_deadline_ms);
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-36 a writer that creates the dalan/v1 ref between the check and the push is refused, and nothing is overwritten', async () => {
  const root = tmp('w3-36-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const f = fixture(root), store = openStore(root, clock);
    fs.writeFileSync(path.join(root, 'race'), f.base + '\n');
    const err = await refused(f.publish(f.makeRow('ledger_race_1'), { ledger: ledgerOver(store, { trace: f.trace }) }));
    assert.ok(err, 'the push was refused');
    assert.equal(f.creates(), 0, 'no pull request was opened');
    const [op] = store.publication.forRequest('ledger_race_1');
    assert.equal(f.remoteBranches().length, 1);
    assert.equal(gitIn(path.join(root, 'remote.git'), 'rev-parse', op.branch_ref), f.base, 'the other writer\'s ref is untouched');
    assert.ok(!store.publication.show(op.op_id).terminal || store.publication.show(op.op_id).terminal !== 'published');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-43 a dispatch with no settle is uncertain and is read back read-only, never sent again', async () => {
  const root = tmp('w3-43-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const f = fixture(root), store = openStore(root, clock);
    // The process dies after the push: every call to the Store after the reserve is lost.
    const inner = ledgerOver(store, { trace: f.trace });
    let reserved = false;
    // The draft intent is readable (peek works); only the claim reserve and later calls are lost: the original ledger_unconfirmed path.
    const dying = { check: inner.check, peek: inner.peek, reserve: async p => { if (reserved) throw new Error('process gone'); const r = await inner.reserve(p); reserved = true; return r; },
      settle: async () => { throw new Error('process gone'); }, observe: async () => { throw new Error('process gone'); }, complete: async () => { throw new Error('process gone'); } };
    const first = await refused(f.publish(f.makeRow('ledger_crash_1'), { ledger: dying }));
    assert.ok(reserved); assert.equal(f.pushes(), 1); assert.equal(f.creates(), 0);
    assert.equal(first.publicationCode, 'ledger_unconfirmed', 'the draft is not reserved, so it is not created');
    const [held] = store.publication.forRequest('ledger_crash_1');
    assert.equal(held.stage, 'reserved_branch');
    // The claim lapses: the stage is uncertain, and the next run only reads the remote.
    clock.t += PUBLICATION_CLAIM_MS + 1000;
    assert.equal(store.publication.show(held.op_id).stage, 'dispatch_uncertain');
    assert.equal(store.publication.show(held.op_id).uncertain_stage, 'branch');
    await f.publish(f.makeRow('ledger_crash_1'), { ledger: ledgerOver(store, { trace: f.trace }) });
    // M-064 (v3:596): the read-back proves the branch, and no draft was ever claimed, so the draft gets its one create under a claim.
    assert.equal(f.pushes(), 1, 'read-only for the branch: no second push'); assert.equal(f.creates(), 1, 'one draft, after the branch proof');
    const after = store.publication.show(held.op_id);
    assert.ok(after.observations.some(o => o.kind === 'dispatch_uncertain'), 'the uncertain dispatch is on the record');
    assert.ok(after.observations.some(o => o.kind === 'branch_head' && o.data.exact === true), 'the exact head read back is on the record');
    assert.equal(after.stage, 'observed_draft', 'the read-back settles the branch stage, then the draft is seen');
    await refused(f.publish(f.makeRow('ledger_crash_1'), { ledger: ledgerOver(store, { trace: f.trace }) }));
    assert.equal(f.pushes(), 1); assert.equal(f.creates(), 1, 'never a second draft');
    // The other half: the remote shows nothing. The refusal is the answer; the absence decides nothing and is recorded.
    const g = fixture(tmp('w3-43b-')); const s2 = openStore(g.root, clock);
    const lost = ledgerOver(s2, { trace: g.trace, hooks: { reserve: () => { throw new Error('reply lost'); } } });
    await refused(g.publish(g.makeRow('ledger_crash_2'), { ledger: lost }));
    clock.t += PUBLICATION_CLAIM_MS + 1000;
    const err = await refused(g.publish(g.makeRow('ledger_crash_2'), { ledger: ledgerOver(s2, { trace: g.trace }) }));
    assert.equal(err.publicationCode, 'uncertain'); assert.equal(g.pushes(), 0); assert.equal(g.creates(), 0);
    const [two] = s2.publication.forRequest('ledger_crash_2');
    assert.equal(two.stage, 'dispatch_uncertain'); assert.equal(two.terminal, null);
    assert.ok(two.observations.some(o => o.kind === 'branch_head' && o.data.head === null), 'absence is an observation, not a conclusion');
    s2.db.close(); fs.rmSync(g.root, { recursive: true, force: true });
    // r091-wide-draft-login-mutants: when the Store is unreachable for the draft intent too, the draft route stays fenced before any claim
    // is attempted. Same crash, no readable intent: still one push and no draft.
    {
      const h = fixture(tmp('w3-43d-')), s3 = openStore(h.root, clock), inner3 = ledgerOver(s3, { trace: h.trace });
      let reserved3 = false;
      const gone = async () => { throw new Error('process gone'); };
      const blind = { check: inner3.check, reserve: async p => { if (reserved3) throw new Error('process gone'); const r = await inner3.reserve(p); reserved3 = true; return r; }, settle: gone, observe: gone, complete: gone };
      const blindFirst = await refused(h.publish(h.makeRow('ledger_crash_3'), { ledger: blind }));
      assert.ok(reserved3); assert.equal(h.pushes(), 1); assert.equal(h.creates(), 0);
      assert.equal(blindFirst.publicationCode, 'authority'); assert.equal(blindFirst.local_code, 'draft_route_unfenced');
      s3.db.close(); fs.rmSync(h.root, { recursive: true, force: true });
    }
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-43 a branch head or a pull request that contradicts the intent ends the operation as observed_conflict, and nothing is sent', async () => {
  const root = tmp('w3-43c-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const store = openStore(root, clock);
    // Branch: the ref exists at another head while the dispatch is uncertain.
    const id1 = uncertain(store, 'ledger_conf_1');
    const read = store.publication.observe({ op_id: id1, kind: 'branch_head', head: sha(9) });
    assert.equal(read.ok, true);
    const one = store.publication.show(id1);
    assert.equal(one.terminal, 'observed_conflict');
    assert.deepEqual(one.terminal_detail, { stage: 'branch', expected: one.commit_oid, observed: sha(9) });
    assert.equal(store.publication.reserve({ stage: 'draft', request_id: 'ledger_conf_1', repo: REPO, fields: one.intent_fields }).ok, false, 'no claim after a conflict');
    // Draft: the pull request at the ref has another head or base than the intent.
    const r = reserveBranch(store, 'ledger_conf_2'); assert.equal(r.ok, true);
    assert.equal(store.publication.settle({ op_id: r.op.op_id, claim: r.claim, outcome: 'sent' }).ok, true);
    store.publication.observe({ op_id: r.op.op_id, kind: 'branch_head', head: r.op.commit_oid });
    const d = store.publication.reserve({ stage: 'draft', request_id: 'ledger_conf_2', repo: REPO, fields: r.op.intent_fields });
    assert.equal(d.ok, true);
    assert.equal(store.publication.settle({ op_id: r.op.op_id, claim: d.claim, outcome: 'unknown' }).ok, true);
    const seen = store.publication.observe({ op_id: r.op.op_id, kind: 'draft', exact: false, contradicts: true, pr_url: 'https://github.com/example-owner/example-repo/pull/7', head: sha(8), base: 'other' });
    assert.equal(seen.ok, true);
    const two = store.publication.show(r.op.op_id);
    assert.equal(two.terminal, 'observed_conflict'); assert.equal(two.terminal_detail.stage, 'draft');
    assert.ok(two.observations.some(o => o.kind === 'draft' && o.data.exact === false));
    // A draft observation that does not contradict anything ends nothing.
    const id3 = uncertain(store, 'ledger_conf_3');
    store.publication.observe({ op_id: id3, kind: 'draft', exact: false });
    assert.equal(store.publication.show(id3).terminal, null);
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-44 an uncertain stage ends once as indeterminate, and late evidence is a notice, not a new terminal', async () => {
  const root = tmp('w3-44-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const store = openStore(root, clock);
    admitJob(store, 'ledger_note_1');
    const opId = uncertain(store, 'ledger_note_1');
    clock.t += PUBLICATION_RECONCILE_MS + 1;
    const ended = store.publication.show(opId);
    assert.equal(ended.terminal, 'publication_indeterminate');
    assert.deepEqual(ended.terminal_detail, { stage: 'branch', target: ended.branch_ref, prior_effect: 'none', fence: 'retained' });
    const lifecycle = () => store.db.prepare("SELECT count(*) AS n FROM continuing_events WHERE request_id=? AND kind<>'publication_evidence'").get('ledger_note_1').n;
    const before = lifecycle();
    const events = () => continuingPage(store.db, 'ledger_note_1', { limit: 100 }).events.filter(e => e.kind === 'publication_evidence');
    assert.equal(events().length, 0);
    // The remote answers late with exactly the intended head.
    const late = store.publication.observe({ op_id: opId, kind: 'branch_head', head: sha(2) });
    assert.equal(late.ok, true);
    const last = late.op.observations.at(-1);
    assert.equal(last.notice, 'enqueued'); assert.equal(last.data.exact, true);
    assert.equal(late.op.terminal, 'publication_indeterminate', 'no new terminal'); assert.deepEqual(late.op.terminal_detail, ended.terminal_detail);
    assert.equal(events().length, 1); assert.equal(events()[0].operation, opId);
    assert.equal(lifecycle(), before, 'nothing else woke or changed in the job');
    // The same fact again appends an observation and no second notice.
    const again = store.publication.observe({ op_id: opId, kind: 'branch_head', head: sha(2) });
    assert.equal(again.op.observations.length, late.op.observations.length + 1); assert.equal(again.op.observations.at(-1).notice, 'already_noticed');
    assert.equal(events().length, 1);
    // A job with no return binding: the evidence is kept and says the notice had nowhere to go.
    const bare = uncertain(store, 'ledger_note_2');
    clock.t += PUBLICATION_RECONCILE_MS + 1;
    store.publication.show(bare);
    const none = store.publication.observe({ op_id: bare, kind: 'branch_head', head: sha(2) });
    assert.equal(none.op.observations.at(-1).notice, 'no_destination');
    assert.equal(none.op.terminal, 'publication_indeterminate');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-44 an unresolved intent becomes indeterminate at its bound with no caller touching the ledger, and the late notice goes only to a destination that still holds its rights', async () => {
  const root = tmp('w3-44b-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const store = openStore(root, clock);
    admitJob(store, 'ledger_sweep_1');
    const opId = uncertain(store, 'ledger_sweep_1');
    // Nobody calls show, peek, reserve or observe: only the bridge's own periodic sweep runs, on the Store clock.
    clock.t += PUBLICATION_RECONCILE_MS - 1000;
    assert.equal(store.sweepPublications(), 0, 'not yet at the bound');
    assert.equal(store.db.prepare('SELECT terminal FROM publication_operations WHERE op_id=?').get(opId).terminal, null);
    clock.t += 1000;
    assert.equal(store.sweepPublications(), 1);
    const row = store.db.prepare('SELECT terminal,terminal_detail FROM publication_operations WHERE op_id=?').get(opId);
    assert.equal(row.terminal, 'publication_indeterminate');
    assert.deepEqual(JSON.parse(row.terminal_detail), { stage: 'branch', target: store.db.prepare('SELECT branch_ref FROM publication_operations WHERE op_id=?').get(opId).branch_ref, prior_effect: 'none', fence: 'retained' });
    assert.equal(store.sweepPublications(), 0, 'ends once');
    // An unsettled claim with no one calling lapses to uncertain by the same sweep, then ends at the bound.
    admitJob(store, 'ledger_sweep_2');
    const open = reserveBranch(store, 'ledger_sweep_2');
    clock.t += PUBLICATION_CLAIM_MS + 1; store.sweepPublications();
    assert.equal(store.db.prepare('SELECT stage FROM publication_operations WHERE op_id=?').get(open.op.op_id).stage, 'dispatch_uncertain');
    clock.t += PUBLICATION_RECONCILE_MS; store.sweepPublications();
    assert.equal(store.db.prepare('SELECT terminal FROM publication_operations WHERE op_id=?').get(open.op.op_id).terminal, 'publication_indeterminate');

    // The later readback notice goes to the original W2 destination while it holds its rights, as a typed event a poll-only reader replays.
    const events = id => continuingPage(store.db, id, { limit: 100 }).events.filter(e => e.kind === 'publication_evidence');
    const ok = store.publication.observe({ op_id: opId, kind: 'branch_head', head: sha(2) });
    assert.equal(ok.op.observations.at(-1).notice, 'enqueued');
    const replay = continuingPage(store.db, 'ledger_sweep_1', { after: 0, limit: 1 });
    const first = continuingPage(store.db, 'ledger_sweep_1', { after: 0, limit: 100 }).events.filter(e => e.kind === 'publication_evidence');
    assert.equal(first.length, 1); assert.equal(first[0].operation, opId); assert.ok(replay.next_cursor >= 0);

    // The destination's rights lapsed (its retention ended): the notice is recorded undeliverable and sent nowhere.
    admitJob(store, 'ledger_sweep_3');
    store.db.prepare("INSERT INTO w2_return_terminal(request_id,receipt_id,outcome,occurred_ms) VALUES(?,?,?,?)").run('ledger_sweep_3', null, 'completed', clock.t - 31 * 86400000);
    const lapsed = uncertain(store, 'ledger_sweep_3');
    clock.t += PUBLICATION_RECONCILE_MS + 1; store.sweepPublications();
    const before = store.db.prepare('SELECT count(*) AS n FROM continuing_events').get().n;
    const none = store.publication.observe({ op_id: lapsed, kind: 'branch_head', head: sha(2) });
    assert.equal(none.op.observations.at(-1).notice, 'undeliverable');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM continuing_events').get().n, before, 'no event anywhere');
    assert.equal(events('ledger_sweep_3').length, 0);
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('M-024 a row left at a sent or seen stage with no claim still gets its one terminal at the bound, by the effect it reached', async () => {
  const root = tmp('m024-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const store = openStore(root, clock);
    const terminalOf = opId => store.db.prepare('SELECT terminal,terminal_detail FROM publication_operations WHERE op_id=?').get(opId);
    // Branch pushed and settled sent; the read-back failed, so the row stays at dispatched_branch (the finding's sequence B).
    const sent = reserveBranch(store, 'm024_branch_sent'); store.publication.settle({ op_id: sent.op.op_id, claim: sent.claim, outcome: 'sent' });
    // Branch seen exactly; nothing more happened (no draft claimed).
    const seen = reserveBranch(store, 'm024_branch_seen'); store.publication.settle({ op_id: seen.op.op_id, claim: seen.claim, outcome: 'sent' });
    store.publication.observe({ op_id: seen.op.op_id, kind: 'branch_head', head: seen.op.commit_oid });
    // Draft created and settled sent, but its read-back did not match, so the row stays at dispatched_draft (sequence A).
    const draft = reserveBranch(store, 'm024_draft_sent'); store.publication.settle({ op_id: draft.op.op_id, claim: draft.claim, outcome: 'sent' });
    store.publication.observe({ op_id: draft.op.op_id, kind: 'branch_head', head: draft.op.commit_oid });
    const d = store.publication.reserve({ stage: 'draft', request_id: 'm024_draft_sent', repo: REPO, fields: draft.op.intent_fields });
    store.publication.settle({ op_id: draft.op.op_id, claim: d.claim, outcome: 'sent' });
    store.publication.observe({ op_id: draft.op.op_id, kind: 'draft', exact: false, state: 'open' });
    // Draft read back exactly, then the complete call was lost (sequence C).
    const full = reserveBranch(store, 'm024_draft_seen'); store.publication.settle({ op_id: full.op.op_id, claim: full.claim, outcome: 'sent' });
    store.publication.observe({ op_id: full.op.op_id, kind: 'branch_head', head: full.op.commit_oid });
    const fd = store.publication.reserve({ stage: 'draft', request_id: 'm024_draft_seen', repo: REPO, fields: full.op.intent_fields });
    store.publication.settle({ op_id: full.op.op_id, claim: fd.claim, outcome: 'sent' });
    store.publication.observe({ op_id: full.op.op_id, kind: 'draft', exact: true, pr_url: 'https://github.com/example-owner/example-repo/pull/4', state: 'open' });
    const ids = [sent, seen, draft, full].map(r => r.op.op_id);
    clock.t += PUBLICATION_RECONCILE_MS - 1000;
    assert.equal(store.sweepPublications(), 0, 'not yet at the bound');
    assert.ok(ids.every(id => terminalOf(id).terminal === null));
    clock.t += 1000;
    assert.equal(store.sweepPublications(), 2, 'the two unread stages end indeterminate');
    assert.deepEqual(ids.map(id => terminalOf(id).terminal), ['publication_indeterminate', 'published', 'publication_indeterminate', 'published']);
    // R-010: the sweep records the dispatched stage it came from, so prior_effect names the effect actually sent,
    // not the stale prior_stage ('none' for the branch, 'branch_observed' for the draft).
    assert.deepEqual(JSON.parse(terminalOf(sent.op.op_id).terminal_detail), { stage: 'branch', target: sent.op.branch_ref, prior_effect: 'branch_sent', fence: 'retained' });
    assert.deepEqual(JSON.parse(terminalOf(draft.op.op_id).terminal_detail), { stage: 'draft', target: draft.op.branch_ref, prior_effect: 'draft_sent', fence: 'retained' });
    assert.equal(store.publication.show(sent.op.op_id).prior_effect, 'branch_sent');
    assert.equal(store.publication.show(draft.op.op_id).prior_effect, 'draft_sent');
    assert.equal(JSON.parse(terminalOf(full.op.op_id).terminal_detail).stage, 'observed_draft');
    assert.equal(store.sweepPublications(), 0, 'ends once');
    // The indeterminate draft is the owner's to resolve, as any other uncertain stage, so a later selection is not blocked for ever.
    const abandoned = store.publication.resolve({ op_id: draft.op.op_id, action: 'abandon_with_tombstone', reason: 'the reviewer marked it ready' });
    assert.equal(abandoned.ok, true, JSON.stringify(abandoned));
    assert.equal(abandoned.op.terminal, 'publication_indeterminate', 'still one terminal');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('M-024 a publication whose complete is refused says so in its result, and the sweep still ends it as published', async () => {
  const root = tmp('m024b-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const f = fixture(root), store = openStore(root, clock);
    const inner = ledgerOver(store, { trace: f.trace });
    const result = await f.publish(f.makeRow('m024_complete_1'), { ledger: { ...inner, complete: async () => ({ ok: false, code: 'not_complete' }) } });
    assert.ok(result.pr_url, JSON.stringify(result));
    assert.ok((result.warnings ?? []).some(w => /did not record this publication as published \(not_complete\)/.test(w)), JSON.stringify(result.warnings));
    const [op] = store.publication.forRequest('m024_complete_1');
    assert.equal(op.stage, 'observed_draft'); assert.equal(op.terminal, null);
    clock.t += PUBLICATION_RECONCILE_MS + 1; store.sweepPublications();
    assert.equal(store.publication.forRequest('m024_complete_1')[0].terminal, 'published');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('M-064 a branch pushed by an earlier run that never claimed its draft gets its one draft on the next run, and only one', async () => {
  const root = tmp('m064-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const f = fixture(root), store = openStore(root, clock), row = f.makeRow('m064_rerun_1');
    // Run 1 pushes the branch and stops before the draft is claimed (killed, timed out): no create, the row at observed_branch.
    const killed = ledgerOver(store, { trace: f.trace, before: { reserve: p => { if (p.stage === 'draft') throw new Error('process gone'); } } });
    await refused(f.publish(row, { ledger: killed }));
    assert.equal(f.pushes(), 1); assert.equal(f.creates(), 0);
    assert.equal(store.publication.forRequest('m064_rerun_1')[0].stage, 'observed_branch');
    // Run 2 sees the exact branch: it claims the draft through the ledger and creates it once.
    const second = await f.publish(row, { ledger: ledgerOver(store, { trace: f.trace }) });
    assert.equal(f.pushes(), 1, 'no second push'); assert.equal(f.creates(), 1, 'one draft create');
    assert.match(second.pr_url ?? '', new RegExp('^https://github.com/' + REPO + '/pull/[1-9]\\d*$'), JSON.stringify(second));
    const [op] = store.publication.forRequest('m064_rerun_1');
    assert.equal(op.stage, 'observed_draft'); assert.equal(op.terminal, 'published');
    // A later run never creates a second one: the operation ended.
    await refused(f.publish(row, { ledger: ledgerOver(store, { trace: f.trace }) }));
    assert.equal(f.creates(), 1, 'still one draft create');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('M-064 a branch whose draft was claimed before is only read back on the next run, never created again', async () => {
  const root = tmp('m064b-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const f = fixture(root), store = openStore(root, clock), row = f.makeRow('m064_claimed_1');
    // Run 1 claims the draft and dies before the create: the claim lapses to an uncertain draft stage.
    const killed = ledgerOver(store, { trace: f.trace, before: { check: p => { if (store.publication.show(p.op_id).stage === 'reserved_draft') throw new Error('process gone'); } } });
    await refused(f.publish(row, { ledger: killed }));
    assert.equal(f.pushes(), 1); assert.equal(f.creates(), 0);
    clock.t += PUBLICATION_CLAIM_MS + 1000;
    const [held] = store.publication.forRequest('m064_claimed_1');
    assert.equal(store.publication.show(held.op_id).stage, 'dispatch_uncertain');
    await refused(f.publish(row, { ledger: ledgerOver(store, { trace: f.trace }) }));
    assert.equal(f.creates(), 0, 'read-only: no create after a claimed draft');
    assert.ok(f.calls(/^\["gh","pr","list"/).length >= 1, 'the next run looked for the draft');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-18 a later owner selection that changes the base or narrows the effect is a new linked intent, never a broader one, and the first intent is unchanged', async () => {
  const root = tmp('w3-18-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const store = openStore(root, clock);
    const effect = (declared, selected) => ({ schema: 'x', base: { ref: 'refs/heads/main' }, effect: { declared, selected } });
    const first = store.publication.reserve({ stage: 'branch', ...intent('ledger_link_1'), binding: effect('draft', 'draft') });
    assert.equal(first.ok, true);
    store.publication.settle({ op_id: first.op.op_id, claim: first.claim, outcome: 'unknown' });
    const before = JSON.stringify(store.publication.show(first.op.op_id));
    const link = (reason, declared, selected) => ({ from: first.op.op_id, reason, declared, selected });
    // The same number with another base is a collision (never a silent second intent) unless it is linked under a new number.
    assert.equal(store.publication.reserve({ stage: 'branch', ...intent('ledger_link_1', { base: sha(3) }) }).code, 'generation_conflict');
    const other = intent('ledger_link_1', { generation: 2, base: sha(3) });
    const second = store.publication.reserve({ stage: 'branch', ...other, binding: effect('draft', 'draft'), link: link('owner_base', 'draft', 'draft') });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.op.generation, 2); assert.deepEqual(second.op.linked_from, link('owner_base', 'draft', 'draft'));
    assert.equal(JSON.stringify(store.publication.show(first.op.op_id)), before, 'the original intent is unchanged');
    // A link that names no change of base or effect is refused, and so is one that would do more than the job declared.
    const same = store.publication.reserve({ stage: 'branch', ...intent('ledger_link_1', { generation: 3 }), link: link('owner_base', 'draft', 'draft') });
    assert.equal(same.code, 'link_not_a_selection');
    const broaden = store.publication.reserve({ stage: 'branch', ...intent('ledger_link_1', { generation: 3, base: sha(4) }), link: link('owner_base', 'branch', 'draft') });
    assert.equal(broaden.code, 'broadens_declared_effect');
    const strange = store.publication.reserve({ stage: 'branch', ...intent('ledger_link_1', { generation: 3, base: sha(4) }), link: { from: 'other_job~1', reason: 'owner_base', declared: 'draft', selected: 'draft' } });
    assert.equal(strange.code, 'intent_invalid');
    assert.equal(store.publication.forRequest('ledger_link_1').length, 2, 'refusals created nothing');
    // Narrowing: less than the earlier intent did, never more.
    const narrower = store.publication.reserve({ stage: 'branch', ...intent('ledger_link_1', { generation: 3 }), binding: effect('draft', 'branch'), link: link('owner_narrowed', 'draft', 'branch') });
    assert.equal(narrower.ok, true); assert.equal(narrower.op.linked_from.reason, 'owner_narrowed');
    assert.equal(store.publication.reserve({ stage: 'branch', ...intent('ledger_link_1', { generation: 4 }), link: { from: second.op.op_id, reason: 'owner_narrowed', declared: 'draft', selected: 'draft' } }).code, 'link_not_a_selection');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const b2Effect = selected => ({ effect: { declared: 'draft', selected } });
const b2Reserve = (store, id, binding, options = {}) => store.publication.reserve({
  stage: 'branch', ...intent(id, options), binding, ...(options.link ? { link: options.link } : {}),
});
function b2Fixture(fn) {
  const root = tmp('w3-b2-'), store = openStore(root, { t: Date.parse('2026-12-14T10:00:00Z') });
  try { fn((...args) => b2Reserve(store, ...args), store); }
  finally { store.db.close(); fs.rmSync(root, { recursive: true, force: true }); }
}
test('B2 old bindings cannot be reused by a modern publisher', () => b2Fixture((reserve, store) => {
  const legacy = reserve('b2_legacy_job', null);
  assert.equal(legacy.ok, true);
  const unbound = reserve('b2_legacy_job', b2Effect('draft'));
  assert.equal(unbound.code, 'publication_effect_unbound');
  assert.match(unbound.message, /--new-operation/);
  assert.equal(store.publication.show(legacy.op.op_id).binding, null);
}));
test('B2 a branch cannot be widened to a draft in place or by changing base', () => b2Fixture(reserve => {
  const branch = reserve('b2_branch_job', b2Effect('branch'));
  assert.equal(branch.ok, true);
  assert.equal(reserve('b2_branch_job', b2Effect('draft')).code, 'publication_effect_widening');
  assert.equal(reserve('b2_branch_job', b2Effect('draft'), {generation:2,base:sha(3),
    link:{from:branch.op.op_id,reason:'owner_base',declared:'draft',selected:'draft'}}).code, 'publication_effect_widening');
}));
test('B2 narrowing needs an owner link, and can coincide with changing base', () => b2Fixture(reserve => {
  const draft = reserve('b2_draft_job', b2Effect('draft'));
  assert.equal(draft.ok, true);
  assert.equal(reserve('b2_draft_job', b2Effect('branch')).code, 'publication_effect_requires_owner_link');
  assert.equal(reserve('b2_draft_job', b2Effect('branch'), {generation:2}).code, 'publication_effect_requires_owner_link');
  for (const [generation,base,reason] of [[2,sha(1),'owner_narrowed'],[3,sha(3),'owner_base']]) {
    const narrow = reserve('b2_draft_job', b2Effect('branch'), {generation,base,
      link:{from:draft.op.op_id,reason,declared:'draft',selected:'branch'}});
    assert.equal(narrow.ok, true, JSON.stringify(narrow));
    assert.equal(narrow.op.binding.effect.selected, 'branch');
  }
}));

test('W3-18 materialize: --base chosen later after a first publication creates a linked intent under a new number, and a draft for a branch job writes nothing', async () => {
  const root = tmp('w3-18b-'), clock = { t: Date.now() };
  try {
    const f = fixture(root), store = openStore(root, clock);
    gitIn(f.bare, 'branch', 'release', f.base);
    const ledger = ledgerOver(store, { trace: f.trace });
    const row = f.makeRow('ledger_sel_1');
    const first = await f.publish(row, { ledger });
    assert.equal(first.generation, 1); assert.equal(f.pushes(), 1); assert.equal(f.creates(), 1);
    const op1 = store.publication.show('ledger_sel_1~1'), before = JSON.stringify(op1);
    // The owner chooses another base, and a branch only, on the same job later.
    const pushes = f.pushes();
    const later = await f.publish(row, { ledger, prBase: 'release', branchOnly: true });
    assert.equal(later.generation, 2, 'a new generation, not generation_conflict');
    const op2 = store.publication.show('ledger_sel_1~2');
    assert.equal(op2.linked_from.from, 'ledger_sel_1~1'); assert.equal(op2.linked_from.reason, 'owner_base');
    assert.deepEqual(op2.linked_from, { from: 'ledger_sel_1~1', reason: 'owner_base', declared: 'draft', selected: 'branch' });
    assert.equal(f.pushes(), pushes + 1); assert.equal(f.creates(), 1, 'branch only: no second pull request');
    assert.equal(JSON.stringify(store.publication.show('ledger_sel_1~1')), before, 'the original intent is unchanged');
    // A job that declared a branch is never given a draft by a later selection: nothing is written and no intent is created.
    const branchJob = f.makeRow('ledger_sel_2'); branchJob.report.delegated_result.requirements.publication = 'branch';
    const writes = { pushes: f.pushes(), creates: f.creates() };
    const refusal = await f.publish(branchJob, { ledger, requireDraft: true });
    assert.equal(refusal.published, false); assert.equal(refusal.reason, 'draft_not_requested');
    assert.deepEqual({ pushes: f.pushes(), creates: f.creates() }, writes);
    assert.equal(store.publication.forRequest('ledger_sel_2').length, 0);
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-44 a destination whose relationship ended is undeliverable and gets no event', async () => {
  const root = tmp('w3-44c-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const store = openStore(root, clock);
    admitJob(store, 'ledger_ended_1');
    store.db.prepare("INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at,ended_at) VALUES('rel_ended','[]','x','outbound_only','inbox_only','none',?,?)").run('2026-12-14T09:00:00Z', '2026-12-14T09:30:00Z');
    store.db.prepare("UPDATE assignments SET relationship_id='rel_ended' WHERE request_id='ledger_ended_1'").run();
    const opId = uncertain(store, 'ledger_ended_1');
    clock.t += PUBLICATION_RECONCILE_MS + 1; store.sweepPublications();
    const before = store.db.prepare('SELECT count(*) AS n FROM continuing_events').get().n;
    const late = store.publication.observe({ op_id: opId, kind: 'branch_head', head: sha(2) });
    assert.equal(late.op.observations.at(-1).notice, 'undeliverable');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM continuing_events').get().n, before);
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-18 a retry of an uncertain linked run adopts its number, and a selection made while an earlier publication is unsettled writes nothing', async () => {
  const root = tmp('w3-18c-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const f = fixture(root), store = openStore(root, clock);
    gitIn(f.bare, 'branch', 'release', f.base);
    const dyingAfterReserve = () => { const inner = ledgerOver(store, { trace: f.trace }); let reserved = false;
      return { check: inner.check, peek: inner.peek, reserve: async p => { if (reserved) throw new Error('process gone'); const r = await inner.reserve(p); reserved = true; return r; },
        settle: async () => { throw new Error('process gone'); }, observe: async () => { throw new Error('process gone'); }, complete: async () => { throw new Error('process gone'); } }; };
    // Run 1 publishes fully (main). Run 2 chooses another base and dies after its push: generation 2, linked, uncertain.
    const row = f.makeRow('ledger_adopt_1');
    await f.publish(row, { ledger: ledgerOver(store, { trace: f.trace }) });
    await f.publish(row, { ledger: dyingAfterReserve(), prBase: 'release', branchOnly: true }).catch(() => {});
    clock.t += PUBLICATION_CLAIM_MS + 1000;
    assert.equal(store.publication.show('ledger_adopt_1~2').stage, 'dispatch_uncertain');
    const pushes = f.pushes();
    // Run 3 asks for the same thing: it adopts generation 2 (the ledger's own rules apply), and mints no generation 3.
    await f.publish(row, { ledger: ledgerOver(store, { trace: f.trace }), prBase: 'release', branchOnly: true }).catch(() => {});
    assert.equal(store.publication.forRequest('ledger_adopt_1').length, 2, 'no third generation');
    assert.equal(f.pushes(), pushes, 'read-only: nothing sent again');

    // The log-absent path: run 1 never succeeded, so no publication-log row exists. A later --base meets an unsettled run 1 and writes nothing.
    const g = fixture(tmp('w3-18d-')); const s2 = openStore(g.root, clock);
    gitIn(g.bare, 'branch', 'release', g.base);
    const dying2 = () => { const inner = ledgerOver(s2, { trace: g.trace }); let reserved = false;
      return { check: inner.check, peek: inner.peek, reserve: async p => { if (reserved) throw new Error('process gone'); const r = await inner.reserve(p); reserved = true; return r; },
        settle: async () => { throw new Error('process gone'); }, observe: async () => { throw new Error('process gone'); }, complete: async () => { throw new Error('process gone'); } }; };
    const rowG = g.makeRow('ledger_adopt_2');
    await refused(g.publish(rowG, { ledger: dying2() }));
    clock.t += PUBLICATION_CLAIM_MS + 1000;
    const before = g.pushes();
    const baseRefusal = await refused(g.publish(rowG, { ledger: ledgerOver(s2, { trace: g.trace }), prBase: 'release' }));
    assert.equal(baseRefusal.refusal, 'earlier_publication_unresolved'); assert.match(baseRefusal.message, /generation 1/);
    assert.equal(g.pushes(), before); assert.equal(g.creates(), 0);
    // Narrowing a draft whose first attempt is unsettled is refused the same way, with nothing sent.
    const narrow = await refused(g.publish(rowG, { ledger: ledgerOver(s2, { trace: g.trace }), branchOnly: true }));
    assert.equal(narrow.refusal, 'earlier_publication_unresolved');
    assert.equal(g.pushes(), before); assert.equal(g.creates(), 0);
    assert.equal(s2.publication.forRequest('ledger_adopt_2').length, 1, 'no new intent was made');
    // Past its bound, run 1 ends indeterminate: a send may still land late, so a later --base is still refused until the owner resolves it.
    clock.t += 30 * 24 * 3600 * 1000; s2.sweepPublications();
    assert.equal(s2.publication.show('ledger_adopt_2~1').terminal, 'publication_indeterminate');
    const lateRefusal = await refused(g.publish(rowG, { ledger: ledgerOver(s2, { trace: g.trace }), prBase: 'release' }));
    assert.equal(lateRefusal.refusal, 'earlier_publication_unresolved');
    assert.equal(g.pushes(), before); assert.equal(g.creates(), 0);
    s2.db.close(); fs.rmSync(g.root, { recursive: true, force: true });
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-45 the owner settles an uncertain stage with three commands, each with its refusals', async () => {
  const root = tmp('w3-45-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const store = openStore(root, clock), P = store.publication;
    const resolve = (op_id, action, reason = 'owner checked the repository') => P.resolve({ op_id, action, reason });
    // Refusals common to all three.
    const live = reserveBranch(store, 'ledger_res_0');
    assert.equal(resolve(live.op.op_id, 'accept_observed').code, 'nothing_to_resolve', 'a stage in flight is not uncertain');
    const a = uncertain(store, 'ledger_res_1');
    assert.equal(resolve(a, 'accept_observed', '').code, 'reason_required');
    assert.equal(resolve(a, 'delete_it').code, 'resolution_invalid');
    assert.equal(resolve('missing~1', 'abandon_with_tombstone').code, 'no_operation');
    // accept_observed needs an exact stored observation; absence and look-alikes do not count.
    assert.equal(resolve(a, 'accept_observed').code, 'observation_does_not_match');
    clock.t += PUBLICATION_RECONCILE_MS + 1;
    P.observe({ op_id: a, kind: 'branch_head', head: null });
    P.observe({ op_id: a, kind: 'branch_head', head: sha(9) });   // a different head: a conflict can not be accepted
    assert.equal(P.show(a).terminal, 'publication_indeterminate');
    assert.equal(resolve(a, 'accept_observed').code, 'observation_does_not_match');
    P.observe({ op_id: a, kind: 'branch_head', head: sha(2) });
    const accepted = resolve(a, 'accept_observed');
    assert.equal(accepted.ok, true); assert.equal(accepted.op.stage, 'observed_branch'); assert.equal(accepted.op.resolution.action, 'accept_observed');
    assert.equal(resolve(a, 'accept_observed').repeated, true, 'the same command again changes nothing');
    assert.equal(resolve(a, 'abandon_with_tombstone').code, 'already_resolved');
    // proved_nonapplication needs the provider's own statement; a missing record is not one.
    const b = uncertain(store, 'ledger_res_2');
    assert.equal(resolve(b, 'proved_nonapplication').code, 'no_affirmative_observation');
    P.observe({ op_id: b, kind: 'branch_head', head: null });
    assert.equal(resolve(b, 'proved_nonapplication').code, 'no_affirmative_observation', 'absence is not proof');
    assert.equal(P.observe({ op_id: b, kind: 'provider_nonapplication', stage: 'branch' }).code, 'observation_invalid', 'the statement must say what it is');
    P.observe({ op_id: b, kind: 'provider_nonapplication', stage: 'branch', evidence: 'repository audit log shows no push by this token' });
    const proved = resolve(b, 'proved_nonapplication');
    assert.equal(proved.ok, true); assert.equal(proved.op.terminal, 'refused_before_write'); assert.equal(proved.op.resolution.action, 'proved_nonapplication');
    // abandon_with_tombstone ends reconciliation, keeps the ref fenced, and names the residual risk.
    const c = uncertain(store, 'ledger_res_3');
    const gone = resolve(c, 'abandon_with_tombstone', 'the repository was deleted');
    assert.equal(gone.ok, true); assert.equal(gone.op.tombstone, true); assert.equal(gone.op.terminal, 'publication_indeterminate');
    assert.equal(gone.op.resolution.residual_risk, 'late_effect_or_duplicate'); assert.equal(gone.op.terminal_detail.abandoned, true);
    assert.equal(reserveBranch(store, 'ledger_res_3').code, 'tombstoned', 'the fenced ref is never reserved again');
    // None of the three writes to the forge: the Store has no such path, and nothing here ran git or gh.
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-48 a process killed between the push and the settle can never lead to a second push, or to more than the one draft the branch proof allows', async () => {
  const root = tmp('w3-48-'), clock = { t: Date.now() };
  try {
    const f = fixture(root);
    const store = fixturePublicationLedger(new Store(path.join(root, 'bridge.db'), { now: () => clock.t }), REPO);
    const killChild = row => {
      fs.writeFileSync(path.join(root, 'child.json'), JSON.stringify({ row, work: f.work, grantFile: f.grantFile, trace: f.trace, patch: f.patch.toString('base64') }));
      const r = spawnSync(process.execPath, [new URL(import.meta.url).pathname], { env: { ...process.env, W3_LEDGER_CHILD: root }, encoding: 'utf8', timeout: 120000 });
      assert.equal(r.signal, 'SIGKILL', 'the child died between the push and the settle: ' + r.stderr);
    };
    // Case 1: the pushed branch is still on the remote.
    const one = f.makeRow('ledger_kill_1');
    killChild(one);
    assert.equal(f.pushes(), 1); assert.equal(f.creates(), 0);
    const [opOne] = store.publication.forRequest('ledger_kill_1');
    assert.equal(opOne.stage, 'reserved_branch', 'the dead process left a claim and no receipt');
    clock.t += PUBLICATION_CLAIM_MS + 5000;
    // M-064 (v3:596): the rerun reads the exact branch back; no draft was ever claimed, so it opens the one draft under a claim.
    await f.publish(one, { ledger: ledgerOver(store, { trace: f.trace }) });
    await refused(f.publish(one, { ledger: ledgerOver(store, { trace: f.trace }) }));
    assert.equal(f.pushes(), 1, 'rerun: zero further pushes'); assert.equal(f.creates(), 1, 'rerun: one draft in all, never a second');
    assert.equal(store.publication.show(opOne.op_id).stage, 'observed_draft');
    // Case 2: the remote shows nothing after the kill (a lost push, or a deleted branch). No receipt is not permission.
    const two = f.makeRow('ledger_kill_2');
    clock.t = Date.now();
    killChild(two);
    assert.equal(f.pushes(), 2);
    const [opTwo] = store.publication.forRequest('ledger_kill_2');
    gitIn(f.bare, 'update-ref', '-d', opTwo.branch_ref);
    clock.t += PUBLICATION_CLAIM_MS + 5000;
    for (let i = 0; i < 2; i++) await refused(f.publish(two, { ledger: ledgerOver(store, { trace: f.trace }) }));
    clock.t += PUBLICATION_RECONCILE_MS + 5000;
    const final = await refused(f.publish(two, { ledger: ledgerOver(store, { trace: f.trace }) }));
    assert.equal(final.publicationCode, 'uncertain');
    assert.equal(store.publication.show(opTwo.op_id).terminal, 'publication_indeterminate');
    assert.equal(f.pushes(), 2, 'no push after the kill, with or without a receipt'); assert.equal(f.creates(), 1, 'no draft for the lost branch (the one is case 1)');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-35 the ref encoding is pinned: the same fields give the same name, and any changed field, split or invalid value does not', () => {
  const o = 'a'.repeat(40), c = 'b'.repeat(40);
  const fields = ['o', 'github.com', 'head-ns', 'head', 'base-ns', 'base', 'refs/heads/main', o, 'work', 1, c];
  assert.deepEqual(encodePublicationRef(fields), {
    sha256: '94e408b4315f39b1f1982ff1494daae31454d93a5a5c573b62430e5f4982a130',
    ref: 'refs/heads/dalan/v1/94e408b4315f39b1f1982ff1494daae31454d93a',
  });
  const variant = (namespace, repo) => fields.with(2, namespace).with(3, repo);
  assert.notEqual(encodePublicationRef(variant('x', 'yz')).sha256, encodePublicationRef(variant('xy', 'z')).sha256, 'field boundaries are part of the hash');
  assert.notEqual(encodePublicationRef(variant('café', 'x')).sha256, encodePublicationRef(variant('CAfé', 'x')).sha256, 'case is kept');
  assert.notEqual(encodePublicationRef(fields.with(4, 'other-ns')).ref, encodePublicationRef(fields).ref);
  assert.throws(() => encodePublicationRef(fields.with(9, '01')), /generation/);
  assert.throws(() => encodePublicationRef(fields.with(7, 'A'.repeat(40))), /OID/);
  assert.throws(() => encodePublicationRef(fields.with(2, '\uD800')), /UTF-8/);
});

test('W3-31 a reserve whose transaction fails before commit leaves no row and no claim, and evidence for one operation never moves another', async () => {
  const root = tmp('w3-31r-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const store = openStore(root, clock);
    assert.throws(() => store.inTransaction(() => { assert.equal(reserveBranch(store, 'ledger_roll_1').ok, true); throw new Error('commit failed'); }), /commit failed/);
    assert.equal(store.publication.forRequest('ledger_roll_1').length, 0, 'the rolled-back reserve left no row');
    const again = reserveBranch(store, 'ledger_roll_1');
    assert.equal(again.ok, true, 'the intent can still be reserved once, and the claim is the new one');
    assert.equal(reserveBranch(store, 'ledger_roll_1').code, 'claim_active');
    // Evidence names its operation: an exact head for another job's intent, an unknown operation and a bare event change nothing here.
    const other = reserveBranch(store, 'ledger_roll_2', { head: sha(3) }), before = JSON.stringify(store.publication.show(again.op.op_id));
    assert.equal(store.publication.observe({ op_id: 'missing~1', kind: 'branch_head', head: again.op.commit_oid }).recorded, false);
    assert.equal(store.publication.observe({ op_id: other.op.op_id, kind: 'bare_event' }).code, 'observation_invalid');
    assert.equal(store.publication.observe({ op_id: other.op.op_id, kind: 'branch_head', head: 'A'.repeat(40) }).code, 'observation_invalid');
    assert.equal(JSON.stringify(store.publication.show(again.op.op_id)), before, 'the other operation is untouched');
    assert.equal(store.publication.show(other.op.op_id).terminal, null);
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-21 the shape of the checkout grants nothing: a linked worktree publishes the same tree and identity, a bare repository publishes nothing', async () => {
  const root = tmp('w3-21k-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const f = fixture(root), store = openStore(root, clock);
    const linked = path.join(root, 'linked'), bareCopy = path.join(root, 'bare-copy.git');
    gitIn(f.work, 'worktree', 'add', '--detach', linked);
    const normal = await f.publish(f.makeRow('ledger_shape_1'), { ledger: ledgerOver(store, { trace: f.trace }) });
    const viaLinked = await f.publish(f.makeRow('ledger_shape_2'), { ledger: ledgerOver(store, { trace: f.trace }), dir: linked });
    assert.equal(normal.published, true); assert.equal(viaLinked.published, true);
    const show = name => gitIn(f.bare, 'show', '-s', '--format=%T %an <%ae> %cn <%ce> %aI', 'refs/heads/' + name);
    assert.equal(show(viaLinked.branch), show(normal.branch), 'the same tree, author, committer and sealed time from either checkout');
    // A bare repository is not a checkout: refused before any write.
    gitIn(root, 'clone', '--bare', f.bare, bareCopy);
    const pushes = f.pushes(), creates = f.creates();
    const bareError = await refused(f.publish(f.makeRow('ledger_shape_3'), { ledger: ledgerOver(store, { trace: f.trace }), dir: bareCopy }));
    assert.match(bareError.message, /verify checkout failed/);
    assert.equal(f.pushes(), pushes); assert.equal(f.creates(), creates);
    assert.equal(store.publication.forRequest('ledger_shape_3').length, 0, 'no operation was reserved for the refused run');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3.4 a clock earlier than the reservation refuses a new claim and a recheck as clock_discontinuity, while evidence is still recorded', async () => {
  const root = tmp('w3-41-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const store = openStore(root, clock);
    const r = reserveBranch(store, 'ledger_clock_1');
    assert.equal(r.ok, true);
    // The clock moves back: the recheck before the send and a fresh claim both refuse; neither changes the operation.
    clock.t -= 5000;
    const check = store.publication.check({ op_id: r.op.op_id, claim: r.claim, epoch: r.epoch });
    assert.equal(check.ok, false); assert.equal(check.code, 'clock_discontinuity');
    // Evidence and observe calls are still recorded.
    const seen = store.publication.observe({ op_id: r.op.op_id, kind: 'branch_head', head: null });
    assert.equal(seen.ok, true); assert.equal(seen.recorded !== false, true);
    assert.ok(store.publication.show(r.op.op_id).observations.some(o => o.kind === 'branch_head'), 'the observation was recorded');
    // Back on time, the same claim passes; then a draft claim under a backward clock is refused.
    clock.t += 5000;
    assert.equal(store.publication.check({ op_id: r.op.op_id, claim: r.claim, epoch: r.epoch }).ok, true);
    assert.equal(store.publication.settle({ op_id: r.op.op_id, claim: r.claim, outcome: 'sent' }).ok, true);
    store.publication.observe({ op_id: r.op.op_id, kind: 'branch_head', head: r.op.commit_oid });
    clock.t -= 5000;
    const draft = store.publication.reserve({ stage: 'draft', ...intent('ledger_clock_1') });
    assert.equal(draft.ok, false); assert.equal(draft.code, 'clock_discontinuity');
    clock.t += 5000;
    assert.equal(store.publication.reserve({ stage: 'draft', ...intent('ledger_clock_1') }).ok, true, 'with a sound clock the draft claim is granted');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3.4 a clock that moves back after the branch claim sends nothing through materialize', async () => {
  const root = tmp('w3-41m-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const f = fixture(root), store = openStore(root, clock);
    const row = f.makeRow('ledger_clock_2');
    const ledger = ledgerOver(store, { trace: f.trace, before: { check: () => { clock.t -= 5000; } } });
    await assert.rejects(f.publish(row, { ledger }), /clock_discontinuity|clock/);
    assert.equal(f.pushes(), 0, 'no push'); assert.equal(f.creates(), 0, 'no draft');
    assert.deepEqual(f.remoteBranches(), []);
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// A branch sent and read back exactly; the draft stage is next.
const branchSeen = (store, id) => {
  const r = reserveBranch(store, id); assert.equal(r.ok, true);
  assert.equal(store.publication.settle({ op_id: r.op.op_id, claim: r.claim, outcome: 'sent' }).ok, true);
  store.publication.observe({ op_id: r.op.op_id, kind: 'branch_head', head: r.op.commit_oid });
  assert.equal(store.publication.show(r.op.op_id).stage, 'observed_branch');
  return r.op;
};
const PR = n => 'https://github.com/' + REPO + '/pull/' + n;

test('W3.4 the recheck just before a send refuses once the issue deadline has passed (v3:600)', async () => {
  const root = tmp('w3-iss-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const store = openStore(root, clock), op = branchSeen(store, 'ledger_iss_1');
    clock.t = op.issue_deadline_ms - 1000;
    const d = store.publication.reserve({ stage: 'draft', ...intent('ledger_iss_1') });
    assert.equal(d.ok, true, 'the draft claim is granted one second before the deadline');
    assert.equal(store.publication.check({ op_id: op.op_id, claim: d.claim, epoch: d.epoch }).ok, true, 'a recheck before the deadline passes');
    clock.t = op.issue_deadline_ms + 30_000;
    const late = store.publication.check({ op_id: op.op_id, claim: d.claim, epoch: d.epoch });
    assert.equal(late.ok, false, 'no send starts after the issue deadline'); assert.equal(late.code, 'issue_deadline_passed');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-43 a terminal set while a claim is held spends the claim, and a later settle changes nothing (v3:575)', async () => {
  const root = tmp('w3-term-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const store = openStore(root, clock), P = store.publication;
    const claimOf = opId => store.db.prepare('SELECT claim_id FROM publication_operations WHERE op_id=?').get(opId).claim_id;
    // Branch: another head is read back while the branch claim is active.
    const r = reserveBranch(store, 'ledger_term_1'); assert.equal(r.ok, true);
    P.observe({ op_id: r.op.op_id, kind: 'branch_head', head: sha(9) });
    assert.equal(P.show(r.op.op_id).terminal, 'observed_conflict');
    assert.equal(claimOf(r.op.op_id), null, 'the terminal clears the claim');
    const settled = P.settle({ op_id: r.op.op_id, claim: r.claim, outcome: 'sent' });
    assert.equal(settled.ok, false); assert.equal(P.show(r.op.op_id).stage, 'reserved_branch', 'the stage of an ended row does not move');
    // Draft: a contradicting pull request is read back while the draft claim is active.
    const op = branchSeen(store, 'ledger_term_2');
    const d = P.reserve({ stage: 'draft', ...intent('ledger_term_2') }); assert.equal(d.ok, true);
    P.observe({ op_id: op.op_id, kind: 'draft', exact: false, contradicts: true, pr_url: PR(4), head: sha(8), base: 'other' });
    assert.equal(P.show(op.op_id).terminal, 'observed_conflict'); assert.equal(claimOf(op.op_id), null);
    const late = P.settle({ op_id: op.op_id, claim: d.claim, outcome: 'unknown' });
    assert.equal(late.ok, false); assert.equal(P.show(op.op_id).stage, 'reserved_draft');
    assert.equal(P.show(op.op_id).observations.filter(o => o.kind === 'dispatch_uncertain').length, 0, 'no uncertain stage is recorded on an ended row');
    // A settle on a row that ended with the claim still set (a row from before this change) is refused as terminal.
    const r3 = reserveBranch(store, 'ledger_term_3'); assert.equal(r3.ok, true);
    store.db.prepare("UPDATE publication_operations SET terminal='observed_conflict',terminal_ms=?,terminal_detail='{}' WHERE op_id=?").run(clock.t, r3.op.op_id);
    const old = P.settle({ op_id: r3.op.op_id, claim: r3.claim, outcome: 'sent' });
    assert.equal(old.code, 'terminal'); assert.equal(P.show(r3.op.op_id).stage, 'reserved_branch');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-45 accept_observed takes only a draft read back under the current draft claim, never one recorded before it (v3:609)', async () => {
  const root = tmp('w3-acc-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const store = openStore(root, clock), P = store.publication;
    const op = branchSeen(store, 'ledger_acc_1');
    // An exact-looking draft read back before any draft was claimed is not attributable to Dalan.
    P.observe({ op_id: op.op_id, kind: 'draft', exact: true, pr_url: PR(3), state: 'open' });
    const d = P.reserve({ stage: 'draft', ...intent('ledger_acc_1') }); assert.equal(d.ok, true);
    assert.equal(P.settle({ op_id: op.op_id, claim: d.claim, outcome: 'unknown' }).ok, true);
    clock.t = op.reconcile_deadline_ms + 1;
    assert.equal(P.show(op.op_id).terminal, 'publication_indeterminate');
    const early = P.resolve({ op_id: op.op_id, action: 'accept_observed', reason: 'owner saw a pull request' });
    assert.equal(early.ok, false); assert.equal(early.code, 'observation_does_not_match');
    assert.equal(P.show(op.op_id).pr_url, null);
    // The same read-back under the current draft claim is attributable and is accepted.
    P.observe({ op_id: op.op_id, kind: 'draft', exact: true, pr_url: PR(5), state: 'open' });
    const seen = P.show(op.op_id).observations.filter(o => o.kind === 'draft');
    assert.deepEqual(seen.map(o => [o.data.attributable, o.data.epoch]), [[false, 1], [true, d.epoch]]);
    const accepted = P.resolve({ op_id: op.op_id, action: 'accept_observed', reason: 'owner checked the pull request' });
    assert.equal(accepted.ok, true); assert.equal(accepted.op.stage, 'observed_draft'); assert.equal(accepted.op.pr_url, PR(5));
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-45 proved_nonapplication on a draft needs evidence for the draft, keeps the branch and opens no second draft (v3:609)', async () => {
  const root = tmp('w3-pna-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const store = openStore(root, clock), P = store.publication;
    const op = branchSeen(store, 'ledger_pna_1');
    const d = P.reserve({ stage: 'draft', ...intent('ledger_pna_1') }); assert.equal(d.ok, true);
    assert.equal(P.settle({ op_id: op.op_id, claim: d.claim, outcome: 'unknown' }).ok, true);
    const resolve = () => P.resolve({ op_id: op.op_id, action: 'proved_nonapplication', reason: 'GitHub shows no pull request was created' });
    P.observe({ op_id: op.op_id, kind: 'provider_nonapplication', stage: 'branch', evidence: 'audit log shows no push' });
    assert.equal(resolve().code, 'no_affirmative_observation', 'evidence about the branch does not prove the draft did not apply');
    P.observe({ op_id: op.op_id, kind: 'provider_nonapplication', stage: 'draft', evidence: 'audit log shows no pull request created by the publisher' });
    const proved = resolve();
    assert.equal(proved.ok, true); assert.equal(proved.op.stage, 'observed_branch');
    assert.equal(proved.op.terminal, 'published', 'the branch stays the one effect of this publication');
    assert.deepEqual(proved.op.terminal_detail, { stage: 'branch', draft: 'proved_nonapplication' });
    const again = P.reserve({ stage: 'draft', ...intent('ledger_pna_1') });
    assert.equal(again.ok, false, 'no second draft for this lineage'); assert.equal(again.code, 'terminal');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('W3-45 the owner records the provider evidence with dalan publication nonapplication, then resolves', async () => {
  const root = tmp('w3-cli-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  const home = path.join(root, 'home'), bridge = path.join(home, '.local/share/dot-bridge'), receipts = path.join(bridge, 'receipts');
  fs.mkdirSync(receipts, { recursive: true, mode: 0o700 });
  const store = openStore(root, clock), P = store.publication;
  const opId = uncertain(store, 'ledger_cli_1');
  fs.writeFileSync(path.join(receipts, createHash('sha256').update('ledger_cli_1').digest('hex') + '.json'),
    JSON.stringify({ request_id: 'ledger_cli_1', token: 't'.repeat(64), body: 'x', delivery: 'none' }) + '\n', { mode: 0o600 });
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => { raw += c; }); req.on('end', () => {
      const route = new URL(req.url, 'http://bridge').pathname, body = raw ? JSON.parse(raw) : {};
      seen.push([route, req.headers['x-owner-capability'], body]);
      const reply = route === '/publication/observe' ? P.observe(body) : route === '/publication/resolve' ? P.resolve(body) : { ok: false, code: 'unexpected' };
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(reply));
    });
  });
  await new Promise(r => server.listen(path.join(bridge, 'admin.sock'), r));
  const cli = (...argv) => new Promise(resolve => {
    const child = spawn(process.execPath, [new URL('../bin/dot-worker.mjs', import.meta.url).pathname, ...argv], { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = ''; child.stdout.on('data', c => { out += c; }); child.stderr.on('data', c => { err += c; });
    child.on('close', status => resolve({ status, out, err }));
  });
  try {
    const usage = await cli('publication', 'nonapplication', opId, 'branch');
    assert.notEqual(usage.status, 0, 'evidence text is required'); assert.equal(seen.length, 0);
    const recorded = await cli('publication', 'nonapplication', opId, 'branch', '--evidence', 'audit log shows no push by the publisher', '--json');
    assert.equal(recorded.status, 0, recorded.err);
    assert.deepEqual(seen[0], ['/publication/observe', 't'.repeat(64), { op_id: opId, kind: 'provider_nonapplication', stage: 'branch', evidence: 'audit log shows no push by the publisher' }]);
    assert.equal(JSON.parse(recorded.out).observations.at(-1).kind, 'provider_nonapplication');
    // The plain listing says the evidence is the owner's own statement (R-111).
    const plain = await cli('publication', 'nonapplication', opId, 'branch', '--evidence', 'audit log shows no push by the publisher');
    assert.equal(plain.status, 0, plain.err);
    assert.match(plain.out, /provider_nonapplication .*\[owner-stated: Dalan did not read this from GitHub\]/);
    const resolved = await cli('publication', 'resolve', opId, 'proved_nonapplication', '--reason', 'GitHub says nothing was pushed', '--json');
    assert.equal(resolved.status, 0, resolved.err);
    assert.equal(JSON.parse(resolved.out).terminal, 'refused_before_write');
  } finally {
    await new Promise(r => server.close(r)); store.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('M-048 a job that names no base branch is refused before any write, and the repository default branch is never read', async () => {
  const root = tmp('m-048-'), clock = { t: Date.now() };
  try {
    const f = fixture(root), store = openStore(root, clock), ledger = ledgerOver(store, { trace: f.trace });
    const row = f.makeRow('ledger_nobase_1', { prBase: null });
    const result = await f.publish(row, { ledger });
    assert.equal(result.published, false); assert.equal(result.reason, 'publication_binding_unavailable');
    assert.equal(result.outcome, 'refused_before_write'); assert.equal(result.patch_available, true);
    assert.equal(f.pushes(), 0); assert.equal(f.creates(), 0);
    assert.equal(f.calls(/^\["gh","repo"/).length, 0, 'the default branch is never asked for');
    assert.equal(store.publication.forRequest('ledger_nobase_1').length, 0, 'no intent');
    // The owner (--base) or the steward (pr_base) names the branch: then it publishes there.
    const named = await f.publish(row, { ledger, prBase: 'main' });
    assert.equal(named.published, true); assert.equal(named.target_base, 'main'); assert.equal(f.pushes(), 1);
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('M-019 a missing pinned base is fetched into the private repository, so the checkout .git/config never shapes a fetch made with the publisher login', async () => {
  const root = tmp('m-019-'), clock = { t: Date.now() };
  try {
    const f = fixture(root), store = openStore(root, clock);
    // Another clone of the repository that lacks the job's base commit. Its own config rewrites the remote (as a proxy, sslVerify or an
    // extra header would change the transport): a fetch that read it would go elsewhere.
    const other = path.join(root, 'other');
    gitIn(root, 'init', '-b', 'main', other); fs.writeFileSync(path.join(other, 'b.txt'), 'unrelated\n'); gitIn(other, 'add', '.'); gitIn(other, 'commit', '-m', 'unrelated');
    gitIn(other, 'remote', 'add', 'origin', REMOTE);
    gitIn(other, 'config', 'url.' + path.join(root, 'nowhere.git') + '.insteadOf', f.bare);
    assert.notEqual(spawnSync('git', ['-C', other, 'cat-file', '-e', f.base + '^{commit}']).status, 0, 'the clone lacks the base');
    const result = await f.publish(f.makeRow('ledger_fetch_1'), { ledger: ledgerOver(store, { trace: f.trace }), dir: other });
    assert.equal(result.published, true); assert.equal(f.pushes(), 1);
    // The fetch ran in the private repository: the owner's clone did not receive the base and has no FETCH_HEAD from Dalan.
    assert.notEqual(spawnSync('git', ['-C', other, 'cat-file', '-e', f.base + '^{commit}']).status, 0);
    assert.equal(fs.existsSync(path.join(other, '.git', 'FETCH_HEAD')), false);
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('M-140 a changed commit for the same job, base and effect is never a silent second branch; --new-operation links one under the next ledger number', async () => {
  const root = tmp('m-140-'), clock = { t: Date.now() };
  try {
    const f = fixture(root), store = openStore(root, clock), ledger = ledgerOver(store, { trace: f.trace });
    const row = f.makeRow('ledger_bytes_1');
    const first = await f.publish(row, { ledger });
    assert.equal(first.generation, 1); assert.equal(f.pushes(), 1);
    // The publisher's commit email rotates: the same patch on the same base is now another commit.
    installFixturePublisher(f.grantFile, [REPO], { commit_email: 'rotated@example.invalid' });
    const refusal = await refused(f.publish(row, { ledger }));
    assert.equal(refusal.refusal, 'earlier_publication_differs'); assert.match(refusal.message, /generation 1.*--new-operation/);
    assert.equal(f.pushes(), 1); assert.equal(f.creates(), 1);
    assert.equal(store.publication.forRequest('ledger_bytes_1').length, 1, 'no unlinked second intent');
    // The generation is the ledger's, not a count in the local audit log: with that log gone the answer is the same.
    fs.rmSync(path.join(path.dirname(f.grantFile), 'materialize-audit.jsonl'), { force: true });
    const again = await refused(f.publish(row, { ledger }));
    assert.equal(again.refusal, 'earlier_publication_differs'); assert.equal(f.pushes(), 1);
    const chosen = await f.publish(row, { ledger, newOperation: true });
    assert.equal(chosen.published, true); assert.equal(chosen.generation, 2); assert.equal(f.pushes(), 2);
    assert.deepEqual(store.publication.show('ledger_bytes_1~2').linked_from, { from: 'ledger_bytes_1~1', reason: 'owner_new_target', declared: 'draft', selected: 'draft' });
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('M-218 after abandon_with_tombstone the owner can publish the same job again on the same base with --new-operation, and only then', async () => {
  const root = tmp('m-218-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const f = fixture(root), store = openStore(root, clock);
    const inner = ledgerOver(store, { trace: f.trace }); let reserved = false;
    const dying = { check: inner.check, peek: inner.peek, reserve: async p => { if (reserved) throw new Error('process gone'); const r = await inner.reserve(p); reserved = true; return r; },
      settle: async () => { throw new Error('process gone'); }, observe: async () => { throw new Error('process gone'); }, complete: async () => { throw new Error('process gone'); } };
    const row = f.makeRow('ledger_tomb_1');
    await f.publish(row, { ledger: dying }).catch(() => {});
    clock.t += PUBLICATION_CLAIM_MS + 1000;
    assert.equal(store.publication.show('ledger_tomb_1~1').stage, 'dispatch_uncertain');
    // While generation 1 is unsettled, a new operation is refused by the caller and by the Store.
    const early = await refused(f.publish(row, { ledger: ledgerOver(store, { trace: f.trace }), newOperation: true }));
    assert.equal(early.refusal, 'earlier_publication_unresolved');
    const fields1 = store.publication.show('ledger_tomb_1~1').intent_fields;
    const direct = store.publication.reserve({ stage: 'branch', request_id: 'ledger_tomb_1', repo: REPO, fields: [...fields1.slice(0, 9), 2, fields1[10]],
      link: { from: 'ledger_tomb_1~1', reason: 'owner_new_target', declared: 'draft', selected: 'draft' } });
    assert.equal(direct.code, 'earlier_publication_unresolved');
    assert.equal(store.publication.resolve({ op_id: 'ledger_tomb_1~1', action: 'abandon_with_tombstone', reason: 'gave up on it' }).ok, true);
    const pushes = f.pushes();
    // Re-running adopts the tombstoned intent: refused, nothing sent.
    await refused(f.publish(row, { ledger: ledgerOver(store, { trace: f.trace }) }));
    assert.equal(f.pushes(), pushes); assert.equal(store.publication.forRequest('ledger_tomb_1').length, 1);
    // The owner's explicit choice: a new linked intent under generation 2, published on its own branch.
    const again = await f.publish(row, { ledger: ledgerOver(store, { trace: f.trace }), newOperation: true });
    assert.equal(again.published, true); assert.equal(again.generation, 2); assert.equal(f.pushes(), pushes + 1);
    const op2 = store.publication.show('ledger_tomb_1~2');
    assert.equal(op2.linked_from.reason, 'owner_new_target'); assert.equal(op2.linked_from.from, 'ledger_tomb_1~1');
    assert.notEqual(op2.branch_ref, store.publication.show('ledger_tomb_1~1').branch_ref);
    assert.equal(store.publication.show('ledger_tomb_1~1').tombstone, true, 'the abandoned intent stays fenced');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// fb-publication: review findings on the earlier-intent scan, the new-target gate and the sweep.
test('R-001 a later different commit on a base an earlier link already moved to is refused as a second branch, not linked again', async () => {
  const root = tmp('r001-'), clock = { t: Date.now() };
  try {
    const f = fixture(root), store = openStore(root, clock), ledger = ledgerOver(store, { trace: f.trace });
    gitIn(f.bare, 'branch', 'release', f.base);
    const row = f.makeRow('r001_base_move_1');
    assert.equal((await f.publish(row, { ledger })).generation, 1);                                   // base main, commit X
    const moved = await f.publish(row, { ledger, prBase: 'release', branchOnly: true });                                 // owner_base: release, commit Y
    assert.equal(moved.generation, 2); assert.equal(store.publication.show('r001_base_move_1~2').linked_from.reason, 'owner_base');
    installFixturePublisher(f.grantFile, [REPO], { commit_email: 'rotated@example.invalid' });         // the same effect is now another commit Z
    const pushes = f.pushes();
    const refusal = await refused(f.publish(row, { ledger, prBase: 'release', branchOnly: true }));
    assert.equal(refusal.refusal, 'earlier_publication_differs'); assert.match(refusal.message, /generation 2\).*--new-operation/);
    assert.equal(f.pushes(), pushes, 'nothing sent'); assert.equal(store.publication.forRequest('r001_base_move_1').length, 2, 'no third intent');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('R-002 the scan for earlier intents reaches past sixteen generations, so the next number is never one that already exists', async () => {
  const root = tmp('r002-'), clock = { t: Date.now() };
  try {
    const f = fixture(root), row = f.makeRow('r002_many_1');
    const peeked = [];
    const op = n => ({ op_id: 'r002_many_1~' + n, generation: n, intent_sha256: 'e'.repeat(64), binding: null, terminal: 'published', resolution: null,
      intent_fields: ['example-owner', 'github.com', 'example-owner', 'example-repo', 'example-owner', 'example-repo', 'refs/heads/main', f.base, 'r002_many_1', n, sha(3)] });
    const ledger = { peek: async ({ op_id }) => { peeked.push(op_id); const n = Number(op_id.split('~')[1]); return { ok: true, op: n <= 20 ? op(n) : null }; } };
    const refusal = await refused(f.publish(row, { ledger }));
    assert.equal(refusal.refusal, 'earlier_publication_differs'); assert.match(refusal.message, /generation 20\)/);
    assert.equal(peeked.length, 21, 'twenty present generations and the first absent number');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('R-003 a dry run on a job with no named base names the same blocker the real run refuses with', async () => {
  const root = tmp('r003-'), clock = { t: Date.now() };
  try {
    const f = fixture(root), row = f.makeRow('r003_nobase_1', { prBase: null });
    const preview = await f.publish(row, { dryRun: true });
    assert.equal(preview.refusal, 'publication_binding_unavailable'); assert.equal(preview.decision.push, false);
    const store = openStore(root, clock);
    const real = await f.publish(row, { ledger: ledgerOver(store, { trace: f.trace }) });
    assert.equal(real.refusal, 'publication_binding_unavailable'); assert.equal(f.pushes(), 0);
    // With a base named, the preview is no longer refused for it.
    assert.equal((await f.publish(row, { dryRun: true, prBase: 'main' })).refusal, undefined);
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('R-012/R-013/R-014 a new target follows a conflict, ends a row already past its bound first, and ignores another repository', async () => {
  const root = tmp('r012-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    // The stand-in class check admits both repositories this case reserves for; the other-repository rule is about ordering, not admission.
    const store = fixturePublicationLedger(new Store(path.join(root, 'bridge.db'), { now: () => clock.t }), [REPO, 'example-owner/other-repo']);
    const link = id => ({ from: id + '~1', reason: 'owner_new_target', declared: 'draft', selected: 'draft' });
    const second = (id, extra) => store.publication.reserve({ stage: 'branch', ...intent(id, { generation: 2, head: sha(4), ...extra }), link: link(id) });
    // R-012: an earlier generation that ended in a conflict is settled for the owner's explicit new target.
    const one = reserveBranch(store, 'r012_conflict_1'); store.publication.settle({ op_id: one.op.op_id, claim: one.claim, outcome: 'sent' });
    store.publication.observe({ op_id: one.op.op_id, kind: 'branch_head', head: sha(9) });
    assert.equal(store.publication.show(one.op.op_id).terminal, 'observed_conflict');
    const next = second('r012_conflict_1'); assert.equal(next.ok, true, JSON.stringify(next));
    // An in-flight or unresolved one still blocks, and says what it is.
    const open = reserveBranch(store, 'r012_open_1');
    const blocked = second('r012_open_1'); assert.equal(blocked.code, 'earlier_publication_unresolved'); assert.match(blocked.message, /generation 1 .*still in flight/);
    // R-013: a row past its reconcile bound that nothing has touched ends in the same transaction, so it does not block.
    const seen = reserveBranch(store, 'r013_due_1'); store.publication.settle({ op_id: seen.op.op_id, claim: seen.claim, outcome: 'sent' });
    store.publication.observe({ op_id: seen.op.op_id, kind: 'branch_head', head: seen.op.commit_oid });
    clock.t += PUBLICATION_RECONCILE_MS + 1;
    assert.equal(store.db.prepare('SELECT terminal FROM publication_operations WHERE op_id=?').get(seen.op.op_id).terminal, null, 'nothing touched it');
    const after = second('r013_due_1'); assert.equal(after.ok, true, JSON.stringify(after));
    assert.equal(store.publication.show(seen.op.op_id).terminal, 'published');
    // R-014: an open generation of another repository of the same job is not this repository's to wait for.
    clock.t += 1000;
    const other = { request_id: 'r014_repo_1', repo: 'example-owner/other-repo' };
    const fieldsFor = (name, generation, head) => ['example-owner', 'github.com', 'example-owner', name, 'example-owner', name, 'refs/heads/main', sha(1), 'r014_repo_1', generation, head];
    const a1 = store.publication.reserve({ stage: 'branch', request_id: 'r014_repo_1', repo: REPO, fields: fieldsFor('example-repo', 1, sha(2)) });
    store.publication.observe({ op_id: a1.op.op_id, kind: 'branch_head', head: sha(9) });                                  // conflict: settled
    const b2 = store.publication.reserve({ stage: 'branch', ...other, fields: fieldsFor('other-repo', 2, sha(2)) });       // another repository, in flight
    assert.equal(b2.ok, true, JSON.stringify(b2));
    const a3 = store.publication.reserve({ stage: 'branch', request_id: 'r014_repo_1', repo: REPO, fields: fieldsFor('example-repo', 3, sha(4)), link: link('r014_repo_1') });
    assert.equal(a3.ok, true, JSON.stringify(a3));
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('R-015 a changed qualification state is a changed binding even when its receipt id is the same', () => {
  const stored = { forge: 'github.com', qualification: { state: 'qualified', receipt_id: 'r1' }, audience: { visibility: 'private' } };
  assert.deepEqual(bindingMismatch(stored, { ...stored, qualification: { state: 'revoked', receipt_id: 'r1' } }), ['qualification.state']);
  assert.deepEqual(bindingMismatch(stored, structuredClone(stored)), []);
});

test('R-016 a draft read-back recorded before attributable and epoch existed is refused; a fresh exact read-back under the claim settles it', async () => {
  const root = tmp('r016-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const store = openStore(root, clock);
    const one = reserveBranch(store, 'r016_legacy_1'); store.publication.settle({ op_id: one.op.op_id, claim: one.claim, outcome: 'sent' });
    store.publication.observe({ op_id: one.op.op_id, kind: 'branch_head', head: one.op.commit_oid });
    const d = store.publication.reserve({ stage: 'draft', request_id: 'r016_legacy_1', repo: REPO, fields: one.op.intent_fields });
    store.publication.settle({ op_id: one.op.op_id, claim: d.claim, outcome: 'unknown' });
    // A read-back as the earlier version wrote it: no attributable, no epoch.
    store.db.prepare('INSERT INTO publication_observations(op_id,revision,at_ms,kind,stage,data) VALUES(?,?,?,?,?,?)')
      .run(one.op.op_id, 99, clock.t, 'draft', 'draft', JSON.stringify({ pr_url: 'https://github.com/example-owner/example-repo/pull/7', exact: true, state: 'open' }));
    // lb91-088: nothing in such a row shows it was recorded under the draft claim rather than before one was granted, so it is not
    // taken on trust. The owner refreshes it with an exact read-back, which records attributable and the epoch.
    assert.equal(store.publication.resolve({ op_id: one.op.op_id, action: 'accept_observed', reason: 'the draft is the one we sent' }).code, 'observation_does_not_match');
    store.publication.observe({ op_id: one.op.op_id, kind: 'draft', exact: true, pr_url: 'https://github.com/example-owner/example-repo/pull/7', state: 'open' });
    // The fresh exact read-back under the claim settles the operation as an observed draft by itself.
    const current = store.db.prepare('SELECT stage,pr_url FROM publication_operations WHERE op_id=?').get(one.op.op_id);
    assert.equal(current.stage, 'observed_draft'); assert.equal(current.pr_url, 'https://github.com/example-owner/example-repo/pull/7');
    // A current read-back that was not made under the claim is still refused: a legacy row is no more trusted.
    const two = reserveBranch(store, 'r016_new_1'); store.publication.settle({ op_id: two.op.op_id, claim: two.claim, outcome: 'sent' });
    store.publication.observe({ op_id: two.op.op_id, kind: 'branch_head', head: two.op.commit_oid });
    store.publication.observe({ op_id: two.op.op_id, kind: 'draft', exact: true, pr_url: 'https://github.com/example-owner/example-repo/pull/8', state: 'open' });   // before any draft claim
    const d2 = store.publication.reserve({ stage: 'draft', request_id: 'r016_new_1', repo: REPO, fields: two.op.intent_fields });
    store.publication.settle({ op_id: two.op.op_id, claim: d2.claim, outcome: 'unknown' });
    assert.equal(store.publication.resolve({ op_id: two.op.op_id, action: 'accept_observed', reason: 'x' }).code, 'observation_does_not_match');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('R-018 the sweep takes the oldest bound first and is not starved by rows it cannot end', async () => {
  const root = tmp('r018-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  try {
    const store = openStore(root, clock), now = clock.t, created = now - 20 * 60000;
    const insert = store.db.prepare(`INSERT INTO publication_operations(op_id,request_id,generation,repo,intent_sha256,intent_fields,branch_ref,commit_oid,stage,claim_id,claim_stage,claim_expires_ms,
      issue_deadline_ms,reconcile_deadline_ms,created_ms) VALUES(?,?,1,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const row = (n, stage, claim) => insert.run('r018_row_' + n + '~1', 'r018_row_' + n, REPO, 'a'.repeat(64), '[]', 'refs/heads/dalan/v1/' + String(n).padStart(40, '0'), sha(2), stage,
      claim ? 'claim-' + n : null, claim ? 'branch' : null, claim ? now + 3600000 : null, created + 10 * 60000, created + 15 * 60000, created);
    for (let n = 1; n <= 200; n++) row(n, 'reserved_branch', true);                          // live claim past the bound: sweep cannot end these
    row(201, 'dispatched_branch', false);
    assert.equal(store.sweepPublications(), 1, 'the one row sweep can end is reached');
    assert.equal(store.db.prepare("SELECT terminal FROM publication_operations WHERE op_id='r018_row_201~1'").get().terminal, 'publication_indeterminate');
    store.db.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('R-007 the two earlier-publication refusals each name a fix', () => {
  assert.match(publicationReasonHelp('earlier_publication_differs', 'job_1'), /--new-operation/);
  assert.match(publicationReasonHelp('earlier_publication_unresolved', 'job_1'), /dalan publication resolve job_1~N.*--new-operation/);
});

test('R-205 --new-operation is never silently ignored: any outcome that started no separate publication says so', () => {
  assert.equal(newOperationNote(false, { reason: 'per_pr_approval_required' }), null);
  for (const result of [{ reason: 'per_pr_approval_required' }, { reason: 'standing_only_not_covered' }, { published: true, generation: 1, branch: 'b' }, { pr_url: 'u', generation: 1 }, {}])
    assert.match(newOperationNote(true, result), /--new-operation had no effect/, JSON.stringify(result));
  assert.equal(newOperationNote(true, { published: true, generation: 2, branch: 'b' }), null, 'a separate publication took effect');
});

test('R-006 a removed base-fetch option is refused, never silently ignored', async () => {
  for (const option of [{ fetchBase: false }, { fetchBase: true }, { quietFetch: true }])
    await assert.rejects(fixtureMaterialize({ id: 'job_1', got: { request_id: 'job_1' }, ...option }), /fetchBase and quietFetch are no longer options/, JSON.stringify(option));
});

test('draft authentication evidence is exactly one positively parsed login', () => {
  assert.equal(ghLoginCount(''), 0);
  assert.equal(ghLoginCount('github.com\n  ✓ Logged in to github.com account (keyring)'), 0);
  assert.equal(ghLoginCount('github.com\n  ✓ Logged in to github.com account fixture-owner (keyring)\n  - Active account: true'), 1);
  assert.equal(ghLoginCount('Logged in to github.com as fixture-owner\nLogged in to github.com account fixture-second (keyring)'), 2);
  assert.equal(ghLoginCount('Logged in to github.com account fixture-owner\nLogged in to github.com account ???'), 0);
});

test('draft reservation alone cannot establish original dispatch evidence', () => {
  const root = tmp('r091-draft-evidence-'), clock = { t: Date.parse('2026-12-14T10:00:00Z') };
  const store = openStore(root, clock), P = store.publication;
  try {
    const cases = ['unspent', 'expired', 'sent', 'unknown'];
    for (const state of cases) {
      const id = 'fixture_draft_evidence_' + state;
      const op = branchSeen(store, id);
      const reserved = P.reserve({ stage: 'draft', ...intent(id) });
      assert.equal(reserved.ok, true);
      if (state === 'expired') clock.t += PUBLICATION_CLAIM_MS;
      if (state === 'sent' || state === 'unknown') assert.equal(P.settle({ op_id: op.op_id, claim: reserved.claim, outcome: state }).ok, true);
      const observed = P.observe({ op_id: op.op_id, kind: 'draft', exact: true, pr_url: PR(9), state: 'open' }).op;
      const attributable = state === 'sent' || state === 'unknown';
      assert.equal(observed.observations.at(-1).data.attributable, attributable, state);
      assert.equal(observed.stage === 'observed_draft', attributable, state);
      assert.equal(observed.pr_url, attributable ? PR(9) : null, state);
      if (state === 'expired') {
        assert.equal(P.resolve({ op_id: op.op_id, action: 'accept_observed', reason: 'fixture exact readback' }).code, 'observation_does_not_match');
      }
    }
  } finally { store.db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

const b2ObserveBranch = (store, op) =>
  store.publication.observe({op_id:op.op_id,kind:'branch_head',head:op.commit_oid}).op;
const b2Draft = (store,id,options={}) =>
  store.publication.reserve({stage:'draft',...intent(id,options),binding:b2Effect('draft')});
const b2Link = (from,reason,selected) => ({from:from.op_id,reason,declared:'draft',selected});

test('B2 linked branch-only selection refuses a fresh draft across earlier base generations',()=>b2Fixture((reserve,store)=>{
  const id='b2_old_draft_reserve';
  const first=b2ObserveBranch(store,reserve(id,b2Effect('draft')).op);
  const rebase=reserve(id,b2Effect('draft'),{generation:2,base:sha(3),link:b2Link(first,'owner_base','draft')});
  assert.equal(rebase.ok,true);
  b2ObserveBranch(store,rebase.op);
  const narrowed=reserve(id,b2Effect('branch'),{generation:3,base:sha(4),link:b2Link(rebase.op,'owner_base','branch')});
  assert.equal(narrowed.ok,true);
  const before=store.publication.forRequest(id);
  for(const options of [{},{generation:2,base:sha(3)}])
    assert.equal(b2Draft(store,id,options).code,'publication_effect_superseded');
  assert.equal(reserve(id,b2Effect('draft'),{generation:4,base:sha(5),link:b2Link(first,'owner_base','draft')}).code,
    'publication_effect_superseded','a later base selection cannot restore the superseded draft in the same lineage');
  assert.deepEqual(store.publication.forRequest(id),before,'no old claim, epoch, evidence or immutable intent changed');
}));

test('B2 a granted draft loses dispatch after the linked branch-only choice but old exact evidence still reads',()=>b2Fixture((reserve,store)=>{
  const id='b2_old_draft_dispatch';
  const first=b2ObserveBranch(store,reserve(id,b2Effect('draft')).op);
  const draft=b2Draft(store,id);
  const check={op_id:first.op_id,claim:draft.claim,epoch:draft.epoch};
  assert.equal(store.publication.check(check).ok,true);
  const narrower=reserve(id,b2Effect('branch'),{generation:2,link:b2Link(first,'owner_narrowed','branch')});
  assert.equal(narrower.ok,true);
  assert.equal(store.publication.check(check).code,'publication_effect_superseded');
  assert.equal(store.publication.show(first.op_id).stage,'reserved_draft','do not claim physical nonapplication or discard the old receipt');
  // A reservation alone is not dispatch evidence (R-091): the old draft is attributable once its send is settled, even after the choice narrowed.
  assert.equal(store.publication.settle({op_id:first.op_id,claim:draft.claim,outcome:'unknown'}).ok,true);
  const pr_url='https://github.com/example-owner/example-repo/pull/7';
  const readback=store.publication.observe({op_id:first.op_id,kind:'draft',exact:true,pr_url,state:'open'});
  assert.equal(readback.op.pr_url,pr_url);
  assert.equal(readback.op.binding.effect.selected,'draft');
  assert.equal(store.publication.peek({op_id:first.op_id}).op.pr_url,pr_url,'exact readback remains available');
  assert.equal(store.publication.complete({op_id:first.op_id}).ok,true);
  b2ObserveBranch(store,narrower.op);
  assert.equal(store.publication.complete({op_id:narrower.op.op_id}).ok,true);
  const next=reserve(id,b2Effect('draft'),{generation:3,base:sha(4),link:b2Link(narrower.op,'owner_new_target','draft')});
  assert.equal(next.ok,true,'the independently authorized selection keeps its own effect');
  b2ObserveBranch(store,next.op);
  const nextDraft=b2Draft(store,id,{generation:3,base:sha(4)});
  assert.equal(store.publication.check({op_id:next.op.op_id,claim:nextDraft.claim,epoch:nextDraft.epoch}).ok,true);
}));

// The fake provider forks Node from private Git working directories. Keep the
// supplied fixture preload resolvable there, and prevent the enclosing checkout
// from influencing apply --numstat in the otherwise repository-free temp dir.
function draftHeadFixture(t,root) {
  const keys=['TMPDIR','HOME','NODE_OPTIONS','DALAN_GIT','DALAN_GH','GIT_CEILING_DIRECTORIES','GIT_ALLOW_PROTOCOL','GIT_CONFIG_NOSYSTEM'];
  const saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  t.after(()=>{for(const key of keys) {
    if(saved[key]===undefined) delete process.env[key]; else process.env[key]=saved[key];
  }});
  const preload=fs.realpathSync(fileURLToPath(new URL('../src/test-support/fixture-consumer-preload.mjs',import.meta.url)));
  assert.ok(fs.statSync(preload).isFile());
  if(process.env.NODE_OPTIONS) process.env.NODE_OPTIONS=process.env.NODE_OPTIONS.replace(
    /--import=\.\/src\/test-support\/fixture-consumer-preload\.mjs(?=\s|$)/g,()=> '--import='+JSON.stringify(preload));
  process.env.TMPDIR=root;
  process.env.GIT_CEILING_DIRECTORIES=root;
  process.env.GIT_ALLOW_PROTOCOL='file';
  process.env.GIT_CONFIG_NOSYSTEM='1';
  const f=fixture(root), inspection=fs.mkdtempSync(path.join(root,'inspect-'));
  assert.deepEqual(listPatchFiles(inspection,f.patch),['a.txt']);
  return f;
}

for (const [at, observation, code, stage] of [
  ['peek','changed','draft_head_changed',null],
  ['draft-check','unknown','draft_head_unverified','reserved_draft'],
]) test('draft creation requires a fresh exact head at '+at, async t => {
  const root=tmp('r091-draft-head-'), clock={t:Date.parse('2026-12-14T10:00:00Z')};
  const store=openStore(root,clock);
  try {
    const f=draftHeadFixture(t,root), row=f.makeRow('fixture_draft_head_'+at);
    const change=()=>fs.writeFileSync(path.join(root,'draft-head-observation'),observation);
    let branchStage;
    const ledger=ledgerOver(store,{trace:f.trace,hooks:{
      peek:(_payload,reply)=>{if(at==='peek'){branchStage=reply.op?.stage;change();}},
      check:(_payload,reply)=>{if(at==='draft-check'&&reply.op?.stage==='reserved_draft')change();},
    }});
    await assert.rejects(f.publish(row,{ledger}),error=>{
      assert.equal(f.pushes(),1);
      assert.equal(f.creates(),0);
      assert.equal(error.local_code,code);
      assert.equal(error.remote_effect.draft_attempted,false);
      return true;
    });
    const [intent]=store.publication.forRequest(row.request_id);
    if (at==='peek') assert.ok(['dispatched_branch','observed_branch'].includes(branchStage));
    assert.equal(intent.stage,stage??branchStage);
    const draftReservations=f.calls(/^\["ledger","reserve","draft"/);
    assert.equal(draftReservations.length,at==='peek'?0:1);
  } finally {store.db.close();fs.rmSync(root,{recursive:true,force:true});}
});

test('draft creation refuses an expired claim after a slow exact-head probe', async t => {
  const root=tmp('r091-draft-head-'), clock={t:Date.parse('2026-12-14T10:00:00Z')};
  const store=openStore(root,clock);
  try {
    const f=draftHeadFixture(t,root), row=f.makeRow('fixture_draft_head_late');
    const observation=path.join(root,'draft-head-observation');
    let draftDeadline, expiredCheck=false;
    const ledger=ledgerOver(store,{trace:f.trace,hooks:{
      check:(_payload,reply)=>{
        if(reply.ok&&reply.op?.stage==='reserved_draft') {
          draftDeadline=reply.op.issue_deadline_ms;
          fs.writeFileSync(observation,'late');
        }
      },
    },before:{
      check:()=>{if(fs.existsSync(observation+'.observed')) {
        assert.ok(Number.isFinite(draftDeadline));
        clock.t=draftDeadline;
        expiredCheck=true;
      }},
    }});
    await assert.rejects(f.publish(row,{ledger}),error=>{
      assert.ok(expiredCheck,'the Store checked after the provider probe');
      assert.match(error.message,/issue.deadline|claim/i);
      assert.equal(f.pushes(),1);
      assert.equal(f.creates(),0);
      assert.equal(error.remote_effect.draft_attempted,false);
      return true;
    });
  } finally {store.db.close();fs.rmSync(root,{recursive:true,force:true});}
});
