import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import * as registryModule from '../src/tool-registry.mjs';

const { createToolRegistry, LIMITS, RegistryError } = registryModule;

function fixture(t, { toolClass = 'write', registryOptions = {}, run } = {}) {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'registry-boundaries-'));
  const dbPath = path.join(root, 'bridge.db');
  const stores = [];
  const reopenStore = () => { const store=new Store(dbPath); stores.push(store); return store; };
  const make = () => createToolRegistry({ store:reopenStore(), handlers: { echo: { run } }, ...registryOptions });
  t.after(() => {
    for (const store of stores) if(store.db.isOpen) store.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const registry = make();
  registry.register({ name: 'example', description: 'fixture tool', class: toolClass, inputSchema: { type: 'object', properties: {} }, handler: { kind: 'echo' } });
  registry.grant('example', 'dot');
  const request = { worker: 'dot', tool: 'example', class: toolClass, args: {}, schema_hash: registry.listTools('dot').tools[0].schema_hash, idempotency_key: 'fixture-key' };
  return { registry, request, make, reopenStore, store: stores[0] };
}

test('an expired unresolved write preserves its reservation and refuses a second effect', async t => {
  let time = Date.parse('2026-11-05T00:00:00Z'), runs = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { registryOptions: { now: () => time }, run: async () => {
    if (++runs === 1) await gate;
    return { runs };
  } });
  const first = f.registry.callTool(f.request);
  try {
    time += LIMITS.idempotencyTtlMs + 1000;
    const retry = f.make();
    await assert.rejects(retry.callTool(f.request), { code: 'outcome_uncertain' });
    assert.equal(runs, 1);
    assert.equal(f.store.db.prepare('SELECT state FROM tool_idempotency').get().state, 'pending');
  } finally { release(); await first; }
  assert.equal((await f.registry.callTool(f.request)).replayed, true);
});

test('a paused call rechecks grant, enablement and tool definition before dispatch', async t => {
  const cases = [
    ['tool_unavailable', f => f.registry.revoke('example', 'dot')],
    ['tool_unavailable', f => f.registry.setEnabled('example', false)],
    ['stale_registry', f => f.store.db.prepare("UPDATE registered_tools SET input_schema=? WHERE name='example'")
      .run(JSON.stringify({ type: 'object', properties: { count: { type: 'number' } }, required: ['count'] }))],
  ];
  for (const [code, change] of cases) {
    let release, runs = 0;
    const gate = new Promise(resolve => { release = resolve; });
    const f = fixture(t, {
      registryOptions: { hooks: { afterIdempotencyLookup: () => gate } },
      run: () => ({ runs: ++runs }),
    });
    const result = f.registry.callTool(f.request);
    change(f);
    release();
    await assert.rejects(result, { code });
    assert.equal(runs, 0);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM tool_idempotency').get().n, 0);
  }
});

test('a paused replay cannot return a receipt after its claim is withdrawn', async t => {
  let claimActive = true, runs = 0, pause, release;
  const f = fixture(t, { registryOptions: {
    hooks: { afterIdempotencyLookup: () => pause },
    handlers: { echo: {
      authorizeReplay() {
        if (!claimActive) throw new RegistryError('assignment_refused', 'claim withdrawn');
        return ['fixture-claim-owner'];
      },
      run: () => ({ runs: ++runs }),
    } },
  } });
  assert.deepEqual(await f.registry.callTool(f.request), { ok: true, result: { runs: 1 } });
  pause = new Promise(resolve => { release = resolve; });
  const replay = f.registry.callTool(f.request);
  claimActive = false;
  release();
  await assert.rejects(replay, { code: 'assignment_refused', message: 'claim withdrawn' });
  assert.equal(runs, 1);
  assert.equal(f.store.db.prepare('SELECT state FROM tool_idempotency').get().state, 'done');
});

test('the bare registry ignores a wall-clock step while a read holds its lease', async t => {
  let time = Date.now(), release, runs = 0;
  t.mock.method(Date, 'now', () => time);
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { toolClass: 'read', run: async () => {
    if (++runs === 1) await gate;
    return { runs };
  } });
  const first = f.registry.callTool(f.request);
  try {
    time += LIMITS.idempotencyLeaseMs + 1000;
    await assert.rejects(f.registry.callTool(f.request), { code: 'in_progress' });
    assert.equal(runs, 1);
  } finally { release(); await first; }
});

const mcpError = error => registryModule.registryMcpErrorResult?.(error) ?? {
  content: [{ type: 'text', text: `${error.code}: ${error.message}` }], isError: true,
};
const registryFailure = async action => {
  try { await action(); } catch (error) { return mcpError(error); }
  assert.fail('expected registry refusal');
};

test('registry MCP result types safe actionable refusals and only genuine bounded limiter hints', async t => {
  const f = fixture(t, { registryOptions: { admissionPerMinute: 3, callsPerMinute: 1, now: () => 123456789 }, run: () => ({ ok: true }) });
  await f.registry.callTool(f.request);
  const conflict = await registryFailure(() => f.registry.callTool({ ...f.request, args: { private: 'fixture caller value' } }));
  const toolLimit = await registryFailure(() => f.registry.callTool({ ...f.request, idempotency_key: 'another-key' }));
  const admissionLimit = await registryFailure(() => f.registry.callTool({ ...f.request, tool: 'unregistered' }));
  assert.deepEqual(conflict.structuredContent, { code: 'idempotency_conflict' });
  for (const limited of [toolLimit, admissionLimit]) {
    assert.equal(limited.isError, true);
    assert.deepEqual(limited.structuredContent, { code: 'rate_limited', retry_after_seconds: 60 });
  }

  const lookalike = Object.assign(new RegistryError('rate_limited', 'fixture private message retry_after 15 s'), { retry_after_seconds: 15 });
  const safe = mcpError(lookalike);
  assert.deepEqual(safe.structuredContent, { code: 'rate_limited' });
  assert.doesNotMatch(JSON.stringify(safe), /private message|15/);
  const stale = mcpError(new RegistryError('stale_registry', 'fixture private message'));
  assert.deepEqual(stale.structuredContent, { code: 'stale_registry' });
  assert.match(stale.content[0].text, /call list_tools again/);
});

test('registry MCP projections never distinguish private missing and unavailable results', async t => {
  const f = fixture(t, { run: () => { throw new RegistryError('file_not_found', 'fixture private path'); } });
  const unknown = await registryFailure(() => f.registry.callTool({ ...f.request, tool: 'unregistered' }));
  const missing = await registryFailure(() => f.registry.callTool(f.request));
  f.registry.revoke('example', 'dot');
  const ungranted = await registryFailure(() => f.registry.callTool(f.request));
  assert.deepEqual(unknown, missing);
  assert.deepEqual(unknown, ungranted);
  assert.equal(unknown.structuredContent, undefined);
  assert.doesNotMatch(JSON.stringify(unknown), /private path|unregistered|file_not_found/);
  assert.deepEqual(mcpError(new RegistryError('unrecognized_private_fixture', 'fixture private message')), unknown);
});

test('registry returns revocation only for the exact authorized archive identity, without reading bytes', async t => {
  const { createRegistryArchiveRead }=registryModule;
  const f=fixture(t,{toolClass:'read',run:()=>{}});
  const db=f.store.db;
  // A read-side fake keeps the scope and answer data small; no file or archive reader is touched.
  let active=true, qualified=true, checked=0, generation=1, moveDuringCheck=false;
  const privateText='fixture path and private revoked alias';
  const scoped=()=>{ if(!active) throw new RegistryError('assignment_refused',privateText); return ['fixture-work','fixture-claim',generation,'fixture-subject',null]; };
  const archive=createRegistryArchiveRead({db,authorize:scoped,qualified:()=>qualified,
    checkInputs:()=>{checked++;if(moveDuringCheck)generation++;throw new RegistryError('input_scope_revoked',privateText);},read:()=>assert.fail('archive bytes must not be read')});
  db.prepare(`INSERT INTO job_inputs(request_id,alias,kind,owner_hash,artifact_id,producer_kind,generation,projection,sha256,size,media_type,confinement,admitted_at)
    VALUES('fixture-work','revoked','artifact_file','owner','artifact','upload',2,'p','digest',1,'application/x-tar','fixture','2026-01-01')`).run();
  db.prepare(`INSERT INTO job_input_bindings(request_id,alias,kind,input_id,store_id,owner_hash,scope,issuer,generation,audience,projection,immutable_mode,sha256,size,due_ms,hold_until_ms,binding_sha256,bound_at,disposition,disposition_stage,disposition_at)
    VALUES('fixture-work','revoked','artifact_file','artifact','bridge-artifacts/v1','owner','s','i',2,'audience','p','fixed','digest',1,1,2,'binding','2026-01-01','input_scope_revoked','revoke','2026-01-02')`).run();
  const registry=createToolRegistry({store:f.store,handlers:{bounded_archive_read:archive}});
  registry.register({name:'read_archive_fixture',description:'fixture',class:'read',inputSchema:{type:'object',properties:{alias:{type:'string'},request_id:{type:'string'}}},
    handler:{kind:'bounded_archive_read'}});
  registry.grant('read_archive_fixture','dot');
  const request={tool:'read_archive_fixture',worker:'dot',class:'read',args:{request_id:'fixture-work',alias:'revoked'}};
  const targeted=await registryFailure(()=>registry.callTool(request));
  assert.deepEqual(targeted.structuredContent,{code:'input_scope_revoked'});
  assert.doesNotMatch(JSON.stringify(targeted),/fixture-work|private|artifact/);
  assert.equal(checked,1);
  const other=await registryFailure(()=>registry.callTool({...request,args:{request_id:'fixture-work',alias:'missing'}}));
  const guessed=mcpError(new RegistryError('input_scope_revoked',privateText));
  active=false;
  const unavailable=await registryFailure(()=>registry.callTool(request));
  active=true; qualified=false;
  const unqualified=await registryFailure(()=>registry.callTool(request));
  assert.deepEqual(other,unavailable);
  assert.deepEqual(unqualified,unavailable);
  assert.deepEqual(guessed,unavailable);
  qualified=true; moveDuringCheck=true;
  assert.deepEqual(await registryFailure(()=>registry.callTool(request)),unavailable);
});

test('the local T3 outbox proves uncertainty, retains the same key, and cannot resend on reopen', async t => {
  const { createT3PostHandler }=registryModule;
  const f=fixture(t,{run:()=>{}});
  let posts=0, now=Date.parse('2026-11-05T00:00:00Z'), store=f.store;
  const make=()=>{
    const t3=createT3PostHandler({store,now:()=>now,post:async()=>{posts++;throw new Error('private fake transport stderr');}});
    return {t3,registry:createToolRegistry({store,now:()=>now,handlers:{t3_post:t3,echo:{run:()=>({delivery_uncertain:true,note:'fixture only'})}}})};
  };
  let {t3,registry}=make();
  registry.register({name:'owner_message',description:'fixture post',class:'write',inputSchema:{type:'object',
    properties:{kind:{type:'string'},text:{type:'string'}},required:['kind','text']},handler:{kind:'t3_post',thread_id:'inert-thread'}});
  registry.grant('owner_message','dot');
  const request={tool:'owner_message',worker:'dot',class:'write',args:{kind:'question',text:'fixture text'},idempotency_key:'fixed-test-key',
    schema_hash:registry.listTools('dot').tools.find(x=>x.name==='owner_message').schema_hash};
  const first=await registryFailure(()=>registry.callTool(request));
  assert.deepEqual(first.structuredContent,{code:'outcome_uncertain'});
  assert.match(first.content[0].text,/check its destination/);
  assert.doesNotMatch(first.content[0].text,/stderr|fixture text|inert-thread/);
  now+=LIMITS.idempotencyTtlMs+1;
  store.db.close(); store=f.reopenStore();
  ({t3,registry}=make());
  const repeated=await registryFailure(()=>registry.callTool(request));
  assert.deepEqual(repeated,first);
  await t3.flushDue();
  assert.equal(posts,1);
  assert.equal(store.db.prepare("SELECT count(*) n FROM tool_outbox WHERE uncertain_at IS NOT NULL").get().n,1);
  assert.equal((await registry.callTool({...f.request,schema_hash:registry.listTools('dot').tools.find(x=>x.name==='example').schema_hash})).result.delivery_uncertain,true,'untrusted lookalike is not promoted to a typed error');
  const orphanKey='outbox-only-key';
  await assert.rejects(()=>t3.run({tool:request.tool,worker:request.worker,args:request.args,config:{thread_id:'inert-thread'},idempotencyKey:orphanKey}));
  const fromOutbox=await registryFailure(()=>registry.callTool({...request,idempotency_key:orphanKey}));
  assert.deepEqual(fromOutbox,first,'an exact durable outbox row is enough even before a registry receipt exists');
  assert.equal(posts,2,'one fake attempt for each exact occurrence');
});

test('owner grant projection labels time status without granting authority', async()=>{
  const { DatabaseSync }=await import('node:sqlite');
  const { projectToolGrants }=await import('../src/tool-registry.mjs');
  assert.equal(typeof projectToolGrants,'function','route needs an expiry-aware projection');
  const now=Date.parse('2026-11-05T00:00:00Z');
  const stamp=delta=>new Date(now+delta).toISOString();
  const db=new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE registered_tools(name TEXT, enabled INT); CREATE TABLE tool_grants(tool TEXT,worker TEXT,granted_at TEXT,scope TEXT,expires_at TEXT); INSERT INTO registered_tools VALUES (\'fixture\',1),(\'disabled\',0)');
    const insert=db.prepare('INSERT INTO tool_grants VALUES(?,?,?,?,?)');
    insert.run('fixture','past',stamp(-1000),null,stamp(-1));
    insert.run('fixture','equal',stamp(-1000),null,stamp(0));
    insert.run('fixture','future',stamp(-1000),null,stamp(1));
    insert.run('fixture','unlimited',stamp(-1000),null,null);
    insert.run('fixture','@scoped',stamp(-1000),JSON.stringify({expires_at:stamp(0)}),stamp(1));
    insert.run('fixture','@outer',stamp(-1000),JSON.stringify({expires_at:stamp(1)}),stamp(0));
    insert.run('fixture','@missing',stamp(-1000),null,null);
    insert.run('fixture','malformed',stamp(-1000),null,'bad fixture');
    insert.run('disabled','hidden',stamp(-1000),null,null);
    const rows=projectToolGrants(db,now);
    assert.deepEqual(Object.fromEntries(rows.map(({worker,expiry_status})=>[worker,expiry_status])),
      {past:'expired',equal:'expired',future:'not_expired',unlimited:'unbounded',scoped:'expired',outer:'expired',missing:'unverified',malformed:'unverified'});
    assert.ok(rows.every(row=>row.enforcer==='tool_registry'&&!Object.hasOwn(row,'authorized')));
  } finally {db.close();}
});
