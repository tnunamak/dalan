import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cancelRouteSetup, runRouteSetup } from '../src/route-setup.mjs';
import { OWNER } from '../src/gozar-routes.mjs';

for (const mode of ['advanced', 'action-error', 'referenced']) {
  test('setup keeps its own outcome when intake disposal is '+mode, async t => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-setup-discard-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const home=path.join(dir,'route-home'), providerId='fixture-provider';
    const bytes=Buffer.from('synthetic-only-input');
    const operationError=Object.freeze(Object.assign(new Error('synthetic action refusal'),{code:'fixture_action_error'}));
    const handle='synthetic-intake-handle';
    const output=[], events=[];
    let review;
    const gozar={
      async readSetupOperation(ref) {
        const scope={providerId,scopeId:'scope',configurationRevision:7,registryId:'registry'};
        const action={id:'intake',kind:'provide-secret',inputId:'fixture-input',digest:'digest',
          label:'Synthetic intake',disclosure:{revision:1,links:[]},step:{permission:{label:'synthetic step'}},
          consent:{facts:[],consentFactsDigest:'facts',scope:{...scope,operation:{id:ref.operationId,revision:4}}}};
        review={scope,operationId:ref.operationId,revision:4,state:'pending',resources:[],
          evidence:{known:true,value:{summary:'fixture'}},nextAction:action};
        return review;
      },
      async storeSecret(input) {
        events.push('store');assert.equal(input.bytes,bytes);
        assert.equal(input.bytes.toString(),'synthetic-only-input');
        return {handle};
      },
      async runSetupAction(command) {
        events.push('step');assert.equal(command.expectedSetupRevision,4);
        assert.equal(command.secretHandle,handle);
        assert.ok(bytes.every(value=>value===0),'intake bytes are zeroed before action');
        if(mode==='action-error')throw operationError;
        return {...review,revision:5,state:'complete',nextAction:null};
      },
      async discardSecret(input) {
        events.push('discard');assert.deepEqual(input,{home,handle});
        throw Object.assign(new Error('private backend diagnostic must not appear'),
          {code:mode==='referenced'?'secret_in_use':'secret_backend_unavailable'});
      },
    };
    const result=runRouteSetup({gozar,candidate:{providerId,setup:{state:'needs_setup'}},home,
      env:{XDG_CONFIG_HOME:dir},say:line=>output.push(line),ask:async()=> 'yes',askSecret:async()=>bytes});
    if(mode==='action-error')await assert.rejects(result,error=>error===operationError);
    else assert.equal(await result,true);
    assert.deepEqual(events,['store','step','discard']);
    assert.ok(bytes.every(value=>value===0));
    assert.equal(output.some(line=>/cleanup is unconfirmed/.test(line)),mode!=='referenced');
    assert.equal(output.some(line=>/private backend diagnostic|synthetic-intake-handle|synthetic-only-input/.test(line)),false);
  });
}

for (const mode of ['declined', 'confirmed', 'unknown-resource', 'wrong-operation']) {
  test('cancel setup retains the exact local reference unless cleanup is proven: '+mode, async t => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-setup-cancel-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const home=path.join(dir,'route-home'), env={XDG_CONFIG_HOME:dir};
    const refs=path.join(dir,'dalan','route-setup');
    fs.mkdirSync(refs,{recursive:true,mode:0o700});
    const target={home,owner:OWNER,providerId:'fixture-provider',operationId:'fixture-cancel-exact'};
    const other={...target,providerId:'other-provider',operationId:'fixture-other-operation'};
    const exactPath=path.join(refs,'a'.repeat(64)+'.json');
    const otherPath=path.join(refs,'b'.repeat(64)+'.json');
    fs.writeFileSync(exactPath,JSON.stringify(target),{mode:0o600});
    fs.writeFileSync(otherPath,JSON.stringify(other),{mode:0o600});
    const seen=[], output=[];
    const gozar={
      async cancelSetupOperation(ref) {
        seen.push(ref);
        return {
          operationId:mode==='wrong-operation' ? other.operationId : target.operationId,
          scope:{providerId:target.providerId},
          state:'cancelled', nextAction:null,
          evidence:{known:true,value:{summary:'Fixture evidence'}},
          resources:[
            {label:'Fixture retained',ownership:'foreign',presence:{known:true,value:true},removal:'retained'},
            mode==='unknown-resource'
              ? {label:'Fixture unknown',ownership:'owned',presence:{known:false},removal:'confirmed'}
              : {label:'Fixture removed',ownership:'owned',presence:{known:true,value:false},removal:'confirmed'},
          ],
        };
      },
    };
    const run=cancelRouteSetup({gozar,home,operationId:target.operationId,env,
      ask:async()=>mode==='declined'?'no':'yes',say:line=>output.push(line)});
    if (mode==='wrong-operation') await assert.rejects(run,/does not match the retained operation/);
    else assert.equal(await run,mode==='confirmed');
    assert.deepEqual(seen,mode==='declined'?[]:[target]);
    assert.equal(fs.existsSync(exactPath),mode!=='confirmed');
    if(mode!=='confirmed') assert.equal(fs.readFileSync(exactPath,'utf8'),JSON.stringify(target));
    assert.equal(fs.readFileSync(otherPath,'utf8'),JSON.stringify(other));
    const summary=output.at(-1);
    if(mode==='declined') assert.match(summary,/No cancellation was requested/);
    if(mode==='confirmed') assert.match(summary,/Cleanup confirmed.+reference was removed.+retained were not removed/);
    if(mode==='unknown-resource') assert.match(summary,/unconfirmed.+reference was kept.+fixture-cancel-exact/);
    assert.equal(output.some(line=>line.includes(other.operationId)),false);
  });
}

test('cancel setup reports no matching reference when the reference directory is missing', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-setup-cancel-missing-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  await assert.rejects(cancelRouteSetup({
    gozar:{async cancelSetupOperation(){throw new Error('must not be called');}},
    home:path.join(dir,'route-home'),operationId:'fixture-missing-operation',
    env:{XDG_CONFIG_HOME:dir},ask:async()=>'yes',say:()=>{},
  }),/No exact Dalan setup reference matches that operation\./);
});

test('cancel setup skips unreadable reference files beside the exact reference', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-setup-cancel-bad-ref-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const home=path.join(dir,'route-home'), refs=path.join(dir,'dalan','route-setup');
  fs.mkdirSync(refs,{recursive:true,mode:0o700});
  const target={home,owner:OWNER,providerId:'fixture-provider',operationId:'fixture-cancel-beside-bad'};
  const exactPath=path.join(refs,'a'.repeat(64)+'.json');
  fs.writeFileSync(exactPath,JSON.stringify(target),{mode:0o600});
  fs.writeFileSync(path.join(refs,'c'.repeat(64)+'.json'),'not json',{mode:0o600});
  fs.writeFileSync(path.join(refs,'d'.repeat(64)+'.json'),JSON.stringify({owner:'someone-else'}),{mode:0o600});
  const output=[];
  const result=await cancelRouteSetup({
    gozar:{async cancelSetupOperation(){throw new Error('must not be called when declined');}},
    home,operationId:target.operationId,env:{XDG_CONFIG_HOME:dir},
    ask:async()=>'no',say:line=>output.push(line),
  });
  assert.equal(result,false);
  assert.equal(fs.readFileSync(exactPath,'utf8'),JSON.stringify(target));
  assert.match(output.at(-1),/No cancellation was requested/);
});
