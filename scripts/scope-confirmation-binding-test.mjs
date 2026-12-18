import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrateScopeConfirmations, scopeSnapshot, requireConfirmation, settleConfirmation, repoConfirmed, consumeConfirmation } from '../src/scope-confirmation.mjs';
import { entryRouteHeader } from '../src/requester-route.mjs';
import * as scope from '../src/scope-confirmation.mjs';

const secret='fixture independent home owner secret';
const nowMs=1_800_000_000_000, stamp=()=>new Date(nowMs).toISOString();
function fixture() {
  const db=new DatabaseSync(':memory:');
  migrateScopeConfirmations(db);
  db.exec('CREATE TABLE assignments(request_id TEXT, owner_hash TEXT)');
  const snapshot=scopeSnapshot({payload:{request_id:'req_fixture',brief:'inert label',inputs:[{github_repo:'example/fixture'}],execution_scope:'read-only'},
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
