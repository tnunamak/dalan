import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrateScopeConfirmations, scopeSnapshot, requireConfirmation, settleConfirmation, repoConfirmed, consumeConfirmation } from '../src/scope-confirmation.mjs';
import { entryRouteHeader } from '../src/requester-route.mjs';
import * as scope from '../src/scope-confirmation.mjs';
import { submissionLimits } from '../src/submission-policy.mjs';

const secret='fixture independent home owner secret';
const nowMs=1_800_000_000_000, stamp=()=>new Date(nowMs).toISOString();
function fixture(brief='inert label') {
  const db=new DatabaseSync(':memory:');
  migrateScopeConfirmations(db);
  db.exec('CREATE TABLE assignments(request_id TEXT, owner_hash TEXT)');
  const snapshot=scopeSnapshot({payload:{request_id:'req_fixture',brief,inputs:[{github_repo:'example/fixture'}],execution_scope:'read-only'},
    worker:'sample-worker',delivery:'none',disclosure:null,execution:'none',exceeds:['repo'],relationship:'rel_fixture'});
  const hold={snapshot,ownerHash:'requester-fixture',nowMs,stamp};
  const preview=requireConfirmation(db,hold).error.confirmation;
  const commit={requestId:snapshot.operation_id,revision:preview.revision,decision:'confirm',nowMs,stamp};
  return {db,snapshot,hold,preview,commit};
}

test('only the exact interactive home-owner proof settles a held preview',()=>{
  const {db,preview,commit}=fixture();
  const proof=scope.scopeConfirmationProof?.(secret,preview,'confirm');
  for(const evidence of [
    {role:'operator',secret}, {role:'worker',secret}, {role:'requester',secret},
    {role:'owner',secret:'unrelated home',proof}, {role:'owner',secret,proof:'unverified'},
    {role:'owner',secret,proof:scope.scopeConfirmationProof?.(secret,preview,'decline')},
  ]) assert.throws(()=>settleConfirmation(db,{...commit,evidence}),{code:'human_confirmation_required'});
  const confirmed=settleConfirmation(db,{...commit,evidence:{role:'owner',secret,proof}});
  assert.equal(confirmed.state,'confirmed');
  assert.equal(repoConfirmed(db,commit.requestId,'sample-worker','example/fixture'),false);
});

test('the owner can read and approve a held job whose brief has the full allowed length',()=>{
  // Quotes and line breaks double in JSON, so the stored preview is far larger than the brief.
  const line='Read "docs/a.md" and say what it "means".\n', end='The last sentence.';
  const brief=line.repeat(Math.ceil(submissionLimits.brief/line.length)).slice(0,submissionLimits.brief-end.length)+end;
  assert.equal(Buffer.byteLength(brief),submissionLimits.brief);
  const {db,snapshot,hold,preview,commit}=fixture(brief);
  assert.equal(snapshot.task?.brief,brief,'the whole brief is held');
  const review=scope.reviewConfirmation(db,{requestId:commit.requestId,nowMs,operatorAuthenticated:true,
    headers:entryRouteHeader(secret,'cli',commit.requestId),secret});
  assert.ok(scope.renderScopeConfirmation(review).includes(end),'the owner sees it to the last sentence');
  const proof=scope.scopeConfirmationProof(secret,preview,'confirm');
  assert.equal(settleConfirmation(db,{...commit,evidence:{role:'owner',secret,proof}}).state,'confirmed');
  assert.equal(requireConfirmation(db,hold).admitted,true);
});

test('consumption binds exact requester, revision, current scope and time; only then does the job gain the repo',()=>{
  const {db,snapshot,hold,preview,commit}=fixture();
  const proof=scope.scopeConfirmationProof?.(secret,preview,'confirm');
  settleConfirmation(db,{...commit,evidence:{role:'owner',secret,proof}});
  const binding=requireConfirmation(db,hold).binding;
  assert.ok(binding);
  for(const attempt of [
    {...hold,ownerHash:'different requester'},
    {...hold,snapshot:{...snapshot,revision:'sha256:different'}},
    {...hold,nowMs:nowMs+scope.CONFIRMATION_TTL_MS},
  ]) assert.throws(()=>consumeConfirmation(db,{...attempt,binding}),{code:'confirmation_stale'});
  db.prepare('INSERT INTO assignments VALUES (?,?)').run(commit.requestId,hold.ownerHash);
  consumeConfirmation(db,{...hold,binding});
  assert.equal(repoConfirmed(db,commit.requestId,'sample-worker','example/fixture'),true);
  assert.equal(repoConfirmed(db,commit.requestId,'other-worker','example/fixture'),false);
});

test('legacy approvals without interactive proof do not admit new work',()=>{
  const {db,hold}=fixture();
  db.prepare("UPDATE scope_confirmations SET state='confirmed',actor='operator'").run();
  assert.equal(requireConfirmation(db,hold).admitted,false);
});

test('owner, operator, worker and requester have distinct evidence at the held-scope gate',()=>{
  const requestId='req_fixture', ownerHeaders=entryRouteHeader(secret,'cli',requestId);
  const cases=[
    ['owner',true,ownerHeaders,'owner'],
    ['operator',true,{},null],
    ['requester CLI',false,entryRouteHeader(secret,'mcp_stdio',requestId),null],
    ['worker',false,{},null],
    ['unknown',undefined,{},null],
  ];
  for(const [name,operatorAuthenticated,headers,expected] of cases)
    assert.equal(scope.scopeConfirmationActor({operatorAuthenticated,headers,requestId,secret}),expected,name);
  assert.equal(scope.scopeConfirmationActor({operatorAuthenticated:true,headers:ownerHeaders,requestId:'req_distinct',secret}),null);
});

test('a verified exact owner decline remains terminal for that held preview',()=>{
  const {db,hold,preview,commit}=fixture();
  assert.throws(()=>settleConfirmation(db,{...commit,decision:'decline',evidence:{role:'operator',secret}}),
    {code:'human_confirmation_required'});
  assert.equal(scope.currentConfirmation(db,commit.requestId,nowMs).state,'pending');
  const evidence={role:'owner',secret,proof:scope.scopeConfirmationProof(secret,preview,'decline')};
  assert.equal(settleConfirmation(db,{...commit,decision:'decline',evidence}).state,'declined');
  assert.equal(settleConfirmation(db,{...commit,decision:'decline',evidence}).state,'declined');
  assert.equal(requireConfirmation(db,hold).error.code,'confirmation_declined');
  assert.throws(()=>settleConfirmation(db,{...commit,evidence:{...evidence,proof:scope.scopeConfirmationProof(secret,preview,'confirm')}}),
    {code:'confirmation_stale'});
});

test('only the authenticated review exposes concrete task details for the exact held revision',()=>{
  const {db,hold,preview,commit}=fixture();
  const headers=entryRouteHeader(secret,'cli',commit.requestId);
  assert.equal(preview.snapshot.task,undefined);
  assert.equal(scope.currentConfirmation(db,commit.requestId,nowMs).snapshot.task,undefined);
  assert.throws(()=>scope.reviewConfirmation(db,{...commit,operatorAuthenticated:false,headers,secret}),{code:'human_confirmation_required'});
  assert.throws(()=>scope.reviewConfirmation(db,{...commit,operatorAuthenticated:true,headers:{},secret}),{code:'human_confirmation_required'});
  assert.throws(()=>scope.reviewConfirmation(db,{...commit,operatorAuthenticated:true,headers:entryRouteHeader(secret,'cli','other-job'),secret}),{code:'human_confirmation_required'});
  const held=scope.reviewConfirmation(db,{...commit,operatorAuthenticated:true,headers,secret});
  assert.equal(held.revision,preview.revision);
  assert.equal(held.snapshot.task.brief,'inert label');
  assert.deepEqual(held.snapshot.task.inputs,[{github_repo:'example/fixture'}]);
  const changed=scopeSnapshot({payload:{request_id:commit.requestId,brief:'different inert label',inputs:[],execution_scope:'read-only'},
    worker:'sample-worker',delivery:'none',disclosure:null,execution:'none',exceeds:['repo']});
  assert.notEqual(changed.revision,held.revision);
  assert.equal(JSON.stringify(requireConfirmation(db,{...hold,snapshot:changed}).error.confirmation).includes('different inert label'),false);
});

test('the terminal view shows declared details and never interprets requester terminal controls',()=>{
  const payload={request_id:'read-fixture',brief:'first\nsecond\x1b[2J',inputs:[{github_repo:'example/fixture'}],expected_output:'One summary',execution_scope:'read-only'};
  const snapshot=scopeSnapshot({payload,worker:'sample-worker',delivery:'none',execution:'none',exceeds:['repo'],
    disclosure:{revision:'sample revision',declaration:{provider:'Example storage',data_categories:['source samples'],retention:'one day'}}});
  const held={request_id:payload.request_id,revision:snapshot.revision,snapshot,expires_at:'2030-04-12T00:00:00Z'};
  const output=scope.renderScopeConfirmation(held);
  assert.match(output,/first.*second/);
  assert.doesNotMatch(output,/\x1b/);
  assert.match(output,/Example storage/);
  assert.match(output,/source samples/);
  assert.match(output,/one day/);
  assert.match(output,/cost ceiling\s+"not established/);
  assert.throws(()=>scope.renderScopeConfirmation({...held,snapshot:{}}),{code:'confirmation_stale'});
});

test('an older digest-only preview can be declined but cannot authorize new work',()=>{
  const {db,hold,commit}=fixture();
  const {task,...legacy}=hold.snapshot;
  const requestId='legacy-fixture';
  const revision='legacy digest';
  const preview=requireConfirmation(db,{...hold,snapshot:{...legacy,operation_id:requestId,revision}}).error.confirmation;
  const old={...commit,requestId,revision};
  assert.throws(()=>settleConfirmation(db,{...old,evidence:{role:'owner',secret,proof:scope.scopeConfirmationProof(secret,preview,'confirm')}}),
    {code:'confirmation_stale'});
  assert.equal(scope.currentConfirmation(db,requestId,nowMs).state,'pending');
  assert.equal(settleConfirmation(db,{...old,decision:'decline',evidence:{role:'owner',secret,
    proof:scope.scopeConfirmationProof(secret,preview,'decline')}}).state,'declined');
});
