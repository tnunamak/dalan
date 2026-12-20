import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonPrivate, writeJsonPrivate } from '../integrations/t3/acp-kit/src/session-store.mjs';
const locatorModule = await import('../src/acp-cancel-locator.mjs').catch(error=>{
  if(error.code==='ERR_MODULE_NOT_FOUND'&&error.url===new URL('../src/acp-cancel-locator.mjs',import.meta.url).href)return null;
  throw error;
});
const createCancellationLocator=locatorModule?.createCancellationLocator;

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'acp-locator-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,'fixture.json.cancel');
  const locator=createCancellationLocator?.(file);
  return {locator,file};
}

test('merges independent job evidence and ignores a delayed reply or removal for an older operation',{skip:!createCancellationLocator},async t=>{
  const {locator,file}=fixture(t);
  writeJsonPrivate(file,{rid:'fixture_old',bridge:'old-op',not_before:1});
  const old=locator.read('fixture_old');
  const later=await locator.begin('fixture_later',()=>({rid:'fixture_later',bridge:'later-op',not_before:200}));
  const replacement=await locator.begin('fixture_old',()=>({rid:'fixture_old',bridge:'next-op',not_before:100}));
  assert.equal(later.intent.not_before,200);
  assert.equal(replacement.intent.not_before,100);
  assert.equal(await locator.replace(old,()=>({ ...old.intent,not_before:999 })),null);
  assert.equal(await locator.remove(old),false);
  assert.equal(locator.read('fixture_old').intent.not_before,100);
  assert.equal(locator.read('fixture_later').intent.not_before,200);
  assert.equal(await locator.remove(replacement),true);
  assert.equal(locator.read('fixture_old'),null);
  assert.equal(locator.read('fixture_later').intent.not_before,200);
});

test('legacy fallback is exact and never replaces a fresh unrelated session snapshot',{skip:!createCancellationLocator},async t=>{
  const {locator,file}=fixture(t);
  const session=file.slice(0,-'.cancel'.length);
  writeJsonPrivate(session,{pending:{rid:'fixture_next'},completed:[{rid:'fixture_done'}]});
  const intent=await locator.begin('fixture_old',()=>({rid:'fixture_old',bridge:'old',not_before:1}));
  assert.ok(await locator.markLegacy(intent));
  assert.equal(locator.read('fixture_old').legacy,true);
  assert.deepEqual(readJsonPrivate(session),{pending:{rid:'fixture_next'},completed:[{rid:'fixture_done'}]});
  const replacement=await locator.begin('fixture_old',()=>({rid:'fixture_old',bridge:'new',not_before:200}));
  assert.equal(await locator.markLegacy(intent),null);
  assert.equal(locator.read('fixture_old').legacy,false);
  assert.equal(locator.read('fixture_old').operation,replacement.operation);
});

for(const fallback of [false,true]) test(`delayed ${fallback?'legacy fallback':'arm receipt'} preserves a newer local record`,
  {skip:'The qualified ACP facade does not use the per-job cancellation locator.'},async t=>{
  const {locator,file}=fixture(t);
  const session=file.slice(0,-'.cancel'.length),rid='fixture_original';
  const cli=fs.readFileSync(new URL('../bin/dot-acp-agent.mjs',import.meta.url),'utf8');
  const start=cli.indexOf('async function armWithdrawalGrace('),end=cli.indexOf('function explicitWithdrawalRid(',start);
  const bind=new Function('cancellationFile','cancellationLocator','readJsonPrivate','writeJsonPrivate',
    'readSession','saveSession','randomUUID','CANCEL_GRACE_MS','askGraceBridge','retryWithdrawal','log',cli.slice(start,end)+'return armWithdrawalGrace;');
  const original={id:'fixture_session',pending:{rid}};
  const next={id:original.id,pending:{rid:'fixture_next'},completed:[{rid:'fixture_finished'}]};
  writeJsonPrivate(session,original);
  let entered,finish;
  const sent=new Promise(resolve=>{entered=resolve;});
  const arm=bind(()=>file,()=>locator,readJsonPrivate,writeJsonPrivate,()=>readJsonPrivate(session),
    s=>writeJsonPrivate(session,s),()=> 'fixture-operation',2000,()=>new Promise((resolve,reject)=>{
      entered(); finish=()=>fallback?reject(Object.assign(new Error('unknown route'),{http_status:404})):resolve({not_before:42});
    }),()=>{},()=>{});
  const action=arm(original,rid,null);
  await sent;
  writeJsonPrivate(session,next);
  if(!fallback)writeJsonPrivate(file,{rid:next.pending.rid,bridge:'next-marker',not_before:123});
  finish();
  await action;
  assert.deepEqual(readJsonPrivate(session),next);
  if(!fallback)assert.deepEqual(readJsonPrivate(file),{rid:next.pending.rid,bridge:'next-marker',not_before:123});
});
