// W3-09, W3-11, W3-37: what publication needs from a job is frozen with the job at admission: the declared publication intent (plan or
// no plan), the branch the requester named at submit, and the owner's base_advance as it stood then. A later edit changes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { checkReceiptProblem, materialize, w4DisclosureGate } from '../src/patch-apply.mjs';
import { pinRepositoryInputs } from '../src/requester-defaults.mjs';
import { reasonsFromError } from '../src/work-order.mjs';
import { requirePublicationTarget, publicationSourceWitness } from '../src/delegated-frozen-requirements.mjs';
import { publicationBase } from '../src/publication-binding.mjs';
import { encodePreparedCommit, verifiedPreparedObject } from '../src/publication-prepare.mjs';
import { createPublicationOperations } from '../src/publication-operations.mjs';
import { installFixturePublisher } from './lib/publisher-fixture.mjs';

const REPO = 'example-owner/example-repo', BASE = 'a'.repeat(40), subject = 'fixture-subject', worker = 'dot';
// In-memory authority fixture for legacy rows admitted by the previous binary. This adapter never
// overrides the production Store's write fence, which is exercised below against the legacy data.
class HistoricalIntakeFixture extends Store {
  requirePublicationAdmission(payload) {
    requirePublicationTarget(payload,{ownerPrBase:this.ownerPrBaseAtAdmission(payload)});
  }
}
function fixture(t, options = {}, StoreType=Store) {
  const dir = mkdtempSync(join(tmpdir(), 'dalan-w3-frozen-'));
  const store = new StoreType(join(dir, 'bridge.sqlite'), options);
  t.after(() => { store.db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, dir };
}
const job = (id, extra = {}, input = {}) => ({ schema_version: 1, request_id: id, brief: 'Change line five', inputs: [{ github_repo: REPO, base_sha: BASE, ...input }],
  execution_scope: 'implementation', expected_output: 'a patch', scope_paths: ['a.txt'], ...extra });
const submit = (store, payload, delivery={mode:'none'}) => store.submit(payload, delivery, null, 'fixture-owner', false, null, 'normal', null, payload, null, worker, 'host');
// Admit, claim and finish one job, and return the record a requester or the owner publishes from.
const finished = (store, payload, delivery) => {
  submit(store, payload, delivery);
  const claim = store.claim(payload.request_id, 'fixture', subject, 10, null, worker, 'first', 10000);
  store.finish(payload.request_id, claim.claim_id, 'completed', 'done', 'result', subject, null, worker);
  return store.get(payload.request_id);
};

test('W3-09 the declared publication intent is frozen with the job when the repository has no owner plan', t => {
  const { store } = fixture(t,{},HistoricalIntakeFixture); // no owner verification plan at all
  for (const publication of ['patch_only', 'branch', 'draft']) {
    const record = finished(store, job('intent_' + publication, { publication }, publication === 'patch_only' ? {} : { base_ref: 'main' }));
    assert.equal(record.report.delegated_result.requirements.publication, publication, publication + ' is kept, plan or no plan');
    assert.equal(record.report.delegated_result.requirements.plan, undefined, 'there is still no plan');
  }
  const silent = finished(store, job('intent_silent'));
  assert.equal(Object.hasOwn(silent.report.delegated_result.requirements ?? {}, 'publication'), false, 'nothing declared stays absent');
});

test('W3-09 without a plan, materialize still refuses check_receipt_absent and writes nothing', async t => {
  const { store, dir } = fixture(t,{},HistoricalIntakeFixture);
  const record = finished(store, job('intent_nocheck', { publication: 'draft' }, { base_ref: 'main' }));
  const grantFile = join(dir, 'materialize.json');
  installFixturePublisher(grantFile);
  writeFileSync(grantFile, JSON.stringify({ policy_revision: 'fixture-1', audience: 'public', mode: 'standing', draft: true, grant: ['org:example-owner'] }), { mode: 0o600 });
  const patch = Buffer.from('diff --git a/a.txt b/a.txt\n');
  const got = { ...record, status: 'finished', publication_authority: { relationship_id: 'rel', ended: false, publish_grant: ['org:example-owner'] },
    report: { ...record.report, outcome: 'completed', created_at: '2026-12-14T10:00:00.000Z',
      workspace_evidence: { base_sha: BASE, patch_artifact: { artifact_id: 'art', size: patch.length, sha256: createHash('sha256').update(patch).digest('hex') } } } };
  let downloaded = 0;
  const result = await materialize({ id: got.request_id, got, dir, grantFile, download: async () => { downloaded++; return patch; }, recheck: async () => got, routeQualified: () => true });
  assert.equal(result.reason, 'check_receipt_absent', 'the missing check receipt is the reason, not an undeclared intent');
  assert.equal(result.published, false); assert.equal(downloaded, 0, 'nothing was even fetched, let alone pushed');
});

test('W3-37 base_advance is frozen at admission from the owner configuration then, and a later edit has no effect', t => {
  let configured = 'archive_only';
  const { store } = fixture(t, { readBaseAdvance: repo => (repo === REPO ? configured : undefined) },HistoricalIntakeFixture);
  const first = finished(store, job('advance_1', { publication: 'draft' }, { base_ref: 'main' }));
  configured = 'refuse'; // the owner edits steward.json after admission
  assert.equal(store.get('advance_1').report.delegated_result.requirements.base_advance, 'archive_only');
  const second = finished(store, job('advance_2', { publication: 'draft' }, { base_ref: 'main' }));
  assert.equal(second.report.delegated_result.requirements.base_advance, 'refuse', 'a job admitted later sees the later choice');
  configured = undefined;
  assert.equal(finished(store, job('advance_3', { publication: 'branch' }, { base_ref: 'main' })).report.delegated_result.requirements.base_advance, 'allow_same_ref', 'no choice: the displayed default (v3:595)');
  assert.equal(first.report.delegated_result.requirements.base_advance, 'archive_only');
});

test('W3-37 an owner file that cannot be read freezes the conservative value', t => {
  const { store } = fixture(t, { readBaseAdvance: () => { throw new Error('steward.json: must be mode 0600'); } },HistoricalIntakeFixture);
  assert.equal(finished(store, job('advance_bad', { publication: 'draft' }, { base_ref: 'main' })).report.delegated_result.requirements.base_advance, 'refuse');
});

test('W3-11 the branch the requester named at submit is frozen with the job, and a bad name never is', t => {
  const { store } = fixture(t,{},HistoricalIntakeFixture);
  const named = finished(store, job('base_named', { publication: 'draft' }, { base_ref: 'v3-all' }));
  assert.equal(named.report.delegated_result.requirements.pr_base, 'v3-all');
  assert.equal(Object.hasOwn(finished(store, job('base_unnamed', { publication: 'patch_only' })).report.delegated_result.requirements, 'pr_base'), false);
  for (const bad of ['../x', 'a..b', 'x.lock', '-x', 7, 'a b']) {
    assert.throws(() => submit(store, job('base_bad_' + String(bad).replace(/\W/g, ''), { publication: 'draft' }, { base_ref: bad })), error => error.code === 'invalid_base_ref', String(bad));
  }
  // The same request ID with a different branch is changed intent, never a quiet replacement.
  assert.throws(() => submit(store, job('base_named', { publication: 'draft' }, { base_ref: 'main' })));
});

// M-509 (v3:577): a branch or a draft needs a target someone selected. With none, the job is refused at admission with a one-line
// fix and nothing is stored; it is never admitted to be refused later at publication, and no default branch fills the gap.
test('M-509 a job that must be published and names no target branch is refused at admission, and nothing is stored', t => {
  const { store } = fixture(t);
  for (const publication of ['branch', 'draft']) {
    const id = 'target_missing_' + publication;
    assert.throws(() => submit(store, job(id, { publication })), error => {
      assert.equal(error.code, 'publication_binding_unavailable');
      assert.equal(error.fix, 'CLI: dalan submit --base BRANCH; MCP: set base_ref on the repository input; ACP: use a named checkout branch or ask the owner for pr_base; steward: set pr_base in steward.json');
      assert.deepEqual(reasonsFromError(error), [{ verdict: 'reject', code: 'publication_binding_unavailable', field: 'base_ref', message: error.message, fix: 'CLI: dalan submit --base BRANCH; MCP: set base_ref on the repository input; ACP: use a named checkout branch or ask the owner for pr_base; steward: set pr_base in steward.json' }]);
      return true;
    }, publication);
    assert.equal(store.hasAssignment(id), false, publication + ': no job was created');
    // The preview gate is the same check, so a dry run cannot call the job admissible.
    assert.throws(() => store.verificationRequirements(job(id, { publication }), 'host', { warn: false }), error => error.code === 'publication_binding_unavailable');
  }
  // A valid target alone does not qualify the route.
  assert.throws(() => submit(store, job('target_named', { publication: 'draft' }, { base_ref: 'release/1' })),
    error=>error.code==='publication_route_unqualified');
  assert.equal(store.hasAssignment('target_named'),false);
  // A job that is not to be published keeps being admitted without a target: it stays patch-only.
  for (const [id, extra] of [['target_none_patch', { publication: 'patch_only' }], ['target_none_silent', {}]]) {
    submit(store, job(id, extra));
    assert.equal(store.publicationTarget(id), null, id);
  }
});

test('M-509 the owner\'s enrolled pr_base for the repository is a selected target; an unreadable steward file is not', t => {
  let owner = 'main';
  const options={readPrBase: repo => (repo === REPO ? owner : undefined)};
  const prod=fixture(t,options).store;
  assert.throws(()=>submit(prod,job('production_binding',{publication:'draft'})),error=>error.code==='publication_route_unqualified');
  const { store } = fixture(t,options,HistoricalIntakeFixture);
  submit(store, job('owner_bound', { publication: 'draft' }));
  assert.equal(store.hasAssignment('owner_bound'), true, 'the steward\'s binding covers unattended publication');
  assert.equal(store.publicationTarget('owner_bound'), 'main', 'R-084: the owner\'s binding is frozen with the job, so publication never reads steward.json again');
  submit(store, job('owner_plain', {}));
  assert.equal(store.publicationTarget('owner_plain'), null, 'a job that is not to be published freezes no target');
  const otherRepo = { ...job('owner_other_repo', { publication: 'draft' }), inputs: [{ github_repo: 'example-owner/other', base_sha: BASE }] };
  assert.throws(() => submit(store, otherRepo), error => error.code === 'publication_binding_unavailable', 'a binding for one repository covers no other');
  owner = undefined;
  assert.equal(store.publicationTarget('owner_bound'), 'main', 'R-084: removing pr_base after admission does not unbind the admitted job');
  assert.throws(() => submit(store, job('owner_unbound', { publication: 'branch' })), error => error.code === 'publication_binding_unavailable');
  const broken = fixture(t, { readPrBase: () => { throw new Error('steward.json: must be mode 0600'); } }).store;
  assert.throws(() => submit(broken, job('owner_broken', { publication: 'draft' })), error => error.code === 'publication_binding_unavailable');
  assert.equal(broken.hasAssignment('owner_broken'), false);
});

test('W3-11 the requester tools keep the branch they resolved to a commit', async () => {
  const resolve = async (repo, ref) => (ref === undefined || ref === 'main' ? 'b' : 'c').repeat(40);
  const pinned = async inputs => (await pinRepositoryInputs(inputs, { resolve })).inputs;
  assert.deepEqual(await pinned([{ github_repo: REPO, base_sha: 'v3-all' }]), [{ github_repo: REPO, base_sha: 'c'.repeat(40), base_ref: 'v3-all' }]);
  assert.deepEqual(await pinned([{ repo: REPO, ref: 'feature/x' }]), [{ github_repo: REPO, base_sha: 'c'.repeat(40), base_ref: 'feature/x' }]);
  assert.deepEqual(await pinned([{ github_repo: REPO, base_sha: BASE }]), [{ github_repo: REPO, base_sha: BASE }], 'a commit names no branch');
  assert.deepEqual(await pinned([{ repo: REPO }]), [{ github_repo: REPO, base_sha: 'b'.repeat(40) }], 'the default branch is named by nobody');
  assert.deepEqual(await pinned([{ github_repo: REPO, base_sha: '#12' }]), [{ github_repo: REPO, base_sha: 'c'.repeat(40) }], 'a pull request is not a branch to publish to');
  assert.equal((await pinned([{ github_repo: REPO, base_sha: 'v3-all', base_ref: 'other' }]))[0].base_ref, 'other', 'an explicit base_ref is kept as sent');
});

test('missing W4 publication authority cannot mint a Store dispatch even for the original repository',t=>{
  const {store}=fixture(t,{},HistoricalIntakeFixture), id='source_guard_missing_w4';
  finished(store,job(id,{publication:'branch'},{base_ref:'main'}));
  const fields=['example-owner','github.com','example-owner','example-repo','example-owner','example-repo',
    'refs/heads/main',BASE,id,1,'b'.repeat(40)];
  const result=store.publication.reserve({request_id:id,stage:'branch',repo:REPO,fields});
  assert.equal(result.code,'w4_class_missing');
  assert.equal(store.db.prepare('SELECT count(*) n FROM publication_operations WHERE request_id=?').get(id).n,0);
  assert.equal(store.get(id).report.outcome,'completed','the original result remains recorded');
});

test('the source record is sealed inside Store admission, separate from publication authorization',t=>{
  const {store}=fixture(t), id='source_guard_exact_admission';
  submit(store,job(id,{publication:'patch_only'},{base_ref:'release'}));
  const row=store.db.prepare('SELECT fields FROM frozen_publication WHERE request_id=?').get(id);
  const source=JSON.parse(row.fields).source;
  assert.equal(source.work_id,id);
  assert.equal(source.owner_hash,createHash('sha256').update('fixture-owner').digest('hex'));
  assert.deepEqual(source.repository,{name:REPO,oid:BASE});
  assert.equal(source.execution,'host');
  assert.equal(source.delivery_mode,'none');
  assert.equal(source.disclosure,'not_qualified');
  assert.throws(()=>store.db.prepare("UPDATE frozen_publication SET fields='{}' WHERE request_id=?").run(id),/frozen_publication_immutable/);
});

test('the guarded Store preserves an earlier inert reservation for reconciliation but cannot send it',t=>{
  const {store}=fixture(t,{},HistoricalIntakeFixture), id='source_guard_prior';
  finished(store,job(id,{publication:'branch'},{base_ref:'main'}));
  // Represents a row written by the old binary, without using any external operation.
  const old=createPublicationOperations({db:store.db,clock:()=>store.nowMs(),transaction:fn=>store.inTransaction(fn)});
  const fields=['example-owner','github.com','example-owner','example-repo','example-owner','example-repo',
    'refs/heads/main',BASE,id,1,'b'.repeat(40)];
  const before=old.reserve({request_id:id,stage:'branch',repo:REPO,fields});
  assert.equal(before.ok,true);
  const op_id=before.op.op_id;
  assert.equal(store.publication.check({op_id,claim:before.claim,epoch:before.epoch}).code,'w4_class_missing');
  assert.deepEqual(store.publication.peek({op_id}).op,before.op,'the old claim remains visible and is not rewritten');
});

test('candidate proof requires the exact artifact, immutable execution input, tree and owner check',()=>{
  const id='fixture-exact-proof', artifact='artifact-fixture', sha256='b'.repeat(64), tree='c'.repeat(64), input='d'.repeat(64);
  const plan={id:'fixture-plan',version:1,checks:['unit']};
  const candidate={state:'materialized',epoch:1,request_id:id,report_id:'fixture-report',base_sha:BASE,patch_sha256:sha256,
    artifact_id:artifact,git_tree:'1'.repeat(40),tree_digest:tree,execution_input_sha256:input};
  const result={candidate,requirements:{plan,acceptance:[]},verification:{plan,checks:[{state:'passed',check_id:'unit',
    check_run_id:'fixture-run',issuer:{kind:'owner_host_check'}}]},receipts:{e5_check_runs:[{request_id:id,report_id:candidate.report_id,
    check_id:'unit',run_id:'fixture-run',plan_id:plan.id,plan_version:plan.version,candidate_tree_digest:tree,candidate_epoch:1,start_tree_digest:tree,end_tree_digest:tree,
    execution_input_sha256:input,immutable_input_snapshot:'verified',state:'passed',exit_code:0}]}};
  const got={report:{receipt_id:candidate.report_id,workspace_evidence:{patch_artifact:{artifact_id:artifact}},delegated_result:result}};
  const ok=v=>checkReceiptProblem(v,{id,sha256,baseSha:BASE});
  assert.equal(ok(got),null);
  for(const changed of [
    v=>v.candidate.artifact_id='different-artifact',
    v=>v.candidate.epoch=2,
    v=>v.verification.checks[0].issuer.kind='worker_reported',
    v=>v.requirements.plan.min_evidence={unit:'observed_cases'},
    v=>v.receipts.e5_check_runs[0].start_tree_digest='a'.repeat(64),
    v=>v.receipts.e5_check_runs[0].execution_input_sha256='a'.repeat(64),
    v=>v.receipts.e5_check_runs.push(v.receipts.e5_check_runs[0]),
  ]){
    const copy=structuredClone(got); changed(copy.report.delegated_result);
    assert.equal(ok(copy),'check_receipt_absent');
  }
});

test('explicit or frozen branches only; an inert adapter binds the exact legacy Store source', t=>{
  assert.equal(publicationBase({defaultPrBase:'release'}),null);
  assert.equal(publicationBase({prBase:'HEAD',frozen:{owner_pr_base:'head'}}),null);
  assert.equal(publicationBase({frozen:{owner_pr_base:'release'}}),'release');
  assert.equal(publicationBase({prBase:'picked',frozen:{pr_base:'release'}}),'picked');
  const {store}=fixture(t,{},HistoricalIntakeFixture);
  const id='fixture-inert-class';
  const got=finished(store,job(id,{publication:'branch'},{base_ref:'release'}),{mode:'t3',threadId:'fixture-thread'});
  const stored=JSON.parse(store.db.prepare('SELECT fields FROM frozen_publication WHERE request_id=?').get(id).fields);
  const witness=publicationSourceWitness(stored,got.assignment,'host','t3',null);
  assert.equal(got.delivery_mode,'t3:fixture-thread');
  assert.deepEqual(got.publication_source,witness);
  const input={inputRepo:REPO,destinations:[REPO]};
  assert.deepEqual(w4DisclosureGate(got,input),{refusal:'w4_class_missing'});
  const proof=Object.freeze({work:id,repo:REPO,source:BASE,report:got.report.receipt_id,execution:'host',
    delivery:'t3',relationship:null,source_sha256:witness.source_sha256,operation:'branch',
    execution_qualified:true,delivery_qualified:true,publication_qualified:true});
  assert.deepEqual(w4DisclosureGate(got,{...input,verify:()=>proof}),{label:'exact W4 class verified'});
  for(const change of [{work:'other-work'},{delivery:'other-surface'},{operation:'draft'},
      {source_sha256:'1'.repeat(64)},{publication_qualified:false}])
    assert.deepEqual(w4DisclosureGate(got,{...input,verify:()=>({...proof,...change})}),{refusal:'w4_class_missing'});
  for (const change of [row=>{row.assignment.scope_paths=['other.txt'];},row=>{row.execution='other';},
    row=>{row.report.delegated_result.requirements.pr_base='other';},row=>{delete row.publication_source;}]) {
    const altered=structuredClone(got); change(altered);
    assert.deepEqual(w4DisclosureGate(altered,{...input,verify:()=>proof}),{refusal:'w4_class_missing'});
  }
  assert.deepEqual(w4DisclosureGate(got,{...input,destinations:[REPO,'fixture/foreign'],verify:()=>proof}),{refusal:'w4_class_missing'});
});

test('stored reconstruction witness must match the exact prepared unsigned Git bytes, tree and parent',()=>{
  const tree='d'.repeat(40), actor={name:'Fixture author',email:'fixture@example.invalid'};
  const object={parent_oid:BASE,tree_oid:tree,author:actor,committer:{name:'Fixture committer',email:'owner@example.invalid'},
    unix_seconds:50,zone:'+0000',message:'An inert fixture\n',signature:null};
  const commit=encodePreparedCommit(object);
  const witness={oid:commit.oid,tree_oid:tree,parent_oid:BASE,bytes_base64:commit.bytes_base64,sha256:commit.content_sha256};
  assert.equal(verifiedPreparedObject(witness,{head:commit.oid,parent:BASE,tree}),true);
  assert.equal(verifiedPreparedObject(witness,{head:commit.oid,parent:'e'.repeat(40),tree}),false);
  assert.equal(verifiedPreparedObject({...witness,tree_oid:'e'.repeat(40)},{head:commit.oid,parent:BASE}),false);
  assert.equal(verifiedPreparedObject({...witness,bytes_base64:Buffer.from('different bytes').toString('base64')},{head:commit.oid,parent:BASE}),false);
});

test('required publication fails preview and admission without silently creating patch work',t=>{
  const {store}=fixture(t);
  for(const publication of ['branch','draft']) {
    const payload=job('required_'+publication,{publication},{base_ref:'main'});
    for(const attempt of [()=>store.verificationRequirements(payload,'host'),()=>submit(store,payload)])
      assert.throws(attempt,error=>{
        const [reason]=reasonsFromError(error);
        return reason.code==='publication_route_unqualified'&&reason.field==='publication'&&/patch_only/.test(reason.fix);
      });
    assert.equal(store.hasAssignment(payload.request_id),false);
  }
  const result=finished(store,job('chosen_patch_only',{publication:'patch_only'}));
  assert.equal(result.report.delegated_result.requirements.publication,'patch_only');
});
