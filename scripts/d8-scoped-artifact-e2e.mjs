import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { FIXTURE_PRELOAD_NODE_OPTIONS } from '../src/test-support/fixture-env.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

const subject = 'worker-subject';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fixtureSecret = ['gh', 'p_', 'abcdefghijklmnopqrstuvwxyz', '1234567890'].join('');
const b64url = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const repoName = 'example-owner/fixture';

test('worker MCP fetch sends exact scoped artifact bytes only after authorization and the whole scan', { timeout: 120_000 }, async () => {
  const scratch = join(homedir(), '.tmp');
  fs.mkdirSync(scratch, { recursive: true });
  const home = fs.mkdtempSync(join(scratch, 'd8-'));
  const config = join(home, '.config/dot-bridge');
  const data = join(home, '.local/share/dot-bridge');
  const repo = join(home, 'repo');
  const policy = join(config, 'submission-policy.json');
  const baseBytes = Buffer.from('exact text\r\n'.repeat(1500));
  const unicodeFile = 'src/café space.txt';
  const secretFile = 'src/z-last.txt';
  const expected = new Map([[unicodeFile, baseBytes], ['src/safe.txt', Buffer.from('initial\r\n')]]);
  fs.mkdirSync(config, { recursive: true });
  fs.mkdirSync(join(repo, 'src/café-auth.dev'), { recursive: true });
  fs.mkdirSync(join(repo, 'src/neighbor-auth'), { recursive: true });
  for (const [file, bytes] of expected) fs.writeFileSync(join(repo, file), bytes);
  fs.writeFileSync(join(repo, 'src/signature.txt'), 'approved for scoped text review\n');
  fs.writeFileSync(join(repo, 'src/unscannable.bin'), Buffer.from([0,255]));
  fs.writeFileSync(join(repo, 'src/.env'), 'excluded synthetic bytes\n');
  fs.writeFileSync(join(repo, 'src/café-auth.dev/settings.json'), '{}\n');
  fs.writeFileSync(join(repo, 'src/neighbor-auth/signature.txt'), 'outside the exact approval\n');
  fs.writeFileSync(join(repo, 'outside.txt'), 'outside\n');
  fs.writeFileSync(join(repo, 'large-approved.txt'), 'public fixture line\n'.repeat(23_000));
  fs.symlinkSync('../outside.txt', join(repo, 'src/file-link'));
  fs.symlinkSync('..', join(repo, 'src/dir-link'));
  const pagedFiles=Array.from({length:201},(_,i)=>`large/entry-${String(i).padStart(3,'0')}/allowed.txt`);
  for(const file of pagedFiles) {
    fs.mkdirSync(join(repo,file,'..'),{recursive:true});
    fs.writeFileSync(join(repo,file),'approved page text\n');
    fs.writeFileSync(join(repo,file,'..','.env'),'withheld page text\n');
  }
  fs.symlinkSync('../outside.txt',join(repo,'large','link.txt'));
  fs.chmodSync(join(repo, 'src/safe.txt'), 0o755);
  const writePolicy = (exceptions,sensitive_paths=[]) => fs.writeFileSync(policy, JSON.stringify({ version: 1, exceptions, sensitive_paths }), { mode: 0o600 });
  const exceptions = [{ id: 'approved-signature', github_repo: repoName, path: 'src/signature.txt', reason: 'Synthetic approval' }];
  const ownerPaths=['src/signature.txt','src/café-auth.dev/settings.json','src/neighbor-auth/signature.txt'];
  writePolicy(exceptions,ownerPaths);
  const git = (...args) => {
    const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  const commit = () => { git('add', '-f', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD'); };
  const base = commit();
  fs.writeFileSync(join(repo, secretFile), fixtureSecret + '\n');
  const unsafeBase = commit();

  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = { ...publicKey.export({ format: 'jwk' }), kid: 'd8-test', use: 'sig' };
  const jwks = http.createServer((_req, res) => res.end(JSON.stringify({ keys: [key] })));
  jwks.listen(0, '127.0.0.1');
  await once(jwks, 'listening');
  const issuer = `http://127.0.0.1:${jwks.address().port}/realm`;
  const audience = 'https://dot-bridge.test';
  const workersFile=join(config,'workers.json');
  fs.writeFileSync(workersFile, JSON.stringify({ workers: { dot: {
    workspaceAllowed: true, unmediated_effects: false, repos: [repoName], connections: [{ issuer, subject, client_id:'fixture-client' }, { issuer, subject: 'wrong-subject', client_id:'fixture-client' }],
  } } }), { mode: 0o600 });
  fs.writeFileSync(join(config, 'oauth.env'), `OAUTH_ISSUER=${issuer}\nOAUTH_AUDIENCE=${audience}\nOAUTH_JWKS_URI=http://127.0.0.1:${jwks.address().port}/jwks\nOAUTH_ALLOWED_SUBJECTS=${subject},wrong-subject\n`, { mode: 0o600 });
  fs.writeFileSync(join(config, 'limits.json'),JSON.stringify({max_claimed_outer_assignments:2}),{mode:0o600});
  const env={
    PATH: process.env.PATH, HOME: home, DALAN_HOME: home, NODE_ENV: 'test', NODE_OPTIONS: FIXTURE_PRELOAD_NODE_OPTIONS, // test OAuth and the private-webhook switch need the fixture runtime
    DALAN_LEGACY_PROFILE: '1', DALAN_CATALOG_PROFILE: 'batch-claim-v1', DALAN_PORT: '0', DALAN_BIND_HOST: '127.0.0.1', DALAN_AUTH_MODE: 'oauth', DALAN_TEST_OAUTH: '1',
    DALAN_ENABLE_WORKSPACE: '1', DALAN_HOST_CHECKS: 'off', DALAN_ENABLE_T3_TOOLS: '0',
    DALAN_WORKSPACE_ROOT: join(home, 'workspace'), DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE: repo,
  };
  let service,exited,port;
  const launch=source=>new Promise((resolve,reject)=>{
    let logs='';
    service=spawn(process.execPath,[source],{env,stdio:['ignore','pipe','pipe']});
    exited=once(service,'exit');
    const append=chunk=>{
      logs+=chunk;
      const bound=portFromListeningBanner(logs);
      if(bound&&logs.includes('admin socket ')) { port=bound;resolve(); }
    };
    service.stdout.on('data',append);
    service.stderr.on('data',append);
    service.once('exit',code=>reject(new Error(`bridge exited during startup (${code}): ${logs}`)));
    service.once('error',reject);
  });
  const owner = 'offline-owner-capability';
  const admin = (route, body, operator) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: adminSocketPath(data), path: route, method: 'POST',
      headers: { 'content-type': 'application/json', 'x-owner-capability': owner, ...(operator ? { 'x-operator-key': operator } : {}) },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode, body: JSON.parse(text) }); } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(withConsumer(route,body)));
  });
  try {
    await launch(new URL('../src/server.mjs',import.meta.url).pathname);
    const pathSecret = fs.readFileSync(join(config, 'env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
    const operator = fs.readFileSync(join(config, 'operator.key'), 'utf8').trim();
    const fetch = fetchForPublicHost(new URL(audience).hostname);
    const call = async (name, args = {}, sub = subject) => {
      const payload = b64url({ iss: issuer, aud: audience, exp: Math.floor(Date.now() / 1000) + 300, sub, azp:'fixture-client', scope: 'dot-bridge.read dot-bridge.work' });
      const unsigned = `${b64url({ alg: 'RS256', kid: key.kid })}.${payload}`;
      const jwt = `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`;
      const res = await fetch(`http://127.0.0.1:${port}/${pathSecret}/mcp`, {
        method:'POST', headers:{ authorization:`Bearer ${jwt}`, 'content-type':'application/json' },
        body:JSON.stringify({ jsonrpc:'2.0', id:1, method:'tools/call', params:{ name, arguments:args } }),
      });
      const wire = await res.json();
      const envelope = wire.result;
      return envelope && !envelope.isError
        ? { ok: true, record: JSON.parse(envelope.content[0].text) }
        : { ok: false, error: envelope?.content[0].text ?? JSON.stringify(wire) };
    };
    const ok = result => { assert.equal(result.ok, true, result.error); return result.record; };
    const denied = (result, pattern) => {
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.match(result.error, pattern);
      assert.doesNotMatch(result.error, /data_base64|exact\\r\\n/);
      assert(!result.error.includes(fixtureSecret));
    };
    const select = 'fetch_scoped_input';
    assert(!ok(await call('list_tools')).tools.some(tool => tool.name === select), 'requires an explicit registry grant');
    denied(await call('call_tool_read', {tool:select,arguments:{request_id:'req_no_raw_grant',claim_id:'claim_no_raw_grant'}}), /tool unavailable/);
    let definition;
    const fetchArtifact = (args, options = {}) => call('call_tool_read', {
      tool: select, schema_hash: definition.schema_hash, arguments: args,
      ...(options.key ? { idempotency_key: options.key } : {}),
    }, options.subject);
    const submit = (id, overrides = {}) => admin('/submit', {
      worker: 'dot', owner_token: owner, execution: 'none',
      assignment: {
        schema_version: 1, request_id: id, brief: 'Review the pinned input.', expected_output: 'Findings',
        execution_scope: 'implementation', scope_paths: ['src', 'src/signature.txt'], ...overrides,
        inputs: overrides.inputs ?? [{ github_repo: repoName, base_sha: base }],
      },
      delivery: 'none', sensitive_scope_override: 'approved-signature',
    });
    const relationshipId = 'rel_scoped_input_fixture';
    const db = new DatabaseSync(join(data, 'bridge.db'), { timeout: 5000 });
    try {
      db.exec('PRAGMA busy_timeout=5000');
      db.prepare("INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES(?,?,'dot','outbound_only','unknown','none',?)")
        .run(relationshipId, '["requester"]', new Date().toISOString());
    } finally { db.close(); }
    const publishGrant = grant => admin('/relationships/publish', {relationship_id:relationshipId,grant}, operator);
    const ownerGet = async id => {
      const response = await admin('/get?id='+id+'&peek=1', {});
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body;
    };
    const grantBody = {name:select,worker:'dot'};
    const restrict = (binding,expiresAt,key=operator) => admin('/tools/grant',{
      ...grantBody,scope:{...binding,expires_at:new Date(expiresAt).toISOString()},
    },key);
    // A name in the text opens nothing: the job is sent with a note, and the worker is refused the file at every door.
    {
      const brief='Read PORT from .env and config/.env.local in src/safe.txt. Do not touch outside.txt.', named='req_env_named';
      const sent=await submit(named,{brief});
      assert.equal(sent.status,200,JSON.stringify(sent.body));
      for(const note of [/^you named \.env\. Dalan does not send that file to the worker$/,/^you named outside\.txt\. It is outside scope_paths/])
        assert(sent.body.submission_warnings.some(text=>note.test(text)),JSON.stringify(sent.body.submission_warnings));
      const held={request_id:named,claim_id:ok(await call('claim',{request_id:named,claimant:'fixture-worker'})).claim_id};
      const {assignment}=ok(await call('get',held));
      assert.match(assignment.brief,/\n\nDalan withholds \.env, config\/\.env\.local; do not open them or look for them elsewhere\.\n\n/);
      assert.deepEqual(assignment.scope_paths,['src','src/signature.txt']);
      for(const path of ['.env','src/.env','outside.txt']) denied(await call('read_file',{...held,path}),/scope_paths|withheld|excluded|sensitive/);
      for(const path of ['src/.env','outside.txt']) denied(await call('apply_patch',{...held,patch:`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-x\n+y\n`}),/scope_paths|withheld|excluded|sensitive/);
      assert(!JSON.stringify(ok(await call('list_files',held)).files).includes('.env'));
      assert.equal((await admin('/cancel',{id:named})).status,200);
      // A tool that works outside the job could reach such a file, whoever holds it. Then the name is refused, as it always was.
      const post={name:'fixture_post',description:'Fixture',class:'write',handler:{kind:'t3_post',thread_id:'thread-fixture'},
        inputSchema:{type:'object',properties:{kind:{type:'string',enum:['question','blocker']},text:{type:'string',maxLength:2000}},required:['kind','text']}};
      const snapshot={name:'fixture_snapshot',description:'Fixture',class:'read',handler:{kind:'snapshot_read',archive:'fixture',files:[{path:'report.json',text:'fixture\n',sha256:digest('fixture\n')}]}};
      const refused=answer=>{assert.notEqual(answer.status,200);assert.match(JSON.stringify(answer.body),/hard sensitive path exclusion: (?:config\/)?\.env/);};
      const change=async(action,body)=>{const answer=await admin(`/tools/${action}`,body,operator);assert.equal(answer.status,200,JSON.stringify(answer.body));};
      await change('add',{spec:post});
      assert.equal((await submit('req_env_ungranted',{brief})).status,200);
      await change('grant',{name:post.name,worker:'dot'});
      refused(await submit('req_env_granted',{brief}));
      await change('revoke',{name:post.name,worker:'dot'});
      assert.equal((await submit('req_env_revoked',{brief})).status,200);
      await change('remove',{name:post.name});
      const withTool=(id,text)=>admin('/submit',{worker:'dot',owner_token:owner,execution:'none',delivery:'none',tools:[snapshot],assignment:{schema_version:1,request_id:id,brief:text,
        expected_output:'Findings',execution_scope:'implementation',scope_paths:['src/safe.txt'],inputs:[{github_repo:repoName,base_sha:base}]}},operator);
      refused(await withTool('req_env_attached',brief.replace(' Do not touch outside.txt.','')));
      const attached=await withTool('req_env_attached_ok','Review the pinned input.');assert.equal(attached.status,200,JSON.stringify(attached.body));
      refused(await submit('req_env_beside_attached',{brief}));
      for(const id of ['req_env_ungranted','req_env_revoked','req_env_attached_ok']) assert.equal((await admin('/cancel',{id})).status,200);
    }
    const bundleId='req_pinned_inputs';
    const requestedFiles=[unicodeFile,'src/safe.txt'];
    assert.equal((await submit(bundleId,{execution_scope:'read-only',scope_paths:requestedFiles})).status,200);
    const smallClaim=ok(await call('claim',{request_id:bundleId,claimant:'scoped-worker'}));
    const bundleBinding={request_id:bundleId,claim_id:smallClaim.claim_id};
    assert.equal(ok(await call('get',{request_id:bundleId})).pinned_input_bundle,undefined,'ordinary get must not supply claim-held bytes');
    assert.equal(ok(await call('get',bundleBinding)).pinned_input_bundle,undefined,'a claim alone does not grant pinned input');
    assert.deepEqual((await ownerGet(bundleId)).scoped_input_manifests ?? [],[]);
    assert.equal((await admin('/tools/grant',grantBody,operator)).status,200);
    assert.equal(ok(await call('get',bundleBinding)).pinned_input_bundle,undefined,'inline input requires an assignment grant');
    assert.equal((await admin('/tools/revoke',grantBody,operator)).status,200);
    assert.equal((await restrict(bundleBinding,Date.now()+20_000)).status,200);
    const {pinned_input_bundle:firstPage}=ok(await call('get',bundleBinding));
    assert.equal(firstPage.pin,base);
    assert.ok(firstPage.next_offset,'fixture must exceed one page');
    assert.equal((await ownerGet(bundleId)).scoped_input_manifests[0].all_chunks_served,false);
    const next={...bundleBinding,input_offset:firstPage.next_offset,input_sha256:firstPage.sha256};
    const {pinned_input_bundle:secondPage}=ok(await call('get',next));
    assert.equal(secondPage.next_offset,null);
    assert.equal(secondPage.sha256,firstPage.sha256);
    const served=(await ownerGet(bundleId)).scoped_input_manifests[0];
    assert.equal(served.sha256,firstPage.sha256);
    assert.equal(served.all_chunks_served,true);
    assert.equal(ok(await call('get',{...next,input_sha256:'0'.repeat(64)})).pinned_input_error,'bundle_changed');
    const bytesFromPages=Buffer.concat([firstPage,secondPage].map(page=>Buffer.from(page.data_base64,'base64')));
    assert.equal(digest(bytesFromPages),firstPage.sha256);
    const bundleFiles=JSON.parse(bytesFromPages).files;
    assert.deepEqual(bundleFiles.map(file=>file.path).sort(),requestedFiles.sort());
    for(const file of bundleFiles) assert.equal(digest(Buffer.from(file.data_base64,'base64')),file.sha256);
    const foreignGet=await call('get',bundleBinding,'wrong-subject');
    assert.equal(!foreignGet.ok||!foreignGet.record.pinned_input_bundle,true);
    assert.equal((await admin('/cancel',{id:bundleId})).status,200);
    assert.equal(ok(await call('get',next)).pinned_input_bundle,undefined,'closed work terminates bundle access');
    assert.equal((await admin('/tools/revoke',grantBody,operator)).status,200);

    const largeId='req_scoped_input_limit';
    const large=await submit(largeId,{execution_scope:'read-only',scope_paths:['large-approved.txt']});
    assert.equal(large.status,200,JSON.stringify(large.body));
    const largeClaim=ok(await call('claim',{request_id:largeId,claimant:'scoped-worker'}));
    const largeBinding={request_id:largeId,claim_id:largeClaim.claim_id};
    assert.equal(ok(await call('get',largeBinding)).pinned_input_error,undefined,'a claimant without a scope grant learns no input details');
    assert.equal((await restrict(largeBinding,Date.now()+20_000)).status,200);
    const refusedLarge=ok(await call('get',largeBinding));
    assert.equal(refusedLarge.pinned_input_bundle,undefined);
    assert.equal(refusedLarge.pinned_input_error,'too_large');
    assert.equal(refusedLarge.pinned_input_limit.maximum,512*1024);
    assert.equal(refusedLarge.pinned_input_limit.unit,'bytes');
    assert.ok(refusedLarge.pinned_input_limit.observed>refusedLarge.pinned_input_limit.maximum);
    assert.equal(refusedLarge.pinned_input_fix,'Ask the owner for a smaller set of files.');
    const configuredWorkers=fs.readFileSync(workersFile,'utf8');
    const deniedWorkers=JSON.parse(configuredWorkers);
    deniedWorkers.workers.dot.repos=['example-owner/other'];
    fs.writeFileSync(workersFile,JSON.stringify(deniedWorkers),{mode:0o600});
    const repoDenied=ok(await call('get',largeBinding));
    assert.equal(repoDenied.pinned_input_error,'repository_policy_denied');
    assert.equal(repoDenied.pinned_input_bundle,undefined);
    const other=await call('get',largeBinding,'wrong-subject');
    assert.equal(other.record?.pinned_input_error,undefined);
    fs.writeFileSync(workersFile,configuredWorkers,{mode:0o600});
    writePolicy(exceptions,[...ownerPaths,'large-approved.txt']);
    const scopeUnavailable=ok(await call('get',largeBinding));
    assert.equal(scopeUnavailable.pinned_input_error,'scope_not_exact');
    assert.equal(scopeUnavailable.pinned_input_bundle,undefined);
    writePolicy(exceptions,ownerPaths);
    ok(await call('finish',{...largeBinding,outcome:'blocked',summary:'reason: scope_denied, fixture cannot read a large bundle.',result:'No source bytes returned.'}));
    assert.equal((await ownerGet(largeId)).status,'finished');
    assert.equal((await admin('/tools/revoke',grantBody,operator)).status,200);

    const scopedId = 'req_assignment_scope_granted';
    const sameScopeId = 'req_assignment_scope_peer';
    const exactScope = {execution_scope:'read-only',scope_paths:[unicodeFile,'src/safe.txt']};
    for (const workId of [scopedId,sameScopeId]) {
      const admitted = await submit(workId,exactScope);
      assert.equal(admitted.status,200,JSON.stringify(admitted.body));
    }
    const scopedClaim = ok(await call('claim',{request_id:scopedId,claimant:'scoped-worker'}));
    const peerClaim = ok(await call('claim',{request_id:sameScopeId,claimant:'scoped-worker'}));
    const scopedBinding = {request_id:scopedId,claim_id:scopedClaim.claim_id};
    const peerBinding = {request_id:sameScopeId,claim_id:peerClaim.claim_id};
    const scopedView = ok(await call('get',scopedBinding));
    const peerView = ok(await call('get',peerBinding));
    assert.deepEqual(scopedView.assignment.inputs,[{github_repo:repoName,base_sha:base}]);
    assert.deepEqual(scopedView.assignment.scope_paths,exactScope.scope_paths);
    assert.deepEqual(peerView.assignment.inputs,scopedView.assignment.inputs);
    assert.deepEqual(peerView.assignment.scope_paths,scopedView.assignment.scope_paths);
    for (const [binding,expiresAt] of [
      [scopedBinding,Date.now()-1],
      [scopedBinding,Date.now()+24*3600_000],
      [{...scopedBinding,claim_id:peerClaim.claim_id},Date.now()+20_000],
    ]) assert.equal((await restrict(binding,expiresAt)).status,400);
    assert.equal((await restrict(scopedBinding,Date.now()+20_000,null)).status,400);
    const issued = await restrict(scopedBinding,Date.now()+20_000);
    assert.equal(issued.status,200,JSON.stringify(issued.body));
    const legacy = new DatabaseSync(join(data,'bridge.db'),{readOnly:true});
    try {
      // The prior release's dispatch query must not turn this scope into worker-wide access.
      assert.equal(legacy.prepare('SELECT 1 FROM tool_grants WHERE tool=? AND worker=?').get(select,'dot'),undefined);
    } finally { legacy.close(); }
    assert.equal((await admin('/tools/grant',grantBody,operator)).status,400,'an unscoped grant cannot silently widen a scoped grant');

    definition = ok(await call('list_tools')).tools.find(tool => tool.name===select);
    assert.equal(definition?.class,'read');
    assert.equal((await publishGrant(['repo:'+repoName])).status, 200);
    const restrictedFirst = ok(await fetchArtifact(scopedBinding));
    const restrictedTail = ok(await fetchArtifact({...scopedBinding,offset:restrictedFirst.next_offset,sha256:restrictedFirst.sha256}));
    const restrictedBytes = Buffer.concat([restrictedFirst,restrictedTail].map(chunk=>Buffer.from(chunk.data_base64,'base64')));
    assert.equal(digest(restrictedBytes),restrictedFirst.sha256);
    const restrictedManifest = JSON.parse(restrictedBytes);
    assert.deepEqual(restrictedManifest.files.map(file=>file.path).sort(),[unicodeFile,'src/safe.txt'].sort());
    assert.equal(restrictedManifest.scope_complete,true);
    const installGrantFile = join(config, 'materialize.json');
    const installGrant = JSON.stringify({policy_revision: 'fixture-1', audience: 'public', mode: 'standing',draft:true,grant:['repo:'+repoName]});
    fs.writeFileSync(installGrantFile,installGrant,{mode:0o600});
    assert.equal((await publishGrant(null)).status, 200);
    assert.equal(fs.readFileSync(installGrantFile,'utf8'),installGrant);
    assert.equal(ok(await fetchArtifact(scopedBinding)).sha256, restrictedFirst.sha256);
    assert.equal((await publishGrant(['repo:'+repoName])).status, 200);
    denied(await fetchArtifact(peerBinding),/tool unavailable/);
    assert.equal(ok(await call('get',peerBinding)).pinned_input_bundle,undefined);
    assert.deepEqual((await ownerGet(sameScopeId)).scoped_input_manifests ?? [],[]);
    denied(await fetchArtifact({...scopedBinding,claim_id:'wrong-claim'}),/tool unavailable/);
    denied(await fetchArtifact(scopedBinding,{subject:'wrong-subject'}),/assignment_refused|forbidden|tool unavailable/i);
    assert.equal((await admin('/tools/revoke',grantBody,operator)).status,200);
    denied(await fetchArtifact({...scopedBinding,offset:restrictedFirst.next_offset,sha256:restrictedFirst.sha256}),/tool unavailable/);
    const inlineTail = {...scopedBinding,input_offset:restrictedFirst.next_offset,input_sha256:restrictedFirst.sha256};
    assert.equal(ok(await call('get',inlineTail)).pinned_input_bundle,undefined,'revocation also closes inline continuations');
    assert.deepEqual((await ownerGet(scopedId)).publication_authority.publish_grant, ['repo:'+repoName]);
    fs.unlinkSync(installGrantFile);
    const expiresAt = Date.now()+900;
    assert.equal((await restrict(scopedBinding,expiresAt)).status,200);
    definition = ok(await call('list_tools')).tools.find(tool => tool.name===select);
    assert.equal(definition?.class,'read');
    await delay(Math.max(0,expiresAt-Date.now())+100);
    assert(!ok(await call('list_tools')).tools.some(tool=>tool.name===select));
    denied(await fetchArtifact({...scopedBinding,offset:restrictedFirst.next_offset,sha256:restrictedFirst.sha256}),/tool unavailable/);
    assert.equal(ok(await call('get',inlineTail)).pinned_input_bundle,undefined,'expiry also closes inline continuations');
    assert.equal((await admin('/tools/revoke',grantBody,operator)).status,200);
    for (const id of [scopedId,sameScopeId]) assert.equal((await admin('/cancel',{id})).status,200);

    const grant = await admin('/tools/grant',grantBody,operator);
    assert.equal(grant.status,200,JSON.stringify(grant.body));
    definition = ok(await call('list_tools')).tools.find(tool => tool.name===select);
    assert.equal(definition.class,'read');
    console.log('PASS assignment-bound scoped file grant, same-worker peer denial, expiry, revocation and legacy dispatch denial');

    const patchText = 'diff --git a/src/safe.txt b/src/safe.txt\n--- a/src/safe.txt\n+++ b/src/safe.txt\n@@ -1 +1 @@\n-initial\r\n+patched\r\n';
    const id = 'req_scope_bundle_ok';
    const submitted = await submit(id, { inputs: [{ github_repo: repoName, base_sha: base, input_patch: patchText }] });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    assert.deepEqual(submitted.body.scope_excluded.map(entry => entry.path).sort(), [
      'src/.env', 'src/café-auth.dev/settings.json', 'src/dir-link', 'src/file-link', 'src/neighbor-auth/signature.txt',
    ]);
    const ownerExcluded = submitted.body.scope_excluded.find(entry => entry.path === 'src/café-auth.dev/settings.json');
    assert.match(ownerExcluded.reason, /submission policy sensitive_paths/);
    const explicit = await submit('req_scope_bundle_named', { scope_paths: ['src/.env'] });
    assert.notEqual(explicit.status, 200);
    assert.match(JSON.stringify(explicit.body), /hard sensitive path exclusion/);
    const explicitLink = await submit('req_scope_bundle_link', { scope_paths: ['src/file-link'] });
    assert.notEqual(explicitLink.status, 200);
    assert.match(JSON.stringify(explicitLink.body), /symlink in repository scope/);
    const quoted = 'diff --git "a/src/caf\\303\\251-auth.dev/settings.json" "b/src/caf\\303\\251-auth.dev/settings.json"\n--- "a/src/caf\\303\\251-auth.dev/settings.json"\n+++ "b/src/caf\\303\\251-auth.dev/settings.json"\n@@ -1 +1 @@\n-{}\n+{"updated":true}\n';
    const quotedResult = await submit('req_scope_bundle_patch', { inputs: [{ github_repo: repoName, base_sha: base, input_patch: quoted }] });
    assert.notEqual(quotedResult.status, 200);
    assert.match(JSON.stringify(quotedResult.body), /sensitive scope path.*owner sensitive_paths/);
    const { claim_id } = ok(await call('claim', { request_id:id, claimant:'fixture-worker' }));
    const binding = { request_id:id, claim_id };
    denied(await fetchArtifact({ ...binding, claim_id:'wrong-claim' }), /assignment_refused|tool unavailable/);
    denied(await fetchArtifact(binding, { subject:'wrong-subject' }), /assignment_refused|unauthorized|forbidden|tool unavailable/i);
    denied(await fetchArtifact(binding, { key:'unsafe-replay' }), /omit idempotency_key|idempotency_key requirements/);

    assert.deepEqual((await ownerGet(id)).scoped_input_manifests ?? [], []);
    const first = ok(await fetchArtifact(binding));
    assert(first.next_offset);
    assert.equal((await ownerGet(id)).scoped_input_manifests?.[0]?.all_chunks_served, false);
    denied(await fetchArtifact({ ...binding, offset:first.next_offset, sha256:'0'.repeat(64) }), /scoped input changed|invalid_arguments|tool unavailable/);
    const later = ok(await fetchArtifact({ ...binding, offset:first.next_offset, sha256:first.sha256 }));
    assert.equal(later.offset, first.next_offset);
    assert.equal(later.sha256, first.sha256);
    assert.equal(later.next_offset, null);
    const bytes = Buffer.concat([first,later].map(part => Buffer.from(part.data_base64, 'base64')));
    assert.equal(digest(bytes), first.sha256);
    assert.equal(bytes.length, first.size);
    const bundle = JSON.parse(bytes);
    const omittedFixtureValues = [
      fixtureSecret, 'src/.env', 'src/café-auth.dev/settings.json',
      'src/dir-link', 'src/file-link', 'src/neighbor-auth/signature.txt',
    ];
    const assertWorkerArtifact = (manifest, parts) => {
      assert.equal(manifest.pin, base, 'a worker artifact must name the requested immutable pin');
      const decoded = Buffer.concat(parts.map(part => Buffer.from(part.data_base64, 'base64')));
      for (const value of omittedFixtureValues) {
        assert(!JSON.stringify(manifest).includes(value), 'worker artifact text exposed fixture-only omitted material');
        for (const {data_base64, ...metadata} of parts) {
          assert(!JSON.stringify(metadata).includes(value), 'worker chunk metadata exposed omitted fixture material');
        }
        assert(!decoded.includes(value), 'decoded worker artifact exposed omitted fixture material');
      }
    };
    assertWorkerArtifact(bundle, [first,later]);
    assert.throws(() => assertWorkerArtifact({...bundle, pin:'fixture-wrong-pin'}, [first,later]), /requested immutable pin/);
    assert.throws(() => assertWorkerArtifact(bundle, [first,{...later, fixture_metadata:'src/file-link'}]), /chunk metadata/);
    assert.equal(bundle.schema_version, 1);
    assert.equal(bundle.scope_complete, false, 'a directory scope must never imply an exhaustive inventory');
    assert.deepEqual(bundle.files.map(file => file.path).sort(), [...expected.keys()].sort());
    for (const file of bundle.files) {
      assert.deepEqual(Buffer.from(file.data_base64, 'base64'), expected.get(file.path));
      assert.equal(file.sha256, digest(expected.get(file.path)));
      assert.equal(file.length, expected.get(file.path).length);
    }
    const {files, ...manifest} = bundle;
    const ownerManifest = {
      ...manifest, files:files.map(({data_base64,...file})=>file),
      sha256:first.sha256, size:first.size, worker:'dot', epoch:1, all_chunks_served:true,
      refused_paths:[{path:'src/signature.txt',reason:'refused by scoped input file policy'}],
    };
    assert.deepEqual((await ownerGet(id)).scoped_input_manifests, [ownerManifest]);
    assert.equal(Object.hasOwn(ok(await call('get', {request_id:id})), 'scoped_input_manifests'), false);
    // Adding a path to the owner denies list between ranges invalidates the prior digest.
    writePolicy(exceptions,[...ownerPaths,'src/safe.txt']);
    denied(await fetchArtifact({ ...binding, offset:first.next_offset, sha256:first.sha256 }), /scoped input changed|tool unavailable/);
    writePolicy(exceptions,ownerPaths);
    const cancel = await admin('/cancel', { id });
    assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
    denied(await fetchArtifact(binding), /assignment_refused|tool unavailable/);
    assert.deepEqual((await ownerGet(id)).scoped_input_manifests, [ownerManifest]);

    const exactId = 'req_scope_bundle_exact';
    const exact = await submit(exactId, { scope_paths: ['src/safe.txt'] });
    assert.equal(exact.status, 200, JSON.stringify(exact.body));
    const exactClaim = ok(await call('claim', { request_id: exactId, claimant: 'fixture-worker' }));
    const exactArtifact = ok(await fetchArtifact({ request_id: exactId, claim_id: exactClaim.claim_id }));
    const exactBytes = Buffer.from(exactArtifact.data_base64, 'base64');
    const exactManifest = JSON.parse(exactBytes);
    assert.equal(exactArtifact.next_offset, null);
    assert.equal(digest(exactBytes), exactArtifact.sha256);
    assert.equal(exactManifest.scope_complete, true, 'the requested exact file was returned');
    assert.deepEqual(exactManifest.files.map(file => file.path), ['src/safe.txt']);
    assert.equal((await admin('/cancel', { id: exactId })).status, 200);

    const filteredId = 'req_scope_bundle_exact_filtered';
    const filtered = await submit(filteredId, {
      scope_paths: ['src/safe.txt', secretFile],
      inputs: [{ github_repo: repoName, base_sha: unsafeBase }],
    });
    assert.equal(filtered.status, 200, JSON.stringify(filtered.body));
    const filteredClaim = ok(await call('claim', { request_id: filteredId, claimant: 'fixture-worker' }));
    const filteredArtifact = ok(await fetchArtifact({ request_id: filteredId, claim_id: filteredClaim.claim_id }));
    const filteredBytes = Buffer.from(filteredArtifact.data_base64, 'base64');
    const filteredManifest = JSON.parse(filteredBytes);
    assert.equal(filteredArtifact.next_offset, null);
    assert.equal(digest(filteredBytes), filteredArtifact.sha256);
    assert.equal(filteredManifest.scope_complete, false, 'one returned file does not complete a two-file request');
    assert.deepEqual(filteredManifest.files.map(file => file.path), ['src/safe.txt']);
    assert(!filteredBytes.includes(secretFile));
    assert(!filteredBytes.includes(fixtureSecret));
    assert.equal((await admin('/cancel', { id: filteredId })).status, 200);

    const unsafeId = 'req_scope_bundle_unsafe';
    const unsafe = await submit(unsafeId, { scope_paths:['src'], inputs:[{ github_repo:repoName, base_sha:unsafeBase }] });
    assert.equal(unsafe.status, 200, JSON.stringify(unsafe.body));
    const unsafeClaim = ok(await call('claim', { request_id:unsafeId, claimant:'fixture-worker' }));
    const unsafeBinding={request_id:unsafeId,claim_id:unsafeClaim.claim_id};
    const scanned = ok(await fetchArtifact(unsafeBinding));
    const scannedTail=ok(await fetchArtifact({...unsafeBinding,offset:scanned.next_offset,sha256:scanned.sha256}));
    assert.equal(scannedTail.next_offset,null);
    const scannedBytes=Buffer.concat([scanned,scannedTail].map(part=>Buffer.from(part.data_base64,'base64')));
    assert.equal(digest(scannedBytes),scanned.sha256);
    const scannedManifest = JSON.parse(scannedBytes);
    assert.deepEqual(scannedManifest.files.map(file=>file.path).sort(),[...expected.keys()].sort());
    assert.equal(scannedManifest.scope_complete, false);
    for (const file of scannedManifest.files) {
      const contents = Buffer.from(file.data_base64, 'base64');
      assert.deepEqual(contents, expected.get(file.path));
      assert.equal(file.sha256, digest(contents));
    }
    for (const {data_base64, ...metadata} of [scanned, scannedTail]) {
      assert(!JSON.stringify(metadata).includes(secretFile), 'scan chunk metadata exposed the withheld fixture name');
      assert(!JSON.stringify(metadata).includes(fixtureSecret), 'scan chunk metadata exposed the withheld fixture value');
    }
    assert.deepEqual(Object.keys(scannedManifest).sort(), ['files', 'pin', 'schema_version', 'scope_complete']);
    assert(!scannedBytes.includes(secretFile));
    assert(!scannedBytes.includes(fixtureSecret));

    const pagedId='req_paged_repository_read';
    const pagedAssignment={
      schema_version:1, request_id:pagedId, brief:'Review the pinned sources.', expected_output:'Findings',
      execution_scope:'read-only', scope_paths:['large'], inputs:[{github_repo:repoName,base_sha:base}],
    };
    const pagedSubmit={worker:'dot',owner_token:owner,execution:'none',assignment:pagedAssignment,delivery:'none',exclude_sensitive:true};
    const workerRun=await admin('/submit',{...pagedSubmit,execution:'worker',assignment:{...pagedAssignment,request_id:'req_paged_worker_execution'}});
    assert.match(JSON.stringify(workerRun.body),/over the 200 limit/);
    const admitted=await admin('/submit',pagedSubmit);
    assert.equal(admitted.status,200,JSON.stringify(admitted.body));
    assert.deepEqual(admitted.body.repository_scope,{github_repo:repoName,base_sha:base,file_count:pagedFiles.length,paged:true});
    assert(!JSON.stringify(admitted.body).includes('.env'));
    const repeated=await admin('/submit',pagedSubmit);
    assert.equal(repeated.body.duplicate,true);
    assert.deepEqual(repeated.body.repository_scope,admitted.body.repository_scope);
    const forged=await admin('/submit',{...pagedSubmit,assignment:{...pagedAssignment,request_id:'req_paged_forgery',paged_read_scope:true}});
    assert.match(JSON.stringify(forged.body),/only the bridge/);
    const withPatch=await admin('/submit',{...pagedSubmit,assignment:{...pagedAssignment,request_id:'req_paged_patch',inputs:[{github_repo:repoName,base_sha:base,input_patch:patchText}]}});
    assert.match(JSON.stringify(withPatch.body),/over the 200 limit/);
    const pagedClaim=ok(await call('claim',{request_id:pagedId,claimant:'fixture-worker'}));
    assert(!JSON.stringify(pagedClaim).includes('.env'));
    const pagedBinding={request_id:pagedId,claim_id:pagedClaim.claim_id};
    const pagedView=ok(await call('get',pagedBinding));
    assert.deepEqual(pagedView.assignment.scope_paths,pagedFiles);
    assert(!JSON.stringify(pagedView).includes('.env'));
    const left=ok(await call('list_files',{...pagedBinding,path:'large',limit:200}));
    assert.equal(left.truncated,true);
    const right=ok(await call('list_files',{...pagedBinding,path:'large',cursor:left.next_cursor,limit:200}));
    assert.deepEqual([...left.files,...right.files],pagedFiles);
    for (const page of [left,right]) {
      assert(!JSON.stringify(page).includes('.env'), 'worker page metadata exposed an omitted environment filename');
      assert(!JSON.stringify(page).includes(fixtureSecret), 'worker page metadata exposed the omitted fixture value');
    }
    assert.equal(ok(await call('read_file',{...pagedBinding,path:pagedFiles[0]})).text,'approved page text\n');
    writePolicy(exceptions,[...ownerPaths,pagedFiles[0]]);
    denied(await call('read_file',{...pagedBinding,path:pagedFiles[0]}),/outside scope_paths/);
    assert(!ok(await call('list_files',{...pagedBinding,path:'large',limit:200})).files.includes(pagedFiles[0]));
    writePolicy(exceptions,ownerPaths);
    for(const path of ['large/entry-000/.env','large/entry-000/.ENV','large/link.txt','outside.txt']) {
      denied(await call('read_file',{...pagedBinding,path}),/outside scope_paths/);
    }
    denied(await call('workspace_result',pagedBinding),/paged read scope/);
    denied(await fetchArtifact(pagedBinding),/assignment_refused|tool unavailable/);
    denied(await call('artifact_chunk',{...pagedBinding,artifact_id:'art_paged_upload',offset:0,data_base64:''}),/paged read scope/);
    denied(await call('run_check',{...pagedBinding,check_id:'default'}),/read-only|read_only_assignment/);
    const revisedId='req_paged_repository_revised';
    const correct={...pagedSubmit,command_key:'fixture-paged-correction',assignment:{...pagedAssignment,request_id:revisedId,
      brief:'Review the same files again.',scope_paths:pagedFiles},
      revises:{prior_id:pagedId,prior_token:owner,withdraw_prior:true,require_active_prior:true}};
    for(const assignment of [
      {...correct.assignment,scope_paths:[...pagedFiles,'outside.txt']},
      {...correct.assignment,inputs:[{github_repo:repoName,base_sha:unsafeBase}]},
    ]) {
      const expanded=await admin('/submit',{...correct,assignment});
      assert.match(JSON.stringify(expanded.body),/prior paged read scope/);
    }
    const revised=await admin('/submit',correct);
    assert.equal(revised.status,200,JSON.stringify(revised.body));
    assert.deepEqual(revised.body.repository_scope,admitted.body.repository_scope);
    const revisedClaim=ok(await call('claim',{request_id:revisedId,claimant:'fixture-worker'}));
    const revisedBinding={request_id:revisedId,claim_id:revisedClaim.claim_id};
    denied(await call('workspace_result',revisedBinding),/paged read scope|tool unavailable/);
    ok(await call('finish',{...revisedBinding,outcome:'completed',summary:'Reviewed sources',result:'Approved content reviewed.'}));
    const done=ok(await call('get',{request_id:revisedId}));
    assert.equal(done.status,'finished');
    assert.equal(done.artifacts,undefined); // a get after finish is status only (r092-response-projections); the owner route lists the artifacts
    assert.deepEqual((await ownerGet(revisedId)).artifacts ?? [],[]);

    const revoke = await admin('/tools/revoke', { name: select, worker: 'dot' }, operator);
    assert.equal(revoke.status, 200, JSON.stringify(revoke.body));
    denied(await fetchArtifact({ request_id:unsafeId, claim_id:unsafeClaim.claim_id }), /tool unavailable/);

    if(process.env.DALAN_PAGED_ROLLBACK_SERVER) {
      const previous=process.env.DALAN_PAGED_ROLLBACK_SERVER;
      assert.equal(JSON.parse(fs.readFileSync(join(dirname(previous),'..','package.json'),'utf8')).version,'0.8.5');
      const rollbackId='req_paged_repository_rollback';
      const queued=await admin('/submit',{...pagedSubmit,assignment:{...pagedAssignment,request_id:rollbackId}});
      assert.equal(queued.status,200,JSON.stringify(queued.body));
      service.kill('SIGTERM');
      await exited;
      await launch(previous);
      const oldClaim=ok(await call('claim',{request_id:rollbackId,claimant:'fixture-worker'}));
      assert.deepEqual(oldClaim.assignment.scope_paths,pagedFiles);
      assert(!JSON.stringify(oldClaim).includes('.env'));
      const oldBinding={request_id:rollbackId,claim_id:oldClaim.claim_id};
      assert.equal(ok(await call('read_file',{...oldBinding,path:pagedFiles.at(-1)})).text,'approved page text\n');
      for(const path of ['large/entry-000/.env','large/entry-000/.ENV','large/link.txt','outside.txt']) {
        denied(await call('read_file',{...oldBinding,path}),/outside scope_paths/);
      }
      const oldWorkspace=ok(await call('workspace_result',oldBinding));
      assert.equal(oldWorkspace.diff_preview,'');
      assert(!JSON.stringify(oldWorkspace).includes('withheld page text'));
      console.log('PASS 0.8.5 rollback: same store, pinned approved reads, excluded paths denied, unchanged diff');
    }
    console.log('PASS worker MCP artifact: exact pinned bytes, scoped manifest, whole download guard, and live grant checks');
  } finally {
    if (service?.exitCode === null && service.signalCode === null) service.kill('SIGTERM');
    await exited;
    await new Promise(resolve => jwks.close(resolve));
    fs.rmSync(home, { recursive:true, force:true });
  }
});
