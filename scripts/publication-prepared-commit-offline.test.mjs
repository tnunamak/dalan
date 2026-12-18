import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { preparePublication, encodePreparedCommit, preparationBinding } from '../src/publication-prepare.mjs';
import { inspectPublicationContent, publicationContentDigest } from '../src/publication-content.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const oid = c => c.repeat(40);
const hash = c => c.repeat(64);
const encode = value => Buffer.from(value).toString('base64');
function harness() {
  const object = { parent_oid: oid('a'), tree_oid: oid('c'), author: { name: 'Fixture Author', email: 'fixture@example.invalid' },
    committer: { name: 'Fixture Committer', email: 'committer@example.invalid' }, unix_seconds: 30, zone: '+0000',
    message: 'Verified fixture\n', signature: null };
  const commit = encodePreparedCommit(object);
  const expected = { work_id:'fixture-work', claim_id:'fixture-claim', epoch:1, owner_id:'fixture-owner',
    worker_id:'fixture-worker', verifier_id:'fixture-verifier', scanner_id:'fixture-scanner',
    destination_id:'fixture-fork', audience_id:'fixture-audience', artifact_sha256:hash('b'),
    scope_sha256:hash('d'), source_sha256:hash('e'), toolchain_sha256:hash('f'),
    dependencies_sha256:hash('a'), base_oid:oid('a'), base_tree_oid:oid('b'),
    tree_oid:object.tree_oid, commit_oid:commit.oid, policy_revision:'fixture-policy', required_checks:['unit'],
    enrolled_author:object.author,enrolled_committer:object.committer };
  const binding = preparationBinding(expected);
  const content = { closure_complete:true, destination_ancestry:'complete', hidden_transformations:false, entries:[
    { key:'commit', kind:'commit', mode:null, path:null, bytes_base64:commit.bytes_base64 },
    { key:'changed', kind:'blob', mode:'100755', path:'script.js', bytes_base64:encode('ordinary bytes') },
    { key:'ancestor', kind:'history', mode:null, path:null, bytes_base64:encode('fork-only history') },
    { key:'draft', kind:'draft', mode:null, path:null, bytes_base64:encode('synthetic draft') },
  ] };
  const approval = { approved:true, owner_id:expected.owner_id, binding_sha256:binding, current:true, expires_ms:100,
    scan:{status:'clean', issuer_id:expected.scanner_id, binding_sha256:binding, selection_sha256:publicationContentDigest(content),
      destination_id:expected.destination_id, audience_id:expected.audience_id, expires_ms:90} };
  const receipt = { issuer_id:expected.verifier_id, independent:true, binding_sha256:binding,
    status:'passed', observed_ms:10, expires_ms:80, checks:[{id:'unit',status:'passed',binding_sha256:binding}] };
  return { expected, object, approval, receipt, content, now_ms:20, current_epoch:1, cancelled:false };
}
const stop = (input, reason) => {
  const result=preparePublication(input);
  assert.deepEqual(result,{state:'patch-only',code:reason,authorized_to_publish:false});
  return result;
};

test('CheckoutShapeDoesNotGrantAuthority', () => {
  const fixture=harness(), before=structuredClone(fixture);
  const prepared=preparePublication(fixture);
  assert.equal(prepared.state,'prepared');
  assert.equal(prepared.authorized_to_publish,false);
  for (const kind of ['normal','linked','bare']) {
    const trap=()=>{ throw new Error('unexpected effect or repository settings read'); };
    const copy={ ...fixture, checkout:{kind, author:'alias', endpoint:'uncontrolled', signature:trap, helper:trap, filter:trap},
      sender:trap, readConfig:trap };
    assert.deepEqual(preparePublication(copy),prepared);
  }
  assert.deepEqual(fixture,before);
});
test('OnlyExactVerificationCanPrepare', () => {
  const fixture=harness();
  for(const [change, reason] of [
    [f=>{f.current_epoch++},'attempt_not_current'],
    [f=>{f.cancelled=true},'attempt_not_current'],
    [f=>{f.expected.scope_sha256=hash('a')},'approval_not_current'],
    [f=>{f.expected.artifact_sha256=hash('c')},'approval_not_current'],
    [f=>{f.object.author={name:'Wrong author',email:'wrong@example.invalid'}},'commit_not_exact'],
    [f=>{f.receipt.binding_sha256=hash('b')},'verification_not_exact'],
    [f=>{f.receipt.issuer_id=f.expected.worker_id},'verification_not_exact'],
    [f=>{f.receipt.observed_ms=21},'verification_not_exact'],
    [f=>{f.receipt.expires_ms=20},'verification_not_exact'],
    [f=>{f.receipt.checks[0].status='unrun'},'mandatory_check_missing'],
    [f=>{f.receipt.checks[0].status='failed'},'mandatory_check_missing'],
    [f=>{f.receipt.checks=[]},'mandatory_check_missing'],
    [f=>{f.receipt.status='blocked'},'blocked_result_not_approved'],
    [f=>{f.expected.destination_id='bad destination'},'preparation_binding_missing'],
    [f=>{f.expected.destination_id='another-fork'},'approval_not_current'],
    [f=>{f.object.tree_oid=oid('d')},'commit_not_exact'],
    [f=>{f.object.message+='altered signature inputs'},'commit_not_exact'],
  ]) { const f=structuredClone(fixture);change(f);stop(f,reason); }
});
test('ExposeOnlyExactApprovedBytes', () => {
  assert.equal(preparePublication(harness()).state,'prepared');
  const noop=harness();noop.expected.base_tree_oid=noop.object.tree_oid;
  const rebound=preparationBinding(noop.expected);
  for(const record of [noop.approval,noop.receipt,noop.approval.scan,noop.receipt.checks[0]])record.binding_sha256=rebound;
  stop(noop,'no_change');
  for (const [change,reason] of [
    [f=>{f.content.closure_complete=false},'content_closure_unverified'],
    [f=>{f.content.destination_ancestry='missing'},'content_closure_unverified'],
    [f=>{f.content.hidden_transformations=true},'content_closure_unverified'],
    [f=>{f.content.entries[1].mode='120000'},'content_closure_unverified'],
    [f=>{f.content.entries[1].mode='160000'},'content_closure_unverified'],
    [f=>{f.content.entries[1].bytes_base64=encode('version https://git-lfs.github.com/spec/v1\n')},'content_closure_unverified'],
    [f=>{f.content.entries=f.content.entries.slice(1)},'content_commit_unverified'],
    [f=>{f.approval.scan=null},'content_approval_not_exact'],
    [f=>{f.approval.scan.expires_ms=20},'content_approval_not_exact'],
    [f=>{f.approval.scan.audience_id='another-audience'},'content_approval_not_exact'],
    [f=>{f.approval.scan.destination_id='another-fork'},'content_approval_not_exact'],
  ]) { const f=harness();change(f);stop(f,reason); }
  for (const index of [1,2,3]) {
    const f=harness();
    f.content.entries[index].bytes_base64=encode('FAKE_FIXTURE_SCAN_MARKER');
    // Exact bytes change the selection digest; paths alone cannot reuse a clean scan.
    assert.notEqual(publicationContentDigest(f.content),f.approval.scan.selection_sha256);
    stop(f,'content_approval_not_exact');
    f.approval.scan.selection_sha256=publicationContentDigest(f.content);
    f.approval.scan.status='blocked';
    assert.doesNotMatch(JSON.stringify(stop(f,'content_approval_not_exact')),/FAKE_FIXTURE_SCAN_MARKER/);
  }
});
test('BlockedResultNeedsExactOwnerRuleCoveringCause', () => {
  const rule=f=>{f.receipt.status='blocked';f.receipt.cause='tests_not_runnable';
    f.approval.blocked_rule={rule_id:'fixture-rule',owner_id:f.expected.owner_id,cause:'tests_not_runnable',
      policy_revision:f.expected.policy_revision,binding_sha256:f.approval.binding_sha256,current:true,expires_ms:95};};
  const booleanOnly=harness();booleanOnly.receipt.status='blocked';booleanOnly.receipt.cause='tests_not_runnable';
  booleanOnly.approval.allow_blocked=true;stop(booleanOnly,'blocked_result_not_approved');
  const sanctioned=harness();rule(sanctioned);
  const prepared=preparePublication(sanctioned);
  assert.equal(prepared.state,'prepared');assert.equal(prepared.verification_status,'blocked');
  assert.equal(prepared.authorized_to_publish,false);
  for(const change of [
    f=>{f.approval.blocked_rule.cause='other_cause'},
    f=>{f.receipt.cause='other';f.approval.blocked_rule.cause='other'},
    f=>{f.receipt.cause='safety_refusal';f.approval.blocked_rule.cause='safety_refusal'},
    f=>{f.approval.blocked_rule.owner_id='another-owner'},
    f=>{f.approval.blocked_rule.binding_sha256=hash('b')},
    f=>{f.approval.blocked_rule.policy_revision='another-policy'},
    f=>{f.approval.blocked_rule.current=false},
    f=>{f.approval.blocked_rule.expires_ms=20},
    f=>{delete f.receipt.cause},
  ]){const f=harness();rule(f);change(f);stop(f,'blocked_result_not_approved');}
});
test('CommitSurvivesReplayExactly', () => {
  const fixture=harness(), p=preparePublication(fixture);
  const expected=encodePreparedCommit(fixture.object);
  assert.equal(p.commit.oid,expected.oid);
  assert.equal(p.commit.bytes_base64,expected.bytes_base64);
  assert.equal(p.content_sha256,publicationContentDigest(fixture.content));
  assert.deepEqual(preparePublication(structuredClone(fixture)),p);
  const signed = encodePreparedCommit({...fixture.object,signature:'FIXTURE-ONLY\nno real signature'});
  assert.notEqual(signed.oid,p.commit.oid);
  assert.notEqual(encodePreparedCommit({...fixture.object,unix_seconds:31}).oid,p.commit.oid);
  fixture.object.signature='FIXTURE-ONLY\nno real signature';
  stop(fixture,'commit_not_exact');
});

test('PublicationContentEdgeFixturesFailClosed', () => {
  // No commit entry: nothing binds the scanned bytes to a commit.
  const noCommit=harness();
  noCommit.content.entries=noCommit.content.entries.filter(entry=>entry.kind!=='commit');
  assert.equal(inspectPublicationContent(noCommit.content)?.commit_sha256,null);
  stop(noCommit,'content_commit_unverified');
  for (const change of [
    // LFS pointers, LF and CRLF after the version line, are not ordinary blobs.
    f=>{f.content.entries[1].bytes_base64=encode(
      'version https://git-lfs.github.com/spec/v1\noid sha256:'+hash('a')+'\nsize 123\n');},
    f=>{f.content.entries[1].bytes_base64=encode(
      'version https://git-lfs.github.com/spec/v1\r\noid sha256:'+hash('a')+'\r\nsize 123\r\n');},
    // Paths differing only by case collide on case-insensitive filesystems.
    f=>{f.content.entries.push({key:'changed-case',kind:'blob',mode:'100644',
      path:'SCRIPT.JS',bytes_base64:encode('case duplicate')});},
    f=>{f.content.entries[1].path='Src/script.js';
      f.content.entries.push({key:'changed-case-dir',kind:'blob',mode:'100644',
      path:'src/SCRIPT.JS',bytes_base64:encode('case duplicate dir')});},
    // A file and a directory of the same folded name collide as file-versus-directory (R-017).
    f=>{f.content.entries[1].path='Docs';
      f.content.entries.push({key:'dir-collision',kind:'blob',mode:'100644',path:'docs/readme.md',bytes_base64:encode('inside the directory')});},
    // The same accented name in composed and decomposed Unicode is one path on a normalizing filesystem (R-017).
    f=>{f.content.entries[1].path='caf\u00e9.txt';
      f.content.entries.push({key:'normalized',kind:'blob',mode:'100644',path:'cafe\u0301.txt',bytes_base64:encode('decomposed duplicate')});},
    // A .git segment is refused in any case, at the root or nested.
    f=>{f.content.entries[1].path='.GIT/config';},
    f=>{f.content.entries[1].path='sub/.Git/hooks/pre-commit';},
  ]) {
    const f=harness();change(f);
    assert.equal(inspectPublicationContent(f.content),null);
    assert.equal(publicationContentDigest(f.content),null);
    stop(f,'content_closure_unverified');
  }
});
