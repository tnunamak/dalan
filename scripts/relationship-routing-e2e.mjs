#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {sign,createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';
import {routingPolicy} from '../src/pull-queue.mjs';
import {normalizeMeta} from '../src/objectives.mjs';
import {renderAssignment} from '../src/submission-policy.mjs';
const a=new DotBridgeAdapter({serverEnv:{DOT_BRIDGE_CATALOG_PROFILE:'stable'}});
try {
  await a.init();await a.reset();await a.killServer();
  const workers={workers:Object.fromEntries(['W1','W2'].map((subject,i)=>[['alpha','beta'][i],{connections:[{issuer:`http://127.0.0.1:${a.jwksPort}/realms/fake`,subject,client_id:'pull-test'}],repos:[]}]))};
  fs.writeFileSync(path.join(a.home,'.config/dot-bridge/workers.json'),JSON.stringify(workers),{mode:0o600});
  a.token=subject=>{const head=Buffer.from(JSON.stringify({alg:'RS256',kid:'conf',typ:'JWT'})).toString('base64url'),body=Buffer.from(JSON.stringify({iss:`http://127.0.0.1:${a.jwksPort}/realms/fake`,aud:'https://dot-bridge.example.test',exp:Math.floor(Date.now()/1000)+3600,sub:subject,azp:'pull-test',scope:'dot-bridge.read dot-bridge.work'})).toString('base64url'),input=`${head}.${body}`;return `${input}.${sign('RSA-SHA256',Buffer.from(input),a.privateKey).toString('base64url')}`;};
  await a.startServer();
  const body=id=>({assignment:{schema_version:1,request_id:id,brief:'routed relationship',inputs:[],expected_output:'answer',execution_scope:'read-only'},routing:{version:1,allowed_workers:['alpha','beta'],deadline_at:new Date(a.baseMs+3600000).toISOString()},owner_token:'owner-token-fixture',delivery:'none',execution:'worker'});
  const initial=body('req_routed_before');assert((await a.admin('POST','/submit',initial)).value);
  // Persist the exact pre-migration intent shape, which contains no relationships map.
  const legacy=body('req_routed_legacy'),identity=renderAssignment(legacy.assignment),routing=routingPolicy(legacy.routing,identity);
  const options={delivery:{mode:'none',threadId:null},environmentId:'',execution:'worker',review:false,priority:'normal',meta:normalizeMeta(undefined),consumer:'owner-digest',action:'Read the fixture result.'};
  const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
  const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
  const db=new DatabaseSync(a.dbFile);
  db.prepare('INSERT INTO policy_work_orders(work_order_id,request_id,intent_digest,owner_hash,payload,options,routing,approvals,created_at,priority) VALUES(?,?,?,?,?,?,?,?,?,?)').run('work_legacy',identity.request_id,digest(canonical({identity,options,routing,approvals:{}})),createHash('sha256').update(legacy.owner_token).digest('hex'),JSON.stringify(identity),JSON.stringify(options),JSON.stringify(routing),'{}',new Date(a.baseMs).toISOString(),'normal');db.close();
  const rel=a.q("SELECT relationship_id FROM relationships WHERE counterpart_ref='alpha'")[0].relationship_id;
  assert.equal(JSON.parse(a.q('SELECT options FROM policy_work_orders WHERE request_id=?',initial.assignment.request_id)[0].options).relationships.alpha,rel);
  const p=spawnSync(process.execPath,['bin/dot-worker.mjs','relationships','end',rel,'--json'],{env:{...process.env,HOME:a.home},encoding:'utf8'});assert.equal(p.status,0,p.stderr);
  await a.control({op:'restart'});
  assert.equal((await a.admin('POST','/submit',initial)).value.duplicate,true);
  assert.equal((await a.admin('POST','/submit',legacy)).value.duplicate,true);
  const mixed=body('req_routed_after');
  const submitted=await a.admin('POST','/submit',mixed);
  assert(submitted.value,JSON.stringify(submitted));
  assert.deepEqual(submitted.value.excluded_workers,['alpha']);
  const mixedOptions=JSON.parse(a.q('SELECT options FROM policy_work_orders WHERE request_id=?',mixed.assignment.request_id)[0].options);
  assert.equal(Object.hasOwn(mixedOptions.relationships,'alpha'),false);
  assert.equal(typeof mixedOptions.relationships.beta,'string');
  const deniedClaim=await a.mcp('W1','claim',{request_id:mixed.assignment.request_id,claimant:'W1',acquisition_id:'ended-candidate'});
  assert.match(deniedClaim.error,/assignment not found/,'a worker that was left out when the job was sent does not see it');
  assert.equal(a.q('SELECT count(*) n FROM assignments WHERE request_id=?',mixed.assignment.request_id)[0].n,0);
  // A queued order bound to a relationship that has since ended can never be claimed (r091-v3-w6-revoked-worker): the ended
  // requester's old work is not run. The order with no relationship binding and the live candidate are still granted in FIFO order.
  const endedClaim=await a.mcp('W1','claim',{request_id:initial.assignment.request_id,claimant:'W1',acquisition_id:'after-end'});
  assert.match(endedClaim.error,/assignment not found/,JSON.stringify(endedClaim));
  assert.equal(a.q('SELECT count(*) n FROM assignments WHERE request_id=?',initial.assignment.request_id)[0].n,0,'the ended requester\'s order is never granted');
  const legacyClaim=await a.mcp('W1','claim',{request_id:legacy.assignment.request_id,claimant:'W1',acquisition_id:'legacy-after-end'});assert(legacyClaim.value,JSON.stringify(legacyClaim));
  assert.equal(a.q('SELECT relationship_id FROM assignments WHERE request_id=?',legacy.assignment.request_id)[0].relationship_id,null);
  // The ended relationship only closes the order to the worker it bound; the same order is still open to the other worker, and
  // fair claim order serves it before the younger candidate. The worker with the live relationship takes it first.
  const initialOptions=JSON.parse(a.q('SELECT options FROM policy_work_orders WHERE request_id=?',initial.assignment.request_id)[0].options);
  const olderClaim=await a.mcp('W2','claim',{request_id:initial.assignment.request_id,claimant:'W2',acquisition_id:'older-live'});
  assert(olderClaim.value,JSON.stringify(olderClaim));
  assert.equal(a.q('SELECT relationship_id FROM assignments WHERE request_id=?',initial.assignment.request_id)[0].relationship_id,initialOptions.relationships.beta);
  const liveClaim=await a.mcp('W2','claim',{request_id:mixed.assignment.request_id,claimant:'W2',acquisition_id:'live-candidate'});
  assert(liveClaim.value,JSON.stringify(liveClaim));
  assert.equal(a.q('SELECT relationship_id FROM assignments WHERE request_id=?',mixed.assignment.request_id)[0].relationship_id,mixedOptions.relationships.beta);
  const preview=await a.admin('POST','/submit-preview',{...mixed,assignment:{...mixed.assignment,request_id:'req_routed_preview'}});
  assert.equal(preview.value?.verdict,'defer',JSON.stringify(preview));
  assert.equal(preview.value.preview.status,'conditional');
  assert.equal(preview.value.dry_run,true);
  assert.equal(preview.value.stored,false);
  assert.deepEqual(preview.value.preview.unchecked,['bridge_open','recovery_point_open','destination_approval','repository_readiness']);
  assert.deepEqual(preview.value.excluded_workers,['alpha']);
  assert.equal(a.q('SELECT count(*) n FROM policy_work_orders WHERE request_id=?','req_routed_preview')[0].n,0);
  assert.match((await a.admin('POST','/submit',{...body('req_routed_explicit'),relationship_id:rel})).error,/routing/);
  const worded=(id,brief)=>{const routed=body(id);return {...routed,assignment:{...routed.assignment,brief}};};
  assert.match((await a.admin('POST','/submit',worded('req_routed_unreadable','Check how we store the password'))).error,/could not read this task: text in brief after "password"/);
  assert.equal(a.q('SELECT count(*) n FROM policy_work_orders WHERE request_id=?','req_routed_unreadable')[0].n,0);
  const partly=await a.admin('POST','/submit',worded('req_routed_partly','Fix token: refreshing fails after an hour. Look in the login part.'));
  assert.match(partly.value?.submission_warnings?.join('\n')??JSON.stringify(partly),/in brief \(after "token"\)/);
  const {routing:ignoredRouting,...direct}=body('req_direct_ended');
  const directReply=await a.admin('POST','/submit',{...direct,worker:'alpha'});
  assert.match(directReply.error,/relationship_ended/);
  assert.equal(a.q('SELECT count(*) n FROM assignments WHERE request_id=?',direct.assignment.request_id)[0].n,0);
  const endedBeta=spawnSync(process.execPath,['bin/dot-worker.mjs','relationships','end',mixedOptions.relationships.beta,'--json'],{env:{...process.env,HOME:a.home},encoding:'utf8'});
  assert.equal(endedBeta.status,0,endedBeta.stderr);
  await a.control({op:'restart'});
  const allEnded=body('req_routed_all_ended');
  assert.match((await a.admin('POST','/submit',allEnded)).error,/relationship_ended/);
  assert.equal(a.q('SELECT count(*) n FROM policy_work_orders WHERE request_id=?',allEnded.assignment.request_id)[0].n,0);
  const allPreview=await a.admin('POST','/submit-preview',{...allEnded,assignment:{...allEnded.assignment,request_id:'req_all_ended_preview'}});
  assert.notEqual(allPreview.value?.verdict,'admissible');
  assert.equal((await a.admin('POST','/submit',mixed)).value.duplicate,true);
  assert.deepEqual(JSON.parse(a.q('SELECT options FROM policy_work_orders WHERE request_id=?',mixed.assignment.request_id)[0].options),mixedOptions,'resubmit preserves captured options after both relationships end');
  console.log('PASS routed work admission fenced; work bound to an ended relationship is never acquired while unbound and live work is');
} finally {await a.close();}
